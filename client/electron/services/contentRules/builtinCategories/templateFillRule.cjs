const {
  CHAPTER_CANDIDATES_INPUT_FILE,
  CHAPTER_TEXT_INPUT_FILE,
  FILLED_PREVIEW_OUTPUT_FILE,
  FILL_OUTPUT_FILE,
  OUTLINE_INPUT_FILE,
  BUSINESS_TEMPLATE_FILL_JSON_SCHEMA,
  TOOL_ID: VALIDATOR_TOOL_ID,
  buildUnifiedSlotClassificationGuide,
} = require('../../contentTools/businessAndRuleValidatorTool.cjs');

const CONTENT_MODE = 'template-fill';

// 构造通用商务模版一体化挖槽、动态扩行、取值与跨轨附后证明提示词。
function buildBusinessTemplateFillPrompt() {
  const slotGuide = buildUnifiedSlotClassificationGuide({ allowRuleFillBy: false });
  return `请只在当前工作目录内工作。已有材料足以判断时自主执行，不要调用 ask-user。

任务：通读本任务负责的投标文件通用商务章节模版正文与初始候选，一次性完成“**语义挖槽与格式说明清理（\`template\`） + 字段取值与附后证明生成（\`fill\`）**”，将完整结果写入当前工作区根目录下的 \`${FILL_OUTPUT_FILE}\`（注意：位于工作区根目录，不在 \`材料/\` 子目录下）。程序会在 C# 沙盒中校验槽位与填值完整性并输出填后真实预览文本，确认后统一回填 Word；你不直接编辑任何 Word 文件，也不修改输入材料。

## 输入材料（直接按相对路径用 \`read\` 读取，无需先运行 \`ls\` 扫描）
- \`${CHAPTER_TEXT_INPUT_FILE}\`：本任务负责章节的完整模版正文（带段落定位号、连续空格符号 \`␣\` 和预扫描初始候选 \`〔c_…〕\`）。
- \`${CHAPTER_CANDIDATES_INPUT_FILE}\`：本任务负责章节的结构信息（\`chapters\`，其中 \`title_only=true\` 表示仅有标题无实质表单；\`auto_fill=false\` 表示纯人工章）与初始候选清单（\`candidates\`）。
- \`材料/企业资信库.json\`：投标人资信库（基本信息、资质、员工、业绩、财务信息、其他资料及全部可用图片 \`image_id\`）。
- \`材料/招标文件原文.md\`、\`材料/招标关键信息与评分要求.md\`（及按需存在的 \`材料/商务评分要求.md\`、\`材料/技术评分要求.md\`）：务必同时核查资格审查、符合性检查（含带 \`★\` 的强制证明/证书要求）、商务评分与技术评分中要求的全部证明扫描件！
- \`${OUTLINE_INPUT_FILE}\`：本投标文件完整目录（带目录编号、处理方式和说明，供 \`fill.generated\` 指定 \`after\` 挂载位置及页码引用）。
- \`材料/全局事实设定.md\`：本次投标已确定的全局事实（含统一核定的投标签署/授权委托代表姓名与真实职务、项目团队人员名单等）。
- \`材料/项目属性与生成配置.json\`：单/多标段设置（\`bidSectionMode\`）与已选标段/包号快照（\`selectedBidSection\`）。
- \`材料/运行时动态事实.json\`：上游任务动态产出的权威事实字典（如报价清单产出的 \`bid_total_amount\`）及（如存在的）\`材料/已核定分项报价台账.json\`。

${slotGuide}

### \`fill\` 取值、动态事实绑定与跨轨附后证明（\`generated\`）规范
1. **真实资信与全局签署代表对齐**：
   - 企业信息只取资信库原样使用；人员、证书、业绩只能选资信库真实记录；
   - **签署/授权委托代表与职务统一**：凡《法定代表人授权书》及各商务表单涉及授权委托代表（投标人代表）姓名、身份证号、职务时，必须与 \`材料/全局事实设定.md\` 中核定的统一授权委托代表及职务完全一致（对应人员在资信库存在时取其真实信息，不在时列入 \`unresolved\`）。
2. **项目与包号口径**：项目名称、编号以全局事实与招标原文为准；“项目包号 / 投标包号 / 标段号”结合 \`材料/项目属性与生成配置.json\` 填写：\`bidSectionMode="multiple"\` 且有 \`selectedBidSection\` 时填所选包正式编号，\`bidSectionMode="single"\` 且招标未划分包号时统一填 \`"/"\`（严禁列入 \`unresolved\` 或 \`blank\`）。
3. **清单表与动态扩行**：\`fill.rows\` 从首条数据行起连续填写有真实记录的行（若真实记录数超过原表预印空行数，直接按递增行号继续写完所有行，程序自动克隆扩行；剩余未使用的原表空行不要写进 \`rows\`，导出自动剔除；整张必填表一条可用记录都没有时只把首条数据行整行列入 \`unresolved\`）。
4. **动态事实绑定 \`fact_ref\`**：
   - 若 \`材料/运行时动态事实.json\` 存在 \`bid_total_amount\`，凡属投标总价小写/大写字段，必须绑定 \`{"name":"字段名","fact_ref":{"fact_key":"bid_total_amount","form":"amount"|"amount_wan"|"uppercase"}}\`（单位为元用 \`amount\`、单位为万元用 \`amount_wan\`、大写用 \`uppercase\`，或用 \`links\` 联动），严禁手抄死数字或列入 \`unresolved\`。
   - \`blank\` 仅限招标明确允许“不适用可不填”的非必填选填项；一切必填实质性字段（企业基础信息、法定代表人/授权代表、必填证件业绩等）缺失时严禁写入 \`blank\`，必须写入 \`unresolved\` 并注明原因（程序统一标为 \`【待填写：…】\`）。
5. **\`fill.generated\` 证明材料查漏补缺与跨轨挂载（极其重要）**：
   - 逐项核对资格要求、符合性要求（特别是带 \`★\` 的强制证明，如 3C 强制认证证书、型式检验报告、营业执照、财务/纳税/社保、信用截图）、\`材料/商务评分要求.md\` 以及 \`材料/技术评分要求.md\` 中要求提供**扫描件/复印件/社保证明/学历职称证/业绩合同发票**的条款：
     - **已有原模版槽位的**：直接在 \`template\` 中将该附件位归为 \`fill_by="ai"\` 并在 \`fill.values\` 填资信库 \`image_id\`（无图列入 \`unresolved\`），严禁再用 \`generated\` 重复造章；
     - **纯标题空壳商务章（\`title_only=true\`，或原章仅含标题与待删除格式说明、已将说明列入 \`template.removals\` 清理后）**：必须使用 \`mode="body"\`（\`after\` 填该商务章在 \`${OUTLINE_INPUT_FILE}\` 中的目录编号，**不写 \`title\`**），在 \`blocks\` 中放入所需文字段或 \`{"attachment":"字段名"}\`；
     - **已有正文的商务章无附件槽（如业绩表、人员表后需附合同/证书扫描件）**：使用 \`mode="attach"\`（\`after\` 填该章目录编号，**必填非空 \`title\`**）；
     - **跨轨挂载至纯 HTML 技术小节（解决团队/认证图片未附入问题）**：若招标或 \`材料/技术评分要求.md\` 要求提供项目经理/技术团队人员的身份证、学历证、职称证、社保证明或某项产品认证/检测报告扫描件，而投标目录中没有单独的商务人员/证书章节、该内容归在某个通用 AI 技术小节下（例如《项目实施团队配置》小节），**请直接使用 \`mode="attach"\`、\`after\` 填该技术小节在 \`${OUTLINE_INPUT_FILE}\` 中的目录叶子编号（严禁填专项双模态章或人工填写章编号），将该人员/证书在 \`材料/企业资信库.json\` 中的真实图片附在该技术小节之后**！
     - **缺证必标红提示**：凡招标强制要求（\`★\` 项/资格项）或明确要求附证明材料的评分项，在 \`材料/企业资信库.json\` 中确实没有对应图片时，**仍须照常建立该 \`attachment\` 字段（原章无槽时经 \`generated\` 建立）并将其列入 \`fill.unresolved\`**，使导出 Word 在对应章节清晰标出 \`【待填写：××证明材料（原因）】\`，严禁静默漏附！
   - \`generated[*].fields\` 中新定义的字段每项**严格只含 4 个属性**：\`{"name":"字段名","subject":"所属对象","kind":"text"|"attachment","fill_by":"ai"|"manual"}\`，并在顶层 \`fill.values\` 或 \`fill.unresolved\` 中给出取值或缺件原因。
6. 页码引用只写 \`{{页码:目录编号}}\` 或 \`{{页码文字:目录编号}}\`（多节用多个独立标签以顿号分隔）。

## 输出 JSON 结构（\`${FILL_OUTPUT_FILE}\`，顶层为 \`template\` 与 \`fill\`，禁止未声明属性与空字符串 \`""\`）
\`\`\`json
{
  "template": {
    "fields": [
      { "name": "项目名称", "subject": "本项目", "fill_by": "ai", "candidate_ids": ["c_01"] },
      { "name": "投标文件正副本标注", "subject": "本投标文件", "fill_by": "ai", "candidate_ids": ["p_copy"] },
      { "name": "法定代表人签字", "subject": "法定代表人", "fill_by": "manual", "candidate_ids": ["c_09"] },
      { "name": "业绩项目名称", "subject": "类似项目业绩", "fill_by": "ai", "candidate_ids": ["c_15"] },
      { "name": "业绩实施地点", "subject": "类似项目业绩", "fill_by": "ai", "candidate_ids": ["c_16"] }
    ],
    "ignored_candidate_ids": [],
    "positions": [
      { "id": "p_copy", "at": "b1", "op": "choose", "text": "正本（副本）", "options": ["正本", "副本"] }
    ],
    "removals": [
      { "at": "b5", "text": "附件1：", "kind": "heading-number" },
      { "at": "b12", "text": "（请按实填写）" }
    ],
    "headings": [{ "chapter_id": "章节ID", "at": "b6" }],
    "repeats": [{ "entries": [{ "from": "b20", "to": "b21" }, { "from": "b22", "to": "b23" }] }],
    "table_expansions": [{ "table_id": "t12", "template_row": 2, "row_count": 1 }]
  },
  "fill": {
    "values": [
      { "name": "项目名称", "value": "××项目" },
      { "name": "投标文件正副本标注", "selected": ["正本"] },
      { "name": "项目经理身份证正面", "image_id": "img_xxx" },
      { "name": "投标总报价小写", "fact_ref": { "fact_key": "bid_total_amount", "form": "amount" } }
    ],
    "rows": [
      {
        "table_id": "t12",
        "row": 2,
        "values": [
          { "name": "业绩项目名称", "value": "某政务信息化平台建设项目" }
        ]
      }
    ],
    "unresolved": [
      { "name": "核心设备3C认证证书", "reason": "招标★实质性要求提供3C证书扫描件，资信库暂无对应图片" },
      { "table_id": "t12", "row": 2, "name": "业绩实施地点", "reason": "资信库该条业绩未记录实施地点" }
    ],
    "blank": [
      { "name": "选填备注", "reason": "非必填选填项，无额外说明留空" },
      { "table_id": "t18", "row": 2, "reason": "非必填选填附表，无适用记录整表留空" }
    ],
    "links": [
      { "target": { "name": "大写金额" }, "source": { "name": "小写元金额" }, "form": "uppercase" }
    ],
    "generated": [
      {
        "mode": "attach",
        "after": "10.3",
        "title": "项目经理及实施团队人员资信证明材料",
        "basis": "技术评分标准“项目实施团队配置”要求提供身份证、学历、职称及社保证明",
        "blocks": [{ "attachment": "项目经理身份证正面" }],
        "fields": [{ "name": "项目经理身份证正面", "subject": "项目经理", "kind": "attachment", "fill_by": "ai" }]
      },
      {
        "mode": "body",
        "after": "3.1",
        "basis": "纯标题空壳章挂载营业执照扫描件",
        "blocks": [{ "attachment": "营业执照" }],
        "fields": [{ "name": "营业执照", "subject": "投标人", "kind": "attachment", "fill_by": "ai" }]
      }
    ]
  }
}
\`\`\`
（注：\`positions\`、\`removals\`、\`headings\`、\`repeats\`、\`table_expansions\`、\`blank\`、\`links\`、\`generated\` 无对应需求时可省略或填 \`[]\`；注意 \`rows[*]\` 必填 \`table_id\`、\`row\`、\`values\` 数组，\`blank[*]\` 与 \`unresolved[*]\` 必填非空 \`reason\`，\`removals[*]\` 必填 \`at\` 与 \`text\`。）

写入根目录下的 \`${FILL_OUTPUT_FILE}\` 后，直接设置 \`task_complete=true\` 调用一次 \`${VALIDATOR_TOOL_ID}\`（\`{"file_path":"${FILL_OUTPUT_FILE}"}\`）完成 C# 沙盒与填值契约校验并进入自检（禁止先传 \`task_complete=false\` 试探通过后再重复调第二次；若校验未通过程序会自动退回供你修复）。`;
}

// 基础分类声明：通用商务模版填空（排在报价分类之后、规则和页码分类之前）。
const declaration = {
  contentMode: CONTENT_MODE,
  label: '通用模板填写',
  ruleSource: 'builtin',
  executorType: 'agent',
  afterModes: ['priced-boq', 'itemized-pricing', 'bid-opening-summary'],
  beforeModes: ['rule-page'],
  requiredFacts: ['bid_total_amount'],
  producedFacts: [],
  outputKind: 'business-template',
  flowFlags: {
    needsRestoredDraft: false,
    joinAudit: false,
    joinTableCleanup: false,
    joinLayoutCheck: false,
  },
};

// 返回通用商务模版填空执行规则（按章独立写出章节与跨轨附件 JSON，底稿组装与回填统一交下游 flow:business-render）。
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
      'credentials.library',
      'bid_template.base_docx',
      'bid_template.fields',
      'runtime.facts',
    ],
    requiredTools: [
      'json-schema-validator',
      'business-and-rule-validator',
      'openxml-business-template-tool',
    ],
    prepareOutputFiles: [FILL_OUTPUT_FILE],
    stages: [
      {
        stage: 'fill',
        label: '商务模版一体化挖槽取值与证明挂载',
        prompt: buildBusinessTemplateFillPrompt(),
        beforeStageTool: {
          toolId: 'openxml-business-template-tool',
          options: { action: 'check-scoped-empty-fill-shortcut' },
        },
        afterStageTool: {
          toolId: 'openxml-business-template-tool',
          options: { action: 'commit-scoped-fill' },
        },
        validationConfig: {
          enabled: true,
          hardRuleKeys: ['business_fill_schema', 'business_fill_contract'],
          agentReviewKeys: ['template_fill_self_review'],
          maxRepairRounds: 2,
        },
      },
    ],
  };
}

// 返回商务模版填空验收规则（含填值后真实效果文本同会话语义自检）。
function getValidationRules(req) {
  const hardRules = {};
  if (req.hardRuleKeys.includes('business_fill_schema')) {
    hardRules.jsonSchemas = {
      business_fill_schema: {
        targetFile: FILL_OUTPUT_FILE,
        schema: BUSINESS_TEMPLATE_FILL_JSON_SCHEMA,
      },
    };
  }
  if (req.hardRuleKeys.includes('business_fill_contract')) {
    hardRules.artifactContract = {
      businessValidationKind: 'business-fill',
    };
  }
  const agentReviews = [];
  if ((req.agentReviewKeys || []).includes('template_fill_self_review')) {
    agentReviews.push({
      key: 'template_fill_self_review',
      prompt: `硬结构与 C# 沙盒校验已通过。请审阅刚刚生成的 \`${FILLED_PREVIEW_OUTPUT_FILE}\`（此前工具返回中若已内联 \`filled_preview_text\` 则直接核对，超长时用 \`read\` 读取该文件），执行最终效果自检：
1. **无漏挖空位与无叠字残字**：逐章通读预览文本，确认原模版中所有无下划线空格、括号待填位、拆散的年月日均已挖槽填入通顺完整内容，无“项目项目”“有限公司公司”重复词，无半截日期或误删法定声明文字；单图位置未误塞入多张重复图片。
2. **签署代表与包号一致性**：确认授权委托书及各表落款的授权代表姓名、职务与 \`材料/全局事实设定.md\` 完全一致，单标段无包号已填 \`/\`。
3. **资信证明应附尽附与缺证标红**：对照资格要求、\`★\` 实质性要求及商务/技术评分要求，确认资信库已有的企业证照、业绩证明及项目经理/团队人员证件图片均已挂入对应商务章节或通过 \`mode="attach"\` 挂入对应技术小节之后；缺失的强制或评分证明材料均已列入 \`fill.unresolved\` 呈现 \`【待填写：…】\` 提示。
若预览核对完全无误、无需修改 \`${FILL_OUTPUT_FILE}\`，直接简短说明通过即可结束（严禁在未修改 JSON 文件的情况下重复调用 \`${VALIDATOR_TOOL_ID}\` 或另写脚本重复检查）；仅当确需修正时，修改 \`${FILL_OUTPUT_FILE}\` 后再次调用 \`${VALIDATOR_TOOL_ID}\`（\`task_complete=true\`）提交。`,
    });
  }
  return { hardRules, agentReviews };
}

module.exports = {
  CONTENT_MODE,
  FILL_OUTPUT_FILE,
  declaration,
  buildBusinessTemplateFillPrompt,
  getExecutionRules,
  getValidationRules,
};
