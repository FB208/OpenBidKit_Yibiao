const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 官方账户错误只向页面传递业务原因，不展示 Electron 附加的内部通道名称。
async function invokeOfficialAccount(action, ...args) {
  try {
    return await ipcRenderer.invoke(`official-account:${action}`, ...args);
  } catch (error) {
    throw new Error(error.message.replace(/^Error invoking remote method '[^']+': Error:\s*/, ''));
  }
}

const bridge = {
  appName: '易标投标工具箱',
  platform: process.platform,
  getVersion: () => ipcRenderer.invoke('app:get-version'),
  getGpuHardwareAccelerationStatus: () => ipcRenderer.invoke('app:get-gpu-hardware-acceleration-status'),
  saveGpuHardwareAccelerationPreference: (enabled) => ipcRenderer.invoke('app:save-gpu-hardware-acceleration-preference', enabled),
  startGpuHardwareAccelerationTrial: () => ipcRenderer.invoke('app:start-gpu-hardware-acceleration-trial'),
  relaunchWithGpuHardwareAccelerationDisabled: () => ipcRenderer.invoke('app:relaunch-with-gpu-hardware-acceleration-disabled'),
  requiredOnlineServices: {
    getStatus: () => ipcRenderer.invoke('required-online-services:get-status'),
  },
  notice: {
    syncCurrent: (request) => ipcRenderer.invoke('notice:sync-current', request),
    prepareMedia: (request) => ipcRenderer.invoke('notice:prepare-media', request),
    releaseMedia: (leaseId) => ipcRenderer.invoke('notice:release-media', leaseId),
  },
  donation: {
    getConfig: () => ipcRenderer.invoke('donation:get-config'),
    createTip: (request) => ipcRenderer.invoke('donation:create-tip', request),
    getOrderStatus: (merchantOrderNo) => ipcRenderer.invoke('donation:get-order-status', merchantOrderNo),
    finalizeOrderStatus: (merchantOrderNo) => ipcRenderer.invoke('donation:finalize-order-status', merchantOrderNo),
    onPrompt: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('donation:prompt', listener);
      return () => ipcRenderer.removeListener('donation:prompt', listener);
    },
    onPaid: (callback) => {
      const listener = () => callback();
      ipcRenderer.on('donation:paid', listener);
      return () => ipcRenderer.removeListener('donation:paid', listener);
    },
  },
  getLatestVersion: () => ipcRenderer.invoke('app:get-latest-version'),
  getUpdateDownloadUrl: () => ipcRenderer.invoke('app:get-update-download-url'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  checkUpdate: () => ipcRenderer.invoke('app:check-update'),
  startUpdate: () => ipcRenderer.invoke('app:start-update'),
  quitAndInstall: () => ipcRenderer.invoke('app:quit-and-install'),
  onUpdateProgress: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('app:update-progress', listener);
    return () => ipcRenderer.removeListener('app:update-progress', listener);
  },
  onUpdateDownloaded: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('app:update-downloaded', listener);
    return () => ipcRenderer.removeListener('app:update-downloaded', listener);
  },
  onUpdateError: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('app:update-error', listener);
    return () => ipcRenderer.removeListener('app:update-error', listener);
  },
  onPluginUpdatesAvailable: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('plugins:updates-available', listener);
    return () => ipcRenderer.removeListener('plugins:updates-available', listener);
  },
  database: {
    getStatus: () => ipcRenderer.invoke('workspace-database:get-status'),
    onStatus: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('workspace-database:status', listener);
      return () => ipcRenderer.removeListener('workspace-database:status', listener);
    },
  },
  ui: {
    setCurrentView: (view) => ipcRenderer.invoke('ui:set-current-view', view),
  },
  config: {
    load: () => ipcRenderer.invoke('config:load'),
    save: (config) => ipcRenderer.invoke('config:save', config),
    listModels: (config) => ipcRenderer.invoke('config:list-models', config),
    getModelInfo: (modelName) => ipcRenderer.invoke('config:get-model-info', modelName),
    openConfigFolder: () => ipcRenderer.invoke('config:open-config-folder'),
  },
  storage: {
    getUsage: () => ipcRenderer.invoke('storage:get-usage'),
    clean: (groupId) => ipcRenderer.invoke('storage:clean', groupId),
  },
  license: {
    getStatus: () => ipcRenderer.invoke('license:get-status'),
    refresh: () => ipcRenderer.invoke('license:refresh'),
    importOfflineFile: () => ipcRenderer.invoke('license:import-offline-file'),
    activateOfflineCode: (code) => ipcRenderer.invoke('license:activate-offline-code', code),
  },
  officialAccount: {
    redeemCode: (input) => invokeOfficialAccount('redeem-code', input),
    getInvoiceApplication: (orderNo) => invokeOfficialAccount('get-invoice-application', orderNo),
    createInvoiceApplication: (input) => invokeOfficialAccount('create-invoice-application', input),
    getInvoiceInfo: () => ipcRenderer.invoke('official-account:get-invoice-info'),
    saveInvoiceInfo: (input) => ipcRenderer.invoke('official-account:save-invoice-info', input),
    getState: () => invokeOfficialAccount('get-state'),
    refreshBalance: () => invokeOfficialAccount('refresh-balance'),
    getRechargeOptions: () => invokeOfficialAccount('get-recharge-options'),
    createRechargeOrder: (input) => invokeOfficialAccount('create-recharge-order', input),
    getRechargeOrders: (input) => invokeOfficialAccount('get-recharge-orders', input),
    getTransactions: (input) => invokeOfficialAccount('get-transactions', input),
    getRechargeOrder: (orderNo) => invokeOfficialAccount('get-recharge-order', orderNo),
    closeRechargeOrder: (orderNo) => invokeOfficialAccount('close-recharge-order', orderNo),
    onRechargeOrderChanged: (callback) => {
      const listener = (_event, order, created) => callback(order, created);
      ipcRenderer.on('official-account:order', listener);
      return () => ipcRenderer.removeListener('official-account:order', listener);
    },
    sendEmailCode: (input) => invokeOfficialAccount('send-email-code', input),
    loginWithEmail: (input) => invokeOfficialAccount('login', input),
    logout: () => invokeOfficialAccount('logout'),
    bindEmail: (input) => invokeOfficialAccount('bind-email', input),
    onStateChanged: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('official-account:state', listener);
      return () => ipcRenderer.removeListener('official-account:state', listener);
    },
  },
  ai: {
    chat: (request) => ipcRenderer.invoke('ai:chat', request),
    requestJson: (request) => ipcRenderer.invoke('ai:request-json', request),
    testImageModel: (config) => ipcRenderer.invoke('ai:test-image-model', config),
    testJev: (input) => ipcRenderer.invoke('ai:test-jev', input),
    onHttpError: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('ai:http-error', listener);
      return () => ipcRenderer.removeListener('ai:http-error', listener);
    },
    onBalanceInsufficient: (callback) => {
      const listener = () => callback();
      ipcRenderer.on('ai:balance-insufficient', listener);
      return () => ipcRenderer.removeListener('ai:balance-insufficient', listener);
    },
  },
  autoConfirmation: {
    getState: () => ipcRenderer.invoke('auto-confirmation:get-state'),
    setEnabled: (enabled) => ipcRenderer.invoke('auto-confirmation:set-enabled', enabled),
    onChanged: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('auto-confirmation:state', listener);
      ipcRenderer.send('auto-confirmation:subscribe');
      return () => ipcRenderer.removeListener('auto-confirmation:state', listener);
    },
  },
  agent: {
    run: (payload) => ipcRenderer.invoke('agent:run', payload),
    selfCheck: () => ipcRenderer.invoke('agent:self-check'),
    exportSelfCheckReport: (payload) => ipcRenderer.invoke('agent:export-self-check-report', payload),
    getStatus: () => ipcRenderer.invoke('agent:get-status'),
    restart: (reason) => ipcRenderer.invoke('agent:restart', reason),
    getPendingQuestion: () => ipcRenderer.invoke('agent:get-pending-question'),
    answerQuestion: (payload) => ipcRenderer.invoke('agent:answer-question', payload),
    suppressQuestionAutoAnswer: (payload) => ipcRenderer.invoke('agent:suppress-question-auto-answer', payload),
    onStatus: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('agent:status', listener);
      ipcRenderer.send('agent:subscribe');
      return () => ipcRenderer.removeListener('agent:status', listener);
    },
    onQuestion: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('agent:question-state', listener);
      ipcRenderer.send('agent:subscribe');
      return () => ipcRenderer.removeListener('agent:question-state', listener);
    },
  },
  developerTokenStats: {
    openWindow: () => ipcRenderer.invoke('developer-token-stats:open-window'),
    get: () => ipcRenderer.invoke('developer-token-stats:get'),
    reset: () => ipcRenderer.invoke('developer-token-stats:reset'),
    onChanged: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('developer-token-stats:changed', listener);
      return () => ipcRenderer.removeListener('developer-token-stats:changed', listener);
    },
  },
  developerAgentMonitor: {
    openWindow: () => ipcRenderer.invoke('developer-agent-monitor:open-window'),
    openWorkspace: (workspaceDir) => ipcRenderer.invoke('developer-agent-monitor:open-workspace', workspaceDir),
    attach: () => ipcRenderer.invoke('developer-agent-monitor:attach'),
    detach: () => ipcRenderer.invoke('developer-agent-monitor:detach'),
    onEvent: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('developer-agent-monitor:event', listener);
      return () => ipcRenderer.removeListener('developer-agent-monitor:event', listener);
    },
  },
  developerExpansionReplaceTest: {
    run: (payload) => ipcRenderer.invoke('developer-expansion-replace-test:run', payload),
  },
  developerLayoutFigure: {
    reset: () => ipcRenderer.invoke('developer-layout-figure:reset'),
    render: (payload) => ipcRenderer.invoke('developer-layout-figure:render', payload),
    renderPreview: (html, config) => ipcRenderer.invoke('developer-layout-figure:render-preview', html, config),
  },
  file: {
    selectDuplicateCheckFiles: (options) => ipcRenderer.invoke('file:select-duplicate-check-files', options),
    selectBlindCheckFile: (options) => ipcRenderer.invoke('file:select-blind-check-file', options),
    selectBlindCheckTenderFile: () => ipcRenderer.invoke('file:select-blind-check-tender-file'),
    /** 把拖拽进来的 File 对象换成本地绝对路径，供各上传区拖拽导入使用 */
    getPathForFile: (file) => webUtils.getPathForFile(file),
  },
  knowledgeBase: {
    list: () => ipcRenderer.invoke('knowledge-base:list'),
    search: (request) => ipcRenderer.invoke('knowledge-base:search', request),
    createFolder: (name) => ipcRenderer.invoke('knowledge-base:create-folder', name),
    renameFolder: (folderId, name) => ipcRenderer.invoke('knowledge-base:rename-folder', folderId, name),
    reorderFolder: (draggedFolderId, targetFolderId, position) => ipcRenderer.invoke('knowledge-base:reorder-folder', draggedFolderId, targetFolderId, position),
    deleteFolder: (folderId) => ipcRenderer.invoke('knowledge-base:delete-folder', folderId),
    deleteDocument: (documentId) => ipcRenderer.invoke('knowledge-base:delete-document', documentId),
    moveDocument: (documentId, targetFolderId, targetDocumentId, position) => ipcRenderer.invoke('knowledge-base:move-document', documentId, targetFolderId, targetDocumentId, position),
    uploadDocuments: (folderId, filePaths) => ipcRenderer.invoke('knowledge-base:upload-documents', folderId, filePaths),
    retryDocument: (documentId) => ipcRenderer.invoke('knowledge-base:retry-document', documentId),
    startMatching: (documentId, batchSize) => ipcRenderer.invoke('knowledge-base:start-matching', documentId, batchSize), // batchSize 已忽略
    readMarkdown: (documentId) => ipcRenderer.invoke('knowledge-base:read-markdown', documentId),
    readItems: (documentId) => ipcRenderer.invoke('knowledge-base:read-items', documentId),
    readAnalysis: (documentId) => ipcRenderer.invoke('knowledge-base:read-analysis', documentId),
    onEvent: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('knowledge-base:event', listener);
      return () => ipcRenderer.removeListener('knowledge-base:event', listener);
    },
  },
  credentialLibrary: {
    load: () => ipcRenderer.invoke('credential-library:load'),
    importTestData: () => ipcRenderer.invoke('credential-library:import-test-data'),
    saveProfile: (partial) => ipcRenderer.invoke('credential-library:save-profile', partial),
    addProfileImages: (fieldKey, filePaths) => ipcRenderer.invoke('credential-library:add-profile-images', fieldKey, filePaths),
    deleteImage: (imageId) => ipcRenderer.invoke('credential-library:delete-image', imageId),
    saveCertificate: (payload) => ipcRenderer.invoke('credential-library:save-certificate', payload),
    deleteCertificate: (recordId) => ipcRenderer.invoke('credential-library:delete-certificate', recordId),
    saveEmployee: (payload) => ipcRenderer.invoke('credential-library:save-employee', payload),
    deleteEmployee: (recordId) => ipcRenderer.invoke('credential-library:delete-employee', recordId),
    saveProject: (payload) => ipcRenderer.invoke('credential-library:save-project', payload),
    deleteProject: (recordId) => ipcRenderer.invoke('credential-library:delete-project', recordId),
    saveOtherMaterial: (payload) => ipcRenderer.invoke('credential-library:save-other-material', payload),
    deleteOtherMaterial: (recordId) => ipcRenderer.invoke('credential-library:delete-other-material', recordId),
  },
  technicalPlan: {
    loadState: () => ipcRenderer.invoke('technical-plan:load-state'),
    activateAdjustment: () => ipcRenderer.invoke('technical-plan:activate-adjustment'),
    enableDocumentAdjustment: (payload) => ipcRenderer.invoke('technical-plan:enable-document-adjustment', payload),
    loadGenerationConfig: () => ipcRenderer.invoke('technical-plan:load-generation-config'),
    saveGenerationConfig: (partial) => ipcRenderer.invoke('technical-plan:save-generation-config', partial),
    importTenderDocument: (filePaths) => ipcRenderer.invoke('technical-plan:import-tender-document', filePaths),
    removeTenderDocument: (sourceId) => ipcRenderer.invoke('technical-plan:remove-tender-document', sourceId),
    importOriginalPlanDocument: (filePaths) => ipcRenderer.invoke('technical-plan:import-original-plan-document', filePaths),
    removeOriginalPlanDocument: () => ipcRenderer.invoke('technical-plan:remove-original-plan-document'),
    importPricedBoqDocument: (filePaths) => ipcRenderer.invoke('technical-plan:import-priced-boq-document', filePaths),
    removePricedBoqDocument: () => ipcRenderer.invoke('technical-plan:remove-priced-boq-document'),
    selectBidSection: (selectedSection) => ipcRenderer.invoke('technical-plan:select-bid-section', selectedSection),
    readTenderMarkdown: () => ipcRenderer.invoke('technical-plan:read-tender-markdown'),
    readContentWord: (sectionId) => ipcRenderer.invoke('technical-plan:read-content-word', sectionId),
    previewContentWord: (sectionId) => ipcRenderer.invoke('technical-plan:preview-content-word', sectionId),
    previewBusinessChapterWord: (nodeId) => ipcRenderer.invoke('technical-plan:preview-business-chapter-word', nodeId),
    readTenderSourceMarkdown: (sourceId) => ipcRenderer.invoke('technical-plan:read-tender-source-markdown', sourceId),
    updateStep: (step) => ipcRenderer.invoke('technical-plan:update-step', step),
    saveBidAnalysisConfig: (payload) => ipcRenderer.invoke('technical-plan:save-bid-analysis-config', payload),
    saveOutline: (outlineData) => ipcRenderer.invoke('technical-plan:save-outline', outlineData),
    saveGlobalFacts: (globalFacts) => ipcRenderer.invoke('technical-plan:save-global-facts', globalFacts),
    saveContentGenerationOptions: (options) => ipcRenderer.invoke('technical-plan:save-content-generation-options', options),
    resetContentGeneration: () => ipcRenderer.invoke('technical-plan:reset-content-generation'),
    clear: () => ipcRenderer.invoke('technical-plan:clear'),
    inspectBidTemplate: () => ipcRenderer.invoke('technical-plan:inspect-bid-template'),
    openBidTemplate: () => ipcRenderer.invoke('technical-plan:open-bid-template'),
    getBusinessFillReview: () => ipcRenderer.invoke('technical-plan:get-business-fill-review'),
    saveBusinessFillReview: (payload) => ipcRenderer.invoke('technical-plan:save-business-fill-review', payload),
  },
  feasibilityReport: {
    loadState: () => ipcRenderer.invoke('feasibility-report:load-state'),
    importSourceDocuments: (filePaths) => ipcRenderer.invoke('feasibility-report:import-source-documents', filePaths),
    removeSourceDocument: (sourceId) => ipcRenderer.invoke('feasibility-report:remove-source-document', sourceId),
    readSourceMarkdown: (sourceId) => ipcRenderer.invoke('feasibility-report:read-source-markdown', sourceId),
    readCombinedSourceMarkdown: () => ipcRenderer.invoke('feasibility-report:read-combined-source-markdown'),
    updateStep: (step) => ipcRenderer.invoke('feasibility-report:update-step', step),
    saveProjectInfo: (projectInfo) => ipcRenderer.invoke('feasibility-report:save-project-info', projectInfo),
    saveAnalysis: (markdown) => ipcRenderer.invoke('feasibility-report:save-analysis', markdown),
    saveOutlineConfig: (payload) => ipcRenderer.invoke('feasibility-report:save-outline-config', payload),
    saveOutline: (payload) => ipcRenderer.invoke('feasibility-report:save-outline', payload),
    saveKeyParameters: (markdown) => ipcRenderer.invoke('feasibility-report:save-key-parameters', markdown),
    saveChapterContent: (payload) => ipcRenderer.invoke('feasibility-report:save-chapter-content', payload),
    clear: () => ipcRenderer.invoke('feasibility-report:clear'),
  },
  duplicateCheck: {
    loadState: () => ipcRenderer.invoke('duplicate-check:load-state'),
    saveFiles: (payload) => ipcRenderer.invoke('duplicate-check:save-files', payload),
    saveUiState: (payload) => ipcRenderer.invoke('duplicate-check:save-ui-state', payload),
    updateState: (partial) => ipcRenderer.invoke('duplicate-check:update-state', partial),
    exportExcel: (request) => ipcRenderer.invoke('duplicate-check:export-excel', request),
    clear: () => ipcRenderer.invoke('duplicate-check:clear'),
  },
  rejectionCheck: {
    loadState: () => ipcRenderer.invoke('rejection-check:load-state'),
    importDocument: (role, filePaths) => ipcRenderer.invoke('rejection-check:import-document', role, filePaths),
    importTenderFromTechnicalPlan: () => ipcRenderer.invoke('rejection-check:import-tender-from-technical-plan'),
    removeDocument: (role, documentId) => ipcRenderer.invoke('rejection-check:remove-document', role, documentId),
    saveUiState: (payload) => ipcRenderer.invoke('rejection-check:save-ui-state', payload),
    updateState: (partial) => ipcRenderer.invoke('rejection-check:update-state', partial),
    exportExcel: (request) => ipcRenderer.invoke('rejection-check:export-excel', request),
    clear: () => ipcRenderer.invoke('rejection-check:clear'),
  },
  blindCheck: {
    loadState: () => ipcRenderer.invoke('blind-check:load-state'),
    importFile: (filePath) => ipcRenderer.invoke('blind-check:import-file', filePath),
    removeFile: () => ipcRenderer.invoke('blind-check:remove-file'),
    saveUiState: (payload) => ipcRenderer.invoke('blind-check:save-ui-state', payload),
    listPresets: () => ipcRenderer.invoke('blind-check:list-presets'),
    createPreset: (payload) => ipcRenderer.invoke('blind-check:create-preset', payload),
    updatePreset: (presetId, patch) => ipcRenderer.invoke('blind-check:update-preset', presetId, patch),
    deletePreset: (presetId) => ipcRenderer.invoke('blind-check:delete-preset', presetId),
    selectPreset: (presetId) => ipcRenderer.invoke('blind-check:select-preset', presetId),
    setUseCredentialWords: (enabled) => ipcRenderer.invoke('blind-check:set-use-credential-words', enabled),
    getCredentialWords: () => ipcRenderer.invoke('blind-check:get-credential-words'),
    getInputSignature: () => ipcRenderer.invoke('blind-check:get-input-signature'),
    saveFixRules: (rules) => ipcRenderer.invoke('blind-check:save-fix-rules', rules),
    saveFixedDocument: () => ipcRenderer.invoke('blind-check:save-fixed-document'),
    getTenderSources: () => ipcRenderer.invoke('blind-check:get-tender-sources'),
    clear: () => ipcRenderer.invoke('blind-check:clear'),
  },
  templates: {
    list: () => ipcRenderer.invoke('templates:list'),
    get: (templateId) => ipcRenderer.invoke('templates:get', templateId),
    create: (config) => ipcRenderer.invoke('templates:create', config),
    update: (templateId, config) => ipcRenderer.invoke('templates:update', templateId, config),
    delete: (templateId) => ipcRenderer.invoke('templates:delete', templateId),
    duplicate: (templateId) => ipcRenderer.invoke('templates:duplicate', templateId),
    renderPreview: (html, config) => ipcRenderer.invoke('templates:render-preview', html, config),
  },
  tasks: {
    startBidSectionExtraction: (payload) => ipcRenderer.invoke('tasks:start-bid-section-extraction', payload),
    startBidAnalysis: (payload) => ipcRenderer.invoke('tasks:start-bid-analysis', payload),
    cancelPendingBidAnalysis: () => ipcRenderer.invoke('tasks:cancel-pending-bid-analysis'),
    startOutlineGeneration: (payload) => ipcRenderer.invoke('tasks:start-outline-generation', payload),
    startOutlineNodeClassification: () => ipcRenderer.invoke('tasks:start-outline-node-classification'),
    confirmBusinessFillReview: (payload) => ipcRenderer.invoke('tasks:confirm-business-fill-review', payload),
    suppressBusinessFillReviewAutoConfirmation: (payload) => ipcRenderer.invoke('tasks:suppress-business-fill-review-auto-confirmation', payload),
    startBidTemplateExtraction: () => ipcRenderer.invoke('tasks:start-bid-template-extraction'),
    startRulePageCompile: () => ipcRenderer.invoke('tasks:start-rule-page-compile'),
    startGlobalFactsGeneration: (payload) => ipcRenderer.invoke('tasks:start-global-facts-generation', payload),
    startContentGeneration: (payload) => ipcRenderer.invoke('tasks:start-content-generation', payload),
    startBidDocumentAdjustment: (payload) => ipcRenderer.invoke('tasks:start-bid-document-adjustment', payload),
    pauseContentGeneration: () => ipcRenderer.invoke('tasks:pause-content-generation'),
    startRejectionItemsExtraction: (payload) => ipcRenderer.invoke('tasks:start-rejection-items-extraction', payload),
    startRejectionCheck: (payload) => ipcRenderer.invoke('tasks:start-rejection-check', payload),
    startDuplicateAnalysis: (payload) => ipcRenderer.invoke('tasks:start-duplicate-analysis', payload),
    cancelDuplicateAnalysis: () => ipcRenderer.invoke('tasks:cancel-duplicate-analysis'),
    startBlindCheck: (payload) => ipcRenderer.invoke('tasks:start-blind-check', payload),
    startBlindCheckFix: (payload) => ipcRenderer.invoke('tasks:start-blind-check-fix', payload),
    startBlindCheckPresetExtraction: (payload) => ipcRenderer.invoke('tasks:start-blind-check-preset-extraction', payload),
    startFeasibilityAnalysis: (payload) => ipcRenderer.invoke('tasks:start-feasibility-analysis', payload),
    startFeasibilityOutline: (payload) => ipcRenderer.invoke('tasks:start-feasibility-outline', payload),
    startFeasibilityParameters: (payload) => ipcRenderer.invoke('tasks:start-feasibility-parameters', payload),
    startFeasibilityContent: (payload) => ipcRenderer.invoke('tasks:start-feasibility-content', payload),
    pauseFeasibilityContent: () => ipcRenderer.invoke('tasks:pause-feasibility-content'),
    startFeasibilityHumanWriting: (payload) => ipcRenderer.invoke('tasks:start-feasibility-human-writing', payload),
    getActiveTasks: () => ipcRenderer.invoke('tasks:get-active'),
    onTaskEvent: (callback) => {
      ipcRenderer.send('tasks:subscribe');
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('tasks:event', listener);
      return () => ipcRenderer.removeListener('tasks:event', listener);
    },
  },
  export: {
    exportWord: (payload) => ipcRenderer.invoke('export:word', payload),
    openFile: (filePath) => ipcRenderer.invoke('export:open-file', filePath),
    onWordExportProgress: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('export:word-progress', listener);
      return () => ipcRenderer.removeListener('export:word-progress', listener);
    },
  },
  systemFonts: {
    list: () => ipcRenderer.invoke('system-fonts:list'),
  },
  plugins: {
    getAvailablePlugins: () => ipcRenderer.invoke('plugins:getAvailablePlugins'),
    install: (pluginId) => ipcRenderer.invoke('plugins:install', pluginId),
    installOffline: () => ipcRenderer.invoke('plugins:installOffline'),
    uninstall: (pluginId) => ipcRenderer.invoke('plugins:uninstall', pluginId),
    enable: (pluginId) => ipcRenderer.invoke('plugins:enable', pluginId),
    disable: (pluginId) => ipcRenderer.invoke('plugins:disable', pluginId),
    update: (pluginId) => ipcRenderer.invoke('plugins:update', pluginId),
    checkUpdates: () => ipcRenderer.invoke('plugins:checkUpdates'),
    updateAll: () => ipcRenderer.invoke('plugins:updateAll'),
    openConfig: (pluginId) => ipcRenderer.invoke('plugins:openConfig', pluginId),
    refreshMarket: () => ipcRenderer.invoke('plugins:refreshMarket'),
    clearUpdateFailedState: (pluginId) => ipcRenderer.invoke('plugins:clearUpdateFailedState', pluginId),
    notifyEvent: (pluginId, event, payload) => ipcRenderer.invoke('plugins:notify-event', pluginId, event, payload),
  },
  dependencies: {
    getStatus: (dependencyId) => ipcRenderer.invoke('dependencies:get-status', dependencyId),
    install: (dependencyId) => ipcRenderer.invoke('dependencies:install', dependencyId),
    uninstall: (dependencyId) => ipcRenderer.invoke('dependencies:uninstall', dependencyId),
    onProgress: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('dependencies:progress', listener);
      return () => ipcRenderer.removeListener('dependencies:progress', listener);
    },
  },
  dualLayerPdf: {
    getState: () => ipcRenderer.invoke('dual-layer-pdf:get-state'),
    getEnvironment: () => ipcRenderer.invoke('dual-layer-pdf:get-environment'),
    selectFiles: () => ipcRenderer.invoke('dual-layer-pdf:select-files'),
    addFiles: (filePaths) => ipcRenderer.invoke('dual-layer-pdf:add-files', filePaths),
    removeItem: (itemId) => ipcRenderer.invoke('dual-layer-pdf:remove-item', itemId),
    retryItem: (itemId) => ipcRenderer.invoke('dual-layer-pdf:retry-item', itemId),
    selectOutputDir: () => ipcRenderer.invoke('dual-layer-pdf:select-output-dir'),
    resetOutputDir: () => ipcRenderer.invoke('dual-layer-pdf:reset-output-dir'),
    setOutputs: (outputs) => ipcRenderer.invoke('dual-layer-pdf:set-outputs', outputs),
    start: () => ipcRenderer.invoke('dual-layer-pdf:start'),
    cancel: () => ipcRenderer.invoke('dual-layer-pdf:cancel'),
    clear: () => ipcRenderer.invoke('dual-layer-pdf:clear'),
    showInFolder: (filePath) => ipcRenderer.invoke('dual-layer-pdf:show-in-folder', filePath),
    onEvent: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('dual-layer-pdf:event', listener);
      return () => ipcRenderer.removeListener('dual-layer-pdf:event', listener);
    },
  },
};

contextBridge.exposeInMainWorld('yibiao', bridge);

contextBridge.exposeInMainWorld('yibiaoClient', {
  appName: bridge.appName,
  platform: bridge.platform,
});
