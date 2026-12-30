const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');
const {
  TEMPLATE_FIELD_CLASSIFICATION_SCHEMA,
  applyTemplateClassification,
  readTemplateLayout,
} = require('../pi/piOpenXmlTool.cjs');
const { collectRulePageChapterIds } = require('../rulePageTables.cjs');
const { collectActiveBidTemplateChapterIds } = require('../technicalPlanOutline.cjs');
const {
  COMMON_ENTITY_NAMING_RULE,
  formatCredentialImageCategories,
  sliceCandidates,
} = require('../templateExtractionTask.cjs');
const {
  buildFillUnits,
  buildTablesInput,
  collectRuleTableSpecs,
  groupTableUnits,
  inferTableExpansions,
  readGeneratedTemplates,
  renderFilledPreviewText,
  renderRulePagePreviewText,
  validateBusinessTemplateFillResult,
  validateRulePageResult,
} = require('./openxmlBusinessTemplateTool.cjs');
const {
  assertOriginalRestorationSchema,
  validateOriginalRestoration,
} = require('./originalRangeRestorerTool.cjs');
const {
  collectConsistencySubmissionIssues,
} = require('../contentGenerationConsistencyTools.cjs');

const TOOL_ID = 'business-and-rule-validator';
const FILL_OUTPUT_FILE = '商务模版填写结果.json';
const RULE_PAGE_OUTPUT_FILE = '规则表结果.json';
const OUTLINE_INPUT_FILE = '材料/投标文件目录.md';
const CHAPTER_TEXT_INPUT_FILE = '材料/本章模版正文.txt';
const CHAPTER_CANDIDATES_INPUT_FILE = '材料/本章模版候选与章节信息.json';
const BUSINESS_SUMMARY_INPUT_FILE = '材料/已编制商务章节与附件摘要.json';
const FILLED_PREVIEW_OUTPUT_FILE = '本章填值后效果预览.txt';
// 兼容既有常量导入名
const FIELDS_INPUT_FILE = CHAPTER_CANDIDATES_INPUT_FILE;
const TABLES_INPUT_FILE = CHAPTER_CANDIDATES_INPUT_FILE;
const INLINE_FILLED_PREVIEW_MAX_CHARS = 4000;
const INLINE_RULE_SPEC_MAX_CHARS = 12000;
const MAX_INLINE_VALIDATOR_ISSUES = 20;

const nonEmptyString = { type: 'string', minLength: 1 };

const FACT_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['fact_key', 'form'],
  properties: {
    fact_key: nonEmptyString,
    form: { type: 'string', enum: ['amount', 'amount_wan', 'uppercase'] },
  },
};

const FILL_VALUE_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: nonEmptyString,
    value: nonEmptyString,
    selected: { type: 'array', minItems: 1, items: nonEmptyString },
    image_id: nonEmptyString,
    fact_ref: FACT_REF_SCHEMA,
  },
};

const FILL_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: nonEmptyString,
    table_id: nonEmptyString,
    row: { type: 'integer', minimum: 1 },
  },
};

const GENERATED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['mode', 'after', 'basis', 'blocks'],
  properties: {
    mode: { type: 'string', enum: ['attach', 'body'] },
    after: nonEmptyString,
    title: nonEmptyString,
    basis: nonEmptyString,
    blocks: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { text: nonEmptyString, attachment: nonEmptyString },
      },
    },
    fields: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'subject', 'kind', 'fill_by'],
        properties: {
          name: nonEmptyString,
          subject: nonEmptyString,
          kind: { type: 'string', enum: ['text', 'attachment'] },
          fill_by: { type: 'string', enum: ['ai', 'manual'] },
        },
      },
    },
  },
};

// 规则和页码章节允许字段设为 fill_by="rule"；普通商务章节仅允许 "ai" 与 "manual"，与提示词硬约束一致。
const BUSINESS_TEMPLATE_FIELD_ITEMS_SCHEMA = {
  ...TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.fields.items,
  properties: {
    ...TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.fields.items.properties,
    fill_by: { type: 'string', enum: ['ai', 'manual'] },
  },
};

const BUSINESS_TEMPLATE_SLOT_DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['fields', 'ignored_candidate_ids'],
  properties: {
    fields: { type: 'array', items: BUSINESS_TEMPLATE_FIELD_ITEMS_SCHEMA },
    ignored_candidate_ids: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.ignored_candidate_ids,
    positions: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.positions,
    removals: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.removals,
    headings: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.headings,
    repeats: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.repeats,
    table_expansions: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.table_expansions,
  },
};

const TEMPLATE_SLOT_DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['fields', 'ignored_candidate_ids'],
  properties: {
    fields: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.fields,
    ignored_candidate_ids: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.ignored_candidate_ids,
    positions: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.positions,
    removals: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.removals,
    headings: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.headings,
    repeats: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.repeats,
    table_expansions: TEMPLATE_FIELD_CLASSIFICATION_SCHEMA.properties.table_expansions,
  },
};

const BUSINESS_FILL_DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['values', 'rows', 'unresolved'],
  properties: {
    values: { type: 'array', items: FILL_VALUE_ITEM_SCHEMA },
    rows: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['table_id', 'row', 'values'],
        properties: {
          table_id: nonEmptyString,
          row: { type: 'integer', minimum: 1 },
          values: { type: 'array', items: FILL_VALUE_ITEM_SCHEMA },
        },
      },
    },
    unresolved: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['reason'],
        properties: {
          name: nonEmptyString,
          table_id: nonEmptyString,
          row: { type: 'integer', minimum: 1 },
          reason: nonEmptyString,
        },
      },
    },
    blank: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['reason'],
        properties: {
          name: nonEmptyString,
          table_id: nonEmptyString,
          row: { type: 'integer', minimum: 1 },
          reason: nonEmptyString,
        },
      },
    },
    links: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'source', 'form'],
        properties: {
          target: FILL_REF_SCHEMA,
          source: FILL_REF_SCHEMA,
          form: { type: 'string', enum: ['same', 'uppercase'] },
        },
      },
    },
    generated: { type: 'array', items: GENERATED_SCHEMA },
  },
};

const BUSINESS_TEMPLATE_FILL_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['template', 'fill'],
  properties: {
    template: BUSINESS_TEMPLATE_SLOT_DECISION_SCHEMA,
    fill: BUSINESS_FILL_DECISION_SCHEMA,
  },
};

const RULE_PAGE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['template', 'tables', 'unresolved'],
  properties: {
    template: TEMPLATE_SLOT_DECISION_SCHEMA,
    fill: BUSINESS_FILL_DECISION_SCHEMA,
    tables: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'rows'],
        properties: {
          id: nonEmptyString,
          rebuild: { type: 'boolean' },
          columns: { type: 'array', minItems: 2, items: nonEmptyString },
          rows: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                from: { type: 'integer', minimum: 1 },
                like: { type: 'integer', minimum: 1 },
                group: nonEmptyString,
                values: { type: 'object', additionalProperties: { type: 'string' } },
              },
            },
          },
        },
      },
    },
    unresolved: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'row', 'column', 'reason'],
        properties: {
          id: nonEmptyString,
          row: { type: 'integer', minimum: 1 },
          column: nonEmptyString,
          reason: nonEmptyString,
        },
      },
    },
  },
};

const ajv = new Ajv({ allErrors: true, strict: true });
const validateUnifiedFillSchema = ajv.compile(BUSINESS_TEMPLATE_FILL_JSON_SCHEMA);
const validateLegacyFillDecisionSchema = ajv.compile(BUSINESS_FILL_DECISION_SCHEMA);
const validateRuleResultSchema = ajv.compile(RULE_PAGE_RESULT_SCHEMA);

function blockingIssue(file, message, extra = {}) {
  return { severity: 'blocking', file, message, ...extra };
}

// 构造统一的模版正文读法与 template 槽位分类规范提示词段落，供内置通用模板填写、规则页码与专项规则复用。
function buildUnifiedSlotClassificationGuide({ allowRuleFillBy = false } = {}) {
  const fillByNote = allowRuleFillBy
    ? '`fill_by` 取 `"rule"`（规则和页码章节中按招标文件逐条列出的表格待填格，或无现成表格时用 `op="table"` 指定的新建表格位置）、`"ai"`（本章表外普通项目/企业/落款待填项）或 `"manual"`（仅限签字、签名、签章、手印、仅需盖章位置）。'
    : '`fill_by` 只能取 `"ai"` 或 `"manual"`：所有文字、勾选、择一及证件/报告/证明图片附件（资信库支持栏目：' + formatCredentialImageCategories() + '）统一填 `"ai"`；`"manual"` 只用于签字、签名、签章、手印和仅需盖章的位置（严禁使用 `"rule"`）。';

  return `### 模版正文读法与 \`template\` 槽位定义规范
1. **通读 \`${CHAPTER_TEXT_INPUT_FILE}\` 与 \`${CHAPTER_CANDIDATES_INPUT_FILE}\`**：
   - 正文每行格式为 \`定位号  文字\`：\`〔c_…〕\` 为预扫描识别的通用格式初始候选（下划线、空单元格、表格纯省略号与空数据样板行纯数字序号、标签后空位、勾选项等），\`␣\` 表示连续空格中的一个空格，\`⇥\` 表示制表符，\`⏎\` 表示段内换行（锚点可省略），标有 \`〔不可标记〕\` 的段落不能补充位置或删除文字；每章首行给出 \`chapter_id\` 与默认标题段。
   - **候选全覆盖硬要求**：\`${CHAPTER_CANDIDATES_INPUT_FILE}\` 中 \`candidates\` 列出的每一个 \`candidate_id\`，必须且只能归入 \`template.fields[*].candidate_ids\` 或 \`template.ignored_candidate_ids\` 之一（纯标题空壳章无候选时填 \`"fields": [], "ignored_candidate_ids": []\`；写完结果 JSON 后直接调用 \`${TOOL_ID}\` 即可自动精确核验全部候选 ID 的覆盖与重复，严禁在 \`bash\` 中另写 \`_check.js\`、\`node -e\` 等临时脚本自查候选集合）。
2. **补充槽位 \`template.positions\`（查漏补缺，解决普通空格、括号提示、缺失附件位）**：
   - 预扫描只识别通用视觉格式，不按业务关键词猜测；只为本轮需要填入信息、标待填写、挂载证明或人工签章的位置（例如 \`￥␣␣␣元\` 这类无下划线普通空格、\`（填写…）\` / \`（姓名）\` 等非下划线括号提示、标签后无空位、写有“复印件附后/粘贴扫描件”等材料说明的附件位置）补充 \`positions\` 并归入 \`fields\`；确定留空（\`blank\`）的不适用区域不要额外建槽，更不得用 \`op="span"\` 覆盖原表固定文字（如 \`第至页\`）后再标 \`blank\` 清空导致原句残缺：
     - \`op="span"\`：替换一段原文或普通空格（如 \`{"id":"p1","at":"b12","op":"span","before":"￥","text":"␣","after":"元"}\`；连续空格 \`␣\` 或下划线 \`_\` 不论多少个只写一个，程序自动整段匹配）；拆散的“____年__月__日”将原候选放入 \`ignored_candidate_ids\` 后用 \`span\` 合并为一个日期字段（如 \`"text":"_年_月_日"\` 或 \`"␣年␣月␣日"\`）；空位后紧接重复词尾（如 \`_项目\`）用 \`span\` 一并包入字段避免填出“项目项目”；**原文已有固定标签（如 \`地址：\`、\`电话：\`）时不要用 \`span\` 把标签一起替换进字段值，应保留原标签改用 \`op="insert"\` 在冒号后插空位**；
     - \`op="insert"\`：无空位处插入（\`before\` 表示插在该文本之后，\`after\` 表示插在该文本之前，唯一定位，不写 \`text\`）；
     - \`op="choose"\`：从原文并列备选中择一（如封面 \`正本（副本）\`，\`text\` 覆盖备选原文，\`options\` 照抄各备选项）；
     - \`op="attachment"\`：在写有材料名称或“附后/粘贴”说明的单元格或段落（\`at\`）之后插入图片附件槽（纯标题空壳章 \`title_only=true\` 不要补 \`attachment\`，改在 \`fill.generated\` 中用 \`mode="body"\` 挂载）；${allowRuleFillBy ? '\n     - 规则表单元格内的文字占位同样支持 `op="span"` / `op="insert"` 并设为 `fill_by="rule"`；\n     - `op="table"`：规则和页码章节无现成表格时，指向编制说明顶层段落（或标题段）新建规则表，对应字段设 `fill_by="rule"`。' : ''}
3. **清理格式说明 \`template.removals\` 与章节标题 \`template.headings\`**：
   - \`removals\`：导出时需删除的非投标格式说明文字（如空位旁 \`（姓名）\` 提示、\`以下为格式要求\` 等不写 \`kind\`；章节标题前原有的 \`附件1：\`、\`格式二\`、\`一、\` 等原有编号写 \`"kind": "heading-number"\`）。**保守删改原则**：法定声明正文、承诺条款、致函抬头、表注一律保留，严禁把声明句中的谓语或关键否定/肯定词删掉！
   - \`headings\`：默认标题段正确时不必填写；默认标题段误认了长说明句或无合适短标题段时写 \`{"chapter_id":"章节ID","at":"正确顶层段落定位号或null"}\`。
4. **字段命名与列表动态扩行（\`template.fields\` / \`template.table_expansions\` / \`template.repeats\`）**：
   - 每个字段写 \`{"name":"主体+属性","subject":"所属对象完整称谓","fill_by":...,"candidate_ids":["c_...或p_..."]}\`（单个合并附件位需连放多张图时才用 \`"parts":[{"name":"子图1","subject":"...","fill_by":"ai"},{"name":"子图2","subject":"...","fill_by":"ai"}]\` 拆分；同一字段多处位置合并写在同一个字段的 \`candidate_ids\` 中，字段名在 \`template.fields\` 中唯一）。
   - ${COMMON_ENTITY_NAMING_RULE}
   - ${fillByNote}
   - **多行清单表与自动动态扩行**：表格同一列各数据行使用**同一个字段名**（表名或行主体 + 列名，不加行号；\`${CHAPTER_CANDIDATES_INPUT_FILE}\` 的 \`candidates\` 已直接给出每个表格候选的 \`table_id\`、\`row_number\`、\`column_number\`，请直接按相同 \`table_id + column_number\` 聚合同一列各数据行的 \`candidate_ids\`，切勿把同一行的不同列合并到同一个字段）。若原 Word 表格预印的数据空行数少于实际要填的数据条数（例如原表只印了 1 行空行 \`row=2\`，实际需填 23 行 \`row=2..24\`）：你只需将原表已有的样板数据行（空数据样板行首列的纯数字序号如 \`1\` 已由预扫描标出候选，直接归入“序号”列字段；若因同行预印其他文字未自动标出则用 \`op="span"\` 补建）归类为列字段，然后在 \`fill.rows\` 中按 \`{"table_id":"t...","row":2,"values":[{"name":"列名","value":"取值"}]}\` 从 \`row=2\` 连续填到 \`row=24\`（也可显式声明 \`template.table_expansions: [{"table_id":"t...","template_row":2,"row_count":23}]\`，程序会自动将样板行无损克隆扩展至所需行数并保留表底合计/签章行）！
   - 段落式重复条目（如“1. 标的…”“2. 标的…”）在 \`template.repeats\` 中按 \`{"entries":[{"from":"b10","to":"b12"},{"from":"b13","to":"b15"}]}\`（\`entries\` 至少 2 项，第 1 组重复条目在 \`fill.rows\` 中的 \`table_id\` 固定为 \`"e1"\`、第 2 组为 \`"e2"\`）标出各条起止定位号，未使用的多余示例条目导出时自动删除。`;
}

// 解析单段 fill 对象（兼容直接校验纯 fill 结构的单元测试）。
function parseFillResult(content, outputFile = FILL_OUTPUT_FILE) {
  let payload;
  try {
    payload = JSON.parse(String(content || '').replace(/^\uFEFF/, '').trim());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { payload: null, issues: [blockingIssue(outputFile, `${outputFile} 不是合法 JSON：${error.message}`)] };
  }
  const target = payload && typeof payload === 'object' && payload.fill && payload.template ? payload.fill : payload;
  if (!validateLegacyFillDecisionSchema(target)) {
    return {
      payload: null,
      issues: validateLegacyFillDecisionSchema.errors.map(item => blockingIssue(outputFile, `${outputFile} 结构无效：${item.instancePath || '/'} ${item.message}`, { path: item.instancePath || '/' })),
    };
  }
  return { payload: target, issues: [] };
}

// 兼容纯 fill 输入的同步校验入口。
function checkBusinessTemplateFillResult(content, units, imageIds, outline, scope = null, runtimeFacts = {}, fileNames = {}) {
  const parsed = parseFillResult(content, fileNames.outputFile || FILL_OUTPUT_FILE);
  if (!parsed.payload) return { value: null, issues: parsed.issues, minimumGoal: '结果文件是完整有效 JSON，结构符合 Schema。' };
  return validateBusinessTemplateFillResult(parsed.payload, units, imageIds, outline, scope, runtimeFacts, fileNames);
}

// 兼容纯规则表输入的同步校验入口。
function checkRulePageResult(content, specs, outline, options = {}) {
  const outputFile = options.outputFile || RULE_PAGE_OUTPUT_FILE;
  let payload;
  try {
    payload = JSON.parse(String(content || '').replace(/^\uFEFF/, '').trim());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { value: null, issues: [blockingIssue(outputFile, `${outputFile} 不是合法 JSON：${error.message}`)], minimumGoal: '结果文件是完整有效 JSON，结构符合 Schema。' };
  }
  if (!Array.isArray(payload?.tables) || !Array.isArray(payload?.unresolved)) {
    return {
      value: null,
      issues: [blockingIssue(outputFile, `${outputFile} 缺少 tables 或 unresolved 数组`)],
      minimumGoal: '结果文件是完整有效 JSON，结构符合 Schema。',
    };
  }
  return validateRulePageResult(payload, specs, outline, options);
}

// 在工作区临时目录运行 C# 沙盒 apply-template-fields，校验槽位与扩行可执行性并产出临时字段定义与版式。
async function runScopedTemplateSandbox({
  workspaceStore,
  openXmlHelperService,
  selections,
  scopeChapterIds,
  readLayout = false,
  signal,
}) {
  const token = crypto.randomUUID();
  const relDir = path.posix.join(path.posix.dirname(workspaceStore.getBidTemplateRelativePath()), '.tmp-validate', token);
  const absDir = workspaceStore.resolveWorkspaceFilePath(relDir);
  const outDocxRel = path.posix.join(relDir, 'scoped-template.docx');
  const outFieldsRel = path.posix.join(relDir, 'scoped-fields.json');
  const outFieldsAbs = workspaceStore.resolveWorkspaceFilePath(outFieldsRel);
  fs.mkdirSync(absDir, { recursive: true });
  try {
    const applied = await applyTemplateClassification({
      openXmlHelperService,
      selections,
      input: workspaceStore.getBidTemplateSourceRelativePath(),
      output: outDocxRel,
      fieldsOutput: outFieldsRel,
      scopeChapterIds,
      signal,
    });
    const definitions = JSON.parse(fs.readFileSync(outFieldsAbs, 'utf8'));
    const layout = readLayout
      ? await readTemplateLayout({ openXmlHelperService, input: outDocxRel, signal })
      : null;
    return {
      definitions,
      previewText: applied.previewText,
      layout,
    };
  } finally {
    fs.rmSync(absDir, { recursive: true, force: true });
  }
}

// 一体化校验商务模版 { template, fill }（自动推导动态扩行 + C# 沙盒试写校验 + 填值完整性校验 + 渲染真实填后效果预览）。
async function validateUnifiedBusinessFillContract({
  rawContent,
  sessionWorkspaceDir,
  workspaceStore,
  openXmlHelperService,
  catalog,
  targetNodeIds,
  ruleId,
  mode,
  signal,
}) {
  let payload;
  try {
    payload = JSON.parse(String(rawContent || '').replace(/^\uFEFF/, '').trim());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { value: null, issues: [blockingIssue(FILL_OUTPUT_FILE, `${FILL_OUTPUT_FILE} 不是合法 JSON：${error.message}`)] };
  }
  if (!validateUnifiedFillSchema(payload)) {
    return {
      value: null,
      issues: validateUnifiedFillSchema.errors.map(item => blockingIssue(
        FILL_OUTPUT_FILE,
        `${FILL_OUTPUT_FILE} 结构无效：${item.instancePath || '/'} ${item.message}`,
        { path: item.instancePath || '/' },
      )),
    };
  }

  if ((payload.template.fields || []).some(f => f.fill_by === 'rule')) {
    return {
      value: null,
      issues: [blockingIssue(FILL_OUTPUT_FILE, '商务模版填写任务中 template.fields[*].fill_by 只能是 "ai" 或 "manual"，禁止使用 "rule"')],
    };
  }

  const scan = workspaceStore.readBidTemplateScan();
  const { outline, leaves } = catalog.read('outline.tree');
  const ruleLeafIdSet = new Set(
    (leaves || []).filter(({ item }) => item.content_mode === 'rule-page').map(({ item }) => item.id),
  );
  const nonRuleChapterIdSet = new Set(
    (scan.chapters || [])
      .filter(ch => !ch.rule_page && !ruleLeafIdSet.has(ch.id))
      .map(ch => ch.id),
  );
  const activeTemplateChapterIds = collectActiveBidTemplateChapterIds(scan, outline);
  const scopedIds = (Array.isArray(targetNodeIds) && targetNodeIds.length
    ? targetNodeIds
    : activeTemplateChapterIds
  ).filter(id => nonRuleChapterIdSet.has(id));
  const slicedScan = sliceCandidates(scan, scopedIds);
  const effectiveTemplate = inferTableExpansions(payload.template, payload.fill, slicedScan.candidates);

  const hasGenerated = Array.isArray(payload.fill?.generated) && payload.fill.generated.length > 0;
  let sandbox;
  try {
    sandbox = await runScopedTemplateSandbox({
      workspaceStore,
      openXmlHelperService,
      selections: effectiveTemplate,
      scopeChapterIds: scopedIds,
      readLayout: hasGenerated,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      value: null,
      issues: [blockingIssue(FILL_OUTPUT_FILE, `template 槽位分类或动态扩行无法执行：${error.message || String(error)}`)],
    };
  }

  const scanChapterMap = new Map((scan.chapters || []).map(ch => [ch.id, ch]));
  const scopedSet = new Set(scopedIds);
  const sandboxBlocks = sandbox.layout?.blocks || null;
  const scopedChapters = (sandbox.definitions.chapters || [])
    .filter(ch => scopedSet.has(ch.id))
    .map(ch => ({
      ...ch,
      has_body_content: scanChapterMap.get(ch.id)?.has_body_content,
      ...(sandboxBlocks ? { blocks: sandboxBlocks.filter(b => b.index >= ch.start_block && b.index < ch.end_block) } : {}),
    }));
  const tempScope = {
    template: sandbox.definitions,
    chapters: scopedChapters,
    fields: sandbox.definitions.fields || [],
  };
  const units = buildFillUnits(tempScope.fields);
  const imageIds = catalog.read('credentials.library').imageIds;
  const runtimeFacts = catalog.read('runtime.facts');
  const generatedIdPrefix = `g_${crypto.createHash('sha1').update(scopedIds.slice().sort().join(',')).digest('hex').slice(0, 6)}_`;

  const fillReport = validateBusinessTemplateFillResult(
    payload.fill,
    units,
    imageIds,
    outline,
    tempScope,
    runtimeFacts,
    {
      outputFile: FILL_OUTPUT_FILE,
      outlineInputFile: OUTLINE_INPUT_FILE,
      fieldsInputFile: CHAPTER_CANDIDATES_INPUT_FILE,
      generatedIdPrefix,
      targetNodeIds: scopedIds,
      ruleId,
      mode,
      activeTemplateChapterIds,
    },
  );

  const issues = [...fillReport.issues];
  if (issues.some(item => item.severity === 'blocking')) {
    const referencedTableIds = new Set();
    for (const r of payload.fill?.rows || []) if (r?.table_id) referencedTableIds.add(r.table_id);
    for (const u of payload.fill?.unresolved || []) if (u?.table_id) referencedTableIds.add(u.table_id);
    for (const b of payload.fill?.blank || []) if (b?.table_id) referencedTableIds.add(b.table_id);
    for (const l of payload.fill?.links || []) {
      if (l?.target?.table_id) referencedTableIds.add(l.target.table_id);
      if (l?.source?.table_id) referencedTableIds.add(l.source.table_id);
    }
    const recognizedTables = groupTableUnits(units);
    const missingTableIds = [...referencedTableIds].filter(tid => !recognizedTables.has(tid));
    if (missingTableIds.length > 0) {
      const scalarTableFields = new Map();
      for (const f of tempScope.fields) {
        if (f.fill_by !== 'ai' || !f.table_id || recognizedTables.has(f.table_id)) continue;
        if (!scalarTableFields.has(f.table_id)) scalarTableFields.set(f.table_id, new Set());
        scalarTableFields.get(f.table_id).add(f.name);
      }
      for (const tid of missingTableIds) {
        const singleRowNames = scalarTableFields.get(tid);
        if (singleRowNames?.size) {
          const sampleNames = [...singleRowNames].slice(0, 5).join('、');
          issues.push(blockingIssue(
            FILL_OUTPUT_FILE,
            `表格 ${tid} 结构诊断：该表中的字段（${sampleNames}${singleRowNames.size > 5 ? ' 等' : ''}）在 template.fields 中各自仅覆盖了单行候选，因此被识别为普通单值标量字段（fill.values）而非多行清单表（fill.rows）。多行清单表必须按“列”建字段——请按 ${CHAPTER_CANDIDATES_INPUT_FILE} 中 candidates 的 table_id + column_number 将同一列各数据行的 candidate_ids 归入同一个列字段名，切勿按行把不同列合并到同一字段。`,
          ));
        }
      }
      const recognizedSummary = recognizedTables.size > 0
        ? [...recognizedTables.values()].map((tbl) => {
            const rows = [...tbl.rows].sort((a, b) => a - b);
            const rowSpan = rows.length > 1 ? `${rows[0]}..${rows[rows.length - 1]}` : String(rows[0] || '');
            const cols = [...tbl.columns.keys()].slice(0, 6).join('、');
            return `${tbl.table_id}（行 ${rowSpan}，列：${cols}${tbl.columns.size > 6 ? ' 等' : ''}）`;
          }).join('；')
        : '无';
      issues.push(blockingIssue(
        FILL_OUTPUT_FILE,
        `当前 template.fields 已识别出的多行清单表/重复条目组：${recognizedSummary}。`,
      ));
    }
  }

  let filledPreviewText = '';
  if (fillReport.value) {
    filledPreviewText = renderFilledPreviewText({
      previewText: sandbox.previewText,
      fields: tempScope.fields,
      entries: fillReport.value.entries,
      generated: fillReport.value.generated,
      outline,
    });
    if (sessionWorkspaceDir && fs.existsSync(sessionWorkspaceDir)) {
      fs.writeFileSync(path.join(sessionWorkspaceDir, FILLED_PREVIEW_OUTPUT_FILE), filledPreviewText, 'utf8');
    }
  }

  return {
    value: fillReport.value
      ? {
          template: effectiveTemplate,
          fill: payload.fill,
          entries: fillReport.value.entries,
          generated: fillReport.value.generated,
          stats: fillReport.value.stats,
          filledPreviewText,
        }
      : null,
    issues,
    filledPreviewText,
    minimumGoal: fillReport.minimumGoal,
  };
}

// 一体化校验规则和页码 { template, fill?, tables, unresolved }（C# 沙盒生成规则表规格 T1…Tn + 表外字段校验 + 行模型与页码引用校验）。
async function validateUnifiedRulePageContract({
  rawContent,
  sessionWorkspaceDir,
  workspaceStore,
  openXmlHelperService,
  catalog,
  targetNodeIds,
  signal,
}) {
  let payload;
  try {
    payload = JSON.parse(String(rawContent || '').replace(/^\uFEFF/, '').trim());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { value: null, issues: [blockingIssue(RULE_PAGE_OUTPUT_FILE, `${RULE_PAGE_OUTPUT_FILE} 不是合法 JSON：${error.message}`)] };
  }
  if (!validateRuleResultSchema(payload)) {
    return {
      value: null,
      issues: validateRuleResultSchema.errors.map(item => blockingIssue(
        RULE_PAGE_OUTPUT_FILE,
        `${RULE_PAGE_OUTPUT_FILE} 结构无效：${item.instancePath || '/'} ${item.message}`,
        { path: item.instancePath || '/' },
      )),
    };
  }

  const scan = workspaceStore.readBidTemplateScan();
  const { outline } = catalog.read('outline.tree');
  const analysis = catalog.read('tender.analysis');
  const allRuleChapterIds = collectRulePageChapterIds(outline, scan);
  const scopedIds = Array.isArray(targetNodeIds) && targetNodeIds.length
    ? targetNodeIds.filter(id => allRuleChapterIds.includes(id))
    : allRuleChapterIds;
  const slicedScan = sliceCandidates(scan, scopedIds);
  const effectiveFill = payload.fill || { values: [], rows: [], unresolved: [] };
  const effectiveTemplate = inferTableExpansions(payload.template, effectiveFill, slicedScan.candidates);

  let sandbox;
  try {
    sandbox = await runScopedTemplateSandbox({
      workspaceStore,
      openXmlHelperService,
      selections: effectiveTemplate,
      scopeChapterIds: scopedIds,
      readLayout: true,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      value: null,
      issues: [blockingIssue(RULE_PAGE_OUTPUT_FILE, `template 槽位分类无法执行：${error.message || String(error)}`)],
    };
  }

  const scopedSet = new Set(scopedIds);
  const chaptersWithBlocks = (sandbox.definitions.chapters || [])
    .filter(ch => scopedSet.has(ch.id))
    .map(ch => ({
      ...ch,
      blocks: (sandbox.layout?.blocks || []).filter(b => b.index >= ch.start_block && b.index < ch.end_block),
    }));
  const tempScope = {
    template: sandbox.definitions,
    layout: sandbox.layout,
    chapters: chaptersWithBlocks,
    fields: sandbox.definitions.fields || [],
  };

  const issues = [];
  const extraUnits = buildFillUnits(tempScope.fields);
  const hasExplicitFill = Boolean(
    effectiveFill.values?.length
    || effectiveFill.rows?.length
    || effectiveFill.unresolved?.length
    || effectiveFill.blank?.length
    || effectiveFill.links?.length
    || effectiveFill.generated?.length,
  );
  let fillHasBlocking = false;
  let extraEntries = {};
  if (extraUnits.length > 0 || hasExplicitFill) {
    const fillReport = validateBusinessTemplateFillResult(
      effectiveFill,
      extraUnits,
      catalog.read('credentials.library').imageIds,
      outline,
      tempScope,
      catalog.read('runtime.facts'),
      {
        outputFile: RULE_PAGE_OUTPUT_FILE,
        outlineInputFile: OUTLINE_INPUT_FILE,
        fieldsInputFile: CHAPTER_CANDIDATES_INPUT_FILE,
        targetNodeIds: scopedIds,
        ruleId: 'rule-page',
      },
    );
    issues.push(...fillReport.issues);
    fillHasBlocking = fillReport.issues.some(i => i.severity === 'blocking');
    if (fillReport.value?.entries) extraEntries = fillReport.value.entries;
  }

  const specs = collectRuleTableSpecs(tempScope, outline);
  const fullTablesInput = buildTablesInput(specs, analysis.scoringReferences);
  if (sessionWorkspaceDir && fs.existsSync(sessionWorkspaceDir)) {
    fs.writeFileSync(
      path.join(sessionWorkspaceDir, '识别出的规则表规格.json'),
      `${JSON.stringify(fullTablesInput, null, 2)}\n`,
      'utf8',
    );
  }

  let ruleSpecProbe = null;
  if (specs.length > 0 && !(payload.tables || []).length && !(payload.unresolved || []).length && !(hasExplicitFill && fillHasBlocking)) {
    const fullProbeTables = fullTablesInput.tables.map(({ chapter_text: _chapterText, ...rest }) => rest);
    const extraAiFields = extraUnits.map(unit => ({
      name: unit.name,
      subject: unit.subject,
      kind: unit.kind,
      ...(unit.table_id ? { table_id: unit.table_id, row: unit.row } : {}),
    }));
    if (JSON.stringify(fullProbeTables).length <= INLINE_RULE_SPEC_MAX_CHARS) {
      ruleSpecProbe = {
        inline_complete: true,
        spec_file: '识别出的规则表规格.json',
        extra_ai_fields: extraAiFields,
        tables: fullProbeTables,
      };
    } else {
      ruleSpecProbe = {
        inline_complete: false,
        spec_file: '识别出的规则表规格.json',
        extra_ai_fields: extraAiFields,
        tables: fullProbeTables.map((tbl) => {
          if (tbl.kind !== 'list' || !Array.isArray(tbl.template_rows) || tbl.template_rows.length <= 10) return tbl;
          const shapeMap = new Map();
          for (const row of tbl.template_rows) {
            const key = JSON.stringify({ cells: row.cells, fill: row.fill || [] });
            const cur = shapeMap.get(key);
            if (cur) cur.rows.push(row.row);
            else shapeMap.set(key, { cells: row.cells, fill: row.fill || [], rows: [row.row] });
          }
          return {
            id: tbl.id,
            chapter: tbl.chapter,
            kind: tbl.kind,
            basis: tbl.basis,
            row_count: tbl.template_rows.length,
            row_shapes: [...shapeMap.values()],
            sample_rows: [...tbl.template_rows.slice(0, 8), ...tbl.template_rows.slice(-2)],
          };
        }),
      };
    }
  }

  const ruleReport = validateRulePageResult(
    { tables: payload.tables, unresolved: payload.unresolved },
    specs,
    outline,
    {
      outputFile: RULE_PAGE_OUTPUT_FILE,
      tablesInputFile: '识别出的规则表规格.json',
      outlineInputFile: OUTLINE_INPUT_FILE,
    },
  );
  issues.push(...ruleReport.issues);
  if (ruleReport.issues.length > 0 && specs.length > 0) {
    const specHint = specs.map((s) => {
      if (s.kind === 'new') return `${s.id}（${s.chapter}，kind=new 新建表：${s.name}）`;
      const rowDesc = (s.rows || []).slice(0, 6).map(r => `第${r.row}行 cells=[${r.cells.map(c => c.label).join(', ')}] fill=[${r.cells.filter(c => c.fill).map(c => c.label).join(', ')}]`).join('；');
      return `${s.id}（${s.chapter}，kind=list 共${s.rows.length}行：${rowDesc}）`;
    }).join(' | ');
    issues.push(blockingIssue(
      RULE_PAGE_OUTPUT_FILE,
      `当前 template 识别出的规则表规格如下（完整明细已写入工作区 识别出的规则表规格.json）：${specHint}`,
    ));
  }

  const blocked = issues.some(i => i.severity === 'blocking');
  // 按识别出的 specs 确定顺序重排并记录章内规则表序号，避免 AI 乱序提交（如 [T2, T1]）导致汇总时跨表串位。
  const payloadTableById = new Map((payload.tables || []).map(t => [t.id, t]));
  const chapterSpecCounters = new Map();
  const rawTablesWithNode = [];
  for (const spec of specs) {
    const nodeId = spec.node_id || scopedIds[0] || null;
    const chapterSpecIndex = chapterSpecCounters.get(nodeId) || 0;
    chapterSpecCounters.set(nodeId, chapterSpecIndex + 1);
    const matched = payloadTableById.get(spec.id);
    if (!matched) continue;
    rawTablesWithNode.push({
      ...matched,
      node_id: nodeId,
      source_spec_id: spec.id,
      chapter_spec_index: chapterSpecIndex,
    });
  }

  let filledPreviewText = '';
  if (!blocked && ruleReport.value) {
    filledPreviewText = renderRulePagePreviewText({
      specs,
      tables: ruleReport.value.tables,
      outline,
      previewText: sandbox.previewText,
      fields: tempScope.fields,
      entries: extraEntries,
    });
    if (sessionWorkspaceDir && fs.existsSync(sessionWorkspaceDir)) {
      fs.writeFileSync(path.join(sessionWorkspaceDir, FILLED_PREVIEW_OUTPUT_FILE), filledPreviewText, 'utf8');
    }
  }

  return {
    value: blocked || !ruleReport.value
      ? null
      : {
          template: effectiveTemplate,
          fill: effectiveFill,
          tables: ruleReport.value.tables,
          rawTables: rawTablesWithNode,
          rawUnresolved: payload.unresolved || [],
          stats: ruleReport.value.stats,
          filledPreviewText,
        },
    issues,
    filledPreviewText,
    minimumGoal: ruleReport.minimumGoal,
    ...(ruleSpecProbe ? { ruleSpecProbe } : {}),
  };
}

// 核验会话工作区 .tool-invocations.json 中是否已包含全部必调工具成功调用凭证。
function verifyMustInvokeTools(sessionWorkspaceDir, mustInvokeTools = []) {
  if (!mustInvokeTools?.length) return [];
  const file = path.join(sessionWorkspaceDir, '.tool-invocations.json');
  const invoked = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const missing = mustInvokeTools.filter(toolId => !invoked[toolId]);
  return missing.map(toolId => ({
    severity: 'blocking',
    type: 'missing-tool-invocation',
    message: `本阶段要求必须调用确定性工具 ${toolId}，尚未检测到成功调用记录，禁止跳过工具由模型心算或手拼结果`,
  }));
}

// 核验会话工作区 .produced-facts.json 中是否已产出全部必需动态事实。
function verifyRequiredProducedFacts(sessionWorkspaceDir, requiredFacts = []) {
  if (!requiredFacts?.length) return { facts: {}, issues: [] };
  const file = path.join(sessionWorkspaceDir, '.produced-facts.json');
  const facts = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const issues = requiredFacts
    .filter(factKey => !facts[factKey])
    .map(factKey => ({
      severity: 'blocking',
      type: 'missing-produced-fact',
      message: `本阶段必须产出动态事实 ${factKey}（请按规则调用对应计算工具生成）`,
    }));
  return { facts, issues };
}

// 按业务契约类型预备挂载自检工具与阶段验收共用的异步业务校验器（内置单阶段 SHA-256 内容缓存，避免同一未改动 JSON 重复启动 C# 沙盒）。
async function prepareBusinessValidationHandler({
  kind,
  catalog,
  workspaceStore,
  openXmlHelperService,
  targetNodeIds = null,
  ruleId = null,
  mode = 'normal',
  signal,
}) {
  let outputFile = '';
  let runValidate = null;
  if (kind === 'business-fill') {
    outputFile = FILL_OUTPUT_FILE;
    runValidate = (content, sessionWorkspaceDir = '') => validateUnifiedBusinessFillContract({
      rawContent: content,
      sessionWorkspaceDir,
      workspaceStore,
      openXmlHelperService,
      catalog,
      targetNodeIds,
      ruleId,
      mode,
      signal,
    });
  } else if (kind === 'rule-page') {
    outputFile = RULE_PAGE_OUTPUT_FILE;
    runValidate = (content, sessionWorkspaceDir = '') => validateUnifiedRulePageContract({
      rawContent: content,
      sessionWorkspaceDir,
      workspaceStore,
      openXmlHelperService,
      catalog,
      targetNodeIds,
      signal,
    });
  } else {
    return null;
  }

  let lastSha256 = '';
  let lastReport = null;
  return {
    outputFile,
    async validate(content, sessionWorkspaceDir = '') {
      const normalized = String(content || '');
      const sha256 = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
      if (lastReport && sha256 === lastSha256) {
        if (lastReport.filledPreviewText && sessionWorkspaceDir && fs.existsSync(sessionWorkspaceDir)) {
          const previewPath = path.join(sessionWorkspaceDir, FILLED_PREVIEW_OUTPUT_FILE);
          if (!fs.existsSync(previewPath)) {
            fs.writeFileSync(previewPath, lastReport.filledPreviewText, 'utf8');
          }
        }
        return lastReport;
      }
      const report = await runValidate(normalized, sessionWorkspaceDir);
      lastSha256 = sha256;
      lastReport = report;
      return report;
    },
  };
}

// 统一按规则声明的 businessValidationKind 分发执行业务专属契约核验（支持异步 C# 沙盒校验）。
async function validateBusinessContract({
  kind,
  parsedJsonSchemas = {},
  sessionWorkspaceDir,
  catalog,
  projectContext,
  targetNodeIds = [],
  businessHandler = null,
  consistencyState = null,
}) {
  const issues = [];
  let value = null;
  if (!kind) return { issues, value };

  if (kind === 'ai-planning') {
    const planDoc = parsedJsonSchemas.ai_planning_schema;
    if (!planDoc) return { issues, value };
    const targetFile = '任务/基础编排.json';
    const expectedIds = new Set((projectContext?.targetNodes || []).map(n => n.id));
    const kbIds = new Set(
      (catalog.read('knowledge.selected').references || [])
        .flatMap(ref => (ref.items || []).map(it => `${ref.document.id}::${it.id}`)),
    );
    const seen = new Set();
    for (const entry of planDoc.plans || []) {
      if (!expectedIds.has(entry.id)) {
        issues.push({ severity: 'blocking', file: targetFile, message: `包含非本次目标 AI 小节 ID：${entry.id}` });
      } else if (seen.has(entry.id)) {
        issues.push({ severity: 'blocking', file: targetFile, message: `重复提交目标小节 ID：${entry.id}` });
      }
      seen.add(entry.id);
      if (entry.content_plan.table.needed && !entry.content_plan.table.purpose.trim()) {
        issues.push({ severity: 'blocking', file: targetFile, message: `小节 ${entry.id} 勾选需要表格但未填写 purpose` });
      }
      for (const kid of entry.content_plan.knowledge.item_ids || []) {
        if (kbIds.size > 0 && !kbIds.has(kid)) {
          issues.push({ severity: 'blocking', file: targetFile, message: `小节 ${entry.id} 引用了不存在的知识库条目 ID：${kid}` });
        }
      }
    }
    for (const reqId of expectedIds) {
      if (!seen.has(reqId)) {
        issues.push({ severity: 'blocking', file: targetFile, message: `缺少目标小节编排项：${reqId}` });
      }
    }
    if (!issues.length) value = { plans: planDoc.plans };
    return { issues, value };
  }

  if (kind === 'original-restoration') {
    const outPath = path.join(sessionWorkspaceDir, 'original-restore-result.json');
    if (fs.existsSync(outPath) && fs.readFileSync(outPath, 'utf8').trim()) {
      try {
        const raw = fs.readFileSync(outPath, 'utf8').replace(/^\uFEFF/, '').trim();
        const parsed = assertOriginalRestorationSchema(JSON.parse(raw));
        const orig = catalog.read('uploads.original_plan');
        value = validateOriginalRestoration(parsed, {
          source: orig.source,
          allowedNodeIds: new Set(targetNodeIds),
          coveredRanges: [],
        });
      } catch (err) {
        const msgs = Array.isArray(err.issues) ? err.issues : [err.message];
        for (const m of msgs) {
          issues.push({ severity: 'blocking', file: 'original-restore-result.json', message: m });
        }
      }
    }
    return { issues, value };
  }

  if ((kind === 'business-fill' || kind === 'rule-page') && businessHandler) {
    const outPath = path.join(sessionWorkspaceDir, businessHandler.outputFile);
    if (fs.existsSync(outPath) && fs.readFileSync(outPath, 'utf8').trim()) {
      const report = await businessHandler.validate(fs.readFileSync(outPath, 'utf8'), sessionWorkspaceDir);
      issues.push(...report.issues);
      if (report.value) value = report.value;
    }
    return { issues, value };
  }

  if (kind === 'consistency-audit') {
    if (!consistencyState?.submission && consistencyState?.status !== 'completed') {
      issues.push({
        severity: 'blocking',
        message: '一致性审计尚未调用 complete-consistency-round 工具提交审计结论，请调用该工具并设置 task_complete=true。',
      });
      return { issues, value };
    }
    if (consistencyState?.submission) {
      const subIssues = collectConsistencySubmissionIssues(
        sessionWorkspaceDir,
        consistencyState,
        catalog?.getContentBodyDir?.() || sessionWorkspaceDir,
      );
      issues.push(...subIssues);
    }
    return { issues, value };
  }

  return { issues, value };
}

// 创建挂载给商务模版填空或规则页码会话的自检工具（仅校验正式目标结果文件，短预览直接内联，长预览写盘按需读取）。
function createAgentTool({ Type, sessionWorkspaceDir, getBusinessValidationHandler, recordInvocation }) {
  return {
    name: TOOL_ID,
    label: '校验商务填写或规则页码结果',
    description: `使用与提交验收完全一致的 C# 沙盒与业务契约校验当前工作区的正式结果 JSON（${FILL_OUTPUT_FILE} 或 ${RULE_PAGE_OUTPUT_FILE}，禁止传入临时探测文件），自动写出填值后真实效果预览（${FILLED_PREVIEW_OUTPUT_FILE}）。`,
    parameters: Type.Object({
      file_path: Type.Optional(Type.String({ description: '可选正式结果文件路径（须与当前任务目标结果文件名一致，省略时自动定位目标结果文件）' })),
    }, { additionalProperties: false }),
    async execute(_callId, params) {
      const handler = typeof getBusinessValidationHandler === 'function' ? getBusinessValidationHandler() : null;
      if (!handler) {
        const payload = { valid: false, blocking_count: 1, quality_count: 0, issues: [{ severity: 'blocking', message: '当前阶段未配置业务校验上下文' }] };
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
      }
      const rawFile = String(params?.file_path || '').trim();
      const normalizedRel = rawFile
        ? path.relative(sessionWorkspaceDir, path.resolve(sessionWorkspaceDir, rawFile)).replace(/\\/g, '/')
        : handler.outputFile;
      if (normalizedRel !== handler.outputFile) {
        const payload = {
          valid: false,
          blocking_count: 1,
          quality_count: 0,
          issues: [{
            severity: 'blocking',
            message: `仅允许校验当前阶段正式结果文件 ${handler.outputFile}（禁止传入临时探测文件 ${rawFile}），请直接将完整结果写入 ${handler.outputFile} 后调用校验。`,
          }],
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
      }
      const targetFile = handler.outputFile;
      const targetPath = path.join(sessionWorkspaceDir, targetFile);
      if (!fs.existsSync(targetPath) || !fs.readFileSync(targetPath, 'utf8').trim()) {
        const payload = {
          valid: false,
          blocking_count: 1,
          quality_count: 0,
          issues: [{ severity: 'blocking', message: `${targetFile} 不存在或为空，请先写入完整结果 JSON。` }],
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
      }
      const report = await handler.validate(fs.readFileSync(targetPath, 'utf8'), sessionWorkspaceDir);
      const blocking = report.issues.filter(item => item.severity === 'blocking');
      const quality = report.issues.filter(item => item.severity !== 'blocking');
      const valid = Boolean(report.value) && blocking.length === 0 && quality.length === 0;
      recordInvocation?.(TOOL_ID, { file: targetFile, valid });
      if (!valid && report.ruleSpecProbe) {
        const probePayload = {
          valid: false,
          probe_passed: true,
          spec_file: report.ruleSpecProbe.spec_file,
          rule_spec: report.ruleSpecProbe,
          message: `第 1 步 template 槽位沙盒校验已通过，已生成精确的规则表列规格（见 rule_spec${report.ruleSpecProbe.inline_complete ? '，已完整内联无需再读规格文件' : `，超长预印表完整行明细可按行分段读取 ${report.ruleSpecProbe.spec_file}`}）。请进入第 2 步：按各表 basis 定向读取所需材料，一次性补齐 tables、unresolved${report.ruleSpecProbe.extra_ai_fields.length ? ' 及表外 extra_ai_fields 对应的顶层 fill' : ''} 写入 ${targetFile}，并设置 task_complete=true 调用本工具提交。`,
        };
        return { content: [{ type: 'text', text: JSON.stringify(probePayload, null, 2) }], details: probePayload };
      }
      const previewText = report.filledPreviewText || '';
      const inlinePreview = Boolean(valid && previewText && previewText.length <= INLINE_FILLED_PREVIEW_MAX_CHARS);
      const rawIssues = report.issues.map(item => ({ severity: item.severity, message: item.message }));
      const foldedIssues = rawIssues.length <= MAX_INLINE_VALIDATOR_ISSUES
        ? rawIssues
        : [
            ...rawIssues.slice(0, 18),
            {
              severity: blocking.length > 0 ? 'blocking' : 'quality',
              message: `其余 ${rawIssues.length - MAX_INLINE_VALIDATOR_ISSUES} 项同类问题已折叠（当前共 ${blocking.length} 项阻塞问题、${quality.length} 项质量提示），请对照上述问题与下方表格规格一次性批量修正。`,
            },
            ...rawIssues.slice(-2),
          ];
      const payload = {
        valid,
        blocking_count: blocking.length,
        quality_count: quality.length,
        ...(report.value?.stats ? { stats: report.value.stats } : {}),
        ...(previewText ? { filled_preview_path: FILLED_PREVIEW_OUTPUT_FILE, filled_preview_chars: previewText.length } : {}),
        ...(inlinePreview ? { filled_preview_text: previewText } : {}),
        issues: foldedIssues,
        message: valid
          ? (previewText
              ? `硬契约校验全部通过，已生成 ${FILLED_PREVIEW_OUTPUT_FILE}${inlinePreview ? '（已在 filled_preview_text 中返回全文）' : `（共 ${previewText.length} 字符，为节省上下文未在工具返回中重复内联，请直接用 read 读取 ${FILLED_PREVIEW_OUTPUT_FILE} 核对）`}，请核对填值后效果无误后结束。`
              : '校验全部通过，可直接结束任务。')
          : `发现 ${blocking.length} 项阻塞问题、${quality.length} 项质量提示，请按 issues 修正。`,
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: { ...payload, filled_preview_text: undefined } };
    },
  };
}

module.exports = {
  TOOL_ID,
  FILL_OUTPUT_FILE,
  RULE_PAGE_OUTPUT_FILE,
  OUTLINE_INPUT_FILE,
  CHAPTER_TEXT_INPUT_FILE,
  CHAPTER_CANDIDATES_INPUT_FILE,
  BUSINESS_SUMMARY_INPUT_FILE,
  FILLED_PREVIEW_OUTPUT_FILE,
  FIELDS_INPUT_FILE,
  TABLES_INPUT_FILE,
  TEMPLATE_SLOT_DECISION_SCHEMA,
  BUSINESS_FILL_DECISION_SCHEMA,
  BUSINESS_TEMPLATE_FILL_JSON_SCHEMA,
  RULE_PAGE_RESULT_SCHEMA,
  buildUnifiedSlotClassificationGuide,
  parseFillResult,
  readGeneratedTemplates,
  validateBusinessTemplateFillResult,
  checkBusinessTemplateFillResult,
  validateRulePageResult,
  checkRulePageResult,
  validateUnifiedBusinessFillContract,
  validateUnifiedRulePageContract,
  assertOriginalRestorationSchema,
  validateOriginalRestoration,
  verifyMustInvokeTools,
  verifyRequiredProducedFacts,
  prepareBusinessValidationHandler,
  validateBusinessContract,
  createAgentTool,
};
