import { ICONS } from './icons.js';
import {
  PAYMENT_METHODS,
  createDemoClients,
  exportBackupJson,
  generateId,
  loadState,
  parseBackupJson,
  saveState,
} from './storage.js';
import {
  addDaysIso,
  addOneMonth,
  calculateBusinessBalance,
  calculatePeriodBalance,
  formatDateShort,
  formatMoney,
  formatMonthLabel,
  getClientSummary,
  getMonthlyPaymentsBreakdown,
  getSaleBalance,
  getSaleDueInfo,
  getSaleInitialDeposit,
  getSalePaid,
  getSaleTotal,
  roundMoney,
  toIsoDate,
  toYearMonth,
} from './logic.js';
import {
  generateBalanceReportPDF,
  generateSaleReceiptPDF,
  generateUnifiedClientReceiptPDF,
  shareOrDownloadPdf,
} from './pdf.js';
import { generateBalanceReportExcel, shareOrDownloadExcel } from './excel.js';
import {
  SUPABASE_SETUP_SQL,
  loadSupabaseSession,
  loadSyncMeta,
  markLocalStateDirty,
  queueRemoteClientDelete,
  signInWithEmail,
  signOutSupabase,
  signUpWithEmail,
  syncStateWithSupabase,
} from './supabase.js';
import {
  buildWhatsAppMessage,
  buildWhatsAppUrl,
  notifyOverdueClientsIfAllowed,
  requestNotificationPermission,
} from './whatsapp.js';

let state = loadState();
let activeTab = 'clients';
let clientFilter = 'default';
let sortOrder = 'default';
let filterMonth = '';
let filterDate = '';
let searchQuery = '';
let balanceYearMonth = toYearMonth();
let exportMode = 'month';
let exportMonth = toYearMonth();
let exportDay = toIsoDate();
let exportFromDate = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-01`;
let exportToDate = toIsoDate();
let exportYear = String(new Date().getFullYear());
let saleClientMode = 'new';
let currentDetailClientId = null;
let pendingDeleteClientId = null;
let deferredInstallPrompt = null;
const expandedClientIds = new Set();
let cloudAuthMode = 'login';
let cloudSyncState = 'idle'; // 'idle' | 'syncing' | 'synced' | 'offline' | 'missing_tables' | 'error'
let cloudSyncErrorText = '';
let syncDebounceTimer = null;
let syncInFlight = false;
let pdfChoiceState = {
  clientId: null,
  highlightedSaleId: null,
  targetPayment: null,
  selectedSaleIds: new Set(),
};

// Utilidad de seguridad para texto en HTML
function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function normalizeSearch(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function matchesClientSearch(client, rawQuery) {
  const q = normalizeSearch((rawQuery || '').trim());
  if (!q) return true;
  if (normalizeSearch(client.name).includes(q)) return true;
  if (normalizeSearch(client.phone).includes(q)) return true;
  const qDigits = q.replace(/\D/g, '');
  if (qDigits.length > 0) {
    const phoneDigits = String(client.phone || '').replace(/\D/g, '');
    if (phoneDigits.includes(qDigits)) return true;
  }
  return false;
}

function touchClient(client) {
  if (client) {
    client.updatedAt = new Date().toISOString();
  }
}

function purgeExpiredTrash() {
  if (!Array.isArray(state.trash) || state.trash.length === 0) return 0;
  const todayIso = toIsoDate();
  const expired = state.trash.filter((item) => item.purgeAt && item.purgeAt <= todayIso);
  if (expired.length === 0) return 0;
  for (const item of expired) {
    queueRemoteClientDelete(item.id);
  }
  const expiredIds = new Set(expired.map((item) => item.id));
  state.trash = state.trash.filter((item) => !expiredIds.has(item.id));
  saveState(state);
  return expired.length;
}

function showToast(msg) {
  const toast = document.getElementById('toast');
  toast.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toast.classList.add('hidden'), 2800);
}

async function performCloudSync({ pushLocalChanges = true, showSuccessToast = false } = {}) {
  const session = loadSupabaseSession();
  if (!session) {
    cloudSyncState = 'idle';
    renderCloudSyncStatus();
    return;
  }

  if (syncInFlight) return;
  syncInFlight = true;
  cloudSyncState = 'syncing';
  renderCloudSyncStatus();

  try {
    const result = await syncStateWithSupabase(state, { pushLocalChanges });
    if (result.status === 'synced') {
      state = result.state;
      saveState(state);
      cloudSyncState = 'synced';
      cloudSyncErrorText = '';
      renderAll();
      if (showSuccessToast) {
        showToast('Sincronizado con Supabase');
      }
    } else if (result.status === 'offline') {
      cloudSyncState = 'offline';
      renderCloudSyncStatus();
    } else if (result.status === 'missing_tables') {
      cloudSyncState = 'missing_tables';
      cloudSyncErrorText = 'Falta crear las tablas en Supabase (paso único con el SQL de abajo).';
      document.getElementById('cloudSqlHelperBox')?.classList.remove('hidden');
      renderCloudSyncStatus();
      if (showSuccessToast) {
        showToast('Pegá el código SQL en Supabase para crear las tablas');
      }
    } else if (result.status === 'unauthenticated') {
      cloudSyncState = 'idle';
      renderCloudSyncStatus();
    }
  } catch (err) {
    console.error('Error sincronizando con Supabase:', err);
    cloudSyncState = 'error';
    cloudSyncErrorText = err?.message || 'Error al sincronizar';
    renderCloudSyncStatus();
    if (showSuccessToast) {
      showToast(cloudSyncErrorText);
    }
  } finally {
    syncInFlight = false;
  }
}

function scheduleCloudSync() {
  if (!loadSupabaseSession()) return;
  clearTimeout(syncDebounceTimer);
  syncDebounceTimer = setTimeout(() => {
    performCloudSync({ pushLocalChanges: true, showSuccessToast: false });
  }, 900);
}

function persistAndRender({ triggerSync = true } = {}) {
  saveState(state);
  if (triggerSync) {
    markLocalStateDirty();
    scheduleCloudSync();
  }
  renderAll();
}

function findClient(clientId) {
  return state.clients.find((c) => c.id === clientId) || null;
}

function findSale(client, saleId) {
  if (!client || !Array.isArray(client.sales)) return null;
  return client.sales.find((s) => s.id === saleId) || null;
}

function getLatestSale(client) {
  if (!client || !Array.isArray(client.sales) || client.sales.length === 0) return null;
  // Priorizar la venta con saldo pendiente más reciente; si todas están saldadas, la última compra
  const active = client.sales.filter((s) => getSaleBalance(s) > 0);
  const pool = active.length > 0 ? active : client.sales;
  return [...pool].sort((a, b) => (a.date < b.date ? 1 : -1))[0];
}

function normalizePhoneKey(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 7) return '';
  return digits.slice(-8);
}

function findDuplicateClientsFor(client) {
  if (!client) return [];
  const nameKey = normalizeSearch(client.name).trim();
  const phoneKey = normalizePhoneKey(client.phone);
  return state.clients.filter((c) => {
    if (c.id === client.id) return false;
    const sameName = Boolean(nameKey) && normalizeSearch(c.name).trim() === nameKey;
    const samePhone = Boolean(phoneKey) && normalizePhoneKey(c.phone) === phoneKey;
    return sameName || samePhone;
  });
}

function findMatchingExistingClient(name, phone) {
  const nameKey = normalizeSearch(name).trim();
  const phoneKey = normalizePhoneKey(phone);
  return (
    state.clients.find((c) => {
      const sameName = Boolean(nameKey) && normalizeSearch(c.name).trim() === nameKey;
      const samePhone = Boolean(phoneKey) && normalizePhoneKey(c.phone) === phoneKey;
      return sameName || samePhone;
    }) || null
  );
}

function mergeDuplicateClientsInto(primaryClientId) {
  const primary = findClient(primaryClientId);
  if (!primary) return null;
  const duplicates = findDuplicateClientsFor(primary);
  if (duplicates.length === 0) return primary;

  if (!Array.isArray(primary.sales)) primary.sales = [];
  const existingSaleIds = new Set(primary.sales.map((s) => s.id));

  for (const dup of duplicates) {
    if (!primary.phone && dup.phone) primary.phone = dup.phone;
    if (dup.notes) {
      primary.notes = primary.notes ? `${primary.notes} · ${dup.notes}` : dup.notes;
    }
    for (const s of dup.sales || []) {
      if (!existingSaleIds.has(s.id)) {
        primary.sales.push(s);
        existingSaleIds.add(s.id);
      }
    }
    queueRemoteClientDelete(dup.id);
  }

  const dupIds = new Set(duplicates.map((d) => d.id));
  state.clients = state.clients.filter((c) => !dupIds.has(c.id));
  primary.sales.sort((a, b) => ((a.date || '') < (b.date || '') ? 1 : -1));
  touchClient(primary);
  persistAndRender();
  return primary;
}

function openModal(modalId) {
  document.getElementById(modalId)?.classList.remove('hidden');
}

function closeModal(modalId) {
  document.getElementById(modalId)?.classList.add('hidden');
}

function switchTab(tabName) {
  activeTab = tabName;
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.getElementById('btnTopSettings')?.classList.toggle('active', tabName === 'settings');
  renderAll();
}

/* ==================== RENDERIZADO PRINCIPAL ==================== */

function getClientEarliestDate(client) {
  const dates = (client.sales || []).map((s) => s.date).filter(Boolean);
  if (client.createdAt) dates.push(client.createdAt);
  if (dates.length === 0) return '9999-99-99';
  return dates.sort()[0];
}

function getClientLatestDate(client) {
  const dates = (client.sales || []).map((s) => s.date).filter(Boolean);
  if (client.createdAt) dates.push(client.createdAt);
  if (dates.length === 0) return '0000-00-00';
  return dates.sort().reverse()[0];
}

function clientMatchesDateFilters(client) {
  if (!filterDate && !filterMonth) return true;
  const sales = Array.isArray(client.sales) ? client.sales : [];

  if (filterDate) {
    if (client.createdAt === filterDate && sales.length === 0) return true;
    return sales.some(
      (s) => s.date === filterDate || (s.payments || []).some((p) => p.date === filterDate)
    );
  }

  if (filterMonth) {
    if ((client.createdAt || '').startsWith(filterMonth) && sales.length === 0) return true;
    return sales.some(
      (s) =>
        (s.date || '').startsWith(filterMonth) ||
        (s.payments || []).some((p) => (p.date || '').startsWith(filterMonth))
    );
  }

  return true;
}

function syncSelectVisibleLabel(selectEl, labelId, fallbackText) {
  const labelEl = document.getElementById(labelId);
  if (!selectEl || !labelEl) return;
  const opt = selectEl.options[selectEl.selectedIndex];
  labelEl.textContent = opt ? opt.textContent : fallbackText;
}

function populateFilterDropdowns(counts) {
  const statusSelect = document.getElementById('filterStatusSelect');
  if (statusSelect) {
    statusSelect.innerHTML = `
      <option value="default">Mostrar clientes</option>
      <option value="all">Todos (${counts.all})</option>
      <option value="debt">Con saldo (${counts.debt})</option>
      <option value="overdue">Pasó el mes (${counts.overdue})</option>
      <option value="paid">Saldados (${counts.paid})</option>
    `;
    statusSelect.value = clientFilter;
    syncSelectVisibleLabel(statusSelect, 'labelFilterStatus', 'Mostrar clientes');
    statusSelect.closest('.sketch-select-box')?.classList.toggle('has-selection', clientFilter !== 'default');
  }

  const sortSelect = document.getElementById('sortOrderSelect');
  if (sortSelect) {
    sortSelect.value = sortOrder;
    syncSelectVisibleLabel(sortSelect, 'labelSortOrder', 'Ordenar por');
    sortSelect.closest('.sketch-select-box')?.classList.toggle('has-selection', sortOrder !== 'default');
  }

  const monthSelect = document.getElementById('filterMonthSelect');
  if (monthSelect) {
    const monthSet = new Set();
    const now = new Date();
    for (let i = 0; i < 12; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      monthSet.add(toYearMonth(d));
    }
    for (const c of state.clients) {
      if (c.createdAt) monthSet.add(c.createdAt.slice(0, 7));
      for (const s of c.sales || []) {
        if (s.date) monthSet.add(s.date.slice(0, 7));
        for (const p of s.payments || []) {
          if (p.date) monthSet.add(p.date.slice(0, 7));
        }
      }
    }
    const sortedMonths = Array.from(monthSet).filter(Boolean).sort().reverse();
    let optionsHtml = `<option value="">Filtrar por mes</option>`;
    if (filterDate) {
      optionsHtml += `<option value="date:${esc(filterDate)}">Fecha: ${esc(formatDateShort(filterDate))}</option>`;
    }
    for (const ym of sortedMonths) {
      optionsHtml += `<option value="${esc(ym)}">${esc(formatMonthLabel(ym))}</option>`;
    }
    optionsHtml += `<option value="__pick_date__">Elegir fecha exacta...</option>`;
    monthSelect.innerHTML = optionsHtml;

    const currentVal = filterDate ? `date:${filterDate}` : filterMonth;
    monthSelect.value = currentVal;
    syncSelectVisibleLabel(monthSelect, 'labelFilterMonth', 'Filtrar por mes');
    monthSelect.closest('.sketch-select-box')?.classList.toggle('has-selection', Boolean(currentVal));
  }
}

function renderAll() {
  const cur = state.settings.currencySymbol || '$';
  const todayIso = toIsoDate();

  // Cabecera (COBRIX en mayúsculas centrado)
  document.getElementById('headerBusinessName').textContent = (
    state.settings.businessName || 'COBRIX'
  ).toUpperCase();
  renderCloudSyncStatus();

  // Contar vencidos para badge y banner
  const overdueClients = state.clients.filter((c) => getClientSummary(c, todayIso).status === 'vencido');
  const badge = document.getElementById('navAlertsBadge');
  const banner = document.getElementById('overdueBanner');

  if (overdueClients.length > 0) {
    badge.textContent = String(overdueClients.length);
    badge.classList.remove('hidden');
    if (activeTab === 'clients') {
      banner.classList.remove('hidden');
      document.getElementById('overdueBannerTitle').textContent =
        overdueClients.length === 1
          ? '1 cliente cumplió el mes pendiente de pago'
          : `${overdueClients.length} clientes cumplieron el mes`;
    } else {
      banner.classList.add('hidden');
    }
  } else {
    badge.classList.add('hidden');
    banner.classList.add('hidden');
  }

  if (activeTab === 'clients') renderClientsTab(todayIso, cur);
  else if (activeTab === 'alerts') renderAlertsTab(todayIso, cur);
  else if (activeTab === 'balance') renderBalanceTab(todayIso, cur);
  else if (activeTab === 'settings') renderSettingsTab();

  if (currentDetailClientId && !document.getElementById('modalDetail').classList.contains('hidden')) {
    renderDetailModal(currentDetailClientId);
  }
}

function renderClientsTab(todayIso, cur) {
  let countAll = 0;
  let countDebt = 0;
  let countOverdue = 0;
  let countPaid = 0;

  const enriched = state.clients.map((client) => {
    const summary = getClientSummary(client, todayIso);
    countAll += 1;
    if (summary.totalBalance > 0) countDebt += 1;
    else countPaid += 1;
    if (summary.status === 'vencido') countOverdue += 1;
    return { client, summary };
  });

  populateFilterDropdowns({ all: countAll, debt: countDebt, overdue: countOverdue, paid: countPaid });

  const filtered = enriched
    .filter(({ client, summary }) => {
      if (clientFilter === 'debt' && summary.totalBalance <= 0) return false;
      if (clientFilter === 'overdue' && summary.status !== 'vencido') return false;
      if (clientFilter === 'paid' && summary.totalBalance > 0) return false;
      if (!clientMatchesDateFilters(client)) return false;
      return matchesClientSearch(client, searchQuery);
    })
    .sort((a, b) => {
      if (sortOrder === 'asc') {
        const da = getClientEarliestDate(a.client);
        const db = getClientEarliestDate(b.client);
        if (da !== db) return da < db ? -1 : 1;
        return a.client.name.localeCompare(b.client.name);
      }
      if (sortOrder === 'desc') {
        const da = getClientLatestDate(a.client);
        const db = getClientLatestDate(b.client);
        if (da !== db) return da > db ? -1 : 1;
        return a.client.name.localeCompare(b.client.name);
      }
      if (sortOrder === 'debt_desc') {
        if (b.summary.totalBalance !== a.summary.totalBalance) {
          return b.summary.totalBalance - a.summary.totalBalance;
        }
        return a.client.name.localeCompare(b.client.name);
      }
      // Prioridad (avisos): primero vencidos, luego con saldo, luego saldados
      const rank = { vencido: 0, proximo: 1, al_dia: 2, saldado: 3 };
      const diff = (rank[a.summary.status] ?? 9) - (rank[b.summary.status] ?? 9);
      if (diff !== 0) return diff;
      return b.summary.totalBalance - a.summary.totalBalance;
    });

  // Actualizar "Te deben" y "Cobrado" dinámicamente según el filtro activo
  let filteredOwed = 0;
  let filteredCollected = 0;
  let owedLabel = 'Te deben en total';
  let collectedLabel = 'Cobrado este mes';

  if (filterDate) {
    owedLabel = `Te deben (${formatDateShort(filterDate)})`;
    collectedLabel = `Cobrado (${formatDateShort(filterDate)})`;
    for (const { client } of filtered) {
      for (const s of client.sales || []) {
        const saleMatchesDate =
          s.date === filterDate || (s.payments || []).some((p) => p.date === filterDate);
        if (saleMatchesDate) {
          filteredOwed = roundMoney(filteredOwed + getSaleBalance(s));
        }
        for (const p of s.payments || []) {
          if (p.date === filterDate) {
            filteredCollected = roundMoney(filteredCollected + (Number(p.amount) || 0));
          }
        }
      }
    }
  } else if (filterMonth) {
    const mLabel = formatMonthLabel(filterMonth);
    owedLabel = `Te deben (${mLabel})`;
    collectedLabel = `Cobrado (${mLabel})`;
    for (const { client } of filtered) {
      for (const s of client.sales || []) {
        const saleMatchesMonth =
          (s.date || '').startsWith(filterMonth) ||
          (s.payments || []).some((p) => (p.date || '').startsWith(filterMonth));
        if (saleMatchesMonth) {
          filteredOwed = roundMoney(filteredOwed + getSaleBalance(s));
        }
        for (const p of s.payments || []) {
          if ((p.date || '').startsWith(filterMonth)) {
            filteredCollected = roundMoney(filteredCollected + (Number(p.amount) || 0));
          }
        }
      }
    }
  } else {
    const currentYm = toYearMonth();
    const isSubFiltered =
      (clientFilter !== 'default' && clientFilter !== 'all') || Boolean(searchQuery.trim());
    owedLabel = isSubFiltered ? 'Te deben (filtro)' : 'Te deben en total';
    collectedLabel = isSubFiltered ? 'Cobrado este mes (filtro)' : 'Cobrado este mes';
    for (const { client, summary } of filtered) {
      filteredOwed = roundMoney(filteredOwed + summary.totalBalance);
      for (const s of client.sales || []) {
        for (const p of s.payments || []) {
          if ((p.date || '').startsWith(currentYm)) {
            filteredCollected = roundMoney(filteredCollected + (Number(p.amount) || 0));
          }
        }
      }
    }
  }

  document.getElementById('stripOwedLabel').textContent = owedLabel;
  document.getElementById('stripTotalOwed').textContent = formatMoney(filteredOwed, cur);
  document.getElementById('stripCollectedLabel').textContent = collectedLabel;
  document.getElementById('stripMonthCollected').textContent = formatMoney(filteredCollected, cur);

  const container = document.getElementById('clientsList');
  if (state.clients.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>Todavía no cargaste clientes</strong>
        <p>Tocá el botón <b>+ Nueva venta</b> para anotar un cliente, sus productos, lo que dejó y generar su recibo en PDF.</p>
        <button class="btn btn-primary" data-action="open-new-sale" type="button">+ Cargar primer cliente</button>
      </div>
    `;
    return;
  }

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>No se encontraron clientes</strong>
        <p>Probá con otro nombre o cambiá el filtro seleccionado.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = filtered
    .map(({ client, summary }) => {
      const latestSale = getLatestSale(client);
      const salesCount = Array.isArray(client.sales) ? client.sales.length : 0;
      const allItemNames = (client.sales || []).flatMap((s) =>
        (s.items || []).map((i) => `${i.quantity > 1 ? `${i.quantity}x ` : ''}${i.description}`)
      );
      const productsPreview = allItemNames.length
        ? `${salesCount > 1 ? `(${salesCount} compras) ` : ''}${allItemNames.join(', ')}`
        : 'Sin productos registrados';

      const statusText =
        summary.status === 'vencido'
          ? `Pasó el mes${summary.maxOverdueDays > 0 ? ` (+${summary.maxOverdueDays}d)` : ''}`
          : summary.status === 'proximo'
          ? 'Vence pronto'
          : summary.status === 'al_dia'
          ? `Próx: ${formatDateShort(summary.nextDueDate)}`
          : 'Saldado';

      const displayDate = sortOrder === 'asc'
        ? getClientEarliestDate(client)
        : (latestSale?.date || client.createdAt);
      const isExpanded = expandedClientIds.has(client.id);
      const owesBalance = summary.totalBalance > 0;
      const rightIndicatorHtml = owesBalance
        ? `<strong class="account-debt-number">${esc(formatMoney(summary.totalBalance, cur))}</strong>`
        : `<span class="account-tag tag-al-dia">Al día</span>`;

      return `
        <article class="client-card ${isExpanded ? 'expanded' : ''}">
          <div class="client-card-top" data-action="toggle-client" data-client-id="${esc(client.id)}" role="button" tabindex="0" aria-expanded="${isExpanded}">
            <div>
              <h3 class="client-name">${esc(client.name)}</h3>
              <p class="client-phone">${esc(client.phone || 'Sin teléfono')} · ${esc(formatDateShort(displayDate))}</p>
            </div>
            <div class="client-card-top-right">
              ${rightIndicatorHtml}
              <span class="client-expand-chevron" aria-hidden="true">${ICONS.chevronDown}</span>
            </div>
          </div>

          <div class="client-card-details ${isExpanded ? '' : 'hidden'}">
            <div class="client-expanded-status">
              <span class="text-muted" style="margin:0;">Estado de la cuenta</span>
              <span class="status-pill status-${summary.status}">${esc(statusText)}</span>
            </div>

            <p class="client-products-preview">
              ${ICONS.bag} <span>${esc(productsPreview)}</span>
            </p>

            <div class="client-amounts-grid">
              <div class="amount-cell">
                <span>Total compra</span>
                <strong>${esc(formatMoney(summary.totalBought, cur))}</strong>
              </div>
              <div class="amount-cell">
                <span>Pagado</span>
                <strong class="text-success">${esc(formatMoney(summary.totalPaid, cur))}</strong>
              </div>
              <div class="amount-cell">
                <span>Saldo a pagar</span>
                <strong class="${summary.totalBalance > 0 ? 'text-danger' : 'text-success'}">
                  ${esc(formatMoney(summary.totalBalance, cur))}
                </strong>
              </div>
            </div>

            <div class="client-card-actions">
              ${
                summary.totalBalance > 0 && latestSale
                  ? `<button class="btn btn-primary btn-sm" type="button" data-action="open-payment" data-client-id="${esc(client.id)}" data-sale-id="${esc(latestSale.id)}">${ICONS.dollar} Pago</button>`
                  : ''
              }
              <button class="btn btn-outline btn-sm" type="button" data-action="new-sale-for-client" data-client-id="${esc(client.id)}">${ICONS.plus} Compra</button>
              ${
                latestSale
                  ? `<button class="btn btn-outline btn-sm" type="button" data-action="pdf-client" data-client-id="${esc(client.id)}">${ICONS.pdf} ${salesCount > 1 ? `PDF / Unificar (${salesCount})` : 'Recibo PDF'}</button>`
                  : ''
              }
              <button class="btn btn-whatsapp btn-sm" type="button" data-action="whatsapp-client" data-client-id="${esc(client.id)}">${ICONS.whatsapp} WhatsApp</button>
              <button class="btn btn-ghost btn-sm" type="button" data-action="open-detail" data-client-id="${esc(client.id)}">${ICONS.eye} Ver</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

function renderAlertsTab(todayIso, cur) {
  const notifCard = document.getElementById('notifCard');
  if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') {
    notifCard.classList.remove('hidden');
  } else {
    notifCard.classList.add('hidden');
  }

  const alertRows = [];
  for (const client of state.clients) {
    for (const sale of client.sales || []) {
      const due = getSaleDueInfo(sale, todayIso);
      if (due.status === 'vencido' || due.status === 'proximo') {
        alertRows.push({ client, sale, due });
      }
    }
  }

  alertRows.sort((a, b) => {
    if (a.due.status !== b.due.status) return a.due.status === 'vencido' ? -1 : 1;
    return b.due.daysOverdue - a.due.daysOverdue;
  });

  const container = document.getElementById('alertsList');
  if (alertRows.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <strong>Todo al día</strong>
        <p>No tenés clientes con el mes cumplido para avisar hoy.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = alertRows
    .map(({ client, sale, due }) => {
      const products = (sale.items || []).map((i) => i.description).join(', ');
      const sentToday = sale.lastReminderSentAt === todayIso;
      return `
        <article class="client-card">
          <div class="client-card-top" data-action="open-detail" data-client-id="${esc(client.id)}">
            <div>
              <h3 class="client-name">${esc(client.name)}</h3>
              <p class="client-phone">${esc(client.phone || 'Sin teléfono')} · Último mov: ${esc(formatDateShort(due.lastDate))}</p>
            </div>
            <span class="status-pill status-${due.status}">${esc(due.label)}</span>
          </div>
          <p class="client-products-preview">${ICONS.bag} <span>${esc(products)}</span></p>
          <div class="client-amounts-grid">
            <div class="amount-cell">
              <span>Total</span>
              <strong>${esc(formatMoney(getSaleTotal(sale), cur))}</strong>
            </div>
            <div class="amount-cell">
              <span>Pagado</span>
              <strong class="text-success">${esc(formatMoney(getSalePaid(sale), cur))}</strong>
            </div>
            <div class="amount-cell">
              <span>Saldo pendiente</span>
              <strong class="text-danger">${esc(formatMoney(due.balance, cur))}</strong>
            </div>
          </div>
          ${sentToday ? `<p class="text-muted">Aviso enviado hoy (${esc(formatDateShort(todayIso))})</p>` : ''}
          <div class="client-card-actions">
            <button class="btn btn-whatsapp btn-sm" type="button" data-action="whatsapp-sale" data-client-id="${esc(client.id)}" data-sale-id="${esc(sale.id)}">
              ${ICONS.whatsapp} Enviar WhatsApp
            </button>
            <button class="btn btn-primary btn-sm" type="button" data-action="open-payment" data-client-id="${esc(client.id)}" data-sale-id="${esc(sale.id)}">
              ${ICONS.dollar} Registrar pago
            </button>
            <button class="btn btn-outline btn-sm" type="button" data-action="pdf-sale" data-client-id="${esc(client.id)}" data-sale-id="${esc(sale.id)}">
              ${ICONS.pdf} ${(client.sales || []).length > 1 ? 'PDF / Unificar' : 'Recibo PDF'}
            </button>
          </div>
        </article>
      `;
    })
    .join('');
}

const WHEEL_COLORS = ['#059669', '#2563eb', '#d97706', '#7c3aed', '#0891b2', '#64748b'];

function renderSingleGaugeWheel({ title, valueText, subText, percent, color, amountClass = '' }) {
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  const r = 48;
  const circ = 2 * Math.PI * r;
  const dash = (clamped / 100) * circ;
  return `
    <div class="wheel-kpi-card">
      <div class="wheel-ring-wrap">
        <svg class="wheel-svg" viewBox="0 0 120 120" aria-hidden="true">
          <circle cx="60" cy="60" r="${r}" fill="none" stroke="#e2e8f0" stroke-width="12" />
          <circle cx="60" cy="60" r="${r}" fill="none" stroke="${esc(color)}" stroke-width="12"
            stroke-dasharray="${dash.toFixed(2)} ${circ.toFixed(2)}" stroke-linecap="round" />
        </svg>
        <div class="wheel-center">
          <span class="wheel-center-pct">${clamped}%</span>
          <strong class="wheel-center-val ${esc(amountClass)}">${esc(valueText)}</strong>
        </div>
      </div>
      <div class="wheel-kpi-title">${esc(title)}</div>
      <div class="wheel-kpi-sub">${esc(subText)}</div>
    </div>
  `;
}

function renderDonutWheel(segments, centerTop, centerMain, emptyMessage) {
  const total = segments.reduce((sum, s) => sum + Math.max(0, Number(s.value) || 0), 0);
  if (total <= 0) {
    return `<p class="text-muted">${esc(emptyMessage)}</p>`;
  }

  const r = 48;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  const arcsHtml = segments
    .filter((s) => s.value > 0)
    .map((s) => {
      const len = (s.value / total) * circ;
      const arc = `<circle cx="60" cy="60" r="${r}" fill="none" stroke="${esc(s.color)}" stroke-width="14"
        stroke-dasharray="${len.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" />`;
      offset += len;
      return arc;
    })
    .join('');

  const legendHtml = segments
    .filter((s) => s.value > 0)
    .map((s) => {
      const pct = Math.round((s.value / total) * 100);
      return `
        <div class="legend-item">
          <div class="legend-left">
            <span class="legend-dot" style="background:${esc(s.color)}"></span>
            <span>${esc(s.label)} (${pct}%)</span>
          </div>
          <strong>${esc(s.displayValue)}</strong>
        </div>
      `;
    })
    .join('');

  return `
    <div class="donut-wrap">
      <svg class="wheel-svg" viewBox="0 0 120 120" aria-hidden="true">
        <circle cx="60" cy="60" r="${r}" fill="none" stroke="#e2e8f0" stroke-width="14" />
        ${arcsHtml}
      </svg>
      <div class="donut-center-text">
        <span>${esc(centerTop)}</span>
        <strong>${esc(centerMain)}</strong>
      </div>
    </div>
    <div class="donut-legend">${legendHtml}</div>
  `;
}

function getCurrentExportFilter() {
  return {
    mode: exportMode,
    month: exportMonth || balanceYearMonth,
    day: exportDay || toIsoDate(),
    fromDate: exportFromDate || toIsoDate(),
    toDate: exportToDate || exportFromDate || toIsoDate(),
    year: exportYear || String(new Date().getFullYear()),
  };
}

function renderExportBalanceControls(todayIso, cur) {
  document.querySelectorAll('.exp-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.expMode === exportMode);
  });

  document.getElementById('expModeMonthWrap').classList.toggle('hidden', exportMode !== 'month');
  document.getElementById('expModeDayWrap').classList.toggle('hidden', exportMode !== 'day');
  document.getElementById('expModeDateWrap').classList.toggle('hidden', exportMode !== 'date');
  document.getElementById('expModeYearWrap').classList.toggle('hidden', exportMode !== 'year');

  document.getElementById('expMonthInput').value = exportMonth;
  document.getElementById('expDayInput').value = exportDay;
  document.getElementById('expFromDate').value = exportFromDate;
  document.getElementById('expToDate').value = exportToDate;

  const yearSet = new Set();
  const currentY = new Date().getFullYear();
  for (let y = currentY; y >= currentY - 4; y--) {
    yearSet.add(String(y));
  }
  for (const c of state.clients) {
    if (c.createdAt) yearSet.add(c.createdAt.slice(0, 4));
    for (const s of c.sales || []) {
      if (s.date) yearSet.add(s.date.slice(0, 4));
      for (const p of s.payments || []) {
        if (p.date) yearSet.add(p.date.slice(0, 4));
      }
    }
  }
  const years = Array.from(yearSet).filter((y) => /^\d{4}$/.test(y)).sort().reverse();
  const yearSelect = document.getElementById('expYearSelect');
  yearSelect.innerHTML = years.map((y) => `<option value="${esc(y)}">Año ${esc(y)}</option>`).join('');
  if (!years.includes(exportYear)) exportYear = years[0] || String(currentY);
  yearSelect.value = exportYear;

  const rep = calculatePeriodBalance(state.clients, getCurrentExportFilter(), todayIso);
  document.getElementById('expLivePreview').textContent =
    `${rep.periodLabel} · Cobrado: ${formatMoney(rep.collected, cur)} (${rep.paymentsCount} cobro${rep.paymentsCount === 1 ? '' : 's'}) · Te deben: ${formatMoney(rep.totalOwedAllClients, cur)}`;
}

function renderBalanceTab(todayIso, cur) {
  const bal = calculateBusinessBalance(state.clients, balanceYearMonth, todayIso);
  renderExportBalanceControls(todayIso, cur);

  document.getElementById('balanceMonthLabel').textContent = formatMonthLabel(balanceYearMonth);
  document.getElementById('balMonthSales').textContent = formatMoney(bal.monthSalesTotal, cur);
  document.getElementById('balOverdueCount').textContent =
    `${bal.overdueClientsCount} cliente${bal.overdueClientsCount === 1 ? '' : 's'}`;

  const portfolioBase = bal.monthCollected + bal.totalOwedAllClients;
  const collectedPct = portfolioBase > 0 ? Math.round((bal.monthCollected / portfolioBase) * 100) : 0;
  const owedPct = portfolioBase > 0 ? Math.round((bal.totalOwedAllClients / portfolioBase) * 100) : 0;

  // Dos ruedas principales
  document.getElementById('balMainWheels').innerHTML =
    renderSingleGaugeWheel({
      title: 'Te pagaron en el mes',
      valueText: formatMoney(bal.monthCollected, cur),
      subText: `${bal.monthPaymentsCount} cobro${bal.monthPaymentsCount === 1 ? '' : 's'} (${bal.monthInitialCount} señas · ${bal.monthInstallmentsCount} pagos)`,
      percent: collectedPct,
      color: '#059669',
      amountClass: 'text-success',
    }) +
    renderSingleGaugeWheel({
      title: 'Te deben todos',
      valueText: formatMoney(bal.totalOwedAllClients, cur),
      subText: `${bal.debtorsCount} cliente${bal.debtorsCount === 1 ? '' : 's'} con saldo`,
      percent: owedPct,
      color: '#dc2626',
      amountClass: 'text-danger',
    });

  // Rueda comparativa Cobrado vs Te deben
  document.getElementById('balCompareWheel').innerHTML = renderDonutWheel(
    [
      {
        label: 'Pagado en el mes',
        value: bal.monthCollected,
        displayValue: formatMoney(bal.monthCollected, cur),
        color: '#059669',
      },
      {
        label: 'Te deben todos',
        value: bal.totalOwedAllClients,
        displayValue: formatMoney(bal.totalOwedAllClients, cur),
        color: '#dc2626',
      },
    ],
    'Total cartera',
    formatMoney(portfolioBase, cur),
    `Todavía no hay cobros ni saldos pendientes en ${formatMonthLabel(balanceYearMonth)}.`
  );

  // Rueda por forma de pago
  const methodSegments = bal.methodBreakdown.map((row, idx) => ({
    label: row.method,
    value: row.amount,
    displayValue: formatMoney(row.amount, cur),
    color: WHEEL_COLORS[idx % WHEEL_COLORS.length],
  }));
  document.getElementById('balMethodBreakdown').innerHTML = renderDonutWheel(
    methodSegments,
    'Cobrado',
    formatMoney(bal.monthCollected, cur),
    `No hay cobros registrados en ${formatMonthLabel(balanceYearMonth)}.`
  );

  // Rueda de estado de todos los clientes
  let cOverdue = 0;
  let cOnTrack = 0;
  let cPaid = 0;
  for (const c of state.clients) {
    const st = getClientSummary(c, todayIso).status;
    if (st === 'vencido') cOverdue += 1;
    else if (st === 'saldado') cPaid += 1;
    else cOnTrack += 1;
  }
  document.getElementById('balClientsWheel').innerHTML = renderDonutWheel(
    [
      { label: 'Pasó el mes', value: cOverdue, displayValue: `${cOverdue}`, color: '#dc2626' },
      { label: 'Al día / Próx.', value: cOnTrack, displayValue: `${cOnTrack}`, color: '#2563eb' },
      { label: 'Saldados', value: cPaid, displayValue: `${cPaid}`, color: '#059669' },
    ],
    'Clientes',
    String(state.clients.length),
    'Todavía no tenés clientes cargados.'
  );

  // Lista de cobros del mes
  const paymentsEl = document.getElementById('balMonthPaymentsList');
  if (bal.monthPaymentsList.length === 0) {
    paymentsEl.innerHTML = `<p class="text-muted">Todavía no cobraste pagos en este mes.</p>`;
  } else {
    paymentsEl.innerHTML = bal.monthPaymentsList
      .map((item) => {
        const tag = item.payment.isInitial ? 'Entrega inicial' : item.payment.note || 'Pago mensual';
        return `
          <div class="compact-row" data-action="open-detail" data-client-id="${esc(item.clientId)}">
            <div class="compact-row-main">
              <strong>${esc(item.clientName)}</strong>
              <span>${esc(formatDateShort(item.date))} · ${esc(tag)} · ${esc(item.method)}</span>
            </div>
            <strong class="text-success">+${esc(formatMoney(item.amount, cur))}</strong>
          </div>
        `;
      })
      .join('');
  }

  // Lista de deudores
  const debtorsEl = document.getElementById('balDebtorsList');
  if (bal.debtorsList.length === 0) {
    debtorsEl.innerHTML = `<p class="text-muted">Ningún cliente te debe saldo en este momento.</p>`;
  } else {
    debtorsEl.innerHTML = bal.debtorsList
      .map((item) => {
        const statusLabel = item.status === 'vencido' ? 'Pasó el mes' : `Próx: ${formatDateShort(item.nextDueDate)}`;
        return `
          <div class="compact-row" data-action="open-detail" data-client-id="${esc(item.client.id)}">
            <div class="compact-row-main">
              <strong>${esc(item.client.name)}</strong>
              <span>${esc(item.client.phone || 'Sin teléfono')} · ${esc(statusLabel)}</span>
            </div>
            <strong class="text-danger">${esc(formatMoney(item.balance, cur))}</strong>
          </div>
        `;
      })
      .join('');
  }
}

function renderTrashSection() {
  const trash = Array.isArray(state.trash) ? state.trash : [];
  const cur = state.settings.currencySymbol || '$';
  const todayIso = toIsoDate();

  const badge = document.getElementById('trashCountBadge');
  if (badge) {
    badge.textContent = `${trash.length} cliente${trash.length === 1 ? '' : 's'}`;
  }

  const retentionSelect = document.getElementById('setTrashRetentionDays');
  if (retentionSelect) {
    const days = Number(state.settings.trashRetentionDays ?? 30);
    retentionSelect.value = String([0, 7, 15, 30, 60, 90].includes(days) ? days : 30);
  }

  const emptyBtn = document.getElementById('btnEmptyTrash');
  if (emptyBtn) {
    emptyBtn.classList.toggle('hidden', trash.length === 0);
  }

  const listEl = document.getElementById('trashList');
  if (!listEl) return;

  if (trash.length === 0) {
    listEl.innerHTML = `<div class="trash-empty-msg">La papelera está vacía.</div>`;
    return;
  }

  listEl.innerHTML = trash
    .map((item) => {
      const summary = getClientSummary(item, todayIso);
      const debtBadge =
        summary.totalBalance > 0
          ? `<strong class="account-debt-number">${esc(formatMoney(summary.totalBalance, cur))}</strong>`
          : `<span class="account-tag tag-al-dia">Al día</span>`;

      return `
        <div class="trash-item-card">
          <div class="trash-item-top">
            <div>
              <strong>${esc(item.name)}</strong>
              <div class="trash-item-meta">
                ${esc(item.phone || 'Sin teléfono')} · Eliminado: ${esc(formatDateShort(item.deletedAt || todayIso))}
              </div>
            </div>
            ${debtBadge}
          </div>

          <div class="trash-date-row">
            <label for="purge_${esc(item.id)}">Se borra el:</label>
            <input
              id="purge_${esc(item.id)}"
              type="date"
              class="trash-purge-date-input"
              data-trash-id="${esc(item.id)}"
              value="${esc(item.purgeAt || '')}"
            />
          </div>

          <div class="btn-row-2" style="margin-top:0;">
            <button type="button" class="btn btn-primary btn-sm" data-action="restore-trash" data-client-id="${esc(item.id)}">
              ${ICONS.restore} Restaurar
            </button>
            <button type="button" class="btn btn-danger-outline btn-sm" data-action="purge-trash" data-client-id="${esc(item.id)}">
              ${ICONS.trash} Borrar ahora
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderCloudSyncStatus() {
  const session = loadSupabaseSession();
  const meta = loadSyncMeta();
  const pill = document.getElementById('cloudStatusPill');
  const authBox = document.getElementById('cloudAuthBox');
  const connBox = document.getElementById('cloudConnectedBox');
  const gearDot = document.getElementById('cloudGearDot');
  const detailEl = document.getElementById('cloudSyncDetailText');

  if (!session) {
    if (pill) {
      pill.textContent = 'Sin sesión';
      pill.className = 'status-pill status-al_dia';
    }
    authBox?.classList.remove('hidden');
    connBox?.classList.add('hidden');
    gearDot?.classList.add('hidden');
    return;
  }

  authBox?.classList.add('hidden');
  connBox?.classList.remove('hidden');
  gearDot?.classList.remove('hidden');
  const emailEl = document.getElementById('cloudUserEmail');
  if (emailEl) emailEl.textContent = session.user?.email || 'Cuenta activa';

  if (cloudSyncState === 'syncing') {
    if (pill) {
      pill.textContent = 'Sincronizando...';
      pill.className = 'status-pill status-al_dia';
    }
    gearDot?.classList.remove('warn');
    if (detailEl) {
      detailEl.textContent = 'Actualizando datos con Supabase...';
      detailEl.className = 'cloud-sync-detail';
    }
  } else if (cloudSyncState === 'missing_tables') {
    if (pill) {
      pill.textContent = 'Falta tabla SQL';
      pill.className = 'status-pill status-proximo';
    }
    gearDot?.classList.add('warn');
    if (detailEl) {
      detailEl.textContent = cloudSyncErrorText || 'Pegá el código SQL de abajo en Supabase → SQL Editor.';
      detailEl.className = 'cloud-sync-detail warn';
    }
  } else if (cloudSyncState === 'offline') {
    if (pill) {
      pill.textContent = 'Modo sin señal';
      pill.className = 'status-pill status-proximo';
    }
    gearDot?.classList.add('warn');
    if (detailEl) {
      detailEl.textContent = 'Guardado en este dispositivo. Se sincronizará cuando vuelva internet.';
      detailEl.className = 'cloud-sync-detail warn';
    }
  } else if (cloudSyncState === 'error') {
    if (pill) {
      pill.textContent = 'Error sync';
      pill.className = 'status-pill status-vencido';
    }
    gearDot?.classList.add('warn');
    if (detailEl) {
      detailEl.textContent = cloudSyncErrorText || 'No se pudo sincronizar. Tocá "Sincronizar ahora".';
      detailEl.className = 'cloud-sync-detail warn';
    }
  } else {
    if (pill) {
      pill.textContent = 'Conectado';
      pill.className = 'status-pill status-saldado';
    }
    gearDot?.classList.remove('warn');
    if (detailEl) {
      if (meta.lastSyncedAt) {
        const timeStr = new Date(meta.lastSyncedAt).toLocaleTimeString('es-AR', {
          hour: '2-digit',
          minute: '2-digit',
        });
        detailEl.textContent = `Sincronizado con la nube (${timeStr}) · ${state.clients.length} clientes`;
      } else {
        detailEl.textContent = 'Sesión activa · Tocá "Sincronizar ahora"';
      }
      detailEl.className = 'cloud-sync-detail';
    }
  }
}

function renderSettingsTab() {
  const s = state.settings;
  document.getElementById('setBusinessName').value = s.businessName || '';
  document.getElementById('setBusinessPhone').value = s.businessPhone || '';
  document.getElementById('setCurrencySymbol').value = s.currencySymbol || '$';
  document.getElementById('setReceiptFooter').value = s.receiptFooter || '';
  document.getElementById('setCountryCode').value = s.countryCode || '';
  document.getElementById('setWhatsappTemplate').value = s.whatsappTemplate || '';
  document.getElementById('setNotificationsEnabled').checked = Boolean(s.notificationsEnabled);
  renderCloudSyncStatus();
  renderTrashSection();
}

/* ==================== MODAL NUEVA VENTA / CLIENTE ==================== */

function addSaleItemRow(description = '', quantity = 1, unitPrice = '') {
  const container = document.getElementById('saleItemsContainer');
  const row = document.createElement('div');
  row.className = 'sale-item-row';
  row.innerHTML = `
    <div class="sale-item-top">
      <input type="text" class="item-desc" placeholder="Producto que se llevó (ej. Remera)" value="${esc(description)}" required />
      <button type="button" class="btn btn-ghost btn-xs btn-remove-item" title="Quitar producto">${ICONS.close}</button>
    </div>
    <div class="sale-item-bottom">
      <input type="number" class="item-qty" min="1" step="1" value="${esc(quantity)}" aria-label="Cantidad" required />
      <input type="number" class="item-price" min="0" step="0.01" placeholder="Precio unitario" value="${esc(unitPrice)}" aria-label="Precio" required />
      <span class="item-subtotal-pill">$0</span>
    </div>
  `;
  container.appendChild(row);
  updateSaleLiveSummary();
}

function readSaleFormItems() {
  const rows = Array.from(document.querySelectorAll('#saleItemsContainer .sale-item-row'));
  return rows.map((row) => {
    const description = row.querySelector('.item-desc').value.trim();
    const quantity = Math.max(1, Number(row.querySelector('.item-qty').value) || 1);
    const unitPrice = Math.max(0, Number(row.querySelector('.item-price').value) || 0);
    return { description, quantity, unitPrice };
  });
}

function updateSaleLiveSummary() {
  const cur = state.settings.currencySymbol || '$';
  const rows = Array.from(document.querySelectorAll('#saleItemsContainer .sale-item-row'));
  let total = 0;

  for (const row of rows) {
    const qty = Math.max(1, Number(row.querySelector('.item-qty').value) || 1);
    const price = Math.max(0, Number(row.querySelector('.item-price').value) || 0);
    const sub = roundMoney(qty * price);
    total = roundMoney(total + sub);
    row.querySelector('.item-subtotal-pill').textContent = formatMoney(sub, cur);
  }

  const deposit = Math.max(0, Number(document.getElementById('saleDeposit').value) || 0);
  const balance = roundMoney(Math.max(0, total - deposit));

  document.getElementById('liveSaleTotal').textContent = formatMoney(total, cur);
  document.getElementById('liveSaleDeposit').textContent = formatMoney(deposit, cur);
  document.getElementById('liveSaleBalance').textContent = formatMoney(balance, cur);
}

function populatePaymentSelect(selectEl, selectedValue = 'Efectivo') {
  selectEl.innerHTML = PAYMENT_METHODS.map(
    (m) => `<option value="${esc(m)}" ${m === selectedValue ? 'selected' : ''}>${esc(m)}</option>`
  ).join('');
}

function renderExistingClientsList(filterText = '') {
  const container = document.getElementById('saleExistingResults');
  const hiddenInput = document.getElementById('saleExistingClientId');
  const query = String(filterText || '').trim();
  const selectedId = hiddenInput.value;

  if (!query) {
    const preselected = selectedId ? findClient(selectedId) : null;
    const recentList = [...state.clients]
      .sort((a, b) => {
        if (preselected && a.id === preselected.id) return -1;
        if (preselected && b.id === preselected.id) return 1;
        const da = getClientLatestDate(a);
        const db = getClientLatestDate(b);
        if (da !== db) return da > db ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 20);

    if (recentList.length === 0) {
      container.innerHTML = '';
      return;
    }

    if (!preselected) {
      hiddenInput.value = recentList[0].id;
    }

    const currentSelected = hiddenInput.value;
    container.innerHTML = recentList
      .map((c) => {
        const isSelected = c.id === currentSelected;
        return `
          <button type="button" class="existing-client-option ${isSelected ? 'selected' : ''}" data-pick-existing="${esc(c.id)}">
            <div>
              <strong>${esc(c.name)}</strong>
              <small>${esc(c.phone || 'Sin celular')}</small>
            </div>
            <span>${isSelected ? 'Seleccionado' : 'Elegir'}</span>
          </button>
        `;
      })
      .join('');
    return;
  }

  const sorted = [...state.clients]
    .filter((c) => matchesClientSearch(c, query))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (sorted.length === 0) {
    hiddenInput.value = '';
    container.innerHTML = `<p class="text-muted">No se encontró ningún cliente con "${esc(query)}".</p>`;
    return;
  }

  if (!sorted.some((c) => c.id === selectedId)) {
    hiddenInput.value = sorted[0].id;
  }

  const currentSelected = hiddenInput.value;
  container.innerHTML = sorted
    .map((c) => {
      const isSelected = c.id === currentSelected;
      return `
        <button type="button" class="existing-client-option ${isSelected ? 'selected' : ''}" data-pick-existing="${esc(c.id)}">
          <div>
            <strong>${esc(c.name)}</strong>
            <small>${esc(c.phone || 'Sin celular')}</small>
          </div>
          <span>${isSelected ? 'Seleccionado' : 'Elegir'}</span>
        </button>
      `;
    })
    .join('');
}

function setSaleClientMode(mode) {
  saleClientMode = mode;
  document.querySelectorAll('#saleClientModeWrap .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.clientMode === mode);
  });
  const isExisting = mode === 'existing' && state.clients.length > 0;
  document.getElementById('existingClientWrap').classList.toggle('hidden', !isExisting);
  document.getElementById('newClientFields').classList.toggle('hidden', isExisting);
  document.getElementById('saleClientName').required = !isExisting;
  document.getElementById('saleClientPhone').required = !isExisting;
  if (isExisting) {
    renderExistingClientsList(document.getElementById('saleExistingSearch').value);
  }
}

function openChoiceModal() {
  const hasClients = state.clients.length > 0;
  const existingBtn = document.getElementById('btnChoiceExistingClient');
  const hint = document.getElementById('choiceExistingHint');
  existingBtn.disabled = !hasClients;
  hint.textContent = hasClients
    ? 'Buscar cliente guardado por nombre o celular'
    : 'Todavía no hay clientes guardados';
  openModal('modalChoice');
}

function openNewSaleModal(preselectedClientId = null, forcedMode = null) {
  const todayIso = toIsoDate();
  document.getElementById('saleForm').reset();
  document.getElementById('saleDate').value = todayIso;
  document.getElementById('saleNextDueDate').value = addOneMonth(todayIso);
  document.getElementById('saleDeposit').value = '0';
  document.getElementById('saleExistingSearch').value = '';

  populatePaymentSelect(document.getElementById('salePaymentMethod'));

  const hiddenClient = document.getElementById('saleExistingClientId');
  hiddenClient.value = '';

  document.getElementById('saleClientModeWrap').classList.toggle('hidden', state.clients.length === 0);

  if (preselectedClientId && state.clients.some((c) => c.id === preselectedClientId)) {
    hiddenClient.value = preselectedClientId;
    setSaleClientMode('existing');
  } else if (forcedMode === 'existing' && state.clients.length > 0) {
    setSaleClientMode('existing');
  } else {
    setSaleClientMode('new');
  }

  document.getElementById('saleItemsContainer').innerHTML = '';
  addSaleItemRow('', 1, '');
  openModal('modalSale');
}

/* ==================== MODAL REGISTRAR PAGO MENSUAL ==================== */

const CUOTA_LABELS = ['Cuota 1', 'Cuota 2', 'Cuota 3', 'Cuota 4', 'Cuota 5', 'Cuota 6'];

function syncCuotaChipsWithNote(forceCustomActive = false) {
  const currentVal = document.getElementById('payNote').value.trim();
  const isStandardCuota = CUOTA_LABELS.includes(currentVal);
  document.querySelectorAll('#payCuotasPicker .cuota-chip').forEach((chip) => {
    if (chip.dataset.cuota === '__custom__') {
      chip.classList.toggle('active', forceCustomActive || (!isStandardCuota && currentVal.length > 0));
    } else {
      chip.classList.toggle('active', !forceCustomActive && chip.dataset.cuota === currentVal);
    }
  });
}

function openPaymentModal(clientId, saleId) {
  const client = findClient(clientId);
  const sale = findSale(client, saleId);
  if (!client || !sale) return;

  const cur = state.settings.currencySymbol || '$';
  const balance = getSaleBalance(sale);

  document.getElementById('payClientId').value = client.id;
  document.getElementById('paySaleId').value = sale.id;
  document.getElementById('payClientName').textContent = client.name;
  document.getElementById('payCurrentBalance').textContent = `Saldo actual: ${formatMoney(balance, cur)}`;
  document.getElementById('payAmount').value = '';
  document.getElementById('payAmount').max = String(balance);
  document.getElementById('payDate').value = toIsoDate();

  // Sugerir automáticamente la próxima cuota (entre Cuota 1 y Cuota 6)
  const priorPaymentsCount = Array.isArray(sale.payments) ? sale.payments.length : 0;
  const suggestedNum = Math.min(6, Math.max(1, priorPaymentsCount + 1));
  document.getElementById('payNote').value = `Cuota ${suggestedNum}`;
  syncCuotaChipsWithNote();

  populatePaymentSelect(document.getElementById('payMethod'), sale.paymentMethod || 'Efectivo');

  updatePaymentLivePreview();
  openModal('modalPayment');
}

function updatePaymentLivePreview() {
  const cur = state.settings.currencySymbol || '$';
  const client = findClient(document.getElementById('payClientId').value);
  const sale = findSale(client, document.getElementById('paySaleId').value);
  if (!sale) return;
  const currentBal = getSaleBalance(sale);
  const amount = Math.max(0, Number(document.getElementById('payAmount').value) || 0);
  const nextBal = roundMoney(Math.max(0, currentBal - amount));
  const el = document.getElementById('livePayNewBalance');
  el.textContent = nextBal === 0 ? `${formatMoney(0, cur)} (¡Cuenta saldada!)` : formatMoney(nextBal, cur);
  el.className = nextBal === 0 ? 'text-success' : 'text-danger';
}

/* ==================== MODAL DETALLE DEL CLIENTE ==================== */

function renderDetailModal(clientId) {
  const client = findClient(clientId);
  if (!client) return;
  currentDetailClientId = clientId;

  const cur = state.settings.currencySymbol || '$';
  const todayIso = toIsoDate();
  const summary = getClientSummary(client, todayIso);

  document.getElementById('modalDetailTitle').textContent = client.name;

  const salesHtml = [...(client.sales || [])]
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .map((sale) => {
      const total = getSaleTotal(sale);
      const paid = getSalePaid(sale);
      const due = getSaleDueInfo(sale, todayIso);
      const initialDeposit = getSaleInitialDeposit(sale);
      const monthlyGroups = getMonthlyPaymentsBreakdown(sale.payments);

      const itemsRows = (sale.items || [])
        .map((it) => {
          const qty = Number(it.quantity) || 1;
          const unit = Number(it.unitPrice) || 0;
          return `
            <tr>
              <td>${esc(it.description)}${qty > 1 ? ` (x${qty})` : ''}</td>
              <td>${esc(formatMoney(qty * unit, cur))}</td>
            </tr>
          `;
        })
        .join('');

      const monthlySummaryHtml =
        monthlyGroups.length > 0
          ? `<div class="payments-history">
              <strong style="font-size:13px;">Cuánto pagó cada mes</strong>
              ${monthlyGroups
                .map(
                  (g) => `
                  <div class="payment-history-row">
                    <span>${esc(formatMonthLabel(g.yearMonth))} (${g.count} ${g.count === 1 ? 'pago' : 'pagos'})</span>
                    <strong class="text-success">${esc(formatMoney(g.total, cur))}</strong>
                  </div>
                `
                )
                .join('')}
            </div>`
          : '';

      const paymentsRows = (sale.payments || [])
        .map(
          (p) => `
          <div class="payment-history-row">
            <div>
              <strong>${esc(formatDateShort(p.date))}</strong> ·
              <span>${esc(p.isInitial ? 'Entrega inicial' : p.note || 'Pago mensual')} (${esc(p.method || sale.paymentMethod)})</span>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <strong class="text-success">${esc(formatMoney(p.amount, cur))}</strong>
              ${
                !p.isInitial
                  ? `<button type="button" class="btn btn-ghost btn-xs" data-action="delete-payment" data-client-id="${esc(client.id)}" data-sale-id="${esc(sale.id)}" data-payment-id="${esc(p.id)}" title="Borrar pago">${ICONS.close}</button>`
                  : ''
              }
            </div>
          </div>
        `
        )
        .join('');

      return `
        <div class="detail-sale-card">
          <div class="detail-sale-head">
            <div>
              <strong>Compra del ${esc(formatDateShort(sale.date))}</strong>
              <div class="text-muted">Recibo N° ${esc(sale.receiptNumber || '-')} · ${esc(sale.paymentMethod || 'Efectivo')}</div>
            </div>
            <span class="status-pill status-${due.status}">${esc(due.label)}</span>
          </div>

          <table class="detail-items-table">
            <thead>
              <tr><th>Productos</th><th>Precio</th></tr>
            </thead>
            <tbody>${itemsRows}</tbody>
          </table>

          <div class="client-amounts-grid">
            <div class="amount-cell">
              <span>Total</span>
              <strong>${esc(formatMoney(total, cur))}</strong>
            </div>
            <div class="amount-cell">
              <span>Dejó inicial / Pagado</span>
              <strong class="text-success">${esc(formatMoney(initialDeposit, cur))} / ${esc(formatMoney(paid, cur))}</strong>
            </div>
            <div class="amount-cell">
              <span>Saldo p/ otro mes</span>
              <strong class="${due.balance > 0 ? 'text-danger' : 'text-success'}">${esc(formatMoney(due.balance, cur))}</strong>
            </div>
          </div>

          ${monthlySummaryHtml}

          <div class="payments-history">
            <strong style="font-size:13px;">Historial de movimientos</strong>
            ${paymentsRows || '<p class="text-muted">Sin entregas registradas.</p>'}
          </div>

          <div class="client-card-actions" style="margin-top:12px;">
            ${
              due.balance > 0
                ? `<button type="button" class="btn btn-primary btn-sm" data-action="open-payment" data-client-id="${esc(client.id)}" data-sale-id="${esc(sale.id)}">${ICONS.dollar} Registrar pago</button>`
                : ''
            }
            <button type="button" class="btn btn-outline btn-sm" data-action="pdf-sale" data-client-id="${esc(client.id)}" data-sale-id="${esc(sale.id)}">${ICONS.pdf} ${(client.sales || []).length > 1 ? 'Recibo PDF / Unificar' : 'Recibo PDF'}</button>
          </div>
        </div>
      `;
    })
    .join('');

  const duplicates = findDuplicateClientsFor(client);
  const dupSalesCount = duplicates.reduce((sum, d) => sum + (d.sales?.length || 0), 0);
  const duplicateBannerHtml =
    duplicates.length > 0
      ? `<div class="pdf-merge-notice">
          <strong>Detectamos ${duplicates.length === 1 ? 'otra ficha' : `${duplicates.length} otras fichas`} de este mismo cliente (${dupSalesCount} ${dupSalesCount === 1 ? 'compra' : 'compras'})</strong>
          <p>Podés unirlas en una sola cuenta para unificar todos sus recibos en un único PDF.</p>
          <button type="button" class="btn btn-warning btn-sm" data-action="merge-duplicate-clients" data-client-id="${esc(client.id)}">
            Unir compras de "${esc(client.name)}" en una sola cuenta
          </button>
        </div>`
      : '';

  document.getElementById('detailBody').innerHTML = `
    <div class="detail-header-card">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;">
        <div>
          <h3 style="margin:0;">${esc(client.name)}</h3>
          <p class="client-phone">${ICONS.phone} <span>${esc(client.phone || 'Sin teléfono')}</span></p>
          ${client.notes ? `<p class="text-muted">${ICONS.note} ${esc(client.notes)}</p>` : ''}
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          <button type="button" class="btn btn-outline btn-xs" data-action="edit-client" data-client-id="${esc(client.id)}">${ICONS.edit} Editar</button>
          <button type="button" class="btn btn-danger-outline btn-xs" data-action="delete-client" data-client-id="${esc(client.id)}" aria-label="Eliminar cliente" title="Eliminar cliente">${ICONS.trash}</button>
        </div>
      </div>

      <div class="client-amounts-grid" style="margin-top:10px;">
        <div class="amount-cell">
          <span>Comprado</span>
          <strong>${esc(formatMoney(summary.totalBought, cur))}</strong>
        </div>
        <div class="amount-cell">
          <span>Pagado</span>
          <strong class="text-success">${esc(formatMoney(summary.totalPaid, cur))}</strong>
        </div>
        <div class="amount-cell">
          <span>Saldo total</span>
          <strong class="${summary.totalBalance > 0 ? 'text-danger' : 'text-success'}">${esc(formatMoney(summary.totalBalance, cur))}</strong>
        </div>
      </div>

      <div class="client-card-actions" style="margin-top:12px;">
        <button type="button" class="btn btn-outline btn-sm" data-action="new-sale-for-client" data-client-id="${esc(client.id)}">${ICONS.plus} Nueva compra</button>
        <button type="button" class="btn btn-whatsapp btn-sm" data-action="whatsapp-client" data-client-id="${esc(client.id)}">${ICONS.whatsapp} WhatsApp</button>
        ${client.phone ? `<a class="btn btn-outline btn-sm" href="tel:${esc(client.phone)}">${ICONS.phone} Llamar</a>` : ''}
        ${
          (client.sales || []).length > 1
            ? `<button type="button" class="btn btn-primary btn-sm" data-action="pdf-client" data-client-id="${esc(client.id)}">${ICONS.pdf} Unificar PDF (${client.sales.length})</button>`
            : ''
        }
      </div>
    </div>

    ${duplicateBannerHtml}

    ${salesHtml || '<p class="text-muted">Este cliente no tiene compras registradas.</p>'}
  `;
}

function openDetailModal(clientId) {
  renderDetailModal(clientId);
  openModal('modalDetail');
}

/* ==================== ACCIONES PDF Y WHATSAPP ==================== */

async function triggerUnifiedPdf(clientId, modeOrIds = 'all') {
  const client = findClient(clientId);
  if (!client || !Array.isArray(client.sales) || client.sales.length === 0) return;

  let salesToUse = client.sales;
  if (Array.isArray(modeOrIds)) {
    const idSet = new Set(modeOrIds);
    salesToUse = client.sales.filter((s) => idSet.has(s.id));
  } else if (modeOrIds === 'active') {
    salesToUse = client.sales.filter((s) => getSaleBalance(s) > 0);
  }

  if (salesToUse.length === 0) {
    showToast('No hay compras seleccionadas para unificar');
    return;
  }

  try {
    const { blob, filename } = generateUnifiedClientReceiptPDF(client, salesToUse, state.settings);
    const outcome = await shareOrDownloadPdf(blob, filename, `Comprobante Unificado - ${client.name}`);
    if (outcome === 'shared') showToast('Comprobante unificado listo para compartir');
    else if (outcome === 'downloaded') showToast(`PDF unificado descargado: ${filename}`);
  } catch (err) {
    console.error('Error generando PDF unificado:', err);
    showToast('No se pudo generar el comprobante unificado.');
  }
}

function renderPdfChoiceModalContent() {
  const client = findClient(pdfChoiceState.clientId);
  if (!client) return;

  const cur = state.settings.currencySymbol || '$';
  const sales = Array.isArray(client.sales) ? client.sales : [];
  const duplicates = findDuplicateClientsFor(client);
  const dupSalesCount = duplicates.reduce((n, d) => n + (d.sales?.length || 0), 0);

  document.getElementById('modalPdfChoiceTitle').textContent = `PDF — ${client.name}`;

  const duplicateCardHtml =
    duplicates.length > 0
      ? `<div class="pdf-merge-notice">
          <strong>Detectamos ${duplicates.length === 1 ? 'otra ficha' : `${duplicates.length} otras fichas`} de ${esc(client.name)} (${dupSalesCount} ${dupSalesCount === 1 ? 'compra más' : 'compras más'})</strong>
          <p>Uní las cuentas para juntar todas sus compras y descargar un solo PDF unificado.</p>
          <button type="button" class="btn btn-warning btn-sm btn-block" data-action="merge-and-unify-pdf" data-client-id="${esc(client.id)}">
            Unir cuentas de ${esc(client.name)} y ver opción de PDF Unificado
          </button>
        </div>`
      : '';

  if (sales.length <= 1) {
    const singleSale = sales[0];
    document.getElementById('pdfChoiceBody').innerHTML = `
      ${duplicateCardHtml}
      ${
        singleSale
          ? `<button type="button" class="btn btn-outline btn-block" data-action="pdf-sale-from-choice" data-client-id="${esc(client.id)}" data-sale-id="${esc(singleSale.id)}">
              ${ICONS.pdf} Descargar recibo individual (N° ${esc(singleSale.receiptNumber || '-')})
            </button>`
          : '<p class="text-muted">Este cliente no tiene compras registradas.</p>'
      }
    `;
    return;
  }

  // Limpiar selecciones huérfanas
  const validIdSet = new Set(sales.map((s) => s.id));
  for (const id of Array.from(pdfChoiceState.selectedSaleIds)) {
    if (!validIdSet.has(id)) pdfChoiceState.selectedSaleIds.delete(id);
  }

  const sortedSales = [...sales].sort((a, b) => ((a.date || '') < (b.date || '') ? 1 : -1));
  const activeSales = sortedSales.filter((s) => getSaleBalance(s) > 0);
  const selectedSales = sortedSales.filter((s) => pdfChoiceState.selectedSaleIds.has(s.id));

  let selectedBalance = 0;
  for (const s of selectedSales) {
    selectedBalance += getSaleBalance(s);
  }

  const showQuickButtons =
    sortedSales.length > 2 || (activeSales.length >= 2 && activeSales.length < sortedSales.length);

  const quickSelectHtml = showQuickButtons
    ? `<div class="pdf-quick-select-row">
        <button type="button" class="btn btn-outline btn-xs" data-action="pdf-select-all">Todas (${sortedSales.length})</button>
        ${
          activeSales.length >= 2
            ? `<button type="button" class="btn btn-outline btn-xs" data-action="pdf-select-active">Solo con saldo (${activeSales.length})</button>`
            : ''
        }
      </div>`
    : '';

  const individualRowsHtml = sortedSales
    .map((sale) => {
      const total = getSaleTotal(sale);
      const bal = getSaleBalance(sale);
      const itemsText = (sale.items || []).map((i) => i.description).join(', ') || 'Compra';
      const isHighlighted = sale.id === pdfChoiceState.highlightedSaleId;
      const isSelected = pdfChoiceState.selectedSaleIds.has(sale.id);
      return `
        <div class="pdf-individual-row" style="${isHighlighted ? 'border-color:var(--primary);background:#eff6ff;' : ''}">
          <input
            type="checkbox"
            class="pdf-sale-checkbox"
            data-pdf-toggle-sale="${esc(sale.id)}"
            ${isSelected ? 'checked' : ''}
            aria-label="Incluir Recibo N° ${esc(sale.receiptNumber || '-')}"
          />
          <div class="pdf-individual-info">
            <strong>Recibo N° ${esc(sale.receiptNumber || '-')} · ${esc(formatDateShort(sale.date))}${isHighlighted ? ' (Reciente)' : ''}</strong>
            <span>${esc(itemsText)} · Total ${esc(formatMoney(total, cur))} · ${bal > 0 ? `Saldo ${esc(formatMoney(bal, cur))}` : 'Saldado'}</span>
          </div>
          <button
            type="button"
            class="btn btn-outline btn-sm"
            data-action="pdf-sale-from-choice"
            data-client-id="${esc(client.id)}"
            data-sale-id="${esc(sale.id)}"
          >
            ${ICONS.pdf} Solo este
          </button>
        </div>
      `;
    })
    .join('');

  document.getElementById('pdfChoiceBody').innerHTML = `
    ${duplicateCardHtml}
    <div class="pdf-unified-card">
      <div class="pdf-unified-card-title">Unificar recibos en un solo PDF</div>
      <p class="pdf-unified-card-sub">
        Marcá abajo las compras que querés juntar (${selectedSales.length} de ${sortedSales.length} seleccionadas · Saldo unificado: <b>${esc(formatMoney(selectedBalance, cur))}</b>).
      </p>
      ${quickSelectHtml}
      <button
        type="button"
        class="btn btn-primary btn-block"
        data-action="pdf-unified-selected"
        data-client-id="${esc(client.id)}"
        ${selectedSales.length < 2 ? 'disabled' : ''}
      >
        ${ICONS.pdf} ${selectedSales.length >= 2 ? `Descargar PDF Unificado (${selectedSales.length} compras)` : 'Marcá al menos 2 compras para unificar'}
      </button>
    </div>

    <div class="pdf-individual-section-label">Seleccionar compras o descargar recibo individual (${sortedSales.length})</div>
    <div class="pdf-individual-list">${individualRowsHtml}</div>
  `;
}

function openPdfChoiceModal(clientId, highlightedSaleId = null, targetPayment = null) {
  const client = findClient(clientId);
  if (!client) return;
  const sales = Array.isArray(client.sales) ? client.sales : [];
  const duplicates = findDuplicateClientsFor(client);

  if (sales.length <= 1 && duplicates.length === 0) {
    if (sales.length === 1) {
      triggerSalePdf(client.id, sales[0].id, targetPayment);
    }
    return;
  }

  pdfChoiceState = {
    clientId: client.id,
    highlightedSaleId,
    targetPayment,
    selectedSaleIds: new Set(sales.map((s) => s.id)),
  };

  renderPdfChoiceModalContent();
  openModal('modalPdfChoice');
}

async function triggerSalePdf(clientId, saleId, targetPayment = null) {
  const client = findClient(clientId);
  const sale = findSale(client, saleId);
  if (!client || !sale) return;
  try {
    const { blob, filename } = generateSaleReceiptPDF(client, sale, state.settings, targetPayment);
    const outcome = await shareOrDownloadPdf(blob, filename, `Recibo - ${client.name}`);
    if (outcome === 'shared') showToast('Recibo PDF listo para compartir');
    else if (outcome === 'downloaded') showToast(`Recibo descargado: ${filename}`);
  } catch (err) {
    console.error('Error generando PDF:', err);
    showToast('No se pudo generar el PDF.');
  }
}

function triggerWhatsApp(clientId, saleId = null) {
  const client = findClient(clientId);
  if (!client) return;

  const todayIso = toIsoDate();
  let balance = 0;
  let nextDueDate = null;

  if (saleId) {
    const sale = findSale(client, saleId);
    if (sale) {
      const due = getSaleDueInfo(sale, todayIso);
      balance = due.balance;
      nextDueDate = due.nextDueDate;
      sale.lastReminderSentAt = todayIso;
      persistAndRender();
    }
  } else {
    const summary = getClientSummary(client, todayIso);
    balance = summary.totalBalance;
    nextDueDate = summary.nextDueDate;
    for (const s of client.sales || []) {
      if (getSaleBalance(s) > 0) s.lastReminderSentAt = todayIso;
    }
    persistAndRender();
  }

  const msg = buildWhatsAppMessage(client, balance, state.settings, { nextDueDate });
  const url = buildWhatsAppUrl(client.phone, msg, state.settings.countryCode);
  window.open(url, '_blank', 'noopener,noreferrer');
}

/* ==================== EVENTOS ==================== */

function setupEventListeners() {
  // Navegación inferior (Clientes, Avisos, Balance) + Tuerca arriba a la derecha (Ajustes)
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('btnTopSettings').addEventListener('click', () => {
    switchTab(activeTab === 'settings' ? 'clients' : 'settings');
  });

  document.getElementById('btnGoToAlerts').addEventListener('click', () => switchTab('alerts'));

  // Buscador de clientes
  const searchInput = document.getElementById('searchInput');
  const btnClearSearch = document.getElementById('btnClearSearch');
  searchInput.addEventListener('input', (e) => {
    searchQuery = e.target.value;
    btnClearSearch.classList.toggle('hidden', !searchQuery);
    renderClientsTab(toIsoDate(), state.settings.currencySymbol || '$');
  });
  btnClearSearch.addEventListener('click', () => {
    searchQuery = '';
    searchInput.value = '';
    btnClearSearch.classList.add('hidden');
    renderClientsTab(toIsoDate(), state.settings.currencySymbol || '$');
    searchInput.focus();
  });

  // Selectores de filtro debajo del buscador (Mostrar clientes / Ordenar por / Filtrar por mes)
  document.getElementById('filterStatusSelect').addEventListener('change', (e) => {
    clientFilter = e.target.value || 'default';
    renderClientsTab(toIsoDate(), state.settings.currencySymbol || '$');
  });

  document.getElementById('sortOrderSelect').addEventListener('change', (e) => {
    sortOrder = e.target.value || 'default';
    renderClientsTab(toIsoDate(), state.settings.currencySymbol || '$');
  });

  const hiddenExactDateInput = document.getElementById('hiddenExactDateInput');
  document.getElementById('filterMonthSelect').addEventListener('change', (e) => {
    const val = e.target.value || '';
    if (val === '__pick_date__') {
      // Restaurar visualmente hasta que elija fecha
      e.target.value = filterDate ? `date:${filterDate}` : filterMonth;
      if (typeof hiddenExactDateInput.showPicker === 'function') {
        hiddenExactDateInput.showPicker();
      } else {
        hiddenExactDateInput.focus();
        hiddenExactDateInput.click();
      }
      return;
    }
    if (val.startsWith('date:')) {
      filterDate = val.slice(5);
      filterMonth = '';
    } else {
      filterMonth = val;
      filterDate = '';
      hiddenExactDateInput.value = '';
    }
    renderClientsTab(toIsoDate(), state.settings.currencySymbol || '$');
  });

  hiddenExactDateInput.addEventListener('change', (e) => {
    if (e.target.value) {
      filterDate = e.target.value;
      filterMonth = '';
      renderClientsTab(toIsoDate(), state.settings.currencySymbol || '$');
    }
  });

  // Cambio de mes en Balance
  const shiftMonth = (delta) => {
    const [y, m] = balanceYearMonth.split('-').map(Number);
    const d = new Date(y, (m || 1) - 1 + delta, 1);
    balanceYearMonth = toYearMonth(d);
    exportMonth = balanceYearMonth;
    renderBalanceTab(toIsoDate(), state.settings.currencySymbol || '$');
  };
  document.getElementById('btnPrevMonth').addEventListener('click', () => shiftMonth(-1));
  document.getElementById('btnNextMonth').addEventListener('click', () => shiftMonth(1));

  // Controles de exportación de Balance (Por mes, Por día, Por fecha, Por año -> PDF / Excel)
  document.querySelectorAll('.exp-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      exportMode = btn.dataset.expMode || 'month';
      renderExportBalanceControls(toIsoDate(), state.settings.currencySymbol || '$');
    });
  });

  document.getElementById('expMonthInput').addEventListener('change', (e) => {
    if (e.target.value) exportMonth = e.target.value;
    renderExportBalanceControls(toIsoDate(), state.settings.currencySymbol || '$');
  });

  document.getElementById('expDayInput').addEventListener('change', (e) => {
    if (e.target.value) exportDay = e.target.value;
    renderExportBalanceControls(toIsoDate(), state.settings.currencySymbol || '$');
  });

  document.getElementById('expFromDate').addEventListener('change', (e) => {
    if (e.target.value) exportFromDate = e.target.value;
    renderExportBalanceControls(toIsoDate(), state.settings.currencySymbol || '$');
  });

  document.getElementById('expToDate').addEventListener('change', (e) => {
    if (e.target.value) exportToDate = e.target.value;
    renderExportBalanceControls(toIsoDate(), state.settings.currencySymbol || '$');
  });

  document.getElementById('expYearSelect').addEventListener('change', (e) => {
    if (e.target.value) exportYear = e.target.value;
    renderExportBalanceControls(toIsoDate(), state.settings.currencySymbol || '$');
  });

  document.getElementById('btnExportBalancePdf').addEventListener('click', async () => {
    try {
      const report = calculatePeriodBalance(state.clients, getCurrentExportFilter(), toIsoDate());
      const { blob, filename } = generateBalanceReportPDF(report, state.settings);
      const outcome = await shareOrDownloadPdf(blob, filename, `Balance ${report.periodLabel}`);
      if (outcome === 'shared') showToast('Balance PDF listo para compartir');
      else if (outcome === 'downloaded') showToast(`PDF descargado: ${filename}`);
    } catch (err) {
      console.error('Error exportando balance PDF:', err);
      showToast('No se pudo exportar el PDF de balance.');
    }
  });

  document.getElementById('btnExportBalanceExcel').addEventListener('click', async () => {
    try {
      const report = calculatePeriodBalance(state.clients, getCurrentExportFilter(), toIsoDate());
      const { blob, filename } = generateBalanceReportExcel(report, state.settings);
      const outcome = await shareOrDownloadExcel(blob, filename, `Balance ${report.periodLabel}`);
      if (outcome === 'shared') showToast('Balance Excel listo para compartir');
      else if (outcome === 'downloaded') showToast(`Excel descargado: ${filename}`);
    } catch (err) {
      console.error('Error exportando balance Excel:', err);
      showToast('No se pudo exportar el Excel de balance.');
    }
  });

  // Botón flotante + (abre ventanita con Nuevo cliente o Cliente existente)
  document.getElementById('fabNewSale').addEventListener('click', () => openChoiceModal());

  document.getElementById('btnChoiceNewClient').addEventListener('click', () => {
    closeModal('modalChoice');
    openNewSaleModal(null, 'new');
  });

  document.getElementById('btnChoiceExistingClient').addEventListener('click', () => {
    if (state.clients.length === 0) return;
    closeModal('modalChoice');
    openNewSaleModal(null, 'existing');
  });

  // Buscador de cliente existente dentro de Nueva Venta
  document.getElementById('saleExistingSearch').addEventListener('input', (e) => {
    if (!e.target.value.trim()) {
      document.getElementById('saleExistingClientId').value = '';
    }
    renderExistingClientsList(e.target.value);
  });

  document.getElementById('saleExistingResults').addEventListener('click', (e) => {
    const pickBtn = e.target.closest('[data-pick-existing]');
    if (!pickBtn) return;
    document.getElementById('saleExistingClientId').value = pickBtn.dataset.pickExisting;
    renderExistingClientsList(document.getElementById('saleExistingSearch').value);
  });

  // Cerrar modales
  document.querySelectorAll('[data-close-modal]').forEach((el) => {
    el.addEventListener('click', () => closeModal(el.dataset.closeModal));
  });

  // Modo cliente en Nueva Venta
  document.querySelectorAll('#saleClientModeWrap .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => setSaleClientMode(btn.dataset.clientMode));
  });

  // Filas de productos en Nueva Venta
  document.getElementById('btnAddItemRow').addEventListener('click', () => addSaleItemRow('', 1, ''));
  const itemsContainer = document.getElementById('saleItemsContainer');
  itemsContainer.addEventListener('input', updateSaleLiveSummary);
  itemsContainer.addEventListener('click', (e) => {
    const removeBtn = e.target.closest('.btn-remove-item');
    if (!removeBtn) return;
    if (itemsContainer.querySelectorAll('.sale-item-row').length <= 1) {
      showToast('Debe haber al menos un producto');
      return;
    }
    removeBtn.closest('.sale-item-row').remove();
    updateSaleLiveSummary();
  });

  document.getElementById('saleDate').addEventListener('change', (e) => {
    if (e.target.value) {
      document.getElementById('saleNextDueDate').value = addOneMonth(e.target.value);
    }
  });
  document.getElementById('saleDeposit').addEventListener('input', updateSaleLiveSummary);
  document.getElementById('btnDepositZero').addEventListener('click', () => {
    document.getElementById('saleDeposit').value = '0';
    updateSaleLiveSummary();
  });
  document.getElementById('btnDepositFull').addEventListener('click', () => {
    const items = readSaleFormItems();
    const total = items.reduce((s, i) => s + i.quantity * i.unitPrice, 0);
    document.getElementById('saleDeposit').value = String(roundMoney(total));
    updateSaleLiveSummary();
  });

  // Guardar Nueva Venta
  document.getElementById('saleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitAction = e.submitter?.dataset?.action || 'save';
    const items = readSaleFormItems().filter((i) => i.description);
    if (items.length === 0) {
      showToast('Escribí al menos un producto');
      return;
    }

    const saleDate = document.getElementById('saleDate').value || toIsoDate();
    const paymentMethod = document.getElementById('salePaymentMethod').value || 'Efectivo';
    const deposit = roundMoney(Math.max(0, Number(document.getElementById('saleDeposit').value) || 0));
    const nextDueInput = document.getElementById('saleNextDueDate').value;

    let targetClient = null;
    if (saleClientMode === 'existing' && state.clients.length > 0) {
      const existingId = document.getElementById('saleExistingClientId').value;
      targetClient = findClient(existingId);
      if (!targetClient) {
        showToast('Buscá y seleccioná un cliente existente');
        document.getElementById('saleExistingSearch').focus();
        return;
      }
    } else {
      const name = document.getElementById('saleClientName').value.trim();
      const phone = document.getElementById('saleClientPhone').value.trim();
      if (!name) {
        showToast('Ingresá el nombre del cliente');
        return;
      }
      const existingMatch = findMatchingExistingClient(name, phone);
      if (
        existingMatch &&
        confirm(
          `Ya existe el cliente "${existingMatch.name}".\n\n¿Querés sumar esta nueva compra a su cuenta para poder unificar los recibos PDF?`
        )
      ) {
        targetClient = existingMatch;
        if (!targetClient.phone && phone) targetClient.phone = phone;
      } else {
        targetClient = {
          id: generateId('cli'),
          name,
          phone,
          notes: '',
          createdAt: saleDate,
          sales: [],
        };
        state.clients.unshift(targetClient);
      }
    }

    const receiptNo = state.nextReceiptNumber++;

    const newSale = {
      id: generateId('vta'),
      receiptNumber: receiptNo,
      date: saleDate,
      paymentMethod,
      customNextDueDate: nextDueInput || addOneMonth(saleDate),
      items,
      payments: [],
      lastReminderSentAt: null,
    };

    if (deposit > 0) {
      newSale.payments.push({
        id: generateId('pag'),
        receiptNumber: receiptNo,
        date: saleDate,
        amount: deposit,
        method: paymentMethod,
        isInitial: true,
        note: 'Entrega inicial',
      });
    }

    targetClient.sales.unshift(newSale);
    touchClient(targetClient);
    closeModal('modalSale');
    persistAndRender();
    showToast('Venta guardada correctamente');

    if (submitAction === 'save-pdf') {
      if ((targetClient.sales || []).length > 1 || findDuplicateClientsFor(targetClient).length > 0) {
        openPdfChoiceModal(targetClient.id, newSale.id);
      } else {
        await triggerSalePdf(targetClient.id, newSale.id);
      }
    }
  });

  // Modal Registrar Pago
  document.getElementById('payAmount').addEventListener('input', updatePaymentLivePreview);
  document.getElementById('payCuotasPicker').addEventListener('click', (e) => {
    const chip = e.target.closest('.cuota-chip');
    if (!chip) return;
    const payNoteEl = document.getElementById('payNote');
    if (chip.dataset.cuota === '__custom__') {
      if (CUOTA_LABELS.includes(payNoteEl.value.trim())) {
        payNoteEl.value = '';
      }
      syncCuotaChipsWithNote(true);
      payNoteEl.focus();
      return;
    }
    payNoteEl.value = payNoteEl.value.trim() === chip.dataset.cuota ? '' : chip.dataset.cuota;
    syncCuotaChipsWithNote(false);
  });
  document.getElementById('payNote').addEventListener('input', () => syncCuotaChipsWithNote(false));
  document.getElementById('btnPayFullBalance').addEventListener('click', () => {
    const client = findClient(document.getElementById('payClientId').value);
    const sale = findSale(client, document.getElementById('paySaleId').value);
    if (!sale) return;
    document.getElementById('payAmount').value = String(getSaleBalance(sale));
    updatePaymentLivePreview();
  });

  document.getElementById('paymentForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitAction = e.submitter?.dataset?.action || 'save';
    const clientId = document.getElementById('payClientId').value;
    const saleId = document.getElementById('paySaleId').value;
    const client = findClient(clientId);
    const sale = findSale(client, saleId);
    if (!client || !sale) return;

    const amount = roundMoney(Number(document.getElementById('payAmount').value) || 0);
    if (amount <= 0) {
      showToast('Ingresá un monto mayor a 0');
      return;
    }

    const payDate = document.getElementById('payDate').value || toIsoDate();
    const method = document.getElementById('payMethod').value || 'Efectivo';
    const note = document.getElementById('payNote').value.trim() || 'Pago mensual';
    const receiptNo = state.nextReceiptNumber++;

    const newPayment = {
      id: generateId('pag'),
      receiptNumber: receiptNo,
      date: payDate,
      amount,
      method,
      isInitial: false,
      note,
    };

    sale.payments.push(newPayment);
    // Actualizar próximo aviso un mes después de este pago
    sale.customNextDueDate = addOneMonth(payDate);
    touchClient(client);

    closeModal('modalPayment');
    persistAndRender();
    showToast('Pago registrado');

    if (submitAction === 'save-pdf') {
      if ((client.sales || []).length > 1 || findDuplicateClientsFor(client).length > 0) {
        openPdfChoiceModal(client.id, sale.id, newPayment);
      } else {
        await triggerSalePdf(client.id, sale.id, newPayment);
      }
    }
  });

  // Editar cliente
  document.getElementById('editClientForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const client = findClient(document.getElementById('editClientId').value);
    if (!client) return;
    client.name = document.getElementById('editClientName').value.trim();
    client.phone = document.getElementById('editClientPhone').value.trim();
    client.notes = document.getElementById('editClientNotes').value.trim();
    touchClient(client);
    closeModal('modalEditClient');
    persistAndRender();
    showToast('Datos del cliente actualizados');
  });

  // Delegación de clics en tarjetas y detalle
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;

    const action = btn.dataset.action;
    const clientId = btn.dataset.clientId;
    const saleId = btn.dataset.saleId;
    const paymentId = btn.dataset.paymentId;

    if (action === 'open-new-sale') {
      openNewSaleModal();
    } else if (action === 'toggle-client' && clientId) {
      if (expandedClientIds.has(clientId)) {
        expandedClientIds.delete(clientId);
      } else {
        expandedClientIds.add(clientId);
      }
      renderClientsTab(toIsoDate(), state.settings.currencySymbol || '$');
    } else if (action === 'open-detail' && clientId) {
      openDetailModal(clientId);
    } else if (action === 'open-payment' && clientId && saleId) {
      openPaymentModal(clientId, saleId);
    } else if (action === 'pdf-client' && clientId) {
      openPdfChoiceModal(clientId);
    } else if (action === 'pdf-unified-all' && clientId) {
      closeModal('modalPdfChoice');
      triggerUnifiedPdf(clientId, 'all');
    } else if (action === 'pdf-unified-active' && clientId) {
      closeModal('modalPdfChoice');
      triggerUnifiedPdf(clientId, 'active');
    } else if (action === 'pdf-unified-selected' && clientId) {
      const ids = Array.from(pdfChoiceState.selectedSaleIds);
      if (ids.length < 2) {
        showToast('Seleccioná al menos 2 compras para unificar');
        return;
      }
      closeModal('modalPdfChoice');
      triggerUnifiedPdf(clientId, ids);
    } else if (action === 'pdf-select-all') {
      const cli = findClient(pdfChoiceState.clientId);
      if (!cli) return;
      pdfChoiceState.selectedSaleIds = new Set((cli.sales || []).map((s) => s.id));
      renderPdfChoiceModalContent();
    } else if (action === 'pdf-select-active') {
      const cli = findClient(pdfChoiceState.clientId);
      if (!cli) return;
      pdfChoiceState.selectedSaleIds = new Set(
        (cli.sales || []).filter((s) => getSaleBalance(s) > 0).map((s) => s.id)
      );
      renderPdfChoiceModalContent();
    } else if (action === 'pdf-sale-from-choice' && clientId && saleId) {
      const pay =
        pdfChoiceState.clientId === clientId && pdfChoiceState.highlightedSaleId === saleId
          ? pdfChoiceState.targetPayment
          : null;
      closeModal('modalPdfChoice');
      triggerSalePdf(clientId, saleId, pay);
    } else if (action === 'pdf-sale' && clientId && saleId) {
      const cli = findClient(clientId);
      if (cli && ((cli.sales || []).length > 1 || findDuplicateClientsFor(cli).length > 0)) {
        openPdfChoiceModal(clientId, saleId);
      } else {
        triggerSalePdf(clientId, saleId);
      }
    } else if (action === 'merge-duplicate-clients' && clientId) {
      const merged = mergeDuplicateClientsInto(clientId);
      if (merged) {
        showToast(`Compras de "${merged.name}" unidas en una sola cuenta`);
        if (!document.getElementById('modalDetail').classList.contains('hidden')) {
          renderDetailModal(merged.id);
        }
      }
    } else if (action === 'merge-and-unify-pdf' && clientId) {
      const merged = mergeDuplicateClientsInto(clientId);
      if (merged) {
        showToast(`Compras unidas (${merged.sales.length} compras)`);
        openPdfChoiceModal(merged.id, pdfChoiceState.highlightedSaleId, pdfChoiceState.targetPayment);
      }
    } else if (action === 'whatsapp-client' && clientId) {
      triggerWhatsApp(clientId);
    } else if (action === 'whatsapp-sale' && clientId && saleId) {
      triggerWhatsApp(clientId, saleId);
    } else if (action === 'new-sale-for-client' && clientId) {
      closeModal('modalDetail');
      openNewSaleModal(clientId);
    } else if (action === 'edit-client' && clientId) {
      const client = findClient(clientId);
      if (!client) return;
      document.getElementById('editClientId').value = client.id;
      document.getElementById('editClientName').value = client.name || '';
      document.getElementById('editClientPhone').value = client.phone || '';
      document.getElementById('editClientNotes').value = client.notes || '';
      openModal('modalEditClient');
    } else if (action === 'delete-payment' && clientId && saleId && paymentId) {
      const client = findClient(clientId);
      const sale = findSale(client, saleId);
      if (!sale) return;
      if (confirm('¿Seguro que querés borrar este pago?')) {
        sale.payments = sale.payments.filter((p) => p.id !== paymentId);
        touchClient(client);
        persistAndRender();
        showToast('Pago eliminado');
      }
    } else if (action === 'delete-sale' && clientId && saleId) {
      const client = findClient(clientId);
      if (!client) return;
      if (confirm('¿Seguro que querés borrar esta compra y todos sus pagos?')) {
        client.sales = client.sales.filter((s) => s.id !== saleId);
        touchClient(client);
        persistAndRender();
        showToast('Compra eliminada');
      }
    } else if (action === 'delete-client' && clientId) {
      const client = findClient(clientId);
      if (!client) return;
      pendingDeleteClientId = client.id;
      const chk = document.getElementById('chkDeletePermanent');
      chk.checked = false;
      document.getElementById('confirmDeleteSubtitle').textContent = 'Se enviará a la papelera de reciclaje';
      openModal('modalConfirmDelete');
    } else if (action === 'restore-trash' && clientId) {
      if (!Array.isArray(state.trash)) return;
      const item = state.trash.find((c) => c.id === clientId);
      if (!item) return;
      const { deletedAt, purgeAt, ...restoredClient } = item;
      touchClient(restoredClient);
      state.clients.unshift(restoredClient);
      state.trash = state.trash.filter((c) => c.id !== clientId);
      persistAndRender();
      showToast(`Cliente "${restoredClient.name}" restaurado`);
    } else if (action === 'purge-trash' && clientId) {
      if (!Array.isArray(state.trash)) return;
      const item = state.trash.find((c) => c.id === clientId);
      if (!item) return;
      if (confirm(`¿Borrar definitivamente a "${item.name}"? Esta acción ya no se puede deshacer.`)) {
        queueRemoteClientDelete(clientId);
        state.trash = state.trash.filter((c) => c.id !== clientId);
        persistAndRender();
        showToast('Cliente borrado definitivamente');
      }
    }
  });

  // Ventanita de confirmación al tocar el basurerito dentro de Ver
  document.getElementById('chkDeletePermanent').addEventListener('change', (e) => {
    document.getElementById('confirmDeleteSubtitle').textContent = e.target.checked
      ? 'Se eliminará definitivamente y no irá a la papelera'
      : 'Se enviará a la papelera de reciclaje';
  });

  document.getElementById('btnConfirmDeleteAction').addEventListener('click', () => {
    if (!pendingDeleteClientId) return;
    const client = findClient(pendingDeleteClientId);
    if (!client) {
      closeModal('modalConfirmDelete');
      return;
    }

    const isPermanent = document.getElementById('chkDeletePermanent').checked;
    if (!isPermanent) {
      const todayIso = toIsoDate();
      const retentionDays = Number(state.settings.trashRetentionDays ?? 30);
      const trashedClient = {
        ...client,
        deletedAt: todayIso,
        purgeAt: retentionDays > 0 ? addDaysIso(todayIso, retentionDays) : '',
        updatedAt: new Date().toISOString(),
      };
      if (!Array.isArray(state.trash)) state.trash = [];
      state.trash.unshift(trashedClient);
    } else {
      queueRemoteClientDelete(pendingDeleteClientId);
    }

    state.clients = state.clients.filter((c) => c.id !== pendingDeleteClientId);
    expandedClientIds.delete(pendingDeleteClientId);
    pendingDeleteClientId = null;
    currentDetailClientId = null;
    closeModal('modalConfirmDelete');
    closeModal('modalDetail');
    persistAndRender();
    showToast(isPermanent ? 'Cliente eliminado permanentemente' : 'Cliente enviado a la papelera');
  });

  // Papelera de reciclaje: cambiar plazo por defecto, cambiar fecha individual y vaciar
  document.getElementById('setTrashRetentionDays').addEventListener('change', (e) => {
    const days = Number(e.target.value);
    state.settings.trashRetentionDays = Number.isFinite(days) ? days : 30;
    state.settingsUpdatedAt = new Date().toISOString();
    const todayIso = toIsoDate();
    if (Array.isArray(state.trash) && state.trash.length > 0) {
      for (const item of state.trash) {
        const baseDate = item.deletedAt || todayIso;
        item.purgeAt = days > 0 ? addDaysIso(baseDate, days) : '';
        touchClient(item);
      }
    }
    purgeExpiredTrash();
    persistAndRender();
    showToast(
      days > 0
        ? `Plazo de papelera actualizado a ${days} días`
        : 'Borrado automático desactivado en papelera'
    );
  });

  document.getElementById('trashList').addEventListener('change', (e) => {
    const input = e.target.closest('.trash-purge-date-input');
    if (!input) return;
    const trashId = input.dataset.trashId;
    const item = (state.trash || []).find((c) => c.id === trashId);
    if (!item) return;

    const newDate = input.value || '';
    const todayIso = toIsoDate();
    if (newDate && newDate <= todayIso) {
      if (confirm(`La fecha elegida (${formatDateShort(newDate)}) es hoy o ya pasó. ¿Querés borrar definitivamente a "${item.name}" ahora?`)) {
        queueRemoteClientDelete(trashId);
        state.trash = state.trash.filter((c) => c.id !== trashId);
        persistAndRender();
        showToast('Cliente borrado definitivamente');
      } else {
        input.value = item.purgeAt || '';
      }
      return;
    }

    item.purgeAt = newDate;
    touchClient(item);
    saveState(state);
    markLocalStateDirty();
    scheduleCloudSync();
    showToast(
      newDate
        ? `Se borrará el ${formatDateShort(newDate)}`
        : 'Sin fecha de borrado automático'
    );
  });

  document.getElementById('btnEmptyTrash').addEventListener('click', () => {
    if (!state.trash || state.trash.length === 0) return;
    if (confirm('¿Vaciar toda la papelera definitivamente? Esta acción no se puede deshacer.')) {
      for (const item of state.trash) {
        queueRemoteClientDelete(item.id);
      }
      state.trash = [];
      persistAndRender();
      showToast('Papelera vaciada');
    }
  });

  // Ajustes
  document.getElementById('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const wantsNotif = document.getElementById('setNotificationsEnabled').checked;
    if (wantsNotif) {
      const res = await requestNotificationPermission();
      if (res.permission !== 'granted') {
        showToast('El navegador no permitió notificaciones');
      }
    }
    state.settings = {
      ...state.settings,
      businessName: document.getElementById('setBusinessName').value.trim() || 'Cobrix',
      businessPhone: document.getElementById('setBusinessPhone').value.trim(),
      currencySymbol: document.getElementById('setCurrencySymbol').value.trim() || '$',
      receiptFooter: document.getElementById('setReceiptFooter').value.trim(),
      countryCode: document.getElementById('setCountryCode').value.trim(),
      whatsappTemplate: document.getElementById('setWhatsappTemplate').value.trim(),
      notificationsEnabled: wantsNotif,
    };
    state.settingsUpdatedAt = new Date().toISOString();
    persistAndRender();
    showToast('Ajustes guardados');
  });

  document.getElementById('btnEnableNotifs').addEventListener('click', async () => {
    const res = await requestNotificationPermission();
    if (res.permission === 'granted') {
      state.settings.notificationsEnabled = true;
      persistAndRender();
      showToast('¡Avisos activados!');
    } else {
      showToast('No se otorgó permiso para notificaciones');
    }
  });

  // Backup Export / Import
  document.getElementById('btnExportBackup').addEventListener('click', () => {
    const json = exportBackupJson(state);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `respaldo-clientes-${toIsoDate()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast('Copia de seguridad descargada');
  });

  document.getElementById('inputImportBackup').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const restored = parseBackupJson(text);
      if (confirm(`Se restaurarán ${restored.clients.length} clientes y se reemplazarán los actuales. ¿Continuar?`)) {
        state = restored;
        persistAndRender();
        showToast('Copia restaurada con éxito');
      }
    } catch (err) {
      showToast(err.message || 'No se pudo leer el respaldo');
    } finally {
      e.target.value = '';
    }
  });

  document.getElementById('btnLoadDemo').addEventListener('click', () => {
    if (state.clients.length > 0 && !confirm('¿Reemplazar la lista actual con los 20 clientes de prueba?')) return;
    for (const oldCli of state.clients) {
      queueRemoteClientDelete(oldCli.id);
    }
    state.clients = createDemoClients();
    state.nextReceiptNumber = Math.max(state.nextReceiptNumber, 1035);
    expandedClientIds.clear();
    persistAndRender();
    switchTab('clients');
    showToast('20 clientes de prueba cargados');
  });

  document.getElementById('btnResetAll').addEventListener('click', () => {
    if (confirm('¿Seguro que querés borrar TODOS los clientes y ventas?')) {
      for (const oldCli of state.clients) {
        queueRemoteClientDelete(oldCli.id);
      }
      for (const oldTrash of state.trash || []) {
        queueRemoteClientDelete(oldTrash.id);
      }
      state.clients = [];
      state.trash = [];
      persistAndRender();
      showToast('Todos los datos fueron borrados');
    }
  });

  // Autenticación y sincronización con Supabase (PC / Vercel / Celular)
  document.querySelectorAll('[data-cloud-auth-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      cloudAuthMode = btn.dataset.cloudAuthMode || 'login';
      document.querySelectorAll('[data-cloud-auth-mode]').forEach((b) => {
        b.classList.toggle('active', b.dataset.cloudAuthMode === cloudAuthMode);
      });
      document.getElementById('btnCloudAuthSubmit').textContent =
        cloudAuthMode === 'signup' ? 'Crear cuenta y sincronizar' : 'Iniciar sesión y sincronizar';
      document.getElementById('cloudAuthMessage')?.classList.add('hidden');
    });
  });

  document.getElementById('cloudAuthForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('cloudEmail').value.trim();
    const password = document.getElementById('cloudPassword').value;
    const msgEl = document.getElementById('cloudAuthMessage');
    const submitBtn = document.getElementById('btnCloudAuthSubmit');
    msgEl.classList.add('hidden');
    submitBtn.disabled = true;

    try {
      if (cloudAuthMode === 'signup') {
        const res = await signUpWithEmail(email, password);
        if (res.needsEmailConfirm) {
          msgEl.textContent =
            '¡Cuenta creada! Abrí tu correo y confirmá el enlace de Supabase (o desactivá Confirm Email en Supabase → Authentication → Providers → Email) y luego tocá Iniciar sesión.';
          msgEl.className = 'cloud-auth-msg';
          msgEl.classList.remove('hidden');
          return;
        }
        showToast('¡Cuenta creada y conectada!');
      } else {
        await signInWithEmail(email, password);
        showToast('¡Sesión iniciada!');
      }

      document.getElementById('cloudPassword').value = '';
      renderCloudSyncStatus();
      await performCloudSync({ pushLocalChanges: true, showSuccessToast: true });
    } catch (err) {
      msgEl.textContent = err?.message || 'No se pudo iniciar sesión en Supabase.';
      msgEl.className = 'cloud-auth-msg error';
      msgEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  });

  document.getElementById('btnCloudSyncNow').addEventListener('click', () => {
    performCloudSync({ pushLocalChanges: true, showSuccessToast: true });
  });

  document.getElementById('btnCloudLogout').addEventListener('click', async () => {
    await signOutSupabase();
    cloudSyncState = 'idle';
    renderCloudSyncStatus();
    showToast('Sesión de nube cerrada');
  });

  document.getElementById('btnToggleSqlBox').addEventListener('click', () => {
    document.getElementById('cloudSqlHelperBox')?.classList.toggle('hidden');
  });

  document.getElementById('btnCopySupaSql').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(SUPABASE_SETUP_SQL);
      showToast('¡Código SQL copiado! Pegalo en SQL Editor de Supabase');
    } catch {
      // Fallback por si el navegador bloquea clipboard API
      const ta = document.createElement('textarea');
      ta.value = SUPABASE_SETUP_SQL;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast('¡Código SQL copiado!');
    }
  });

  window.addEventListener('online', () => {
    if (loadSupabaseSession()) {
      performCloudSync({ pushLocalChanges: true, showSuccessToast: true });
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && loadSupabaseSession()) {
      performCloudSync({ pushLocalChanges: true, showSuccessToast: false });
    }
  });

  // Instalación en pantalla de inicio (Android / iPhone / PC)
  const isStandaloneApp = () =>
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true;

  const updateInstallUiState = () => {
    const installed = isStandaloneApp();
    const dismissed = sessionStorage.getItem('cobrix_install_dismissed') === '1';
    const banner = document.getElementById('installHomeBanner');
    if (banner) {
      banner.classList.toggle('hidden', installed || dismissed);
    }
    const settingsBtn = document.getElementById('btnInstallPwa');
    const settingsLabel = document.getElementById('btnInstallPwaLabel');
    if (settingsBtn && settingsLabel) {
      settingsBtn.disabled = installed;
      settingsLabel.textContent = installed
        ? 'Cobrix ya está instalada en inicio'
        : 'Instalar en inicio';
    }
  };

  const triggerInstallToHome = async () => {
    if (isStandaloneApp()) {
      showToast('Cobrix ya está instalada en tu pantalla de inicio');
      return;
    }

    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      if (choice?.outcome === 'accepted') {
        sessionStorage.setItem('cobrix_install_dismissed', '1');
        updateInstallUiState();
        showToast('¡Instalando Cobrix en tu pantalla de inicio!');
      }
      return;
    }

    // En iPhone (Safari) o navegadores sin prompt automático, mostrar guía visual directa
    const ua = navigator.userAgent || '';
    const isIos = /iPhone|iPad|iPod/i.test(ua);
    document.getElementById('installGuideIosBox')?.classList.toggle('highlighted', isIos);
    document.getElementById('installGuideAndroidBox')?.classList.toggle('highlighted', !isIos);
    openModal('modalInstallGuide');
  };

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    updateInstallUiState();
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    sessionStorage.setItem('cobrix_install_dismissed', '1');
    updateInstallUiState();
    showToast('¡Cobrix agregada a tu inicio!');
  });

  document.getElementById('btnInstallHomeMain')?.addEventListener('click', triggerInstallToHome);
  document.getElementById('btnInstallPwa')?.addEventListener('click', triggerInstallToHome);
  document.getElementById('btnDismissInstallBanner')?.addEventListener('click', () => {
    sessionStorage.setItem('cobrix_install_dismissed', '1');
    updateInstallUiState();
  });

  // Checkboxes de selección de compras en el modal de PDF Unificado
  document.getElementById('pdfChoiceBody')?.addEventListener('change', (e) => {
    const chk = e.target.closest('[data-pdf-toggle-sale]');
    if (!chk) return;
    const saleId = chk.dataset.pdfToggleSale;
    if (chk.checked) {
      pdfChoiceState.selectedSaleIds.add(saleId);
    } else {
      pdfChoiceState.selectedSaleIds.delete(saleId);
    }
    renderPdfChoiceModalContent();
  });

  updateInstallUiState();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || refreshing) return;
      refreshing = true;
      window.location.reload();
    });

    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            reg.update().catch(() => {});
          }
        });
      })
      .catch((err) => {
        console.warn('Service Worker no registrado:', err);
      });
  }
}

function init() {
  purgeExpiredTrash();
  setupEventListeners();
  renderAll();
  registerServiceWorker();

  // Si ya había iniciado sesión en Supabase en este dispositivo, sincronizar al abrir
  if (loadSupabaseSession()) {
    performCloudSync({ pushLocalChanges: true, showSuccessToast: false });
  }

  // Sincronización periódica suave mientras la app está abierta y visible
  setInterval(() => {
    if (document.visibilityState === 'visible' && loadSupabaseSession()) {
      performCloudSync({ pushLocalChanges: true, showSuccessToast: false });
    }
  }, 45000);

  const todayIso = toIsoDate();
  const overdueClients = state.clients.filter((c) => getClientSummary(c, todayIso).status === 'vencido');
  notifyOverdueClientsIfAllowed(overdueClients, state.settings);
}

init();
