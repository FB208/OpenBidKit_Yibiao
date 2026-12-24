const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CREDENTIAL_IMAGE_FIELD_LABELS } = require('../credentialLibraryService.cjs');
const { appendGeneratedChapters, readTemplateLayout } = require('../pi/piOpenXmlTool.cjs');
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
  isHtmlBodyMode,
  numberOutline,
} = require('../technicalPlanOutline.cjs');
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

function textOf(value) {
  return String(value ?? '').trim();
}

// 从 runtimeFacts 解析动态事实引用（amount 小写金额或 uppercase 中文大写）对应的显示文本。
function resolveFactRefDisplayValue(factRef, runtimeFacts = {}) {
  if (!factRef?.fact_key) return null;
  const fact = runtimeFacts?.[factRef.fact_key];
  if (!fact) return null;
  if (factRef.form === 'uppercase') {
    if (fact.uppercase) return String(fact.uppercase);
    if (fact.status === 'placeholder') return '【待填写：投标总价大写】';
    return toChineseAmount(fact.value) || String(fact.value || '');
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

// 将当前切片范围内的商务模版提取章节渲染为可读 Markdown 原文（含段落、表格与表底填报要求）。
function renderScopedChaptersMarkdown(scope) {
  const fieldsById = new Map((scope?.fields || []).map(field => [field.id, field]));
  const parts = [];
  for (const chapter of (scope?.chapters || []).filter(ch => !ch.generated)) {
    const body = renderLayoutText(chapter.blocks || [], fieldsById, new Map()).join('\n').trim();
    parts.push(`## ${chapter.title || chapter.id}\n\n${body || '（本章仅含标题，无预印正文与表格）'}`);
  }
  return `${parts.join('\n\n---\n\n') || '（当前范围无模版章节）'}\n`;
}

// 判断提取章节是否仅有标题（忽略标题原编号片段）而无正文、字段或表格。
function isTitleOnlyChapter(blocks = []) {
  if (collectLayoutFieldIds(blocks).size || blocks.some(block => block.type === 'table')) return false;
  return blocks.filter(block => (block.segments || []).some(segment => !segment.heading_number && textOf(segment.text))).length <= 1;
}

// 构造商务填写 Agent 的章节输入清单（显式标注纯标题章、人工填写章与章内既有非签章人工槽位）。
function buildChapterInputs(chapters, outline, fields = []) {
  const numbers = new Map(collectOutlineLeaves(numberOutline(outline)).map(({ item }) => [item.id, item.number]));
  const fieldsById = new Map((fields || []).map(field => [field.id, field]));
  return chapters
    .filter(chapter => !chapter.generated && numbers.has(chapter.id))
    .map((chapter) => {
      const autoFill = chapter.auto_fill !== false;
      const titleOnly = autoFill && isTitleOnlyChapter(chapter.blocks);
      const manualFields = [];
      const seenNames = new Set();
      for (const fieldId of collectLayoutFieldIds(chapter.blocks)) {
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

// 模块内统一串行队列，保证商务生成模板写 bid-template-base.docx 与商务填写、规则页码、动态事实重回填读 base 写 bid-template.docx 严格互斥串行。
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

// 在串行写队列内原子合并当前章节切片的商务生成章节（按切片章节与 cleanOwnerRuleIds 精准替换，不覆盖其他任务生成章）并局部写回本切片字段取值。
async function commitScopedBusinessFill({
  workspaceStore,
  openXmlHelperService,
  chapterIds = null,
  recordOwnerRuleId = null,
  cleanOwnerRuleIds = null,
  ownerRuleIds = null,
  generated = null,
  entries = {},
  signal,
}) {
  const scopedChapterSet = Array.isArray(chapterIds) && chapterIds.length ? new Set(chapterIds) : null;
  if (!scopedChapterSet) {
    if (generated !== undefined) {
      await saveGeneratedTemplates({ workspaceStore, openXmlHelperService, generated, signal });
    }
    workspaceStore.saveBidTemplateFieldValues(entries || {});
    return;
  }

  const effectiveCleanRuleIds = cleanOwnerRuleIds ?? ownerRuleIds ?? [];
  const cleanOwnerSet = new Set(
    (Array.isArray(effectiveCleanRuleIds) ? effectiveCleanRuleIds : [effectiveCleanRuleIds])
      .map(v => String(v || '').trim())
      .filter(Boolean),
  );

  return enqueueTemplateWrite(async () => {
    workspaceStore.ensureBidTemplateBlank();
    const blankLayout = await readTemplateLayout({
      openXmlHelperService,
      input: workspaceStore.getBidTemplateBlankRelativePath(),
      signal,
    });
    const currentPayload = workspaceStore.readBidTemplateFields();
    const fieldsById = new Map((currentPayload.fields || []).map(field => [field.id, field]));
    const extractedChapters = (currentPayload.chapters || []).filter(ch => !ch.generated);
    const extractedChapterIdSet = new Set(extractedChapters.map(ch => ch.id));

    const scopedExtractedFieldIds = new Set();
    for (const ch of extractedChapters) {
      if (!scopedChapterSet.has(ch.id)) continue;
      const chBlocks = blankLayout.blocks.filter(b => b.index >= ch.start_block && b.index < ch.end_block);
      collectLayoutFieldIds(chBlocks, scopedExtractedFieldIds);
    }

    const retainedGenChapters = (currentPayload.chapters || []).filter((ch) => {
      if (!ch.generated) return false;
      if (scopedChapterSet.has(ch.generated.after)) return false;
      if (ch.generated.owner_rule_id && cleanOwnerSet.has(ch.generated.owner_rule_id)) return false;
      if (!ch.generated.owner_rule_id && cleanOwnerSet.has('template-fill') && !extractedChapterIdSet.has(ch.generated.after)) {
        return false;
      }
      return true;
    });
    const retainedSpecs = retainedGenChapters.map(ch => ({
      id: ch.id,
      mode: ch.generated.mode,
      after: ch.generated.after,
      basis: ch.generated.basis,
      ownerRuleId: ch.generated.owner_rule_id || null,
      ...(ch.heading ? { title: ch.title } : {}),
      section: ch.title,
      blocks: ch.generated.blocks || [],
      fieldIds: ch.generated.field_ids || collectGeneratedBlockFieldIds(ch.generated.blocks || []),
      retained: true,
    }));
    const normalizedOwnerRuleId = String(recordOwnerRuleId || '').trim() || null;
    const incomingSpecs = (generated?.chapters || []).map(ch => ({
      id: ch.id,
      mode: ch.mode,
      after: ch.after,
      basis: ch.basis,
      ownerRuleId: normalizedOwnerRuleId || ch.owner_rule_id || null,
      ...(ch.title ? { title: ch.title } : {}),
      section: ch.title || ch.section,
      blocks: ch.blocks || [],
      fieldIds: collectGeneratedBlockFieldIds(ch.blocks || []),
      retained: false,
    }));
    const allGenSpecs = [...retainedSpecs, ...incomingSpecs];

    const retainedFieldIds = new Set(retainedSpecs.flatMap(spec => spec.fieldIds));
    const retainedGenFields = [...retainedFieldIds].map(id => fieldsById.get(id)).filter(Boolean);
    const incomingGenFields = generated?.fields || [];
    const allGenFieldsForAppend = [
      ...retainedGenFields.map(f => ({
        id: f.id,
        name: f.name,
        subject: f.subject,
        section: f.section,
        fill_by: f.fill_by,
        kind: f.kind,
      })),
      ...incomingGenFields.map(({ generated: _g, ...f }) => f),
    ];

    let finalGenChapters = [];
    let appendedDetails = new Map();
    if (allGenSpecs.length > 0) {
      const appended = await appendGeneratedChapters({
        openXmlHelperService,
        input: workspaceStore.getBidTemplateBlankRelativePath(),
        output: workspaceStore.getBidTemplateGeneratedBaseRelativePath(),
        chapters: allGenSpecs.map(({ id, title, blocks }) => ({ id, ...(title ? { title } : {}), blocks })),
        fields: allGenFieldsForAppend,
        signal,
      });
      const ranges = new Map(appended.chapters.map(item => [item.id, item]));
      appendedDetails = new Map(appended.fields.map(field => [field.id, field]));
      finalGenChapters = allGenSpecs.map(spec => ({
        id: spec.id,
        title: spec.title || spec.section,
        auto_fill: true,
        ...(spec.title ? { heading: true } : {}),
        generated: {
          mode: spec.mode,
          after: spec.after,
          basis: spec.basis,
          ...(spec.ownerRuleId ? { owner_rule_id: spec.ownerRuleId } : {}),
          blocks: spec.blocks,
          field_ids: spec.fieldIds,
        },
        start_block: ranges.get(spec.id).start_block,
        end_block: ranges.get(spec.id).end_block,
      }));
    } else {
      const baseAbsPath = workspaceStore.resolveWorkspaceFilePath(workspaceStore.getBidTemplateGeneratedBaseRelativePath());
      fs.rmSync(baseAbsPath, { force: true });
    }

    const cleanField = field => Object.fromEntries(Object.entries(field).filter(([k]) => !UNIT_STATE_KEYS.includes(k)));
    const nextExtractedFields = (currentPayload.fields || [])
      .filter(field => !field.generated)
      .map((field) => {
        if (!scopedExtractedFieldIds.has(field.id) && !Object.hasOwn(entries || {}, field.id)) {
          return field;
        }
        return { ...cleanField(field), ...(entries?.[field.id] || {}) };
      });

    const nextRetainedGenFields = retainedGenFields.map((field) => {
      const detail = appendedDetails.get(field.id);
      return {
        ...field,
        generated: true,
        ...(detail?.signature ? { signature: true } : {}),
        ...(detail?.context ? { context: detail.context } : {}),
      };
    });
    const nextIncomingGenFields = incomingGenFields.map((field) => {
      const detail = appendedDetails.get(field.id);
      return {
        ...cleanField(field),
        generated: true,
        ...(detail?.signature ? { signature: true } : {}),
        ...(detail?.context ? { context: detail.context } : {}),
        ...(entries?.[field.id] || {}),
      };
    });

    workspaceStore.writeBidTemplateFieldsPayload({
      ...currentPayload,
      chapters: [...extractedChapters, ...finalGenChapters],
      fields: [...nextExtractedFields, ...nextRetainedGenFields, ...nextIncomingGenFields],
    });
  });
}

// 局部重置指定章节切片的商务模版填写状态与附加生成章节，保留其他商务章节已填数据。
async function resetScopedBusinessTemplateFill({ workspaceStore, openXmlHelperService, chapterIds, ownerRuleIds = null, signal }) {
  if (!workspaceStore.hasBidTemplate?.() || !Array.isArray(chapterIds) || !chapterIds.length) return;
  await commitScopedBusinessFill({
    workspaceStore,
    openXmlHelperService,
    chapterIds,
    ownerRuleIds,
    generated: { chapters: [], fields: [] },
    entries: {},
    signal,
  });
}

// 排列确认弹窗中的商务章节顺序。
function arrangeReviewChapters(chapters, outline) {
  const leaves = collectOutlineLeaves(numberOutline(outline));
  const order = new Map(leaves.map(({ item }, index) => [item.id, index]));
  const labels = new Map(leaves.map(({ item }) => [item.id, `${item.number} ${item.title}`]));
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

// 正文页实时截取商务或规则单章预览 Word。
async function previewBusinessChapter({ workspaceStore, openXmlHelperService, nodeId }) {
  if (!workspaceStore.hasBidTemplate()) return null;
  const chapter = (workspaceStore.readBidTemplateFields().chapters || []).find(item => item.id === nodeId);
  if (!chapter || (chapter.rule_page && !workspaceStore.readRulePageTables())) return null;
  return openXmlHelperService.createTemplateChapterDocx({
    input: workspaceStore.getBidTemplateRelativePath(),
    startBlock: chapter.start_block,
    endBlock: chapter.end_block,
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
      else if (forExport && /^【待填写[：:]/.test(text)) {
        // 占位标记在导出时保留为待填写提示文字供投标人核查。
        values.push({ id: field.id, value: displayPageRefs(field.value) });
      } else {
        values.push({ id: field.id, value: displayPageRefs(field.value) });
      }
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
  if (!workspaceStore.hasBidTemplate?.()) return { synced: false, updatedCount: 0, businessFill: businessFillState };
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

// 填写完成后在界面编辑并保存商务字段取值。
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
        ? markers.get(segment.field_id) || `［${fieldsById.get(segment.field_id)?.name || '待填写'}］`
        : segment.break ? '\n' : segment.tab ? ' ' : segment.text || '')).join('');
      if (text.trim()) lines.push(text);
    } else if (block.type === 'field') {
      lines.push(markers.get(block.field_id) || renderLayoutText(block.blocks, fieldsById, markers).join('\n'));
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

function describeTableRows(table, ids, fieldsById, markers) {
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
      return { column: cell.column, label, fill: fieldIds.length > 0, text };
    });
    result.push({ row: rowIndex + 1, cells: described });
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

// 判断当前目录是否存在需要编制的规则和页码章节。
function hasRulePageChapters(workspaceStore, outline) {
  return workspaceStore.hasBidTemplate() && collectRulePageChapterIds(outline, workspaceStore.readBidTemplateFields()).length > 0;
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

// 统一执行商务模版填空与规则页码各阶段的确定性短路判断、阶段落盘、人工确认写回与 Word 回填动作。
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
  agentRunResult,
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
    workspaceStore.ensureBidTemplateBlank();
    const chapterIds = action === 'check-scoped-empty-fill-shortcut' ? scopedNodeIds : null;
    const scope = await loadBusinessFillScope({ workspaceStore, openXmlHelperService, chapterIds, signal });
    const units = buildFillUnits(scope.fields);
    stageBag.businessScope = scope;
    stageBag.businessUnits = units;
    if (!units.length && !scope.chapters.some(ch => ch.auto_fill !== false && isTitleOnlyChapter(ch.blocks))) {
      return { skipTask: true };
    }
    return {};
  }

  if (action === 'commit-scoped-fill') {
    if (!validatedValue?.entries) return {};
    const isSingleSection = projectContext?.mode === 'single-section';
    await commitScopedBusinessFill({
      workspaceStore,
      openXmlHelperService,
      chapterIds: scopedNodeIds,
      recordOwnerRuleId: ruleId,
      cleanOwnerRuleIds: isSingleSection || !ruleId ? [] : [ruleId],
      generated: validatedValue.generated,
      entries: validatedValue.entries,
      signal,
    });
    return {};
  }

  if (action === 'prepare-business-review') {
    workspaceStore.ensureBidTemplateBlank();
    const preferredNodeIds = Array.isArray(options.preferredNodeIds) && options.preferredNodeIds.length
      ? options.preferredNodeIds
      : null;
    let preferredFieldIds = null;
    if (preferredNodeIds) {
      const prefScope = await loadBusinessFillScope({
        workspaceStore,
        openXmlHelperService,
        chapterIds: preferredNodeIds,
        signal,
      });
      preferredFieldIds = new Set(prefScope.fields.map(f => f.id));
    }
    const currentFields = workspaceStore.readBidTemplateFields().fields || [];
    const unified = unifySharedScalarFieldValues(currentFields, { preferredFieldIds });
    if (unified.syncedFieldCount > 0) {
      workspaceStore.saveBidTemplateFieldValues(unified.entriesPatch, {
        scopedFieldIds: Object.keys(unified.entriesPatch),
      });
    }
    const scope = await loadBusinessFillScope({ workspaceStore, openXmlHelperService, signal });
    stageBag.businessScope = scope;
    const stats = summarizeFillStats(scope.fields);
    const skipReview = options.skipReview === true;
    onBusinessFillState({
      ...stats,
      phase: skipReview ? 'rendering' : 'reviewing',
      status: 'running',
      error: null,
      updated_at: new Date().toISOString(),
    });
    return {};
  }

  if (action === 'check-empty-rule-page-shortcut') {
    workspaceStore.ensureBidTemplateBlank();
    const scope = await loadBusinessFillScope({ workspaceStore, openXmlHelperService, signal });
    const { outline } = catalog.read('outline.tree');
    const specs = collectRuleTableSpecs(scope, outline);
    stageBag.rulePageSpecs = specs;
    if (!specs.length) {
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

  if (action === 'commit-fill-stage') {
    if (!validatedValue?.entries) return {};
    stageBag.pendingBusinessStage1Value = validatedValue;
    await catalog.persist('bid_template.fields', {
      generated: validatedValue.generated,
      entries: validatedValue.entries,
    }, { signal });
    const scope = await loadBusinessFillScope({ workspaceStore, openXmlHelperService, signal });
    stageBag.businessScope = scope;
    const freshStats = summarizeFillStats(scope.fields);
    const acceptedIssues = (agentRunResult?.accepted_issues || []).map(i => i.message);
    onBusinessFillState({
      ...validatedValue.stats,
      manual_count: freshStats.manual_count,
      phase: 'reviewing',
      status: 'running',
      ...(acceptedIssues.length ? { accepted_issues: acceptedIssues } : {}),
      error: null,
      updated_at: new Date().toISOString(),
    });
    return {};
  }

  if (action === 'apply-user-review') {
    const runtimeFacts = catalog.read('runtime.facts');
    const { outline } = catalog.read('outline.tree');
    const fields = catalog.read('bid_template.fields').fields || [];
    const confirmedBy = submission ? 'user' : 'auto';
    stageBag.confirmedBy = confirmedBy;
    if (submission?.values) {
      const confirmedEntries = buildConfirmedEntries(fields, submission.values, outline, runtimeFacts);
      await catalog.persist('bid_template.fields', { entries: confirmedEntries }, { signal });
    }
    const scope = stageBag.businessScope || await loadBusinessFillScope({ workspaceStore, openXmlHelperService, signal });
    stageBag.businessScope = scope;
    const refreshedFields = catalog.read('bid_template.fields').fields || [];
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

  if (action === 'commit-rule-page-stage') {
    if (!validatedValue?.tables) return {};
    stageBag.pendingRulePageValue = validatedValue;
    await catalog.persist('bid_template.rule_tables', {
      tables: validatedValue.tables,
    });
    return {};
  }

  if (action === 'render-business-template') {
    const runtimeFacts = catalog.read('runtime.facts');
    const fields = workspaceStore.readBidTemplateFields().fields || [];
    if (options.target === 'rule-page') {
      const rpStats = stageBag.pendingRulePageValue?.stats || {};
      onRulePageState({
        phase: 'rendering',
        status: 'running',
        table_count: rpStats.table_count || 0,
        row_count: rpStats.row_count || 0,
        unresolved: rpStats.unresolved || [],
        error: null,
        updated_at: new Date().toISOString(),
      });
      await renderBusinessTemplate({
        workspaceStore,
        credentialLibraryService,
        openXmlHelperService,
        fields,
        runtimeFacts,
        signal,
      });
      onRulePageState({
        phase: 'completed',
        status: 'success',
        table_count: rpStats.table_count || 0,
        row_count: rpStats.row_count || 0,
        unresolved: rpStats.unresolved || [],
        error: null,
        updated_at: new Date().toISOString(),
      });
      return {};
    }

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
