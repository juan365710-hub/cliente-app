/**
 * Generador nativo de archivos Excel (.xlsx OpenXML) en JavaScript puro (100% offline, sin dependencias).
 * Produce un libro Excel real con dos hojas ("Balance y Cobros" y "Saldos Clientes"), celdas numéricas
 * con formato de moneda, anchos de columna y encabezados estilizados.
 */

import { formatDateShort } from './logic.js';

// Tabla CRC-32 estándar para contenedor ZIP (método Store = 0)
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipStore(files) {
  const encoder = new TextEncoder();
  const entries = files.map((f) => {
    const nameBytes = encoder.encode(f.name);
    const dataBytes = typeof f.content === 'string' ? encoder.encode(f.content) : f.content;
    return {
      nameBytes,
      dataBytes,
      crc: crc32(dataBytes),
      offset: 0,
    };
  });

  let localSize = 0;
  let centralSize = 0;
  for (const e of entries) {
    e.offset = localSize;
    localSize += 30 + e.nameBytes.length + e.dataBytes.length;
    centralSize += 46 + e.nameBytes.length;
  }

  const totalSize = localSize + centralSize + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  let pos = 0;

  for (const e of entries) {
    view.setUint32(pos, 0x04034b50, true); // Local file header signature
    view.setUint16(pos + 4, 20, true); // Version needed (2.0)
    view.setUint16(pos + 6, 0x0800, true); // UTF-8 flag
    view.setUint16(pos + 8, 0, true); // Compression: 0 (stored)
    view.setUint16(pos + 10, 0, true); // Mod time
    view.setUint16(pos + 12, 0x5821, true); // Mod date
    view.setUint32(pos + 14, e.crc, true);
    view.setUint32(pos + 18, e.dataBytes.length, true);
    view.setUint32(pos + 22, e.dataBytes.length, true);
    view.setUint16(pos + 26, e.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true);
    out.set(e.nameBytes, pos + 30);
    out.set(e.dataBytes, pos + 30 + e.nameBytes.length);
    pos += 30 + e.nameBytes.length + e.dataBytes.length;
  }

  const centralStart = pos;
  for (const e of entries) {
    view.setUint32(pos, 0x02014b50, true); // Central directory header
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 6, 20, true);
    view.setUint16(pos + 8, 0x0800, true);
    view.setUint16(pos + 10, 0, true);
    view.setUint16(pos + 12, 0, true);
    view.setUint16(pos + 14, 0x5821, true);
    view.setUint32(pos + 16, e.crc, true);
    view.setUint32(pos + 20, e.dataBytes.length, true);
    view.setUint32(pos + 24, e.dataBytes.length, true);
    view.setUint16(pos + 28, e.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true);
    view.setUint16(pos + 32, 0, true);
    view.setUint16(pos + 34, 0, true);
    view.setUint16(pos + 36, 0, true);
    view.setUint32(pos + 38, 0, true);
    view.setUint32(pos + 42, e.offset, true);
    out.set(e.nameBytes, pos + 46);
    pos += 46 + e.nameBytes.length;
  }

  // End of central directory record
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, entries.length, true);
  view.setUint16(pos + 10, entries.length, true);
  view.setUint32(pos + 12, centralSize, true);
  view.setUint32(pos + 16, centralStart, true);
  view.setUint16(pos + 20, 0, true);

  return out;
}

function xmlEsc(str) {
  return String(str ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function colLetter(colIdx) {
  let n = colIdx + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/**
 * Construye el XML de una hoja a partir de filas [{ v, t: 's'|'n', s: styleId }]
 */
function buildWorksheetXml(rows, colWidths = []) {
  const colsXml =
    colWidths.length > 0
      ? `<cols>${colWidths
          .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
          .join('')}</cols>`
      : '';

  const rowsXml = rows
    .map((cells, rIdx) => {
      if (!cells || cells.length === 0) return '';
      const rowNum = rIdx + 1;
      const cellsXml = cells
        .map((cell, cIdx) => {
          if (cell === null || cell === undefined || cell === '') return '';
          const obj = typeof cell === 'object' ? cell : { v: cell };
          const ref = `${colLetter(cIdx)}${rowNum}`;
          const styleAttr = obj.s !== undefined ? ` s="${obj.s}"` : '';
          if (obj.t === 'n' || (obj.t === undefined && typeof obj.v === 'number' && Number.isFinite(obj.v))) {
            return `<c r="${ref}"${styleAttr}><v>${obj.v}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${xmlEsc(obj.v)}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowNum}">${cellsXml}</row>`;
    })
    .filter(Boolean)
    .join('');

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    colsXml +
    `<sheetData>${rowsXml}</sheetData>` +
    `</worksheet>`
  );
}

function buildStylesXml(currencySymbol = '$') {
  const safeCur = xmlEsc(currencySymbol || '$');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="&quot;${safeCur}&quot;#,##0.##"/>
  </numFmts>
  <fonts count="4">
    <font><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="14"/><color rgb="FF1E40AF"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E40AF"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEFF6FF"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="7">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="3" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="3" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>
  </cellXfs>
</styleSheet>`;
}

export function generateBalanceReportExcel(report, settings) {
  const businessName = settings?.businessName || 'Cobrix';
  const cur = settings?.currencySymbol || '$';
  const todayFormatted = formatDateShort(new Date().toISOString().slice(0, 10));

  // Hoja 1: Resumen y Cobros del período
  const sheet1Rows = [
    [{ v: `${businessName.toUpperCase()} — REPORTE DE BALANCE`, s: 1 }],
    [{ v: `Período: ${report.periodLabel}   |   Emitido: ${todayFormatted}`, s: 0 }],
    [],
    [{ v: 'Indicador', s: 2 }, { v: 'Monto / Valor', s: 2 }, { v: 'Detalle', s: 2 }],
    [
      { v: 'Cobrado en el período', s: 3 },
      { v: report.collected, t: 'n', s: 5 },
      { v: `${report.paymentsCount} cobros (${report.initialCount} señas · ${report.installmentsCount} pagos)`, s: 6 },
    ],
    [
      { v: 'Total vendido en el período', s: 3 },
      { v: report.salesTotal, t: 'n', s: 5 },
      { v: `${report.salesCount} ventas registradas`, s: 6 },
    ],
    [
      { v: 'Lo que te deben todos los clientes', s: 3 },
      { v: report.totalOwedAllClients, t: 'n', s: 5 },
      { v: `${report.debtorsCount} clientes con saldo (${report.overdueClientsCount} con mes vencido)`, s: 6 },
    ],
    [],
  ];

  if (report.methodBreakdown.length > 0) {
    sheet1Rows.push([{ v: 'Medio de pago', s: 2 }, { v: 'Total cobrado', s: 2 }, { v: 'Porcentaje', s: 2 }]);
    for (const m of report.methodBreakdown) {
      const pct = report.collected > 0 ? `${Math.round((m.amount / report.collected) * 100)}%` : '0%';
      sheet1Rows.push([
        { v: m.method, s: 6 },
        { v: m.amount, t: 'n', s: 4 },
        { v: pct, s: 6 },
      ]);
    }
    sheet1Rows.push([]);
  }

  sheet1Rows.push([
    { v: 'Fecha', s: 2 },
    { v: 'Cliente', s: 2 },
    { v: 'Teléfono', s: 2 },
    { v: 'Concepto', s: 2 },
    { v: 'Medio de pago', s: 2 },
    { v: 'Monto cobrado', s: 2 },
  ]);

  if (report.paymentsList.length === 0) {
    sheet1Rows.push([{ v: 'Sin cobros registrados en este período', s: 6 }]);
  } else {
    for (const p of report.paymentsList) {
      sheet1Rows.push([
        { v: formatDateShort(p.date), s: 6 },
        { v: p.clientName, s: 6 },
        { v: p.clientPhone || '-', s: 6 },
        { v: p.concept, s: 6 },
        { v: p.method, s: 6 },
        { v: p.amount, t: 'n', s: 4 },
      ]);
    }
  }

  // Hoja 2: Saldos actuales de todos los clientes
  const sheet2Rows = [
    [{ v: `${businessName.toUpperCase()} — SALDOS QUE DEBEN LOS CLIENTES`, s: 1 }],
    [{ v: `Actualizado al ${todayFormatted}`, s: 0 }],
    [],
    [
      { v: 'Cliente', s: 2 },
      { v: 'Teléfono', s: 2 },
      { v: 'Estado', s: 2 },
      { v: 'Próximo vencimiento', s: 2 },
      { v: 'Total comprado', s: 2 },
      { v: 'Total pagado', s: 2 },
      { v: 'Saldo pendiente', s: 2 },
    ],
  ];

  if (report.debtorsList.length === 0) {
    sheet2Rows.push([{ v: 'Ningún cliente debe saldo actualmente', s: 6 }]);
  } else {
    for (const d of report.debtorsList) {
      const stLabel = d.status === 'vencido' ? 'Pasó el mes' : d.status === 'proximo' ? 'Vence pronto' : 'Al día';
      sheet2Rows.push([
        { v: d.client.name, s: 6 },
        { v: d.client.phone || '-', s: 6 },
        { v: stLabel, s: 6 },
        { v: d.nextDueDate ? formatDateShort(d.nextDueDate) : '-', s: 6 },
        { v: d.totalBought, t: 'n', s: 4 },
        { v: d.totalPaid, t: 'n', s: 4 },
        { v: d.balance, t: 'n', s: 5 },
      ]);
    }
  }

  const files = [
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Balance y Cobros" sheetId="1" r:id="rId1"/>
    <sheet name="Saldos Clientes" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/styles.xml',
      content: buildStylesXml(cur),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: buildWorksheetXml(sheet1Rows, [28, 22, 18, 26, 22, 18]),
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      content: buildWorksheetXml(sheet2Rows, [26, 18, 16, 20, 18, 18, 18]),
    },
  ];

  const zipBytes = buildZipStore(files);
  const blob = new Blob([zipBytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const safePeriod = (report.periodLabel || 'balance')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const filename = `cobrix-balance-${safePeriod}.xlsx`;
  return { blob, filename };
}

export async function shareOrDownloadExcel(blob, filename, title = 'Balance Cobrix') {
  const file = new File([blob], filename, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  if (typeof navigator !== 'undefined' && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        title,
        text: 'Reporte de balance en Excel.',
        files: [file],
      });
      return 'shared';
    } catch (err) {
      if (err && err.name === 'AbortError') return 'cancelled';
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return 'downloaded';
}
