const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getPersistentAgentTaskPaths, removePersistentAgentTaskRoot } = require('../pi/piPersistentTaskStore.cjs');
const { createWorkspaceBaseline } = require('../pi/piWorkspaceBaseline.cjs');
const contentRules = require('../contentRules/index.cjs');
const toolRegistry = require('../contentTools/registry.cjs');
const {
  NATIVE_AGENT_TOOLS,
  CONTINUE_PROMPT,
  BASELINE_GROUPS,
  buildContentTaskKey,
  wasStagePrompted,
  listSectionFiles,
} = require('../contentTools/agentSessionRuntimeTool.cjs');
const { validateJsonSchemasMap } = require('../contentTools/jsonSchemaValidatorTool.cjs');
const { validateArtifactContract, inspectSectionArtifact } = require('../contentTools/htmlAndImageInspectorTool.cjs');
const {
  verifyMustInvokeTools,
  verifyRequiredProducedFacts,
  prepareBusinessValidationHandler,
  validateBusinessContract,
} = require('../contentTools/businessAndRuleValidatorTool.cjs');
const { buildRestorationContext } = require('../contentTools/originalRangeRestorerTool.cjs');
const {
  LEDGER_JSON,
  listLedgerProtectedFiles,
  assertConsistencyCompletion,
} = require('../contentTools/consistencyLedgerTools.cjs');
const { countHtmlWords } = require('../contentTools/htmlWordAdjusterTool.cjs');
const { createContentImageProtection } = require('../contentGenerationEditTools.cjs');
const { writeListFile, taskFileSchemas } = require('../contentGenerationTaskFiles.cjs');
const { resolveImageKinds } = require('../contentImageKinds.cjs');

// 按规则来源读取执行规则（零具体分类硬编码）。
function fetchExecutionRules({ task, projectContext, orchestratorService }) {
  if (task.ruleSource === 'specialized-guide') {
    return orchestratorService.getGuideExecutionRules({
      ruleId: task.ruleId,
      projectContext,
    });
  }
  return contentRules.getBuiltinExecutionRules({
    ruleId: task.ruleId,
    projectContext,
  });
}

// 按规则来源与阶段配置拉取方式 A 验收规则。
function fetchValidationRules({ task, stage, validationConfig, projectContext, orchestratorService }) {
  const req = {
    ruleId: task.ruleId,
    stage,
    hardRuleKeys: validationConfig.hardRuleKeys || [],
    agentReviewKeys: validationConfig.agentReviewKeys || [],
    projectContext,
  };
  if (task.ruleSource === 'specialized-guide') {
    return orchestratorService.getGuideValidationRules(req);
  }
  return contentRules.getBuiltinValidationRules(req);
}

// 按规则声明配置共享 content-body 目录的只读基线保护范围；暂停恢复时若已有持久化只读备份则原样沿用。
function setupContentBodyProtection({ rules, projectContext, contentBodyDir, sessionWorkspaceDir, taskRoot, reuseSession = false }) {
  const baseline = createWorkspaceBaseline({
    workspaceDir: contentBodyDir,
    baselineDir: path.join(taskRoot, 'content-body-baseline'),
  });
  let editableTargets = projectContext.targetNodes;
  const hasSavedSectionBaseline = reuseSession && baseline.files(BASELINE_GROUPS.sections).length > 0;
  const hasSavedOriginalImageBaseline = reuseSession && baseline.files(BASELINE_GROUPS.originalImages).length > 0;

  if (!hasSavedOriginalImageBaseline) {
    const origImagesDir = path.join(contentBodyDir, '原图');
    const origImageFiles = fs.existsSync(origImagesDir)
      ? fs.readdirSync(origImagesDir, { withFileTypes: true })
          .filter(entry => entry.isFile())
          .map(entry => `原图/${entry.name}`)
      : [];
    baseline.setGroup(BASELINE_GROUPS.originalImages, origImageFiles);
  }

  if (projectContext.mode === 'single-section' && projectContext.targetNodes[0]) {
    if (!hasSavedSectionBaseline) {
      const targetFile = projectContext.targetNodes[0].file;
      const otherFiles = listSectionFiles(contentBodyDir).filter(f => f !== targetFile);
      baseline.setGroup(BASELINE_GROUPS.sections, otherFiles);
    }
  } else if (rules.contentBodyProtection === 'audit-editable-only') {
    const scopePath = path.join(sessionWorkspaceDir, '审计范围.json');
    const auditTargets = fs.existsSync(scopePath)
      ? (JSON.parse(fs.readFileSync(scopePath, 'utf8')).targets || [])
      : [];
    const readonlyFiles = auditTargets.filter(t => t.readonly || t.uploaded_external).map(t => t.file);
    const editableFileSet = new Set(auditTargets.filter(t => !t.readonly && !t.uploaded_external).map(t => t.file));
    const untouchedFiles = listSectionFiles(contentBodyDir).filter(f => !editableFileSet.has(f));
    if (!hasSavedSectionBaseline) {
      baseline.setGroup(BASELINE_GROUPS.sections, [...new Set([...readonlyFiles, ...untouchedFiles])]);
    }
    editableTargets = projectContext.targetNodes.filter(n => editableFileSet.has(n.file));
  } else if (!hasSavedSectionBaseline) {
    baseline.setGroup(BASELINE_GROUPS.sections, []);
  }

  return { baseline, editableTargets };
}

// Agent 执行器：纯空白持久会话运行容器，严禁包含任何具体分类或固定流程的业务分支。
async function executeAgentTask({
  app,
  task,
  projectContext,
  catalog,
  aiService,
  agentService,
  workspaceStore,
  credentialLibraryService,
  openXmlHelperService,
  orchestratorService,
  resume = false,
  startFromStage = null,
  storedContentPlans = {},
  isIncremental = false,
  signal,
  onActivity,
  onSectionProgress = () => {},
  onPlansPersisted = () => {},
  onOriginalRestored = () => {},
  onBusinessFillState = () => {},
  onRulePageState = () => {},
  onConsistencyState = () => {},
  onWordAdjustState = () => {},
  onEnterWaitingReview = async () => {},
  waitForUserReview = async () => null,
  reacquireSlotAfterReview = async () => {},
  onLog = () => {},
}) {
  const taskKey = buildContentTaskKey(task.taskId);
  const contentBodyDir = catalog.getContentBodyDir();
  const wordOutputDir = workspaceStore.getContentWordOutputDir();
  const taskPaths = getPersistentAgentTaskPaths(app, taskKey);
  const sessionWorkspaceDir = taskPaths.workspaceDir;
  const reuseSession = Boolean(resume && agentService.hasPersistentTaskSession(taskKey));

  const rules = fetchExecutionRules({
    task,
    projectContext,
    orchestratorService,
  });
  const explicitStageIndex = startFromStage
    ? rules.stages.findIndex(s => s.stage === startFromStage)
    : -1;

  // 1. 通过材料供给层统一装配本任务声明的标准输入材料（新建会话开头执行唯一一次旧目录清理；按指定阶段续跑时不清空）
  if (!reuseSession && explicitStageIndex <= 0) {
    // 重建干净会话前，若规则声明 protectLedgerFiles 且旧工作区已存在事实台账 JSON，暂存保留以便按小节 HTML 哈希增量跳过未改动小节
    const prevLedgerPath = path.join(sessionWorkspaceDir, LEDGER_JSON);
    const cachedLedgerJson = rules.protectLedgerFiles && fs.existsSync(prevLedgerPath)
      ? fs.readFileSync(prevLedgerPath, 'utf8')
      : null;
    removePersistentAgentTaskRoot(taskPaths.taskRoot);
    fs.mkdirSync(sessionWorkspaceDir, { recursive: true });
    if (cachedLedgerJson) {
      fs.writeFileSync(prevLedgerPath, cachedLedgerJson, 'utf8');
    }
  } else {
    fs.mkdirSync(sessionWorkspaceDir, { recursive: true });
  }
  const mountedMaterialFiles = await catalog.mountToWorkspace(rules.requiredMaterials || [], sessionWorkspaceDir, {
    targetNodeIds: task.targetNodeIds,
    projectContext,
    signal,
  });

  // 单节重生成与一致性审计可能读取或增量更新前序已产出的 专项数据/*.json：按原修改时间镜像到当前会话目录，且不纳入只读输入基线
  const needsStructuredDataMirror = task.outputKind === 'section-html' || rules.contentBodyProtection === 'audit-editable-only';
  const sharedStructuredDir = path.join(contentBodyDir, '专项数据');
  if (needsStructuredDataMirror && sessionWorkspaceDir !== contentBodyDir && fs.existsSync(sharedStructuredDir)) {
    const sessionStructuredDir = path.join(sessionWorkspaceDir, '专项数据');
    fs.mkdirSync(sessionStructuredDir, { recursive: true });
    for (const entry of fs.readdirSync(sharedStructuredDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const srcFile = path.join(sharedStructuredDir, entry.name);
      const dstFile = path.join(sessionStructuredDir, entry.name);
      if (!fs.existsSync(dstFile)) {
        const srcStat = fs.statSync(srcFile);
        fs.copyFileSync(srcFile, dstFile);
        fs.utimesSync(dstFile, srcStat.atime, srcStat.mtime);
      }
    }
  }

  // 2. 配置共享正式产物目录的只读基线保护
  const { baseline: contentBodyBaseline, editableTargets } = setupContentBodyProtection({
    rules,
    projectContext,
    contentBodyDir,
    sessionWorkspaceDir,
    taskRoot: taskPaths.taskRoot,
    reuseSession,
  });

  const savedTask = reuseSession ? agentService.loadPersistentTask(taskKey) : null;
  const savedState = savedTask?.state || {};
  let startStageIndex = explicitStageIndex > 0 ? explicitStageIndex : 0;
  if (startStageIndex === 0 && reuseSession && Number.isInteger(savedState.completed_stage_index)) {
    startStageIndex = Math.min(rules.stages.length, savedState.completed_stage_index + 1);
  }

  const stageBag = {};
  const generationActivity = { pending: 0 };
  let consistencyState = savedState.consistency || null;
  let wordAdjustState = savedState.word_adjust || null;
  let imageProtection = null;
  let sessionToolContext = null;

  const consistencyHolder = {
    get: () => consistencyState,
    save: (next) => {
      consistencyState = next;
      if (agentService.hasPersistentTaskSession(taskKey)) {
        agentService.updatePersistentTask(taskKey, { consistency: next });
      }
      onConsistencyState(next);
    },
  };
  const wordAdjustHolder = {
    get: () => wordAdjustState,
    save: (next) => {
      wordAdjustState = next;
      if (agentService.hasPersistentTaskSession(taskKey)) {
        agentService.updatePersistentTask(taskKey, { word_adjust: next });
      }
      onWordAdjustState(next);
    },
  };
  const protectionProxy = {
    get active() { return Boolean(imageProtection?.active); },
    enter: (names) => imageProtection?.enter(names),
    beforeToolCall: (ctx) => imageProtection?.beforeToolCall(ctx),
    recorded: (file) => imageProtection?.recorded(file) || null,
  };

  if (rules.protectImageBlocksOnStart) {
    imageProtection = createContentImageProtection({
      workspaceDir: contentBodyDir,
      files: projectContext.targetNodes.map(n => n.file),
      baseline: contentBodyBaseline,
      active: true,
      setActiveTools: names => sessionToolContext?.setActiveTools?.(names),
    });
  }

  // 统一调用规则阶段声明的确定性工具钩子
  const invokeStageToolHook = async (hook, extra = {}) => {
    if (!hook?.toolId) return {};
    const mod = toolRegistry.get(hook.toolId);
    if (typeof mod.executeDirect !== 'function') {
      throw new Error(`工具 ${hook.toolId} 未实现 executeDirect 直调接口`);
    }
    return await mod.executeDirect({
      options: hook.options || {},
      catalog,
      projectContext,
      ruleId: task.ruleId,
      targetNodeIds: task.targetNodeIds,
      contentBodyDir,
      sessionWorkspaceDir,
      aiService,
      workspaceStore,
      credentialLibraryService,
      openXmlHelperService,
      storedContentPlans,
      isIncremental,
      consistencyHolder,
      stageBag,
      signal,
      onActivity,
      onPlansPersisted,
      onOriginalRestored,
      onBusinessFillState,
      onRulePageState,
      ...extra,
    }) || {};
  };

  const allowedImageKinds = resolveImageKinds({
    imageQuantity: projectContext.imageQuantity,
    useAiImages: projectContext.useAiImages,
    useHtmlImages: projectContext.useHtmlImages,
  });

  let currentBusinessValidationHandler = null;
  let currentStageJsonSchemas = {};
  let lastStageContract = null;
  let taskController = null;

  // 3. 按序推进规则声明的 stages
  for (let stageIdx = startStageIndex; stageIdx < rules.stages.length; stageIdx += 1) {
    signal?.throwIfAborted();
    const stageRule = rules.stages[stageIdx];
    let stageExtraFiles = [];

    const hasSessionBeforeHook = agentService.hasPersistentTaskSession(taskKey);
    const stateBeforeHook = hasSessionBeforeHook ? (agentService.loadPersistentTask(taskKey)?.state || {}) : {};
    const alreadyPrompted = reuseSession && wasStagePrompted(stateBeforeHook, stageRule.stage);

    // 3.1 阶段前置确定性工具钩子（如编排缓存复用短路、无待填字段短路、一致性台账预提取；该阶段已发过提示词恢复续跑时不重复执行）
    if (stageRule.beforeStageTool && !alreadyPrompted) {
      const preRes = await invokeStageToolHook(stageRule.beforeStageTool);
      if (Array.isArray(preRes.extraFiles) && preRes.extraFiles.length > 0) {
        stageExtraFiles = preRes.extraFiles;
      }
      if (preRes.skipTask) {
        return { completedNodeIds: task.targetNodeIds, failedNodes: [], producedFacts: {}, sectionWords: {} };
      }
      if (preRes.skipStage) {
        if (agentService.hasPersistentTaskSession(taskKey)) {
          agentService.updatePersistentTask(taskKey, { completed_stage_index: stageIdx });
        }
        continue;
      }
    }

    // 3.2 纯工具直调阶段（如确认后的阶段 2 Word 回填渲染）
    if (stageRule.directToolId) {
      await invokeStageToolHook({
        toolId: stageRule.directToolId,
        options: stageRule.toolOptions || {},
      });
      if (agentService.hasPersistentTaskSession(taskKey)) {
        agentService.updatePersistentTask(taskKey, { completed_stage_index: stageIdx });
      }
      continue;
    }

    // 3.3 拉取本阶段的方式 A 验收规则
    const valRules = stageRule.validationConfig?.enabled
      ? fetchValidationRules({
          task,
          stage: stageRule.stage,
          validationConfig: stageRule.validationConfig,
          projectContext,
          orchestratorService,
        })
      : { hardRules: {}, agentReviews: [] };

    lastStageContract = valRules.hardRules?.artifactContract || null;
    currentStageJsonSchemas = {};
    for (const hs of Object.values(valRules.hardRules?.jsonSchemas || {})) {
      currentStageJsonSchemas[hs.targetFile] = hs.schema;
    }

    currentBusinessValidationHandler = lastStageContract?.businessValidationKind
      ? await prepareBusinessValidationHandler({
          kind: lastStageContract.businessValidationKind,
          catalog,
          workspaceStore,
          openXmlHelperService,
          targetNodeIds: task.targetNodeIds,
          ruleId: task.ruleId,
          mode: projectContext.mode,
          stageBag,
          signal,
        })
      : null;

    // 3.4 准备持久会话参数：新建会话仅将静态材料与阶段只读决策登记输入基线，保留已装配工作区与前置动态产物不二次清空
    const hasExistingSession = agentService.hasPersistentTaskSession(taskKey);
    const existingTaskRecord = hasExistingSession ? agentService.loadPersistentTask(taskKey) : null;
    const currentPersistentState = existingTaskRecord?.state || {};
    const runId = hasExistingSession && currentPersistentState.run_id
      ? currentPersistentState.run_id
      : crypto.randomUUID();
    let filesForRun = stageExtraFiles;
    if (!hasExistingSession) {
      const mergedStaticMap = new Map();
      for (const item of [...mountedMaterialFiles, ...stageExtraFiles]) {
        mergedStaticMap.set(item.path.replace(/\\/g, '/'), item.content);
      }
      filesForRun = [...mergedStaticMap.entries()].map(([relPath, content]) => ({ path: relPath, content }));
    }

    const workspaceInstructions = [
      '当前会话工作区所需输入材料（材料/、规范/ 等）及结构化文件（如 专项数据/*.json、任务/*.json、商务模版填写结果.json、规则表结果.json）均使用当前工作目录相对路径直接通过 read / write / edit 及校验工具读写（计算与校验工具会自动同步共享目录，切勿给 JSON 文件传绝对路径，也无需先运行 ls 或 bash 扫描目录）。',
      '关键词检索与按行区间读取请直接使用跨平台原生工具 grep 与 read（支持 offset / limit 分段读取），禁止在 bash 中拼接 grep / sed / awk 等 POSIX 专有命令（避免跨平台 Shell 语法报错）；凡已配备专用确定性校验或计算工具（如 business-and-rule-validator、json-schema-validator、boq-price-calculator、appendix-table-calculator）的目标 JSON，写盘后直接调用对应工具核验，严禁另写 _check.js、node -e 等临时脚本手工复查 Schema 或候选覆盖率。',
      ...(needsStructuredDataMirror
        ? [`正式受限 HTML 存放于共享目录：${contentBodyDir}（generate-sections、restricted-html-builder、search-sections、repair-sections 等工具已自动绑定该目录；通过 restricted-html-builder 构建的小节已由工具完成闭合与二维表格列宽校验并落盘，无需再去该目录回读 HTML；仅在单节局部修改或审计定向核查目标 正文/<ID>.html 时按该路径访问目标文件，严禁对该共享目录执行 ls / Get-ChildItem 全目录扫描或翻阅非目标文件）。`]
        : []),
    ].join('\n');

    const retryReminderTool = rules.retryReminderToolId ? toolRegistry.get(rules.retryReminderToolId) : null;
    const buildStageContinuePrompt = (wsDir) => (
      typeof retryReminderTool?.buildConsistencyReminder === 'function'
        ? retryReminderTool.buildConsistencyReminder(consistencyHolder.get(), { workspaceDir: wsDir })
        : CONTINUE_PROMPT
    );

    const initialPrompt = alreadyPrompted ? buildStageContinuePrompt(sessionWorkspaceDir) : stageRule.prompt;
    const primaryOutputFile = Object.values(valRules.hardRules?.jsonSchemas || {})[0]?.targetFile
      || (rules.prepareOutputFiles || [])[0]
      || undefined;

    let reviewCursor = 0;
    const substageState = { entered: false, allowedTools: null, disallowedMessage: '' };
    taskController = new AbortController();
    const runSignal = AbortSignal.any([signal, taskController.signal].filter(Boolean));
    let mountedToolNames = [];

    const agentRunResult = await agentService.runTask({
      task_id: runId,
      title: `${task.label}（${stageRule.label}）`,
      primary_session: true,
      summary_enabled: false,
      fixed_tool_list: true,
      prompt: initialPrompt,
      ...(primaryOutputFile ? { output_file: primaryOutputFile } : {}),
      files: filesForRun,
      workspace_instructions: workspaceInstructions,
      persistent_task: {
        task_key: taskKey,
        mode: hasExistingSession ? 'resume' : 'create',
        preserve_workspace: true,
      },
      initial_stage: stageRule.stage,
      prepare_output_files: !alreadyPrompted ? (rules.prepareOutputFiles || []) : [],
      json_validation_schemas: {
        ...taskFileSchemas(undefined, undefined, allowedImageKinds),
        ...currentStageJsonSchemas,
      },
      max_retries: Math.max(1, Number(stageRule.validationConfig?.maxRepairRounds ?? 2)),
      timeout_ms: 35 * 60 * 1000,
      signal: runSignal,
      onActivity,
      ...(typeof retryReminderTool?.finishStalledStage === 'function'
        ? {
            stalled_stage_finishers: {
              [stageRule.stage]: (meta) => retryReminderTool.finishStalledStage({
                meta,
                aiService,
                contentBodyDir,
                consistencyHolder,
                signal: runSignal,
                onActivity,
                protectLedger: () => {
                  meta.baseline?.setGroup(BASELINE_GROUPS.ledger, listLedgerProtectedFiles(meta.workspace_dir));
                },
              }),
            },
          }
        : {}),
      create_tools: (piToolContext) => {
        sessionToolContext = piToolContext;
        if (!imageProtection && (task.outputKind === 'section-html' || rules.protectImageBlocksOnStart)) {
          imageProtection = createContentImageProtection({
            workspaceDir: contentBodyDir,
            files: projectContext.targetNodes.map(n => n.file),
            baseline: contentBodyBaseline,
            active: Boolean(rules.protectImageBlocksOnStart),
            setActiveTools: names => piToolContext?.setActiveTools?.(names),
          });
        }
        if (rules.protectLedgerFiles) {
          piToolContext.baseline?.setGroup(BASELINE_GROUPS.ledger, listLedgerProtectedFiles(piToolContext.workspaceDir));
        }
        const tools = toolRegistry.createAgentTools(
          rules.requiredTools || [],
          {
            app,
            contentBodyDir,
            sessionWorkspaceDir: piToolContext.workspaceDir,
            aiService,
            agentService,
            workspaceStore,
            openXmlHelperService,
            credentialLibraryService,
            catalog,
            targetNodeIds: task.targetNodeIds,
            signal: runSignal,
            activity: generationActivity,
            onActivity,
            generationOptions: {
              imageQuantity: projectContext.imageQuantity,
              useAiImages: projectContext.useAiImages,
              useHtmlImages: projectContext.useHtmlImages,
              codingImageOptimization: projectContext.codingImageOptimization,
            },
            registerImageKinds: allowedImageKinds,
            getImageConfig: () => ({
              imageKinds: allowedImageKinds,
              imagePromptAppendix: projectContext.isDarkBid ? '暗标纯黑白灰阶工程示意图，严禁出现任何彩色色值或企业名称徽标。' : '',
              aiImagePromptAppendix: projectContext.isDarkBid ? '纯黑白单色线条工程图，白底黑灰线条，严禁彩色与文字水印。' : '',
              monochrome: Boolean(projectContext.isDarkBid),
            }),
            hasKnowledgeBase: catalog.has('knowledge.selected'),
            getSections: () => projectContext.targetNodes,
            getActiveTargets: () => projectContext.targetNodes,
            readTargets: () => new Map(projectContext.targetNodes.map(n => [n.id, n])),
            inspectSection: (sec, opts) => inspectSectionArtifact(contentBodyDir, sec, opts),
            checkSection: (sec) => inspectSectionArtifact(contentBodyDir, sec, {
              recordedImages: protectionProxy.recorded(sec.file),
              checkStructure: true,
              checkSourceCompleteness: true,
              checkTable2DGrid: Boolean(valRules.hardRules?.artifactContract?.checkTable2DGrid),
              darkBidMonochromeCheck: Boolean(projectContext.isDarkBid),
            }).issues,
            expectedImages: (sec) => protectionProxy.recorded(sec.file),
            imageProtection: protectionProxy,
            wordAdjust: wordAdjustHolder,
            consistency: consistencyHolder,
            protectLedger: () => {
              piToolContext.baseline?.setGroup(BASELINE_GROUPS.ledger, listLedgerProtectedFiles(piToolContext.workspaceDir));
            },
            getRegisteredSchemas: () => currentStageJsonSchemas,
            getBusinessValidationHandler: () => currentBusinessValidationHandler,
            getRestorationContext: () => buildRestorationContext({ catalog, targetNodeIds: task.targetNodeIds }),
            onProgress: (res) => onSectionProgress(res),
            onSectionSaved: ({ sectionId, file, words }) => {
              const resolvedWords = typeof words === 'number'
                ? words
                : (file && fs.existsSync(path.join(contentBodyDir, file))
                    ? countHtmlWords(fs.readFileSync(path.join(contentBodyDir, file), 'utf8'))
                    : 0);
              onSectionProgress({
                section_id: sectionId,
                words: resolvedWords,
                completed: projectContext.targetNodes.filter(n => fs.existsSync(path.join(contentBodyDir, n.file))).length,
                total: projectContext.targetNodes.length,
              });
            },
            failTask: (err) => {
              if (!taskController.signal.aborted) taskController.abort(err);
            },
          },
          piToolContext,
        );
        mountedToolNames = tools.map(t => t.name);
        return tools;
      },
      active_tools: stageRule.activeTools
        ? [...NATIVE_AGENT_TOOLS, 'ask-user', 'report-failure', 'json-validation', ...stageRule.activeTools]
        : undefined,
      before_tool_call: (ctx) => {
        if (substageState.entered && substageState.allowedTools && !substageState.allowedTools.includes(ctx.toolCall.name)) {
          throw new Error(substageState.disallowedMessage);
        }
        if (stageRule.activeTools) {
          const allowed = new Set([...NATIVE_AGENT_TOOLS, 'ask-user', 'report-failure', 'json-validation', ...stageRule.activeTools]);
          if (!allowed.has(ctx.toolCall.name) && mountedToolNames.includes(ctx.toolCall.name)) {
            throw new Error(`当前阶段（${stageRule.label}）仅开放工具：${stageRule.activeTools.join('、')}`);
          }
        }
        if (rules.enforceConsistencyTurnGate) {
          assertConsistencyCompletion(consistencyState, ctx.toolCall);
        }
        protectionProxy.beforeToolCall(ctx);
        const { name } = ctx.toolCall;
        const args = ctx.args || {};
        if (['read', 'edit', 'write', 'find', 'ls'].includes(name)) {
          onActivity?.({
            operation: name,
            message: `${({ read: '正在读取', edit: '正在修改', write: '正在保存', find: '正在查找', ls: '正在查看目录' })[name]}：${args.path || args.file_path || args.pattern || name}`,
          });
        }
      },
      validateOutput: async (_candidate, meta) => {
        const restoredProtected = contentBodyBaseline.restore();
        if (restoredProtected.length > 0) {
          onLog(`已自动还原受只读基线保护的正文文件：${restoredProtected.join('、')}`);
        }

        if (generationActivity.pending > 0) {
          return {
            value: null,
            issues: [{
              severity: 'blocking',
              message: '仍有后台异步配图批次尚未汇合完成，请先调用 generate-section-images（传 wait=true 或不传 wait）等待全部配图完成后再提交。',
            }],
          };
        }

        if (!stageRule.validationConfig?.enabled) {
          return { value: { ok: true }, issues: [] };
        }

        const issues = [];
        let stageValue = { ok: true };

        // 方式 A 第 1 关：① JSON Schema 硬校验
        const schemaRes = validateJsonSchemasMap(valRules.hardRules?.jsonSchemas || {}, {
          contentBodyDir,
          sessionWorkspaceDir: meta.workspace_dir,
        });
        issues.push(...schemaRes.issues);
        const schemaEntries = Object.values(schemaRes.parsedByKey);
        if (schemaRes.valid && schemaEntries.length === 1) {
          stageValue = schemaEntries[0];
        }

        // 方式 A 第 1 关：② 必调工具、动态事实、业务专属契约与 HTML/配图交付契约核验
        const contract = valRules.hardRules?.artifactContract;
        if (contract) {
          issues.push(...verifyMustInvokeTools(meta.workspace_dir, contract.mustInvokeTools));
          if (schemaRes.valid && (contract.mustInvokeTools || []).includes('boq-price-calculator')) {
            const lastBoqMeta = toolRegistry.readToolInvocations(meta.workspace_dir)?.['boq-price-calculator']?.last_meta;
            for (const key of ['boq_input_schema', 'itemized_pricing_input_schema']) {
              const currentSha = schemaRes.sha256ByKey?.[key];
              if (currentSha && lastBoqMeta?.input_sha256 && lastBoqMeta.input_sha256 !== currentSha) {
                const targetFile = valRules.hardRules.jsonSchemas[key].targetFile;
                issues.push({
                  severity: 'blocking',
                  file: targetFile,
                  message: `计价入参文件 ${targetFile} 在上次调用 boq-price-calculator 后发生过修改，尚未用最新入参重新计价；请重新调用 boq-price-calculator 与 restricted-html-builder 刷新计价结果和正文 HTML。`,
                });
              }
            }
          }
          const factRes = verifyRequiredProducedFacts(meta.workspace_dir, contract.requiredProducedFacts);
          issues.push(...factRes.issues);

          if (contract.businessValidationKind && schemaRes.valid) {
            const bizRes = await validateBusinessContract({
              kind: contract.businessValidationKind,
              parsedJsonSchemas: schemaRes.parsedByKey,
              sessionWorkspaceDir: meta.workspace_dir,
              catalog,
              projectContext,
              targetNodeIds: task.targetNodeIds,
              businessHandler: currentBusinessValidationHandler,
              consistencyState,
            });
            issues.push(...bizRes.issues);
            if (bizRes.value) stageValue = bizRes.value;
          }

          const artReport = validateArtifactContract({
            contract,
            contentBodyDir,
            wordOutputDir,
            targetNodes: editableTargets,
            imageProtection: protectionProxy,
          });
          issues.push(...artReport.issues);
        }

        if (issues.some(i => i.severity === 'blocking')) {
          const sectionIssues = issues.filter(i => i.section_id);
          if (sectionIssues.length > 0) {
            writeListFile(meta.workspace_dir, 'submission', { issues: sectionIssues });
          }
          return {
            value: null,
            issues,
            minimumGoal: `修复当前阶段（${stageRule.label}）全部阻塞结构与契约问题，确保产物完整合规。`,
          };
        }

        return { value: stageValue, issues };
      },
      continueTask: async (_candidate, meta) => {
        if (stageRule.followUpSubstageTool) {
          const subTool = toolRegistry.get(stageRule.followUpSubstageTool);
          if (typeof subTool.resolveFollowUpSubstage === 'function') {
            const nextSubstage = subTool.resolveFollowUpSubstage({
              sessionWorkspaceDir: meta.workspace_dir,
              contentBodyDir,
              projectContext,
              substageState,
              wordAdjustHolder,
              imageProtection: protectionProxy,
            });
            if (nextSubstage) return nextSubstage;
          }
        }

        // 方式 A 第 2 关：硬结构 0 阻塞错误后，在同一持久会话内依次下发软语义自检提示词
        const reviews = valRules.agentReviews || [];
        if (reviewCursor < reviews.length) {
          const review = reviews[reviewCursor];
          reviewCursor += 1;
          return {
            stage: `${stageRule.stage}:review:${review.key}`,
            prompt: review.prompt,
          };
        }

        return { complete: true };
      },
      buildRetryPrompt: (request, meta) => {
        if (request.kind === 'execution') {
          return buildStageContinuePrompt(meta.workspace_dir);
        }
        return '请根据上述校验报告逐项修复阻塞问题（涉及计算表的数据修改请务必重新调用对应确定性计算工具与受限 HTML 构建工具），完成后设置 task_complete=true 重新提交。';
      },
    });

    runSignal?.throwIfAborted();
    const validatedValue = agentRunResult.validation_result;

    // 3.5 阶段完成后的确定性工具落盘钩子
    if (stageRule.afterStageTool) {
      await invokeStageToolHook(stageRule.afterStageTool, {
        validatedValue,
        agentRunResult,
      });
    }

    if (agentService.hasPersistentTaskSession(taskKey)) {
      agentService.updatePersistentTask(taskKey, {
        completed_stage_index: stageIdx,
        status: stageIdx === rules.stages.length - 1 ? 'success' : 'running',
        agent_connection: 'idle',
      });
    }

    // 3.6 阶段间人工确认挂起（释放活跃并发槽位，确认放行后执行 afterUserReviewTool 继续下一阶段）
    if (stageRule.pauseForUserReview) {
      await onEnterWaitingReview({ stage: stageRule.stage, value: validatedValue });
      const submission = await waitForUserReview();
      signal?.throwIfAborted();
      await reacquireSlotAfterReview();
      if (stageRule.afterUserReviewTool) {
        await invokeStageToolHook(stageRule.afterUserReviewTool, { submission });
      }
    }
  }

  // 4. 统一收集本任务产出的动态事实（.produced-facts.json）
  const producedFactsPath = path.join(sessionWorkspaceDir, '.produced-facts.json');
  const rawProducedFacts = fs.existsSync(producedFactsPath)
    ? JSON.parse(fs.readFileSync(producedFactsPath, 'utf8'))
    : {};
  const producedFacts = {};
  const nowIso = new Date().toISOString();
  for (const [factKey, factVal] of Object.entries(rawProducedFacts)) {
    producedFacts[factKey] = {
      ...factVal,
      ...(factVal.sourceNodeId
        ? { sourceNodeId: factVal.sourceNodeId }
        : (task.targetNodeIds.length === 1 ? { sourceNodeId: task.targetNodeIds[0] } : {})),
      updatedAt: nowIso,
    };
  }

  // 5. 统一统计已落盘目标小节字数与完成集合
  const sectionWords = {};
  const completedNodeIds = [];
  if (task.outputKind === 'section-html' || rules.contentBodyProtection === 'audit-editable-only') {
    const externalDocxBypass = lastStageContract?.requireSectionHtml === false
      && projectContext.hasUploadedPricedBoq
      && projectContext.uploadedPricedBoqKind === 'docx';
    for (const node of projectContext.targetNodes) {
      const fullPath = path.join(contentBodyDir, node.file);
      if (fs.existsSync(fullPath) && fs.readFileSync(fullPath, 'utf8').trim()) {
        sectionWords[node.id] = countHtmlWords(fs.readFileSync(fullPath, 'utf8'));
        completedNodeIds.push(node.id);
      } else if (externalDocxBypass) {
        sectionWords[node.id] = 1;
        completedNodeIds.push(node.id);
      }
    }
  } else {
    completedNodeIds.push(...task.targetNodeIds);
  }

  return {
    completedNodeIds,
    failedNodes: [],
    producedFacts,
    sectionWords,
  };
}

// 暂停恢复已处于 waiting_review 的任务：按规则声明续接人工确认及后续直调渲染阶段，绝不重跑前置 Agent 阶段。
async function resumeWaitingReviewTask({
  task,
  projectContext,
  catalog,
  workspaceStore,
  credentialLibraryService,
  openXmlHelperService,
  orchestratorService,
  signal,
  onBusinessFillState = () => {},
  onRulePageState = () => {},
  waitForUserReview = async () => null,
  reacquireSlotAfterReview = async () => {},
}) {
  const rules = fetchExecutionRules({ task, projectContext, orchestratorService });
  const reviewIdx = rules.stages.findIndex(s => s.pauseForUserReview);
  const reviewStage = reviewIdx >= 0 ? rules.stages[reviewIdx] : null;
  const stageBag = {};

  const submission = await waitForUserReview();
  signal?.throwIfAborted();
  await reacquireSlotAfterReview();

  if (reviewStage?.afterUserReviewTool) {
    const mod = toolRegistry.get(reviewStage.afterUserReviewTool.toolId);
    await mod.executeDirect({
      options: reviewStage.afterUserReviewTool.options || {},
      catalog,
      workspaceStore,
      credentialLibraryService,
      openXmlHelperService,
      submission,
      stageBag,
      signal,
      onBusinessFillState,
      onRulePageState,
    });
  }

  for (let i = Math.max(0, reviewIdx + 1); i < rules.stages.length; i += 1) {
    signal?.throwIfAborted();
    const st = rules.stages[i];
    if (!st.directToolId) continue;
    const mod = toolRegistry.get(st.directToolId);
    await mod.executeDirect({
      options: st.toolOptions || {},
      catalog,
      workspaceStore,
      credentialLibraryService,
      openXmlHelperService,
      stageBag,
      signal,
      onBusinessFillState,
      onRulePageState,
    });
  }

  return {
    completedNodeIds: task.targetNodeIds,
    failedNodes: [],
    producedFacts: {},
    sectionWords: {},
  };
}

module.exports = {
  executeAgentTask,
  resumeWaitingReviewTask,
};
