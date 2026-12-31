const {
  SUBMISSION_FIX_TOOL,
  SUBMISSION_FIX_PARALLEL_THRESHOLD,
  SUBMISSION_ISSUES_FILE,
  WORD_ADJUSTMENT_TOOLS,
  imageStructure,
  formatImageBlocks,
  createContentImageProtection,
  editContentSections,
  batchResponse,
  createSubmissionFixTool,
} = require('../contentGenerationEditTools.cjs');

const TOOL_ID = 'subagent-section-editor';
const STRUCTURE_RULE = '除 img 等空元素外，每个元素都写出对应的结束标签；每个 figure 以 </figure> 结束并直接包含一个 img，figure 不放在段落、列表项或加粗、链接等行内元素中。';

// 创建挂载给持久会话的并发子 Agent 小节局部编辑工具。
function createAgentTools(sessionContext, piToolContext) {
  const {
    agentService,
    aiService,
    signal,
    activity = { pending: 0 },
    onActivity,
    contentBodyDir,
    inspectSection,
    readTargets,
    checkSection,
    expectedImages,
    preserveDataTables = () => true,
    globalFactsRequirements,
    failTask = () => {},
    recordInvocation,
  } = sessionContext;

  const rawTool = createSubmissionFixTool({
    agentService,
    aiService,
    signal,
    activity,
    onActivity,
    contentBodyDir,
    globalFactsRequirements,
    inspectSection,
    readTargets,
    checkSection,
    expectedImages,
    structureRule: STRUCTURE_RULE,
    preserveDataTables,
    failTask,
  }, piToolContext);

  return [{
    ...rawTool,
    async execute(...args) {
      const res = await rawTool.execute(...args);
      recordInvocation?.(TOOL_ID, { tool: rawTool.name });
      return res;
    },
  }];
}

module.exports = {
  TOOL_ID,
  STRUCTURE_RULE,
  SUBMISSION_FIX_TOOL,
  SUBMISSION_FIX_PARALLEL_THRESHOLD,
  SUBMISSION_ISSUES_FILE,
  WORD_ADJUSTMENT_TOOLS,
  imageStructure,
  formatImageBlocks,
  createContentImageProtection,
  editContentSections,
  batchResponse,
  createSubmissionFixTool,
  createAgentTools,
};
