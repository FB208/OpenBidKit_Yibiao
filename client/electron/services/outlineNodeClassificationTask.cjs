const Ajv = require('ajv');
const {
  APPENDIX_SPEC_CONTENT_MODES,
  CONTENT_MODES,
  CONTENT_MODE_LABELS,
  RULE_BASES,
  UNCLASSIFIED_CONTENT_MODE,
  buildOutlineInput,
  collectOutlineLeaves,
  numberOutline,
} = require('./technicalPlanOutline.cjs');
const {
  LEAF_CATEGORY_RULE,
  MARKDOWN_STRUCTURE_FILE,
  buildOutlineSectionHint,
  extractAppendixSpecs,
  prepareTenderStructure,
} = require('./outlineFormatExtraction.cjs');
const { AGENT_BLOCKS_FILE } = require('./pi/piOpenXmlTool.cjs');
const { formatProgressTitle } = require('./outlineGenerationTaskV2.cjs');

const CLASSIFICATION_OUTPUT_FILE = 'node-classifications.json';
const FULL_OUTLINE_INPUT_FILE = '当前完整目录树.md';
const UNCLASSIFIED_NODES_FILE = '待分类节点清单.json';

const STANDALONE_TECHNICAL_ALLOWED_MODES = new Set([
  'ai-generate',
  'engineering-appendix',
  'directory-generate',
  'manual-fill',
]);

const SOURCE_RANGE_SCHEMA = {
  type: 'object',
  required: ['start', 'end'],
  additionalProperties: false,
  properties: {
    source: { type: 'string', minLength: 1 },
    start: { type: 'integer', minimum: 0 },
    end: { type: 'integer', minimum: 1 },
  },
};

const NODE_CLASSIFICATION_JSON_SCHEMA = {
  type: 'object',
  required: ['items'],
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['node_id', 'content_mode', 'source'],
        additionalProperties: false,
        properties: {
          node_id: { type: 'string', minLength: 1 },
          content_mode: { type: 'string', enum: CONTENT_MODES },
          rule_basis: { type: 'string', enum: RULE_BASES },
          source: { anyOf: [SOURCE_RANGE_SCHEMA, { type: 'null' }] },
        },
        allOf: [
          {
            if: { properties: { content_mode: { const: 'rule-page' } }, required: ['content_mode'] },
            then: { properties: { rule_basis: { type: 'string', enum: RULE_BASES } }, required: ['rule_basis'] },
          },
        ],
      },
    },
  },
};

const ajv = new Ajv({ allErrors: true, strict: true });
const validateSchema = ajv.compile(NODE_CLASSIFICATION_JSON_SCHEMA);

// 统一归一化原文来源路径分隔符。
function normalizeSourcePath(value) {
  return String(value || '').trim().replace(/\\/g, '/');
}

// 构造待分类节点补分类任务的 Agent 提示词。
function createClassificationPrompt({ structure, outlineMode, sectionHint, existingSpecialCounts }) {
  const hasBlocks = [...(structure?.units?.values() || [])].some((unit) => unit.kind === 'blocks');
  const hasLines = Boolean(structure?.units?.has(MARKDOWN_STRUCTURE_FILE));
  const structureDescriptions = [
    hasBlocks ? `- ${AGENT_BLOCKS_FILE}：招标 Word 原件的原文结构，每行格式为“块号 [标记] 文本”，位置编号取块号整数。` : '',
    hasLines ? `- ${MARKDOWN_STRUCTURE_FILE}：招标文件带行号正文，每行以“L+六位行号 |”开头，位置编号取行号整数（去掉前导 0）。` : '',
  ].filter(Boolean);
  const sourceRule = !structure?.units?.size
    ? '当前无招标原文结构文件，所有节点的 source 统一填 null。'
    : structure.multipleSources
      ? `原文来自多份文件：若该节点在招标原文格式章节中有对应的现成表单格式或附表原表，填写 source={"start":起始位置,"end":结束位置后一个位置,"source":"来源路径或文件名"}（可选来源：${[...structure.units.keys()].join('、')}）；若招标原件中没有该新增章节的现成格式样表（或属于纯技术方案自编正文），source 填 null。`
      : '原文只有一份来源：若该节点在招标原文格式章节中有对应的现成表单格式或附表原表，填写 source={"start":起始位置,"end":结束位置后一个位置}（start 含、end 不含，无需填 source.source 字段）；若招标原件中没有该新增章节的现成格式样表（或属于纯技术方案自编正文），source 填 null。';

  const modeConstraint = outlineMode === 'standalone-technical'
    ? `\n4. 当前项目成册模式为“技术文件独立成册（standalone-technical）”，仅允许使用以下分类：${[...STANDALONE_TECHNICAL_ALLOWED_MODES].join('、')}。`
    : '';

  const uniquenessHint = `\n${outlineMode === 'standalone-technical' ? '5' : '4'}. 全目录唯一性约束：合并既有已分类节点后，全目录 content_mode="directory-generate" 叶子总数最多 1 个（当前已有 ${existingSpecialCounts.directoryGenerate} 个），全目录 content_mode="priced-boq" 叶子总数最多 1 个（当前已有 ${existingSpecialCounts.pricedBoq} 个）。`;

  const sampleSource = !structure?.units?.size
    ? 'null'
    : (structure.multipleSources ? '{"start":120,"end":145,"source":"来源路径或文件名"}' : '{"start":120,"end":145}');
  const secondSampleItem = outlineMode === 'standalone-technical'
    ? `{"node_id":"另一待分类节点ID","content_mode":"engineering-appendix","source":${sampleSource}}`
    : `{"node_id":"另一待分类节点ID","content_mode":"rule-page","rule_basis":"technical","source":${sampleSource}}`;
  const ruleBasisNote = outlineMode === 'standalone-technical'
    ? '（注意：当前为技术文件独立成册模式，不得使用 rule-page，所有条目均不要写 rule_basis 字段。）'
    : '（注意：仅当 content_mode="rule-page" 时必填 rule_basis，且只能取 "technical"、"business"、"both" 之一；其余分类不要写 rule_basis 字段。）';

  return `请只在当前工作目录内工作。已有材料足以判断，请自主完成分类，不要调用 ask-user。

任务：
用户在投标文件目录中手动新增或调整了部分叶子节点，这些节点当前处于“待分类”状态。请结合完整目录上下文与招标原文结构，为 ${UNCLASSIFIED_NODES_FILE} 中列出的每一个待分类叶子节点确定正式分类（content_mode）、规则应答依据（rule_basis，仅 rule-page 必填）以及在招标原文中的格式位置（source）。${sectionHint ? `\n${sectionHint}` : ''}

输入材料：
- ${FULL_OUTLINE_INPUT_FILE}：当前带编号的完整投标文件目录树（标为“（待分类）”的叶子即为本次需要分类的目标，其余已确定分类的节点仅供理解章节上下游语境，不要输出到结果中）。
- ${UNCLASSIFIED_NODES_FILE}：本次必须完成分类的全部目标叶子清单（含稳定 node_id、编号 number、标题 title、描述 description 与上级标题链 parent_titles）。
${structureDescriptions.join('\n')}

分类与字段规则：
1. ${LEAF_CATEGORY_RULE}
2. 覆盖要求：${CLASSIFICATION_OUTPUT_FILE} 的 items 数组必须且只能包含 ${UNCLASSIFIED_NODES_FILE} 中的全部 node_id，一一对应，不漏、不多、不重复，严禁修改 node_id。
3. source 位置规则：${sourceRule}${modeConstraint}${uniquenessHint}
${outlineMode === 'standalone-technical' ? '6' : '5'}. 将结果写入纯 JSON 文件 ${CLASSIFICATION_OUTPUT_FILE}（不要包裹 Markdown 代码块）。完整 JSON 结构示例：
{"items":[{"node_id":"从待分类清单复制的节点ID","content_mode":"ai-generate","source":null},${secondSampleItem}]}
${ruleBasisNote}程序已为该文件预置 Schema，写入后请调用 json-validation 工具（只传 {"file_path":"${CLASSIFICATION_OUTPUT_FILE}"}）自检；如校验报错请先修正文件再结束。`;
}

// 执行硬结构与业务唯一性规则校验，返回标准报告供 Agent 自动修复或提交。
function validateClassificationOutput(content, { targetNodeMap, existingLeaves, outlineMode, structure }) {
  const text = String(content || '').trim();
  if (!text) {
    return {
      value: null,
      issues: [{ severity: 'blocking', file: CLASSIFICATION_OUTPUT_FILE, message: `${CLASSIFICATION_OUTPUT_FILE} 未写入或内容为空，请写入完整的 JSON` }],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {
      value: null,
      issues: [{ severity: 'blocking', file: CLASSIFICATION_OUTPUT_FILE, message: `${CLASSIFICATION_OUTPUT_FILE} 不是合法 JSON：${error.message}` }],
    };
  }
  if (!validateSchema(parsed)) {
    return {
      value: null,
      issues: (validateSchema.errors || []).map((item) => ({
        severity: 'blocking',
        file: CLASSIFICATION_OUTPUT_FILE,
        path: item.instancePath || '/',
        message: `${CLASSIFICATION_OUTPUT_FILE} 不符合结构要求：${item.instancePath || '/'} ${item.message}`,
      })),
    };
  }

  const issues = [];
  const addIssue = (path, message) => issues.push({ severity: 'blocking', file: CLASSIFICATION_OUTPUT_FILE, path, message });
  const seenIds = new Set();
  const normalizedItems = [];

  parsed.items.forEach((entry, index) => {
    const itemPath = `/items/${index}`;
    const nodeId = String(entry.node_id || '').trim();
    const targetNode = targetNodeMap.get(nodeId);
    if (!targetNode) {
      addIssue(`${itemPath}/node_id`, `未知或无需分类的 node_id「${nodeId}」，只能填写 ${UNCLASSIFIED_NODES_FILE} 中列出的待分类节点 ID`);
      return;
    }
    if (seenIds.has(nodeId)) {
      addIssue(`${itemPath}/node_id`, `node_id「${nodeId}」（${targetNode.number} ${targetNode.title}）重复出现`);
      return;
    }
    seenIds.add(nodeId);

    const mode = entry.content_mode;
    if (!CONTENT_MODES.includes(mode)) {
      addIssue(`${itemPath}/content_mode`, `「${targetNode.title}」的 content_mode「${mode}」无效`);
    } else if (outlineMode === 'standalone-technical' && !STANDALONE_TECHNICAL_ALLOWED_MODES.has(mode)) {
      addIssue(
        `${itemPath}/content_mode`,
        `技术文件独立成册模式下，「${targetNode.title}」不能分类为 ${mode}（允许值：${[...STANDALONE_TECHNICAL_ALLOWED_MODES].join('、')}）`,
      );
    }

    if (mode === 'rule-page') {
      if (!RULE_BASES.includes(entry.rule_basis)) {
        addIssue(`${itemPath}/rule_basis`, `「${targetNode.title}」分类为 rule-page 时必须填写 rule_basis（technical | business | both）`);
      }
    } else if (entry.rule_basis !== undefined) {
      addIssue(`${itemPath}/rule_basis`, `「${targetNode.title}」分类为 ${mode} 时不得携带 rule_basis 字段`);
    }

    let normalizedSource = null;
    if (entry.source !== null) {
      if (!structure?.units?.size) {
        addIssue(`${itemPath}/source`, `当前没有可用的招标原文结构，「${targetNode.title}」的 source 必须填 null`);
      } else {
        let unitKey = '';
        if (entry.source.source) {
          unitKey = normalizeSourcePath(entry.source.source);
          if (!structure.units.has(unitKey)) {
            addIssue(
              `${itemPath}/source/source`,
              `「${targetNode.title}」的 source.source「${entry.source.source}」不在可选来源中（可选值：${[...structure.units.keys()].join('、')}）`,
            );
          }
        } else if (structure.units.size === 1) {
          unitKey = structure.units.keys().next().value;
        } else {
          addIssue(`${itemPath}/source`, `原文来自多份文件，「${targetNode.title}」填写非空 source 时必须指定 source.source`);
        }

        if (unitKey && structure.units.has(unitKey)) {
          const unit = structure.units.get(unitKey);
          const { start, end } = entry.source;
          if (start >= end) {
            addIssue(`${itemPath}/source`, `「${targetNode.title}」的位置 [${start}, ${end}) 无效，start 必须小于 end`);
          } else if (start < unit.min || end > unit.end) {
            addIssue(`${itemPath}/source`, `「${targetNode.title}」的位置 [${start}, ${end}) 超出原文范围 [${unit.min}, ${unit.end})`);
          } else {
            normalizedSource = structure.multipleSources
              ? { start, end, source: unitKey }
              : { start, end };
          }
        }
      }
    }

    normalizedItems.push({
      node_id: nodeId,
      content_mode: mode,
      ...(mode === 'rule-page' ? { rule_basis: entry.rule_basis } : {}),
      source: normalizedSource,
    });
  });

  for (const [nodeId, targetNode] of targetNodeMap.entries()) {
    if (!seenIds.has(nodeId)) {
      addIssue('/items', `遗漏了待分类节点「${targetNode.number} ${targetNode.title}」（node_id: ${nodeId}）`);
    }
  }

  if (!issues.length) {
    const classifiedById = new Map(normalizedItems.map((item) => [item.node_id, item]));
    const mergedDirectoryLeaves = [];
    const mergedPricedBoqLeaves = [];
    for (const leaf of existingLeaves) {
      const effectiveMode = classifiedById.get(leaf.id)?.content_mode || leaf.content_mode;
      if (effectiveMode === 'directory-generate') mergedDirectoryLeaves.push(`${leaf.number} ${leaf.title}`);
      if (effectiveMode === 'priced-boq') mergedPricedBoqLeaves.push(`${leaf.number} ${leaf.title}`);
    }
    if (mergedDirectoryLeaves.length > 1) {
      addIssue(
        '/items',
        `全目录最多只能有 1 个 content_mode="directory-generate"（目录生成）叶子节点，当前合并后共 ${mergedDirectoryLeaves.length} 个：${mergedDirectoryLeaves.join('、')}`,
      );
    }
    if (mergedPricedBoqLeaves.length > 1) {
      addIssue(
        '/items',
        `全目录最多只能有 1 个 content_mode="priced-boq"（已标价工程量清单）叶子节点，当前合并后共 ${mergedPricedBoqLeaves.length} 个：${mergedPricedBoqLeaves.join('、')}`,
      );
    }
  }

  return {
    value: issues.length ? null : { items: normalizedItems },
    issues,
  };
}

// 运行目录待分类节点自动补分类受管任务，校验通过后原子回写分类与原文位置。
async function runOutlineNodeClassificationTask({
  agentService,
  workspaceStore,
  openXmlHelperService,
  updateTask,
  checkpointTask,
  taskControl,
}) {
  const storedPlan = workspaceStore.loadTechnicalPlan() || {};
  if (!storedPlan.outlineData?.outline?.length) {
    throw new Error('当前没有可分类的目录，请先生成目录');
  }

  const numberedTree = numberOutline(storedPlan.outlineData.outline);
  const allLeafEntries = collectOutlineLeaves(numberedTree);
  const unclassifiedEntries = allLeafEntries.filter(({ item }) => item.content_mode === UNCLASSIFIED_CONTENT_MODE);
  if (!unclassifiedEntries.length) {
    checkpointTask({
      status: 'success',
      progress: 100,
      error: undefined,
      logs: ['当前目录无待分类节点'],
    });
    return;
  }

  const outlineMode = storedPlan.outlineGenerationTask?.stats?.agent?.resume_payload?.outline_mode
    || storedPlan.outlineMode
    || 'response-file';
  let logs = [`开始识别 ${unclassifiedEntries.length} 个待分类目录节点`];
  let currentProgress = 10;
  checkpointTask({ status: 'running', progress: currentProgress, logs });

  function publish(message, nextProgress = currentProgress) {
    const text = String(message || '').trim();
    if (text && text !== logs[logs.length - 1]) logs = [...logs, text];
    currentProgress = Math.max(currentProgress, nextProgress);
    updateTask({ status: 'running', progress: currentProgress, logs });
  }

  publish('正在读取招标原文结构与完整目录上下文', 20);
  const tenderStructure = await prepareTenderStructure({
    workspaceStore,
    openXmlHelperService,
    signal: taskControl.signal,
  });

  const targetNodeList = unclassifiedEntries.map(({ item, path }) => ({
    node_id: item.id,
    number: item.number,
    title: item.title,
    description: String(item.description || '').trim(),
    parent_titles: path.slice(0, -1),
  }));
  const targetNodeMap = new Map(targetNodeList.map((node) => [node.node_id, node]));
  const allLeaves = allLeafEntries.map(({ item }) => item);
  const existingClassifiedLeaves = allLeaves.filter((leaf) => !targetNodeMap.has(leaf.id));
  const existingSpecialCounts = {
    directoryGenerate: existingClassifiedLeaves.filter((leaf) => leaf.content_mode === 'directory-generate').length,
    pricedBoq: existingClassifiedLeaves.filter((leaf) => leaf.content_mode === 'priced-boq').length,
  };

  publish('Agent 正在分析章节用途与招标格式位置', 35);
  const agentResult = await agentService.runTask({
    title: '目录待分类节点自动分类',
    prompt: createClassificationPrompt({
      structure: tenderStructure,
      outlineMode,
      sectionHint: buildOutlineSectionHint(storedPlan),
      existingSpecialCounts,
    }),
    output_file: CLASSIFICATION_OUTPUT_FILE,
    files: [
      { path: FULL_OUTLINE_INPUT_FILE, content: buildOutlineInput(numberedTree) },
      { path: UNCLASSIFIED_NODES_FILE, content: `${JSON.stringify(targetNodeList, null, 2)}\n` },
      ...tenderStructure.files,
    ],
    json_validation_schemas: {
      [CLASSIFICATION_OUTPUT_FILE]: NODE_CLASSIFICATION_JSON_SCHEMA,
    },
    summary_enabled: false,
    max_retries: 1,
    signal: taskControl.signal,
    onActivity(event = {}) {
      const title = formatProgressTitle(event.message);
      if (title && event.visible !== false) publish(title, Math.min(85, Math.max(currentProgress, 45)));
    },
    validateOutput(candidate) {
      return validateClassificationOutput(candidate.output_content, {
        targetNodeMap,
        existingLeaves: allLeaves,
        outlineMode,
        structure: tenderStructure,
      });
    },
  });

  const classifiedItems = agentResult.validation_result.items;
  const sourcedAppendixItems = classifiedItems
    .filter((entry) => APPENDIX_SPEC_CONTENT_MODES.has(entry.content_mode) && entry.source)
    .map((entry) => ({
      id: entry.node_id,
      title: targetNodeMap.get(entry.node_id)?.title || '',
      content_mode: entry.content_mode,
      source: entry.source,
    }));
  const appendixSpecsPatch = sourcedAppendixItems.length
    ? extractAppendixSpecs(sourcedAppendixItems, tenderStructure, workspaceStore)
    : undefined;

  publish('正在写入节点分类结果', 92);
  const saved = workspaceStore.applyClassifiedOutlineNodes(classifiedItems, { appendixSpecsPatch });
  const summaryLines = classifiedItems.map((entry) => {
    const target = targetNodeMap.get(entry.node_id);
    const label = CONTENT_MODE_LABELS[entry.content_mode] || entry.content_mode;
    return `${target?.number || ''} ${target?.title || entry.node_id} → ${label}`.trim();
  });

  checkpointTask(
    {
      status: 'success',
      progress: 100,
      error: undefined,
      logs: [...logs, `已完成分类：${summaryLines.join('；')}`],
    },
    {},
    {
      outlineData: saved.outlineData,
      technicalPlanPatch: {
        outlineData: saved.outlineData,
        outlineGenerationTask: saved.outlineGenerationTask,
        contentGenerationRuntime: saved.contentGenerationRuntime,
      },
    },
  );
}

module.exports = {
  CLASSIFICATION_OUTPUT_FILE,
  NODE_CLASSIFICATION_JSON_SCHEMA,
  createClassificationPrompt,
  validateClassificationOutput,
  runOutlineNodeClassificationTask,
};
