const fs = require('node:fs');
const path = require('node:path');
const { isInsufficientBalanceError } = require('../utils/aiHttpError.cjs');
const { AI_QUEUE_SCOPE_PAUSED } = require('../utils/aiRequestQueue.cjs');
const contentRules = require('./contentRules/index.cjs');
const { executeAgentTask, resumeWaitingReviewTask } = require('./contentExecutors/agentTaskExecutor.cjs');
const { executeDirectToolTask } = require('./contentExecutors/directToolExecutor.cjs');
const {
  hasRulePageChapters,
  initialRulePageState,
  renderBusinessTemplate,
  resetScopedBusinessTemplateFill,
  resubstituteBusinessTemplateFacts,
} = require('./contentTools/openxmlBusinessTemplateTool.cjs');
const { scanGeneratedSections } = require('./contentTools/openxmlHtmlDocxConverterTool.cjs');
const { countHtmlWords } = require('./contentTools/htmlWordAdjusterTool.cjs');
const { createTechnicalPlanExport } = require('./technicalPlanExport.cjs');
const {
  collectActiveBidTemplateChapterIds,
  isEffectiveHtmlBodyLeaf,
} = require('./technicalPlanOutline.cjs');

const RUNTIME_VERSION = 2;
const CONTENT_GENERATION_PAUSED = 'CONTENT_GENERATION_PAUSED';
const TERMINAL_STATUSES = new Set(['success', 'error', 'skipped_missing_fact', 'skipped_upstream_error']);

function nowIso() {
  return new Date().toISOString();
}

// 创建标准暂停错误标记。
function createPausedError(message = CONTENT_GENERATION_PAUSED) {
  const err = new Error(message);
  err.code = CONTENT_GENERATION_PAUSED;
  return err;
}

// 判断错误是否属于用户主动暂停。
function isPauseError(err) {
  return err?.code === CONTENT_GENERATION_PAUSED || err?.code === AI_QUEUE_SCOPE_PAUSED;
}

// 解析正文规划调度器的最大并发 Agent 数，直接复用用户设置的文本并发上限（不额外二次封顶）。
function resolveMaxConcurrentAgents(aiConfig = {}) {
  return Math.max(1, Math.round(Number(aiConfig?.concurrency_limit) || 10));
}

// 合并内置规则层与专项指南的双源分类声明与固定流程声明。
function loadMergedDeclarations({ orchestratorService, hasSpecializedModes }) {
  const builtin = contentRules.getBuiltinDeclarations();
  const guideDeclarations = hasSpecializedModes
    ? orchestratorService.getGuideDeclarations()
    : [];
  const categoryMap = new Map();
  for (const decl of builtin.categories) {
    categoryMap.set(decl.contentMode, decl);
  }
  for (const decl of guideDeclarations) {
    categoryMap.set(decl.contentMode, decl);
  }
  return {
    categoryMap,
    fixedFlows: builtin.fixedFlows,
  };
}

// 将当前执行计划映射为前端进度条对应的主展示阶段。
function resolveCurrentDisplayPhase(tasks = [], mode = 'normal') {
  if (mode === 'single-section') {
    const wordFlow = tasks.find(t => t.ruleId === 'flow:word-convert');
    if (wordFlow?.status === 'running') return 'word-converting';
    if (wordFlow?.status === 'success') return 'word-completed';
    const bizRenderFlow = tasks.find(t => t.ruleId === 'flow:business-render');
    if (bizRenderFlow?.status === 'running') return 'business-filling';
    if (bizRenderFlow?.status === 'success') return 'done';
    const cat = tasks.find(t => t.kind === 'category');
    if (cat?.outputKind === 'business-template') return 'business-filling';
    return cat?.ruleSource === 'specialized-guide' ? 'specialized-generating' : 'generating';
  }
  const hasHtmlTasks = tasks.some(t => t.outputKind === 'section-html');
  if (!hasHtmlTasks) return 'business-filling';

  const runningIds = new Set(tasks.filter(t => t.status === 'running').map(t => t.ruleId));
  if (runningIds.has('flow:restore')) return 'restoring';
  if (runningIds.has('ai-generate')) return 'generating';
  if ([...runningIds].some(id => id !== 'template-fill' && id !== 'rule-page' && !id.startsWith('flow:'))) {
    return 'specialized-generating';
  }
  if (runningIds.has('flow:audit')) return 'auditing';
  if (runningIds.has('flow:table-cleanup')) return 'table-cleaning';
  if (runningIds.has('flow:layout-check')) return 'layout-checking';
  if (runningIds.has('flow:word-convert')) return 'word-converting';
  if (runningIds.has('flow:business-render')) return 'business-filling';

  const bizRenderFlow = tasks.find(t => t.ruleId === 'flow:business-render');
  if (bizRenderFlow?.status === 'waiting_review') return 'business-filling';

  const wordFlow = tasks.find(t => t.ruleId === 'flow:word-convert');
  if (wordFlow?.status === 'success' && (wordFlow.completedNodeIds?.length || 0) > 0) return 'word-completed';
  return 'generating';
}

// 按启动入口与统一断点续跑协议构建零硬编码任务执行计划（PlannedTask[]）。
function buildExecutionPlan({
  mode = 'normal',
  payload = {},
  plan,
  catalog,
  workspaceStore,
  orchestratorService,
}) {
  const resume = Boolean(payload?.resume);
  const retryFailed = !resume && Boolean(payload?.retryFailedSections || payload?.retry_failed_sections);
  const continuing = resume || retryFailed;
  const regenerate = mode === 'normal' && !continuing && Boolean(payload?.regenerate || payload?.developerRestart);
  const prevRuntime = regenerate ? {} : (plan?.contentGenerationRuntime || {});
  const { outline, leaves } = catalog.read('outline.tree');
  const contentBodyDir = catalog.getContentBodyDir();

  // 1. 统一断点继续（含暂停后继续与失败/欠费后续跑）：复用既有已成功结果与健康持久会话，联动传播下游重跑，保留 waiting_review 不重跑阶段 1。
  if (mode !== 'rule-page-only' && continuing && Array.isArray(prevRuntime.tasks) && prevRuntime.tasks.length > 0) {
    const prevTasks = prevRuntime.tasks.map(t => structuredClone(t));
    for (const t of prevTasks) {
      if (t.status === 'running') t.status = 'pending';
    }
    const rerunIds = new Set(
      prevTasks
        .filter(t => t.status !== 'success' && t.status !== 'waiting_review')
        .map(t => t.taskId),
    );
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of prevTasks) {
        if (rerunIds.has(t.taskId)) continue;
        if ((t.dependsOnTaskIds || []).some(depId => rerunIds.has(depId))) {
          rerunIds.add(t.taskId);
          changed = true;
        }
      }
    }
    const resumedTasks = prevTasks.map((t) => {
      if (!rerunIds.has(t.taskId)) return t;
      const hasRerunningUpstream = (t.dependsOnTaskIds || []).some(depId => rerunIds.has(depId));
      return {
        ...t,
        status: 'pending',
        sessionStarted: Boolean(t.sessionStarted && !hasRerunningUpstream),
        completedNodeIds: [],
        failedNodes: [],
        error: null,
      };
    });
    return {
      resumed: true,
      mode: prevRuntime.mode || mode,
      tasks: resumedTasks,
      runtimeFacts: { ...(prevRuntime.runtimeFacts || {}) },
    };
  }

  const builtinDecls = contentRules.getBuiltinDeclarations();
  const builtinModes = new Set(builtinDecls.categories.map(d => d.contentMode));
  const hasSpecializedModes = leaves.some(({ item }) => item.content_mode && !builtinModes.has(item.content_mode) && item.content_mode !== 'unclassified');
  const { categoryMap, fixedFlows } = loadMergedDeclarations({
    orchestratorService,
    hasSpecializedModes,
  });

  const existingSections = regenerate ? {} : (plan?.contentGenerationSections || {});
  const existingSectionWords = regenerate ? {} : (prevRuntime.section_words || {});
  const runtimeFacts = regenerate ? {} : { ...(prevRuntime.runtimeFacts || {}) };
  const hasBidTemplate = catalog.has('bid_template.base_docx');
  const activeBusinessChapterSet = hasBidTemplate
    ? new Set(collectActiveBidTemplateChapterIds(catalog.read('bid_template.fields'), outline))
    : new Set();

  const resolveLeafOutputKind = (decl, nodeId) => {
    if (!decl) return 'none';
    if (decl.outputKind === 'adaptive-business') {
      return activeBusinessChapterSet.has(nodeId) ? 'business-template' : 'section-html';
    }
    return decl.outputKind;
  };

  // 2. 确定本轮各分类的目标节点集合与收敛后的实际产物形态
  const nodesByTaskKey = new Map();
  const addNodeToTask = (contentMode, nodeId, resolvedOutputKind) => {
    const key = `${contentMode}\u0000${resolvedOutputKind}`;
    if (!nodesByTaskKey.has(key)) {
      nodesByTaskKey.set(key, { contentMode, outputKind: resolvedOutputKind, targetNodeIds: [] });
    }
    nodesByTaskKey.get(key).targetNodeIds.push(nodeId);
  };

  if (mode === 'rule-page-only') {
    const ruleLeafIds = leaves.filter(({ item }) => item.content_mode === 'rule-page').map(({ item }) => item.id);
    for (const id of ruleLeafIds) addNodeToTask('rule-page', id, 'rule-table');
  } else if (mode === 'single-section') {
    const targetId = String(payload?.targetItemId || prevRuntime.target_item_id || '').trim();
    const matched = leaves.find(({ item }) => item.id === targetId);
    const decl = categoryMap.get(matched.item.content_mode);
    addNodeToTask(matched.item.content_mode, matched.item.id, resolveLeafOutputKind(decl, matched.item.id));
  } else {
    // 全文首次 / 全文重新生成 / 局部增量生成 / 无历史图时的失败补跑
    const pendingSet = new Set(prevRuntime.pending_item_ids || []);
    const claimedSpecializedBusinessIds = new Set();
    const prevBf = prevRuntime.business_fill;
    const businessFillIncomplete = regenerate
      || !prevBf
      || prevBf.phase !== 'completed'
      || prevBf.status === 'error'
      || prevBf.status === 'skipped_missing_fact';

    for (const { item } of leaves) {
      if (item.content_mode === 'template-fill' || item.content_mode === 'rule-page') continue;
      const decl = categoryMap.get(item.content_mode);
      if (!decl || decl.executorType === 'export-only') continue;
      const resolvedKind = resolveLeafOutputKind(decl, item.id);
      if (resolvedKind === 'section-html') {
        if (regenerate) {
          addNodeToTask(item.content_mode, item.id, 'section-html');
        } else {
          const sec = existingSections[item.id];
          const docxPath = path.join(workspaceStore.getContentWordOutputDir(), `${encodeURIComponent(item.id)}.docx`);
          if (pendingSet.has(item.id) || sec?.status !== 'success' || !Object.hasOwn(existingSectionWords, item.id) || !fs.existsSync(docxPath)) {
            addNodeToTask(item.content_mode, item.id, 'section-html');
          }
        }
      } else if (resolvedKind === 'business-template') {
        claimedSpecializedBusinessIds.add(item.id);
        if (businessFillIncomplete || pendingSet.has(item.id)) {
          addNodeToTask(item.content_mode, item.id, 'business-template');
        }
      }
    }

    if (hasBidTemplate) {
      const rulePageLeafIds = leaves
        .filter(({ item }) => item.content_mode === 'rule-page')
        .map(({ item }) => item.id);
      const rulePageIdSet = new Set(rulePageLeafIds);
      const residualBusinessIds = [...activeBusinessChapterSet]
        .filter(id => !claimedSpecializedBusinessIds.has(id) && !rulePageIdSet.has(id));
      if (businessFillIncomplete && residualBusinessIds.length > 0) {
        for (const id of residualBusinessIds) addNodeToTask('template-fill', id, 'business-template');
      }
      if (
        hasRulePageChapters(workspaceStore, outline)
        && (regenerate || prevRuntime.rule_page?.phase !== 'completed' || prevRuntime.rule_page?.status === 'error' || !workspaceStore.readRulePageTables())
      ) {
        for (const id of rulePageLeafIds) addNodeToTask('rule-page', id, 'rule-table');
      }
    }
  }

  // 3. 构建分类 PlannedTask 列表（同一分类若极端存在有模板与无模板两批节点则加后缀区分 taskId，常规单形态保持 cat:<mode>）
  const entriesList = [...nodesByTaskKey.values()];
  const modeTaskCounts = new Map();
  for (const entry of entriesList) {
    modeTaskCounts.set(entry.contentMode, (modeTaskCounts.get(entry.contentMode) || 0) + 1);
  }
  const categoryTasks = [];
  for (const { contentMode, outputKind: resolvedOutputKind, targetNodeIds } of entriesList) {
    const decl = categoryMap.get(contentMode);
    if (!decl || decl.executorType === 'export-only') continue;
    const hasSplit = (modeTaskCounts.get(contentMode) || 0) > 1;
    const taskId = hasSplit ? `cat:${contentMode}:${resolvedOutputKind}` : `cat:${contentMode}`;
    const flowFlags = resolvedOutputKind === 'section-html' && decl.flowFlags
      ? { ...decl.flowFlags }
      : { needsRestoredDraft: false, joinAudit: false, joinTableCleanup: false, joinLayoutCheck: false };
    categoryTasks.push({
      taskId,
      kind: 'category',
      label: decl.label,
      ruleSource: decl.ruleSource,
      ruleId: contentMode,
      executorType: decl.executorType,
      outputKind: resolvedOutputKind,
      targetNodeIds,
      dependsOnTaskIds: [],
      strictDependsOnTaskIds: [],
      requiredFacts: [...(decl.requiredFacts || [])],
      producedFacts: [...(decl.producedFacts || [])],
      flowFlags,
      status: 'pending',
      sessionStarted: false,
      completedNodeIds: [],
      failedNodes: [],
      error: null,
    });
  }

  // 4. 动态解析分类间依赖边 & 自动消解目录中不存在上游产出者的 requiredFacts
  const outlineModesPresent = new Set(leaves.map(({ item }) => item.content_mode));
  const factProducersInOutline = new Map();
  for (const [cMode, decl] of categoryMap.entries()) {
    if (!outlineModesPresent.has(cMode)) continue;
    for (const factKey of decl.producedFacts || []) {
      if (!factProducersInOutline.has(factKey)) factProducersInOutline.set(factKey, new Set());
      factProducersInOutline.get(factKey).add(cMode);
    }
  }

  const catTasksByMode = new Map();
  for (const t of categoryTasks) {
    if (!catTasksByMode.has(t.ruleId)) catTasksByMode.set(t.ruleId, []);
    catTasksByMode.get(t.ruleId).push(t);
  }
  for (const taskA of categoryTasks) {
    const declA = categoryMap.get(taskA.ruleId);
    for (const upstreamMode of declA.afterModes || []) {
      for (const upstreamTask of catTasksByMode.get(upstreamMode) || []) {
        if (!taskA.dependsOnTaskIds.includes(upstreamTask.taskId)) {
          taskA.dependsOnTaskIds.push(upstreamTask.taskId);
        }
      }
    }
    for (const downstreamMode of declA.beforeModes || []) {
      for (const downstreamTask of catTasksByMode.get(downstreamMode) || []) {
        if (!downstreamTask.dependsOnTaskIds.includes(taskA.taskId)) {
          downstreamTask.dependsOnTaskIds.push(taskA.taskId);
        }
      }
    }
    // 若当前整棵目录树中根本没有产出某个 requiredFact 的分类节点，自动消解该事实依赖
    taskA.requiredFacts = taskA.requiredFacts.filter((factKey) => {
      const producers = factProducersInOutline.get(factKey);
      return Boolean(producers && producers.size > 0);
    });
  }

  // 拓扑去冗余：若分类任务 T 同时依赖上游分类 A 与 B，且 B 依赖 A 并仅复述 A 已产出的动态事实（无额外新事实产出），
  // 说明 B 属于同源下游二次确认节点（如同时存在分项报价表与开标一览表），移除 T 对 B 的冗余等待以便并行启动。
  const catTaskById = new Map(categoryTasks.map(t => [t.taskId, t]));
  for (const taskT of categoryTasks) {
    if (taskT.dependsOnTaskIds.length < 2) continue;
    const depSet = new Set(taskT.dependsOnTaskIds);
    taskT.dependsOnTaskIds = taskT.dependsOnTaskIds.filter((depIdB) => {
      const taskB = catTaskById.get(depIdB);
      if (!taskB || !taskB.producedFacts.length) return true;
      const redundant = taskB.dependsOnTaskIds.some((depIdA) => {
        if (!depSet.has(depIdA)) return false;
        const taskA = catTaskById.get(depIdA);
        if (!taskA || !taskA.producedFacts.length) return false;
        return taskB.producedFacts.every(fk => taskA.producedFacts.includes(fk));
      });
      return !redundant;
    });
  }

  // 5. 按序解析 6 项内置固定流程任务及其拓扑衔接（零硬编码）
  const baseProjectContext = catalog.buildProjectContext({
    mode,
    targetNodes: categoryTasks.filter(t => t.outputKind === 'section-html').flatMap(t => t.targetNodeIds),
    userRequirement: payload?.requirement || '',
  });
  // 若仅重试后置流程（如上一轮小节 HTML 已全部落盘但转换 Word 失败），补充未转完 Word 的小节进入 flow:word-convert
  if (retryFailed && categoryTasks.filter(t => t.outputKind === 'section-html').length === 0 && mode === 'normal') {
    const htmlLeavesReady = leaves
      .filter(({ item }) => isEffectiveHtmlBodyLeaf(item, activeBusinessChapterSet) && fs.existsSync(path.join(contentBodyDir, `正文/${encodeURIComponent(item.id)}.html`)))
      .map(({ item }) => item.id);
    if (htmlLeavesReady.length > 0 && categoryTasks.length === 0) {
      const wordDecl = fixedFlows.find(f => f.flowId === 'flow:word-convert');
      if (wordDecl) {
        return {
          resumed: false,
          mode,
          tasks: [
            {
              taskId: wordDecl.flowId,
              kind: 'fixed-flow',
              label: wordDecl.label,
              ruleSource: 'builtin',
              ruleId: wordDecl.flowId,
              executorType: wordDecl.executorType,
              outputKind: 'none',
              targetNodeIds: htmlLeavesReady,
              dependsOnTaskIds: [],
              strictDependsOnTaskIds: [],
              requiredFacts: [],
              producedFacts: [],
              status: 'pending',
              completedNodeIds: [],
              failedNodes: [],
              error: null,
            },
          ],
          runtimeFacts,
        };
      }
    }
  }

  const priorFlowTasks = [];
  for (const flowDecl of fixedFlows) {
    if (mode === 'rule-page-only') break;
    const resolved = flowDecl.resolveSchedule({
      projectContext: baseProjectContext,
      categoryTasks,
      priorFlowTasks,
    });
    if (!resolved?.enabled) continue;
    const flowTask = {
      taskId: flowDecl.flowId,
      kind: 'fixed-flow',
      label: flowDecl.label,
      ruleSource: 'builtin',
      ruleId: flowDecl.flowId,
      executorType: flowDecl.executorType,
      outputKind: 'none',
      targetNodeIds: resolved.targetNodeIds || [],
      dependsOnTaskIds: [...new Set(resolved.dependsOnTaskIds || [])],
      strictDependsOnTaskIds: [...new Set(resolved.strictDependsOnTaskIds || [])],
      requiredFacts: [],
      producedFacts: [],
      status: 'pending',
      sessionStarted: false,
      completedNodeIds: [],
      failedNodes: [],
      error: null,
    };
    for (const blockedCatId of resolved.blocksCategoryTaskIds || []) {
      const targetCat = categoryTasks.find(t => t.taskId === blockedCatId);
      if (targetCat) {
        if (!targetCat.dependsOnTaskIds.includes(flowTask.taskId)) {
          targetCat.dependsOnTaskIds.unshift(flowTask.taskId);
        }
        if (!Array.isArray(targetCat.strictDependsOnTaskIds)) {
          targetCat.strictDependsOnTaskIds = [];
        }
        if (!targetCat.strictDependsOnTaskIds.includes(flowTask.taskId)) {
          targetCat.strictDependsOnTaskIds.push(flowTask.taskId);
        }
      }
    }
    priorFlowTasks.push(flowTask);
  }

  const allTasks = [];
  const restoreFlow = priorFlowTasks.find(f => f.taskId === 'flow:restore');
  if (restoreFlow) allTasks.push(restoreFlow);
  allTasks.push(...categoryTasks);
  allTasks.push(...priorFlowTasks.filter(f => f.taskId !== 'flow:restore'));

  return {
    resumed: false,
    mode,
    tasks: allTasks,
    runtimeFacts,
  };
}

// 规划调度器主循环：统一驱动并发上限、waiting_review 非阻塞挂起、暂停恢复、动态事实重回填、失败隔离与原子落盘。
async function runContentSchedule({
  app,
  mode = 'normal',
  payload = {},
  plan: initialPlan,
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
}) {
  const resume = Boolean(payload?.resume);
  const retryFailed = !resume && Boolean(payload?.retryFailedSections || payload?.retry_failed_sections);
  const regenerate = mode === 'normal' && !resume && !retryFailed && Boolean(payload?.regenerate || payload?.developerRestart);
  const contentBodyDir = catalog.getContentBodyDir();
  const wordOutputDir = workspaceStore.getContentWordOutputDir();
  const { outline, leaves } = catalog.read('outline.tree');
  const activeBusinessChapterSet = catalog.has('bid_template.base_docx')
    ? new Set(collectActiveBidTemplateChapterIds(catalog.read('bid_template.fields'), outline))
    : new Set();
  const htmlBodyLeaves = leaves.filter(({ item }) => isEffectiveHtmlBodyLeaf(item, activeBusinessChapterSet));

  const built = buildExecutionPlan({
    mode,
    payload,
    plan: initialPlan,
    catalog,
    workspaceStore,
    orchestratorService,
  });

  const aiConfig = aiService?.getConfig ? aiService.getConfig() : {};
  const maxConcurrentAgents = resolveMaxConcurrentAgents(aiConfig);

  const prevRuntime = regenerate ? {} : (initialPlan?.contentGenerationRuntime || {});
  const directGenerationIds = new Set(prevRuntime.direct_generation_item_ids || []);
  const pendingIdSet = new Set(prevRuntime.pending_item_ids || []);
  const scheduledHtmlIds = [...new Set(built.tasks.filter(t => t.outputKind === 'section-html').flatMap(t => t.targetNodeIds))];
  const isIncremental = mode === 'normal'
    && !regenerate
    && Boolean(prevRuntime.generation_started)
    && scheduledHtmlIds.length > 0
    && scheduledHtmlIds.every(id => pendingIdSet.has(id));

  let storedContentPlans = regenerate ? {} : { ...(initialPlan?.contentGenerationPlans || {}) };
  let sections = regenerate ? {} : { ...(initialPlan?.contentGenerationSections || {}) };
  for (const { item } of htmlBodyLeaves) {
    if (!sections[item.id]) {
      sections[item.id] = {
        id: item.id,
        title: item.title || '未命名章节',
        status: 'idle',
        content: item.content || '',
        updated_at: nowIso(),
      };
    }
  }
  const pendingHtmlIds = [...new Set(
    built.tasks
      .filter(t => t.outputKind === 'section-html' && t.status === 'pending')
      .flatMap(t => t.targetNodeIds),
  )];
  for (const targetId of pendingHtmlIds) {
    if (sections[targetId] && (mode === 'single-section' || sections[targetId].status === 'error')) {
      sections[targetId] = {
        ...sections[targetId],
        status: 'idle',
        error: undefined,
        updated_at: nowIso(),
      };
    }
  }

  let runtime = {
    version: RUNTIME_VERSION,
    generation_started: mode === 'rule-page-only' ? Boolean(prevRuntime.generation_started) : true,
    mode,
    pending_item_ids: [...(prevRuntime.pending_item_ids || [])],
    direct_generation_item_ids: [...directGenerationIds],
    restored_original_source_hash: prevRuntime.restored_original_source_hash || '',
    tasks: built.tasks,
    runtimeFacts: built.runtimeFacts,
    section_words: regenerate ? {} : { ...(prevRuntime.section_words || {}) },
    html_output: {
      workspace_dir: contentBodyDir,
      word_output_dir: wordOutputDir,
      word_sections: regenerate ? [] : [...(prevRuntime.html_output?.word_sections || [])],
    },
    ...(prevRuntime.content_revision ? { content_revision: prevRuntime.content_revision } : {}),
    ...(mode === 'single-section' ? {
      target_item_id: String(payload?.targetItemId || prevRuntime.target_item_id || ''),
      regenerate_requirement: String(payload?.requirement ?? prevRuntime.regenerate_requirement ?? ''),
    } : {}),
    ...(prevRuntime.business_fill ? { business_fill: { ...prevRuntime.business_fill } } : {}),
    ...(prevRuntime.rule_page ? { rule_page: { ...prevRuntime.rule_page } } : {}),
    updated_at: nowIso(),
  };

  // 初始化商务模版填空与规则页码运行时状态（全文重生全量清理；未曾启动会话的待跑商务分类清理对应切片；恢复已有会话或回填重试直接复用已存进度）
  const pendingBizCatTasks = runtime.tasks.filter(
    t => t.kind === 'category' && t.outputKind === 'business-template' && t.status === 'pending',
  );
  const unstartedPendingBizCatTasks = pendingBizCatTasks.filter(t => !t.sessionStarted);
  const hasActiveBizFlowOrCat = runtime.tasks.some(
    t => (t.outputKind === 'business-template' || t.ruleId === 'flow:business-render')
      && (t.status === 'pending' || t.status === 'waiting_review'),
  );
  const pendingRpTasks = runtime.tasks.filter(t => t.ruleId === 'rule-page' && t.status === 'pending');
  const hasUnstartedPendingRpTask = pendingRpTasks.some(t => !t.sessionStarted);

  if (regenerate && pendingBizCatTasks.length > 0 && !built.resumed) {
    workspaceStore.resetBusinessTemplateFill();
    runtime.business_fill = {
      phase: 'filling',
      status: 'running',
      field_count: 0,
      filled_count: 0,
      manual_count: 0,
      unresolved: [],
      error: null,
      updated_at: nowIso(),
    };
  } else if (!regenerate && unstartedPendingBizCatTasks.length > 0) {
    const scopedResetChapterIds = [...new Set(unstartedPendingBizCatTasks.flatMap(t => t.targetNodeIds || []))];
    const scopedOwnerRuleIds = mode === 'single-section'
      ? []
      : [...new Set(unstartedPendingBizCatTasks.map(t => t.ruleId).filter(Boolean))];
    await resetScopedBusinessTemplateFill({
      workspaceStore,
      openXmlHelperService,
      chapterIds: scopedResetChapterIds,
      ownerRuleIds: scopedOwnerRuleIds,
      signal: taskControl?.signal,
    });
    runtime.business_fill = {
      ...(runtime.business_fill || { field_count: 0, filled_count: 0, manual_count: 0, unresolved: [] }),
      phase: 'filling',
      status: 'running',
      error: null,
      updated_at: nowIso(),
    };
  } else if (hasActiveBizFlowOrCat && runtime.business_fill?.phase !== 'completed') {
    runtime.business_fill = {
      ...(runtime.business_fill || { phase: 'filling', field_count: 0, filled_count: 0, manual_count: 0, unresolved: [] }),
      status: 'running',
      error: null,
      updated_at: nowIso(),
    };
  }

  if (hasUnstartedPendingRpTask) {
    workspaceStore.resetRulePageTables();
    runtime.rule_page = initialRulePageState();
  } else if (pendingRpTasks.length > 0 && runtime.rule_page && runtime.rule_page.phase !== 'completed') {
    runtime.rule_page = { ...runtime.rule_page, status: 'running', error: null };
  }

  // 挂载填写完成后用户在界面编辑商务字段的内存同步钩子
  if (taskControl) {
    taskControl.businessFillEditor = {
      getState: () => runtime.business_fill,
      apply(next) {
        runtime = { ...runtime, business_fill: next, updated_at: nowIso() };
        reporter.appendLog(`商务模版字段值已修改并重新回填 Word（已填 ${next.filled_count} 项，无法确定 ${next.unresolved.length} 项）。`);
      },
    };
  }

  // 规则页码独立重编模式（startRulePageCompile）：保留既有正文 runtime.tasks，仅独立执行 cat:rule-page 并写回 runtime.rule_page
  if (mode === 'rule-page-only') {
    const rpTask = built.tasks[0];
    const preservedTasks = Array.isArray(prevRuntime.tasks)
      ? prevRuntime.tasks.map(t => (t.ruleId === 'rule-page' ? { ...t, status: 'running', error: null } : t))
      : [rpTask];
    runtime = {
      ...prevRuntime,
      version: RUNTIME_VERSION,
      generation_started: Boolean(prevRuntime.generation_started),
      mode: prevRuntime.mode || 'normal',
      tasks: preservedTasks,
      rule_page: runtime.rule_page,
      updated_at: nowIso(),
    };
    reporter.setPhase('business-filling', '正在重新编制规则和页码');
    reporter.appendLog('开始编制规则和页码应答表。');
    reporter.checkpoint({ status: 'running' }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
    try {
      const ctx = catalog.buildProjectContext({ mode: 'rule-page-only', targetNodes: rpTask.targetNodeIds });
      await executeAgentTask({
        app,
        task: rpTask,
        projectContext: ctx,
        catalog,
        aiService,
        agentService,
        workspaceStore,
        credentialLibraryService,
        openXmlHelperService,
        orchestratorService,
        resume: false,
        signal: taskControl.signal,
        onActivity: ev => reporter.handleTaskActivity(rpTask.label, ev),
        onRulePageState: (nextRp) => {
          runtime = { ...runtime, rule_page: nextRp, updated_at: nowIso() };
          reporter.checkpoint({ status: 'running' }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
        },
        onLog: msg => reporter.appendLog(msg),
      });
      runtime = {
        ...runtime,
        tasks: Array.isArray(runtime.tasks)
          ? runtime.tasks.map(t => (t.ruleId === 'rule-page' ? { ...t, status: 'success', error: null } : t))
          : runtime.tasks,
        updated_at: nowIso(),
      };
      reporter.appendLog(`规则和页码编制完成：${runtime.rule_page?.table_count || 0} 张表，${runtime.rule_page?.row_count || 0} 行。`);
      reporter.checkpoint({ status: 'success', progress: 100, pause_requested: false }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
      return runtime;
    } catch (err) {
      const errMsg = err?.message || String(err);
      runtime = {
        ...runtime,
        tasks: Array.isArray(runtime.tasks)
          ? runtime.tasks.map(t => (t.ruleId === 'rule-page' ? { ...t, status: 'error', error: errMsg } : t))
          : runtime.tasks,
        rule_page: { ...(runtime.rule_page || initialRulePageState()), status: 'error', error: errMsg, updated_at: nowIso() },
        updated_at: nowIso(),
      };
      reporter.checkpoint({ status: 'error', error: errMsg }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
      throw err;
    }
  }

  const htmlTargetNodeIds = [...new Set(runtime.tasks.filter(t => t.outputKind === 'section-html').flatMap(t => t.targetNodeIds))];
  reporter.contentStats.generation_total = htmlTargetNodeIds.length;
  reporter.contentStats.generated_html_workspace = contentBodyDir;
  reporter.setPhase(resolveCurrentDisplayPhase(runtime.tasks, mode));
  reporter.checkpoint(
    { status: 'running' },
    {
      contentGenerationSections: sections,
      contentGenerationPlans: storedContentPlans,
      contentGenerationRuntime: runtime,
    },
    { contentRuntime: runtime },
  );

  // 定期扫描共享 content-body/正文/ 已落盘的非空 HTML 刷新实时预览可用列表
  const scanTargets = htmlBodyLeaves.map(({ item }) => ({
    id: item.id,
    file: `正文/${encodeURIComponent(item.id)}.html`,
  }));
  const scanReadyHtml = () => {
    const readyIds = scanGeneratedSections(contentBodyDir, scanTargets);
    for (const id of readyIds) {
      if (!reporter.contentStats.preview_ready_section_ids.includes(id)) {
        reporter.markSectionPreviewReady(id);
      }
    }
  };
  scanReadyHtml();
  const scanTimer = setInterval(scanReadyHtml, 8000);

  const scheduleController = new AbortController();
  const pauseWatcher = setInterval(() => {
    if (taskControl?.isPauseRequested?.() && !scheduleController.signal.aborted) {
      scheduleController.abort(createPausedError());
    }
  }, 400);
  const loopSignal = AbortSignal.any([taskControl.signal, scheduleController.signal].filter(Boolean));

  const layoutExporter = initialPlan?.contentGenerationOptions?.layoutCheck === true && mode === 'normal'
    ? createTechnicalPlanExport({
        app,
        technicalPlanStore: workspaceStore,
        templateStore,
        agentService,
        openXmlHelperService,
        credentialLibraryService,
      })
    : null;

  // 并发槽位与调度唤醒机制（waiting_review 挂起时释放槽位不阻塞其他任务）
  let activeAgentSlots = 0;
  const slotWaiters = [];
  let wakeLoop = null;
  const notifyLoop = () => {
    if (wakeLoop) {
      const fn = wakeLoop;
      wakeLoop = null;
      fn();
    }
  };
  const releaseAgentSlot = () => {
    activeAgentSlots = Math.max(0, activeAgentSlots - 1);
    const nextWaiter = slotWaiters.shift();
    if (nextWaiter) {
      activeAgentSlots += 1;
      nextWaiter();
    } else {
      notifyLoop();
    }
  };
  const acquireAgentSlot = () => {
    if (activeAgentSlots < maxConcurrentAgents) {
      activeAgentSlots += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      slotWaiters.push(resolve);
    });
  };

  const inFlightPromises = new Map();
  let balanceHaltedError = null;

  // 处理任意任务产出的动态事实（如 bid_total_amount）并在事实变动时原子重代入刷新已确认的商务模版 Word！
  async function commitProducedFacts(newFacts = {}) {
    const entries = Object.entries(newFacts);
    if (!entries.length) return;
    const prevBidTotal = runtime.runtimeFacts?.bid_total_amount;
    const nextRuntimeFacts = {
      ...runtime.runtimeFacts,
      ...newFacts,
    };
    const nextBidTotal = nextRuntimeFacts.bid_total_amount;

    // 若 bid_total_amount 发生变化且商务模版已完成回填，先重代入绑定字段刷新 bid-template.docx，成功后再推进 runtimeFacts（失败则不推进锁定事实，保证重试不漏同步）
    if (
      nextBidTotal
      && prevBidTotal
      && (prevBidTotal.value !== nextBidTotal.value || prevBidTotal.status !== nextBidTotal.status)
      && workspaceStore.hasBidTemplate?.()
      && runtime.business_fill?.phase === 'completed'
    ) {
      const syncRes = await resubstituteBusinessTemplateFacts({
        workspaceStore,
        credentialLibraryService,
        openXmlHelperService,
        runtimeFacts: nextRuntimeFacts,
        businessFillState: runtime.business_fill,
        signal: loopSignal,
      });
      if (syncRes.synced) {
        runtime = {
          ...runtime,
          business_fill: syncRes.businessFill,
        };
        reporter.appendLog(`投标总报价变更（${prevBidTotal.value} → ${nextBidTotal.value}），已自动同步更新商务模版 ${syncRes.updatedCount} 项报价绑定字段并重回填 Word。`);
      }
    }

    runtime = {
      ...runtime,
      runtimeFacts: nextRuntimeFacts,
      updated_at: nowIso(),
    };
    if (nextBidTotal && (!prevBidTotal || prevBidTotal.value !== nextBidTotal.value)) {
      reporter.appendLog(
        nextBidTotal.status === 'placeholder'
          ? '报价清单按占位模式产出投标总价占位标记。'
          : `已核定投标总报价：${nextBidTotal.value} 元（${nextBidTotal.uppercase || ''}）。`,
      );
    }
  }

  // 启动单个已解锁的 PlannedTask（异步执行并在结束或进入 waiting_review 时唤醒调度循环）。
  function launchTask(task, { fromWaitingReview = false } = {}) {
    const shouldResumeSession = Boolean(built.resumed && task.sessionStarted);
    if (!fromWaitingReview) {
      task.status = 'running';
      task.error = null;
      if (task.executorType === 'agent') {
        activeAgentSlots += 1;
        task.sessionStarted = true;
      }
    } else if (reporter.contentStats.workflow_progress?.phase === 'business-filling') {
      reporter.contentStats.workflow_progress = undefined;
    }
    reporter.setPhase(
      resolveCurrentDisplayPhase(runtime.tasks, mode),
      fromWaitingReview ? undefined : `${task.label}执行中`,
    );
    runtime = { ...runtime, updated_at: nowIso() };
    reporter.checkpoint({ status: 'running' }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });

    const promise = Promise.resolve().then(async () => {
      let holdingSlot = !fromWaitingReview && task.executorType === 'agent';
      try {
        // HTML 后置固定流程自动过滤仅处理上游所属分类已完整成功且已有非空 HTML 的小节（防止半成品草稿流入后置审计或转 Word）
        let effectiveTargetIds = [...task.targetNodeIds];
        if (task.kind === 'fixed-flow' && task.ruleId !== 'flow:restore' && task.ruleId !== 'flow:business-render') {
          const blockedNodeIds = new Set();
          for (const catTask of runtime.tasks) {
            if (catTask.kind !== 'category' || catTask.outputKind !== 'section-html' || catTask.status === 'success') continue;
            for (const id of catTask.targetNodeIds || []) blockedNodeIds.add(id);
          }
          for (const id of task.targetNodeIds) {
            if (sections[id]?.status === 'error') blockedNodeIds.add(id);
          }

          const boqInfo = workspaceStore.getPricedBoqSourceInfo?.();
          const hasUploadedDocxBoq = boqInfo?.sourceKind === 'docx' && fs.existsSync(boqInfo.absoluteSourcePath);
          effectiveTargetIds = effectiveTargetIds.filter((id) => {
            if (blockedNodeIds.has(id)) return false;
            const leaf = htmlBodyLeaves.find(l => l.item.id === id)?.item;
            if (leaf?.content_mode === 'priced-boq' && hasUploadedDocxBoq) return true;
            const p = path.join(contentBodyDir, `正文/${encodeURIComponent(id)}.html`);
            return fs.existsSync(p) && Boolean(fs.readFileSync(p, 'utf8').trim());
          });
          if (!effectiveTargetIds.length) {
            const hasFailedDep = (task.dependsOnTaskIds || []).some((depId) => {
              const dep = runtime.tasks.find(t => t.taskId === depId);
              return dep && dep.status !== 'success';
            });
            if (hasFailedDep) {
              task.status = 'skipped_upstream_error';
              task.completedNodeIds = [];
              task.error = '前置正文生成失败，暂无可处理小节';
              return;
            }
            task.status = 'success';
            task.completedNodeIds = [];
            return;
          }
        }

        const taskProjectContext = catalog.buildProjectContext({
          mode,
          targetNodes: effectiveTargetIds,
          userRequirement: payload?.requirement || runtime.regenerate_requirement || '',
        });

        const handleBusinessFillState = (bf) => {
          const confirmedBy = bf.confirmed_by || runtime.business_fill?.confirmed_by;
          runtime = {
            ...runtime,
            business_fill: confirmedBy ? { confirmed_by: confirmedBy, ...bf } : bf,
            updated_at: nowIso(),
          };
          if (bf.phase === 'reviewing') {
            reporter.appendLog(`商务模版字段值已生成（已填 ${bf.filled_count} 项，无法确定 ${bf.unresolved?.length || 0} 项），等待确认。`);
          } else if (bf.phase === 'completed') {
            reporter.appendLog(`商务模版填写完成：已填 ${bf.filled_count} 项，人工处理 ${bf.manual_count} 项。`);
          }
          reporter.checkpoint({ status: 'running' }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
        };

        const handleRulePageState = (rp) => {
          runtime = { ...runtime, rule_page: rp, updated_at: nowIso() };
          if (rp.phase === 'completed') {
            reporter.appendLog(`规则和页码编制完成：${rp.table_count} 张表，${rp.row_count} 行。`);
          }
          reporter.checkpoint({ status: 'running' }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
        };

        const waitBusinessReview = () => taskControl.waitForBusinessFillReview({
          signal: loopSignal,
          onAutoAnswerAtChange: (autoAnswerAt) => {
            const { auto_answer_at: _prev, ...rest } = runtime.business_fill || {};
            runtime = {
              ...runtime,
              business_fill: { ...rest, ...(autoAnswerAt ? { auto_answer_at: autoAnswerAt } : {}) },
              updated_at: nowIso(),
            };
            reporter.checkpoint({}, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
          },
        }).finally(() => {
          if (runtime.business_fill?.auto_answer_at) {
            const { auto_answer_at: _prev, ...rest } = runtime.business_fill;
            runtime = { ...runtime, business_fill: rest, updated_at: nowIso() };
          }
        });

        let outcome;
        if (fromWaitingReview && task.executorType === 'tool') {
          outcome = await executeDirectToolTask({
            task: { ...task, targetNodeIds: effectiveTargetIds },
            projectContext: taskProjectContext,
            catalog,
            aiService,
            agentService,
            ordinaryAgentService,
            workspaceStore,
            credentialLibraryService,
            openXmlHelperService,
            orchestratorService,
            exporter: layoutExporter,
            contentPlans: storedContentPlans,
            fromWaitingReview: true,
            diagnose,
            signal: loopSignal,
            onActivity: ev => reporter.handleTaskActivity(task.label, ev),
            onBusinessFillState: handleBusinessFillState,
            onRulePageState: handleRulePageState,
            waitForUserReview: async () => {
              const sub = await waitBusinessReview();
              task.status = 'running';
              runtime = { ...runtime, updated_at: nowIso() };
              return sub;
            },
            onLog: msg => reporter.appendLog(msg),
          });
        } else if (fromWaitingReview) {
          outcome = await resumeWaitingReviewTask({
            task,
            projectContext: taskProjectContext,
            catalog,
            workspaceStore,
            credentialLibraryService,
            openXmlHelperService,
            orchestratorService,
            signal: loopSignal,
            onBusinessFillState: handleBusinessFillState,
            waitForUserReview: waitBusinessReview,
            reacquireSlotAfterReview: async () => {
              await acquireAgentSlot();
              holdingSlot = true;
              task.status = 'running';
              runtime = { ...runtime, updated_at: nowIso() };
            },
          });
        } else if (task.executorType === 'tool') {
          if (task.ruleId === 'flow:word-convert') {
            reporter.contentStats.word_conversion_total = effectiveTargetIds.length;
            reporter.contentStats.word_conversion_completed = 0;
            reporter.appendLog(`开始转换单节 Word，共 ${effectiveTargetIds.length} 个小节。`);
          }
          outcome = await executeDirectToolTask({
            task: { ...task, targetNodeIds: effectiveTargetIds },
            projectContext: taskProjectContext,
            catalog,
            aiService,
            agentService,
            ordinaryAgentService,
            workspaceStore,
            credentialLibraryService,
            openXmlHelperService,
            orchestratorService,
            exporter: layoutExporter,
            contentPlans: storedContentPlans,
            completedWordSections: mode === 'single-section'
              ? (runtime.html_output?.word_sections || []).filter(ws => !effectiveTargetIds.includes(ws.section_id))
              : (!regenerate ? (runtime.html_output?.word_sections || []) : []),
            startFromStage: task.ruleId === 'flow:business-render' && runtime.business_fill?.phase === 'rendering'
              ? 'render'
              : null,
            diagnose,
            signal: loopSignal,
            onActivity: ev => reporter.handleTaskActivity(task.label, ev),
            onBusinessFillState: handleBusinessFillState,
            onRulePageState: handleRulePageState,
            onEnterWaitingReview: async () => {
              task.status = 'waiting_review';
              if (runtime.tasks.every(t => t.status !== 'running')) {
                reporter.contentStats.workflow_progress = undefined;
              }
              reporter.setPhase(resolveCurrentDisplayPhase(runtime.tasks, mode));
              runtime = { ...runtime, updated_at: nowIso() };
              reporter.checkpoint({ status: 'running' }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
            },
            waitForUserReview: async () => {
              const sub = await waitBusinessReview();
              task.status = 'running';
              runtime = { ...runtime, updated_at: nowIso() };
              return sub;
            },
            onFlowState: (ruleId, st) => {
              if (ruleId === 'flow:table-cleanup') {
                reporter.contentStats.table_cleanup_total = st.section_ids?.length || 0;
                reporter.contentStats.table_cleanup_completed = st.completed_section_ids?.length || 0;
              } else if (ruleId === 'flow:layout-check') {
                reporter.contentStats.layout_status = st.status;
                reporter.contentStats.layout_total = st.jobs?.length || 0;
                reporter.contentStats.layout_completed = st.completed_section_ids?.length || 0;
              }
              reporter.checkpoint({ status: 'running' }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
            },
            onWordProgress: (convertedList) => {
              const now = nowIso();
              const targetSet = new Set(effectiveTargetIds);
              runtime = {
                ...runtime,
                html_output: {
                  workspace_dir: contentBodyDir,
                  word_output_dir: wordOutputDir,
                  word_sections: [
                    ...(runtime.html_output?.word_sections || []).filter(ws => !targetSet.has(ws.section_id)),
                    ...convertedList,
                  ],
                },
                ...(mode === 'single-section' ? { content_revision: now } : {}),
                pending_item_ids: runtime.pending_item_ids.filter(id => !convertedList.some(ws => ws.section_id === id)),
                updated_at: now,
              };
              for (const ws of convertedList) {
                const htmlFile = path.join(contentBodyDir, `正文/${encodeURIComponent(ws.section_id)}.html`);
                if (fs.existsSync(htmlFile)) {
                  runtime.section_words[ws.section_id] = countHtmlWords(fs.readFileSync(htmlFile, 'utf8'));
                }
                sections[ws.section_id] = {
                  ...(sections[ws.section_id] || { id: ws.section_id, content: '' }),
                  status: 'success',
                  error: undefined,
                  updated_at: nowIso(),
                };
              }
              reporter.contentStats.word_conversion_completed = convertedList.length;
              const latest = convertedList.at(-1);
              if (latest) {
                reporter.appendLog(`Word 已保存：${latest.file}（${convertedList.length}/${effectiveTargetIds.length}）。`);
              }
              reporter.checkpoint(
                { status: 'running' },
                {
                  contentGenerationSections: sections,
                  contentGenerationRuntime: runtime,
                },
                {
                  contentRuntime: runtime,
                  technicalPlanPatch: { contentGenerationSections: sections },
                },
              );
            },
            onLog: msg => reporter.appendLog(msg),
          });
        } else {
          outcome = await executeAgentTask({
            app,
            task: { ...task, targetNodeIds: effectiveTargetIds },
            projectContext: taskProjectContext,
            catalog,
            aiService,
            agentService,
            workspaceStore,
            credentialLibraryService,
            openXmlHelperService,
            orchestratorService,
            resume: shouldResumeSession,
            startFromStage: null,
            storedContentPlans,
            isIncremental,
            signal: loopSignal,
            onActivity: ev => reporter.handleTaskActivity(task.label, ev),
            onSectionProgress: (res) => {
              if (res?.section_id) {
                if (typeof res.words === 'number') {
                  runtime.section_words[res.section_id] = res.words;
                }
                reporter.markSectionPreviewReady(res.section_id, res.completed, res.total);
              }
            },
            onPlansPersisted: (nextPlans) => {
              storedContentPlans = nextPlans;
              reporter.contentStats.planning_total = effectiveTargetIds.length;
              reporter.contentStats.planning_completed = effectiveTargetIds.length;
              reporter.appendLog(`通用正文基础编排完成，共 ${effectiveTargetIds.length} 节。`);
              reporter.checkpoint(
                { status: 'running' },
                {
                  contentGenerationPlans: storedContentPlans,
                  contentGenerationRuntime: runtime,
                },
                { contentRuntime: runtime },
              );
            },
            onOriginalRestored: ({ sourceHash, assignments, unassigned, stats }) => {
              runtime = {
                ...runtime,
                restored_original_source_hash: sourceHash,
                updated_at: nowIso(),
              };
              reporter.contentStats.restoration_total = effectiveTargetIds.length;
              reporter.contentStats.restoration_completed = effectiveTargetIds.length;
              reporter.contentStats.original_restoration = stats;
              reporter.appendLog(`原方案还原完成：已还原 ${assignments.length} 节，未归属区间 ${unassigned.length} 处，还原率 ${stats?.rate?.toFixed(1) ?? '—'}%。`);
            },
            onBusinessFillState: handleBusinessFillState,
            onRulePageState: handleRulePageState,
            onConsistencyState: (cs) => {
              reporter.contentStats.consistency_status = cs.status;
              reporter.contentStats.consistency_extract_completed = cs.extract_completed || 0;
              reporter.contentStats.consistency_extract_total = cs.extract_total || 0;
              reporter.contentStats.consistency_summary = cs.summary || '';
              reporter.contentStats.consistency_remaining_issues = cs.remaining_issues || [];
              if (cs.status === 'completed') {
                reporter.appendLog(cs.remaining_issues?.length
                  ? `一致性审计完成，保留 ${cs.remaining_issues.length} 项遗留提示：${cs.remaining_issues.join('；')}`
                  : '一致性审计与跨节修复完成。');
              }
              reporter.checkpoint({ status: 'running' }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
            },
            onWordAdjustState: (ws) => {
              if (ws?.status === 'completed') {
                reporter.appendLog(`字数微调完成：${ws.initial_words} → ${ws.final_words} 字（改写 ${ws.rewritten_section_ids?.length || 0} 节）。`);
              }
            },
            onEnterWaitingReview: async () => {
              task.status = 'waiting_review';
              if (holdingSlot) {
                holdingSlot = false;
                releaseAgentSlot();
              }
              if (runtime.tasks.every(t => t.status !== 'running')) {
                reporter.contentStats.workflow_progress = undefined;
              }
              reporter.setPhase(resolveCurrentDisplayPhase(runtime.tasks, mode));
              runtime = { ...runtime, updated_at: nowIso() };
              reporter.checkpoint({ status: 'running' }, { contentGenerationRuntime: runtime }, { contentRuntime: runtime });
            },
            waitForUserReview: waitBusinessReview,
            reacquireSlotAfterReview: async () => {
              await acquireAgentSlot();
              holdingSlot = true;
              task.status = 'running';
              runtime = { ...runtime, updated_at: nowIso() };
            },
            onLog: msg => reporter.appendLog(msg),
          });
        }

        if (outcome?.sectionWords) {
          runtime.section_words = { ...runtime.section_words, ...outcome.sectionWords };
        }
        if (outcome?.producedFacts && Object.keys(outcome.producedFacts).length > 0) {
          await commitProducedFacts(outcome.producedFacts);
        }

        task.completedNodeIds = outcome?.completedNodeIds || effectiveTargetIds;
        task.failedNodes = outcome?.failedNodes || [];
        task.status = 'success';
        task.error = null;
        if (task.ruleId === 'flow:word-convert') {
          const convertedSections = (outcome?.wordSections || []).filter(Boolean);
          if (convertedSections.length > 0) {
            const convertedIdSet = new Set(convertedSections.map(ws => ws.section_id));
            runtime = {
              ...runtime,
              html_output: {
                workspace_dir: contentBodyDir,
                word_output_dir: wordOutputDir,
                word_sections: [
                  ...(runtime.html_output?.word_sections || []).filter(ws => !convertedIdSet.has(ws.section_id)),
                  ...convertedSections,
                ],
              },
              pending_item_ids: runtime.pending_item_ids.filter(id => !convertedIdSet.has(id)),
            };
            for (const ws of convertedSections) {
              const htmlFile = path.join(contentBodyDir, `正文/${encodeURIComponent(ws.section_id)}.html`);
              if (fs.existsSync(htmlFile)) {
                runtime.section_words[ws.section_id] = countHtmlWords(fs.readFileSync(htmlFile, 'utf8'));
              }
              sections[ws.section_id] = {
                ...(sections[ws.section_id] || { id: ws.section_id, content: '' }),
                status: 'success',
                error: undefined,
                updated_at: nowIso(),
              };
            }
          }
          const totalWords = Object.values(runtime.section_words).reduce((s, n) => s + (Number(n) || 0), 0);
          reporter.contentStats.generated_html_words = totalWords;
          // 单节重新生成或转完 Word 后执行一次孤儿生成图片回收
          workspaceStore.cleanupOrphanContentBodyImages?.();
        }
      } catch (err) {
        if (isPauseError(err) || taskControl?.isPauseRequested?.()) {
          if (task.status !== 'waiting_review') {
            task.status = 'pending';
            if ((task.outputKind === 'business-template' || task.ruleId === 'flow:business-render') && runtime.business_fill) {
              runtime.business_fill = { ...runtime.business_fill, status: 'paused' };
            }
            if (task.ruleId === 'rule-page' && runtime.rule_page) {
              runtime.rule_page = { ...runtime.rule_page, status: 'paused' };
            }
          }
          return;
        }
        const currentBalanceError = isInsufficientBalanceError(err) ? err : aiService?.getScopeHaltedError?.();
        if (currentBalanceError) {
          if (!balanceHaltedError) {
            balanceHaltedError = currentBalanceError;
            taskControl?.releaseBusinessFillReview?.(balanceHaltedError);
            agentService?.rejectPendingQuestions?.(balanceHaltedError);
            ordinaryAgentService?.rejectPendingQuestions?.(balanceHaltedError);
            notifyLoop();
          }
          if (task.status === 'waiting_review') {
            if (runtime.business_fill) {
              runtime.business_fill = { ...runtime.business_fill, status: 'paused' };
            }
            return;
          }
        }
        const errMsg = (currentBalanceError || err)?.message || String(err);
        task.status = 'error';
        task.error = errMsg;
        if (task.outputKind === 'section-html') {
          task.failedNodes = [];
          for (const nodeId of task.targetNodeIds) {
            const htmlFile = path.join(contentBodyDir, `正文/${encodeURIComponent(nodeId)}.html`);
            const existingHtml = mode !== 'single-section' && fs.existsSync(htmlFile)
              ? fs.readFileSync(htmlFile, 'utf8').trim()
              : '';
            if (existingHtml) {
              runtime.section_words[nodeId] = countHtmlWords(existingHtml);
              sections[nodeId] = {
                ...(sections[nodeId] || { id: nodeId, content: '' }),
                status: 'idle',
                error: undefined,
                updated_at: nowIso(),
              };
            } else {
              task.failedNodes.push({ nodeId, error: errMsg });
              sections[nodeId] = {
                ...(sections[nodeId] || { id: nodeId, content: '' }),
                status: 'error',
                error: errMsg,
                updated_at: nowIso(),
              };
            }
          }
        } else if (task.outputKind === 'business-template' || task.ruleId === 'flow:business-render') {
          runtime.business_fill = {
            ...(runtime.business_fill || { phase: 'filling', field_count: 0, filled_count: 0, manual_count: 0, unresolved: [] }),
            status: 'error',
            error: errMsg,
            updated_at: nowIso(),
          };
        } else if (task.ruleId === 'rule-page') {
          runtime.rule_page = {
            ...(runtime.rule_page || initialRulePageState()),
            status: 'error',
            error: errMsg,
            updated_at: nowIso(),
          };
        }
        reporter.appendLog(`${task.label}执行失败：${errMsg}`);
        reporter.writeDeveloperLog('scheduler.task.error', { task_id: task.taskId, error: errMsg });
      } finally {
        if (holdingSlot) {
          releaseAgentSlot();
        }
        inFlightPromises.delete(task.taskId);
        reporter.setPhase(resolveCurrentDisplayPhase(runtime.tasks, mode));
        runtime = { ...runtime, updated_at: nowIso() };
        if (!taskControl?.signal?.aborted) {
          reporter.checkpoint(
            { status: 'running' },
            {
              contentGenerationSections: sections,
              contentGenerationRuntime: runtime,
            },
            { contentRuntime: runtime },
          );
        }
        notifyLoop();
      }
    });

    inFlightPromises.set(task.taskId, promise);
  }

  try {
    // 首次恢复时，已处于 waiting_review 的任务立即挂入等待队列（不占活跃并发槽位）
    for (const task of runtime.tasks) {
      if (task.status === 'waiting_review' && !inFlightPromises.has(task.taskId)) {
        launchTask(task, { fromWaitingReview: true });
      }
    }

    // 主循环推进直至所有任务进入终态（或收到全局暂停/欠费熔断信号）
    while (true) {
      if (taskControl?.isPauseRequested?.() || scheduleController.signal.aborted) {
        break;
      }
      if (balanceHaltedError || aiService?.getScopeHaltedError?.()) {
        balanceHaltedError = balanceHaltedError || aiService.getScopeHaltedError();
        break;
      }

      const taskById = new Map(runtime.tasks.map(t => [t.taskId, t]));
      let launchedAny = false;

      for (const task of runtime.tasks) {
        if (task.status !== 'pending') continue;
        const depsDone = (task.dependsOnTaskIds || []).every((depId) => {
          const dep = taskById.get(depId);
          return !dep || TERMINAL_STATUSES.has(dep.status);
        });
        if (!depsDone) continue;

        const failedStrictDeps = (task.strictDependsOnTaskIds || [])
          .map(depId => taskById.get(depId))
          .filter(dep => dep && dep.status !== 'success');
        if (failedStrictDeps.length > 0) {
          const depLabels = failedStrictDeps.map(dep => dep.label || dep.taskId).join('、');
          task.status = 'skipped_upstream_error';
          task.error = `前置依赖任务未成功：${depLabels}`;
          if (task.outputKind === 'section-html') {
            for (const nodeId of task.targetNodeIds) {
              task.failedNodes.push({ nodeId, error: task.error });
              sections[nodeId] = {
                ...(sections[nodeId] || { id: nodeId, content: '' }),
                status: 'error',
                error: task.error,
                updated_at: nowIso(),
              };
            }
          } else if (task.ruleId === 'flow:business-render') {
            runtime.business_fill = {
              ...(runtime.business_fill || { phase: 'filling', field_count: 0, filled_count: 0, manual_count: 0, unresolved: [] }),
              status: 'error',
              error: task.error,
              updated_at: nowIso(),
            };
          }
          reporter.appendLog(`${task.label}未启动：前置任务（${depLabels}）执行失败，修复前置任务后可点击重试。`);
          launchedAny = true;
          continue;
        }

        // 检查 requiredFacts 是否均已在 runtimeFacts 中产出；若上游失败未产出，标为 skipped_missing_fact 隔离不启动
        const missingFacts = (task.requiredFacts || []).filter(fk => !runtime.runtimeFacts?.[fk]);
        if (missingFacts.length > 0) {
          task.status = 'skipped_missing_fact';
          task.error = `缺少前置动态事实：${missingFacts.join('、')}`;
          if (task.outputKind === 'business-template') {
            runtime.business_fill = {
              ...(runtime.business_fill || { phase: 'filling', field_count: 0, filled_count: 0, manual_count: 0, unresolved: [] }),
              status: 'skipped_missing_fact',
              error: task.error,
              updated_at: nowIso(),
            };
          }
          reporter.appendLog(`${task.label}未启动：前置任务未能产出必需数据（${missingFacts.join('、')}），修复前置任务后可点击重试。`);
          launchedAny = true;
          continue;
        }

        if (task.executorType === 'agent' && activeAgentSlots >= maxConcurrentAgents) {
          continue;
        }

        launchTask(task);
        launchedAny = true;
      }

      const allTerminal = runtime.tasks.every(t => TERMINAL_STATUSES.has(t.status));
      if (allTerminal && inFlightPromises.size === 0) {
        break;
      }

      if (!launchedAny) {
        if (inFlightPromises.size === 0) {
          // 防死锁保护：若仍有 pending 任务但无在途任务，说明依赖配置异常，将剩余 pending 标为错误退出
          for (const stuck of runtime.tasks.filter(t => t.status === 'pending')) {
            stuck.status = 'error';
            stuck.error = `前置依赖任务未完成：${stuck.dependsOnTaskIds.join('、')}`;
          }
          break;
        }
        await new Promise((resolve) => {
          wakeLoop = resolve;
        });
      }
    }

    // 若触发了全局暂停：等待所有在途回调退出后保存 paused 检查点
    if (taskControl?.isPauseRequested?.() || isPauseError(scheduleController.signal.reason)) {
      await Promise.allSettled([...inFlightPromises.values()]);
      reporter.appendLog('正文生成已暂停，已完成的正文产物、待确认状态与 Agent 会话均已保留，可点击继续。');
      runtime = { ...runtime, updated_at: nowIso() };
      reporter.checkpoint(
        { status: 'paused', pause_requested: false },
        {
          contentGenerationSections: sections,
          contentGenerationPlans: storedContentPlans,
          contentGenerationRuntime: runtime,
        },
        { contentRuntime: runtime },
      );
      return runtime;
    }

    await Promise.allSettled([...inFlightPromises.values()]);

    balanceHaltedError = balanceHaltedError || aiService?.getScopeHaltedError?.();
    if (balanceHaltedError) {
      const balanceMsg = balanceHaltedError.message || 'AI 服务商账户余额不足（HTTP 402），请充值或更换模型后点击继续。';
      reporter.appendLog(`任务因余额不足已停止派发新任务，在途已完成内容均已保存：${balanceMsg}`);
      runtime = { ...runtime, updated_at: nowIso() };
      reporter.checkpoint(
        { status: 'error', error: balanceMsg, pause_requested: false },
        {
          contentGenerationSections: sections,
          contentGenerationPlans: storedContentPlans,
          contentGenerationRuntime: runtime,
        },
        { contentRuntime: runtime },
      );
      const finalErr = new Error(balanceMsg);
      finalErr.code = balanceHaltedError.code || 'AI_BALANCE_INSUFFICIENT';
      finalErr.diagnosed = true;
      throw finalErr;
    }

    // 结算整轮任务终态：规则和页码失败不阻断正文成功（维持既有产品约定），其余任务失败或 skipped_missing_fact 记为 error 供局部重试
    const blockingFailedTasks = runtime.tasks.filter(
      t => (t.status === 'error' || t.status === 'skipped_missing_fact') && t.ruleId !== 'rule-page',
    );
    const requiredSuccessIds = mode === 'normal'
      ? htmlBodyLeaves.map(({ item }) => item.id)
      : htmlTargetNodeIds;
    const hasUnconvertedTarget = mode !== 'rule-page-only' && requiredSuccessIds.some(id => sections[id]?.status !== 'success');

    if (blockingFailedTasks.length > 0 || hasUnconvertedTarget) {
      const errSummary = blockingFailedTasks.map(t => `${t.label}（${t.error || t.status}）`).join('；') || '部分正文小节生成或转换未完成';
      reporter.checkpoint(
        { status: 'error', error: errSummary, pause_requested: false },
        {
          contentGenerationSections: sections,
          contentGenerationPlans: storedContentPlans,
          contentGenerationRuntime: runtime,
        },
        { contentRuntime: runtime },
      );
      const finalErr = new Error(errSummary);
      finalErr.diagnosed = true;
      throw finalErr;
    }

    const finalPhase = runtime.tasks.some(t => t.ruleId === 'flow:word-convert') ? 'word-completed' : 'done';
    reporter.setPhase(finalPhase);
    reporter.appendLog(mode === 'single-section' ? '小节修改完成，Word 已更新。' : '正文生成全部流程已完成。');
    runtime = { ...runtime, updated_at: nowIso() };
    reporter.checkpoint(
      { status: 'success', progress: 100, pause_requested: false },
      {
        contentGenerationSections: sections,
        contentGenerationPlans: storedContentPlans,
        contentGenerationRuntime: runtime,
      },
      { contentRuntime: runtime },
    );
    return runtime;
  } finally {
    clearInterval(scanTimer);
    clearInterval(pauseWatcher);
  }
}

module.exports = {
  RUNTIME_VERSION,
  CONTENT_GENERATION_PAUSED,
  isPauseError,
  resolveMaxConcurrentAgents,
  resolveCurrentDisplayPhase,
  buildExecutionPlan,
  runContentSchedule,
};
