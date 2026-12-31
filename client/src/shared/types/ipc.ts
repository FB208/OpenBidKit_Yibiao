import type { AiHttpErrorPayload, ChatCompletionRequest, JsonCompletionRequest } from './ai';
import type { OfficialConsumeRecord, OfficialInvoiceApplication, OfficialInvoiceApplicationInput, OfficialInvoiceInfo, OfficialAccountState, OfficialEmailCredentials, OfficialEmailPurpose, OfficialPage, OfficialPageQuery, OfficialRechargeOption, OfficialRechargeOrder } from './officialAccount';
import type { DuplicateCheckWorkspacePatch, DuplicateCheckWorkspaceState, FileSelectionResult } from './bid';
import type { ClientConfig, ConfigSaveResult, ImageModelTestResult, ModelInfoResult, ModelListResult, UpdateChannel } from './config';
import type { KnowledgeAnalysisSnapshot, KnowledgeBaseEvent, KnowledgeBaseIndex, KnowledgeBaseIndexMutationResult, KnowledgeBaseMutationResult, KnowledgeBaseSearchRequest, KnowledgeBaseSearchPage, KnowledgeBaseRetryDocumentResult, KnowledgeBaseStartMatchingResult, KnowledgeBaseUploadResult, KnowledgeDocument, KnowledgeFolder, KnowledgeItem } from '../../features/knowledge-base/types';
import type { RejectionCheckWorkspacePatch, RejectionCheckWorkspaceState, RejectionDocumentRole } from '../../features/rejection-check/types';
import type { BlindCheckCredentialWord, BlindCheckPreset, BlindCheckProfile, BlindCheckTenderSources, BlindCheckWorkspacePatch, BlindCheckWorkspaceState } from '../../features/blind-check/types';
import type { BidAnalysisLaunchResult, BidAnalysisMode, BidAnalysisStartRequest, BidAnalysisTaskState, BidSectionMode, BidTemplateInspection, BusinessFillReview, BusinessFillReviewSubmission, BusinessFillReviewValue, ContentGenerationOptions, ContentGenerationPlanState, ContentGenerationProgressDetail, ContentGenerationRuntimeState, ContentGenerationSectionState, DetectedBidSection, GlobalFactGroupState, SaveOutlineRequest, TechnicalPlanGenerationConfig, TechnicalPlanState, TechnicalPlanStep } from '../../features/technical-plan/types';
import type { FeasibilityProjectInfo, FeasibilityReportState, FeasibilityReportStep, FeasibilitySaveOutlineRequest, FeasibilitySourceFile } from '../../features/feasibility-report/types';
import type { CredentialCertificate, CredentialEmployee, CredentialImageFieldKey, CredentialLibraryImportResult, CredentialLibraryMutationResult, CredentialLibraryProfile, CredentialLibrarySnapshot, CredentialOtherMaterial, CredentialProject, CredentialRecordSavePayload } from '../../features/credential-library/types';
import type { ExportFormatConfig, ExportTemplateRecord } from './exportFormat';
import type { TechnicalPlanOutlineData as OutlineData } from './outline';
import type { NoticeCachedMedia, NoticeMediaCacheRequest } from './notice';
import type { DualLayerPdfEnvironment, DualLayerPdfOutputs, DualLayerPdfState } from '../../features/dual-layer-pdf/types';

/** 配置保存只更新提交字段，文本服务商档案也支持局部更新。 */
export type ClientConfigPatch = Partial<Omit<ClientConfig, 'text_model_profiles'>> & {
  text_model_profiles?: {
    [Provider in keyof ClientConfig['text_model_profiles']]?: Partial<ClientConfig['text_model_profiles'][Provider]>;
  };
};

export interface TaskEventTask {
  task_id: string;
  type: string;
  status: string;
  progress: number;
  progress_detail?: ContentGenerationProgressDetail;
  logs: string[];
  started_at: string;
  updated_at: string;
  error?: string;
  stats?: unknown;
}

export interface TaskEvent<TState = unknown, TRejectionCheckState = unknown, TDuplicateCheckState = unknown> {
  task: TaskEventTask;
  technicalPlan?: TState;
  technicalPlanPatch?: Partial<TechnicalPlanState>;
  bidItem?: BidAnalysisTaskState;
  outlineData?: OutlineData | null;
  contentSection?: ContentGenerationSectionState;
  contentPlan?: { nodeId: string; value: ContentGenerationPlanState | null };
  contentRuntime?: ContentGenerationRuntimeState;
  rejectionCheck?: TRejectionCheckState;
  rejectionCheckPatch?: RejectionCheckWorkspacePatch;
  duplicateCheck?: TDuplicateCheckState;
  duplicateCheckPatch?: DuplicateCheckWorkspacePatch;
  blindCheck?: BlindCheckWorkspaceState;
  blindCheckPatch?: BlindCheckWorkspacePatch;
  feasibilityReportPatch?: Partial<FeasibilityReportState>;
}

export interface WordExportProgressEvent {
  requestId?: string;
  phase: 'running' | 'success' | 'error' | 'canceled';
  progress: number;
  message: string;
  warnings?: string[];
}

export interface WordExportResult {
  success: boolean;
  canceled?: boolean;
  path?: string;
  message?: string;
  warnings?: string[];
  /** 投标文件导出失败且尚未启用 AI 调整时的失败现场 ID，确认启用后据此修复。 */
  adjustment_failure_id?: string;
}

export interface CheckResultExportResult {
  success: boolean;
  canceled?: boolean;
  path?: string;
  message?: string;
}

export interface RequiredOnlineServiceStatus {
  id: string;
  label: string;
  domain: string;
  available: boolean;
  checked: boolean;
}

export interface RequiredOnlineServicesStatus {
  checked: boolean;
  services: RequiredOnlineServiceStatus[];
  unavailableServices: RequiredOnlineServiceStatus[];
}

export interface DeveloperTextTokenStats {
  request_count: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cached_tokens: number;
  cache_ratio: number;
}

export interface DeveloperExpansionReplaceTestPayload {
  sectionId: string;
  sectionTitle: string;
  sectionDescription?: string;
  content: string;
  selectedText: string;
}

export interface DeveloperExpansionReplacePatch {
  operation: string;
  anchor?: string;
  target_text?: string;
  content: string;
}

export type DeveloperExpansionReplaceTestStatus = 'replace-success' | 'blocked';

export interface DeveloperExpansionReplaceTestDiagnostics {
  status: DeveloperExpansionReplaceTestStatus;
  matchStrategy: string;
  matchStart: number;
  matchEnd: number;
  matchedText: string;
  targetTextMatched: boolean;
  targetTextKey: string;
  candidateCount: number;
  contentOccurrencesBefore: number;
  contentOccurrencesAfter: number;
  charsBefore: number;
  charsAfter: number;
  deltaChars: number;
  error: string;
}

export interface DeveloperExpansionReplaceTestResult {
  success: boolean;
  status: DeveloperExpansionReplaceTestStatus;
  sectionId: string;
  sectionTitle: string;
  rawPatch: DeveloperExpansionReplacePatch;
  appliedPatch: DeveloperExpansionReplacePatch;
  diagnostics: DeveloperExpansionReplaceTestDiagnostics;
  applyError?: string;
  originalContent: string;
  selectedText: string;
  nextContent: string;
}

export interface LatestReleaseInfo {
  version: string;
  name: string;
  body: string;
  published_at: string;
  html_url: string;
  download_url?: string;
  channel?: UpdateChannel;
}

export interface UpdateCheckResult {
  enabled: boolean;
  updateAvailable: boolean;
  version?: string;
  downloaded?: boolean;
  failed?: boolean;
  message?: string;
  channel?: UpdateChannel;
}

export interface UpdateInstallResult {
  success: boolean;
  message?: string;
}

export interface PluginUpdateInfo {
  id: string;
  name: string;
  installedVersion: string;
  version: string;
}

export interface PluginUpdateResult extends PluginUpdateInfo {
  success: boolean;
  message?: string;
}

export interface PluginUpdateAllResult {
  updates: PluginUpdateInfo[];
  results: PluginUpdateResult[];
}

export interface GpuHardwareAccelerationStatus {
  configured: boolean;
  enabled: boolean;
  currentEnabled: boolean;
  trial: boolean;
  forcedDisabled: boolean;
}

export type WorkspaceDatabasePhase = 'checking' | 'repairing' | 'backing-up' | 'upgrading' | 'cleaning' | 'ready' | 'error';

export interface WorkspaceDatabaseStatus {
  phase: WorkspaceDatabasePhase;
  ready: boolean;
  message: string;
  updatedAt?: string;
  currentVersion?: number;
  targetVersion?: number;
  migrationVersion?: number;
  migrationDescription?: string;
}

export type StorageUsageGroupId = 'protected' | 'legacy' | 'temporary';
export type StorageCleanGroupId = Exclude<StorageUsageGroupId, 'protected'>;

export interface StorageUsageItem {
  id: string;
  label: string;
  description: string;
  bytes: number;
}

export interface StorageUsageGroup {
  id: StorageUsageGroupId;
  label: string;
  description: string;
  bytes: number;
  items: StorageUsageItem[];
}

export interface StorageUsage {
  groups: StorageUsageGroup[];
  totalBytes: number;
  scannedAt: string;
}

export interface StorageCleanResult {
  freedBytes: number;
  /** 被占用或无权限而未删除的条目数。 */
  failedCount: number;
  /** 因相关任务运行中而整体跳过的清理项。 */
  skipped: Array<{ label: string; reason: string }>;
  usage: StorageUsage;
}

export type AgentSelfCheckStepStatus = 'pending' | 'running' | 'success' | 'warning' | 'error' | 'skipped';
export type AgentSelfCheckStatus = 'normal' | 'error' | 'busy';

export type AgentRuntimePhase = 'stopped' | 'starting' | 'idle' | 'running' | 'aborting' | 'unhealthy' | 'restarting' | 'closing';

export interface AgentRuntimeActiveTask {
  task_id: string;
  session_id: string;
  title: string;
  stage: string;
  progress_text: string;
  started_at: string;
  last_activity_at: string;
  last_progress_at?: string;
  elapsed_seconds: number;
  idle_seconds: number;
  waiting_for_user?: boolean;
  workspace_dir?: string;
  is_primary?: boolean;
}

export interface AgentQuestionOption {
  id: string;
  label: string;
  description: string;
  recommended: boolean;
  custom: boolean;
}

export interface AgentQuestion {
  question_id: string;
  task_id: string;
  session_id?: string;
  task_title: string;
  question: string;
  options: AgentQuestionOption[];
  asked_at: string;
  auto_answer_at?: string;
  is_primary?: boolean;
}

export interface AutoConfirmationState {
  enabled: boolean;
}

export interface AgentQuestionAnswerPayload {
  question_id: string;
  option_id: string;
  custom_answer?: string;
}

export interface AgentQuestionAnswerResult {
  success: boolean;
}

export type LicenseStatusValue = 'missing' | 'active' | 'expired' | 'invalid' | 'invalidated' | 'machine_mismatch' | 'refresh_failed' | 'debug_disabled';

export interface LicenseRuntimeStatus {
  status: LicenseStatusValue | string;
  plan: 'free' | 'personal_premium' | 'enterprise_premium' | string;
  expiresAt: string;
  licenseExpiresAt: string;
  licenseStatus: string;
  activationMode: 'online' | 'offline' | 'debug_disabled' | string;
  sourceTrusted: boolean;
  sourceTrustedText: string;
  untrustedReason: string;
  machineFingerprintHash: string;
  fingerprintVersion: string;
  buildTrusted: boolean;
  buildChanged: boolean;
  buildId: string;
  keyId: string;
  lastCheckedAt: string;
  refreshError?: string;
  config: {
    freeLicenseDays: number;
    expirePopupEnabled: boolean;
    expirePopupDismissible: boolean;
  };
}

export interface LicenseOfflineActivationResult {
  success: boolean;
  canceled?: boolean;
  message: string;
  status: LicenseRuntimeStatus;
}

export interface AgentRuntimeStatus {
  runtime_id: 'pi';
  runtime_name: string;
  phase: AgentRuntimePhase;
  healthy: boolean;
  message: string;
  updated_at: string;
  last_health_at?: string;
  last_health_error?: string;
  restart_pending?: boolean;
  restart_pending_reason?: string;
  active_tasks?: AgentRuntimeActiveTask[];
  primary_session_id?: string;
  queued_count?: number;
  queued_tasks?: Array<{
    task_id: string;
    title: string;
    queued_at: string;
    position: number;
  }>;
  proxy?: {
    active: number;
    queued: number;
    limit: number;
  };
  runtime_details?: Record<string, unknown>;
}

export interface AgentRunFile {
  path: string;
  content: string;
}

export interface AgentRunPayload {
  /** 为本次任务启用 Parallel 公开网页搜索和读取，默认关闭。 */
  parallel_search?: boolean;
  task_id?: string;
  title?: string;
  task?: string;
  prompt?: string;
  output_file?: string;
  files?: AgentRunFile[];
  timeout_ms?: number;
  max_retries?: number;
  /** 是否生成结束总结，默认开启；false 时最后一批工具成功后直接结束本阶段。 */
  summary_enabled?: boolean;
}

export interface AgentRetryAttempt {
  attempt: number;
  at: string;
  error: string;
  output_chars: number;
}

export interface AgentRunResult {
  success: boolean;
  runtime_id: 'pi';
  status?: 'busy' | string;
  skipped?: boolean;
  message?: string;
  task_id?: string;
  title?: string;
  workspace_dir?: string;
  runtime_workspace_dir?: string;
  runtime_root?: string;
  output_file?: string;
  output_content?: string;
  assistant_text?: string;
  diff?: unknown[];
  session_id?: string;
  retry_count?: number;
  model_retry_count?: number;
  retry_attempts?: AgentRetryAttempt[];
  validation_result?: unknown;
  active_tasks?: AgentRuntimeActiveTask[];
  diagnostics?: Record<string, unknown>;
}

export type AgentMonitorEventType =
  | 'session_start'
  | 'primary_session_changed'
  | 'task_start'
  | 'task_input'
  | 'task_output'
  | 'assistant_delta'
  | 'assistant_end'
  | 'tool_start'
  | 'tool_update'
  | 'tool_end'
  | 'agent_start'
  | 'agent_end'
  | 'agent_settled'
  | 'turn_start'
  | 'turn_end'
  | 'compaction_start'
  | 'compaction_end'
  | 'auto_retry_start'
  | 'auto_retry_end'
  | 'retry'
  | 'task_end'
  | 'task_error';

export interface AgentMonitorEvent {
  sequence: number;
  at: string;
  type: AgentMonitorEventType;
  task_id: string;
  session_id?: string;
  task_key?: string;
  is_primary?: boolean;
  title?: string;
  workspace_dir?: string;
  stage_index?: number;
  workflow_stage?: string;
  prompt?: string;
  output_file?: string;
  files?: AgentRunFile[];
  delta?: string;
  text?: string;
  tool_call_id?: string;
  tool_name?: string;
  args?: unknown;
  partial_result?: unknown;
  result?: unknown;
  is_error?: boolean;
  attempt?: number;
  maximum?: number;
  delay_ms?: number;
  success?: boolean;
  final_error?: string;
  message?: string;
  output_content?: string;
  assistant_text?: string;
  retry_count?: number;
  model_retry_count?: number;
}

export interface AgentMonitorSnapshot {
  attached_at: string;
  active_tasks: AgentRuntimeActiveTask[];
  primary_session_id?: string;
}

export interface AgentSelfCheckStep {
  id: string;
  label: string;
  status: AgentSelfCheckStepStatus;
  message?: string;
  updated_at?: string;
  started_at?: string;
  completed_at?: string;
  duration_ms?: number;
}

export interface AgentDiagnosticSection {
  id: string;
  title: string;
  status: AgentSelfCheckStepStatus | 'warning';
  summary?: string;
  details?: Array<{
    label: string;
    value: string;
  }>;
  items?: Array<{
    id: string;
    label: string;
    status: AgentSelfCheckStepStatus | 'warning';
    message?: string;
    detail?: string;
  }>;
}

export interface AgentSelfCheckResult {
  report_version?: number;
  check_id?: string;
  success: boolean;
  repaired?: boolean;
  runtime_id: 'pi';
  runtime_name: string;
  status: AgentSelfCheckStatus;
  message: string;
  checked_at: string;
  duration_ms: number;
  log_dir: string;
  log_file: string;
  runtime_root: string;
  workspace_dir: string;
  output_file: string;
  output_path: string;
  output_content?: string;
  conclusion?: string;
  steps: AgentSelfCheckStep[];
  sections: AgentDiagnosticSection[];
  diagnostics?: Record<string, unknown>;
  error?: Record<string, unknown>;
  model_config?: Record<string, unknown>;
  model_check?: Record<string, unknown>;
  environment?: Record<string, unknown>;
  loopback_check?: Record<string, unknown>;
  tool_check?: Record<string, unknown>;
  agent_check?: Record<string, unknown>;
  session_snapshot?: Record<string, unknown>;
  diagnosis?: Record<string, unknown>;
  repair?: Record<string, unknown>;
  detail_text: string;
  runtime_status?: AgentRuntimeStatus;
}

export interface AgentSelfCheckReportExportResult {
  success: boolean;
  canceled?: boolean;
  path?: string;
  message: string;
}

export interface DonationPaymentConfig {
  channel: 'xorpay' | 'afdian';
  xorpay_min_order_amount: string;
}

export interface DonationCreateRequest {
  amount: string;
  nickname?: string;
  email?: string;
}

export interface DonationIntent {
  channel: 'xorpay' | 'afdian';
  payment_url?: string | null;
  instructions: string;
  order_id?: number | null;
  merchant_order_no?: string | null;
  amount?: string | null;
  min_amount?: string | null;
  status?: string | null;
  qr?: string | null;
  qr_image_url?: string | null;
  expires_in?: number | null;
}

export interface DonationOrderStatus {
  merchant_order_no: string;
  amount: string;
  channel: 'xorpay' | 'afdian';
  status: string;
  paid_at: string | null;
}

export interface DonationPromptPayload {
  reason: 'runtime' | 'word-export';
  accumulatedRuntimeMs: number;
  wordExportClicks: number;
}

export interface DeveloperLayoutFigureRequest {
  id: string;
  generation: 'aiImage' | 'svgImage' | 'htmlImage';
  prompt: string;
  caption: string;
  /** 画框比例，由版面预算给定；html 图按它定画布，其余按它居中裁切。 */
  aspectWidth: number;
  aspectHeight: number;
}

export interface DeveloperLayoutFigureResult {
  id: string;
  generation: string;
  /** 可直接写进 data-yb-asset-ref 的相对路径。 */
  assetRef: string;
  width: number;
  height: number;
  /** svg 是 SVG 源码，html 是 HTML 源码，AI 图是本地文件路径。 */
  source: string;
  elapsedMs: number;
}

/** 按需下载的功能组件的安装进度。 */
export interface DependencyProgress {
  id: string;
  phase: 'downloading' | 'extracting' | 'done' | 'error';
  percent: number;
  message?: string;
}

/** 按需下载的功能组件（如文字识别运行库和模型）的状态。 */
export interface DependencyStatus {
  id: string;
  installed: boolean;
  installedVersion: string;
  /** 线上登记的安装包；读取失败或没有适用于当前系统的安装包时为 null。 */
  available: { name: string; description: string; version: string; size: number; platform: string } | null;
  hasUpdate: boolean;
  installing: boolean;
  progress: DependencyProgress | null;
  /** 线上信息读取失败的原因。 */
  message: string;
}

export interface YibiaoBridge {
  appName: string;
  platform: string;
  getVersion: () => Promise<string>;
  getGpuHardwareAccelerationStatus: () => Promise<GpuHardwareAccelerationStatus>;
  saveGpuHardwareAccelerationPreference: (enabled: boolean) => Promise<ConfigSaveResult & { enabled: boolean; configured: boolean; restartRequired: boolean }>;
  startGpuHardwareAccelerationTrial: () => Promise<{ success: boolean }>;
  relaunchWithGpuHardwareAccelerationDisabled: () => Promise<{ success: boolean }>;
  requiredOnlineServices: {
    getStatus: () => Promise<RequiredOnlineServicesStatus>;
  };
  notice: {
    syncCurrent: (request: { projectName: string; noticeId: string | null }) => Promise<void>;
    prepareMedia: (request: NoticeMediaCacheRequest) => Promise<NoticeCachedMedia>;
    releaseMedia: (leaseId: string) => Promise<void>;
  };
  donation: {
    getConfig: () => Promise<DonationPaymentConfig>;
    createTip: (request: DonationCreateRequest) => Promise<DonationIntent>;
    getOrderStatus: (merchantOrderNo: string) => Promise<DonationOrderStatus>;
    finalizeOrderStatus: (merchantOrderNo: string) => Promise<DonationOrderStatus>;
    onPrompt: (callback: (payload: DonationPromptPayload) => void) => () => void;
    onPaid: (callback: () => void) => () => void;
  };
  getLatestVersion: () => Promise<LatestReleaseInfo>;
  getUpdateDownloadUrl: () => Promise<string>;
  openExternal: (url: string) => Promise<{ success: boolean; message?: string }>;
  checkUpdate: () => Promise<UpdateCheckResult>;
  startUpdate: () => Promise<UpdateCheckResult>;
  quitAndInstall: () => Promise<UpdateInstallResult>;
  onUpdateProgress: (callback: (event: { percent: number }) => void) => () => void;
  onUpdateDownloaded: (callback: (event: { version: string }) => void) => () => void;
  onUpdateError: (callback: (event: { message: string }) => void) => () => void;
  onPluginUpdatesAvailable: (callback: (updates: PluginUpdateInfo[]) => void) => () => void;
  database: {
    getStatus: () => Promise<WorkspaceDatabaseStatus>;
    onStatus: (callback: (status: WorkspaceDatabaseStatus) => void) => () => void;
  };
  ui: {
    setCurrentView: (view: { section: string; step?: string | null }) => Promise<{ success: boolean }>;
  };
  config: {
    load: () => Promise<ClientConfig>;
    save: (config: ClientConfigPatch) => Promise<ConfigSaveResult>;
    listModels: (config?: ClientConfig) => Promise<ModelListResult>;
    getModelInfo: (modelName: string) => Promise<ModelInfoResult>;
    openConfigFolder: () => Promise<{ success: boolean; path: string }>;
  };
  storage: {
    getUsage: () => Promise<StorageUsage>;
    clean: (groupId: StorageCleanGroupId) => Promise<StorageCleanResult>;
  };
  license: {
    getStatus: () => Promise<LicenseRuntimeStatus>;
    refresh: () => Promise<LicenseRuntimeStatus>;
    importOfflineFile: () => Promise<LicenseOfflineActivationResult>;
    activateOfflineCode: (code: string) => Promise<LicenseOfflineActivationResult>;
  };
  officialAccount: {
    redeemCode: (input: { code: string }) => Promise<{ redeemedPoint: string }>;
    getInvoiceApplication: (orderNo: string) => Promise<OfficialInvoiceApplication | null>;
    createInvoiceApplication: (input: OfficialInvoiceApplicationInput) => Promise<void>;
    getInvoiceInfo: () => Promise<OfficialInvoiceInfo>;
    saveInvoiceInfo: (input: OfficialInvoiceInfo) => Promise<void>;
    getState: () => Promise<OfficialAccountState>;
    refreshBalance: () => Promise<OfficialAccountState>;
    getRechargeOptions: () => Promise<OfficialRechargeOption[]>;
    createRechargeOrder: (input: { productId: string }) => Promise<OfficialRechargeOrder>;
    getRechargeOrders: (input: OfficialPageQuery) => Promise<OfficialPage<OfficialRechargeOrder>>;
    getTransactions: (input: OfficialPageQuery) => Promise<OfficialPage<OfficialConsumeRecord>>;
    getRechargeOrder: (orderNo: string) => Promise<OfficialRechargeOrder>;
    closeRechargeOrder: (orderNo: string) => Promise<OfficialRechargeOrder>;
    onRechargeOrderChanged: (callback: (order: OfficialRechargeOrder, created: boolean) => void) => () => void;
    onStateChanged: (callback: (state: OfficialAccountState) => void) => () => void;
    sendEmailCode: (input: { email: string; purpose: OfficialEmailPurpose }) => Promise<boolean>;
    loginWithEmail: (input: OfficialEmailCredentials) => Promise<OfficialAccountState>;
    logout: () => Promise<void>;
    bindEmail: (input: OfficialEmailCredentials) => Promise<OfficialAccountState>;
  };
  ai: {
    chat: (request: ChatCompletionRequest) => Promise<string>;
    requestJson: <TResult = unknown>(request: JsonCompletionRequest) => Promise<TResult>;
    testImageModel: (config: ClientConfig) => Promise<ImageModelTestResult>;
    testJev: (input: { baseUrl: string; modelName: string; apiKey: string }) => Promise<void>;
    onHttpError: (callback: (event: AiHttpErrorPayload) => void) => () => void;
    /** 易标官方 API 返回余额不足时触发，由主窗口统一跳转充值。 */
    onBalanceInsufficient: (callback: () => void) => () => void;
  };
  autoConfirmation: {
    getState: () => Promise<AutoConfirmationState>;
    setEnabled: (enabled: boolean) => Promise<ConfigSaveResult & AutoConfirmationState>;
    onChanged: (callback: (state: AutoConfirmationState) => void) => () => void;
  };
  agent: {
    run: (payload: AgentRunPayload) => Promise<AgentRunResult>;
    selfCheck: () => Promise<AgentSelfCheckResult>;
    exportSelfCheckReport: (payload: AgentSelfCheckResult) => Promise<AgentSelfCheckReportExportResult>;
    getStatus: () => Promise<AgentRuntimeStatus>;
    restart: (reason?: string) => Promise<AgentRuntimeStatus>;
    getPendingQuestion: () => Promise<AgentQuestion | null>;
    answerQuestion: (payload: AgentQuestionAnswerPayload) => Promise<AgentQuestionAnswerResult>;
    suppressQuestionAutoAnswer: (payload: { question_id: string }) => Promise<{ success: boolean }>;
    onStatus: (callback: (status: AgentRuntimeStatus) => void) => () => void;
    onQuestion: (callback: (question: AgentQuestion | null) => void) => () => void;
  };
  developerTokenStats: {
    openWindow: () => Promise<{ success: boolean }>;
    get: () => Promise<DeveloperTextTokenStats>;
    reset: () => Promise<DeveloperTextTokenStats>;
    onChanged: (callback: (stats: DeveloperTextTokenStats) => void) => () => void;
  };
  developerAgentMonitor: {
    openWindow: () => Promise<{ success: boolean }>;
    openWorkspace: (workspaceDir: string) => Promise<{ success: boolean; path: string }>;
    attach: () => Promise<AgentMonitorSnapshot>;
    detach: () => Promise<{ success: boolean }>;
    onEvent: (callback: (event: AgentMonitorEvent) => void) => () => void;
  };
  developerExpansionReplaceTest: {
    run: (payload: DeveloperExpansionReplaceTestPayload) => Promise<DeveloperExpansionReplaceTestResult>;
  };
  developerLayoutFigure: {
    /** 清空上一轮生成的配图，返回测试专用的资源目录名。 */
    reset: () => Promise<{ assetRoot: string }>;
    /** 按骨架给定的画框比例真实生成一张配图。 */
    render: (payload: DeveloperLayoutFigureRequest) => Promise<DeveloperLayoutFigureResult>;
    /** 用测试资源目录渲染样张，图片走真实生成的那批。 */
    renderPreview: (html: string, config: ExportFormatConfig) => Promise<{ key: string; bytes: Uint8Array; roles: string[] }>;
  };
  file: {
    selectDuplicateCheckFiles: (options?: { multiple?: boolean; filePaths?: string[]; title?: string }) => Promise<FileSelectionResult>;
    /** 暗标合规检查只接受单个 .docx。 */
    selectBlindCheckFile: (options?: { filePaths?: string[] }) => Promise<FileSelectionResult>;
    selectBlindCheckTenderFile: () => Promise<FileSelectionResult>;
    /** 把拖拽进来的 File 对象换成本地绝对路径，供各上传区拖拽导入使用 */
    getPathForFile: (file: File) => string;
  };
  knowledgeBase: {
    list: () => Promise<KnowledgeBaseIndex>;
    search: (request: KnowledgeBaseSearchRequest) => Promise<KnowledgeBaseSearchPage>;
    createFolder: (name: string) => Promise<KnowledgeFolder>;
    renameFolder: (folderId: string, name: string) => Promise<KnowledgeFolder>;
    reorderFolder: (draggedFolderId: string, targetFolderId: string, position: 'before' | 'after') => Promise<KnowledgeBaseIndexMutationResult>;
    deleteFolder: (folderId: string) => Promise<KnowledgeBaseMutationResult>;
    deleteDocument: (documentId: string) => Promise<KnowledgeBaseMutationResult>;
    moveDocument: (documentId: string, targetFolderId: string, targetDocumentId?: string | null, position?: 'before' | 'after') => Promise<KnowledgeBaseIndexMutationResult>;
    uploadDocuments: (folderId: string, filePaths?: string[]) => Promise<KnowledgeBaseUploadResult>;
    retryDocument: (documentId: string) => Promise<KnowledgeBaseRetryDocumentResult>;
    startMatching: (documentId: string, batchSize?: number) => Promise<KnowledgeBaseStartMatchingResult>;
    readMarkdown: (documentId: string) => Promise<string>;
    readItems: (documentId: string) => Promise<KnowledgeItem[]>;
    readAnalysis: (documentId: string) => Promise<KnowledgeAnalysisSnapshot>;
    onEvent: (callback: (event: KnowledgeBaseEvent) => void) => () => void;
  };
  credentialLibrary: {
    load: () => Promise<CredentialLibrarySnapshot>;
    importTestData: () => Promise<CredentialLibraryImportResult | null>;
    saveProfile: (partial: Partial<CredentialLibraryProfile>) => Promise<CredentialLibrarySnapshot>;
    addProfileImages: (fieldKey: CredentialImageFieldKey, filePaths: string[]) => Promise<CredentialLibrarySnapshot>;
    deleteImage: (imageId: string) => Promise<CredentialLibraryMutationResult>;
    saveCertificate: (payload: CredentialRecordSavePayload<CredentialCertificate>) => Promise<CredentialLibraryMutationResult>;
    deleteCertificate: (recordId: string) => Promise<CredentialLibraryMutationResult>;
    saveEmployee: (payload: CredentialRecordSavePayload<CredentialEmployee>) => Promise<CredentialLibraryMutationResult>;
    deleteEmployee: (recordId: string) => Promise<CredentialLibraryMutationResult>;
    saveProject: (payload: CredentialRecordSavePayload<CredentialProject>) => Promise<CredentialLibraryMutationResult>;
    deleteProject: (recordId: string) => Promise<CredentialLibraryMutationResult>;
    saveOtherMaterial: (payload: CredentialRecordSavePayload<CredentialOtherMaterial>) => Promise<CredentialLibraryMutationResult>;
    deleteOtherMaterial: (recordId: string) => Promise<CredentialLibraryMutationResult>;
  };
  technicalPlan: {
    activateAdjustment: () => Promise<{ success: boolean }>;
    enableDocumentAdjustment: (payload?: { exportFailureId?: string }) => Promise<TechnicalPlanState>;
    loadState: () => Promise<TechnicalPlanState>;
    loadGenerationConfig: () => Promise<TechnicalPlanGenerationConfig>;
    saveGenerationConfig: (partial: Partial<TechnicalPlanGenerationConfig>) => Promise<TechnicalPlanGenerationConfig>;
    importTenderDocument: (filePaths?: string[]) => Promise<{
      success: boolean;
      message?: string;
      markdown?: string;
      fileName?: string;
      parserLabel?: string | null;
    }>;
    removeTenderDocument: (sourceId: string) => Promise<{
      success: boolean;
      message?: string;
      markdown?: string;
    }>;
    importOriginalPlanDocument: (filePaths?: string[]) => Promise<{
      success: boolean;
      message?: string;
      markdown?: string;
    }>;
    removeOriginalPlanDocument: () => Promise<{ success: boolean; message?: string }>;
    importPricedBoqDocument: (filePaths?: string[]) => Promise<{
      success: boolean;
      message?: string;
      markdown?: string;
    }>;
    removePricedBoqDocument: () => Promise<{ success: boolean; message?: string }>;
    selectBidSection: (selectedSection: DetectedBidSection) => Promise<{ success: boolean; message?: string; markdown: string }>;
    readTenderMarkdown: () => Promise<string>;
    readContentWord: (sectionId: string) => Promise<Uint8Array | null>;
    previewContentWord: (sectionId: string) => Promise<Uint8Array | null>;
    previewBusinessChapterWord: (nodeId: string) => Promise<Uint8Array | null>;
    readTenderSourceMarkdown: (sourceId: string) => Promise<string>;
    updateStep: (step: TechnicalPlanStep) => Promise<void>;
    saveBidAnalysisConfig: (payload: { mode: BidAnalysisMode; selectedTaskIds: string[]; bidSectionMode?: BidSectionMode; bidSectionAutoEnabled?: boolean }) => Promise<void>;
    saveOutline: (payload: SaveOutlineRequest) => Promise<Partial<TechnicalPlanState>>;
    saveGlobalFacts: (globalFacts: GlobalFactGroupState[]) => Promise<Partial<TechnicalPlanState>>;
    saveContentGenerationOptions: (options: ContentGenerationOptions) => Promise<Partial<TechnicalPlanState>>;
    resetContentGeneration: () => Promise<TechnicalPlanState>;
    clear: () => Promise<{ success: boolean; message?: string }>;
    inspectBidTemplate: () => Promise<BidTemplateInspection>;
    openBidTemplate: () => Promise<{ success: boolean; message?: string }>;
    getBusinessFillReview: () => Promise<BusinessFillReview>;
    saveBusinessFillReview: (payload: BusinessFillReviewSubmission) => Promise<Partial<TechnicalPlanState>>;
  };
  feasibilityReport: {
    loadState: () => Promise<FeasibilityReportState>;
    importSourceDocuments: (filePaths?: string[]) => Promise<{ success: boolean; message?: string; sourceFiles?: FeasibilitySourceFile[] }>;
    removeSourceDocument: (sourceId: string) => Promise<{ success: boolean; message?: string; sourceFiles?: FeasibilitySourceFile[] }>;
    readSourceMarkdown: (sourceId: string) => Promise<string>;
    readCombinedSourceMarkdown: () => Promise<string>;
    updateStep: (step: FeasibilityReportStep) => Promise<void>;
    saveProjectInfo: (projectInfo: FeasibilityProjectInfo) => Promise<FeasibilityReportState>;
    saveAnalysis: (markdown: string) => Promise<FeasibilityReportState>;
    saveOutlineConfig: (payload: { outlineTemplate?: string; targetWords?: number; referenceDocumentIds?: string[] }) => Promise<FeasibilityReportState>;
    saveOutline: (payload: FeasibilitySaveOutlineRequest) => Promise<Partial<FeasibilityReportState>>;
    saveKeyParameters: (markdown: string) => Promise<FeasibilityReportState>;
    saveChapterContent: (payload: { nodeId: string; content: string }) => Promise<Partial<FeasibilityReportState>>;
    clear: () => Promise<{ success: boolean; message?: string }>;
  };
  duplicateCheck: {
    loadState: () => Promise<DuplicateCheckWorkspaceState>;
    saveFiles: (payload: Pick<DuplicateCheckWorkspaceState, 'tenderFile' | 'tenderFiles' | 'bidFiles'> & Partial<Pick<DuplicateCheckWorkspaceState, 'step' | 'activeAnalysisTab'>>) => Promise<void>;
    saveUiState: (payload: Partial<Pick<DuplicateCheckWorkspaceState, 'step' | 'activeAnalysisTab'>>) => Promise<void>;
    updateState: (partial: DuplicateCheckWorkspacePatch) => Promise<void>;
    clear: () => Promise<{ success: boolean; message?: string }>;
    exportExcel: (request: { signature: string }) => Promise<CheckResultExportResult>;
  };
  rejectionCheck: {
    loadState: () => Promise<RejectionCheckWorkspaceState>;
    importDocument: (role: RejectionDocumentRole, filePaths?: string[]) => Promise<{ success: boolean; message?: string }>;
    importTenderFromTechnicalPlan: () => Promise<{ success: boolean; message?: string }>;
    removeDocument: (role: RejectionDocumentRole, documentId?: string) => Promise<void>;
    saveUiState: (payload: Partial<Pick<RejectionCheckWorkspaceState, 'step' | 'activeDocumentTab' | 'activeResultTab' | 'activeCheckResultTab' | 'customCheckItems' | 'checkOptions'>>) => Promise<void>;
    updateState: (partial: RejectionCheckWorkspacePatch) => Promise<void>;
    exportExcel: (request: { rejectionInputSignature: string; bidSignature: string }) => Promise<CheckResultExportResult>;
    clear: () => Promise<{ success: boolean; message?: string }>;
  };
  blindCheck: {
    loadState: () => Promise<BlindCheckWorkspaceState>;
    /** 复制到工作区后作为待检文档；会取消正在运行的检查。 */
    importFile: (filePath: string) => Promise<BlindCheckWorkspaceState>;
    removeFile: () => Promise<BlindCheckWorkspaceState>;
    saveUiState: (payload: Partial<Pick<BlindCheckWorkspaceState, 'step' | 'presetTab' | 'resultTab'>>) => Promise<void>;
    listPresets: () => Promise<BlindCheckPreset[]>;
    /** 以 basePresetId 为底稿新建我的预设，并设为当前预设。 */
    createPreset: (payload: { name?: string; basePresetId: string }) => Promise<BlindCheckPreset>;
    updatePreset: (presetId: string, patch: { name?: string; profile?: BlindCheckProfile }) => Promise<BlindCheckPreset>;
    deletePreset: (presetId: string) => Promise<BlindCheckPreset[]>;
    selectPreset: (presetId: string) => Promise<BlindCheckWorkspaceState>;
    setUseCredentialWords: (enabled: boolean) => Promise<BlindCheckWorkspaceState>;
    getCredentialWords: () => Promise<BlindCheckCredentialWord[]>;
    /** 当前文档、预设和敏感词对应的检查输入签名；未选文档时为 null。 */
    getInputSignature: () => Promise<string | null>;
    saveFixRules: (rules: string[]) => Promise<BlindCheckWorkspaceState>;
    saveFixedDocument: () => Promise<CheckResultExportResult>;
    getTenderSources: () => Promise<BlindCheckTenderSources>;
    clear: () => Promise<BlindCheckWorkspaceState>;
  };
  templates: {
    list: () => Promise<ExportTemplateRecord[]>;
    get: (templateId: string) => Promise<ExportTemplateRecord | null>;
    create: (config: ExportFormatConfig) => Promise<ExportTemplateRecord>;
    update: (templateId: string, config: ExportFormatConfig) => Promise<ExportTemplateRecord>;
    delete: (templateId: string) => Promise<{ success: boolean; message: string }>;
    duplicate: (templateId: string) => Promise<ExportTemplateRecord>;
    /** 生成模板样张；key 是内容指纹，字节未变时可跳过重新加载。 */
    renderPreview: (html: string, config: ExportFormatConfig) => Promise<{ key: string; bytes: Uint8Array; roles: string[] }>;
  };
  tasks: {
    startBidSectionExtraction: (payload?: unknown) => Promise<unknown>;
    startBidAnalysis: (payload: BidAnalysisStartRequest) => Promise<BidAnalysisLaunchResult>;
    cancelPendingBidAnalysis: () => Promise<void>;
    startOutlineGeneration: (payload: unknown) => Promise<unknown>;
    startOutlineNodeClassification: () => Promise<unknown>;
    confirmBusinessFillReview: (payload: { taskId: string; values?: BusinessFillReviewValue[] | null }) => Promise<{ success: boolean }>;
    suppressBusinessFillReviewAutoConfirmation: (payload: { taskId: string }) => Promise<{ success: boolean }>;
    startBidTemplateExtraction: () => Promise<unknown>;
    startRulePageCompile: () => Promise<unknown>;
    startGlobalFactsGeneration: (payload: unknown) => Promise<unknown>;
    startContentGeneration: (payload: unknown) => Promise<unknown>;
    startBidDocumentAdjustment: (payload: { requirement: string } | { sectionIds: string[]; requirement?: string } | { resume: true }) => Promise<unknown>;
    pauseContentGeneration: () => Promise<unknown>;
    startRejectionItemsExtraction: (payload: unknown) => Promise<unknown>;
    startRejectionCheck: (payload: unknown) => Promise<unknown>;
    startDuplicateAnalysis: (payload: unknown) => Promise<unknown>;
    cancelDuplicateAnalysis: () => Promise<DuplicateCheckWorkspaceState>;
    /** aiReview：仅程序检查（false）或程序检查 + AI 复核（true）。 */
    startBlindCheck: (payload: { aiReview: boolean }) => Promise<unknown>;
    /** ai：仅程序修复（false）或程序修复 + AI 修复（true）。 */
    startBlindCheckFix: (payload: { ai: boolean }) => Promise<unknown>;
    startBlindCheckPresetExtraction: (payload: { source: 'technical-plan' | 'file'; filePath?: string }) => Promise<unknown>;
    startFeasibilityAnalysis: (payload?: unknown) => Promise<unknown>;
    startFeasibilityOutline: (payload?: unknown) => Promise<unknown>;
    startFeasibilityParameters: (payload?: unknown) => Promise<unknown>;
    startFeasibilityContent: (payload?: unknown) => Promise<unknown>;
    pauseFeasibilityContent: () => Promise<unknown>;
    startFeasibilityHumanWriting: (payload?: unknown) => Promise<unknown>;
    getActiveTasks: () => Promise<TaskEventTask[]>;
    onTaskEvent: <TState = unknown, TRejectionCheckState = unknown, TDuplicateCheckState = unknown>(callback: (event: TaskEvent<TState, TRejectionCheckState, TDuplicateCheckState>) => void) => () => void;
  };
  export: {
    exportWord: (payload: unknown) => Promise<WordExportResult>;
    /** 用户取消正文结构确认时结束该次导出请求。 */
    openFile: (filePath: string) => Promise<{ success: boolean }>;
    onWordExportProgress: (callback: (event: WordExportProgressEvent) => void) => () => void;
  };
  systemFonts: {
    list: () => Promise<string[]>;
  };
  plugins: {
    getAvailablePlugins: () => Promise<AvailablePlugin[]>;
    install: (pluginId: string) => Promise<void>;
    installOffline: () => Promise<OfflinePluginInstallResult>;
    uninstall: (pluginId: string) => Promise<void>;
    enable: (pluginId: string) => Promise<void>;
    disable: (pluginId: string) => Promise<void>;
    update: (pluginId: string) => Promise<void>;
    checkUpdates: () => Promise<PluginUpdateInfo[]>;
    updateAll: () => Promise<PluginUpdateAllResult>;
    openConfig: (pluginId: string) => Promise<void>;
    refreshMarket: () => Promise<void>;
    clearUpdateFailedState: (pluginId: string) => Promise<boolean>;
    notifyEvent: (pluginId: string, event: string, payload?: unknown) => Promise<void>;
  };
  dependencies: {
    getStatus: (dependencyId: string) => Promise<DependencyStatus>;
    install: (dependencyId: string) => Promise<DependencyStatus>;
    uninstall: (dependencyId: string) => Promise<DependencyStatus>;
    onProgress: (callback: (progress: DependencyProgress) => void) => () => void;
  };
  dualLayerPdf: {
    getState: () => Promise<DualLayerPdfState>;
    getEnvironment: () => Promise<DualLayerPdfEnvironment>;
    selectFiles: () => Promise<DualLayerPdfState>;
    addFiles: (filePaths: string[]) => Promise<DualLayerPdfState>;
    removeItem: (itemId: string) => Promise<DualLayerPdfState>;
    retryItem: (itemId: string) => Promise<DualLayerPdfState>;
    selectOutputDir: () => Promise<DualLayerPdfState>;
    resetOutputDir: () => Promise<DualLayerPdfState>;
    setOutputs: (outputs: DualLayerPdfOutputs) => Promise<DualLayerPdfState>;
    start: () => Promise<DualLayerPdfState>;
    cancel: () => Promise<DualLayerPdfState>;
    clear: () => Promise<DualLayerPdfState>;
    showInFolder: (filePath: string) => Promise<void>;
    onEvent: (callback: (state: DualLayerPdfState) => void) => () => void;
  };
}

export type OfflinePluginInstallResult =
  | { canceled: true }
  | {
      canceled: false;
      id: string;
      name: string;
      version: string;
      previousVersion: string | null;
      updated: boolean;
      enabled: boolean;
    };

export interface AvailablePlugin {
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  repository: string;
  releaseUrl: string;
  tags: string[];
  iconUrl: string;
  downloadCount: number;
  installed: boolean;
  installedVersion?: string;
  enabled: boolean;
  hasConfig: boolean;
  hasUpdate?: boolean;
  updating?: boolean;
  updateFailed?: {
    stage: string;
    message: string;
  };
}
