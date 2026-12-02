// Keep the full table and sort/filter work off the UI thread. Send only the visible rows.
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
      throw { line, message: '引号字段结束后应为分隔符或换行' };
    }
    i++;
  }
  if (rows.length === limit) return rows;
  if (quoted) throw { line: quotedAt, message: '引号字段缺少结束引号' };
  if (row.length || start < text.length || closed) { field(); rows.push(row); }
  return rows;
}

function delimiterOf(text, preferred) {
  let result = preferred, best = 0;
  for (const delimiter of new Set([preferred, ',', '\t', ';', '|'])) {
    try {
      const rows = parse(text, delimiter, 24).filter(row => row.length > 1 || row[0] !== '');
      const counts = new Map();
      for (const row of rows) counts.set(row.length, (counts.get(row.length) || 0) + 1);
      const matching = Math.max(0, ...[...counts].filter(([cols]) => cols > 1).map(([, count]) => count));
      const score = rows.length ? matching * (matching / rows.length) : 0;
      if (score > best) { best = score; result = delimiter; }
    } catch { /* A quoted field rules out this candidate. */ }
  }
  return result;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
let rows = [], order = [], revision = 0;
self.onmessage = ({ data }) => {
  const { type, seq } = data;
  try {
    if (type === 'parse') {
      revision = data.revision;
      order = [];
      const delimiter = delimiterOf(data.text, data.preferred);
      rows = parse(data.text, delimiter);
      const headers = rows.shift() || [];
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
        const numeric = order.every(i => !key(i).trim() || (number.test(key(i).trim()) && Number.isFinite(+key(i))));
        const sign = descending ? -1 : 1;
        order.sort((a, b) => {
          const x = key(a), y = key(b);
          if (!x.trim() || !y.trim()) return Number(!x.trim()) - Number(!y.trim());
          return sign * (numeric ? +x - +y : collator.compare(x, y));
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
