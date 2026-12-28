const { ipcMain, shell } = require('electron');
const { previewContentSection } = require('../services/contentTools/openxmlHtmlDocxConverterTool.cjs');
const { previewBusinessChapter } = require('../services/contentTools/openxmlBusinessTemplateTool.cjs');
const { inspectBidTemplate } = require('../services/bidTemplateExtractionTask.cjs');
const { BID_DOCUMENT_ADJUSTMENT_KEY } = require('../services/bidDocumentAdjustmentContext.cjs');

// 注册技术方案接口，正文预览转换交给输出服务处理。
function registerTechnicalPlanIpc({ technicalPlanStore, taskService, agentService, agentWorkspaceService, openXmlHelperService }) {
  ipcMain.handle('technical-plan:activate-adjustment', () => agentWorkspaceService.activateWorkspace(BID_DOCUMENT_ADJUSTMENT_KEY));
  ipcMain.handle('technical-plan:enable-document-adjustment', (event, payload) => {
    taskService.subscribe(event.sender);
    return taskService.enableDocumentAdjustment(payload);
  });
  ipcMain.handle('technical-plan:load-state', () => technicalPlanStore.loadTechnicalPlan());
  ipcMain.handle('technical-plan:load-generation-config', () => technicalPlanStore.loadGenerationConfig());
  ipcMain.handle('technical-plan:save-generation-config', (_event, partial) => {
    taskService.assertDocumentMutationIdle();
    return technicalPlanStore.saveGenerationConfig(partial);
  });
  ipcMain.handle('technical-plan:import-tender-document', (_event, filePaths) => taskService.importTenderDocument(filePaths));
  ipcMain.handle('technical-plan:remove-tender-document', (_event, sourceId) => taskService.removeTenderDocument(sourceId));
  ipcMain.handle('technical-plan:import-original-plan-document', (_event, filePaths) => taskService.importOriginalPlanDocument(filePaths));
  ipcMain.handle('technical-plan:remove-original-plan-document', () => taskService.removeOriginalPlanDocument());
  ipcMain.handle('technical-plan:import-priced-boq-document', (_event, filePaths) => taskService.importPricedBoqDocument(filePaths));
  ipcMain.handle('technical-plan:remove-priced-boq-document', () => taskService.removePricedBoqDocument());
  ipcMain.handle('technical-plan:select-bid-section', (_event, selectedSection) => taskService.selectBidSection(selectedSection));
  ipcMain.handle('technical-plan:read-tender-markdown', () => technicalPlanStore.readTenderMarkdown());
  ipcMain.handle('technical-plan:read-content-word', (_event, sectionId) => technicalPlanStore.readContentWord(sectionId));
  ipcMain.handle('technical-plan:preview-content-word', (_event, sectionId) => previewContentSection({ sectionId, agentService, openXmlHelperService, workspaceStore: technicalPlanStore }));
  ipcMain.handle('technical-plan:preview-business-chapter-word', (_event, nodeId) => previewBusinessChapter({ workspaceStore: technicalPlanStore, openXmlHelperService, nodeId }));
  ipcMain.handle('technical-plan:read-tender-source-markdown', (_event, sourceId) => technicalPlanStore.readTenderSourceMarkdown(sourceId));
  ipcMain.handle('technical-plan:update-step', (_event, step) => technicalPlanStore.updateStep(step));
  ipcMain.handle('technical-plan:save-bid-analysis-config', (_event, payload) => technicalPlanStore.saveBidAnalysisConfig(payload));
  ipcMain.handle('technical-plan:save-outline', (_event, outlineData) => {
    taskService.assertDocumentMutationIdle();
    return technicalPlanStore.saveOutline(outlineData);
  });
  ipcMain.handle('technical-plan:save-global-facts', (_event, globalFacts) => {
    taskService.assertDocumentMutationIdle();
    return technicalPlanStore.saveGlobalFacts(globalFacts);
  });
  ipcMain.handle('technical-plan:save-content-generation-options', (_event, options) => technicalPlanStore.saveContentGenerationOptions(options));
  ipcMain.handle('technical-plan:reset-content-generation', () => taskService.resetContentGeneration());
  ipcMain.handle('technical-plan:clear', () => taskService.resetTechnicalPlan());
  ipcMain.handle('technical-plan:get-business-fill-review', () => taskService.getBusinessFillReview());
  ipcMain.handle('technical-plan:save-business-fill-review', (_event, payload) => taskService.saveBusinessFillReview(payload));
  ipcMain.handle('technical-plan:inspect-bid-template', () => inspectBidTemplate(technicalPlanStore));
  ipcMain.handle('technical-plan:open-bid-template', async () => {
    const filePath = technicalPlanStore.getOpenableBidTemplatePath?.() || technicalPlanStore.getBidTemplatePath?.();
    if (!filePath || !technicalPlanStore.hasBidTemplate?.()) {
      return { success: false, message: '还没有投标模版，请先生成目录' };
    }
    const errorMessage = await shell.openPath(filePath);
    if (errorMessage) {
      return { success: false, message: errorMessage };
    }
    return { success: true };
  });
}

module.exports = {
  registerTechnicalPlanIpc,
};
