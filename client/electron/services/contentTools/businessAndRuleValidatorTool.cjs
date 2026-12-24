const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');
const { convertAgentPageRefs, isRuleField, numberedNodes } = require('../rulePageTables.cjs');
const { collectActiveBidTemplateChapterIds, collectOutlineLeaves, numberOutline } = require('../technicalPlanOutline.cjs');
const { toChineseAmount } = require('./boqPriceCalculatorTool.cjs');
const {
  FILL_VALUE_KEYS,
  OPTION_KINDS,
  buildFillUnits,
  collectLayoutFieldIds,
  collectRuleTableSpecs,
  groupTableUnits,
  isTitleOnlyChapter,
  loadBusinessFillScope,
  unitLabel,
  rowLabel,
  resolveFactRefDisplayValue,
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
const FIELDS_INPUT_FILE = '材料/商务模版待填字段.json';
const TABLES_INPUT_FILE = '材料/规则表.json';

const nonEmptyString = { type: 'string', minLength: 1 };

const FACT_REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['fact_key', 'form'],
  properties: {
    fact_key: nonEmptyString,
    form: { enum: ['amount', 'uppercase'] },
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
    mode: { enum: ['attach', 'body'] },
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
          kind: { enum: ['text', 'attachment'] },
          fill_by: { enum: ['ai', 'manual'] },
        },
      },
    },
  },
};

const BUSINESS_TEMPLATE_FILL_JSON_SCHEMA = {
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
          form: { enum: ['same', 'uppercase'] },
        },
      },
    },
    generated: { type: 'array', items: GENERATED_SCHEMA },
  },
};

const RULE_PAGE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['tables', 'unresolved'],
  properties: {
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
const validateFillSchema = ajv.compile(BUSINESS_TEMPLATE_FILL_JSON_SCHEMA);
const validateRuleResultSchema = ajv.compile(RULE_PAGE_RESULT_SCHEMA);
const GENERATED_FIELD_PATTERN = /\{\{\s*(?!页码)([^{}]+?)\s*\}\}/g;

function textOf(value) {
  return String(value ?? '').trim();
}

function blockingIssue(file, message, extra = {}) {
  return { severity: 'blocking', file, message, ...extra };
}

function qualityIssue(file, message, extra = {}) {
  return { severity: 'quality', file, message, ...extra };
}

// 解析并校验商务模版填写结果 JSON Schema。
function parseFillResult(content, outputFile = FILL_OUTPUT_FILE) {
  let payload;
  try {
    payload = JSON.parse(String(content || '').replace(/^\uFEFF/, '').trim());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { payload: null, issues: [blockingIssue(outputFile, `${outputFile} 不是合法 JSON：${error.message}`)] };
  }
  if (!validateFillSchema(payload)) {
    return {
      payload: null,
      issues: validateFillSchema.errors.map(item => blockingIssue(outputFile, `${outputFile} 结构无效：${item.instancePath || '/'} ${item.message}`, { path: item.instancePath || '/' })),
    };
  }
  return { payload, issues: [] };
}

// 校验并展开商务生成模板章节与新定义字段。
function readGeneratedTemplates(items = [], scope, outline, pageNodes, issues, {
  outputFile = FILL_OUTPUT_FILE,
  outlineInputFile = '投标文件目录.md',
  fieldsInputFile = '商务模版待填字段.json',
  generatedIdPrefix = 'g',
  targetNodeIds = null,
  ruleId = null,
  mode = 'normal',
  activeTemplateChapterIds = null,
} = {}) {
  const leaves = new Map(collectOutlineLeaves(numberOutline(outline)).map(({ item }) => [item.number, item]));
  const scopedTargetSet = Array.isArray(targetNodeIds) && targetNodeIds.length
    ? new Set(targetNodeIds.map(id => String(id).trim()).filter(Boolean))
    : null;
  const activeTemplateSet = Array.isArray(activeTemplateChapterIds) && activeTemplateChapterIds.length
    ? new Set(activeTemplateChapterIds)
    : null;
  const strictSelfScope = Boolean(scopedTargetSet && (mode === 'single-section' || (ruleId && ruleId !== 'template-fill')));
  const scopeChapters = new Map((scope.chapters || []).map(chapter => [chapter.id, chapter]));
  const scopeFieldsById = new Map((scope.fields || []).map(field => [field.id, field]));
  const existing = new Map();
  for (const field of scope.fields || []) {
    if (!field.table_id && !isRuleField(field) && !existing.has(field.name)) existing.set(field.name, field);
  }
  const defined = new Map();
  for (const item of items) {
    for (const field of item.fields || []) {
      const name = field.name.trim();
      const same = existing.get(name);
      if (same && same.kind !== field.kind) {
        issues.push(blockingIssue(outputFile, `generated 的字段“${name}”与模版中的同名字段类型不同（模版为 ${same.kind}），同名字段类型必须一致`));
      }
      if (!defined.has(name)) defined.set(name, { name, subject: field.subject.trim(), kind: field.kind, fill_by: field.fill_by });
    }
  }
  const definitionOf = (name) => {
    const field = existing.get(name);
    return field ? { name, subject: field.subject, kind: field.kind, fill_by: field.fill_by } : defined.get(name);
  };
  const chapters = [];
  const fields = [];
  items.forEach((item, index) => {
    const label = `generated 第 ${index + 1} 项${item.title ? `“${item.title.trim()}”` : ''}`;
    const node = leaves.get(item.after.trim());
    const chapter = node ? scopeChapters.get(node.id) : null;
    const chapterAttachmentNames = new Set();
    if (chapter && Array.isArray(chapter.blocks)) {
      for (const fieldId of collectLayoutFieldIds(chapter.blocks)) {
        const field = scopeFieldsById.get(fieldId);
        if (field?.kind === 'attachment') chapterAttachmentNames.add(field.name);
      }
    }
    let section = item.title?.trim() || '';
    if (!node) {
      issues.push(blockingIssue(outputFile, `${label} 的 after“${item.after}”不是 ${outlineInputFile} 中的目录叶子编号`));
    } else {
      const isManualChapter = node.content_mode === 'manual-fill' || chapter?.auto_fill === false;
      const hasLoadedBlocks = Boolean(chapter && Array.isArray(chapter.blocks));
      const chapterTitleOnly = hasLoadedBlocks && isTitleOnlyChapter(chapter.blocks);
      if (isManualChapter) {
        issues.push(blockingIssue(outputFile, `${label} 的 after“${item.after}”（${node.title}）是人工填写章节，不得向人工填写章节挂载 generated 商务生成模板`));
      } else if (strictSelfScope && !scopedTargetSet.has(node.id)) {
        issues.push(blockingIssue(outputFile, `${label} 的 after“${item.after}”（${node.title}）不在当前任务负责的目标章节范围内，仅允许挂载在当前目标章节下`));
      } else if (scopedTargetSet && ruleId === 'template-fill' && !scopedTargetSet.has(node.id) && activeTemplateSet?.has(node.id)) {
        issues.push(blockingIssue(outputFile, `${label} 的 after“${item.after}”（${node.title}）由独立专项商务指南负责，请勿在通用模板填写中跨任务挂载`));
      } else if (item.mode === 'body') {
        if (!chapter) {
          issues.push(blockingIssue(outputFile, `${label} 是 body，after“${item.after}”须是商务模版章节（见 ${fieldsInputFile} 的 chapters）`));
        } else {
          if (hasLoadedBlocks && !chapterTitleOnly) {
            issues.push(blockingIssue(outputFile, `${label} 的 after“${item.after}”（${chapter.title}）已有正文或待填字段（非 title_only），请直接填写其既有字段，确需在其后附加额外证明材料时使用 mode="attach"`));
          }
          section = chapter.title;
        }
      } else if (item.mode === 'attach' && chapterTitleOnly) {
        issues.push(blockingIssue(outputFile, `${label} 的 after“${item.after}”（${chapter.title}）在 ${fieldsInputFile} 中为 title_only=true（仅有标题无正文），补充该章正文或附件材料必须使用 mode="body"（不写 title），禁止使用 mode="attach" 另建下级子标题`));
      }
    }
    if (item.mode === 'attach' && !item.title) issues.push(blockingIssue(outputFile, `${label} 是 attach，必须写 title`));
    const addField = (name, kind) => {
      const definition = definitionOf(name);
      if (!definition) {
        issues.push(blockingIssue(outputFile, `${label} 的“${name}”既不是模版中已有的字段，也没有在 fields 中定义`));
        return null;
      }
      if (definition.kind !== kind) {
        issues.push(blockingIssue(outputFile, `${label} 的“${name}”是${definition.kind === 'attachment' ? '附件' : definition.kind === 'text' ? '文字字段' : '勾选项或择一'}，${kind === 'attachment' ? 'attachment 只能引用附件字段' : '文字段中只能引用文字字段'}`));
        return null;
      }
      const id = `${generatedIdPrefix}${String(fields.length + 1).padStart(4, '0')}`;
      fields.push({ id, name, subject: definition.subject, section, fill_by: definition.fill_by, kind, generated: true });
      return id;
    };
    const blocks = item.blocks.map((block, blockIndex) => {
      if (Object.hasOwn(block, 'text') === Object.hasOwn(block, 'attachment')) {
        issues.push(blockingIssue(outputFile, `${label} 的 blocks 第 ${blockIndex + 1} 项必须且只能写 text 或 attachment 之一`));
        return { segments: [] };
      }
      if (block.attachment) {
        const attachmentName = block.attachment.trim();
        if (chapterAttachmentNames.has(attachmentName)) {
          issues.push(blockingIssue(outputFile, `${label} 引用的附件“${attachmentName}”在章节“${chapter.title}”原模版中已有附件槽位，填写该字段即可自动回填至本章，请勿通过 generated 重复追加`));
        }
        const id = addField(attachmentName, 'attachment');
        return { segments: id ? [{ field_id: id }] : [] };
      }
      const segments = [];
      const pushText = (text) => {
        if (!text) return;
        const converted = convertAgentPageRefs(text, pageNodes, outlineInputFile);
        for (const problem of converted.problems) issues.push(blockingIssue(outputFile, `${label}：${problem}`));
        segments.push({ text: converted.value });
      };
      let last = 0;
      const text = block.text.replace(/\r\n?/g, '\n');
      for (const match of text.matchAll(GENERATED_FIELD_PATTERN)) {
        pushText(text.slice(last, match.index));
        const id = addField(match[1].trim(), 'text');
        if (id) segments.push({ field_id: id });
        last = match.index + match[0].length;
      }
      pushText(text.slice(last));
      return { segments };
    });
    chapters.push({
      id: crypto.randomUUID(),
      mode: item.mode,
      after: node?.id,
      basis: item.basis.trim(),
      ...(item.mode === 'attach' && item.title ? { title: item.title.trim() } : {}),
      section,
      blocks,
    });
  });
  return { chapters, fields };
}

// 逐项核对商务填写覆盖范围、选填留空 blank、选项、图片、联动与动态事实绑定 fact_ref（同时代入真实显示值 value）。
function validateBusinessTemplateFillResult(payload, units, imageIds = new Set(), outline = [], scope = null, runtimeFacts = {}, fileNames = {}) {
  const outputFile = fileNames.outputFile || FILL_OUTPUT_FILE;
  const outlineInputFile = fileNames.outlineInputFile || '投标文件目录.md';
  const fieldsInputFile = fileNames.fieldsInputFile || '商务模版待填字段.json';
  const generatedIdPrefix = fileNames.generatedIdPrefix
    || (Array.isArray(fileNames.targetNodeIds) && fileNames.targetNodeIds.length
      ? `g_${crypto.createHash('sha1').update(fileNames.targetNodeIds.map(id => String(id).trim()).filter(Boolean).sort().join(',')).digest('hex').slice(0, 6)}_`
      : 'g');
  const issues = [];
  const pageNodes = numberedNodes(outline);
  const generated = readGeneratedTemplates(payload.generated, scope || { fields: [], chapters: [] }, outline, pageNodes, issues, {
    outputFile,
    outlineInputFile,
    fieldsInputFile,
    generatedIdPrefix,
    targetNodeIds: fileNames.targetNodeIds,
    ruleId: fileNames.ruleId,
    mode: fileNames.mode,
    activeTemplateChapterIds: fileNames.activeTemplateChapterIds,
  });
  if (scope && generated.fields.length) units = buildFillUnits([...scope.fields, ...generated.fields]);
  const scalars = new Map(units.filter(unit => !unit.table_id).map(unit => [unit.name, unit]));
  const tables = groupTableUnits(units);
  const decided = new Map();
  const entries = {};
  const unresolved = [];
  const usedRows = new Map([...tables.keys()].map(id => [id, new Set()]));
  const wholeRows = new Map([...tables.keys()].map(id => [id, new Set()]));
  const wholeBlankRows = new Map([...tables.keys()].map(id => [id, new Set()]));
  const cellUnresolved = [];
  const cellBlank = [];
  let filledCount = 0;
  let blankRowCount = 0;

  function decide(unit, label, decision) {
    if (decided.has(unit.key)) {
      issues.push(blockingIssue(outputFile, `${label} 重复出现`));
      return;
    }
    decided.set(unit.key, decision);
    if (decision.blank) {
      for (const id of unit.field_ids) entries[id] = { blank: true };
      return;
    }
    if (decision.reason) {
      unresolved.push({ label: unitLabel(unit), reason: decision.reason });
      for (const id of unit.field_ids) entries[id] = { unresolved_reason: decision.reason, ...(decision.fact_ref ? { fact_ref: decision.fact_ref } : {}) };
      return;
    }
    filledCount += 1;
    for (const id of unit.field_ids) entries[id] = { ...decision };
  }

  function checkValue(unit, item, label) {
    if (Object.hasOwn(item, 'fact_ref')) {
      if (unit.kind !== 'text') {
        issues.push(blockingIssue(outputFile, `${label} 不是文字字段，不能绑定 fact_ref`));
        return null;
      }
      if (Object.hasOwn(item, 'selected') || Object.hasOwn(item, 'image_id')) {
        issues.push(blockingIssue(outputFile, `${label} 声明 fact_ref 时不能同时填写 selected 或 image_id`));
        return null;
      }
      const { fact_key, form } = item.fact_ref;
      const fact = runtimeFacts?.[fact_key];
      if (!fact) {
        issues.push(blockingIssue(outputFile, `${label} 引用的动态事实 ${fact_key} 在当前材料中不存在`));
        return null;
      }
      const resolved = resolveFactRefDisplayValue(item.fact_ref, runtimeFacts);
      if (!resolved) {
        issues.push(blockingIssue(outputFile, `${label} 无法从动态事实 ${fact_key} 解析显示值`));
        return null;
      }
      return {
        value: resolved,
        fact_ref: { fact_key, form },
      };
    }

    const provided = FILL_VALUE_KEYS.filter(key => Object.hasOwn(item, key));
    if (provided.length !== 1) {
      issues.push(blockingIssue(outputFile, `${label} 必须且只能填写 value、selected、image_id 或 fact_ref 之一`));
      return null;
    }
    const hasValue = provided[0] === 'value';
    const hasSelected = provided[0] === 'selected';
    if (unit.kind === 'attachment') {
      if (provided[0] !== 'image_id') {
        issues.push(blockingIssue(outputFile, `${label} 是附件，必须用 image_id 从资信库图片中选择`));
        return null;
      }
      if (!imageIds.has(item.image_id)) {
        issues.push(blockingIssue(outputFile, `${label} 的图片 ${item.image_id} 不在资信库中`));
        return null;
      }
      return { image_id: item.image_id };
    }
    if (OPTION_KINDS.has(unit.kind)) {
      if (!hasSelected) {
        issues.push(blockingIssue(outputFile, `${label} 是${unit.kind === 'select' ? '择一' : '勾选项'}，必须用 selected 从 options 中选择`));
        return null;
      }
      const selected = [...new Set(item.selected.map(option => option.trim()))];
      const invalid = selected.filter(option => !unit.options.includes(option));
      if (invalid.length) {
        issues.push(blockingIssue(outputFile, `${label} 的选项不在 options 中：${invalid.join('、')}；可选：${unit.options.join('、')}`));
        return null;
      }
      if (unit.kind === 'select' && selected.length !== 1) {
        issues.push(blockingIssue(outputFile, `${label} 是择一，selected 只能写一项`));
        return null;
      }
      return { selected };
    }
    if (!hasValue) {
      issues.push(blockingIssue(outputFile, `${label} 是文字字段，必须用 value 填写`));
      return null;
    }
    const converted = convertAgentPageRefs(item.value.replace(/\r\n?/g, '\n'), pageNodes, outlineInputFile);
    for (const problem of converted.problems) issues.push(blockingIssue(outputFile, `${label}：${problem}`));
    return converted.problems.length ? null : { value: converted.value };
  }

  function findTable(tableId, row, context) {
    const table = tables.get(tableId);
    if (!table) {
      issues.push(blockingIssue(outputFile, `${context}：未知表格 ${tableId}`));
      return null;
    }
    if (!table.rows.has(row)) {
      issues.push(blockingIssue(outputFile, `${context}：表格 ${tableId} 没有第 ${row} 行`));
      return null;
    }
    return table;
  }

  for (const item of payload.values) {
    const unit = scalars.get(item.name);
    if (!unit) {
      issues.push(blockingIssue(outputFile, `values 中的“${item.name}”不是普通待填字段${tables.size ? '（表格列请写在 rows 中）' : ''}`));
      continue;
    }
    const decision = checkValue(unit, item, `“${item.name}”`);
    if (decision) decide(unit, `“${item.name}”`, decision);
  }

  for (const rowItem of payload.rows) {
    const table = findTable(rowItem.table_id, rowItem.row, 'rows');
    if (!table) continue;
    usedRows.get(rowItem.table_id).add(rowItem.row);
    for (const item of rowItem.values) {
      const label = `${rowLabel(table, rowItem.row)}“${item.name}”`;
      if (!table.columns.has(item.name)) {
        issues.push(blockingIssue(outputFile, `${label} 不是该表格的列`));
        continue;
      }
      const unit = table.cells.get(`${rowItem.row}\u0000${item.name}`);
      if (!unit) continue;
      const decision = checkValue(unit, item, label);
      if (decision) decide(unit, label, decision);
    }
  }

  for (const item of payload.unresolved) {
    const reason = item.reason.trim();
    if (!Object.hasOwn(item, 'table_id') && !Object.hasOwn(item, 'row')) {
      const unit = item.name ? scalars.get(item.name) : null;
      if (!unit) {
        issues.push(blockingIssue(outputFile, item.name ? `unresolved 中的“${item.name}”不是普通待填字段` : 'unresolved 中有缺少 name 的普通字段'));
        continue;
      }
      decide(unit, `“${item.name}”`, { reason });
      continue;
    }
    if (!Object.hasOwn(item, 'table_id') || !Object.hasOwn(item, 'row')) {
      issues.push(blockingIssue(outputFile, 'unresolved 中的表格项必须同时填写 table_id 和 row'));
      continue;
    }
    const table = findTable(item.table_id, item.row, 'unresolved');
    if (!table) continue;
    if (item.name) {
      const label = `${rowLabel(table, item.row)}“${item.name}”`;
      if (!table.columns.has(item.name)) {
        issues.push(blockingIssue(outputFile, `${label} 不是该表格的列`));
        continue;
      }
      cellUnresolved.push({ table, item, label, reason });
      continue;
    }
    wholeRows.get(item.table_id).add(item.row);
    for (const unit of [...table.cells.values()].filter(cell => cell.row === item.row)) {
      decide(unit, `${rowLabel(table, item.row)}“${unit.name}”`, { reason });
    }
  }

  for (const { table, item, label, reason } of cellUnresolved) {
    if (!usedRows.get(table.table_id).has(item.row)) {
      issues.push(blockingIssue(outputFile, `${label} 所在行没有写入 rows；单元格 unresolved 只用于已填写的行，未使用的行不要写入，程序会留空`));
      continue;
    }
    const unit = table.cells.get(`${item.row}\u0000${item.name}`);
    if (unit) decide(unit, label, { reason });
  }

  for (const item of payload.blank || []) {
    if (!Object.hasOwn(item, 'table_id') && !Object.hasOwn(item, 'row')) {
      const unit = item.name ? scalars.get(item.name) : null;
      if (!unit) {
        issues.push(blockingIssue(outputFile, item.name ? `blank 中的“${item.name}”不是普通待填字段` : 'blank 中有缺少 name 的普通字段'));
        continue;
      }
      decide(unit, `“${item.name}”`, { blank: true });
      continue;
    }
    if (!Object.hasOwn(item, 'table_id') || !Object.hasOwn(item, 'row')) {
      issues.push(blockingIssue(outputFile, 'blank 中的表格项必须同时填写 table_id 和 row'));
      continue;
    }
    const table = findTable(item.table_id, item.row, 'blank');
    if (!table) continue;
    if (item.name) {
      const label = `${rowLabel(table, item.row)}“${item.name}”`;
      if (!table.columns.has(item.name)) {
        issues.push(blockingIssue(outputFile, `${label} 不是该表格的列`));
        continue;
      }
      cellBlank.push({ table, item, label });
      continue;
    }
    wholeBlankRows.get(item.table_id).add(item.row);
    blankRowCount += 1;
    for (const unit of [...table.cells.values()].filter(cell => cell.row === item.row)) {
      decide(unit, `${rowLabel(table, item.row)}“${unit.name}”`, { blank: true });
    }
  }

  for (const { table, item, label } of cellBlank) {
    if (!usedRows.get(table.table_id).has(item.row)) {
      issues.push(blockingIssue(outputFile, `${label} 所在行没有写入 rows；单元格 blank 只用于已填写的行，未使用的行不要写入，程序会留空`));
      continue;
    }
    const unit = table.cells.get(`${item.row}\u0000${item.name}`);
    if (unit) decide(unit, label, { blank: true });
  }

  function findLinkUnit(ref, context) {
    if (!Object.hasOwn(ref, 'table_id') && !Object.hasOwn(ref, 'row')) {
      const unit = scalars.get(ref.name);
      if (!unit) issues.push(blockingIssue(outputFile, `${context}“${ref.name}”不是普通待填字段`));
      return unit || null;
    }
    if (!Object.hasOwn(ref, 'table_id') || !Object.hasOwn(ref, 'row')) {
      issues.push(blockingIssue(outputFile, `${context}引用表格格子时必须同时填写 table_id 和 row`));
      return null;
    }
    const table = findTable(ref.table_id, ref.row, context);
    if (!table) return null;
    const unit = table.cells.get(`${ref.row}\u0000${ref.name}`);
    if (!unit) {
      issues.push(blockingIssue(outputFile, `${context}${rowLabel(table, ref.row)}没有“${ref.name}”`));
      return null;
    }
    if (!usedRows.get(table.table_id).has(ref.row)) {
      issues.push(blockingIssue(outputFile, `${context}${rowLabel(table, ref.row)}没有写入 rows；联动只用于已填写的行`));
      return null;
    }
    return unit;
  }

  const links = (payload.links || []).map((item, index) => ({
    item,
    label: `links 第 ${index + 1} 项`,
    target: findLinkUnit(item.target, `links 第 ${index + 1} 项 target：`),
    source: findLinkUnit(item.source, `links 第 ${index + 1} 项 source：`),
  }));
  const linkTargets = new Set(links.map(link => link.target?.key).filter(Boolean));
  for (const { item, label, target, source } of links) {
    if (!target || !source) continue;
    if (target.kind !== 'text' || source.kind !== 'text') {
      issues.push(blockingIssue(outputFile, `${label}：target 和 source 都只能是文字字段`));
      continue;
    }
    if (target.key === source.key) {
      issues.push(blockingIssue(outputFile, `${label}：target 和 source 是同一个位置`));
      continue;
    }
    if (linkTargets.has(source.key)) {
      issues.push(blockingIssue(outputFile, `${label}：source“${unitLabel(source)}”是另一条 links 的 target，请改为指向其来源`));
      continue;
    }
    if (decided.has(target.key)) {
      issues.push(blockingIssue(outputFile, `${label}：“${unitLabel(target)}”已声明联动，不要再写入 values、rows 的值、blank 或 unresolved`));
      continue;
    }
    const link = { source: source.field_ids[0], form: item.form };
    const sourceDecision = decided.get(source.key);
    if (sourceDecision?.blank) {
      decided.set(target.key, { blank: true });
      for (const id of target.field_ids) entries[id] = { link, blank: true };
      continue;
    }
    const sourceValue = sourceDecision?.value;
    const derivedFactRef = sourceDecision?.fact_ref
      ? {
          fact_key: sourceDecision.fact_ref.fact_key,
          form: item.form === 'uppercase' ? 'uppercase' : sourceDecision.fact_ref.form,
        }
      : null;
    const derivedFactValue = derivedFactRef ? resolveFactRefDisplayValue(derivedFactRef, runtimeFacts) : null;
    const uppercaseValue = item.form === 'uppercase' && sourceValue ? (derivedFactValue || toChineseAmount(sourceValue)) : null;
    const copied = item.form === 'same' && sourceValue
      ? { value: derivedFactValue || sourceValue, ...(derivedFactRef ? { fact_ref: derivedFactRef } : {}) }
      : uppercaseValue
        ? { value: uppercaseValue, ...(derivedFactRef ? { fact_ref: derivedFactRef } : {}) }
        : null;
    const reason = item.form === 'same' ? `随“${unitLabel(source)}”填写` : `按“${unitLabel(source)}”换算大写`;
    decided.set(target.key, copied || { reason });
    if (copied) filledCount += 1;
    else unresolved.push({ label: unitLabel(target), reason });
    for (const id of target.field_ids) entries[id] = { link, ...(copied || { unresolved_reason: reason }) };
  }

  for (const unit of units.filter(item => !item.table_id && !decided.has(item.key))) {
    issues.push(blockingIssue(outputFile, `“${unit.name}” 尚未填写、列入 blank 或列入 unresolved`));
  }

  for (const table of tables.values()) {
    const orderedRows = [...table.rows].sort((a, b) => a - b);
    const used = usedRows.get(table.table_id);
    const whole = wholeRows.get(table.table_id);
    const wholeBlank = wholeBlankRows.get(table.table_id);
    if (!used.size && !whole.size && !wholeBlank.size) {
      issues.push(blockingIssue(outputFile, `表格 ${table.table_id} 一行都没有填写；没有可用记录时，把第 ${orderedRows[0]} 行整行列入 unresolved（非必填选填表无适用项时可列入 blank）`));
    }
    const usedOrdered = [...used].sort((a, b) => a - b);
    if (usedOrdered.some((row, index) => row !== orderedRows[index])) {
      issues.push(qualityIssue(outputFile, `表格 ${table.table_id} 已填写的行应从第 ${orderedRows[0]} 行起连续使用，当前为第 ${usedOrdered.join('、')} 行`));
    }
    if (whole.size && (used.size || wholeBlank.size || [...whole].some(row => row !== orderedRows[0]))) {
      issues.push(qualityIssue(outputFile, `表格 ${table.table_id} 的整行 unresolved 只用于没有任何记录时的第 ${orderedRows[0]} 行；未使用的行不要写入，程序会留空`));
    }
    if (wholeBlank.size && (used.size || whole.size || [...wholeBlank].some(row => row !== orderedRows[0]))) {
      issues.push(qualityIssue(outputFile, `表格 ${table.table_id} 的整行 blank 只用于整表不适用或无选填记录时的第 ${orderedRows[0]} 行；未使用的行不要写入，程序会留空`));
    }
    for (const row of orderedRows) {
      const cells = [...table.cells.values()].filter(cell => cell.row === row);
      if (used.has(row)) {
        const missing = cells.filter(cell => !decided.has(cell.key)).map(cell => cell.name);
        if (missing.length) issues.push(blockingIssue(outputFile, `${rowLabel(table, row)}缺少：${missing.join('、')}，请填写取值或按单元格列入 blank / unresolved`));
        continue;
      }
      if (whole.has(row) || wholeBlank.has(row)) continue;
      blankRowCount += 1;
      for (const cell of cells) {
        for (const id of cell.field_ids) entries[id] = { blank: true };
      }
    }
  }

  const blocked = issues.some(issue => issue.severity === 'blocking');
  return {
    value: blocked ? null : {
      entries,
      generated,
      stats: { field_count: units.length, filled_count: filledCount, unresolved, blank_row_count: blankRowCount },
    },
    issues,
    minimumGoal: '结果文件是完整有效 JSON；每个普通字段（含商务生成模板中的新字段）和已写入 rows 的表格行都有取值或列入 unresolved；文字、勾选项、附件及 fact_ref 合法；商务生成模板的放置位置和引用的字段有效。',
  };
}

// 商务模版填写结果统一校验入口。
function checkBusinessTemplateFillResult(content, units, imageIds, outline, scope = null, runtimeFacts = {}, fileNames = {}) {
  const parsed = parseFillResult(content, fileNames.outputFile || FILL_OUTPUT_FILE);
  if (!parsed.payload) return { value: null, issues: parsed.issues, minimumGoal: '结果文件是完整有效 JSON，结构符合 Schema。' };
  return validateBusinessTemplateFillResult(parsed.payload, units, imageIds, outline, scope, runtimeFacts, fileNames);
}

// 逐表核对规则和页码编制结果的表格覆盖、from/like 行锚点递增与页码引用目录编号合法性。
function validateRulePageResult(payload, specs, outline, {
  outputFile = RULE_PAGE_OUTPUT_FILE,
  tablesInputFile = '规则表.json',
  outlineInputFile = '投标文件目录.md',
} = {}) {
  const issues = [];
  const nodes = numberedNodes(outline);
  const specIds = new Set(specs.map(spec => spec.id));
  for (const table of payload.tables) {
    if (!specIds.has(table.id)) issues.push(blockingIssue(outputFile, `表格 ${table.id} 不在 ${tablesInputFile} 中`));
  }
  for (const item of payload.unresolved) {
    if (!specIds.has(item.id)) issues.push(blockingIssue(outputFile, `unresolved 中的表格 ${item.id} 不在 ${tablesInputFile} 中`));
  }
  const convertCell = (value, label) => {
    const converted = convertAgentPageRefs(value, nodes, outlineInputFile);
    for (const problem of converted.problems) issues.push(blockingIssue(outputFile, `${label}：${problem}`));
    return converted.value;
  };

  const tables = [];
  const unresolved = [];
  let rowCount = 0;
  for (const spec of specs) {
    const matched = payload.tables.filter(table => table.id === spec.id);
    if (matched.length !== 1) {
      issues.push(blockingIssue(outputFile, matched.length ? `表格 ${spec.id} 出现了 ${matched.length} 次` : `缺少表格 ${spec.id}（${spec.chapter}）`));
      continue;
    }
    const table = matched[0];
    const reasons = new Map(payload.unresolved
      .filter(item => item.id === spec.id)
      .map(item => [`${item.row}\u0000${item.column}`, item.reason]));
    const resolveCell = (raw, required, rowIndex, name, rowLbl) => {
      const cellLabel = `${rowLbl}“${name}”`;
      if (textOf(raw)) return convertCell(String(raw), cellLabel);
      if (!required) return '';
      const reason = reasons.get(`${rowIndex + 1}\u0000${name}`);
      if (!reason) {
        issues.push(blockingIssue(outputFile, `${cellLabel}没有取值，请填写或列入 unresolved`));
        return '';
      }
      unresolved.push({ label: `${spec.chapter} 第 ${rowIndex + 1} 行 ${name}`, reason });
      return `【待填写：${reason}】`;
    };
    if (spec.kind === 'new' && table.rebuild) issues.push(blockingIssue(outputFile, `表格 ${spec.id} 是新建表，不写 rebuild`));
    const ownColumns = spec.kind === 'new' || table.rebuild === true;
    let rows;
    if (ownColumns) {
      const columns = table.columns;
      if (!columns?.length) {
        issues.push(blockingIssue(outputFile, `表格 ${spec.id} 是${spec.kind === 'new' ? '新建表' : '重建表'}，必须给出 columns（至少两列）`));
        continue;
      }
      if (new Set(columns).size !== columns.length) {
        issues.push(blockingIssue(outputFile, `表格 ${spec.id} 的 columns 有重复列名`));
        continue;
      }
      rows = table.rows.map((row, index) => {
        const label = `表格 ${spec.id} 第 ${index + 1} 行`;
        if (row.from !== undefined || row.like !== undefined) {
          issues.push(blockingIssue(outputFile, `${label}属于${spec.kind === 'new' ? '新建表' : '重建表'}，不写 from 或 like`));
          return null;
        }
        if (row.group !== undefined) return { group: convertCell(row.group, `${label}分组行`) };
        const values = row.values || {};
        const unknown = Object.keys(values).filter(key => !columns.includes(key));
        if (unknown.length) issues.push(blockingIssue(outputFile, `${label}有不存在的列：${unknown.join('、')}`));
        return { values: columns.map(column => resolveCell(values[column], true, index, column, label)) };
      }).filter(Boolean);
      if (!rows.some(row => row.values)) issues.push(blockingIssue(outputFile, `表格 ${spec.id} 是${spec.kind === 'new' ? '新建表' : '重建表'}，至少要有一行内容`));
      tables.push({
        id: spec.id,
        node_id: spec.node_id,
        ...(spec.kind === 'list' ? { field_ids: spec.field_ids, rebuild: true } : { slot: spec.slot }),
        columns,
        rows,
      });
    } else {
      if (table.columns) issues.push(blockingIssue(outputFile, `表格 ${spec.id} 照模版填写时不写 columns；需要重建时写 rebuild=true`));
      let lastFrom = 0;
      rows = table.rows.map((row, index) => {
        const label = `表格 ${spec.id} 第 ${index + 1} 行`;
        if (row.group !== undefined) {
          issues.push(blockingIssue(outputFile, `${label}：照模版填写的表格不写 group，新增分段行时照模版的分段行用 like`));
          return null;
        }
        if ((row.from === undefined) === (row.like === undefined)) {
          issues.push(blockingIssue(outputFile, `${label}须且只能写 from 或 like 之一`));
          return null;
        }
        const reference = row.from ?? row.like;
        const template = spec.rows[reference - 1];
        if (!template) {
          issues.push(blockingIssue(outputFile, `${label}引用了第 ${reference} 行，模版表格只有 ${spec.rows.length} 行`));
          return null;
        }
        if (row.from !== undefined) {
          if (row.from <= lastFrom) issues.push(blockingIssue(outputFile, `${label}的 from=${row.from} 没有按行号递增`));
          lastFrom = Math.max(lastFrom, row.from);
        }
        const values = row.values || {};
        const names = template.cells.map(cell => cell.label);
        const unknown = Object.keys(values).filter(key => !names.includes(key));
        if (unknown.length) issues.push(blockingIssue(outputFile, `${label}有第 ${reference} 行没有的格子：${unknown.join('、')}；该行的格子为：${names.join('、')}`));
        const targets = row.from !== undefined ? template.cells.filter(cell => cell.fill) : template.cells;
        return {
          ...(row.from !== undefined ? { from: row.from } : { like: row.like }),
          cells: targets.map(cell => ({ column: cell.column, value: resolveCell(values[cell.label], cell.fill, index, cell.label, label) })),
        };
      }).filter(Boolean);
      tables.push({ id: spec.id, node_id: spec.node_id, field_ids: spec.field_ids, rows });
    }
    rowCount += rows.filter(row => row.from === undefined || row.cells.length).length;
  }
  const blocked = issues.length > 0;
  return {
    value: blocked ? null : { tables, stats: { table_count: tables.length, row_count: rowCount, unresolved } },
    issues,
    minimumGoal: '结果文件是完整有效 JSON；每张表恰好出现一次，照模版填写的表每行写 from 或 like，新建和重建的表给出 columns；待填格都有取值或列入 unresolved；页码引用只写 {{页码:目录编号}} 且编号存在。',
  };
}

// 规则和页码结果统一校验入口。
function checkRulePageResult(content, specs, outline, options = {}) {
  const outputFile = options.outputFile || RULE_PAGE_OUTPUT_FILE;
  let payload;
  try {
    payload = JSON.parse(String(content || '').replace(/^\uFEFF/, '').trim());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { value: null, issues: [blockingIssue(outputFile, `${outputFile} 不是合法 JSON：${error.message}`)], minimumGoal: '结果文件是完整有效 JSON，结构符合 Schema。' };
  }
  if (!validateRuleResultSchema(payload)) {
    return {
      value: null,
      issues: validateRuleResultSchema.errors.map(item => blockingIssue(outputFile, `${outputFile} 结构无效：${item.instancePath || '/'} ${item.message}`)),
      minimumGoal: '结果文件是完整有效 JSON，结构符合 Schema。',
    };
  }
  return validateRulePageResult(payload, specs, outline, options);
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

// 按业务契约类型预备挂载自检工具与阶段验收共用的业务校验器（支持按 targetNodeIds 精确限定章节切片范围）。
async function prepareBusinessValidationHandler({
  kind,
  catalog,
  workspaceStore,
  openXmlHelperService,
  targetNodeIds = null,
  ruleId = null,
  mode = 'normal',
  stageBag = {},
  signal,
}) {
  if (kind === 'business-fill') {
    const normalizedChapterIds = Array.isArray(targetNodeIds) && targetNodeIds.length ? targetNodeIds : null;
    const scope = stageBag.businessScope || await loadBusinessFillScope({
      workspaceStore,
      openXmlHelperService,
      chapterIds: normalizedChapterIds,
      signal,
    });
    const units = stageBag.businessUnits || buildFillUnits(scope.fields);
    stageBag.businessScope = scope;
    stageBag.businessUnits = units;
    const generatedIdPrefix = normalizedChapterIds
      ? `g_${crypto.createHash('sha1').update(normalizedChapterIds.slice().sort().join(',')).digest('hex').slice(0, 6)}_`
      : 'g';
    const imageIds = catalog.read('credentials.library').imageIds;
    const { outline } = catalog.read('outline.tree');
    const runtimeFacts = catalog.read('runtime.facts');
    const activeTemplateChapterIds = workspaceStore.hasBidTemplate?.()
      ? collectActiveBidTemplateChapterIds(workspaceStore.readBidTemplateFields(), outline)
      : [];
    return {
      outputFile: FILL_OUTPUT_FILE,
      validate: content => checkBusinessTemplateFillResult(
        content,
        units,
        imageIds,
        outline,
        scope,
        runtimeFacts,
        {
          outputFile: FILL_OUTPUT_FILE,
          outlineInputFile: OUTLINE_INPUT_FILE,
          fieldsInputFile: FIELDS_INPUT_FILE,
          generatedIdPrefix,
          targetNodeIds: normalizedChapterIds,
          ruleId,
          mode,
          activeTemplateChapterIds,
        },
      ),
    };
  }
  if (kind === 'rule-page') {
    const { outline } = catalog.read('outline.tree');
    const specs = stageBag.rulePageSpecs || collectRuleTableSpecs(
      await loadBusinessFillScope({ workspaceStore, openXmlHelperService, signal }),
      outline,
    );
    stageBag.rulePageSpecs = specs;
    return {
      outputFile: RULE_PAGE_OUTPUT_FILE,
      validate: content => checkRulePageResult(
        content,
        specs,
        outline,
        { outputFile: RULE_PAGE_OUTPUT_FILE, tablesInputFile: TABLES_INPUT_FILE, outlineInputFile: OUTLINE_INPUT_FILE },
      ),
    };
  }
  return null;
}

// 统一按规则声明的 businessValidationKind 分发执行业务专属契约核验（供空白 Agent 执行器统一调用）。
function validateBusinessContract({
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
      const report = businessHandler.validate(fs.readFileSync(outPath, 'utf8'));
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

// 创建挂载给商务模版填空或规则页码会话的自检工具（不抛错以免误触发空转故障诊断）。
function createAgentTool({ Type, sessionWorkspaceDir, getBusinessValidationHandler, recordInvocation }) {
  return {
    name: TOOL_ID,
    label: '校验商务填写或规则页码结果',
    description: `使用与提交验收完全一致的业务规则校验当前工作区的结果 JSON（如 ${FILL_OUTPUT_FILE} 或 ${RULE_PAGE_OUTPUT_FILE}），返回全部阻塞问题、质量提示与统计摘要。`,
    parameters: Type.Object({
      file_path: Type.Optional(Type.String({ description: '可选待校验文件路径，省略时自动按当前任务校验目标结果文件' })),
    }, { additionalProperties: false }),
    async execute(_callId, params) {
      const handler = typeof getBusinessValidationHandler === 'function' ? getBusinessValidationHandler() : null;
      if (!handler) {
        const payload = { valid: false, blocking_count: 1, quality_count: 0, issues: [{ severity: 'blocking', message: '当前阶段未配置业务校验上下文' }] };
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
      }
      const targetFile = params?.file_path || handler.outputFile;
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
      const report = handler.validate(fs.readFileSync(targetPath, 'utf8'));
      const blocking = report.issues.filter(item => item.severity === 'blocking');
      const quality = report.issues.filter(item => item.severity !== 'blocking');
      const valid = Boolean(report.value) && blocking.length === 0 && quality.length === 0;
      recordInvocation?.(TOOL_ID, { file: targetFile, valid });
      const payload = {
        valid,
        blocking_count: blocking.length,
        quality_count: quality.length,
        ...(report.value?.stats ? { stats: report.value.stats } : {}),
        issues: report.issues.map(item => ({ severity: item.severity, message: item.message })),
        message: valid ? '校验全部通过，可直接结束任务。' : `发现 ${blocking.length} 项阻塞问题、${quality.length} 项质量提示，请按 issues 修正。`,
      };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
    },
  };
}

module.exports = {
  TOOL_ID,
  FILL_OUTPUT_FILE,
  RULE_PAGE_OUTPUT_FILE,
  OUTLINE_INPUT_FILE,
  FIELDS_INPUT_FILE,
  TABLES_INPUT_FILE,
  BUSINESS_TEMPLATE_FILL_JSON_SCHEMA,
  RULE_PAGE_RESULT_SCHEMA,
  parseFillResult,
  readGeneratedTemplates,
  validateBusinessTemplateFillResult,
  checkBusinessTemplateFillResult,
  validateRulePageResult,
  checkRulePageResult,
  assertOriginalRestorationSchema,
  validateOriginalRestoration,
  verifyMustInvokeTools,
  verifyRequiredProducedFacts,
  prepareBusinessValidationHandler,
  validateBusinessContract,
  createAgentTool,
};
