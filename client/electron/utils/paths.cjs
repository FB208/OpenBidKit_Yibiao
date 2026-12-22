const path = require('node:path');

function getUserDataPath(app) {
  return app.getPath('userData');
}

function getConfigFilePath(app) {
  return path.join(getUserDataPath(app), 'user_config.json');
}

// 官方账户会话独立于设置表单保存。
function getOfficialApiSessionFilePath(app) {
  return path.join(getUserDataPath(app), 'official_api_session.json');
}

// 支付二维码独立缓存，订单状态仍由服务端管理。
function getOfficialRechargeQrCachePath(app) {
  return path.join(getUserDataPath(app), 'official_recharge_qr_cache.json');
}

/** 自动公告的媒体缓存独立于业务工作区。 */
function getNoticeCacheDir(app) {
  return path.join(getUserDataPath(app), 'notice-cache');
}

function getLicenseFilePath(app) {
  return path.join(getUserDataPath(app), 'license.json');
}

function getDonationStateFilePath(app) {
  return path.join(getUserDataPath(app), 'donation_state.json');
}

function getGpuStartupProbePath(app) {
  return path.join(getUserDataPath(app), 'gpu_startup_probe.json');
}

function getWorkspaceDir(app) {
  return path.join(getUserDataPath(app), 'workspace');
}

/** 强制删除失败时的回收目录;放在 workspace 外,避免被工作区扫描看到。 */
function getWorkspaceTrashDir(app) {
  return path.join(getUserDataPath(app), 'workspace-trash');
}

function getWorkspaceDatabasePath(app) {
  return path.join(getWorkspaceDir(app), 'yibiao.sqlite');
}

function getTechnicalPlanDir(app) {
  return path.join(getWorkspaceDir(app), 'technical-plan');
}

/** 正文生成阶段唯一共享正式产物根目录（正式受限 HTML、配图、原图与专项数据 JSON）。 */
function getTechnicalPlanContentBodyDir(app) {
  return path.join(getTechnicalPlanDir(app), 'content-body');
}

function getFeasibilityReportDir(app) {
  return path.join(getWorkspaceDir(app), 'feasibility-report');
}

function getFeasibilityReportSourcesDir(app) {
  return path.join(getFeasibilityReportDir(app), 'sources');
}

function getTechnicalPlanTenderMarkdownPath(app) {
  return path.join(getTechnicalPlanDir(app), 'tender.md');
}

/** 招标 Word 原件目录。 */
function getTechnicalPlanTenderOriginalsDir(app) {
  return path.join(getTechnicalPlanDir(app), 'tender-originals');
}

/** 一级目录确认后生成的最终投标模版。 */
function getTechnicalPlanBidTemplatePath(app) {
  return path.join(getTechnicalPlanDir(app), 'bid-template.docx');
}

/** 模版抽章后的内部源文件，供字段扫描和标记使用。 */
function getTechnicalPlanBidTemplateSourcePath(app) {
  return path.join(getTechnicalPlanDir(app), 'bid-template-source.docx');
}

/** 与最终投标模版成对保存的待填字段清单。 */
function getTechnicalPlanBidTemplateFieldsPath(app) {
  return path.join(getTechnicalPlanDir(app), 'bid-template-fields.json');
}

/** 投标模版的空白底稿，商务模版回填和失效都以它为基准重新生成最终模版。 */
function getTechnicalPlanBidTemplateBlankPath(app) {
  return path.join(getTechnicalPlanDir(app), 'bid-template-blank.docx');
}

function getTechnicalPlanOriginalPlanMarkdownPath(app) {
  return path.join(getTechnicalPlanDir(app), 'original-plan.md');
}

function getDuplicateCheckDir(app) {
  return path.join(getWorkspaceDir(app), 'duplicate-check');
}

function getDuplicateCheckContentDir(app) {
  return path.join(getDuplicateCheckDir(app), 'contents');
}

function getRejectionCheckDir(app) {
  return path.join(getWorkspaceDir(app), 'rejection-check');
}

function getBlindCheckDir(app) {
  return path.join(getWorkspaceDir(app), 'blind-check');
}

/** 暗标检查的待检文档副本目录。 */
function getBlindCheckSourceDir(app) {
  return path.join(getBlindCheckDir(app), 'source');
}

/** 暗标自动修复写出的副本目录，原文件不改动。 */
function getBlindCheckFixedDir(app) {
  return path.join(getBlindCheckDir(app), 'fixed');
}

/** AI 提取预设时保存的招标文件正文（按预设 ID 命名），AI 复核对照招标原文用；随预设保留，重置检查不清理。 */
function getBlindCheckTenderDir(app) {
  return path.join(getWorkspaceDir(app), 'blind-check-tenders');
}

function getRejectionCheckDocumentMarkdownPath(app, role, documentId) {
  if (role === 'bid') {
    const safeDocumentId = String(documentId || 'bid').replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(getRejectionCheckDir(app), 'bids', `${safeDocumentId}.md`);
  }
  const tenderDocumentId = String(documentId || '').trim();
  if (tenderDocumentId && tenderDocumentId !== 'tender') {
    const safeDocumentId = tenderDocumentId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(getRejectionCheckDir(app), 'tenders', `${safeDocumentId}.md`);
  }
  return path.join(getRejectionCheckDir(app), 'tender.md');
}

function getGeneratedImagesDir(app) {
  return path.join(getWorkspaceDir(app), 'generated-images');
}

function getImportedImagesDir(app) {
  return path.join(getWorkspaceDir(app), 'imported-images');
}

function getKnowledgeBaseDir(app) {
  return path.join(getWorkspaceDir(app), 'knowledge-base');
}

/** 资信库原始图片与其他文件的工作区根目录。 */
function getCredentialLibraryDir(app) {
  return path.join(getWorkspaceDir(app), 'credential-library');
}

// 本地日志写入和保留策略共用的根目录。
function getLogsDir(app) {
  return path.join(getUserDataPath(app), 'logs');
}

// AI 请求摘要目录。
function getAiLogsDir(app) {
  return getDeveloperLogsDir(app, 'ai');
}

// 完整接口日志与现有 AI 摘要日志分目录保存。
function getAiRawLogsDir(app) {
  return getDeveloperLogsDir(app, 'ai-raw');
}

// 模块日志目录。
function getDeveloperLogsDir(app, moduleName) {
  return path.join(getLogsDir(app), String(moduleName || 'app'));
}

function getTechnicalPlanLogsDir(app) {
  return getDeveloperLogsDir(app, 'technical-plan');
}

function getAgentRuntimeDir(app) {
  return path.join(getUserDataPath(app), 'agent-runtime');
}

function getPlatformArchKey() {
  return `${process.platform}-${process.arch}`;
}

/** 按需下载的功能组件（如文字识别运行库和模型）根目录，每个依赖一个子目录。 */
function getDependenciesDir(app) {
  return path.join(getUserDataPath(app), 'dependencies');
}

function getBundledAgentToolsBinDir(app) {
  if (process.env.YIBIAO_AGENT_TOOLS_BIN_DIR) {
    return process.env.YIBIAO_AGENT_TOOLS_BIN_DIR;
  }

  const platformArch = getPlatformArchKey();
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'agent-tools', platformArch, 'bin');
  }

  return path.join(__dirname, '..', '..', 'vendor', 'agent-tools', platformArch, 'bin');
}

/** Open XML 助手任务根目录。 */
function getOpenXmlJobsDir(app) {
  return path.join(getWorkspaceDir(app), 'openxml-jobs');
}

/** 单个 Open XML 任务目录。 */
function getOpenXmlJobDir(app, jobId) {
  return path.join(getOpenXmlJobsDir(app), String(jobId || ''));
}

/** 定位当前架构随包分发的 PDF 转 Word 工具。 */
function getBundledMutoolPath(app) {
  const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..', 'vendor');
  return path.join(root, 'mutool', getPlatformArchKey(), process.platform === 'win32' ? 'mutool.exe' : 'mutool');
}

/** 开发时编译用的助手工程路径。 */
function getOpenXmlHelperProjectPath() {
  return path.join(__dirname, '..', '..', '..', 'openxmlhelper', 'src', 'OpenXmlHelper', 'OpenXmlHelper.csproj');
}

/** 开发编译后的助手可执行文件。 */
function getOpenXmlHelperDebugExecutablePath() {
  const fileName = process.platform === 'win32' ? 'openxmlhelper.exe' : 'openxmlhelper';
  return path.join(__dirname, '..', '..', '..', 'openxmlhelper', 'src', 'OpenXmlHelper', 'bin', 'Debug', 'net10.0', fileName);
}

/** 安装包或本地 vendor 中的自包含助手目录。 */
function getBundledOpenXmlHelperDir(app) {
  if (process.env.YIBIAO_OPENXML_HELPER_DIR) {
    return process.env.YIBIAO_OPENXML_HELPER_DIR;
  }

  const platformArch = getPlatformArchKey();
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'openxml-tools', platformArch);
  }

  return path.join(__dirname, '..', '..', 'vendor', 'openxml-tools', platformArch);
}

/** 安装包内的助手可执行文件。 */
function getBundledOpenXmlHelperPath(app) {
  const fileName = process.platform === 'win32' ? 'openxmlhelper.exe' : 'openxmlhelper';
  return path.join(getBundledOpenXmlHelperDir(app), fileName);
}

/** 安装包内随版本附带的诊断资料（构建时从提交导出的源码）。 */
function getBundledDiagnosisSourceDir() {
  return path.join(process.resourcesPath, 'diagnosis-source');
}

/** 诊断 Agent 阅读的源码资料：安装版为同步到 userData 的副本，开发版直接使用仓库根目录。 */
function getDiagnosisSourceDir(app) {
  if (app.isPackaged) return path.join(getUserDataPath(app), 'diagnosis-source');
  return path.join(__dirname, '..', '..', '..');
}

/** 导出失败后才建立现场目录，与当前投标项目一起清理。 */
function getTechnicalPlanExportFailureDir(app, failureId = '') {
  return path.join(getTechnicalPlanDir(app), 'export-failures', failureId);
}

module.exports = {
  getTechnicalPlanExportFailureDir,
  getAgentRuntimeDir,
  getAiLogsDir,
  getAiRawLogsDir,
  getBlindCheckDir,
  getBlindCheckSourceDir,
  getBlindCheckFixedDir,
  getBlindCheckTenderDir,
  getBundledAgentToolsBinDir,
  getBundledDiagnosisSourceDir,
  getBundledMutoolPath,
  getBundledOpenXmlHelperDir,
  getBundledOpenXmlHelperPath,
  getDependenciesDir,
  getDeveloperLogsDir,
  getDiagnosisSourceDir,
  getDuplicateCheckContentDir,
  getDuplicateCheckDir,
  getConfigFilePath,
  getCredentialLibraryDir,
  getDonationStateFilePath,
  getGpuStartupProbePath,
  getFeasibilityReportDir,
  getFeasibilityReportSourcesDir,
  getGeneratedImagesDir,
  getImportedImagesDir,
  getKnowledgeBaseDir,
  getLicenseFilePath,
  getLogsDir,
  getNoticeCacheDir,
  getOfficialApiSessionFilePath,
  getOfficialRechargeQrCachePath,
  getOpenXmlHelperDebugExecutablePath,
  getOpenXmlHelperProjectPath,
  getOpenXmlJobDir,
  getOpenXmlJobsDir,
  getRejectionCheckDir,
  getRejectionCheckDocumentMarkdownPath,
  getContentBodyDir: getTechnicalPlanContentBodyDir,
  getTechnicalPlanContentBodyDir,
  getTechnicalPlanDir,
  getTechnicalPlanLogsDir,
  getTechnicalPlanOriginalPlanMarkdownPath,
  getTechnicalPlanBidTemplatePath,
  getTechnicalPlanBidTemplateSourcePath,
  getTechnicalPlanBidTemplateFieldsPath,
  getTechnicalPlanBidTemplateBlankPath,
  getTechnicalPlanTenderMarkdownPath,
  getTechnicalPlanTenderOriginalsDir,
  getWorkspaceDir,
  getWorkspaceDatabasePath,
  getWorkspaceTrashDir,
  getUserDataPath,
};
