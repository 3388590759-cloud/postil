// F2-08 / F2-09。在 markdown-it 的块和行内规则中识别标记，保留代码、公式和转义边界。
import { t as uiText } from './i18n.js';
import { esc } from './util.js';

const callouts = () => ({
  note: ['note', uiText("markdown_extensions.note")], tip: ['tip', uiText("markdown_extensions.tip")], important: ['important', uiText("markdown_extensions.important")],
  warning: ['warn', uiText("health.warning")], caution: ['danger', uiText("markdown_extensions.caution")], danger: ['danger', uiText("markdown_extensions.danger")],
  info: ['note', uiText("markdown_extensions.information")], abstract: ['note', uiText("markdown_extensions.summary")], todo: ['note', uiText("markdown_extensions.to-do")],
  success: ['success', uiText("markdown_extensions.success")], question: ['tip', uiText("markdown_extensions.question")], failure: ['danger', uiText("markdown_extensions.failed")],
  bug: ['danger', uiText("markdown_extensions.bug")], example: ['important', uiText("markdown_extensions.example")], quote: ['note', uiText("anchor.references")],
});
const aliases = { summary: 'abstract', tldr: 'abstract', hint: 'tip', check: 'success', done: 'success',
  help: 'question', faq: 'question', attention: 'warning', fail: 'failure', missing: 'failure', error: 'danger', cite: 'quote' };
function calloutStyle(type) {
  const key = Object.hasOwn(aliases, type) ? aliases[type] : type;
  const styles = callouts();
  return Object.hasOwn(styles, key) ? styles[key] : ['note', type];
}

function calloutBlocks(state) {
  if (!state.src.includes('[!')) return;
  const result = [], stack = [];
  for (let i = 0; i < state.tokens.length; i++) {
    const t = state.tokens[i];
    if (t.type === 'blockquote_close') {
      if (stack.pop()) result.push(new state.Token('details_close', 'details', -1));
    }
    result.push(t);
    if (t.type !== 'blockquote_open') continue;
    const [p, body, close] = state.tokens.slice(i + 1, i + 4);
    const match = p?.type === 'paragraph_open' && body?.type === 'inline' &&
      /^\[!([\p{L}\p{M}\p{N}_-]+)\]([+-]?)[ \t]*([^\n]*)(?:\n|$)/u.exec(body.content);
    stack.push(!!match?.[2]);
    if (!match) continue;
    const type = match[1].toLowerCase(), [style, label] = calloutStyle(type);
    t.attrJoin('class', 'callout callout-' + style);
    t.attrSet('data-callout', type);
    if (match[2]) {
      const details = new state.Token('details_open', 'details', 1);
      details.attrSet('data-default', match[2]);
      if (match[2] === '+') details.attrSet('open', '');
      result.push(details);
    }
    const tag = match[2] ? 'summary' : 'div';
    const title = new state.Token('callout_title_open', tag, 1);
    title.attrSet('class', 'callout-title');
    result.push(title);
    const titleText = new state.Token('inline', '', 0);
    titleText.content = match[3].trim() || label;
    titleText.children = [];
    titleText.map = [body.map[0], body.map[0] + 1];
    result.push(titleText);
    if (!match[3].trim()) {
      const en = new state.Token('callout_type', '', 0);
      en.content = type.toUpperCase();
      result.push(en);
    }
    result.push(new state.Token('callout_title_close', tag, -1));
    body.content = body.content.slice(match[0].length);
    if (body.content) {
      body.map = [body.map[0] + 1, body.map[1]];
      p.map = body.map;
      result.push(p, body, close);
    }
    i += 3;
  }
  state.tokens = result;
}

function wikiInline(state, silent) {
  const { pos, posMax, src } = state;
  const embed = src.startsWith('![[', pos);
  if (state.linkLevel || (!embed && !src.startsWith('[[', pos))) return false;
  const start = pos + (embed ? 3 : 2);
  let end = start;
  while (end < posMax && !'\n[]'.includes(src[end])) end++;
  if (end + 1 >= posMax || !src.startsWith(']]', end)) return false;
  const body = src.slice(start, end), bar = body.indexOf('|');
  const ref = (bar < 0 ? body : body.slice(0, bar)).trim();
  if (!ref || ref === '#') return false;
  if (!silent) {
    const alias = bar < 0 ? '' : body.slice(bar + 1).trim();
    const t = state.push(embed ? 'wiki_embed_open' : 'link_open', embed ? 'span' : 'a', 1);
    t.attrSet(embed ? 'data-wiki-embed' : 'data-wiki-link', ref);
    t.attrSet('class', embed ? 'wiki-embed' : 'wiki-link');
    if (!embed) t.attrSet('href', '#' + encodeURIComponent(ref));
    if (alias && embed) t.attrSet('data-wiki-alias', alias);
    state.push('text', '', 0).content = alias || ref.replace(/^#/, '');
    state.push(embed ? 'wiki_embed_close' : 'link_close', embed ? 'span' : 'a', -1);
  }
  state.pos = end + 2;
  return true;
}

const tagPattern = /#[\p{L}\p{M}\p{N}_-]+(?:\/[\p{L}\p{M}\p{N}_-]+)*/uy;
function inlineTag(state, silent) {
  const { src, pos } = state;
  if (src[pos] !== '#' || state.linkLevel || (pos && !/[\s\p{P}]/u.test(src[pos - 1]))) return false;
  // URL 的 fragment 交给 linkify 处理。
  if (pos && /[^\s]*:\/\/[^\s]*$/.test(src.slice(Math.max(0, pos - 512), pos))) return false;
  tagPattern.lastIndex = pos;
  const match = tagPattern.exec(src);
  if (!match || tagPattern.lastIndex > state.posMax || /^#\p{N}+$/u.test(match[0])) return false;
  if (!silent) {
    state.push('tag_open', 'span', 1).attrSet('class', 'md-tag');
    state.push('text', '', 0).content = match[0];
    state.push('tag_close', 'span', -1);
  }
  state.pos += match[0].length;
  return true;
}

function tocBlock(state, line, end, silent) {
  if (state.sCount[line] - state.blkIndent >= 4) return false;
  const from = state.bMarks[line] + state.tShift[line];
  if (state.src[from] !== '[' || state.src.slice(from, state.eMarks[line]).trimEnd().toUpperCase() !== '[TOC]') return false;
  if (!silent) {
    const t = state.push('postil_toc', 'nav', 0);
    t.map = [line, line + 1];
    state.line = line + 1;
  }
  return true;
}

function inlineText(t) {
  return (t.children || []).filter(c => ['text', 'code_inline', 'math_inline', 'image'].includes(c.type))
    .map(c => c.content).join('');
}

// 仅在有目录占位的文档中生成列表，使用 anchor 插件最终分配的 ID（含重名标题）。
function tocHtml(tokens) {
  const root = { level: 0, children: [] }, stack = [root];
  tokens.forEach((t, i) => {
    if (t.type !== 'heading_open') return;
    const node = { level: Number(t.tag[1]), id: t.attrGet('id'), text: inlineText(tokens[i + 1]), children: [] };
    while (stack.at(-1).level >= node.level) stack.pop();
    stack.at(-1).children.push(node);
    stack.push(node);
  });
  const list = nodes => nodes.length ? '<ul>' + nodes.map(n => '<li><a href="#' + esc(encodeURIComponent(n.id)) +
    '">' + esc(n.text) + '</a>' + list(n.children) + '</li>').join('') + '</ul>' : '';
  return list(root.children);
}

// 块 ID 附在段落/列表项末尾，或另起一个段落标记前面的引用、列表等整块。
function blockIds(state) {
  if (!state.src.includes('^') && !state.src.includes('![[')) return;
  const tokens = state.tokens;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'inline' || tokens[i - 1].type !== 'paragraph_open') continue;
    if (t.content.includes('![[') && t.children.some(c => c.type === 'wiki_embed_open')) {
      // 嵌入可包含段落、列表等块。导出 HTML 再打开时也须保留容器。
      tokens[i - 1].tag = tokens[i + 1].tag = 'div';
      tokens[i - 1].attrJoin('class', 'md-embed-paragraph');
      if (t.children.length === 3) t.children[0].tag = t.children[2].tag = 'div';
    }
    const last = t.children.at(-1);
    if (last?.type !== 'text') continue;
    const match = /(?:^|\s)\^([\w-]+)$/.exec(last.content);
    if (!match || !/(?:^|\s)\^[\w-]+$/.test(t.content)) continue;
    let target = tokens[i - 1];
    if (t.content.trim() === match[0].trim()) {
      const prev = tokens[i - 2];
      if (!prev) continue;
      let j = i - 2;
      if (prev.nesting === -1) {
        while (j >= 0 && !(tokens[j].nesting === 1 && tokens[j].level === prev.level)) j--;
      }
      if (j < 0 || tokens[j].level !== target.level) continue;
      target = tokens[j];
      if (target.nesting !== 1 || target.type === 'heading_open') {
        // 围栏、公式、标题保留自己的渲染与 ID，由紧随其后的标记指到它。
        target = tokens[i - 1];
        target.attrSet('data-previous-block', '');
      }
    } else if (target.hidden && tokens[i - 2]?.type === 'list_item_open') target = tokens[i - 2];
    target.attrSet('id', '^' + match[1]);
    last.content = last.content.slice(0, match.index);
    if (!last.content && t.children.length > 1 && t.children.at(-2).type === 'softbreak') t.children.splice(-2);
  }
}

export function useExtensions(md) {
  const { mark, sub, sup, container } = window.PostilV;
  md.use(mark).use(sub).use(sup);
  md.inline.ruler.before('link', 'wiki', wikiInline);
  md.inline.ruler.before('text', 'hash_tag', inlineTag);
  md.block.ruler.before('paragraph', 'postil_toc', tocBlock, { alt: ['paragraph', 'blockquote', 'list'] });
  md.use(container, 'postil', {
    validate: info => /^\p{L}[\p{L}\p{M}\p{N}_-]*(?:\s+.*)?$/u.test(info.trim()),
    render(tokens, i, options, env, renderer) {
      const t = tokens[i];
      if (t.nesting < 0) return renderer.renderToken(tokens, i, options);
      const [, type, title] = /^(\S+)(?:\s+(.*))?$/.exec(t.info.trim());
      const [kind, label] = calloutStyle(type.toLowerCase());
      t.attrSet('class', 'md-container callout callout-' + kind);
      t.attrSet('data-container', type.toLowerCase());
      return renderer.renderToken(tokens, i, options) + '<div class="callout-title">' + esc(title || label) + '</div>\n';
    },
  });
  md.core.ruler.before('inline', 'obsidian_callout', calloutBlocks);
  md.core.ruler.after('inline', 'obsidian_block_ids', blockIds);
  md.renderer.rules.callout_type = (tokens, i) => '<span class="ct-en">' + esc(tokens[i].content) + '</span>';
  md.renderer.rules.postil_toc = (tokens, i, options, env) =>
    uiText("markdown_extensions.nav-class-md-toc-aria-label-table") + tokens[i].map[0] + '">' +
    (env.tocHtml ??= tocHtml(tokens)) + '</nav>\n';
}
