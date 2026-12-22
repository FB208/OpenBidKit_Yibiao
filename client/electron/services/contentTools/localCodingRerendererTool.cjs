const { ensureSharedImageToolset } = require('./sectionImageListerTool.cjs');

const TOOL_ID = 'local-coding-rerenderer';
const RERENDER_TOOL_NAMES = new Set(['render-html-image', 'render-svg-image', 'apply-section-images']);

// 创建挂载给持久会话的绘图源码重转图与图片回填工具（render-html-image / render-svg-image / apply-section-images）。
function createAgentTools(sessionContext, piToolContext) {
  const all = ensureSharedImageToolset(sessionContext, piToolContext);
  return all
    .filter(tool => RERENDER_TOOL_NAMES.has(tool.name))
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
