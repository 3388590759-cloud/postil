// One worker per reading window. esbuild splits each engine into its own local module.
let viz;
async function draw({ kind, code, scheme }) {
  const dark = scheme === 'dark';
  if (kind === 'dot') {
    const { instance } = await import('@viz-js/viz');
    viz ??= await instance();
    const ink = dark ? '#e9edf2' : '#253043';
    const attrs = { color: ink, fontcolor: ink, fontname: 'sans-serif', fontsize: 14 };
    return viz.renderString(code, { format: 'svg', graphAttributes: { ...attrs, bgcolor: 'transparent' },
      nodeAttributes: { ...attrs, fillcolor: dark ? '#374151' : '#e5e7eb' }, edgeAttributes: attrs });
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
      const svg = chart.renderToSVGString({ useViewBox: true, cssAnimation: false });
      // Resolve the SSR indices against the processed data, including dataset-backed series.
      const items = {};
      for (const match of svg.matchAll(/ecmeta_series_index="(\d+)" ecmeta_data_index="(\d+)"/g)) {
        const [, s, i] = match;
        const series = chart.getModel().getSeriesByIndex(+s);
        if (!series) continue;
        const values = series.getData();
        if (+i >= values.count()) continue;
        const seriesKey = series.option.id ?? series.option.name ?? +s;
        const dim = values.dimensions.find(d => values.getDimensionInfo(d)?.ordinalMeta);
        const category = dim && values.getDimensionInfo(dim).ordinalMeta.categories[values.get(dim, +i)];
        const name = values.getName(+i) || category;
        const raw = values.getRawDataItem(+i);
        const key = [seriesKey, raw?.id ?? name ?? values.getRawIndex(+i)];
        const text = [series.option.name, name, String(series.getRawValue(+i))].filter(x => x != null && x !== '').join(' · ');
        (items[s] ??= {})[i] = { key, text };
      }
      return { svg, items };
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
