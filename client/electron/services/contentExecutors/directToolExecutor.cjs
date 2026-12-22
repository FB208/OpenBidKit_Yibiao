const contentRules = require('../contentRules/index.cjs');
const toolRegistry = require('../contentTools/registry.cjs');
const { runStepWithDiagnosis } = require('../contentTools/agentSessionRuntimeTool.cjs');
const { validateArtifactContract } = require('../contentTools/htmlAndImageInspectorTool.cjs');

// 工具执行器：无持久会话直调容器，承载去表格、格式自检与逐节转 Word 等确定性批处理流程。
async function executeDirectToolTask({
  task,
  projectContext,
  catalog,
  aiService,
  agentService,
  ordinaryAgentService,
  workspaceStore,
  openXmlHelperService,
  exporter,
  contentPlans = {},
  completedWordSections = [],
  diagnose,
  signal,
  onActivity,
  onFlowState = () => {},
  onWordProgress = () => {},
  onLog = () => {},
}) {
  const rules = contentRules.getBuiltinExecutionRules({
    ruleId: task.ruleId,
    projectContext,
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

  for (const stage of rules.stages || []) {
    signal?.throwIfAborted();
    const toolMod = toolRegistry.get(stage.directToolId);
    if (typeof toolMod.executeDirect !== 'function') {
      throw new Error(`工具 ${stage.directToolId} 未实现无会话直调接口 executeDirect`);
    }

    const runWork = async () => toolMod.executeDirect({
      catalog,
      aiService,
      workspaceStore,
      openXmlHelperService,
      exporter,
      contentPlans,
      targetNodeIds: task.targetNodeIds,
      completedWordSections,
      options: stage.toolOptions || {},
      signal,
      onActivity,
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
    });

    const outcome = stage.directToolId === 'openxml-html-docx-converter'
      ? await runWork()
      : await runStepWithDiagnosis(ordinaryAgentService || agentService, {
          title: task.label || task.ruleId,
          stage: stage.label || stage.stage,
          goal: `完成 ${task.label}（${stage.label}）`,
          work: runWork,
          getEditableFiles: () => [],
          getReadOnlyPaths: () => [contentBodyDir],
          signal,
          notify: (msg) => onLog(msg),
        });

    if (Array.isArray(outcome?.completedNodeIds)) completedNodeIds = outcome.completedNodeIds;
    if (Array.isArray(outcome?.failedNodes)) failedNodes = outcome.failedNodes;
    if (Array.isArray(outcome?.wordSections)) wordSections = outcome.wordSections;
    if (outcome?.state) lastState = outcome.state;

    if (stage.validationConfig?.enabled) {
      const valRules = contentRules.getBuiltinValidationRules({
        ruleId: task.ruleId,
        stage: stage.stage,
        hardRuleKeys: stage.validationConfig.hardRuleKeys || [],
        agentReviewKeys: [],
        projectContext,
      });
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
          throw new Error(`${task.label}交付契约核验未通过：${blocking.map(i => i.message).join('；')}`);
        }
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
