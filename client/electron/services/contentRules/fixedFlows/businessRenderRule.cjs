const FLOW_ID = 'flow:business-render';

// 固定流程声明：商务确认与回填（汇合全部 outputKind=business-template 的分类任务，归一跨章同名公共字段，按需弹窗确认后一次性回填 Word）。
const declaration = {
  flowId: FLOW_ID,
  label: '商务确认与回填',
  ruleSource: 'builtin',
  executorType: 'tool',
  resolveSchedule({ projectContext, categoryTasks }) {
    const businessCats = categoryTasks.filter(task => task.outputKind === 'business-template');
    if (projectContext.mode === 'rule-page-only' || businessCats.length === 0) {
      return { enabled: false, targetNodeIds: [], dependsOnTaskIds: [] };
    }
    const depIds = businessCats.map(task => task.taskId);
    return {
      enabled: true,
      targetNodeIds: [...new Set(businessCats.flatMap(task => task.targetNodeIds))],
      dependsOnTaskIds: depIds,
      strictDependsOnTaskIds: depIds,
    };
  },
};

// 返回商务确认与回填执行规则（全文/增量/重试模式下触发单次 waiting_review 确认，单节修改模式下免弹窗直接同步公共字段并回填 Word）。
function getExecutionRules(projectContext = {}) {
  const isSingleSection = projectContext.mode === 'single-section';
  const preferredNodeIds = isSingleSection
    ? (projectContext.targetNodes || []).map(node => node.id).filter(Boolean)
    : [];

  return {
    ruleId: FLOW_ID,
    executorType: 'tool',
    requiredMaterials: [
      'outline.tree',
      'bid_template.base_docx',
      'runtime.facts',
    ],
    requiredTools: ['openxml-business-template-tool'],
    stages: [
      {
        stage: 'review',
        label: isSingleSection ? '同步跨章公共字段' : '汇总商务字段并等待确认',
        directToolId: 'openxml-business-template-tool',
        toolOptions: {
          action: 'prepare-business-review',
          skipReview: isSingleSection,
          ...(preferredNodeIds.length ? { preferredNodeIds } : {}),
        },
        ...(isSingleSection
          ? {}
          : {
              pauseForUserReview: true,
              afterUserReviewTool: {
                toolId: 'openxml-business-template-tool',
                options: { action: 'apply-user-review' },
              },
            }),
        validationConfig: {
          enabled: false,
          hardRuleKeys: [],
          agentReviewKeys: [],
          maxRepairRounds: 0,
        },
      },
      {
        stage: 'render',
        label: '回填商务模版 Word',
        directToolId: 'openxml-business-template-tool',
        toolOptions: { action: 'render-business-template', target: 'business-fill' },
        validationConfig: {
          enabled: false,
          hardRuleKeys: [],
          agentReviewKeys: [],
          maxRepairRounds: 0,
        },
      },
    ],
  };
}

// 返回商务确认与回填验收规则。
function getValidationRules() {
  return { hardRules: {}, agentReviews: [] };
}

module.exports = {
  FLOW_ID,
  declaration,
  getExecutionRules,
  getValidationRules,
};
