const fs = require('node:fs');
const path = require('node:path');
const {
  CONTENT_MODES,
  UNCLASSIFIED_CONTENT_MODE,
  NODE_ID_PATTERN,
  RULE_BASES,
  numberOutline,
  collectOutlineIds,
  acceptAgentOutline,
  findOutlineNode,
  collectOutlineLeaves,
  stripOutlineFields,
} = require('./technicalPlanOutline.cjs');
const Ajv = require('ajv');
const {
  OUTLINE_AGENT_TASK_KEY,
  TEMPLATE_EXTRACTION_AGENT_TASK_KEY,
} = require('./outlineGenerationAgentV2Config.cjs');
const { AGENT_BLOCKS_FILE } = require('./pi/piOpenXmlTool.cjs');
const { runTemplateExtractionTask } = require('./templateExtractionTask.cjs');
const {
  ENGINEERING_APPENDIX_RULE,
  LEAF_CATEGORY_RULE,
  MARKDOWN_STRUCTURE_FILE,
  OUTLINE_BASES,
  SELECTION_ONLY_FIELDS,
  prepareTenderStructure,
  buildOutlineSectionHint,
  createFormatOutlinePrompt,
  validateFormatOutline,
  validateAttachedNodeSources,
  filterOutlineByMode,
  collectFormatSources,
  collectTemplateItems,
  extractAppendixSpecs,
} = require('./outlineFormatExtraction.cjs');

const DEFAULT_ESTIMATED_SECTION_WORDS = 3000;
const OUTLINE_OUTPUT_FILE = 'outline.json';
const TECHNICAL_SCORE_GROUPS_FILE = 'technical-score-groups.json';
const SCORE_DIRECTORY_PLAN_FILE = 'score-directory-plan.json';
const LEAF_ALLOCATION_FILE = 'leaf-allocation.json';
const LEAF_ALLOCATION_CONTEXT_FILE = 'leaf-allocation-context.json';
const OUTLINE_REVIEW_FILE = 'outline-review.json';
const OUTLINE_REVIEW_CONTEXT_FILE = 'outline-review-context.json';
const STAGE_OUTPUT_FILES = {
  'initial-outline': [OUTLINE_OUTPUT_FILE],
  'score-planning': [TECHNICAL_SCORE_GROUPS_FILE, SCORE_DIRECTORY_PLAN_FILE],
  leaf_allocation: [LEAF_ALLOCATION_FILE],
  children_generation: [OUTLINE_OUTPUT_FILE],
  leaf_adjustment: [OUTLINE_OUTPUT_FILE],
  outline_review: [OUTLINE_OUTPUT_FILE, OUTLINE_REVIEW_FILE],
};
const AI_CONTENT_MODE = 'ai-generate';
const INLINE_STRUCTURE_MAX_CHARS = 200000;
const INLINE_STAGE_FILES_MAX_CHARS = 80000;
// 这些阶段会写回完整目录，需要核对已锁定节点未被改动。
const CONFIRMED_OUTLINE_LOCKED_STAGES = new Set(['children_generation', 'leaf_adjustment', 'outline_review']);
const ORIGINAL_ONLY_DIRECTORY_RULE = '目录来源仅限原方案.md：提取并补齐原方案中实际存在的目录，保留其顺序和层级；不得依据其他资料或专业经验新增原方案中不存在的章节，也不得为凑字数或小节数量新增、拆分章节。';

// 原文位置：start 含、end 不含，单位是原文结构的块号或行号；多份来源时 source 为 Word 原件路径或带行号原文的文件名。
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

// formatFields 只用于一级目录阶段，允许节点携带原文位置和“中标后使用”标记；allowUnclassified 仅用于目录 AI 调整放行既有待分类叶子。
function createDirectoryNodeSchema(level, formatFields = false, { allowUnclassified = false } = {}) {
  const allowedModes = allowUnclassified ? [...CONTENT_MODES, UNCLASSIFIED_CONTENT_MODE] : CONTENT_MODES;
  const baseProperties = {
    id: { anyOf: [{ type: 'string', pattern: NODE_ID_PATTERN }, { type: 'null' }] },
    number: { type: 'string' },
    title: { type: 'string', minLength: 1 },
    description: { type: 'string', minLength: 1 },
    ...(formatFields ? {
      source: SOURCE_RANGE_SCHEMA,
      post_award: { type: 'boolean' },
    } : {}),
  };
  const baseRequired = ['id', 'title', 'description'];
  const leafSchema = {
    type: 'object',
    required: [...baseRequired, 'content_mode'],
    additionalProperties: false,
    properties: {
      ...baseProperties,
      content_mode: { type: 'string', enum: allowedModes },
      rule_basis: { type: 'string', enum: RULE_BASES },
    },
    allOf: [
      // 规则和页码叶子必须标明应答依据。
      { if: { properties: { content_mode: { const: 'rule-page' } }, required: ['content_mode'] }, then: { properties: { rule_basis: { type: 'string', enum: RULE_BASES } }, required: ['rule_basis'] } },
    ],
  };
  if (level < 6) {
    const branchSchema = {
      type: 'object',
      required: [...baseRequired, 'children'],
      additionalProperties: false,
      properties: {
        ...baseProperties,
        children: {
          type: 'array',
          minItems: 1,
          items: createDirectoryNodeSchema(level + 1, formatFields, { allowUnclassified }),
        },
      },
    };
    return { oneOf: [leafSchema, branchSchema] };
  }
  return leafSchema;
}

const ROOT_NODE_SCHEMA = createDirectoryNodeSchema(1, false);
const ADJUSTMENT_ROOT_NODE_SCHEMA = createDirectoryNodeSchema(1, false, { allowUnclassified: true });

const OUTLINE_JSON_SCHEMA = {
  type: 'object',
  required: ['outline'],
  additionalProperties: false,
  properties: {
    outline: {
      type: 'array',
      minItems: 1,
      items: ROOT_NODE_SCHEMA,
    },
  },
};

const OUTLINE_ADJUSTMENT_JSON_SCHEMA = {
  type: 'object',
  required: ['outline'],
  additionalProperties: false,
  properties: {
    outline: {
      type: 'array',
      minItems: 1,
      items: ADJUSTMENT_ROOT_NODE_SCHEMA,
    },
  },
};

const STANDALONE_TECH_INITIAL_SCHEMA = {
  type: 'object',
  required: ['outline'],
  additionalProperties: false,
  properties: {
    outline: {
      type: 'array',
      minItems: 1,
      items: createDirectoryNodeSchema(1, true),
    },
  },
};

// 完整投标文件和商务标独立成册的一级目录产物：记录依据和格式章节位置。
const FORMAT_OUTLINE_JSON_SCHEMA = {
  type: 'object',
  required: ['basis', 'format_scope', 'outline'],
  additionalProperties: false,
  properties: {
    basis: { type: 'string', enum: OUTLINE_BASES },
    // 格式章节可分在几处（如部分格式在另一份文件中），按投标文件组成顺序逐段填写。
    format_scope: { anyOf: [{ type: 'array', minItems: 1, items: SOURCE_RANGE_SCHEMA }, { type: 'null' }] },
    outline: {
      type: 'array',
      minItems: 1,
      items: createDirectoryNodeSchema(1, true),
    },
  },
};

const TECHNICAL_SCORE_GROUPS_SCHEMA = {
  type: 'object',
  required: ['groups'],
  additionalProperties: false,
  properties: {
    groups: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['requirement_id', 'title', 'description', 'detail_points'],
        additionalProperties: false,
        properties: {
          requirement_id: { type: 'string', pattern: '^R[1-9]\\d*$' },
          title: { type: 'string', minLength: 1 },
          description: { type: 'string', minLength: 1 },
          detail_points: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', minLength: 1 },
          },
        },
      },
    },
  },
};

const SCORE_DIRECTORY_PLAN_SCHEMA = {
  type: 'object',
  required: ['allow_root_changes', 'branches', 'extra_titles'],
  additionalProperties: false,
  properties: {
    allow_root_changes: { type: 'boolean' },
    branches: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['node_id', 'node_title', 'score_item_level', 'mappings'],
        additionalProperties: false,
        properties: {
          node_id: { anyOf: [{ type: 'string', pattern: NODE_ID_PATTERN }, { type: 'null' }] },
          node_title: { type: 'string', minLength: 1 },
          score_item_level: { type: 'integer', minimum: 1, maximum: 6 },
          mappings: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['requirement_id', 'target_title'],
              additionalProperties: false,
              properties: {
                requirement_id: { type: 'string', pattern: '^R[1-9]\\d*$' },
                target_title: { type: 'string', minLength: 1 },
                additional_titles: {
                  type: 'array',
                  minItems: 1,
                  items: { type: 'string', minLength: 1 },
                },
                adjustment_note: { type: 'string' },
              },
            },
          },
        },
      },
    },
    extra_titles: {
      type: 'array',
      items: {
        type: 'object',
        required: ['node_id', 'title', 'reason'],
        additionalProperties: false,
        properties: {
          node_id: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1 },
          reason: { type: 'string', minLength: 1 },
        },
      },
    },
  },
};

const OUTLINE_REVIEW_SCHEMA = {
  type: 'object',
  required: ['status', 'issues', 'user_feedback', 'summary'],
  additionalProperties: false,
  properties: {
    status: { type: 'string', enum: ['passed', 'simple_fix', 'user_feedback', 'user_refuse'] },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        required: ['category', 'problem', 'repair', 'confirmation_required'],
        additionalProperties: false,
        properties: {
          category: {
            type: 'string',
            enum: ['leaf-count', 'score-coverage', 'duplicate-directory', 'professional-structure'],
          },
          problem: { type: 'string', minLength: 1 },
          repair: { type: 'string', minLength: 1 },
          confirmation_required: { type: 'boolean' },
        },
      },
    },
    user_feedback: { type: 'string' },
    summary: { type: 'string', minLength: 1 },
  },
};

// 每个技术挂载节点至少分配 1 个；分配 1 个表示保留挂载节点本身作为叶子。
function createLeafAllocationSchema() {
  return {
    oneOf: [
      {
        type: 'object',
        required: ['mode', 'target_ai_leaf_count', 'fixed_ai_leaf_count', 'allocatable_ai_leaf_count', 'allocations'],
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['allocated'] },
          target_ai_leaf_count: { type: 'integer', minimum: 1 },
          fixed_ai_leaf_count: { type: 'integer', minimum: 0 },
          allocatable_ai_leaf_count: { type: 'integer', minimum: 1 },
          allocations: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['node_id', 'leaf_count'],
              additionalProperties: false,
              properties: {
                node_id: { type: 'string', minLength: 1 },
                leaf_count: { type: 'integer', minimum: 1 },
              },
            },
          },
        },
      },
      {
        type: 'object',
        required: ['mode', 'target_ai_leaf_count', 'fixed_ai_leaf_count', 'allocatable_ai_leaf_count', 'allocations'],
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['agent-decides'] },
          target_ai_leaf_count: { type: 'null' },
          fixed_ai_leaf_count: { type: 'integer', minimum: 0 },
          allocatable_ai_leaf_count: { type: 'null' },
          allocations: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['node_id'],
              additionalProperties: false,
              properties: {
                node_id: { type: 'string', minLength: 1 },
              },
            },
          },
        },
      },
    ],
  };
}

// 规范化任务进度文案中的空白字符，保留完整提示与诊断信息。
function formatProgressTitle(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeWordControlOptions(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const integer = (input) => {
    const number = Number(input);
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
  };
  return {
    minimumWords: integer(raw.minimumWords),
    maximumWords: integer(raw.maximumWords),
    sectionWords: integer(raw.sectionWords),
  };
}

// 按篇幅字数与单节字数推算 AI 生成正文目标小节数；仅设字数上限时保底至少 1 节。
function deriveTargetLeafCount(options) {
  const sectionWords = options.sectionWords > 0 ? options.sectionWords : DEFAULT_ESTIMATED_SECTION_WORDS;
  if (options.minimumWords > 0 && options.maximumWords > 0) {
    return Math.ceil(((options.minimumWords + options.maximumWords) / 2) / sectionWords);
  }
  if (options.maximumWords > 0) {
    return Math.max(1, Math.floor(options.maximumWords / sectionWords) - 2);
  }
  if (options.minimumWords > 0) {
    return Math.ceil(options.minimumWords / sectionWords) + 2;
  }
  return null;
}

// 每个已锁定固定 AI 叶子与每个技术挂载分支至少占 1 个正文小节；字数预算低于结构下限时自动上调。
function enforceMinimumLeafTarget(targetLeafCount, fixedAiLeafCount, technicalBranchCount) {
  if (targetLeafCount === null) return null;
  const minimumLeafCount = fixedAiLeafCount + technicalBranchCount;
  const adjustedTarget = Math.max(targetLeafCount, minimumLeafCount);
  return adjustedTarget;
}

// 接受阶段输出，保留已有身份并给新节点分配 ID。
function buildFinalOutline(candidate, knownIds = new Set()) {
  return { outline: acceptAgentOutline(candidate?.outline || [], knownIds) };
}

const outputAjv = new Ajv({ allErrors: true, strict: true });
const validateOutlineSchema = outputAjv.compile(OUTLINE_JSON_SCHEMA);
const validateOutlineAdjustmentSchema = outputAjv.compile(OUTLINE_ADJUSTMENT_JSON_SCHEMA);
const validateStandaloneTechInitialSchema = outputAjv.compile(STANDALONE_TECH_INITIAL_SCHEMA);
const validateFormatOutlineSchema = outputAjv.compile(FORMAT_OUTLINE_JSON_SCHEMA);

// 只把空文件、JSON 语法和 Schema 问题写入提交报告，不吞掉执行异常。
function validateJsonOutput(content, file, validate) {
  const text = String(content || '').trim();
  if (!text) return { value: null, issues: [{ severity: 'blocking', file, message: `${file} 未写入或内容为空，请写入完整的 JSON` }] };
  let generated;
  try {
    generated = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { value: null, issues: [{ severity: 'blocking', file, message: `${file}不是合法 JSON：${error.message}` }] };
  }
  return {
    value: generated,
    issues: !validate || validate(generated) ? [] : validate.errors.map(item => ({
      severity: 'blocking', file, path: item.instancePath || '/',
      message: `${file} 不符合结构要求：${item.instancePath || '/'} ${item.message}`,
    })),
  };
}

// 模型产物的遍历结构错误、未知/重复 ID 及唯一专项分类约束进入提交修复，不作为执行异常中断任务。
function collectOutlineIdIssues(outline, knownIds) {
  const issues = [];
  const seen = new Set();
  const pricedBoqLeaves = [];
  const visit = (items, parentPath) => {
    if (!Array.isArray(items)) {
      issues.push({ severity: 'blocking', file: OUTLINE_OUTPUT_FILE,
        path: parentPath, message: `目录结构错误：${parentPath} 必须是数组` });
      return;
    }
    items.forEach((item, index) => {
      const nodePath = `${parentPath}/${index}`;
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        issues.push({ severity: 'blocking', file: OUTLINE_OUTPUT_FILE,
          path: nodePath, message: `目录结构错误：${nodePath} 必须是非空对象` });
        return;
      }
      if (item.id !== null) {
        if (!knownIds.has(item.id)) issues.push({ severity: 'blocking', file: OUTLINE_OUTPUT_FILE,
          path: `${nodePath}/id`, message: `目录包含未知 ID：${item.id}；新节点请使用 id:null` });
        if (seen.has(item.id)) issues.push({ severity: 'blocking', file: OUTLINE_OUTPUT_FILE,
          path: `${nodePath}/id`, message: `目录 ID 重复：${item.id}` });
        seen.add(item.id);
      }
      if (item.children?.length) {
        visit(item.children, `${nodePath}/children`);
      } else if (item.content_mode === 'priced-boq') {
        pricedBoqLeaves.push({ path: nodePath, title: String(item.title || '').trim() });
      }
    });
  };
  visit(outline || [], '/outline');
  if (pricedBoqLeaves.length > 1) {
    const listed = pricedBoqLeaves.map(entry => `${entry.path}（${entry.title || '未命名'}）`).join('、');
    issues.push({
      severity: 'blocking',
      file: OUTLINE_OUTPUT_FILE,
      path: pricedBoqLeaves[1].path,
      message: `全目录最多只能有 1 个 content_mode="priced-boq"（已标价工程量清单）叶子节点，当前出现了 ${pricedBoqLeaves.length} 个：${listed}；请将投标总价扉页与已标价工程量清单计价表合并为唯一的 1 个 priced-boq 叶子节点`,
    });
  }
  return issues;
}

// 目录生成与调整共用解析、严格 Schema 及身份校验；目录调整仅允许原有未分类节点保留 unclassified，禁止新增或退化为待分类。
function validateOutlineOutput(content, knownIds = new Set(), { allowUnclassifiedIds = null } = {}) {
  const schemaValidator = allowUnclassifiedIds ? validateOutlineAdjustmentSchema : validateOutlineSchema;
  const report = validateJsonOutput(content, OUTLINE_OUTPUT_FILE, schemaValidator);
  if (report.issues.length) return report;
  report.issues.push(...collectOutlineIdIssues(report.value?.outline, knownIds));
  if (allowUnclassifiedIds && !report.issues.length) {
    const checkUnclassified = (items, parentPath) => {
      (items || []).forEach((item, index) => {
        const nodePath = `${parentPath}/${index}`;
        if (item.children?.length) {
          checkUnclassified(item.children, `${nodePath}/children`);
        } else if (item.content_mode === UNCLASSIFIED_CONTENT_MODE && (!item.id || !allowUnclassifiedIds.has(item.id))) {
          report.issues.push({
            severity: 'blocking',
            file: OUTLINE_OUTPUT_FILE,
            path: `${nodePath}/content_mode`,
            message: `新增或修改分类的叶子节点“${item.title}”必须指定正式 content_mode，不得设为 unclassified`,
          });
        }
      });
    };
    checkUnclassified(report.value?.outline, '/outline');
  }
  if (!report.issues.length) report.value = buildFinalOutline(report.value, knownIds);
  return report;
}

// 独立技术标一级目录校验：允许工程附表节点附带原文位置 source，核对位置与标题并保留阶段字段以提取二维原表。
function validateStandaloneTechInitialOutput(content, structure) {
  const validator = structure ? validateStandaloneTechInitialSchema : validateOutlineSchema;
  const report = validateJsonOutput(content, OUTLINE_OUTPUT_FILE, validator);
  if (report.issues.length) return report;
  report.issues.push(...collectOutlineIdIssues(report.value?.outline, new Set()));
  if (!report.issues.length && structure) {
    report.issues.push(...validateAttachedNodeSources(report.value.outline, structure, OUTLINE_OUTPUT_FILE));
  }
  if (!report.issues.length) {
    report.value = {
      outline: acceptAgentOutline(report.value.outline, new Set(), { keepFields: SELECTION_ONLY_FIELDS }),
    };
  }
  return report;
}

// 完整投标文件和商务标的一级目录：先校验结构，再按原文结构核对位置与标题，通过后分配 ID 并保留提取阶段字段。
function validateFormatOutlineOutput(content, structure) {
  const report = validateJsonOutput(content, OUTLINE_OUTPUT_FILE, validateFormatOutlineSchema);
  if (report.issues.length) return report;
  report.issues.push(...collectOutlineIdIssues(report.value.outline, new Set()));
  if (!report.issues.length) report.issues.push(...validateFormatOutline(report.value, structure, OUTLINE_OUTPUT_FILE));
  if (!report.issues.length) {
    report.value = {
      basis: report.value.basis,
      format_scope: report.value.format_scope,
      outline: acceptAgentOutline(report.value.outline, new Set(), { keepFields: SELECTION_ONLY_FIELDS }),
    };
  }
  return report;
}

function normalizeAnchorTitle(value) {
  return String(value || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

// 识别父章节下第 1 个与父章节同名的 ai-generate 正文挂载子叶子（其同级紧跟工程附表等其他分类节点）。
function collectInPlaceBodyAnchorIds(items, ids = new Set()) {
  for (const item of items || []) {
    const children = item.children || [];
    if (children.length >= 2) {
      const first = children[0];
      const hasOtherModeSibling = children.slice(1).some((sibling) => sibling.content_mode !== AI_CONTENT_MODE);
      if (
        !first.children?.length
        && first.content_mode === AI_CONTENT_MODE
        && hasOtherModeSibling
        && normalizeAnchorTitle(first.title) === normalizeAnchorTitle(item.title)
      ) {
        ids.add(first.id);
      }
    }
    if (children.length) collectInPlaceBodyAnchorIds(children, ids);
  }
  return ids;
}

// 定稿时把已展开子目录的同源正文挂载子叶子原地平铺到父章节下（排在同级工程附表之前，消除多余套娃层级）。
function flattenInPlaceBodyAnchors(items, anchorIds) {
  if (!anchorIds?.size) return items;
  const visit = (nodes) => (nodes || []).map((item) => {
    if (!item.children?.length) return item;
    const nextChildren = visit(item.children).flatMap((child) => (
      anchorIds.has(child.id) && child.children?.length ? child.children : [child]
    ));
    return { ...item, children: nextChildren };
  });
  return numberOutline(visit(items));
}

// 已锁定节点的可比较字段：叶子另比较分类与应答依据。
function confirmedNodeFields(item) {
  const leaf = !item?.children?.length;
  return JSON.stringify([
    String(item?.title || '').trim(),
    String(item?.description || '').trim(),
    leaf ? item?.content_mode : '',
    leaf && item?.content_mode === 'rule-page' ? item?.rule_basis || '' : '',
  ]);
}

// 两棵子树的身份、字段和子节点顺序完全一致。
function isSameConfirmedTree(actual, expected) {
  const actualChildren = actual?.children || [];
  const expectedChildren = expected?.children || [];
  return actual?.id === expected?.id
    && confirmedNodeFields(actual) === confirmedNodeFields(expected)
    && actualChildren.length === expectedChildren.length
    && expectedChildren.every((child, index) => isSameConfirmedTree(actualChildren[index], child));
}

// 评分规划阶段已锁定目录必须原样保留，只接受用户批准新增的技术一级目录；分配新 ID 后按标题回填规划分支的 node_id。
function validateScorePlanningOutline(content, scoreDirectoryPlan, confirmedOutline) {
  const report = validateOutlineOutput(content, collectOutlineIds(confirmedOutline));
  if (report.issues.length) return { value: null, issues: report.issues };
  const issues = [];
  const addIssue = (file, path, message) => issues.push({ severity: 'blocking', file, path, message });
  const confirmedRootIds = new Set(confirmedOutline.map((item) => item.id));
  const confirmedLeafIds = new Set(collectOutlineLeaves(confirmedOutline).map(({ item }) => item.id));
  const roots = report.value.outline;
  const keptRoots = roots.filter((item) => confirmedRootIds.has(item.id));
  const newRoots = roots.filter((item) => !confirmedRootIds.has(item.id));
  const keptUnchanged = keptRoots.length === confirmedOutline.length
    && keptRoots.every((item, index) => isSameConfirmedTree(item, confirmedOutline[index]));
  if (!keptUnchanged) {
    addIssue(OUTLINE_OUTPUT_FILE, '/outline', `${OUTLINE_OUTPUT_FILE} 中已提取锁定的目录必须全部原样保留，id、title、description、content_mode、rule_basis、层级和相对顺序均不得修改；本阶段只能插入经用户批准新增的一级目录`);
  }
  const titleCounts = new Map();
  roots.forEach((item) => titleCounts.set(item.title, (titleCounts.get(item.title) || 0) + 1));
  newRoots.forEach((item) => {
    if (item.children?.length) {
      addIssue(OUTLINE_OUTPUT_FILE, '/outline', `新增一级目录「${item.title}」本阶段不得包含 children`);
    }
    if (item.content_mode !== AI_CONTENT_MODE) {
      addIssue(OUTLINE_OUTPUT_FILE, '/outline', `新增一级目录「${item.title}」必须设置 content_mode=${AI_CONTENT_MODE}`);
    }
    if (titleCounts.get(item.title) > 1) {
      addIssue(OUTLINE_OUTPUT_FILE, '/outline', `新增一级目录「${item.title}」与其他一级目录标题重复，请使用唯一标题`);
    }
  });

  const allowRootChanges = scoreDirectoryPlan?.allow_root_changes === true;
  if (newRoots.length && !allowRootChanges) {
    addIssue(SCORE_DIRECTORY_PLAN_FILE, '/allow_root_changes', `${OUTLINE_OUTPUT_FILE} 新增了一级目录，但 allow_root_changes 不是 true；只有用户明确批准一级目录调整时才能新增`);
  }
  const newRootsByTitle = new Map(newRoots.map((item) => [item.title, item]));
  const newRootReferences = new Map();
  const branches = (scoreDirectoryPlan?.branches || []).map((branch, index) => {
    const path = `/branches/${index}/node_id`;
    if (branch.node_id !== null) {
      if (!confirmedLeafIds.has(branch.node_id)) {
        addIssue(SCORE_DIRECTORY_PLAN_FILE, path, `${SCORE_DIRECTORY_PLAN_FILE} 的 node_id「${branch.node_id}」不是已确认目录中的叶子节点 id；技术方案只能挂载在已确认的叶子节点上，请从 ${OUTLINE_OUTPUT_FILE} 复制`);
      }
      return branch;
    }
    if (!allowRootChanges) {
      addIssue(SCORE_DIRECTORY_PLAN_FILE, path, `${SCORE_DIRECTORY_PLAN_FILE} 中 node_id 为 null 仅用于用户批准新增的一级目录，当前 allow_root_changes 不是 true`);
      return branch;
    }
    const root = newRootsByTitle.get(branch.node_title);
    if (!root) {
      addIssue(SCORE_DIRECTORY_PLAN_FILE, path, `${SCORE_DIRECTORY_PLAN_FILE} 中 node_id 为 null 的分支「${branch.node_title}」在 ${OUTLINE_OUTPUT_FILE} 中没有标题完全一致、id 为 null 的新增一级目录`);
      return branch;
    }
    newRootReferences.set(root.id, (newRootReferences.get(root.id) || 0) + 1);
    return { ...branch, node_id: root.id };
  });
  newRoots.forEach((item) => {
    if (newRootReferences.get(item.id) !== 1) {
      addIssue(SCORE_DIRECTORY_PLAN_FILE, '/branches', `新增一级目录「${item.title}」必须在 ${SCORE_DIRECTORY_PLAN_FILE} 中恰好对应一个分支：node_id 填 null，node_title 与该目录标题完全一致`);
    }
  });
  (scoreDirectoryPlan?.extra_titles || []).forEach((item, index) => {
    if (!confirmedLeafIds.has(item.node_id)) {
      addIssue(SCORE_DIRECTORY_PLAN_FILE, `/extra_titles/${index}/node_id`, `${SCORE_DIRECTORY_PLAN_FILE} 中 extra_titles 的 node_id「${item.node_id}」不是已确认目录中的叶子节点 id`);
    }
  });
  if (issues.length) return { value: null, issues };
  return {
    value: {
      [OUTLINE_OUTPUT_FILE]: { outline: roots },
      [SCORE_DIRECTORY_PLAN_FILE]: { ...scoreDirectoryPlan, branches },
    },
    issues,
  };
}

// 子目录生成、数量调整和审核阶段锁定全部已确认节点：只有技术方案挂载节点可以向下扩展。
function collectConfirmedOutlineIssues(items, confirmedOutline, anchorNodeIds) {
  const issues = [];
  const addIssue = (message) => issues.push({ severity: 'blocking', file: OUTLINE_OUTPUT_FILE, path: '/outline', message });
  const actualNodes = new Map();
  const indexNodes = (nodes, parentId) => (nodes || []).forEach((node, position) => {
    actualNodes.set(node.id, { node, parentId, position });
    indexNodes(node.children, node.id);
  });
  indexNodes(items, null);

  const visit = (expectedNodes, parentId) => {
    let previousPosition = -1;
    expectedNodes.forEach((expected) => {
      const found = actualNodes.get(expected.id);
      if (!found) {
        addIssue(`已锁定目录「${expected.title}」被删除或更换了 id，必须原样保留`);
        return;
      }
      if (found.parentId !== parentId) {
        addIssue(`已锁定目录「${expected.title}」的上级目录被改变，必须保持原有层级`);
      } else {
        if (found.position < previousPosition) addIssue(`已锁定目录「${expected.title}」的相对顺序被改变，必须保持原有顺序`);
        previousPosition = found.position;
      }
      const { node } = found;
      if (String(node.title || '').trim() !== String(expected.title || '').trim()
        || String(node.description || '').trim() !== String(expected.description || '').trim()) {
        addIssue(`已锁定目录「${expected.title}」的标题或说明被修改，必须保持不变`);
      }
      if (expected.children?.length) {
        visit(expected.children, expected.id);
      } else if (!anchorNodeIds.has(expected.id) && (node.children?.length || node.content_mode !== expected.content_mode
        || (node.rule_basis || '') !== (expected.rule_basis || ''))) {
        addIssue(`已锁定目录「${expected.title}」不是技术方案挂载节点，不得增加子目录或修改分类`);
      }
    });
  };
  visit(confirmedOutline, null);

  const confirmedIds = collectOutlineIds(confirmedOutline);
  for (const [id, { node, parentId }] of actualNodes) {
    if (confirmedIds.has(id)) continue;
    let ancestorId = parentId;
    while (ancestorId && !anchorNodeIds.has(ancestorId)) ancestorId = actualNodes.get(ancestorId)?.parentId || null;
    if (!ancestorId) addIssue(`新增目录「${node.title}」只能位于技术方案挂载节点之下`);
  }
  return issues;
}

// 挂载节点身份不随顺序变化，只同步供 Agent 阅读的标题。
function synchronizeScoreDirectoryPlan(scoreDirectoryPlan, items) {
  return {
    ...scoreDirectoryPlan,
    branches: (scoreDirectoryPlan?.branches || []).map(branch => {
      const node = findOutlineNode(items, branch.node_id);
      return node ? { ...branch, node_title: node.title } : branch;
    }),
  };
}

function countAiLeaves(items) {
  return (items || []).reduce((total, item) => (
    Array.isArray(item?.children) && item.children.length
      ? total + countAiLeaves(item.children)
      : total + (item?.content_mode === AI_CONTENT_MODE ? 1 : 0)
  ), 0);
}

function countLeavesByMode(items, counts = Object.fromEntries(CONTENT_MODES.map((mode) => [mode, 0]))) {
  (items || []).forEach((item) => {
    if (Array.isArray(item?.children) && item.children.length) {
      countLeavesByMode(item.children, counts);
    } else if (CONTENT_MODES.includes(item?.content_mode)) {
      counts[item.content_mode] += 1;
    }
  });
  return counts;
}

// 汇总目录层级、父节点和内容模式等确定性结构信息。
function collectOutlineStructure(items) {
  const result = {
    max_depth: 0,
    parent_count: 0,
    invalid_leaf_content_modes: [],
  };
  const visit = (nodes, depth) => {
    (nodes || []).forEach((item) => {
      result.max_depth = Math.max(result.max_depth, depth);
      const children = Array.isArray(item?.children) ? item.children : [];
      if (children.length) {
        result.parent_count += 1;
        visit(children, depth + 1);
      } else if (!CONTENT_MODES.includes(item?.content_mode)) {
        result.invalid_leaf_content_modes.push({ id: item.id, title: item.title, content_mode: item?.content_mode || '' });
      }
    });
  };
  visit(items, 1);
  return result;
}

function collectNodesAtLevel(item, currentDepth, targetDepth, result = []) {
  if (!item) return result;
  if (currentDepth === targetDepth) {
    result.push(item);
    return result;
  }
  if (currentDepth < targetDepth) {
    (item.children || []).forEach((child) => collectNodesAtLevel(child, currentDepth + 1, targetDepth, result));
  }
  return result;
}

// 对照用户确认的评分规划，机械检查目标标题是否位于指定挂载节点之下的指定层级（挂载节点为第 1 层）。
function collectScoreMappingCoverage(items, scoreDirectoryPlan) {
  const extraTitles = Array.isArray(scoreDirectoryPlan?.extra_titles) ? scoreDirectoryPlan.extra_titles : [];
  const branches = (scoreDirectoryPlan?.branches || []).map((branch) => {
    const node = findOutlineNode(items, branch.node_id);
    const expectedTitles = [
      ...(branch.mappings || []).flatMap((mapping) => [mapping.target_title, ...(mapping.additional_titles || [])]),
      ...extraTitles.filter((item) => item.node_id === branch.node_id).map((item) => item.title),
    ].filter(Boolean);
    const uniqueExpectedTitles = [...new Set(expectedTitles)];
    const actualNodes = node ? collectNodesAtLevel(node, 1, branch.score_item_level) : [];
    const actualTitles = actualNodes.map((item) => item.title);
    const actualTitleSet = new Set(actualTitles);
    const expectedTitleSet = new Set(uniqueExpectedTitles);
    return {
      node_id: branch.node_id,
      node_title: node?.title || branch.node_title,
      score_item_level: branch.score_item_level,
      node_found: Boolean(node),
      expected_titles: uniqueExpectedTitles,
      actual_titles: actualTitles,
      missing_titles: uniqueExpectedTitles.filter((title) => !actualTitleSet.has(title)),
      unexpected_titles: actualTitles.filter((title) => !expectedTitleSet.has(title)),
      mappings: (branch.mappings || []).map((mapping) => {
        const titles = [mapping.target_title, ...(mapping.additional_titles || [])].filter(Boolean);
        return {
          requirement_id: mapping.requirement_id,
          expected_titles: titles,
          matched_titles: titles.filter((title) => actualTitleSet.has(title)),
        };
      }),
    };
  });
  return {
    valid: branches.every((branch) => (
      branch.node_found
      && branch.missing_titles.length === 0
      && branch.unexpected_titles.length === 0
    )),
    branches,
  };
}

// 生成供最终 Agent 审核直接采用的宿主程序确定性检查结果。
function buildOutlineReviewContext({ outline, scoreDirectoryPlan, targetLeafCount }) {
  const items = outline?.outline || [];
  const leafCounts = countLeavesByMode(items);
  const structure = collectOutlineStructure(items);
  const acceptableMin = targetLeafCount === null ? null : Math.max(1, targetLeafCount - 2);
  const acceptableMax = targetLeafCount === null ? null : targetLeafCount + 2;
  return {
    leaf_count: {
      target: targetLeafCount,
      current_ai_generate: leafCounts[AI_CONTENT_MODE],
      acceptable_min: acceptableMin,
      acceptable_max: acceptableMax,
      within_acceptable_range: targetLeafCount === null
        ? true
        : leafCounts[AI_CONTENT_MODE] >= acceptableMin && leafCounts[AI_CONTENT_MODE] <= acceptableMax,
      by_content_mode: leafCounts,
    },
    structure: {
      ...structure,
      valid: structure.max_depth <= 6
        && structure.invalid_leaf_content_modes.length === 0,
    },
    ...(scoreDirectoryPlan ? { score_mapping: collectScoreMappingCoverage(items, scoreDirectoryPlan) } : {}),
  };
}

function readJson(content, label) {
  try {
    return JSON.parse(String(content || '').trim());
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${error?.message || String(error)}`);
  }
}

// 生成各阶段目标产物文件要求：区分首次新建的空目标文件与基于已确认目录修改的文件，避免模型先调 ls/read 探查空文件。
function createOutputFileRequirements(stage) {
  const files = STAGE_OUTPUT_FILES[stage];
  const baseRule = '不要自行创建其他位置的副本、改名或删除文件；所有必需文件都必须包含完整、有效且符合 Schema 的纯 JSON（空文件或只在回复中输出 JSON 均不算完成），全部写入并通过校验后才能结束本阶段。';
  if (stage === 'initial-outline' || stage === 'score-planning' || stage === 'leaf_allocation') {
    return `本阶段必需输出文件：${files.join('、')}。程序已在当前工作目录根目录预建了空白目标文件，请直接用 write 写入完整 JSON，无需先调用 ls 或 read 读取这些空目标文件。${stage === 'score-planning' ? '已锁定的目录须保留用户确认的内容和节点 ID。' : ''}${baseRule}`;
  }
  if (stage === 'outline_review') {
    return `本阶段必需文件：${files.join('、')}（其中 ${OUTLINE_REVIEW_FILE} 当前为空白目标文件，直接用 write 写入审核结果，无需先 read；${OUTLINE_OUTPUT_FILE} 已在下文提供完整内容，保留已确认节点 ID，无问题时不重写）。${baseRule}`;
  }
  return `本阶段必需文件：${files.join('、')}（下文已附上最新内容时直接在此基础上用 write 或 edit 写回，超长未附上时先用 read 读取工作区文件；保留已有确认目录的内容和节点 ID，无需先调用 ls 探路）。${baseRule}`;
}

// 在字符预算内将本阶段必读材料直接附在提示词末尾，省去模型先逐轮调用 ls/read 分段读取。
function appendInlineInputFiles(prompt, requiredFiles, optionalFiles = [], maxTotalChars = INLINE_STAGE_FILES_MAX_CHARS) {
  const validRequired = requiredFiles.filter((file) => file.content);
  const requiredChars = validRequired.reduce((sum, file) => sum + file.content.length, 0);
  if (!validRequired.length || requiredChars > maxTotalChars) return prompt;
  const selected = [...validRequired];
  let usedChars = requiredChars;
  for (const file of optionalFiles) {
    if (!file.content || usedChars + file.content.length > maxTotalChars) continue;
    selected.push(file);
    usedChars += file.content.length;
  }
  const blocks = selected.map((file) => `【文件开始：${file.path}】\n${file.content}\n【文件结束：${file.path}】`).join('\n\n');
  return `${prompt}\n\n以下文件完整内容已直接附上，请直接阅读使用，无需再用 ls、read 或 bash 重复读取这些已附上的文件：\n${blocks}`;
}

// 仅将产物校验失败交回当前 Session 修复，按当前工作区已有草稿定点修正，不套用阶段开场的空文件或内联材料文案。
function createOutputRepairPrompt(request, meta) {
  if (request.kind === 'execution') return null;
  const files = STAGE_OUTPUT_FILES[meta.workflow_stage];
  const preserveIds = meta.workflow_stage === 'initial-outline' ? '' : '保留已确认目录的内容和节点 ID；';
  return `本阶段必需文件：${files.join('、')}。请沿用当前工作区已有草稿、材料和用户确认结果，只用 edit 或 write 修复本次提交报告中的问题；${preserveIds}已通过校验的文件保持原样，不要创建副本、改名或删除文件，也不要重复询问已确认事项。所有必需文件都必须包含完整、有效且符合 Schema 的纯 JSON，修复并通过校验后结束本阶段。`;
}

function normalizeReferenceDocumentIds(storedPlan) {
  const ids = storedPlan?.referenceKnowledgeDocumentIds || [];
  return Array.isArray(ids) ? [...new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))] : [];
}

function buildKnowledgeFiles(knowledgeBaseService, documentIds) {
  if (!knowledgeBaseService?.readReferences) return [];
  return knowledgeBaseService.readReferences(documentIds, { includeMarkdown: true, includeItems: false })
    .map((reference, index) => ({
      path: `参考知识库/参考资料-${index + 1}.md`,
      content: String(reference?.markdown || '').trim(),
    }))
    .filter((file) => file.content);
}

// 技术文件独立成册的一级目录提示词；完整投标文件和商务标独立成册使用 outlineFormatExtraction 的格式章节提示词。
function createInitialPrompt(taskInstruction, { noTechnicalScoreMode = false, tenderStructure = null, sectionHint = '' } = {}) {
  const goal = noTechnicalScoreMode
    ? '我们的目标是为没有技术评分项的单独装订技术文件准备一级目录。'
    : '我们的目标是为单独装订的技术文件准备一级目录。技术正文的一级目录必须直接对应技术评分大项。';
  const hasBlocks = tenderStructure ? [...tenderStructure.units.values()].some((unit) => unit.kind === 'blocks') : false;
  const hasLines = tenderStructure ? tenderStructure.units.has(MARKDOWN_STRUCTURE_FILE) : false;
  const sourceShapeHint = tenderStructure?.multipleSources
    ? '{"start":10,"end":25,"source":"来源路径或文件名"}（start 含、end 不含）'
    : '{"start":10,"end":25}（start 含、end 不含）';
  const appendixInstruction = tenderStructure
    ? `8. 招标原文结构已一并提供（${[hasBlocks ? AGENT_BLOCKS_FILE : '', hasLines ? MARKDOWN_STRUCTURE_FILE : ''].filter(Boolean).join('、')}）。请在全部技术正文大项之后，核对招标文件的投标文件格式章节是否附有归属于施工组织设计/技术实施部分的工程附表（${ENGINEERING_APPENDIX_RULE}）：若招标文件明确给出了此类工程附表，按原文顺序追加在技术正文大项之后（每个独立附表条目作为一个 content_mode="engineering-appendix" 的叶子节点，并填写对应的 source 原文区间 ${sourceShapeHint}；也可按原文归在一个“工程附表”父节点下）；若招标文件没有工程附表，不要自行添加任何 engineering-appendix 节点。不得加入投标函、授权委托书、资格审查、业绩表、报价清单等商务章节。`
    : '8. 不得加入投标函、授权委托书、资格审查、业绩表、报价清单等商务章节。';
  const modeRequirements = noTechnicalScoreMode
    ? `5. 本模式只生成技术文件独立分册：技术正文的一级目录必须是适合展开技术正文的专业主题，content_mode 必须为 ai-generate。
6. 招标文件已确认没有可用的技术评分项。优先采用已有资料中的明确要求；资料没有给出目录结构时，根据项目类型和专业经验补充通用、合理的技术方案主题，但不得编造具体项目事实、参数、业绩或承诺。
7. 技术正文不得创建“技术方案”“项目管理方案”“监理大纲”“施工组织设计”“技术标”等外层总目录。结构示例：{"outline":[{"id":null,"title":"项目总体实施方案","description":"项目实施总体规划与技术路线","content_mode":"ai-generate"},{"id":null,"title":"质量与安全保障措施","description":"质量控制与安全文明保障措施","content_mode":"ai-generate"}]}。
${appendixInstruction}`
    : `5. 本模式只生成技术文件独立分册：技术正文部分只能保留适合展开技术正文的评分大项，content_mode 必须为 ai-generate。
6. 每个技术正文一级目录直接对应一个技术评分大项，并保持评分大项的原顺序和正式表述；不得创建“技术方案”“项目管理方案”“监理大纲”“施工组织设计”“技术标”等外层总目录。
7. 结构示例：{"outline":[{"id":null,"title":"评分大项一","description":"评分大项一的技术响应范围","content_mode":"ai-generate"},{"id":null,"title":"评分大项二","description":"评分大项二的技术响应范围","content_mode":"ai-generate"}]}。
${appendixInstruction}`;
  return `请只在当前工作目录内工作。
${createOutputFileRequirements('initial-outline')}

任务：
${goal}${sectionHint ? `\n${sectionHint}` : ''}
${taskInstruction}

请生成一级目录 JSON，并将结果写入 ${OUTLINE_OUTPUT_FILE}。

字段要求：
1. 顶层必须是对象，唯一字段 outline 是一级目录数组；技术正文节点此阶段不要生成 children。
2. 所有新节点 id 填 null，程序接收后分配唯一 ID。数组顺序表示目录顺序；number 由程序计算，不要用编号充当 ID。
3. title 必须是可直接用于投标文件目录的正式标题，去掉“附件1”“附表一”“第一章”等编号前缀。
4. description 是目录说明。
${modeRequirements}
9. ${OUTLINE_OUTPUT_FILE} 必须是纯 JSON，不包含 Markdown 代码块或解释文字。
10. 程序已为 ${OUTLINE_OUTPUT_FILE} 预置 Schema，可用 json-validation 自查，只传 file_path；本阶段结束后程序统一校验，不通过会退回问题清单继续修复。`;
}

// 构造无技术评分项模式的正文目录生成规则，不引入评分清单和映射。
function createNoTechnicalScoreChildrenPrompt({ targetLeafCount, standaloneTechnical, originalOnly = false }) {
  const leafInstruction = targetLeafCount === null
    ? '本次未设置总字数目标，请根据项目复杂度自主确定合理的“通用AI生成”叶子节点数量。'
    : `最终完整目录合计应有约 ${targetLeafCount} 个 content_mode=ai-generate 的叶子节点。`;
  const scopeInstruction = standaloneTechnical
    ? '只扩展 content_mode=ai-generate 的技术正文一级目录；若目录末尾已提取了 content_mode=engineering-appendix 的工程附表节点，必须原样保留不得扩展或修改。'
    : '只扩展已锁定目录中 content_mode=ai-generate 的叶子节点（可能是一级目录，也可能是父章节下排在工程附表之前的同名正文挂载子叶子）；其他已锁定目录保持原样，不得增加子目录。若挂载节点是父章节下与父章节同名的第 1 个子叶子，直接在该子叶子的 children 下展开技术子目录并保留该子叶子 id 不变，程序定稿后会自动将其平铺到父章节下。';
  return `用户已确认招标文件没有技术评分项，请直接根据确定的无技术评分项规则生成完整目录，不要判断是否存在评分项，也不要创建评分清单或评分映射。
${createOutputFileRequirements('children_generation')}

请阅读 ${OUTLINE_OUTPUT_FILE}、${originalOnly ? '原方案.md' : '响应文件要求.md、项目概述.md，以及存在的原方案.md 和参考知识库目录'}，然后覆盖写回 ${OUTLINE_OUTPUT_FILE}。

要求：
1. ${scopeInstruction}
2. 已锁定目录（含子目录）的数量、顺序、层级、id、title 和 description 必须保持不变；未扩展的已锁定叶子还必须保留原 content_mode 和 rule_basis。
3. ${originalOnly ? ORIGINAL_ONLY_DIRECTORY_RULE : '优先采用资料中的明确要求，并根据项目类型、实施内容和专业逻辑组织技术方案目录；资料不足时可以用专业经验补充通用、合理的章节，但不得编造具体项目事实、参数、业绩或承诺。'}
4. ${leafInstruction}目录质量优先于机械凑数。
5. ${LEAF_CATEGORY_RULE}
6. 目录最多六级，已有节点保留 id，新节点 id 填 null；number 是程序计算的显示编号。AI 扩展的目录尽量避免只有一个子节点的冗余层级。
7. title 只写正式、专业的纯标题，不包含章节编号或 Markdown 标记；避免重复、近义和空泛目录。完整结构示例：{"outline":[{"id":"已有锁定或根节点ID","title":"章节标题","description":"章节说明","children":[{"id":null,"title":"具体方案一","description":"具体方案说明","content_mode":"ai-generate"},{"id":null,"title":"具体方案二","description":"具体方案说明","content_mode":"ai-generate"}]}]}（未展开的锁定叶子保留 {"id":"已有节点ID","title":"...","description":"...","content_mode":"template-fill"}，父节点不含 content_mode、叶子不含 children）。
8. 程序已为 ${OUTLINE_OUTPUT_FILE} 预置 Schema，可用 json-validation 自查，只传 file_path；本阶段结束后程序统一校验，不通过会退回问题清单继续修复。`;
}

function createLeafAllocationPrompt() {
  return `请继续使用当前 Pi Session 已读取的技术评分信息、知识库、原方案和目录规划，为多个技术挂载节点分配“AI生成”叶子数量。
${createOutputFileRequirements('leaf_allocation')}

要求：
1. 直接依据下文已附上的 ${OUTLINE_OUTPUT_FILE}、${TECHNICAL_SCORE_GROUPS_FILE}、${SCORE_DIRECTORY_PLAN_FILE} 和 ${LEAF_ALLOCATION_CONTEXT_FILE}（未附上时再用 read 读取）。
2. 综合各挂载节点负责的评分项数量、评分细项数量、内容复杂度以及已读取的参考资料，合理分配 allocatable_ai_leaf_count。
3. allocations 必须恰好覆盖 context 中 technical_branches 的全部 node_id，每个 node_id 只出现一次。每个挂载节点至少分配 1 个，优先分配 2 个以上；分配 1 个表示该分支只保留一个“AI生成”叶子。node_id 是不会因目录重新编号而变化的内部稳定标识。
4. 所有 leaf_count 之和必须等于 allocatable_ai_leaf_count。
5. 将结果写入 ${LEAF_ALLOCATION_FILE}，保留 context 中的 mode、target_ai_leaf_count、fixed_ai_leaf_count 和 allocatable_ai_leaf_count。
6. 不要修改 ${OUTLINE_OUTPUT_FILE}、${TECHNICAL_SCORE_GROUPS_FILE} 或 ${SCORE_DIRECTORY_PLAN_FILE}。
7. 输出格式为 {"mode":"allocated","target_ai_leaf_count":20,"fixed_ai_leaf_count":1,"allocatable_ai_leaf_count":19,"allocations":[{"node_id":"从当前目录复制挂载节点ID","leaf_count":10},{"node_id":"另一挂载节点ID","leaf_count":9}]}。
8. 程序已为 ${LEAF_ALLOCATION_FILE} 预置 Schema，可用 json-validation 自查，只传 file_path；本阶段结束后程序统一校验，不通过会退回问题清单继续修复。`;
}



function createScorePlanningPrompt({ standaloneTechnical = false } = {}) {
  const placementInstruction = standaloneTechnical
    ? `4. 当前采用“技术文件独立成册”：${OUTLINE_OUTPUT_FILE} 中每个 content_mode=ai-generate 的一级根节点对应一个技术评分大项，也就是技术方案的挂载节点（若目录末尾存在 content_mode=engineering-appendix 的工程附表节点或其父节点，它们是独立锁定的工程附表，不作为评分挂载节点，保持原样即可）。为每个 ai-generate 根节点建立一个 branch，score_item_level 固定为 1，mappings 只填写与该根标题对应的评分大项，target_title 必须与 node_title 完全一致；不得再创建“技术方案”“项目管理方案”“监理大纲”“施工组织设计”“技术标”等外层分支。
5. ai-generate 一级根节点与评分大项默认严格一一对应；发现缺失、重复、合并或顺序不一致时，必须作为一级目录调整向用户说明并取得批准。detail_points 只用于后续生成根节点以下的目录。`
    : `4. 判断技术方案挂载在哪些已锁定的叶子节点上（可能是一级目录，也可能是父章节下排在工程附表之前的同名 content_mode=ai-generate 正文挂载子叶子），以及每个分支内评分项对应节点应统一处于哪个层级：挂载节点本身为第 1 层，score_item_level=1 表示挂载节点本身就是评分项节点，2 表示评分项节点是挂载节点的直接下级。不同分支可以使用不同层级。只选择 content_mode=ai-generate 的叶子作为技术挂载节点；${CONTENT_MODES.filter((mode) => mode !== AI_CONTENT_MODE).join('、')} 是专项或模版叶子，不得作为技术方案分支展开。若挂载节点是父章节下与父章节同名的第 1 个 ai-generate 子叶子，直接选择该子叶子的 id 作为挂载 node_id、score_item_level 设为 2（程序在定稿后会自动将其展开的子目录平铺到父章节下、排在工程附表之前）。
5. 默认每个评分项对应一个独立同层级节点，节点标题与评分大项基本一一对应；detail_points 用于后续生成更下级目录。`;
  const planExample = standaloneTechnical
    ? `{"branches":[{"node_id":"从当前目录复制挂载节点ID","node_title":"评分大项一","score_item_level":1,"mappings":[{"requirement_id":"R1","target_title":"评分大项一"}]}],"extra_titles":[],"allow_root_changes":false}`
    : `{"branches":[{"node_id":"从当前目录复制挂载节点ID","node_title":"挂载节点标题","score_item_level":2,"mappings":[{"requirement_id":"R1","target_title":"评分大项目录标题","additional_titles":["经批准拆分出的同级标题"],"adjustment_note":"用户批准的调整说明"}]}],"extra_titles":[{"node_id":"从当前目录复制挂载节点ID","title":"经批准增加的同层级标题","reason":"增加原因"}],"allow_root_changes":false}`;
  return `一级目录已按当前成册范围自动提取并锁定，${OUTLINE_OUTPUT_FILE} 已由程序整理并编号。工作区也已加入技术评分信息和用户选择的参考资料。
${createOutputFileRequirements('score-planning')}

请完成技术评分项结构化和目录规划：
1. 直接依据下文已附上的 ${OUTLINE_OUTPUT_FILE}、技术评分信息.md 等材料（工作区若存在未附上的原方案.md 或参考知识库目录时，再按需用 read 读取）。
2. 程序已确认本任务存在技术评分项。只从技术评分信息.md 的“技术评分项”中提取适合在技术方案中一一响应、展开编写的评分大项。“技术评分要求”只能作为评分标准、扣分规则和编写约束，不得提取为评分项。
3. 将评分大项写入 ${TECHNICAL_SCORE_GROUPS_FILE}，完整结构为 {"groups":[{"requirement_id":"R1","title":"评分大项","description":"关注内容","detail_points":["关键评分细项"]}]}。根对象只能包含 groups；保持原顺序、专业术语和关键评分细项，requirement_id 使用连续的 R1、R2 格式。
${placementInstruction}
6. 只有以下偏离需要用户批准：合并或拆分评分项、遗漏评分项对应节点、增加评分项中不存在的同层级大项、改变分支评分项目标层级，以及新增、删除、合并或调整已锁定的一级目录。普通标题规范化和评分项下级目录扩展不需要询问。
7. 存在至少一个有效评分项时，无论是否存在偏离，都必须调用一次 ask-user 让用户确认。没有偏离时，question 只说明你分析得出的技术方案所在目录和评分项所在层级，最多使用两句话且不要使用列表；存在偏离时，只补充实际需要用户批准的偏离及影响，存在多个实际确认事项时才使用简单 Markdown 分行列出。question、选项名称和选项说明不得复述、概括或改写本任务 Prompt 中的要求，只呈现你分析后确实需要用户确认的结论或不确定事项。第一项给出推荐方案；另提供一个名为“调整目录安排”等明确业务名称的选项并设置 custom=true，让用户说明希望调整的位置或层级，其他选项均设置 custom=false。
8. 根据用户回答写入 ${SCORE_DIRECTORY_PLAN_FILE}。完整字段层级示例：${planExample}。branches 中 node_id 必须复制当前 ${OUTLINE_OUTPUT_FILE} 中对应挂载节点（叶子节点）的 id，node_title 填其标题；统一填写 score_item_level，并让每个 requirement_id 在 mappings 中恰好出现一次。后续重排或改名目录时，node_id 保持不变；不得填写显示编号或自行编造 ID。经用户批准新增一级目录时，该分支 node_id 填 null，node_title 与 ${OUTLINE_OUTPUT_FILE} 中新增目录的标题完全一致，程序在本阶段结束后分配 ID 并回填。默认一一对应；经用户批准合并时，多个 mapping 可以使用相同 target_title；经用户批准拆分时才填写 mapping.additional_titles；合并或拆分时才填写 adjustment_note。extra_titles 必须位于根对象，经批准增加同层级大项时才写入条目，否则使用空数组。
9. 默认锁定一级目录，allow_root_changes=false；只有用户明确批准一级目录调整时才设为 true。用户批准新增一级目录时，须在本阶段把新增目录写入 ${OUTLINE_OUTPUT_FILE}。
10. 程序已为 ${TECHNICAL_SCORE_GROUPS_FILE} 和 ${SCORE_DIRECTORY_PLAN_FILE} 预置 Schema。可用 json-validation 自查，只传 file_path；本阶段结束后程序统一校验两份文件及其与已锁定目录的对应关系，不通过会退回问题清单继续修复。如果现有材料无法在不编造评分项的情况下通过校验，调用 report-failure。
11. 此阶段对 ${OUTLINE_OUTPUT_FILE} 只允许插入经用户批准新增的一级目录：id 填 null，content_mode 为 ai-generate，不包含 children，标题不得与其他一级目录重复；已锁定目录（含子目录）的 id、title、description、content_mode、rule_basis、层级和相对顺序保持不变。删除、合并、改名、排序等其他已批准的一级目录调整留到生成完整目录时执行。不要删除、清空或重命名任何任务文件。`;
}

function createChildrenPrompt({ hasOriginalPlan, originalOnly, targetLeafCount, allowRootChanges, standaloneTechnical }) {
  const branchInstruction = !hasOriginalPlan
    ? '没有原方案时，以技术评分信息.md 为主要依据生成目录。'
    : originalOnly
      ? '已选择仅使用原方案目录：以原方案.md 为主建立规划层级及以下目录，再用技术评分信息.md 补充原方案语义上确实缺失的技术要求，意思相近的内容不要重复添加。'
      : '已提供原方案且允许 AI 补充：以技术评分信息.md 为主，在评分项目录规划指定的层级覆盖关键大项，原方案.md 用于辅助生成更下级目录。';
  const leafInstruction = targetLeafCount === null
    ? '本次未设置总字数目标，请根据材料复杂度自主确定合理的“通用AI生成”叶子节点数量。'
    : `严格参考 ${LEAF_ALLOCATION_FILE} 中的分配，使最终完整目录合计约有 ${targetLeafCount} 个 content_mode=ai-generate 的叶子节点。`;
  const rootInstruction = allowRootChanges
    ? `用户已批准 ${SCORE_DIRECTORY_PLAN_FILE} 中记录的一级目录调整，只能按该规划进行必要修改并重新编号。上一阶段新增的一级目录已写入当前目录并分配 id，保留其 id，不要重复新增；任何 engineering-appendix 工程附表节点必须原样保留。`
    : '已锁定目录（含子目录）的数量、顺序、层级、id、title 和 description 必须保持不变；未扩展为父节点的已锁定叶子（含所有 engineering-appendix 工程附表叶子）必须原样保留其 content_mode 和 rule_basis。若挂载节点是父章节下与父章节同名的第 1 个子叶子，直接保留该子叶子 id 并在其 children 下展开评分项子目录，程序在定稿后会自动将其平铺到父章节下。';
  const mappingInstruction = standaloneTechnical
    ? '每个 branch 的 score_item_level=1，现有技术正文一级根节点本身就是评分项映射节点。不得在根节点下面再次生成同名评分项；只根据 detail_points、招标要求和专业逻辑生成其二级及以下目录。'
    : '每个 branch 的 mappings 必须在该分支的 score_item_level 层级生成对应节点（挂载节点本身为第 1 层）。';
  const standaloneLeafInstruction = standaloneTechnical
    ? 'leaf_count=1 表示保留对应一级目录本身作为叶子，不得为其生成 children；leaf_count>=2 时才向下展开。'
    : 'leaf_count=1 表示该挂载分支只保留 1 个 ai-generate 叶子（score_item_level=1 时保留挂载节点本身作为叶子不生成 children；score_item_level>=2 时只展开到规划层级不再继续向下拆分）。';
  const outlineExample = standaloneTechnical
    ? `{"outline":[{"id":"已有根节点ID","title":"评分大项一","description":"评分大项说明","children":[{"id":null,"title":"响应内容一","description":"具体响应内容","content_mode":"ai-generate"},{"id":null,"title":"响应内容二","description":"具体响应内容","content_mode":"ai-generate"}]}]}`
    : `{"outline":[{"id":"已锁定节点ID","title":"已锁定的模板填写目录","description":"目录说明","content_mode":"template-fill"},{"id":"已锁定挂载节点ID","title":"施工组织设计","description":"挂载节点说明","children":[{"id":null,"title":"评分大项","description":"评分大项说明","children":[{"id":null,"title":"具体方案一","description":"具体方案说明","content_mode":"ai-generate"},{"id":null,"title":"具体方案二","description":"具体方案说明","content_mode":"ai-generate"}]},{"id":null,"title":"另一评分大项","description":"评分大项说明","content_mode":"ai-generate"}]}]}`;
  return `请继续使用当前上下文，为 ${OUTLINE_OUTPUT_FILE} 生成完整目录。生成方式和处理顺序由你自主决定，但必须严格遵循评分项目录规划。
${createOutputFileRequirements('children_generation')}

要求：
1. ${branchInstruction}
2. 以 ${TECHNICAL_SCORE_GROUPS_FILE} 为技术评分项权威清单，以 ${SCORE_DIRECTORY_PLAN_FILE} 为评分项与目录位置的权威规划。
3. ${mappingInstruction} 规划的 node_id 对应挂载节点 id，节点本身不增加 node_id 字段；已有节点 id 不得随排序、改名或层级变化而改变。默认每个评分项形成一个独立节点；多个 mapping 使用相同 target_title 表示用户已批准合并，additional_titles 表示用户已批准将该评分项拆成多个同级节点。
4. mappings 中的 target_title 是评分项对应节点标题，必须基本保持评分大项的专业表述；detail_points 主要用于生成其下级目录。
5. extra_titles 是用户已批准增加的同层级大项；除此之外不得自行增加技术评分项中不存在的同层级标题。
6. “技术评分要求”只能作为评分标准、扣分口径、判定规则和目录说明约束，不能生成独立评分项节点。
7. ${rootInstruction}
8. 不是挂载节点的已锁定目录保持原样，不得增加子目录。
9. 如果存在参考知识库或原方案，只能用于完善评分项对应节点的下级结构，不得改变评分项映射或引入未经批准的同层级大项。
10. ${leafInstruction}${LEAF_ALLOCATION_FILE} 中 allocations 使用 node_id 指向技术分支挂载节点的稳定 ID。${standaloneLeafInstruction}评分项完整对应和目录质量优先于数量目标。
11. ${LEAF_CATEGORY_RULE}
12. AI 扩展的目录尽量避免只有一个子节点的冗余层级。
13. 目录层级可变，但最多六级。已有节点必须原样保留 id，新节点 id 填 null；数组顺序决定排序，number 由程序计算，不得把编号填入 id。
14. title 只写纯标题，不包含章节编号或 Markdown 标记。
15. ${OUTLINE_OUTPUT_FILE} 的完整结构示例：${outlineExample}。示例中的 null 仅表示新节点；已有节点必须从当前目录复制原 id，不能照抄示例。实际层级与标题按任务材料生成。
16. 程序已为 ${OUTLINE_OUTPUT_FILE} 预置 Schema。可使用 write 覆盖写回或 edit 修改该文件，内容较多时可分多次写入：首次用 write，之后用 edit 补充。可用 json-validation 自查，只传 file_path；本阶段结束后程序统一校验，不通过会退回问题清单继续修复。`;
}

function createLeafAdjustmentPrompt(targetLeafCount, actualLeafCount, { noTechnicalScoreMode = false, originalOnly = false } = {}) {
  const adjustmentBoundary = noTechnicalScoreMode
    ? `2. 用户已确认采用无技术评分项模式。选择调整时，只能根据现有资料和专业逻辑调整技术目录，不得编造具体项目事实、参数、业绩或承诺。
3. 只通过合理调整 ai-generate 叶子的目录结构满足数量目标，不得为了凑数把 ${CONTENT_MODES.filter((mode) => mode !== AI_CONTENT_MODE).join('、')} 改成 ai-generate，也不得改变非 ai-generate 叶子的分类。
4. 调整后仍须保持完整根结构 {"outline":[一级目录节点]}，已有节点必须保留 id，新节点 id 填 null，number 由程序计算；已锁定的其他目录（含子目录）不得修改，只能调整 AI 生成挂载节点下面的目录；父节点只含 children，不含 content_mode，叶子节点只含 content_mode，不含 children。`
    : `2. 用户选择“允许 Agent 自行调整”或“自定义需求”时，必须继续遵循 ${SCORE_DIRECTORY_PLAN_FILE}：不得删除、移动或改变评分项对应节点的目标层级，不得新增未经批准的同层级大项；优先调整评分项节点下面的更深层目录。
3. 只通过合理调整 ai-generate 叶子的目录结构满足数量目标，不得为了凑数把 ${CONTENT_MODES.filter((mode) => mode !== AI_CONTENT_MODE).join('、')} 改成 ai-generate，也不得改变非 ai-generate 叶子的分类。
4. 调整后仍须保持完整根结构 {"outline":[一级目录节点]}，已有节点必须保留 id，新节点 id 填 null，number 由程序计算；技术挂载节点的 id 必须与 ${SCORE_DIRECTORY_PLAN_FILE} 中对应的 node_id 一致，不能因增删、移动或重新编号而改变；已锁定的其他目录不得修改；父节点只含 children，不含 content_mode，叶子节点只含 content_mode，不含 children。`;
  return `程序计算当前完整目录共有 ${actualLeafCount} 个“通用AI生成”叶子节点，目标是 ${targetLeafCount} 个。
${createOutputFileRequirements('leaf_adjustment')}

请先调用一次 ask-user，说明目标数、当前数、差距及目录质量影响，只能按以下顺序提供三个固定选项，不得改名、增删或调整顺序：
1. “接受当前结果”，custom=false：保持当前目录并进入最终审核。
2. “允许 Agent 自行调整”，custom=false：由你在不破坏目录质量的前提下合理调整一次。
3. “自定义需求”，custom=true：按用户填写的具体要求调整。

根据本轮 ask-user 回答处理：
1. 用户选择“接受当前结果”时，不要修改 ${OUTLINE_OUTPUT_FILE}。
${adjustmentBoundary}
${noTechnicalScoreMode && originalOnly ? ORIGINAL_ONLY_DIRECTORY_RULE : ''}
5. 不要机械增加重复、空泛或近义目录。完整节点结构示例：{"outline":[{"id":"已有节点ID","title":"章节标题","description":"章节说明","children":[{"id":null,"title":"小节标题","description":"小节说明","content_mode":"ai-generate"}]}]}。程序已为 ${OUTLINE_OUTPUT_FILE} 预置 Schema，可用 json-validation 自查，只传 file_path；本阶段结束后程序统一校验，不通过会退回问题清单继续修复。`;
}

// 构造无技术评分项模式的最终审核规则，仅检查结构和专业合理性。
function createNoTechnicalScoreReviewPrompt({ targetLeafCount, actualLeafCount, originalOnly = false, inputFiles }) {
  const leafCountReview = targetLeafCount === null
    ? ''
    : `\n- “通用AI生成”叶子数量：程序计算目标为 ${targetLeafCount} 个，当前为 ${actualLeafCount} 个，可接受范围为 ${Math.max(1, targetLeafCount - 2)} 至 ${targetLeafCount + 2} 个。`;
  return `请对当前无技术评分项模式生成的完整目录执行最终审核，并在用户确认后完成必要修复。
${createOutputFileRequirements('outline_review')}

以下已提供本阶段最新完整材料。${OUTLINE_REVIEW_CONTEXT_FILE} 是宿主程序计算的确定性审核结果，直接采用其中的叶子数量和结构检查。优先使用本次已提供的最新材料和程序计算结果，通常无需重复读取或重新统计。需要确认具体节点、补足上下文或排查结果异常时，可使用 grep、read 或 bash 定位相关部分；已有结果足以判断时直接继续审核。用户已确认招标文件没有技术评分项，不要判断、补造或检查评分项。若父章节下第 1 个子节点为同名正文挂载节点（其同级后方紧跟 engineering-appendix 工程附表），这是约定的挂载结构，程序在定稿后会自动平铺，不要将其判为重复目录。

审核维度：${leafCountReview}
- 重复目录：检查子目录中是否存在重复、近义或含义重叠的节点。
${originalOnly
    ? `- 来源与完整性：根据下附原方案.md，核对目录是否忠实覆盖原方案中的章节。${ORIGINAL_ONLY_DIRECTORY_RULE}不得以缺少通用技术主题为由新增目录。`
    : '- 专业合理性：检查目录是否覆盖项目实施所需的通用技术主题，层级、颗粒度、逻辑顺序、标题和分类是否适合正式投标文件。\n- 事实边界：专业经验只能补充通用目录结构，不得编造具体项目事实、参数、业绩或承诺。'}

审核与修复流程：
1. 必须先完整审核并形成问题清单，不得边审核边修改。
2. 没有问题时不要修改 ${OUTLINE_OUTPUT_FILE}；写入 ${OUTLINE_REVIEW_FILE}，status=passed、issues=[]、user_feedback=""，summary 说明通过原因。
3. 发现问题时，为每条问题完整记录 category、problem、repair 和 confirmation_required（布尔值）。仅标题专业化和明显重复子目录合并可设 confirmation_required=false 并静默修复（status=simple_fix、user_feedback=""）；一级目录调整、增加或拆分目录、明显结构重排和叶子数量超出合理范围必须设 confirmation_required=true 并先集中调用一次 ask-user。
4. 用户要求修改时更新 ${OUTLINE_OUTPUT_FILE} 并设置 status=user_feedback（将用户回答原文写入 user_feedback）；用户要求保留现状时不修改目录并设置 status=user_refuse。修改完成后不得再次询问。
5. 已锁定的非挂载目录（含工程附表和商务子目录）的数量、顺序、层级、标题和描述不得修改。所有叶子保留合法 content_mode，父节点不含 content_mode，目录最多六级，id 与实际父子位置一致。
6. issues 的 category 只能使用 leaf-count、duplicate-directory 或 professional-structure。最终将完整问题清单和处理结果写入 ${OUTLINE_REVIEW_FILE}：无问题完整格式为 {"status":"passed","issues":[],"user_feedback":"","summary":"审核通过原因"}；有问题完整格式为 {"status":"user_feedback","issues":[{"category":"duplicate-directory","problem":"问题说明","repair":"修复方案","confirmation_required":true}],"user_feedback":"用户回答原文","summary":"处理结果"}。
7. 程序已为 ${OUTLINE_OUTPUT_FILE} 和 ${OUTLINE_REVIEW_FILE} 预置 Schema，可用 json-validation 自查，只传 file_path；本阶段结束后程序统一校验两份文件，不通过会退回问题清单继续修复。未修改 ${OUTLINE_OUTPUT_FILE} 时不要为了校验而重写目录。

本阶段输入材料：
${inputFiles.map((file) => `【文件开始：${file.path}】\n${file.content}\n【文件结束：${file.path}】`).join('\n\n')}`;
}

// 将本阶段完整材料直接附在审核要求后，省去模型先请求读取固定文件的一轮交互。
function createOutlineReviewPrompt({ targetLeafCount, actualLeafCount, allowRootChanges, inputFiles }) {
  const leafCountReview = targetLeafCount === null
    ? ''
    : `\n- “通用AI生成”叶子数量：程序计算目标为 ${targetLeafCount} 个，当前为 ${actualLeafCount} 个，可接受范围为 ${Math.max(1, targetLeafCount - 2)} 至 ${targetLeafCount + 2} 个。只统计 content_mode=ai-generate 的最终叶子节点；修复后仍须保持在此范围内。`;
  const rootRequirement = allowRootChanges
    ? `一级目录只能保持用户已批准的 ${SCORE_DIRECTORY_PLAN_FILE} 规划，不得提出规划之外的新调整。`
    : '已锁定的目录（含子目录及工程附表）的数量、顺序、层级、标题和描述不得修改，只能调整技术挂载节点下面的目录。';
  return `请对当前完整目录执行最终审核，并在用户确认后完成必要修复。
${createOutputFileRequirements('outline_review')}

以下已提供 ${OUTLINE_REVIEW_CONTEXT_FILE}、${OUTLINE_OUTPUT_FILE}、技术评分信息.md 和 ${SCORE_DIRECTORY_PLAN_FILE} 在本阶段开始时的最新完整内容。后续修改文件后，以修改后的内容为准。${OUTLINE_REVIEW_CONTEXT_FILE} 是宿主程序计算的确定性审核结果，叶子数量、分类数量、最大层级、父节点数量和评分节点机械映射均直接采用其中结果；你只负责评分语义覆盖、近义重复和专业合理性审核。若父章节下第 1 个子节点为同名正文挂载节点（其同级后方紧跟 engineering-appendix 工程附表），这是约定的挂载结构，程序在定稿后会自动平铺，不要将其判为重复目录或冗余层级。优先使用本次已提供的最新材料和程序计算结果，通常无需重复读取或重新统计。需要确认具体节点、补足上下文或排查结果异常时，可使用 grep、read 或 bash 定位相关部分；已有结果足以判断时直接继续审核。

审核维度：${leafCountReview}
- 评分覆盖：直接以技术评分信息.md 为原始依据，逐项检查其中适合技术方案响应的评分大项是否被目录准确覆盖；结构化评分项和目录规划用于核对已确认的映射，但不能掩盖原始评分信息中的遗漏。
- 重复目录：检查全部子目录中是否存在重复、近义、含义重叠或仅换一种说法的节点；不同专业分支下确有独立含义的同名标题不应机械判重。
- 专业合理性：评估目录层级、颗粒度、逻辑顺序、标题表达、节点归属以及叶子分类是否适合正式投标文件。

审核与修复流程：
1. 必须先完整审核并形成问题清单，不得边审核边修改。
2. 如果没有问题，不要修改 ${OUTLINE_OUTPUT_FILE}；写入 ${OUTLINE_REVIEW_FILE}，status=passed、issues=[]、user_feedback=""，summary 说明通过原因。
3. 如果发现问题，先为每个问题记录 category、problem、推荐 repair 和 confirmation_required，不得提前修改目录。
4. 只有以下问题可设 confirmation_required=false：标题或说明的专业化优化；不涉及评分项映射节点、目标层级和一级目录的明显重复或近义子目录合并。评分覆盖缺失、叶子数量超出合理范围、评分项目标层级调整、一级目录调整、增加或拆分目录、跨分支移动以及明显结构重排均必须设为 true。
5. 如果全部问题都不需要确认，可以直接执行文案优化或轻微去重，不得调用 ask-user；完成后设置 status=simple_fix、user_feedback=""。静默修复不得改变评分项映射、评分项目标层级和一级目录，且不得使 AI 生成叶子数量超出程序给出的合理范围。
6. 只要存在一个 confirmation_required=true 的问题，本轮所有问题都不得提前修改。集中调用一次 ask-user，question 使用多行文本完整列出问题及推荐修复方案；提供 2 至 5 个互斥选项，第一项是推荐修复方案，并提供保留当前目录的选项；另提供一个名为“调整修复方案”等明确业务名称的选项并设置 custom=true，让用户说明具体修改要求，其他选项均设置 custom=false。custom=true 的选项最多只能有一个。
7. 根据 ask-user 返回的 answer 执行最终处理：用户要求全部或部分修改时更新 ${OUTLINE_OUTPUT_FILE} 并设置 status=user_feedback；用户明确拒绝修改或要求保留现状时不得修改目录并设置 status=user_refuse。将 answer 原文完整写入 user_feedback，修改完成后不得再次询问用户。
8. ${rootRequirement}
9. 修复必须继续遵守 ${SCORE_DIRECTORY_PLAN_FILE} 中用户确认的评分项映射、目标层级和一级目录调整边界。补回遗漏映射、合并重复目录或优化层级时，不得引入未经用户批准的评分大项规划变更。
10. 技术挂载节点的 id 必须与 ${SCORE_DIRECTORY_PLAN_FILE} 中对应的 node_id 一致；调整目录顺序或编号时不得修改节点 id。结构事实以 ${OUTLINE_REVIEW_CONTEXT_FILE} 为准；如果其中确定性检查不通过，直接依据列出的节点和缺失项形成问题并修复，不要重新统计。任何语义修复仍必须保证叶子保留合法 content_mode、父节点不包含 content_mode 且目录最多六级。
11. 最终将完整问题清单和处理结果写入 ${OUTLINE_REVIEW_FILE}。无问题时完整格式为 {"status":"passed","issues":[],"user_feedback":"","summary":"审核通过原因"}；有问题时完整格式为 {"status":"user_feedback","issues":[{"category":"score-coverage","problem":"问题说明","repair":"修复方案","confirmation_required":true}],"user_feedback":"用户回答原文","summary":"处理结果"}。category 只能是 leaf-count、score-coverage、duplicate-directory、professional-structure；status 按本流程选择 passed、simple_fix、user_feedback 或 user_refuse。
12. 程序已为 ${OUTLINE_OUTPUT_FILE} 和 ${OUTLINE_REVIEW_FILE} 预置 Schema，可用 json-validation 自查，只传 file_path；本阶段结束后程序统一校验两份文件，不通过会退回问题清单继续修复。未修改 ${OUTLINE_OUTPUT_FILE} 时不要为了校验而重写目录。

本阶段输入材料：
${inputFiles.map((file) => `【文件开始：${file.path}】\n${file.content}\n【文件结束：${file.path}】`).join('\n\n')}`;
}

// 按解析协议识别整项缺失或仅技术评分项缺失；与 Renderer 的同名判断保持一致。
function isMissingTechnicalScoreItems(content) {
  const text = String(content || '').trim();
  if (text === '未提取到') return true;
  const section = text.match(/^##[\t ]+技术评分项[\t ]*\r?\n([\s\S]*?)(?=^#{1,2}[\t ]|$(?![\s\S]))/m);
  return section?.[1].trim() === '没有提及';
}

// 运行 V2 目录业务任务；存在 AI 目录时继续扩展，存在可抽取的格式目录时独立提取模版。
async function runOutlineGenerationTaskV2({ agentService, ordinaryAgentService, aiService, workspaceStore, knowledgeBaseService, openXmlHelperService, updateTask, checkpointTask, taskControl, payload }) {
  const storedPlan = workspaceStore.loadTechnicalPlan() || {};
  const outlineMode = ['response-file', 'standalone-technical', 'standalone-business'].includes(payload?.outline_mode)
    ? payload.outline_mode
    : storedPlan.outlineMode;
  const technicalScoreTask = storedPlan.bidAnalysisTasks?.techRequirements;
  const technicalScoreContent = technicalScoreTask?.status === 'success' ? String(technicalScoreTask.content || '').trim() : '';
  // 商务标独立成册不必选技术评分要求，未解析时按无技术评分项处理。
  if (!technicalScoreContent && outlineMode !== 'standalone-business') {
    throw new Error('请先完成技术评分要求解析，再生成目录');
  }
  const technicalScoreMissing = !technicalScoreContent || isMissingTechnicalScoreItems(technicalScoreContent);
  // 商务标独立成册通常不带技术评分项，不需要用户确认，直接按无技术评分项模式处理。
  if (technicalScoreMissing && outlineMode !== 'standalone-business' && payload?.no_technical_score_mode !== true) {
    throw new Error('请先确认是否以无技术评分项模式生成目录');
  }
  const noTechnicalScoreMode = technicalScoreMissing;
  const standaloneTechnical = outlineMode === 'standalone-technical';
  // 技术文件独立成册按技术评分项生成一级目录；完整投标文件和商务标独立成册按招标文件格式章节提取。
  const formatExtraction = !standaloneTechnical;
  const hasOriginalPlan = Boolean(storedPlan.originalPlanFile);
  const originalOnly = hasOriginalPlan && storedPlan.outlineExpansionMode === 'original-only';
  const originalPlan = hasOriginalPlan ? workspaceStore.readOriginalPlanMarkdown() : '';
  const responseFileRequirements = storedPlan.bidAnalysisTasks?.responseFileRequirements?.content || '';
  const wordControlOptions = normalizeWordControlOptions(payload?.word_control_options || storedPlan.outlineWordControlOptions);
  let targetLeafCount = deriveTargetLeafCount(wordControlOptions);
  const referenceDocumentIds = normalizeReferenceDocumentIds(storedPlan);
  const knowledgeFiles = noTechnicalScoreMode && originalOnly ? [] : buildKnowledgeFiles(knowledgeBaseService, referenceDocumentIds);
  const jsonValidationSchemas = {
    [OUTLINE_OUTPUT_FILE]: OUTLINE_JSON_SCHEMA,
    ...(!noTechnicalScoreMode ? {
      [TECHNICAL_SCORE_GROUPS_FILE]: TECHNICAL_SCORE_GROUPS_SCHEMA,
      [SCORE_DIRECTORY_PLAN_FILE]: SCORE_DIRECTORY_PLAN_SCHEMA,
      [LEAF_ALLOCATION_FILE]: createLeafAllocationSchema(),
    } : {}),
    [OUTLINE_REVIEW_FILE]: OUTLINE_REVIEW_SCHEMA,
  };
  const outputValidators = Object.fromEntries(
    Object.entries(jsonValidationSchemas).map(([file, schema]) => [file, outputAjv.compile(schema)]),
  );

  // 汇总全部阶段产物的逐项问题；读取失败仍由执行错误处理，通过后才交接。
  async function validateStageOutputs(candidate, meta) {
    const outputs = {};
    const issues = [];
    for (const file of STAGE_OUTPUT_FILES[meta.workflow_stage]) {
      const content = file === OUTLINE_OUTPUT_FILE ? candidate.output_content : await meta.readFile(file);
      const report = file === OUTLINE_OUTPUT_FILE
        ? validateOutlineOutput(content, knownNodeIds)
        : validateJsonOutput(content, file, outputValidators[file]);
      outputs[file] = report.value;
      issues.push(...report.issues);
    }
    // 评分规划文件本身有效后，再核对已确认目录与规划分支的身份对应。
    if (meta.workflow_stage === 'score-planning' && !issues.length) {
      const planningReport = validateScorePlanningOutline(candidate.output_content, outputs[SCORE_DIRECTORY_PLAN_FILE], confirmedOutline);
      issues.push(...planningReport.issues);
      Object.assign(outputs, planningReport.value);
    }
    // 叶子分配阶段核对分支 node_id 全覆盖无重复，且分配总数与可分配预算严格一致。
    if (meta.workflow_stage === 'leaf_allocation' && !issues.length) {
      const allocData = outputs[LEAF_ALLOCATION_FILE];
      const expectedBranchIds = new Set(technicalBranches.map(branch => branch.node_id));
      const seenBranchIds = new Set();
      let sumLeaves = 0;
      for (const [idx, item] of (allocData?.allocations || []).entries()) {
        if (!expectedBranchIds.has(item.node_id)) {
          issues.push({
            severity: 'blocking',
            file: LEAF_ALLOCATION_FILE,
            path: `/allocations/${idx}/node_id`,
            message: `${LEAF_ALLOCATION_FILE} 包含非技术挂载分支 node_id：${item.node_id}`,
          });
        } else if (seenBranchIds.has(item.node_id)) {
          issues.push({
            severity: 'blocking',
            file: LEAF_ALLOCATION_FILE,
            path: `/allocations/${idx}/node_id`,
            message: `${LEAF_ALLOCATION_FILE} 中 node_id 重复：${item.node_id}`,
          });
        }
        seenBranchIds.add(item.node_id);
        sumLeaves += Number(item.leaf_count || 0);
      }
      const missingBranchIds = [...expectedBranchIds].filter(id => !seenBranchIds.has(id));
      if (missingBranchIds.length) {
        issues.push({
          severity: 'blocking',
          file: LEAF_ALLOCATION_FILE,
          path: '/allocations',
          message: `${LEAF_ALLOCATION_FILE} 遗漏了技术挂载分支 node_id：${missingBranchIds.join('、')}`,
        });
      }
      if (allocatedAiLeafCount !== null) {
        if (allocData.mode !== 'allocated' || allocData.allocatable_ai_leaf_count !== allocatedAiLeafCount) {
          issues.push({
            severity: 'blocking',
            file: LEAF_ALLOCATION_FILE,
            path: '/allocatable_ai_leaf_count',
            message: `${LEAF_ALLOCATION_FILE} 须保持 mode="allocated" 且 allocatable_ai_leaf_count=${allocatedAiLeafCount}`,
          });
        }
        if (sumLeaves !== allocatedAiLeafCount) {
          issues.push({
            severity: 'blocking',
            file: LEAF_ALLOCATION_FILE,
            path: '/allocations',
            message: `${LEAF_ALLOCATION_FILE} 各分支 leaf_count 之和为 ${sumLeaves}，必须精确等于 allocatable_ai_leaf_count（${allocatedAiLeafCount}）`,
          });
        }
      }
    }
    // 用户未批准一级目录调整时，后续阶段只能在技术挂载节点下扩展，其他已确认节点保持原样。
    if (CONFIRMED_OUTLINE_LOCKED_STAGES.has(meta.workflow_stage) && !allowRootChanges && !issues.length) {
      issues.push(...collectConfirmedOutlineIssues(outputs[OUTLINE_OUTPUT_FILE].outline, confirmedOutline, anchorNodeIds));
    }
    return { value: outputs, issues };
  }

  let initialFiles;
  let taskInstruction;
  if (originalOnly) {
    initialFiles = [{ path: '原方案.md', content: originalPlan }];
    taskInstruction = noTechnicalScoreMode ? ORIGINAL_ONLY_DIRECTORY_RULE : '只根据原方案材料提取一级目录。';
  } else if (noTechnicalScoreMode) {
    initialFiles = [
      { path: '响应文件要求.md', content: responseFileRequirements },
      { path: '项目概述.md', content: storedPlan.projectOverview || '' },
      ...(hasOriginalPlan ? [{ path: '原方案.md', content: originalPlan }] : []),
      ...knowledgeFiles,
    ];
    taskInstruction = standaloneTechnical
      ? '招标文件已确认没有技术评分项。根据已有资料和专业经验生成技术文件一级目录，不得判断或补造评分项。'
      : '招标文件已确认没有技术评分项。优先按响应文件要求生成一级目录，并根据已有资料和专业经验补充必要的技术方案入口，不得判断或补造评分项。';
  } else {
    initialFiles = [
      { path: '响应文件要求.md', content: responseFileRequirements },
      ...(standaloneTechnical ? [{ path: '技术评分信息.md', content: storedPlan.techRequirements || '' }] : []),
      { path: '项目概述.md', content: storedPlan.projectOverview || '' },
      ...(hasOriginalPlan ? [{ path: '原方案.md', content: originalPlan }] : []),
    ];
    taskInstruction = standaloneTechnical
      ? '严格按照技术评分信息.md 中适合技术方案响应的评分大项组织一级目录，只生成技术方案独立分册。评分大项原文、顺序和数量是一级目录的权威依据；响应文件要求.md 只提供装订和响应约束，项目概述.md 仅用于理解背景和术语，原方案.md 仅用于参考下级标题表达。'
      : hasOriginalPlan
        ? '严格按照响应文件要求.md 组织一级目录，它是目录结构和标题来源的唯一依据。项目概述.md 仅用于理解背景和术语，不得据此新增一级目录；原方案.md 仅用于参考标题表达。'
        : '严格按照响应文件要求.md 组织一级目录，它是目录结构和标题来源的唯一依据。项目概述.md 仅用于理解背景和术语，不得据此新增一级目录。';
  }

  let logs = ['开始生成一级目录'];
  let currentProgress = 10;
  let templateStep = null;
  let directoryBranchReturned = false;
  const initialCheckpoint = checkpointTask({ status: 'running', progress: currentProgress, logs });
  let task = initialCheckpoint.task;
  const templateTaskId = `${task.task_id}-template`;
  let confirmedOutline = [];
  let templateItems = [];
  let inPlaceBodyAnchorIds = new Set();
  // 技术方案挂载节点：有评分项时取评分规划分支，无评分项模式取已确认的 AI 生成叶子。
  let anchorNodeIds = new Set();
  let technicalBranches = [];
  let technicalScoreGroups = null;
  let scoreDirectoryPlan = null;
  let allowRootChanges = false;
  let fixedAiLeafCount = 0;
  let allocatedAiLeafCount = null;
  let finalOutline = null;
  let knownNodeIds = new Set();
  let actualLeafCount = 0;
  let leafWarning = '';
  let wordAdjustmentAttempts = 0;
  let outlineReview = null;

  function updateAgentState(partial = {}, taskPatch = {}) {
    const checkpoint = checkpointTask({
      ...taskPatch,
      stats: {
        ...(task.stats || {}),
        ...(taskPatch.stats || {}),
        agent: {
          ...(task.stats?.agent || {}),
          task_key: OUTLINE_AGENT_TASK_KEY,
          run_id: task.task_id,
          resume_payload: {
            reference_knowledge_document_ids: referenceDocumentIds,
            outline_mode: outlineMode,
            outline_expansion_mode: storedPlan.outlineExpansionMode,
            word_control_options: wordControlOptions,
            no_technical_score_mode: noTechnicalScoreMode,
          },
          ...partial,
        },
      },
    });
    task = checkpoint.task;
  }

  function publish(message, progress, statsPatch = {}) {
    const text = String(message || '').trim();
    if (text && text !== logs[logs.length - 1]) logs = [...logs, text];
    currentProgress = Math.max(currentProgress, progress || currentProgress);
    task = updateTask({
      status: 'running',
      progress: currentProgress,
      logs,
      stats: { ...(task.stats || {}), ...statsPatch },
    });
  }

  function publishAgentActivity(event = {}) {
    const title = formatProgressTitle(event.message);
    if (!title || event.visible === false) return;
    publish(title, Math.max(currentProgress, 20));
  }

  function syncAgentCheckpoint(checkpoint) {
    updateAgentState({
      status: checkpoint.status,
      phase: checkpoint.phase,
      agent_connection: checkpoint.agent_connection,
      session_file: checkpoint.session_file,
    });
  }

  function publishTemplateAgentActivity(event = {}) {
    const title = formatProgressTitle(event.message);
    if (!title || event.visible === false) return;
    publish(`投标模版：${title}`, Math.max(currentProgress, 35));
  }

  // 目录分支先结束时，进度按模版提取步骤在 88～97 之间推进，避免停在固定值。
  function templateStepProgress() {
    return Math.min(97, 88 + 2 * (templateStep?.step || 0));
  }

  function describeTemplateStep() {
    return templateStep ? `（第 ${templateStep.step}/${templateStep.total} 步：${templateStep.message}）` : '';
  }

  function publishTemplateStep(event = {}) {
    templateStep = event;
    publish(
      `投标模版${describeTemplateStep()}`,
      directoryBranchReturned ? templateStepProgress() : Math.max(currentProgress, 35),
    );
  }

  function syncTemplateAgentCheckpoint(checkpoint) {
    const next = checkpointTask({
      stats: {
        ...(task.stats || {}),
        template_agent: {
          ...(task.stats?.template_agent || {}),
          task_key: TEMPLATE_EXTRACTION_AGENT_TASK_KEY,
          run_id: templateTaskId,
          status: checkpoint.status,
          phase: checkpoint.phase,
          agent_connection: checkpoint.agent_connection,
          session_file: checkpoint.session_file,
        },
      },
    });
    task = next.task;
  }

  function continueWithChildrenGeneration(allocations) {
    publish('正在生成子目录', 55, {
      outline: {
        phase: 'generating',
        current_leaf_count: 0,
        target_leaf_count: targetLeafCount,
        word_adjustment_attempts: 0,
      },
    });
    const childrenFiles = [
      { path: OUTLINE_OUTPUT_FILE, content: JSON.stringify({ outline: confirmedOutline }, null, 2) },
      {
        path: LEAF_ALLOCATION_FILE,
        content: JSON.stringify({
          mode: targetLeafCount === null ? 'agent-decides' : 'allocated',
          target_ai_leaf_count: targetLeafCount,
          fixed_ai_leaf_count: fixedAiLeafCount,
          allocatable_ai_leaf_count: allocatedAiLeafCount,
          allocations,
        }, null, 2),
      },
    ];
    const planningInlineFiles = [
      ...(technicalScoreGroups ? [{ path: TECHNICAL_SCORE_GROUPS_FILE, content: JSON.stringify(technicalScoreGroups, null, 2) }] : []),
      ...(scoreDirectoryPlan ? [{ path: SCORE_DIRECTORY_PLAN_FILE, content: JSON.stringify(scoreDirectoryPlan, null, 2) }] : []),
    ];
    return {
      stage: 'children_generation',
      message: 'Agent 正在生成子目录',
      prompt: appendInlineInputFiles(
        createChildrenPrompt({ hasOriginalPlan, originalOnly, targetLeafCount, allowRootChanges, standaloneTechnical }),
        [...childrenFiles, ...planningInlineFiles],
        [],
        INLINE_STAGE_FILES_MAX_CHARS,
      ),
      files: childrenFiles,
    };
  }

  // 提示词与工作区共用最新结果；无评分模式不读取或生成评分材料。
  async function continueWithOutlineReview(meta) {
    const reviewContext = buildOutlineReviewContext({
      outline: finalOutline,
      scoreDirectoryPlan,
      targetLeafCount,
    });
    const files = [
      { path: OUTLINE_OUTPUT_FILE, content: JSON.stringify(finalOutline, null, 2) },
      ...(!noTechnicalScoreMode ? [{ path: SCORE_DIRECTORY_PLAN_FILE, content: JSON.stringify(scoreDirectoryPlan, null, 2) }] : []),
      { path: OUTLINE_REVIEW_CONTEXT_FILE, content: JSON.stringify(reviewContext, null, 2) },
    ];
    const reviewMaterials = noTechnicalScoreMode
      ? (originalOnly ? [{ path: '原方案.md', content: await meta.readFile('原方案.md') }] : [])
      : [{ path: '技术评分信息.md', content: await meta.readFile('技术评分信息.md') }];
    publish('子目录生成完成，正在准备最终审核', 88, {
      outline: {
        phase: 'reviewing',
        current_leaf_count: actualLeafCount,
        target_leaf_count: targetLeafCount,
        word_adjustment_attempts: wordAdjustmentAttempts,
      },
    });
    return {
      stage: 'outline_review',
      prepare_output_files: [OUTLINE_REVIEW_FILE],
      message: 'Agent 正在审核并修复目录',
      prompt: noTechnicalScoreMode
        ? createNoTechnicalScoreReviewPrompt({ targetLeafCount, actualLeafCount, originalOnly, inputFiles: [...files, ...reviewMaterials] })
        : createOutlineReviewPrompt({ targetLeafCount, actualLeafCount, allowRootChanges, inputFiles: [...files, ...reviewMaterials] }),
      files,
    };
  }

  // 除“仅原方案目录”模式外，统一准备招标原文结构，用于完整标/商务标格式提取以及独立技术标补充工程附表。
  let tenderStructure = null;
  if (formatExtraction || !originalOnly) {
    publish('正在读取招标原文结构', currentProgress);
    tenderStructure = await prepareTenderStructure({ workspaceStore, openXmlHelperService, signal: taskControl.signal });
  }
  const sectionHint = buildOutlineSectionHint(storedPlan);
  const baseInitialPrompt = formatExtraction
    ? createFormatOutlinePrompt({
        structure: tenderStructure,
        fallbackInstruction: taskInstruction,
        sectionHint,
        outputRequirements: createOutputFileRequirements('initial-outline'),
        outputFile: OUTLINE_OUTPUT_FILE,
      })
    : createInitialPrompt(taskInstruction, { noTechnicalScoreMode, tenderStructure, sectionHint });
  const initialRequiredInlineFiles = formatExtraction
    ? tenderStructure.files
    : originalOnly
      ? initialFiles
      : initialFiles.filter((file) => file.path !== '原方案.md' && !file.path.startsWith('参考知识库/'));
  const initialOptionalInlineFiles = formatExtraction
    ? initialFiles.filter((file) => !file.path.startsWith('参考知识库/'))
    : originalOnly
      ? []
      : [
          ...(tenderStructure ? tenderStructure.files : []),
          ...initialFiles.filter((file) => file.path === '原方案.md'),
        ];
  updateAgentState({ status: 'running', phase: 'initial-outline', agent_connection: 'running', session_file: '' });
  const initialResult = await agentService.runTask({
    task_id: task.task_id,
    title: '投标文件一级目录生成',
    summary_enabled: false,
    prompt: appendInlineInputFiles(
      baseInitialPrompt,
      initialRequiredInlineFiles,
      initialOptionalInlineFiles,
      INLINE_STRUCTURE_MAX_CHARS,
    ),
    output_file: OUTLINE_OUTPUT_FILE,
    prepare_output_files: [OUTLINE_OUTPUT_FILE],
    files: tenderStructure ? [...initialFiles, ...tenderStructure.files] : initialFiles,
    signal: taskControl.signal,
    persistent_task: {
      task_key: OUTLINE_AGENT_TASK_KEY,
      mode: 'create',
    },
    initial_stage: 'initial-outline',
    initial_stage_index: 0,
    json_validation_schemas: formatExtraction
      ? { ...jsonValidationSchemas, [OUTLINE_OUTPUT_FILE]: FORMAT_OUTLINE_JSON_SCHEMA }
      : tenderStructure
        ? { ...jsonValidationSchemas, [OUTLINE_OUTPUT_FILE]: STANDALONE_TECH_INITIAL_SCHEMA }
        : jsonValidationSchemas,
    max_retries: 1,
    buildRetryPrompt: createOutputRepairPrompt,
    validateOutput(candidate) {
      return formatExtraction
        ? validateFormatOutlineOutput(candidate.output_content, tenderStructure)
        : validateStandaloneTechInitialOutput(candidate.output_content, tenderStructure);
    },
    async continueTask(_candidate, meta) {
      await meta.writeFiles([{ path: OUTLINE_OUTPUT_FILE, content: JSON.stringify(meta.validation_result, null, 2) }]);
      return { complete: true };
    },
    onActivity: publishAgentActivity,
    onCheckpoint: syncAgentCheckpoint,
  });

  const generated = initialResult.validation_result;
  const rawItems = generated.outline || [];
  const selectedOutline = filterOutlineByMode(rawItems, outlineMode);
  if (!selectedOutline.length) {
    throw new Error('按当前生成范围过滤后没有可保留的目录项，请核对生成设置中的生成范围');
  }
  const appendixSpecs = tenderStructure
    ? extractAppendixSpecs(selectedOutline, tenderStructure, workspaceStore)
    : {};
  workspaceStore.writeAppendixSpecs(appendixSpecs);
  const formatSources = collectFormatSources(selectedOutline);
  templateItems = formatExtraction ? collectTemplateItems(selectedOutline) : [];
  confirmedOutline = stripOutlineFields(selectedOutline, SELECTION_ONLY_FIELDS);
  inPlaceBodyAnchorIds = collectInPlaceBodyAnchorIds(confirmedOutline);
  task = checkpointTask({
    progress: Math.max(currentProgress, 30),
    stats: {
      ...(task.stats || {}),
      format_sources: formatSources,
    },
  }).task;

  knownNodeIds = collectOutlineIds(confirmedOutline);
  const confirmedAiLeafIds = collectOutlineLeaves(confirmedOutline)
    .filter(({ item }) => item.content_mode === AI_CONTENT_MODE)
    .map(({ item }) => item.id);
  const requiresTechnicalDirectoryGeneration = confirmedAiLeafIds.length > 0;
  if (noTechnicalScoreMode) {
    anchorNodeIds = new Set(confirmedAiLeafIds);
    if (requiresTechnicalDirectoryGeneration) {
      const requestedLeafTarget = targetLeafCount;
      targetLeafCount = enforceMinimumLeafTarget(targetLeafCount, 0, confirmedAiLeafIds.length);
      if (requestedLeafTarget !== null && targetLeafCount !== requestedLeafTarget) {
        publish(`已按锁定技术章节结构将 AI 生成叶子目标从 ${requestedLeafTarget} 调整为 ${targetLeafCount}`, 35);
      }
    }
  }
  const extractTemplate = templateItems.length > 0;

  publish(
    extractTemplate && requiresTechnicalDirectoryGeneration
      ? '一级目录已提取，目录生成与投标模版提取并行开始'
      : extractTemplate
        ? '一级目录已提取，开始提取投标模版'
        : requiresTechnicalDirectoryGeneration && noTechnicalScoreMode
          ? '一级目录已提取，开始按无技术评分项模式生成目录'
          : standaloneTechnical
            ? '一级目录已提取，开始生成技术文件目录'
            : requiresTechnicalDirectoryGeneration
              ? '一级目录已提取，当前无可抽取的投标模版，开始生成完整目录'
              : '一级目录已提取，所选目录无需展开子目录',
    35,
  );

  try {
  const directoryStage = noTechnicalScoreMode ? 'children_generation' : 'score-planning';
  updateAgentState({ status: 'running', phase: requiresTechnicalDirectoryGeneration ? directoryStage : 'template-extraction', agent_connection: 'idle' });
  agentService.updatePersistentTask(OUTLINE_AGENT_TASK_KEY, {
    status: 'running',
    phase: requiresTechnicalDirectoryGeneration ? directoryStage : 'template-extraction',
    agent_connection: 'idle',
  });

  const parallelController = new AbortController();
  const parallelSignal = AbortSignal.any([taskControl.signal, parallelController.signal]);
  let firstParallelFailure = null;
  const observeParallelBranch = (label, promise) => promise.catch((error) => {
    if (!firstParallelFailure && !taskControl.signal.aborted) {
      firstParallelFailure = { label, error };
      const reason = new Error(`${label}失败，已取消同级任务`);
      reason.code = 'TASK_CANCELLED';
      parallelController.abort(reason);
    }
    throw error;
  });

  const templatePromise = extractTemplate
    ? runTemplateExtractionTask({
        agentService: ordinaryAgentService,
        aiService,
        workspaceStore,
        openXmlHelperService,
        taskId: templateTaskId,
        items: templateItems,
        signal: parallelSignal,
        onActivity: publishTemplateAgentActivity,
        onCheckpoint: syncTemplateAgentCheckpoint,
        onStep: publishTemplateStep,
      })
    : null;

  const confirmedOutlineFile = { path: OUTLINE_OUTPUT_FILE, content: JSON.stringify({ outline: confirmedOutline }, null, 2) };
  const techScoreFile = { path: '技术评分信息.md', content: storedPlan.techRequirements || '' };
  const directoryPromise = requiresTechnicalDirectoryGeneration ? agentService.runTask({
    task_id: task.task_id,
    title: '技术方案目录生成 V2',
    summary_enabled: false,
    prompt: noTechnicalScoreMode
      ? appendInlineInputFiles(
          createNoTechnicalScoreChildrenPrompt({ targetLeafCount, standaloneTechnical, originalOnly }),
          [confirmedOutlineFile],
          initialFiles.filter((file) => !file.path.startsWith('参考知识库/')),
          INLINE_STAGE_FILES_MAX_CHARS,
        )
      : appendInlineInputFiles(
          createScorePlanningPrompt({ standaloneTechnical }),
          [confirmedOutlineFile, techScoreFile],
          initialFiles.filter((file) => file.path === '项目概述.md' || file.path === '原方案.md'),
          INLINE_STAGE_FILES_MAX_CHARS,
        ),
    output_file: OUTLINE_OUTPUT_FILE,
    prepare_output_files: noTechnicalScoreMode ? [] : STAGE_OUTPUT_FILES['score-planning'],
    files: noTechnicalScoreMode
      ? [
          confirmedOutlineFile,
          ...initialFiles,
        ]
      : [
          confirmedOutlineFile,
          techScoreFile,
          ...knowledgeFiles,
        ],
    signal: parallelSignal,
    persistent_task: {
      task_key: OUTLINE_AGENT_TASK_KEY,
      mode: 'resume',
    },
    initial_stage: directoryStage,
    initial_stage_index: 2,
    json_validation_schemas: jsonValidationSchemas,
    max_retries: 1,
    buildRetryPrompt: createOutputRepairPrompt,
    validateOutput: validateStageOutputs,
    onActivity: publishAgentActivity,
    onCheckpoint: syncAgentCheckpoint,
    continueTask: async (candidate, meta) => {
      if (meta.workflow_stage === 'outline_review') {
        outlineReview = meta.validation_result[OUTLINE_REVIEW_FILE];
        finalOutline = meta.validation_result[OUTLINE_OUTPUT_FILE];
        knownNodeIds = collectOutlineIds(finalOutline.outline);
        if (!noTechnicalScoreMode) {
          scoreDirectoryPlan = synchronizeScoreDirectoryPlan(scoreDirectoryPlan, finalOutline.outline);
        }
        actualLeafCount = countAiLeaves(finalOutline.outline);
        await meta.writeFiles([
          { path: OUTLINE_OUTPUT_FILE, content: JSON.stringify(finalOutline, null, 2) },
          ...(!noTechnicalScoreMode ? [{ path: SCORE_DIRECTORY_PLAN_FILE, content: JSON.stringify(scoreDirectoryPlan, null, 2) }] : []),
        ]);
        if (targetLeafCount !== null) {
          if (actualLeafCount === targetLeafCount) {
            leafWarning = '';
          } else if (leafWarning) {
            leafWarning = `AI 生成小节目标为 ${targetLeafCount}，用户已确认最终保留当前 ${actualLeafCount} 个。`;
          }
        }
        const reviewMessage = outlineReview.status === 'passed'
          ? '目录审核通过'
          : outlineReview.status === 'simple_fix'
            ? '目录审核完成，Agent 已自动微调简单问题'
            : outlineReview.status === 'user_feedback'
              ? '目录审核完成，已按用户反馈修复'
              : '目录审核完成，用户选择保留当前目录';
        publish(reviewMessage, 95, {
          outline: {
            phase: 'reviewing',
            current_leaf_count: actualLeafCount,
            target_leaf_count: targetLeafCount,
            word_adjustment_attempts: wordAdjustmentAttempts,
          },
        });
        return { complete: true };
      }

      if (meta.workflow_stage === 'score-planning') {
        // 用户批准新增的一级目录在此获得正式 ID，后续分配、子目录和审核均使用同一份身份。
        confirmedOutline = meta.validation_result[OUTLINE_OUTPUT_FILE].outline;
        knownNodeIds = collectOutlineIds(confirmedOutline);
        technicalScoreGroups = meta.validation_result[TECHNICAL_SCORE_GROUPS_FILE];
        scoreDirectoryPlan = meta.validation_result[SCORE_DIRECTORY_PLAN_FILE];
        scoreDirectoryPlan = synchronizeScoreDirectoryPlan(scoreDirectoryPlan, confirmedOutline);
        await meta.writeFiles([
          { path: OUTLINE_OUTPUT_FILE, content: JSON.stringify({ outline: confirmedOutline }, null, 2) },
          { path: SCORE_DIRECTORY_PLAN_FILE, content: JSON.stringify(scoreDirectoryPlan, null, 2) },
        ]);
        technicalBranches = scoreDirectoryPlan.branches.map((branch) => ({
          node_id: branch.node_id,
          node_title: branch.node_title,
        }));
        anchorNodeIds = new Set(technicalBranches.map((branch) => branch.node_id));
        allowRootChanges = scoreDirectoryPlan.allow_root_changes === true;
        // 不作为挂载节点的 AI 叶子保持为单个正文小节，计入固定数量；无论独立成册还是完整标，每个技术分支至少保留 1 个正文小节。
        fixedAiLeafCount = collectOutlineLeaves(confirmedOutline)
          .filter(({ item }) => item.content_mode === AI_CONTENT_MODE && !anchorNodeIds.has(item.id)).length;
        const requestedLeafTarget = targetLeafCount;
        targetLeafCount = enforceMinimumLeafTarget(
          targetLeafCount,
          fixedAiLeafCount,
          technicalBranches.length,
        );
        if (requestedLeafTarget !== null && targetLeafCount !== requestedLeafTarget) {
          publish(`已按技术分支结构将 AI 生成叶子目标从 ${requestedLeafTarget} 调整为 ${targetLeafCount}`, 50);
        }
        allocatedAiLeafCount = targetLeafCount === null ? null : targetLeafCount - fixedAiLeafCount;
        if (allocatedAiLeafCount !== null && technicalBranches.length > 1) {
          publish('技术方案目录已确认，Agent 正在分配 AI 生成小节', 50);
          const leafContextFile = {
            path: LEAF_ALLOCATION_CONTEXT_FILE,
            content: JSON.stringify({
              mode: 'allocated',
              target_ai_leaf_count: targetLeafCount,
              fixed_ai_leaf_count: fixedAiLeafCount,
              allocatable_ai_leaf_count: allocatedAiLeafCount,
              technical_branches: technicalBranches,
            }, null, 2),
          };
          return {
            stage: 'leaf_allocation',
            prepare_output_files: [LEAF_ALLOCATION_FILE],
            message: 'Agent 正在分配 AI 生成小节',
            prompt: appendInlineInputFiles(
              createLeafAllocationPrompt(),
              [
                { path: OUTLINE_OUTPUT_FILE, content: JSON.stringify({ outline: confirmedOutline }, null, 2) },
                { path: TECHNICAL_SCORE_GROUPS_FILE, content: JSON.stringify(technicalScoreGroups, null, 2) },
                { path: SCORE_DIRECTORY_PLAN_FILE, content: JSON.stringify(scoreDirectoryPlan, null, 2) },
                leafContextFile,
              ],
              [],
              INLINE_STAGE_FILES_MAX_CHARS,
            ),
            files: [leafContextFile],
          };
        }
        const allocations = allocatedAiLeafCount === null
          ? technicalBranches.map((branch) => ({ node_id: branch.node_id }))
          : [{ node_id: technicalBranches[0].node_id, leaf_count: allocatedAiLeafCount }];
        return continueWithChildrenGeneration(allocations);
      }

      if (meta.workflow_stage === 'leaf_allocation') {
        const allocationPayload = meta.validation_result[LEAF_ALLOCATION_FILE];
        return continueWithChildrenGeneration(allocationPayload.allocations);
      }

      finalOutline = meta.validation_result[OUTLINE_OUTPUT_FILE];
      knownNodeIds = collectOutlineIds(finalOutline.outline);
      if (!noTechnicalScoreMode) {
        scoreDirectoryPlan = synchronizeScoreDirectoryPlan(scoreDirectoryPlan, finalOutline.outline);
      }
      actualLeafCount = countAiLeaves(finalOutline.outline);
      const latestLeafAnswer = meta.workflow_stage === 'leaf_adjustment'
        ? [...meta.user_question_answers].reverse().find((item) => item.workflow_stage === 'leaf_adjustment')
        : null;
      if (latestLeafAnswer && latestLeafAnswer.selected_option !== '接受当前结果') {
        wordAdjustmentAttempts += 1;
      }
      if (targetLeafCount === null || actualLeafCount === targetLeafCount) return continueWithOutlineReview(meta);

      if (latestLeafAnswer?.selected_option === '接受当前结果') {
        leafWarning = `AI 生成小节目标为 ${targetLeafCount}，用户已接受当前 ${actualLeafCount} 个。`;
        return continueWithOutlineReview(meta);
      }

      publish('AI 生成小节数量存在差异，等待用户决定', 75, {
        outline: {
          phase: 'word-adjusting',
          current_leaf_count: actualLeafCount,
          target_leaf_count: targetLeafCount,
          word_adjustment_attempts: wordAdjustmentAttempts,
        },
      });
      const adjustmentFiles = [
        { path: OUTLINE_OUTPUT_FILE, content: JSON.stringify(finalOutline, null, 2) },
        ...(!noTechnicalScoreMode ? [{ path: SCORE_DIRECTORY_PLAN_FILE, content: JSON.stringify(scoreDirectoryPlan, null, 2) }] : []),
      ];
      return {
        stage: 'leaf_adjustment',
        message: 'Agent 正在询问如何处理小节数量差异',
        prompt: appendInlineInputFiles(
          createLeafAdjustmentPrompt(targetLeafCount, actualLeafCount, { noTechnicalScoreMode, originalOnly }),
          adjustmentFiles,
          [],
          INLINE_STAGE_FILES_MAX_CHARS,
        ),
        files: adjustmentFiles,
      };
    },
  }) : Promise.resolve({ output_content: JSON.stringify({ outline: confirmedOutline }) });

  let templateReturned = !extractTemplate;
  const observedDirectoryPromise = observeParallelBranch('目录生成', directoryPromise).finally(() => {
    directoryBranchReturned = true;
    if (requiresTechnicalDirectoryGeneration && extractTemplate && !templateReturned) {
      publish(`目录生成完成，投标模版提取进行中${describeTemplateStep()}`, templateStepProgress());
    }
  });

  let agentResult;
  let templateResult = null;
  if (extractTemplate) {
    // 目录生成失败时取消模版提取、整体失败；模版提取自身失败不取消目录：清空模版，目录照常保存，
    // 用户点击“下一步”时由模版核对重新提取。任务取消或因目录失败被中止时仍按失败处理。
    const failTemplate = (message, error = null) => {
      try { workspaceStore.clearBidTemplate(); } catch {}
      return { status: 'error', field_count: 0, error: message, diagnosed: Boolean(error?.diagnosed) };
    };
    const observedTemplatePromise = templatePromise.then(
      (result) => (result.status !== 'skipped' && !workspaceStore.hasBidTemplate()
        ? failTemplate('投标模版提取任务已返回，但模版和字段清单不完整')
        : result),
      (error) => {
        if (taskControl.signal.aborted || parallelController.signal.aborted) throw error;
        return failTemplate(error?.message || String(error), error);
      },
    ).then((result) => {
      templateReturned = true;
      if (result.status === 'error') {
        publish(
          result.diagnosed
            ? `投标模版提取未能完成：${result.error}`
            : `投标模版提取失败：${result.error}。目录生成不受影响`,
          currentProgress,
        );
      }
      if (!directoryBranchReturned) {
        publish(result.status === 'error' ? '正在等待目录生成任务' : '投标模版提取任务已返回，正在等待目录生成任务', Math.max(currentProgress, 60));
      }
      return result;
    }, (error) => {
      templateReturned = true;
      throw error;
    });
    const [directorySettled, templateSettled] = await Promise.allSettled([
      observedDirectoryPromise,
      observedTemplatePromise,
    ]);
    if (directorySettled.status === 'rejected' || templateSettled.status === 'rejected') {
      try { workspaceStore.clearBidTemplate(); } catch {}
      if (firstParallelFailure) {
        const failure = new Error(`${firstParallelFailure.label}失败：${firstParallelFailure.error?.message || String(firstParallelFailure.error)}`);
        if (firstParallelFailure.error?.code) failure.code = firstParallelFailure.error.code;
        throw failure;
      }
      const directoryError = directorySettled.status === 'rejected' ? directorySettled.reason : null;
      const templateError = templateSettled.status === 'rejected' ? templateSettled.reason : null;
      const messages = [
        directoryError ? `目录生成失败：${directoryError?.message || String(directoryError)}` : '',
        templateError ? `投标模版提取失败：${templateError?.message || String(templateError)}` : '',
      ].filter(Boolean);
      throw new Error(messages.join('；') || '目录生成未完成');
    }

    agentResult = directorySettled.value;
    templateResult = templateSettled.value;
    publish(
      templateResult.status === 'error'
        ? requiresTechnicalDirectoryGeneration
          ? '目录生成完成，投标模版提取未能完成'
          : '所选一级目录已整理完成，投标模版提取未能完成'
        : templateResult.status === 'skipped'
        ? requiresTechnicalDirectoryGeneration
          ? '目录生成完成，当前无招标 Word 原件，已跳过投标模版提取'
          : '所选一级目录已整理完成，当前无招标 Word 原件，已跳过投标模版提取'
        : requiresTechnicalDirectoryGeneration
          ? `目录生成与投标模版提取均已完成，共标记 ${templateResult.field_count || 0} 个字段`
          : `投标模版提取完成，共标记 ${templateResult.field_count || 0} 个字段`,
      98,
    );
  } else {
    agentResult = await observedDirectoryPromise;
    publish(requiresTechnicalDirectoryGeneration ? '目录生成完成' : '所选一级目录已整理完成', 98);
  }

  if (!finalOutline) {
    const candidateOutline = readJson(agentResult.output_content, OUTLINE_OUTPUT_FILE);
    finalOutline = buildFinalOutline(candidateOutline, knownNodeIds);
    knownNodeIds = collectOutlineIds(finalOutline.outline);
    if (!noTechnicalScoreMode) {
      scoreDirectoryPlan = synchronizeScoreDirectoryPlan(scoreDirectoryPlan, finalOutline.outline);
    }
    actualLeafCount = countAiLeaves(finalOutline.outline);
  }
  if (inPlaceBodyAnchorIds.size && finalOutline?.outline?.length) {
    finalOutline = {
      ...finalOutline,
      outline: flattenInPlaceBodyAnchors(finalOutline.outline, inPlaceBodyAnchorIds),
    };
    knownNodeIds = collectOutlineIds(finalOutline.outline);
    actualLeafCount = countAiLeaves(finalOutline.outline);
    const persistentWorkspaceDir = agentService.loadPersistentTask(OUTLINE_AGENT_TASK_KEY)?.paths?.workspaceDir;
    if (persistentWorkspaceDir && fs.existsSync(persistentWorkspaceDir)) {
      fs.writeFileSync(path.join(persistentWorkspaceDir, OUTLINE_OUTPUT_FILE), JSON.stringify(finalOutline, null, 2), 'utf8');
    }
  }
  const completionLog = !extractTemplate
    ? !requiresTechnicalDirectoryGeneration
      ? '所选一级目录整理完成'
      : standaloneTechnical
      ? '目录生成与审核完成'
      : '目录生成与审核完成，当前无可抽取的投标模版'
    : templateResult.status === 'error'
      ? `${requiresTechnicalDirectoryGeneration ? '目录生成与审核完成' : '所选一级目录整理完成'}；投标模版提取未能完成：${templateResult.error}`
    : templateResult.status === 'skipped'
      ? requiresTechnicalDirectoryGeneration
        ? '目录生成与审核完成，当前无招标 Word 原件'
        : '所选一级目录整理完成，当前无招标 Word 原件'
      : requiresTechnicalDirectoryGeneration
        ? `目录生成、审核与投标模版提取完成，共标记 ${templateResult.field_count || 0} 个字段`
        : `所选一级目录整理与投标模版提取完成，共标记 ${templateResult.field_count || 0} 个字段`;
  const finalLogs = [
    ...logs,
    completionLog,
    ...(leafWarning ? [leafWarning] : []),
  ];
  const finalTaskPatch = {
    status: 'success',
    progress: 100,
    error: undefined,
    logs: finalLogs,
    stats: {
      ...(task.stats || {}),
      outline: {
        phase: 'done',
        current_leaf_count: actualLeafCount,
        target_leaf_count: targetLeafCount,
        leaf_counts_by_mode: countLeavesByMode(finalOutline.outline),
        word_adjustment_attempts: wordAdjustmentAttempts,
        ...(leafWarning ? { word_adjustment_warning: leafWarning, word_adjustment_warning_kind: 'leaf-count' } : {}),
      },
      ...(extractTemplate ? {
        template_agent: {
          ...(task.stats?.template_agent || {}),
          task_key: TEMPLATE_EXTRACTION_AGENT_TASK_KEY,
          run_id: templateTaskId,
          status: templateResult.status,
          phase: templateResult.status === 'skipped' ? 'skipped' : templateResult.status === 'error' ? 'failed' : 'completed',
          agent_connection: 'idle',
          field_count: templateResult.field_count || 0,
          ...(templateResult.status === 'error' ? { error: templateResult.error, diagnosed: Boolean(templateResult.diagnosed) } : {}),
          ...(templateResult.session_id ? { session_id: templateResult.session_id } : {}),
        },
      } : { template_agent: undefined }),
    },
  };
  const finalCheckpoint = checkpointTask(finalTaskPatch, {
    bidTemplateExists: extractTemplate && workspaceStore.hasBidTemplate(),
    outlineData: { ...finalOutline, project_overview: storedPlan.projectOverview || '' },
    outlineWordControlSnapshot: wordControlOptions,
    contentGenerationTask: undefined,
    contentGenerationSections: {},
    contentGenerationPlans: {},
    contentGenerationRuntime: undefined,
  });
  task = finalCheckpoint.task;
  agentService.updatePersistentTask(OUTLINE_AGENT_TASK_KEY, {
    status: 'success',
    phase: 'completed',
    agent_connection: 'idle',
    error: null,
    completed_at: new Date().toISOString(),
  });
  } catch (error) {
    const message = error?.message || String(error);
    const status = taskControl.signal.aborted || error?.code === 'AGENT_DISCONNECTED'
      ? 'interrupted'
      : 'error';
    try {
      updateAgentState({
        status,
        agent_connection: 'idle',
        error: message,
      });
    } catch {}
    try {
      agentService.updatePersistentTask(OUTLINE_AGENT_TASK_KEY, {
        status,
        agent_connection: 'idle',
        error: message,
      });
    } catch {}
    try { workspaceStore.clearBidTemplate(); } catch {}
    throw error;
  }
}

module.exports = {
  isMissingTechnicalScoreItems,
  runOutlineGenerationTaskV2,
  OUTLINE_OUTPUT_FILE,
  OUTLINE_JSON_SCHEMA,
  OUTLINE_ADJUSTMENT_JSON_SCHEMA,
  buildFinalOutline,
  validateOutlineOutput,
  validateScorePlanningOutline,
  readJson,
  formatProgressTitle,
  createInitialPrompt,
  createNoTechnicalScoreChildrenPrompt,
  createNoTechnicalScoreReviewPrompt,
  createScorePlanningPrompt,
  createChildrenPrompt,
  createLeafAdjustmentPrompt,
  createOutputFileRequirements,
  createOutputRepairPrompt,
  appendInlineInputFiles,
  deriveTargetLeafCount,
  enforceMinimumLeafTarget,
};
