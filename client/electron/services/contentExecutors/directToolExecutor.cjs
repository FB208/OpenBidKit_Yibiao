const contentRules = require('../contentRules/index.cjs');
const toolRegistry = require('../contentTools/registry.cjs');
const { runStepWithDiagnosis } = require('../contentTools/agentSessionRuntimeTool.cjs');
const { validateArtifactContract } = require('../contentTools/htmlAndImageInspectorTool.cjs');

// 按规则来源读取工具执行器任务规则（内置规则层与专项指南协议对称）。
function fetchDirectExecutionRules({ task, projectContext, orchestratorService }) {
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

// 工具执行器：无持久会话直调容器，承载商务确认与回填、去表格、格式自检与逐节转 Word 等确定性流程。
async function executeDirectToolTask({
  task,
  projectContext,
  catalog,
  aiService,
  agentService,
  ordinaryAgentService,
  workspaceStore,
  credentialLibraryService,
  openXmlHelperService,
  orchestratorService,
  exporter,
  contentPlans = {},
  completedWordSections = [],
  startFromStage = null,
  fromWaitingReview = false,
  diagnose,
  signal,
  onActivity,
  onFlowState = () => {},
  onBusinessFillState = () => {},
  onRulePageState = () => {},
  onEnterWaitingReview = async () => {},
  waitForUserReview = async () => null,
  onWordProgress = () => {},
  onLog = () => {},
}) {
  const rules = fetchDirectExecutionRules({
    task,
    projectContext,
    orchestratorService,
  });
  await catalog.collectWorkspaceFiles(rules.requiredMaterials || [], {
    targetNodeIds: task.targetNodeIds,
    projectContext,
    signal,
  });
  const contentBodyDir = catalog.getContentBodyDir();
  const wordOutputDir = workspaceStore.getContentWordOutputDir();

  let completedNodeIds = [...task.targetNodeIds];
  let failedNodes = [];
  let wordSections = [];
  let lastState = null;
  const stageBag = {};

  const invokeDirectTool = async (toolId, toolOptions = {}, stageLabel = '', extra = {}) => {
    const toolMod = toolRegistry.get(toolId);
    if (typeof toolMod.executeDirect !== 'function') {
      throw new Error(`工具 ${toolId} 未实现无会话直调接口 executeDirect`);
    }
    const runWork = async () => toolMod.executeDirect({
      catalog,
      projectContext,
      aiService,
      workspaceStore,
      credentialLibraryService,
      openXmlHelperService,
      exporter,
      contentPlans,
      targetNodeIds: task.targetNodeIds,
      completedWordSections,
      options: toolOptions,
      stageBag,
      signal,
      onActivity,
      onBusinessFillState,
      onRulePageState,
      onState: (st) => {
        lastState = st;
        onFlowState(task.ruleId, st);
      },
      onProgress: onWordProgress,
      onStructureRepaired: (msg) => onLog(msg),
      onImagesSkipped: (msg) => onLog(msg),
      runSectionStep: diagnose?.runStep
        ? (section, work) => diagnose.runStep({
            title: '正文生成',
            stage: `小节正文转 Word（${section.number} ${section.title}）`,
            goal: `将小节「${section.number} ${section.title}」的正文 HTML 转换为正式 Word 文件`,
            work,
            getEditableFiles: () => {
              const path = require('node:path');
              const fs = require('node:fs');
              const htmlPath = path.join(contentBodyDir, section.file);
              return fs.existsSync(htmlPath) ? [htmlPath] : [];
            },
            getReadOnlyPaths: () => [contentBodyDir].filter(Boolean),
            signal,
            notify: (msg) => onLog(msg),
          })
        : undefined,
      ...extra,
    });

    if (toolId === 'openxml-html-docx-converter') {
      return await runWork();
    }
    return await runStepWithDiagnosis(ordinaryAgentService || agentService, {
      title: task.label || task.ruleId,
      stage: stageLabel || task.label,
      goal: `完成 ${task.label}${stageLabel ? `（${stageLabel}）` : ''}`,
      work: runWork,
      getEditableFiles: () => [],
      getReadOnlyPaths: () => [contentBodyDir],
      signal,
      notify: (msg) => onLog(msg),
    });
  };

  const stages = rules.stages || [];
  let startIdx = startFromStage
    ? Math.max(0, stages.findIndex(s => s.stage === startFromStage))
    : 0;

  if (fromWaitingReview) {
    const reviewIdx = stages.findIndex(s => s.pauseForUserReview);
    const reviewStage = reviewIdx >= 0 ? stages[reviewIdx] : null;
    const submission = await waitForUserReview();
    signal?.throwIfAborted();
    if (reviewStage?.afterUserReviewTool) {
      await invokeDirectTool(
        reviewStage.afterUserReviewTool.toolId,
        reviewStage.afterUserReviewTool.options || {},
        reviewStage.label || reviewStage.stage,
        { submission },
      );
    }
    startIdx = Math.max(0, reviewIdx + 1);
  }

  for (let i = startIdx; i < stages.length; i += 1) {
    const stage = stages[i];
    signal?.throwIfAborted();
    const outcome = await invokeDirectTool(
      stage.directToolId,
      stage.toolOptions || {},
      stage.label || stage.stage,
    );

    if (Array.isArray(outcome?.completedNodeIds)) completedNodeIds = outcome.completedNodeIds;
    if (Array.isArray(outcome?.failedNodes)) failedNodes = outcome.failedNodes;
    if (Array.isArray(outcome?.wordSections)) wordSections = outcome.wordSections;
    if (outcome?.state) lastState = outcome.state;

    if (stage.validationConfig?.enabled) {
      const valReq = {
        ruleId: task.ruleId,
        stage: stage.stage,
        hardRuleKeys: stage.validationConfig.hardRuleKeys || [],
        agentReviewKeys: [],
        projectContext,
      };
      const valRules = task.ruleSource === 'specialized-guide'
        ? orchestratorService.getGuideValidationRules(valReq)
        : contentRules.getBuiltinValidationRules(valReq);
      if (valRules.hardRules?.artifactContract) {
        const contractReport = validateArtifactContract({
          contract: valRules.hardRules.artifactContract,
          contentBodyDir,
          wordOutputDir,
          targetNodes: projectContext.targetNodes.filter(n => completedNodeIds.includes(n.id)),
          acceptedTableSectionIds: lastState?.remaining_section_ids || [],
        });
        const blocking = contractReport.issues.filter(item => item.severity === 'blocking');
        if (blocking.length > 0) {
          throw new Error(`${task.label}交付契约核验未通过：${blocking.map(errItem => errItem.message).join('；')}`);
        }
      }
    }

    if (stage.pauseForUserReview) {
      await onEnterWaitingReview({ stage: stage.stage });
      const submission = await waitForUserReview();
      signal?.throwIfAborted();
      if (stage.afterUserReviewTool) {
        await invokeDirectTool(
          stage.afterUserReviewTool.toolId,
          stage.afterUserReviewTool.options || {},
          stage.label || stage.stage,
          { submission },
        );
      }
    }
  }

  return {
    completedNodeIds,
    failedNodes,
    producedFacts: {},
    wordSections,
    state: lastState,
  };
}

module.exports = {
  executeDirectToolTask,
};
