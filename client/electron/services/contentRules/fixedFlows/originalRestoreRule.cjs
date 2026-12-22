const {
  ORIGINAL_PLAN_HEADING_INSTRUCTION,
  ORIGINAL_RESTORATION_JSON_SCHEMA,
} = require('../../contentTools/originalRangeRestorerTool.cjs');

const FLOW_ID = 'flow:restore';
const OUTPUT_FILE = 'original-restore-result.json';

// 构造原方案行区间还原阶段提示词。
function buildOriginalRestorationPrompt({ numberedPartPaths = [] } = {}) {
  const numberedFiles = numberedPartPaths.length
    ? numberedPartPaths.map(filePath => `- ${filePath}`).join('\n')
    : '- original-plan-numbered.md';
  return `你负责将已有技术方案原文还原到新目录，供后续各章节扩写与专项编制使用。工作区所需输入文件已完整提供，请按以下用途读取：
1. restore-targets.md：允许接收还原材料的目标叶子小节及上下文层级。
2. context.md：项目背景、招标关键信息及全局事实变量标题。
3. covered-ranges.json：其他小节已经覆盖的原文范围，仅用于核对全文覆盖情况。
4. original-plan-index.md：分片行号、表格、图片和候选标题的导航索引（仅作快速定位线索）。
5. 行号视图分片（带真实行号的主要原文材料，按编号顺序处理）：
${numberedFiles}
6. original-plan-numbered.md 与 original-plan.md：完整行号视图与原始无行号 Markdown，供跨分片连续复核使用。

核心规则：
- 行号视图格式为“L000001 | 原文”；超长行拆为“L000001[1/3] | ...”仍属于同一真实行，不得拆给不同小节；source_ranges 与 heading_edits 填写不带 L 前缀的正整数真实行号（从 1 起，含首尾）。
- HTML 和 Markdown 表格必须完整保留，严禁切断表格。
- 尽可能完整还原实质内容，保留原文措辞、数据与格式，不默写正文（不要输出 content 字段，程序按 source_ranges 和 heading_edits 逐字重建）。${ORIGINAL_PLAN_HEADING_INSTRUCTION}
- 独立标题行在 heading_edits 中记录原行号 line 与调整后单行标题 content（删除外层重复标题填 ""）；无标题调整时 heading_edits 填 []。仅有标题没有实质正文或图片的范围列入 unassigned。
- 原方案图片必须随对应正文一起还原，严禁把包含图片的行范围列入 unassigned。
- 所有非空原文行必须由 covered-ranges.json、assignments 或 unassigned 100% 交代去向，不得静默遗漏。
- 将结果写入 ${OUTPUT_FILE}，格式：{"assignments":[{"node_id":"节点ID","source_ranges":[{"start_line":1,"end_line":8}],"heading_edits":[]}],"unassigned":[{"start_line":9,"end_line":10,"reason":"签章空栏"}]}。写入后可调用 original-range-restorer 工具自检，全部通过后结束任务。`;
}

// 固定流程声明：原方案还原。
const declaration = {
  flowId: FLOW_ID,
  label: '原方案还原',
  ruleSource: 'builtin',
  executorType: 'agent',
  resolveSchedule({ projectContext, categoryTasks }) {
    const affectedCats = categoryTasks.filter(task => task.flowFlags?.needsRestoredDraft === true);
    const enabled = projectContext.mode === 'normal'
      && projectContext.hasOriginalPlan === true
      && !projectContext.hasRestoredDrafts
      && affectedCats.length > 0;
    return {
      enabled,
      targetNodeIds: enabled ? [...new Set(affectedCats.flatMap(task => task.targetNodeIds))] : [],
      dependsOnTaskIds: [],
      blocksCategoryTaskIds: enabled ? affectedCats.map(task => task.taskId) : [],
    };
  },
};

// 返回原方案还原执行规则。
function getExecutionRules(projectContext, options = {}) {
  const numberedPartPaths = options.numberedPartPaths?.length
    ? options.numberedPartPaths
    : (projectContext?.originalPlanPartPaths || []);
  return {
    ruleId: FLOW_ID,
    executorType: 'agent',
    requiredMaterials: ['uploads.original_plan', 'outline.tree', 'tender.analysis', 'facts.global'],
    requiredTools: ['original-range-restorer', 'json-schema-validator'],
    prepareOutputFiles: [OUTPUT_FILE],
    stages: [{
      stage: 'restore',
      label: '原方案按节范围还原',
      prompt: buildOriginalRestorationPrompt({ numberedPartPaths }),
      afterStageTool: {
        toolId: 'original-range-restorer',
        options: { action: 'commit-restoration' },
      },
      validationConfig: {
        enabled: true,
        hardRuleKeys: ['original_restoration_schema', 'original_restoration_contract'],
        agentReviewKeys: [],
        maxRepairRounds: 2,
      },
    }],
  };
}

// 返回原方案还原验收规则。
function getValidationRules(req) {
  const hardRules = {};
  if (req.hardRuleKeys.includes('original_restoration_schema')) {
    hardRules.jsonSchemas = {
      original_restoration_schema: {
        targetFile: OUTPUT_FILE,
        schema: ORIGINAL_RESTORATION_JSON_SCHEMA,
      },
    };
  }
  if (req.hardRuleKeys.includes('original_restoration_contract')) {
    hardRules.artifactContract = {
      businessValidationKind: 'original-restoration',
    };
  }
  return {
    hardRules,
    agentReviews: [],
  };
}

module.exports = {
  FLOW_ID,
  OUTPUT_FILE,
  declaration,
  buildOriginalRestorationPrompt,
  getExecutionRules,
  getValidationRules,
};
