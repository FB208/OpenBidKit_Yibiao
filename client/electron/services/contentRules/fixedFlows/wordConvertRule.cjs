const FLOW_ID = 'flow:word-convert';

// 固定流程声明：逐节转 Word（仅衔接最后一个已启用的 HTML 后置流程，未开格式自检时不等待商务确认或规则页码）。
const declaration = {
  flowId: FLOW_ID,
  label: '逐节转 Word',
  ruleSource: 'builtin',
  executorType: 'tool',
  resolveSchedule({ projectContext, categoryTasks, priorFlowTasks }) {
    const htmlCats = categoryTasks.filter(task => task.outputKind === 'section-html');
    const enabled = projectContext.mode !== 'rule-page-only' && htmlCats.length > 0;
    if (!enabled) {
      return { enabled: false, targetNodeIds: [], dependsOnTaskIds: [] };
    }

    const lastHtmlPostFlow = [...priorFlowTasks]
      .reverse()
      .find(flow => ['flow:layout-check', 'flow:table-cleanup', 'flow:audit'].includes(flow.taskId));
    const dependsOnTaskIds = lastHtmlPostFlow
      ? [lastHtmlPostFlow.taskId]
      : htmlCats.map(task => task.taskId);

    return {
      enabled: true,
      targetNodeIds: [...new Set(htmlCats.flatMap(task => task.targetNodeIds))],
      dependsOnTaskIds,
    };
  },
};

// 返回逐节转 Word 执行规则（由工具执行器无会话直调）。
function getExecutionRules() {
  return {
    ruleId: FLOW_ID,
    executorType: 'tool',
    requiredMaterials: ['project.settings', 'uploads.priced_boq', 'runtime.section_artifacts'],
    requiredTools: ['openxml-html-docx-converter'],
    stages: [{
      stage: 'execute',
      label: '受限 HTML 逐节转换为正式 Word',
      directToolId: 'openxml-html-docx-converter',
      toolOptions: {},
      validationConfig: {
        enabled: true,
        hardRuleKeys: ['word_convert_contract'],
        agentReviewKeys: [],
        maxRepairRounds: 0,
      },
    }],
  };
}

// 返回逐节转 Word 硬契约验收规则。
function getValidationRules(req) {
  const hardRules = {};
  if (req.hardRuleKeys.includes('word_convert_contract')) {
    hardRules.artifactContract = {
      requireSectionDocx: true,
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
