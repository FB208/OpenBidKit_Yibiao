const {
  UNCLASSIFIED_CONTENT_MODE,
  collectOutlineIds,
  collectOutlineLeaves,
  ruleBasisFields,
} = require('./technicalPlanOutline.cjs');
const { OUTLINE_AGENT_TASK_KEY } = require('./outlineGenerationAgentV2Config.cjs');
const { LEAF_CATEGORY_RULE } = require('./outlineFormatExtraction.cjs');
const {
  OUTLINE_OUTPUT_FILE,
  OUTLINE_ADJUSTMENT_JSON_SCHEMA,
  validateOutlineOutput,
  formatProgressTitle,
} = require('./outlineGenerationTaskV2.cjs');

// 只保留 Agent 目录结构字段，正文等业务字段不进入 Agent 工作区。
function buildAgentOutlineInput(outlineData) {
  const strip = (items) => (items || []).map((item) => {
    const hasChildren = Array.isArray(item?.children) && item.children.length;
    return {
      id: item.id,
      number: item.number,
      title: String(item?.title || '').trim(),
      description: String(item?.description || '').trim() || String(item?.title || '').trim(),
      ...(hasChildren
        ? { children: strip(item.children) }
        : {
          content_mode: item?.content_mode,
          ...ruleBasisFields(item),
        }),
    };
  });
  return { outline: strip(outlineData?.outline || []) };
}

function createOutlineAdjustmentPrompt(requirement) {
  return `用户已经在最终目录基础上提出新的调整要求。程序已把当前最新的完整目录覆盖写入 ${OUTLINE_OUTPUT_FILE}（用户可能在主界面手动修改过目录，请以该文件为准，不要沿用你记忆中的旧目录）。

用户的调整要求：
${requirement}

请按以下要求完成目录调整：
1. 以当前文件为准，先定位用户要求涉及的节点或事实项，并读取必要上下文。优先使用 edit 局部修改；涉及多个节点或条目的统一调整时，可使用 bash 配合 node、jq 处理。
2. 修改后仍须保持完整根结构 {"outline":[一级目录节点]}：已有节点 id 原样保留，新节点 id 填 null，由程序分配唯一 ID；数组顺序决定排序，number 是程序计算的显示编号，不得填入 id。
3. ${LEAF_CATEGORY_RULE}
4. 目录最多六级，新增的目录尽量避免只有一个子节点的冗余层级；title 只写纯标题，不包含章节编号或 Markdown 标记。标准结构示例：{"outline":[{"id":"已有父节点ID","title":"章节标题","description":"章节说明","children":[{"id":null,"title":"新增小节标题","description":"小节说明","content_mode":"ai-generate"},{"id":"已有规则表ID","title":"评分索引表","description":"评分页码索引","content_mode":"rule-page","rule_basis":"both"}]}]}（父节点只含 children 不含 content_mode，叶子节点必填正式 content_mode 且不含 children；rule-page 叶子的 rule_basis 只能取 "technical"、"business" 或 "both"）。
5. 如果用户要求含糊或存在多种理解，选择最符合投标文件专业惯例的做法直接执行，不要调用 ask-user 反复确认；只有当要求明显违反上述结构规则且无法合理变通时，才在最终回复中说明未执行的部分及原因。
6. 将调整结果保存到 ${OUTLINE_OUTPUT_FILE}，保存后保持完整文件结构和未涉及内容。程序已为该文件预置 Schema，写入后调用 json-validation，只传 {"file_path":"${OUTLINE_OUTPUT_FILE}"}；校验失败后必须先修改文件，再重新校验。
7. 全部完成后，用简体中文输出一段简短的最终总结（不超过 200 字，不使用 Markdown 标题），说明本次实际做了哪些目录调整；如有未能执行的要求，一并说明原因。该总结会直接展示给用户。`;
}

// 复用目录生成的持久 Agent 会话，按用户要求调整已生成的目录。
async function runOutlineAdjustmentTask({ agentService, workspaceStore, updateTask, checkpointTask, taskControl, payload }) {
  const requirement = String(payload?.requirement || '').trim();
  if (!requirement) {
    throw new Error('调整要求不能为空');
  }
  const storedPlan = workspaceStore.loadTechnicalPlan() || {};
  if (!storedPlan.outlineData?.outline?.length) {
    throw new Error('当前没有可调整的目录，请先完成目录生成');
  }
  if (!agentService.hasPersistentTaskSession(OUTLINE_AGENT_TASK_KEY)) {
    throw new Error('目录生成的 Agent 工作空间不存在，请重新生成目录后再使用 AI 调整');
  }

  let logs = ['开始 AI 调整目录'];
  let currentProgress = 10;
  let task = checkpointTask({ status: 'running', progress: currentProgress, logs }).task;

  function publish(message, progress) {
    const text = String(message || '').trim();
    if (text && text !== logs[logs.length - 1]) logs = [...logs, text];
    currentProgress = Math.max(currentProgress, progress || currentProgress);
    task = updateTask({ status: 'running', progress: currentProgress, logs });
  }

  function publishAgentActivity(event = {}) {
    const title = formatProgressTitle(event.message);
    if (!title || event.visible === false) return;
    publish(title, Math.max(currentProgress, 20));
  }

  // 持久任务的 run_id 与当前业务任务对齐后才能 resume 同一 Session。
  agentService.updatePersistentTask(OUTLINE_AGENT_TASK_KEY, {
    run_id: task.task_id,
    status: 'running',
    phase: 'outline-adjustment',
    agent_connection: 'running',
    error: null,
  });

  const existingOutlineIds = collectOutlineIds(storedPlan.outlineData.outline);
  const existingUnclassifiedIds = new Set(
    collectOutlineLeaves(storedPlan.outlineData.outline)
      .filter(({ item }) => item.content_mode === UNCLASSIFIED_CONTENT_MODE)
      .map(({ item }) => item.id),
  );

  const agentResult = await agentService.runTask({
    task_id: task.task_id,
    title: '技术方案目录 AI 调整',
    prompt: createOutlineAdjustmentPrompt(requirement),
    output_file: OUTLINE_OUTPUT_FILE,
    files: [{
      path: OUTLINE_OUTPUT_FILE,
      content: JSON.stringify(buildAgentOutlineInput(storedPlan.outlineData), null, 2),
    }],
    signal: taskControl.signal,
    persistent_task: {
      task_key: OUTLINE_AGENT_TASK_KEY,
      mode: 'resume',
    },
    initial_stage: 'outline-adjustment',
    json_validation_schemas: { [OUTLINE_OUTPUT_FILE]: OUTLINE_ADJUSTMENT_JSON_SCHEMA },
    max_retries: 0,
    onActivity: publishAgentActivity,
    validateOutput(candidate) {
      return validateOutlineOutput(candidate.output_content, existingOutlineIds, {
        allowUnclassifiedIds: existingUnclassifiedIds,
      });
    },
    async continueTask(_candidate, meta) {
      await meta.writeFiles([{ path: OUTLINE_OUTPUT_FILE, content: JSON.stringify(meta.validation_result, null, 2) }]);
      return { complete: true };
    },
  });

  const summary = String(agentResult.assistant_text || '').trim() || '目录已按要求调整完成。';

  // 目录调整属于目录变更，saveOutline(replace) 会按既有规则清空旧正文与生成缓存。
  const saved = workspaceStore.saveOutline({
    outlineData: {
      ...agentResult.validation_result,
      project_name: storedPlan.outlineData.project_name,
      project_overview: storedPlan.outlineData.project_overview,
    },
    reason: 'replace',
  });

  logs = [...logs, '目录 AI 调整完成'];
  checkpointTask({
    status: 'success',
    progress: 100,
    error: undefined,
    logs,
    stats: {
      ...(task.stats || {}),
      adjustment: { requirement, summary },
    },
  }, {}, {
    outlineData: saved.outlineData,
    technicalPlanPatch: {
      outlineData: saved.outlineData,
      contentGenerationTask: undefined,
      contentGenerationSections: {},
      contentGenerationPlans: {},
      contentGenerationRuntime: undefined,
    },
  });
  agentService.updatePersistentTask(OUTLINE_AGENT_TASK_KEY, {
    status: 'success',
    phase: 'completed',
    agent_connection: 'idle',
    error: null,
    completed_at: new Date().toISOString(),
  });
}

module.exports = { createOutlineAdjustmentPrompt, runOutlineAdjustmentTask };
