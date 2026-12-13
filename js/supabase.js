/**
 * Cliente ligero de Supabase (Auth + PostgREST) en JavaScript puro para Cobrix.
 * Permite registrar cuenta / iniciar sesión desde PC (Vercel/Netlify) y celular,
 * mantener la sesión activa automáticamente, guardar datos en Supabase, recibir
 * cambios de otros dispositivos y sincronizar cuando vuelve la conexión a internet.
 */

import { DEFAULT_SETTINGS } from './storage.js';
import { getClientSummary } from './logic.js';

export const SUPABASE_URL = 'https://uswfqztxgbqzunttqnwl.supabase.co';
export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_487p9SfslGxBBqooXK08gg_-wY5fAfu';

const SESSION_KEY = 'cobrix_supabase_session_v1';
const SYNC_META_KEY = 'cobrix_supabase_sync_meta_v1';

export const SUPABASE_SETUP_SQL = `-- COBRIX: Tablas y seguridad RLS en Supabase
create table if not exists public.cobrix_clientes (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  nombre text not null,
  telefono text not null default '',
  notas text not null default '',
  saldo_pendiente numeric(12,2) not null default 0,
  en_papelera boolean not null default false,
  eliminado_fecha text,
  borrado_definitivo_fecha text,
  fecha_creacion text,
  compras jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create index if not exists idx_cobrix_clientes_user_updated
  on public.cobrix_clientes (user_id, updated_at desc);

create table if not exists public.cobrix_ajustes (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  next_receipt_number integer not null default 1001,
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on table public.cobrix_clientes to authenticated;
grant select, insert, update, delete on table public.cobrix_ajustes to authenticated;

alter table public.cobrix_clientes enable row level security;
alter table public.cobrix_ajustes enable row level security;

drop policy if exists "cobrix_clientes_select_own" on public.cobrix_clientes;
create policy "cobrix_clientes_select_own" on public.cobrix_clientes for select to authenticated using ( (select auth.uid()) = user_id );
drop policy if exists "cobrix_clientes_insert_own" on public.cobrix_clientes;
create policy "cobrix_clientes_insert_own" on public.cobrix_clientes for insert to authenticated with check ( (select auth.uid()) = user_id );
drop policy if exists "cobrix_clientes_update_own" on public.cobrix_clientes;
create policy "cobrix_clientes_update_own" on public.cobrix_clientes for update to authenticated using ( (select auth.uid()) = user_id ) with check ( (select auth.uid()) = user_id );
drop policy if exists "cobrix_clientes_delete_own" on public.cobrix_clientes;
create policy "cobrix_clientes_delete_own" on public.cobrix_clientes for delete to authenticated using ( (select auth.uid()) = user_id );

drop policy if exists "cobrix_ajustes_select_own" on public.cobrix_ajustes;
create policy "cobrix_ajustes_select_own" on public.cobrix_ajustes for select to authenticated using ( (select auth.uid()) = user_id );
drop policy if exists "cobrix_ajustes_insert_own" on public.cobrix_ajustes;
create policy "cobrix_ajustes_insert_own" on public.cobrix_ajustes for insert to authenticated with check ( (select auth.uid()) = user_id );
drop policy if exists "cobrix_ajustes_update_own" on public.cobrix_ajustes;
create policy "cobrix_ajustes_update_own" on public.cobrix_ajustes for update to authenticated using ( (select auth.uid()) = user_id ) with check ( (select auth.uid()) = user_id );
drop policy if exists "cobrix_ajustes_delete_own" on public.cobrix_ajustes;
create policy "cobrix_ajustes_delete_own" on public.cobrix_ajustes for delete to authenticated using ( (select auth.uid()) = user_id );`;

export function loadSupabaseSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.access_token || !parsed?.user?.id) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveSupabaseSession(session) {
  try {
    if (!session) {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    const expiresAt =
      session.expires_at ||
      Math.floor(Date.now() / 1000) + (Number(session.expires_in) || 3600);
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_at: expiresAt,
        user: session.user,
      })
    );
  } catch (err) {
    console.error('Error guardando sesión de Supabase:', err);
  }
}

export function loadSyncMeta() {
  try {
    const raw = localStorage.getItem(SYNC_META_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return {
      lastSyncedAt: parsed.lastSyncedAt || null,
      pendingDeletes: Array.isArray(parsed.pendingDeletes) ? parsed.pendingDeletes : [],
      dirty: Boolean(parsed.dirty),
    };
  } catch {
    return { lastSyncedAt: null, pendingDeletes: [], dirty: false };
  }
}

export function saveSyncMeta(meta) {
  try {
    localStorage.setItem(SYNC_META_KEY, JSON.stringify(meta));
  } catch (err) {
    console.error('Error guardando metadatos de sync:', err);
  }
}

export function queueRemoteClientDelete(clientId) {
  if (!clientId) return;
  const meta = loadSyncMeta();
  if (!meta.pendingDeletes.includes(clientId)) {
    meta.pendingDeletes.push(clientId);
  }
  meta.dirty = true;
  saveSyncMeta(meta);
}

export function markLocalStateDirty() {
  const meta = loadSyncMeta();
  meta.dirty = true;
  saveSyncMeta(meta);
}

function baseHeaders(accessToken = null) {
  return {
    apikey: SUPABASE_PUBLISHABLE_KEY,
    Authorization: `Bearer ${accessToken || SUPABASE_PUBLISHABLE_KEY}`,
    'Content-Type': 'application/json',
  };
}

async function parseErrorMessage(res) {
  try {
    const data = await res.json();
    return {
      code: data?.code || data?.error_code || String(res.status),
      message:
        data?.msg ||
        data?.message ||
        data?.error_description ||
        data?.error ||
        `Error HTTP ${res.status}`,
    };
  } catch {
    return { code: String(res.status), message: `Error HTTP ${res.status}` };
  }
}

export async function signUpWithEmail(email, password) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
    method: 'POST',
    headers: baseHeaders(),
    body: JSON.stringify({ email: email.trim(), password }),
  });

  if (!res.ok) {
    const err = await parseErrorMessage(res);
    throw new Error(translateAuthError(err.message));
  }

  const data = await res.json();
  // Si Confirm Email está desactivado, devuelve access_token directo
  if (data?.access_token && data?.user) {
    saveSupabaseSession(data);
    return { session: loadSupabaseSession(), needsEmailConfirm: false };
  }
  if (data?.session?.access_token) {
    saveSupabaseSession(data.session);
    return { session: loadSupabaseSession(), needsEmailConfirm: false };
  }
  return { session: null, needsEmailConfirm: true, user: data?.user || data };
}

export async function signInWithEmail(email, password) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: baseHeaders(),
    body: JSON.stringify({ email: email.trim(), password }),
  });

  if (!res.ok) {
    const err = await parseErrorMessage(res);
    throw new Error(translateAuthError(err.message));
  }

  const data = await res.json();
  saveSupabaseSession(data);
  return loadSupabaseSession();
}

export async function signOutSupabase() {
  const session = loadSupabaseSession();
  if (session?.access_token) {
    try {
      await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
        method: 'POST',
        headers: baseHeaders(session.access_token),
      });
    } catch {
      // Ignorar si no hay internet al cerrar sesión
    }
  }
  saveSupabaseSession(null);
}

async function getValidSession() {
  const session = loadSupabaseSession();
  if (!session) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (session.expires_at && session.expires_at - nowSec > 90) {
    return session;
  }

  if (!session.refresh_token) {
    saveSupabaseSession(null);
    return null;
  }

  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: baseHeaders(),
      body: JSON.stringify({ refresh_token: session.refresh_token }),
    });
    if (!res.ok) {
      if (res.status === 400 || res.status === 401) {
        saveSupabaseSession(null);
      }
      return null;
    }
    const refreshed = await res.json();
    saveSupabaseSession(refreshed);
    return loadSupabaseSession();
  } catch {
    // Sin conexión: devolver sesión actual para no desconectar al usuario
    return session;
  }
}

function translateAuthError(msg) {
  const lower = String(msg || '').toLowerCase();
  if (lower.includes('invalid login credentials')) {
    return 'Correo o contraseña incorrectos.';
  }
  if (lower.includes('email not confirmed')) {
    return 'Falta confirmar tu correo. Revisá tu bandeja de entrada (o desactivá Confirm Email en Supabase → Authentication → Providers → Email).';
  }
  if (lower.includes('user already registered')) {
    return 'Ese correo ya está registrado. Elegí "Iniciar sesión".';
  }
  if (lower.includes('password should be at least')) {
    return 'La contraseña debe tener al menos 6 caracteres.';
  }
  return msg || 'No se pudo conectar con Supabase.';
}

function clientToDbRow(client, userId, isTrash = false) {
  const summary = getClientSummary(client);
  return {
    user_id: userId,
    id: client.id,
    nombre: client.name || 'Sin nombre',
    telefono: client.phone || '',
    notas: client.notes || '',
    saldo_pendiente: summary.totalBalance || 0,
    en_papelera: Boolean(isTrash),
    eliminado_fecha: isTrash ? client.deletedAt || null : null,
    borrado_definitivo_fecha: isTrash ? client.purgeAt || null : null,
    fecha_creacion: client.createdAt || null,
    compras: Array.isArray(client.sales) ? client.sales : [],
    updated_at: client.updatedAt || new Date().toISOString(),
  };
}

function dbRowToClient(row) {
  const ts = row.updated_at || new Date().toISOString();
  const base = {
    id: row.id,
    name: row.nombre || 'Sin nombre',
    phone: row.telefono || '',
    notes: row.notas || '',
    createdAt: row.fecha_creacion || ts.slice(0, 10),
    sales: Array.isArray(row.compras) ? row.compras : [],
    updatedAt: ts,
    syncedAt: ts,
  };
  if (row.en_papelera) {
    base.deletedAt = row.eliminado_fecha || '';
    base.purgeAt = row.borrado_definitivo_fecha || '';
  }
  return base;
}

function isMissingTableError(code, message) {
  const m = String(message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    m.includes('cobrix_clientes') && (m.includes('does not exist') || m.includes('could not find the table'))
  );
}

/**
 * Sincroniza bidireccionalmente el estado local con Supabase:
 * 1. Ejecuta borrados permanentes pendientes.
 * 2. Descarga las filas remotas de cobrix_clientes y cobrix_ajustes.
 * 3. Combina por ID usando `updated_at` (gana la versión más reciente entre celular y PC).
 * 4. Sube a Supabase cualquier cliente nuevo o modificado localmente.
 */
export async function syncStateWithSupabase(localState, { pushLocalChanges = true } = {}) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { status: 'offline', state: localState };
  }

  const session = await getValidSession();
  if (!session) {
    return { status: 'unauthenticated', state: localState };
  }

  const userId = session.user.id;
  const token = session.access_token;
  const meta = loadSyncMeta();

  // 1. Procesar eliminaciones permanentes pendientes
  if (meta.pendingDeletes.length > 0) {
    const cleanIds = meta.pendingDeletes
      .map((id) => encodeURIComponent(String(id).replace(/[,()"]/g, '')))
      .join(',');
    const delRes = await fetch(
      `${SUPABASE_URL}/rest/v1/cobrix_clientes?user_id=eq.${encodeURIComponent(userId)}&id=in.(${cleanIds})`,
      {
        method: 'DELETE',
        headers: baseHeaders(token),
      }
    );
    if (!delRes.ok) {
      const err = await parseErrorMessage(delRes);
      if (isMissingTableError(err.code, err.message)) {
        return { status: 'missing_tables', state: localState, message: err.message };
      }
    } else {
      meta.pendingDeletes = [];
      saveSyncMeta(meta);
    }
  }

  // 2. Descargar clientes remotos
  const getClientsRes = await fetch(
    `${SUPABASE_URL}/rest/v1/cobrix_clientes?user_id=eq.${encodeURIComponent(userId)}&select=*`,
    {
      method: 'GET',
      headers: baseHeaders(token),
    }
  );

  if (!getClientsRes.ok) {
    const err = await parseErrorMessage(getClientsRes);
    if (isMissingTableError(err.code, err.message)) {
      return { status: 'missing_tables', state: localState, message: err.message };
    }
    throw new Error(err.message);
  }

  const remoteRows = await getClientsRes.json();

  // 3. Descargar ajustes remotos
  const getSettingsRes = await fetch(
    `${SUPABASE_URL}/rest/v1/cobrix_ajustes?user_id=eq.${encodeURIComponent(userId)}&select=*`,
    {
      method: 'GET',
      headers: baseHeaders(token),
    }
  );

  let remoteAjustes = null;
  if (getSettingsRes.ok) {
    const arr = await getSettingsRes.json();
    remoteAjustes = arr?.[0] || null;
  }

  // 4. Combinar clientes locales y remotos por ID (gana el updatedAt más reciente)
  const pendingDeleteSet = new Set(meta.pendingDeletes);
  const remoteMap = new Map();
  for (const row of remoteRows || []) {
    if (!pendingDeleteSet.has(row.id)) {
      remoteMap.set(row.id, row);
    }
  }

  const localMap = new Map();
  for (const c of localState.clients || []) {
    localMap.set(c.id, { client: c, isTrash: false });
  }
  for (const t of localState.trash || []) {
    localMap.set(t.id, { client: t, isTrash: true });
  }

  const mergedClients = [];
  const mergedTrash = [];
  const rowsToUpsert = [];

  // Si la nube ya tiene datos y localmente solo están los 20 clientes demo sin editar,
  // o viceversa: combinamos por ID respetando modificaciones recientes
  const allIds = new Set([...remoteMap.keys(), ...localMap.keys()]);

  const nowSyncIso = new Date().toISOString();

  for (const id of allIds) {
    const remRow = remoteMap.get(id);
    const locEntry = localMap.get(id);

    if (remRow && !locEntry) {
      const parsed = dbRowToClient(remRow);
      if (remRow.en_papelera) mergedTrash.push(parsed);
      else mergedClients.push(parsed);
    } else if (locEntry && !remRow) {
      const locUpdated = Date.parse(locEntry.client.updatedAt || '') || 0;
      const locSynced = Date.parse(locEntry.client.syncedAt || '') || 0;
      const wasDeletedOnAnotherDevice = Boolean(meta.lastSyncedAt) && locSynced > 0 && locUpdated <= locSynced;

      if (!wasDeletedOnAnotherDevice) {
        const ts = locEntry.client.updatedAt || nowSyncIso;
        const withTs = {
          ...locEntry.client,
          updatedAt: ts,
          syncedAt: pushLocalChanges ? nowSyncIso : locEntry.client.syncedAt,
        };
        if (locEntry.isTrash) mergedTrash.push(withTs);
        else mergedClients.push(withTs);
        if (pushLocalChanges) {
          rowsToUpsert.push(clientToDbRow(withTs, userId, locEntry.isTrash));
        }
      }
    } else if (locEntry && remRow) {
      const remTime = Date.parse(remRow.updated_at || '') || 0;
      const locTime = Date.parse(locEntry.client.updatedAt || '') || 0;

      if (locTime > remTime) {
        const withSync = {
          ...locEntry.client,
          syncedAt: pushLocalChanges ? nowSyncIso : locEntry.client.syncedAt,
        };
        if (locEntry.isTrash) mergedTrash.push(withSync);
        else mergedClients.push(withSync);
        if (pushLocalChanges) {
          rowsToUpsert.push(clientToDbRow(withSync, userId, locEntry.isTrash));
        }
      } else {
        const parsed = dbRowToClient(remRow);
        if (remRow.en_papelera) mergedTrash.push(parsed);
        else mergedClients.push(parsed);
      }
    }
  }

  // 5. Subir cambios locales pendientes en un solo lote (UPSERT)
  if (pushLocalChanges && rowsToUpsert.length > 0) {
    const upsertRes = await fetch(
      `${SUPABASE_URL}/rest/v1/cobrix_clientes?on_conflict=user_id,id`,
      {
        method: 'POST',
        headers: {
          ...baseHeaders(token),
          Prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify(rowsToUpsert),
      }
    );
    if (!upsertRes.ok) {
      const err = await parseErrorMessage(upsertRes);
      throw new Error(err.message);
    }
  }

  // 6. Combinar y sincronizar ajustes + numerador de recibos
  let mergedReceiptNo = Math.max(
    Number(localState.nextReceiptNumber) || 1001,
    Number(remoteAjustes?.next_receipt_number) || 1001
  );
  let mergedSettings = { ...DEFAULT_SETTINGS, ...(localState.settings || {}) };
  const localSetTime = Date.parse(localState.settingsUpdatedAt || '') || 0;
  const remoteSetTime = Date.parse(remoteAjustes?.updated_at || '') || 0;

  if (remoteAjustes && remoteSetTime > localSetTime) {
    mergedSettings = { ...DEFAULT_SETTINGS, ...(remoteAjustes.settings || {}) };
  } else if (pushLocalChanges && (!remoteAjustes || localSetTime > remoteSetTime || mergedReceiptNo !== remoteAjustes?.next_receipt_number)) {
    await fetch(`${SUPABASE_URL}/rest/v1/cobrix_ajustes?on_conflict=user_id`, {
      method: 'POST',
      headers: {
        ...baseHeaders(token),
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify([
        {
          user_id: userId,
          next_receipt_number: mergedReceiptNo,
          settings: mergedSettings,
          updated_at: new Date().toISOString(),
        },
      ]),
    });
  }

  const nowIso = new Date().toISOString();
  saveSyncMeta({
    lastSyncedAt: nowIso,
    pendingDeletes: [],
    dirty: false,
  });

  const nextState = {
    ...localState,
    nextReceiptNumber: mergedReceiptNo,
    settings: mergedSettings,
    settingsUpdatedAt: remoteSetTime > localSetTime ? remoteAjustes.updated_at : (localState.settingsUpdatedAt || nowIso),
    clients: mergedClients,
    trash: mergedTrash,
  };

  return {
    status: 'synced',
    state: nextState,
    pushedCount: rowsToUpsert.length,
    totalRemote: mergedClients.length,
    syncedAt: nowIso,
  };
}
