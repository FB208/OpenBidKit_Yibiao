const {
  ADAPTIVE_BUSINESS_CONTENT_MODES,
  collectActiveBidTemplateChapterIds,
  isEffectiveHtmlBodyLeaf,
  isHtmlBodyMode,
  numberOutline,
  ruleBasisFields,
} = require('./technicalPlanOutline.cjs');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getBidAnalysisTasks } = require('./bidAnalysisTask.cjs');
const {
  getAgentRuntimeDir,
  getTechnicalPlanDir,
  getTechnicalPlanContentBodyDir,
  getTechnicalPlanBidTemplatePath,
  getTechnicalPlanBidTemplateSourcePath,
  getTechnicalPlanBidTemplateFieldsPath,
  getTechnicalPlanBidTemplateBlankPath,
  getTechnicalPlanOriginalPlanMarkdownPath,
  getTechnicalPlanTenderMarkdownPath,
  getTechnicalPlanTenderOriginalsDir,
  getGeneratedImagesDir,
  getImportedImagesDir,
  getWorkspaceTrashDir,
} = require('../utils/paths.cjs');
const { deleteImportedImageBatches } = require('../utils/importedImages.cjs');
const { compactLogError, createDeveloperLogger } = require('../utils/developerLog.cjs');
const { forceRemoveSync, isFileLockError } = require('../utils/forceRemove.cjs');
const { copyFileToWorkspaceSync } = require('../utils/workspaceFile.cjs');
const {
  OUTLINE_AGENT_TASK_KEY,
  TEMPLATE_EXTRACTION_AGENT_TASK_KEY,
} = require('./outlineGenerationAgentV2Config.cjs');
const { GLOBAL_FACTS_AGENT_TASK_KEY } = require('./globalFactsAgentV2Config.cjs');
const { CONTENT_TASK_KEY_PREFIX, isContentTaskKey } = require('./contentTools/agentSessionRuntimeTool.cjs');
// 与 openxmlBusinessTemplateTool.cjs 的 RULE_PAGE_TABLES_VERSION 一致；此处不引用任务模块，避免 Store 加载 Agent 依赖。
const RULE_PAGE_TABLES_VERSION = 3;
const { BID_DOCUMENT_ADJUSTMENT_KEY } = require('./bidDocumentAdjustmentContext.cjs');
const { originalImageReferences } = require('./contentTools/originalRangeRestorerTool.cjs');
const { DEFAULT_EXPORT_TEMPLATE_ID: defaultExportTemplateId } = require('./systemExportTemplates.cjs');

const tenderMarkdownRelativePath = path.join('technical-plan', 'tender.md').replace(/\\/g, '/');
const tenderOriginalMarkdownRelativePath = path.join('technical-plan', 'tender-original.md').replace(/\\/g, '/');
const tenderSourceFilesDirRelativePath = path.join('technical-plan', 'tender-files').replace(/\\/g, '/');
const tenderOriginalsDirRelativePath = path.join('technical-plan', 'tender-originals').replace(/\\/g, '/');
const bidTemplateRelativePath = path.join('technical-plan', 'bid-template.docx').replace(/\\/g, '/');
const bidTemplateSourceRelativePath = path.join('technical-plan', 'bid-template-source.docx').replace(/\\/g, '/');
const bidTemplateScanRelativePath = path.join('technical-plan', 'bid-template-scan.json').replace(/\\/g, '/');
const bidTemplateTextRelativePath = path.join('technical-plan', 'bid-template-text.txt').replace(/\\/g, '/');
const bidTemplateFieldsRelativePath = path.join('technical-plan', 'bid-template-fields.json').replace(/\\/g, '/');
const bidTemplateBlankRelativePath = path.join('technical-plan', 'bid-template-blank.docx').replace(/\\/g, '/');
// 提取底稿末尾追加商务生成模板后的底稿，只在商务填写生成了模板时存在。
const bidTemplateBaseRelativePath = path.join('technical-plan', 'bid-template-base.docx').replace(/\\/g, '/');
// 字段清单中由商务模版填写写入的键，前五者互斥（blank 表示逐行清单表未使用的单元格留空），link 为填写 Agent 声明的联动，fact_ref 为动态事实变量绑定；失效时一并清除。
const BID_TEMPLATE_FILL_KEYS = ['value', 'selected', 'image_id', 'unresolved_reason', 'blank', 'link', 'fact_ref'];
const originalPlanMarkdownRelativePath = path.join('technical-plan', 'original-plan.md').replace(/\\/g, '/');
const pricedBoqMarkdownRelativePath = path.join('technical-plan', 'priced-boq.md').replace(/\\/g, '/');
const pricedBoqPdfRelativePath = path.join('technical-plan', 'priced-boq-source.pdf').replace(/\\/g, '/');
const pricedBoqDocxRelativePath = path.join('technical-plan', 'priced-boq-source.docx').replace(/\\/g, '/');
const originalOutlineRuntimeFileName = 'original-outline-runtime.json';
const appendixSpecsFileName = 'appendix-specs.json';
const defaultOutlineWordControlOptions = Object.freeze({
  enabled: false,
  minimumWords: 0,
  maximumWords: 0,
  sectionWords: 0,
});
const defaultContentGenerationOptions = Object.freeze({
  imageQuantity: 30,
  useAiImages: true,
  useHtmlImages: true,
  codingImageOptimization: false,
  wordCountRepair: false,
  layoutCheck: false,
  useSingleImageLayout: true,
  useImageTextLayout: true,
  useThreeImagesLayout: true,
  useFourImagesLayout: true,
  tableRequirement: 'heavy',
});

const initialState = {
  step: 'document-analysis',
  tenderFile: null,
  tenderFiles: [],
  originalPlanFile: null,
  pricedBoqFile: null,
  darkBidMode: null,
  darkBidSourceHash: null,
  projectOverview: '',
  techRequirements: '',
  bidAnalysisMode: 'key',
  bidAnalysisSelectedTaskIds: [],
  bidAnalysisTasks: {},
  bidAnalysisProgress: 0,
  bidSectionMode: 'single',
  bidSectionAutoEnabled: false,
  bidSectionAutoMode: null,
  bidSections: [],
  bidSectionExtractionStatus: 'idle',
  bidSectionExtractionError: undefined,
  outlineMode: 'standalone-technical',
  outlineExpansionMode: 'ai-complement',
  outlineWordControlOptions: { ...defaultOutlineWordControlOptions },
  outlineWordControlSnapshot: undefined,
  referenceKnowledgeDocumentIds: [],
  bidSectionExtractionTask: undefined,
  bidAnalysisTask: undefined,
  outlineGenerationTask: undefined,
  globalFactsMode: 'fabricate',
  globalFactsTask: undefined,
  globalFacts: [],
  contentGenerationTask: undefined,
  bidDocumentAdjustmentTask: undefined,
  documentAdjustmentEnabled: false,
  exportTemplateId: defaultExportTemplateId,
  exportTemplateScope: 'ai-only',
  unifyHeadingNumbering: true,
  contentGenerationOptions: { ...defaultContentGenerationOptions },
  contentGenerationSections: {},
  contentGenerationPlans: {},
  contentGenerationRuntime: undefined,
  bidTemplateExists: false,
  outlineData: null,
};

const taskFieldTypes = {
  bidDocumentAdjustmentTask: 'bid-document-adjustment',
  bidSectionExtractionTask: 'bid-section-extraction',
  bidAnalysisTask: 'bid-analysis',
  outlineGenerationTask: 'outline-generation',
  outlineAdjustmentTask: 'outline-adjustment',
  outlineNodeClassificationTask: 'outline-node-classification',
  bidTemplateExtractionTask: 'bid-template-extraction',
  rulePageCompileTask: 'rule-page-compile',
  globalFactsTask: 'global-facts-generation',
  globalFactsAdjustmentTask: 'global-facts-adjustment',
  contentGenerationTask: 'content-generation',
};

const taskTypeFields = Object.fromEntries(Object.entries(taskFieldTypes).map(([field, type]) => [type, field]));
function appendImportFailureParts(messageParts, errors) {
  const failed = Array.isArray(errors)
    ? errors.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  if (!failed.length) return;
  messageParts.push(`失败 ${failed.length} 份`);
  messageParts.push(failed.join('；'));
}

function now() {
  return new Date().toISOString();
}

function hasOwn(value, field) {
  return Object.prototype.hasOwnProperty.call(value || {}, field);
}

function safeJsonParse(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function jsonOrNull(value) {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

function stableHash(content) {
  return crypto.createHash('sha256').update(String(content || ''), 'utf8').digest('hex');
}

function safeFileNamePart(value) {
  return String(value || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'file';
}

/** 生成符合当前文件系统大小写规则的路径比较键。 */
function filePathKey(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function createTenderSourceId(fileName, markdown, index) {
  const hash = stableHash(`${fileName}\n${markdown}`).slice(0, 12);
  return `tender-${String(index + 1).padStart(2, '0')}-${hash}`;
}

function combineTenderMarkdown(markdowns) {
  return (Array.isArray(markdowns) ? markdowns : [])
    .map((markdown) => String(markdown || '').trim())
    .filter(Boolean)
    .join('\n\n');
}

function toDbBool(value) {
  return value ? 1 : 0;
}

function fromDbBool(value) {
  return Number(value) === 1;
}

function normalizeStatus(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function normalizeNonNegativeInteger(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

// 统一目录生成当前设置和目录快照的字段语义。
function normalizeOutlineWordControlOptions(value) {
  const sectionWords = normalizeNonNegativeInteger(value?.sectionWords);
  return {
    minimumWords: normalizeNonNegativeInteger(value?.minimumWords),
    maximumWords: normalizeNonNegativeInteger(value?.maximumWords),
    sectionWords,
  };
}

function isValidStep(value) {
  return ['document-analysis', 'generation-settings', 'bid-analysis', 'outline-generation', 'global-facts', 'content-edit', 'expand'].includes(value);
}

function normalizeGlobalFactId(value, index) {
  const id = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return id || `fact_${String(index + 1).padStart(3, '0')}`;
}

function isValidBidMode(value) {
  return value === 'key' || value === 'full' || value === 'custom';
}

function normalizeBidSectionMode(value) {
  return value === 'multiple' ? 'multiple' : 'single';
}

function normalizeBidSectionExtractionStatus(value) {
  return normalizeStatus(value, ['idle', 'running', 'success', 'error'], 'idle');
}

// 规范化暗标识别结论枚举值。
function normalizeDarkBidMode(value) {
  return value === 'dark' || value === 'bright' ? value : null;
}

function normalizeBidSectionRanges(value) {
  return (Array.isArray(value) ? value : [])
    .map((range) => ({
      startLine: Math.max(1, Math.floor(Number(range?.startLine || range?.start_line || 0))),
      endLine: Math.max(1, Math.floor(Number(range?.endLine || range?.end_line || 0))),
      reason: range?.reason ? String(range.reason) : undefined,
    }))
    .filter((range) => range.startLine > 0 && range.endLine >= range.startLine);
}

function normalizeBidSections(value) {
  return (Array.isArray(value) ? value : [])
    .map((section, index) => {
      const normalizedIndex = Number(section?.index || index + 1);
      const title = String(section?.title || '').trim();
      return {
        id: String(section?.id || `section-${normalizedIndex || index + 1}`).trim(),
        index: Number.isFinite(normalizedIndex) && normalizedIndex > 0 ? normalizedIndex : index + 1,
        unit: String(section?.unit || '标段').trim() || '标段',
        title,
        headLine: String(section?.headLine || section?.head_line || ''),
        description: String(section?.description || ''),
        includeRanges: normalizeBidSectionRanges(section?.includeRanges || section?.include_ranges),
        evidence: (Array.isArray(section?.evidence) ? section.evidence : [])
          .map((item) => String(item || '').trim())
          .filter(Boolean),
      };
    })
    .filter((section) => section.id && section.title);
}

function expandLineRanges(ranges, totalLines) {
  const lines = new Set();
  for (const range of normalizeBidSectionRanges(ranges)) {
    const start = Math.max(1, Math.min(totalLines, range.startLine));
    const end = Math.max(start, Math.min(totalLines, range.endLine));
    for (let line = start; line <= end; line += 1) {
      lines.add(line);
    }
  }
  return lines;
}

function buildSelectedSectionMarkdown(markdown, sections, selectedSectionId) {
  const sourceLines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const totalLines = sourceLines.length;
  const selected = sections.find((section) => section.id === selectedSectionId);
  if (!selected) {
    throw new Error('未找到选择的投标范围');
  }
  if (!normalizeBidSectionRanges(selected.includeRanges).length) {
    throw new Error('当前标段缺少有效范围，请重新识别');
  }

  const selectedLines = expandLineRanges(selected.includeRanges, totalLines);
  const otherLines = new Set();
  for (const section of sections) {
    if (section.id === selected.id) continue;
    for (const line of expandLineRanges(section.includeRanges, totalLines)) {
      otherLines.add(line);
    }
  }

  const filtered = sourceLines.filter((_, index) => {
    const lineNumber = index + 1;
    return !otherLines.has(lineNumber) || selectedLines.has(lineNumber);
  }).join('\n').trim();

  if (!filtered) {
    throw new Error('生成投标范围工作副本失败，请重新提取标段');
  }
  return filtered;
}

function getAllBidAnalysisTasks() {
  return getBidAnalysisTasks('full');
}

// 必选项随生成类型变化：完整投标文件两种评分要求都必选，独立成册只必选对应的一种。
function getRequiredBidAnalysisTaskIds(outlineMode) {
  return getBidAnalysisTasks('key', outlineMode).map((task) => task.id);
}

function normalizeBidAnalysisTaskIds(taskIds) {
  const requestedIds = new Set((Array.isArray(taskIds) ? taskIds : [])
    .map((taskId) => String(taskId || '').trim())
    .filter(Boolean));
  return getAllBidAnalysisTasks()
    .filter((task) => requestedIds.has(task.id))
    .map((task) => task.id);
}

function normalizeBidAnalysisConfig(mode, selectedTaskIds, outlineMode) {
  const allTaskIds = getAllBidAnalysisTasks().map((task) => task.id);
  const requiredTaskIds = getRequiredBidAnalysisTaskIds(outlineMode);
  const requiredSet = new Set(requiredTaskIds);
  const selectedSet = new Set([...requiredTaskIds, ...normalizeBidAnalysisTaskIds(selectedTaskIds)]);
  const selectedIds = allTaskIds.filter((taskId) => selectedSet.has(taskId));
  const hasOptional = selectedIds.some((taskId) => !requiredSet.has(taskId));
  const hasAll = selectedIds.length === allTaskIds.length;

  if (mode === 'full' || hasAll) {
    return { mode: 'full', selectedTaskIds: allTaskIds };
  }
  if (mode === 'custom' || hasOptional) {
    return { mode: 'custom', selectedTaskIds: selectedIds };
  }
  return { mode: 'key', selectedTaskIds: requiredTaskIds };
}

function getBidAnalysisTaskIdsForConfig(mode, selectedTaskIds, outlineMode) {
  return normalizeBidAnalysisConfig(mode, selectedTaskIds, outlineMode).selectedTaskIds;
}

function isValidOutlineExpansionMode(value) {
  return value === 'original-only' || value === 'ai-complement';
}

function isValidGlobalFactsMode(value) {
  return value === 'fabricate' || value === 'omit' || value === 'placeholder';
}

function normalizeGlobalFactsMode(value) {
  return isValidGlobalFactsMode(value) ? value : 'fabricate';
}

function normalizeGenerationDocumentIds(values) {
  return [...new Set((Array.isArray(values) ? values : []).map((value) => String(value || '').trim()).filter(Boolean))];
}

function normalizeContentGenerationOptions(options) {
  const source = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  return {
    imageQuantity: source.imageQuantity ?? defaultContentGenerationOptions.imageQuantity,
    useAiImages: hasOwn(source, 'useAiImages') ? Boolean(source.useAiImages) : defaultContentGenerationOptions.useAiImages,
    useHtmlImages: hasOwn(source, 'useHtmlImages') ? Boolean(source.useHtmlImages) : defaultContentGenerationOptions.useHtmlImages,
    codingImageOptimization: Boolean(source.codingImageOptimization),
    wordCountRepair: Boolean(source.wordCountRepair),
    layoutCheck: Boolean(source.layoutCheck),
    useSingleImageLayout: hasOwn(source, 'useSingleImageLayout') ? Boolean(source.useSingleImageLayout) : defaultContentGenerationOptions.useSingleImageLayout,
    useImageTextLayout: hasOwn(source, 'useImageTextLayout') ? Boolean(source.useImageTextLayout) : defaultContentGenerationOptions.useImageTextLayout,
    useThreeImagesLayout: hasOwn(source, 'useThreeImagesLayout') ? Boolean(source.useThreeImagesLayout) : defaultContentGenerationOptions.useThreeImagesLayout,
    useFourImagesLayout: hasOwn(source, 'useFourImagesLayout') ? Boolean(source.useFourImagesLayout) : defaultContentGenerationOptions.useFourImagesLayout,
    tableRequirement: ['none', 'light', 'moderate', 'heavy'].includes(source.tableRequirement) ? source.tableRequirement : defaultContentGenerationOptions.tableRequirement,
  };
}

// 仅初始化或重置项目时传入用户的默认模板，不改动已保存的选择。
function createDefaultGenerationConfig(exportTemplateId = defaultExportTemplateId) {
  const outlineMode = 'standalone-technical';
  const bidAnalysis = normalizeBidAnalysisConfig('key', [], outlineMode);
  return {
    bidAnalysisMode: bidAnalysis.mode,
    bidAnalysisSelectedTaskIds: bidAnalysis.selectedTaskIds,
    bidSectionMode: 'single',
    bidSectionAutoEnabled: false,
    outlineMode,
    outlineExpansionMode: 'ai-complement',
    outlineWordControlOptions: { ...defaultOutlineWordControlOptions },
    referenceKnowledgeDocumentIds: [],
    globalFactsMode: 'fabricate',
    exportTemplateId,
    exportTemplateScope: 'ai-only',
    unifyHeadingNumbering: true,
    contentGenerationOptions: { ...defaultContentGenerationOptions },
  };
}

function normalizeGenerationConfig(config) {
  const source = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const defaults = createDefaultGenerationConfig();
  const outlineMode = ['response-file', 'standalone-technical', 'standalone-business'].includes(source.outlineMode)
    ? source.outlineMode
    : defaults.outlineMode;
  const bidAnalysis = normalizeBidAnalysisConfig(source.bidAnalysisMode, source.bidAnalysisSelectedTaskIds, outlineMode);
  return {
    bidAnalysisMode: bidAnalysis.mode,
    bidAnalysisSelectedTaskIds: bidAnalysis.selectedTaskIds,
    bidSectionMode: normalizeBidSectionMode(source.bidSectionMode),
    bidSectionAutoEnabled: source.bidSectionAutoEnabled === true,
    outlineMode,
    outlineExpansionMode: isValidOutlineExpansionMode(source.outlineExpansionMode) ? source.outlineExpansionMode : defaults.outlineExpansionMode,
    outlineWordControlOptions: normalizeOutlineWordControlOptions(source.outlineWordControlOptions),
    referenceKnowledgeDocumentIds: normalizeGenerationDocumentIds(source.referenceKnowledgeDocumentIds),
    globalFactsMode: normalizeGlobalFactsMode(source.globalFactsMode),
    exportTemplateId: String(source.exportTemplateId || '').trim(),
    exportTemplateScope: source.exportTemplateScope ?? defaults.exportTemplateScope,
    unifyHeadingNumbering: source.unifyHeadingNumbering ?? defaults.unifyHeadingNumbering,
    contentGenerationOptions: normalizeContentGenerationOptions(source.contentGenerationOptions),
  };
}

function collectLeafItems(items) {
  return (items || []).flatMap((item) => item?.children?.length ? collectLeafItems(item.children) : [item]);
}

function flattenOutlineItems(items, parentNodeId = null, level = 1, rows = []) {
  (items || []).forEach((item, index) => {
    const nodeId = String(item?.id || '').trim();
    if (!nodeId) return;
    rows.push({
      node_id: nodeId,
      parent_node_id: parentNodeId,
      sort_order: index,
      level,
      title: String(item?.title || '未命名章节').trim() || '未命名章节',
      description: String(item?.description || '').trim(),
      content_mode: item?.children?.length ? null : String(item?.content_mode || '').trim() || null,
      content_mode_note: null,
      rule_basis: item?.children?.length ? null : ruleBasisFields(item).rule_basis || null,
      source_requirement_id: item?.source_requirement_id ? String(item.source_requirement_id) : null,
      source_requirement_title: item?.source_requirement_title ? String(item.source_requirement_title) : null,
      knowledge_item_ids_json: Array.isArray(item?.knowledge_item_ids) && item.knowledge_item_ids.length ? JSON.stringify(item.knowledge_item_ids) : null,
      content: String(item?.content || ''),
    });
    if (item?.children?.length) {
      flattenOutlineItems(item.children, nodeId, level + 1, rows);
    }
  });
  return rows;
}

function clearOutlineItemContent(items) {
  return (items || []).map((item) => ({
    ...item,
    content: '',
    children: item?.children?.length ? clearOutlineItemContent(item.children) : item.children,
  }));
}

function clearOutlineDataContent(outlineData) {
  if (!outlineData?.outline?.length) return outlineData;
  return { ...outlineData, outline: clearOutlineItemContent(outlineData.outline) };
}

const outlineSaveReasons = new Set(['sort', 'edit', 'delete', 'add-root', 'add-child', 'replace']);

function normalizeOutlineSaveReason(value) {
  return outlineSaveReasons.has(value) ? value : 'replace';
}

function normalizeStringSet(value) {
  return new Set((Array.isArray(value) ? value : [])
    .map((item) => String(item || '').trim())
    .filter(Boolean));
}

function mapOutlineItems(items, mapper) {
  return (items || []).map((item) => {
    const nextItem = mapper(item);
    if (item?.children?.length) {
      nextItem.children = mapOutlineItems(item.children, mapper);
    }
    return nextItem;
  });
}

function createTechnicalPlanStore({ app, db, fileService, agentService, taskLogStore, configStore }) {
  // 项目失效时同时清理独立调整会话、失败现场和启用标记，目录和正文恢复手动调整。
  function clearDocumentAdjustment() {
    agentService.deletePersistentTask(BID_DOCUMENT_ADJUSTMENT_KEY);
    db.prepare("DELETE FROM technical_plan_tasks WHERE type = 'bid-document-adjustment'").run();
    updateMeta({ document_adjustment_enabled_at: null });
    fs.rmSync(path.join(getTechnicalPlanDir(app), 'export-failures'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  // 用户确认后启用：此后正文会话不再续接，目录和正文只通过投标文件 AI 调整修改。
  function enableDocumentAdjustment() {
    updateMeta({ document_adjustment_enabled_at: now() });
    notifyAgentWorkspaceChange();
  }
  function isDocumentAdjustmentEnabled() {
    return Boolean(ensureMetaRow().document_adjustment_enabled_at);
  }
  // 批量清理按 technical-plan-content:* 命名的全部正文期持久 Agent 会话。
  function clearContentPersistentTasks(filter) {
    const tasksDir = path.join(getAgentRuntimeDir(app), 'pi', 'tasks');
    if (!fs.existsSync(tasksDir)) return;
    for (const entry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
      if (!isContentTaskKey(entry.name)) continue;
      if (typeof filter === 'function' && !filter(entry.name)) continue;
      fs.rmSync(path.join(tasksDir, entry.name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  // 清空正文共享正式产物目录 workspace/technical-plan/content-body/。
  function clearContentBodyDir() {
    const bodyDir = getTechnicalPlanContentBodyDir(app);
    if (fs.existsSync(bodyDir)) {
      removeWorkspacePathSync(bodyDir);
    }
  }
  // 扫描当前目录仍保留的小节 HTML 引用，回收 content-body/图片/ 下未被引用的孤儿生成图及孤儿绘图源码（保留活跃图片关联的源码与源码映射表）。
  function cleanupOrphanContentBodyImages() {
    const bodyDir = getTechnicalPlanContentBodyDir(app);
    const htmlDir = path.join(bodyDir, '正文');
    const imagesDir = path.join(bodyDir, '图片');
    if (!fs.existsSync(imagesDir)) return;
    const activeNodeIds = new Set(
      db.prepare('SELECT node_id FROM technical_plan_outline_nodes').all().map(row => row.node_id),
    );
    const referencedRefs = new Set();
    const referencedFiles = new Set();
    const referencedStems = new Set();
    if (fs.existsSync(htmlDir)) {
      for (const entry of fs.readdirSync(htmlDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
        const decodedId = decodeURIComponent(entry.name.slice(0, -5));
        if (!activeNodeIds.has(decodedId)) continue;
        const html = fs.readFileSync(path.join(htmlDir, entry.name), 'utf8');
        for (const match of html.matchAll(/data-yb-asset-ref=["']([^"']+)["']/g)) {
          const ref = String(match[1] || '').replace(/\\/g, '/').trim();
          if (!ref.startsWith('图片/')) continue;
          const baseName = path.posix.basename(ref);
          referencedRefs.add(ref);
          referencedFiles.add(baseName);
          referencedStems.add(baseName.replace(/\.[^.]+$/, ''));
        }
      }
    }
    const sourceMapPath = path.join(imagesDir, '源码映射.json');
    const referencedSourceFiles = new Set();
    if (fs.existsSync(sourceMapPath)) {
      const rawMap = safeJsonParse(fs.readFileSync(sourceMapPath, 'utf8'), {});
      const retainedMap = {};
      let mapChanged = false;
      for (const [assetRef, sourceRel] of Object.entries(rawMap || {})) {
        const normAsset = String(assetRef || '').replace(/\\/g, '/').trim();
        const normSource = String(sourceRel || '').replace(/\\/g, '/').trim();
        if (referencedRefs.has(normAsset) && normSource) {
          retainedMap[normAsset] = normSource;
          referencedSourceFiles.add(path.posix.basename(normSource));
        } else {
          mapChanged = true;
        }
      }
      if (Object.keys(retainedMap).length === 0) {
        fs.rmSync(sourceMapPath, { force: true });
      } else if (mapChanged) {
        const tmpPath = `${sourceMapPath}.tmp`;
        fs.writeFileSync(tmpPath, `${JSON.stringify(retainedMap, null, 2)}\n`, 'utf8');
        fs.renameSync(tmpPath, sourceMapPath);
      }
    }
    for (const entry of fs.readdirSync(imagesDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name === '源码映射.json') continue;
      const stem = entry.name.replace(/\.(?:iso\.js|infographic|html|svg|png|jpe?g|webp)$/i, '');
      if (referencedFiles.has(entry.name) || referencedStems.has(stem) || referencedSourceFiles.has(entry.name)) continue;
      fs.rmSync(path.join(imagesDir, entry.name), { force: true });
    }
  }
  function deleteOutlineAgentTask() {
    clearDocumentAdjustment();
    agentService.deletePersistentTask(OUTLINE_AGENT_TASK_KEY);
    agentService.deletePersistentTask(TEMPLATE_EXTRACTION_AGENT_TASK_KEY);
    clearContentPersistentTasks();
    clearContentBodyDir();
  }
  function deleteGlobalFactsAgentTask() {
    agentService.deletePersistentTask(GLOBAL_FACTS_AGENT_TASK_KEY);
  }
  let agentWorkspaceChangeListener = null;
  let lastAgentWorkspaceSignal = null;
  function setAgentWorkspaceChangeListener(listener) {
    agentWorkspaceChangeListener = typeof listener === 'function' ? listener : null;
  }
  function getAgentWorkspaceSignal() {
    const meta = ensureMetaRow();
    const hasOutline = Boolean(db.prepare('SELECT 1 FROM technical_plan_outline_nodes LIMIT 1').get());
    const hasFacts = Boolean(db.prepare('SELECT 1 FROM technical_plan_global_fact_groups LIMIT 1').get());
    const hasContentPlans = Boolean(db.prepare('SELECT 1 FROM technical_plan_content_plans LIMIT 1').get());
    const adjustment = db.prepare("SELECT task_id, status FROM technical_plan_tasks WHERE type = 'bid-document-adjustment'").get();
    return `${meta.step || ''}|${hasOutline ? 1 : 0}|${hasFacts ? 1 : 0}|${hasContentPlans ? 1 : 0}|${adjustment?.task_id || ''}|${adjustment?.status || ''}|${meta.document_adjustment_enabled_at ? 1 : 0}`;
  }
  function notifyAgentWorkspaceChange(options = {}) {
    const signal = getAgentWorkspaceSignal();
    if (!options.force && signal === lastAgentWorkspaceSignal) return;
    lastAgentWorkspaceSignal = signal;
    if (!agentWorkspaceChangeListener) return;
    try {
      agentWorkspaceChangeListener();
    } catch (error) {
      console.error('[technical-plan] Agent 工作空间变更通知失败:', error);
    }
  }
  const tenderMarkdownPath = getTechnicalPlanTenderMarkdownPath(app);
  const tenderOriginalMarkdownPath = path.join(path.dirname(tenderMarkdownPath), 'tender-original.md');
  const tenderSourceFilesDir = path.join(path.dirname(tenderMarkdownPath), 'tender-files');
  const tenderOriginalsDir = getTechnicalPlanTenderOriginalsDir(app);
  const bidTemplatePath = getTechnicalPlanBidTemplatePath(app);
  const bidTemplateSourcePath = getTechnicalPlanBidTemplateSourcePath(app);
  const bidTemplateScanPath = path.join(path.dirname(bidTemplatePath), 'bid-template-scan.json');
  const bidTemplateTextPath = path.join(path.dirname(bidTemplatePath), 'bid-template-text.txt');
  const businessChaptersDir = path.join(path.dirname(bidTemplatePath), 'business-chapters');
  const bidTemplateFieldsPath = getTechnicalPlanBidTemplateFieldsPath(app);
  const bidTemplateBlankPath = getTechnicalPlanBidTemplateBlankPath(app);
  // 规则和页码的编制结果，回填商务模版时与字段值一起写入；随模版和正文失效。
  const rulePageTablesPath = path.join(path.dirname(bidTemplatePath), 'rule-page-tables.json');
  const bidTemplateBasePath = path.join(path.dirname(bidTemplatePath), 'bid-template-base.docx');
  const originalPlanMarkdownPath = getTechnicalPlanOriginalPlanMarkdownPath(app);
  const pricedBoqMarkdownPath = path.join(path.dirname(originalPlanMarkdownPath), 'priced-boq.md');
  const pricedBoqPdfPath = path.join(path.dirname(originalPlanMarkdownPath), 'priced-boq-source.pdf');
  const pricedBoqDocxPath = path.join(path.dirname(originalPlanMarkdownPath), 'priced-boq-source.docx');
  const originalOutlineRuntimePath = path.join(path.dirname(originalPlanMarkdownPath), originalOutlineRuntimeFileName);
  const appendixSpecsPath = path.join(path.dirname(tenderMarkdownPath), appendixSpecsFileName);
  const workspaceDir = path.dirname(path.dirname(tenderMarkdownPath));
  const tenderOriginalLogger = createDeveloperLogger({
    app,
    moduleName: 'technical-plan',
    name: 'tender-original-files',
  });

  const workspaceTrashDir = getWorkspaceTrashDir(app);

  /**
   * 工作区内的强制删除统一带回收目录兜底:强杀外部占用进程;占用者属于本应用进程(如 Agent 在
   * Main 内的句柄)无法自杀时,登记延迟删除并放行,重启后补删,保证重置/导入不被阻断。
   * 投标模版等以“文件存在”判定状态的路径必须传 deferOnFailure: false,残留会被误认为有效数据。
   */
  function removeWorkspacePathSync(targetPath, onEvent, { deferOnFailure = true } = {}) {
    forceRemoveSync(targetPath, { trashDir: workspaceTrashDir, onEvent, deferOnFailure });
  }

  /** 已在受管原件目录中的文件直接复用，不再复制或重命名。 */
  function getManagedTenderOriginalRelativePath(filePath) {
    const resolvedPath = path.resolve(String(filePath || ''));
    if (filePathKey(path.dirname(resolvedPath)) !== filePathKey(tenderOriginalsDir)) return '';
    return path.relative(workspaceDir, resolvedPath).replace(/\\/g, '/');
  }
  function resolvePendingTenderMarkdownPath(filePath) {
    return path.resolve(resolveMarkdownPath(filePath));
  }

  function isPendingTenderMarkdownPath(filePath) {
    const resolvedPath = resolvePendingTenderMarkdownPath(filePath);
    const expectedDir = path.resolve(path.dirname(tenderMarkdownPath));
    return path.dirname(resolvedPath).toLowerCase() === expectedDir.toLowerCase()
      && /^tender-pending-\d+\.tmp\.md$/.test(path.basename(resolvedPath));
  }

  function clearPendingTenderMeta() {
    updateMeta({
      pending_tender_markdown_path: null,
      pending_tender_file_name: null,
      pending_tender_parser_label: null,
      pending_tender_sections_json: null,
      pending_tender_total_declared: null,
      pending_tender_created_at: null,
    });
  }

  function cleanupOrphanPendingTenderFiles(activeMarkdownPath = '') {
    const targetDir = path.dirname(tenderMarkdownPath);
    if (!fs.existsSync(targetDir)) {
      return;
    }
    const activePath = activeMarkdownPath ? path.resolve(activeMarkdownPath).toLowerCase() : '';
    for (const fileName of fs.readdirSync(targetDir)) {
      if (!/^tender-pending-\d+\.tmp\.md$/.test(fileName)) {
        continue;
      }
      const filePath = path.join(targetDir, fileName);
      if (activePath && path.resolve(filePath).toLowerCase() === activePath) {
        continue;
      }
      try {
        const stats = fs.lstatSync(filePath);
        if (stats.isFile()) fs.rmSync(filePath, { force: true });
      } catch {
        // 清理孤儿临时文件失败不影响主流程
      }
    }
  }

  function removePendingTenderMarkdown(markdownPath) {
    const resolvedPath = markdownPath ? resolvePendingTenderMarkdownPath(markdownPath) : '';
    if (!resolvedPath || !isPendingTenderMarkdownPath(resolvedPath) || !fs.existsSync(resolvedPath)) {
      return;
    }
    try {
      const stats = fs.lstatSync(resolvedPath);
      if (stats.isFile()) fs.rmSync(resolvedPath, { force: true });
    } catch {
      // 清理临时文件失败不影响主流程
    }
  }

  function cleanupPendingTenderSelection() {
    const meta = ensureMetaRow();
    const pendingPath = meta.pending_tender_markdown_path || '';
    const markdownPath = pendingPath ? resolvePendingTenderMarkdownPath(pendingPath) : '';
    clearPendingTenderMeta();
    if (!markdownPath || !isPendingTenderMarkdownPath(markdownPath) || !fs.existsSync(markdownPath)) {
      cleanupOrphanPendingTenderFiles();
      return;
    }
    removePendingTenderMarkdown(markdownPath);
    cleanupOrphanPendingTenderFiles();
  }

  function cleanupLegacyPendingTenderState(meta = ensureMetaRow()) {
    const hasPendingMeta = Boolean(
      meta.pending_tender_markdown_path
      || meta.pending_tender_file_name
      || meta.pending_tender_sections_json
      || meta.pending_tender_created_at,
    );
    if (hasPendingMeta) {
      cleanupPendingTenderSelection();
      return true;
    }
    cleanupOrphanPendingTenderFiles();
    return false;
  }

  function ensureMetaRow() {
    const existing = db.prepare('SELECT * FROM technical_plan_meta WHERE id = 1').get();
    if (existing) return existing;
    const timestamp = now();
    db.prepare(`
      INSERT INTO technical_plan_meta (id, step, created_at, updated_at)
      VALUES (1, 'document-analysis', @timestamp, @timestamp)
    `).run({ timestamp });
    return db.prepare('SELECT * FROM technical_plan_meta WHERE id = 1').get();
  }

  function readMetaRow() {
    const meta = db.prepare('SELECT * FROM technical_plan_meta WHERE id = 1').get();
    if (!meta) throw new Error('技术方案数据库尚未初始化');
    return meta;
  }

  function updateMeta(fields) {
    ensureMetaRow();
    const entries = Object.entries(fields || {}).filter(([, value]) => value !== undefined);
    if (!entries.length) return;
    const assignments = entries.map(([key]) => `${key} = @${key}`).join(', ');
    db.prepare(`UPDATE technical_plan_meta SET ${assignments}, updated_at = @updated_at WHERE id = 1`).run({
      ...Object.fromEntries(entries),
      updated_at: now(),
    });
  }

  function ensureGenerationConfigRow() {
    const existing = db.prepare('SELECT * FROM technical_plan_generation_config WHERE id = 1').get();
    if (existing) return existing;
    const timestamp = now();
    const defaults = createDefaultGenerationConfig(configStore.load().technical_plan_default_export_template_id);
    const content = defaults.contentGenerationOptions;
    db.prepare(`
      INSERT INTO technical_plan_generation_config (
        id, bid_analysis_mode, bid_section_mode, bid_section_auto_enabled, outline_mode, outline_expansion_mode,
        minimum_words, maximum_words, section_words, global_facts_mode, export_template_id, export_template_scope, unify_heading_numbering,
        use_ai_images, use_html_images, table_requirement, image_quantity, coding_image_optimization, word_count_repair, layout_check,
        use_single_image_layout, use_image_text_layout, use_three_images_layout, use_four_images_layout,
        created_at, updated_at
      ) VALUES (
        1, @bid_analysis_mode, @bid_section_mode, @bid_section_auto_enabled, @outline_mode, @outline_expansion_mode,
        @minimum_words, @maximum_words, @section_words, @global_facts_mode, @export_template_id, @export_template_scope, @unify_heading_numbering,
        @use_ai_images, @use_html_images, @table_requirement, @image_quantity, @coding_image_optimization, @word_count_repair, @layout_check,
        @use_single_image_layout, @use_image_text_layout, @use_three_images_layout, @use_four_images_layout,
        @created_at, @updated_at
      )
    `).run({
      bid_analysis_mode: defaults.bidAnalysisMode,
      bid_section_mode: defaults.bidSectionMode,
      bid_section_auto_enabled: toDbBool(defaults.bidSectionAutoEnabled),
      outline_mode: defaults.outlineMode,
      outline_expansion_mode: defaults.outlineExpansionMode,
      minimum_words: defaults.outlineWordControlOptions.minimumWords,
      maximum_words: defaults.outlineWordControlOptions.maximumWords,
      section_words: defaults.outlineWordControlOptions.sectionWords,
      global_facts_mode: defaults.globalFactsMode,
      export_template_id: defaults.exportTemplateId,
      export_template_scope: defaults.exportTemplateScope,
      unify_heading_numbering: toDbBool(defaults.unifyHeadingNumbering),
      use_ai_images: toDbBool(content.useAiImages),
      use_html_images: toDbBool(content.useHtmlImages),
      table_requirement: content.tableRequirement,
      image_quantity: content.imageQuantity,
      coding_image_optimization: toDbBool(content.codingImageOptimization),
      word_count_repair: toDbBool(content.wordCountRepair),
      layout_check: toDbBool(content.layoutCheck),
      use_single_image_layout: toDbBool(content.useSingleImageLayout),
      use_image_text_layout: toDbBool(content.useImageTextLayout),
      use_three_images_layout: toDbBool(content.useThreeImagesLayout),
      use_four_images_layout: toDbBool(content.useFourImagesLayout),
      created_at: timestamp,
      updated_at: timestamp,
    });
    return db.prepare('SELECT * FROM technical_plan_generation_config WHERE id = 1').get();
  }

  function loadGenerationBidTaskIds() {
    return db.prepare('SELECT task_id FROM technical_plan_generation_bid_tasks ORDER BY sort_order ASC').all().map((row) => row.task_id);
  }

  function loadGenerationReferenceDocumentIds() {
    return db.prepare('SELECT document_id FROM technical_plan_generation_reference_docs ORDER BY sort_order ASC').all().map((row) => row.document_id);
  }

  function replaceGenerationList(tableName, columnName, values) {
    db.prepare(`DELETE FROM ${tableName}`).run();
    const insert = db.prepare(`INSERT INTO ${tableName} (${columnName}, sort_order) VALUES (@value, @sort_order)`);
    normalizeGenerationDocumentIds(values).forEach((value, index) => insert.run({ value, sort_order: index }));
  }

  // 读取并规范化当前项目全部生成配置。
  function loadGenerationConfig() {
    const row = ensureGenerationConfigRow();
    return normalizeGenerationConfig({
      bidAnalysisMode: row.bid_analysis_mode,
      bidAnalysisSelectedTaskIds: loadGenerationBidTaskIds(),
      bidSectionMode: row.bid_section_mode,
      bidSectionAutoEnabled: fromDbBool(row.bid_section_auto_enabled),
      outlineMode: row.outline_mode,
      outlineExpansionMode: row.outline_expansion_mode,
      outlineWordControlOptions: {
        minimumWords: row.minimum_words,
        maximumWords: row.maximum_words,
        sectionWords: row.section_words,
      },
      referenceKnowledgeDocumentIds: loadGenerationReferenceDocumentIds(),
      globalFactsMode: row.global_facts_mode,
      exportTemplateId: row.export_template_id,
      exportTemplateScope: row.export_template_scope,
      unifyHeadingNumbering: fromDbBool(row.unify_heading_numbering),
      contentGenerationOptions: {
        useAiImages: fromDbBool(row.use_ai_images),
        useHtmlImages: fromDbBool(row.use_html_images),
        tableRequirement: row.table_requirement,
        imageQuantity: row.image_quantity,
        codingImageOptimization: fromDbBool(row.coding_image_optimization),
        wordCountRepair: fromDbBool(row.word_count_repair),
        layoutCheck: fromDbBool(row.layout_check),
        useSingleImageLayout: fromDbBool(row.use_single_image_layout),
        useImageTextLayout: fromDbBool(row.use_image_text_layout),
        useThreeImagesLayout: fromDbBool(row.use_three_images_layout),
        useFourImagesLayout: fromDbBool(row.use_four_images_layout),
      },
    });
  }

  function writeGenerationConfig(config) {
    ensureGenerationConfigRow();
    const normalized = normalizeGenerationConfig(config);
    const wordControl = normalized.outlineWordControlOptions;
    const content = normalized.contentGenerationOptions;
    db.prepare(`
      UPDATE technical_plan_generation_config SET
        bid_analysis_mode = @bid_analysis_mode,
        bid_section_mode = @bid_section_mode,
        bid_section_auto_enabled = @bid_section_auto_enabled,
        outline_mode = @outline_mode,
        outline_expansion_mode = @outline_expansion_mode,
        minimum_words = @minimum_words,
        maximum_words = @maximum_words,
        section_words = @section_words,
        global_facts_mode = @global_facts_mode,
        export_template_id = @export_template_id,
        export_template_scope = @export_template_scope,
        unify_heading_numbering = @unify_heading_numbering,
        use_ai_images = @use_ai_images,
        use_html_images = @use_html_images,
        table_requirement = @table_requirement,
        image_quantity = @image_quantity,
        coding_image_optimization = @coding_image_optimization,
        word_count_repair = @word_count_repair,
        layout_check = @layout_check,
        use_single_image_layout = @use_single_image_layout,
        use_image_text_layout = @use_image_text_layout,
        use_three_images_layout = @use_three_images_layout,
        use_four_images_layout = @use_four_images_layout,
        updated_at = @updated_at
      WHERE id = 1
    `).run({
      bid_analysis_mode: normalized.bidAnalysisMode,
      bid_section_mode: normalized.bidSectionMode,
      bid_section_auto_enabled: toDbBool(normalized.bidSectionAutoEnabled),
      outline_mode: normalized.outlineMode,
      outline_expansion_mode: normalized.outlineExpansionMode,
      minimum_words: wordControl.minimumWords,
      maximum_words: wordControl.maximumWords,
      section_words: wordControl.sectionWords,
      global_facts_mode: normalized.globalFactsMode,
      export_template_id: normalized.exportTemplateId,
      export_template_scope: normalized.exportTemplateScope,
      unify_heading_numbering: toDbBool(normalized.unifyHeadingNumbering),
      use_ai_images: toDbBool(content.useAiImages),
      use_html_images: toDbBool(content.useHtmlImages),
      table_requirement: content.tableRequirement,
      image_quantity: content.imageQuantity,
      coding_image_optimization: toDbBool(content.codingImageOptimization),
      word_count_repair: toDbBool(content.wordCountRepair),
      layout_check: toDbBool(content.layoutCheck),
      use_single_image_layout: toDbBool(content.useSingleImageLayout),
      use_image_text_layout: toDbBool(content.useImageTextLayout),
      use_three_images_layout: toDbBool(content.useThreeImagesLayout),
      use_four_images_layout: toDbBool(content.useFourImagesLayout),
      updated_at: now(),
    });
    replaceGenerationList('technical_plan_generation_bid_tasks', 'task_id', normalized.bidAnalysisSelectedTaskIds);
    replaceGenerationList('technical_plan_generation_reference_docs', 'document_id', normalized.referenceKnowledgeDocumentIds);
    return normalized;
  }

  function updateGenerationConfig(partial = {}) {
    const current = loadGenerationConfig();
    const merged = { ...current };
    for (const key of Object.keys(current)) {
      if (hasOwn(partial, key)) merged[key] = partial[key];
    }
    return writeGenerationConfig(merged);
  }

  function resolveMarkdownPath(relativeOrAbsolutePath) {
    const value = String(relativeOrAbsolutePath || '').trim();
    if (!value) return tenderMarkdownPath;
    return path.isAbsolute(value) ? value : path.join(path.dirname(path.dirname(tenderMarkdownPath)), value);
  }

  function readTenderMarkdown() {
    const meta = readMetaRow();
    const filePath = resolveMarkdownPath(meta.tender_markdown_path || tenderMarkdownRelativePath);
    if (!meta.tender_markdown_path || !fs.existsSync(filePath)) {
      return '';
    }
    return fs.readFileSync(filePath, 'utf-8');
  }

  // 读取独立保存的小节 Word；缺失与读取失败分别交给展示页处理。
  async function readContentWord(sectionId) {
    const filePath = path.join(getTechnicalPlanDir(app), `${encodeURIComponent(sectionId)}.docx`);
    try {
      return await fs.promises.readFile(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  // 读取原件关联和 PDF 原始文字层状态。
  function loadTenderSourceFiles(meta = readMetaRow()) {
    const sourceFiles = safeJsonParse(meta.tender_files_json, []);
    if (Array.isArray(sourceFiles) && sourceFiles.length) {
      return sourceFiles.map((file) => ({
        id: String(file.id || ''),
        fileName: String(file.fileName || '招标文件'),
        markdownPath: String(file.markdownPath || ''),
        markdownChars: Number(file.markdownChars || 0),
        contentHash: String(file.contentHash || ''),
        parserLabel: file.parserLabel ? String(file.parserLabel) : undefined,
        pdfHasTextLayer: file.pdfHasTextLayer,
        sourceDocxPath: file.sourceDocxPath ? String(file.sourceDocxPath) : undefined,
        importedAt: file.importedAt ? String(file.importedAt) : undefined,
        updatedAt: file.updatedAt ? String(file.updatedAt) : meta.updated_at,
      })).filter((file) => file.id && file.markdownPath);
    }
    if (meta.tender_markdown_path) {
      return [{
        id: 'tender-legacy-01',
        fileName: meta.tender_file_name || '技术方案招标文件',
        markdownPath: meta.tender_markdown_path,
        markdownChars: Number(meta.tender_markdown_chars || 0),
        contentHash: meta.tender_markdown_hash || '',
        parserLabel: meta.tender_parser_label || undefined,
        importedAt: meta.tender_imported_at || undefined,
        updatedAt: meta.updated_at,
      }];
    }
    return [];
  }

  function readTenderSourceMarkdown(sourceId) {
    const target = loadTenderSourceFiles().find((file) => file.id === String(sourceId || ''));
    if (!target) return '';
    const filePath = resolveMarkdownPath(target.markdownPath);
    if (!fs.existsSync(filePath)) return '';
    return fs.readFileSync(filePath, 'utf-8');
  }

  function readOriginalTenderMarkdown() {
    const meta = readMetaRow();
    if (!meta.tender_markdown_path) {
      return '';
    }
    const originalPath = meta.tender_original_markdown_path
      ? resolveMarkdownPath(meta.tender_original_markdown_path)
      : null;
    if (originalPath && fs.existsSync(originalPath)) {
      return fs.readFileSync(originalPath, 'utf-8');
    }
    throw new Error('原始招标文件缺失，请重新上传招标文件');
  }

  function writeMarkdownFile(targetPath, markdown, prefix) {
    const targetDir = path.dirname(targetPath);
    const tempPath = path.join(targetDir, `${prefix}-${Date.now()}.tmp.md`);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(tempPath, `${String(markdown || '').trim()}\n`, 'utf-8');
    try {
      fs.renameSync(tempPath, targetPath);
    } catch (error) {
      if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
      throw error;
    }
  }

  function readOriginalPlanMarkdown() {
    const meta = readMetaRow();
    const filePath = resolveMarkdownPath(meta.original_plan_markdown_path || originalPlanMarkdownRelativePath);
    if (!meta.original_plan_markdown_path || !fs.existsSync(filePath)) {
      return '';
    }
    return fs.readFileSync(filePath, 'utf-8');
  }

  // 保存单份正文及其原件信息。
  function writeTenderSourceMarkdown(source, index) {
    const markdown = String(source?.file_content || '').trim();
    const fileName = source?.file_name || '招标文件';
    const id = createTenderSourceId(fileName, markdown, index);
    const relativePath = path.join(tenderSourceFilesDirRelativePath, `${id}-${safeFileNamePart(fileName)}.md`).replace(/\\/g, '/');
    const targetPath = resolveMarkdownPath(relativePath);
    writeMarkdownFile(targetPath, markdown, id);
    const sourceDocxPath = persistExistingTenderOriginal(source, id);
    return {
      id,
      fileName,
      markdownPath: relativePath,
      markdownChars: markdown.length,
      contentHash: stableHash(markdown),
      parserLabel: source?.parser_label || undefined,
      pdfHasTextLayer: source.pdfHasTextLayer,
      sourceDocxPath: sourceDocxPath || undefined,
      importedAt: now(),
      updatedAt: now(),
    };
  }

  /** 把已有或刚落下的招标 Word 原件归到当前源文件编号下。 */
  function persistExistingTenderOriginal(source, id) {
    const destRelative = path.join(tenderOriginalsDirRelativePath, `${id}.docx`).replace(/\\/g, '/');
    const destPath = resolveMarkdownPath(destRelative);
    const incoming = String(source?.source_docx_path || source?.sourceDocxPath || '').trim();
    if (!incoming) return '';
    const sourcePath = path.isAbsolute(incoming) ? incoming : resolveMarkdownPath(incoming);
    if (!fs.existsSync(sourcePath)) return '';
    const managedRelativePath = getManagedTenderOriginalRelativePath(sourcePath);
    if (managedRelativePath) return managedRelativePath;
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    if (filePathKey(sourcePath) !== filePathKey(destPath)) {
      tenderOriginalLogger.write('tender-original.copy.started', { phase: 'state-rebuild', source_path: sourcePath, dest_path: destPath });
      try {
        copyFileToWorkspaceSync(sourcePath, destPath);
        tenderOriginalLogger.write('tender-original.copy.completed', { phase: 'state-rebuild', source_path: sourcePath, dest_path: destPath });
      } catch (error) {
        tenderOriginalLogger.write('tender-original.copy.failed', {
          phase: 'state-rebuild',
          source_path: sourcePath,
          dest_path: destPath,
          code: error?.code,
          syscall: error?.syscall,
          error: compactLogError(error),
        });
        throw error;
      }
    }
    return destRelative;
  }

  function pruneTenderOriginals(keptRelativePaths, phase = 'state-rebuild') {
    const keep = new Set((Array.isArray(keptRelativePaths) ? keptRelativePaths : []).map((item) => filePathKey(resolveMarkdownPath(item))));
    if (!fs.existsSync(tenderOriginalsDir)) return;
    for (const name of fs.readdirSync(tenderOriginalsDir)) {
      const filePath = path.join(tenderOriginalsDir, name);
      if (!keep.has(filePathKey(filePath))) {
        tenderOriginalLogger.write('tender-original.delete.started', { phase, file_path: filePath });
        try {
          removeWorkspacePathSync(filePath, (event, payload) => tenderOriginalLogger.write(event, { phase, ...payload }));
          tenderOriginalLogger.write('tender-original.delete.completed', { phase, file_path: filePath });
        } catch (error) {
          tenderOriginalLogger.write('tender-original.delete.failed', {
            phase,
            file_path: filePath,
            code: error?.code,
            syscall: error?.syscall,
            error: compactLogError(error),
          });
          const fileName = path.basename(filePath);
          const message = isFileLockError(error)
            ? `无法删除旧招标 Word 原件“${fileName}”，请关闭可能占用该文件的 Word/WPS，并确认文件可写后重试`
            : `无法清理旧招标 Word 原件“${fileName}”：${error?.message || error}`;
          const cleanupError = new Error(message);
          cleanupError.code = 'TENDER_ORIGINAL_CLEANUP_FAILED';
          cleanupError.cause = error;
          throw cleanupError;
        }
      }
    }
  }

  function clearBidTemplate() {
    const sourcePathParts = path.parse(bidTemplateSourcePath);
    const templateFiles = [
      bidTemplatePath,
      bidTemplateSourcePath,
      path.join(sourcePathParts.dir, `${sourcePathParts.name}.chapters.json`),
      bidTemplateScanPath,
      bidTemplateTextPath,
      businessChaptersDir,
      bidTemplateFieldsPath,
      bidTemplateBlankPath,
      rulePageTablesPath,
      bidTemplateBasePath,
      // 模版提取分组校验的临时产物，正常在提取结束时删除，这里清理异常退出留下的目录。
      path.join(path.dirname(bidTemplatePath), 'bid-template-groups'),
    ];
    const templateDir = path.dirname(bidTemplatePath);
    if (fs.existsSync(templateDir)) {
      const tempPrefixes = [
        `${path.basename(bidTemplatePath)}.`,
        `${path.basename(bidTemplateScanPath)}.`,
        `${path.basename(bidTemplateTextPath)}.`,
        `${path.basename(bidTemplateFieldsPath)}.`,
        `${path.basename(bidTemplateBlankPath)}.`,
        `${path.basename(rulePageTablesPath)}.`,
        `${path.basename(bidTemplateBasePath)}.`,
      ];
      for (const name of fs.readdirSync(templateDir)) {
        // 整本导出临时生成的商务模版正常会在导出后删除，这里清理异常退出留下的文件。
        if (tempPrefixes.some((prefix) => name.startsWith(prefix) && name.includes('.tmp')) || name.startsWith('bid-template-export-')) {
          templateFiles.push(path.join(templateDir, name));
        }
      }
    }
    for (const filePath of templateFiles) {
      if (!fs.existsSync(filePath)) continue;
      try {
        removeWorkspacePathSync(
          filePath,
          (event, payload) => tenderOriginalLogger.write(event, { phase: 'bid-template-cleanup', ...payload }),
          { deferOnFailure: false },
        );
      } catch (error) {
        throw toBidTemplateLockError(error);
      }
    }
  }

  function toBidTemplateLockError(error) {
    if (!isFileLockError(error)) return error;
    const lockError = new Error('投标模版正在被 Word 使用，请关闭后重试');
    lockError.code = 'BID_TEMPLATE_IN_USE';
    lockError.cause = error;
    return lockError;
  }

  // 重新提取投标模版前清理旧模版及正文运行时中的商务填写与规则页码状态（保留已有技术正文）。
  function resetBidTemplateAndBusinessState() {
    clearBidTemplate();
    const runtime = safeJsonParse(readMetaRow().content_generation_runtime_json, null);
    if (runtime && typeof runtime === 'object') {
      const { business_fill: _bf, rule_page: _rp, locked_bid_total: _locked, ...rest } = runtime;
      if (Array.isArray(rest.tasks)) {
        rest.tasks = rest.tasks.filter((item) => (
          item?.outputKind !== 'business-template'
          && item?.outputKind !== 'rule-table'
          && item?.taskId !== 'cat:template-fill'
          && item?.taskId !== 'cat:rule-page'
          && item?.taskId !== 'flow:business-render'
        ));
      }
      updateMeta({ content_generation_runtime_json: Object.keys(rest).length ? JSON.stringify(rest) : null });
    }
    const contentTaskRow = db.prepare("SELECT stats_json FROM technical_plan_tasks WHERE type = 'content-generation'").get();
    const taskStats = safeJsonParse(contentTaskRow?.stats_json, null);
    if (taskStats?.content && (taskStats.content.business_fill || taskStats.content.rule_page)) {
      const { business_fill: _tbf, rule_page: _trp, ...content } = taskStats.content;
      db.prepare("UPDATE technical_plan_tasks SET stats_json = ? WHERE type = 'content-generation'")
        .run(JSON.stringify({ ...taskStats, content }));
    }
  }

  function hasBidTemplate() {
    return fs.existsSync(bidTemplateSourcePath) && fs.existsSync(bidTemplateScanPath);
  }

  // 判断正文阶段是否已汇总组装出带内容控件的空白底稿与最终字段清单。
  function hasAssembledBidTemplate() {
    return fs.existsSync(bidTemplateBlankPath) && fs.existsSync(bidTemplateFieldsPath);
  }

  // 判断正文阶段是否已回填生成最终商务预览文档。
  function hasRenderedBidTemplate() {
    return fs.existsSync(bidTemplatePath) && fs.existsSync(bidTemplateFieldsPath);
  }

  // 读取预扫描产出的章节与初始候选结构。
  function readBidTemplateScan() {
    return JSON.parse(fs.readFileSync(bidTemplateScanPath, 'utf-8'));
  }

  // 原子保存预扫描产出的章节与初始候选结构。
  function writeBidTemplateScan(payload) {
    fs.mkdirSync(path.dirname(bidTemplateScanPath), { recursive: true });
    writeBidTemplateFile(bidTemplateScanPath, tempPath => fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8'));
    return payload;
  }

  // 读取带定位号的模版预扫描全文。
  function readBidTemplateText() {
    return fs.readFileSync(bidTemplateTextPath, 'utf-8');
  }

  // 原子保存带定位号的模版预扫描全文。
  function writeBidTemplateText(text) {
    fs.mkdirSync(path.dirname(bidTemplateTextPath), { recursive: true });
    writeBidTemplateFile(bidTemplateTextPath, tempPath => fs.writeFileSync(tempPath, String(text ?? ''), 'utf-8'));
  }

  // 统一读取当前商务章节元数据：已组装底稿后读字段清单，未进入正文汇总前读预扫描摘要。
  function readBidTemplateChapterMetadata() {
    if (hasAssembledBidTemplate()) return readBidTemplateFields();
    if (hasBidTemplate()) return readBidTemplateScan();
    return { chapters: [], fields: [] };
  }

  // 获取可供外部 Word 打开查看的模版路径：优先打开已回填文档，未回填前打开抽章源底稿。
  function getOpenableBidTemplatePath() {
    if (fs.existsSync(bidTemplatePath)) return bidTemplatePath;
    if (fs.existsSync(bidTemplateSourcePath)) return bidTemplateSourcePath;
    return '';
  }

  function businessChapterArtifactPath(key) {
    return path.join(businessChaptersDir, `${encodeURIComponent(String(key || '').trim())}.json`);
  }

  // 读取单个章节或跨轨挂载附件的商务编译产物 JSON。
  function readBusinessChapterArtifact(key) {
    const filePath = businessChapterArtifactPath(key);
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  }

  // 原子写入单个章节或跨轨挂载附件的商务编译产物 JSON。
  function writeBusinessChapterArtifact(key, payload) {
    fs.mkdirSync(businessChaptersDir, { recursive: true });
    const filePath = businessChapterArtifactPath(key);
    writeBidTemplateFile(filePath, tempPath => fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8'));
    return payload;
  }

  // 读取 workspace/technical-plan/business-chapters/ 下的全部章节产物。
  function readBusinessChapterArtifacts() {
    if (!fs.existsSync(businessChaptersDir)) return [];
    const results = [];
    for (const entry of fs.readdirSync(businessChaptersDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const key = decodeURIComponent(entry.name.slice(0, -5));
      const data = safeJsonParse(fs.readFileSync(path.join(businessChaptersDir, entry.name), 'utf-8'), null);
      if (data && typeof data === 'object') {
        results.push({ key, filePath: path.join(businessChaptersDir, entry.name), data });
      }
    }
    return results;
  }

  // 按键集合或断言函数删除匹配的商务单章产物文件。
  function removeBusinessChapterArtifacts(filter = null) {
    if (!fs.existsSync(businessChaptersDir)) return 0;
    const keySet = Array.isArray(filter) || filter instanceof Set
      ? new Set([...filter].map(v => String(v || '').trim()))
      : null;
    let removed = 0;
    for (const item of readBusinessChapterArtifacts()) {
      const shouldRemove = filter === null
        ? true
        : keySet
          ? keySet.has(item.key)
          : typeof filter === 'function'
            ? Boolean(filter(item.data, item.key))
            : false;
      if (shouldRemove) {
        fs.rmSync(item.filePath, { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  function readBidTemplateFields() {
    return JSON.parse(fs.readFileSync(bidTemplateFieldsPath, 'utf-8'));
  }

  function hasBidTemplateFillValues(payload) {
    return (payload?.fields || []).some(field => BID_TEMPLATE_FILL_KEYS.some(key => Object.hasOwn(field, key)));
  }

  function withoutBidTemplateFillValues(field) {
    return Object.fromEntries(Object.entries(field).filter(([key]) => !BID_TEMPLATE_FILL_KEYS.includes(key)));
  }

  // 同目录临时文件写完再改名，Word 占用最终文件时给出关闭提示。
  function writeBidTemplateFile(targetPath, write) {
    const tempPath = `${targetPath}.${crypto.randomUUID()}.tmp`;
    write(tempPath);
    try {
      fs.renameSync(tempPath, targetPath);
    } catch (error) {
      fs.rmSync(tempPath, { force: true });
      throw toBidTemplateLockError(error);
    }
  }

  // 底稿由正文汇总组装阶段直接写出；若仅存最终模版则复制保底。
  function ensureBidTemplateBlank() {
    if (fs.existsSync(bidTemplateBlankPath)) return;
    if (!fs.existsSync(bidTemplatePath) || !fs.existsSync(bidTemplateFieldsPath)) return;
    if (hasBidTemplateFillValues(readBidTemplateFields())) {
      throw new Error('商务模版缺少空白底稿，请重新生成目录');
    }
    writeBidTemplateFile(bidTemplateBlankPath, tempPath => fs.copyFileSync(bidTemplatePath, tempPath));
  }

  // 原子写回完整商务模版字段清单 JSON。
  function writeBidTemplateFieldsPayload(payload) {
    writeBidTemplateFile(bidTemplateFieldsPath, tempPath => fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8'));
    return payload;
  }

  // 读取当前有效商务模版章节 ID 列表（双模态商务专项无实质表单正文时不计入）。
  function getActiveBidTemplateChapterIds(outline = null) {
    if (!hasBidTemplate()) return [];
    const resolvedOutline = outline ?? (loadOutlineData(readMetaRow())?.outline || []);
    return collectActiveBidTemplateChapterIds(readBidTemplateChapterMetadata(), resolvedOutline);
  }

  // entries 按字段 id 给出 value / selected / image_id / unresolved_reason / blank 之一；传 scopedFieldIds 时仅更新指定切片内字段，保留他章已填值。
  function saveBidTemplateFieldValues(entries, { scopedFieldIds = null } = {}) {
    const payload = readBidTemplateFields();
    const scopedSet = scopedFieldIds ? new Set(scopedFieldIds) : null;
    payload.fields = payload.fields.map((field) => {
      if (scopedSet && !scopedSet.has(field.id) && !Object.hasOwn(entries, field.id)) return field;
      return { ...withoutBidTemplateFillValues(field), ...(entries[field.id] || {}) };
    });
    return writeBidTemplateFieldsPayload(payload);
  }

  // 规则和页码编制结果：没有时为 null。
  // 旧版本的编制结果（按预印表、空白表记录行）不再兼容，视为尚未编制，需要重新编制。
  function readRulePageTables() {
    if (!fs.existsSync(rulePageTablesPath)) return null;
    const payload = JSON.parse(fs.readFileSync(rulePageTablesPath, 'utf-8'));
    return payload?.version === RULE_PAGE_TABLES_VERSION ? payload : null;
  }

  function saveRulePageTables(payload) {
    writeBidTemplateFile(rulePageTablesPath, tempPath => fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8'));
  }

  // 商务生成模板（填写 Agent 写出的证明材料、承诺书和只有标题章节的正文）与提取模板同属商务模版：
  // 章节带 generated，字段带 generated: true；去掉这两部分即为提取底稿对应的清单。
  function withoutGeneratedTemplates(payload) {
    return {
      ...payload,
      chapters: (payload.chapters || []).filter(chapter => !chapter.generated),
      fields: (payload.fields || []).filter(field => !field.generated),
    };
  }

  // 替换商务生成模板：base 底稿已由助手写好（提取底稿末尾追加生成章节），这里写入章节和字段定义；null 表示没有生成模板，删除 base 底稿。
  function saveGeneratedTemplates(generated) {
    const payload = withoutGeneratedTemplates(readBidTemplateFields());
    if (generated) {
      payload.chapters = [...payload.chapters, ...generated.chapters];
      payload.fields = [...payload.fields, ...generated.fields];
    } else {
      fs.rmSync(bidTemplateBasePath, { force: true });
    }
    writeBidTemplateFile(bidTemplateFieldsPath, tempPath => fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8'));
  }

  // 编制结果失效（目录变更、重新编制）时暂存删除规则表及规则章节单章产物。
  function stageRulePageReset(changes) {
    if (fs.existsSync(rulePageTablesPath)) stageContentFileRemoval(changes, rulePageTablesPath);
    for (const item of readBusinessChapterArtifacts()) {
      if (item.data?.is_rule_page === true) {
        stageContentFileRemoval(changes, item.filePath);
      }
    }
  }

  // 重置正文期生成的商务组装底稿、回填文档及单章产物（保留 STEP 04 抽章源底稿与预扫描文件）。
  function stageBusinessTemplateReset(changes, { keepRulePage = false } = {}) {
    const chapterArtifacts = readBusinessChapterArtifacts()
      .filter(item => !keepRulePage || item.data?.is_rule_page !== true);
    const hasAssembledFiles = [
      bidTemplatePath,
      bidTemplateFieldsPath,
      bidTemplateBlankPath,
      bidTemplateBasePath,
      ...(!keepRulePage ? [rulePageTablesPath] : []),
    ].some(filePath => fs.existsSync(filePath));
    if (!chapterArtifacts.length && !hasAssembledFiles) return false;
    try {
      stageContentFileRemoval(changes, bidTemplatePath);
      stageContentFileRemoval(changes, bidTemplateFieldsPath);
      stageContentFileRemoval(changes, bidTemplateBlankPath);
      stageContentFileRemoval(changes, bidTemplateBasePath);
      if (!keepRulePage) stageContentFileRemoval(changes, rulePageTablesPath);
      for (const item of chapterArtifacts) {
        stageContentFileRemoval(changes, item.filePath);
      }
    } catch (error) {
      throw toBidTemplateLockError(error);
    }
    return true;
  }

  function clearTenderSourceFiles(phase = 'technical-plan-reset') {
    clearBidTemplate();
    if (fs.existsSync(tenderOriginalsDir)) {
      tenderOriginalLogger.write('tender-original.delete-directory.started', { phase, directory_path: tenderOriginalsDir });
      try {
        removeWorkspacePathSync(tenderOriginalsDir, (event, payload) => tenderOriginalLogger.write(event, { phase, ...payload }));
        tenderOriginalLogger.write('tender-original.delete-directory.completed', { phase, directory_path: tenderOriginalsDir });
      } catch (error) {
        tenderOriginalLogger.write('tender-original.delete-directory.failed', {
          phase,
          directory_path: tenderOriginalsDir,
          code: error?.code,
          syscall: error?.syscall,
          path: error?.path,
          error: compactLogError(error),
        });
        const resetError = new Error('无法清理招标 Word 原件，请关闭可能占用原件的 Word/WPS，并确认文件可写后重试');
        resetError.code = 'TENDER_ORIGINAL_CLEANUP_FAILED';
        resetError.cause = error;
        throw resetError;
      }
    }
    if (fs.existsSync(tenderSourceFilesDir)) {
      removeWorkspacePathSync(tenderSourceFilesDir);
    }
  }

  function clearOriginalOutlineRuntime() {
    if (!fs.existsSync(originalOutlineRuntimePath)) {
      return;
    }
    fs.rmSync(originalOutlineRuntimePath, { force: true });
  }

  function readOriginalOutlineRuntime() {
    if (!fs.existsSync(originalOutlineRuntimePath)) {
      return null;
    }
    try {
      const runtime = safeJsonParse(fs.readFileSync(originalOutlineRuntimePath, 'utf-8'), null);
      if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) {
        clearOriginalOutlineRuntime();
        return null;
      }
      return runtime;
    } catch {
      clearOriginalOutlineRuntime();
      return null;
    }
  }

  function saveOriginalOutlineRuntime(runtime) {
    const targetDir = path.dirname(originalOutlineRuntimePath);
    const tempPath = path.join(targetDir, `original-outline-runtime-${Date.now()}.tmp.json`);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(tempPath, `${JSON.stringify(runtime || {}, null, 2)}\n`, 'utf-8');
    try {
      fs.renameSync(tempPath, originalOutlineRuntimePath);
    } catch (error) {
      if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
      throw error;
    }
  }

  // 清理工程附表原表二维规格文件。
  function clearAppendixSpecs() {
    if (!fs.existsSync(appendixSpecsPath)) return;
    fs.rmSync(appendixSpecsPath, { force: true });
  }

  // 读取按目录稳定 node_id 索引的工程附表原表二维规格。
  function readAppendixSpecs() {
    if (!fs.existsSync(appendixSpecsPath)) return {};
    const parsed = safeJsonParse(fs.readFileSync(appendixSpecsPath, 'utf-8'), {});
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  }

  // 原子写入工程附表原表二维规格文件。
  function writeAppendixSpecs(specs) {
    const targetDir = path.dirname(appendixSpecsPath);
    const tempPath = path.join(targetDir, `appendix-specs-${Date.now()}-${process.pid}.tmp.json`);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(tempPath, `${JSON.stringify(specs || {}, null, 2)}\n`, 'utf-8');
    fs.renameSync(tempPath, appendixSpecsPath);
  }

  function taskFromRow(row) {
    if (!row) return undefined;
    return {
      task_id: row.task_id,
      type: row.type,
      status: normalizeStatus(row.status, ['running', 'pausing', 'paused', 'success', 'error'], 'running'),
      progress: Number(row.progress || 0),
      logs: taskLogStore.list('technical-plan', row.type, row.task_id),
      started_at: row.started_at,
      updated_at: row.updated_at,
      error: row.error || undefined,
      stats: safeJsonParse(row.stats_json, undefined),
      pause_requested: fromDbBool(row.pause_requested),
    };
  }

  function saveTask(type, task) {
    if (!task) {
      db.prepare('DELETE FROM technical_plan_tasks WHERE type = ?').run(type);
      return;
    }
    const timestamp = now();
    db.prepare(`
      INSERT INTO technical_plan_tasks (type, task_id, status, progress, stats_json, error, pause_requested, started_at, updated_at)
      VALUES (@type, @task_id, @status, @progress, @stats_json, @error, @pause_requested, @started_at, @updated_at)
      ON CONFLICT(type) DO UPDATE SET
        task_id = excluded.task_id,
        status = excluded.status,
        progress = excluded.progress,
        stats_json = excluded.stats_json,
        error = excluded.error,
        pause_requested = excluded.pause_requested,
        started_at = excluded.started_at,
        updated_at = excluded.updated_at
    `).run({
      type,
      task_id: String(task.task_id || ''),
      status: String(task.status || 'running'),
      progress: Math.max(0, Math.min(100, Math.round(Number(task.progress || 0)))),
      stats_json: jsonOrNull(task.stats),
      error: task.error ? String(task.error) : null,
      pause_requested: toDbBool(task.pause_requested),
      started_at: task.started_at || timestamp,
      updated_at: task.updated_at || timestamp,
    });
    taskLogStore.sync('technical-plan', type, String(task.task_id || ''), task.logs, task.updated_at || timestamp);
  }

  function loadTasks() {
    const rows = db.prepare('SELECT * FROM technical_plan_tasks').all();
    const tasks = {};
    for (const row of rows) {
      const field = taskTypeFields[row.type];
      if (field) tasks[field] = taskFromRow(row);
    }
    return tasks;
  }

  function loadTask(type) {
    return taskFromRow(db.prepare('SELECT * FROM technical_plan_tasks WHERE type = ?').get(type));
  }

  function loadBidItems() {
    const rows = db.prepare('SELECT * FROM technical_plan_bid_items ORDER BY sort_order ASC, item_id ASC').all();
    return rows.reduce((acc, row) => {
      acc[row.item_id] = {
        id: row.item_id,
        label: row.label,
        status: normalizeStatus(row.status, ['idle', 'running', 'success', 'error'], 'idle'),
        content: row.content || '',
        error: row.error || undefined,
      };
      return acc;
    }, {});
  }

  function getBidItemSortOrder(itemId) {
    const fullTasks = getAllBidAnalysisTasks();
    const index = fullTasks.findIndex((task) => task.id === itemId);
    return index >= 0 ? index : 9999;
  }

  function getBidItemLabel(itemId, fallbackLabel) {
    const task = getAllBidAnalysisTasks().find((item) => item.id === itemId);
    return fallbackLabel || task?.label || itemId;
  }

  function saveBidItems(tasks, mode) {
    const entries = Object.entries(tasks || {});
    if (!entries.length) {
      db.prepare('DELETE FROM technical_plan_bid_items').run();
      return;
    }

    const upsert = db.prepare(`
      INSERT INTO technical_plan_bid_items (item_id, label, status, content, error, sort_order, updated_at)
      VALUES (@item_id, @label, @status, @content, @error, @sort_order, @updated_at)
      ON CONFLICT(item_id) DO UPDATE SET
        label = excluded.label,
        status = excluded.status,
        content = excluded.content,
        error = excluded.error,
        sort_order = excluded.sort_order,
        updated_at = excluded.updated_at
    `);
    const timestamp = now();
    for (const [itemId, task] of entries) {
      upsert.run({
        item_id: itemId,
        label: getBidItemLabel(itemId, task?.label),
        status: normalizeStatus(task?.status, ['idle', 'running', 'success', 'error'], 'idle'),
        content: String(task?.content || ''),
        error: task?.error ? String(task.error) : null,
        sort_order: getBidItemSortOrder(itemId, mode),
        updated_at: task?.updated_at || timestamp,
      });
    }
  }

  function saveBidItem(item, mode) {
    const itemId = String(item?.id || '').trim();
    if (!itemId) return;
    saveBidItems({ [itemId]: item }, mode);
  }

  function upsertDerivedBidItem(itemId, content, mode) {
    const label = getBidItemLabel(itemId);
    const value = String(content || '');
    db.prepare(`
      INSERT INTO technical_plan_bid_items (item_id, label, status, content, error, sort_order, updated_at)
      VALUES (@item_id, @label, @status, @content, NULL, @sort_order, @updated_at)
      ON CONFLICT(item_id) DO UPDATE SET
        label = excluded.label,
        status = excluded.status,
        content = excluded.content,
        error = NULL,
        sort_order = excluded.sort_order,
        updated_at = excluded.updated_at
    `).run({
      item_id: itemId,
      label,
      status: value.trim() ? 'success' : 'idle',
      content: value,
      sort_order: getBidItemSortOrder(itemId, mode),
      updated_at: now(),
    });
  }

  function calculateBidProgress(mode, bidTasks, selectedTaskIds, outlineMode) {
    const selectedIds = getBidAnalysisTaskIdsForConfig(mode, selectedTaskIds, outlineMode);
    if (!selectedIds.length) return 0;
    const done = selectedIds.filter((taskId) => ['success', 'error'].includes(bidTasks[taskId]?.status)).length;
    return Math.round((done / selectedIds.length) * 100);
  }

  function loadOutlineData(meta) {
    const rows = db.prepare('SELECT * FROM technical_plan_outline_nodes ORDER BY level ASC, parent_node_id ASC, sort_order ASC').all();
    if (!rows.length) return null;

    const map = new Map();
    for (const row of rows) {
      map.set(row.node_id, {
        id: row.node_id,
        title: row.title,
        description: row.description || '',
        content_mode: row.content_mode || undefined,
        rule_basis: row.rule_basis || undefined,
        source_requirement_id: row.source_requirement_id || undefined,
        source_requirement_title: row.source_requirement_title || undefined,
        knowledge_item_ids: safeJsonParse(row.knowledge_item_ids_json, undefined),
        content: row.content || '',
        children: [],
      });
    }

    const roots = [];
    for (const row of rows) {
      const item = map.get(row.node_id);
      if (!item) continue;
      if (row.parent_node_id && map.has(row.parent_node_id)) {
        map.get(row.parent_node_id).children.push(item);
      } else {
        roots.push(item);
      }
    }

    function cleanup(item) {
      if (!item.children.length) {
        delete item.children;
      } else {
        item.children.forEach(cleanup);
      }
      if (!item.knowledge_item_ids?.length) delete item.knowledge_item_ids;
      if (!item.content) delete item.content;
      return item;
    }

    return {
      outline: numberOutline(roots.map(cleanup)),
      project_name: meta.outline_project_name || undefined,
      project_overview: meta.outline_project_overview || undefined,
    };
  }

  function saveOutlineData(outlineData) {
    if (!outlineData?.outline?.length) {
      db.prepare('DELETE FROM technical_plan_outline_nodes').run();
      updateMeta({ outline_project_name: null, outline_project_overview: null });
      return;
    }

    const rows = flattenOutlineItems(outlineData.outline);
    const nextIds = new Set(rows.map((row) => row.node_id));
    const upsert = db.prepare(`
      INSERT INTO technical_plan_outline_nodes (
        node_id, parent_node_id, sort_order, level, title, description, content_mode, content_mode_note, rule_basis, source_requirement_id,
        source_requirement_title, knowledge_item_ids_json, content, created_at, updated_at
      ) VALUES (
        @node_id, @parent_node_id, @sort_order, @level, @title, @description, @content_mode, @content_mode_note, @rule_basis, @source_requirement_id,
        @source_requirement_title, @knowledge_item_ids_json, @content, @created_at, @updated_at
      ) ON CONFLICT(node_id) DO UPDATE SET
        parent_node_id = excluded.parent_node_id,
        sort_order = excluded.sort_order,
        level = excluded.level,
        title = excluded.title,
        description = excluded.description,
        content_mode = excluded.content_mode,
        content_mode_note = excluded.content_mode_note,
        rule_basis = excluded.rule_basis,
        source_requirement_id = excluded.source_requirement_id,
        source_requirement_title = excluded.source_requirement_title,
        knowledge_item_ids_json = excluded.knowledge_item_ids_json,
        content = excluded.content,
        updated_at = excluded.updated_at
    `);
    const timestamp = now();
    for (const row of rows) {
      upsert.run({ ...row, created_at: timestamp, updated_at: timestamp });
    }

    const existingIds = db.prepare('SELECT node_id FROM technical_plan_outline_nodes').all().map((row) => row.node_id);
    const deleteNode = db.prepare('DELETE FROM technical_plan_outline_nodes WHERE node_id = ?');
    for (const nodeId of existingIds) {
      if (!nextIds.has(nodeId)) deleteNode.run(nodeId);
    }

    updateMeta({
      outline_project_name: outlineData.project_name || null,
      outline_project_overview: outlineData.project_overview || null,
    });
  }

  function loadContentSections(outlineData) {
    const rows = db.prepare(`
      SELECT s.node_id, s.status, s.error, s.updated_at, n.title, n.content
      FROM technical_plan_content_sections s
      JOIN technical_plan_outline_nodes n ON n.node_id = s.node_id
    `).all();
    const sections = rows.reduce((acc, row) => {
      acc[row.node_id] = {
        id: row.node_id,
        title: row.title || '未命名章节',
        status: normalizeStatus(row.status, ['idle', 'running', 'success', 'error'], 'idle'),
        content: row.content || '',
        error: row.error || undefined,
        updated_at: row.updated_at || undefined,
      };
      return acc;
    }, {});

    for (const item of collectLeafItems(outlineData?.outline || [])) {
      if (!sections[item.id] && item.content?.trim()) {
        sections[item.id] = {
          id: item.id,
          title: item.title || '未命名章节',
          status: 'success',
          content: item.content,
        };
      }
    }

    return sections;
  }

  function saveContentSections(sections) {
    const entries = Object.entries(sections || {});
    if (!entries.length) {
      db.prepare('DELETE FROM technical_plan_content_sections').run();
      return;
    }

    const nextIds = new Set(entries.map(([nodeId]) => nodeId));
    const upsert = db.prepare(`
      INSERT INTO technical_plan_content_sections (node_id, status, error, updated_at)
      VALUES (@node_id, @status, @error, @updated_at)
      ON CONFLICT(node_id) DO UPDATE SET
        status = excluded.status,
        error = excluded.error,
        updated_at = excluded.updated_at
    `);
    const updateContent = db.prepare('UPDATE technical_plan_outline_nodes SET content = @content, updated_at = @updated_at WHERE node_id = @node_id');
    const timestamp = now();
    for (const [nodeId, section] of entries) {
      upsert.run({
        node_id: nodeId,
        status: normalizeStatus(section?.status, ['idle', 'running', 'success', 'error'], 'idle'),
        error: section?.error ? String(section.error) : null,
        updated_at: section?.updated_at || timestamp,
      });
      if (hasOwn(section, 'content')) {
        updateContent.run({ node_id: nodeId, content: String(section.content || ''), updated_at: timestamp });
      }
    }

    const deleteSection = db.prepare('DELETE FROM technical_plan_content_sections WHERE node_id = ?');
    for (const row of db.prepare('SELECT node_id FROM technical_plan_content_sections').all()) {
      if (!nextIds.has(row.node_id)) deleteSection.run(row.node_id);
    }
  }

  function loadContentPlans() {
    return db.prepare('SELECT * FROM technical_plan_content_plans').all().reduce((acc, row) => {
      const storedPlan = safeJsonParse(row.plan_json, null);
      if (storedPlan?.plan && Number(storedPlan.plan_version) > 0) {
        acc[row.node_id] = {
          plan_version: Number(storedPlan.plan_version),
          plan: storedPlan.plan,
          ...(storedPlan.table_requirement ? { table_requirement: storedPlan.table_requirement } : {}),
          updated_at: row.updated_at || undefined,
        };
      }
      return acc;
    }, {});
  }

  function normalizeGlobalFactGroups(groups) {
    const seen = new Set();
    return (Array.isArray(groups) ? groups : []).map((group, index) => {
      const title = String(group?.title || '').trim();
      const content = String(group?.content || '').trim();
      if (!title || !content) return null;
      let id = normalizeGlobalFactId(group?.id || group?.group_id || title, index);
      let suffix = 2;
      while (seen.has(id)) {
        id = `${id}_${suffix}`;
        suffix += 1;
      }
      seen.add(id);
      return {
        id,
        title,
        content,
        updated_at: group?.updated_at || group?.updatedAt || now(),
      };
    }).filter(Boolean);
  }

  function loadGlobalFacts() {
    return db.prepare('SELECT * FROM technical_plan_global_fact_groups ORDER BY sort_order ASC, group_id ASC').all().map((row) => ({
      id: row.group_id,
      title: row.title,
      content: row.content || '',
      updated_at: row.updated_at || undefined,
    }));
  }

  function replaceGlobalFacts(groups) {
    const normalized = normalizeGlobalFactGroups(groups);
    db.prepare('DELETE FROM technical_plan_global_fact_groups').run();
    if (!normalized.length) return;

    const insert = db.prepare(`
      INSERT INTO technical_plan_global_fact_groups (group_id, title, content, sort_order, created_at, updated_at)
      VALUES (@group_id, @title, @content, @sort_order, @created_at, @updated_at)
    `);
    const timestamp = now();
    normalized.forEach((group, index) => insert.run({
      group_id: group.id,
      title: group.title,
      content: group.content,
      sort_order: index,
      created_at: timestamp,
      updated_at: group.updated_at || timestamp,
    }));
  }

  function saveContentPlans(plans) {
    const entries = Object.entries(plans || {}).filter(([, value]) => value?.plan && Number(value.plan_version) > 0);
    if (!entries.length) {
      db.prepare('DELETE FROM technical_plan_content_plans').run();
      return;
    }

    const nextIds = new Set(entries.map(([nodeId]) => nodeId));
    const upsert = db.prepare(`
      INSERT INTO technical_plan_content_plans (node_id, plan_json, updated_at)
      VALUES (@node_id, @plan_json, @updated_at)
      ON CONFLICT(node_id) DO UPDATE SET
        plan_json = excluded.plan_json,
        updated_at = excluded.updated_at
    `);
    const timestamp = now();
    for (const [nodeId, value] of entries) {
      if (!value?.plan) continue;
      upsert.run({
        node_id: nodeId,
        plan_json: JSON.stringify({
          plan_version: Number(value.plan_version),
          plan: value.plan,
          ...(value.table_requirement ? { table_requirement: value.table_requirement } : {}),
        }),
        updated_at: value.updated_at || timestamp,
      });
    }

    const deletePlan = db.prepare('DELETE FROM technical_plan_content_plans WHERE node_id = ?');
    for (const row of db.prepare('SELECT node_id FROM technical_plan_content_plans').all()) {
      if (!nextIds.has(row.node_id)) deletePlan.run(row.node_id);
    }
  }

  const updateGeneratedContent = db.prepare('UPDATE technical_plan_outline_nodes SET content = ?, updated_at = ? WHERE node_id = ?');
  const upsertGeneratedSection = db.prepare(`
    INSERT INTO technical_plan_content_sections (node_id, status, error, updated_at)
    VALUES (@node_id, @status, @error, @updated_at)
    ON CONFLICT(node_id) DO UPDATE SET
      status = excluded.status,
      error = excluded.error,
      updated_at = excluded.updated_at
  `);
  const upsertGeneratedPlan = db.prepare(`
    INSERT INTO technical_plan_content_plans (node_id, plan_json, updated_at)
    VALUES (@node_id, @plan_json, @updated_at)
    ON CONFLICT(node_id) DO UPDATE SET
      plan_json = excluded.plan_json,
      updated_at = excluded.updated_at
  `);
  function saveContentGenerationItemFields({ nodeId, section, storedPlan, runtime }) {
    const timestamp = now();
    if (section) {
      updateGeneratedContent.run(String(section.content || ''), timestamp, nodeId);
      upsertGeneratedSection.run({
        node_id: nodeId,
        status: normalizeStatus(section.status, ['idle', 'running', 'success', 'error'], 'idle'),
        error: section.error ? String(section.error) : null,
        updated_at: section.updated_at || timestamp,
      });
    }
    if (storedPlan) {
      upsertGeneratedPlan.run({
        node_id: nodeId,
        plan_json: JSON.stringify({
          plan_version: Number(storedPlan.plan_version),
          plan: storedPlan.plan,
          ...(storedPlan.table_requirement ? { table_requirement: storedPlan.table_requirement } : {}),
        }),
        updated_at: storedPlan.updated_at || timestamp,
      });
    }
    if (runtime !== undefined) {
      updateMeta({ content_generation_runtime_json: jsonOrNull(runtime) });
    }
  }

  function clearDownstreamFromTender(wordChanges) {
    stageContentWordRemoval(wordChanges);
    deleteOutlineAgentTask();
    deleteGlobalFactsAgentTask();
    db.prepare('DELETE FROM technical_plan_tasks').run();
    db.prepare('DELETE FROM technical_plan_bid_items').run();
    db.prepare('DELETE FROM technical_plan_outline_nodes').run();
    db.prepare('DELETE FROM technical_plan_global_fact_groups').run();
    clearOriginalOutlineRuntime();
    clearAppendixSpecs();
    writeGenerationConfig(createDefaultGenerationConfig(configStore.load().technical_plan_default_export_template_id));
    updateMeta({
      step: 'document-analysis',
      outline_word_control_snapshot_json: null,
      outline_project_name: null,
      outline_project_overview: null,
      content_generation_runtime_json: null,
      pending_tender_markdown_path: null,
      pending_tender_file_name: null,
      pending_tender_parser_label: null,
      pending_tender_sections_json: null,
      pending_tender_total_declared: null,
      pending_tender_created_at: null,
      bid_section_auto_result_json: null,
      bid_sections_json: null,
      bid_section_extraction_status: 'idle',
      bid_section_extraction_error: null,
      selected_section_id: null,
      selected_section_title: null,
      dark_bid_mode: null,
      dark_bid_source_hash: null,
    });
    notifyAgentWorkspaceChange({ force: true });
  }

  function clearDownstreamFromBidSectionChange(wordChanges) {
    stageContentWordRemoval(wordChanges);
    clearBidTemplate();
    deleteOutlineAgentTask();
    deleteGlobalFactsAgentTask();
    db.prepare('DELETE FROM technical_plan_tasks').run();
    db.prepare('DELETE FROM technical_plan_bid_items').run();
    db.prepare('DELETE FROM technical_plan_outline_nodes').run();
    db.prepare('DELETE FROM technical_plan_global_fact_groups').run();
    clearOriginalOutlineRuntime();
    clearAppendixSpecs();
    updateMeta({
      step: 'bid-analysis',
      content_generation_runtime_json: null,
      outline_word_control_snapshot_json: null,
      outline_project_name: null,
      outline_project_overview: null,
      dark_bid_mode: null,
      dark_bid_source_hash: null,
    });
    notifyAgentWorkspaceChange({ force: true });
  }

  function clearContentGenerationState(wordChanges) {
    clearDocumentAdjustment();
    stageContentWordRemoval(wordChanges);
    stageBusinessTemplateReset(wordChanges);
    clearContentPersistentTasks();
    clearContentBodyDir();
    db.prepare("UPDATE technical_plan_outline_nodes SET content = '', updated_at = ?").run(now());
    db.prepare('DELETE FROM technical_plan_content_sections').run();
    db.prepare('DELETE FROM technical_plan_content_plans').run();
    db.prepare("DELETE FROM technical_plan_tasks WHERE type = 'content-generation'").run();
    updateMeta({ content_generation_runtime_json: null });
  }

  function loadOutlinePersistenceSnapshot() {
    return {
      nodes: db.prepare('SELECT node_id, parent_node_id, content FROM technical_plan_outline_nodes').all().reduce((acc, row) => {
        acc[row.node_id] = { content: row.content || '', parentId: row.parent_node_id };
        return acc;
      }, {}),
      sections: db.prepare('SELECT node_id, status, error, updated_at FROM technical_plan_content_sections').all(),
      plans: db.prepare('SELECT node_id, plan_json, updated_at FROM technical_plan_content_plans').all(),
    };
  }

  function assertOutlineMutationAllowed(reason) {
    const task = db.prepare("SELECT status FROM technical_plan_tasks WHERE type = 'content-generation'").get();
    if (['running', 'pausing', 'paused'].includes(task?.status)) {
      throw new Error('正文生成任务正在运行或暂停中，请结束后再尝试调整目录');
    }
    // 启用 AI 调整后只允许排序；整目录替换会清空正文并退出 AI 调整。
    if (!['sort', 'replace'].includes(reason) && isDocumentAdjustmentEnabled()) {
      throw new Error('已启用 AI 调整，目录修改请通过 AI 调整完成；如需手动调整，请先重置正文阶段');
    }
    assertRulePageCompileIdle('调整目录');
  }

  // 规则和页码按目录编制：清除编制结果、运行时及正文任务统计中的状态和编制会话，变为待编制。
  function resetRulePageState(wordChanges) {
    stageRulePageReset(wordChanges);
    const runtime = safeJsonParse(readMetaRow().content_generation_runtime_json, null);
    if (runtime?.rule_page) {
      const { rule_page: _rulePage, ...rest } = runtime;
      updateMeta({ content_generation_runtime_json: JSON.stringify(rest) });
    }
    // 保留的正文任务统计里也有编制状态，一并清除，避免页面回退到旧的已编制状态。
    const taskStats = safeJsonParse(db.prepare("SELECT stats_json FROM technical_plan_tasks WHERE type = 'content-generation'").get()?.stats_json, null);
    if (taskStats?.content?.rule_page) {
      const { rule_page: _taskRulePage, ...content } = taskStats.content;
      db.prepare("UPDATE technical_plan_tasks SET stats_json = ? WHERE type = 'content-generation'").run(JSON.stringify({ ...taskStats, content }));
    }
  }

  // AI 调整改变目录结构后使规则和页码失效，由调整结束后的重新编制补齐。
  function invalidateRulePage() {
    createContentWordTransaction(resetRulePageState)();
    agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:rule-page`);
  }

  // 正文页“重新编制”单独运行时，目录变更和全局事实保存会清掉它正在写的结果与会话，须等编制结束；应用重启后中断的编制已转为 error。
  function assertRulePageCompileIdle(action) {
    const task = db.prepare("SELECT status FROM technical_plan_tasks WHERE type = 'rule-page-compile'").get();
    if (['running', 'pausing', 'paused'].includes(task?.status)) {
      throw new Error(`规则和页码正在编制，请结束后再${action}`);
    }
  }

  function shouldClearSavedNode({ clearAll, id, affectedIds }) {
    return clearAll || affectedIds.has(id);
  }

  function buildOutlineWithPersistedContent(outlineData, { snapshot, affectedIds, clearAll }) {
    if (!outlineData?.outline?.length) return outlineData;
    return {
      ...outlineData,
      outline: mapOutlineItems(outlineData.outline, (item) => {
        const id = item.id;
        const clearContent = shouldClearSavedNode({ clearAll, id, affectedIds });
        const oldContent = snapshot.nodes[id]?.content;
        return {
          ...item,
          content: clearContent ? '' : String(oldContent ?? item?.content ?? ''),
        };
      }),
    };
  }

  function restoreRetainedContentRows({ snapshot, affectedIds, nextIds, clearAll }) {
    db.prepare('DELETE FROM technical_plan_content_sections').run();
    db.prepare('DELETE FROM technical_plan_content_plans').run();

    if (clearAll || !nextIds.size) return;

    const insertSection = db.prepare(`
      INSERT INTO technical_plan_content_sections (node_id, status, error, updated_at)
      VALUES (@node_id, @status, @error, @updated_at)
    `);
    const seenSections = new Set();
    for (const row of snapshot.sections) {
      const id = row.node_id;
      if (!id || !nextIds.has(id) || seenSections.has(id)) continue;
      if (shouldClearSavedNode({ clearAll, id, affectedIds })) continue;
      seenSections.add(id);
      insertSection.run({
        node_id: id,
        status: normalizeStatus(row.status, ['idle', 'running', 'success', 'error'], 'idle'),
        error: row.error || null,
        updated_at: row.updated_at || now(),
      });
    }

    const insertPlan = db.prepare(`
      INSERT INTO technical_plan_content_plans (node_id, plan_json, updated_at)
      VALUES (@node_id, @plan_json, @updated_at)
    `);
    const seenPlans = new Set();
    for (const row of snapshot.plans) {
      const id = row.node_id;
      if (!id || !nextIds.has(id) || seenPlans.has(id)) continue;
      if (shouldClearSavedNode({ clearAll, id, affectedIds })) continue;
      if (!row.plan_json) continue;
      seenPlans.add(id);
      insertPlan.run({
        node_id: id,
        plan_json: row.plan_json,
        updated_at: row.updated_at || now(),
      });
    }
  }

  // 将正文文件移动与数据库修改放在同一业务操作中，提交失败时逆序恢复文件。
  function createContentWordTransaction(callback) {
    const transaction = db.transaction(callback);
    return (...args) => {
      const changes = { moves: [], removed: [], created: [] };
      let result;
      try {
        result = transaction(changes, ...args);
      } catch (error) {
        const restoreErrors = [];
        // 先删除本次新建的文件，腾出原位置再恢复暂存文件。
        for (const created of changes.created.reverse()) {
          try {
            fs.rmSync(created, { force: true });
          } catch (restoreError) {
            restoreErrors.push(restoreError);
          }
        }
        for (const [source, target] of changes.moves.reverse()) {
          try {
            if (fs.existsSync(source)) throw new Error(`恢复正文文件时原位置被占用：${source}`);
            fs.renameSync(target, source);
          } catch (restoreError) {
            restoreErrors.push(restoreError);
          }
        }
        if (restoreErrors.length) throw new AggregateError([error, ...restoreErrors], '正文变更失败，部分正文文件未能恢复，请保留目录中的临时文件。');
        throw error;
      }
      // 到此数据库已提交，暂存文件已失效且不能再按小节 ID 读取。
      for (const temporary of changes.removed) fs.unlinkSync(temporary);
      return result;
    };
  }

  // 先移出正式文件名；复用事务的回滚和提交后清理，HTML 与 Word 一致失效。
  function stageContentFileRemoval(changes, source) {
    if (!fs.existsSync(source)) return;
    const temporary = path.join(path.dirname(source), `__content_word_${crypto.randomUUID()}.tmp`);
    fs.renameSync(source, temporary);
    changes.moves.push([source, temporary]);
    changes.removed.push(temporary);
  }

  // 只暂存小节 Word，绝不按 *.docx 清空业务目录中的投标模板或原件。
  function stageContentWordRemoval(changes, sectionIds) {
    const directory = getTechnicalPlanDir(app);
    let files;
    if (sectionIds) {
      files = [...sectionIds].map(id => `${encodeURIComponent(id)}.docx`);
    } else {
      files = db.prepare('SELECT node_id FROM technical_plan_outline_nodes').all()
        .map(row => `${encodeURIComponent(row.node_id)}.docx`);
    }
    for (const file of files) {
      stageContentFileRemoval(changes, path.join(directory, file));
    }
  }

  // 与目录正文使用同一失效范围，稳定 ID 无需给有效文件换名。
  function reconcileContentWords(changes, { snapshot, affectedIds, nextIds, clearAll }) {
    if (clearAll) {
      stageContentWordRemoval(changes);
      return;
    }
    // 被删节点的文件允许留存；仍在目录中的身份变化节点才需要清空。
    const removed = Object.keys(snapshot.nodes).filter(id => nextIds.has(id) && affectedIds.has(id));
    stageContentWordRemoval(changes, removed);
    if (removed.length) {
      const contentBodyDir = getTechnicalPlanContentBodyDir(app);
      for (const id of removed) {
        stageContentFileRemoval(changes, path.join(contentBodyDir, '正文', `${encodeURIComponent(id)}.html`));
      }
    }
  }

  // 排序只更新位置，不修改节点身份、正文及任务中的引用。
  function saveSortedOutline(outlineData) {
    const updateNode = db.prepare(`
      UPDATE technical_plan_outline_nodes
      SET parent_node_id = @parent_node_id, sort_order = @sort_order, level = @level, updated_at = @updated_at
      WHERE node_id = @node_id
    `);
    const timestamp = now();
    flattenOutlineItems(outlineData.outline).forEach(row => updateNode.run({ ...row, updated_at: timestamp }));
    updateMeta({
      outline_project_name: outlineData.project_name || null,
      outline_project_overview: outlineData.project_overview || null,
    });
  }

  function applyPartial(partial, wordChanges) {
    ensureMetaRow();
    const metaUpdates = {};
    const generationConfigPatch = {};
    const invalidatesContentGeneration = partial.invalidateContentGeneration === true;

    if (hasOwn(partial, 'step') && isValidStep(partial.step)) metaUpdates.step = partial.step;
    if (hasOwn(partial, 'bidAnalysisMode')) generationConfigPatch.bidAnalysisMode = partial.bidAnalysisMode;
    if (hasOwn(partial, 'bidAnalysisSelectedTaskIds')) generationConfigPatch.bidAnalysisSelectedTaskIds = partial.bidAnalysisSelectedTaskIds;
    if (hasOwn(partial, 'bidSectionMode')) generationConfigPatch.bidSectionMode = partial.bidSectionMode;
    if (hasOwn(partial, 'bidSectionAutoMode')) {
      metaUpdates.bid_section_auto_result_json = JSON.stringify({
        originalHash: readMetaRow().tender_original_markdown_hash,
        mode: partial.bidSectionAutoMode,
      });
    }
    if (hasOwn(partial, 'bidSections')) metaUpdates.bid_sections_json = jsonOrNull(normalizeBidSections(partial.bidSections));
    if (hasOwn(partial, 'bidSectionExtractionStatus')) metaUpdates.bid_section_extraction_status = normalizeBidSectionExtractionStatus(partial.bidSectionExtractionStatus);
    if (hasOwn(partial, 'bidSectionExtractionError')) metaUpdates.bid_section_extraction_error = partial.bidSectionExtractionError ? String(partial.bidSectionExtractionError) : null;
    if (hasOwn(partial, 'darkBidMode')) metaUpdates.dark_bid_mode = normalizeDarkBidMode(partial.darkBidMode);
    if (hasOwn(partial, 'darkBidSourceHash')) metaUpdates.dark_bid_source_hash = partial.darkBidSourceHash ? String(partial.darkBidSourceHash) : null;
    if (hasOwn(partial, 'outlineMode')) generationConfigPatch.outlineMode = partial.outlineMode;
    if (hasOwn(partial, 'outlineExpansionMode')) generationConfigPatch.outlineExpansionMode = partial.outlineExpansionMode;
    if (hasOwn(partial, 'globalFactsMode')) generationConfigPatch.globalFactsMode = partial.globalFactsMode;
    if (hasOwn(partial, 'outlineWordControlOptions')) generationConfigPatch.outlineWordControlOptions = partial.outlineWordControlOptions;
    if (hasOwn(partial, 'referenceKnowledgeDocumentIds')) generationConfigPatch.referenceKnowledgeDocumentIds = partial.referenceKnowledgeDocumentIds;
    if (hasOwn(partial, 'exportTemplateScope')) generationConfigPatch.exportTemplateScope = partial.exportTemplateScope;
    if (hasOwn(partial, 'unifyHeadingNumbering')) generationConfigPatch.unifyHeadingNumbering = partial.unifyHeadingNumbering;
    if (hasOwn(partial, 'contentGenerationOptions')) generationConfigPatch.contentGenerationOptions = partial.contentGenerationOptions;
    if (hasOwn(partial, 'outlineWordControlSnapshot')) {
      metaUpdates.outline_word_control_snapshot_json = partial.outlineWordControlSnapshot === undefined || partial.outlineWordControlSnapshot === null
        ? null
        : JSON.stringify(normalizeOutlineWordControlOptions(partial.outlineWordControlSnapshot));
    }
    if (!invalidatesContentGeneration && hasOwn(partial, 'contentGenerationRuntime')) metaUpdates.content_generation_runtime_json = jsonOrNull(partial.contentGenerationRuntime);

    if (Object.keys(metaUpdates).length) updateMeta(metaUpdates);

    const generationConfig = Object.keys(generationConfigPatch).length
      ? updateGenerationConfig(generationConfigPatch)
      : loadGenerationConfig();
    const nextBidMode = generationConfig.bidAnalysisMode;
    if (hasOwn(partial, 'bidAnalysisTasks')) saveBidItems(partial.bidAnalysisTasks, nextBidMode);
    if (hasOwn(partial, 'bidAnalysisItem')) saveBidItem(partial.bidAnalysisItem, nextBidMode);
    if (hasOwn(partial, 'projectOverview')) upsertDerivedBidItem('projectOverview', partial.projectOverview, nextBidMode);
    if (hasOwn(partial, 'techRequirements')) upsertDerivedBidItem('techRequirements', partial.techRequirements, nextBidMode);
    if (hasOwn(partial, 'globalFacts')) {
      replaceGlobalFacts(partial.globalFacts);
    }

    if (invalidatesContentGeneration) clearContentGenerationState(wordChanges);

    for (const [field, type] of Object.entries(taskFieldTypes)) {
      if (invalidatesContentGeneration && field === 'contentGenerationTask') continue;
      if (hasOwn(partial, field)) saveTask(type, partial[field]);
    }

    if (hasOwn(partial, 'outlineData')) {
      if (!partial.outlineData?.outline?.length) stageContentWordRemoval(wordChanges);
      if (partial.outlineData === null) {
        db.prepare('DELETE FROM technical_plan_outline_nodes').run();
        clearAppendixSpecs();
        updateMeta({
          outline_project_name: null,
          outline_project_overview: null,
          outline_word_control_snapshot_json: null,
        });
      } else {
        saveOutlineData(partial.outlineData);
        if (!partial.outlineData?.outline?.length) {
          updateMeta({ outline_word_control_snapshot_json: null });
        }
      }
    }

    if (!invalidatesContentGeneration && hasOwn(partial, 'contentGenerationSections')) saveContentSections(partial.contentGenerationSections);
    if (!invalidatesContentGeneration && hasOwn(partial, 'contentGenerationPlans')) saveContentPlans(partial.contentGenerationPlans);
    if (hasOwn(partial, 'contentGenerationItem')) saveContentGenerationItemFields(partial.contentGenerationItem);
  }

  function loadTechnicalPlan() {
    const meta = readMetaRow();
    const generationConfig = loadGenerationConfig();
    const bidAnalysisMode = generationConfig.bidAnalysisMode;
    const bidAnalysisSelectedTaskIds = generationConfig.bidAnalysisSelectedTaskIds;
    const bidAnalysisTasks = loadBidItems();
    const outlineData = loadOutlineData(meta);
    const tasks = loadTasks();
    const bidSections = normalizeBidSections(safeJsonParse(meta.bid_sections_json, []));
    const autoResult = safeJsonParse(meta.bid_section_auto_result_json, null);
    const tenderFiles = loadTenderSourceFiles(meta);
    const tenderFile = meta.tender_markdown_path ? {
      fileName: meta.tender_file_name || '技术方案招标文件',
      markdownPath: meta.tender_markdown_path,
      markdownChars: Number(meta.tender_markdown_chars || 0),
      contentHash: meta.tender_markdown_hash || '',
      originalMarkdownPath: meta.tender_original_markdown_path || meta.tender_markdown_path,
      originalMarkdownChars: Number(meta.tender_original_markdown_chars || meta.tender_markdown_chars || 0),
      originalContentHash: meta.tender_original_markdown_hash || '',
      parserLabel: meta.tender_parser_label || undefined,
      importedAt: meta.tender_imported_at || undefined,
      selectedSectionId: meta.selected_section_id || undefined,
      selectedSectionTitle: meta.selected_section_title || undefined,
      updatedAt: meta.updated_at,
    } : null;
    const originalPlanFile = meta.original_plan_markdown_path ? {
      fileName: meta.original_plan_file_name || '原方案',
      markdownPath: meta.original_plan_markdown_path,
      markdownChars: Number(meta.original_plan_markdown_chars || 0),
      contentHash: meta.original_plan_markdown_hash || '',
      parserLabel: meta.original_plan_parser_label || undefined,
      importedAt: meta.original_plan_imported_at || undefined,
      updatedAt: meta.updated_at,
    } : null;
    const pricedBoqFile = meta.priced_boq_markdown_path ? {
      fileName: meta.priced_boq_file_name || '已标价工程量清单',
      markdownPath: meta.priced_boq_markdown_path,
      markdownChars: Number(meta.priced_boq_markdown_chars || 0),
      contentHash: meta.priced_boq_markdown_hash || '',
      parserLabel: meta.priced_boq_parser_label || undefined,
      sourcePath: meta.priced_boq_source_path || undefined,
      sourceKind: meta.priced_boq_source_kind === 'pdf' || meta.priced_boq_source_kind === 'docx'
        ? meta.priced_boq_source_kind
        : undefined,
      importedAt: meta.priced_boq_imported_at || undefined,
      updatedAt: meta.updated_at,
    } : null;
    const bidTemplateExists = hasBidTemplate();

    return {
      ...initialState,
      step: isValidStep(meta.step) ? meta.step : 'document-analysis',
      documentAdjustmentEnabled: Boolean(meta.document_adjustment_enabled_at),
      tenderFile,
      tenderFiles,
      originalPlanFile,
      pricedBoqFile,
      darkBidMode: normalizeDarkBidMode(meta.dark_bid_mode)
        && Boolean(meta.tender_markdown_hash)
        && meta.dark_bid_source_hash === meta.tender_markdown_hash
        ? normalizeDarkBidMode(meta.dark_bid_mode)
        : null,
      darkBidSourceHash: meta.dark_bid_source_hash || null,
      projectOverview: bidAnalysisTasks.projectOverview?.status === 'success' ? bidAnalysisTasks.projectOverview.content : '',
      techRequirements: bidAnalysisTasks.techRequirements?.status === 'success' ? bidAnalysisTasks.techRequirements.content : '',
      bidAnalysisMode,
      bidAnalysisSelectedTaskIds,
      bidAnalysisTasks,
      bidAnalysisProgress: calculateBidProgress(bidAnalysisMode, bidAnalysisTasks, bidAnalysisSelectedTaskIds, generationConfig.outlineMode),
      bidSectionMode: generationConfig.bidSectionMode,
      bidSectionAutoEnabled: generationConfig.bidSectionAutoEnabled,
      bidSectionAutoMode: autoResult && autoResult.originalHash === meta.tender_original_markdown_hash ? autoResult.mode : null,
      bidSections,
      bidSectionExtractionStatus: normalizeBidSectionExtractionStatus(meta.bid_section_extraction_status),
      bidSectionExtractionError: meta.bid_section_extraction_error || undefined,
      outlineMode: generationConfig.outlineMode,
      outlineExpansionMode: generationConfig.outlineExpansionMode,
      globalFactsMode: generationConfig.globalFactsMode,
      outlineWordControlOptions: generationConfig.outlineWordControlOptions,
      outlineWordControlSnapshot: meta.outline_word_control_snapshot_json
        ? normalizeOutlineWordControlOptions(safeJsonParse(meta.outline_word_control_snapshot_json, defaultOutlineWordControlOptions))
        : undefined,
      referenceKnowledgeDocumentIds: generationConfig.referenceKnowledgeDocumentIds,
      ...tasks,
      globalFacts: loadGlobalFacts(),
      exportTemplateId: generationConfig.exportTemplateId,
      exportTemplateScope: generationConfig.exportTemplateScope,
      unifyHeadingNumbering: generationConfig.unifyHeadingNumbering,
      contentGenerationOptions: generationConfig.contentGenerationOptions,
      contentGenerationRuntime: safeJsonParse(meta.content_generation_runtime_json, undefined),
      bidTemplateExists,
      // 正文页据此判断非纯 HTML 小节是否有可预览的有效商务模版章节。
      bidTemplateChapterIds: bidTemplateExists
        ? collectActiveBidTemplateChapterIds(readBidTemplateChapterMetadata(), outlineData?.outline)
        : [],
      contentGenerationSections: loadContentSections(outlineData),
      contentGenerationPlans: loadContentPlans(),
      outlineData,
    };
  }

  const updateTechnicalPlanTransaction = createContentWordTransaction((wordChanges, partial) => {
    applyPartial(partial || {}, wordChanges);
  });

  // 应用技术方案局部更新，但不重新加载完整工作区状态。
  function updateTechnicalPlanWithoutReload(partial) {
    updateTechnicalPlanTransaction(partial || {});
    // 正文与任务状态提交后再回收；普通进度和编排更新不扫描图片目录。
    const contentChanged = hasOwn(partial, 'outlineData') || partial.invalidateContentGeneration === true
      || Boolean(partial.contentGenerationItem?.section)
      || Object.values(partial.contentGenerationSections || {}).some(section => hasOwn(section, 'content'));
    const taskSettled = Object.keys(taskFieldTypes).some(field => hasOwn(partial, field)
      && (!partial[field] || ['success', 'error', 'idle'].includes(partial[field].status)));
    if (contentChanged || taskSettled) cleanupOriginalImageBatches();
    const deletedAgentSessions = hasOwn(partial, 'outlineData') && partial.outlineData === null;
    const contentPlanningChanged = hasOwn(partial, 'contentGenerationPlans') || partial.invalidateContentGeneration === true;
    if (deletedAgentSessions) {
      deleteOutlineAgentTask();
      deleteGlobalFactsAgentTask();
    }
    if (deletedAgentSessions || contentPlanningChanged || hasOwn(partial, 'step') || hasOwn(partial, 'outlineData') || hasOwn(partial, 'globalFacts')) {
      notifyAgentWorkspaceChange({ force: deletedAgentSessions || contentPlanningChanged });
    }
  }

  function updateTechnicalPlan(partial) {
    updateTechnicalPlanWithoutReload(partial);
  }

  function updateStep(step) {
    return updateTechnicalPlan({ step });
  }

  // 局部保存统一生成配置；普通配置只更新存储，标段变化继续沿用现有下游清理规则。
  function saveGenerationConfig(partial = {}) {
    let saved;
    let sectionModeChanged = false;
    const transaction = createContentWordTransaction((wordChanges) => {
      const current = loadGenerationConfig();
      const nextSectionMode = hasOwn(partial, 'bidSectionMode')
        ? normalizeBidSectionMode(partial.bidSectionMode)
        : current.bidSectionMode;
      sectionModeChanged = nextSectionMode !== current.bidSectionMode;

      if (sectionModeChanged) {
        clearDownstreamFromBidSectionChange(wordChanges);
        resetTenderWorkingCopyToOriginal();
        updateMeta({
          bid_sections_json: null,
          bid_section_extraction_status: 'idle',
          bid_section_extraction_error: null,
          selected_section_id: null,
          selected_section_title: null,
        });
      }

      saved = updateGenerationConfig(partial);
    });
    transaction();
    if (sectionModeChanged) cleanupOriginalImageBatches();
    return saved;
  }

  function resetTenderWorkingCopyToOriginal() {
    const originalMarkdown = readOriginalTenderMarkdown().trim();
    if (!originalMarkdown) {
      return;
    }
    writeMarkdownFile(tenderMarkdownPath, originalMarkdown, 'tender');
    updateMeta({
      tender_markdown_path: tenderMarkdownRelativePath,
      tender_markdown_hash: stableHash(originalMarkdown),
      tender_markdown_chars: originalMarkdown.length,
    });
  }

  // 保存解析项和范围偏好；选择自动时保留当前生效模式，等后台判定。
  function saveBidAnalysisConfig({ mode, selectedTaskIds, bidSectionMode, bidSectionAutoEnabled } = {}) {
    const config = normalizeBidAnalysisConfig(mode, selectedTaskIds, loadGenerationConfig().outlineMode);
    saveGenerationConfig({
      bidAnalysisMode: config.mode,
      bidAnalysisSelectedTaskIds: config.selectedTaskIds,
      ...(bidSectionAutoEnabled === undefined ? {} : { bidSectionAutoEnabled }),
      ...(bidSectionMode === undefined ? {} : { bidSectionMode }),
    });
  }

  function prepareBidSectionExtraction() {
    const transaction = createContentWordTransaction((wordChanges) => {
      clearDownstreamFromBidSectionChange(wordChanges);
      resetTenderWorkingCopyToOriginal();
      updateGenerationConfig({ bidSectionMode: 'multiple' });
      updateMeta({
        bid_sections_json: null,
        bid_section_extraction_status: 'running',
        bid_section_extraction_error: null,
        selected_section_id: null,
        selected_section_title: null,
      });
    });
    transaction();
    cleanupOriginalImageBatches();
  }

  function saveOutline(payload) {
    const request = payload?.outlineData ? payload : { outlineData: payload, reason: 'replace' };
    const outlineData = request?.outlineData;
    const reason = normalizeOutlineSaveReason(request?.reason);
    const affectedIds = normalizeStringSet(request?.affectedNodeIds);
    const clearAll = reason === 'replace';
    const preservesContentTask = reason === 'sort' || reason === 'edit';
    const invalidatesContentTask = !preservesContentTask;
    // 规则和页码按目录编制：除排序外的目录变更都需重新编制，引用按节点 ID 记录，排序后导出时重新计算页码。
    const invalidatesRulePage = reason !== 'sort';

    let savedOutlineData = outlineData;
    const transaction = createContentWordTransaction((wordChanges) => {
      assertOutlineMutationAllowed(reason);
      if (preservesContentTask) {
        if (reason === 'edit') {
          // 编辑只更新标题和描述，保留正文、处理模式及编排。
          const updateDetails = db.prepare('UPDATE technical_plan_outline_nodes SET title = ?, description = ?, updated_at = ? WHERE node_id = ? AND (title <> ? OR description <> ?)');
          const timestamp = now();
          for (const row of flattenOutlineItems(outlineData?.outline || [])) updateDetails.run(row.title, row.description, timestamp, row.node_id, row.title, row.description);
          resetRulePageState(wordChanges);
        } else {
          saveSortedOutline(outlineData);
        }
        savedOutlineData = loadOutlineData(readMetaRow());
        return;
      }
      const snapshot = loadOutlinePersistenceSnapshot();
      const previousRuntime = safeJsonParse(readMetaRow().content_generation_runtime_json, {}) || {};
      const generationStarted = Boolean(previousRuntime.generation_started || loadTask('content-generation'));
      const rowsBeforeSave = flattenOutlineItems(outlineData?.outline || []);
      const previousParents = new Set(Object.values(snapshot.nodes).map(node => node.parentId).filter(Boolean));
      const nextParents = new Set(rowsBeforeSave.map(row => row.parent_node_id).filter(Boolean));
      const activeChapterIds = new Set(getActiveBidTemplateChapterIds(outlineData?.outline));
      const isTrackableBodyOrPendingRow = (row) => (
        isEffectiveHtmlBodyLeaf({ id: row.node_id, content_mode: row.content_mode }, activeChapterIds)
        || row.content_mode === 'unclassified'
      );
      const newLeafIds = [];
      for (const row of rowsBeforeSave) {
        const id = row.node_id;
        const wasBranch = previousParents.has(id);
        const isBranch = nextParents.has(row.node_id);
        if (wasBranch !== isBranch && snapshot.nodes[id]) affectedIds.add(id);
        if (!isBranch && isTrackableBodyOrPendingRow(row) && (!snapshot.nodes[id] || wasBranch)) newLeafIds.push(row.node_id);
      }
      const outlineToSave = buildOutlineWithPersistedContent(outlineData, { snapshot, affectedIds, clearAll });
      const nextIds = new Set(flattenOutlineItems(outlineToSave?.outline || []).map(row => row.node_id));
      reconcileContentWords(wordChanges, { snapshot, affectedIds, nextIds, clearAll });
      if (clearAll) stageBusinessTemplateReset(wordChanges);
      else stageRulePageReset(wordChanges);
      savedOutlineData = outlineToSave ? { ...outlineToSave, outline: numberOutline(outlineToSave.outline) } : outlineToSave;
      saveOutlineData(outlineToSave);
      if (!outlineToSave?.outline?.length) {
        updateMeta({ outline_word_control_snapshot_json: null });
      }
      restoreRetainedContentRows({ snapshot, affectedIds, nextIds, clearAll });
      if (invalidatesContentTask) {
        db.prepare("DELETE FROM technical_plan_tasks WHERE type = 'content-generation'").run();
        // 结构变化清除本轮进度，保留锁定及局部生成范围；完整替换则重置。
        const survivingIds = ids => (ids || []).filter(id => nextIds.has(id) && !affectedIds.has(id));
        const retainedRuntime = {
          direct_generation_item_ids: survivingIds(previousRuntime.direct_generation_item_ids),
          pending_item_ids: survivingIds(previousRuntime.pending_item_ids),
        };
        const leafIds = new Set(rowsBeforeSave.filter(row => !nextParents.has(row.node_id) && isTrackableBodyOrPendingRow(row)).map(row => row.node_id));
        const keepLeafIds = ids => [...new Set(ids)].filter(id => leafIds.has(id));
        const keepResult = id => leafIds.has(id) && !affectedIds.has(id);
        const retainedFacts = Object.fromEntries(
          Object.entries(previousRuntime.runtimeFacts || {}).filter(([, fact]) => !fact?.sourceNodeId || keepResult(fact.sourceNodeId)),
        );
        updateMeta({ content_generation_runtime_json: clearAll ? null : JSON.stringify({
          version: 2,
          generation_started: generationStarted,
          mode: 'normal',
          restored_original_source_hash: previousRuntime.restored_original_source_hash || '',
          tasks: [],
          runtimeFacts: retainedFacts,
          section_words: Object.fromEntries(Object.entries(previousRuntime.section_words || {}).filter(([id]) => keepResult(id))),
          ...(previousRuntime.html_output ? { html_output: {
            ...previousRuntime.html_output,
            word_sections: previousRuntime.html_output.word_sections.filter(section => keepResult(section.section_id)),
          } } : {}),
          phase: 'planning',
          direct_generation_item_ids: keepLeafIds([...(retainedRuntime.direct_generation_item_ids || []), ...newLeafIds]),
          pending_item_ids: keepLeafIds([...(retainedRuntime.pending_item_ids || []), ...(generationStarted ? newLeafIds : [])]),
          // 商务模版填写与 AI 小节无关，局部目录变更保留其状态；规则和页码不保留，变为待编制。
          ...(previousRuntime.business_fill ? { business_fill: previousRuntime.business_fill } : {}),
        }) });
      }
    });
    transaction();
    if (invalidatesRulePage) agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:rule-page`);
    if (invalidatesContentTask) {
      agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}flow:restore`);
      if (clearAll) {
        clearDocumentAdjustment();
        clearContentPersistentTasks();
        clearContentBodyDir();
      } else {
        cleanupOrphanContentBodyImages();
      }
      cleanupOriginalImageBatches();
    }
    const savedContentRuntime = safeJsonParse(readMetaRow().content_generation_runtime_json, undefined);
    const savedContentTask = preservesContentTask ? loadTask('content-generation') : undefined;
    return {
      outlineData: savedOutlineData,
      bidDocumentAdjustmentTask: loadTask('bid-document-adjustment'),
      contentGenerationTask: savedContentTask,
      contentGenerationRuntime: savedContentRuntime,
      contentGenerationSections: loadContentSections(savedOutlineData),
      contentGenerationPlans: loadContentPlans(),
    };
  }

  // 原子写回待分类节点的正式分类、应答依据与原文格式位置，不清除既有小节正文。
  function applyClassifiedOutlineNodes(classifiedItems = [], { appendixSpecsPatch } = {}) {
    const items = Array.isArray(classifiedItems) ? classifiedItems : [];
    let shouldClearRulePageSession = false;
    const transaction = createContentWordTransaction((wordChanges) => {
      assertOutlineMutationAllowed('edit');
      const updateClassification = db.prepare(`
        UPDATE technical_plan_outline_nodes
        SET content_mode = @content_mode, rule_basis = @rule_basis, updated_at = @updated_at
        WHERE node_id = @node_id
      `);
      const timestamp = now();
      for (const entry of items) {
        const ruleBasis = entry.content_mode === 'rule-page' && ['technical', 'business', 'both'].includes(entry.rule_basis)
          ? entry.rule_basis
          : null;
        updateClassification.run({
          node_id: entry.node_id,
          content_mode: entry.content_mode,
          rule_basis: ruleBasis,
          updated_at: timestamp,
        });
      }

      const outlineTask = loadTask('outline-generation');
      if (outlineTask) {
        const prevStats = outlineTask.stats || {};
        const nextFormatSources = { ...(prevStats.format_sources || {}) };
        const noFormatSet = new Set(Array.isArray(prevStats.no_format_node_ids) ? prevStats.no_format_node_ids : []);
        for (const entry of items) {
          if (entry.source) {
            nextFormatSources[entry.node_id] = entry.source;
            noFormatSet.delete(entry.node_id);
          } else if (entry.source === null) {
            delete nextFormatSources[entry.node_id];
            noFormatSet.add(entry.node_id);
          }
        }
        saveTask('outline-generation', {
          ...outlineTask,
          stats: {
            ...prevStats,
            format_sources: nextFormatSources,
            no_format_node_ids: [...noFormatSet],
          },
        });
      }

      const currentOutlineData = loadOutlineData(readMetaRow());
      const activeChapterIds = new Set(getActiveBidTemplateChapterIds(currentOutlineData?.outline));
      const trackableLeafIds = new Set(
        collectLeafItems(currentOutlineData?.outline || [])
          .filter((leaf) => isEffectiveHtmlBodyLeaf(leaf, activeChapterIds) || leaf.content_mode === 'unclassified')
          .map((leaf) => leaf.id),
      );
      const previousRuntime = safeJsonParse(readMetaRow().content_generation_runtime_json, null);
      if (previousRuntime && typeof previousRuntime === 'object') {
        const nextRuntime = {
          ...previousRuntime,
          ...(Array.isArray(previousRuntime.direct_generation_item_ids)
            ? { direct_generation_item_ids: previousRuntime.direct_generation_item_ids.filter((id) => trackableLeafIds.has(id)) }
            : {}),
          ...(Array.isArray(previousRuntime.pending_item_ids)
            ? { pending_item_ids: previousRuntime.pending_item_ids.filter((id) => trackableLeafIds.has(id)) }
            : {}),
        };
        updateMeta({ content_generation_runtime_json: JSON.stringify(nextRuntime) });
      }

      if (items.length > 0) {
        resetRulePageState(wordChanges);
        shouldClearRulePageSession = true;
      }

      if (appendixSpecsPatch && typeof appendixSpecsPatch === 'object' && Object.keys(appendixSpecsPatch).length > 0) {
        writeAppendixSpecs({
          ...readAppendixSpecs(),
          ...appendixSpecsPatch,
        });
      }
    });
    transaction();
    if (shouldClearRulePageSession) {
      agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:rule-page`);
    }
    const updatedMeta = readMetaRow();
    return {
      outlineData: loadOutlineData(updatedMeta),
      outlineGenerationTask: loadTask('outline-generation'),
      contentGenerationRuntime: safeJsonParse(updatedMeta.content_generation_runtime_json, undefined),
    };
  }

  function saveGlobalFacts(globalFacts) {
    const normalizedGlobalFacts = normalizeGlobalFactGroups(globalFacts);
    let savedTask;
    const transaction = createContentWordTransaction((wordChanges) => {
      assertRulePageCompileIdle('保存全局事实');
      replaceGlobalFacts(normalizedGlobalFacts);
      clearContentGenerationState(wordChanges);
      const timestamp = now();
      savedTask = {
        task_id: `manual-global-facts-${Date.now()}`,
        type: 'global-facts-generation',
        status: 'success',
        progress: 100,
        logs: ['全局事实已保存。'],
        started_at: timestamp,
        updated_at: timestamp,
      };
      saveTask('global-facts-generation', savedTask);
    });
    transaction();
    cleanupOriginalImageBatches();
    return {
      globalFacts: normalizedGlobalFacts,
      globalFactsTask: savedTask,
      contentGenerationTask: undefined,
      contentGenerationSections: {},
      contentGenerationPlans: {},
      contentGenerationRuntime: undefined,
    };
  }

  function saveContentGenerationOptions(contentGenerationOptions) {
    const saved = saveGenerationConfig({ contentGenerationOptions });
    return { contentGenerationOptions: saved.contentGenerationOptions };
  }

  async function runBeforeCommit(beforeCommit) {
    if (typeof beforeCommit === 'function') {
      await beforeCommit();
    }
  }

  // 去重后整批预转换，成功后才取消旧任务并更新项目。
  async function importTenderDocument(filePaths, options = {}) {
    if (!fileService?.importDocument) {
      throw new Error('文件导入服务尚未初始化');
    }

    const result = await fileService.importDocument({ multiple: true, filePaths });
    if (!result?.success || !result.file_content) {
      return {
        success: false,
        message: result?.message || '未导入文件',
        markdown: '',
      };
    }

    const importedDocuments = Array.isArray(result.documents) && result.documents.length ? result.documents : [result];
    const existingSourceDocuments = loadTenderSourceFiles().map((file) => {
      const markdown = String(readTenderSourceMarkdown(file.id) || '').trim();
      return markdown ? {
        file_content: markdown,
        file_name: file.fileName,
        parser_label: file.parserLabel,
        content_hash: file.contentHash || stableHash(markdown),
        pdfHasTextLayer: file.pdfHasTextLayer,
        source_docx_path: file.sourceDocxPath,
      } : null;
    }).filter(Boolean);
    const existingKeys = new Set(existingSourceDocuments.map((item) => `${item.file_name}\u0000${item.content_hash}`));
    const existingOriginalPaths = new Set(existingSourceDocuments
      .map((item) => String(item.source_docx_path || '').trim())
      .filter(Boolean)
      .map((item) => filePathKey(resolveMarkdownPath(item))));
    const addedDocuments = [];
    let skippedCount = 0;
    importedDocuments.forEach((item) => {
      const markdown = String(item.file_content || '').trim();
      if (!markdown) return;
      const fileName = item.file_name || '未命名文件';
      const key = `${fileName}\u0000${stableHash(markdown)}`;
      const sourcePath = String(item.source_path || '').trim();
      if (existingKeys.has(key) || (sourcePath && existingOriginalPaths.has(filePathKey(sourcePath)))) {
        skippedCount += 1;
        return;
      }
      existingKeys.add(key);
      addedDocuments.push(item);
    });

    if (!addedDocuments.length) {
      const messageParts = [];
      if (skippedCount > 0) messageParts.push(`已跳过 ${skippedCount} 份重复文件`);
      appendImportFailureParts(messageParts, result.errors);
      return {
        success: false,
        message: messageParts.join('，') || result.message || '未导入文件',
        markdown: '',
      };
    }

    const pdfs = addedDocuments.filter((item) => item.pdfHasTextLayer);
    const tempDir = pdfs.length ? await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'yibiao-mutool-')) : null;
    const mergedDocuments = [...existingSourceDocuments, ...addedDocuments];
    try {
      for (const [index, item] of pdfs.entries()) {
        item.convertedDocxPath = path.join(tempDir, `${index}.docx`);
        await fileService.convertTenderPdf(item.source_path, item.convertedDocxPath);
      }

      await runBeforeCommit(options.beforeCommit);
      clearBidTemplate();
      cleanupPendingTenderSelection();

      pruneTenderOriginals([
        ...existingSourceDocuments.map((item) => item.source_docx_path),
        ...addedDocuments.map((item) => item.source_path),
      ].filter(Boolean), 'import-preflight');
      for (let index = 0; index < mergedDocuments.length; index += 1) {
        const item = mergedDocuments[index];
        const sourcePath = item.convertedDocxPath || String(item.source_path || '').trim();
        if (!sourcePath || item.source_docx_path || !fileService?.persistTenderSourceDocx) continue;
        const sourceId = createTenderSourceId(item.file_name || '未命名文件', String(item.file_content || '').trim(), index);
        const relativePath = path.join(tenderOriginalsDirRelativePath, `${sourceId}.docx`).replace(/\\/g, '/');
        const destPath = resolveMarkdownPath(relativePath);
        const managedRelativePath = getManagedTenderOriginalRelativePath(sourcePath);
        if (managedRelativePath) {
          item.source_docx_path = managedRelativePath;
          tenderOriginalLogger.write('tender-original.persist.reused', { phase: 'import', source_path: sourcePath });
          continue;
        }
        tenderOriginalLogger.write('tender-original.persist.started', { phase: 'import', source_path: sourcePath, dest_path: destPath });
        try {
          const persisted = filePathKey(sourcePath) === filePathKey(destPath)
            ? true
            : await fileService.persistTenderSourceDocx(sourcePath, destPath);
          if (persisted) item.source_docx_path = relativePath;
          tenderOriginalLogger.write('tender-original.persist.completed', { phase: 'import', source_path: sourcePath, dest_path: destPath, persisted: Boolean(persisted) });
        } catch (error) {
          tenderOriginalLogger.write('tender-original.persist.failed', {
            phase: 'import',
            source_path: sourcePath,
            dest_path: destPath,
            code: error?.code,
            syscall: error?.syscall,
            error: compactLogError(error),
          });
          throw new Error(`${item.file_name || '招标文件'}：无法保存 Word 原件，${error.message || error}`);
        }
      }
    } finally {
      if (tempDir) await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
    const markdown = combineTenderMarkdown(mergedDocuments.map((item) => item.file_content));
    const fileName = mergedDocuments.length > 1 ? `${mergedDocuments.length} 份招标文件` : mergedDocuments[0].file_name || '未命名文件';
    const parserLabel = mergedDocuments.length > 1 ? null : mergedDocuments[0].parser_label || null;
    const messageParts = [`已解析 ${addedDocuments.length} 份招标文件`];
    const scans = addedDocuments.filter((item) => item.pdfHasTextLayer === false);
    if (scans.length) {
      messageParts.push(`${scans.map((item) => `《${item.file_name}》`).join('、')}未检测到有效文字层，无法提取商务模版，请上传 Word 原件或文字版 PDF`);
    }
    if (result.fallbackToLocal === true || mergedDocuments.some((item) => item.fallback_to_local)) {
      messageParts.push('当前格式已自动使用本地解析');
    }
    if (skippedCount > 0) messageParts.push(`跳过 ${skippedCount} 份重复文件`);
    appendImportFailureParts(messageParts, result.errors);

    return saveTenderMarkdownAndState(markdown, {
      fileName,
      parserLabel,
      message: messageParts.join('，'),
      fallbackToLocal: result.fallbackToLocal === true,
      resetOriginal: true,
      sourceFiles: mergedDocuments,
    });
  }

  // 移除招标文件并保留其余来源的文字层状态。
  async function removeTenderDocument(sourceId, options = {}) {
    const targetId = String(sourceId || '');
    const existingFiles = loadTenderSourceFiles();
    const remainingFiles = existingFiles.filter((file) => file.id !== targetId);
    if (!targetId || remainingFiles.length === existingFiles.length) {
      return { success: false, message: '未找到要删除的招标文件', markdown: '' };
    }

    await runBeforeCommit(options.beforeCommit);
    clearBidTemplate();
    if (!remainingFiles.length) {
      clearTenderSourceFiles('remove-last-tender');
      removeWorkspacePathSync(tenderMarkdownPath);
      removeWorkspacePathSync(tenderOriginalMarkdownPath);
      const transaction = createContentWordTransaction((wordChanges) => {
        clearDownstreamFromTender(wordChanges);
        updateMeta({
          tender_file_name: null,
          tender_markdown_path: null,
          tender_markdown_hash: null,
          tender_markdown_chars: 0,
          tender_original_markdown_path: null,
          tender_original_markdown_hash: null,
          tender_original_markdown_chars: 0,
          tender_parser_label: null,
          tender_imported_at: null,
          tender_files_json: null,
          selected_section_id: null,
          selected_section_title: null,
        });
      });
      transaction();
      cleanupOriginalImageBatches();
      return { success: true, message: '已移除招标文件', markdown: '' };
    }

    const sourceFiles = remainingFiles.map((file) => ({
      file_content: String(readTenderSourceMarkdown(file.id) || '').trim(),
      file_name: file.fileName,
      parser_label: file.parserLabel,
      pdfHasTextLayer: file.pdfHasTextLayer,
      source_docx_path: file.sourceDocxPath,
    })).filter((item) => item.file_content);
    const markdown = combineTenderMarkdown(sourceFiles.map((item) => item.file_content));
    const fileName = sourceFiles.length > 1 ? `${sourceFiles.length} 份招标文件` : sourceFiles[0]?.file_name || '未命名文件';
    const parserLabel = sourceFiles.length > 1 ? null : sourceFiles[0]?.parser_label || null;
    return saveTenderMarkdownAndState(markdown, {
      fileName,
      parserLabel,
      message: '已移除招标文件',
      resetOriginal: true,
      sourceFiles,
    });
  }

  // 定位已导入的原图，供正文 Agent 复制资源及原方案存在性检查复用。
  function resolveOriginalImagePath(reference) {
    const root = path.resolve(getImportedImagesDir(app));
    const url = new URL(reference);
    const filePath = path.resolve(root, decodeURIComponent(url.pathname.slice(1)));
    const relative = path.relative(root, filePath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(filePath)) {
      throw new Error(`原方案图片资源缺失，请重新导入原 Word：${reference}`);
    }
    return filePath;
  }

  // 校验原图资源实际存在，不触发图片下载或生成。
  function assertOriginalImageFiles(markdown) {
    for (const reference of new Set(originalImageReferences(markdown))) resolveOriginalImagePath(reference);
  }

  // 原方案或正文变化、任务结束后回收未引用批次；活动/暂停任务退出后由状态提交再次触发。
  function cleanupOriginalImageBatches() {
    if (db.prepare("SELECT 1 FROM technical_plan_tasks WHERE status IN ('running', 'pausing', 'paused') LIMIT 1").get()) return;
    const root = path.resolve(getImportedImagesDir(app));
    if (!fs.existsSync(root)) return;
    const batches = fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('technical-plan-original-'));
    if (!batches.length) return;
    const retained = new Set();
    const contents = [readOriginalPlanMarkdown(), ...db.prepare('SELECT content FROM technical_plan_outline_nodes').all().map(row => row.content)];
    for (const content of contents) {
      for (const reference of originalImageReferences(content)) retained.add(decodeURIComponent(new URL(reference).pathname.split('/')[1]));
    }
    for (const entry of batches) {
      if (retained.has(entry.name)) continue;
      const target = path.resolve(root, entry.name);
      const relative = path.relative(root, target);
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) fs.rmSync(target, { recursive: true, force: true });
    }
  }

  async function importOriginalPlanDocument(filePaths) {
    const importer = fileService?.importTechnicalPlanDocument || fileService?.importDocument;
    if (!importer) {
      throw new Error('文件导入服务尚未初始化');
    }

    const result = fileService.importTechnicalPlanDocument
      ? await fileService.importTechnicalPlanDocument('原方案', { filePaths, preserveImages: true, assetScopePrefix: 'technical-plan-original' })
      : await importer({ filePaths });
    if (!result?.success || !result.file_content) {
      return {
        success: false,
        message: result?.message || '未导入文件',
        markdown: '',
      };
    }

    const markdown = String(result.file_content || '').trim();
    assertOriginalImageFiles(markdown);
    const fileName = result.file_name || '未命名文件';
    const parserLabel = result.parser_label || null;
    const targetDir = path.dirname(originalPlanMarkdownPath);
    const tempPath = path.join(targetDir, `original-plan-${Date.now()}.tmp.md`);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(tempPath, `${markdown}\n`, 'utf-8');

    try {
      fs.renameSync(tempPath, originalPlanMarkdownPath);
      const timestamp = now();
      const transaction = db.transaction(() => {
        updateMeta({
          original_plan_file_name: fileName,
          original_plan_markdown_path: originalPlanMarkdownRelativePath,
          original_plan_markdown_hash: stableHash(markdown),
          original_plan_markdown_chars: markdown.length,
          original_plan_parser_label: parserLabel || null,
          original_plan_imported_at: timestamp,
        });
      });
      transaction();
      agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}flow:restore`);
      agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:ai-generate`);
      cleanupOriginalImageBatches();
      return {
        success: true,
        message: result.message || '原方案已导入',
        markdown,
      };
    } catch (error) {
      if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { force: true });
      throw error;
    }
  }

  async function removeOriginalPlanDocument() {
    const meta = ensureMetaRow();
    if (!meta.original_plan_markdown_path) {
      return { success: true, message: '当前没有已上传的原方案' };
    }

    const filePath = resolveMarkdownPath(meta.original_plan_markdown_path);
    const transaction = db.transaction(() => {
      updateMeta({
        original_plan_file_name: null,
        original_plan_markdown_path: null,
        original_plan_markdown_hash: null,
        original_plan_markdown_chars: 0,
        original_plan_parser_label: null,
        original_plan_imported_at: null,
      });
      updateGenerationConfig({ outlineExpansionMode: 'ai-complement' });
    });
    transaction();
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
    }
    agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}flow:restore`);
    agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:ai-generate`);
    cleanupOriginalImageBatches();
    return { success: true, message: '已移除原方案' };
  }

  /** 读取已上传的已标价工程量清单解析 Markdown 正文。 */
  function readPricedBoqMarkdown() {
    const meta = ensureMetaRow();
    if (!meta.priced_boq_markdown_path) return '';
    const fullPath = resolveMarkdownPath(meta.priced_boq_markdown_path);
    return fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
  }

  /** 获取已上传的已标价工程量清单原件副本信息（供 PDF 转高清图与 Word 原样合并使用）。 */
  function getPricedBoqSourceInfo() {
    const meta = ensureMetaRow();
    if (!meta.priced_boq_markdown_path || !meta.priced_boq_source_path) return null;
    const absoluteSourcePath = resolveMarkdownPath(meta.priced_boq_source_path);
    if (!fs.existsSync(absoluteSourcePath)) return null;
    return {
      fileName: meta.priced_boq_file_name || '已标价工程量清单',
      sourceKind: meta.priced_boq_source_kind === 'pdf' ? 'pdf' : 'docx',
      relativeSourcePath: meta.priced_boq_source_path,
      absoluteSourcePath,
      markdown: readPricedBoqMarkdown(),
    };
  }

  /** 变更已上传《已标价工程量清单》时，仅使 priced-boq 小节与商务模版报价回填失效，保留其余已完成正文小节。 */
  function invalidatePricedBoqAndBusinessFill(wordChanges) {
    const boqIds = db.prepare("SELECT node_id FROM technical_plan_outline_nodes WHERE content_mode = 'priced-boq'").all()
      .map(row => row.node_id)
      .filter(Boolean);
    if (boqIds.length) {
      const ts = now();
      const clearNode = db.prepare("UPDATE technical_plan_outline_nodes SET content = '', updated_at = ? WHERE node_id = ?");
      const deleteSec = db.prepare('DELETE FROM technical_plan_content_sections WHERE node_id = ?');
      const deletePlan = db.prepare('DELETE FROM technical_plan_content_plans WHERE node_id = ?');
      for (const id of boqIds) {
        clearNode.run(ts, id);
        deleteSec.run(id);
        deletePlan.run(id);
      }
      stageContentWordRemoval(wordChanges, boqIds);
      const contentBodyDir = getTechnicalPlanContentBodyDir(app);
      for (const id of boqIds) {
        stageContentFileRemoval(wordChanges, path.join(contentBodyDir, '正文', `${encodeURIComponent(id)}.html`));
      }
    }
    stageBusinessTemplateReset(wordChanges);
    const runtime = safeJsonParse(readMetaRow().content_generation_runtime_json, null);
    if (runtime && typeof runtime === 'object') {
      const { locked_bid_total: _locked, business_fill: _bf, rule_page: _rp, ...rest } = runtime;
      if (rest.runtimeFacts && typeof rest.runtimeFacts === 'object') {
        const nextFacts = { ...rest.runtimeFacts };
        delete nextFacts.bid_total_amount;
        rest.runtimeFacts = nextFacts;
      }
      if (rest.section_words && typeof rest.section_words === 'object') {
        const nextWords = { ...rest.section_words };
        for (const id of boqIds) delete nextWords[id];
        rest.section_words = nextWords;
      }
      if (rest.html_output?.word_sections) {
        const boqSet = new Set(boqIds);
        rest.html_output = {
          ...rest.html_output,
          word_sections: rest.html_output.word_sections.filter(ws => !boqSet.has(ws.section_id)),
        };
      }
      if (rest.generation_started && boqIds.length) {
        rest.pending_item_ids = [...new Set([...(rest.pending_item_ids || []), ...boqIds])];
      }
      if (Array.isArray(rest.tasks)) {
        rest.tasks = rest.tasks.filter(t => (
          t?.outputKind !== 'business-template'
          && t?.outputKind !== 'rule-table'
          && !['cat:priced-boq', 'cat:template-fill', 'cat:rule-page', 'flow:business-render'].includes(t?.taskId)
        ));
      }
      updateMeta({ content_generation_runtime_json: Object.keys(rest).length ? JSON.stringify(rest) : null });
    }
  }

  /** 导入或替换投标人已标价工程量清单（仅支持 .pdf / .docx / .doc），全链路接入 beforeCommit 取消等待与可回滚文件事务。 */
  async function importPricedBoqDocument(filePaths, options = {}) {
    if (!fileService?.importTechnicalPlanDocument) {
      throw new Error('文件导入服务尚未初始化');
    }
    const result = await fileService.importTechnicalPlanDocument('已标价工程量清单', {
      filePaths,
      allowedExtensions: ['.pdf', '.docx', '.doc'],
      assetScopePrefix: 'technical-plan-priced-boq',
    });
    if (!result?.success || !result.file_content) {
      return {
        success: false,
        message: result?.message || '未导入文件',
        markdown: '',
      };
    }

    const doc = result.documents?.[0] || {};
    const sourcePath = doc.source_path;
    const ext = path.extname(sourcePath || result.file_name || '').toLowerCase();
    const markdown = String(result.file_content || '').trim();
    const fileName = result.file_name || '已标价工程量清单';
    const parserLabel = result.parser_label || null;
    const targetDir = path.dirname(pricedBoqMarkdownPath);
    const stamp = `${Date.now()}-${crypto.randomUUID()}`;
    const tempMdPath = path.join(targetDir, `priced-boq-${stamp}.tmp.md`);
    const sourceKind = ext === '.pdf' ? 'pdf' : 'docx';
    const targetSourceRelPath = sourceKind === 'pdf' ? pricedBoqPdfRelativePath : pricedBoqDocxRelativePath;
    const targetSourceAbsPath = sourceKind === 'pdf' ? pricedBoqPdfPath : pricedBoqDocxPath;
    const tempSourcePath = path.join(targetDir, `priced-boq-source-${stamp}.tmp`);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(tempMdPath, `${markdown}\n`, 'utf-8');

    try {
      if (ext === '.pdf') {
        copyFileToWorkspaceSync(sourcePath, tempSourcePath);
      } else if (ext === '.doc') {
        const { withLegacyWordDocxFile } = await import('./doc2markdown/convert.mjs');
        await withLegacyWordDocxFile(sourcePath, async (convertedDocxPath) => {
          copyFileToWorkspaceSync(convertedDocxPath, tempSourcePath);
        });
      } else {
        copyFileToWorkspaceSync(sourcePath, tempSourcePath);
      }

      await runBeforeCommit(options.beforeCommit);

      const timestamp = now();
      const transaction = createContentWordTransaction((wordChanges) => {
        stageContentFileRemoval(wordChanges, pricedBoqMarkdownPath);
        stageContentFileRemoval(wordChanges, pricedBoqPdfPath);
        stageContentFileRemoval(wordChanges, pricedBoqDocxPath);

        fs.renameSync(tempSourcePath, targetSourceAbsPath);
        wordChanges.created.push(targetSourceAbsPath);
        fs.renameSync(tempMdPath, pricedBoqMarkdownPath);
        wordChanges.created.push(pricedBoqMarkdownPath);

        invalidatePricedBoqAndBusinessFill(wordChanges);
        updateMeta({
          priced_boq_file_name: fileName,
          priced_boq_markdown_path: pricedBoqMarkdownRelativePath,
          priced_boq_markdown_hash: stableHash(markdown),
          priced_boq_markdown_chars: markdown.length,
          priced_boq_parser_label: parserLabel || null,
          priced_boq_source_path: targetSourceRelPath,
          priced_boq_source_kind: sourceKind,
          priced_boq_imported_at: timestamp,
        });
      });
      transaction();
      agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:priced-boq`);
      agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:template-fill`);
      agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:rule-page`);
      for (const adaptiveMode of ADAPTIVE_BUSINESS_CONTENT_MODES) {
        agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:${adaptiveMode}`);
      }
      cleanupOrphanContentBodyImages();
      return {
        success: true,
        message: result.message || '已标价工程量清单已导入',
        markdown,
      };
    } catch (error) {
      if (fs.existsSync(tempMdPath)) fs.rmSync(tempMdPath, { force: true });
      if (fs.existsSync(tempSourcePath)) fs.rmSync(tempSourcePath, { force: true });
      throw error;
    }
  }

  /** 移除已上传的已标价工程量清单文件（接入 beforeCommit 取消等待与可回滚文件事务）。 */
  async function removePricedBoqDocument(options = {}) {
    const meta = ensureMetaRow();
    if (!meta.priced_boq_markdown_path) {
      return { success: true, message: '当前没有已上传的已标价工程量清单' };
    }
    await runBeforeCommit(options.beforeCommit);
    const mdFullPath = resolveMarkdownPath(meta.priced_boq_markdown_path);
    const transaction = createContentWordTransaction((wordChanges) => {
      stageContentFileRemoval(wordChanges, mdFullPath);
      stageContentFileRemoval(wordChanges, pricedBoqPdfPath);
      stageContentFileRemoval(wordChanges, pricedBoqDocxPath);
      invalidatePricedBoqAndBusinessFill(wordChanges);
      updateMeta({
        priced_boq_file_name: null,
        priced_boq_markdown_path: null,
        priced_boq_markdown_hash: null,
        priced_boq_markdown_chars: 0,
        priced_boq_parser_label: null,
        priced_boq_source_path: null,
        priced_boq_source_kind: null,
        priced_boq_imported_at: null,
      });
    });
    transaction();
    agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:priced-boq`);
    agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:template-fill`);
    agentService.deletePersistentTask(`${CONTENT_TASK_KEY_PREFIX}cat:rule-page`);
    cleanupOrphanContentBodyImages();
    return { success: true, message: '已移除已标价工程量清单' };
  }

  function saveTenderMarkdownAndState(markdown, { fileName, parserLabel, message, selectedSection, fallbackToLocal, resetOriginal, sourceFiles }) {
    const nextMarkdown = String(markdown || '').trim();
    if (Array.isArray(sourceFiles)) {
      clearBidTemplate();
      if (fs.existsSync(tenderSourceFilesDir)) {
        removeWorkspacePathSync(tenderSourceFilesDir);
      }
    }
    const tenderSourceFiles = Array.isArray(sourceFiles)
      ? sourceFiles.map(writeTenderSourceMarkdown)
      : undefined;
    if (tenderSourceFiles) {
      pruneTenderOriginals(tenderSourceFiles.map((file) => file.sourceDocxPath).filter(Boolean));
    }
    writeMarkdownFile(tenderMarkdownPath, nextMarkdown, 'tender');
    if (resetOriginal) {
      writeMarkdownFile(tenderOriginalMarkdownPath, nextMarkdown, 'tender-original');
    }

    const timestamp = now();
    const transaction = createContentWordTransaction((wordChanges) => {
      clearDownstreamFromTender(wordChanges);
      updateMeta({
        tender_file_name: fileName || '未命名文件',
        tender_markdown_path: tenderMarkdownRelativePath,
        tender_markdown_hash: stableHash(nextMarkdown),
        tender_markdown_chars: nextMarkdown.length,
        tender_original_markdown_path: resetOriginal ? tenderOriginalMarkdownRelativePath : undefined,
        tender_original_markdown_hash: resetOriginal ? stableHash(nextMarkdown) : undefined,
        tender_original_markdown_chars: resetOriginal ? nextMarkdown.length : undefined,
        tender_parser_label: parserLabel || null,
        tender_imported_at: timestamp,
        tender_files_json: tenderSourceFiles ? JSON.stringify(tenderSourceFiles) : undefined,
        selected_section_id: selectedSection?.id || null,
        selected_section_title: selectedSection?.title || null,
      });
    });
    transaction();
    cleanupOriginalImageBatches();
    return {
      success: true,
      message: message || (fallbackToLocal ? '文件解析完成，当前格式已自动使用本地解析' : '招标文件已导入'),
      markdown: nextMarkdown,
    };
  }

  function selectBidSection(selectedSection) {
    const selected = selectedSection || {};
    const meta = ensureMetaRow();
    const aiSections = normalizeBidSections(safeJsonParse(meta.bid_sections_json, []));

    if (aiSections.length >= 2) {
      const matched = aiSections.find((section) => section.id === selected.id) || selected;
      if (matched.id === meta.selected_section_id) {
        return { success: true, message: `已选择【${matched.title}】`, markdown: readTenderMarkdown() };
      }
      const originalMarkdown = readOriginalTenderMarkdown().trim();
      if (!originalMarkdown) {
        throw new Error('原始招标文件内容为空，请重新上传');
      }
      const workingMarkdown = buildSelectedSectionMarkdown(originalMarkdown, aiSections, matched.id);
      clearBidTemplate();
      writeMarkdownFile(tenderMarkdownPath, workingMarkdown, 'tender');
      const transaction = createContentWordTransaction((wordChanges) => {
        clearDownstreamFromBidSectionChange(wordChanges);
        updateGenerationConfig({ bidSectionMode: 'multiple' });
        updateMeta({
          tender_markdown_path: tenderMarkdownRelativePath,
          tender_markdown_hash: stableHash(workingMarkdown),
          tender_markdown_chars: workingMarkdown.length,
          selected_section_id: matched.id || null,
          selected_section_title: matched.title || null,
        });
      });
      transaction();
      cleanupOriginalImageBatches();
      return {
        success: true,
        message: `已选择【${matched.title || '投标范围'}】，招标文件解析将仅使用当前投标范围`,
        markdown: workingMarkdown,
      };
    }

    throw new Error('请先完成多标段识别，再选择投标范围');
  }

  // 全流程重置按业务目录与表整体清空，包含没有节点记录的 Word 和暂存文件。
  function clearTechnicalPlan() {
    removeWorkspacePathSync(getTechnicalPlanDir(app), undefined, { deferOnFailure: false });
    removeWorkspacePathSync(path.join(getGeneratedImagesDir(app), 'technical-plan'), undefined, { deferOnFailure: false });
    deleteImportedImageBatches(app, 'technical-plan');
    deleteOutlineAgentTask();
    deleteGlobalFactsAgentTask();
    const transaction = db.transaction(() => {
      db.prepare('DELETE FROM technical_plan_tasks').run();
      db.prepare('DELETE FROM technical_plan_bid_items').run();
      db.prepare('DELETE FROM technical_plan_generation_bid_tasks').run();
      db.prepare('DELETE FROM technical_plan_generation_reference_docs').run();
      db.prepare('DELETE FROM technical_plan_generation_config').run();
      db.prepare('DELETE FROM technical_plan_outline_nodes').run();
      db.prepare('DELETE FROM technical_plan_global_fact_groups').run();
      db.prepare('DELETE FROM technical_plan_meta').run();
      ensureMetaRow();
      ensureGenerationConfigRow();
    });
    transaction();
    notifyAgentWorkspaceChange({ force: true });
    return { success: true, message: '技术方案已重置' };
  }

  ensureGenerationConfigRow();
  cleanupLegacyPendingTenderState(ensureMetaRow());

  return {
    loadTechnicalPlan,
    loadGenerationConfig,
    saveGenerationConfig,
    updateTechnicalPlan,
    updateTechnicalPlanWithoutReload,
    clearTechnicalPlan,
    importTenderDocument,
    removeTenderDocument,
    importOriginalPlanDocument,
    removeOriginalPlanDocument,
    importPricedBoqDocument,
    removePricedBoqDocument,
    readPricedBoqMarkdown,
    getPricedBoqSourceInfo,
    prepareBidSectionExtraction,
    selectBidSection,
    readTenderMarkdown,
    readContentWord,
    readTenderSourceMarkdown,
    listTenderSourceFiles: () => loadTenderSourceFiles().map((file) => ({ id: file.id, fileName: file.fileName })),
    readOriginalTenderMarkdown,
    readOriginalPlanMarkdown,
    assertOriginalImageFiles,
    resolveOriginalImagePath,
    readOriginalOutlineRuntime,
    saveOriginalOutlineRuntime,
    clearOriginalOutlineRuntime,
    readAppendixSpecs,
    writeAppendixSpecs,
    clearAppendixSpecs,
    resolveWorkspaceFilePath: (relativePath) => resolveMarkdownPath(relativePath),
    updateStep,
    setAgentWorkspaceChangeListener,
    saveBidAnalysisConfig,
    // 保存当前投标范围工作副本的暗标自动识别结论与来源哈希。
    saveDarkBidDetection({ darkBidMode, darkBidSourceHash } = {}) {
      const normalizedMode = normalizeDarkBidMode(darkBidMode);
      const normalizedHash = normalizedMode && darkBidSourceHash ? String(darkBidSourceHash) : null;
      updateMeta({
        dark_bid_mode: normalizedMode,
        dark_bid_source_hash: normalizedHash,
      });
      return { darkBidMode: normalizedMode, darkBidSourceHash: normalizedHash };
    },
    saveOutline,
    applyClassifiedOutlineNodes,
    saveGlobalFacts,
    saveContentGenerationOptions,
    clearBidTemplate,
    resetBidTemplateAndBusinessState,
    clearDocumentAdjustment,
    enableDocumentAdjustment,
    isDocumentAdjustmentEnabled,
    invalidateRulePage,
    readDocumentAdjustmentTask: () => loadTask('bid-document-adjustment'),
    // 正文生成阶段唯一共享正式产物目录（正文 HTML、图片、绘图源码与专项数据 JSON）。
    getContentBodyDir() {
      return getTechnicalPlanContentBodyDir(app);
    },
    clearContentPersistentTasks,
    clearContentBodyDir,
    cleanupOrphanContentBodyImages,
    // 正文 Word 直接保存到技术方案业务目录，独立于 Agent 会话。
    getContentWordOutputDir() {
      return getTechnicalPlanDir(app);
    },
    createContentWordTransaction,
    stageContentFileRemoval,
    stageContentWordRemoval,
    listTenderSourceDocxRelativePaths() {
      return loadTenderSourceFiles()
        .map((file) => String(file.sourceDocxPath || '').trim())
        .filter((item) => item && fs.existsSync(resolveMarkdownPath(item)));
    },
    // 没有 Word 原件的招标文件（如 PDF）只有解析后的 Markdown，混合导入时供一级目录与 Word 原文结构一并阅读。
    listTenderSourceMarkdownsWithoutDocx() {
      return loadTenderSourceFiles()
        .filter((file) => {
          const docxPath = String(file.sourceDocxPath || '').trim();
          return !docxPath || !fs.existsSync(resolveMarkdownPath(docxPath));
        })
        .map((file) => ({ fileName: file.fileName, markdown: readTenderSourceMarkdown(file.id) }))
        .filter((file) => file.markdown.trim());
    },
    getBidTemplateRelativePath() {
      return bidTemplateRelativePath;
    },
    getBidTemplateSourceRelativePath() {
      return bidTemplateSourceRelativePath;
    },
    getBidTemplateScanRelativePath() {
      return bidTemplateScanRelativePath;
    },
    getBidTemplateTextRelativePath() {
      return bidTemplateTextRelativePath;
    },
    getBidTemplateFieldsRelativePath() {
      return bidTemplateFieldsRelativePath;
    },
    getBidTemplateBlankRelativePath() {
      return bidTemplateBlankRelativePath;
    },
    // 商务生成模板写入的 base 底稿位置。
    getBidTemplateGeneratedBaseRelativePath() {
      return bidTemplateBaseRelativePath;
    },
    // 回填、确认弹窗版式和整本导出的底稿：有商务生成模板时为 base 底稿，否则为提取底稿。
    getBidTemplateBaseRelativePath() {
      return fs.existsSync(bidTemplateBasePath) ? bidTemplateBaseRelativePath : bidTemplateBlankRelativePath;
    },
    getBusinessChaptersDir() {
      return businessChaptersDir;
    },
    readBidTemplateScan,
    writeBidTemplateScan,
    readBidTemplateText,
    writeBidTemplateText,
    readBidTemplateChapterMetadata,
    getOpenableBidTemplatePath,
    readBusinessChapterArtifact,
    writeBusinessChapterArtifact,
    readBusinessChapterArtifacts,
    removeBusinessChapterArtifacts,
    readBidTemplateFields,
    writeBidTemplateFieldsPayload,
    getActiveBidTemplateChapterIds,
    ensureBidTemplateBlank,
    saveBidTemplateFieldValues,
    readRulePageTables,
    saveRulePageTables,
    saveGeneratedTemplates,
    resetRulePageTables: createContentWordTransaction(changes => stageRulePageReset(changes)),
    readContentGenerationRuntime() {
      return safeJsonParse(readMetaRow().content_generation_runtime_json, undefined);
    },
    // 只替换正文运行时中的商务模版填写状态，其余运行时字段保持不变。
    saveBusinessFillRuntime(businessFill) {
      const runtime = { ...(safeJsonParse(readMetaRow().content_generation_runtime_json, {}) || {}), business_fill: businessFill };
      updateMeta({ content_generation_runtime_json: JSON.stringify(runtime) });
      return runtime;
    },
    resetBusinessTemplateFill: createContentWordTransaction(changes => stageBusinessTemplateReset(changes, { keepRulePage: true })),
    hasBidTemplate,
    hasAssembledBidTemplate,
    hasRenderedBidTemplate,
    getBidTemplatePath() {
      return bidTemplatePath;
    },
    getBidTemplateSourcePath() {
      return bidTemplateSourcePath;
    },
    getBidTemplateScanPath() {
      return bidTemplateScanPath;
    },
    getBidTemplateTextPath() {
      return bidTemplateTextPath;
    },
    getBidTemplateBlankPath() {
      return bidTemplateBlankPath;
    },
    getBidTemplateFieldsPath() {
      return bidTemplateFieldsPath;
    },
    copyTenderOriginalsToDirectory(destDir) {
      const targetDir = String(destDir || '').trim();
      if (!targetDir) return [];
      fs.mkdirSync(targetDir, { recursive: true });
      return loadTenderSourceFiles()
        .map((file) => String(file.sourceDocxPath || '').trim())
        .filter((item) => item && fs.existsSync(resolveMarkdownPath(item)))
        .map((relativePath) => {
          const fileName = path.basename(relativePath);
          copyFileToWorkspaceSync(resolveMarkdownPath(relativePath), path.join(targetDir, fileName));
          return fileName;
        });
    },
    resolveTenderSourceDocxPath(sourceHint) {
      const hint = String(sourceHint || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
      const sources = loadTenderSourceFiles()
        .map((file) => String(file.sourceDocxPath || '').trim())
        .filter((item) => item && fs.existsSync(resolveMarkdownPath(item)));
      if (!hint || hint === '招标原件') return sources;
      const fileName = path.posix.basename(hint);
      if (!fileName || fileName === '招标原件') return sources;
      const matched = sources.find((item) => path.posix.basename(item) === fileName || item === hint);
      return matched ? [matched] : [];
    },
  };
}

module.exports = {
  createTechnicalPlanStore,
};