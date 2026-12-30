const {
  BUSINESS_SUMMARY_INPUT_FILE,
  CHAPTER_CANDIDATES_INPUT_FILE,
  CHAPTER_TEXT_INPUT_FILE,
  OUTLINE_INPUT_FILE,
  RULE_PAGE_OUTPUT_FILE,
  RULE_PAGE_RESULT_SCHEMA,
  TOOL_ID: VALIDATOR_TOOL_ID,
  buildUnifiedSlotClassificationGuide,
} = require('../../contentTools/businessAndRuleValidatorTool.cjs');

const CONTENT_MODE = 'rule-page';

// 构造规则和页码一体化槽位定义与应答表编制提示词。
function buildRulePageCompilePrompt() {
  const slotGuide = buildUnifiedSlotClassificationGuide({ allowRuleFillBy: true });
  return `请只在当前工作目录内工作。已有材料足以判断时自主执行，不要调用 ask-user。

任务：完成本投标文件中所有“规则和页码”章节的“**本章规则表与表外字段槽位标记（\`template\`） + 逐项条款应答与真实页码引用编制（\`tables\` / \`unresolved\`，及表外普通字段 \`fill\`）**”，结果写入当前工作区根目录下的 \`${RULE_PAGE_OUTPUT_FILE}\`（位于工作区根目录，不在 \`材料/\` 子目录下）。程序会校验结果并统一组装回填 Word，你不直接编辑任何 Word 文件。

## 标准两步执行协议（严禁跳步盲猜列名，严禁先通读大材料膨胀上下文）
- **第 1 步：低上下文定槽位、拿精确列规格（先只读 2 份模版小文件！）**
  1. 首轮**仅并行 \`read\`** \`${CHAPTER_TEXT_INPUT_FILE}\` 与 \`${CHAPTER_CANDIDATES_INPUT_FILE}\`（此时**不要**提前读取 \`招标文件原文.md\`、评分要求、资信库等大文件，也不要运行 \`ls\` 或 \`bash\`）。
  2. 按下方槽位规范完成 \`template\` 分类，连同空 \`"tables": []\`、\`"unresolved": []\` 写入 \`${RULE_PAGE_OUTPUT_FILE}\`，立即调用一次 \`${VALIDATOR_TOOL_ID}\`（传 \`{"file_path":"${RULE_PAGE_OUTPUT_FILE}"}\`，**不要设** \`task_complete\`）：
     - 程序会通过 C# 沙盒校验 \`template\` 槽位可执行性，并在工具返回 \`rule_spec\` 中直接给出识别出的全部规则表 \`T1…Tn\` 编号、\`kind\`（\`list\` 现有表 / \`new\` 新建表）、应答依据 \`basis\`、每行精确格子名 \`cells\` / 待填格名 \`fill\` 及表外 \`extra_ai_fields\`（超长预印表若 \`inline_complete=false\`，可按行区间 \`read\` 磁盘上的 \`识别出的规则表规格.json\`）；
     - 特例：若核对模版正文后本章实际无任何 \`fill_by="rule"\` 规则表，可在第 1 步一并读取 \`材料/全局事实设定.md\` 填好表外 \`fill\` 并直接设 \`task_complete=true\` 一次完成。
- **第 2 步：按精确列规格定向读材料、一次性填满提交**
  1. 对照第 1 步返回的 \`rule_spec\`（各表 \`basis\`、\`template_rows\` 精确列名及 \`extra_ai_fields\`），在同一轮并行 \`read\` 所需参考材料（检索条款原文优先用原生 \`grep\` + \`read\` 分段按行读取，不要在 \`bash\` 中运行 \`grep\`/\`sed\` 全量打印）。
  2. 严格按 \`rule_spec\` 的表格 ID、行号与精确格子名一次性填满 \`tables\`、\`unresolved\`（若 \`extra_ai_fields\` 非空则同步填好顶层 \`fill\`），更新写入 \`${RULE_PAGE_OUTPUT_FILE}\`，直接设置 \`task_complete=true\` 调用 \`${VALIDATOR_TOOL_ID}\`（\`{"file_path":"${RULE_PAGE_OUTPUT_FILE}"}\`）提交进入效果自检。

## 工作区已挂载材料（均直接按相对路径通过 \`read\` / \`grep\` 访问）
- \`${CHAPTER_TEXT_INPUT_FILE}\`：本任务负责的规则和页码章节完整模版正文（带定位号与初始候选 \`〔c_…〕\`）。
- \`${CHAPTER_CANDIDATES_INPUT_FILE}\`：各规则章节的 \`chapter_id\`、\`rule_basis\`、明确的应答依据说明 \`basis_note\` 及初始候选 \`candidates\`。
- \`${OUTLINE_INPUT_FILE}\`：本投标文件完整目录（带目录编号、处理方式与说明）。
- \`材料/企业资信库.json\` 与 \`${BUSINESS_SUMMARY_INPUT_FILE}\`：投标人真实资信台账，以及前置全部商务章节与跨轨技术小节已实际填入的字段、已挂载的证件图片（\`attached_images\` / \`cross_track_attachments\`）和缺件未决清单（\`unresolved_fields\`）！
- \`材料/招标文件原文.md\`、\`材料/招标关键信息与评分要求.md\`（及按需挂载的 \`材料/技术评分要求.md\`、\`材料/商务评分要求.md\`）。
- \`材料/全局事实设定.md\`、\`材料/项目属性与生成配置.json\`。
- \`材料/运行时动态事实.json\`（含核定总价 \`bid_total_amount\`）及（如存在的）\`材料/已核定分项报价台账.json\`（所投全部产品的具体名称、品牌、规格型号、制造商与数量）。

${slotGuide}

### 规则表槽位与 \`T1…Tn\` 编号对应规则
1. 在 \`template\` 中：
   - 凡属按招标文件逐条列出的规则表（评分因素页码检索表、技术/商务要求点对点应答表、偏离表等），将其数据行中需由我方填写的单元格（含预扫描已标出的空单元格、纯省略号格、空样板行序号格；若某待填格含其他预印示例文字未被自动标出，可在 \`template.positions\` 中用 \`op: "span"\` / \`op: "insert"\` 补充）按列命名并全部设为 \`fill_by: "rule"\`（同一数据行中的其他非待填候选放入 \`ignored_candidate_ids\` 或一并设为 \`rule\`）；
   - 若某规则章节原模版没有现成表格、只有编制说明段落或仅标题，在 \`template.positions\` 中对该说明顶层段落（或标题段）补充一个 \`op: "table"\` 位置并在 \`template.fields\` 中设为 \`fill_by: "rule"\`；
   - 若章节表前或表底另有 \`项目名称\`、\`投标人名称\`、\`投标日期\` 等普通字段，在 \`template.fields\` 中设为 \`fill_by: "ai"\` 并在可选的顶层 \`fill\` 对象中给出取值（签章位置设为 \`fill_by: "manual"\`）。
2. 程序按 \`${CHAPTER_CANDIDATES_INPUT_FILE}\` 中的章节顺序自动为识别出的规则表依次编号 \`T1, T2, …\`（同一章内先按现有 \`fill_by="rule"\` 表格出现顺序编号，再按 \`op="table"\` 新建表槽位顺序编号；严格按上方【标准两步执行协议】先以空 \`"tables": []\`、\`"unresolved": []\` 调一次 \`${VALIDATOR_TOOL_ID}\` 从返回 \`rule_spec\` 拿到精确的 \`T1…Tn\` 编号、行号与格子名后，再进入第 2 步填表提交）。

### 条款应答、真实资信页码核验与具体产品型号绑定红线（极其重要）
1. **逐条完整应答**：按每张表的标题、分段行、表注及 \`basis_note\` 确定其应答招标文件哪一部分条款，按原文顺序逐条列出，不遗漏、不合并（原文写“详见××”时展开所引用的具体条款逐条应答）。
2. **证明材料页码真实性核验（严禁无证盲指技术正文凑页码！）**：
   - 编制《评分因素及评标标准页码检索表》或《资格审查检索表》时，凡评分项或资格项要求提供**证书、认证、检验检测报告、业绩合同、人员社保/学历/职称证明**的，必须先核查 \`材料/企业资信库.json\` 与 \`${BUSINESS_SUMMARY_INPUT_FILE}\`：
     - **确有对应真实证明材料**（已在某商务章节填入，或已通过 \`cross_track_attachments\` 挂载在某技术小节如《项目实施团队配置》之后）：页码引用精准指向该商务章节或该技术小节的目录编号（导出时该小节的页码锚点已自动覆盖其附后的全部证明图片页码）；
     - **资信库中确实缺失该项证书/报告/业绩**（或在 \`${BUSINESS_SUMMARY_INPUT_FILE}\` 中已被列为 \`unresolved_fields\`）：**严禁将该无证评分项随便指向某节无关的技术方案正文充数**！必须将该行的页码格（或应答格）留空并在顶层 \`unresolved\` 数组中登记 \`{"id":"T1","row":结果行序号,"column":"列名","reason":"资信库暂无××证书/报告，待补充证明材料后定位页码"}\`（程序会自动在表格该格渲染清晰的 \`【待填写：…】\` 提示用户补件）！
   - 纯技术方案文字阐述类的评分项（如项目实施方案、售后服务方案、应急预案等），照常精准指向对应技术方案章节目录编号。
3. **技术点对点应答必须绑定我方选定产品的具体品牌与规格型号（严禁照抄“包括但不限于”！）**：
   - 编制《技术要求点对点应答表 / 技术规格偏离表》时，先读取 \`材料/已核定分项报价台账.json\` 与 \`材料/全局事实设定.md\` 掌握我方所投每一项货物的**具体品牌与规格型号**；
   - 凡涉及具体采购设备/货物的品牌或技术参数条款，投标应答栏**必须以投标人确定性承诺口吻写明我方所投具体品牌、型号及实测/响应参数**（例如：招标要求“独立式感烟火灾探测报警器：推荐品牌包括但不限于海湾、松江……工作电压 DC3V”，我方应答必须写明“完全满足。我方所投产品为海湾 GST-NT8023 独立式光电感烟火灾探测报警器，工作电压为 DC3V……”）；
   - **绝对禁令**：投标应答栏中**严禁照抄**招标文件中的“包括但不限于……”“推荐品牌……”“投标人须提供……”“不低于/不少于（未给出我方确定值）”等招标提问口吻措辞！
4. **页码引用与报价口径**：
   - 页码格只写 \`{{页码:目录编号}}\` 或 \`{{页码文字:目录编号}}\`（编号取自 \`${OUTLINE_INPUT_FILE}\`；多节必须写成多个独立标签如 \`{{页码文字:5}}、{{页码文字:6}}\`，严禁合写为 \`{{页码文字:5、6}}\`，严禁手写固定页码数字）。
   - 涉及投标总报价的条款：当 \`bid_total_amount.status === "ready"\` 时采用精确小写与大写金额应答；为 \`"placeholder"\` 时列入 \`unresolved\`。
5. **行模型写法**：
   - 照现有模版表格填写（不写 \`rebuild\` 与 \`columns\`）：\`rows\` 中保留表头/分段行写 \`{"from":1}\`，原地填模版第 N 行待填格写 \`{"from":N,"values":{"待填格名":"..."}}\`（\`from\` 严格递增），照第 N 行样式新增行写 \`{"like":N,"values":{"各格名":"..."}}\`（\`like\` 行会整行覆写，须为该行**全部单元格**包括 \`序号\` 列提供取值或列入 \`unresolved\`，不得遗漏任何列）；
   - 新建表（\`op="table"\`）或确需重建表（\`rebuild: true\`）：必须给 \`columns\`（至少两列），分组行写 \`{"group":"..."}\`，数据行写 \`{"values":{"列1":"...","列2":"..."}}\`（不写 \`from\` / \`like\`）。

## 输出 JSON 严格结构（\`${RULE_PAGE_OUTPUT_FILE}\`，禁止未声明属性）
\`\`\`json
{
  "template": {
    "fields": [
      { "name": "项目名称", "subject": "本项目", "fill_by": "ai", "candidate_ids": ["c_00"] },
      { "name": "投标人代表签字", "subject": "投标人代表", "fill_by": "manual", "candidate_ids": ["c_09"] },
      { "name": "评分检索表页码", "subject": "评分因素检索表", "fill_by": "rule", "candidate_ids": ["c_01", "c_02"] },
      { "name": "商务要求应答表", "subject": "商务要求点对点应答表", "fill_by": "rule", "candidate_ids": ["p_new_tbl"] }
    ],
    "ignored_candidate_ids": [],
    "positions": [
      { "id": "p_new_tbl", "at": "b18", "op": "table" }
    ],
    "removals": [
      { "at": "b1", "text": "附件7-1", "kind": "heading-number" }
    ]
  },
  "fill": {
    "values": [
      { "name": "项目名称", "value": "××项目" }
    ],
    "rows": [],
    "unresolved": []
  },
  "tables": [
    {
      "id": "T1",
      "rows": [
        { "from": 1 },
        { "from": 2, "values": { "页码": "{{页码文字:5}}" } },
        { "like": 2, "values": { "序号": "2", "评分因素": "产品认证", "评分标准": "提供3C认证证书复印件", "页码": "" } }
      ]
    },
    {
      "id": "T2",
      "columns": ["序号", "招标要求", "投标应答", "偏离说明", "备注"],
      "rows": [
        { "group": "一、报价要求" },
        { "values": { "序号": "1", "招标要求": "投标报价以人民币填列。", "投标应答": "完全满足。我方报价以人民币填列……", "偏离说明": "无偏离", "备注": "详见{{页码文字:4}}" } }
      ]
    }
  ],
  "unresolved": [
    { "id": "T1", "row": 3, "column": "页码", "reason": "资信库暂无对应产品认证证书扫描件，待补充后核定页码" }
  ]
}
\`\`\`
（注：表外无 \`fill_by="ai"\` 普通字段时省略顶层 \`fill\`；现有模版表格沿用原结构时不写 \`rebuild\` 与 \`columns\`，推翻现有模版表格重建时同时写 \`"rebuild": true\` 与 \`columns\`，\`op="table"\` 新建表如上例 \`T2\` 只写 \`columns\` 禁止写 \`rebuild\`；某格因缺件留空 \`""\` 时必须同步在顶层 \`unresolved\` 中登记对应的 \`{id, row, column, reason}\`；\`removals[*]\` 必填 \`at\` 与 \`text\`，严禁与 \`positions\` 在同一段落文本范围重叠。）
完成第 2 步完整结果写入根目录下的 \`${RULE_PAGE_OUTPUT_FILE}\` 后，直接设置 \`task_complete=true\` 调用一次 \`${VALIDATOR_TOOL_ID}\`（\`{"file_path":"${RULE_PAGE_OUTPUT_FILE}"}\`）完成校验与提交（禁止写完完整结果后先传 \`task_complete=false\` 试探通过再重复调第二次，也禁止另写临时脚本自查 JSON；若存在阻塞错误程序会自动退回供你修复）。`;
}

// 基础分类声明：规则和页码（通过各商务分类声明的 beforeModes 自动排在全部商务章节落盘之后、flow:business-render 之前）。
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

// 返回规则和页码执行规则（常规模式下仅落盘章节 JSON 由下游 flow:business-render 统一组装回填；rule-page-only 单独重编模式下自带第二阶段直接重新组装并刷新 Word）。
function getExecutionRules(projectContext = {}) {
  const isRulePageOnly = projectContext?.mode === 'rule-page-only';
  const stages = [
    {
      stage: 'compile',
      label: '一体化标记槽位并编制规则和页码应答表',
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
        agentReviewKeys: ['rule_page_self_review'],
        maxRepairRounds: 2,
      },
    },
  ];

  if (isRulePageOnly) {
    stages.push({
      stage: 'render',
      label: '重新组装并回填规则表与页码引用至商务模版 Word',
      directToolId: 'openxml-business-template-tool',
      toolOptions: { action: 'render-business-template', target: 'rule-page' },
      validationConfig: {
        enabled: false,
        hardRuleKeys: [],
        agentReviewKeys: [],
        maxRepairRounds: 0,
      },
    });
  }

  return {
    ruleId: CONTENT_MODE,
    executorType: 'agent',
    requiredMaterials: [
      'tender.markdown',
      'tender.analysis',
      'project.settings',
      'outline.tree',
      'facts.global',
      'credentials.library',
      'bid_template.base_docx',
      'bid_template.rule_tables',
      'runtime.facts',
      'runtime.business_summary',
    ],
    requiredTools: [
      'json-schema-validator',
      'business-and-rule-validator',
      'openxml-business-template-tool',
    ],
    prepareOutputFiles: [RULE_PAGE_OUTPUT_FILE],
    stages,
  };
}

// 返回规则和页码验收规则（含页码真实性与产品型号绑定同会话自检）。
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
  const agentReviews = [];
  if ((req.agentReviewKeys || []).includes('rule_page_self_review')) {
    agentReviews.push({
      key: 'rule_page_self_review',
      prompt: `硬结构与规则表契约校验已通过，并已输出表格效果预览（\`filled_preview_text\` / \`本章填值后效果预览.txt\`）。请通读预览文本并对照 \`材料/企业资信库.json\`、\`${BUSINESS_SUMMARY_INPUT_FILE}\` 及（如存在的）\`材料/已核定分项报价台账.json\` 执行最终语义自检：
1. **表格完整无空列**：逐表核对预览中的每一行——确认序号列连续无空缺、各列内容完整无意外空白格、招标条款逐条覆盖无遗漏。
2. **证明材料页码零虚指**：逐行复核检索表中所有要求提供证书/检测报告/业绩合同/社保证明的条目——凡资信库缺失或 \`${BUSINESS_SUMMARY_INPUT_FILE}\` 中列为 \`unresolved_fields\` 的缺证项，确认已列入 \`unresolved\`（呈现待填写提示），绝未盲指某节无关技术方案凑页码；资信库已附入某商务章节或跨轨挂在某技术小节后的证明材料，确认已准确指向对应目录编号。
3. **点对点技术应答型号绑定**：若包含技术要求点对点应答表/偏离表，确认所有设备参数应答均已写明我方所投具体品牌与规格型号（与 \`材料/已核定分项报价台账.json\` 一致），绝未照抄招标原文中的“包括但不限于”“推荐品牌”等提问词。
若预览核对无误、无需修改 \`${RULE_PAGE_OUTPUT_FILE}\`，直接简短说明通过即可结束（严禁在未修改 JSON 文件的情况下重复调用 \`${VALIDATOR_TOOL_ID}\` 或另写脚本重复检查）；仅当确需调整时，修改 \`${RULE_PAGE_OUTPUT_FILE}\` 后再次调用 \`${VALIDATOR_TOOL_ID}\`（\`task_complete=true\`）提交。`,
    });
  }
  return { hardRules, agentReviews };
}

module.exports = {
  CONTENT_MODE,
  RULE_PAGE_OUTPUT_FILE,
  declaration,
  buildRulePageCompilePrompt,
  getExecutionRules,
  getValidationRules,
};
