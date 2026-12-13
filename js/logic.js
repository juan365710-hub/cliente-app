/**
 * Lógica de cálculos de ventas, pagos mensuales, saldos, avisos y balance.
 */

export function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export function formatMoney(amount, currencySymbol = '$') {
  const num = roundMoney(amount);
  const formatted = new Intl.NumberFormat('es-AR', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(num);
  return `${currencySymbol}${formatted}`;
}

export function parseLocalDate(isoDateStr) {
  if (!isoDateStr) return new Date();
  const [y, m, d] = isoDateStr.split('-').map(Number);
  if (!y || !m || !d) return new Date(isoDateStr);
  return new Date(y, m - 1, d);
}

export function toIsoDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function toYearMonth(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export function formatDateShort(isoDateStr) {
  if (!isoDateStr) return '-';
  const d = parseLocalDate(isoDateStr);
  return new Intl.DateTimeFormat('es-AR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(d);
}

export function formatMonthLabel(yearMonth) {
  if (!yearMonth) return '';
  const [y, m] = yearMonth.split('-').map(Number);
  const d = new Date(y, (m || 1) - 1, 1);
  const label = new Intl.DateTimeFormat('es-AR', {
    month: 'long',
    year: 'numeric',
  }).format(d);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function addOneMonth(isoDateStr) {
  const d = parseLocalDate(isoDateStr);
  const day = d.getDate();
  const targetMonth = d.getMonth() + 1;
  const result = new Date(d.getFullYear(), targetMonth, 1);
  const lastDayOfTargetMonth = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(day, lastDayOfTargetMonth));
  return toIsoDate(result);
}

export function addDaysIso(isoDateStr, days) {
  const d = parseLocalDate(isoDateStr);
  d.setDate(d.getDate() + (Number(days) || 0));
  return toIsoDate(d);
}

export function diffDays(fromIso, toIso) {
  const a = parseLocalDate(fromIso);
  const b = parseLocalDate(toIso);
  const msPerDay = 24 * 60 * 60 * 1000;
  return Math.round((b.getTime() - a.getTime()) / msPerDay);
}

export function getSaleTotal(sale) {
  if (!sale || !Array.isArray(sale.items)) return 0;
  return roundMoney(
    sale.items.reduce((sum, item) => {
      const qty = Number(item.quantity) || 1;
      const price = Number(item.unitPrice) || 0;
      return sum + qty * price;
    }, 0)
  );
}

export function getSalePaid(sale) {
  if (!sale || !Array.isArray(sale.payments)) return 0;
  return roundMoney(sale.payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0));
}

export function getSaleBalance(sale) {
  return roundMoney(Math.max(0, getSaleTotal(sale) - getSalePaid(sale)));
}

export function getSaleInitialDeposit(sale) {
  if (!sale || !Array.isArray(sale.payments)) return 0;
  const initial = sale.payments.find((p) => p.isInitial);
  return initial ? roundMoney(initial.amount) : 0;
}

export function getSaleLastActivityDate(sale) {
  if (!sale) return toIsoDate();
  if (Array.isArray(sale.payments) && sale.payments.length > 0) {
    const sorted = [...sale.payments].sort((a, b) => (a.date > b.date ? -1 : a.date < b.date ? 1 : 0));
    return sorted[0].date || sale.date;
  }
  return sale.date || toIsoDate();
}

export function getSaleDueInfo(sale, todayIso = toIsoDate()) {
  const balance = getSaleBalance(sale);
  if (balance <= 0) {
    return {
      status: 'saldado',
      label: 'Saldado',
      balance: 0,
      lastDate: getSaleLastActivityDate(sale),
      nextDueDate: null,
      daysOverdue: 0,
      daysUntilDue: 0,
    };
  }

  const lastDate = getSaleLastActivityDate(sale);
  const nextDueDate = sale.customNextDueDate || addOneMonth(lastDate);
  const daysLeft = diffDays(todayIso, nextDueDate);

  if (daysLeft <= 0) {
    return {
      status: 'vencido',
      label: daysLeft === 0 ? 'Vence hoy (1 mes)' : `Pasó el mes (+${Math.abs(daysLeft)}d)`,
      balance,
      lastDate,
      nextDueDate,
      daysOverdue: Math.abs(daysLeft),
      daysUntilDue: 0,
    };
  }

  if (daysLeft <= 4) {
    return {
      status: 'proximo',
      label: `Vence en ${daysLeft}d`,
      balance,
      lastDate,
      nextDueDate,
      daysOverdue: 0,
      daysUntilDue: daysLeft,
    };
  }

  return {
    status: 'al_dia',
    label: `Próx. pago ${formatDateShort(nextDueDate)}`,
    balance,
    lastDate,
    nextDueDate,
    daysOverdue: 0,
    daysUntilDue: daysLeft,
  };
}

export function getClientSummary(client, todayIso = toIsoDate()) {
  const sales = Array.isArray(client.sales) ? client.sales : [];
  let totalBought = 0;
  let totalPaid = 0;
  let totalBalance = 0;
  let overdueCount = 0;
  let soonCount = 0;
  let maxOverdueDays = 0;
  let nextDueDate = null;

  for (const sale of sales) {
    const t = getSaleTotal(sale);
    const p = getSalePaid(sale);
    const due = getSaleDueInfo(sale, todayIso);
    totalBought += t;
    totalPaid += p;
    totalBalance += due.balance;

    if (due.status === 'vencido') {
      overdueCount += 1;
      maxOverdueDays = Math.max(maxOverdueDays, due.daysOverdue);
    } else if (due.status === 'proximo') {
      soonCount += 1;
    }

    if (due.nextDueDate && (!nextDueDate || due.nextDueDate < nextDueDate)) {
      nextDueDate = due.nextDueDate;
    }
  }

  let status = 'saldado';
  if (totalBalance > 0) {
    if (overdueCount > 0) status = 'vencido';
    else if (soonCount > 0) status = 'proximo';
    else status = 'al_dia';
  }

  return {
    totalBought: roundMoney(totalBought),
    totalPaid: roundMoney(totalPaid),
    totalBalance: roundMoney(totalBalance),
    salesCount: sales.length,
    overdueCount,
    soonCount,
    maxOverdueDays,
    nextDueDate,
    status,
  };
}

/**
 * Agrupa pagos realizados en cada mes (YYYY-MM) para una venta o cliente.
 */
export function getMonthlyPaymentsBreakdown(payments) {
  const map = new Map();
  for (const p of payments || []) {
    const ym = (p.date || '').slice(0, 7);
    if (!ym) continue;
    const prev = map.get(ym) || { yearMonth: ym, total: 0, count: 0, items: [] };
    prev.total = roundMoney(prev.total + (Number(p.amount) || 0));
    prev.count += 1;
    prev.items.push(p);
    map.set(ym, prev);
  }
  return Array.from(map.values()).sort((a, b) => (a.yearMonth < b.yearMonth ? 1 : -1));
}

/**
 * Calcula el balance general del negocio para un mes determinado (YYYY-MM)
 * y la deuda total actual de todos los clientes.
 */
export function calculateBusinessBalance(clients, targetYearMonth = toYearMonth(), todayIso = toIsoDate()) {
  let monthCollected = 0;
  let monthPaymentsCount = 0;
  let monthInitialCount = 0;
  let monthInstallmentsCount = 0;
  let monthSalesTotal = 0;
  let monthSalesCount = 0;
  let totalOwedAllClients = 0;
  let debtorsCount = 0;
  let overdueClientsCount = 0;

  const byMethod = new Map();
  const monthPaymentsList = [];
  const debtorsList = [];

  for (const client of clients || []) {
    const summary = getClientSummary(client, todayIso);
    if (summary.totalBalance > 0) {
      totalOwedAllClients = roundMoney(totalOwedAllClients + summary.totalBalance);
      debtorsCount += 1;
      debtorsList.push({
        client,
        balance: summary.totalBalance,
        status: summary.status,
        nextDueDate: summary.nextDueDate,
      });
    }
    if (summary.status === 'vencido') {
      overdueClientsCount += 1;
    }

    for (const sale of client.sales || []) {
      if ((sale.date || '').slice(0, 7) === targetYearMonth) {
        monthSalesTotal = roundMoney(monthSalesTotal + getSaleTotal(sale));
        monthSalesCount += 1;
      }

      for (const p of sale.payments || []) {
        if ((p.date || '').slice(0, 7) === targetYearMonth) {
          const amt = roundMoney(p.amount);
          monthCollected = roundMoney(monthCollected + amt);
          monthPaymentsCount += 1;
          if (p.isInitial) monthInitialCount += 1;
          else monthInstallmentsCount += 1;

          const method = p.method || sale.paymentMethod || 'Efectivo';
          byMethod.set(method, roundMoney((byMethod.get(method) || 0) + amt));

          monthPaymentsList.push({
            clientId: client.id,
            clientName: client.name,
            saleId: sale.id,
            payment: p,
            method,
            amount: amt,
            date: p.date,
          });
        }
      }
    }
  }

  monthPaymentsList.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  debtorsList.sort((a, b) => b.balance - a.balance);

  const methodBreakdown = Array.from(byMethod.entries())
    .map(([method, amount]) => ({ method, amount }))
    .sort((a, b) => b.amount - a.amount);

  return {
    targetYearMonth,
    monthCollected,
    monthPaymentsCount,
    monthInitialCount,
    monthInstallmentsCount,
    monthSalesTotal,
    monthSalesCount,
    totalOwedAllClients,
    debtorsCount,
    overdueClientsCount,
    methodBreakdown,
    monthPaymentsList,
    debtorsList,
  };
}

/**
 * Calcula el reporte de balance para cualquier período:
 * - mode: 'month' (value: 'YYYY-MM')
 * - mode: 'day'   (value: 'YYYY-MM-DD')
 * - mode: 'date'  (fromDate: 'YYYY-MM-DD', toDate: 'YYYY-MM-DD')
 * - mode: 'year'  (value: 'YYYY')
 */
export function calculatePeriodBalance(clients, filter, todayIso = toIsoDate()) {
  const mode = filter?.mode || 'month';
  let periodLabel = '';
  let matchesDate = () => false;

  if (mode === 'day') {
    const day = filter?.day || todayIso;
    periodLabel = `Día ${formatDateShort(day)}`;
    matchesDate = (d) => d === day;
  } else if (mode === 'date') {
    const from = filter?.fromDate || todayIso;
    const to = filter?.toDate || from;
    const minD = from <= to ? from : to;
    const maxD = from <= to ? to : from;
    periodLabel =
      minD === maxD
        ? `Fecha ${formatDateShort(minD)}`
        : `Fecha ${formatDateShort(minD)} al ${formatDateShort(maxD)}`;
    matchesDate = (d) => Boolean(d) && d >= minD && d <= maxD;
  } else if (mode === 'year') {
    const year = String(filter?.year || new Date().getFullYear());
    periodLabel = `Año ${year}`;
    matchesDate = (d) => Boolean(d) && d.startsWith(`${year}-`);
  } else {
    const ym = filter?.month || toYearMonth();
    periodLabel = `Mes ${formatMonthLabel(ym)}`;
    matchesDate = (d) => Boolean(d) && d.startsWith(ym);
  }

  let collected = 0;
  let paymentsCount = 0;
  let initialCount = 0;
  let installmentsCount = 0;
  let salesTotal = 0;
  let salesCount = 0;
  let totalOwedAllClients = 0;
  let debtorsCount = 0;
  let overdueClientsCount = 0;

  const byMethod = new Map();
  const paymentsList = [];
  const debtorsList = [];

  for (const client of clients || []) {
    const summary = getClientSummary(client, todayIso);
    if (summary.totalBalance > 0) {
      totalOwedAllClients = roundMoney(totalOwedAllClients + summary.totalBalance);
      debtorsCount += 1;
      debtorsList.push({
        client,
        totalBought: summary.totalBought,
        totalPaid: summary.totalPaid,
        balance: summary.totalBalance,
        status: summary.status,
        nextDueDate: summary.nextDueDate,
      });
    }
    if (summary.status === 'vencido') {
      overdueClientsCount += 1;
    }

    for (const sale of client.sales || []) {
      if (matchesDate(sale.date || '')) {
        salesTotal = roundMoney(salesTotal + getSaleTotal(sale));
        salesCount += 1;
      }

      for (const p of sale.payments || []) {
        if (matchesDate(p.date || '')) {
          const amt = roundMoney(p.amount);
          collected = roundMoney(collected + amt);
          paymentsCount += 1;
          if (p.isInitial) initialCount += 1;
          else installmentsCount += 1;

          const method = p.method || sale.paymentMethod || 'Efectivo';
          byMethod.set(method, roundMoney((byMethod.get(method) || 0) + amt));

          paymentsList.push({
            clientId: client.id,
            clientName: client.name,
            clientPhone: client.phone || '',
            saleId: sale.id,
            receiptNumber: p.receiptNumber || sale.receiptNumber || '',
            concept: p.isInitial ? 'Entrega inicial' : p.note || 'Pago mensual',
            method,
            amount: amt,
            date: p.date,
          });
        }
      }
    }
  }

  paymentsList.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  debtorsList.sort((a, b) => b.balance - a.balance);

  const methodBreakdown = Array.from(byMethod.entries())
    .map(([method, amount]) => ({ method, amount }))
    .sort((a, b) => b.amount - a.amount);

  return {
    mode,
    periodLabel,
    collected,
    paymentsCount,
    initialCount,
    installmentsCount,
    salesTotal,
    salesCount,
    totalOwedAllClients,
    debtorsCount,
    overdueClientsCount,
    methodBreakdown,
    paymentsList,
    debtorsList,
  };
}
