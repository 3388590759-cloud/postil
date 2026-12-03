// Keep the full table and sort/filter work off the UI thread. Send only the visible rows.
import { setLanguage, t as uiText } from './i18n.js';
function parse(text, delimiter, limit = Infinity) {
  const rows = [];
  let row = [], parts = [], start = 0, i = 0, line = 1, quotedAt = 0;
  let quoted = false, closed = false;
  const field = () => {
    row.push(parts.length ? parts.join('') : closed ? '' : text.slice(start, i));
    parts = [];
    closed = false;
  };
  while (i < text.length && rows.length < limit) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        parts.push(text.slice(start, i));
        if (text[i + 1] === '"') { parts.push('"'); i++; start = i + 1; }
        else { quoted = false; closed = true; }
      } else if (c === '\n' || (c === '\r' && text[i + 1] !== '\n')) line++;
    } else if (c === delimiter || c === '\r' || c === '\n') {
      field();
      if (c !== delimiter) {
        rows.push(row);
        row = [];
        line++;
        if (c === '\r' && text[i + 1] === '\n') i++;
      }
      start = i + 1;
    } else if (i === start && c === '"') {
      quoted = true;
      quotedAt = line;
      start = i + 1;
    } else if (closed && c !== ' ' && c !== '\t') {
      throw { line, message: uiText("delimited_worker.quoted-fields-should-be-separator-or-line") };
    }
    i++;
  }
  if (rows.length === limit) return rows;
  if (quoted) throw { line: quotedAt, message: uiText("delimited_worker.quote-fields-missing-end-quotes") };
  if (row.length || start < text.length || closed) { field(); rows.push(row); }
  return rows;
}

function delimiterOf(text, preferred) {
  let result = preferred, best = 0;
  for (const delimiter of new Set([preferred, ',', '\t', ';', '|'])) {
    try {
      const rows = parse(text, delimiter, 24).filter(row => row.length > 1 || row[0] !== '');
      const width = rows[0]?.length;
      if (!(width > 1)) continue;
      const matching = rows.filter(row => row.length === width).length;
      const score = matching * (matching / rows.length);
      if (score > best) { best = score; result = delimiter; }
    } catch { /* A quoted field rules out this candidate. */ }
  }
  return result;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const number = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

function numericCell(text) {
  const match = number.exec(text);
  return match && (match[2] || match[3]) && Number.isFinite(+text);
}

function exactDecimal(text) {
  const [, sign, whole, fraction = '', exponent = '0'] = number.exec(text);
  const raw = whole + fraction;
  const leading = raw.match(/^0*/)[0].length;
  if (leading === raw.length) return { sign: 0 };
  return {
    sign: sign === '-' ? -1 : 1,
    position: BigInt(exponent) + BigInt(whole.length - leading),
    digits: raw.slice(leading).replace(/0+$/, ''),
  };
}

function compareNumbers(x, y) {
  const difference = +x - +y;
  if (difference || x === y) return difference;
  // Conversion to Number preserves order until distinct values round together.
  const a = exactDecimal(x), b = exactDecimal(y);
  if (a.sign !== b.sign) return a.sign - b.sign;
  if (!a.sign) return 0;
  if (a.position !== b.position) return a.sign * (a.position < b.position ? -1 : 1);
  if (a.digits === b.digits) return 0;
  return a.sign * (a.digits < b.digits ? -1 : 1);
}

let rows = [], order = [], revision = 0;
self.onmessage = ({ data }) => {
  const { type, seq } = data;
  try {
    if (type === 'parse') {
      revision = data.revision;
      setLanguage(data.locale);
      order = [];
      const delimiter = data.delimiter || delimiterOf(data.text, data.preferred);
      rows = parse(data.text, delimiter);
      const headers = data.header ? rows.shift() || [] : [];
      let columns = headers.length;
      for (const row of rows) columns = Math.max(columns, row.length);
      self.postMessage({ type, revision, delimiter, headers, columns, total: rows.length });
      return;
    }
    if (data.revision !== revision) return;
    if (type === 'filter') {
      const { query, column, sort, descending } = data;
      order = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!query || (column < 0 ? row.some(cell => cell.toLowerCase().includes(query))
          : row[column]?.toLowerCase().includes(query))) order.push(i);
      }
      if (sort >= 0) {
        const key = i => rows[i][sort] ?? '';
        const numeric = order.every(i => {
          const cell = key(i).trim();
          return !cell || numericCell(cell);
        });
        const sign = descending ? -1 : 1;
        order.sort((a, b) => {
          const x = key(a), y = key(b);
          if (!x.trim() || !y.trim()) return Number(!x.trim()) - Number(!y.trim());
          return sign * (numeric ? compareNumbers(x.trim(), y.trim()) : collator.compare(x, y));
        });
      }
      self.postMessage({ type, revision, seq, count: order.length });
    } else if (type === 'rows') {
      const values = order.slice(data.start, data.end).map(i => rows[i]);
      self.postMessage({ type, revision, seq, start: data.start, values });
    }
  } catch (error) {
    rows = [];
    self.postMessage({ type: 'error', revision, seq, message: error.message || String(error), line: error.line || 1 });
  }
};
