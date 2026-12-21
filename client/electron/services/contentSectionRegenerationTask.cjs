const fs = require('node:fs');
const { NATIVE_AGENT_TOOLS } = require('./agent/agentToolEnvironment.cjs');
const path = require('node:path');
const { CONTENT_GENERATION_AGENT_TASK_KEY, CONTINUE_PROMPT, wasStagePrompted, BASELINE_GROUPS, checkSectionHtml, listSectionFiles, upsertLockedPriceInFactsContent } = require('./contentGenerationAgent.cjs');
const { syncLockedBidTotalToBusinessTemplate } = require('./businessTemplateFillTask.cjs');
const { createContentGenerationImageTools, validateContentImageReferences, imageToolNames } = require('./contentGenerationImageTools.cjs');
const { resolveImageKinds, imageKindList } = require('./contentImageKinds.cjs');
const { countHtmlWords } = require('./contentGenerationWordTools.cjs');
const { convertContentSections } = require('./contentGenerationOutput.cjs');
const { findHtmlStructureIssues } = require('../utils/htmlStructure.cjs');
const { TASK_DIR, LIST_DIR, SECTION_MODIFICATION_SUBDIR, TASK_FILE_WRITING, taskFilePath, taskFileSchemas, clearTaskArtifacts } = require('./contentGenerationTaskFiles.cjs');
const { isHtmlBodyMode, collectOutlineLeaves } = require('./technicalPlanOutline.cjs');
const { formatGlobalFactsForPrompt } = require('./contentGenerationTask.cjs');
const { normalizeGlobalFactsMode } = require('./globalFactsTask.cjs');
const orchestratorService = require('./orchestratorService.cjs');
const {
  buildUploadedPricedBoqSpec,
  extractTenderUnpricedBoqMarkdown,
} = require('./pricedBoqMaterialService.cjs');
const {
  extractCredentialSpecializedInputs,
  buildBidRequirementsText,
  collectCompletedBodyDigest,
  buildSubmittedSectionArtifacts,
} = require('./contentGenerationSpecialized.cjs');

// 单节修改与正文主任务共用工作区，图片任务文件和清单放在独立子目录，不影响主任务未完成的任务文件。
const TASK_SUBDIR = `${TASK_DIR}/${SECTION_MODIFICATION_SUBDIR}`;
const IMAGE_TASK_KEYS = ['images', 'renderHtml', 'renderSvg', 'applyImages'];

// 从当前目录按稳定 ID 定位小节；显示编号和章节路径由当前树顺序计算。
function findSection(items, id, prefix = '', parents = []) {
  for (const [index, item] of items.entries()) {
    const number = prefix ? `${prefix}.${index + 1}` : String(index + 1);
    const nextParents = [...parents, item.title];
    if (item.id === id) return { ...item, number, chapter_path: nextParents.join(' > ') };
    const found = findSection(item.children || [], id, number, nextParents);
    if (found) return found;
  }
}

// 图片说明只覆盖已开启的生成方式；全部关闭（含无图）时本次不新增图片。
function modificationImageSteps(kinds) {
  if (!kinds.length) return '本次不新增图片，原方案图片和已有图片保持不变。';
  const hasHtml = kinds.includes('html');
  const hasSvg = kinds.includes('svg');
  const source = hasHtml || hasSvg;
  const sourceLabel = [hasHtml && 'HTML', hasSvg && 'SVG'].filter(Boolean).join('/');
  const renderFiles = [hasHtml && taskFilePath('renderHtml', TASK_SUBDIR), hasSvg && taskFilePath('renderSvg', TASK_SUBDIR)].filter(Boolean).join(' 或 ');
  return [
    `需要配图时先保存 figure 布局，再调用 list-section-images 读取本小节最新图片清单，可传本节 section_ids 直接取得明细；image_id 沿用清单标识，不自行重编，原图和未要求调整的有效图片直接复用。需要修正结构或提示词时可 read/edit 后重新提取。完成本次要求的配图生成、失败项修复和正文图片引用更新，保留有效的已有成果。清单${source ? '和源码' : ''}的读取、任务整理及处理批次由你自主决定，可分批读取、分批保存和提交，无需一次掌握全部图片明细。将本次待生成的新增图片写入 ${taskFilePath('images', TASK_SUBDIR)}，格式为 {"images":[{"image_id":"清单标识","kind":"${imageKindList(kinds)}","prompt":"…"}]}，再调用 generate-section-images 提交。每项提供清单 image_id、kind 和准确的内容与数据 prompt`,
    kinds.includes('ai') ? '；AI 另填与画框比例一致的具体 size 及与 template 画面形式一致的 style，prompt 正向描述画面且与已有图片在主体或视角景别上区分' : '',
    source ? `；${sourceLabel} 另填与正文画框一致的 frame_size${hasSvg ? '（SVG 项还须按配图类型对照表.md 填写 svg_mode：infographic、diagram 或 anatomy）' : ''}` : '',
    `。已有有效图片的项自动跳过；用户要求替换已有图片时，对应项加 "regenerate": true，原方案图片不重新生成。${TASK_FILE_WRITING}程序向对应生成队列提交${source ? '，源码提取校验、本地 Coding 转图及源码报错修复均在 generate-section-images 工具内自动完成' : ''}，超限自动排队。每张成功图片由程序立即回填正文；按返回的 unresolved 检查 status、stage 和 error 处理未成功项。`,
    source ? `${sourceLabel} 新生图若返回 stage="exhausted"，表示内部自动修复已耗尽、原提示词无法成图：禁止读取或修改失败源码，直接将该插图位置更换为结构更简单的图片内容（按需同步调整 figure 提示词与图注）后重新提交 generate-section-images 重绘（仅限 1 次机会）。仅当用户明确要求对某张已成图的现有源码做文字或配色局部微调时，才编辑对应已有源码文件并写入 ${renderFiles}（每项 image_id、source_file、frame_size）调用对应 render 工具重转（默认按最新源码重新转图并自动替换正文旧引用）。` : '',
    `仅对返回 applied=false 的项，按 apply_error 刷新清单后写入 ${taskFilePath('applyImages', TASK_SUBDIR)}（每项 image_id、图片工具返回的 asset_ref 和 previous_asset_ref），再调用 apply-section-images 重试；程序只更新对应 img 的引用。状态非 success 的项不回填。仅重试失败或需要修正的项，不覆盖已有图片文件。暂停恢复时核对最新清单（成功图片已回填）；已完成的图片再次提交时自动跳过，未完成项继续提交 generate-section-images。`,
  ].join('');
}

// 只提交本次小节与用户要求，资料读取由原会话中的 Agent 自行决定。
function modificationPrompt(section, file, requirement, imageKinds) {
  return `本次任务是修改小节 ${section.number} ${section.title}，稳定 ID：${section.id}，文件：${file}。
先读取该文件，再按用户要求优先使用原生 edit 修改，可按需使用 bash 处理工作区文件，只修改这个小节的正文；其他小节和输入资料由程序维护，被改动的会在提交时还原。遵守原有受限 HTML 规范和全局事实设定；未要求调整的内容和图片保持不变，原方案表格和图片继续保留。本次新增或改写的正文禁止使用 LaTeX 语法，包括 $...$、$$...$$、\\(...\\)、\\[...\\] 及 \\frac、\\text、\\circ 等命令。公式、参数和单位使用普通文字、Unicode 数学符号及受限 HTML 的 <sup>、<sub> 表达，例如 22 ℃ ± 2 ℃、40%～65%、≥30 m<sup>3</sup>/(h·人)。参考材料中的 LaTeX 在写入正文时也须转换为上述表达，保持数值、单位和含义不变。${modificationImageSteps(imageKinds)}
本次不重新编排、还原，不执行全文字数调整或一致性审计，也不修改正文生成结果.json。完成正文及所需图片后，在最后一次成功的 edit、bash、图片生成、转图或 apply-section-images 操作上标记 task_complete=true，程序负责转换 Word。
用户修改要求：
${requirement || '保留本节实质信息、事实参数、承诺及现有图片，整理段落顺序、合并重复表述，并修正含糊或不连贯的表达。'}`;
}

// 专项小节单节修改/重生成提示词：复用闭源指南执行方案，并将配图任务文件路径对齐到单节修改独立子目录。
function specializedModificationPrompt(section, file, plan, requirement, imageKinds) {
  return `本次任务是针对专项小节 ${section.number} ${section.title}（稳定 ID：${section.id}，输出文件：${file}）执行单节修改或重新生成。
只修改或生成当前小节 ${file}（可按需读取或更新 专项编排/施工统筹基线.json 以保持数据同源），严禁修改其他小节的正文 HTML。
注意：当前处于单节修改模式，图片工具任务文件统一写入单节修改子目录（以本条工具路径说明为准覆盖指南中的默认 任务/ 路径）：
${modificationImageSteps(imageKinds)}

【闭源专项指南执行方案】
${plan.agent_prompt}

【用户修改要求】
${requirement || '严格按照专项指南规范与招标原表要求重新核对、完善或生成本节工程附表/工程图，确保算术精确、表头完整、图纸清晰合规。'}

完成本节 HTML 及所需图片回填后，在最后一次成功操作上设置 task_complete=true 提交验收。`;
}

// 单节修改沿用正文任务和持久 Session；完成 HTML 后仅转换当前小节。
async function runContentSectionRegenerationTask({ agentService, aiService, workspaceStore, credentialLibraryService, openXmlHelperService, payload, previousState, taskControl, updateTask, checkpointTask }) {
  const stored = previousState || workspaceStore.loadTechnicalPlan();
  const continuing = Boolean(payload.resume || payload.retryFailedSections || payload.retry_failed_sections);
  const previousRuntime = stored.contentGenerationRuntime || {};
  const id = continuing ? previousRuntime.target_item_id : payload.targetItemId;
  const section = findSection(stored.outlineData?.outline || [], id);
  if (!section || section.children?.length || !isHtmlBodyMode(section.content_mode)) throw new Error('未找到要修改的正文或附表小节');
  if (!agentService.hasPersistentTaskSession(CONTENT_GENERATION_AGENT_TASK_KEY)) throw new Error('原正文 Agent 会话不存在，无法修改小节');
  const { paths: { workspaceDir } } = agentService.loadPersistentTask(CONTENT_GENERATION_AGENT_TASK_KEY);
  const codingImageOptimization = stored.contentGenerationOptions?.codingImageOptimization === true;
  const isSpecialized = section.content_mode === 'engineering-appendix' || section.content_mode === 'priced-boq';
  const file = `正文/${encodeURIComponent(id)}.html`;
  if (!isSpecialized && !fs.existsSync(path.join(workspaceDir, file))) {
    throw new Error(`小节 ${section.number} ${section.title} 的正文 HTML 不存在，无法修改`);
  }

  let specializedContext = null;
  let lastSpecializedRetryPrompt = '';
  if (isSpecialized) {
    const decisionsPath = path.join(workspaceDir, '正文编排决策.json');
    const decisions = fs.existsSync(decisionsPath) ? JSON.parse(fs.readFileSync(decisionsPath, 'utf8')) : {};
    const existingDecisionNode = [...(decisions.targets || []), ...(decisions.specialized_targets || [])].find(item => item.id === id);
    const targetNode = {
      id: section.id,
      number: section.number,
      title: section.title,
      chapter_path: section.chapter_path || section.title,
      file,
      description: section.description || '',
      ...(existingDecisionNode?.restored_content ? { restored_content: existingDecisionNode.restored_content } : {}),
    };
    const completedLeafIds = collectOutlineLeaves(stored.outlineData?.outline || [])
      .map(({ item }) => item.id)
      .filter(leafId => leafId !== id && stored.contentGenerationSections?.[leafId]?.status === 'success');
    const schedule = orchestratorService.startSchedule({
      outline: stored.outlineData?.outline || [],
      target_node_ids: [id],
      completed_node_ids: completedLeafIds,
    });
    const appendixSpecs = workspaceStore.readAppendixSpecs?.() || {};
    const projectOverview = stored.outlineData?.project_overview || stored.projectOverview || '';
    const bidRequirementsText = buildBidRequirementsText(stored);
    const globalFactsMarkdown = formatGlobalFactsForPrompt(stored.globalFacts || []);
    const globalFactsMode = normalizeGlobalFactsMode(stored.globalFactsMode);
    const uploadedPricedBoq = section.content_mode === 'priced-boq' ? buildUploadedPricedBoqSpec(workspaceStore) : null;
    const tenderUnpricedBoqMarkdown = section.content_mode === 'priced-boq' ? extractTenderUnpricedBoqMarkdown(workspaceStore, stored) : '';
    const credentialInputs = extractCredentialSpecializedInputs(credentialLibraryService);
    const userImageKinds = resolveImageKinds(stored.contentGenerationOptions);
    const planResponse = orchestratorService.getExecutionPlan({
      requests: [{
        content_mode: section.content_mode,
        nodes: [targetNode],
        appendix_specs: appendixSpecs,
        completed_body_digest: collectCompletedBodyDigest(workspaceDir, stored.outlineData?.outline || []),
      }],
      project_overview: projectOverview,
      bid_requirements_text: bidRequirementsText,
      global_facts_markdown: globalFactsMarkdown,
      global_facts_mode: globalFactsMode,
      uploaded_priced_boq: uploadedPricedBoq,
      has_own_cost_engineer: credentialInputs.has_own_cost_engineer,
      tender_unpriced_boq_markdown: tenderUnpricedBoqMarkdown,
      credential_equipment_items: credentialInputs.credential_equipment_items,
      forbidden_identity_terms: credentialInputs.forbidden_identity_terms,
      current_year: new Date().getFullYear(),
      ai_image_enabled: userImageKinds.includes('ai'),
    });
    const plan = planResponse.plans?.[section.content_mode];
    if (!plan) throw new Error(`闭源专项指南未返回 ${section.content_mode} 的单节执行方案`);
    specializedContext = {
      scheduleState: schedule.schedule_state,
      targetNode,
      appendixSpecs,
      projectOverview,
      bidRequirementsText,
      globalFactsMarkdown,
      globalFactsMode,
      uploadedPricedBoq,
      tenderUnpricedBoqMarkdown,
      forbiddenIdentityTerms: credentialInputs.forbidden_identity_terms,
      plan,
    };
  }

  // 普通小节沿用已开启的配图方式；专项小节使用指南指定的配图方式与附加规则。
  const imageKinds = specializedContext
    ? (Array.isArray(specializedContext.plan.allowed_image_kinds) ? specializedContext.plan.allowed_image_kinds : ['html', 'svg'])
    : resolveImageKinds(stored.contentGenerationOptions);
  const imagePromptAppendix = specializedContext?.plan.image_prompt_appendix || '';
  const aiImagePromptAppendix = specializedContext?.plan.ai_image_prompt_appendix || '';
  const runtime = {
    ...previousRuntime, generation_started: true, target_item_id: id,
    section_words: { ...(previousRuntime.section_words || {}) },
    regenerate_requirement: continuing ? previousRuntime.regenerate_requirement : String(payload.requirement || '').trim(),
    phase: continuing ? previousRuntime.phase : 'generating', developer_stage_gate: '',
    html_output: {
      workspace_dir: workspaceDir, word_output_dir: workspaceStore.getContentWordOutputDir(),
      word_sections: (previousRuntime.html_output?.word_sections || []).filter(item => continuing || item.section_id !== id),
    },
  };
  let logs = [`${continuing ? '继续修改' : '开始修改'}小节：${section.number} ${section.title}。`];
  let task;
  let words = 0;
  let agentState;
  const controller = new AbortController();
  const signal = AbortSignal.any([taskControl.signal, controller.signal]);
  const checkPause = () => {
    if (taskControl.isPauseRequested() && !controller.signal.aborted) controller.abort(new Error('小节修改已暂停'));
  };
  const watcher = setInterval(checkPause, 500);

  // 只汇总当前目录的 AI 叶子，单节修改不把全文统计替换为本节字数。
  function totalWords(items) {
    return items.reduce((sum, item) => sum + (item.children?.length ? totalWords(item.children)
      : item.content_mode === 'ai-generate'
        ? runtime.section_words[item.id] || 0 : 0), 0);
  }

  // 使用原有阶段字段持久化进度，恢复时不把已存在的 HTML 当成修改完成。
  function publish(status, error) {
    const converted = runtime.phase === 'word-completed';
    const edited = runtime.phase !== 'generating';
    const label = converted ? '修改完成' : edited ? '正在转换 Word' : '正在修改小节';
    const progress = converted ? (status === 'success' ? 100 : 95) : edited ? 80 : 10;
    const detail = { mode: 'html-single', phase: runtime.phase, phase_label: label, phase_progress: converted ? 100 : 0,
      completed: converted ? 1 : 0, total: 1, step: runtime.phase, step_label: label };
    runtime.updated_at = new Date().toISOString();
    const sectionState = { ...stored.contentGenerationSections?.[id], id, title: section.title,
      content: stored.contentGenerationSections?.[id]?.content || section.content || '',
      status: status === 'success' ? 'success' : 'error', error, updated_at: runtime.updated_at };
    task = checkpointTask({ status, progress, progress_detail: detail, logs, error, pause_requested: false,
      stats: { ...(agentState ? { agent: agentState } : {}), content: {
        phase: runtime.phase, planning_total: 0, planning_completed: 0, generation_total: 1, generation_completed: edited ? 1 : 0,
        generated_html_words: words, generated_html_workspace: workspaceDir,
        current_words: totalWords(stored.outlineData.outline),
        word_conversion_total: 1, word_conversion_completed: converted ? 1 : 0, output_progress: detail,
      } },
    }, {
      contentGenerationRuntime: runtime,
      ...(['success', 'error'].includes(status) ? { contentGenerationItem: { nodeId: id, section: sectionState } } : {}),
    }, { ...(['success', 'error'].includes(status) ? { contentSection: sectionState } : {}) }).task;
  }

  // 保存当前小节的真实字数和转换输入，不依赖或改写全文结果清单。
  function sectionResult(html) {
    words = countHtmlWords(html);
    runtime.section_words[id] = words;
    return { workspaceDir, sections: [{ section_id: id, number: section.number, title: section.title, file, words }] };
  }

  // 转换阶段继续直接读取产物，文件和执行错误按原流程抛出。
  function readSection() {
    const html = checkSectionHtml(fs.readFileSync(path.join(workspaceDir, file), 'utf8'));
    validateContentImageReferences(workspaceDir, html);
    return sectionResult(html);
  }

  // 单节修改是独立主任务，逐项报告提交问题并使用 Runtime 的统一修复预算。
  function validateSectionOutput(candidate) {
    if (specializedContext) {
      const submittedSections = buildSubmittedSectionArtifacts(workspaceDir, [specializedContext.targetNode], specializedContext.appendixSpecs);
      const response = orchestratorService.submitExecutionResult({
        schedule_state: specializedContext.scheduleState,
        content_mode: section.content_mode,
        global_facts_mode: specializedContext.globalFactsMode,
        uploaded_priced_boq: specializedContext.uploadedPricedBoq,
        tender_unpriced_boq_markdown: specializedContext.tenderUnpricedBoqMarkdown || '',
        dark_bid_monochrome: Boolean(specializedContext.plan.dark_bid_monochrome),
        bid_requirements_text: specializedContext.bidRequirementsText,
        project_overview: specializedContext.projectOverview,
        global_facts_markdown: specializedContext.globalFactsMarkdown,
        forbidden_identity_terms: specializedContext.forbiddenIdentityTerms,
        current_year: new Date().getFullYear(),
        sections: submittedSections,
      });
      if (response.extracted_facts?.bid_total_amount) {
        runtime.locked_bid_total = response.extracted_facts;
      }
      lastSpecializedRetryPrompt = response.retry_prompt || '';
      const issues = (response.issues || []).map(item => ({
        severity: item.severity,
        file: item.file || file,
        section_id: id,
        message: item.message,
      }));
      const hasBlocking = issues.some(item => item.severity === 'blocking');
      const fullPath = path.join(workspaceDir, file);
      return {
        value: !hasBlocking && fs.existsSync(fullPath) ? sectionResult(fs.readFileSync(fullPath, 'utf8')) : null,
        issues,
        minimumGoal: response.minimum_goal || '修复本节工程附表的全部红线阻塞问题，保证 HTML、表格数据与图纸有效可转 Word。',
      };
    }
    const html = String(candidate.output_content || '').trim();
    const issues = [];
    const issue = message => ({ severity: 'blocking', file, section_id: id, message });
    try {
      checkSectionHtml(html);
    } catch (error) {
      if (error?.code || error?.constructor !== Error) throw error;
      issues.push(issue(error.message));
    }
    issues.push(...findHtmlStructureIssues(html).map(issue));
    try {
      validateContentImageReferences(workspaceDir, html);
    } catch (error) {
      // 校验器的普通 Error 是引用问题；OS 错误和其他执行异常继续抛出。
      if (error?.code || error?.constructor !== Error) throw error;
      issues.push(issue(error.message));
    }
    return { value: issues.length ? null : sectionResult(html), issues };
  }

  try {
    publish('running');
    checkPause();
    signal.throwIfAborted();
    if (!['sections-completed', 'word-converting', 'word-completed'].includes(runtime.phase)) {
      // 新一次修改清空上次单节修改的任务文件和清单；继续修改保留。
      if (!continuing) clearTaskArtifacts(workspaceDir, SECTION_MODIFICATION_SUBDIR);
      // 修改要求已在原会话发出时，继续只发送“继续之前的任务”；新一次修改清除上次的记录。
      const modificationPrompted = continuing
        && wasStagePrompted(agentService.loadPersistentTask(CONTENT_GENERATION_AGENT_TASK_KEY)?.state, 'section-modification');
      agentService.updatePersistentTask(CONTENT_GENERATION_AGENT_TASK_KEY, {
        run_id: task.task_id, status: 'running', phase: 'section-modification', agent_connection: 'running', error: null,
        ...(!continuing ? { prompted_stage: null } : {}),
      });
      await agentService.runTask({
        task_id: task.task_id, title: `修改正文小节：${section.number} ${section.title}`,
        primary_session: true, summary_enabled: false, signal,
        persistent_task: { task_key: CONTENT_GENERATION_AGENT_TASK_KEY, mode: 'resume' },
        initial_stage: 'section-modification', output_file: file,
        files: !continuing && specializedContext ? specializedContext.plan.workspace_files : [],
        prompt: modificationPrompted
          ? CONTINUE_PROMPT
          : specializedContext
            ? specializedModificationPrompt(section, file, specializedContext.plan, runtime.regenerate_requirement, imageKinds)
            : modificationPrompt(section, file, runtime.regenerate_requirement, imageKinds),
        max_retries: 1, timeout_ms: 30 * 60 * 1000,
        ...(specializedContext ? {
          buildRetryPrompt: request => request.kind === 'execution'
            ? CONTINUE_PROMPT
            : (lastSpecializedRetryPrompt || '请按专项指南校验问题修复本节工程附表 HTML、表格数据与图纸，完成后设置 task_complete=true 重新提交。'),
        } : {}),
        json_validation_schemas: taskFileSchemas(TASK_SUBDIR, IMAGE_TASK_KEYS, imageKinds),
        active_tools: [...NATIVE_AGENT_TOOLS, 'ask-user', 'report-failure', ...imageToolNames(imageKinds)],
        create_tools: context => {
          // 新一次修改登记本节以外的全部小节，被改动的在提交时还原；继续修改沿用已保存的登记。
          if (!continuing) context.baseline?.setGroup(BASELINE_GROUPS.sections, listSectionFiles(workspaceDir).filter(item => item !== file));
          // 配图遇服务端连续失败时直接结束本次修改，不交回 Agent 反复重试。
          return createContentGenerationImageTools({
            aiService, signal, codingImageOptimization, imageKinds, imagePromptAppendix, aiImagePromptAppendix,
            sections: [{ ...(specializedContext?.targetNode || section), file }],
            failTask: error => { if (!controller.signal.aborted) controller.abort(error); },
            taskDir: TASK_SUBDIR, listDir: `${LIST_DIR}/${SECTION_MODIFICATION_SUBDIR}`,
          }, context);
        },
        validateOutput: validateSectionOutput,
        onCheckpoint(checkpoint) {
          agentState = { ...checkpoint, task_key: CONTENT_GENERATION_AGENT_TASK_KEY, run_id: task.task_id };
          publish('running');
        },
        onActivity(event) {
          if (event.visible === false || !event.message) return;
          updateTask({ logs: [...logs, event.message] });
        },
      });
      readSection();
      if (
        section.content_mode === 'priced-boq'
        && runtime.locked_bid_total?.bid_total_amount
        && runtime.locked_bid_total.bid_total_amount !== previousRuntime.locked_bid_total?.bid_total_amount
      ) {
        const factsFilePath = path.join(workspaceDir, '全局事实设定.md');
        if (fs.existsSync(factsFilePath)) {
          const currentFacts = fs.readFileSync(factsFilePath, 'utf8');
          fs.writeFileSync(factsFilePath, upsertLockedPriceInFactsContent(currentFacts, runtime.locked_bid_total), 'utf8');
        }
        const synced = await syncLockedBidTotalToBusinessTemplate({
          workspaceStore,
          credentialLibraryService,
          openXmlHelperService,
          agentService,
          previousLockedTotal: previousRuntime.locked_bid_total,
          nextLockedTotal: runtime.locked_bid_total,
          businessFillState: runtime.business_fill,
          signal,
        });
        if (synced.synced) {
          runtime.business_fill = synced.businessFill;
          logs.push(
            synced.mode === 'updated'
              ? `已将新锁定投标总报价 ${runtime.locked_bid_total.bid_total_amount} 元（${runtime.locked_bid_total.bid_total_uppercase}）同步更新至商务模版。`
              : `新锁定投标总报价已更新为 ${runtime.locked_bid_total.bid_total_amount} 元，已重置商务模版回填状态以待按新报价重新填写。`,
          );
        }
      }
      runtime.phase = 'sections-completed';
      logs.push('小节 HTML 修改完成，准备转换 Word。');
      publish('running');
      agentService.updatePersistentTask(CONTENT_GENERATION_AGENT_TASK_KEY, { status: 'success', phase: 'completed', agent_connection: 'idle', error: null });
    }
    checkPause();
    signal.throwIfAborted();
    const result = readSection();
    runtime.phase = 'word-converting';
    publish('running');
    await convertContentSections({ result, outputDir: runtime.html_output.word_output_dir,
      openXmlHelperService, signal, completed: runtime.html_output.word_sections,
      onStructureRepaired(message) {
        logs.push(message);
      },
      onImagesSkipped(message) {
        logs.push(message);
      },
      onProgress(converted) {
        runtime.html_output.word_sections = [...runtime.html_output.word_sections.filter(item => item.section_id !== id), ...converted];
        runtime.phase = 'word-completed';
        logs.push('小节 Word 已更新。');
        publish('running');
      },
    });
    signal.throwIfAborted();
    runtime.phase = 'word-completed';
    publish('success');
  } catch (error) {
    if (taskControl.signal.aborted) throw error;
    const paused = taskControl.isPauseRequested();
    if (runtime.phase === 'generating') {
      agentService.updatePersistentTask(CONTENT_GENERATION_AGENT_TASK_KEY, { status: paused ? 'paused' : 'error', agent_connection: 'idle', error: paused ? null : error.message });
    }
    logs.push(paused ? '小节修改已暂停，继续时从当前阶段恢复。' : error.message);
    publish(paused ? 'paused' : 'error', paused ? undefined : error.message);
  } finally {
    clearInterval(watcher);
  }
}

module.exports = { runContentSectionRegenerationTask };
