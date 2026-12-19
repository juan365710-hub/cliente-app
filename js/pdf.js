/**
 * Generador de recibos en formato PDF 1.4 puro en JavaScript (100% offline, sin dependencias).
 * Soporta caracteres en español (WinAnsiEncoding), tablas de productos, historial de pagos mensuales
 * y descarga o envío directo con navigator.share en el celular.
 */

import {
  formatDateShort,
  formatMoney,
  getSaleBalance,
  getSaleDueInfo,
  getSalePaid,
  getSaleTotal,
} from './logic.js';

// Mapa de caracteres Unicode fuera de Latin-1 a WinAnsi (CP1252)
const WINANSI_EXTRA = {
  0x20ac: 0x80, // €
  0x201a: 0x82,
  0x0192: 0x83,
  0x201e: 0x84,
  0x2026: 0x85, // …
  0x2020: 0x86,
  0x2021: 0x87,
  0x02c6: 0x88,
  0x2030: 0x89,
  0x0160: 0x8a,
  0x2039: 0x8b,
  0x0152: 0x8c,
  0x017d: 0x8e,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95, // •
  0x2013: 0x96, // –
  0x2014: 0x97, // —
  0x02dc: 0x98,
  0x2122: 0x99,
  0x0161: 0x9a,
  0x203a: 0x9b,
  0x0153: 0x9c,
  0x017e: 0x9e,
  0x0178: 0x9f,
};

function toWinAnsiHex(str) {
  const text = String(str ?? '');
  let hex = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    let byte = 0x3f; // '?'
    if (code >= 0x20 && code <= 0xff && (code < 0x7f || code >= 0xa0)) {
      byte = code;
    } else if (WINANSI_EXTRA[code] !== undefined) {
      byte = WINANSI_EXTRA[code];
    } else if (code === 0x09) {
      byte = 0x20;
    }
    hex += byte.toString(16).padStart(2, '0').toUpperCase();
  }
  return `<${hex}>`;
}

// Anchos aproximados (en milésimas de em) para Helvetica para alineación derecha y ajuste de líneas
function charWidthEm(ch, bold = false) {
  if ('iIl1.,:;\'!| '.includes(ch)) return bold ? 280 : 250;
  if ('fjt()[]{}/\\-'.includes(ch)) return bold ? 340 : 310;
  if ('mwMW@#%&'.includes(ch)) return bold ? 860 : 810;
  if (ch >= 'A' && ch <= 'Z') return bold ? 700 : 660;
  if (ch >= '0' && ch <= '9') return bold ? 560 : 556;
  return bold ? 550 : 510;
}

function measureTextWidth(text, fontSize, bold = false) {
  let sum = 0;
  for (const ch of String(text || '')) {
    sum += charWidthEm(ch, bold);
  }
  return (sum / 1000) * fontSize;
}

function wrapText(text, maxWidth, fontSize, bold = false) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines = [];
  let current = words[0];

  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (measureTextWidth(candidate, fontSize, bold) <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
}

class PdfBuilder {
  constructor() {
    this.pageWidth = 595.28; // A4 puntos
    this.pageHeight = 841.89;
    this.margin = 42;
    this.pages = [[]];
    this.y = this.pageHeight - this.margin;
  }

  get cmds() {
    return this.pages[this.pages.length - 1];
  }

  ensureSpace(neededHeight) {
    if (this.y - neededHeight < this.margin + 24) {
      this.pages.push([]);
      this.y = this.pageHeight - this.margin;
      return true;
    }
    return false;
  }

  setFillRGB(r, g, b) {
    this.cmds.push(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`);
  }

  setStrokeRGB(r, g, b) {
    this.cmds.push(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG`);
  }

  drawRect(x, yBottom, w, h, fill = true, stroke = false) {
    this.cmds.push(`${x.toFixed(2)} ${yBottom.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re`);
    if (fill && stroke) this.cmds.push('B');
    else if (fill) this.cmds.push('f');
    else if (stroke) this.cmds.push('S');
  }

  drawLine(x1, y1, x2, y2, lineWidth = 0.75) {
    this.cmds.push(`${lineWidth.toFixed(2)} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  }

  drawText(text, x, y, { size = 10, bold = false, color = [0.1, 0.12, 0.16], align = 'left' } = {}) {
    const fontKey = bold ? '/F2' : '/F1';
    let drawX = x;
    if (align === 'right') {
      drawX = x - measureTextWidth(text, size, bold);
    } else if (align === 'center') {
      drawX = x - measureTextWidth(text, size, bold) / 2;
    }
    this.setFillRGB(color[0], color[1], color[2]);
    this.cmds.push(
      `BT ${fontKey} ${size.toFixed(1)} Tf 1 0 0 1 ${drawX.toFixed(2)} ${y.toFixed(2)} Tm ${toWinAnsiHex(text)} Tj ET`
    );
  }

  buildBytes() {
    // Objetos PDF:
    // 1: Catalog, 2: Pages, 3: Font F1 (Helvetica), 4: Font F2 (Helvetica-Bold)
    // Luego pares (Page, Content) por cada página
    const objects = [];
    const pageIds = [];

    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
    objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';

    let nextId = 5;
    for (const pageCmds of this.pages) {
      const pageId = nextId++;
      const contentId = nextId++;
      pageIds.push(`${pageId} 0 R`);

      const streamStr = pageCmds.join('\n');
      objects[contentId] = `<< /Length ${streamStr.length} >>\nstream\n${streamStr}\nendstream`;
      objects[pageId] =
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.pageWidth} ${this.pageHeight}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    }

    objects[2] = `<< /Type /Pages /Kids [${pageIds.join(' ')}] /Count ${pageIds.length} >>`;

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (let id = 1; id < objects.length; id++) {
      offsets[id] = pdf.length;
      pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
    }

    const xrefStart = pdf.length;
    pdf += `xref\n0 ${objects.length}\n`;
    pdf += '0000000000 65535 f \n';
    for (let id = 1; id < objects.length; id++) {
      pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;

    const bytes = new Uint8Array(pdf.length);
    for (let i = 0; i < pdf.length; i++) {
      bytes[i] = pdf.charCodeAt(i) & 0xff;
    }
    return bytes;
  }
}

export function generateSaleReceiptPDF(client, sale, settings, targetPayment = null) {
  const cur = settings?.currencySymbol || '$';
  const businessName = settings?.businessName || 'Cobrix';
  const businessPhone = settings?.businessPhone || '';
  const footerText = settings?.receiptFooter || '¡Gracias por tu compra!';

  const total = getSaleTotal(sale);
  const paid = getSalePaid(sale);
  const balance = getSaleBalance(sale);
  const dueInfo = getSaleDueInfo(sale);

  const receiptNo = targetPayment?.receiptNumber || sale.receiptNumber || 'S/N';
  const receiptDate = formatDateShort(targetPayment?.date || sale.date);

  const pdf = new PdfBuilder();
  const contentW = pdf.pageWidth - pdf.margin * 2;
  const left = pdf.margin;
  const right = pdf.pageWidth - pdf.margin;

  // Cabecera azul índigo
  const headerH = 74;
  pdf.setFillRGB(0.118, 0.251, 0.686); // #1E40AF
  pdf.drawRect(left, pdf.y - headerH, contentW, headerH, true, false);

  pdf.drawText(businessName.toUpperCase(), left + 18, pdf.y - 28, {
    size: 16,
    bold: true,
    color: [1, 1, 1],
  });
  if (businessPhone) {
    pdf.drawText(`Tel / WhatsApp: ${businessPhone}`, left + 18, pdf.y - 46, {
      size: 9.5,
      color: [0.85, 0.91, 1],
    });
  }
  pdf.drawText('RECIBO DE COMPRA Y CUENTA', left + 18, pdf.y - 62, {
    size: 8.5,
    bold: true,
    color: [0.75, 0.85, 1],
  });

  pdf.drawText(`RECIBO N° ${receiptNo}`, right - 18, pdf.y - 30, {
    size: 12,
    bold: true,
    color: [1, 1, 1],
    align: 'right',
  });
  pdf.drawText(`Fecha: ${receiptDate}`, right - 18, pdf.y - 48, {
    size: 9.5,
    color: [0.9, 0.94, 1],
    align: 'right',
  });

  pdf.y -= headerH + 18;

  // Tarjeta de Datos del Cliente
  const clientBoxH = 60;
  pdf.setFillRGB(0.965, 0.973, 0.988);
  pdf.setStrokeRGB(0.84, 0.87, 0.92);
  pdf.drawRect(left, pdf.y - clientBoxH, contentW, clientBoxH, true, true);

  pdf.drawText('DATOS DEL CLIENTE', left + 14, pdf.y - 17, {
    size: 8.5,
    bold: true,
    color: [0.35, 0.42, 0.52],
  });
  pdf.drawText(`Nombre: ${client.name || '-'}`, left + 14, pdf.y - 34, {
    size: 11,
    bold: true,
    color: [0.08, 0.1, 0.15],
  });
  pdf.drawText(`Teléfono: ${client.phone || 'No registrado'}`, left + 14, pdf.y - 50, {
    size: 10,
    color: [0.22, 0.27, 0.35],
  });

  pdf.drawText(`Forma de pago: ${sale.paymentMethod || 'Efectivo'}`, right - 14, pdf.y - 34, {
    size: 10,
    bold: true,
    color: [0.15, 0.2, 0.3],
    align: 'right',
  });
  pdf.drawText(`Fecha compra: ${formatDateShort(sale.date)}`, right - 14, pdf.y - 50, {
    size: 9.5,
    color: [0.35, 0.42, 0.52],
    align: 'right',
  });

  pdf.y -= clientBoxH + 18;

  // Tabla de Productos
  pdf.drawText('PRODUCTOS QUE SE LLEVÓ', left, pdf.y, {
    size: 10,
    bold: true,
    color: [0.12, 0.25, 0.68],
  });
  pdf.y -= 10;

  const colDescX = left + 10;
  const colQtyX = left + contentW * 0.62;
  const colUnitX = left + contentW * 0.80;
  const colSubX = right - 10;

  const drawProductsHeader = () => {
    pdf.setFillRGB(0.92, 0.94, 0.98);
    pdf.drawRect(left, pdf.y - 22, contentW, 22, true, false);
    pdf.drawText('Producto / Descripción', colDescX, pdf.y - 14, { size: 9, bold: true });
    pdf.drawText('Cant.', colQtyX, pdf.y - 14, { size: 9, bold: true, align: 'right' });
    pdf.drawText('Precio', colUnitX, pdf.y - 14, { size: 9, bold: true, align: 'right' });
    pdf.drawText('Subtotal', colSubX, pdf.y - 14, { size: 9, bold: true, align: 'right' });
    pdf.y -= 24;
  };

  drawProductsHeader();

  const items = Array.isArray(sale.items) ? sale.items : [];
  const maxDescW = contentW * 0.52;

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const qty = Number(item.quantity) || 1;
    const unit = Number(item.unitPrice) || 0;
    const sub = qty * unit;
    const wrapped = wrapText(item.description || 'Producto', maxDescW, 9.5, false);
    const rowH = Math.max(22, wrapped.length * 13 + 8);

    if (pdf.ensureSpace(rowH + 10)) {
      drawProductsHeader();
    }

    if (idx % 2 === 1) {
      pdf.setFillRGB(0.985, 0.988, 0.995);
      pdf.drawRect(left, pdf.y - rowH, contentW, rowH, true, false);
    }

    let lineY = pdf.y - 14;
    for (const line of wrapped) {
      pdf.drawText(line, colDescX, lineY, { size: 9.5 });
      lineY -= 13;
    }

    pdf.drawText(String(qty), colQtyX, pdf.y - 14, { size: 9.5, align: 'right' });
    pdf.drawText(formatMoney(unit, cur), colUnitX, pdf.y - 14, { size: 9.5, align: 'right' });
    pdf.drawText(formatMoney(sub, cur), colSubX, pdf.y - 14, { size: 9.5, bold: true, align: 'right' });

    pdf.setStrokeRGB(0.88, 0.9, 0.94);
    pdf.drawLine(left, pdf.y - rowH, right, pdf.y - rowH, 0.5);
    pdf.y -= rowH;
  }

  pdf.y -= 16;

  // Historial de pagos (entrega inicial + pagos mensuales)
  const payments = Array.isArray(sale.payments) ? sale.payments : [];
  if (payments.length > 0) {
    pdf.ensureSpace(50);
    pdf.drawText('DETALLE DE ENTREGAS Y PAGOS MENSUALES', left, pdf.y, {
      size: 10,
      bold: true,
      color: [0.12, 0.25, 0.68],
    });
    pdf.y -= 10;

    pdf.setFillRGB(0.92, 0.94, 0.98);
    pdf.drawRect(left, pdf.y - 20, contentW, 20, true, false);
    pdf.drawText('Fecha', left + 10, pdf.y - 13, { size: 8.5, bold: true });
    pdf.drawText('Concepto / Forma de pago', left + 95, pdf.y - 13, { size: 8.5, bold: true });
    pdf.drawText('Monto pagado', right - 10, pdf.y - 13, { size: 8.5, bold: true, align: 'right' });
    pdf.y -= 22;

    for (const p of payments) {
      pdf.ensureSpace(22);
      const concept = p.isInitial ? 'Entrega inicial (lo que dejó)' : p.note || 'Pago mensual';
      const method = p.method || sale.paymentMethod || 'Efectivo';
      pdf.drawText(formatDateShort(p.date), left + 10, pdf.y - 13, { size: 9 });
      pdf.drawText(`${concept} (${method})`, left + 95, pdf.y - 13, { size: 9 });
      pdf.drawText(formatMoney(p.amount, cur), right - 10, pdf.y - 13, {
        size: 9.5,
        bold: true,
        color: [0.06, 0.45, 0.25],
        align: 'right',
      });
      pdf.setStrokeRGB(0.9, 0.92, 0.95);
      pdf.drawLine(left, pdf.y - 20, right, pdf.y - 20, 0.5);
      pdf.y -= 20;
    }

    pdf.y -= 14;
  }

  // Caja Resumen de Totales y Saldo
  const summaryH = balance > 0 ? 104 : 84;
  pdf.ensureSpace(summaryH + 35);

  pdf.setFillRGB(0.965, 0.973, 0.992);
  pdf.setStrokeRGB(0.118, 0.251, 0.686);
  pdf.drawRect(left, pdf.y - summaryH, contentW, summaryH, true, true);

  pdf.drawText('Total de la compra:', left + 16, pdf.y - 22, { size: 10.5 });
  pdf.drawText(formatMoney(total, cur), right - 16, pdf.y - 22, {
    size: 11,
    bold: true,
    align: 'right',
  });

  pdf.drawText('Total entregado / pagado a la fecha:', left + 16, pdf.y - 42, { size: 10.5 });
  pdf.drawText(formatMoney(paid, cur), right - 16, pdf.y - 42, {
    size: 11,
    bold: true,
    color: [0.06, 0.45, 0.25],
    align: 'right',
  });

  pdf.setStrokeRGB(0.8, 0.85, 0.93);
  pdf.drawLine(left + 14, pdf.y - 52, right - 14, pdf.y - 52, 0.75);

  if (balance > 0) {
    pdf.drawText('SALDO A PAGAR EL PRÓXIMO MES:', left + 16, pdf.y - 73, {
      size: 11.5,
      bold: true,
      color: [0.72, 0.14, 0.14],
    });
    pdf.drawText(formatMoney(balance, cur), right - 16, pdf.y - 73, {
      size: 14,
      bold: true,
      color: [0.72, 0.14, 0.14],
      align: 'right',
    });
    if (dueInfo.nextDueDate) {
      pdf.drawText(`Próximo vencimiento mensual estimado: ${formatDateShort(dueInfo.nextDueDate)}`, left + 16, pdf.y - 92, {
        size: 9,
        color: [0.35, 0.42, 0.52],
      });
    }
  } else {
    pdf.drawText('ESTADO DE LA CUENTA:', left + 16, pdf.y - 71, {
      size: 11,
      bold: true,
      color: [0.06, 0.45, 0.25],
    });
    pdf.drawText('CUENTA SALDADA ($0)', right - 16, pdf.y - 71, {
      size: 12,
      bold: true,
      color: [0.06, 0.45, 0.25],
      align: 'right',
    });
  }

  pdf.y -= summaryH + 24;

  // Pie de página
  pdf.drawText(footerText, pdf.pageWidth / 2, pdf.y, {
    size: 10,
    bold: true,
    color: [0.32, 0.38, 0.48],
    align: 'center',
  });

  const bytes = pdf.buildBytes();
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const safeName = (client.name || 'cliente')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '');
  const filename = `recibo-${receiptNo}-${safeName || 'cliente'}.pdf`;

  return { blob, filename };
}

/**
 * Genera un Comprobante Unificado PDF combinando múltiples compras de un mismo cliente
 * sin alterar ni borrar sus comprobantes individuales.
 */
export function generateUnifiedClientReceiptPDF(client, salesList, settings) {
  const cur = settings?.currencySymbol || '$';
  const businessName = settings?.businessName || 'Cobrix';
  const businessPhone = settings?.businessPhone || '';
  const footerText = settings?.receiptFooter || '¡Gracias por tu compra!';
  const todayIso = new Date().toISOString().slice(0, 10);
  const todayFormatted = formatDateShort(todayIso);

  const validSales = [...(Array.isArray(salesList) ? salesList : client.sales || [])].sort((a, b) =>
    (a.date || '') < (b.date || '') ? -1 : (a.date || '') > (b.date || '') ? 1 : 0
  );

  let grandTotal = 0;
  let grandPaid = 0;
  let grandBalance = 0;
  let earliestDue = null;
  const receiptNumbers = [];
  const allPayments = [];

  for (const s of validSales) {
    grandTotal += getSaleTotal(s);
    grandPaid += getSalePaid(s);
    const due = getSaleDueInfo(s, todayIso);
    grandBalance += due.balance;
    if (due.nextDueDate && (!earliestDue || due.nextDueDate < earliestDue)) {
      earliestDue = due.nextDueDate;
    }
    if (s.receiptNumber) receiptNumbers.push(`N° ${s.receiptNumber}`);
    for (const p of s.payments || []) {
      allPayments.push({
        ...p,
        saleReceiptNumber: s.receiptNumber || '-',
        saleMethod: s.paymentMethod || 'Efectivo',
      });
    }
  }

  allPayments.sort((a, b) => ((a.date || '') < (b.date || '') ? -1 : (a.date || '') > (b.date || '') ? 1 : 0));

  const pdf = new PdfBuilder();
  const contentW = pdf.pageWidth - pdf.margin * 2;
  const left = pdf.margin;
  const right = pdf.pageWidth - pdf.margin;

  // Cabecera azul índigo
  const headerH = 76;
  pdf.setFillRGB(0.118, 0.251, 0.686);
  pdf.drawRect(left, pdf.y - headerH, contentW, headerH, true, false);

  pdf.drawText(businessName.toUpperCase(), left + 18, pdf.y - 27, {
    size: 16,
    bold: true,
    color: [1, 1, 1],
  });
  if (businessPhone) {
    pdf.drawText(`Tel / WhatsApp: ${businessPhone}`, left + 18, pdf.y - 45, {
      size: 9.5,
      color: [0.85, 0.91, 1],
    });
  }
  pdf.drawText('COMPROBANTE UNIFICADO DE COMPRAS Y CUENTA', left + 18, pdf.y - 62, {
    size: 8.5,
    bold: true,
    color: [0.75, 0.85, 1],
  });

  pdf.drawText('RESUMEN UNIFICADO', right - 18, pdf.y - 29, {
    size: 11.5,
    bold: true,
    color: [1, 1, 1],
    align: 'right',
  });
  pdf.drawText(`Fecha: ${todayFormatted}`, right - 18, pdf.y - 47, {
    size: 9.5,
    color: [0.9, 0.94, 1],
    align: 'right',
  });
  pdf.drawText(`${validSales.length} compras unificadas`, right - 18, pdf.y - 62, {
    size: 8.5,
    color: [0.82, 0.9, 1],
    align: 'right',
  });

  pdf.y -= headerH + 18;

  // Tarjeta de Datos del Cliente
  const receiptsLine = receiptNumbers.length > 0 ? receiptNumbers.join(', ') : 'S/N';
  const wrappedReceipts = wrapText(`Comprobantes incluidos: ${receiptsLine}`, contentW - 28, 8.8, false);
  const clientBoxH = 60 + Math.max(0, wrappedReceipts.length - 1) * 12 + 12;

  pdf.setFillRGB(0.965, 0.973, 0.988);
  pdf.setStrokeRGB(0.84, 0.87, 0.92);
  pdf.drawRect(left, pdf.y - clientBoxH, contentW, clientBoxH, true, true);

  pdf.drawText('DATOS DEL CLIENTE', left + 14, pdf.y - 16, {
    size: 8.5,
    bold: true,
    color: [0.35, 0.42, 0.52],
  });
  pdf.drawText(`Nombre: ${client.name || '-'}`, left + 14, pdf.y - 33, {
    size: 11,
    bold: true,
    color: [0.08, 0.1, 0.15],
  });
  pdf.drawText(`Teléfono: ${client.phone || 'No registrado'}`, right - 14, pdf.y - 33, {
    size: 10,
    color: [0.22, 0.27, 0.35],
    align: 'right',
  });

  let recY = pdf.y - 50;
  for (const line of wrappedReceipts) {
    pdf.drawText(line, left + 14, recY, {
      size: 8.8,
      color: [0.28, 0.35, 0.46],
    });
    recY -= 12;
  }

  pdf.y -= clientBoxH + 18;

  // Resumen compacto de cada compra incluida en este comprobante unificado
  pdf.ensureSpace(48);
  pdf.drawText('RESUMEN DE CADA COMPRA INCLUIDA', left, pdf.y, {
    size: 10,
    bold: true,
    color: [0.12, 0.25, 0.68],
  });
  pdf.y -= 10;

  const colSumSaleX = left + 8;
  const colSumDateX = left + 150;
  const colSumTotalX = left + contentW * 0.62;
  const colSumPaidX = left + contentW * 0.80;
  const colSumBalX = right - 8;

  const drawUnifiedSalesSummaryHeader = () => {
    pdf.setFillRGB(0.92, 0.94, 0.98);
    pdf.drawRect(left, pdf.y - 20, contentW, 20, true, false);
    pdf.drawText('Compra / Recibo', colSumSaleX, pdf.y - 13, { size: 8.5, bold: true });
    pdf.drawText('Fecha', colSumDateX, pdf.y - 13, { size: 8.5, bold: true });
    pdf.drawText('Total compra', colSumTotalX, pdf.y - 13, { size: 8.5, bold: true, align: 'right' });
    pdf.drawText('Pagado', colSumPaidX, pdf.y - 13, { size: 8.5, bold: true, align: 'right' });
    pdf.drawText('Saldo', colSumBalX, pdf.y - 13, { size: 8.5, bold: true, align: 'right' });
    pdf.y -= 22;
  };
  drawUnifiedSalesSummaryHeader();

  for (let idx = 0; idx < validSales.length; idx++) {
    const sale = validSales[idx];
    if (pdf.ensureSpace(22)) {
      drawUnifiedSalesSummaryHeader();
    }
    const sTotal = getSaleTotal(sale);
    const sPaid = getSalePaid(sale);
    const sBal = getSaleBalance(sale);
    pdf.drawText(`Compra ${idx + 1} · Recibo N° ${sale.receiptNumber || '-'}`, colSumSaleX, pdf.y - 13, {
      size: 8.8,
      bold: true,
    });
    pdf.drawText(formatDateShort(sale.date), colSumDateX, pdf.y - 13, { size: 8.8 });
    pdf.drawText(formatMoney(sTotal, cur), colSumTotalX, pdf.y - 13, { size: 8.8, align: 'right' });
    pdf.drawText(formatMoney(sPaid, cur), colSumPaidX, pdf.y - 13, {
      size: 8.8,
      color: [0.06, 0.45, 0.25],
      align: 'right',
    });
    pdf.drawText(formatMoney(sBal, cur), colSumBalX, pdf.y - 13, {
      size: 8.8,
      bold: true,
      color: sBal > 0 ? [0.72, 0.14, 0.14] : [0.06, 0.45, 0.25],
      align: 'right',
    });
    pdf.setStrokeRGB(0.9, 0.92, 0.95);
    pdf.drawLine(left, pdf.y - 19, right, pdf.y - 19, 0.5);
    pdf.y -= 19;
  }

  pdf.y -= 16;
  pdf.ensureSpace(50);

  // Tabla unificada de todos los productos de las compras incluidas
  pdf.drawText('DETALLE UNIFICADO DE PRODUCTOS', left, pdf.y, {
    size: 10,
    bold: true,
    color: [0.12, 0.25, 0.68],
  });
  pdf.y -= 10;

  const colDateX = left + 8;
  const colDescX = left + 106;
  const colQtyX = left + contentW * 0.68;
  const colUnitX = left + contentW * 0.83;
  const colSubX = right - 8;

  const drawUnifiedItemsHeader = () => {
    pdf.setFillRGB(0.92, 0.94, 0.98);
    pdf.drawRect(left, pdf.y - 22, contentW, 22, true, false);
    pdf.drawText('Fecha / Recibo', colDateX, pdf.y - 14, { size: 8.5, bold: true });
    pdf.drawText('Producto', colDescX, pdf.y - 14, { size: 8.5, bold: true });
    pdf.drawText('Cant.', colQtyX, pdf.y - 14, { size: 8.5, bold: true, align: 'right' });
    pdf.drawText('Precio', colUnitX, pdf.y - 14, { size: 8.5, bold: true, align: 'right' });
    pdf.drawText('Subtotal', colSubX, pdf.y - 14, { size: 8.5, bold: true, align: 'right' });
    pdf.y -= 24;
  };

  drawUnifiedItemsHeader();

  const maxDescW = contentW * 0.43;
  let rowIndex = 0;

  for (const sale of validSales) {
    const saleTag = `${formatDateShort(sale.date)} · #${sale.receiptNumber || '-'}`;
    for (const item of sale.items || []) {
      const qty = Number(item.quantity) || 1;
      const unit = Number(item.unitPrice) || 0;
      const sub = qty * unit;
      const wrapped = wrapText(item.description || 'Producto', maxDescW, 9.2, false);
      const rowH = Math.max(22, wrapped.length * 12.5 + 8);

      if (pdf.ensureSpace(rowH + 10)) {
        drawUnifiedItemsHeader();
      }

      if (rowIndex % 2 === 1) {
        pdf.setFillRGB(0.985, 0.988, 0.995);
        pdf.drawRect(left, pdf.y - rowH, contentW, rowH, true, false);
      }
      rowIndex += 1;

      pdf.drawText(saleTag, colDateX, pdf.y - 14, {
        size: 8.3,
        color: [0.32, 0.38, 0.48],
      });

      let lineY = pdf.y - 14;
      for (const line of wrapped) {
        pdf.drawText(line, colDescX, lineY, { size: 9.2 });
        lineY -= 12.5;
      }

      pdf.drawText(String(qty), colQtyX, pdf.y - 14, { size: 9, align: 'right' });
      pdf.drawText(formatMoney(unit, cur), colUnitX, pdf.y - 14, { size: 9, align: 'right' });
      pdf.drawText(formatMoney(sub, cur), colSubX, pdf.y - 14, { size: 9.2, bold: true, align: 'right' });

      pdf.setStrokeRGB(0.88, 0.9, 0.94);
      pdf.drawLine(left, pdf.y - rowH, right, pdf.y - rowH, 0.5);
      pdf.y -= rowH;
    }
  }

  pdf.y -= 16;

  // Historial unificado de pagos y entregas
  if (allPayments.length > 0) {
    pdf.ensureSpace(50);
    pdf.drawText('HISTORIAL UNIFICADO DE ENTREGAS Y PAGOS', left, pdf.y, {
      size: 10,
      bold: true,
      color: [0.12, 0.25, 0.68],
    });
    pdf.y -= 10;

    const drawPaymentsHead = () => {
      pdf.setFillRGB(0.92, 0.94, 0.98);
      pdf.drawRect(left, pdf.y - 20, contentW, 20, true, false);
      pdf.drawText('Fecha', left + 8, pdf.y - 13, { size: 8.5, bold: true });
      pdf.drawText('Recibo / Concepto / Forma de pago', left + 88, pdf.y - 13, { size: 8.5, bold: true });
      pdf.drawText('Monto pagado', right - 8, pdf.y - 13, { size: 8.5, bold: true, align: 'right' });
      pdf.y -= 22;
    };
    drawPaymentsHead();

    for (const p of allPayments) {
      if (pdf.ensureSpace(22)) {
        drawPaymentsHead();
      }
      const concept = p.isInitial ? 'Entrega inicial' : p.note || 'Pago mensual';
      const method = p.method || p.saleMethod || 'Efectivo';
      pdf.drawText(formatDateShort(p.date), left + 8, pdf.y - 13, { size: 8.8 });
      pdf.drawText(`Compra #${p.saleReceiptNumber} · ${concept} (${method})`, left + 88, pdf.y - 13, {
        size: 8.8,
      });
      pdf.drawText(formatMoney(p.amount, cur), right - 8, pdf.y - 13, {
        size: 9.2,
        bold: true,
        color: [0.06, 0.45, 0.25],
        align: 'right',
      });
      pdf.setStrokeRGB(0.9, 0.92, 0.95);
      pdf.drawLine(left, pdf.y - 20, right, pdf.y - 20, 0.5);
      pdf.y -= 20;
    }

    pdf.y -= 14;
  }

  // Caja Resumen General Unificado
  const summaryH = grandBalance > 0 ? 104 : 84;
  pdf.ensureSpace(summaryH + 35);

  pdf.setFillRGB(0.965, 0.973, 0.992);
  pdf.setStrokeRGB(0.118, 0.251, 0.686);
  pdf.drawRect(left, pdf.y - summaryH, contentW, summaryH, true, true);

  pdf.drawText('Total acumulado de compras:', left + 16, pdf.y - 22, { size: 10.5 });
  pdf.drawText(formatMoney(grandTotal, cur), right - 16, pdf.y - 22, {
    size: 11,
    bold: true,
    align: 'right',
  });

  pdf.drawText('Total entregado / pagado a la fecha:', left + 16, pdf.y - 42, { size: 10.5 });
  pdf.drawText(formatMoney(grandPaid, cur), right - 16, pdf.y - 42, {
    size: 11,
    bold: true,
    color: [0.06, 0.45, 0.25],
    align: 'right',
  });

  pdf.setStrokeRGB(0.8, 0.85, 0.93);
  pdf.drawLine(left + 14, pdf.y - 52, right - 14, pdf.y - 52, 0.75);

  if (grandBalance > 0) {
    pdf.drawText('SALDO TOTAL UNIFICADO A PAGAR:', left + 16, pdf.y - 73, {
      size: 11.5,
      bold: true,
      color: [0.72, 0.14, 0.14],
    });
    pdf.drawText(formatMoney(grandBalance, cur), right - 16, pdf.y - 73, {
      size: 14,
      bold: true,
      color: [0.72, 0.14, 0.14],
      align: 'right',
    });
    if (earliestDue) {
      pdf.drawText(`Próximo vencimiento mensual estimado: ${formatDateShort(earliestDue)}`, left + 16, pdf.y - 92, {
        size: 9,
        color: [0.35, 0.42, 0.52],
      });
    }
  } else {
    pdf.drawText('ESTADO GENERAL DE LA CUENTA:', left + 16, pdf.y - 71, {
      size: 11,
      bold: true,
      color: [0.06, 0.45, 0.25],
    });
    pdf.drawText('CUENTA SALDADA ($0)', right - 16, pdf.y - 71, {
      size: 12,
      bold: true,
      color: [0.06, 0.45, 0.25],
      align: 'right',
    });
  }

  pdf.y -= summaryH + 24;

  pdf.drawText(footerText, pdf.pageWidth / 2, pdf.y, {
    size: 10,
    bold: true,
    color: [0.32, 0.38, 0.48],
    align: 'center',
  });

  const bytes = pdf.buildBytes();
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const safeName = (client.name || 'cliente')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '');
  const filename = `comprobante-unificado-${safeName || 'cliente'}-${todayIso}.pdf`;

  return { blob, filename };
}

export function generateBalanceReportPDF(report, settings) {
  const cur = settings?.currencySymbol || '$';
  const businessName = settings?.businessName || 'Cobrix';
  const businessPhone = settings?.businessPhone || '';
  const todayFormatted = formatDateShort(new Date().toISOString().slice(0, 10));

  const pdf = new PdfBuilder();
  const contentW = pdf.pageWidth - pdf.margin * 2;
  const left = pdf.margin;
  const right = pdf.pageWidth - pdf.margin;

  // Cabecera
  const headerH = 74;
  pdf.setFillRGB(0.118, 0.251, 0.686);
  pdf.drawRect(left, pdf.y - headerH, contentW, headerH, true, false);

  pdf.drawText(businessName.toUpperCase(), left + 18, pdf.y - 28, {
    size: 16,
    bold: true,
    color: [1, 1, 1],
  });
  pdf.drawText(`REPORTE DE BALANCE — ${(report.periodLabel || '').toUpperCase()}`, left + 18, pdf.y - 47, {
    size: 10,
    bold: true,
    color: [0.85, 0.91, 1],
  });
  if (businessPhone) {
    pdf.drawText(`Tel: ${businessPhone}`, left + 18, pdf.y - 63, {
      size: 8.5,
      color: [0.78, 0.86, 1],
    });
  }
  pdf.drawText(`Emitido: ${todayFormatted}`, right - 18, pdf.y - 30, {
    size: 9.5,
    color: [0.9, 0.94, 1],
    align: 'right',
  });

  pdf.y -= headerH + 18;

  // Caja Resumen del Período
  const summaryH = 88;
  pdf.setFillRGB(0.965, 0.973, 0.992);
  pdf.setStrokeRGB(0.118, 0.251, 0.686);
  pdf.drawRect(left, pdf.y - summaryH, contentW, summaryH, true, true);

  pdf.drawText(`Cobrado en el período (${report.paymentsCount} cobros):`, left + 16, pdf.y - 22, {
    size: 10.5,
    bold: true,
  });
  pdf.drawText(formatMoney(report.collected, cur), right - 16, pdf.y - 22, {
    size: 12,
    bold: true,
    color: [0.04, 0.47, 0.34],
    align: 'right',
  });

  pdf.drawText(`Total vendido en el período (${report.salesCount} ventas):`, left + 16, pdf.y - 42, {
    size: 10,
  });
  pdf.drawText(formatMoney(report.salesTotal, cur), right - 16, pdf.y - 42, {
    size: 10.5,
    bold: true,
    align: 'right',
  });

  pdf.setStrokeRGB(0.82, 0.86, 0.93);
  pdf.drawLine(left + 14, pdf.y - 52, right - 14, pdf.y - 52, 0.6);

  pdf.drawText(
    `Deuda actual de todos los clientes (${report.debtorsCount} con saldo · ${report.overdueClientsCount} vencidos):`,
    left + 16,
    pdf.y - 72,
    { size: 10, bold: true, color: [0.72, 0.14, 0.14] }
  );
  pdf.drawText(formatMoney(report.totalOwedAllClients, cur), right - 16, pdf.y - 72, {
    size: 12.5,
    bold: true,
    color: [0.72, 0.14, 0.14],
    align: 'right',
  });

  pdf.y -= summaryH + 18;

  // Desglose por forma de pago
  if (report.methodBreakdown.length > 0) {
    pdf.ensureSpace(46);
    pdf.drawText('COBROS POR MEDIO DE PAGO', left, pdf.y, {
      size: 10,
      bold: true,
      color: [0.12, 0.25, 0.68],
    });
    pdf.y -= 10;

    for (const row of report.methodBreakdown) {
      pdf.ensureSpace(20);
      const pct = report.collected > 0 ? Math.round((row.amount / report.collected) * 100) : 0;
      pdf.drawText(`${row.method} (${pct}%)`, left + 10, pdf.y - 13, { size: 9.5 });
      pdf.drawText(formatMoney(row.amount, cur), right - 10, pdf.y - 13, {
        size: 9.5,
        bold: true,
        align: 'right',
      });
      pdf.setStrokeRGB(0.9, 0.92, 0.95);
      pdf.drawLine(left, pdf.y - 18, right, pdf.y - 18, 0.5);
      pdf.y -= 18;
    }
    pdf.y -= 14;
  }

  // Tabla de cobros recibidos en el período
  pdf.ensureSpace(50);
  pdf.drawText(`DETALLE DE COBROS (${report.periodLabel.toUpperCase()})`, left, pdf.y, {
    size: 10,
    bold: true,
    color: [0.12, 0.25, 0.68],
  });
  pdf.y -= 10;

  if (report.paymentsList.length === 0) {
    pdf.drawText('No se registraron cobros en este período.', left + 10, pdf.y - 14, {
      size: 9.5,
      color: [0.4, 0.45, 0.52],
    });
    pdf.y -= 28;
  } else {
    const drawPaymentsHeader = () => {
      pdf.setFillRGB(0.92, 0.94, 0.98);
      pdf.drawRect(left, pdf.y - 20, contentW, 20, true, false);
      pdf.drawText('Fecha', left + 8, pdf.y - 13, { size: 8.5, bold: true });
      pdf.drawText('Cliente', left + 74, pdf.y - 13, { size: 8.5, bold: true });
      pdf.drawText('Concepto / Medio', left + 235, pdf.y - 13, { size: 8.5, bold: true });
      pdf.drawText('Monto', right - 8, pdf.y - 13, { size: 8.5, bold: true, align: 'right' });
      pdf.y -= 22;
    };
    drawPaymentsHeader();

    for (const item of report.paymentsList) {
      if (pdf.ensureSpace(22)) {
        drawPaymentsHeader();
      }
      const cliName = wrapText(item.clientName || '-', 150, 9)[0];
      const concept = wrapText(`${item.concept} (${item.method})`, 185, 8.5)[0];
      pdf.drawText(formatDateShort(item.date), left + 8, pdf.y - 13, { size: 8.5 });
      pdf.drawText(cliName, left + 74, pdf.y - 13, { size: 9, bold: true });
      pdf.drawText(concept, left + 235, pdf.y - 13, { size: 8.5 });
      pdf.drawText(formatMoney(item.amount, cur), right - 8, pdf.y - 13, {
        size: 9,
        bold: true,
        color: [0.04, 0.47, 0.34],
        align: 'right',
      });
      pdf.setStrokeRGB(0.9, 0.92, 0.95);
      pdf.drawLine(left, pdf.y - 19, right, pdf.y - 19, 0.5);
      pdf.y -= 19;
    }
    pdf.y -= 14;
  }

  // Tabla de clientes con saldo pendiente
  pdf.ensureSpace(50);
  pdf.drawText('CLIENTES CON SALDO PENDIENTE ACTUAL', left, pdf.y, {
    size: 10,
    bold: true,
    color: [0.12, 0.25, 0.68],
  });
  pdf.y -= 10;

  if (report.debtorsList.length === 0) {
    pdf.drawText('Ningún cliente registra deuda pendiente.', left + 10, pdf.y - 14, {
      size: 9.5,
      color: [0.4, 0.45, 0.52],
    });
  } else {
    const drawDebtorsHeader = () => {
      pdf.setFillRGB(0.92, 0.94, 0.98);
      pdf.drawRect(left, pdf.y - 20, contentW, 20, true, false);
      pdf.drawText('Cliente', left + 8, pdf.y - 13, { size: 8.5, bold: true });
      pdf.drawText('Teléfono', left + 185, pdf.y - 13, { size: 8.5, bold: true });
      pdf.drawText('Estado', left + 305, pdf.y - 13, { size: 8.5, bold: true });
      pdf.drawText('Saldo debe', right - 8, pdf.y - 13, { size: 8.5, bold: true, align: 'right' });
      pdf.y -= 22;
    };
    drawDebtorsHeader();

    for (const d of report.debtorsList) {
      if (pdf.ensureSpace(22)) {
        drawDebtorsHeader();
      }
      const cliName = wrapText(d.client.name || '-', 170, 9)[0];
      const stLabel =
        d.status === 'vencido'
          ? 'Pasó el mes'
          : d.nextDueDate
          ? `Próx. ${formatDateShort(d.nextDueDate)}`
          : 'Al día';
      pdf.drawText(cliName, left + 8, pdf.y - 13, { size: 9, bold: true });
      pdf.drawText(d.client.phone || '-', left + 185, pdf.y - 13, { size: 8.5 });
      pdf.drawText(stLabel, left + 305, pdf.y - 13, {
        size: 8.5,
        color: d.status === 'vencido' ? [0.72, 0.14, 0.14] : [0.2, 0.25, 0.35],
      });
      pdf.drawText(formatMoney(d.balance, cur), right - 8, pdf.y - 13, {
        size: 9,
        bold: true,
        color: [0.72, 0.14, 0.14],
        align: 'right',
      });
      pdf.setStrokeRGB(0.9, 0.92, 0.95);
      pdf.drawLine(left, pdf.y - 19, right, pdf.y - 19, 0.5);
      pdf.y -= 19;
    }
  }

  const bytes = pdf.buildBytes();
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const safePeriod = (report.periodLabel || 'balance')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const filename = `cobrix-balance-${safePeriod}.pdf`;
  return { blob, filename };
}

export function downloadPdfBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function shareOrDownloadPdf(blob, filename, title = 'Recibo de compra') {
  const file = new File([blob], filename, { type: 'application/pdf' });
  if (typeof navigator !== 'undefined' && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        title,
        text: 'Te envío tu recibo en PDF.',
        files: [file],
      });
      return 'shared';
    } catch (err) {
      if (err && err.name === 'AbortError') return 'cancelled';
    }
  }
  downloadPdfBlob(blob, filename);
  return 'downloaded';
}
