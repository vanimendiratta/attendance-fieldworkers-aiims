'use strict';

/**
 * Zero-dependency pure-JavaScript PDF 1.4 Report Generator (A4 Landscape).
 * Generates crisp, formatted institutional PDF reports with:
 *  - Navy header band + report title & subtitle
 *  - Filter summary & generation timestamp metadata bar
 *  - Repeating table header row across multi-page reports
 *  - Alternating zebra-striped rows with automatic ellipsis truncation
 *  - Page footers ("Page X of Y")
 *
 * Requires no external npm packages or internet access.
 */

const PAGE_W = 841.89; // A4 Landscape width in pt
const PAGE_H = 595.28; // A4 Landscape height in pt
const MARGIN_X = 28;
const CONTENT_W = PAGE_W - MARGIN_X * 2;
const HEADER_TOP = PAGE_H - 26;
const FOOTER_Y = 22;

function sanitizePdfText(input) {
  if (input == null) return '';
  let str = String(input)
    .replace(/\r?\n|\t/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2192/g, '->')
    .replace(/\u00B7/g, '|')
    .replace(/\u00B1/g, '+/-')
    .replace(/\u00B0/g, ' deg')
    .replace(/\u20B9/g, 'Rs.')
    .replace(/\u2026/g, '...');

  // Strip any remaining non-ASCII bytes outside printable Latin-1 subset
  str = str.replace(/[^\x20-\x7E]/g, ' ');
  return str.trim();
}

function escapePdfLiteral(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function estimateCharWidth(fontSize) {
  // Average width for Helvetica glyph is ~0.52 * fontSize
  return fontSize * 0.52;
}

function truncateText(text, maxWidthPt, fontSize) {
  const clean = sanitizePdfText(text);
  if (!clean) return '';
  const charW = estimateCharWidth(fontSize);
  const maxChars = Math.max(3, Math.floor((maxWidthPt - 8) / charW));
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(1, maxChars - 3)) + '...';
}

function drawText(cmds, x, y, text, { font = 'F1', size = 8, color = '0.07 0.09 0.15' } = {}) {
  cmds.push(`${color} rg`);
  cmds.push(`BT /${font} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapePdfLiteral(text)}) Tj ET`);
}

function drawRect(cmds, x, y, w, h, { fill = null, stroke = null, lineWidth = 0.5 } = {}) {
  cmds.push(`${lineWidth} w`);
  if (fill) cmds.push(`${fill} rg`);
  if (stroke) cmds.push(`${stroke} RG`);
  const op = fill && stroke ? 'B' : (fill ? 'f' : 'S');
  cmds.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${op}`);
}

/**
 * Generate a formatted multi-page PDF buffer from structured table data.
 *
 * @param {Object} options
 * @param {string} options.title - Report title (e.g. "Organization Employees Directory")
 * @param {string} [options.subtitle] - Subtitle / org line
 * @param {Array<{label: string, value: string}>} [options.metadata] - Filter / summary pairs
 * @param {Array<{key: string, label: string, width: number, format?: Function}>} options.columns - Column specs (widths are relative weights)
 * @param {Array<Object>} options.rows - Data rows
 * @returns {Buffer} PDF binary buffer
 */
function buildTablePdf({ title, subtitle = 'AIIMS CDER Real-Time Attendance & Operations System', metadata = [], columns = [], rows = [] }) {
  const safeTitle = sanitizePdfText(title || 'Report');
  const safeSubtitle = sanitizePdfText(subtitle);
  const generatedAt = sanitizePdfText(new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  }) + ' IST');

  // Normalize column widths to fit CONTENT_W exactly
  const totalWeight = columns.reduce((acc, c) => acc + (c.width || 1), 0) || 1;
  const colWidths = columns.map((c) => ((c.width || 1) / totalWeight) * CONTENT_W);

  const HEADER_BAND_H = 44;
  const META_BAR_H = 22;
  const TABLE_HEADER_H = 22;
  const ROW_H = 18;
  const FONT_DATA = 7.2;
  const FONT_HEADER = 7.5;

  // Paginate rows
  const firstPageTableTop = HEADER_TOP - HEADER_BAND_H - META_BAR_H - 12;
  const otherPageTableTop = HEADER_TOP - 28;
  const tableBottom = FOOTER_Y + 18;

  const firstPageRows = Math.max(1, Math.floor((firstPageTableTop - TABLE_HEADER_H - tableBottom) / ROW_H));
  const otherPageRows = Math.max(1, Math.floor((otherPageTableTop - TABLE_HEADER_H - tableBottom) / ROW_H));

  const pagesRows = [];
  if (rows.length === 0) {
    pagesRows.push([]);
  } else {
    let idx = 0;
    pagesRows.push(rows.slice(idx, idx + firstPageRows));
    idx += firstPageRows;
    while (idx < rows.length) {
      pagesRows.push(rows.slice(idx, idx + otherPageRows));
      idx += otherPageRows;
    }
  }

  const totalPages = pagesRows.length;
  const pageStreams = [];

  for (let p = 0; p < totalPages; p++) {
    const cmds = [];
    const isFirst = p === 0;

    let tableTop;
    if (isFirst) {
      // Institutional navy header band
      drawRect(cmds, MARGIN_X, HEADER_TOP - HEADER_BAND_H, CONTENT_W, HEADER_BAND_H, { fill: '0.07 0.14 0.27' });
      drawText(cmds, MARGIN_X + 14, HEADER_TOP - 19, safeTitle, { font: 'F2', size: 14, color: '1 1 1' });
      drawText(cmds, MARGIN_X + 14, HEADER_TOP - 34, safeSubtitle, { font: 'F1', size: 8.5, color: '0.80 0.86 0.95' });

      // Right-aligned record count pill text
      const totalLabel = `Total Records: ${rows.length}`;
      drawText(cmds, MARGIN_X + CONTENT_W - 110, HEADER_TOP - 20, totalLabel, { font: 'F2', size: 9, color: '1 1 1' });
      drawText(cmds, MARGIN_X + CONTENT_W - 165, HEADER_TOP - 34, `Generated: ${generatedAt}`, { font: 'F1', size: 7.2, color: '0.80 0.86 0.95' });

      // Metadata / active filters bar
      const metaY = HEADER_TOP - HEADER_BAND_H - META_BAR_H;
      drawRect(cmds, MARGIN_X, metaY, CONTENT_W, META_BAR_H, { fill: '0.95 0.96 0.98', stroke: '0.85 0.88 0.92', lineWidth: 0.5 });
      const metaText = metadata.length > 0
        ? metadata.map((m) => `${sanitizePdfText(m.label)}: ${sanitizePdfText(m.value)}`).join('   |   ')
        : 'Filters: All Records';
      drawText(cmds, MARGIN_X + 10, metaY + 7.5, truncateText(metaText, CONTENT_W - 16, 7.5), { font: 'F1', size: 7.5, color: '0.25 0.30 0.38' });

      tableTop = firstPageTableTop;
    } else {
      drawText(cmds, MARGIN_X, HEADER_TOP - 14, `${safeTitle} (continued)`, { font: 'F2', size: 10, color: '0.07 0.14 0.27' });
      drawText(cmds, MARGIN_X + CONTENT_W - 165, HEADER_TOP - 14, `Generated: ${generatedAt}`, { font: 'F1', size: 7.2, color: '0.40 0.45 0.52' });
      drawRect(cmds, MARGIN_X, HEADER_TOP - 20, CONTENT_W, 0.8, { fill: '0.80 0.84 0.89' });
      tableTop = otherPageTableTop;
    }

    // Draw table header row
    const thY = tableTop - TABLE_HEADER_H;
    drawRect(cmds, MARGIN_X, thY, CONTENT_W, TABLE_HEADER_H, { fill: '0.13 0.21 0.35', stroke: '0.13 0.21 0.35', lineWidth: 0.5 });
    let colX = MARGIN_X;
    for (let c = 0; c < columns.length; c++) {
      const label = truncateText(columns[c].label.toUpperCase(), colWidths[c], FONT_HEADER);
      drawText(cmds, colX + 4, thY + 7.5, label, { font: 'F2', size: FONT_HEADER, color: '1 1 1' });
      colX += colWidths[c];
    }

    // Draw rows
    const pageData = pagesRows[p];
    let curY = thY;
    if (pageData.length === 0) {
      curY -= ROW_H + 6;
      drawRect(cmds, MARGIN_X, curY, CONTENT_W, ROW_H + 6, { fill: '0.99 0.99 1.0', stroke: '0.88 0.90 0.93', lineWidth: 0.4 });
      drawText(cmds, MARGIN_X + 12, curY + 8, 'No records found matching the selected filters.', { font: 'F1', size: 8.5, color: '0.45 0.50 0.56' });
    } else {
      for (let r = 0; r < pageData.length; r++) {
        const row = pageData[r];
        curY -= ROW_H;
        const bg = r % 2 === 1 ? '0.965 0.975 0.99' : '1 1 1';
        drawRect(cmds, MARGIN_X, curY, CONTENT_W, ROW_H, { fill: bg, stroke: '0.89 0.91 0.94', lineWidth: 0.35 });

        let x = MARGIN_X;
        for (let c = 0; c < columns.length; c++) {
          const col = columns[c];
          const rawVal = typeof col.format === 'function' ? col.format(row, r) : row[col.key];
          const text = truncateText(rawVal == null || rawVal === '' ? '-' : rawVal, colWidths[c], FONT_DATA);
          drawText(cmds, x + 4, curY + 5.8, text, { font: 'F1', size: FONT_DATA, color: '0.11 0.14 0.19' });
          x += colWidths[c];
        }
      }
    }

    // Footer divider and labels
    drawRect(cmds, MARGIN_X, FOOTER_Y + 10, CONTENT_W, 0.5, { fill: '0.84 0.87 0.91' });
    drawText(cmds, MARGIN_X, FOOTER_Y, 'AIIMS Attendance Operations | Official Verified Export', { font: 'F1', size: 7, color: '0.45 0.50 0.56' });
    drawText(cmds, MARGIN_X + CONTENT_W - 60, FOOTER_Y, `Page ${p + 1} of ${totalPages}`, { font: 'F2', size: 7.2, color: '0.30 0.35 0.42' });

    pageStreams.push(cmds.join('\n'));
  }

  // Assemble PDF objects
  // Obj 1: Catalog
  // Obj 2: Pages
  // Obj 3: Font Helvetica (F1)
  // Obj 4: Font Helvetica-Bold (F2)
  // For each page i: Obj (5 + i*2) = Page, Obj (6 + i*2) = Content stream
  const objects = [];
  const pageObjNums = [];
  for (let i = 0; i < totalPages; i++) {
    pageObjNums.push(5 + i * 2);
  }

  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${totalPages} >>\nendobj\n`);
  objects.push(`3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`);
  objects.push(`4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n`);

  for (let i = 0; i < totalPages; i++) {
    const pageNum = 5 + i * 2;
    const contentNum = 6 + i * 2;
    const stream = pageStreams[i];
    const streamBuf = Buffer.from(stream, 'latin1');

    objects.push(
      `${pageNum} 0 obj\n` +
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W.toFixed(2)} ${PAGE_H.toFixed(2)}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentNum} 0 obj\n<< /Length ${streamBuf.length} >>\nstream\n${stream}\nendstream\nendobj\n`
    );
  }

  let pdf = '%PDF-1.4\n%\xFF\xFF\xFF\xFF\n';
  const offsets = [0];
  let currentOffset = Buffer.byteLength(pdf, 'latin1');

  for (const obj of objects) {
    offsets.push(currentOffset);
    pdf += obj;
    currentOffset += Buffer.byteLength(obj, 'latin1');
  }

  const xrefOffset = currentOffset;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'latin1');
}

function setPdfHeaders(res, filename) {
  const safeName = String(filename || 'report.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
}

function todayDateStr() {
  return new Date().toISOString().split('T')[0];
}

module.exports = {
  buildTablePdf,
  setPdfHeaders,
  todayDateStr,
  sanitizePdfText
};
