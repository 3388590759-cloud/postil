import { t } from './i18n.js';
import { el } from './util.js';

function label({ comment, line }) {
  const status = t(comment.status === 'resolved' ? 'comment-report.resolved' : 'comment-report.open');
  const where = comment.scope === 'document' ? t('comment-report.document')
    : line ? t('comment-report.line', line) : t('comment-report.unlocated');
  return status + ' · ' + where;
}

function messages(comment) {
  const lines = (comment.thread || []).map(message => {
    const by = [message.author?.name, message.at].filter(Boolean).join(' · ');
    return by ? by + '\n' + (message.body || '') : message.body || '';
  });
  if (comment.suggestion) lines.push(t('comment-report.replacement') + '\n' + comment.suggestion.replace);
  if (comment.resolution?.note) lines.push(comment.resolution.note);
  return lines;
}

function markdownText(text) {
  return String(text).replace(/[\\`*_{}\[\]<>()!#+|~]/g, '\\$&');
}

export function commentMarkdown(name, rows) {
  const result = ['# ' + t('comment-report.heading') + ' · ' + markdownText(name), ''];
  for (const row of rows) {
    result.push('## ' + label(row), '');
    for (const text of messages(row.comment)) {
      result.push(...text.replace(/\r\n?/g, '\n').split('\n').map(line => '> ' + markdownText(line)), '');
    }
  }
  return result.join('\n') + '\n';
}

export function commentAppendix(rows) {
  if (!rows.length) return null;
  const root = el('section', 'pdf-comments');
  root.append(el('h2', '', { text: t('comment-report.heading') }));
  for (const row of rows) {
    const heading = el('h3', '', { text: label(row) });
    root.append(heading);
    for (const text of messages(row.comment)) root.append(el('p', '', { text }));
  }
  return root;
}
