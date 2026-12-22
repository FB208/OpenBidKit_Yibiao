const { createNoopDeveloperLogger } = require('../utils/developerLog.cjs');

const CONTENT_PHASE_LABELS = {
  planning: '正文编排',
  restoring: '原方案还原',
  generating: '正文生成',
  'specialized-generating': '专项内容生成',
  'sections-completed': '小节全部完成',
  'word-converting': '批量转换',
  'word-completed': '转换完成',
  auditing: '全文一致性检查',
  'table-cleaning': '表格清理',
  'layout-checking': '格式自检',
  'business-filling': '商务模版填写',
  done: '已完成',
};

const CONTENT_PROGRESS_PROFILES = {
  html: {
    planning: [0, 12],
    restoring: [12, 18],
    generating: [18, 56],
    'specialized-generating': [56, 70],
    auditing: [70, 80],
    'table-cleaning': [80, 83],
    'layout-checking': [83, 88],
    'sections-completed': [88, 88],
    'word-converting': [88, 99],
    'word-completed': [99, 99],
  },
  'html-single': {
    generating: [0, 75],
    'specialized-generating': [0, 75],
    'word-converting': [75, 99],
    'word-completed': [99, 99],
  },
  full: {
    planning: [0, 12],
    restoring: [12, 18],
    generating: [18, 52],
    'specialized-generating': [52, 66],
    auditing: [66, 90],
    'table-cleaning': [90, 99],
    done: [100, 100],
  },
  correction: {
    auditing: [0, 90],
    'table-cleaning': [90, 99],
    done: [100, 100],
  },
  business: {
    'business-filling': [0, 99],
  },
};

function nowIso() {
  return new Date().toISOString();
}

function clampPercentage(value) {
  return Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
}

function percentageFor(completed, total) {
  const normalizedTotal = Math.max(0, Number(total) || 0);
  if (!normalizedTotal) return 0;
  return clampPercentage((Math.max(0, Number(completed) || 0) / normalizedTotal) * 100);
}

// 合并程序已知的子步骤逐项进度（图片、写作、一致性提取、转 Word 等）。
function recordContentWorkflowProgress(stats, event) {
  const previous = stats.workflow_progress || { steps: {} };
  const round = 0;
  const key = `${stats.phase}/${round}/${event.step}`;
  const old = previous.steps[key] || { items: {} };
  const items = { ...old.items };
  if (event.inventory) {
    const keep = new Set((event.items || []).map(item => item.id));
    for (const id of Object.keys(items)) {
      if (event.inventory.includes(decodeURIComponent(id.split('/')[0])) && !keep.has(id)) delete items[id];
    }
  }
  for (const item of event.items || []) items[item.id] = { status: 'pending', ...items[item.id], ...item };
  const steps = {
    ...previous.steps,
    [key]: {
      ...old,
      items,
      unit: event.unit || old.unit,
      total: event.total ?? (event.inventory ? Object.keys(items).length : old.total),
      done: event.done === true,
      ...(event.cumulative || old.cumulative ? { cumulative: true } : {}),
    },
  };
  if (event.inventory) {
    const applyKey = `${stats.phase}/${round}/image-apply`;
    const applied = { ...steps[applyKey]?.items };
    for (const id of Object.keys(applied)) if (!items[id]) delete applied[id];
    for (const item of event.items || []) if (item.asset_ref) applied[item.id] = { status: 'success' };
    steps[applyKey] = { unit: '张', total: Object.keys(items).length, items: applied };
  }
  const changed = previous.phase !== stats.phase || previous.round !== round || previous.step !== event.step;
  stats.workflow_progress = {
    phase: stats.phase,
    round,
    step: event.step,
    label: event.label,
    started_at: changed ? nowIso() : previous.started_at,
    activity: '',
    steps,
  };
  return changed || event.done || (event.items || []).some(item => ['error', 'needs_repair', 'cancelled'].includes(item.status));
}

// 提取当前阶段工作流进度详情。
function contentWorkflowDetail(stats) {
  const workflow = stats.workflow_progress;
  if (!workflow || workflow.phase !== stats.phase || ['sections-completed', 'done'].includes(stats.phase)) return null;
  const data = workflow.steps[`${workflow.phase}/${workflow.round}/${workflow.step}`];
  if (!data) return null;
  const items = Object.values(data.items || {});
  const completed = items.filter(item => item.status === 'success').length;
  const failed = items.filter(item => ['error', 'needs_repair'].includes(item.status)).length;
  const running = items.filter(item => ['running', 'generating', 'rendering'].includes(item.status)).length;
  const cancelled = items.filter(item => item.status === 'cancelled').length;
  const total = data.cumulative ? completed + failed + running + cancelled : Math.max(data.total || 0, items.length);
  const pending = Math.max(0, total - completed - failed - running - cancelled);
  const detail = workflow.step === 'images'
    ? ['ai', 'html', 'svg'].flatMap((kind) => {
        const group = items.filter(item => item.kind === kind);
        if (!group.length) return [];
        const source = kind === 'ai' ? '' : `，源码已保存 ${group.filter(item => item.source_ready).length}`;
        return `${({ ai: 'AI图片', html: 'HTML图片', svg: 'SVG图片' })[kind]} ${group.filter(item => item.status === 'success').length}/${group.length}${source}`;
      }).join('；')
    : '';
  return {
    step: workflow.step,
    step_label: workflow.label,
    completed,
    total,
    unit: data.unit,
    failed,
    running,
    cancelled,
    pending,
    indeterminate: !data.unit && !data.done,
    started_at: workflow.started_at,
    activity: workflow.activity,
    detail_text: detail,
    done: data.done,
    ...(data.cumulative ? { cumulative: true } : {}),
  };
}

// 将当前正文子阶段计数统一转换为 Renderer 与桌宠消费的进度明细结构。
function buildContentPhaseProgress(contentStats, latestLog = '', progressMode = 'html', status = '') {
  const stats = contentStats || {};
  const phase = stats.phase || 'planning';
  let phaseLabel = CONTENT_PHASE_LABELS[phase] || '正文生成';
  let step = phase;
  let stepLabel = latestLog || phaseLabel;
  let completed = 0;
  let total = 0;
  let phaseProgress = 0;

  if (phase === 'planning') {
    completed = stats.planning_completed;
    total = stats.planning_total;
    phaseProgress = percentageFor(completed, total);
  } else if (phase === 'restoring') {
    completed = stats.restoration_completed;
    total = stats.restoration_total;
    phaseProgress = percentageFor(completed, total);
  } else if (phase === 'generating' || phase === 'specialized-generating' || phase === 'sections-completed') {
    completed = stats.generation_completed;
    total = stats.generation_total;
    phaseProgress = percentageFor(completed, total);
  } else if (phase === 'word-converting' || phase === 'word-completed') {
    completed = stats.word_conversion_completed;
    total = stats.word_conversion_total;
    phaseProgress = percentageFor(completed, total);
  } else if (phase === 'auditing') {
    const auditStatus = stats.consistency_status || 'extracting';
    completed = stats.consistency_extract_completed || 0;
    total = stats.consistency_extract_total || 0;
    phaseProgress = auditStatus === 'completed' ? 100 : auditStatus === 'running' ? 60 : Math.round(percentageFor(completed, total) / 2);
    step = auditStatus === 'extracting' ? 'extracting' : 'agent';
    stepLabel = ({
      extracting: '正在并发核对小节事实',
      running: '主 Agent 跨节比对并统一修复',
      completed: '一致性审计及修复完成',
    })[auditStatus] || stepLabel;
  } else if (phase === 'table-cleaning') {
    completed = stats.table_cleanup_completed;
    total = stats.table_cleanup_total;
    phaseProgress = percentageFor(completed, total);
    step = 'cleaning';
  } else if (phase === 'layout-checking') {
    completed = stats.layout_completed;
    total = stats.layout_total;
    phaseProgress = stats.layout_status === 'completed' ? 100 : stats.layout_status === 'rechecking' ? 90
      : stats.layout_status === 'supplementing' ? 20 + percentageFor(completed, total) * 0.6 : 0;
    step = stats.layout_status || 'checking';
    stepLabel = ({
      checking: '正在导出并检测页栏留白',
      supplementing: '正在并发补写',
      rechecking: '正在重新导出复查',
      completed: '格式自检完成',
    })[step] || stepLabel;
  } else if (phase === 'business-filling') {
    const fillPhase = stats.business_fill?.phase || 'filling';
    phaseProgress = fillPhase === 'completed' ? 100 : fillPhase === 'rendering' ? 90 : fillPhase === 'reviewing' ? 80 : 0;
    step = fillPhase;
    stepLabel = ({
      filling: '正在填写商务模版',
      reviewing: '等待确认商务模版字段值',
      rendering: '正在回填商务模版 Word',
      completed: '商务模版填写完成',
    })[fillPhase] || stepLabel;
  } else if (phase === 'done') {
    completed = 1;
    total = 1;
    phaseProgress = 100;
    step = 'done';
  }

  const workflow = status === 'success' ? null : contentWorkflowDetail(stats);
  if (phase === 'word-completed' && workflow) {
    phaseLabel = workflow.step?.startsWith('rule-page') ? '规则和页码编制' : '商务模版填写';
  }
  if (phase === 'generating' && (progressMode === 'html' || progressMode === 'html-single')) {
    phaseProgress *= 25 / 52;
    const wfStep = workflow?.step;
    const fraction = workflow?.total ? workflow.completed / workflow.total : 0;
    if (wfStep === 'images' && stats.workflow_progress?.steps?.['generating/0/images']) {
      const items = Object.values(stats.workflow_progress.steps['generating/0/images'].items || {});
      const ready = items.reduce((sum, item) => sum + (item.status === 'success' ? 1 : item.source_ready ? 0.3 : 0), 0);
      phaseProgress = ((25 + 22 * (workflow.total ? ready / workflow.total : 1)) / 52) * 100;
    } else if (wfStep === 'image-apply') {
      phaseProgress = ((47 + 2 * fraction) / 52) * 100;
    } else if (wfStep === 'word-check' || wfStep === 'word-adjust') {
      phaseProgress = ((49 + (wfStep === 'word-adjust' ? fraction : 0)) / 52) * 100;
    } else if (wfStep === 'result-check') {
      phaseProgress = ((workflow.done ? 52 : 51) / 52) * 100;
    }
    const images = stats.workflow_progress?.steps?.['generating/0/images'];
    if (images && !(wfStep === 'result-check' && workflow?.done)) {
      const entries = Object.values(images.items || {});
      if (entries.some(item => item.status !== 'success')) {
        const ready = entries.reduce((sum, item) => sum + (item.status === 'success' ? 1 : item.source_ready ? 0.3 : 0), 0);
        phaseProgress = Math.min(phaseProgress, ((25 + (22 * ready) / Math.max(1, entries.length)) / 52) * 100);
      }
    }
    if (stats.generation_completed < stats.generation_total) {
      phaseProgress = Math.min(phaseProgress, (percentageFor(stats.generation_completed, stats.generation_total) * 25) / 52);
    }
  }

  const activity = workflow
    ? {
        ...workflow,
        ...(workflow.unit ? {} : { completed, total, ...(phase === 'word-converting' ? { unit: '节', indeterminate: false } : {}) }),
      }
    : {};

  return {
    mode: progressMode,
    phase,
    phase_label: phaseLabel,
    phase_progress: phaseProgress,
    completed: Math.max(0, Number(completed) || 0),
    total: Math.max(0, Number(total) || 0),
    step,
    step_label: stepLabel,
    ...activity,
  };
}

// 计算单调递增的正文生成总体百分比进度。
function buildContentOverallProgress(progressMode, detail, status) {
  if (status === 'success' || detail.phase === 'done') return 100;
  const profile = CONTENT_PROGRESS_PROFILES[progressMode] || CONTENT_PROGRESS_PROFILES.html;
  const range = profile[detail.phase];
  if (!range) return 0;
  const [start, end] = range;
  return Math.min(99, Math.round(start + ((end - start) * detail.phase_progress) / 100));
}

// 创建正文多路并发任务的 250ms 节流进度、统计与诊断日志汇报器。
function createProgressReporter({
  aiService,
  progressMode = 'html',
  initialProgress = 0,
  initialLogs = [],
  initialStats = {},
  wordControl = { minimumWords: 0, maximumWords: 0, sectionWords: 0 },
  aiLeafIds = [],
  getRuntime,
  updateManagedTask,
  checkpointManagedTask,
  developerMeta = {},
}) {
  let logs = [...initialLogs];
  let lastProgress = Math.max(0, Number(initialProgress) || 0);
  let timer = null;

  const contentStats = {
    phase: initialStats.phase || 'planning',
    planning_total: initialStats.planning_total || 0,
    planning_completed: initialStats.planning_completed || 0,
    restoration_total: initialStats.restoration_total || 0,
    restoration_completed: initialStats.restoration_completed || 0,
    ...(initialStats.original_restoration ? { original_restoration: { ...initialStats.original_restoration } } : {}),
    generation_total: initialStats.generation_total || 0,
    generation_completed: initialStats.generation_completed || 0,
    preview_ready_section_ids: Array.isArray(initialStats.preview_ready_section_ids) ? [...initialStats.preview_ready_section_ids] : [],
    generated_html_words: initialStats.generated_html_words || 0,
    generated_html_workspace: initialStats.generated_html_workspace || '',
    word_conversion_total: initialStats.word_conversion_total || 0,
    word_conversion_completed: initialStats.word_conversion_completed || 0,
    workflow_progress: initialStats.workflow_progress ? structuredClone(initialStats.workflow_progress) : undefined,
    minimum_words: wordControl.minimumWords || 0,
    maximum_words: wordControl.maximumWords || 0,
    section_words: wordControl.sectionWords || 0,
    current_words: initialStats.current_words || 0,
    consistency_status: initialStats.consistency_status || '',
    consistency_extract_completed: initialStats.consistency_extract_completed || 0,
    consistency_extract_total: initialStats.consistency_extract_total || 0,
    consistency_summary: initialStats.consistency_summary || '',
    consistency_remaining_issues: initialStats.consistency_remaining_issues || [],
    table_cleanup_total: initialStats.table_cleanup_total || 0,
    table_cleanup_completed: initialStats.table_cleanup_completed || 0,
    layout_status: initialStats.layout_status,
    layout_total: initialStats.layout_total || 0,
    layout_completed: initialStats.layout_completed || 0,
    ...(initialStats.developer_stage_gate ? { developer_stage_gate: initialStats.developer_stage_gate } : {}),
    ...(initialStats.business_fill ? { business_fill: { ...initialStats.business_fill } } : {}),
    ...(initialStats.rule_page ? { rule_page: { ...initialStats.rule_page } } : {}),
  };

  for (const step of Object.values(contentStats.workflow_progress?.steps || {})) {
    for (const item of Object.values(step.items || {})) {
      if (['running', 'generating', 'rendering'].includes(item.status)) item.status = 'pending';
    }
  }
  if (contentStats.workflow_progress) contentStats.workflow_progress.started_at = nowIso();

  let developerLogger = createNoopDeveloperLogger();
  try {
    developerLogger = aiService?.createTechnicalPlanDeveloperLogger?.({
      name: 'content-generation',
      meta: developerMeta,
    }) || createNoopDeveloperLogger();
  } catch {
    developerLogger = createNoopDeveloperLogger();
  }

  // 生成当前完整 stats 快照。
  function statsSnapshot() {
    const runtime = getRuntime?.() || {};
    const secWords = runtime.section_words || {};
    contentStats.current_words = aiLeafIds.reduce((sum, id) => sum + (Number(secWords[id]) || 0), 0);
    contentStats.minimum_words = wordControl.minimumWords || 0;
    contentStats.maximum_words = wordControl.maximumWords || 0;
    contentStats.section_words = wordControl.sectionWords || 0;
    if (runtime.business_fill) contentStats.business_fill = { ...runtime.business_fill };
    if (runtime.rule_page) contentStats.rule_page = { ...runtime.rule_page };
    return {
      content: { ...contentStats },
    };
  }

  // 组装带进度明细的任务补丁。
  function buildTaskPatch(partial = {}) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const nextLogs = partial.logs || logs;
    const latestLog = nextLogs.at(-1) || '';
    const stats = partial.stats || statsSnapshot();
    const detail = buildContentPhaseProgress(stats.content, latestLog, progressMode, partial.status);
    const computed = buildContentOverallProgress(progressMode, detail, partial.status);
    lastProgress = partial.status === 'success' ? 100 : Math.max(lastProgress, computed);
    return {
      ...partial,
      logs: nextLogs,
      progress: lastProgress,
      progress_detail: detail,
      stats: {
        ...stats,
        content: {
          ...stats.content,
          ...((progressMode === 'html' || progressMode === 'html-single') ? { output_progress: detail } : {}),
        },
      },
    };
  }

  // 立即推送内存进度到前端（不重载完整工作区）。
  function flushMemoryUpdate(partial = {}, eventPatch) {
    const runtime = getRuntime?.();
    return updateManagedTask(
      buildTaskPatch({ status: 'running', ...partial }),
      runtime ? { contentGenerationRuntime: runtime } : {},
      eventPatch,
      { skipWorkspaceReload: true },
    );
  }

  return {
    contentStats,

    // 读取当前日志副本。
    getLogs() {
      return [...logs];
    },

    // 追加一条或多条日志。
    appendLog(...messages) {
      for (const msg of messages) {
        if (msg && String(msg).trim()) logs = [...logs, String(msg).trim()];
      }
      return logs;
    },

    // 写入开发者调试日志。
    writeDeveloperLog(event, payload = {}) {
      if (!developerLogger.enabled) return;
      try {
        developerLogger.write(event, payload);
      } catch {}
    },

    // 切换当前展示主阶段。
    setPhase(phase, stepLabel) {
      contentStats.phase = phase;
      if (stepLabel) {
        recordContentWorkflowProgress(contentStats, {
          step: phase,
          label: stepLabel,
        });
      }
    },

    // 标记某个小节 HTML 已落盘，允许前端立即点击实时预览。
    markSectionPreviewReady(sectionId, completedCount, totalCount) {
      if (sectionId && !contentStats.preview_ready_section_ids.includes(sectionId)) {
        contentStats.preview_ready_section_ids = [...contentStats.preview_ready_section_ids, sectionId];
      }
      if (typeof completedCount === 'number') {
        contentStats.generation_completed = Math.max(contentStats.generation_completed, completedCount);
      }
      if (typeof totalCount === 'number' && totalCount > contentStats.generation_total) {
        contentStats.generation_total = totalCount;
      }
      if (!timer) {
        timer = setTimeout(() => flushMemoryUpdate(), 250);
      }
    },

    // 处理各并发执行器传回的 onActivity 事件（250ms 节流推送）。
    handleTaskActivity(taskLabel, event = {}) {
      if (event.progress) {
        const immediate = recordContentWorkflowProgress(contentStats, event.progress);
        if (immediate) flushMemoryUpdate();
        else if (!timer) timer = setTimeout(() => flushMemoryUpdate(), 250);
        return;
      }
      if (event.visible === false || !event.message) return;
      const prefixed = taskLabel ? `${taskLabel}：${event.message}` : event.message;
      if (!contentStats.workflow_progress || contentStats.workflow_progress.phase !== contentStats.phase) {
        recordContentWorkflowProgress(contentStats, {
          step: 'agent',
          label: CONTENT_PHASE_LABELS[contentStats.phase] || '正文生成',
        });
      }
      contentStats.workflow_progress = {
        ...contentStats.workflow_progress,
        activity: prefixed,
      };
      if (!timer) {
        timer = setTimeout(() => flushMemoryUpdate(), 250);
      }
    },

    // 持久化提交检查点并同步广播事件。
    checkpoint(taskPartial = {}, workspacePartial = {}, eventPatch = {}) {
      return checkpointManagedTask(buildTaskPatch(taskPartial), workspacePartial, eventPatch);
    },

    statsSnapshot,

    // 清理节流定时器。
    dispose() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

module.exports = {
  CONTENT_PHASE_LABELS,
  CONTENT_PROGRESS_PROFILES,
  recordContentWorkflowProgress,
  buildContentPhaseProgress,
  buildContentOverallProgress,
  createProgressReporter,
};
