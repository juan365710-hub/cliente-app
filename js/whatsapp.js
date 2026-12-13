/**
 * Utilidades para enviar recordatorios por WhatsApp y notificaciones locales.
 */

import { formatDateShort, formatMoney } from './logic.js';

export function normalizePhoneForWhatsApp(rawPhone, defaultCountryCode = '549') {
  if (!rawPhone) return '';
  let trimmed = String(rawPhone).trim();
  const hasPlus = trimmed.startsWith('+');
  let digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';

  // Si ya empieza con + o tiene más de 11 dígitos con código internacional, lo dejamos
  if (hasPlus) {
    return digits;
  }

  // Quitar 0 inicial típico de códigos de área locales (ej. 011 -> 11)
  if (digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  // Si el usuario escribió 15 después del código de área (Argentina), lo conservamos o normalizamos si es corto
  const cc = String(defaultCountryCode || '').replace(/\D/g, '');
  if (cc && !digits.startsWith(cc) && digits.length <= 10) {
    return `${cc}${digits}`;
  }
  return digits;
}

export function buildWhatsAppMessage(client, balance, settings, extra = {}) {
  const template =
    settings?.whatsappTemplate ||
    'Hola {nombre}, ¿cómo estás? Te escribo de {negocio} por tu cuenta. Tu saldo pendiente es {saldo}.';

  const formattedBalance = formatMoney(balance, settings?.currencySymbol || '$');
  const nextDue = extra.nextDueDate ? formatDateShort(extra.nextDueDate) : 'este mes';

  return template
    .replaceAll('{nombre}', client.name || 'Cliente')
    .replaceAll('{negocio}', settings?.businessName || 'Cobrix')
    .replaceAll('{saldo}', formattedBalance)
    .replaceAll('{fecha}', nextDue);
}

export function buildWhatsAppUrl(phone, message, defaultCountryCode = '549') {
  const normalized = normalizePhoneForWhatsApp(phone, defaultCountryCode);
  const encodedText = encodeURIComponent(message);
  if (!normalized) {
    return `https://wa.me/?text=${encodedText}`;
  }
  return `https://wa.me/${normalized}?text=${encodedText}`;
}

export async function requestNotificationPermission() {
  if (typeof Notification === 'undefined') {
    return { supported: false, permission: 'denied' };
  }
  const permission = await Notification.requestPermission();
  return { supported: true, permission };
}

export function notifyOverdueClientsIfAllowed(overdueClients, settings) {
  if (!settings?.notificationsEnabled) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  if (!overdueClients || overdueClients.length === 0) return;

  const sessionKey = `notified_${new Date().toISOString().slice(0, 10)}`;
  if (sessionStorage.getItem(sessionKey)) return;

  const count = overdueClients.length;
  const names = overdueClients
    .slice(0, 3)
    .map((c) => c.name)
    .join(', ');
  const body =
    count === 1
      ? `Pasó el mes de ${names}. Tocá para enviarle mensaje por su cuenta.`
      : `Tenés ${count} clientes con el mes cumplido (${names}${count > 3 ? '...' : ''}).`;

  try {
    new Notification('Recordatorio de cobros', {
      body,
      icon: './icon-192.png',
      tag: 'cobros-mensuales',
    });
    sessionStorage.setItem(sessionKey, '1');
  } catch (err) {
    // Algunos navegadores móviles requieren ServiceWorkerRegistration.showNotification
    if (navigator.serviceWorker?.ready) {
      navigator.serviceWorker.ready.then((reg) => {
        reg.showNotification('Recordatorio de cobros', {
          body,
          icon: './icon-192.png',
          tag: 'cobros-mensuales',
        });
        sessionStorage.setItem(sessionKey, '1');
      }).catch(() => {});
    }
  }
}
