const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CREDENTIAL_IMAGE_FIELD_LABELS } = require('../credentialLibraryService.cjs');
const {
  appendGeneratedChapters,
  applyTemplateClassification,
  readTemplateLayout,
} = require('../pi/piOpenXmlTool.cjs');
const {
  RULE_FILL_BY,
  buildRuleTableFills,
  collectRulePageChapterIds,
  convertAgentPageRefs,
  createPageRefDisplay,
  isRuleField,
  numberedNodes,
  toAgentPageRefs,
} = require('../rulePageTables.cjs');
const {
  collectActiveBidTemplateChapterIds,
  collectOutlineLeaves,
  numberOutline,
} = require('../technicalPlanOutline.cjs');
const {
  disambiguateRuleFieldNames,
  disambiguateSplitContainerNames,
  splitTemplateText,
} = require('../templateExtractionTask.cjs');
const { toChineseAmount } = require('./boqPriceCalculatorTool.cjs');

const TOOL_ID = 'openxml-business-template-tool';
const FILL_RENDER_TIMEOUT_MS = 5 * 60 * 1000;
const RULE_PAGE_TABLES_VERSION = 3;

const SCORING_REFERENCES = {
  technical: { taskId: 'techRequirements', file: '材料/技术评分要求.md', label: '技术评分要求', part: '技术' },
  business: { taskId: 'businessScoring', file: '材料/商务评分要求.md', label: '商务评分要求', part: '商务' },
};
const RULE_BASIS_KEYS = { technical: ['technical'], business: ['business'], both: ['technical', 'business'] };

const FIELD_KINDS = new Set(['text', 'choice', 'select', 'attachment']);
const OPTION_KINDS = new Set(['choice', 'select']);
const FILL_VALUE_KEYS = ['value', 'selected', 'image_id'];
const UNIT_STATE_KEYS = [...FILL_VALUE_KEYS, 'blank', 'unresolved_reason', 'link', 'fact_ref'];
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

// 从 runtimeFacts 解析动态事实引用（amount 元小写、amount_wan 万元小写或 uppercase 中文大写）对应的显示文本。
function resolveFactRefDisplayValue(factRef, runtimeFacts = {}) {
  if (!factRef?.fact_key) return null;
  const fact = runtimeFacts?.[factRef.fact_key];
  if (!fact) return null;
  if (factRef.form === 'uppercase') {
    if (fact.uppercase) return String(fact.uppercase);
    if (fact.status === 'placeholder') return '【待填写：投标总价大写】';
    return toChineseAmount(fact.value) || String(fact.value || '');
  }
  if (factRef.form === 'amount_wan') {
    if (fact.status === 'placeholder' || /^【待填写/.test(String(fact.value || '').trim())) {
      return '【待填写：投标总价（万元）】';
    }
    let cents = Number.isInteger(fact.cents) ? fact.cents : null;
    if (cents === null) {
      const matched = String(fact.value ?? '').replace(/,/g, '').trim().match(/^(\d+)(?:\.(\d+))?$/);
      if (!matched) return null;
      const frac2 = (matched[2] || '').padEnd(2, '0').slice(0, 2);
      cents = Number(matched[1]) * 100 + Number(frac2);
    }
    const whole = Math.floor(cents / 1000000);
    const frac = String(cents % 1000000).padStart(6, '0').replace(/0+$/, '');
    return `${whole}.${frac.length < 2 ? frac.padEnd(2, '0') : frac}`;
  }
  return String(fact.value ?? '');
}

// 将字段清单 v2 按普通同名字段、逐行清单表与可重复条目聚合为填写项（排除 fill_by=rule 字段）。
function groupFieldUnits(allFields = []) {
  const fields = allFields.filter(field => !isRuleField(field));
  const tableRows = new Map();
  for (const field of fields) {
    if (!field.table_id || !Number.isInteger(field.row)) continue;
    const key = `${field.table_id}\u0000${field.name}`;
    if (!tableRows.has(key)) tableRows.set(key, new Set());
    tableRows.get(key).add(field.row);
  }
  const units = [];
  const unitsByKey = new Map();
  for (const field of fields) {
    const perRow = Boolean(field.table_id) && (field.entry || (tableRows.get(`${field.table_id}\u0000${field.name}`)?.size || 0) >= 2);
    const key = perRow ? `row\u0000${field.table_id}\u0000${field.row}\u0000${field.name}` : `name\u0000${field.name}`;
    let unit = unitsByKey.get(key);
    if (!unit) {
      unit = {
        key,
        name: field.name,
        kind: FIELD_KINDS.has(field.kind) ? field.kind : 'text',
        fill_by: field.fill_by,
        ...(field.subject ? { subject: field.subject } : {}),
        ...(field.section ? { section: field.section, sections: [field.section] } : {}),
        ...(field.instruction ? { instruction: field.instruction } : {}),
        ...(OPTION_KINDS.has(field.kind) ? { options: field.options || [] } : {}),
        ...(perRow ? { table_id: field.table_id, row: field.row, ...(field.entry ? { entry: true } : {}) } : {}),
        ...(field.context ? { context: field.context } : {}),
        field_ids: [],
      };
      unitsByKey.set(key, unit);
      units.push(unit);
    } else if (field.section) {
      if (!unit.section) unit.section = field.section;
      if (!unit.sections) unit.sections = [field.section];
      else if (!unit.sections.includes(field.section)) unit.sections.push(field.section);
    }
    unit.field_ids.push(field.id);
  }
  return units;
}

// 找出逐行清单表与可重复条目中未使用的空闲行填写项 key。
function findIdleListUnits(units, isUnitFilled) {
  const tables = new Map();
  for (const unit of units) {
    if (!unit.table_id) continue;
    if (!tables.has(unit.table_id)) tables.set(unit.table_id, []);
    tables.get(unit.table_id).push(unit);
  }
  const idle = new Set();
  for (const tableUnits of tables.values()) {
    const used = new Set(tableUnits.filter(isUnitFilled).map(unit => unit.row));
    const kept = used.size ? used : new Set([Math.min(...tableUnits.map(unit => unit.row))]);
    for (const unit of tableUnits) {
      if (!kept.has(unit.row)) idle.add(unit.key);
    }
  }
  return idle;
}

// 导出时标记未使用的清单表空行字段，供整本导出剔除多余空行。
function applyListRowMarks(fields = []) {
  const fieldsById = new Map(fields.map(field => [field.id, field]));
  const units = groupFieldUnits(fields).filter(unit => unit.table_id);
  const idle = findIdleListUnits(units, unit => !unit.field_ids.every(id => fieldsById.get(id)?.signature)
    && hasFilledValue(readUnitState(unit, fieldsById)));
  const idleByField = new Map(units.flatMap(unit => unit.field_ids.map(id => [id, idle.has(unit.key)])));
  return {
    fields: fields.map((field) => {
      if (!idleByField.has(field.id) || hasFilledValue(field)) return field;
      const rest = Object.fromEntries(Object.entries(field).filter(([key]) => key !== 'blank'));
      return idleByField.get(field.id) ? { ...rest, blank: true } : rest;
    }),
    idleFieldIds: [...idleByField].filter(([, isIdle]) => isIdle).map(([id]) => id),
  };
}

// 提取需交给 AI 填写的填写项（排除人工签章项）。
function buildFillUnits(fields = []) {
  return groupFieldUnits(fields).filter(unit => unit.fill_by === 'ai');
}

// 判断目标字段或填写项是否已填入有效取值（占位提示不计入已填写）。
function hasFilledValue(target) {
  if (Object.hasOwn(target, 'value') && /^【待填写[：:]/.test(String(target.value || '').trim())) {
    return false;
  }
  return FILL_VALUE_KEYS.some(key => Object.hasOwn(target, key));
}

// 读取同一填写项关联字段的当前持久化状态（跨章同名字段优先读取已有实填值、动态绑定、留空或未决原因的字段）。
function readUnitState(unit, fieldsById) {
  const candidates = unit.field_ids.map(id => fieldsById.get(id) || {});
  const chosen = candidates.find(field => hasFilledValue(field) || Object.hasOwn(field, 'fact_ref'))
    || candidates.find(field => Object.hasOwn(field, 'blank'))
    || candidates.find(field => Object.hasOwn(field, 'unresolved_reason'))
    || candidates[0]
    || {};
  return Object.fromEntries(UNIT_STATE_KEYS.filter(key => Object.hasOwn(chosen, key)).map(key => [key, chosen[key]]));
}

// 将跨多章共用的同名普通字段同值归一（单节修改时以 preferredFieldIds 最新修改值为准，整轮生成按实填值/fact_ref > blank > unresolved 择优同步）。
function unifySharedScalarFieldValues(fields = [], { preferredFieldIds = null } = {}) {
  const fieldsById = new Map(fields.map(field => [field.id, field]));
  const preferredSet = preferredFieldIds ? new Set(preferredFieldIds) : null;
  const overrides = new Map();
  let syncedFieldCount = 0;

  for (const unit of groupFieldUnits(fields)) {
    if (unit.table_id || unit.field_ids.length <= 1 || unit.fill_by !== 'ai') continue;
    const memberFields = unit.field_ids.map(id => fieldsById.get(id)).filter(Boolean);
    let winner = null;
    if (preferredSet) {
      winner = memberFields.find(field => preferredSet.has(field.id) && UNIT_STATE_KEYS.some(key => Object.hasOwn(field, key))) || null;
    }
    if (!winner) {
      winner = memberFields.find(field => hasFilledValue(field) || Object.hasOwn(field, 'fact_ref'))
        || memberFields.find(field => Object.hasOwn(field, 'blank'))
        || memberFields.find(field => Object.hasOwn(field, 'unresolved_reason'))
        || null;
    }
    if (!winner) continue;
    const targetState = Object.fromEntries(
      UNIT_STATE_KEYS.filter(key => Object.hasOwn(winner, key)).map(key => [key, winner[key]]),
    );
    for (const member of memberFields) {
      const currentState = Object.fromEntries(
        UNIT_STATE_KEYS.filter(key => Object.hasOwn(member, key)).map(key => [key, member[key]]),
      );
      if (JSON.stringify(currentState) !== JSON.stringify(targetState)) {
        syncedFieldCount += 1;
      }
      overrides.set(member.id, targetState);
    }
  }

  if (!overrides.size) return { syncedFieldCount: 0, nextFields: fields, entriesPatch: {} };
  const entriesPatch = Object.fromEntries(overrides.entries());
  const nextFields = fields.map((field) => {
    if (!overrides.has(field.id)) return field;
    return {
      ...Object.fromEntries(Object.entries(field).filter(([key]) => !UNIT_STATE_KEYS.includes(key))),
      ...overrides.get(field.id),
    };
  });
  return { syncedFieldCount, nextFields, entriesPatch };
}

function describeUnit(unit) {
  return {
    name: unit.name,
    ...(unit.subject ? { subject: unit.subject } : {}),
    kind: unit.kind,
    ...(unit.instruction ? { instruction: unit.instruction } : {}),
    ...(unit.options ? { options: unit.options } : {}),
    ...(unit.context ? { context: unit.context } : {}),
  };
}

// 按表格聚合逐行填写项。
function groupTableUnits(units) {
  const tables = new Map();
  for (const unit of units) {
    if (!unit.table_id) continue;
    if (!tables.has(unit.table_id)) {
      tables.set(unit.table_id, {
        table_id: unit.table_id,
        section: unit.section,
        entries: Boolean(unit.entry),
        columns: new Map(),
        rows: new Set(),
        cells: new Map(),
      });
    }
    const table = tables.get(unit.table_id);
    if (!table.columns.has(unit.name)) table.columns.set(unit.name, describeUnit(unit));
    table.rows.add(unit.row);
    table.cells.set(`${unit.row}\u0000${unit.name}`, unit);
  }
  return tables;
}

// 构造商务填写 Agent 的待填字段输入对象。
function buildFieldsInput(units, chapters = []) {
  return {
    ...(chapters.length ? { chapters } : {}),
    fields: units.filter(unit => !unit.table_id).map(unit => ({
      ...describeUnit(unit),
      ...(unit.section ? { section: unit.section } : {}),
      ...(unit.sections?.length > 1 ? { sections: unit.sections } : {}),
      count: unit.field_ids.length,
    })),
    tables: [...groupTableUnits(units).values()].map(table => ({
      table_id: table.table_id,
      ...(table.entries ? { entries: true } : {}),
      ...(table.section ? { section: table.section } : {}),
      columns: [...table.columns.values()],
      rows: [...table.rows].sort((a, b) => a - b),
    })),
  };
}

// 将待填字段输入紧凑单行格式化以便 Agent 一次完整读取。
function formatFieldsInputJson(input) {
  const sections = [];
  if (input.chapters?.length) {
    sections.push(`  "chapters": [\n${input.chapters.map(item => `    ${JSON.stringify(item)}`).join(',\n')}\n  ]`);
  }
  sections.push(`  "fields": [\n${(input.fields || []).map(item => `    ${JSON.stringify(item)}`).join(',\n')}\n  ]`);
  sections.push(`  "tables": [\n${(input.tables || []).map(item => `    ${JSON.stringify(item)}`).join(',\n')}\n  ]`);
  return `{\n${sections.join(',\n')}\n}\n`;
}

// 填写项可读显示名。
function unitLabel(unit) {
  if (!unit.table_id) return unit.name;
  return unit.entry ? `${unit.name}（第${unit.row}条）` : `${unit.name}（表格第${unit.row}行）`;
}

// 表格/条目行可读显示名。
function rowLabel(table, row) {
  return table.entries ? `条目 ${table.table_id} 第 ${row} 条` : `表格 ${table.table_id} 第 ${row} 行`;
}

// 汇总当前范围内各填写项统计（选填留空项不计入未决项与应填总数，普通留空字段不混入表格空行计数）。
function summarizeFillStats(fields = []) {
  const fieldsById = new Map(fields.map(field => [field.id, field]));
  const units = groupFieldUnits(fields);
  const manualNames = new Set();
  const unresolved = [];
  const blankRows = new Set();
  let optionalBlankCount = 0;
  let filledCount = 0;
  for (const unit of units) {
    const state = readUnitState(unit, fieldsById);
    if (hasFilledValue(state)) filledCount += 1;
    else if (state.blank) {
      if (unit.table_id) blankRows.add(`${unit.table_id}\u0000${unit.row}`);
      optionalBlankCount += 1;
    } else if (unit.fill_by === 'manual') manualNames.add(unit.name);
    else unresolved.push({ label: unitLabel(unit), reason: state.unresolved_reason || '未填写' });
  }
  return {
    field_count: Math.max(0, units.length - optionalBlankCount),
    filled_count: filledCount,
    manual_count: manualNames.size,
    unresolved,
    blank_row_count: blankRows.size,
  };
}

// 用户弹窗确认或编辑保存：对照弹窗原值判断是否人工改写，未改写时保留 fact_ref 并自动代入最新动态事实及联动项。
function buildConfirmedEntries(fields = [], values = [], outline = [], runtimeFacts = null) {
  const fieldsById = new Map(fields.map(field => [field.id, field]));
  const pageNodes = numberedNodes(outline);
  const submitted = new Map(values.map(item => [item.key, item]));
  const entries = {};
  for (const unit of groupFieldUnits(fields)) {
    const item = submitted.get(unit.key) || {};
    const state = readUnitState(unit, fieldsById);
    const hasSubmittedText = Boolean(textOf(item.value));
    const convertedValue = hasSubmittedText
      ? convertAgentPageRefs(String(item.value).replace(/\r\n?/g, '\n'), pageNodes, '').value
      : null;

    let retainedFactRef = null;
    if (state.fact_ref) {
      const originalText = textOf(state.value);
      const latestFactValue = runtimeFacts ? resolveFactRefDisplayValue(state.fact_ref, runtimeFacts) : null;
      const submittedText = hasSubmittedText ? textOf(convertedValue) : '';
      const unchangedFromOriginal = originalText
        ? hasSubmittedText && submittedText === originalText
        : !hasSubmittedText;
      const matchesLatestFact = hasSubmittedText && latestFactValue !== null && submittedText === textOf(latestFactValue);
      if (unchangedFromOriginal || matchesLatestFact) {
        retainedFactRef = state.fact_ref;
      }
    }

    const entry = item.image_id ? { image_id: item.image_id }
      : item.selected?.length ? { selected: item.selected }
        : hasSubmittedText ? { value: convertedValue }
          : state.blank ? { blank: true }
            : state.unresolved_reason ? { unresolved_reason: state.unresolved_reason }
              : (retainedFactRef && state.value ? { value: state.value } : null);

    if (!entry && !state.link && !retainedFactRef) continue;
    for (const id of unit.field_ids) {
      entries[id] = {
        ...entry,
        ...(state.link ? { link: state.link } : {}),
        ...(retainedFactRef ? { fact_ref: retainedFactRef } : {}),
      };
    }
  }
  if (runtimeFacts && Object.keys(runtimeFacts).length > 0) {
    const mergedFields = fields.map(field => ({
      ...Object.fromEntries(Object.entries(field).filter(([key]) => !UNIT_STATE_KEYS.includes(key))),
      ...(entries[field.id] || {}),
    }));
    return applyRuntimeFactsToFields(mergedFields, runtimeFacts).entries;
  }
  return entries;
}

// 将最新 runtimeFacts 代入所有仍携带 fact_ref 绑定的字段（及关联的 links 目标），绝不触碰未绑定或人工解绑字段。
function applyRuntimeFactsToFields(fields = [], runtimeFacts = {}) {
  const fieldsById = new Map(fields.map(field => [field.id, field]));
  const units = groupFieldUnits(fields);
  const updatedByFieldId = new Map();
  let updatedUnitCount = 0;
  const entries = {};

  for (const unit of units) {
    const state = readUnitState(unit, fieldsById);
    if (!state.fact_ref) continue;
    const nextValue = resolveFactRefDisplayValue(state.fact_ref, runtimeFacts);
    if (nextValue === null) continue;
    if (state.value !== nextValue) updatedUnitCount += 1;
    const nextState = {
      ...(state.link ? { link: state.link } : {}),
      fact_ref: state.fact_ref,
      value: nextValue,
    };
    for (const id of unit.field_ids) {
      entries[id] = nextState;
      updatedByFieldId.set(id, nextValue);
    }
  }

  for (const unit of units) {
    const state = readUnitState(unit, fieldsById);
    if (entries[unit.field_ids[0]]) continue;
    if (state.link && updatedByFieldId.has(state.link.source)) {
      const srcVal = updatedByFieldId.get(state.link.source);
      const nextVal = state.link.form === 'uppercase'
        ? (toChineseAmount(srcVal) || srcVal)
        : srcVal;
      if (state.value !== nextVal) updatedUnitCount += 1;
      const nextState = {
        ...state,
        value: nextVal,
      };
      delete nextState.unresolved_reason;
      delete nextState.blank;
      for (const id of unit.field_ids) entries[id] = nextState;
      continue;
    }
    if (Object.keys(state).length) {
      for (const id of unit.field_ids) entries[id] = state;
    }
  }

  const nextFields = fields.map(field => ({
    ...Object.fromEntries(Object.entries(field).filter(([key]) => !UNIT_STATE_KEYS.includes(key))),
    ...(entries[field.id] || {}),
  }));
  return { updatedUnitCount, entries, nextFields };
}

// 递归收集版式块中的字段 ID。
function collectLayoutFieldIds(blocks = [], output = new Set()) {
  for (const block of blocks) {
    if (block.type === 'field' && block.field_id) output.add(block.field_id);
    for (const segment of block.segments || []) {
      if (segment.field_id) output.add(segment.field_id);
    }
    for (const row of block.rows || []) {
      for (const cell of row.cells || []) collectLayoutFieldIds(cell.blocks, output);
    }
  }
  return output;
}

// 读取当前目录范围（或按 chapterIds 切片限定范围）内的商务模版章节、版式与关联字段。
async function loadBusinessFillScope({ workspaceStore, openXmlHelperService, chapterIds = null, signal }) {
  const template = workspaceStore.readBidTemplateFields();
  const outline = workspaceStore.loadTechnicalPlan().outlineData?.outline || [];
  const leaves = collectOutlineLeaves(outline);
  const allLeafIds = new Set(leaves.map(({ item }) => item.id));
  const activeTemplateIds = new Set(collectActiveBidTemplateChapterIds(template, outline));
  const scopedSet = Array.isArray(chapterIds) && chapterIds.length ? new Set(chapterIds) : null;
  const layout = await readTemplateLayout({
    openXmlHelperService,
    input: workspaceStore.getBidTemplateBaseRelativePath(),
    signal,
  });
  const extracted = (template.chapters || []).filter(chapter => (
    !chapter.generated
    && activeTemplateIds.has(chapter.id)
    && (!scopedSet || scopedSet.has(chapter.id))
  ));
  const extractedIds = new Set(extracted.map(chapter => chapter.id));
  const generated = (template.chapters || []).filter(chapter => chapter.generated
    && (scopedSet
      ? scopedSet.has(chapter.generated.after)
      : (chapter.generated.mode === 'body' ? extractedIds.has(chapter.generated.after) : allLeafIds.has(chapter.generated.after))));
  const chapters = [...extracted, ...generated]
    .map(chapter => ({ ...chapter, blocks: layout.blocks.filter(block => block.index >= chapter.start_block && block.index < chapter.end_block) }));
  const fieldIds = new Set();
  for (const chapter of chapters) collectLayoutFieldIds(chapter.blocks, fieldIds);
  return { template, layout, chapters, fields: (template.fields || []).filter(field => fieldIds.has(field.id)) };
}

// 将当前切片范围内的商务模版提取章节渲染为可读 Markdown 原文。
function renderScopedChaptersMarkdown(scope) {
  const fieldsById = new Map((scope?.fields || []).map(field => [field.id, field]));
  const parts = [];
  for (const chapter of (scope?.chapters || []).filter(ch => !ch.generated)) {
    const body = renderLayoutText(chapter.blocks || [], fieldsById, new Map()).join('\n').trim();
    parts.push(`## ${chapter.title || chapter.id}\n\n${body || '（本章仅含标题，无预印正文与表格）'}`);
  }
  return `${parts.join('\n\n---\n\n') || '（当前范围无模版章节）'}\n`;
}

// 判断提取章节是否仅有标题而无正文、字段或表格（无独立标题段时，存在任意非空正文段即不判为空壳）。
function isTitleOnlyChapter(blocks = [], { hasHeading = true } = {}) {
  if (collectLayoutFieldIds(blocks).size || blocks.some(block => block.type === 'table')) return false;
  const textBlockCount = blocks.filter(block => (block.segments || []).some(segment => !segment.heading_number && textOf(segment.text))).length;
  return hasHeading ? textBlockCount <= 1 : textBlockCount === 0;
}

// 构造商务填写 Agent 的章节输入清单。
function buildChapterInputs(chapters, outline, fields = []) {
  const numbers = new Map(collectOutlineLeaves(numberOutline(outline)).map(({ item }) => [item.id, item.number]));
  const fieldsById = new Map((fields || []).map(field => [field.id, field]));
  return chapters
    .filter(chapter => !chapter.generated && numbers.has(chapter.id))
    .map((chapter) => {
      const autoFill = chapter.auto_fill !== false;
      const titleOnly = autoFill && (typeof chapter.has_body_content === 'boolean'
        ? !chapter.has_body_content
        : isTitleOnlyChapter(chapter.blocks || [], { hasHeading: chapter.heading !== false }));
      const manualFields = [];
      const seenNames = new Set();
      for (const fieldId of collectLayoutFieldIds(chapter.blocks || [])) {
        const field = fieldsById.get(fieldId);
        if (!field || field.fill_by !== 'manual' || field.signature || isRuleField(field)) continue;
        if (!seenNames.has(field.name)) {
          seenNames.add(field.name);
          manualFields.push(field.name);
        }
      }
      return {
        number: numbers.get(chapter.id),
        title: chapter.title,
        ...(!autoFill ? { auto_fill: false } : {}),
        ...(titleOnly ? { title_only: true } : {}),
        ...(manualFields.length ? { manual_fields: manualFields } : {}),
      };
    });
}

// 校验并展开商务生成模板章节与新定义字段；内部组装可直接通过 after_node_id 按稳定节点 ID 定位挂载章节。
function readGeneratedTemplates(items = [], scope, outline, pageNodes, issues, {
  outputFile = '商务模版填写结果.json',
  outlineInputFile = '投标文件目录.md',
  fieldsInputFile = '本章模版候选与章节信息.json',
  generatedIdPrefix = 'g',
  targetNodeIds = null,
  ruleId = null,
  mode = 'normal',
  activeTemplateChapterIds = null,
} = {}) {
  const outlineLeaves = collectOutlineLeaves(numberOutline(outline));
  const leaves = new Map(outlineLeaves.filter(({ item }) => item.number).map(({ item }) => [item.number, item]));
  const leavesById = new Map(outlineLeaves.map(({ item }) => [item.id, item]));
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
  for (const item of items || []) {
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
  (items || []).forEach((item, index) => {
    const label = `generated 第 ${index + 1} 项${item.title ? `“${item.title.trim()}”` : ''}`;
    const hasNodeId = Boolean(item.after_node_id);
    const node = hasNodeId ? leavesById.get(item.after_node_id) : leaves.get(item.after.trim());
    const afterText = hasNodeId ? (node?.number || node?.title || item.after_node_id) : item.after;
    const chapter = node ? scopeChapters.get(node.id) : null;
    const chapterAttachmentNames = new Set();
    if (chapter) {
      if (Array.isArray(chapter.blocks)) {
        for (const fieldId of collectLayoutFieldIds(chapter.blocks)) {
          const field = scopeFieldsById.get(fieldId);
          if (field?.kind === 'attachment') chapterAttachmentNames.add(field.name);
        }
      } else {
        for (const field of scope.fields || []) {
          if (field?.kind !== 'attachment') continue;
          if (field.chapter_id === chapter.id || field.section === chapter.title || String(field.section || '').startsWith(`${chapter.title} / `)) {
            chapterAttachmentNames.add(field.name);
          }
        }
      }
    }
    let section = item.title?.trim() || '';
    if (!node) {
      issues.push(blockingIssue(outputFile, `${label} 的 after“${afterText}”不是 ${outlineInputFile} 中的目录叶子编号`));
    } else {
      const isManualChapter = node.content_mode === 'manual-fill' || chapter?.auto_fill === false;
      const hasLoadedBlocks = Boolean(chapter && Array.isArray(chapter.blocks));
      const hasBodyContentFlag = Boolean(chapter && typeof chapter.has_body_content === 'boolean');
      // 已加载删后版式 blocks 时，以应用 template.removals 后的实际版式判定是否仅含标题；仅在无 blocks 时回退预扫描标记。
      const chapterTitleOnly = hasLoadedBlocks
        ? isTitleOnlyChapter(chapter.blocks, { hasHeading: chapter.heading !== false })
        : (hasBodyContentFlag
            ? !chapter.has_body_content && chapterAttachmentNames.size === 0 && !(scope.fields || []).some(f => !f.generated && (f.chapter_id === chapter.id || f.section === chapter.title || String(f.section || '').startsWith(`${chapter.title} / `)))
            : false);
      const canVerifyBodyMode = hasLoadedBlocks || hasBodyContentFlag;
      if (isManualChapter) {
        issues.push(blockingIssue(outputFile, `${label} 的 after“${afterText}”（${node.title}）是人工填写章节，不得向人工填写章节挂载 generated 商务生成模板`));
      } else if (strictSelfScope && !scopedTargetSet.has(node.id)) {
        issues.push(blockingIssue(outputFile, `${label} 的 after“${afterText}”（${node.title}）不在当前任务负责的目标章节范围内，仅允许挂载在当前目标章节下`));
      } else if (scopedTargetSet && ruleId === 'template-fill' && !scopedTargetSet.has(node.id) && activeTemplateSet?.has(node.id)) {
        issues.push(blockingIssue(outputFile, `${label} 的 after“${afterText}”（${node.title}）由独立专项商务指南负责，请勿在通用模板填写中跨任务挂载`));
      } else if (item.mode === 'body') {
        if (!chapter) {
          issues.push(blockingIssue(outputFile, `${label} 是 body，after“${afterText}”须是商务模版章节（见 ${fieldsInputFile} 的 chapters）`));
        } else {
          if (canVerifyBodyMode && !chapterTitleOnly) {
            issues.push(blockingIssue(outputFile, `${label} 的 after“${afterText}”（${chapter.title}）已有正文或待填字段（非 title_only），请直接填写其既有字段，确需在其后附加额外证明材料时使用 mode="attach"`));
          }
          section = chapter.title;
        }
      } else if (item.mode === 'attach' && canVerifyBodyMode && chapterTitleOnly) {
        issues.push(blockingIssue(outputFile, `${label} 的 after“${afterText}”（${chapter.title}）在 ${fieldsInputFile} 中为 title_only=true（仅有标题无正文），补充该章正文或附件材料必须使用 mode="body"（不写 title），禁止使用 mode="attach" 另建下级子标题`));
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
      ...(item.owner_rule_id ? { owner_rule_id: item.owner_rule_id } : {}),
      ...(item.mode === 'attach' && item.title ? { title: item.title.trim() } : {}),
      section,
      blocks,
    });
  });
  return { chapters, fields };
}

// 按来源字段状态与联动形式（same 原样 / uppercase 中文大写）派生联动目标的填值、动态事实绑定或未决说明。
function deriveLinkedFieldState(sourceState, sourceLabel, form, runtimeFacts = {}) {
  if (sourceState?.blank) {
    return { kind: 'blank', state: { blank: true } };
  }
  const sourceValue = sourceState?.value;
  const derivedFactRef = sourceState?.fact_ref
    ? {
        fact_key: sourceState.fact_ref.fact_key,
        form: form === 'uppercase' ? 'uppercase' : sourceState.fact_ref.form,
      }
    : null;
  const derivedFactValue = derivedFactRef ? resolveFactRefDisplayValue(derivedFactRef, runtimeFacts) : null;
  const uppercaseValue = form === 'uppercase' && sourceValue ? (derivedFactValue || toChineseAmount(sourceValue)) : null;
  const copied = form === 'same' && sourceValue
    ? { value: derivedFactValue || sourceValue, ...(derivedFactRef ? { fact_ref: derivedFactRef } : {}) }
    : uppercaseValue
      ? { value: uppercaseValue, ...(derivedFactRef ? { fact_ref: derivedFactRef } : {}) }
      : null;
  if (copied) {
    return { kind: 'filled', state: copied };
  }
  const reason = form === 'same' ? `随“${sourceLabel}”填写` : `按“${sourceLabel}”换算大写`;
  return { kind: 'unresolved', reason, state: { unresolved_reason: reason } };
}

// 逐项核对商务填写覆盖范围、选填留空 blank、选项、图片、联动与动态事实绑定 fact_ref。
function validateBusinessTemplateFillResult(payload, units, imageIds = new Set(), outline = [], scope = null, runtimeFacts = {}, fileNames = {}) {
  const outputFile = fileNames.outputFile || '商务模版填写结果.json';
  const outlineInputFile = fileNames.outlineInputFile || '投标文件目录.md';
  const fieldsInputFile = fileNames.fieldsInputFile || '本章模版候选与章节信息.json';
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

  for (const item of payload.values || []) {
    const unit = scalars.get(item.name);
    if (!unit) {
      issues.push(blockingIssue(outputFile, `values 中的“${item.name}”不是普通待填字段${tables.size ? '（表格列请写在 rows 中）' : ''}`));
      continue;
    }
    const decision = checkValue(unit, item, `“${item.name}”`);
    if (decision) decide(unit, `“${item.name}”`, decision);
  }

  for (const rowItem of payload.rows || []) {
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

  for (const item of payload.unresolved || []) {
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
    const derived = deriveLinkedFieldState(decided.get(source.key), unitLabel(source), item.form, runtimeFacts);
    if (derived.kind === 'blank') {
      decided.set(target.key, { blank: true });
      for (const id of target.field_ids) entries[id] = { link, blank: true };
      continue;
    }
    if (derived.kind === 'filled') {
      decided.set(target.key, derived.state);
      filledCount += 1;
      for (const id of target.field_ids) entries[id] = { link, ...derived.state };
    } else {
      decided.set(target.key, { reason: derived.reason });
      unresolved.push({ label: unitLabel(target), reason: derived.reason });
      for (const id of target.field_ids) entries[id] = { link, ...derived.state };
    }
  }

  for (const targetRef of fileNames.deferredLinkTargets || []) {
    const unit = !Object.hasOwn(targetRef, 'table_id')
      ? scalars.get(targetRef.name)
      : tables.get(targetRef.table_id)?.cells.get(`${targetRef.row}\u0000${targetRef.name}`);
    if (unit && !decided.has(unit.key)) {
      decided.set(unit.key, { deferred: true });
    }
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

// 逐表核对规则和页码编制结果的表格覆盖、from/like 行锚点递增与页码引用目录编号合法性。
function validateRulePageResult(payload, specs, outline, {
  outputFile = '规则表结果.json',
  tablesInputFile = '本章模版候选与章节信息.json',
  outlineInputFile = '投标文件目录.md',
} = {}) {
  const issues = [];
  const nodes = numberedNodes(outline);
  const specIds = new Set(specs.map(spec => spec.id));
  for (const table of payload.tables || []) {
    if (!specIds.has(table.id)) issues.push(blockingIssue(outputFile, `表格 ${table.id} 不在识别出的规则表清单（${[...specIds].join('、') || '无'}）中`));
  }
  for (const item of payload.unresolved || []) {
    if (!specIds.has(item.id)) issues.push(blockingIssue(outputFile, `unresolved 中的表格 ${item.id} 不在识别出的规则表清单（${[...specIds].join('、') || '无'}）中`));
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
    const matched = (payload.tables || []).filter(table => table.id === spec.id);
    if (matched.length !== 1) {
      issues.push(blockingIssue(outputFile, matched.length ? `表格 ${spec.id} 出现了 ${matched.length} 次` : `缺少表格 ${spec.id}（${spec.chapter}）`));
      continue;
    }
    const table = matched[0];
    const reasons = new Map((payload.unresolved || [])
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
        const isLike = row.like !== undefined;
        const targets = isLike ? template.cells : template.cells.filter(cell => cell.fill);
        return {
          ...(isLike ? { like: row.like } : { from: row.from }),
          cells: targets.map(cell => ({ column: cell.column, value: resolveCell(values[cell.label], isLike || cell.fill, index, cell.label, label) })),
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

// 从表格单元格段落定位号（如 b74.r2.c1.p1）解析出对应的 table_id 与 1 基行号。
function parseTableRowFromLocator(locator) {
  const text = String(locator || '').trim();
  const rowMatch = text.match(/^(b\d+(?:\.[sxn]\d+)*)\.r(\d+)\.c\d+/);
  if (!rowMatch) return null;
  const nums = [...rowMatch[1].matchAll(/\d+/g)].map(m => m[0]);
  if (!nums.length) return null;
  const normalizedNums = nums.map((val, idx) => (idx === 0 ? val : String(Math.max(0, Number(val) - 1))));
  return {
    tableId: `t${normalizedNums.join('_')}`,
    row: Number(rowMatch[2]),
  };
}

// 根据 fill.rows 实际填报的数据列名与行号，锁定原模版中的连续数据样板行区间，自动补齐或修正 template.table_expansions 动态扩行指令。
function inferTableExpansions(template = {}, fill = {}, scanCandidates = []) {
  const candRowById = new Map();
  for (const cand of scanCandidates || []) {
    if (cand.table_id && /^t\d+/.test(cand.table_id) && Number.isInteger(cand.row_number) && cand.row_number >= 1) {
      candRowById.set(cand.candidate_id, { tableId: cand.table_id, row: cand.row_number });
    }
  }
  for (const pos of template.positions || []) {
    const parsed = parseTableRowFromLocator(pos.at);
    if (parsed && /^t\d+/.test(parsed.tableId) && parsed.row >= 1) {
      candRowById.set(pos.id, parsed);
    }
  }

  const rowFieldNamesByTable = new Map();
  const recordRowField = (tableId, row, fieldName) => {
    const name = textOf(fieldName);
    if (!name) return;
    if (!rowFieldNamesByTable.has(tableId)) rowFieldNamesByTable.set(tableId, new Map());
    const rowMap = rowFieldNamesByTable.get(tableId);
    if (!rowMap.has(row)) rowMap.set(row, new Set());
    rowMap.get(row).add(name);
  };
  for (const field of template.fields || []) {
    const fieldNames = Array.isArray(field?.parts) && field.parts.length >= 2
      ? field.parts.map(p => p?.name)
      : [field?.name];
    for (const cid of field?.candidate_ids || []) {
      const loc = candRowById.get(cid);
      if (!loc) continue;
      for (const name of fieldNames) recordRowField(loc.tableId, loc.row, name);
    }
  }

  const fillInfoByTable = new Map();
  const observeFillRow = (tableId, row, names = [], wholeRow = false) => {
    if (!tableId || !/^t\d+/.test(tableId) || !Number.isInteger(row) || row < 1) return;
    if (!fillInfoByTable.has(tableId)) {
      fillInfoByTable.set(tableId, { minRow: row, maxRow: row, columnNames: new Set(), rowCols: new Map() });
    }
    const info = fillInfoByTable.get(tableId);
    info.minRow = Math.min(info.minRow, row);
    info.maxRow = Math.max(info.maxRow, row);
    if (!info.rowCols.has(row)) info.rowCols.set(row, { wholeRow: false, cols: new Set() });
    const rowEntry = info.rowCols.get(row);
    if (wholeRow) rowEntry.wholeRow = true;
    for (const name of names) {
      const clean = textOf(name);
      if (clean) {
        info.columnNames.add(clean);
        rowEntry.cols.add(clean);
      }
    }
  };
  for (const r of fill?.rows || []) {
    observeFillRow(r.table_id, r.row, (r.values || []).map(v => v?.name));
  }
  for (const u of fill?.unresolved || []) {
    observeFillRow(u.table_id, u.row, u.name ? [u.name] : [], !u.name);
  }
  for (const b of fill?.blank || []) {
    observeFillRow(b.table_id, b.row, b.name ? [b.name] : [], !b.name);
  }
  for (const lnk of fill?.links || []) {
    if (lnk?.target?.table_id) {
      observeFillRow(lnk.target.table_id, lnk.target.row, lnk.target.name ? [lnk.target.name] : []);
    }
  }

  const coversAllCols = (rowEntry, requiredCols) => {
    if (!rowEntry) return false;
    if (rowEntry.wholeRow) return true;
    for (const col of requiredCols) {
      if (!rowEntry.cols.has(col)) return false;
    }
    return true;
  };
  const computeDataMaxRow = (fillInfo, templateCols) => {
    let dataMax = 0;
    for (const [row, rowEntry] of fillInfo.rowCols.entries()) {
      if (coversAllCols(rowEntry, templateCols)) dataMax = Math.max(dataMax, row);
    }
    return dataMax;
  };

  const explicitMap = new Map();
  for (const exp of template.table_expansions || []) {
    if (exp?.table_id) {
      explicitMap.set(String(exp.table_id).trim(), {
        table_id: String(exp.table_id).trim(),
        template_row: Number(exp.template_row),
        row_count: Number(exp.row_count),
      });
    }
  }

  for (const [tableId, fillInfo] of fillInfoByTable.entries()) {
    const rowMap = rowFieldNamesByTable.get(tableId);
    const existingSpec = explicitMap.get(tableId);
    if (existingSpec) {
      const templateCols = rowMap?.get(existingSpec.template_row);
      // 显式声明 table_expansions 时，仅按覆盖样板行完整数据列的填写行校核最小行数，避免仅含部分列的合计行撑大扩行数。
      if (templateCols && templateCols.size >= 2) {
        const dataMaxRow = computeDataMaxRow(fillInfo, templateCols);
        const minNeeded = dataMaxRow - existingSpec.template_row + 1;
        if (dataMaxRow > 0 && minNeeded > existingSpec.row_count) {
          existingSpec.row_count = minNeeded;
        }
      }
      continue;
    }
    if (!rowMap?.size) continue;

    // 仅匹配实际按行填报的数据列所在行（且不早于起始填报行），排除表头信息行与仅含真子集列的表底合计/签章行。
    const matchedRows = [...rowMap.entries()]
      .filter(([row, names]) => (
        row >= fillInfo.minRow
        && (fillInfo.columnNames.size === 0 || [...names].some(name => fillInfo.columnNames.has(name)))
      ))
      .map(([row]) => row)
      .sort((a, b) => a - b);
    if (!matchedRows.length) continue;

    const templateRow = matchedRows[0];
    const templateCols = rowMap.get(templateRow) || new Set();
    let existingEndRow = templateRow;
    for (let i = 1; i < matchedRows.length; i += 1) {
      const candidateRow = matchedRows[i];
      if (candidateRow !== existingEndRow + 1) break;
      const candCols = rowMap.get(candidateRow) || new Set();
      if (templateCols.size >= 2 && [...templateCols].some(col => !candCols.has(col))) break;
      existingEndRow = candidateRow;
    }
    const dataMaxRow = templateCols.size >= 2
      ? (computeDataMaxRow(fillInfo, templateCols) || fillInfo.maxRow)
      : fillInfo.maxRow;
    if (dataMaxRow > existingEndRow) {
      explicitMap.set(tableId, {
        table_id: tableId,
        template_row: templateRow,
        row_count: dataMaxRow - templateRow + 1,
      });
    }
  }

  const mergedExpansions = [...explicitMap.values()];
  return {
    ...template,
    ...(mergedExpansions.length ? { table_expansions: mergedExpansions } : {}),
  };
}

// 将 C# 产出的模版效果正文（template-preview.txt）原地代入本次 fill 的真实取值与生成章节，生成供 Agent 自检的直观填后预览文本。
function renderFilledPreviewText({
  previewText,
  fields = [],
  entries = {},
  generated = null,
  outline = [],
}) {
  const numbersById = new Map([...numberedNodes(outline)].map(([number, item]) => [item.id, number]));
  const readableValue = val => toAgentPageRefs(String(val ?? ''), numbersById);
  const fieldsWithState = fields.map(f => ({ ...f, ...(entries[f.id] || {}) }));
  const { idleFieldIds } = applyListRowMarks(fieldsWithState);
  const idleSet = new Set(idleFieldIds);

  const scalarByName = new Map();
  const tableRowByName = new Map();
  for (const field of fields) {
    if (field.table_id && Number.isInteger(field.row)) {
      tableRowByName.set(`${field.table_id}\u0000${field.row}\u0000${field.name}`, field);
      if (!tableRowByName.has(`*\u0000${field.row}\u0000${field.name}`)) {
        tableRowByName.set(`*\u0000${field.row}\u0000${field.name}`, field);
      }
    } else if (!scalarByName.has(field.name)) {
      scalarByName.set(field.name, field);
    }
  }

  const lookupField = (name, tableHint, rowHint) => {
    const trimmed = String(name || '').trim();
    if (tableHint && rowHint && tableRowByName.has(`${tableHint}\u0000${rowHint}\u0000${trimmed}`)) {
      return tableRowByName.get(`${tableHint}\u0000${rowHint}\u0000${trimmed}`);
    }
    if (rowHint && tableRowByName.has(`*\u0000${rowHint}\u0000${trimmed}`)) {
      return tableRowByName.get(`*\u0000${rowHint}\u0000${trimmed}`);
    }
    return scalarByName.get(trimmed) || null;
  };

  const outLines = [
    '本章填值后真实效果预览：以下为按你提交的 template 槽位分类、removals 删除项、table_expansions 动态扩行与 fill 取值代入后的真实导出文本预览。',
    '请逐句通读核查：是否存在漏挖的空白空位、重复叠字（如“项目项目”）、缺词病句、日期残字（如“20”）、未绑定报价或前后自相矛盾的内容。',
  ];

  const rawLines = String(previewText || '').split('\n');
  let bodyStarted = false;
  for (const line of rawLines) {
    if (line.startsWith('【章节 ')) {
      bodyStarted = true;
      outLines.push('', line);
      continue;
    }
    if (!bodyStarted) continue;
    if (!line.trim()) continue;

    const locMatch = line.match(/^(\S+) {2}([\s\S]*)$/);
    if (!locMatch) {
      outLines.push(line);
      continue;
    }
    const locator = locMatch[1];
    let text = locMatch[2];
    const parsedTbl = parseTableRowFromLocator(locator);
    let tableHint = parsedTbl?.tableId || null;
    let rowHint = parsedTbl?.row || null;
    const entryMatch = text.match(/〔条目 (e\d+)·第(\d+)条〕/);
    if (entryMatch) {
      tableHint = entryMatch[1];
      rowHint = Number(entryMatch[2]);
    }

    let hasIdleField = false;
    let hasActiveField = false;
    // 1. 移除已声明删除的原文标记，直观展示删后实际句子
    text = text.replace(/〔已去掉：[\s\S]*?〕/g, '');
    // 2. 替换附件位置
    text = text.replace(/〔附件 ([^〕]+)〕/g, (_, rawNames) => {
      const partNames = String(rawNames).split('、').map(s => s.trim()).filter(Boolean);
      return partNames.map((pName) => {
        const f = lookupField(pName, tableHint, rowHint);
        if (!f) return `〔附件 ${pName}〕`;
        if (idleSet.has(f.id)) { hasIdleField = true; return ''; }
        hasActiveField = true;
        if (f.fill_by === 'manual') return `〔人工附件：${pName}〕`;
        const st = entries[f.id] || {};
        if (st.image_id) return `〖已附图片：${pName} → ${st.image_id}〗`;
        if (st.blank) return '';
        if (st.unresolved_reason) return `【待填写：${pName}（${st.unresolved_reason}）】`;
        return `【待填写：${pName}】`;
      }).join('');
    });
    // 3. 替换勾选与择一位置
    text = text.replace(/〔(勾选|择一) ([^：〕]+)：([\s\S]*?)〕/g, (full, kindLabel, fName, origText) => {
      const f = lookupField(fName, tableHint, rowHint);
      if (!f) return full;
      if (idleSet.has(f.id)) { hasIdleField = true; return ''; }
      hasActiveField = true;
      if (f.fill_by === 'manual') return `〔人工${kindLabel}：${fName}〕`;
      const st = entries[f.id] || {};
      if (Array.isArray(st.selected) && st.selected.length) {
        return kindLabel === '择一' ? st.selected[0] : `〖已勾选：${st.selected.join('、')}〗`;
      }
      if (st.blank) return origText;
      if (st.unresolved_reason) return `【待填写：${fName}（${st.unresolved_reason}）】`;
      return origText;
    });
    // 4. 替换文字字段【字段名】或【字段名←原文】
    text = text.replace(/【([^【】]+?)(?:←[\s\S]*?)?】/g, (full, fName) => {
      const f = lookupField(fName, tableHint, rowHint);
      if (!f) return full;
      if (idleSet.has(f.id)) { hasIdleField = true; return ''; }
      hasActiveField = true;
      if (f.fill_by === 'manual') return f.signature ? `〔线下签章：${fName}〕` : `〔人工填写：${fName}〕`;
      const st = entries[f.id] || {};
      if (st.blank) return '';
      if (Object.hasOwn(st, 'value')) return readableValue(st.value);
      if (st.unresolved_reason) return `【待填写：${fName}（${st.unresolved_reason}）】`;
      return `【待填写：${fName}】`;
    });

    if (hasIdleField && !hasActiveField) {
      outLines.push(`${locator}  ${text} 〔未使用多余空行，导出时自动删除〕`);
    } else {
      outLines.push(`${locator}  ${text}`);
    }
  }

  if (generated?.chapters?.length) {
    const genFieldsById = new Map((generated.fields || []).map(f => [f.id, f]));
    outLines.push('', '=== 附加生成的商务章节预览 ===');
    for (const ch of generated.chapters) {
      outLines.push(`【生成章节 mode=${ch.mode} after=${ch.after}${ch.title ? ` title=${ch.title}` : ''}】`);
      for (const block of ch.blocks || []) {
        const lineText = (block.segments || []).map((seg) => {
          if (!seg.field_id) return readableValue(seg.text || '');
          const gf = genFieldsById.get(seg.field_id);
          if (!gf) return '';
          if (gf.fill_by === 'manual') return `〔人工填写：${gf.name}〕`;
          const st = entries[gf.id] || {};
          if (gf.kind === 'attachment') {
            if (st.image_id) return `〖已附图片：${gf.name} → ${st.image_id}〗`;
            if (st.blank) return '';
            return `【待填写：${gf.name}${st.unresolved_reason ? `（${st.unresolved_reason}）` : ''}】`;
          }
          if (st.blank) return '';
          if (Object.hasOwn(st, 'value')) return readableValue(st.value);
          return `【待填写：${gf.name}${st.unresolved_reason ? `（${st.unresolved_reason}）` : ''}】`;
        }).join('');
        outLines.push(`  ${lineText}`);
      }
    }
  }

  return `${outLines.join('\n')}\n`;
}

// 读取单元格排除指定规则字段控件后剩余的纯文本，与 RuleTableWriter.IsBlankDataRow 同口径判断空白数据行。
function collectLiteralOutsideRuleFields(blocks = [], ruleFieldIdSet) {
  let literal = '';
  const visit = (list = []) => {
    for (const block of list || []) {
      if (block.type === 'paragraph') {
        for (const seg of block.segments || []) {
          if (!seg.field_id && seg.text) literal += seg.text;
        }
      } else if (block.type === 'field') {
        if (!ruleFieldIdSet.has(block.field_id)) visit(block.blocks);
      } else if (block.type === 'table') {
        for (const row of block.rows || []) {
          for (const cell of row.cells || []) visit(cell.blocks);
        }
      }
    }
  };
  visit(blocks);
  return literal;
}

// 按与 RuleTableWriter.FillListTable / WriteCells 一致的口径计算照模版填写表的最终行列表与各格文字。
function buildRuleListPreviewRows(spec, table, fieldsById) {
  const entries = (spec?.rows || []).map((specRow, idx) => ({
    kind: 'orig',
    origIndex: idx + 1,
    specRow,
    used: false,
    valuesByCol: null,
  }));
  const origByIndex = new Map(entries.map(item => [item.origIndex, item]));
  let cursorEntry = null;
  let cursorOrder = 0;

  for (const row of table.rows || []) {
    const byCol = new Map((row.cells || []).map(item => [item.column, item.value]));
    if (row.from !== undefined) {
      const target = origByIndex.get(row.from);
      if (!target) continue;
      target.used = true;
      target.valuesByCol = byCol;
      cursorEntry = target;
      cursorOrder = row.from;
      continue;
    }
    const refIndex = row.like;
    const refOrig = origByIndex.get(refIndex);
    if (!refOrig) continue;
    const cloneEntry = {
      kind: 'like',
      specRow: refOrig.specRow,
      used: true,
      valuesByCol: byCol,
    };
    if (cursorEntry === null || refIndex > cursorOrder) {
      entries.splice(entries.indexOf(refOrig), 0, cloneEntry);
      cursorOrder = refIndex - 0.5;
    } else {
      entries.splice(entries.indexOf(cursorEntry) + 1, 0, cloneEntry);
    }
    cursorEntry = cloneEntry;
  }

  const ruleFieldIdSet = new Set(spec?.field_ids || []);
  const finalEntries = entries.filter((entry) => {
    if (entry.kind !== 'orig' || entry.used) return true;
    const hasRuleControl = entry.specRow.cells.some(cell => (cell.rule_field_ids || []).length > 0);
    if (!hasRuleControl || entry.specRow.has_vmerge) return true;
    const literal = entry.specRow.cells
      .map(cell => collectLiteralOutsideRuleFields(cell.blocks, ruleFieldIdSet))
      .join('');
    return !/^[\s\p{Nd}\p{P}]*$/u.test(literal);
  });

  return finalEntries.map(entry => (entry.specRow.cells || []).map((cell) => {
    const ruleIds = cell.rule_field_ids || [];
    if (ruleIds.length > 0) {
      const cellMarkers = new Map();
      if (entry.valuesByCol && entry.valuesByCol.has(cell.column)) {
        cellMarkers.set(ruleIds[0], entry.valuesByCol.get(cell.column));
        for (const extraId of ruleIds.slice(1)) cellMarkers.set(extraId, '');
      } else {
        for (const fid of ruleIds) {
          cellMarkers.set(fid, `【待填写：${fieldsById.get(fid)?.name || cell.label}】`);
        }
      }
      return renderLayoutText(cell.blocks, fieldsById, cellMarkers).join(' ');
    }
    if (entry.kind === 'like') return entry.valuesByCol?.get(cell.column) ?? '';
    return cell.text;
  }));
}

// 将规则和页码校验通过的表格编制结果（含可选表外字段）渲染为带行号的 Markdown 预览文本，供 Agent 自检核对。
function renderRulePagePreviewText({
  specs = [],
  tables = [],
  outline = [],
  previewText = '',
  fields = [],
  entries = {},
}) {
  const numbersById = new Map([...numberedNodes(outline)].map(([number, item]) => [item.id, number]));
  const readableCell = val => toAgentPageRefs(String(val ?? ''), numbersById).replace(/\r?\n+/g, ' ').replace(/\|/g, '｜').trim();
  const specById = new Map((specs || []).map(spec => [spec.id, spec]));
  const fieldsById = new Map((fields || []).map(field => [field.id, field]));
  const outLines = [
    '规则和页码编制结果预览：以下为按你提交的 template 槽位与 tables 编制内容渲染出的最终表格（与导出 Word 一致，包含原表保留行与格内前后缀文字），请逐行核对序号、列名、每格取值与页码引用，确认无空白格、无漏填保留行、无虚指页码。',
  ];

  for (const table of tables || []) {
    const spec = specById.get(table.id);
    const modeLabel = table.rebuild ? '重建表' : (spec?.kind === 'new' ? '新建表' : '照模版填写');

    if (Array.isArray(table.columns) && table.columns.length) {
      outLines.push('', `### ${table.id}：${spec?.chapter || table.id}（${modeLabel}，共 ${(table.rows || []).length} 行）`);
      outLines.push(`| 行 | ${table.columns.map(readableCell).join(' | ')} |`);
      outLines.push(`| --- | ${table.columns.map(() => '---').join(' | ')} |`);
      (table.rows || []).forEach((row, index) => {
        if (row.group !== undefined) {
          outLines.push(`| ${index + 1} | **分组：${readableCell(row.group)}** |`);
        } else {
          outLines.push(`| ${index + 1} | ${(row.values || []).map(readableCell).join(' | ')} |`);
        }
      });
      continue;
    }

    const finalRows = buildRuleListPreviewRows(spec, table, fieldsById);
    outLines.push('', `### ${table.id}：${spec?.chapter || table.id}（${modeLabel}，共 ${finalRows.length} 行）`);
    finalRows.forEach((rawCells, index) => {
      const cells = rawCells.map(readableCell);
      outLines.push(`| ${index + 1} | ${cells.join(' | ')} |`);
      if (index === 0 && cells.length) {
        outLines.push(`| --- | ${cells.map(() => '---').join(' | ')} |`);
      }
    });
  }

  const nonRuleFields = (fields || []).filter(field => !isRuleField(field));
  if (nonRuleFields.length && previewText) {
    outLines.push('', '---', '', renderFilledPreviewText({
      previewText,
      fields: nonRuleFields,
      entries,
      outline,
    }));
  }

  return `${outLines.join('\n')}\n`;
}

// 模块内统一串行队列，保证底稿组装与 Word 回填严格互斥串行。
let templateWriteQueue = Promise.resolve();

function enqueueTemplateWrite(work) {
  const run = templateWriteQueue.then(work);
  templateWriteQueue = run.catch(() => {});
  return run;
}

// 提取商务生成模板段落块中引用的字段 ID 顺序列表。
function collectGeneratedBlockFieldIds(blocks = []) {
  const ids = [];
  for (const block of blocks || []) {
    for (const seg of block.segments || []) {
      if (seg.field_id && !ids.includes(seg.field_id)) ids.push(seg.field_id);
    }
  }
  return ids;
}

// 调用 OpenXmlHelper 将无格式商务生成章节追加到底稿末尾并并入字段清单。
async function saveGeneratedTemplates({ workspaceStore, openXmlHelperService, generated, signal }) {
  return enqueueTemplateWrite(async () => {
    if (!generated?.chapters.length) {
      workspaceStore.saveGeneratedTemplates(null);
      return;
    }
    const appended = await appendGeneratedChapters({
      openXmlHelperService,
      input: workspaceStore.getBidTemplateBlankRelativePath(),
      output: workspaceStore.getBidTemplateGeneratedBaseRelativePath(),
      chapters: generated.chapters.map(({ id, title, blocks }) => ({ id, ...(title ? { title } : {}), blocks })),
      fields: generated.fields.map(({ generated: _generated, ...field }) => field),
      signal,
    });
    const ranges = new Map(appended.chapters.map(item => [item.id, item]));
    const details = new Map(appended.fields.map(field => [field.id, field]));
    workspaceStore.saveGeneratedTemplates({
      chapters: generated.chapters.map(chapter => ({
        id: chapter.id,
        title: chapter.title || chapter.section,
        auto_fill: true,
        ...(chapter.title ? { heading: true } : {}),
        generated: {
          mode: chapter.mode,
          after: chapter.after,
          basis: chapter.basis,
          ...(chapter.owner_rule_id ? { owner_rule_id: chapter.owner_rule_id } : {}),
          blocks: chapter.blocks,
          field_ids: collectGeneratedBlockFieldIds(chapter.blocks),
        },
        start_block: ranges.get(chapter.id).start_block,
        end_block: ranges.get(chapter.id).end_block,
      })),
      fields: generated.fields.map(field => ({
        ...field,
        ...(details.get(field.id)?.signature ? { signature: true } : {}),
        context: details.get(field.id)?.context,
      })),
    });
  });
}

// 根据定位号或顶层块号确定其所属的模版章节 ID。
function resolveChapterIdForLocator(locator, textParts, scanChapters) {
  const loc = String(locator || '').trim();
  const fromText = textParts?.locatorChapters?.get(loc);
  if (fromText) return fromText;
  const blockMatch = loc.match(/^b(\d+)/);
  if (!blockMatch) return null;
  const blockIdx = Number(blockMatch[1]);
  const hit = (scanChapters || []).find(ch => blockIdx >= ch.start_block && blockIdx < ch.end_block);
  return hit?.id || null;
}

// 根据 table_id 确定其所属的模版章节 ID。
function resolveChapterIdForTableId(tableId, scan) {
  const id = String(tableId || '').trim();
  const cand = (scan?.candidates || []).find(c => c.table_id === id && c.chapter_id);
  if (cand) return cand.chapter_id;
  const blockMatch = id.match(/^t(\d+)/);
  if (!blockMatch) return null;
  const blockIdx = Number(blockMatch[1]);
  const hit = (scan?.chapters || []).find(ch => blockIdx >= ch.start_block && blockIdx < ch.end_block);
  return hit?.id || null;
}

// 将单次任务验收通过的一体化 { template, fill, ruleTables } 按模版章节与跨轨附后节点无冲突拆分为独立 JSON 文件。
function splitAndSaveUnifiedChapterArtifacts({
  workspaceStore,
  outline = [],
  ruleId = null,
  isRulePage = false,
  isSingleSection = false,
  scopedChapterIds = null,
  template = {},
  fill = null,
  ruleTables = null,
  ruleUnresolved = null,
}) {
  const scan = workspaceStore.readBidTemplateScan();
  const textParts = splitTemplateText(workspaceStore.readBidTemplateText());
  const scanChapters = scan.chapters || [];
  const allowedChapterIds = new Set(
    scanChapters
      .filter(ch => (isRulePage ? ch.rule_page : !ch.rule_page))
      .map(ch => ch.id)
      .filter(Boolean),
  );
  const targetChapterIds = Array.isArray(scopedChapterIds)
    ? scopedChapterIds.filter(id => allowedChapterIds.has(id))
    : [...allowedChapterIds];

  if (!isSingleSection && ruleId) {
    workspaceStore.removeBusinessChapterArtifacts(data => data?.owner_rule_id === ruleId);
  } else if (isSingleSection && targetChapterIds.length) {
    workspaceStore.removeBusinessChapterArtifacts(targetChapterIds);
  }

  const effectiveTemplate = inferTableExpansions(template, fill || {}, scan.candidates || []);
  const candChapterMap = new Map((scan.candidates || []).map(c => [c.candidate_id, c.chapter_id]));
  const posChapterMap = new Map();
  for (const pos of effectiveTemplate.positions || []) {
    const chId = resolveChapterIdForLocator(pos.at, textParts, scanChapters);
    if (chId) posChapterMap.set(pos.id, chId);
  }
  const resolveTargetChapter = id => candChapterMap.get(id) || posChapterMap.get(id) || null;

  const perChapter = new Map(targetChapterIds.map(id => [id, {
    template: {
      fields: [],
      ignored_candidate_ids: [],
      positions: [],
      removals: [],
      headings: [],
      repeats: [],
      table_expansions: [],
    },
    repeatGlobalToLocal: new Map(),
    tableIds: new Set(),
    generated: [],
  }]));

  for (const pos of effectiveTemplate.positions || []) {
    const bucket = perChapter.get(posChapterMap.get(pos.id));
    if (bucket) bucket.template.positions.push({ ...pos });
  }
  for (const rem of effectiveTemplate.removals || []) {
    const chId = resolveChapterIdForLocator(rem.at, textParts, scanChapters);
    const bucket = perChapter.get(chId);
    if (bucket) bucket.template.removals.push({ ...rem });
  }
  for (const heading of effectiveTemplate.headings || []) {
    const bucket = perChapter.get(heading.chapter_id);
    if (bucket) bucket.template.headings.push({ ...heading });
  }
  (effectiveTemplate.repeats || []).forEach((rep, idx) => {
    const chId = resolveChapterIdForLocator(rep.entries?.[0]?.from, textParts, scanChapters);
    const bucket = perChapter.get(chId);
    if (!bucket) return;
    const globalRepeatId = `e${idx + 1}`;
    bucket.template.repeats.push({ entries: (rep.entries || []).map(e => ({ ...e })) });
    const localRepeatId = `e${bucket.template.repeats.length}`;
    bucket.repeatGlobalToLocal.set(globalRepeatId, localRepeatId);
  });
  for (const exp of effectiveTemplate.table_expansions || []) {
    const chId = resolveChapterIdForTableId(exp.table_id, scan);
    const bucket = perChapter.get(chId);
    if (bucket) {
      bucket.template.table_expansions.push({ ...exp });
      bucket.tableIds.add(exp.table_id);
    }
  }
  for (const cid of effectiveTemplate.ignored_candidate_ids || []) {
    const bucket = perChapter.get(resolveTargetChapter(cid));
    if (bucket) bucket.template.ignored_candidate_ids.push(cid);
  }
  for (const field of effectiveTemplate.fields || []) {
    const grouped = new Map();
    for (const cid of field.candidate_ids || []) {
      const chId = resolveTargetChapter(cid);
      if (!perChapter.has(chId)) continue;
      if (!grouped.has(chId)) grouped.set(chId, []);
      grouped.get(chId).push(cid);
      const cand = (scan.candidates || []).find(c => c.candidate_id === cid);
      if (cand?.table_id) perChapter.get(chId).tableIds.add(cand.table_id);
      const pos = (effectiveTemplate.positions || []).find(p => p.id === cid);
      const parsedPosTbl = pos ? parseTableRowFromLocator(pos.at) : null;
      if (parsedPosTbl?.tableId) perChapter.get(chId).tableIds.add(parsedPosTbl.tableId);
    }
    for (const [chId, cids] of grouped.entries()) {
      perChapter.get(chId).template.fields.push({
        ...field,
        candidate_ids: cids,
        ...(Array.isArray(field.parts) ? { parts: field.parts.map(p => ({ ...p })) } : {}),
      });
    }
  }

  const numberedLeaves = collectOutlineLeaves(numberOutline(outline));
  const leafNumberToId = new Map(numberedLeaves.filter(({ item }) => item.number).map(({ item }) => [item.number, item.id]));
  const crossTrackByNodeId = new Map();
  const effectiveFill = fill || { values: [], rows: [], unresolved: [], blank: [], links: [], generated: [] };

  for (const genItem of effectiveFill.generated || []) {
    const afterNodeId = leafNumberToId.get(String(genItem.after || '').trim());
    const taggedGen = { ...genItem, ...(ruleId ? { owner_rule_id: ruleId } : {}) };
    if (afterNodeId && perChapter.has(afterNodeId)) {
      perChapter.get(afterNodeId).generated.push(taggedGen);
    } else if (afterNodeId) {
      if (!crossTrackByNodeId.has(afterNodeId)) crossTrackByNodeId.set(afterNodeId, []);
      crossTrackByNodeId.get(afterNodeId).push(taggedGen);
    }
  }

  const collectReferencedGeneratedFieldNames = (genList) => {
    const names = new Set();
    for (const g of genList || []) {
      for (const f of g.fields || []) names.add(f.name.trim());
      for (const b of g.blocks || []) {
        if (b.attachment) names.add(b.attachment.trim());
        if (b.text) {
          for (const m of b.text.matchAll(GENERATED_FIELD_PATTERN)) names.add(m[1].trim());
        }
      }
    }
    return names;
  };

  const scanCandByIdLocal = new Map((scan.candidates || []).map(c => [c.candidate_id, c]));
  const chapterContexts = new Map();
  for (const [chId, bucket] of perChapter.entries()) {
    const mapTableOrRepeatId = (tid) => {
      if (!tid) return null;
      if (bucket.repeatGlobalToLocal.has(tid)) return bucket.repeatGlobalToLocal.get(tid);
      if (bucket.tableIds.has(tid) || resolveChapterIdForTableId(tid, scan) === chId) return tid;
      return null;
    };
    // 仅收集本章标量字段名（排除多行清单列、样板扩行列与重复条目列），防止表内同名列错认跨章标量联动，同时保留扩行表表头/表底单行标量。
    const chapterListFieldNames = new Set();
    const expandedTemplateRowByTable = new Map();
    for (const exp of bucket.template.table_expansions || []) {
      if (exp?.table_id && Number.isInteger(exp.template_row) && Number(exp.row_count || 0) >= 2) {
        if (!expandedTemplateRowByTable.has(exp.table_id)) expandedTemplateRowByTable.set(exp.table_id, new Set());
        expandedTemplateRowByTable.get(exp.table_id).add(exp.template_row);
      }
    }
    for (const r of effectiveFill.rows || []) {
      if (!mapTableOrRepeatId(r.table_id)) continue;
      for (const v of r.values || []) if (v?.name) chapterListFieldNames.add(v.name.trim());
    }
    for (const u of effectiveFill.unresolved || []) {
      if (Object.hasOwn(u, 'table_id') && mapTableOrRepeatId(u.table_id) && u.name) chapterListFieldNames.add(u.name.trim());
    }
    for (const b of effectiveFill.blank || []) {
      if (Object.hasOwn(b, 'table_id') && mapTableOrRepeatId(b.table_id) && b.name) chapterListFieldNames.add(b.name.trim());
    }
    const posByIdLocal = new Map((bucket.template.positions || []).map(p => [p.id, p]));
    const chapterScalarFieldNames = new Set(collectReferencedGeneratedFieldNames(bucket.generated));
    for (const f of bucket.template.fields) {
      if (Array.isArray(f.parts)) {
        for (const p of f.parts) chapterScalarFieldNames.add(p.name.trim());
        continue;
      }
      if (f.fill_by === 'rule') continue;
      const fname = f.name.trim();
      if (chapterListFieldNames.has(fname)) continue;
      const tblRows = new Map();
      let isTableList = false;
      for (const cid of f.candidate_ids || []) {
        const cand = scanCandByIdLocal.get(cid);
        const pos = posByIdLocal.get(cid);
        const parsedPos = pos ? parseTableRowFromLocator(pos.at) : null;
        const tid = cand?.table_id || parsedPos?.tableId || null;
        const row = cand?.row_number || parsedPos?.row || null;
        if (tid && Number.isInteger(row)) {
          if (expandedTemplateRowByTable.get(tid)?.has(row)) { isTableList = true; break; }
          if (!tblRows.has(tid)) tblRows.set(tid, new Set());
          tblRows.get(tid).add(row);
          if (tblRows.get(tid).size >= 2) { isTableList = true; break; }
        }
      }
      if (!isTableList) chapterScalarFieldNames.add(fname);
    }
    chapterContexts.set(chId, { bucket, mapTableOrRepeatId, chapterScalarFieldNames });
  }

  const attachedFieldNamesByNodeId = new Map();
  for (const [afterNodeId, genItems] of crossTrackByNodeId.entries()) {
    attachedFieldNamesByNodeId.set(afterNodeId, collectReferencedGeneratedFieldNames(genItems));
  }

  // 解析跨章联动的来源引用归属（并映射为来源章局部表格/重复条目 ID），避免拆分落盘时丢失跨章联动。
  const resolveExternalLinkSource = (ref) => {
    if (Object.hasOwn(ref, 'table_id')) {
      for (const [srcChId, ctx] of chapterContexts.entries()) {
        const mappedTid = ctx.mapTableOrRepeatId(ref.table_id);
        if (mappedTid) return { ...ref, table_id: mappedTid, source_chapter_id: srcChId };
      }
      return null;
    }
    for (const [srcChId, ctx] of chapterContexts.entries()) {
      if (ctx.chapterScalarFieldNames.has(ref.name)) {
        return { ...ref, source_chapter_id: srcChId };
      }
    }
    for (const [srcAfterId, names] of attachedFieldNamesByNodeId.entries()) {
      if (names.has(ref.name)) {
        return { ...ref, source_attached_node_id: srcAfterId };
      }
    }
    return null;
  };

  for (const [chId, { bucket, mapTableOrRepeatId, chapterScalarFieldNames }] of chapterContexts.entries()) {
    const chapterFill = {
      values: (effectiveFill.values || []).filter(v => chapterScalarFieldNames.has(v.name)),
      rows: (effectiveFill.rows || [])
        .map((r) => {
          const mappedTid = mapTableOrRepeatId(r.table_id);
          return mappedTid ? { ...r, table_id: mappedTid } : null;
        })
        .filter(Boolean),
      unresolved: (effectiveFill.unresolved || [])
        .map((u) => {
          if (!Object.hasOwn(u, 'table_id')) return chapterScalarFieldNames.has(u.name) ? { ...u } : null;
          const mappedTid = mapTableOrRepeatId(u.table_id);
          return mappedTid ? { ...u, table_id: mappedTid } : null;
        })
        .filter(Boolean),
      blank: (effectiveFill.blank || [])
        .map((b) => {
          if (!Object.hasOwn(b, 'table_id')) return chapterScalarFieldNames.has(b.name) ? { ...b } : null;
          const mappedTid = mapTableOrRepeatId(b.table_id);
          return mappedTid ? { ...b, table_id: mappedTid } : null;
        })
        .filter(Boolean),
      links: (effectiveFill.links || [])
        .map((lnk) => {
          const mapLocalRef = (ref) => {
            if (!Object.hasOwn(ref, 'table_id')) return chapterScalarFieldNames.has(ref.name) ? { ...ref } : null;
            const mappedTid = mapTableOrRepeatId(ref.table_id);
            return mappedTid ? { ...ref, table_id: mappedTid } : null;
          };
          const target = mapLocalRef(lnk.target);
          if (!target) return null;
          const localSource = mapLocalRef(lnk.source);
          if (localSource) return { ...lnk, target, source: localSource };
          const externalSource = resolveExternalLinkSource(lnk.source);
          return externalSource ? { ...lnk, target, source: externalSource } : null;
        })
        .filter(Boolean),
      generated: bucket.generated,
    };

    const chapterRuleTables = isRulePage && Array.isArray(ruleTables)
      ? ruleTables.filter(t => t.node_id === chId)
      : undefined;
    const chapterTableIds = new Set((chapterRuleTables || []).map(t => t.source_spec_id || t.id));
    const chapterRuleUnresolved = isRulePage && Array.isArray(ruleUnresolved)
      ? ruleUnresolved.filter(u => chapterTableIds.has(u.id))
      : undefined;

    workspaceStore.writeBusinessChapterArtifact(chId, {
      version: 1,
      kind: 'chapter',
      chapter_id: chId,
      owner_rule_id: ruleId || (isRulePage ? 'rule-page' : 'template-fill'),
      is_rule_page: Boolean(isRulePage),
      template: bucket.template,
      fill: chapterFill,
      ...(isRulePage ? { rule_tables: chapterRuleTables || [], rule_unresolved: chapterRuleUnresolved || [] } : {}),
      user_overrides: {},
      updated_at: new Date().toISOString(),
    });
  }

  for (const [afterNodeId, genItems] of crossTrackByNodeId.entries()) {
    const names = attachedFieldNamesByNodeId.get(afterNodeId);
    workspaceStore.writeBusinessChapterArtifact(`_attached_${afterNodeId}`, {
      version: 1,
      kind: 'attached',
      after_node_id: afterNodeId,
      owner_rule_id: ruleId || 'template-fill',
      generated: genItems,
      fill: {
        values: (effectiveFill.values || []).filter(v => names.has(v.name)),
        rows: [],
        unresolved: (effectiveFill.unresolved || []).filter(u => !Object.hasOwn(u, 'table_id') && names.has(u.name)),
        blank: (effectiveFill.blank || []).filter(b => !Object.hasOwn(b, 'table_id') && names.has(b.name)),
        links: (effectiveFill.links || [])
          .map((lnk) => {
            if (Object.hasOwn(lnk.target, 'table_id') || !names.has(lnk.target.name)) return null;
            if (!Object.hasOwn(lnk.source, 'table_id') && names.has(lnk.source.name)) {
              return { ...lnk, target: { ...lnk.target }, source: { ...lnk.source } };
            }
            const externalSource = resolveExternalLinkSource(lnk.source);
            return externalSource ? { ...lnk, target: { ...lnk.target }, source: externalSource } : null;
          })
          .filter(Boolean),
      },
      user_overrides: {},
      updated_at: new Date().toISOString(),
    });
  }
}

// 推断候选或补充位置对应的最终字段类型（text / choice / select / attachment / table）。
function inferCandidateFieldKind(candId, scanCandById, posById) {
  const cand = scanCandById.get(candId);
  if (cand) {
    if (cand.kind === 'checkbox-group') return 'choice';
    if (cand.kind === 'attachment-slot' || cand.kind === 'attachment-note') return 'attachment';
    return 'text';
  }
  const pos = posById.get(candId);
  if (pos) {
    if (pos.op === 'choose') return 'select';
    if (pos.op === 'attachment') return 'attachment';
    if (pos.op === 'table') return 'table';
    return 'text';
  }
  return 'text';
}

// 从 workspace/technical-plan/business-chapters/*.json 一次性汇总组装空白控件底稿、生成章节底稿、字段取值、人工覆盖及规则表。
async function assembleBusinessTemplateFromChapterArtifacts({
  workspaceStore,
  openXmlHelperService,
  credentialLibraryService,
  preferredNodeIds = null,
  signal,
}) {
  return enqueueTemplateWrite(async () => {
    if (!workspaceStore.hasBidTemplate?.()) return null;
    const scan = workspaceStore.readBidTemplateScan();
    const outline = workspaceStore.loadTechnicalPlan().outlineData?.outline || [];
    const runtimeFacts = workspaceStore.readContentGenerationRuntime?.()?.runtimeFacts || {};
    const imageIds = new Set((credentialLibraryService?.load?.()?.images || []).map(img => img.imageId));
    const rawArtifacts = workspaceStore.readBusinessChapterArtifacts();
    const chapterArtifactMap = new Map();
    const attachedArtifactMap = new Map();
    for (const item of rawArtifacts) {
      if (item.data?.kind === 'attached' && item.data.after_node_id) {
        attachedArtifactMap.set(item.data.after_node_id, item.data);
      } else if (item.data?.chapter_id) {
        chapterArtifactMap.set(item.data.chapter_id, item.data);
      }
    }

    const scanCandById = new Map((scan.candidates || []).map(c => [c.candidate_id, c]));
    const mergedPositions = [];
    const mergedIgnored = [];
    const mergedRemovals = [];
    const mergedHeadings = [];
    const mergedRepeats = [];
    const mergedTableExpansions = [];
    const rawChapterFieldGroups = [];
    const localToGlobalRepeatByChapter = new Map();
    const localToGlobalNameByChapter = new Map();

    (scan.chapters || []).forEach((scanChapter, chapterIdx) => {
      const chId = scanChapter.id;
      const chPrefix = `ch${String(chapterIdx + 1).padStart(2, '0')}_`;
      localToGlobalNameByChapter.set(chId, new Map());
      localToGlobalRepeatByChapter.set(chId, new Map());
      const chapterScanCands = (scan.candidates || []).filter(c => c.chapter_id === chId);
      const art = chapterArtifactMap.get(chId);

      if (!art?.template) {
        // 人工填写章（auto_fill=false）、走了 HTML 分支的空壳章或单节模式下未生成的其他章：将初始候选置为人工占位以保证全文候选 100% 归类。
        chapterScanCands.forEach((cand, idx) => {
          const suggested = textOf(cand.suggested_name) || `待填项${idx + 1}`;
          rawChapterFieldGroups.push({
            chapterId: chId,
            chapterTitle: scanChapter.title,
            autoFill: false,
            field: {
              name: `${scanChapter.title}·${suggested}`,
              subject: scanChapter.title,
              fill_by: 'manual',
              candidate_ids: [cand.candidate_id],
            },
          });
        });
        return;
      }

      const tpl = inferTableExpansions(art.template, art.fill || {}, chapterScanCands);
      const posIdMap = new Map();
      for (const pos of tpl.positions || []) {
        const prefixedId = `${chPrefix}${pos.id}`;
        posIdMap.set(pos.id, prefixedId);
        mergedPositions.push({ ...pos, id: prefixedId });
      }
      const mapCandRef = id => posIdMap.get(id) || id;

      const classifiedSet = new Set();
      for (const cid of tpl.ignored_candidate_ids || []) {
        const mapped = mapCandRef(cid);
        classifiedSet.add(mapped);
        mergedIgnored.push(mapped);
      }
      for (const rem of tpl.removals || []) mergedRemovals.push({ ...rem });
      for (const hd of tpl.headings || []) mergedHeadings.push({ ...hd });
      (tpl.repeats || []).forEach((rep, localIdx) => {
        mergedRepeats.push({ entries: (rep.entries || []).map(e => ({ ...e })) });
        localToGlobalRepeatByChapter.get(chId).set(`e${localIdx + 1}`, `e${mergedRepeats.length}`);
      });
      for (const exp of tpl.table_expansions || []) mergedTableExpansions.push({ ...exp });

      const readLocalScalarValue = (fieldName) => {
        const key = textOf(fieldName);
        if (!key) return null;
        const ov = art.user_overrides?.[`name\u0000${key}`];
        if (ov) return textOf(ov.value) || null;
        const matched = (art.fill?.values || []).find(v => textOf(v?.name) === key);
        return textOf(matched?.value) || null;
      };

      for (const field of tpl.fields || []) {
        const mappedCids = (field.candidate_ids || []).map(mapCandRef);
        for (const m of mappedCids) classifiedSet.add(m);
        rawChapterFieldGroups.push({
          chapterId: chId,
          chapterTitle: scanChapter.title,
          autoFill: scanChapter.auto_fill !== false,
          tableExpansions: tpl.table_expansions || [],
          repeats: tpl.repeats || [],
          filledValue: readLocalScalarValue(field.name),
          field: {
            ...field,
            candidate_ids: mappedCids,
            ...(Array.isArray(field.parts) ? { parts: field.parts.map(p => ({ ...p })) } : {}),
          },
        });
      }

      for (const cand of chapterScanCands) {
        if (!classifiedSet.has(cand.candidate_id)) {
          mergedIgnored.push(cand.candidate_id);
        }
      }
    });

    // 跨章字段合并与类型/清单列消歧，确保 100% 满足 C# ApplyTemplateFieldsAction 同名一致性不变量
    const posById = new Map(mergedPositions.map(p => [p.id, p]));
    // 判断补充位置是否属于覆盖实质原文文字的 op="span"（排除纯空白/下划线或纯日期槽替换）。
    const isLiteralTextSpan = (pos) => {
      if (!pos || pos.op !== 'span') return false;
      return String(pos.text || '').replace(/[␣_\uff3f\s\u3000\u00a0年月日]/g, '').trim().length > 0;
    };
    const expandedTableSet = new Set(mergedTableExpansions.map(e => e.table_id));
    const finalFields = [];
    const scalarBuckets = new Map();
    const scalarBucketsByOrigKey = new Map();
    const registerScalarBucket = (origKey, finalKey, bucket) => {
      scalarBuckets.set(finalKey, bucket);
      if (!scalarBucketsByOrigKey.has(origKey)) scalarBucketsByOrigKey.set(origKey, []);
      scalarBucketsByOrigKey.get(origKey).push(bucket);
    };
    const takenNames = new Map(); // name -> { kind, isList }

    const isListFieldInChapter = (entry) => {
      const cids = entry.field.candidate_ids || [];
      const tableRowMap = new Map();
      for (const cid of cids) {
        const cand = scanCandById.get(cid);
        const pos = posById.get(cid);
        const parsedPos = pos ? parseTableRowFromLocator(pos.at) : null;
        const tid = cand?.table_id || parsedPos?.tableId || null;
        const row = cand?.row_number || parsedPos?.row || null;
        if (tid && Number.isInteger(row)) {
          if (expandedTableSet.has(tid)) return true;
          if (!tableRowMap.has(tid)) tableRowMap.set(tid, new Set());
          tableRowMap.get(tid).add(row);
          if (tableRowMap.get(tid).size >= 2) return true;
        }
      }
      if ((entry.repeats || []).length > 0) {
        const repeatStarts = new Set(entry.repeats.flatMap(r => r.entries.map(e => e.from)));
        for (const cid of cids) {
          const pos = posById.get(cid);
          if (pos && repeatStarts.has(pos.at)) return true;
        }
      }
      return false;
    };

    const allocateUniqueName = (baseName, chapterTitle) => {
      const withChapter = `${baseName}（${chapterTitle}）`;
      let candidate = takenNames.has(baseName) ? withChapter : baseName;
      let seq = 2;
      while (takenNames.has(candidate)) {
        candidate = `${withChapter}${seq}`;
        seq += 1;
      }
      return candidate;
    };

    for (const entry of rawChapterFieldGroups) {
      const { chapterId, chapterTitle, autoFill, field } = entry;
      const renameMap = localToGlobalNameByChapter.get(chapterId);
      const kind = inferCandidateFieldKind(field.candidate_ids[0], scanCandById, posById);

      if (field.fill_by === 'rule') {
        finalFields.push({ ...field, __chapterTitle: chapterTitle, __chapterId: chapterId, __origName: field.name });
        continue;
      }

      if (Array.isArray(field.parts) && field.parts.length >= 2) {
        const nextParts = field.parts.map((part) => {
          const origPartName = part.name.trim();
          const partFillBy = part.fill_by || field.fill_by;
          const partSubject = textOf(part.subject || field.subject);
          const partInstruction = part.instruction !== undefined ? part.instruction : field.instruction;
          const partBucketKey = `${origPartName}\u0000attachment\u0000${partSubject}`;
          const existingScalar = scalarBuckets.get(partBucketKey);
          const taken = takenNames.get(origPartName);
          if (existingScalar && (!taken || (!taken.isList && taken.kind === 'attachment' && taken.subject === partSubject))) {
            if (autoFill && partFillBy === 'ai') existingScalar.fill_by = 'ai';
            return {
              name: origPartName,
              subject: existingScalar.subject,
              fill_by: existingScalar.fill_by,
              ...(existingScalar.instruction ? { instruction: existingScalar.instruction } : {}),
            };
          }
          let finalPartName = origPartName;
          if (taken) {
            finalPartName = allocateUniqueName(origPartName, chapterTitle);
            renameMap.set(origPartName, finalPartName);
          }
          takenNames.set(finalPartName, { kind: 'attachment', isList: false, subject: partSubject });
          const finalPartBucketKey = `${finalPartName}\u0000attachment\u0000${partSubject}`;
          if (!scalarBuckets.has(finalPartBucketKey)) {
            registerScalarBucket(partBucketKey, finalPartBucketKey, {
              name: finalPartName,
              kind: 'attachment',
              subject: partSubject,
              fill_by: partFillBy,
              instruction: partInstruction,
              fieldRef: null,
            });
          }
          return {
            name: finalPartName,
            subject: partSubject,
            fill_by: partFillBy,
            ...(partInstruction ? { instruction: partInstruction } : {}),
          };
        });
        finalFields.push({
          ...field,
          parts: nextParts,
        });
        continue;
      }

      const isList = isListFieldInChapter(entry);
      const origName = field.name.trim();
      const normSubject = textOf(field.subject);
      const hasLiteralSpan = (field.candidate_ids || []).some(cid => isLiteralTextSpan(posById.get(cid)));
      const ownFilledValue = entry.filledValue || null;
      if (!isList) {
        const origBucketKey = `${origName}\u0000${kind}\u0000${normSubject}`;
        const candidates = scalarBucketsByOrigKey.get(origBucketKey) || [];
        // 任一方使用覆盖实质原文的 op="span"（如连带“地址：”标签替换）且两章实填值不同时不合并，避免跨章吞前缀或叠字；
        // 若已有因冲突拆出的同格式同值分组，则直接复用而非再次拆出重复确认项。
        const canMergeIntoBucket = (candidate) => {
          const taken = takenNames.get(candidate.name);
          if (taken && (taken.isList || taken.kind !== kind || taken.subject !== normSubject)) return false;
          const conflictWithLiteralSpan = Boolean(
            (hasLiteralSpan || candidate.hasLiteralSpan)
            && ownFilledValue
            && candidate.filledValue
            && ownFilledValue !== candidate.filledValue,
          );
          return !conflictWithLiteralSpan;
        };
        const bucket = candidates.find(item => item.hasLiteralSpan === hasLiteralSpan && canMergeIntoBucket(item))
          || candidates.find(canMergeIntoBucket)
          || null;
        if (bucket) {
          if (bucket.name !== origName) renameMap.set(origName, bucket.name);
          if (autoFill && field.fill_by === 'ai' && bucket.fill_by !== 'ai') {
            bucket.fill_by = 'ai';
            if (bucket.fieldRef) {
              bucket.fieldRef.fill_by = 'ai';
            }
          }
          if (!bucket.instruction && field.instruction) {
            bucket.instruction = field.instruction;
            if (bucket.fieldRef) bucket.fieldRef.instruction = field.instruction;
          }
          if (hasLiteralSpan) bucket.hasLiteralSpan = true;
          if (!bucket.filledValue && ownFilledValue) bucket.filledValue = ownFilledValue;
          if (bucket.fieldRef) {
            bucket.fieldRef.candidate_ids.push(...field.candidate_ids);
          } else {
            const created = {
              name: bucket.name,
              subject: bucket.subject,
              fill_by: bucket.fill_by,
              ...(bucket.instruction ? { instruction: bucket.instruction } : {}),
              candidate_ids: [...field.candidate_ids],
            };
            bucket.fieldRef = created;
            finalFields.push(created);
          }
          continue;
        }
      }

      let finalName = origName;
      if (takenNames.has(origName)) {
        finalName = allocateUniqueName(origName, chapterTitle);
        renameMap.set(origName, finalName);
      }
      takenNames.set(finalName, { kind, isList, subject: normSubject });
      const createdField = {
        name: finalName,
        subject: normSubject || field.subject,
        fill_by: field.fill_by,
        ...(field.instruction ? { instruction: field.instruction } : {}),
        candidate_ids: [...field.candidate_ids],
      };
      if (!isList) {
        registerScalarBucket(
          `${origName}\u0000${kind}\u0000${normSubject}`,
          `${finalName}\u0000${kind}\u0000${normSubject}`,
          {
            name: finalName,
            kind,
            subject: createdField.subject,
            fill_by: createdField.fill_by,
            instruction: createdField.instruction,
            hasLiteralSpan,
            filledValue: ownFilledValue,
            fieldRef: createdField,
          },
        );
      }
      finalFields.push(createdField);
    }

    disambiguateSplitContainerNames(finalFields);
    disambiguateRuleFieldNames(finalFields, f => f.__chapterTitle || f.subject);
    const ruleFieldRenameByChapter = new Map();
    for (const f of finalFields) {
      if (f.fill_by === 'rule' && f.__chapterId && f.__origName && f.name !== f.__origName) {
        if (!ruleFieldRenameByChapter.has(f.__chapterId)) ruleFieldRenameByChapter.set(f.__chapterId, new Map());
        ruleFieldRenameByChapter.get(f.__chapterId).set(f.__origName, f.name);
      }
      delete f.__chapterTitle;
      delete f.__chapterId;
      delete f.__origName;
    }

    // 同步把 parts 子项与外层同名的共享标量 subject/fill_by/instruction 对齐
    for (const f of finalFields) {
      if (!Array.isArray(f.parts)) continue;
      f.parts = f.parts.map((p) => {
        const b = scalarBuckets.get(`${p.name}\u0000attachment\u0000${textOf(p.subject || f.subject)}`);
        if (!b) return p;
        return {
          name: p.name,
          subject: b.subject,
          fill_by: b.fill_by,
          ...(b.instruction ? { instruction: b.instruction } : {}),
        };
      });
    }

    await applyTemplateClassification({
      openXmlHelperService,
      selections: {
        fields: finalFields,
        ignored_candidate_ids: mergedIgnored,
        positions: mergedPositions,
        removals: mergedRemovals,
        headings: mergedHeadings,
        repeats: mergedRepeats,
        ...(mergedTableExpansions.length ? { table_expansions: mergedTableExpansions } : {}),
      },
      input: workspaceStore.getBidTemplateSourceRelativePath(),
      output: workspaceStore.getBidTemplateBlankRelativePath(),
      fieldsOutput: workspaceStore.getBidTemplateFieldsRelativePath(),
      signal,
    });

    const scanHasBodyMap = new Map((scan.chapters || []).map(ch => [ch.id, ch.has_body_content]));
    const definitions = workspaceStore.readBidTemplateFields();
    definitions.chapters = (definitions.chapters || []).map(ch => ({
      ...ch,
      ...(typeof scanHasBodyMap.get(ch.id) === 'boolean' ? { has_body_content: scanHasBodyMap.get(ch.id) } : {}),
    }));

    // 收集并追加全部 generated 生成章节（按目录叶子顺序排列，并对与原模版不同主体/不同类型撞名的字段自动消歧）
    const leaves = collectOutlineLeaves(numberOutline(outline));
    const leafById = new Map(leaves.map(({ item }) => [item.id, item]));
    const localToGlobalNameByAttached = new Map();
    const disambiguateGeneratedItem = (g, renameMap, scopeLabel) => {
      for (const gf of g.fields || []) {
        const rawName = gf.name.trim();
        const mappedName = renameMap.get(rawName) || rawName;
        const gfSubject = textOf(gf.subject);
        const gfKind = gf.kind;
        const taken = takenNames.get(mappedName);
        if (taken && (taken.isList || taken.kind !== gfKind || taken.subject !== gfSubject)) {
          const finalName = allocateUniqueName(mappedName, scopeLabel);
          renameMap.set(rawName, finalName);
          takenNames.set(finalName, { kind: gfKind, isList: false, subject: gfSubject });
        } else if (!taken) {
          takenNames.set(mappedName, { kind: gfKind, isList: false, subject: gfSubject });
        }
      }
      return remapGeneratedItemFieldNames(g, renameMap);
    };
    const allGeneratedRaw = [];
    for (const { item } of leaves) {
      const chArt = chapterArtifactMap.get(item.id);
      if (chArt?.fill?.generated?.length) {
        if (!localToGlobalNameByChapter.has(item.id)) localToGlobalNameByChapter.set(item.id, new Map());
        const renameMap = localToGlobalNameByChapter.get(item.id);
        for (const g of chArt.fill.generated) {
          allGeneratedRaw.push(disambiguateGeneratedItem({ ...g, after_node_id: item.id }, renameMap, g.title?.trim() || item.title));
        }
      }
      const attArt = attachedArtifactMap.get(item.id);
      if (attArt?.generated?.length) {
        if (!localToGlobalNameByAttached.has(item.id)) localToGlobalNameByAttached.set(item.id, new Map());
        const attRenameMap = localToGlobalNameByAttached.get(item.id);
        for (const g of attArt.generated) {
          allGeneratedRaw.push(disambiguateGeneratedItem({ ...g, after_node_id: item.id }, attRenameMap, g.title?.trim() || item.title));
        }
      }
    }

    const genIssues = [];
    const pageNodes = numberedNodes(outline);
    const blankLayout = allGeneratedRaw.length > 0
      ? await readTemplateLayout({
          openXmlHelperService,
          input: workspaceStore.getBidTemplateBlankRelativePath(),
          signal,
        })
      : null;
    const baseScopeForGen = {
      chapters: blankLayout
        ? definitions.chapters.map(ch => ({
            ...ch,
            blocks: blankLayout.blocks.filter(b => b.index >= ch.start_block && b.index < ch.end_block),
          }))
        : definitions.chapters,
      fields: definitions.fields,
    };
    const expandedGen = readGeneratedTemplates(allGeneratedRaw, baseScopeForGen, outline, pageNodes, genIssues, {
      generatedIdPrefix: 'g',
    });

    let finalGenChapters = [];
    let finalGenFields = [];
    if (expandedGen.chapters.length > 0 && genIssues.filter(i => i.severity === 'blocking').length === 0) {
      const appended = await appendGeneratedChapters({
        openXmlHelperService,
        input: workspaceStore.getBidTemplateBlankRelativePath(),
        output: workspaceStore.getBidTemplateGeneratedBaseRelativePath(),
        chapters: expandedGen.chapters.map(({ id, title, blocks }) => ({ id, ...(title ? { title } : {}), blocks })),
        fields: expandedGen.fields.map(({ generated: _g, ...f }) => f),
        signal,
      });
      const ranges = new Map(appended.chapters.map(item => [item.id, item]));
      const details = new Map(appended.fields.map(f => [f.id, f]));
      finalGenChapters = expandedGen.chapters.map(chapter => ({
        id: chapter.id,
        title: chapter.title || chapter.section,
        auto_fill: true,
        ...(chapter.title ? { heading: true } : {}),
        generated: {
          mode: chapter.mode,
          after: chapter.after,
          basis: chapter.basis,
          ...(chapter.owner_rule_id ? { owner_rule_id: chapter.owner_rule_id } : {}),
          blocks: chapter.blocks,
          field_ids: collectGeneratedBlockFieldIds(chapter.blocks),
        },
        start_block: ranges.get(chapter.id).start_block,
        end_block: ranges.get(chapter.id).end_block,
      }));
      finalGenFields = expandedGen.fields.map(field => ({
        ...field,
        generated: true,
        ...(details.get(field.id)?.signature ? { signature: true } : {}),
        ...(details.get(field.id)?.context ? { context: details.get(field.id).context } : {}),
      }));
    } else {
      const baseAbsPath = workspaceStore.resolveWorkspaceFilePath(workspaceStore.getBidTemplateGeneratedBaseRelativePath());
      fs.rmSync(baseAbsPath, { force: true });
    }

    const assembledChapters = [...definitions.chapters, ...finalGenChapters];
    const assembledFields = [...definitions.fields, ...finalGenFields];
    const layout = finalGenChapters.length
      ? await readTemplateLayout({
          openXmlHelperService,
          input: workspaceStore.getBidTemplateGeneratedBaseRelativePath(),
          signal,
        })
      : (blankLayout || await readTemplateLayout({
          openXmlHelperService,
          input: workspaceStore.getBidTemplateBlankRelativePath(),
          signal,
        }));

    // 建立每个章节节点（含挂在其后的 generated 章节）所拥有的字段 ID 集合
    const fieldIdsByOwnerNode = new Map();
    const addOwnerFields = (ownerId, fIds) => {
      if (!ownerId) return;
      if (!fieldIdsByOwnerNode.has(ownerId)) fieldIdsByOwnerNode.set(ownerId, new Set());
      const set = fieldIdsByOwnerNode.get(ownerId);
      for (const fid of fIds) set.add(fid);
    };
    const chaptersWithBlocks = assembledChapters.map(ch => ({
      ...ch,
      blocks: layout.blocks.filter(b => b.index >= ch.start_block && b.index < ch.end_block),
    }));
    for (const ch of chaptersWithBlocks) {
      const fids = collectLayoutFieldIds(ch.blocks);
      addOwnerFields(ch.generated ? ch.generated.after : ch.id, fids);
    }

    const allEntries = {};
    const overrideEntries = {};
    const localNameByFieldId = new Map();
    const pendingCrossLinks = [];
    const unitsByOwnerKey = new Map();
    const isCrossChapterLink = lnk => Boolean(lnk?.source?.source_chapter_id || lnk?.source?.source_attached_node_id);

    const applyArtifactFillToNode = (ownerNodeId, art, isAttached = false) => {
      const ownedSet = fieldIdsByOwnerNode.get(ownerNodeId);
      if (!ownedSet?.size) return;
      const ownedFields = assembledFields.filter(f => ownedSet.has(f.id) && (!isAttached || f.generated));
      if (!ownedFields.length) return;
      const renameMap = isAttached
        ? (localToGlobalNameByAttached.get(ownerNodeId) || new Map())
        : (localToGlobalNameByChapter.get(ownerNodeId) || new Map());
      const globalToLocalName = new Map();
      for (const [localName, globalName] of renameMap.entries()) {
        globalToLocalName.set(globalName, localName);
      }
      for (const field of ownedFields) {
        const localName = globalToLocalName.get(field.name);
        if (localName && localName !== field.name) {
          localNameByFieldId.set(field.id, localName);
        }
      }
      const units = buildFillUnits(ownedFields);
      unitsByOwnerKey.set(isAttached ? `_attached_${ownerNodeId}` : ownerNodeId, units);
      if (!units.length && !Object.keys(art.user_overrides || {}).length) return;

      const repeatMap = isAttached ? new Map() : (localToGlobalRepeatByChapter.get(ownerNodeId) || new Map());
      const rawFill = art.fill || { values: [], rows: [], unresolved: [] };
      const rawLinks = rawFill.links || [];
      const localLinks = rawLinks.filter(lnk => !isCrossChapterLink(lnk));
      const crossLinks = rawLinks.filter(isCrossChapterLink);
      const deferredLinkTargets = [];
      for (const lnk of crossLinks) {
        const mappedTarget = {
          ...lnk.target,
          name: renameMap.get(lnk.target.name) || lnk.target.name,
          ...(lnk.target.table_id ? { table_id: repeatMap.get(lnk.target.table_id) || lnk.target.table_id } : {}),
        };
        deferredLinkTargets.push(mappedTarget);
        pendingCrossLinks.push({
          targetOwnerKey: isAttached ? `_attached_${ownerNodeId}` : ownerNodeId,
          target: mappedTarget,
          source: lnk.source,
          form: lnk.form,
        });
      }

      const remappedFill = remapFillNamesAndRepeats({ ...rawFill, links: localLinks }, renameMap, repeatMap);
      const fillEval = validateBusinessTemplateFillResult(
        { ...remappedFill, generated: [] },
        units,
        imageIds,
        outline,
        null,
        runtimeFacts,
        { deferredLinkTargets },
      );
      if (fillEval.value?.entries) {
        Object.assign(allEntries, fillEval.value.entries);
      } else {
        // 即便单章部分字段未决，也尽力写入有效项，绝不丢弃其他字段已填值
        Object.assign(allEntries, bestEffortBindFillToUnits(remappedFill, units, imageIds, pageNodes, runtimeFacts));
      }

      if (art.user_overrides && typeof art.user_overrides === 'object') {
        const localTableIndex = buildLocalTableIndexMap(ownedFields);
        for (const unit of groupFieldUnits(ownedFields)) {
          const localName = globalToLocalName.get(unit.name) || unit.name;
          let ov;
          if (unit.table_id) {
            const localIdx = localTableIndex.get(unit.table_id);
            // 表格与重复条目只按章内稳定序号与本地列名匹配，绝不使用会随前置章增删或跨章消歧而漂移的全局名。
            ov = localIdx !== undefined
              ? art.user_overrides[`rowIdx\u0000${localIdx}\u0000${unit.row}\u0000${localName}`]
              : undefined;
          } else {
            ov = art.user_overrides[`name\u0000${localName}`];
          }
          if (!ov) continue;
          for (const fid of unit.field_ids) {
            overrideEntries[fid] = { ...ov };
          }
        }
      }
    };

    for (const [chId, art] of chapterArtifactMap.entries()) {
      applyArtifactFillToNode(chId, art, false);
    }
    for (const [afterNodeId, art] of attachedArtifactMap.entries()) {
      applyArtifactFillToNode(afterNodeId, art, true);
    }

    const mergedEntries = { ...allEntries, ...overrideEntries };
    const cleanField = f => Object.fromEntries(Object.entries(f).filter(([k]) => !UNIT_STATE_KEYS.includes(k)));
    let populatedFields = assembledFields.map(f => ({
      ...cleanField(f),
      ...(localNameByFieldId.has(f.id) ? { local_name: localNameByFieldId.get(f.id) } : {}),
      ...(mergedEntries[f.id] || {}),
    }));

    const preferredSet = Array.isArray(preferredNodeIds) && preferredNodeIds.length
      ? new Set(preferredNodeIds.flatMap(nid => [...(fieldIdsByOwnerNode.get(nid) || [])]))
      : null;
    populatedFields = unifySharedScalarFieldValues(populatedFields, { preferredFieldIds: preferredSet }).nextFields;

    // 全局解析跨章联动：在各章字段、人工覆盖与共享标量归一就绪后，写入目标字段的最新跨章 link、派生 fact_ref 与显示值。
    if (pendingCrossLinks.length > 0) {
      const findUnitInOwner = (ownerKey, ref) => {
        const units = unitsByOwnerKey.get(ownerKey) || [];
        if (!Object.hasOwn(ref, 'table_id')) {
          return units.find(u => !u.table_id && u.name === ref.name) || null;
        }
        return units.find(u => u.table_id === ref.table_id && u.row === ref.row && u.name === ref.name) || null;
      };
      const populatedById = new Map(populatedFields.map(f => [f.id, f]));
      const crossLinkEntries = {};
      for (const item of pendingCrossLinks) {
        const targetUnit = findUnitInOwner(item.targetOwnerKey, item.target);
        const srcChId = item.source.source_chapter_id;
        const srcOwnerKey = srcChId || `_attached_${item.source.source_attached_node_id}`;
        const srcRenameMap = srcChId
          ? (localToGlobalNameByChapter.get(srcChId) || new Map())
          : (localToGlobalNameByAttached.get(item.source.source_attached_node_id) || new Map());
        const srcRepeatMap = srcChId ? (localToGlobalRepeatByChapter.get(srcChId) || new Map()) : new Map();
        const mappedSourceRef = {
          name: srcRenameMap.get(item.source.name) || item.source.name,
          ...(item.source.table_id ? { table_id: srcRepeatMap.get(item.source.table_id) || item.source.table_id, row: item.source.row } : {}),
        };
        const sourceUnit = findUnitInOwner(srcOwnerKey, mappedSourceRef);
        if (!targetUnit || !sourceUnit || targetUnit.kind !== 'text' || sourceUnit.kind !== 'text') continue;
        const sourceState = readUnitState(sourceUnit, populatedById);
        const derived = deriveLinkedFieldState(sourceState, unitLabel(sourceUnit), item.form, runtimeFacts);
        const nextState = { link: { source: sourceUnit.field_ids[0], form: item.form }, ...derived.state };
        for (const fid of targetUnit.field_ids) {
          crossLinkEntries[fid] = nextState;
        }
      }
      if (Object.keys(crossLinkEntries).length > 0) {
        populatedFields = populatedFields.map(f => (
          crossLinkEntries[f.id]
            ? { ...cleanField(f), ...crossLinkEntries[f.id] }
            : f
        ));
        populatedFields = unifySharedScalarFieldValues(populatedFields, { preferredFieldIds: preferredSet }).nextFields;
      }
    }

    if (Object.keys(runtimeFacts).length > 0) {
      populatedFields = applyRuntimeFactsToFields(populatedFields, runtimeFacts).nextFields;
    }

    const finalPayload = workspaceStore.writeBidTemplateFieldsPayload({
      version: 2,
      chapters: assembledChapters,
      fields: populatedFields,
    });

    // 汇总全部已编制的 rule-page 章节，绑定最新全局字段 ID 写出 rule-page-tables.json
    const rulePageArts = [...chapterArtifactMap.values()].filter(a => a.is_rule_page && Array.isArray(a.rule_tables));
    if (rulePageArts.length > 0) {
      const fullSpecs = collectRuleTableSpecs(
        { template: finalPayload, layout, chapters: chaptersWithBlocks, fields: populatedFields },
        outline,
      );
      const remappedTables = [];
      const remappedUnresolved = [];
      // 将规则表行数据与未决项中因跨章消歧改名的字段列名同步映射到最新全局规格列名。
      const remapRuleColumnLabel = (colLabel, validLabels, renameMap) => {
        if (!renameMap?.size || validLabels.has(colLabel)) return colLabel;
        const direct = renameMap.get(colLabel);
        if (direct && validLabels.has(direct)) return direct;
        const dupMatch = String(colLabel || '').match(/^(.*?)（第(\d+)格）$/);
        if (dupMatch) {
          const renamedBase = renameMap.get(dupMatch[1]);
          if (renamedBase) {
            const candidate = `${renamedBase}（第${dupMatch[2]}格）`;
            if (validLabels.has(candidate)) return candidate;
          }
        }
        return colLabel;
      };
      for (const rArt of rulePageArts) {
        const chSpecs = fullSpecs.filter(s => s.node_id === rArt.chapter_id);
        const ruleRenames = ruleFieldRenameByChapter.get(rArt.chapter_id);
        const localTables = rArt.rule_tables || [];
        const localToFullId = new Map();
        const fullSpecById = new Map();
        const mappedTableById = new Map();
        localTables.forEach((lt, idx) => {
          const specIdx = Number.isInteger(lt.chapter_spec_index) ? lt.chapter_spec_index : idx;
          const fullSpec = chSpecs[specIdx];
          if (fullSpec) {
            const sourceId = lt.source_spec_id || lt.id;
            localToFullId.set(sourceId, fullSpec.id);
            localToFullId.set(lt.id, fullSpec.id);
            fullSpecById.set(fullSpec.id, fullSpec);
            const { chapter_spec_index: _csi, source_spec_id: _ssi, node_id: _nid, ...tablePayload } = lt;
            let nextRows = tablePayload.rows;
            if (ruleRenames?.size && fullSpec.kind === 'list' && !tablePayload.rebuild && Array.isArray(tablePayload.rows)) {
              nextRows = tablePayload.rows.map((row) => {
                const ref = row.from ?? row.like;
                const templateRow = Number.isInteger(ref) ? fullSpec.rows?.[ref - 1] : null;
                if (!templateRow || !row.values || typeof row.values !== 'object') return row;
                const validLabels = new Set((templateRow.cells || []).map(c => c.label));
                const nextValues = {};
                for (const [k, v] of Object.entries(row.values)) {
                  nextValues[remapRuleColumnLabel(k, validLabels, ruleRenames)] = v;
                }
                return { ...row, values: nextValues };
              });
            }
            const remapped = { ...tablePayload, id: fullSpec.id, rows: nextRows };
            remappedTables.push(remapped);
            mappedTableById.set(fullSpec.id, remapped);
          }
        });
        for (const u of rArt.rule_unresolved || []) {
          const fullTid = localToFullId.get(u.id);
          if (!fullTid) continue;
          let column = u.column;
          const fullSpec = fullSpecById.get(fullTid);
          const mappedTable = mappedTableById.get(fullTid);
          if (ruleRenames?.size && fullSpec?.kind === 'list' && !mappedTable?.rebuild && Number.isInteger(u.row)) {
            const targetRow = mappedTable?.rows?.[u.row - 1];
            const ref = targetRow?.from ?? targetRow?.like;
            const templateRow = Number.isInteger(ref) ? fullSpec.rows?.[ref - 1] : null;
            if (templateRow) {
              const validLabels = new Set((templateRow.cells || []).map(c => c.label));
              column = remapRuleColumnLabel(column, validLabels, ruleRenames);
            }
          }
          remappedUnresolved.push({ ...u, id: fullTid, column });
        }
      }
      const relevantSpecs = fullSpecs.filter(s => remappedTables.some(t => t.id === s.id));
      const compiledRules = validateRulePageResult(
        { tables: remappedTables, unresolved: remappedUnresolved },
        relevantSpecs,
        outline,
      );
      if (compiledRules.value?.tables) {
        workspaceStore.saveRulePageTables({
          version: RULE_PAGE_TABLES_VERSION,
          updated_at: new Date().toISOString(),
          tables: compiledRules.value.tables,
        });
      }
    }

    return {
      payload: finalPayload,
      layout,
      chaptersWithBlocks,
      leafById,
    };
  });
}

function remapGeneratedItemFieldNames(genItem, renameMap) {
  if (!renameMap?.size) return genItem;
  const mapName = n => renameMap.get(String(n || '').trim()) || String(n || '').trim();
  return {
    ...genItem,
    ...(Array.isArray(genItem.fields)
      ? { fields: genItem.fields.map(f => ({ ...f, name: mapName(f.name) })) }
      : {}),
    blocks: (genItem.blocks || []).map((b) => {
      if (b.attachment) return { attachment: mapName(b.attachment) };
      if (b.text) {
        return {
          text: b.text.replace(GENERATED_FIELD_PATTERN, (_, fn) => `{{${mapName(fn)}}}`),
        };
      }
      return b;
    }),
  };
}

function remapFillNamesAndRepeats(fill, renameMap, repeatMap) {
  const mapName = n => (n && renameMap?.get(n)) || n;
  const mapTid = t => (t && repeatMap?.get(t)) || t;
  return {
    values: (fill.values || []).map(v => ({ ...v, name: mapName(v.name) })),
    rows: (fill.rows || []).map(r => ({
      ...r,
      table_id: mapTid(r.table_id),
      values: (r.values || []).map(v => ({ ...v, name: mapName(v.name) })),
    })),
    unresolved: (fill.unresolved || []).map(u => ({
      ...u,
      ...(u.name ? { name: mapName(u.name) } : {}),
      ...(u.table_id ? { table_id: mapTid(u.table_id) } : {}),
    })),
    blank: (fill.blank || []).map(b => ({
      ...b,
      ...(b.name ? { name: mapName(b.name) } : {}),
      ...(b.table_id ? { table_id: mapTid(b.table_id) } : {}),
    })),
    links: (fill.links || []).map(l => ({
      ...l,
      target: {
        ...l.target,
        name: mapName(l.target.name),
        ...(l.target.table_id ? { table_id: mapTid(l.target.table_id) } : {}),
      },
      source: {
        ...l.source,
        name: mapName(l.source.name),
        ...(l.source.table_id ? { table_id: mapTid(l.source.table_id) } : {}),
      },
    })),
  };
}

function bestEffortBindFillToUnits(fill, units, imageIds, pageNodes, runtimeFacts) {
  const entries = {};
  const scalars = new Map(units.filter(u => !u.table_id).map(u => [u.name, u]));
  const tables = groupTableUnits(units);
  const applyItemToUnit = (unit, item) => {
    if (!unit || !item) return;
    if (item.fact_ref) {
      const val = resolveFactRefDisplayValue(item.fact_ref, runtimeFacts);
      if (val) {
        for (const id of unit.field_ids) entries[id] = { value: val, fact_ref: item.fact_ref };
      }
    } else if (item.image_id && imageIds.has(item.image_id)) {
      for (const id of unit.field_ids) entries[id] = { image_id: item.image_id };
    } else if (Array.isArray(item.selected) && item.selected.length) {
      for (const id of unit.field_ids) entries[id] = { selected: item.selected };
    } else if (typeof item.value === 'string' && item.value.trim()) {
      const conv = convertAgentPageRefs(item.value.replace(/\r\n?/g, '\n'), pageNodes, '').value;
      for (const id of unit.field_ids) entries[id] = { value: conv };
    }
  };
  for (const v of fill.values || []) applyItemToUnit(scalars.get(v.name), v);
  for (const r of fill.rows || []) {
    const tbl = tables.get(r.table_id);
    if (!tbl) continue;
    for (const v of r.values || []) {
      applyItemToUnit(tbl.cells.get(`${r.row}\u0000${v.name}`), v);
    }
  }
  for (const b of fill.blank || []) {
    if (!b.table_id) {
      const u = scalars.get(b.name);
      if (u) for (const id of u.field_ids) entries[id] = { blank: true };
    } else {
      const tbl = tables.get(b.table_id);
      if (!tbl) continue;
      const targets = b.name
        ? [tbl.cells.get(`${b.row}\u0000${b.name}`)].filter(Boolean)
        : [...tbl.cells.values()].filter(c => c.row === b.row);
      for (const u of targets) for (const id of u.field_ids) entries[id] = { blank: true };
    }
  }
  for (const uItem of fill.unresolved || []) {
    if (!uItem.table_id) {
      const u = scalars.get(uItem.name);
      if (u) for (const id of u.field_ids) entries[id] = { unresolved_reason: uItem.reason };
    } else {
      const tbl = tables.get(uItem.table_id);
      if (!tbl) continue;
      const targets = uItem.name
        ? [tbl.cells.get(`${uItem.row}\u0000${uItem.name}`)].filter(Boolean)
        : [...tbl.cells.values()].filter(c => c.row === uItem.row);
      for (const u of targets) for (const id of u.field_ids) entries[id] = { unresolved_reason: uItem.reason };
    }
  }
  return entries;
}

// 按章节内字段出现顺序为表格或可重复条目分配稳定的章内序号，防止前置章节增删块导致全局 table_id 顺延失配。
function buildLocalTableIndexMap(fields = []) {
  const map = new Map();
  for (const field of fields) {
    if (field.table_id && !map.has(field.table_id)) {
      map.set(field.table_id, map.size);
    }
  }
  return map;
}

// 将用户在确认弹窗或编辑弹窗中手工改写的字段值同步写回对应单章 JSON 的 user_overrides，确保后续单节重生成其他章重建底稿时不丢失。
async function persistUserOverridesToChapterArtifacts({ workspaceStore, openXmlHelperService, prevFields, nextEntries, signal }) {
  const artifacts = workspaceStore.readBusinessChapterArtifacts();
  if (!artifacts.length || !workspaceStore.hasAssembledBidTemplate?.()) return;
  const template = workspaceStore.readBidTemplateFields();
  const layout = await readTemplateLayout({
    openXmlHelperService,
    input: workspaceStore.getBidTemplateBaseRelativePath(),
    signal,
  });
  const prevById = new Map((prevFields || []).map(f => [f.id, f]));
  const nextFields = (template.fields || []).map(f => ({
    ...Object.fromEntries(Object.entries(f).filter(([k]) => !UNIT_STATE_KEYS.includes(k))),
    ...(nextEntries[f.id] || {}),
  }));
  const nextById = new Map(nextFields.map(f => [f.id, f]));

  const ownerByFieldId = new Map();
  const fieldIdsByArtKey = new Map();
  for (const ch of template.chapters || []) {
    const blocks = layout.blocks.filter(b => b.index >= ch.start_block && b.index < ch.end_block);
    const fids = collectLayoutFieldIds(blocks);
    const key = ch.generated
      ? (artifacts.some(a => a.key === ch.generated.after) ? ch.generated.after : `_attached_${ch.generated.after}`)
      : ch.id;
    if (!fieldIdsByArtKey.has(key)) fieldIdsByArtKey.set(key, new Set());
    const set = fieldIdsByArtKey.get(key);
    for (const fid of fids) {
      ownerByFieldId.set(fid, key);
      set.add(fid);
    }
  }
  const localTableIndexByArtKey = new Map();
  for (const [artKey, fidSet] of fieldIdsByArtKey.entries()) {
    const owned = nextFields.filter(f => fidSet.has(f.id));
    localTableIndexByArtKey.set(artKey, buildLocalTableIndexMap(owned));
  }

  const dirtyArtifacts = new Map();
  for (const unit of groupFieldUnits(nextFields)) {
    const beforeState = readUnitState(unit, prevById);
    const afterState = readUnitState(unit, nextById);
    if (JSON.stringify(beforeState) === JSON.stringify(afterState)) continue;
    for (const fid of unit.field_ids) {
      const artKey = ownerByFieldId.get(fid);
      if (!artKey) continue;
      if (!dirtyArtifacts.has(artKey)) {
        const existing = workspaceStore.readBusinessChapterArtifact(artKey);
        if (existing) dirtyArtifacts.set(artKey, existing);
      }
      const art = dirtyArtifacts.get(artKey);
      if (art) {
        const localName = nextById.get(fid)?.local_name || unit.name;
        let patch;
        if (unit.table_id) {
          const localIdx = localTableIndexByArtKey.get(artKey)?.get(unit.table_id);
          patch = localIdx !== undefined ? { [`rowIdx\u0000${localIdx}\u0000${unit.row}\u0000${localName}`]: afterState } : {};
        } else {
          patch = { [`name\u0000${localName}`]: afterState };
        }
        art.user_overrides = { ...(art.user_overrides || {}), ...patch };
      }
    }
  }
  for (const [artKey, artData] of dirtyArtifacts.entries()) {
    workspaceStore.writeBusinessChapterArtifact(artKey, { ...artData, updated_at: new Date().toISOString() });
  }
}

// 汇总已落盘的商务单章产物与跨轨附件摘要，供规则和页码（cat:rule-page）及一致性审计（flow:audit）精准核对已附证件与页码归属。
function summarizeBusinessChapterArtifacts({ workspaceStore, outline = [] }) {
  const leaves = collectOutlineLeaves(numberOutline(outline));
  const leafById = new Map(leaves.map(({ item }) => [item.id, item]));
  const leafOrderById = new Map(leaves.map(({ item }, index) => [item.id, index]));
  const artifacts = workspaceStore.readBusinessChapterArtifacts();
  const chapters = [];
  const crossTrackAttachments = [];

  const summarizeFillAndGen = (fill = {}) => {
    const attachedImages = [];
    for (const v of fill.values || []) {
      if (v.image_id) attachedImages.push({ field_name: v.name, image_id: v.image_id });
    }
    for (const r of fill.rows || []) {
      for (const v of r.values || []) {
        if (v.image_id) attachedImages.push({ field_name: v.name, table_id: r.table_id, row: r.row, image_id: v.image_id });
      }
    }
    const filledScalars = (fill.values || [])
      .filter(v => !v.image_id)
      .map(v => ({
        name: v.name,
        ...(v.fact_ref ? { fact_ref: v.fact_ref } : { value: String(v.value || v.selected?.join('、') || '').slice(0, 120) }),
      }));
    const unresolvedFields = (fill.unresolved || []).map(u => ({
      ...(u.name ? { name: u.name } : {}),
      ...(u.table_id ? { table_id: u.table_id, row: u.row } : {}),
      reason: u.reason,
    }));
    const blankFields = (fill.blank || []).map(b => b.name || `${b.table_id}#${b.row}`);
    const generatedItems = (fill.generated || []).map(g => ({
      mode: g.mode,
      after_number: g.after,
      ...(g.title ? { title: g.title } : {}),
      basis: g.basis,
      attachment_fields: (g.blocks || []).filter(b => b.attachment).map(b => b.attachment),
    }));
    return { filledScalars, attachedImages, unresolvedFields, blankFields, generatedItems };
  };

  for (const { data } of artifacts) {
    if (data.kind === 'attached') {
      const targetLeaf = leafById.get(data.after_node_id);
      const summary = summarizeFillAndGen({ ...(data.fill || {}), generated: data.generated || [] });
      crossTrackAttachments.push({
        after_node_id: data.after_node_id,
        after_number: targetLeaf?.number || '',
        after_title: targetLeaf?.title || '',
        owner_rule_id: data.owner_rule_id,
        generated_sections: summary.generatedItems,
        attached_images: summary.attachedImages,
        unresolved_fields: summary.unresolvedFields,
      });
      continue;
    }
    if (data.is_rule_page) continue;
    const leaf = leafById.get(data.chapter_id);
    const summary = summarizeFillAndGen(data.fill || {});
    chapters.push({
      chapter_id: data.chapter_id,
      number: leaf?.number || '',
      title: leaf?.title || '',
      content_mode: leaf?.content_mode || '',
      owner_rule_id: data.owner_rule_id,
      filled_scalars: summary.filledScalars,
      row_count: (data.fill?.rows || []).length,
      attached_images: summary.attachedImages,
      unresolved_fields: summary.unresolvedFields,
      blank_fields: summary.blankFields,
      generated_sections: summary.generatedItems,
    });
  }

  chapters.sort((a, b) => (leafOrderById.get(a.chapter_id) ?? Number.MAX_SAFE_INTEGER) - (leafOrderById.get(b.chapter_id) ?? Number.MAX_SAFE_INTEGER));
  crossTrackAttachments.sort((a, b) => (leafOrderById.get(a.after_node_id) ?? Number.MAX_SAFE_INTEGER) - (leafOrderById.get(b.after_node_id) ?? Number.MAX_SAFE_INTEGER));
  return { chapters, cross_track_attachments: crossTrackAttachments };
}

// 兼容旧调用点：清理指定章节切片的单章产物。
async function commitScopedBusinessFill({
  workspaceStore,
  openXmlHelperService,
  chapterIds = null,
  generated = null,
  entries = {},
  signal,
}) {
  if (!Array.isArray(chapterIds) || !chapterIds.length) {
    if (generated !== undefined && workspaceStore.hasAssembledBidTemplate?.()) {
      await saveGeneratedTemplates({ workspaceStore, openXmlHelperService, generated, signal });
    }
    if (workspaceStore.hasAssembledBidTemplate?.()) {
      workspaceStore.saveBidTemplateFieldValues(entries || {});
    }
  }
}

// 局部重置指定章节切片的商务单章产物，保留其他商务章节已编译数据。
async function resetScopedBusinessTemplateFill({ workspaceStore, chapterIds, ownerRuleIds = null }) {
  if (!workspaceStore.hasBidTemplate?.()) return;
  const chapterSet = new Set((Array.isArray(chapterIds) ? chapterIds : []).map(v => String(v || '').trim()).filter(Boolean));
  const ownerSet = new Set((Array.isArray(ownerRuleIds) ? ownerRuleIds : [ownerRuleIds]).map(v => String(v || '').trim()).filter(Boolean));
  workspaceStore.removeBusinessChapterArtifacts((data, key) => (
    chapterSet.has(key)
    || (data?.chapter_id && chapterSet.has(data.chapter_id))
    || (ownerSet.size > 0 && data?.owner_rule_id && ownerSet.has(data.owner_rule_id))
  ));
}

// 排列确认弹窗中的商务章节顺序。
function arrangeReviewChapters(chapters, outline) {
  const leaves = collectOutlineLeaves(numberOutline(outline));
  const order = new Map(leaves.map(({ item }, index) => [item.id, index]));
  const labels = new Map(leaves.map(({ item }) => [item.id, [item.number, item.title].filter(Boolean).join(' ')]));
  const bodies = new Map();
  for (const chapter of chapters.filter(item => item.generated?.mode === 'body')) {
    bodies.set(chapter.generated.after, [...(bodies.get(chapter.generated.after) || []), ...chapter.blocks]);
  }
  return chapters
    .filter(chapter => chapter.generated?.mode !== 'body')
    .map((chapter, index) => ({
      chapter: chapter.generated
        ? { ...chapter, attached_to: labels.get(chapter.generated.after) }
        : { ...chapter, blocks: [...chapter.blocks, ...(bodies.get(chapter.id) || [])] },
      key: [order.get(chapter.generated?.after ?? chapter.id) ?? Number.MAX_SAFE_INTEGER, chapter.generated ? 1 : 0, index],
    }))
    .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2])
    .map(item => item.chapter);
}

// 构造资信库图片归属对象名称。
function imageOwnerLabels(snapshot = {}) {
  const labels = new Map();
  for (const item of snapshot.certificates || []) labels.set(`certificate\u0000${item.certificateId}`, `资质：${item.name || '未命名'}`);
  for (const item of snapshot.employees || []) labels.set(`employee\u0000${item.employeeId}`, `员工：${item.name || '未命名'}`);
  for (const item of snapshot.projects || []) labels.set(`project\u0000${item.projectId}`, `业绩：${item.projectName || '未命名'}`);
  for (const item of snapshot.otherMaterials || []) labels.set(`other\u0000${item.materialId}`, `其他：${item.name || '未命名'}`);
  return labels;
}

// 加载商务模版确认/编辑弹窗完整版式与填写项快照。
async function loadBusinessFillReview({ workspaceStore, credentialLibraryService, openXmlHelperService }) {
  if (!workspaceStore.hasAssembledBidTemplate?.()) {
    await assembleBusinessTemplateFromChapterArtifacts({
      workspaceStore,
      openXmlHelperService,
      credentialLibraryService,
    });
  }
  const { layout, chapters, fields: rawFields } = await loadBusinessFillScope({ workspaceStore, openXmlHelperService });
  const runtimeFacts = workspaceStore.readContentGenerationRuntime?.()?.runtimeFacts || {};
  const fields = Object.keys(runtimeFacts).length
    ? applyRuntimeFactsToFields(rawFields, runtimeFacts).nextFields
    : rawFields;
  const fieldsById = new Map(fields.map(field => [field.id, field]));
  const snapshot = credentialLibraryService.load();
  const owners = imageOwnerLabels(snapshot);
  const units = groupFieldUnits(fields);
  const unitsByFieldId = new Map(units.flatMap(unit => unit.field_ids.map(id => [id, unit])));
  const outline = workspaceStore.loadTechnicalPlan().outlineData?.outline || [];
  const numbersById = new Map([...numberedNodes(outline)].map(([number, item]) => [item.id, number]));
  return {
    units: units.map((unit) => {
      const { link, fact_ref: _factRef, ...state } = readUnitState(unit, fieldsById);
      const source = link && unitsByFieldId.get(link.source);
      return {
        key: unit.key,
        name: unit.name,
        kind: unit.kind,
        fill_by: unit.fill_by,
        field_ids: unit.field_ids,
        ...(unit.field_ids.every(id => fieldsById.get(id)?.signature) ? { signature: true } : {}),
        ...(unit.subject ? { subject: unit.subject } : {}),
        ...(unit.section ? { section: unit.section } : {}),
        ...(unit.instruction ? { instruction: unit.instruction } : {}),
        ...(unit.options ? { options: unit.options } : {}),
        ...(unit.table_id ? { table_id: unit.table_id, row: unit.row, ...(unit.entry ? { entry: true } : {}) } : {}),
        ...state,
        ...(typeof state.value === 'string' ? { value: toAgentPageRefs(state.value, numbersById) } : {}),
        ...(source ? { link: { key: source.key, form: link.form, source_name: unitLabel(source) } } : {}),
      };
    }),
    rule_field_ids: fields.filter(isRuleField).map(field => field.id),
    base_size: layout.base_size,
    chapters: arrangeReviewChapters(chapters, outline).map(chapter => ({
      id: chapter.id,
      title: chapter.title,
      auto_fill: chapter.auto_fill !== false,
      ...(chapter.attached_to ? { attached_to: chapter.attached_to } : {}),
      blocks: chapter.blocks,
    })),
    images: (snapshot.images || []).map(image => ({
      image_id: image.imageId,
      group: image.ownerType === 'profile' ? '企业资料' : owners.get(`${image.ownerType}\u0000${image.ownerId}`) || '其他',
      label: CREDENTIAL_IMAGE_FIELD_LABELS[image.fieldKey] || image.fieldKey,
      name: image.customName || image.originalName,
      asset_url: image.assetUrl,
    })),
  };
}

// 正文页实时截取商务或规则单章预览 Word：已回填时截 bid-template.docx，未进入 STEP 06 回填前截 bid-template-source.docx。
async function previewBusinessChapter({ workspaceStore, openXmlHelperService, nodeId }) {
  if (!workspaceStore.hasBidTemplate()) return null;
  if (workspaceStore.hasRenderedBidTemplate?.()) {
    const chapter = (workspaceStore.readBidTemplateFields().chapters || []).find(item => item.id === nodeId);
    if (!chapter || (chapter.rule_page && !workspaceStore.readRulePageTables())) return null;
    return openXmlHelperService.createTemplateChapterDocx({
      input: workspaceStore.getBidTemplateRelativePath(),
      startBlock: chapter.start_block,
      endBlock: chapter.end_block,
    });
  }
  const scanChapter = (workspaceStore.readBidTemplateScan?.().chapters || []).find(item => item.id === nodeId);
  if (!scanChapter || scanChapter.rule_page) return null;
  return openXmlHelperService.createTemplateChapterDocx({
    input: workspaceStore.getBidTemplateSourceRelativePath(),
    startBlock: scanChapter.start_block,
    endBlock: scanChapter.end_block,
  });
}

// 以有效底稿按最新字段值（自动代入最新 runtimeFacts）与规则表回填生成商务模版 Word。
async function renderBusinessTemplate({
  workspaceStore,
  credentialLibraryService,
  openXmlHelperService,
  fields,
  runtimeFacts = null,
  signal,
  output = workspaceStore.getBidTemplateRelativePath(),
  forExport = false,
  removeRowFieldIds = [],
}) {
  const effectiveFacts = runtimeFacts || workspaceStore.readContentGenerationRuntime?.()?.runtimeFacts || {};
  const effectiveFields = Object.keys(effectiveFacts).length
    ? applyRuntimeFactsToFields(fields, effectiveFacts).nextFields
    : fields;

  const imagePaths = new Map((credentialLibraryService.load().images || []).map(image => [image.imageId, `credential-library/${image.relativePath}`]));
  const outline = workspaceStore.loadTechnicalPlan().outlineData?.outline;
  const displayPageRefs = createPageRefDisplay(outline, { forExport });
  const missingImages = new Set();
  const values = [];
  for (const field of effectiveFields) {
    if (Object.hasOwn(field, 'image_id')) {
      const image = imagePaths.get(field.image_id);
      if (image) values.push({ id: field.id, image });
      else missingImages.add(field.name);
    } else if (Object.hasOwn(field, 'selected')) {
      values.push(field.kind === 'select' ? { id: field.id, option: field.selected[0] } : { id: field.id, selected: field.selected });
    } else if (Object.hasOwn(field, 'blank')) {
      values.push({ id: field.id, blank: true });
    } else if (Object.hasOwn(field, 'value')) {
      const text = textOf(field.value);
      if (!text) values.push({ id: field.id, blank: true });
      else values.push({ id: field.id, value: displayPageRefs(field.value) });
    } else if (forExport && field.signature) {
      values.push({ id: field.id, blank: true });
    }
  }
  const ruleTables = buildRuleTableFills(workspaceStore.readRulePageTables(), outline, { forExport });
  await enqueueTemplateWrite(() => openXmlHelperService.runJob({
    action: 'fill-template-fields',
    request: {
      input: workspaceStore.getBidTemplateBaseRelativePath(),
      output,
      values,
      rule_tables: ruleTables,
      remove_row_field_ids: removeRowFieldIds,
    },
    timeoutMs: FILL_RENDER_TIMEOUT_MS,
    signal,
  }));
  return missingImages;
}

// 剔除已被删除资信图片的已填统计。
function excludeMissingImages(stats, missingImages) {
  if (!missingImages.size) return {};
  return {
    filled_count: Math.max(0, (stats.filled_count || 0) - missingImages.size),
    unresolved: [...(stats.unresolved || []), ...[...missingImages].map(label => ({ label, reason: '所选资信库图片已删除，保留占位' }))],
  };
}

// 当动态事实（如 bid_total_amount）发生变化时，精确重代入绑定了 fact_ref 的字段并刷新 bid-template.docx。
async function resubstituteBusinessTemplateFacts({
  workspaceStore,
  credentialLibraryService,
  openXmlHelperService,
  runtimeFacts,
  businessFillState,
  signal,
}) {
  if (!workspaceStore.hasAssembledBidTemplate?.()) return { synced: false, updatedCount: 0, businessFill: businessFillState };
  const fields = workspaceStore.readBidTemplateFields().fields || [];
  const { updatedUnitCount, entries, nextFields } = applyRuntimeFactsToFields(fields, runtimeFacts);
  if (updatedUnitCount === 0) return { synced: false, updatedCount: 0, businessFill: businessFillState };

  if (businessFillState?.phase === 'completed') {
    await renderBusinessTemplate({
      workspaceStore,
      credentialLibraryService,
      openXmlHelperService,
      fields: nextFields,
      runtimeFacts,
      signal,
    });
  }
  workspaceStore.saveBidTemplateFieldValues(entries);
  return {
    synced: true,
    updatedCount: updatedUnitCount,
    businessFill: businessFillState ? { ...businessFillState, updated_at: new Date().toISOString() } : businessFillState,
  };
}

// 填写完成后在界面编辑并保存商务字段取值（同时写回单章 JSON 的 user_overrides）。
async function editBusinessFillValues({ workspaceStore, credentialLibraryService, openXmlHelperService, state, values }) {
  const scopeFieldIds = new Set((await loadBusinessFillScope({ workspaceStore, openXmlHelperService })).fields.map(field => field.id));
  const fields = workspaceStore.readBidTemplateFields().fields || [];
  const runtimeFacts = workspaceStore.readContentGenerationRuntime?.()?.runtimeFacts || {};
  const entries = buildConfirmedEntries(fields, values, workspaceStore.loadTechnicalPlan().outlineData?.outline, runtimeFacts);
  const nextFields = fields.map(field => ({
    ...Object.fromEntries(Object.entries(field).filter(([key]) => !UNIT_STATE_KEYS.includes(key))),
    ...(entries[field.id] || {}),
  }));
  const missingImages = await renderBusinessTemplate({
    workspaceStore,
    credentialLibraryService,
    openXmlHelperService,
    fields: nextFields,
    runtimeFacts,
  });
  await persistUserOverridesToChapterArtifacts({
    workspaceStore,
    openXmlHelperService,
    prevFields: fields,
    nextEntries: entries,
  });
  workspaceStore.saveBidTemplateFieldValues(entries);
  const stats = summarizeFillStats(nextFields.filter(field => scopeFieldIds.has(field.id)));
  return { ...state, ...stats, ...excludeMissingImages(stats, missingImages), confirmed_by: 'user', updated_at: new Date().toISOString() };
}

// 整本导出专用：以空白底稿和已确认字段值临时生成导出商务模版（清理清单表空闲行、签章留白）。
async function renderBusinessTemplateForExport({ workspaceStore, credentialLibraryService, openXmlHelperService, signal, onFailure }) {
  workspaceStore.ensureBidTemplateBlank();
  const template = workspaceStore.readBidTemplateFields();
  const runtimeFacts = workspaceStore.readContentGenerationRuntime?.()?.runtimeFacts || {};
  const substituted = Object.keys(runtimeFacts).length
    ? applyRuntimeFactsToFields(template.fields || [], runtimeFacts).nextFields
    : (template.fields || []);
  const { fields, idleFieldIds } = applyListRowMarks(substituted);
  const name = `bid-template-export-${crypto.randomUUID()}.docx`;
  const output = path.posix.join(path.posix.dirname(workspaceStore.getBidTemplateRelativePath()), name);
  const outputPath = path.join(path.dirname(workspaceStore.getBidTemplatePath()), name);
  const cleanup = () => fs.rmSync(outputPath, { force: true });
  try {
    const missingImages = await renderBusinessTemplate({
      workspaceStore,
      credentialLibraryService,
      openXmlHelperService,
      fields,
      runtimeFacts,
      output,
      signal,
      forExport: true,
      removeRowFieldIds: idleFieldIds,
    });
    return { input: output, chapters: template.chapters || [], fields, missingImages, cleanup };
  } catch (error) {
    onFailure?.(error);
    cleanup();
    throw error;
  }
}

// 统计并入导出章节中仍待人工处理的填写项数。
function countPendingUnits(fields = [], fieldIds = []) {
  const exported = new Set(fieldIds);
  const fieldsById = new Map(fields.map(field => [field.id, field]));
  return groupFieldUnits(fields).filter((unit) => {
    if (!unit.field_ids.some(id => exported.has(id))) return false;
    if (unit.field_ids.every(id => fieldsById.get(id)?.signature)) return false;
    const state = readUnitState(unit, fieldsById);
    return !hasFilledValue(state) && !state.blank;
  }).length;
}

// 将商务章节版式块渲染为规则表上下文文本。
function renderLayoutText(blocks = [], fieldsById, markers) {
  const lines = [];
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      const text = (block.segments || []).map(segment => (segment.field_id
        ? (markers.has(segment.field_id) ? markers.get(segment.field_id) : `［${fieldsById.get(segment.field_id)?.name || '待填写'}］`)
        : segment.break ? '\n' : segment.tab ? ' ' : segment.text || '')).join('');
      if (text.trim()) lines.push(text);
    } else if (block.type === 'field') {
      lines.push(markers.has(block.field_id) ? markers.get(block.field_id) : renderLayoutText(block.blocks, fieldsById, markers).join('\n'));
    } else if (block.type === 'table') {
      const marked = new Set();
      for (const row of block.rows || []) {
        const cells = row.cells.map(cell => renderLayoutText(cell.blocks, fieldsById, markers).join(' '));
        const marker = cells.find(cell => /^【T\d+[：:]/.test(cell));
        if (marker) {
          if (!marked.has(marker)) lines.push(marker);
          marked.add(marker);
          continue;
        }
        lines.push(`| ${cells.join(' | ')} |`);
      }
    }
  }
  return lines;
}

function findLayoutTable(blocks = [], fieldIds) {
  for (const block of blocks) {
    if (block.type === 'field') {
      const nested = findLayoutTable(block.blocks, fieldIds);
      if (nested) return nested;
    }
    if (block.type !== 'table') continue;
    if ((block.rows || []).some(row => row.cells.some(cell => [...collectLayoutFieldIds(cell.blocks)].some(id => fieldIds.has(id))))) return block;
  }
  return null;
}

// 提取模版表格各行各格的标签、可填状态、原始版式块与纵向合并标记，供规则表校验和预览复用。
function describeTableRows(table, ids, fieldsById, markers) {
  const vMergeRows = new Set();
  (table.rows || []).forEach((row, rowIndex) => {
    for (const cell of row.cells || []) {
      if (cell.row_span > 1) {
        for (let offset = 0; offset < cell.row_span; offset += 1) vMergeRows.add(rowIndex + offset);
      }
    }
  });
  const result = [];
  (table.rows || []).forEach((row, rowIndex) => {
    const cells = (row.cells || []).filter(cell => cell.column !== undefined);
    const header = [...result].reverse().find(item => item.cells.length === cells.length && !item.cells.some(cell => cell.fill));
    const labels = [];
    const described = cells.map((cell, index) => {
      const fieldIds = [...collectLayoutFieldIds(cell.blocks)].filter(fieldId => ids.has(fieldId));
      const base = header?.cells[index]?.text || (fieldIds.length ? fieldsById.get(fieldIds[0])?.name : '') || `第${index + 1}格`;
      const label = labels.includes(base) ? `${base}（第${index + 1}格）` : base;
      labels.push(label);
      const cellMarkers = new Map([...markers, ...fieldIds.map(fieldId => [fieldId, `［待填：${label}］`])]);
      const text = renderLayoutText(cell.blocks, fieldsById, cellMarkers).join(' ').replace(/\s+/g, ' ').trim();
      return {
        column: cell.column,
        label,
        fill: fieldIds.length > 0,
        text,
        blocks: cell.blocks,
        rule_field_ids: fieldIds,
      };
    });
    result.push({ row: rowIndex + 1, has_vmerge: vMergeRows.has(rowIndex), cells: described });
  });
  return result;
}

// 收集当前目录中规则和页码章节的全部待编制规则表规格（T1…Tn）。
function collectRuleTableSpecs(scope, outline) {
  const ruleChapterIds = new Set(collectRulePageChapterIds(outline, scope.template));
  const basisById = new Map(collectOutlineLeaves(outline).map(({ item }) => [item.id, item.rule_basis]));
  const fieldsById = new Map((scope.template.fields || []).map(field => [field.id, field]));
  const specs = [];
  for (const chapter of scope.chapters.filter(item => ruleChapterIds.has(item.id))) {
    const chapterFieldIds = collectLayoutFieldIds(chapter.blocks);
    const ruleFields = (scope.template.fields || []).filter(field => chapterFieldIds.has(field.id) && field.fill_by === RULE_FILL_BY);
    const basis = basisById.get(chapter.id);
    const markers = new Map();
    const chapterSpecs = [];
    for (const tableId of [...new Set(ruleFields.filter(field => field.table_id).map(field => field.table_id))]) {
      const fields = ruleFields.filter(field => field.table_id === tableId);
      const id = `T${specs.length + chapterSpecs.length + 1}`;
      const ids = new Set(fields.map(field => field.id));
      const table = findLayoutTable(chapter.blocks, ids);
      if (!table) continue;
      for (const field of fields) markers.set(field.id, `［${id}待填：${field.name}］`);
      chapterSpecs.push({
        id,
        node_id: chapter.id,
        chapter: chapter.title,
        basis,
        kind: 'list',
        field_ids: fields.map(field => field.id),
        rows: describeTableRows(table, ids, fieldsById, markers),
      });
    }
    for (const field of ruleFields.filter(item => item.kind === 'table')) {
      const id = `T${specs.length + chapterSpecs.length + 1}`;
      markers.set(field.id, `【${id}：在此新建表格】`);
      chapterSpecs.push({
        id,
        node_id: chapter.id,
        chapter: chapter.title,
        basis,
        kind: 'new',
        name: field.name,
        ...(field.instruction ? { instruction: field.instruction } : {}),
        slot: field.id,
      });
    }
    const chapterText = renderLayoutText(chapter.blocks, fieldsById, markers).join('\n');
    specs.push(...chapterSpecs.map(spec => ({ ...spec, chapter_text: chapterText })));
  }
  return specs;
}

// 收集当前规则表所需的评分要求挂载文件列表。
function collectScoringReferenceFiles(specs, references) {
  const keys = new Set(specs.flatMap(spec => RULE_BASIS_KEYS[spec.basis] || []));
  return Object.entries(SCORING_REFERENCES)
    .filter(([key]) => keys.has(key) && references[key])
    .map(([key, reference]) => ({ path: reference.file, content: `${references[key]}\n` }));
}

// 描述单张规则表的应答依据。
function describeRuleBasis(basis, references) {
  const keys = RULE_BASIS_KEYS[basis];
  if (!keys) return '本表未指定应答依据：只依据表格所指的招标原文条款，不参考评分要求文件。';
  const describe = (key) => {
    const reference = SCORING_REFERENCES[key];
    return references[key] ? `参考 ${reference.file}` : `本次没有${reference.label}，只依据招标原文条款`;
  };
  if (keys.length === 1) return `本表应答${SCORING_REFERENCES[keys[0]].part}部分，${describe(keys[0])}。`;
  return `本表同时应答技术和商务：${keys.map(key => `${SCORING_REFERENCES[key].part}条目${describe(key)}`).join('；')}。`;
}

// 构造规则和页码 Agent 的待编制规则表输入 JSON。
function buildTablesInput(specs, references) {
  return {
    tables: specs.map(spec => ({
      id: spec.id,
      chapter: spec.chapter,
      kind: spec.kind,
      basis: describeRuleBasis(spec.basis, references),
      ...(spec.kind === 'list'
        ? {
            template_rows: spec.rows.map(row => {
              const fill = row.cells.filter(cell => cell.fill).map(cell => cell.label);
              return {
                row: row.row,
                text: `| ${row.cells.map(cell => cell.text).join(' | ')} |`,
                cells: row.cells.map(cell => cell.label),
                ...(fill.length ? { fill } : {}),
              };
            }),
          }
        : { name: spec.name }),
      ...(spec.instruction ? { instruction: spec.instruction } : {}),
      chapter_text: spec.chapter_text,
    })),
  };
}

// 判断当前目录是否存在需要编制的规则和页码章节（同时兼容预扫描与组装后的章节元数据）。
function hasRulePageChapters(workspaceStore, outline) {
  return workspaceStore.hasBidTemplate() && collectRulePageChapterIds(outline, workspaceStore.readBidTemplateChapterMetadata()).length > 0;
}

// 初始化规则和页码运行状态。
function initialRulePageState() {
  return {
    phase: 'compiling',
    status: 'running',
    table_count: 0,
    row_count: 0,
    unresolved: [],
    error: null,
    updated_at: new Date().toISOString(),
  };
}

// 统一执行商务模版填空与规则页码各阶段的确定性短路判断、单章 JSON 落盘、全文汇总组装、人工确认写回与 Word 回填动作。
async function executeDirect({
  options = {},
  catalog,
  projectContext,
  ruleId = null,
  targetNodeIds = null,
  workspaceStore,
  credentialLibraryService,
  openXmlHelperService,
  validatedValue,
  submission,
  stageBag = {},
  signal,
  onBusinessFillState = () => {},
  onRulePageState = () => {},
}) {
  const action = options.action;
  const scopedNodeIds = Array.isArray(targetNodeIds) && targetNodeIds.length
    ? targetNodeIds
    : (Array.isArray(projectContext?.targetNodes) && projectContext.targetNodes.length
        ? projectContext.targetNodes.map(n => n.id)
        : null);

  if (action === 'check-scoped-empty-fill-shortcut' || action === 'check-empty-fill-shortcut') {
    if (!workspaceStore.hasBidTemplate?.()) return { skipTask: true };
    const scan = workspaceStore.readBidTemplateScan();
    const targetSet = Array.isArray(scopedNodeIds) && scopedNodeIds.length ? new Set(scopedNodeIds) : null;
    const chapters = (scan.chapters || []).filter(ch => !ch.rule_page && (!targetSet || targetSet.has(ch.id)));
    // 仅当目标切片为空或全部为 auto_fill === false（纯人工填写章节）时才短路跳过；绝不因 candidate_count === 0 跳过需语义补槽的章节！
    if (!chapters.length || chapters.every(ch => ch.auto_fill === false)) {
      return { skipTask: true };
    }
    return {};
  }

  if (action === 'commit-scoped-fill') {
    if (!validatedValue?.template || !validatedValue?.fill) return {};
    const { outline } = catalog.read('outline.tree');
    splitAndSaveUnifiedChapterArtifacts({
      workspaceStore,
      outline,
      ruleId: ruleId || 'template-fill',
      isRulePage: false,
      isSingleSection: projectContext?.mode === 'single-section',
      scopedChapterIds: Array.isArray(scopedNodeIds) ? scopedNodeIds : null,
      template: validatedValue.template,
      fill: validatedValue.fill,
    });
    return {};
  }

  if (action === 'check-empty-rule-page-shortcut') {
    if (!workspaceStore.hasBidTemplate?.()) return { skipTask: true };
    const scan = workspaceStore.readBidTemplateScan();
    const { outline } = catalog.read('outline.tree');
    const ruleIds = collectRulePageChapterIds(outline, scan);
    if (!ruleIds.length) {
      onRulePageState({
        phase: 'completed',
        status: 'success',
        table_count: 0,
        row_count: 0,
        unresolved: [],
        error: null,
        updated_at: new Date().toISOString(),
      });
      return { skipTask: true };
    }
    return {};
  }

  if (action === 'commit-rule-page-stage') {
    if (!validatedValue?.template) return {};
    const { outline } = catalog.read('outline.tree');
    const scan = workspaceStore.readBidTemplateScan();
    const ruleChapterIds = scopedNodeIds?.length ? scopedNodeIds : collectRulePageChapterIds(outline, scan);
    splitAndSaveUnifiedChapterArtifacts({
      workspaceStore,
      outline,
      ruleId: 'rule-page',
      isRulePage: true,
      isSingleSection: false,
      scopedChapterIds: ruleChapterIds,
      template: validatedValue.template,
      fill: validatedValue.fill || { values: [], rows: [], unresolved: [] },
      ruleTables: validatedValue.rawTables || [],
      ruleUnresolved: validatedValue.rawUnresolved || [],
    });
    const rpStats = validatedValue.stats || { table_count: 0, row_count: 0, unresolved: [] };
    stageBag.pendingRulePageStats = rpStats;
    onRulePageState({
      phase: projectContext?.mode === 'rule-page-only' ? 'rendering' : 'compiled',
      status: 'running',
      table_count: rpStats.table_count || 0,
      row_count: rpStats.row_count || 0,
      unresolved: rpStats.unresolved || [],
      error: null,
      updated_at: new Date().toISOString(),
    });
    return {};
  }

  if (action === 'prepare-business-review') {
    const preferredNodeIds = Array.isArray(options.preferredNodeIds) && options.preferredNodeIds.length
      ? options.preferredNodeIds
      : null;
    await assembleBusinessTemplateFromChapterArtifacts({
      workspaceStore,
      openXmlHelperService,
      credentialLibraryService,
      preferredNodeIds,
      signal,
    });
    const scope = await loadBusinessFillScope({ workspaceStore, openXmlHelperService, signal });
    stageBag.businessScope = scope;
    const stats = summarizeFillStats(scope.fields);
    const skipReview = options.skipReview === true;
    if (options.hasBusinessTasks !== false) {
      onBusinessFillState({
        ...stats,
        phase: skipReview ? 'rendering' : 'reviewing',
        status: 'running',
        error: null,
        updated_at: new Date().toISOString(),
      });
    }
    return {};
  }

  if (action === 'apply-user-review') {
    const runtimeFacts = catalog.read('runtime.facts');
    const { outline } = catalog.read('outline.tree');
    const prevFields = workspaceStore.readBidTemplateFields().fields || [];
    const confirmedBy = submission ? 'user' : 'auto';
    stageBag.confirmedBy = confirmedBy;
    if (submission?.values) {
      const confirmedEntries = buildConfirmedEntries(prevFields, submission.values, outline, runtimeFacts);
      await persistUserOverridesToChapterArtifacts({
        workspaceStore,
        openXmlHelperService,
        prevFields,
        nextEntries: confirmedEntries,
        signal,
      });
      workspaceStore.saveBidTemplateFieldValues(confirmedEntries);
    }
    const scope = stageBag.businessScope || await loadBusinessFillScope({ workspaceStore, openXmlHelperService, signal });
    stageBag.businessScope = scope;
    const refreshedFields = workspaceStore.readBidTemplateFields().fields || [];
    const scopeIds = new Set(scope.fields.map(f => f.id));
    const stats = summarizeFillStats(refreshedFields.filter(f => scopeIds.has(f.id)));
    onBusinessFillState({
      ...stats,
      phase: 'rendering',
      status: 'running',
      confirmed_by: confirmedBy,
      error: null,
      updated_at: new Date().toISOString(),
    });
    return {};
  }

  if (action === 'render-business-template') {
    const runtimeFacts = catalog.read('runtime.facts');
    if (options.target === 'rule-page') {
      // rule-page-only 单独重新编制模式：重新汇总组装并回填 bid-template.docx
      await assembleBusinessTemplateFromChapterArtifacts({
        workspaceStore,
        openXmlHelperService,
        credentialLibraryService,
        signal,
      });
      const fields = workspaceStore.readBidTemplateFields().fields || [];
      const rpStats = stageBag.pendingRulePageStats || {};
      await renderBusinessTemplate({
        workspaceStore,
        credentialLibraryService,
        openXmlHelperService,
        fields,
        runtimeFacts,
        signal,
      });
      const rules = workspaceStore.readRulePageTables();
      onRulePageState({
        phase: 'completed',
        status: 'success',
        table_count: rpStats.table_count ?? (rules?.tables?.length || 0),
        row_count: rpStats.row_count ?? ((rules?.tables || []).reduce((s, t) => s + (t.rows?.length || 0), 0)),
        unresolved: rpStats.unresolved || [],
        error: null,
        updated_at: new Date().toISOString(),
      });
      return {};
    }

    const fields = workspaceStore.readBidTemplateFields().fields || [];
    let substituted = fields;
    if (Object.keys(runtimeFacts).length) {
      const applied = applyRuntimeFactsToFields(fields, runtimeFacts);
      substituted = applied.nextFields;
      if (applied.updatedUnitCount > 0) {
        workspaceStore.saveBidTemplateFieldValues(applied.entries);
      }
    }
    const missingImages = await renderBusinessTemplate({
      workspaceStore,
      credentialLibraryService,
      openXmlHelperService,
      fields: substituted,
      runtimeFacts,
      signal,
    });
    const scope = stageBag.businessScope || await loadBusinessFillScope({ workspaceStore, openXmlHelperService, signal });
    const scopeIds = new Set(scope.fields.map(f => f.id));
    if (options.hasBusinessTasks !== false) {
      const stats = summarizeFillStats(substituted.filter(f => scopeIds.has(f.id)));
      onBusinessFillState({
        ...stats,
        ...excludeMissingImages(stats, missingImages),
        ...(stageBag.confirmedBy ? { confirmed_by: stageBag.confirmedBy } : {}),
        phase: 'completed',
        status: 'success',
        error: null,
        updated_at: new Date().toISOString(),
      });
    }
    // 若本轮存在已编译完成的规则和页码章节产物，同步将 rule_page 状态推进至 completed
    const rules = workspaceStore.readRulePageTables();
    const rulePageArts = workspaceStore.readBusinessChapterArtifacts().filter(a => a.data?.is_rule_page);
    if (rules && rulePageArts.length > 0) {
      const unresolved = rulePageArts.flatMap(a => (a.data?.rule_unresolved || []).map(u => ({
        label: `${u.id} 第 ${u.row} 行 ${u.column}`,
        reason: u.reason,
      })));
      onRulePageState({
        phase: 'completed',
        status: 'success',
        table_count: rules.tables?.length || 0,
        row_count: (rules.tables || []).reduce((sum, table) => sum + (table.rows?.length || 0), 0),
        unresolved,
        error: null,
        updated_at: new Date().toISOString(),
      });
    }
    return {};
  }

  throw new Error(`openxml-business-template-tool 不支持的直调动作：${action}`);
}

module.exports = {
  TOOL_ID,
  RULE_PAGE_TABLES_VERSION,
  SCORING_REFERENCES,
  RULE_BASIS_KEYS,
  FIELD_KINDS,
  OPTION_KINDS,
  FILL_VALUE_KEYS,
  UNIT_STATE_KEYS,
  resolveFactRefDisplayValue,
  groupFieldUnits,
  findIdleListUnits,
  applyListRowMarks,
  buildFillUnits,
  hasFilledValue,
  readUnitState,
  unifySharedScalarFieldValues,
  groupTableUnits,
  buildFieldsInput,
  formatFieldsInputJson,
  unitLabel,
  rowLabel,
  summarizeFillStats,
  buildConfirmedEntries,
  applyRuntimeFactsToFields,
  collectLayoutFieldIds,
  collectActiveBidTemplateChapterIds,
  loadBusinessFillScope,
  renderScopedChaptersMarkdown,
  isTitleOnlyChapter,
  buildChapterInputs,
  readGeneratedTemplates,
  validateBusinessTemplateFillResult,
  validateRulePageResult,
  inferTableExpansions,
  renderFilledPreviewText,
  renderRulePagePreviewText,
  splitAndSaveUnifiedChapterArtifacts,
  assembleBusinessTemplateFromChapterArtifacts,
  persistUserOverridesToChapterArtifacts,
  summarizeBusinessChapterArtifacts,
  saveGeneratedTemplates,
  commitScopedBusinessFill,
  resetScopedBusinessTemplateFill,
  arrangeReviewChapters,
  loadBusinessFillReview,
  previewBusinessChapter,
  renderBusinessTemplate,
  excludeMissingImages,
  resubstituteBusinessTemplateFacts,
  editBusinessFillValues,
  renderBusinessTemplateForExport,
  countPendingUnits,
  collectRuleTableSpecs,
  collectScoringReferenceFiles,
  describeRuleBasis,
  buildTablesInput,
  hasRulePageChapters,
  initialRulePageState,
  executeDirect,
};
