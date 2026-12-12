// 正文新增配图的生成方式；SVG 作为全局兜底在有图模式下恒开启，关闭的 AI/HTML 类型在对照表与样张中自动降级为对应的 SVG 子引擎。
const IMAGE_KINDS = [
  { kind: 'ai', generation: 'aiImage', label: 'AI 图片', optionKey: 'useAiImages' },
  { kind: 'html', generation: 'htmlImage', label: 'HTML 图片', optionKey: 'useHtmlImages' },
  { kind: 'svg', generation: 'svgImage', label: 'SVG 图片', alwaysEnabled: true },
];
// SVG 三套专业子引擎：infographic（AntV 信息图）、diagram（出版级蓝图）、anatomy（iso-kit 3D 等轴测工程图）。
const SVG_MODES = ['infographic', 'diagram', 'anatomy'];
// AI 关闭时的精细子模式降级：对比示意图走 infographic，其余实物/场景/效果/概念/工艺/操作走 anatomy 等轴测工程图。
const AI_DEMOTION_SVG_MODE = { 对比示意图: 'infographic' };
// HTML 关闭时的精细子模式降级：时间轴图走 infographic，甘特/界面原型/热力/散点/瀑布/箱线/仪表走 diagram。
const HTML_DEMOTION_INFOGRAPHIC_TYPES = new Set(['时间轴图']);
// 原方案复用图片的格式标记，不对应任何生成方式。
const ORIGINAL_GENERATION = 'original';
const BLOCK_MARKER = '<!-- yibiao:block -->';

// 配图比例为 0 即无图，视为全部关闭；有图时 SVG 恒开启，AI 与 HTML 按用户开关决定。
function resolveImageKinds(options) {
  if (!(Number(options?.imageQuantity) > 0)) return [];
  return IMAGE_KINDS.filter(item => item.alwaysEnabled || options?.[item.optionKey] === true).map(item => item.kind);
}

const enabledKinds = kinds => IMAGE_KINDS.filter(item => kinds.includes(item.kind));

// 新增图片允许填写的 data-yb-generation；原图标记另行判断。
function allowedImageGenerations(kinds) {
  return new Set(enabledKinds(kinds).map(item => item.generation));
}

// 提示词中的类型名称，如“AI 图片（aiImage）、HTML 图片（htmlImage）、SVG 图片（svgImage）”。
function imageKindNames(kinds) {
  return enabledKinds(kinds).map(({ label, generation }) => `${label}（${generation}）`).join('、');
}

function imageGenerationList(kinds) {
  return enabledKinds(kinds).map(item => item.generation).join('/');
}

function imageKindList(kinds) {
  return enabledKinds(kinds).map(item => item.kind).join('/');
}

// 渲染资源中的条件段和占位符：<!-- @if html,svg -->…<!-- @endif --> 任一开启即保留，!ai 表示未开启时保留；不支持嵌套。
function renderImageKindText(text, kinds) {
  const enabled = new Set(kinds);
  return String(text)
    .replace(/<!-- @if (!?)([a-z,]+) -->([\s\S]*?)<!-- @endif -->/g, (_match, negate, names, body) => {
      const hit = names.split(',').some(name => enabled.has(name));
      return (negate ? !hit : hit) ? body : '';
    })
    .replaceAll('{{kinds}}', imageKindList(kinds))
    .replaceAll('{{generations}}', imageGenerationList(kinds))
    .replaceAll('{{kind_mapping}}', enabledKinds(kinds).map(({ kind, generation }) => `${kind} 对应 ${generation}`).join('，'))
    .replace(/\n{3,}/g, '\n\n');
}

// 有图时将已关闭方式（ai 或 html）对应的类型按图表基因精准降级到最适配的 svg 子模式。
function buildImageTypeTable(text, kinds) {
  const enabled = new Set(kinds);
  if (!enabled.size) {
    return { content: '本轮不新增配图。\n', demotedFromAi: false, demotedFromHtml: false };
  }
  let demotedFromAi = false;
  let demotedFromHtml = false;
  const lines = String(text).split(/\r?\n/).map(line => {
    const match = line.match(/^(.+)=(ai|html|svg(?::(?:infographic|diagram|anatomy))?)$/);
    if (!match) return line;
    const [, typeName, target] = match;
    const baseKind = target.startsWith('svg') ? 'svg' : target;
    if (enabled.has(baseKind)) return line;
    if (baseKind === 'ai') {
      demotedFromAi = true;
      return `${typeName}=svg:${AI_DEMOTION_SVG_MODE[typeName] || 'anatomy'}`;
    }
    demotedFromHtml = true;
    return `${typeName}=svg:${HTML_DEMOTION_INFOGRAPHIC_TYPES.has(typeName) ? 'infographic' : 'diagram'}`;
  });
  const content = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { content: `${content || '本轮不新增配图。'}\n`, demotedFromAi, demotedFromHtml };
}

// 样张按与对照表相同的规则将未开启类型改写为 svgImage；无图模式整块删除新增配图示例。
function filterTemplateSample(html, kinds) {
  const allowed = allowedImageGenerations(kinds);
  const [head, ...blocks] = String(html).split(BLOCK_MARKER);
  if (!allowed.size) {
    const kept = blocks.filter(block => !/data-yb-generation="/.test(block));
    return [head, ...kept].join(BLOCK_MARKER);
  }
  const kept = blocks.map(block => block.replace(/data-yb-generation="([^"]*)"/g, (full, generation) => (
    generation === ORIGINAL_GENERATION || allowed.has(generation) ? full : 'data-yb-generation="svgImage"'
  )));
  return [head, ...kept].join(BLOCK_MARKER);
}

module.exports = {
  IMAGE_KINDS, SVG_MODES, ORIGINAL_GENERATION, resolveImageKinds, allowedImageGenerations, imageKindNames, imageGenerationList, imageKindList,
  renderImageKindText, buildImageTypeTable, filterTemplateSample,
};
