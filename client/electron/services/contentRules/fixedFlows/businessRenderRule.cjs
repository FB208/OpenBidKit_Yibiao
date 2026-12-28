const FLOW_ID = 'flow:business-render';

// 固定流程声明：商务确认与回填（汇合全部 business-template 与 rule-table 分类任务的章节 JSON，一次性组装底稿、归一公共字段、弹窗确认并回填 Word）。
const declaration = {
  flowId: FLOW_ID,
  label: '商务确认与回填',
  ruleSource: 'builtin',
  executorType: 'tool',
  resolveSchedule({ projectContext, categoryTasks }) {
    const businessCats = categoryTasks.filter(task => task.outputKind === 'business-template');
    const rulePageCats = categoryTasks.filter(task => task.outputKind === 'rule-table');
    const allTemplateCats = [...businessCats, ...rulePageCats];
    if (projectContext.mode === 'rule-page-only' || allTemplateCats.length === 0) {
      return { enabled: false, targetNodeIds: [], dependsOnTaskIds: [] };
    }
    const depIds = allTemplateCats.map(task => task.taskId);
    // 严格依赖仅包含商务填写任务：保持“规则和页码失败不阻断商务与正文主流程完成”的产品约定。
    const strictDepIds = businessCats.map(task => task.taskId);
    return {
      enabled: true,
      targetNodeIds: [...new Set(allTemplateCats.flatMap(task => task.targetNodeIds))],
      dependsOnTaskIds: depIds,
      strictDependsOnTaskIds: strictDepIds,
    };
  },
};

// 返回商务确认与回填执行规则（全文/增量含商务章节时触发单次 waiting_review 确认，单节修改或仅规则表更新时免弹窗直接回填 Word）。
function getExecutionRules(projectContext = {}) {
  const isSingleSection = projectContext.mode === 'single-section';
  const targetNodes = projectContext.targetNodes || [];
  const hasBusinessTasks = targetNodes.length === 0
    || targetNodes.some(node => !node.ruleBasis);
  const skipReview = isSingleSection || !hasBusinessTasks;
  const preferredNodeIds = isSingleSection
    ? targetNodes.map(node => node.id).filter(Boolean)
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
        label: skipReview ? '组装商务底稿与同步公共字段' : '组装商务底稿并等待确认',
        directToolId: 'openxml-business-template-tool',
        toolOptions: {
          action: 'prepare-business-review',
          skipReview,
          hasBusinessTasks,
          ...(preferredNodeIds.length ? { preferredNodeIds } : {}),
        },
        ...(skipReview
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
        label: '回填商务模版与规则表 Word',
        directToolId: 'openxml-business-template-tool',
        toolOptions: {
          action: 'render-business-template',
          target: 'business-fill',
          hasBusinessTasks,
        },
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
