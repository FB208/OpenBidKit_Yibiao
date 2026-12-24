const originalRestoreRule = require('./fixedFlows/originalRestoreRule.cjs');
const consistencyAuditRule = require('./fixedFlows/consistencyAuditRule.cjs');
const tableCleanupRule = require('./fixedFlows/tableCleanupRule.cjs');
const businessRenderRule = require('./fixedFlows/businessRenderRule.cjs');
const layoutCheckRule = require('./fixedFlows/layoutCheckRule.cjs');
const wordConvertRule = require('./fixedFlows/wordConvertRule.cjs');

const aiGenerateRule = require('./builtinCategories/aiGenerateRule.cjs');
const templateFillRule = require('./builtinCategories/templateFillRule.cjs');
const rulePageRule = require('./builtinCategories/rulePageRule.cjs');
const exportOnlyRules = require('./builtinCategories/exportOnlyRules.cjs');

// 6 项有序固定流程规则模块（顺序决定拓扑衔接先后）。
const FIXED_FLOW_RULES = [
  originalRestoreRule,
  consistencyAuditRule,
  tableCleanupRule,
  businessRenderRule,
  layoutCheckRule,
  wordConvertRule,
];

// 可执行内置分类规则模块。
const EXECUTABLE_CATEGORY_RULES = [
  aiGenerateRule,
  templateFillRule,
  rulePageRule,
];

const BUILTIN_RULE_MAP = new Map([
  ...FIXED_FLOW_RULES.map(rule => [rule.FLOW_ID, rule]),
  ...EXECUTABLE_CATEGORY_RULES.map(rule => [rule.CONTENT_MODE, rule]),
]);

// 接口 1：读取内置规则层全量调度声明（5 项基础分类声明 + 5 项固定流程声明）。
function getBuiltinDeclarations() {
  return {
    categories: [
      ...EXECUTABLE_CATEGORY_RULES.map(rule => rule.declaration),
      ...exportOnlyRules.declarations,
    ],
    fixedFlows: FIXED_FLOW_RULES.map(rule => rule.declaration),
  };
}

// 接口 2：按 ruleId（contentMode 或 flowId）与 ProjectContext 读取内置任务执行规则。
function getBuiltinExecutionRules({ ruleId, projectContext, options = {} }) {
  const rule = BUILTIN_RULE_MAP.get(ruleId);
  if (!rule) throw new Error(`未知的内置规则 ID：${ruleId}`);
  return rule.getExecutionRules(projectContext, options);
}

// 接口 3：按阶段自动拉取内置任务硬结构与同会话自检验收规则（方式 A）。
function getBuiltinValidationRules(req) {
  const rule = BUILTIN_RULE_MAP.get(req?.ruleId);
  if (!rule) throw new Error(`未知的内置规则 ID：${req?.ruleId}`);
  return rule.getValidationRules(req);
}

module.exports = {
  FIXED_FLOW_RULES,
  EXECUTABLE_CATEGORY_RULES,
  getBuiltinDeclarations,
  getBuiltinExecutionRules,
  getBuiltinValidationRules,
};
