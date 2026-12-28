const fs = require('node:fs');
const path = require('node:path');
const {
  TEMPLATE_EXTRACTION_AGENT_TASK_KEY,
} = require('./outlineGenerationAgentV2Config.cjs');
const {
  AGENT_BLOCKS_FILE,
  EXTRACT_CHAPTERS_ACTION,
  LIST_BLOCKS_ACTION,
  extractTemplateChapters,
  readTenderBlockOutline,
  scanTemplateFields,
} = require('./pi/piOpenXmlTool.cjs');
const { NATIVE_AGENT_TOOLS } = require('./agent/agentToolEnvironment.cjs');
const { CREDENTIAL_IMAGE_FIELD_KEYS, CREDENTIAL_IMAGE_FIELD_LABELS } = require('./credentialLibraryService.cjs');
const { copyFileToWorkspaceSync } = require('../utils/workspaceFile.cjs');

const TEMPLATE_FIELDS_OUTPUT_FILE = 'bid-template-fields.json';
const TEMPLATE_OUTLINE_INPUT_FILE = '已确认模板目录.json';
const RESPONSE_REQUIREMENTS_FILE = '响应文件要求.md';
const PROJECT_OVERVIEW_FILE = '项目概述.md';
const LOCATE_NOTE_FILE = '抽章说明.md';
const TEMPLATE_STEP_TOTAL = 2;
const TEMPLATE_AGENT_TOOLS = [...NATIVE_AGENT_TOOLS, 'openxml', 'report-failure'];

const CREDENTIAL_IMAGE_OWNER_LABELS = { profile: '企业资料', certificate: '资质证书', employee: '员工', project: '业绩', other: '其他资料' };
const WORK_RULE = '请只在当前工作目录内工作。已有材料足以判断时自主执行，不要调用 ask-user。';
const COMMON_ENTITY_NAMING_RULE = '常见跨章公共实体的默认称谓（原文无特殊区分时统一采用）：本招标项目 subject 写“本项目”，名称用“项目名称”“项目编号”“项目包号”；投标单位 subject 写“投标人”，名称用“投标人名称”“投标人地址”等（制造商等第三方企业写其具体主体）；法定代表人与授权委托代表 subject 分别写“法定代表人”“投标人代表”，名称统一用“法定代表人…”“投标人代表…”；各表单通用投标签署/落款日期统一用“投标日期”（subject 写“投标人”，第三方证明出具日期等独立日期按实际主体区分）。';

// 附件可推荐范围取自资信库实际支持的图片栏目，不在提示词中写死。
function formatCredentialImageCategories() {
  return Object.entries(CREDENTIAL_IMAGE_FIELD_KEYS)
    .map(([owner, keys]) => `${CREDENTIAL_IMAGE_OWNER_LABELS[owner] || owner}（${[...keys].map((key) => CREDENTIAL_IMAGE_FIELD_LABELS[key] || key).join('、')}）`)
    .join('；');
}

/** 条目缺原文位置时，由临时 Agent 按原文结构定位并抽章。 */
function createLocatePrompt({ files }) {
  return `${WORK_RULE}

任务：根据用户已确认的目录，从招标 Word 原件抽取投标模版章节。本任务只抽章，不识别字段。

工作区材料：
- ${TEMPLATE_OUTLINE_INPUT_FILE}：需要抽进投标模版的全部目录（path 是从一级目录到本目录的标题链），本任务必须只以该文件作为抽取范围依据，每个目录都要抽取，不得遗漏或增加。
- ${AGENT_BLOCKS_FILE}：程序生成的招标原文结构，每行一个非空原文块，格式为“块号 [标记] 文本”；[标题N] 表示可用 sourceTitle 定位的原文标题，空块已省略但块号保持原值。按块号用 read 定点读取需要核对的部分；只有该文件缺失时才调用一次 openxml，action=${LIST_BLOCKS_ACTION} 重新生成。
${files.some((item) => item.path === RESPONSE_REQUIREMENTS_FILE) ? `- ${RESPONSE_REQUIREMENTS_FILE}：招标文件对响应文件的要求。\n` : ''}
调用一次 openxml，action=${EXTRACT_CHAPTERS_ACTION}，每个目录抽取一章，按 items 顺序排列，id 填该目录的 id，title 使用目录标题；程序会按 id 核对是否齐全并标记是否自动填写。目录带 source 时，以 source.start 作为 startBlock、source.end 作为 endBlock（不包含在本章内），有 source.source 时填入该章的 source。目录没有 source 时，在原文结构中找到真实章节位置和完整边界：带 [标题N] 标记且标题前无独立附件号或版头标注段落的原文标题可提供 sourceTitle；其余情况必须提供章节起始块 startBlock（含标题前紧邻的独立附件号或版头标注段落）和下一同级章节或附件开始位置 endBlock，endBlock 不包含在本章内；不得把两个已选目录之间的其他表单，或最后一个已选目录之后的文档尾部一并抽入；多份原件时填写 source。抽章成功后程序自动结束任务。`;
}

/** 已确认目录全部带 Word 原文位置时可直接按位置抽章。 */
function hasAllSources(items) {
  return items.every((item) => Number.isFinite(Number(item.source?.start)) && Number.isFinite(Number(item.source?.end)));
}

function chaptersFromItems(items) {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    startBlock: Number(item.source.start),
    endBlock: Number(item.source.end),
    ...(item.source.source ? { source: item.source.source } : {}),
  }));
}

/** 按章节标题行切分模版正文：开头说明、各章文字、段落定位号所在章节与原文，以及正文中候选所在定位号。 */
function splitTemplateText(templateText) {
  const header = [];
  const chapters = new Map();
  const locatorChapters = new Map();
  const locatorTexts = new Map();
  const candidateLocators = new Map();
  let current = null;
  for (const line of String(templateText || '').split('\n')) {
    const heading = line.match(/^【章节 ([^：】]+)：/);
    if (heading) {
      current = heading[1];
      chapters.set(current, [line]);
      continue;
    }
    if (!current) {
      header.push(line);
      continue;
    }
    chapters.get(current).push(line);
    const locator = line.match(/^(\S+) {2}([\s\S]*)$/);
    if (locator) {
      const loc = locator[1];
      const bodyText = locator[2];
      locatorChapters.set(loc, current);
      locatorTexts.set(loc, bodyText);
      for (const hit of bodyText.matchAll(/〔(c_[0-9a-f]+)(?:：[^〕]*)?〕/g)) {
        candidateLocators.set(hit[1], loc);
      }
    }
  }
  return { header: header.join('\n'), chapters, locatorChapters, locatorTexts, candidateLocators };
}

/** 按指定章节 ID 集合提取带定位号的模版正文切片。 */
function sliceTemplateText(parts, chapterIds) {
  return [parts.header, ...chapterIds.map((id) => (parts.chapters.get(id) || []).join('\n'))].join('\n');
}

/** 按指定章节 ID 集合提取对应的候选与结构上下文切片。 */
function sliceCandidates(candidateData, chapterIds) {
  const scope = new Set(chapterIds);
  const candidates = (candidateData.candidates || []).filter((item) => scope.has(item.chapter_id));
  const contextIds = new Set(candidates.map((item) => item.context_id).filter(Boolean));
  const chapters = (candidateData.chapters || []).filter((item) => scope.has(item.id));
  return {
    ...candidateData,
    chapters,
    contexts: (candidateData.contexts || []).filter((item) => contextIds.has(item.context_id)),
    candidates,
  };
}

const CANDIDATE_KIND_LABELS = {
  'checkbox-group': '勾选',
  'attachment-slot': '附件',
  'attachment-note': '附件',
};
const POSITION_KIND_LABELS = { choose: '择一', attachment: '附件', table: '规则表' };

/** 判断一个位置对应的最终字段分类显示类别。 */
function locationKind(candidate, position) {
  return candidate ? CANDIDATE_KIND_LABELS[candidate.kind] || '文字' : POSITION_KIND_LABELS[position?.op] || '文字';
}

/** 计算单个最终字段（未拆分字段或附件拆分子项）的一致性签名。 */
function leafFieldIdentity(kind, subject, fillBy, instruction) {
  return JSON.stringify([kind, subject, fillBy, instruction || '']);
}

/** 解析附件拆分子项生效的主体、填写方式和说明（省略时沿用外层字段）。 */
function resolvePartAttributes(field, part) {
  return {
    name: part.name,
    subject: part.subject || field.subject,
    fill_by: part.fill_by || field.fill_by,
    instruction: part.instruction !== undefined ? part.instruction : (field.instruction || ''),
  };
}

/** 按外层字段属性压缩拆分子项，与外层一致的属性省略。 */
function buildCompactPart(field, attrs) {
  const next = { name: attrs.name };
  if (attrs.subject && attrs.subject !== field.subject) next.subject = attrs.subject;
  if (attrs.fill_by && attrs.fill_by !== field.fill_by) next.fill_by = attrs.fill_by;
  const outerInst = field.instruction || '';
  if (attrs.instruction !== outerInst) next.instruction = attrs.instruction;
  return next;
}

/** 保证带 parts 的外层容器名不与非规则普通字段或其他容器重名。 */
function disambiguateSplitContainerNames(fields) {
  const taken = new Set(fields.filter((item) => !Array.isArray(item.parts) && item.fill_by !== 'rule').map((item) => item.name));
  for (const item of fields) {
    if (!Array.isArray(item.parts)) continue;
    let candidate = item.name;
    for (let n = 2; taken.has(candidate); n += 1) {
      candidate = `${item.name}（拆分${n}）`;
    }
    item.name = candidate;
    taken.add(candidate);
  }
}

/** 确保 fill_by=rule 的规则表字段名互不冲突、且不与任何 ai/manual 字段重名。 */
function disambiguateRuleFieldNames(fields, resolvePrefix = (field) => field.subject) {
  const taken = new Set();
  const ruleNameCounts = new Map();
  for (const field of fields) {
    if (!Array.isArray(field.parts) && field.fill_by === 'rule') {
      ruleNameCounts.set(field.name, (ruleNameCounts.get(field.name) || 0) + 1);
      continue;
    }
    taken.add(field.name);
    if (Array.isArray(field.parts)) {
      for (const part of field.parts) taken.add(part.name);
    }
  }
  for (const field of fields) {
    if (Array.isArray(field.parts) || field.fill_by !== 'rule') continue;
    const baseName = field.name;
    let candidate = baseName;
    if (taken.has(candidate) || ruleNameCounts.get(baseName) > 1) {
      const prefix = String(resolvePrefix(field) || field.subject || '').trim();
      const prefixed = prefix && !baseName.includes(prefix) ? `${prefix}${baseName}` : `${baseName}（规则表）`;
      candidate = prefixed;
      for (let n = 2; taken.has(candidate); n += 1) {
        candidate = `${prefixed}（${n}）`;
      }
    }
    field.name = candidate;
    taken.add(candidate);
  }
}

function createMaterialFiles(workspaceStore, items) {
  const plan = workspaceStore.loadTechnicalPlan() || {};
  const responseRequirements = String(plan.bidAnalysisTasks?.responseFileRequirements?.content || '').trim();
  const overview = String(plan.projectOverview || '').trim();
  return [
    { path: TEMPLATE_OUTLINE_INPUT_FILE, content: JSON.stringify({ items }, null, 2) },
    ...(responseRequirements ? [{ path: RESPONSE_REQUIREMENTS_FILE, content: responseRequirements }] : []),
    ...(overview ? [{ path: PROJECT_OVERVIEW_FILE, content: overview }] : []),
  ];
}

function buildLocateOpenXmlToolOptions({ workspaceStore, openXmlHelperService, items, listBusinessSources, resolveAgentSources }) {
  return {
    openXmlHelperService,
    templateChapters: items,
    actions: [LIST_BLOCKS_ACTION, EXTRACT_CHAPTERS_ACTION],
    listBusinessSources: listBusinessSources || (() => workspaceStore.listTenderSourceDocxRelativePaths()),
    resolveAgentSources: resolveAgentSources || ((hint) => workspaceStore.resolveTenderSourceDocxPath(hint)),
    bidTemplateSourcePath: workspaceStore.getBidTemplateSourcePath(),
    bidTemplateSourceRelativePath: workspaceStore.getBidTemplateSourceRelativePath(),
    bidTemplatePath: workspaceStore.getBidTemplatePath(),
    bidTemplateRelativePath: workspaceStore.getBidTemplateRelativePath(),
    bidTemplateFieldsPath: workspaceStore.getBidTemplateFieldsPath(),
    bidTemplateFieldsRelativePath: workspaceStore.getBidTemplateFieldsRelativePath(),
  };
}

function chapterRangesPath(workspaceStore) {
  const parsed = path.parse(workspaceStore.getBidTemplateSourcePath());
  return path.join(parsed.dir, `${parsed.name}.chapters.json`);
}

/** 条目缺少原文块坐标时，由临时 Agent 按招标原文结构定位并抽取章节。 */
async function runLocateAgent({ agentService, workspaceStore, openXmlHelperService, items, taskId, files, signal, onActivity, listBusinessSources, resolveAgentSources }) {
  const activeListSources = listBusinessSources || (() => workspaceStore.listTenderSourceDocxRelativePaths());
  const blocks = await readTenderBlockOutline({
    openXmlHelperService,
    sources: activeListSources(),
    signal,
  });
  const locateFiles = [...files, { path: AGENT_BLOCKS_FILE, content: blocks.text }];
  const chaptersPath = chapterRangesPath(workspaceStore);
  await agentService.runTask({
    task_id: `${taskId}-locate`,
    title: '投标模版抽章',
    primary_session: false,
    failure_handled_by_parent: true,
    delegate_diagnosis_to_parent: true,
    summary_enabled: false,
    is_final_tool_call: (call) => call.name === 'openxml' && call.arguments?.action === EXTRACT_CHAPTERS_ACTION,
    prompt: createLocatePrompt({ files: locateFiles }),
    output_file: LOCATE_NOTE_FILE,
    files: locateFiles,
    signal,
    active_tools: TEMPLATE_AGENT_TOOLS,
    open_xml_tool: buildLocateOpenXmlToolOptions({
      workspaceStore,
      openXmlHelperService,
      items,
      listBusinessSources: activeListSources,
      resolveAgentSources,
    }),
    max_retries: 1,
    onActivity,
    buildRetryPrompt: (request) => (request.kind === 'execution'
      ? null
      : `投标模版章节尚未抽取成功。请按 ${TEMPLATE_OUTLINE_INPUT_FILE} 的全部目录调用 openxml 的 ${EXTRACT_CHAPTERS_ACTION}，成功后任务自动结束。`),
    validateOutput() {
      const issueList = fs.existsSync(chaptersPath) ? [] : [{ severity: 'blocking', file: 'bid-template-source.docx',
        message: `投标模版章节尚未抽取，请调用 openxml 的 ${EXTRACT_CHAPTERS_ACTION}` }];
      return { value: issueList.length ? null : true, issues: issueList };
    },
  });
}

/**
 * 按已确认目录提取投标模版并预扫描：
 * 1. 按原文块坐标（缺坐标时经定位 Agent）抽取章节生成 bid-template-source.docx 及 .chapters.json；
 * 2. 扫描待填候选与章节结构摘要，持久化 bid-template-scan.json 与 bid-template-text.txt，供 STEP 06 各分类任务一体化挖槽与填值。
 */
async function runTemplateExtractionTask({
  agentService,
  workspaceStore,
  openXmlHelperService,
  taskId,
  items,
  signal,
  onActivity,
  onStep,
}) {
  const sourcePaths = workspaceStore.listTenderSourceDocxRelativePaths();
  if (!sourcePaths.length) {
    return { status: 'skipped', field_count: 0 };
  }
  const step = (index, message) => {
    try { onStep?.({ step: index, total: TEMPLATE_STEP_TOTAL, message }); } catch {}
  };
  const materials = createMaterialFiles(workspaceStore, items);
  const templateDir = path.dirname(workspaceStore.getBidTemplatePath());
  const workSourcesDir = path.join(templateDir, 'bid-template-work-sources');
  let workSourceRelPaths = null;
  let workSourceAbsPaths = [];
  const ensureWorkSourceCopies = () => {
    if (workSourceRelPaths) return { relPaths: workSourceRelPaths, absPaths: workSourceAbsPaths };
    fs.mkdirSync(workSourcesDir, { recursive: true });
    workSourceRelPaths = [];
    workSourceAbsPaths = [];
    const workspaceRoot = path.dirname(templateDir);
    for (const rel of sourcePaths) {
      const absSrc = path.resolve(workspaceRoot, rel);
      const destAbs = path.join(workSourcesDir, path.basename(absSrc));
      copyFileToWorkspaceSync(absSrc, destAbs);
      workSourceAbsPaths.push(destAbs);
      workSourceRelPaths.push(path.relative(workspaceRoot, destAbs).replace(/\\/g, '/'));
    }
    return { relPaths: workSourceRelPaths, absPaths: workSourceAbsPaths };
  };
  const listActiveSources = () => workSourceRelPaths || sourcePaths;
  const resolveActiveSources = (sourceHint) => {
    if (!workSourceRelPaths) return workspaceStore.resolveTenderSourceDocxPath(sourceHint);
    const hint = String(sourceHint || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!hint || hint === '招标原件') return workSourceRelPaths;
    const fileName = path.posix.basename(hint);
    if (!fileName || fileName === '招标原件') return workSourceRelPaths;
    const matched = workSourceRelPaths.find((item) => path.posix.basename(item) === fileName || item === hint);
    return matched ? [matched] : [];
  };
  const notifyDiagnosis = (message) => onActivity?.({ message, visible: true });

  try {
    step(1, '抽取投标模版章节');
    workspaceStore.clearBidTemplate();
    agentService?.deletePersistentTask?.(TEMPLATE_EXTRACTION_AGENT_TASK_KEY);

    const runExtractChapters = async () => {
      if (hasAllSources(items)) {
        await extractTemplateChapters({
          openXmlHelperService,
          businessSources: listActiveSources(),
          resolveAgentSources: resolveActiveSources,
          templateChapters: items,
          chapters: chaptersFromItems(items),
          output: workspaceStore.getBidTemplateSourceRelativePath(),
          signal,
        });
      } else {
        await runLocateAgent({
          agentService,
          workspaceStore,
          openXmlHelperService,
          items,
          taskId,
          files: materials,
          signal,
          onActivity,
          listBusinessSources: listActiveSources,
          resolveAgentSources: resolveActiveSources,
        });
      }
    };

    if (typeof agentService?.runStepWithDiagnosis === 'function') {
      await agentService.runStepWithDiagnosis({
        title: '投标模版提取',
        stage: '抽取章节',
        goal: '从招标 Word 原件抽出已确认目录章节，生成模版源底稿',
        work: runExtractChapters,
        getEditableFiles: () => ensureWorkSourceCopies().absPaths,
        signal,
        notify: notifyDiagnosis,
      });
    } else {
      await runExtractChapters();
    }

    step(2, '预扫描章节结构与初始待填候选');
    const runScanTemplateFields = () => scanTemplateFields({
      openXmlHelperService,
      input: workspaceStore.getBidTemplateSourceRelativePath(),
      signal,
    });
    const { candidateData, templateText } = typeof agentService?.runStepWithDiagnosis === 'function'
      ? await agentService.runStepWithDiagnosis({
        title: '投标模版提取',
        stage: '扫描待填位置',
        goal: '扫描已抽出的模版源底稿，识别章节结构摘要、初始候选与模版正文文本',
        work: runScanTemplateFields,
        getEditableFiles: () => (fs.existsSync(workspaceStore.getBidTemplateSourcePath()) ? [workspaceStore.getBidTemplateSourcePath()] : []),
        signal,
        notify: notifyDiagnosis,
      })
      : await runScanTemplateFields();

    workspaceStore.writeBidTemplateScan(candidateData);
    workspaceStore.writeBidTemplateText(templateText);

    if (!workspaceStore.hasBidTemplate()) {
      throw new Error('助手没有同时写出投标模版源底稿和预扫描文件');
    }

    const candidateCount = Array.isArray(candidateData?.candidates) ? candidateData.candidates.length : 0;
    const chapterCount = Array.isArray(candidateData?.chapters) ? candidateData.chapters.length : items.length;
    onActivity?.({ message: `已提取 ${chapterCount} 个模版章节（预扫描识别 ${candidateCount} 处初始候选）`, visible: true });

    return {
      status: 'success',
      field_count: candidateCount,
      chapter_count: chapterCount,
    };
  } finally {
    fs.rmSync(workSourcesDir, { recursive: true, force: true });
  }
}

module.exports = {
  COMMON_ENTITY_NAMING_RULE,
  TEMPLATE_FIELDS_OUTPUT_FILE,
  buildCompactPart,
  chaptersFromItems,
  disambiguateRuleFieldNames,
  disambiguateSplitContainerNames,
  formatCredentialImageCategories,
  hasAllSources,
  leafFieldIdentity,
  locationKind,
  resolvePartAttributes,
  runTemplateExtractionTask,
  sliceCandidates,
  sliceTemplateText,
  splitTemplateText,
};
