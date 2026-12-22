const { ensureSharedImageToolset } = require('./sectionImageListerTool.cjs');

const TOOL_ID = 'section-image-generator';

// 创建挂载给持久会话的批量配图生成工具（generate-section-images，支持 wait=false/true 异步分批汇合）。
function createAgentTools(sessionContext, piToolContext) {
  const all = ensureSharedImageToolset(sessionContext, piToolContext);
  return all
    .filter(tool => tool.name === 'generate-section-images')
    .map(tool => ({
      ...tool,
      async execute(...args) {
        const res = await tool.execute(...args);
        sessionContext.recordInvocation?.(TOOL_ID, { tool: tool.name });
        return res;
      },
    }));
}

module.exports = {
  TOOL_ID,
  createAgentTools,
};
