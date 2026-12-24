const {
  FILL_OUTPUT_FILE,
  FIELDS_INPUT_FILE,
  OUTLINE_INPUT_FILE,
  BUSINESS_TEMPLATE_FILL_JSON_SCHEMA,
  TOOL_ID: VALIDATOR_TOOL_ID,
} = require('../../contentTools/businessAndRuleValidatorTool.cjs');

const CONTENT_MODE = 'template-fill';

// 构造商务模版填空阶段 1 提示词（含 runtime.facts 的 fact_ref 动态事实变量绑定规则）。
function buildBusinessTemplateFillPrompt() {
  return `请只在当前工作目录内工作。已有材料足以判断时自主执行，不要调用 ask-user。

任务：为投标文件商务模版的待填字段取值，并为招标文件要求、但模版中没有格式的内容写出商务生成模板，结果写入当前工作区根目录下的 ${FILL_OUTPUT_FILE}（注意：该输出文件位于工作区根目录，不在 \`材料/\` 子目录下）。程序会校验结果并在用户确认后写入 Word，你不直接读写任何 Word 文件，也不修改输入文件。

输入材料（直接按下方路径用 \`read\` 读取，无需先运行 \`ls\` 或目录扫描命令）：
- ${FIELDS_INPUT_FILE}：fields 为普通字段（同名填同一值；跨多章复用的同名字段以 sections 列出所在全部章节，各章同名槽位会自动同步回填，切勿对已包含在 sections 中的章节再用 generated 重复追加该附件），tables 为逐行填写的清单表或可重复条目（entries=true），chapters 按目录顺序列出商务章节（title_only=true 表示该章除标题外无正文与槽位；auto_fill=false 表示该章由用户人工填写；manual_fields 列出该章已预留的人工槽位名称）。
- 材料/企业资信库.json：投标人资信库（基本信息、资质、员工、业绩、财务信息、其他资料及可用图片 id）。
- 材料/招标文件原文.md：当前标段招标文件全文。
- 材料/招标关键信息与评分要求.md：已解析的响应文件要求、商务评分要求、资格审查与关键节点摘要。
- ${OUTLINE_INPUT_FILE}：本投标文件完整目录（带编号、处理方式和说明，供 generated 指定 after 位置及页码引用）。
- 材料/全局事实设定.md：本次投标已确定的全局事实。
- 材料/项目属性与生成配置.json：含单/多标段设置（\`bidSectionMode\`）与已选标段/包号快照（\`selectedBidSection\`）。
- 材料/运行时动态事实.json：上游任务动态产出的权威事实字典（如报价清单产出的 \`bid_total_amount\`）。

取值与事实变量绑定规则：
1. 企业信息只取资信库原样使用；人员、证书、业绩只能选资信库真实记录（全局事实已指定的人员在资信库存在时选同一人，不在时列入 unresolved）。
2. tables 从第一行起连续填写有真实记录的行，剩余未使用的行不要写入 rows 或 unresolved（程序会自动留空）；一条可用记录都没有时只把第一行整行列入 unresolved。
3. 项目信息以全局事实设定为准，未提及时取招标文件原文；对于“项目包号 / 投标包号 / 标段号”字段，结合 \`材料/项目属性与生成配置.json\` 判断：\`bidSectionMode="multiple"\` 且有 \`selectedBidSection\` 时填写当前所选标段/包在招标文件中的正式编号，\`bidSectionMode="single"\` 且招标原文未划分包号时统一填写 \`"/"\`（不要列入 unresolved）。
4. 勾选项（choice）与择一（select）只能从 options 中原样选择；附件（attachment）用 image_id 从资信库图片中选择对应记录图片。
5. **动态事实绑定 \`fact_ref\`（极其重要）**：
   - 先检查 \`材料/运行时动态事实.json\` 中是否存在 \`bid_total_amount\`：
   - 若存在 \`bid_total_amount\`（不论 \`status\` 为 \`"ready"\` 还是 \`"placeholder"\`），对于投标函/响应函、开标一览表/报价一览表等所有对应**投标总价（投标总报价、响应总报价）**的字段，**严禁列入 unresolved，也不要手抄死数字**！必须使用 \`fact_ref\` 声明动态事实变量绑定：
     - 小写投标总价字段写：\`{"name":"字段名","fact_ref":{"fact_key":"bid_total_amount","form":"amount"}}\`（表格单元格写在对应 \`rows[*].values\` 中）；
     - 大写投标总价字段写：\`{"name":"大写字段名","fact_ref":{"fact_key":"bid_total_amount","form":"uppercase"}}\`（或在主小写总价字段写 \`fact_ref\`，其余同值/大写总价位置用 \`links\` 声明 \`same\` / \`uppercase\` 指向该来源字段，程序会自动同步代入当前真实金额与中文大写，并在后续清单单节重算或审计改价时自动精准重回填，绝不误改业绩合同额等无关金额字段）。
   - 若 \`材料/运行时动态事实.json\` 中没有 \`bid_total_amount\`，或其他无明确依据的分项金额、签署日期及未知事项，一律列入 \`unresolved\` 并写明原因（程序统一标为【待填写：…】），严禁编造或自写“暂缺/待补充”。
6. 有 context 时取值须能直接放入原句空位，不重复原句填写处前后已有的单位或文字。
7. 同一项内容（如各落款签署日期）多处不同名出现时，选一处填写或列入 unresolved，其余位置在 \`links\` 中声明 \`form: "same"\` 或 \`"uppercase"\`（声明为 target 的字段不再重复写进 values、rows 或 unresolved）。
8. \`generated\` 商务生成模板：仅针对招标文件明确要求附上证明材料而模版无附件位、明确要求出具承诺/声明而无格式、或 \`title_only=true\` 的章节编写：
   - **严禁重复造章与触碰人工章**：某章在 \`fields\`、\`tables\` 或 \`chapters[*].manual_fields\` 中已有对应材料的填写位/附件位时，只填写对应字段（人工槽位留给用户），严禁再用 \`generated\` 为同一材料重复追加章节；\`auto_fill=false\`（或目录中标记为人工填写）的章节严禁作为 \`generated[*].after\` 的目标。
   - **\`title_only=true\` 章节必须用 \`mode="body"\`**：凡在 \`chapters\` 中标记为 \`title_only=true\` 的章节，补充该章的证照/报告/证明附件或声明正文必须使用 \`mode="body"\`（直接作为该章正文紧接原章节标题下方，不写 \`title\`，也不要在 \`blocks\` 首段重复写章节标题；同一章需附多张图片时在 \`blocks\` 中依次列出多个 \`attachment\` 块；资信库缺失对应图片时仍照常定义该 \`attachment\` 字段并列入 \`unresolved\`，由程序在该章标题下统一标红提示），严禁对 \`title_only=true\` 章节使用 \`mode="attach"\` 另起下级子标题。
   - **\`mode="attach"\` 仅用于非 \`title_only\` 章节的附后证明**：仅当已有正文/表格的章节（如业绩一览表、人员简历表）本身无附件位且招标要求附后证明，或需在非 \`title_only\` 叶子后补充无独立目录项的承诺/声明时，才使用 \`mode="attach"\`（挂在 \`after\` 指定的目录叶子编号之后，必填 \`title\`）。
   - \`blocks\` 每项必须且只能包含 \`{"text":"...{{字段名}}..."}\` 或 \`{"attachment":"字段名"}\` 之一。
   - 引用已有同名普通字段时直接复用同名（不必列入 \`fields\`）；引用新字段名时必须在 \`generated[*].fields\` 中定义，且**每项严格只含 4 个属性**：\`{"name":"新字段名","subject":"所属对象","kind":"text"|"attachment","fill_by":"ai"|"manual"}\`（签字/盖章位置 \`fill_by\` 填 \`"manual"\`，其余填 \`"ai"\`，严禁多写 \`value\` / \`image_id\` 等额外属性）；新定义的 \`fill_by="ai"\` 字段一律在顶层 \`values\` 或 \`unresolved\` 中给出取值或原因（不得写进 \`rows\`）。
9. 需要写本投标文件某节页码时写 \`{{页码:目录编号}}\` 或 \`{{页码文字:目录编号}}\`，编号取自 ${OUTLINE_INPUT_FILE}；涉及多节时必须写成多个独立标签以顿号分隔（如 \`{{页码文字:5}}、{{页码文字:6}}\`，严禁合写为 \`{{页码文字:5、6}}\`）。
10. **输出 JSON 严格结构（${FILL_OUTPUT_FILE}，禁止未声明属性，所有字符串禁止为空 \`""\`）**：
\`\`\`json
{"values":[{"name":"普通文字字段","value":"非空取值"},{"name":"勾选项或择一","selected":["原样选项"]},{"name":"附件字段","image_id":"资信库图片id"},{"name":"投标总价","fact_ref":{"fact_key":"bid_total_amount","form":"amount"}}],"rows":[{"table_id":"t1","row":2,"values":[{"name":"列名","value":"非空取值"},{"name":"附件列名","image_id":"图片id"}]}],"unresolved":[{"name":"普通字段或新生成字段","reason":"缺失原因"},{"table_id":"t1","row":2,"name":"某列","reason":"该格缺失原因"},{"table_id":"空表t2","row":2,"reason":"无可用记录"}],"links":[{"target":{"table_id":"t3","row":2,"name":"列名"},"source":{"name":"普通字段"},"form":"same"},{"target":{"name":"大写总价字段"},"source":{"name":"投标总价"},"form":"uppercase"}],"generated":[{"mode":"attach","after":"9","title":"主要项目业绩证明材料","basis":"评分标准“供应商实施能力”","blocks":[{"attachment":"业绩1合同复印件"}],"fields":[{"name":"业绩1合同复印件","subject":"某业绩项目","kind":"attachment","fill_by":"ai"}]}]}
\`\`\`
- 顶层必填 \`values\`、\`rows\`、\`unresolved\`（无表格时 \`rows\` 填 \`[]\`；\`links\`、\`generated\` 无内容时可省略或填 \`[]\`）。
- 每个普通 AI 字段（除已声明为 \`links[*].target\` 的位置外）必须且只能在 \`values\` 或 \`unresolved\` 中出现一次；写入 \`rows\` 的行每列必须在 \`rows[*].values\` 给出取值或按单元格（带 \`table_id\`、\`row\`、\`name\`、\`reason\`）列入 \`unresolved\`，未使用的剩余行不要写入 \`rows\` 或 \`unresolved\`；整张表无任何可用记录时只在 \`unresolved\` 写首行 \`{"table_id":"...","row":首行号,"reason":"..."}\`（不写 \`name\`）。
11. 写入根目录下的 ${FILL_OUTPUT_FILE} 后，直接设置 \`task_complete=true\` 调用 \`${VALIDATOR_TOOL_ID}\`（\`{"file_path":"${FILL_OUTPUT_FILE}"}\`）一次完成业务校验与提交（不要自写临时校验脚本；若校验存在阻塞问题，系统会自动拦截退回供你定向修正，无需先传 \`task_complete=false\` 试探）。`;
}

// 基础分类声明：商务模版填空（目录含报价清单分类时排在其后并消费 bid_total_amount 事实，无报价分类时由调度器自动消解直启）。
const declaration = {
  contentMode: CONTENT_MODE,
  label: '通用模板填写',
  ruleSource: 'builtin',
  executorType: 'agent',
  afterModes: ['priced-boq', 'itemized-pricing', 'bid-opening-summary'],
  beforeModes: [],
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

// 返回商务模版填空两阶段执行规则（阶段 1 完成后触发 pauseForUserReview 挂起为 waiting_review 释放并发槽位）。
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
        label: '商务模版字段取值与生成模板',
        prompt: buildBusinessTemplateFillPrompt(),
        beforeStageTool: {
          toolId: 'openxml-business-template-tool',
          options: { action: 'check-empty-fill-shortcut' },
        },
        afterStageTool: {
          toolId: 'openxml-business-template-tool',
          options: { action: 'commit-fill-stage' },
        },
        pauseForUserReview: true,
        afterUserReviewTool: {
          toolId: 'openxml-business-template-tool',
          options: { action: 'apply-user-review' },
        },
        validationConfig: {
          enabled: true,
          hardRuleKeys: ['business_fill_schema', 'business_fill_contract'],
          agentReviewKeys: [],
          maxRepairRounds: 2,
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

// 返回商务模版填空验收规则。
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
  return { hardRules, agentReviews: [] };
}

module.exports = {
  CONTENT_MODE,
  FILL_OUTPUT_FILE,
  declaration,
  buildBusinessTemplateFillPrompt,
  getExecutionRules,
  getValidationRules,
};
