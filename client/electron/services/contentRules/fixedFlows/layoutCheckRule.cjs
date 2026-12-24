const FLOW_ID = 'flow:layout-check';

// 固定流程声明：格式自检（跳过结构化小节，等待前序 HTML 流程 + 商务填空确认回填 + 规则和页码全部完成）。
const declaration = {
  flowId: FLOW_ID,
  label: '格式自检',
  ruleSource: 'builtin',
  executorType: 'tool',
  resolveSchedule({ projectContext, categoryTasks, priorFlowTasks }) {
    const layoutCats = categoryTasks.filter(task => task.flowFlags?.joinLayoutCheck === true);
    const enabled = projectContext.mode === 'normal'
      && projectContext.layoutCheck === true
      && layoutCats.length > 0;
    if (!enabled) {
      return { enabled: false, targetNodeIds: [], dependsOnTaskIds: [] };
    }

    const lastHtmlFlow = [...priorFlowTasks]
      .reverse()
      .find(flow => ['flow:table-cleanup', 'flow:audit'].includes(flow.taskId));
    const deps = new Set(lastHtmlFlow ? [lastHtmlFlow.taskId] : layoutCats.map(task => task.taskId));
    const businessRenderFlow = priorFlowTasks.find(flow => flow.taskId === 'flow:business-render');
    if (businessRenderFlow) {
      deps.add(businessRenderFlow.taskId);
    }
    for (const catTask of categoryTasks) {
      if (catTask.taskId === 'cat:rule-page') {
        deps.add(catTask.taskId);
      }
    }

    return {
      enabled: true,
      targetNodeIds: [...new Set(layoutCats.flatMap(task => task.targetNodeIds))],
      dependsOnTaskIds: [...deps],
    };
  },
};

// 返回格式自检执行规则（由工具执行器无会话直调）。
function getExecutionRules() {
  return {
    ruleId: FLOW_ID,
    executorType: 'tool',
    requiredMaterials: [
      'project.settings',
      'outline.tree',
      'facts.global',
      'runtime.section_artifacts',
      'runtime.business_outputs',
    ],
    requiredTools: ['word-layout-gap-measurer'],
    stages: [{
      stage: 'execute',
      label: '整本排版留白测量与过渡段补写',
      directToolId: 'word-layout-gap-measurer',
      toolOptions: {},
      validationConfig: {
        enabled: true,
        hardRuleKeys: ['layout_check_contract'],
        agentReviewKeys: [],
        maxRepairRounds: 0,
      },
    }],
  };
}

// 返回格式自检硬契约验收规则。
function getValidationRules(req) {
  const hardRules = {};
  if (req.hardRuleKeys.includes('layout_check_contract')) {
    hardRules.artifactContract = {
      requireSectionHtml: true,
      protectBaselineImages: true,
      checkLayoutInsertionRange: true,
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
