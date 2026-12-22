const { assertHtmlStructure } = require('../../utils/htmlStructure.cjs');
const {
  WORD_ADJUST_TOOL,
  WORD_ADJUST_TOOLS,
  countHtmlWords,
  checkWordCount,
  reportWordCount,
  protectBlocks,
  restoreBlocks,
  planWordAdjustment,
  createWordAdjustState,
  buildWordAdjustPrompt,
  adjustContentWordCount,
  createContentGenerationWordTools,
} = require('../contentGenerationWordTools.cjs');
const { checkSectionHtml } = require('./aiBatchRequesterTool.cjs');

const TOOL_ID = 'html-word-adjuster';

// 创建挂载给持久会话的可读字数统计与并发微调工具组。
function createAgentTools(sessionContext, piToolContext) {
  const {
    aiService,
    signal,
    activity = { pending: 0 },
    inspectSection,
    onActivity,
    imageProtection,
    wordAdjust,
    failTask = () => {},
    contentBodyDir,
    recordInvocation,
  } = sessionContext;

  const tools = createContentGenerationWordTools({
    aiService,
    signal,
    activity,
    inspectSection,
    onActivity,
    imageProtection,
    wordAdjust,
    failTask,
    contentBodyDir,
    validateHtml: html => assertHtmlStructure(checkSectionHtml(html)),
  }, piToolContext);

  return tools.map(tool => ({
    ...tool,
    async execute(...args) {
      const res = await tool.execute(...args);
      recordInvocation?.(TOOL_ID, { tool: tool.name });
      return res;
    },
  }));
}

// 按规则阶段声明执行字数微调子阶段判定与工具收窄。
function resolveFollowUpSubstage({
  sessionWorkspaceDir,
  contentBodyDir,
  projectContext,
  substageState,
  wordAdjustHolder,
  imageProtection,
}) {
  if (!projectContext?.wordCountRepair) return null;
  const current = wordAdjustHolder.get();
  if (!substageState.entered && (!current || current.status !== 'completed')) {
    const plan = planWordAdjustment(sessionWorkspaceDir, { contentBodyDir });
    if (plan?.jobs?.length) {
      substageState.entered = true;
      substageState.allowedTools = [WORD_ADJUST_TOOL, 'report-failure'];
      substageState.disallowedMessage = `字数校正子阶段只需调用 ${WORD_ADJUST_TOOL} 并设置 task_complete=true`;
      imageProtection?.enter(WORD_ADJUST_TOOLS);
      const nextState = createWordAdjustState(plan);
      wordAdjustHolder.save(nextState);
      return {
        stage: 'word-adjusting',
        prompt: buildWordAdjustPrompt(nextState),
      };
    }
  }
  if (substageState.entered && wordAdjustHolder.get()?.status !== 'completed') {
    return {
      stage: 'word-adjusting',
      prompt: buildWordAdjustPrompt(wordAdjustHolder.get()),
    };
  }
  return null;
}

module.exports = {
  TOOL_ID,
  WORD_ADJUST_TOOL,
  WORD_ADJUST_TOOLS,
  countHtmlWords,
  checkWordCount,
  reportWordCount,
  protectBlocks,
  restoreBlocks,
  planWordAdjustment,
  createWordAdjustState,
  buildWordAdjustPrompt,
  adjustContentWordCount,
  createContentGenerationWordTools,
  createAgentTools,
  resolveFollowUpSubstage,
};
