const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { extractAiSource } = require('../../utils/aiSourceExtraction.cjs');
const { assertHtmlStructure, closeOpenTemplates } = require('../../utils/htmlStructure.cjs');
const { warmPromptPrefix, sharedPrefixMessages } = require('../../utils/promptPrefixCache.cjs');
const { isInsufficientBalanceError } = require('../../utils/aiHttpError.cjs');
const { createAiBatchGuard, isBatchCancelled } = require('../../utils/aiBatchGuard.cjs');
const { countReadableWords } = require('../../utils/wordCount.cjs');
const { TASK_FILE_WRITING, taskFilePath, readTaskFile, compactResults } = require('../contentGenerationTaskFiles.cjs');
const { runAiBatch, requestWithFollowUp, topLevelNodes, spliceHtml, collectIds, uniqueId, writeHtml } = require('../contentGenerationAiBatch.cjs');
const { countHtmlWords } = require('../contentGenerationWordTools.cjs');
const { ORIGINAL_GENERATION, resolveImageKinds, imageGenerationList, imageKindNames } = require('../contentImageKinds.cjs');
const { AI_IMAGE_STYLES } = require('../aiImageStyles.cjs');
const { originalImageReferences } = require('./originalRangeRestorerTool.cjs');

const TOOL_ID = 'ai-batch-requester';
const CONTENT_PLAN_VERSION = 6;
const ADDED_SECTION_TARGET_WORDS = 1200;
let imageLayoutModulePromise = null;

// 动态加载共享配图布局分配公式模块。
function loadImageLayoutModule() {
  if (!imageLayoutModulePromise) {
    imageLayoutModulePromise = import(pathToFileURL(path.join(__dirname, '..', '..', 'shared', 'imageLayout', 'index.mjs')).href);
  }
  return imageLayoutModulePromise;
}

// 原子写入 UTF-8 文本文件。
function writeUtf8Atomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, String(content ?? ''), 'utf8');
  fs.renameSync(tempPath, filePath);
}

// 生成原方案导入图片的确定性原图相对引用。
function toRestoredImageAssetRef(sourceRef) {
  const ext = path.posix.extname(decodeURIComponent(new URL(sourceRef).pathname));
  return `原图/${crypto.createHash('sha256').update(sourceRef).digest('hex')}${ext}`;
}

// 计算全文总字数目标中位值。
function getContentWordTarget({ minimumWords = 0, maximumWords = 0 } = {}) {
  if (minimumWords > 0 && maximumWords > 0) return Math.round((minimumWords + maximumWords) / 2);
  if (minimumWords > 0) return minimumWords;
  if (maximumWords > 0) return maximumWords;
  return 0;
}

// 按表格需求档位计算数据表小节上限。
function maxTablesForRequirement(requirement, targetCount) {
  if (requirement === 'none') return 0;
  if (requirement === 'minimal') return Math.min(2, targetCount);
  if (requirement === 'moderate') return Math.min(targetCount, Math.max(2, Math.round(targetCount * 0.25)));
  return null;
}

// 构造事实缺失处理策略文案。
function globalFactsInstructions(mode) {
  if (mode === 'omit') return '全局事实与招标原文未明确的事项直接略去，不编造具体姓名、设备编号或承诺数值，也不输出占位符。';
  if (mode === 'placeholder') return '全局事实与招标原文未明确但行文确需提及的关键事项，统一使用【待填写：具体事项】显式占位，不编造虚构信息。';
  return '全局事实未覆盖的工程常规技术参数与实施细节，结合项目实际给出合理、具体、可执行的工程表述，但不得与已确定的全局事实或招标要求冲突。';
}

// 按本节是否存在还原底稿及已确定的字数阈值，由程序定死单节写作任务模式。
function resolveSectionWritingMode({ hasDraft, restoredWords, targetWords, existingTotalWords, maximumWords }) {
  if (!hasDraft) return 'generate';
  if ((targetWords > 0 && restoredWords >= targetWords) || (maximumWords > 0 && existingTotalWords >= maximumWords)) {
    return 'organize_restored';
  }
  return 'expand_restored';
}

// 按程序已确定的单节任务模式（全新撰写 / 底稿只整理不扩写 / 底稿保留并扩写）拼装无条件分支的单节写作提示词。
function buildSectionWritingPrompt(section, job, restoredText) {
  const mode = section.writing_mode;
  const plan = section.content_plan || {};
  const targetWords = Number(plan.target_words || 0);
  const tableNeeded = Boolean(plan.table?.needed);
  const tablePurpose = String(plan.table?.purpose || '').trim();
  const instructions = String(job.instructions || '').trim();
  const references = String(job.references || '').trim() || '未提供';

  const headerLines = [
    `- 章节编号：${section.number}`,
    `- 章节标题：${section.title}`,
    `- 章节层级路径：${section.chapter_path || section.title}`,
    `- 章节描述：${section.description || section.title}`,
    `- 写作重点：${plan.writing_focus || section.description || section.title}`,
  ].join('\n');

  if (mode === 'generate') {
    const taskLine = targetWords > 0
      ? `全新撰写本节受限 HTML 正文，目标字数约 ${targetWords} 字（统计可读正文，不含 HTML 标签与 template 提示词）。`
      : '全新撰写本节受限 HTML 正文，不设固定字数限制，围绕章节职责与写作重点充实展开。';
    const tableLine = tableNeeded
      ? `本节需包含数据表格（表格用途：${tablePurpose}）。`
      : '本节不使用数据表格。';
    const imageLine = instructions || '无新增配图安排，无额外补充要求（本节不输出任何 figure 配图块）。';
    return `本节章节信息：\n${headerLines}\n\n本节执行指令：\n- 写作任务：${taskLine}\n- 表格要求：${tableLine}\n\n本节配图安排与补充要求：\n${imageLine}\n\n补充参考资料摘录：\n${references}`;
  }

  const restoredWords = Number(section.restored_content?.words || 0);
  const restoredImages = section.restored_content?.images || [];
  const taskLine = mode === 'organize_restored'
    ? '将下方“本节已还原底稿”完整整理并转换为受限 HTML。完整保留底稿中的全部实质信息、技术参数、措施与承诺（与全局事实设定冲突处以全局事实设定为准），不得用重新撰写的内容替代底稿应保留的信息；本节只做格式与结构整理，不扩写新增篇幅，也严禁删减或压缩底稿实质内容。'
    : (targetWords > 0
        ? `完整保留下方“本节已还原底稿”中的全部实质信息、技术参数、措施与承诺（与全局事实设定冲突处以全局事实设定为准），不得用重新撰写的内容替代底稿应保留的信息；在此基础上结合项目背景与本节写作重点补充扩写并转换为受限 HTML，使整节可读正文总字数达到约 ${targetWords} 字（当前底稿 ${restoredWords} 字）。`
        : '完整保留下方“本节已还原底稿”中的全部实质信息、技术参数、措施与承诺（与全局事实设定冲突处以全局事实设定为准），不得用重新撰写的内容替代底稿应保留的信息；在此基础上结合项目背景与本节写作重点适当补充扩写并转换为受限 HTML。');
  const tableLine = tableNeeded
    ? `完整保留底稿中所有原有表格的数据与含义并转为受限 HTML 表格；另可围绕“${tablePurpose}”按需补充数据表格。`
    : '完整保留底稿中所有原有表格的数据与含义并转为受限 HTML 表格；除底稿原有表格外，不额外新增其他数据表格。';
  const originalImagesBlock = restoredImages.length > 0
    ? `\n- 原图保留要求：按底稿原有出现顺序完整保留以下 ${restoredImages.length} 张原方案图片（figure 填写 data-yb-generation="${ORIGINAL_GENERATION}"，template[data-yb-role="prompt"] 写“复用原方案图片，不重新生成”，img 的 data-yb-asset-ref 直接填写对应路径）：\n${restoredImages.map((img, idx) => `  ${idx + 1}. 底稿原引用 ${img.source_ref} -> data-yb-asset-ref="${img.asset_ref}"`).join('\n')}`
    : '';
  const imageLine = instructions || '无新增配图安排，无额外补充要求。';

  return `本节章节信息：\n${headerLines}\n\n本节执行指令：\n- 写作任务：${taskLine}\n- 表格要求：${tableLine}${originalImagesBlock}\n\n本节新增配图安排与补充要求：\n${imageLine}\n\n补充参考资料摘录：\n${references}\n\n本节已还原底稿（完整内容）：\n${restoredText}`;
}

// 按全文目标字数与编排提议比例精确分配各节正整数目标字数。
function allocateContentWordTargets(plansMap, wordControl, totalAiSections, isIncremental = false) {
  const entries = [...plansMap.values()];
  if (!entries.length) return;
  if (isIncremental) {
    entries.forEach((plan) => { plan.target_words = ADDED_SECTION_TARGET_WORDS; });
    return;
  }
  const totalTarget = getContentWordTarget(wordControl);
  if (!totalTarget) {
    entries.forEach((plan) => { plan.target_words = wordControl.sectionWords || 0; });
    return;
  }
  const budget = Math.round((totalTarget * entries.length) / Math.max(1, totalAiSections));
  if (budget < entries.length) {
    throw new Error('正文目标字数不足以为每个小节分配字数，请调整字数配置或目录规模。');
  }
  if (entries.some(plan => !Number.isInteger(plan.target_words) || plan.target_words <= 0)) {
    throw new Error('已设置全文字数要求，正文编排必须为每个目标小节提供正整数 target_words。');
  }
  const proposedTotal = entries.reduce((sum, plan) => sum + plan.target_words, 0);
  if (proposedTotal === budget) return;
  const allocations = entries.map((plan, index) => {
    const exact = 1 + ((budget - entries.length) * plan.target_words) / proposedTotal;
    return { plan, index, words: Math.floor(exact), fraction: exact - Math.floor(exact) };
  });
  const remainder = budget - allocations.reduce((sum, item) => sum + item.words, 0);
  allocations.sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  allocations.forEach((item, index) => {
    item.plan.target_words = item.words + (index < remainder ? 1 : 0);
  });
}

// 均匀抽取不超过上限的数据表候选小节。
function pickDistributedTableTargets(candidateIds, limit) {
  if (limit <= 0 || !candidateIds.length) return new Set();
  if (candidateIds.length <= limit) return new Set(candidateIds);
  const selected = new Set();
  for (let slot = 0; slot < limit; slot += 1) {
    const start = Math.floor((slot * candidateIds.length) / limit);
    const end = Math.floor(((slot + 1) * candidateIds.length) / limit);
    const group = candidateIds.slice(start, Math.max(start + 1, end));
    selected.add(group[Math.floor(group.length / 2)] || group[0]);
  }
  return selected;
}

// 按配图比例档位与适配评分选出承接新增配图的小节集合。
function selectContentImageTargets(aiLeafIds, plansById, imageQuantity) {
  const limit = Math.floor((aiLeafIds.length * Number(imageQuantity || 0)) / 100);
  const candidates = aiLeafIds
    .filter(id => (plansById[id]?.plan?.image_suitability_score || 0) > 0)
    .sort((a, b) => (plansById[b].plan.image_suitability_score || 0) - (plansById[a].plan.image_suitability_score || 0));
  return new Set(candidates.slice(0, limit));
}

// 生成《正文编排决策.json》内容并同步写入 contentBodyDir（同时返回 extraFiles 供会话工作区挂载）。
async function buildAiDecisionsArtifacts({
  contentBodyDir,
  sessionWorkspaceDir,
  catalog,
  projectContext,
  storedContentPlans,
}) {
  const imageLayout = await loadImageLayoutModule();
  const settings = catalog.read('project.settings');
  const options = settings.contentGenerationOptions || {};
  const wordControl = settings.wordControl || { minimumWords: 0, maximumWords: 0, sectionWords: 0 };
  const { leaves } = catalog.read('outline.tree');
  const allAiLeafIds = leaves.filter(({ item }) => item.content_mode === 'ai-generate').map(({ item }) => item.id);
  const checkTotalWords = projectContext.mode === 'normal' && projectContext.targetNodes.length === allAiLeafIds.length;
  const { drafts } = catalog.read('runtime.restored_drafts');
  const hasRestored = catalog.has('runtime.restored_drafts');
  const existingTotalWords = hasRestored
    ? allAiLeafIds.reduce((sum, id) => {
        const htmlPath = path.join(contentBodyDir, `正文/${encodeURIComponent(id)}.html`);
        if (fs.existsSync(htmlPath)) {
          const html = fs.readFileSync(htmlPath, 'utf8').trim();
          if (html) return sum + countHtmlWords(html);
        }
        const draft = drafts[id];
        return sum + (draft ? (draft.words ?? countReadableWords(draft.content)) : 0);
      }, 0)
    : 0;
  const extraFiles = [];

  const sections = projectContext.targetNodes.map((node) => {
    const plan = storedContentPlans[node.id]?.plan || {
      writing_focus: node.description || node.title,
      target_words: wordControl.sectionWords || 0,
      image_suitability_score: 0,
      image_needed: false,
      knowledge: { item_ids: [] },
      table: { needed: false, purpose: '' },
    };
    const draft = hasRestored ? drafts[node.id] : null;
    const restoredRel = draft ? `已还原底稿/${encodeURIComponent(node.id)}.md` : null;
    const restoredWords = draft ? (draft.words ?? countReadableWords(draft.content)) : 0;
    const writingMode = resolveSectionWritingMode({
      hasDraft: Boolean(draft),
      restoredWords,
      targetWords: Number(plan.target_words || 0),
      existingTotalWords,
      maximumWords: Number(wordControl.maximumWords || 0),
    });
    if (draft && restoredRel) {
      extraFiles.push({ path: restoredRel, content: draft.content });
    }
    return {
      id: node.id,
      number: node.number,
      title: node.title,
      description: node.description || node.title,
      chapter_path: node.chapterPath || node.title,
      content_mode: 'ai-generate',
      writing_mode: writingMode,
      file: node.file,
      content_plan: plan,
      ...(draft ? {
        restored_content: {
          file: restoredRel,
          words: restoredWords,
          images: draft.images || [...new Set(originalImageReferences(draft.content))].map(source_ref => ({
            source_ref,
            asset_ref: toRestoredImageAssetRef(source_ref),
          })),
        },
      } : {}),
    };
  });

  const shares = imageLayout.resolveImageLayoutShares(options);
  const hasLayout = Object.values(shares).some(share => share > 0);
  const imageKinds = resolveImageKinds(options);
  const totalGroups = hasLayout && imageKinds.length
    ? sections.filter(s => s.content_plan?.image_needed === true).length
    : 0;
  const imageLayoutQuota = {
    total_groups: totalGroups,
    ...imageLayout.allocateImageLayoutGroups(totalGroups, shares),
  };

  const hasAi = imageKinds.includes('ai');
  const darkClause = projectContext.isDarkBid
    ? '\n暗标强制要求：本项目为暗标，所有新增配图必须为 100% 纯黑白灰阶（禁止任何彩色色值或企业名称徽标），正文文字禁止出现投标人实名信息。'
    : '';
  const imageRequirements = !imageKinds.length
    ? `无图：不安排新增配图、不留图片占位、不调用配图工具。${hasRestored ? '已有原图按对应关系直接复用。' : ''}`
    : `配图：按 image_layout_quota 分配本轮新增配图布局（可用方式：${imageKindNames(imageKinds)}）。${hasAi ? `AI 图片目标占比约 60%，可选画面形式：${Object.values(AI_IMAGE_STYLES).map(s => `${s.label}（${s.usage}）`).join('、')}。` : ''}${darkClause}`;

  const wordRequirements = `全文最少字数：${wordControl.minimumWords || '不限制'}；全文最多字数：${wordControl.maximumWords || '不限制'}。字数统计不含 HTML 标签及配图提示词。`;

  const decisions = {
    execution_summary: {
      total_ai_sections: sections.length,
      target_sections: sections.length,
      target_words: sections.reduce((sum, s) => sum + (s.content_plan?.target_words || 0), 0),
      unspecified_word_target_sections: sections.filter(s => !s.content_plan?.target_words).length,
      image_candidate_ids: sections.filter(s => s.content_plan?.image_needed === true).map(s => s.id),
      table_section_ids: sections.filter(s => s.content_plan?.table?.needed === true).map(s => s.id),
    },
    image_layout_quota: imageLayoutQuota,
    table_requirement: projectContext.tableRequirement,
    word_requirements: wordRequirements,
    word_control: {
      minimumWords: wordControl.minimumWords,
      maximumWords: wordControl.maximumWords,
      checkTotalWords,
    },
    image_requirements: imageRequirements,
    global_facts_mode: projectContext.globalFactsMode,
    global_facts_requirements: globalFactsInstructions(projectContext.globalFactsMode),
    has_knowledge_base: catalog.has('knowledge.selected'),
    targets: sections,
  };

  const decisionsJson = `${JSON.stringify(decisions, null, 2)}\n`;
  writeUtf8Atomic(path.join(contentBodyDir, '正文编排决策.json'), decisionsJson);
  if (sessionWorkspaceDir && fs.existsSync(sessionWorkspaceDir)) {
    for (const f of extraFiles) writeUtf8Atomic(path.join(sessionWorkspaceDir, f.path), f.content);
    writeUtf8Atomic(path.join(sessionWorkspaceDir, '正文编排决策.json'), decisionsJson);
    const sectionsTaskAbs = path.join(sessionWorkspaceDir, taskFilePath('sections'));
    if (!fs.existsSync(sectionsTaskAbs) || !fs.readFileSync(sectionsTaskAbs, 'utf8').trim()) {
      const prefilledSections = {
        sections: sections.map(s => ({
          section_id: s.id,
          instructions: '',
          references: '',
        })),
      };
      writeUtf8Atomic(sectionsTaskAbs, `${JSON.stringify(prefilledSections, null, 2)}\n`);
    }
  }
  extraFiles.push({ path: '正文编排决策.json', content: decisionsJson });
  return { decisions, extraFiles };
}

// 执行通用正文编排阶段的缓存复用检查、字数/配图/表格统筹落盘与决策文件挂载动作。
async function executeDirect({
  options = {},
  catalog,
  projectContext,
  contentBodyDir,
  sessionWorkspaceDir,
  storedContentPlans = {},
  isIncremental = false,
  validatedValue,
  stageBag = {},
  onPlansPersisted = () => {},
}) {
  const action = options.action;
  if (!stageBag.currentPlans) stageBag.currentPlans = { ...storedContentPlans };

  if (action === 'check-reusable-plans') {
    const canReuse = projectContext.mode === 'normal'
      && projectContext.targetNodes.length > 0
      && projectContext.targetNodes.every((n) => {
        const sp = stageBag.currentPlans[n.id];
        return sp
          && Number(sp.plan_version) === CONTENT_PLAN_VERSION
          && sp.table_requirement === projectContext.tableRequirement
          && sp.plan?.writing_focus;
      });
    if (!canReuse) return {};
    const { extraFiles } = await buildAiDecisionsArtifacts({
      contentBodyDir,
      sessionWorkspaceDir,
      catalog,
      projectContext,
      storedContentPlans: stageBag.currentPlans,
    });
    stageBag.extraFiles = extraFiles;
    return { skipStage: true, extraFiles };
  }

  if (action === 'ensure-decisions-mounted') {
    const { extraFiles } = await buildAiDecisionsArtifacts({
      contentBodyDir,
      sessionWorkspaceDir,
      catalog,
      projectContext,
      storedContentPlans: stageBag.currentPlans,
    });
    stageBag.extraFiles = extraFiles;
    return { extraFiles };
  }

  if (action === 'commit-planning-stage') {
    if (!validatedValue?.plans) return {};
    const settings = catalog.read('project.settings');
    const { leaves } = catalog.read('outline.tree');
    const allAiLeafIds = leaves.filter(({ item }) => item.content_mode === 'ai-generate').map(({ item }) => item.id);
    const plansMap = new Map();
    for (const item of validatedValue.plans) {
      plansMap.set(item.id, {
        ...item.content_plan,
        table: projectContext.tableRequirement === 'none'
          ? { needed: false, purpose: '' }
          : item.content_plan.table,
      });
    }
    allocateContentWordTargets(plansMap, settings.wordControl, allAiLeafIds.length, isIncremental);
    const maxTables = maxTablesForRequirement(projectContext.tableRequirement, allAiLeafIds.length);
    if (maxTables !== null) {
      const candidates = [...plansMap.entries()].filter(([, p]) => p.table?.needed).map(([id]) => id);
      const chosen = pickDistributedTableTargets(candidates, maxTables);
      for (const id of candidates) {
        if (!chosen.has(id)) {
          plansMap.set(id, { ...plansMap.get(id), table: { needed: false, purpose: '' } });
        }
      }
    }
    const nextStoredPlans = { ...stageBag.currentPlans };
    const nowIso = new Date().toISOString();
    for (const [id, plan] of plansMap.entries()) {
      nextStoredPlans[id] = {
        plan_version: CONTENT_PLAN_VERSION,
        plan,
        table_requirement: projectContext.tableRequirement,
        updated_at: nowIso,
      };
    }
    const imageSelected = selectContentImageTargets(allAiLeafIds, nextStoredPlans, projectContext.imageQuantity);
    for (const id of plansMap.keys()) {
      nextStoredPlans[id] = {
        ...nextStoredPlans[id],
        plan: { ...nextStoredPlans[id].plan, image_needed: imageSelected.has(id) },
      };
    }
    stageBag.currentPlans = nextStoredPlans;
    onPlansPersisted(nextStoredPlans);
    const { extraFiles } = await buildAiDecisionsArtifacts({
      contentBodyDir,
      sessionWorkspaceDir,
      catalog,
      projectContext,
      storedContentPlans: nextStoredPlans,
    });
    stageBag.extraFiles = extraFiles;
    return { extraFiles };
  }

  throw new Error(`ai-batch-requester 不支持的直调动作：${action}`);
}

// 校验输出为带 yibiao:block 分隔注释的有效受限 HTML 正文。
function checkSectionHtml(html) {
  const content = String(html || '').trim();
  if (!content.startsWith('<!-- yibiao:block -->') || content.includes('```') || !/<(?:p|ol|ul|table|figure)\b/i.test(content) || !countHtmlWords(content)) {
    throw new Error('必须输出带 yibiao:block 分隔的有效受限 HTML 正文，不得输出 Markdown 或代码围栏');
  }
  return content;
}

// 构造通用技术正文写作公共指令。
function writingInstructions(hasKnowledgeBase) {
  return `根据项目背景、章节描述和编排重点编写投标正文。明确说明与本节相关的实施措施、执行条件、责任分工或交付成果。内容应准确、具体、可执行，使用正式、简洁的书面语言，避免宣传性表述、缺少具体内容的概括和重复表达。\n使用参考资料时，应将适用内容整理为当前项目的方案表述，不在正文中提及${hasKnowledgeBase ? '知识库、' : ''}历史文档或素材来源。全局事实设定用于统一项目事实口径，不是本节必须逐项覆盖的写作清单。本节内容范围以标题、章节描述和编排重点为准。仅在说明本节内容确有需要时使用相关事实，不为覆盖全局事实增加无关段落，也不在各节重复罗列项目概况、人员、设备或制度。写作内容和全局事实不冲突即可，不要求完全引用全局事实。全局事实未明确的信息，按本次事实缺失处理要求执行。\n只输出受限 HTML 正文，不输出 Markdown、代码围栏、外层章节标题或解释。除 img 等空元素外，每个元素都写出对应的结束标签；每个 figure 以 </figure> 结束并直接包含一个 img，figure 不放在段落、列表项或加粗、链接等行内元素中。篇幅较长时也要先保证 HTML 结构完整。内部层次用普通段落、列表或无编号加粗引导语；有序列表仅用于步骤、流程和时间顺序。\n正文禁止使用 LaTeX 语法，包括 $...$、$$...$$、\\(...\\)、\\[...\\] 及 \\frac、\\text、\\circ 等命令。公式、参数和单位使用普通文字、Unicode 数学符号及受限 HTML 的 <sup>、<sub> 表达，例如 22 ℃ ± 2 ℃、40%～65%、≥30 m<sup>3</sup>/(h·人)。参考材料中的 LaTeX 在写入正文时也须转换为上述表达，保持数值、单位和含义不变。`;
}

// 按候选路径依次读取工作区或共享正文目录中的材料文件。
function readFirstExisting(candidates, fallback = '') {
  for (const filePath of candidates) {
    if (filePath && fs.existsSync(filePath)) return fs.readFileSync(filePath, 'utf8');
  }
  return fallback;
}

// 创建挂载到持久会话的批量生成正文小节工具（generate-sections）。
function createGenerateSectionsTool({
  aiService,
  generationOptions = {},
  hasKnowledgeBase = false,
  signal,
  activity = { pending: 0 },
  onActivity,
  onProgress = () => {},
  onSectionSaved = () => {},
  failTask = () => {},
  contentBodyDir,
  recordInvocation,
}, { Type, workspaceDir }) {
  const bodyDir = contentBodyDir || workspaceDir;
  const imageKinds = resolveImageKinds(generationOptions);
  const hasAiImages = imageKinds.includes('ai');
  const imagePlanNote = imageKinds.length
    ? `配图安排包含布局、组数、逐图表达目的、图片类型和生成方式（${imageGenerationList(imageKinds)}）${hasAiImages ? '，AI 图片另写明画面类型、主体、视角景别和画面形式' : ''}；`
    : '';
  let inputCache = null;

  // 延迟加载编排决策与公共规范材料（确保编排阶段完成后读取最新快照）。
  function loadInput() {
    if (!inputCache) {
      const decisionsPath = [
        path.join(workspaceDir, '正文编排决策.json'),
        path.join(workspaceDir, '任务/基础编排生效决策.json'),
      ].find(p => fs.existsSync(p));
      if (!decisionsPath) throw new Error('未找到 正文编排决策.json，请先完成基础编排阶段');
      const decisions = JSON.parse(fs.readFileSync(decisionsPath, 'utf8'));
      const targets = new Map((decisions.targets || []).map(section => [section.id, section]));
      const savedIds = new Set((decisions.targets || []).filter(section => {
        const target = path.join(bodyDir, section.file);
        return fs.existsSync(target) && Boolean(fs.readFileSync(target, 'utf8').trim());
      }).map(section => section.id));
      inputCache = {
        decisions,
        targets,
        savedIds,
        overview: readFirstExisting([
          path.join(workspaceDir, '项目概述.md'),
          path.join(workspaceDir, '材料/招标关键信息与评分要求.md'),
        ], '未提供项目概述。'),
        facts: readFirstExisting([
          path.join(workspaceDir, '材料/全局事实设定.md'),
          path.join(bodyDir, '全局事实设定.md'),
          path.join(workspaceDir, '全局事实设定.md'),
        ], '未设定全局事实。'),
        rules: readFirstExisting([
          path.join(workspaceDir, '规范/受限HTML生成规范.md'),
          path.join(bodyDir, '受限HTML生成规范.md'),
          path.join(workspaceDir, '受限HTML生成规范.md'),
        ]),
        imageTypes: readFirstExisting([
          path.join(workspaceDir, '规范/配图类型对照表.md'),
          path.join(bodyDir, '配图类型对照表.md'),
          path.join(workspaceDir, '配图类型对照表.md'),
        ]),
        template: readFirstExisting([
          path.join(workspaceDir, '规范/正文模板.html'),
          path.join(bodyDir, '正文模板.html'),
          path.join(workspaceDir, '正文模板.html'),
        ]),
        config: readFirstExisting([
          path.join(bodyDir, '所选模板配置.json'),
          path.join(workspaceDir, '所选模板配置.json'),
        ], '{}'),
      };
    }
    return inputCache;
  }

  return {
    name: 'generate-sections',
    label: '批量生成正文小节',
    description: `读取 ${taskFilePath('sections')} 中的全部小节并提交生成受限 HTML，格式为 {"sections":[{"section_id":"…","instructions":"…","references":"…"}]}，每项三个字段都必填。section_id 原样填写正文编排决策 targets 中本节的 id，不使用 number。instructions 仅填写本节新增配图安排，以及已有编排和公共规则之外确有必要的补充要求：${imagePlanNote}没有新增配图和补充要求时填空字符串，失败重试时可填写具体纠错要求。references 为${hasKnowledgeBase ? '知识库等' : ''}补充资料的相关原文摘录并注明来源，完整全局事实由程序提供，无补充资料时填空字符串。程序自动提供本节编排、完整全局事实及公共材料，无需复述目标字数、写作重点、表格安排和格式规则。已生成正文的小节自动跳过，重复提交同一任务文件不会重写；确需整节重写时该项加 "regenerate": true。${TASK_FILE_WRITING}程序队列按用户配置控制实际并发，超出上限的任务自动排队，各节独立落盘。返回 total、success、skipped 和 unresolved（失败小节及原因）；失败小节修正文件中的要求后再次提交即可。`,
    executionMode: 'sequential',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_callId, _params, toolSignal, onUpdate) {
      const { decisions, targets, savedIds, overview, facts, rules, imageTypes, template, config } = loadInput();
      const combinedSignal = AbortSignal.any([signal, toolSignal].filter(Boolean));
      const { sections: jobs } = readTaskFile(workspaceDir, 'sections');
      const ids = jobs.map(section => section.section_id);
      const invalid = ids.filter((id, index) => !targets.has(id) || ids.indexOf(id) !== index);
      if (invalid.length) {
        throw new Error(`任务文件只能包含本次目标小节，且同一小节不能重复出现：${[...new Set(invalid)].join('、')}`);
      }
      const generated = id => {
        const file = path.join(bodyDir, targets.get(id).file);
        return fs.existsSync(file) && Boolean(fs.readFileSync(file, 'utf8').trim());
      };
      const skipped = new Map(jobs.filter(job => !job.regenerate && generated(job.section_id))
        .map(job => [job.section_id, { section_id: job.section_id, file: targets.get(job.section_id).file, status: 'skipped' }]));
      const pending = jobs.filter(job => !skipped.has(job.section_id));
      for (const id of skipped.keys()) savedIds.add(id);
      onActivity?.({
        progress: {
          step: 'writing',
          label: '正在生成小节正文',
          unit: '节',
          total: targets.size,
          items: ids.map(id => ({ id, status: skipped.has(id) ? 'success' : 'running' })),
        },
      });
      activity.pending += 1;

      const hasAnyRestoredImages = (decisions.targets || []).some(s => s.restored_content?.images?.length > 0);
      const originalAssetNote = hasAnyRestoredImages
        ? '本节执行指令列出的原方案图片直接填写给定的 asset_ref；'
        : '';
      const system = `${writingInstructions(decisions.has_knowledge_base)}\n\n本次事实处理要求：\n${decisions.global_facts_requirements}\n\n${rules}\n\n配图类型对照表（据此确定新增图片的生成类型）：\n${imageTypes}\n\n本次配图要求：\n${decisions.image_requirements}\n\n写作执行要求：\n严格执行单节消息中给出的“本节执行指令”（写作任务、字数与表格要求）。仅按“本节配图安排与补充要求”中主 Agent 分配的布局、组数、表达目的和生成方式新增图片，不自行改变生成方式；${hasAiImages ? 'AI 图片的 template 按分配的画面类型、主体、视角景别正向描述画面，并注明画面形式名称；' : ''}不自行分配全局名额${hasAiImages ? '或独立承担 AI 图片占比目标' : ''}；未分配新增配图布局时不输出新增配图块，并发正文写作阶段只生成新增图片的受限 HTML 结构，填写生成类型、用途说明、替代文本及必要图注，暂不填写新增图片资源引用（主 Agent 生成图片后补入工具返回的 asset_ref）。${originalAssetNote}你没有文件检索或图片生成工具，仅核对本次请求提供的材料；规范中要求主 Agent 读取文件、生成图片及提交结果清单的操作不由你执行，只返回本节 HTML，不虚构图片路径。`;
      const sharedInput = `项目概述：\n${overview}\n\n全局事实设定（完整内容）：\n${facts}\n\n受限 HTML 模板：\n${template}\n\n所选模板配置：\n${config}`;

      const guard = createAiBatchGuard({ signal: combinedSignal });
      let balanceError = null;
      try {
        if (pending.length > 1) {
          await warmPromptPrefix({
            aiService,
            messages: sharedPrefixMessages(system, sharedInput),
            signal: guard.signal,
            onActivity,
            logTitle: 'Agent HTML正文-公共前缀预热',
            label: '正文公共材料',
          });
        }
        const generatedResults = new Map((await Promise.all(pending.map(async job => {
          const section = targets.get(job.section_id);
          try {
            guard.signal.throwIfAborted();
            const restoredText = section.restored_content
              ? readFirstExisting([
                  path.join(workspaceDir, section.restored_content.file),
                  path.join(bodyDir, section.restored_content.file),
                ])
              : '';
            const sectionPrompt = buildSectionWritingPrompt(section, job, restoredText);
            const html = closeOpenTemplates(checkSectionHtml(extractAiSource(await aiService.chat({
              signal: guard.signal,
              logTitle: `Agent HTML正文-${section.number}-${section.title}`,
              reject_truncated_output: true,
              messages: sharedPrefixMessages(system, sharedInput, sectionPrompt),
            }), 'html'))).html;
            assertHtmlStructure(html, { checkSourceCompleteness: true });
            guard.signal.throwIfAborted();
            guard.success();
            const target = path.join(bodyDir, section.file);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(`${target}.tmp`, html, 'utf8');
            fs.renameSync(`${target}.tmp`, target);
            savedIds.add(section.id);
            onActivity?.({ progress: { step: 'writing', label: '正在生成小节正文', unit: '节', items: [{ id: section.id, status: 'success' }] } });
            const result = { section_id: section.id, file: section.file, words: countHtmlWords(html), status: 'success' };
            onSectionSaved({ sectionId: section.id, file: section.file, words: result.words });
            onProgress({ ...result, completed: savedIds.size, total: targets.size });
            onUpdate?.({ content: [{ type: 'text', text: `已保存 ${section.file}（${savedIds.size}/${targets.size}）` }], details: result });
            return result;
          } catch (error) {
            if (isInsufficientBalanceError(error) && !balanceError) balanceError = error;
            const cancelled = isBatchCancelled(error, guard.signal);
            if (!cancelled) guard.failure(error);
            onActivity?.({ progress: { step: 'writing', label: '正在生成小节正文', unit: '节', items: [{ id: section.id, status: cancelled ? 'cancelled' : 'error' }] } });
            const result = { section_id: section.id, status: 'error', error: error.message };
            onUpdate?.({
              content: [{ type: 'text', text: `${cancelled ? '已取消' : '生成失败'} ${section.file}：${error.message}` }],
              details: result,
            });
            return result;
          }
        }))).map(result => [result.section_id, result]));
        combinedSignal.throwIfAborted();
        const finalBalanceError = balanceError || aiService?.getScopeHaltedError?.();
        if (finalBalanceError) {
          failTask(finalBalanceError);
          throw finalBalanceError;
        }
        if (guard.error) {
          failTask(guard.error);
          throw guard.error;
        }
        const results = ids.map(id => skipped.get(id) || generatedResults.get(id));
        const summary = compactResults(results);
        recordInvocation?.(TOOL_ID, { total: summary.total, success: summary.success });
        return { content: [{ type: 'text', text: JSON.stringify(summary) }], details: { results } };
      } finally {
        activity.pending -= 1;
      }
    },
  };
}

// 创建挂载到会话的工具列表。
function createAgentTools(sessionContext, piToolContext) {
  return [createGenerateSectionsTool(sessionContext, piToolContext)];
}

module.exports = {
  TOOL_ID,
  CONTENT_PLAN_VERSION,
  ADDED_SECTION_TARGET_WORDS,
  resolveSectionWritingMode,
  buildSectionWritingPrompt,
  checkSectionHtml,
  writingInstructions,
  runAiBatch,
  requestWithFollowUp,
  topLevelNodes,
  spliceHtml,
  collectIds,
  uniqueId,
  writeHtml,
  createGenerateSectionsTool,
  createAgentTools,
  executeDirect,
};
