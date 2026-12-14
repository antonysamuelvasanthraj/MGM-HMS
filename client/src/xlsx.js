/**
 * Spreadsheet files without a library, for a sheet that goes out to be filled in and comes back (the stock count).
 *
 *   buildXlsx(sheets)  →  the bytes of a real Excel workbook (.xlsx): Excel opens it with no warning and its ordinary
 *                         Save keeps it a workbook.
 *   readSheets(bytes)  →  the file as rows of text, however it was saved: Excel workbook (.xlsx), the older
 *                         "XML Spreadsheet 2003" (.xls / .xml), or CSV / tab-separated text.
 *
 * Pure: no screen and no network, so tools/stock-count-test.mjs runs the same code against files Excel itself saved.
 */

const enc = new TextEncoder(), dec = new TextDecoder('utf-8');
/** Text as XML: escaped, and without the control characters XML 1.0 forbids (Excel calls a file that has one damaged). */
const x = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
  .replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
const unx = (s) => String(s ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (m, e) => (
  e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'amp' ? '&' : e === 'quot' ? '"' : e === 'apos' ? "'"
    : String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))));
/** "A" → 0, "AB" → 27; and back. */
const colIndex = (letters) => [...letters.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
const colName = (i) => { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

/* ------------------------------------------------------------------ zip */

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bytes) { let c = 0xFFFFFFFF; for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

/** A zip of text files, stored without compression: every reader of .xlsx accepts it. `files`: [{ name, text }]. */
export function zip(files) {
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = enc.encode(f.text), crc = crc32(data);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true);   // names are UTF-8
    head.setUint16(8, 0, true); head.setUint16(10, 0, true); head.setUint16(12, 0x21, true);              // stored; 1 Jan 1980
    head.setUint32(14, crc, true); head.setUint32(18, data.length, true); head.setUint32(22, data.length, true);
    head.setUint16(26, name.length, true); head.setUint16(28, 0, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); entry.setUint16(6, 20, true); entry.setUint16(8, 0x0800, true);
    entry.setUint16(10, 0, true); entry.setUint16(12, 0, true); entry.setUint16(14, 0x21, true);
    entry.setUint32(16, crc, true); entry.setUint32(20, data.length, true); entry.setUint32(24, data.length, true);
    entry.setUint16(28, name.length, true); entry.setUint32(42, offset, true);
    chunks.push(new Uint8Array(head.buffer), name, data);
    central.push(new Uint8Array(entry.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const c of [...chunks, ...central, new Uint8Array(end.buffer)]) { out.set(c, at); at += c.length; }
  return out;
}

/** The files of a zip, by name: each `{ method, data }` still compressed. */
function unzip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('not_a_workbook');
  const count = view.getUint16(end + 10, true), files = new Map();
  let at = view.getUint32(end + 16, true);
  for (let n = 0; n < count && at + 46 <= bytes.length; n++) {
    if (view.getUint32(at, true) !== 0x02014b50) break;
    const method = view.getUint16(at + 10, true), size = view.getUint32(at + 20, true), nameLen = view.getUint16(at + 28, true);
    const extra = view.getUint16(at + 30, true), comment = view.getUint16(at + 32, true), local = view.getUint32(at + 42, true);
    const name = dec.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    files.set(name.replace(/\\/g, '/'), { method, data: bytes.subarray(start, start + size) });
    at += 46 + nameLen + extra + comment;
  }
  return files;
}
async function fileText(file) {
  if (!file) return '';
  if (file.method === 0) return dec.decode(file.data);
  if (file.method !== 8 || typeof DecompressionStream === 'undefined') throw new Error('workbook_unreadable');
  const stream = new Blob([file.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return dec.decode(new Uint8Array(await new Response(stream).arrayBuffer()));
}

/* ------------------------------------------------------------------ reading */

/** The attributes of one start tag, by name without its prefix (r:id → id, ss:Index → Index). */
function attrs(tag) {
  const out = {};
  for (const m of String(tag || '').matchAll(/([\w.-]+:)?([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[2]] = unx(m[3] ?? m[4]);
  return out;
}
/** Every <name> of a piece of XML, with any prefix: [{ a: attributes, inner }]. Elements of this name never nest in these files. */
function elements(xml, name) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${name}\\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>)`, 'g');
  return [...String(xml).matchAll(re)].map((m) => ({ a: attrs(m[1]), inner: m[2] || '' }));
}
const innerText = (xml) => unx(String(xml).replace(/<[^>]*>/g, ''));

async function readXlsx(bytes) {
  const files = unzip(bytes), text = (name) => fileText(files.get(name));
  const book = await text('xl/workbook.xml');
  // a sheet saved in a format that is a zip too (Excel Binary Workbook, OpenDocument) is named as that: the reader knows what to do
  if (!book) throw new Error(files.has('xl/workbook.bin') || files.has('content.xml') ? 'other_sheet_format' : 'not_a_workbook');
  const target = new Map(elements(await text('xl/_rels/workbook.xml.rels'), 'Relationship').map((r) => [r.a.Id, r.a.Target]));
  // a text used in many cells is kept once; a cell then names it by number
  const shared = elements(await text('xl/sharedStrings.xml'), 'si')
    .map((si) => elements(si.inner.replace(/<(?:[\w.-]+:)?rPh\b[\s\S]*?<\/(?:[\w.-]+:)?rPh>/g, ''), 't').map((t) => unx(t.inner)).join(''));
  const sheets = [];
  for (const s of elements(book, 'sheet')) {
    const to = String(target.get(s.a.id) || '');
    const xml = await text(to.startsWith('/') ? to.slice(1) : `xl/${to}`);
    const rows = elements(xml, 'row').map((row) => {
      const cells = [];
      let next = 0;
      for (const c of elements(row.inner, 'c')) {
        const at = /^[A-Za-z]+/.exec(c.a.r || '');
        const i = at ? colIndex(at[0]) : next;
        next = i + 1;
        const v = elements(c.inner, 'v')[0];
        cells[i] = c.a.t === 's' ? (shared[+innerText(v?.inner || '')] ?? '')
          : c.a.t === 'inlineStr' ? elements(c.inner, 't').map((t) => unx(t.inner)).join('')
            : v ? innerText(v.inner) : '';
      }
      return Array.from(cells, (v) => String(v ?? '').trim());
    });
    sheets.push({ name: s.a.name || '', rows });
  }
  return sheets;
}

/** The "XML Spreadsheet 2003" Excel writes when a sheet is kept in the format the earlier count sheet came in. */
function readXml2003(text) {
  return elements(text, 'Worksheet').map((sheet) => ({
    name: sheet.a.Name || '',
    rows: elements(sheet.inner, 'Row').map((row) => {
      const cells = [];
      let next = 0;
      for (const c of elements(row.inner.replace(/<(?:[\w.-]+:)?Comment\b[\s\S]*?<\/(?:[\w.-]+:)?Comment>/g, ''), 'Cell')) {
        const i = c.a.Index ? +c.a.Index - 1 : next;
        if (!Number.isInteger(i) || i < 0 || i > 500) throw new Error('workbook_unreadable');
        next = i + 1 + (+c.a.MergeAcross || 0);
        cells[i] = innerText(elements(c.inner, 'Data')[0]?.inner || '');
      }
      return Array.from(cells, (v) => String(v ?? '').trim());
    }),
  }));
}

/** Comma, semicolon or tab separated text, with quoted cells; the separator is the one the first lines use most. */
function readCsv(text) {
  const body = text.replace(/^﻿/, ''), head = body.slice(0, 4000);
  const sep = [',', ';', '\t'].map((s) => [s, head.split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i++;
      row.push(cell.trim()); cell = '';
      rows.push(row); row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell.trim()); rows.push(row); }
  return [{ name: '', rows }];
}

/**
 * A spreadsheet file as rows of text: `{ kind, sheets: [{ name, rows: string[][] }] }`.
 * Throws `old_excel_file` for the binary .xls of Excel 97–2003 (it cannot be read here: Save As → Excel Workbook),
 * `protected_workbook` for a workbook Excel encrypted (a password to open), `other_sheet_format` for .xlsb / .ods,
 * `not_a_workbook` / `workbook_unreadable` for anything else that is not a sheet.
 */
/** Whether the bytes hold this name as an OLE container writes its stream names (two bytes a letter, low byte first). */
function holdsName(b, name) {
  const want = [...name].flatMap((c) => [c.charCodeAt(0), 0]);
  scan: for (let i = 0, end = b.length - want.length; i <= end; i++) {
    if (b[i] !== want[0]) continue;
    for (let j = 1; j < want.length; j++) if (b[i + j] !== want[j]) continue scan;
    return true;
  }
  return false;
}
export async function readSheets(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b[0] === 0x50 && b[1] === 0x4B) return { kind: 'xlsx', sheets: await readXlsx(b) };
  // an OLE container: the binary .xls of Excel 97–2003 — or a workbook of today that Excel encrypted, which holds a stream EncryptedPackage
  if (b[0] === 0xD0 && b[1] === 0xCF && b[2] === 0x11 && b[3] === 0xE0) throw new Error(holdsName(b, 'EncryptedPackage') ? 'protected_workbook' : 'old_excel_file');
  // UTF-16 is what "Unicode Text" of Excel saves; everything else here is UTF-8
  const text = b[0] === 0xFF && b[1] === 0xFE ? new TextDecoder('utf-16le').decode(b) : b[0] === 0xFE && b[1] === 0xFF ? new TextDecoder('utf-16be').decode(b) : dec.decode(b);
  if (/^﻿?\s*<\?xml|^﻿?\s*<(?:[\w.-]+:)?Workbook\b/.test(text.slice(0, 300))) {
    if (!/<(?:[\w.-]+:)?Worksheet\b/.test(text)) throw new Error('not_a_workbook');
    return { kind: 'xml', sheets: readXml2003(text) };
  }
  if (/[\u0000-\u0008]/.test(text.slice(0, 2000))) throw new Error('not_a_workbook');
  return { kind: 'csv', sheets: readCsv(text) };
}

/* ------------------------------------------------------------------ writing */

const CONTENT = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
// cell looks: 0 plain · 1 heading · 2 a cell to be filled · 3 the heading of a column to be filled · 4 a note above the table
const STYLES = `${HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFF1C6CC"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFFF2B3"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FF9E9E9E"/></left><right style="thin"><color rgb="FF9E9E9E"/></right><top style="thin"><color rgb="FF9E9E9E"/></top><bottom style="thin"><color rgb="FF9E9E9E"/></bottom><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFill="1" applyBorder="1"/>
<xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

function cell(ref, value, style, numeric) {
  const s = style ? ` s="${style}"` : '';
  if (value === '' || value === null || value === undefined) return style ? `<c r="${ref}"${s}/>` : '';
  if (numeric && Number.isFinite(+value)) return `<c r="${ref}"${s}><v>${+value}</v></c>`;
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${x(value)}</t></is></c>`;
}

/**
 * One sheet: `{ name, notes?: [text above the table], columns: [{ label, width?, number?, fill? }], rows: [[…]], list? }`.
 * A column with `fill` is one the reader types into (shown shaded, and said in the notes); `list: { column, values }` gives
 * that column a drop-down of the values.
 */
function sheetXml({ notes = [], columns, rows, list }) {
  const headRow = notes.length + 1, last = colName(columns.length - 1);
  const out = notes.map((n, i) => `<row r="${i + 1}">${cell(`A${i + 1}`, n, 4)}</row>`);
  out.push(`<row r="${headRow}">${columns.map((c, i) => cell(`${colName(i)}${headRow}`, c.label, c.fill ? 3 : 1)).join('')}</row>`);
  rows.forEach((r, n) => out.push(`<row r="${headRow + 1 + n}">${columns.map((c, i) => cell(`${colName(i)}${headRow + 1 + n}`, r[i], c.fill ? 2 : 0, c.number)).join('')}</row>`));
  const end = headRow + Math.max(rows.length, 1);
  return `${HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="${headRow}" topLeftCell="A${headRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 14}" customWidth="1"/>`).join('')}</cols>
<sheetData>${out.join('')}</sheetData>
${notes.length ? `<mergeCells count="${notes.length}">${notes.map((n, i) => `<mergeCell ref="A${i + 1}:${last}${i + 1}"/>`).join('')}</mergeCells>` : ''}
${list ? `<dataValidations count="1"><dataValidation type="list" allowBlank="1" showErrorMessage="1" errorTitle="${x(columns[list.column].label)}" error="${x(`Choose from the list: ${list.values.join(', ')} — or leave it empty.`)}" sqref="${colName(list.column)}${headRow + 1}:${colName(list.column)}${end}"><formula1>"${x(list.values.join(','))}"</formula1></dataValidation></dataValidations>` : ''}
</worksheet>`;
}

/** The bytes of an Excel workbook (.xlsx) with these sheets; the first is the one it opens on. */
export function buildXlsx(sheets) {
  const name = (s) => x(String(s.name).replace(/[\[\]:*?/\\]/g, ' ').slice(0, 31));
  return zip([
    { name: '[Content_Types].xml', text: `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${CONTENT}.sheet.main+xml"/>${sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${CONTENT}.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="${CONTENT}.styles+xml"/></Types>` },
    { name: '_rels/.rels', text: `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${DOC}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', text: `${HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${DOC}"><sheets>${sheets.map((s, i) => `<sheet name="${name(s)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', text: `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="${DOC}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${DOC}/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', text: STYLES },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, text: sheetXml(s) })),
  ]);
}
