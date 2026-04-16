/**
 * A one-page PDF, written by hand.
 *
 * The DE channels deliver the scan *with* the data (the design notes §5), so a simulated
 * Scan intake/Queue intake delivery needs actual file bytes. A hardcoded blob would do for the storage path —
 * but the file is also what an agent opens next to the extracted fields, and a placeholder that says
 * nothing makes that screen impossible to judge. This renders the same fields the message carries, so
 * "does the OCR data match the document" is a question you can actually answer locally.
 *
 * Deliberately the smallest thing that is a valid PDF: catalog, pages, page, Helvetica, one content
 * stream, and a correct xref table (offsets have to be real — viewers do read them). WinAnsiEncoding
 * so a `€` or an umlaut renders as itself rather than as a gap.
 */

const PAGE_WIDTH = 595; // A4 at 72dpi
const PAGE_HEIGHT = 842;
const MARGIN = 56;

const escapeText = (value) => String(value).replace(/([\\()])/g, '\\$1');

/**
 * @param title  the heading line
 * @param lines  body lines; `''` is a blank line, `['label', 'value']` renders as a two-column row
 */
export function renderPdf(title, lines) {
  const content = contentStream(title, lines);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
      '/Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
  ];

  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = [];
  let offset = chunks[0].length;
  objects.forEach((body, index) => {
    const object = Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`, 'latin1');
    offsets.push(offset);
    offset += object.length;
    chunks.push(object);
  });

  const xref = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.map((value) => `${String(value).padStart(10, '0')} 00000 n `),
    'trailer',
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    'startxref',
    String(offset),
    '%%EOF',
  ].join('\n');

  chunks.push(Buffer.from(`${xref}\n`, 'latin1'));
  return Buffer.concat(chunks);
}

function contentStream(title, lines) {
  const operators = ['BT', `1 0 0 1 ${MARGIN} ${PAGE_HEIGHT - MARGIN} Tm`, '/F2 15 Tf', '18 TL', `(${escapeText(title)}) Tj`, 'T*', '/F1 10 Tf', '14 TL', 'T*'];

  for (const line of lines) {
    if (line === '' || line === null || line === undefined) {
      operators.push('T*');
      continue;
    }
    if (Array.isArray(line)) {
      const [label, value] = line;
      // The label column is drawn, then the value at a fixed offset from the line's own origin —
      // Td is relative, so the second Td walks it back to keep the leading consistent.
      operators.push(`(${escapeText(label)}) Tj`, '150 0 Td', `(${escapeText(value ?? '—')}) Tj`, '-150 0 Td', 'T*');
      continue;
    }
    operators.push(`(${escapeText(line)}) Tj`, 'T*');
  }

  operators.push('ET');
  return operators.join('\n');
}
