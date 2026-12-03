import { t as uiText } from './i18n.js';
import { ask, answerDialog } from './dialog.js';
import { shortcutGroups, shortcutHint } from './shortcuts.js';
import { el } from './util.js';

export async function commandPalette(run, available) {
  const body = el('div', 'palette');
  const input = el('input', 'f13-search', { type: 'search', autocomplete: 'off', spellcheck: 'false',
    placeholder: uiText("palette.search-commands"), 'aria-label': uiText("palette.search-commands-2"), role: 'combobox', 'aria-expanded': 'true',
    'aria-controls': 'palette-results', 'aria-autocomplete': 'list' });
  const list = el('div', 'palette-results', { id: 'palette-results', role: 'listbox', 'aria-label': uiText("palette.command") });
  const status = el('p', 'f13-muted', { role: 'status' });
  body.append(input, list, status);
  const all = shortcutGroups.flatMap(group => group.commands.map(command => ({
    ...command, group: group.label, enabled: available(command.id),
  })));
  let shown = [], active = -1, chosen = null;

  function select(index) {
    if (active >= 0) list.children[active]?.setAttribute('aria-selected', 'false');
    active = index;
    const row = list.children[index];
    if (!row) { input.removeAttribute('aria-activedescendant'); return; }
    row.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', row.id);
    const bounds = list.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    if (r.top < bounds.top) list.scrollTop += r.top - bounds.top;
    if (r.bottom > bounds.bottom) list.scrollTop += r.bottom - bounds.bottom;
  }

  function execute(index) {
    if (!shown[index]?.enabled) return;
    chosen = shown[index].id;
    answerDialog('run');
  }

  function render() {
    const parts = input.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    shown = all.filter(entry => {
      const text = `${entry.title} ${entry.group} ${entry.id} ${shortcutHint(entry.id)}`.toLowerCase();
      return parts.every(part => text.includes(part));
    }).sort((a, b) => Number(b.enabled) - Number(a.enabled));
    list.replaceChildren(...shown.map((entry, index) => {
      const row = el('div', 'palette-option', { id: `palette-item-${index}`, role: 'option',
        'aria-disabled': String(!entry.enabled), 'aria-selected': 'false' });
      const info = el('div', 'palette-info');
      info.append(el('span', '', { text: entry.title }), el('small', 'f13-muted', { text: entry.group }));
      row.append(info);
      const keys = shortcutHint(entry.id);
      if (keys) row.append(el('kbd', 'sc-kbd', { text: keys }));
      row.addEventListener('pointerdown', e => e.preventDefault());
      row.addEventListener('click', () => execute(index));
      return row;
    }));
    status.textContent = shown.length ? '' : uiText("palette.no-matching-commands");
    active = -1;
    list.scrollTop = 0;
    select(shown.findIndex(entry => entry.enabled));
  }

  function onKey(e) {
    if (e.target !== input) return false;
    if (e.key === 'Enter') { execute(active); return true; }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false;
    const step = e.key === 'ArrowUp' ? -1 : 1;
    for (let i = active + step; i >= 0 && i < shown.length; i += step) {
      if (shown[i].enabled) { select(i); break; }
    }
    return true;
  }

  input.addEventListener('input', render);
  render();
  const r = await ask({ title: uiText("palette.command-palette"), kind: 'palette', body, wide: true, focus: '.f13-search', onKey, cancel: 'close',
    buttons: [{ id: 'close', label: uiText("ai_cli.close") }] });
  if (r.id === 'run' && chosen) return run(chosen);
}
