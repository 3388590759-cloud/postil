// One worker per reading window. esbuild splits each engine into its own local module.
let viz;
async function draw({ kind, code, scheme }) {
  const dark = scheme === 'dark';
  if (kind === 'dot') {
    const { instance } = await import('@viz-js/viz');
    viz ??= await instance();
    const ink = dark ? '#e9edf2' : '#253043';
    const attrs = { color: ink, fontcolor: ink, fontname: 'sans-serif', fontsize: 14 };
    const result = viz.renderFormats(code, ['svg', 'dot_json'], { graphAttributes: { ...attrs, bgcolor: 'transparent' },
      nodeAttributes: { ...attrs, fillcolor: dark ? '#374151' : '#e5e7eb' }, edgeAttributes: attrs });
    if (result.status !== 'success') throw new Error(result.errors.map(e => e.message).join('\n'));
    const edgeIds = (JSON.parse(result.output.dot_json).edges || []).map(e => e.id).filter(Boolean);
    return { svg: result.output.svg, items: edgeIds };
  }
  if (kind === 'markmap') {
    const { parse } = await import('@markmap/parse');
    const mm = await import('@markmap/render');
    const { root, frontmatter } = parse(code);
    const folded = new Set();
    function collectFolds(node) {
      if (node.data?.fold || node.data?.foldAll) folded.add(node.id);
      else node.children.forEach(collectFolds);
    }
    collectFolds(root);
    const measurer = mm.createCanvasMeasurer(new OffscreenCanvas(1, 1).getContext('2d'));
    const { options } = mm.resolveRenderOptions({ measurer, folded,
      plugins: [mm.basicContent, mm.createImageContent({ allow: () => false }), mm.noteContent] }, frontmatter.markmap);
    return mm.toSVGString(mm.renderTree(root, options), { padding: 10, colorScheme: scheme });
  }
  if (kind === 'echarts') {
    const opt = JSON.parse(code);
    if (!opt || typeof opt !== 'object' || Array.isArray(opt)) throw new Error('配置必须是 JSON 对象');
    const ec = await import('echarts');
    ec.setPlatformAPI({ createCanvas: () => new OffscreenCanvas(1, 1),
      loadImage: () => { throw new Error('离线图表不加载外部图片'); } });
    const chart = ec.init(null, dark ? 'dark' : null, { renderer: 'svg', ssr: true, width: 720, height: 400 });
    try {
      chart.setOption(opt);
      // SSR 默认只输出系列和下标。把图元携带的边数据类型带入 SVG，避免和节点 0 共用索引。
      const items = {};
      for (const el of chart.getZr().storage.getDisplayList(true)) {
        const meta = ec.helper.getECData(el);
        if (meta.dataIndex == null || meta.ssrType === 'legend') continue;
        const series = chart.getModel().getSeriesByIndex(meta.seriesIndex);
        if (!series) continue;
        const i = meta.dataIndex, edge = meta.dataType === 'edge';
        if (edge) meta.ssrType = 'edge';
        const bucket = items[meta.seriesIndex] ??= {};
        const slot = edge ? 'edge:' + i : i;
        if (bucket[slot]) continue;
        const values = series.getData(meta.dataType);
        if (i >= values.count()) continue;
        const seriesKey = series.option.id ?? series.option.name ?? meta.seriesIndex;
        const dim = values.dimensions.find(d => values.getDimensionInfo(d)?.ordinalMeta);
        const category = dim && values.getDimensionInfo(dim).ordinalMeta.categories[values.get(dim, i)];
        const raw = values.getRawDataItem(i);
        let name = values.getName(i) || category;
        const oldKey = [seriesKey, raw?.id ?? name ?? values.getRawIndex(i)];
        let key = meta.dataType === 'node' ? [seriesKey, 'node', oldKey[1]] : oldKey;
        if (edge) {
          const link = series.getGraph().getEdgeByIndex(i);
          name = [link.node1, link.node2].map(n => series.getData().getName(n.dataIndex) || n.id).join(' → ');
          key = [seriesKey, 'edge', raw?.id ?? [link.node1.id, link.node2.id]];
        }
        const value = series.getRawValue(i, meta.dataType);
        const text = [series.option.name, name, value].filter(x => x != null && x !== '').join(' · ');
        bucket[slot] = { key, text, oldKey: meta.dataType === 'node' ? oldKey : undefined };
      }
      return { svg: chart.renderToSVGString({ useViewBox: true, cssAnimation: false }), items };
    } finally { chart.dispose(); }
  }
  throw new Error('不支持的图表类型');
}

self.onmessage = async ({ data }) => {
  try {
    const result = await draw(data);
    self.postMessage(typeof result === 'string' ? { svg: result } : result);
  }
  catch (e) { self.postMessage({ error: e.message || String(e) }); }
};
