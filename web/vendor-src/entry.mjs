// Postil 第三方库打包入口：tools/fetch-vendor.mjs 用 esbuild 打成 web/ui/vendor/postil-vendor.js（IIFE，全局 PostilV）。
// Mermaid 体积大、按需加载，不在这里打包。
import MarkdownIt from 'markdown-it';
import anchor from 'markdown-it-anchor';
import taskLists from 'markdown-it-task-lists';
import footnote from 'markdown-it-footnote';
import mark from 'markdown-it-mark';
import sub from 'markdown-it-sub';
import sup from 'markdown-it-sup';
import container from 'markdown-it-container';
import frontMatter from 'markdown-it-front-matter';
import cjkFriendly from 'markdown-it-cjk-friendly';
import katexPluginMod from '@vscode/markdown-it-katex';
import katex from 'katex';
import DOMPurify from 'dompurify';
import morphdom from 'morphdom';
import hljs from 'highlight.js/lib/common';
import * as htmlToImage from 'html-to-image';
import { load as loadYaml, JSON_SCHEMA as yamlSchema } from 'js-yaml';
import { isMap, isScalar, isSeq, LineCounter, parseAllDocuments, stringify as stringifyYaml, visit } from 'yaml';

const katexPlugin = katexPluginMod.default || katexPluginMod;

function sameYamlKey(a, b) {
  if (a === b) return true;
  if (isScalar(a) && isScalar(b)) {
    const x = a.value, y = b.value;
    if (x instanceof Date && y instanceof Date) return +x === +y;
    if (x instanceof Uint8Array && y instanceof Uint8Array) {
      return x.length === y.length && x.every((byte, i) => byte === y[i]);
    }
    return x === y || Object.is(x, y);
  }
  if (isSeq(a) && isSeq(b)) {
    return a.items.length === b.items.length && a.items.every((item, i) => sameYamlKey(item, b.items[i]));
  }
  return isMap(a) && isMap(b) && a.items.length === b.items.length &&
    a.items.every(pair => b.items.some(other => sameYamlKey(pair.key, other.key) && sameYamlKey(pair.value, other.value)));
}

function loadYamlDocuments(text) {
  const lineCounter = new LineCounter();
  return parseAllDocuments(text, {
    intAsBigInt: true, merge: true, customTags: ['timestamp'], uniqueKeys: sameYamlKey, lineCounter,
  }).map(doc => {
    const problem = doc.errors[0] || doc.warnings.find(warning => warning.code === 'TAG_RESOLVE_FAILED');
    if (problem) throw problem;
    try {
      // Keep shared objects and let the tree limit how many paths it expands.
      return doc.toJS({ mapAsMap: true, maxAliasCount: -1 });
    } catch (error) {
      let offset = doc.range[0];
      if (error instanceof ReferenceError) {
        visit(doc, {
          Alias(_, alias) {
            if (alias.resolve(doc)) return;
            offset = alias.range[0];
            return visit.BREAK;
          },
        });
      }
      error.linePos = [lineCounter.linePos(offset)];
      throw error;
    }
  });
}

function yamlKeyLabel(key) {
  return stringifyYaml(key, { collectionStyle: 'flow', lineWidth: 0 }).trim();
}

window.PostilV = {
  MarkdownIt,
  anchor,
  taskLists,
  footnote,
  mark, sub, sup, container,
  frontMatter,
  cjkFriendly,
  katexPlugin,
  katex,
  DOMPurify,
  morphdom,
  hljs,
  htmlToImage,
  loadYaml, loadYamlDocuments, yamlKeyLabel, yamlSchema,
};
