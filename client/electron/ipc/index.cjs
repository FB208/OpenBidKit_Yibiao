const { clipboard, dialog, ipcMain, powerMonitor, shell } = require('electron');
const { registerAgentIpc } = require('./agentIpc.cjs');
const { registerAiIpc } = require('./aiIpc.cjs');
const { registerAutoConfirmationIpc } = require('./autoConfirmationIpc.cjs');
const { registerConfigIpc } = require('./configIpc.cjs');
const { registerCredentialLibraryIpc } = require('./credentialLibraryIpc.cjs');
const { registerDeveloperIpc } = require('./developerIpc.cjs');
const { registerDonationIpc } = require('./donationIpc.cjs');
const { registerDuplicateCheckIpc } = require('./duplicateCheckIpc.cjs');
const { registerBlindCheckIpc } = require('./blindCheckIpc.cjs');
const { registerExportIpc } = require('./exportIpc.cjs');
const { registerFileIpc } = require('./fileIpc.cjs');
const { registerKnowledgeBaseIpc } = require('./knowledgeBaseIpc.cjs');
const { registerLicenseIpc } = require('./licenseIpc.cjs');
const { registerNoticeIpc } = require('./noticeIpc.cjs');
const { createNoticeMediaCacheService } = require('../services/noticeMediaCacheService.cjs');
const { registerOfficialAccountIpc, registerOfficialInvoiceIpc } = require('./officialAccountIpc.cjs');
const { registerRejectionCheckIpc } = require('./rejectionCheckIpc.cjs');
const { registerStorageIpc } = require('./storageIpc.cjs');
const { registerTaskIpc } = require('./taskIpc.cjs');
const { registerTechnicalPlanIpc } = require('./technicalPlanIpc.cjs');
const { registerFeasibilityReportIpc } = require('./feasibilityReportIpc.cjs');
const { registerTemplateIpc } = require('./templateIpc.cjs');
const { registerSystemFontIpc } = require('./systemFontIpc.cjs');
const { registerPluginIpc } = require('./pluginIpc.cjs');
const { registerDependencyIpc } = require('./dependencyIpc.cjs');
const { registerDualLayerPdfIpc } = require('./dualLayerPdfIpc.cjs');
const { createDependencyService } = require('../services/dependencyService.cjs');
const { createDualLayerPdfService } = require('../services/dualLayerPdf/dualLayerPdfService.cjs');
const pluginService = require('../services/pluginService.cjs');
const { createAgentService } = require('../services/agentService.cjs');
const { createTechnicalPlanExport } = require('../services/technicalPlanExport.cjs');
const { createAiService } = require('../services/aiService.cjs');
const { createAutoConfirmationService } = require('../services/autoConfirmationService.cjs');
const { createConfigStore } = require('../services/configStore.cjs');
const { createCredentialLibraryService } = require('../services/credentialLibraryService.cjs');
const { createDeveloperExpansionReplaceTestService } = require('../services/developerExpansionReplaceTest.cjs');
const { createDeveloperLayoutFigureService } = require('../services/developerLayoutFigureService.cjs');
const { createDonationService } = require('../services/donationService.cjs');
const { createDuplicateCheckService } = require('../services/duplicateCheckService.cjs');
const { createDuplicateCheckStore } = require('../services/duplicateCheckStore.cjs');
const { createBlindCheckStore } = require('../services/blindCheckStore.cjs');
const { createCheckResultExportService } = require('../services/checkResultExportService.cjs');
const { createExportService } = require('../services/exportService.cjs');
const { createFileService } = require('../services/fileService.cjs');
const { createKnowledgeBaseService } = require('../services/knowledgeBaseService.cjs');
const { createKnowledgeBaseStore } = require('../services/knowledgeBaseStore.cjs');
const { createLicenseService } = require('../services/licenseService.cjs');
const { createOfficialAccountService } = require('../services/officialAccountService.cjs');
const { createRejectionCheckStore } = require('../services/rejectionCheckStore.cjs');
const { createSqliteDatabase } = require('../services/sqliteDatabase.cjs');
const { createSystemFontService } = require('../services/systemFontService.cjs');
const { clearOrphanedGeneratedImages, clearStalePiTaskArchives, runHistoricalStorageCleanup } = require('../services/storageCleanupService.cjs');
const { createStorageSpaceService } = require('../services/storageSpaceService.cjs');
const { createTaskService } = require('../services/taskService.cjs');
const { createAgentWorkspaceService } = require('../services/agentWorkspaceService.cjs');
const { createTaskLogStore } = require('../services/taskLogStore.cjs');
const { createTechnicalPlanStore } = require('../services/technicalPlanStore.cjs');
const { createFeasibilityReportStore } = require('../services/feasibilityReportStore.cjs');
const { createOfficialInvoiceStore } = require('../services/officialInvoiceStore.cjs');
const { createTemplateStore } = require('../services/templateStore.cjs');
const { checkRequiredOnlineServices, getRequiredOnlineServiceStatus } = require('../services/requiredOnlineServices.cjs');
const { initLocalImageRenderService } = require('../services/localImageRenderService.cjs');
const { createOpenXmlHelperService } = require('../services/openXmlHelperService.cjs');
const { cleanupTrashDirSync } = require('../utils/forceRemove.cjs');
const { getWorkspaceTrashDir } = require('../utils/paths.cjs');

let pendingUiCurrentView = null;
let agentWorkspaceServiceRef = null;
let currentViewWebContentsId = null;
const currentViewLifetimeBound = new WeakSet();

function clearUiCurrentView() {
  pendingUiCurrentView = null;
  currentViewWebContentsId = null;
  if (agentWorkspaceServiceRef?.setCurrentView) {
    agentWorkspaceServiceRef.setCurrentView({});
  }
}

function bindCurrentViewLifetime(webContents) {
  if (!webContents || currentViewLifetimeBound.has(webContents)) return;
  currentViewLifetimeBound.add(webContents);
  const webContentsId = webContents.id;
  const clearIfCurrent = () => {
    if (currentViewWebContentsId === webContentsId) {
      clearUiCurrentView();
    }
  };
  webContents.once('destroyed', clearIfCurrent);
  webContents.on('render-process-gone', clearIfCurrent);
}

function applyUiCurrentView(view, senderWebContents) {
  if (senderWebContents?.isDestroyed?.()) {
    clearUiCurrentView();
    return;
  }
  pendingUiCurrentView = view && typeof view === 'object' ? view : {};
  currentViewWebContentsId = senderWebContents?.id ?? null;
  bindCurrentViewLifetime(senderWebContents);
  if (agentWorkspaceServiceRef?.setCurrentView) {
    agentWorkspaceServiceRef.setCurrentView(pendingUiCurrentView);
  }
}

function normalizeExternalUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const candidate = /^www\./i.test(raw) ? `https://${raw}` : raw;

  try {
    const url = new URL(candidate);
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

function sendToWebContents(webContents, channel, payload) {
  if (!webContents || webContents.isDestroyed?.()) {
    return false;
  }

  try {
    webContents.send(channel, payload);
    return true;
  } catch (error) {
    console.warn('[ipc] 发送渲染进程事件失败', { channel, message: error?.message || String(error) });
    return false;
  }
}

const workspaceDatabaseChannels = [
  'credential-library:load',
  'credential-library:import-test-data',
  'credential-library:save-profile',
  'credential-library:add-profile-images',
  'credential-library:delete-image',
  'credential-library:save-certificate',
  'credential-library:delete-certificate',
  'credential-library:save-employee',
  'credential-library:delete-employee',
  'credential-library:save-project',
  'credential-library:delete-project',
  'credential-library:save-other-material',
  'credential-library:delete-other-material',
  'official-account:get-invoice-info',
  'official-account:save-invoice-info',
  'technical-plan:load-state',
  'technical-plan:activate-adjustment',
  'technical-plan:enable-document-adjustment',
  'tasks:start-bid-document-adjustment',
  'technical-plan:load-generation-config',
  'technical-plan:save-generation-config',
  'technical-plan:import-tender-document',
  'technical-plan:remove-tender-document',
  'technical-plan:import-original-plan-document',
  'technical-plan:remove-original-plan-document',
  'technical-plan:import-priced-boq-document',
  'technical-plan:remove-priced-boq-document',
  'technical-plan:select-bid-section',
  'technical-plan:read-tender-markdown',
  'technical-plan:read-content-word',
  'technical-plan:preview-content-word',
  'technical-plan:preview-business-chapter-word',
  'technical-plan:read-tender-source-markdown',
  'technical-plan:update-step',
  'technical-plan:save-bid-analysis-config',
  'technical-plan:save-outline',
  'technical-plan:save-global-facts',
  'technical-plan:save-content-generation-options',
  'technical-plan:reset-content-generation',
  'technical-plan:clear',
  'technical-plan:inspect-bid-template',
  'technical-plan:open-bid-template',
  'technical-plan:get-business-fill-review',
  'technical-plan:save-business-fill-review',
  'feasibility-report:load-state',
  'feasibility-report:import-source-documents',
  'feasibility-report:remove-source-document',
  'feasibility-report:read-source-markdown',
  'feasibility-report:read-combined-source-markdown',
  'feasibility-report:update-step',
  'feasibility-report:save-project-info',
  'feasibility-report:save-analysis',
  'feasibility-report:save-outline-config',
  'feasibility-report:save-outline',
  'feasibility-report:save-key-parameters',
  'feasibility-report:save-chapter-content',
  'feasibility-report:clear',
  'duplicate-check:load-state',
  'duplicate-check:save-files',
  'duplicate-check:save-ui-state',
  'duplicate-check:export-excel',
  'duplicate-check:update-state',
  'duplicate-check:clear',
  'rejection-check:load-state',
  'rejection-check:import-document',
  'rejection-check:import-tender-from-technical-plan',
  'rejection-check:remove-document',
  'rejection-check:save-ui-state',
  'rejection-check:update-state',
  'rejection-check:export-excel',
  'rejection-check:clear',
  'blind-check:load-state',
  'blind-check:import-file',
  'blind-check:remove-file',
  'blind-check:save-ui-state',
  'blind-check:list-presets',
  'blind-check:create-preset',
  'blind-check:update-preset',
  'blind-check:delete-preset',
  'blind-check:select-preset',
  'blind-check:set-use-credential-words',
  'blind-check:get-credential-words',
  'blind-check:get-input-signature',
  'blind-check:save-fix-rules',
  'blind-check:save-fixed-document',
  'blind-check:get-tender-sources',
  'blind-check:clear',
  'knowledge-base:list',
  'knowledge-base:search',
  'knowledge-base:create-folder',
  'knowledge-base:rename-folder',
  'knowledge-base:delete-folder',
  'knowledge-base:delete-document',
  'knowledge-base:upload-documents',
  'knowledge-base:start-matching',
  'knowledge-base:read-markdown',
  'knowledge-base:read-items',
  'knowledge-base:read-analysis',
  'tasks:start-bid-section-extraction',
  'tasks:start-bid-analysis',
  'tasks:cancel-pending-bid-analysis',
  'tasks:start-outline-generation',
  'tasks:start-outline-node-classification',
  'tasks:confirm-business-fill-review',
  'tasks:suppress-business-fill-review-auto-confirmation',
  'tasks:start-bid-template-extraction',
  'tasks:start-rule-page-compile',
  'tasks:start-global-facts-generation',
  'tasks:start-content-generation',
  'tasks:pause-content-generation',
  'tasks:start-rejection-items-extraction',
  'tasks:start-rejection-check',
  'tasks:start-duplicate-analysis',
  'tasks:cancel-duplicate-analysis',
  'tasks:start-blind-check',
  'tasks:start-blind-check-fix',
  'tasks:start-blind-check-preset-extraction',
  'tasks:start-feasibility-analysis',
  'tasks:start-feasibility-outline',
  'tasks:start-feasibility-parameters',
  'tasks:start-feasibility-content',
  'tasks:pause-feasibility-content',
  'tasks:start-feasibility-human-writing',
  'tasks:get-active',
  'templates:list',
  'templates:get',
  'templates:create',
  'templates:update',
  'templates:delete',
  'templates:duplicate',
  'templates:render-preview',
  'storage:get-usage',
  'storage:clean',
];

function clearWorkspaceDatabaseIpc() {
  workspaceDatabaseChannels.forEach((channel) => ipcMain.removeHandler(channel));
  ipcMain.removeAllListeners('tasks:subscribe');
}

function registerPendingWorkspaceDatabaseIpc(getStatus) {
  clearWorkspaceDatabaseIpc();
  const throwPending = () => {
    const status = getStatus();
    const message = status?.message || '本地数据库正在检查或升级，请稍候';
    throw new Error(message);
  };
  workspaceDatabaseChannels.forEach((channel) => ipcMain.handle(channel, throwPending));
  ipcMain.on('tasks:subscribe', () => {});
}

function registerUnavailableWorkspaceDatabaseIpc(error) {
  const message = `工作区数据库初始化失败：${error?.message || String(error)}`;
  const throwUnavailable = () => {
    throw new Error(message);
  };

  console.error('[ipc] 工作区数据库初始化失败', error);
  clearWorkspaceDatabaseIpc();
  workspaceDatabaseChannels.forEach((channel) => ipcMain.handle(channel, throwUnavailable));
  ipcMain.on('tasks:subscribe', () => {});
}

function registerWorkspaceDatabaseStatusIpc({ mainWindow }) {
  let status = {
    phase: 'checking',
    ready: false,
    message: '正在准备本地数据库',
    updatedAt: new Date().toISOString(),
  };

  const updateStatus = (nextStatus) => {
    status = {
      ...status,
      ...nextStatus,
      ready: nextStatus?.phase === 'ready' ? true : Boolean(nextStatus?.ready),
      updatedAt: new Date().toISOString(),
    };
    if (!mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('workspace-database:status', status);
    }
  };

  ipcMain.handle('workspace-database:get-status', () => status);

  return {
    getStatus: () => status,
    updateStatus,
  };
}

function registerWorkspaceDatabaseServices({ app, configStore, aiService, agentService, autoConfirmationService, fileService, openXmlHelperService, isUpdateCacheInUse, updateStatus }) {
  const sqliteDatabase = createSqliteDatabase(app, { onStatus: updateStatus });
  runHistoricalStorageCleanup({ app, db: sqliteDatabase.db, configStore, onStatus: updateStatus });
  clearStalePiTaskArchives(app);
  // 清理上次强制删除时因占用未能物理删除、被移入回收目录的残留
  cleanupTrashDirSync(getWorkspaceTrashDir(app));
  clearOrphanedGeneratedImages(app, sqliteDatabase.db);
  const taskLogStore = createTaskLogStore({ db: sqliteDatabase.db });
  const credentialLibraryService = createCredentialLibraryService({ app, db: sqliteDatabase.db });
  const knowledgeBaseStore = createKnowledgeBaseStore({ app, db: sqliteDatabase.db });
  const knowledgeBaseService = createKnowledgeBaseService({ app, aiService, agentService, configStore, knowledgeBaseStore });
  const templateStore = createTemplateStore({ db: sqliteDatabase.db, configStore });
  // 技术方案初始化会写入默认模板，须先同步模板库并修正失效引用。
  templateStore.syncSystemTemplates();
  const technicalPlanStore = createTechnicalPlanStore({ app, db: sqliteDatabase.db, fileService, agentService, taskLogStore, configStore });
  const feasibilityReportStore = createFeasibilityReportStore({ app, db: sqliteDatabase.db, fileService, taskLogStore, agentService });
  const duplicateCheckStore = createDuplicateCheckStore({ app, db: sqliteDatabase.db, taskLogStore });
  const rejectionCheckStore = createRejectionCheckStore({ app, db: sqliteDatabase.db, fileService, technicalPlanStore, taskLogStore });
  const blindCheckStore = createBlindCheckStore({ app, db: sqliteDatabase.db, taskLogStore, credentialLibraryService, fileService, technicalPlanStore });
  const duplicateCheckService = createDuplicateCheckService({ app, configStore, workspaceStore: duplicateCheckStore });
  const checkResultExportService = createCheckResultExportService({
    app,
    dialog,
    rejectionCheckStore,
    duplicateCheckStore,
    blindCheckStore,
  });
  const technicalPlanExport = createTechnicalPlanExport({ app, technicalPlanStore, templateStore, agentService, openXmlHelperService, credentialLibraryService,
    startAdjustment: payload => taskService.startBidDocumentAdjustment(payload),
    beginExport: () => taskService.beginTechnicalPlanExport(),
  });
  const taskService = createTaskService({ app, technicalPlanExport, templateStore, aiService, agentService, autoConfirmationService, technicalPlanStore, rejectionCheckStore, duplicateCheckStore, blindCheckStore, feasibilityReportStore, knowledgeBaseService, duplicateCheckService, openXmlHelperService, credentialLibraryService });
  const agentWorkspaceService = createAgentWorkspaceService({ agentService, taskService, technicalPlanStore, feasibilityReportStore });
  agentWorkspaceServiceRef = agentWorkspaceService;
  technicalPlanStore.setAgentWorkspaceChangeListener(() => agentWorkspaceService.emitWorkspacesChanged());
  feasibilityReportStore.setAgentWorkspaceChangeListener(() => agentWorkspaceService.emitWorkspacesChanged());
  if (pendingUiCurrentView) {
    agentWorkspaceService.setCurrentView(pendingUiCurrentView);
  }

  clearWorkspaceDatabaseIpc();
  registerCredentialLibraryIpc({ credentialLibraryService, configStore });
  registerKnowledgeBaseIpc({ knowledgeBaseService });
  registerTechnicalPlanIpc({ technicalPlanStore, taskService, agentService, agentWorkspaceService, openXmlHelperService });
  registerFeasibilityReportIpc({ feasibilityReportStore, taskService });
  registerDuplicateCheckIpc({ duplicateCheckStore, taskService, checkResultExportService });
  registerRejectionCheckIpc({ rejectionCheckStore, taskService, checkResultExportService });
  registerBlindCheckIpc({ blindCheckStore, taskService, checkResultExportService });
  registerTemplateIpc({ templateStore, openXmlHelperService });
  registerOfficialInvoiceIpc({ officialInvoiceStore: createOfficialInvoiceStore({ db: sqliteDatabase.db }) });
  registerTaskIpc({ taskService });
  registerStorageIpc({
    storageSpaceService: createStorageSpaceService({ app, db: sqliteDatabase.db, taskService, agentService, openXmlHelperService, isUpdateCacheInUse }),
  });
  updateStatus({ phase: 'ready', ready: true, message: '本地数据库已就绪' });
  
  // 更新 pluginService 的服务引用
  pluginService.updateServices({
    agentService,
    taskService,
    agentWorkspaceService,
    technicalPlanStore,
    duplicateCheckStore,
    rejectionCheckStore,
  });
  
  // 在服务就绪后启用已启用的插件
  pluginService.activateEnabledPlugins().catch((error) => {
    console.error('[plugin-service] 启用插件失败:', error);
  });
  
  return { sqliteDatabase, technicalPlanExport, duplicateCheckService };
}

// 装配应用服务与 IPC；公告缓存独立于工作区数据库生命周期。
function registerIpcHandlers({ app, mainWindow, checkAndDownloadUpdate, triggerUpdateDownload, isUpdateCacheInUse, quitAndInstall, getLatestVersion, getUpdateDownloadUrl, gpuStartupState = {}, gpuTrialArg = '--yibiao-trial-hardware-acceleration', forceDisableGpuArgs = [], openDeveloperTokenStatsWindow, closeDeveloperTokenStatsWindow, openDeveloperAgentMonitorWindow, closeDeveloperAgentMonitorWindow, getRendererWindowUrl }) {
  void checkRequiredOnlineServices();
  const configStore = createConfigStore(app);
  const localImageRenderService = initLocalImageRenderService({ configStore });
  const licenseService = createLicenseService({ app, configStore });
  const noticeMediaCacheService = createNoticeMediaCacheService({ app });
  const officialAccountService = createOfficialAccountService({ app, configStore, powerMonitor });
  const aiService = createAiService({ app, configStore });
  const developerExpansionReplaceTestService = createDeveloperExpansionReplaceTestService({ aiService });
  const developerLayoutFigureService = createDeveloperLayoutFigureService({ app, aiService });
  const donationService = createDonationService({
    app,
    onPrompt: (payload) => sendToWebContents(mainWindow.webContents, 'donation:prompt', payload),
    onPaid: () => sendToWebContents(mainWindow.webContents, 'donation:paid'),
  });
  const autoConfirmationService = createAutoConfirmationService({ configStore });
  const agentService = createAgentService({ app, configStore, aiService, licenseService, autoConfirmationService });
  const fileService = createFileService({ app, configStore });
  const openXmlHelperService = createOpenXmlHelperService({ app });
  let technicalPlanExport;
  let duplicateCheckService;
  const exportService = createExportService({ openXmlHelperService, getTechnicalPlanExport: () => technicalPlanExport });
  const systemFontService = createSystemFontService();
  const dependencyService = createDependencyService({
    app,
    onProgress: (payload) => sendToWebContents(mainWindow.webContents, 'dependencies:progress', payload),
  });
  const dualLayerPdfService = createDualLayerPdfService({
    app,
    dependencyService,
    getRendererWindowUrl,
    onEvent: (payload) => sendToWebContents(mainWindow.webContents, 'dual-layer-pdf:event', payload),
  });
  const databaseStatus = registerWorkspaceDatabaseStatusIpc({ mainWindow });
  let workspaceDatabaseStarted = false;
  let gpuTrialRelaunchStarted = false;

  // 关闭所有后台服务，并等待公告下载的临时文件清理完成。
  const closeServices = async () => {
    await noticeMediaCacheService.close();
    await officialAccountService.close();
    donationService.close?.();
    await agentService.close?.();
    autoConfirmationService.close?.();
    await openXmlHelperService.close?.();
    await openXmlHelperService.closeBlindCheck?.();
    duplicateCheckService?.close?.();
    dualLayerPdfService.close();
    localImageRenderService.close();
  };

  const closeServicesBeforeExit = async () => {
    try {
      await closeServices();
    } catch (error) {
      console.warn('[ipc] 关闭后台服务失败', error?.message || String(error));
    }
  };

  const saveGpuHardwareAccelerationPreference = (enabled) => {
    const nextEnabled = Boolean(enabled);
    const currentConfig = configStore.load();
    const result = configStore.save({
      ...currentConfig,
      gpu_hardware_acceleration_enabled: nextEnabled,
      gpu_hardware_acceleration_configured: true,
    });
    return {
      ...result,
      enabled: nextEnabled,
      configured: true,
      restartRequired: nextEnabled !== Boolean(gpuStartupState.hardwareAccelerationEnabled),
    };
  };

  const buildGpuTrialRelaunchArgs = () => {
    const excludedArgs = new Set([gpuTrialArg, ...forceDisableGpuArgs]);
    return process.argv
      .slice(1)
      .filter((arg) => !excludedArgs.has(String(arg).split('=')[0]))
      .concat(gpuTrialArg);
  };

  const buildGpuDisabledRelaunchArgs = () => {
    const excludedArgs = new Set([gpuTrialArg, ...forceDisableGpuArgs]);
    return process.argv
      .slice(1)
      .filter((arg) => !excludedArgs.has(String(arg).split('=')[0]))
      .concat('--disable-gpu');
  };

  // 按开发者配置打开启动辅助窗口。
  const openDeveloperWindowsOnStartup = () => {
    try {
      const config = configStore.load();
      if (config.developer_mode && config.developer_token_stats_auto_open) {
        openDeveloperTokenStatsWindow?.();
      }
      if (config.developer_mode && config.developer_agent_monitor_auto_open) {
        openDeveloperAgentMonitorWindow?.();
      }
    } catch (error) {
      console.warn('[developer] 自动打开开发者辅助窗口失败', error?.message || String(error));
    }
  };

  registerConfigIpc({
    configStore,
    aiService,
    onConfigChanged(nextConfig, previousConfig) {
      agentService.handleConfigChanged?.(nextConfig, previousConfig);
      autoConfirmationService.handleConfigChanged?.(nextConfig, previousConfig);
    },
    onDeveloperModeChange(developerMode) {
      if (!developerMode) {
        closeDeveloperTokenStatsWindow?.();
        closeDeveloperAgentMonitorWindow?.();
      }
    },
  });
  registerDeveloperIpc({
    configStore,
    aiService,
    agentService,
    openDeveloperTokenStatsWindow,
    openDeveloperAgentMonitorWindow,
    developerExpansionReplaceTestService,
    developerLayoutFigureService,
    openXmlHelperService,
  });
  registerDonationIpc({ donationService });
  registerLicenseIpc({ licenseService });
  registerNoticeIpc({ noticeMediaCacheService });
  registerOfficialAccountIpc({ officialAccountService });
  void officialAccountService.start().catch(() => undefined);
  registerAiIpc({ aiService });
  registerAgentIpc({ agentService });
  registerAutoConfirmationIpc({ autoConfirmationService });
  registerFileIpc({ fileService });
  registerExportIpc({ exportService, donationService });
  registerSystemFontIpc({ systemFontService });
  registerDependencyIpc({ dependencyService });
  registerDualLayerPdfIpc({ dualLayerPdfService });
  registerPluginIpc(ipcMain, app, {
    agentService,
    taskService: null,
    technicalPlanStore: null,
    duplicateCheckStore: null,
    rejectionCheckStore: null,
  });
  ipcMain.handle('ui:set-current-view', (event, view) => {
    applyUiCurrentView(view, event.sender);
    return { success: true };
  });
  registerPendingWorkspaceDatabaseIpc(databaseStatus.getStatus);

  setTimeout(() => {
    void licenseService.refreshOnStartup?.().catch((error) => {
      console.warn('[license] startup refresh failed', error?.message || String(error));
    });
  }, 800);

  const startWorkspaceDatabase = () => {
    if (workspaceDatabaseStarted) return;
    workspaceDatabaseStarted = true;
    databaseStatus.updateStatus({ phase: 'checking', ready: false, message: '正在检查本地数据库' });
    setTimeout(() => {
      try {
        ({ technicalPlanExport, duplicateCheckService } = registerWorkspaceDatabaseServices({ app, configStore, aiService, agentService, autoConfirmationService, fileService, openXmlHelperService, isUpdateCacheInUse, updateStatus: databaseStatus.updateStatus }));
        setTimeout(() => {
          void agentService.warmup?.().catch((error) => {
            console.warn('[agent] warmup failed', error?.message || String(error));
          });
        }, 500);
      } catch (error) {
        databaseStatus.updateStatus({
          phase: 'error',
          ready: false,
          message: `本地数据库初始化失败：${error?.message || String(error)}`,
        });
        registerUnavailableWorkspaceDatabaseIpc(error);
      }
    }, 120);
  };

  if (mainWindow.webContents.isLoading()) {
    mainWindow.webContents.once('did-finish-load', () => {
      startWorkspaceDatabase();
      openDeveloperWindowsOnStartup();
    });
  } else {
    startWorkspaceDatabase();
    openDeveloperWindowsOnStartup();
  }

  ipcMain.handle('app:get-version', () => app.getVersion());
  ipcMain.handle('required-online-services:get-status', () => getRequiredOnlineServiceStatus());

  ipcMain.handle('app:get-gpu-hardware-acceleration-status', () => {
    const config = configStore.load();
    return {
      configured: Boolean(config.gpu_hardware_acceleration_configured),
      enabled: Boolean(config.gpu_hardware_acceleration_enabled),
      currentEnabled: Boolean(gpuStartupState.hardwareAccelerationEnabled),
      trial: Boolean(gpuStartupState.trial),
      forcedDisabled: Boolean(gpuStartupState.forcedDisabled),
    };
  });

  ipcMain.handle('app:save-gpu-hardware-acceleration-preference', (_event, enabled) => saveGpuHardwareAccelerationPreference(enabled));

  ipcMain.handle('app:start-gpu-hardware-acceleration-trial', async () => {
    if (gpuTrialRelaunchStarted) {
      return { success: true };
    }

    gpuTrialRelaunchStarted = true;
    const args = buildGpuTrialRelaunchArgs();
    await closeServicesBeforeExit();
    app.relaunch({ args });
    app.exit(0);
    return { success: true };
  });

  ipcMain.handle('app:relaunch-with-gpu-hardware-acceleration-disabled', async () => {
    saveGpuHardwareAccelerationPreference(false);
    if (gpuTrialRelaunchStarted) {
      return { success: true };
    }

    gpuTrialRelaunchStarted = true;
    const args = buildGpuDisabledRelaunchArgs();
    await closeServicesBeforeExit();
    app.relaunch({ args });
    app.exit(0);
    return { success: true };
  });

  ipcMain.handle('app:open-external', async (_event, url) => {
    const externalUrl = normalizeExternalUrl(url);
    if (!externalUrl) {
      return { success: false, message: '不支持的外部链接' };
    }
    try {
      await shell.openExternal(externalUrl);
      return { success: true };
    } catch (error) {
      const preview = externalUrl.length > 300 ? `${externalUrl.slice(0, 300)}...` : externalUrl;
      console.warn('[app] 打开外部链接失败', { url: preview, message: error.message || String(error) });
      clipboard.writeText(externalUrl);
      return { success: false, message: '系统无法启动默认浏览器，链接已复制，请手动粘贴到浏览器访问' };
    }
  });

  ipcMain.handle('app:get-latest-version', () => getLatestVersion({ configStore }));
  ipcMain.handle('app:get-update-download-url', () => getUpdateDownloadUrl({ configStore }));
  ipcMain.handle('app:quit-and-install', async () => {
    await closeServicesBeforeExit();
    return quitAndInstall({ app });
  });

  /** 与主程序更新检查并行检查插件，并使用独立事件通知 Renderer。 */
  const checkPluginUpdates = (webContents) => {
    void pluginService.checkAvailableUpdates()
      .then((updates) => {
        if (updates.length > 0) {
          sendToWebContents(webContents, 'plugins:updates-available', updates);
        }
      })
      .catch((error) => {
        console.warn('[plugin-service] 自动检查插件更新失败:', error?.message || String(error));
      });
  };

  ipcMain.handle('app:check-update', (event) => {
    const webContents = event.sender;
    checkPluginUpdates(webContents);
    return checkAndDownloadUpdate({
      app,
      mainWindow,
      configStore,
      onProgress: (percent) => {
        sendToWebContents(webContents, 'app:update-progress', { percent });
      },
      onDownloaded: (version) => {
        sendToWebContents(webContents, 'app:update-downloaded', { version });
      },
      onError: (message) => {
        sendToWebContents(webContents, 'app:update-error', { message });
      },
    });
  });

  ipcMain.handle('app:start-update', (event) => {
    const webContents = event.sender;
    checkPluginUpdates(webContents);
    return triggerUpdateDownload({
      app,
      mainWindow,
      configStore,
      onProgress: (percent) => {
        sendToWebContents(webContents, 'app:update-progress', { percent });
      },
      onDownloaded: (version) => {
        sendToWebContents(webContents, 'app:update-downloaded', { version });
      },
      onError: (message) => {
        sendToWebContents(webContents, 'app:update-error', { message });
      },
    });
  });

  return {
    closeServices,
    closeHiddenWindows: () => {
      dualLayerPdfService.close();
      localImageRenderService.close();
    },
  };
}

module.exports = {
  registerIpcHandlers,
};
