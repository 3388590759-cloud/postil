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
import { load as loadYaml, loadAll as loadYamlDocuments, JSON_SCHEMA as yamlSchema } from 'js-yaml';

const katexPlugin = katexPluginMod.default || katexPluginMod;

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
  loadYaml, loadYamlDocuments, yamlSchema,
};
