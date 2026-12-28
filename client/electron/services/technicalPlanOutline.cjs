const { randomUUID } = require('node:crypto');

const UNCLASSIFIED_CONTENT_MODE = 'unclassified';
const CONTENT_MODE_LABELS = {
  'ai-generate': '通用AI生成',
  'template-fill': '通用模板填写',
  'bid-letter': '投标书/投标函',
  'policy-declaration': '政策类声明函',
  'product-config-list': '投标产品配置清单',
  'priced-boq': '已标价工程量清单',
  'bid-opening-summary': '开标一览表',
  'itemized-pricing': '开标分项一览表',
  'energy-eco-list': '节能环保清单',
  'engineering-appendix': '工程附表',
  'rule-page': '规则和页码',
  'directory-generate': '目录生成',
  'manual-fill': '人工填写',
  [UNCLASSIFIED_CONTENT_MODE]: '待分类',
};
// Agent 目标分类枚举只允许 13 种正式分类，不包含待分类占位态。
const CONTENT_MODES = Object.keys(CONTENT_MODE_LABELS).filter((mode) => mode !== UNCLASSIFIED_CONTENT_MODE);
const HTML_BODY_CONTENT_MODES = new Set([
  'ai-generate',
  'engineering-appendix',
  'priced-boq',
  'bid-opening-summary',
  'itemized-pricing',
]);
// 模板优先·双模态商务专项分类：有有效招标 Word 原表时走商务模版填空，无原表（PDF/无样表/纯空标题壳）时走受限 HTML 自拟管线。
const ADAPTIVE_BUSINESS_CONTENT_MODES = new Set([
  'bid-letter',
  'policy-declaration',
  'product-config-list',
  'energy-eco-list',
]);
// 需要从招标 Word / Markdown 原文中无损提取原表二维网格供参考的分类集合。
const APPENDIX_SPEC_CONTENT_MODES = new Set([
  'engineering-appendix',
  'priced-boq',
  'bid-opening-summary',
  'itemized-pricing',
  'bid-letter',
  'policy-declaration',
  'product-config-list',
  'energy-eco-list',
]);
const NODE_ID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

// 判断分类是否为始终产出受限 HTML 小节正文并逐节转 Word 的纯 HTML 类型。
function isHtmlBodyMode(mode) {
  return HTML_BODY_CONTENT_MODES.has(mode);
}

// 判断分类是否为模板优先·双模态商务专项分类。
function isAdaptiveBusinessMode(mode) {
  return ADAPTIVE_BUSINESS_CONTENT_MODES.has(mode);
}

// 判断分类在抽入商务 Word 模版时是否作为程序自动填写章节（auto_fill=true）。
function isAutoFillTemplateMode(mode) {
  return mode === 'template-fill' || mode === 'rule-page' || ADAPTIVE_BUSINESS_CONTENT_MODES.has(mode);
}

// 判断目录叶子在当前项目中实际是否走受限 HTML 正文与单节 Word 管线（双模态分类仅在无有效原表表单时返回 true）。
function isEffectiveHtmlBodyLeaf(item, activeBusinessChapterIds = null) {
  if (!item || item.children?.length) return false;
  const mode = item.content_mode;
  if (HTML_BODY_CONTENT_MODES.has(mode)) return true;
  if (ADAPTIVE_BUSINESS_CONTENT_MODES.has(mode)) {
    const hasActiveTemplate = activeBusinessChapterIds instanceof Set
      ? activeBusinessChapterIds.has(item.id)
      : Array.isArray(activeBusinessChapterIds)
        ? activeBusinessChapterIds.includes(item.id)
        : false;
    return !hasActiveTemplate;
  }
  return false;
}

// 提取当前有效商务模版章节 ID 列表：对双模态商务专项，按预扫描客观测量的 has_body_content 判定是否具备实质表单（排除仅有标题无表单的空壳章）。
function collectActiveBidTemplateChapterIds(templatePayload, outline = []) {
  const chapters = (templatePayload?.chapters || []).filter((chapter) => chapter?.id && !chapter.generated);
  if (!chapters.length) return [];
  const fields = (templatePayload?.fields || []).filter((field) => !field.generated);
  const leafModeById = new Map(collectOutlineLeaves(outline || []).map(({ item }) => [item.id, item.content_mode]));
  return chapters
    .filter((chapter) => {
      const mode = leafModeById.get(chapter.id);
      if (mode === 'directory-generate' || HTML_BODY_CONTENT_MODES.has(mode)) return false;
      if (!ADAPTIVE_BUSINESS_CONTENT_MODES.has(mode)) return true;
      if (typeof chapter.has_body_content === 'boolean') {
        return chapter.has_body_content;
      }
      return fields.some((field) => (field.chapter_id
        ? field.chapter_id === chapter.id
        : (field.section === chapter.title || String(field.section || '').startsWith(`${chapter.title} / `))));
    })
    .map((chapter) => chapter.id);
}

// 判断节点是否为目录生成叶子。
function isDirectoryGenerateLeaf(item) {
  return Boolean(item && !item.children?.length && item.content_mode === 'directory-generate');
}

// 编号只反映当前树的位置，绝不修改节点身份。
// 顶层存在一级目录生成节点时，该节点及其之前的一级节点（含子树）作为前置页不编号，后续正文从 1 起编；目录生成叶子自身始终不编号。
function numberOutline(items, prefix = '') {
  const list = items || [];
  const tocTopIndex = prefix ? -1 : list.findIndex((item) => isDirectoryGenerateLeaf(item));

  function assign(nodes, parentPrefix, isFrontSubtree) {
    let seq = 0;
    return (nodes || []).map((item, index) => {
      const isFront = isFrontSubtree || (!parentPrefix && tocTopIndex >= 0 && index <= tocTopIndex);
      const skipNumber = isFront || isDirectoryGenerateLeaf(item);
      let number = '';
      if (!skipNumber) {
        seq += 1;
        number = parentPrefix ? `${parentPrefix}.${seq}` : String(seq);
      }
      return {
        ...item,
        number,
        ...(item.children?.length ? { children: assign(item.children, number, isFront) } : {}),
      };
    });
  }

  return assign(list, prefix, false);
}

// 收集当前目录身份，用于接受下一阶段 Agent 输出。
function collectOutlineIds(items, ids = new Set()) {
  for (const item of items || []) {
    ids.add(item.id);
    collectOutlineIds(item.children, ids);
  }
  return ids;
}

// 规则和页码叶子的应答依据：技术、商务、技术和商务。程序据此给规则和页码 Agent 对应的评分要求。
const RULE_BASES = ['technical', 'business', 'both'];

// 只有规则和页码叶子保留合法的应答依据。
function ruleBasisFields(item) {
  return item?.content_mode === 'rule-page' && RULE_BASES.includes(item?.rule_basis) ? { rule_basis: item.rule_basis } : {};
}

// Agent 只能沿用已提供的 ID；新节点必须填 null，由程序一次性分配身份。keepFields 只用于一级目录阶段保留原文位置等候选信息。
function acceptAgentOutline(items, knownIds = new Set(), { keepFields = [] } = {}) {
  const seen = new Set();
  function visit(nodes) {
    return (nodes || []).map(item => {
      if (item.id !== null && !knownIds.has(item.id)) throw new Error(`目录包含未知 ID：${item.id}；新节点请使用 id:null`);
      const id = item.id === null ? randomUUID() : item.id;
      if (seen.has(id)) throw new Error(`目录 ID 重复：${id}`);
      seen.add(id);
      const branch = Boolean(item.children?.length);
      return {
        id, title: String(item.title || '').trim(), description: String(item.description || '').trim(),
        ...Object.fromEntries(keepFields.filter((field) => item[field] !== undefined).map((field) => [field, item[field]])),
        ...(branch ? { children: visit(item.children) } : {
          content_mode: item.content_mode,
          ...ruleBasisFields(item),
        }),
      };
    });
  }
  return numberOutline(visit(items));
}

// 在整棵目录树中按稳定 ID 查找节点。
function findOutlineNode(items, id) {
  for (const item of items || []) {
    if (item.id === id) return item;
    const found = findOutlineNode(item.children, id);
    if (found) return found;
  }
  return null;
}

// 按先序收集叶子节点，path 为从一级目录到本节点的标题链。
function collectOutlineLeaves(items, parentTitles = [], leaves = []) {
  for (const item of items || []) {
    const titles = [...parentTitles, item.title];
    if (item.children?.length) collectOutlineLeaves(item.children, titles, leaves);
    else leaves.push({ item, path: titles });
  }
  return leaves;
}

// 按用户勾选裁剪目录树；父节点只在仍有选中子节点时保留，避免出现没有处理方式的空父节点。
function filterSelectedOutline(items, selectedIds) {
  return (items || []).flatMap((item) => {
    if (!selectedIds.has(item.id)) return [];
    if (!item.children?.length) return [item];
    const children = filterSelectedOutline(item.children, selectedIds);
    return children.length ? [{ ...item, children }] : [];
  });
}

// 去掉只在确认阶段使用的字段，后续阶段沿用通用目录结构。
function stripOutlineFields(items, fields) {
  return (items || []).map((item) => {
    const next = Object.fromEntries(Object.entries(item).filter(([key]) => !fields.includes(key)));
    return item.children?.length ? { ...next, children: stripOutlineFields(item.children, fields) } : next;
  });
}

// 投标文件目录：编号、标题、处理方式和说明，页码引用按编号指向小节。
function buildOutlineInput(outline) {
  const lines = [];
  const visit = (items, depth) => {
    for (const item of items || []) {
      const mode = item.children?.length ? '' : `（${CONTENT_MODE_LABELS[item.content_mode] || item.content_mode}）`;
      const description = String(item.description ?? '').trim();
      const label = item.number
        ? `${item.number} ${item.title}`
        : isDirectoryGenerateLeaf(item)
          ? item.title
          : `${item.title}（前置页，不编号）`;
      lines.push(`${'  '.repeat(depth)}- ${label}${mode}${description ? `：${description}` : ''}`);
      visit(item.children, depth + 1);
    }
  };
  visit(numberOutline(outline), 0);
  return lines.join('\n');
}

module.exports = {
  UNCLASSIFIED_CONTENT_MODE,
  CONTENT_MODE_LABELS,
  CONTENT_MODES,
  HTML_BODY_CONTENT_MODES,
  ADAPTIVE_BUSINESS_CONTENT_MODES,
  APPENDIX_SPEC_CONTENT_MODES,
  isHtmlBodyMode,
  isAdaptiveBusinessMode,
  isAutoFillTemplateMode,
  isEffectiveHtmlBodyLeaf,
  collectActiveBidTemplateChapterIds,
  NODE_ID_PATTERN,
  buildOutlineInput,
  RULE_BASES,
  ruleBasisFields,
  numberOutline,
  collectOutlineIds,
  acceptAgentOutline,
  findOutlineNode,
  collectOutlineLeaves,
  filterSelectedOutline,
  stripOutlineFields,
};
