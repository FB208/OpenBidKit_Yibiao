const {
  RULE_PAGE_OUTPUT_FILE,
  TABLES_INPUT_FILE,
  OUTLINE_INPUT_FILE,
  RULE_PAGE_RESULT_SCHEMA,
  TOOL_ID: VALIDATOR_TOOL_ID,
} = require('../../contentTools/businessAndRuleValidatorTool.cjs');

const CONTENT_MODE = 'rule-page';

// 构造规则和页码编制提示词。
function buildRulePageCompilePrompt() {
  return `请只在当前工作目录内工作。已有材料足以判断时自主执行，不要调用 ask-user。

任务：按招标文件规定编制投标文件中规则表（点对点应答表、偏离表、评分因素页码检索表等）的行内容，结果写入当前工作区根目录下的 ${RULE_PAGE_OUTPUT_FILE}（注意：该输出文件位于工作区根目录，不在 \`材料/\` 子目录下）。程序会校验结果并回填写入商务模版 Word，你不读写任何 Word 文件，也不修改输入文件。

输入材料（直接按下方路径用 \`read\` 读取，无需先运行 \`ls\` 或目录扫描命令）：
- ${TABLES_INPUT_FILE}：待编制的全部规则表（T1…Tn）。每张表的 basis 已写明该表应答的部分及应参考的评分要求文件（材料/技术评分要求.md 或 材料/商务评分要求.md）。kind=list 为招标文件已有表格（template_rows 列出含表头/分段行的每一行原文与 fill 待填格）；kind=new 为仅给编制说明需新建列（columns）的位置。
- ${OUTLINE_INPUT_FILE}：本投标文件完整目录（带编号、处理方式与说明）。
- 材料/招标文件原文.md：当前标段招标文件全文。
- 材料/招标关键信息与评分要求.md（及按需挂载的 材料/技术评分要求.md、材料/商务评分要求.md）。
- 材料/全局事实设定.md：本次投标已确定的全局事实。
- 材料/项目属性与生成配置.json：含单/多标段设置（\`bidSectionMode\`）与已选标段/包号快照（\`selectedBidSection\`）。
- 材料/运行时动态事实.json：上游报价任务已核定的动态事实（如 \`bid_total_amount\`）及（如存在的）\`材料/已核定分项报价台账.json\`。

编制要求：
1. 按每张表的标题、分段行、表注及 basis 确定其应答招标文件哪一部分条款，按原文顺序逐条列出，不遗漏、不合并；条款写“详见××”时展开所引用的原文逐条列出。
2. 招标要求、评分标准照录原文；投标应答写出具体数值或响应内容，依据招标文件与全局事实，严禁编造。
3. 需要填写本投标文件页码的单元格，只写页码引用（编号取自 ${OUTLINE_INPUT_FILE}）：表头或原句已有“第…页”时用 \`{{页码:目录编号}}\`，单独成格需完整表述时用 \`{{页码文字:目录编号}}\`，严禁手写固定页码数字；**涉及多个小节时必须写成多个独立引用并以顿号分隔**（例如 \`{{页码文字:5}}、{{页码文字:6}}\` 或 \`{{页码:16.1.1}}、{{页码:16.1.2}}\`，严禁把多个编号塞进同一个花括号写成 \`{{页码文字:5、6}}\`）。
4. 涉及我方投标总报价的条款应答（如商务点对点应答表的报价要求），先检查 \`材料/运行时动态事实.json\` 中的 \`bid_total_amount\`：若存在且 \`status === "ready"\`，直接采用其中的精确人民币小写与大写总价据实应答；仅当 \`status === "placeholder"\`、不存在 \`bid_total_amount\`，或其他无明确依据的事项，才列入 \`unresolved\`（严格按下方 4 属性格式写明 \`id\`、\`row\`、\`column\`、\`reason\`），不要在单元格内自写“暂缺/待补充/【待填写】”。涉及项目包号/标段号时结合 \`材料/项目属性与生成配置.json\` 填写（多标段按所选包号，单标段无包号填 \`/\`）。
5. \`kind=list\` 优先照模版填写（不写 \`rebuild\` 和 \`columns\`）：\`rows\` 按最终顺序列出要保留的预印行与新增行，每行写 \`from\` 或 \`like\` 之一：
   - \`{"from":1}\`：保留模版第 1 行无待填格的表头/分段行（不写 \`values\`）；
   - \`{"from":2,"values":{"待填格名":"应答内容"}}\`：原地填写模版第 2 行的 \`fill\` 待填格（\`from\` 行号必须严格从小到大递增，键名取该行 \`cells\` 名称）；
   - \`{"like":5,"values":{"序号":"1","招标要求":"...","投标应答":"..."}}\`：照模版第 5 行样式新增一行（写出该行各格内容）；
   - 仅当原表合并单元格无法逐条列出时才设 \`"rebuild": true\` 并给出 \`columns\`（至少两列）。
6. \`kind=new\`（及 \`rebuild=true\`）必须给出 \`columns\`（至少两列字符串数组），不写 \`from\` / \`like\`：分组标题行写 \`{"group":"第一部分 价格（20分）"}\`，数据行写 \`{"values":{"列1":"...","列2":"..."}}\`（\`values\` 必须是键值对象，严禁写成数组或 \`cells\`），且新建表至少包含一行数据行。
7. **输出 JSON 严格结构（${RULE_PAGE_OUTPUT_FILE}，禁止未声明属性）**：
\`\`\`json
{"tables":[{"id":"T1","columns":["序号","评分因素","分值","评分标准","页码"],"rows":[{"group":"第一部分 价格（20分）"},{"values":{"序号":"1","评分因素":"价格","分值":"20分","评分标准":"...","页码":"{{页码文字:5}}、{{页码文字:6}}"}}]},{"id":"T2","rows":[{"from":1},{"from":2,"values":{"投标应答":"完全响应","偏离说明":"无偏离","页码":"{{页码:16.1.1}}"}},{"like":2,"values":{"序号":"2","招标要求":"...","投标应答":"...","偏离说明":"无偏离","页码":"{{页码:16.1.2}}"}}]}],"unresolved":[{"id":"T1","row":2,"column":"页码","reason":"缺失原因"}]}
\`\`\`
- 顶层必填 \`tables\` 与 \`unresolved\`（无未决项时 \`unresolved\` 填 \`[]\`）；${TABLES_INPUT_FILE} 中每张表必须恰好出现一次；\`unresolved[*].row\` 为该表结果 \`rows\` 数组中从 1 起算的行序号（第 1 项为 \`1\`）。
8. 写入根目录下的 ${RULE_PAGE_OUTPUT_FILE} 后，直接设置 \`task_complete=true\` 调用 \`${VALIDATOR_TOOL_ID}\`（\`{"file_path":"${RULE_PAGE_OUTPUT_FILE}"}\`）一次完成业务校验与提交（若校验存在阻塞问题，系统会自动拦截退回供你定向修正，无需先传 \`task_complete=false\` 试探）。`;
}

// 基础分类声明：规则和页码（目录含报价清单分类时排在其后以获取核定报价，无报价分类时启动即并行编制）。
const declaration = {
  contentMode: CONTENT_MODE,
  label: '规则和页码',
  ruleSource: 'builtin',
  executorType: 'agent',
  afterModes: ['priced-boq', 'itemized-pricing', 'bid-opening-summary'],
  beforeModes: [],
  requiredFacts: [],
  producedFacts: [],
  outputKind: 'rule-table',
  flowFlags: {
    needsRestoredDraft: false,
    joinAudit: false,
    joinTableCleanup: false,
    joinLayoutCheck: false,
  },
};

// 返回规则和页码执行规则（编制通过后在第二阶段自动串行回填刷新 bid-template.docx）。
function getExecutionRules() {
  return {
    ruleId: CONTENT_MODE,
    executorType: 'agent',
    requiredMaterials: [
      'tender.markdown',
      'tender.analysis',
      'project.settings',
      'outline.tree',
      'facts.global',
      'bid_template.base_docx',
      'bid_template.rule_tables',
      'runtime.facts',
    ],
    requiredTools: [
      'json-schema-validator',
      'business-and-rule-validator',
      'openxml-business-template-tool',
    ],
    prepareOutputFiles: [RULE_PAGE_OUTPUT_FILE],
    stages: [
      {
        stage: 'compile',
        label: '编制规则和页码应答表',
        prompt: buildRulePageCompilePrompt(),
        beforeStageTool: {
          toolId: 'openxml-business-template-tool',
          options: { action: 'check-empty-rule-page-shortcut' },
        },
        afterStageTool: {
          toolId: 'openxml-business-template-tool',
          options: { action: 'commit-rule-page-stage' },
        },
        validationConfig: {
          enabled: true,
          hardRuleKeys: ['rule_page_schema', 'rule_page_contract'],
          agentReviewKeys: [],
          maxRepairRounds: 2,
        },
      },
      {
        stage: 'render',
        label: '回填规则表与页码引用至商务模版 Word',
        directToolId: 'openxml-business-template-tool',
        toolOptions: { action: 'render-business-template', target: 'rule-page' },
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

// 返回规则和页码验收规则。
function getValidationRules(req) {
  const hardRules = {};
  if (req.hardRuleKeys.includes('rule_page_schema')) {
    hardRules.jsonSchemas = {
      rule_page_schema: {
        targetFile: RULE_PAGE_OUTPUT_FILE,
        schema: RULE_PAGE_RESULT_SCHEMA,
      },
    };
  }
  if (req.hardRuleKeys.includes('rule_page_contract')) {
    hardRules.artifactContract = {
      businessValidationKind: 'rule-page',
    };
  }
  return { hardRules, agentReviews: [] };
}

module.exports = {
  CONTENT_MODE,
  RULE_PAGE_OUTPUT_FILE,
  declaration,
  buildRulePageCompilePrompt,
  getExecutionRules,
  getValidationRules,
};
