const fs = require('node:fs');
const path = require('node:path');
const contentRules = require('./contentRules/index.cjs');
const { collectActiveBidTemplateChapterIds, isEffectiveHtmlBodyLeaf } = require('./technicalPlanOutline.cjs');
const { hasRulePageChapters } = require('./contentTools/openxmlBusinessTemplateTool.cjs');

// 判断后台受管任务是否处于活跃执行或正在暂停状态。
function isActiveTaskStatus(status) {
  return status === 'running' || status === 'pausing';
}

// 正文生成（含全文、增量、暂停继续、失败重试、单节修改）与规则页码重编的入口单次校验器（零专项分类名硬编码）。
function validateContentPreflight({
  mode = 'normal',
  payload = {},
  plan,
  catalog,
  workspaceStore,
  templateStore,
  activeTasks = [],
  orchestratorService,
}) {
  const resume = Boolean(payload?.resume);
  const regenerate = !resume && !payload?.retryFailedSections && !payload?.retry_failed_sections && Boolean(payload?.regenerate || payload?.developerRestart);
  const runtime = plan?.contentGenerationRuntime || {};

  // 1. AI 调整锁定互斥校验（规则页码在 AI 调整改目录后允许单独重编）
  if (mode !== 'rule-page-only' && plan?.documentAdjustmentEnabled && !regenerate) {
    throw new Error('已启用投标文件 AI 调整，正文只能通过 AI 调整修改；如需重新生成，请选择全文重新生成');
  }

  // 2. 任务运行互斥校验
  if (mode === 'single-section' || mode === 'rule-page-only') {
    const busy = activeTasks.find(t => t?.group === 'technical-plan' && isActiveTaskStatus(t.status));
    if (busy) {
      throw new Error('当前技术方案任务正在运行，请等待完成后再操作');
    }
    if (mode === 'rule-page-only' && plan?.contentGenerationTask?.status === 'paused') {
      throw new Error('正文任务未结束，请完成或重置后再重新编制');
    }
  }

  // 3. 断点续跑状态校验（支持从已暂停或失败中断状态继续未完成任务）
  if (resume) {
    const taskStatus = plan?.contentGenerationTask?.status;
    if ((taskStatus !== 'paused' && taskStatus !== 'error') || !Array.isArray(runtime.tasks) || !runtime.tasks.length) {
      throw new Error('没有可继续的正文生成任务');
    }
  }

  // 4. 目录非空与无待分类校验
  if (!catalog.has('outline.tree')) {
    throw new Error('请先生成目录，再生成正文');
  }
  const { outline, leaves } = catalog.read('outline.tree');
  if (leaves.some(({ item }) => item?.content_mode === 'unclassified')) {
    throw new Error('目录中存在尚未分类的章节，请先返回目录页点击下一步完成分类');
  }

  // 5. 字数控制生效快照校验
  if (mode !== 'rule-page-only' && !plan?.outlineWordControlSnapshot) {
    throw new Error('缺少目录字数控制配置，请先重新确认目录字数设置');
  }

  const builtinDecls = contentRules.getBuiltinDeclarations().categories;
  const builtinModes = new Set(builtinDecls.map(d => d.contentMode));
  const hasSpecializedInOutline = leaves.some(
    ({ item }) => item?.content_mode && !builtinModes.has(item.content_mode) && item.content_mode !== 'unclassified',
  );

  const hasBidTemplate = catalog.has('bid_template.base_docx');
  const activeBusinessChapterIds = hasBidTemplate
    ? new Set(collectActiveBidTemplateChapterIds(catalog.read('bid_template.fields'), outline))
    : new Set();
  const htmlBodyLeaves = leaves.filter(({ item }) => isEffectiveHtmlBodyLeaf(item, activeBusinessChapterIds));

  // 单节修改目标预解析与专项模块完好性校验
  let singleTargetLeaf = null;
  let singleTargetIsHtml = false;
  if (mode === 'single-section') {
    const targetId = String(payload?.targetItemId || runtime?.target_item_id || '').trim();
    const matched = leaves.find(({ item }) => item.id === targetId);
    if (!matched) {
      throw new Error('未找到要修改的正文或附表小节');
    }
    singleTargetLeaf = matched.item;
    const isSpecialized = Boolean(singleTargetLeaf.content_mode && !builtinModes.has(singleTargetLeaf.content_mode));
    if (isSpecialized) {
      orchestratorService.verifyOrchestratorReady();
    }
    const guideDecl = isSpecialized
      ? orchestratorService.getGuideDeclarations().find(d => d.contentMode === singleTargetLeaf.content_mode)
      : null;
    singleTargetIsHtml = isEffectiveHtmlBodyLeaf(singleTargetLeaf, activeBusinessChapterIds);
    const singleTargetIsAdaptiveTemplate = Boolean(
      guideDecl?.outputKind === 'adaptive-business' && activeBusinessChapterIds.has(singleTargetLeaf.id),
    );
    if (!singleTargetIsHtml && !singleTargetIsAdaptiveTemplate) {
      throw new Error('未找到要修改的正文或专项小节');
    }
    const htmlFile = path.join(workspaceStore.getContentBodyDir(), '正文', `${encodeURIComponent(singleTargetLeaf.id)}.html`);
    if (singleTargetIsHtml && !isSpecialized && !fs.existsSync(htmlFile)) {
      throw new Error(`小节 ${singleTargetLeaf.number} ${singleTargetLeaf.title} 的正文 HTML 不存在，无法修改`);
    }
  } else if (mode === 'normal' && hasSpecializedInOutline) {
    orchestratorService.verifyOrchestratorReady();
  }

  // 6. 可执行目标非空校验
  if (mode === 'rule-page-only') {
    if (!hasBidTemplate || !hasRulePageChapters(workspaceStore, outline)) {
      throw new Error('当前项目没有需要重新编制的规则和页码小节');
    }
  } else if (mode === 'normal' && !resume) {
    if (!htmlBodyLeaves.length && !hasBidTemplate) {
      throw new Error('当前目录没有可生成的正文或附表小节，也没有可填写的商务模版');
    }
  }

  const hasHtmlTargets = mode === 'single-section'
    ? singleTargetIsHtml
    : (mode === 'normal' && htmlBodyLeaves.length > 0);
  const requiresGlobalFacts = hasHtmlTargets
    || (mode === 'single-section' && Boolean(singleTargetLeaf && !builtinModes.has(singleTargetLeaf.content_mode)));

  // 7. 全局事实完成校验
  if (requiresGlobalFacts && !catalog.has('facts.global')) {
    throw new Error('请先完成全局事实设定，再生成正文');
  }

  // 8. 导出排版模板存在校验（含 section-html 任务时必须有效）
  if (hasHtmlTargets) {
    const validTemplate = Boolean(plan?.exportTemplateId && templateStore?.getTemplate?.(plan.exportTemplateId));
    if (!validTemplate) {
      throw new Error('请先到“长嘛样”选择有效的导出模板');
    }
  }

  // 9. 原方案及原图完整性校验
  if (mode === 'normal' && Boolean(plan?.originalPlanFile?.markdownPath)) {
    const markdown = String(workspaceStore.readOriginalPlanMarkdown?.() || '');
    if (!markdown.trim()) {
      throw new Error('请先上传原方案，再生成正文');
    }
    workspaceStore.assertOriginalImageFiles(markdown);
  }

  return {
    outline,
    leaves,
    htmlBodyLeaves,
    hasBidTemplate,
    activeBusinessChapterIds,
    singleTargetLeaf,
  };
}

module.exports = {
  isActiveTaskStatus,
  validateContentPreflight,
};
