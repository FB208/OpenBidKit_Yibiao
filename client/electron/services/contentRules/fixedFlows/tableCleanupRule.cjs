const FLOW_ID = 'flow:table-cleanup';

// 固定流程声明：去表格（仅作用于 joinTableCleanup === true 的通用 AI 正文，工程附表与已标价清单豁免）。
const declaration = {
  flowId: FLOW_ID,
  label: '去表格',
  ruleSource: 'builtin',
  executorType: 'tool',
  resolveSchedule({ projectContext, categoryTasks, priorFlowTasks }) {
    const cleanupCats = categoryTasks.filter(task => task.flowFlags?.joinTableCleanup === true);
    const enabled = projectContext.mode === 'normal'
      && projectContext.tableRequirement === 'none'
      && cleanupCats.length > 0;
    const auditFlow = priorFlowTasks.find(flow => flow.taskId === 'flow:audit');
    return {
      enabled,
      targetNodeIds: enabled ? [...new Set(cleanupCats.flatMap(task => task.targetNodeIds))] : [],
      dependsOnTaskIds: enabled
        ? (auditFlow ? [auditFlow.taskId] : cleanupCats.map(task => task.taskId))
        : [],
    };
  },
};

// 返回去表格执行规则（由工具执行器无会话直调）。
function getExecutionRules() {
  return {
    ruleId: FLOW_ID,
    executorType: 'tool',
    requiredMaterials: ['runtime.section_artifacts', 'specs.restricted_html'],
    requiredTools: ['body-digest-and-prose-converter'],
    stages: [{
      stage: 'execute',
      label: '转换通用正文数据表格为段落或列表',
      directToolId: 'body-digest-and-prose-converter',
      toolOptions: { action: 'remove-section-tables' },
      validationConfig: {
        enabled: true,
        hardRuleKeys: ['table_cleanup_contract'],
        agentReviewKeys: [],
        maxRepairRounds: 0,
      },
    }],
  };
}

// 返回去表格硬契约验收规则。
function getValidationRules(req) {
  const hardRules = {};
  if (req.hardRuleKeys.includes('table_cleanup_contract')) {
    hardRules.artifactContract = {
      requireSectionHtml: true,
      protectBaselineImages: true,
      checkProseNoResidualTables: true,
    };
  }
  return { hardRules, agentReviews: [] };
}

module.exports = {
  FLOW_ID,
  declaration,
  getExecutionRules,
  getValidationRules,
};
