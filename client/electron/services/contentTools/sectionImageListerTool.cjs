const { createContentGenerationImageTools, imageToolNames } = require('../contentGenerationImageTools.cjs');

const TOOL_ID = 'section-image-lister';

// 获取或在同一会话上下文中复用配图工具组实例（确保 list / generate / rerender 共享在途批次状态）。
function ensureSharedImageToolset(sessionContext, piToolContext) {
  if (!sessionContext.__sharedImageToolset) {
    sessionContext.__sharedImageToolset = createContentGenerationImageTools({
      aiService: sessionContext.aiService,
      signal: sessionContext.signal,
      localImageRenderService: sessionContext.localImageRenderService,
      onActivity: sessionContext.onActivity,
      activity: sessionContext.activity,
      allowAsyncBatch: sessionContext.allowAsyncBatch !== false,
      codingImageOptimization: Boolean(sessionContext.codingImageOptimization),
      imageKinds: sessionContext.imageKinds || ['html', 'svg'],
      registerImageKinds: sessionContext.registerImageKinds || sessionContext.imageKinds || ['html', 'svg'],
      imagePromptAppendix: sessionContext.imagePromptAppendix || '',
      aiImagePromptAppendix: sessionContext.aiImagePromptAppendix || '',
      monochrome: Boolean(sessionContext.monochrome),
      getImageConfig: sessionContext.getImageConfig,
      getSections: sessionContext.getSections,
      beforeApply: sessionContext.beforeImageApply,
      failTask: sessionContext.failTask,
      taskDir: sessionContext.taskDir,
      listDir: sessionContext.listDir,
      contentBodyDir: sessionContext.contentBodyDir,
    }, piToolContext);
  }
  return sessionContext.__sharedImageToolset;
}

// 创建挂载给持久会话的正文图片清单与布局统计工具（list-section-images）。
function createAgentTools(sessionContext, piToolContext) {
  const all = ensureSharedImageToolset(sessionContext, piToolContext);
  return all
    .filter(tool => tool.name === 'list-section-images')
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
  imageToolNames,
  ensureSharedImageToolset,
  createAgentTools,
};
