-- ============================================================================
-- COBRIX — CONFIGURACIÓN DE BASE DE DATOS EN SUPABASE ( Tablas + RLS Seguro )
-- Pegá todo este código en Supabase -> SQL Editor -> New Query -> Run
-- ============================================================================

-- 1. Tabla de clientes (incluye compras, pagos mensuales y estado de papelera)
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

-- Índice para acelerar consultas y sincronización por usuario
create index if not exists idx_cobrix_clientes_user_updated
  on public.cobrix_clientes (user_id, updated_at desc);

-- 2. Tabla de ajustes del negocio y numeración de recibos PDF
create table if not exists public.cobrix_ajustes (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  next_receipt_number integer not null default 1001,
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- 3. Permisos de acceso para Data API (solo usuarios autenticados con tu cuenta)
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on table public.cobrix_clientes to authenticated;
grant select, insert, update, delete on table public.cobrix_ajustes to authenticated;

-- 4. Activar Row Level Security (RLS) obligatorio en esquema público
alter table public.cobrix_clientes enable row level security;
alter table public.cobrix_ajustes enable row level security;

-- 5. Políticas RLS para cobrix_clientes (cada cuenta solo ve y edita sus propios datos)
drop policy if exists "cobrix_clientes_select_own" on public.cobrix_clientes;
create policy "cobrix_clientes_select_own"
  on public.cobrix_clientes for select
  to authenticated
  using ( (select auth.uid()) = user_id );

drop policy if exists "cobrix_clientes_insert_own" on public.cobrix_clientes;
create policy "cobrix_clientes_insert_own"
  on public.cobrix_clientes for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

drop policy if exists "cobrix_clientes_update_own" on public.cobrix_clientes;
create policy "cobrix_clientes_update_own"
  on public.cobrix_clientes for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

drop policy if exists "cobrix_clientes_delete_own" on public.cobrix_clientes;
create policy "cobrix_clientes_delete_own"
  on public.cobrix_clientes for delete
  to authenticated
  using ( (select auth.uid()) = user_id );

-- 6. Políticas RLS para cobrix_ajustes
drop policy if exists "cobrix_ajustes_select_own" on public.cobrix_ajustes;
create policy "cobrix_ajustes_select_own"
  on public.cobrix_ajustes for select
  to authenticated
  using ( (select auth.uid()) = user_id );

drop policy if exists "cobrix_ajustes_insert_own" on public.cobrix_ajustes;
create policy "cobrix_ajustes_insert_own"
  on public.cobrix_ajustes for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

drop policy if exists "cobrix_ajustes_update_own" on public.cobrix_ajustes;
create policy "cobrix_ajustes_update_own"
  on public.cobrix_ajustes for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

drop policy if exists "cobrix_ajustes_delete_own" on public.cobrix_ajustes;
create policy "cobrix_ajustes_delete_own"
  on public.cobrix_ajustes for delete
  to authenticated
  using ( (select auth.uid()) = user_id );
