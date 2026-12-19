/**
 * Almacenamiento local y configuración de la app Mis Clientes.
 * Toda la información se guarda en el navegador/celular del usuario (localStorage).
 */

const STORAGE_KEY = 'mis_clientes_app_v1';

export const DEFAULT_SETTINGS = {
  businessName: 'Cobrix',
  businessPhone: '',
  countryCode: '549', // Código por defecto para WhatsApp (Argentina móvil; editable en Ajustes)
  currencySymbol: '$',
  receiptFooter: '¡Gracias por tu compra!',
  whatsappTemplate:
    'Hola {nombre}, ¿cómo estás? Te escribo de {negocio} por tu cuenta. Tu saldo pendiente al día de hoy es {saldo}. ¡Cualquier consulta avisame!',
  notificationsEnabled: false,
  trashRetentionDays: 30,
};

export const PAYMENT_METHODS = [
  'Efectivo',
  'Transferencia',
  'Mercado Pago / Billetera',
  'Tarjeta de Débito',
  'Tarjeta de Crédito',
  'Otro',
];

function createEmptyState() {
  return {
    version: 1,
    nextReceiptNumber: 1001,
    settings: { ...DEFAULT_SETTINGS },
    clients: [],
    trash: [],
  };
}

export function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createEmptyState();
    const parsed = JSON.parse(raw);
    const parsedSettings = { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) };
    if (parsedSettings.businessName === 'Mi Negocio') {
      parsedSettings.businessName = 'Cobrix';
    }
    return {
      version: 1,
      nextReceiptNumber: Number(parsed.nextReceiptNumber) || 1001,
      settings: parsedSettings,
      clients: Array.isArray(parsed.clients) ? parsed.clients : [],
      trash: Array.isArray(parsed.trash) ? parsed.trash : [],
    };
  } catch (err) {
    console.error('Error cargando datos:', err);
    return createEmptyState();
  }
}

export function saveState(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch (err) {
    console.error('Error guardando datos:', err);
    return false;
  }
}

export function generateId(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function exportBackupJson(state) {
  const payload = {
    exportedAt: new Date().toISOString(),
    app: 'mis-clientes-pwa',
    data: state,
  };
  return JSON.stringify(payload, null, 2);
}

export function parseBackupJson(jsonText) {
  const parsed = JSON.parse(jsonText);
  const data = parsed?.data && Array.isArray(parsed.data.clients) ? parsed.data : parsed;
  if (!data || !Array.isArray(data.clients)) {
    throw new Error('El archivo no tiene un formato válido de respaldo.');
  }
  return {
    version: 1,
    nextReceiptNumber: Number(data.nextReceiptNumber) || 1001,
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    clients: data.clients,
    trash: Array.isArray(data.trash) ? data.trash : [],
  };
}

export function createDemoClients() {
  const today = new Date();
  const daysAgo = (days) => {
    const d = new Date(today);
    d.setDate(d.getDate() - days);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const specs = [
    // Vencidos (pasó el mes y deben saldo)
    {
      name: 'María González',
      phone: '11 4567 8901',
      days: 38,
      method: 'Efectivo',
      items: [['Juego de sábanas Queen', 1, 45000], ['Almohadas viscoelásticas', 2, 15000]],
      payments: [[38, 25000, true]],
      extraSales: [
        {
          days: 12,
          method: 'Transferencia',
          items: [['Toallón hotelero bordado', 2, 16000]],
          payments: [[12, 12000, true]],
        },
      ],
    },
    { name: 'Carlos Fernández', phone: '11 3344 5566', days: 65, method: 'Transferencia', items: [['Zapatillas urbanas talle 42', 1, 68000]], payments: [[65, 20000, true], [34, 20000, false]] },
    { name: 'Roberto Sosa', phone: '351 445 8899', days: 42, method: 'Efectivo', items: [['Campera abrigo hombre', 1, 82000]], payments: [[42, 30000, true]] },
    { name: 'Valeria Quiroga', phone: '261 556 7788', days: 70, method: 'Mercado Pago / Billetera', items: [['Acolchado 2 plazas', 1, 64000], ['Cortinas blackout', 1, 28000]], payments: [[70, 32000, true], [36, 20000, false]] },
    { name: 'Diego Pereyra', phone: '381 667 1122', days: 33, method: 'Transferencia', items: [['Jean clásico azul', 2, 29000]], payments: [[33, 18000, true]] },
    { name: 'Natalia Cabrera', phone: '11 5987 3321', days: 48, method: 'Efectivo', items: [['Mochila reforzada', 1, 41000]], payments: [[48, 15000, true]] },

    // Con saldo pero dentro del mes
    { name: 'Lucía Ramírez', phone: '11 6789 1234', days: 10, method: 'Mercado Pago / Billetera', items: [['Campera impermeable', 1, 52000]], payments: [[10, 22000, true]] },
    {
      name: 'Juan Ortiz',
      phone: '383 450 6379',
      days: 2,
      method: 'Efectivo',
      items: [['Camisa lino blanca', 1, 25000], ['Remera algodón', 1, 15000]],
      payments: [[2, 15000, true]],
      extraSales: [
        {
          days: 0,
          method: 'Transferencia',
          items: [['Pantalón chino beige', 1, 38000]],
          payments: [[0, 10000, true]],
        },
      ],
    },
    { name: 'Sofía Medina', phone: '11 2233 9988', days: 5, method: 'Transferencia', items: [['Sandalias cuero', 1, 48000]], payments: [[5, 20000, true]] },
    { name: 'Martín Acosta', phone: '341 512 3490', days: 14, method: 'Tarjeta de Débito', items: [['Buzo canguro', 1, 36000], ['Jogging deportivo', 1, 28000]], payments: [[14, 34000, true]] },
    { name: 'Florencia Molina', phone: '11 7744 2211', days: 40, method: 'Transferencia', items: [['Vestido fiesta', 1, 74000]], payments: [[40, 24000, true], [8, 25000, false]] },
    { name: 'Gabriel Romero', phone: '221 489 7654', days: 19, method: 'Efectivo', items: [['Zapatos vestir negro', 1, 62000]], payments: [[19, 22000, true]] },
    { name: 'Camila Navarro', phone: '11 6321 4789', days: 3, method: 'Mercado Pago / Billetera', items: [['Cartera eco cuero', 1, 39000]], payments: [[3, 19000, true]] },
    { name: 'Andrés Villalba', phone: '379 455 6012', days: 27, method: 'Efectivo', items: [['Conjunto térmico', 1, 44000]], payments: [[27, 20000, true]] },

    // Al día / Saldados ($0 deuda)
    { name: 'Paula Herrera', phone: '11 3098 4512', days: 35, method: 'Transferencia', items: [['Sweater tejido', 1, 34000]], payments: [[35, 17000, true], [4, 17000, false]] },
    { name: 'Nicolás Castro', phone: '351 678 9034', days: 6, method: 'Efectivo', items: [['Remera básica', 2, 14000]], payments: [[6, 28000, true]] },
    { name: 'Carolina Paz', phone: '11 4876 5432', days: 50, method: 'Mercado Pago / Billetera', items: [['Cubrecama King', 1, 58000]], payments: [[50, 28000, true], [15, 30000, false]] },
    { name: 'Sebastián Díaz', phone: '261 432 1098', days: 12, method: 'Tarjeta de Crédito', items: [['Chomba piqué', 2, 19500]], payments: [[12, 39000, true]] },
    { name: 'Laura Giménez', phone: '11 5432 8765', days: 29, method: 'Transferencia', items: [['Pantalón sastrero', 1, 42000]], payments: [[29, 22000, true], [1, 20000, false]] },
    { name: 'Matías Suárez', phone: '342 567 1209', days: 9, method: 'Efectivo', items: [['Bermuda gabardina', 1, 27000]], payments: [[9, 27000, true]] },
  ];

  let receiptCounter = 1001;

  const buildSale = (saleSpec) => {
    const saleReceipt = receiptCounter++;
    const payments = (saleSpec.payments || []).map(([pDays, amount, isInitial]) => ({
      id: generateId('pag'),
      receiptNumber: isInitial ? saleReceipt : receiptCounter++,
      date: daysAgo(pDays),
      amount,
      method: saleSpec.method,
      isInitial,
      note: isInitial ? 'Entrega inicial' : 'Pago mensual',
    }));

    return {
      id: generateId('vta'),
      receiptNumber: saleReceipt,
      date: daysAgo(saleSpec.days),
      paymentMethod: saleSpec.method,
      items: (saleSpec.items || []).map(([description, quantity, unitPrice]) => ({
        description,
        quantity,
        unitPrice,
      })),
      payments,
      lastReminderSentAt: null,
    };
  };

  return specs.map((sp) => {
    const sales = [buildSale(sp), ...(sp.extraSales || []).map(buildSale)];

    return {
      id: generateId('cli'),
      name: sp.name,
      phone: sp.phone,
      notes: '',
      createdAt: daysAgo(sp.days),
      sales,
    };
  });
}
