const {
  createMaterialCatalog,
  formatBidKeyInfoForPrompt,
  formatBidAnalysisFactsForPrompt,
  formatGlobalFactsForPrompt,
} = require('./materialCatalog.cjs');
const { RUNTIME_VERSION, runContentSchedule } = require('./contentScheduler.cjs');
const {
  CONTENT_PHASE_LABELS,
  CONTENT_PROGRESS_PROFILES,
  buildContentPhaseProgress,
  createProgressReporter,
} = require('./progressReporter.cjs');
const orchestratorService = require('./orchestratorService.cjs');
const { collectActiveBidTemplateChapterIds, isEffectiveHtmlBodyLeaf } = require('./technicalPlanOutline.cjs');

// 递归清空目录节点保存的正文副本。
function clearOutlineContent(items) {
  return (items || []).map((item) => {
    const { content: _content, children, ...rest } = item;
    const normalizedChildren = Array.isArray(children) ? children : [];
    return normalizedChildren.length
      ? { ...rest, children: clearOutlineContent(normalizedChildren) }
      : rest;
  });
}

// 递归收集目录全部叶子节点。
function collectLeafNodes(items) {
  return (items || []).flatMap(item => (item?.children?.length ? collectLeafNodes(item.children) : [item]));
}

// 为全文新启动初始化每个 HTML 正文叶子的章节状态字典。
function createInitialSections(leaves) {
  const next = {};
  for (const item of leaves) {
    next[item.id] = {
      id: item.id,
      title: item.title || '未命名章节',
      status: 'idle',
      content: '',
    };
  }
  return next;
}

// 判定本次受管任务属于普通多任务调度、单节重新生成还是规则和页码独立重编。
function resolveGenerationMode(payload = {}, previousRuntime = {}) {
  if (payload?.mode === 'rule-page-only') return 'rule-page-only';
  const continuingSingleSection = (payload?.resume || payload?.retryFailedSections || payload?.retry_failed_sections)
    && (previousRuntime?.mode === 'single-section' || Boolean(previousRuntime?.target_item_id));
  if (!payload?.developerRestart && (payload?.targetItemId || continuingSingleSection)) {
    return 'single-section';
  }
  return 'normal';
}

// 新任务首次落库与受管任务启动时的初始运行时快照构造。
function prepareContentGenerationStart(state = {}, payload = {}) {
  const regenerate = Boolean(payload?.regenerate || payload?.developerRestart);
  const previous = regenerate ? {} : (state.contentGenerationRuntime || {});
  const partial = {
    contentGenerationRuntime: {
      version: RUNTIME_VERSION,
      generation_started: true,
      mode: 'normal',
      direct_generation_item_ids: Array.isArray(previous.direct_generation_item_ids) ? [...previous.direct_generation_item_ids] : [],
      pending_item_ids: Array.isArray(previous.pending_item_ids) ? [...previous.pending_item_ids] : [],
      restored_original_source_hash: regenerate ? '' : String(previous.restored_original_source_hash || ''),
      tasks: regenerate ? [] : (Array.isArray(previous.tasks) ? [...previous.tasks] : []),
      runtimeFacts: regenerate ? {} : { ...(previous.runtimeFacts || {}) },
      section_words: regenerate ? {} : { ...(previous.section_words || {}) },
      ...(regenerate ? {} : (previous.html_output ? { html_output: previous.html_output } : {})),
      ...(regenerate ? {} : (previous.business_fill ? { business_fill: { ...previous.business_fill } } : {})),
      ...(regenerate ? {} : (previous.rule_page ? { rule_page: { ...previous.rule_page } } : {})),
      updated_at: new Date().toISOString(),
    },
  };
  if (regenerate && state.outlineData) {
    partial.outlineData = {
      ...state.outlineData,
      outline: clearOutlineContent(state.outlineData.outline),
    };
    const htmlLeaves = collectLeafNodes(partial.outlineData.outline).filter(
      item => isEffectiveHtmlBodyLeaf(item, state.bidTemplateChapterIds),
    );
    partial.contentGenerationSections = createInitialSections(htmlLeaves);
    partial.contentGenerationPlans = {};
  }
  return partial;
}

// 正文生成、单节重新生成与规则和页码独立重编的统一薄编排入口。
async function runContentGenerationTask({
  app,
  templateStore,
  aiService,
  agentService,
  ordinaryAgentService,
  workspaceStore,
  knowledgeBaseService,
  openXmlHelperService,
  credentialLibraryService,
  updateTask,
  checkpointTask,
  payload = {},
  taskControl,
  previousState,
  diagnose,
}) {
  const plan = workspaceStore.loadTechnicalPlan();
  const previousRuntime = plan?.contentGenerationRuntime || {};
  const mode = resolveGenerationMode(payload, previousRuntime);

  const catalog = createMaterialCatalog({
    app,
    workspaceStore,
    credentialLibraryService,
    knowledgeBaseService,
    templateStore,
    openXmlHelperService,
  });

  const { outline, leaves } = catalog.read('outline.tree');
  const activeBusinessChapterIds = catalog.has('bid_template.base_docx')
    ? new Set(collectActiveBidTemplateChapterIds(catalog.read('bid_template.fields'), outline))
    : new Set();
  const htmlBodyLeaves = leaves.filter(({ item }) => isEffectiveHtmlBodyLeaf(item, activeBusinessChapterIds));
  const singleTargetId = String(payload?.targetItemId || previousRuntime?.target_item_id || '').trim();
  const singleTargetItem = mode === 'single-section'
    ? leaves.find(({ item }) => item.id === singleTargetId)?.item
    : null;

  const progressMode = mode === 'rule-page-only'
    ? 'business'
    : mode === 'single-section'
      ? (isEffectiveHtmlBodyLeaf(singleTargetItem, activeBusinessChapterIds) ? 'html-single' : 'business')
      : (htmlBodyLeaves.length > 0 ? 'html' : 'business');

  const priorPlan = previousState || plan;
  const existingTask = mode === 'rule-page-only' ? priorPlan?.rulePageCompileTask : priorPlan?.contentGenerationTask;
  const continuing = Boolean(payload?.resume || payload?.retryFailedSections || payload?.retry_failed_sections);

  let latestRuntime = previousRuntime;
  const wrapCheckpoint = (taskPartial, workspacePartial = {}, eventPatch = {}) => {
    if (workspacePartial.contentGenerationRuntime) {
      latestRuntime = workspacePartial.contentGenerationRuntime;
    }
    return checkpointTask(taskPartial, workspacePartial, eventPatch);
  };

  const reporter = createProgressReporter({
    aiService,
    progressMode,
    initialProgress: continuing ? (existingTask?.progress || 0) : 0,
    initialLogs: continuing && Array.isArray(existingTask?.logs) ? existingTask.logs : [],
    initialStats: continuing && existingTask?.stats?.content ? existingTask.stats.content : {},
    wordControl: plan?.outlineWordControlSnapshot || { minimumWords: 0, maximumWords: 0, sectionWords: 0 },
    aiLeafIds: htmlBodyLeaves.map(({ item }) => item.id),
    getRuntime: () => latestRuntime,
    updateManagedTask: updateTask,
    checkpointManagedTask: wrapCheckpoint,
    developerMeta: {
      mode,
      target_item_id: payload?.targetItemId || '',
      resume: Boolean(payload?.resume),
      retry_failed: Boolean(payload?.retryFailedSections || payload?.retry_failed_sections),
      regenerate: Boolean(payload?.regenerate || payload?.developerRestart),
    },
  });

  try {
    await runContentSchedule({
      app,
      mode,
      payload,
      plan,
      catalog,
      aiService,
      agentService,
      ordinaryAgentService,
      workspaceStore,
      templateStore,
      credentialLibraryService,
      openXmlHelperService,
      orchestratorService,
      taskControl,
      diagnose,
      reporter,
    });
  } finally {
    reporter.dispose();
  }
}

module.exports = {
  CONTENT_PHASE_LABELS,
  CONTENT_PROGRESS_PROFILES,
  resolveGenerationMode,
  prepareContentGenerationStart,
  buildContentPhaseProgress,
  formatBidKeyInfoForPrompt,
  formatBidAnalysisFactsForPrompt,
  formatGlobalFactsForPrompt,
  runContentGenerationTask,
};
