const fs = require('node:fs');
const path = require('node:path');
const { collectOutlineLeaves } = require('../technicalPlanOutline.cjs');
const { countHtmlWords } = require('../contentGenerationWordTools.cjs');
const {
  readWordLayout,
  readWordPageAnchors,
  analyzeLayout,
  runContentLayoutCheck,
} = require('../contentGenerationLayout.cjs');
const {
  LAYOUT_TOOL,
  LAYOUT_TOOLS,
  buildLayoutPrompt,
  createContentGenerationLayoutTools,
  supplementLayoutGaps,
  summarizeLayoutSupplement,
  locateGap,
} = require('../contentGenerationLayoutTools.cjs');

const TOOL_ID = 'word-layout-gap-measurer';

// 构造全局事实缺失处理中文规则。
function buildFactsRequirementText(mode) {
  if (mode === 'placeholder') return '核对参考材料与全局事实后仍无法确定的具体事实，以“【待填写】”标记，不自行补入具体值。';
  if (mode === 'omit') return '核对参考材料与全局事实后仍未知的具体值采用概括性表述，不补入具体数值、人员或证书。';
  return '允许结合项目背景补充设定缺失信息，但严禁与全局事实设定冲突。';
}

// 供工具执行器（flow:layout-check）无会话直接调用：整本试导出测量图片前分页留白、并发补写过渡段并复测。
async function executeDirect({
  catalog,
  aiService,
  exporter,
  targetNodeIds = [],
  contentPlans = {},
  signal,
  onActivity,
  initialState = null,
  onState = () => {},
}) {
  const contentBodyDir = catalog.getContentBodyDir();
  const { outline } = catalog.read('outline.tree');
  const settings = catalog.read('project.settings');
  const wanted = new Set(targetNodeIds);

  // 格式自检只处理 joinLayoutCheck === true 的目标小节（跳过工程附表与已标价清单等结构化小节）。
  const targetSections = collectOutlineLeaves(outline)
    .filter(({ item }) => wanted.has(item.id) && item.content_mode === 'ai-generate')
    .map(({ item, parentChapters }) => {
      const file = `正文/${encodeURIComponent(item.id)}.html`;
      const fullPath = path.join(contentBodyDir, file);
      if (!fs.existsSync(fullPath)) return null;
      const html = fs.readFileSync(fullPath, 'utf8');
      return {
        id: item.id,
        section_id: item.id,
        number: item.number,
        title: item.title,
        chapter_path: [...(parentChapters || []).map(p => p.title), item.title].join(' > '),
        file,
        words: countHtmlWords(html),
        content_plan: contentPlans?.[item.id]?.plan || {},
      };
    })
    .filter(Boolean);

  if (!targetSections.length) {
    return {
      completedNodeIds: [],
      failedNodes: [],
      state: { status: 'completed', jobs: [], completed_section_ids: [], failed_gaps: [], remaining_gaps: [] },
    };
  }

  let current = initialState || null;
  const layout = {
    get: () => current,
    save: (next) => {
      current = next;
      onState(current);
    },
  };

  const result = {
    workspaceDir: contentBodyDir,
    sections: targetSections,
  };
  const snapshot = exporter.prepare();

  await runContentLayoutCheck({
    exporter,
    snapshot,
    result,
    signal,
    layout,
    onActivity,
  });

  if (current?.status === 'supplementing' && current.jobs?.length) {
    await supplementLayoutGaps({
      aiService,
      workspaceDir: contentBodyDir,
      contentBodyDir,
      targets: targetSections,
      globalFactsRequirements: buildFactsRequirementText(settings.globalFactsMode),
      signal,
      onActivity,
      state: layout,
    });
    layout.save({ ...current, submission: null, status: 'rechecking' });
    await runContentLayoutCheck({
      exporter,
      snapshot,
      result,
      signal,
      layout,
      onActivity,
    });
  }

  return {
    completedNodeIds: targetSections.map(s => s.id),
    failedNodes: [],
    state: current,
  };
}

module.exports = {
  TOOL_ID,
  LAYOUT_TOOL,
  LAYOUT_TOOLS,
  readWordLayout,
  readWordPageAnchors,
  analyzeLayout,
  runContentLayoutCheck,
  buildLayoutPrompt,
  createContentGenerationLayoutTools,
  supplementLayoutGaps,
  summarizeLayoutSupplement,
  locateGap,
  executeDirect,
};
