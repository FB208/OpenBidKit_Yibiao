import { useCallback, useEffect, useRef, useState } from 'react';
import jevDefaults from '../../../../electron/shared/jevDefaults.json';
import minimaxText from '../../../../electron/shared/minimaxText.json';
import { trackConfigUsage } from '../../../shared/analytics/analytics';
import { AppDialog, AppSwitch, DetailHelpLink, FloatingToolbar, InlineSpinner, InputWithAction, OfflineLicenseActivationDialog, useAutoAnswer, useToast } from '../../../shared/ui';
import { showUpdateReadyToast } from '../../../shared/updateToast';
import type { FloatingToolbarGroup } from '../../../shared/ui';
import type { AgentSelfCheckResult, AgentSelfCheckStepStatus, AiRequestMode, ClientConfig, ComponentsConfig, FileParserProvider, ImageModelConfig, ImageModelProfiles, ImageModelProvider, ImageModelRatio, ImageModelSize, ImageModelStatus, LicenseRuntimeStatus, TextModelConfig, TextModelProfiles, TextModelProvider, UpdateChannel } from '../../../shared/types';
import type { SettingsPageRequest, SettingsPageState, SettingsTab } from '../types';
import ChangelogDialog from '../../changelog/components/ChangelogDialog';
import { useChangelogUnread } from '../../changelog/hooks/useChangelogUnread';
import OfficialApiPanel from '../components/OfficialApiPanel';
import type { OfficialApiTab } from '../components/OfficialApiPanel';
import StorageSpaceDialog from '../components/StorageSpaceDialog';

type UpdateStatus = 'idle' | 'checking' | 'downloading' | 'downloaded' | 'error' | 'disabled';
type AgentSelfCheckUiStatus = 'untested' | 'checking' | 'normal' | 'busy' | 'error';

const settingsTabs: Array<{ id: SettingsTab; label: string }> = [
  { id: 'general', label: '通用' },
  { id: 'text-model', label: '文本模型' },
  { id: 'image-model', label: '生图模型' },
  { id: 'components', label: '组件设置' },
  { id: 'agent', label: '智能体配置' },
  { id: 'about', label: '关于' },
];

const agentSelfCheckStatusMeta: Record<AgentSelfCheckUiStatus, { label: string; description: string }> = {
  untested: { label: '未检测', description: '点击自检后，会验证 Pi Agent 的环境、工具、文本模型和输出链路。' },
  checking: { label: '检测中', description: '正在检查 Pi Agent 运行环境、工具链与极简任务。' },
  normal: { label: '正常', description: 'Pi Agent 和关键集成能力已通过自检。' },
  busy: { label: '忙碌', description: 'Pi Agent 正在处理其他任务，本次自检已跳过。' },
  error: { label: '异常', description: 'Pi Agent 链路自检失败，请查看下方错误详情。' },
};

const agentDiagnosticStatusMeta: Record<AgentSelfCheckStepStatus, { label: string; description: string }> = {
  pending: { label: '待检查', description: '尚未执行检查。' },
  running: { label: '检查中', description: '正在执行检查。' },
  success: { label: '正常', description: '检查已通过。' },
  warning: { label: '警告', description: '检查完成，但存在需要留意的信息。' },
  error: { label: '异常', description: '检查未通过。' },
  skipped: { label: '已跳过', description: '因前置条件不足或无需执行而跳过。' },
};

const updateChannelOptions: Array<{ value: UpdateChannel; label: string; description: string }> = [
  { value: 'github', label: 'GitHub', description: '使用 GitHub Release 检查和下载更新' },
  { value: 'cloudflare', label: 'Cloudflare', description: '使用 Cloudflare R2 镜像检查和下载更新' },
  { value: 'atomgit', label: 'AtomGit', description: '使用 AtomGit Release 检查和下载更新' },
];

function normalizeUpdateChannel(value?: string): UpdateChannel {
  if (value === 'github' || value === 'cloudflare' || value === 'atomgit') {
    return value;
  }
  return 'atomgit';
}

function getLicenseSourceLabel(status: LicenseRuntimeStatus | null) {
  if (!status) return '读取中';
  return status.sourceTrusted ? '官方发行版' : '不可信的客户端来源';
}

const textModelProviders: Array<{ value: TextModelProvider; label: string }> = [
  { value: 'official', label: '易标官方API' },
  { value: 'jinlong', label: '金龙中转站【推荐】' },
  { value: 'volcengine', label: '火山方舟' },
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'minimax-cn', label: 'MiniMax（中国区）' },
  { value: 'minimax', label: 'MiniMax（国际区）' },
  { value: 'agnes', label: 'Agnes AI' },
  { value: 'custom', label: '自定义' },
];

const aiRequestModeOptions: Array<{ value: AiRequestMode; label: string }> = [
  { value: 'normal', label: '普通请求' },
  { value: 'stream', label: '流式请求' },
];

const DEFAULT_TEXT_CONTEXT_LENGTH_LIMIT = 400000;
const DEFAULT_TEXT_OUTPUT_TOKEN_LIMIT = 128000;
const DEFAULT_TEXT_CONCURRENCY_LIMIT = 10;
const DEFAULT_TEXT_TEMPERATURE = 0.7;

const minimaxProfile: Omit<TextModelConfig, 'base_url'> = {
  ...minimaxText.modelDefaults,
  api_key: '',
  reasoning_effort: '',
  concurrency_limit: DEFAULT_TEXT_CONCURRENCY_LIMIT,
  temperature_enabled: false,
  temperature: DEFAULT_TEXT_TEMPERATURE,
  request_mode: 'stream',
};

const textProviderDefaults: Record<TextModelProvider, TextModelConfig> = {
  official: { api_key: '', base_url: '', model_name: 'TEXT_GENERATION', multimodal_enabled: true, reasoning_effort: '', context_length_limit: 258000, output_token_limit: 128000, concurrency_limit: 50, temperature_enabled: false, temperature: DEFAULT_TEXT_TEMPERATURE, request_mode: 'stream' },
  jinlong: { api_key: '', base_url: 'https://jlaudeapi.com/v1', model_name: 'gpt-3.5-turbo', multimodal_enabled: false, reasoning_effort: '', context_length_limit: DEFAULT_TEXT_CONTEXT_LENGTH_LIMIT, output_token_limit: DEFAULT_TEXT_OUTPUT_TOKEN_LIMIT, concurrency_limit: DEFAULT_TEXT_CONCURRENCY_LIMIT, temperature_enabled: false, temperature: DEFAULT_TEXT_TEMPERATURE, request_mode: 'stream' },
  volcengine: { api_key: '', base_url: 'https://ark.cn-beijing.volces.com/api/v3', model_name: '', multimodal_enabled: false, reasoning_effort: '', context_length_limit: DEFAULT_TEXT_CONTEXT_LENGTH_LIMIT, output_token_limit: DEFAULT_TEXT_OUTPUT_TOKEN_LIMIT, concurrency_limit: DEFAULT_TEXT_CONCURRENCY_LIMIT, temperature_enabled: false, temperature: DEFAULT_TEXT_TEMPERATURE, request_mode: 'stream' },
  deepseek: { api_key: '', base_url: 'https://api.deepseek.com', model_name: '', multimodal_enabled: false, reasoning_effort: '', context_length_limit: DEFAULT_TEXT_CONTEXT_LENGTH_LIMIT, output_token_limit: DEFAULT_TEXT_OUTPUT_TOKEN_LIMIT, concurrency_limit: DEFAULT_TEXT_CONCURRENCY_LIMIT, temperature_enabled: false, temperature: DEFAULT_TEXT_TEMPERATURE, request_mode: 'stream' },
  'minimax-cn': { ...minimaxProfile, base_url: minimaxText.baseUrls['minimax-cn'] },
  minimax: { ...minimaxProfile, base_url: minimaxText.baseUrls.minimax },
  agnes: { api_key: '', base_url: 'https://apihub.agnes-ai.com/v1', model_name: '', multimodal_enabled: false, reasoning_effort: '', context_length_limit: DEFAULT_TEXT_CONTEXT_LENGTH_LIMIT, output_token_limit: DEFAULT_TEXT_OUTPUT_TOKEN_LIMIT, concurrency_limit: DEFAULT_TEXT_CONCURRENCY_LIMIT, temperature_enabled: false, temperature: DEFAULT_TEXT_TEMPERATURE, request_mode: 'stream' },
  custom: { api_key: '', base_url: '', model_name: '', multimodal_enabled: false, reasoning_effort: '', context_length_limit: DEFAULT_TEXT_CONTEXT_LENGTH_LIMIT, output_token_limit: DEFAULT_TEXT_OUTPUT_TOKEN_LIMIT, concurrency_limit: DEFAULT_TEXT_CONCURRENCY_LIMIT, temperature_enabled: false, temperature: DEFAULT_TEXT_TEMPERATURE, request_mode: 'stream' },
};

// 设置页不编辑官方 Key；保存时省略它，由主进程合并磁盘中的最新值。
async function persistSettingsConfig(config: ClientConfig) {
  const { api_key, ...fields } = config;
  const { api_key: officialApiKey, ...official } = config.text_model_profiles.official;
  return window.yibiao.config.save({
    ...fields,
    ...(config.text_model_provider === 'official' ? {} : { api_key }),
    text_model_profiles: { ...config.text_model_profiles, official },
  });
}

const textProviderApiKeyUrls: Partial<Record<TextModelProvider, string>> = {
  jinlong: 'https://s.markup.com.cn/jl',
  volcengine: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
  deepseek: 'https://platform.deepseek.com/api_keys',
  'minimax-cn': 'https://platform.minimax.cn/user-center/basic-information/interface-key',
  minimax: 'https://platform.minimax.io/user-center/basic-information/interface-key',
  agnes: 'https://platform.agnes-ai.com/settings/apiKeys',
};

function createDefaultTextModelProfiles(): TextModelProfiles {
  return textModelProviders.reduce((profiles, provider) => ({
    ...profiles,
    [provider.value]: { ...textProviderDefaults[provider.value] },
  }), {} as TextModelProfiles);
}

function normalizeAiRequestMode(value?: AiRequestMode): AiRequestMode {
  return value === 'normal' ? 'normal' : 'stream';
}

// 以下归一化的 fallback 传入当前服务商默认值，清空某个服务商的字段不会套用其他服务商的默认值。
function normalizeTextContextLengthLimit(value?: number | string, fallback = DEFAULT_TEXT_CONTEXT_LENGTH_LIMIT): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

// 归一化输出 token 上限，未设置时使用默认值。
function normalizeTextOutputTokenLimit(value?: number | string, fallback = DEFAULT_TEXT_OUTPUT_TOKEN_LIMIT): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function normalizeTextConcurrencyLimit(value?: number | string, fallback = DEFAULT_TEXT_CONCURRENCY_LIMIT): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
}

// 归一化文本模型温度。
function normalizeTextTemperature(value?: number | string, fallback = DEFAULT_TEXT_TEMPERATURE): number {
  if (value === '' || value === undefined) return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 2 ? number : fallback;
}

function parseTextContextLengthInput(value: string): number | '' {
  if (value === '') return '';
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(1, Math.floor(number)) : '';
}

// 解析输出上限，允许清空或输入正整数。
function parseTextOutputTokenLimitInput(value: string): number | '' {
  if (value === '') return '';
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(1, Math.floor(number)) : '';
}

function parseTextConcurrencyLimitInput(value: string): number | '' {
  if (value === '') return '';
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(1, Math.round(number)) : '';
}

// 解析温度滑动条输入。
function parseTextTemperatureInput(value: string): number {
  return normalizeTextTemperature(value);
}

function normalizeTextModelProfile(provider: TextModelProvider, profile?: Partial<TextModelConfig>): TextModelConfig {
  const defaults = textProviderDefaults[provider];
  const baseUrl = provider === 'custom' ? profile?.base_url ?? defaults.base_url : defaults.base_url;
  return {
    api_key: profile?.api_key ?? defaults.api_key,
    base_url: baseUrl,
    model_name: profile?.model_name ?? defaults.model_name,
    multimodal_enabled: profile?.multimodal_enabled ?? defaults.multimodal_enabled,
    reasoning_effort: profile?.reasoning_effort?.trim() ?? defaults.reasoning_effort,
    context_length_limit: normalizeTextContextLengthLimit(profile?.context_length_limit, defaults.context_length_limit),
    output_token_limit: normalizeTextOutputTokenLimit(profile?.output_token_limit, defaults.output_token_limit),
    concurrency_limit: normalizeTextConcurrencyLimit(profile?.concurrency_limit, defaults.concurrency_limit),
    temperature_enabled: profile?.temperature_enabled ?? defaults.temperature_enabled,
    temperature: normalizeTextTemperature(profile?.temperature, defaults.temperature),
    request_mode: normalizeAiRequestMode(profile?.request_mode ?? defaults.request_mode),
  };
}

function normalizeTextModelProfiles(
  profiles?: Partial<Record<TextModelProvider, TextModelConfig>>,
): TextModelProfiles {
  return textModelProviders.reduce((normalizedProfiles, provider) => ({
    ...normalizedProfiles,
    [provider.value]: normalizeTextModelProfile(provider.value, profiles?.[provider.value]),
  }), {} as TextModelProfiles);
}

function textProfileFromState(textModel: SettingsPageState['textModel']): TextModelConfig {
  const defaults = textProviderDefaults[textModel.provider];
  return {
    api_key: textModel.api_key,
    base_url: textModel.provider === 'custom' ? textModel.base_url : defaults.base_url,
    model_name: textModel.model_name,
    multimodal_enabled: textModel.multimodal_enabled,
    reasoning_effort: textModel.reasoning_effort.trim(),
    context_length_limit: normalizeTextContextLengthLimit(textModel.context_length_limit, defaults.context_length_limit),
    output_token_limit: normalizeTextOutputTokenLimit(textModel.output_token_limit, defaults.output_token_limit),
    concurrency_limit: normalizeTextConcurrencyLimit(textModel.concurrency_limit, defaults.concurrency_limit),
    temperature_enabled: textModel.temperature_enabled,
    temperature: normalizeTextTemperature(textModel.temperature, defaults.temperature),
    request_mode: textModel.request_mode,
  };
}

const imageProviders: Array<{ value: ImageModelProvider; label: string }> = [
  { value: 'official', label: '易标官方API' },
  { value: 'jinlong', label: '金龙中转站【推荐】' },
  { value: 'volcengine', label: '火山方舟' },
  { value: 'google-ai-studio', label: 'Google AI Studio' },
  { value: 'agnes', label: 'Agnes AI' },
  { value: 'custom', label: '自定义 OpenAI-like' },
  { value: 'comfyui', label: 'ComfyUI（本地/局域网）' },
];

const DEFAULT_IMAGE_CONCURRENCY_LIMIT = 2;

const openAICompatibleImageSizeOptions: Array<{ value: ImageModelSize; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: '1024x1024', label: '1024×1024（1K 方图）' },
  { value: '1536x1024', label: '1536×1024（1K 横图）' },
  { value: '1024x1536', label: '1024×1536（1K 竖图）' },
  { value: '2048x2048', label: '2048×2048（2K 方图）' },
  { value: '2048x1152', label: '2048×1152（2K 横图）' },
  { value: '3840x2160', label: '3840×2160（4K 横图）' },
  { value: '2160x3840', label: '2160×3840（4K 竖图）' },
];

const googleImageSizeOptions: Array<{ value: ImageModelSize; label: string }> = [
  { value: '512', label: '512' },
  { value: '1K', label: '1K' },
  { value: '2K', label: '2K' },
  { value: '4K', label: '4K' },
];

const agnesImage20SizeOptions: Array<{ value: ImageModelSize; label: string }> = [
  { value: '1024x1024', label: '1024×1024（方图）' },
  { value: '1024x768', label: '1024×768（横图）' },
  { value: '768x1024', label: '768×1024（竖图）' },
];

const agnesImage21SizeOptions: Array<{ value: ImageModelSize; label: string }> = [
  { value: '1K', label: '1K' },
  { value: '2K', label: '2K' },
  { value: '3K', label: '3K' },
  { value: '4K', label: '4K' },
];

const agnesImageRatioOptions: Array<{ value: ImageModelRatio; label: string }> = [
  { value: '1:1', label: '1:1（方图）' },
  { value: '3:4', label: '3:4（竖图）' },
  { value: '4:3', label: '4:3（横图）' },
  { value: '16:9', label: '16:9（宽屏）' },
  { value: '9:16', label: '9:16（竖屏）' },
  { value: '2:3', label: '2:3（竖图）' },
  { value: '3:2', label: '3:2（横图）' },
  { value: '21:9', label: '21:9（超宽屏）' },
];

function getImageSizeOptions(provider: ImageModelProvider, modelName = '') {
  if (provider === 'google-ai-studio') return googleImageSizeOptions;
  if (provider === 'comfyui') return openAICompatibleImageSizeOptions.filter((option) => option.value !== 'auto');
  if (provider === 'agnes' && modelName === 'agnes-image-2.1-flash') return agnesImage21SizeOptions;
  if (provider === 'agnes') return agnesImage20SizeOptions;
  return openAICompatibleImageSizeOptions;
}

function normalizeImageSize(provider: ImageModelProvider, value?: string): ImageModelSize {
  const options = provider === 'google-ai-studio'
    ? googleImageSizeOptions
    : provider === 'agnes'
      ? [...openAICompatibleImageSizeOptions, ...agnesImage20SizeOptions, ...agnesImage21SizeOptions]
      : openAICompatibleImageSizeOptions;
  const candidate = String(value || '').trim() as ImageModelSize;
  return options.some((option) => option.value === candidate)
    ? candidate
    : provider === 'google-ai-studio' ? '1K' : '1024x1024';
}

const imageProviderDefaults: ImageModelProfiles = {
  official: {
    provider: 'official',
    base_url: textProviderDefaults.official.base_url,
    api_key: '',
    model_name: 'IMAGE_GENERATION',
    image_size: '1024x1024',
    request_mode: 'stream',
    concurrency_limit: 50,
    status: 'untested',
    tested_at: '',
    last_error: '',
  },
  jinlong: {
    provider: 'jinlong',
    base_url: 'https://img-api.jlaudeapi.com/v1',
    api_key: '',
    model_name: 'gpt-image-2',
    image_size: '1024x1024',
    request_mode: 'normal',
    concurrency_limit: DEFAULT_IMAGE_CONCURRENCY_LIMIT,
    status: 'untested',
    tested_at: '',
    last_error: '',
  },
  volcengine: {
    provider: 'volcengine',
    base_url: 'https://ark.cn-beijing.volces.com/api/v3',
    api_key: '',
    model_name: '',
    image_size: '1024x1024',
    image_watermark: false,
    request_mode: 'stream',
    concurrency_limit: DEFAULT_IMAGE_CONCURRENCY_LIMIT,
    status: 'untested',
    tested_at: '',
    last_error: '',
  },
  'google-ai-studio': {
    provider: 'google-ai-studio',
    base_url: 'https://generativelanguage.googleapis.com/v1beta',
    api_key: '',
    model_name: 'gemini-3.1-flash-image-preview',
    image_size: '1K',
    request_mode: 'stream',
    concurrency_limit: DEFAULT_IMAGE_CONCURRENCY_LIMIT,
    status: 'untested',
    tested_at: '',
    last_error: '',
  },
  agnes: {
    provider: 'agnes',
    base_url: 'https://apihub.agnes-ai.com/v1',
    api_key: '',
    model_name: '',
    image_size: '1024x1024',
    image_ratio: '1:1',
    request_mode: 'normal',
    concurrency_limit: DEFAULT_IMAGE_CONCURRENCY_LIMIT,
    status: 'untested',
    tested_at: '',
    last_error: '',
  },
  custom: {
    provider: 'custom',
    base_url: '',
    api_key: '',
    model_name: '',
    image_size: '1024x1024',
    request_mode: 'stream',
    concurrency_limit: DEFAULT_IMAGE_CONCURRENCY_LIMIT,
    status: 'untested',
    tested_at: '',
    last_error: '',
  },
  comfyui: {
    provider: 'comfyui',
    base_url: 'http://127.0.0.1:8188',
    api_key: '',
    model_name: 'z-image-turbo',
    image_size: '1024x1024',
    request_mode: 'normal',
    concurrency_limit: 1,
    comfyui_workflow: '',
    status: 'untested',
    tested_at: '',
    last_error: '',
  },
};

const imageProviderApiKeyUrls: Record<ImageModelProvider, string> = {
  official: '',
  jinlong: 'https://s.markup.com.cn/jl',
  volcengine: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey',
  'google-ai-studio': 'https://aistudio.google.com/api-keys',
  agnes: 'https://platform.agnes-ai.com/settings/apiKeys',
  custom: '',
  comfyui: '',
};

const imageProviderLabels: Record<ImageModelProvider, string> = {
  official: '易标官方API',
  jinlong: '金龙中转站',
  volcengine: '火山方舟',
  'google-ai-studio': 'Google AI Studio',
  agnes: 'Agnes AI',
  custom: '自定义生图服务',
  comfyui: 'ComfyUI',
};

function getImageBaseUrlDescription(provider: ImageModelProvider) {
  if (provider === 'jinlong') return '金龙中转站 OpenAI 兼容接口地址';
  if (provider === 'volcengine') return '火山方舟 OpenAI 兼容接口地址';
  if (provider === 'agnes') return 'Agnes AI OpenAI 兼容接口地址';
  if (provider === 'custom') return '填写兼容 OpenAI /images/generations 的接口地址';
  if (provider === 'comfyui') return 'ComfyUI 服务地址，例如 http://127.0.0.1:8188 或局域网地址';
  return 'Google Gemini API REST 地址';
}

function getImageApiKeyDescription(provider: ImageModelProvider) {
  if (provider === 'jinlong') return '用于调用金龙中转站图片生成 API';
  if (provider === 'volcengine') return '用于调用火山方舟图片生成 API';
  if (provider === 'agnes') return '用于调用 Agnes AI 图片生成 API';
  if (provider === 'custom') return '用于调用自定义 OpenAI-like 生图接口';
  if (provider === 'comfyui') return 'ComfyUI 本地服务无需 API Key';
  return '用于调用 Google AI Studio Gemini API';
}

function getImageModelDescription(provider: ImageModelProvider) {
  if (provider === 'jinlong') return '填写金龙中转站已开通的生图模型名称';
  if (provider === 'volcengine') return '填写火山方舟控制台中已开通的模型或推理接入点 ID';
  if (provider === 'agnes') return '填写 Agnes AI 已开通的生图模型名称';
  if (provider === 'custom') return '填写自定义接口支持的生图模型名称';
  if (provider === 'comfyui') return '可选：粘贴 ComfyUI「Save (API Format)」导出的工作流 JSON；留空则自动复用服务器上最近成功运行的文生图工作流';
  return '选择或填写支持图片生成的 Gemini 模型';
}

function getImageModelPlaceholder(provider: ImageModelProvider) {
  if (provider === 'jinlong') return '请输入已开通的生图模型名称';
  if (provider === 'volcengine') return '请输入已开通的模型或推理接入点 ID';
  if (provider === 'agnes') return '请输入 Agnes AI 生图模型名称';
  if (provider === 'custom') return '请输入 OpenAI-like 生图模型名称';
  if (provider === 'comfyui') return '粘贴工作流 JSON（可选，留空自动探测）';
  return 'gemini-3.1-flash-image-preview';
}

function createDefaultImageModelProfiles(): ImageModelProfiles {
  return imageProviders.reduce((profiles, provider) => ({
    ...profiles,
    [provider.value]: { ...imageProviderDefaults[provider.value] },
  }), {} as ImageModelProfiles);
}

// 固定官方生图运行参数，并保留档案中的测试结果。
function normalizeImageModelProfile(provider: ImageModelProvider, profile?: Partial<ImageModelConfig>): ImageModelConfig {
  const defaults = imageProviderDefaults[provider];
  if (provider === 'official') {
    return {
      ...defaults,
      status: profile?.status ?? defaults.status,
      tested_at: profile?.tested_at ?? defaults.tested_at,
      last_error: profile?.last_error ?? defaults.last_error,
    };
  }
  const useProviderDefaultImageModel = provider === 'jinlong' && !String(profile?.model_name ?? '').trim();
  return {
    provider,
    base_url: provider === 'custom' || provider === 'comfyui' ? profile?.base_url ?? defaults.base_url : defaults.base_url,
    api_key: profile?.api_key ?? defaults.api_key,
    model_name: useProviderDefaultImageModel ? defaults.model_name : profile?.model_name ?? defaults.model_name,
    image_size: normalizeImageSize(provider, useProviderDefaultImageModel ? defaults.image_size : profile?.image_size ?? defaults.image_size),
    ...(provider === 'agnes' ? { image_ratio: profile?.image_ratio ?? defaults.image_ratio ?? '1:1' } : {}),
    ...(provider === 'volcengine' ? { image_watermark: profile?.image_watermark ?? defaults.image_watermark } : {}),
    request_mode: normalizeAiRequestMode(useProviderDefaultImageModel ? defaults.request_mode : profile?.request_mode ?? defaults.request_mode),
    concurrency_limit: normalizeImageConcurrencyLimit(profile?.concurrency_limit ?? defaults.concurrency_limit),
    comfyui_workflow: profile?.comfyui_workflow ?? defaults.comfyui_workflow ?? '',
    status: useProviderDefaultImageModel ? defaults.status : profile?.status ?? defaults.status,
    tested_at: useProviderDefaultImageModel ? defaults.tested_at : profile?.tested_at ?? defaults.tested_at,
    last_error: useProviderDefaultImageModel ? defaults.last_error : profile?.last_error ?? defaults.last_error,
  };
}

function normalizeImageConcurrencyLimit(value?: number | string): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : DEFAULT_IMAGE_CONCURRENCY_LIMIT;
}

function parseImageConcurrencyLimitInput(value: string): number | '' {
  if (value === '') return '';
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(1, Math.round(number)) : '';
}

const DEFAULT_COMPONENT_CONCURRENCY_LIMIT = 5;
const MIN_COMPONENT_CONCURRENCY_LIMIT = 1;
const MAX_COMPONENT_CONCURRENCY_LIMIT = 20;

// 归一化组件转换并发量。
function normalizeComponentConcurrencyLimit(value?: number | string): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_COMPONENT_CONCURRENCY_LIMIT;
  return Math.min(MAX_COMPONENT_CONCURRENCY_LIMIT, Math.max(MIN_COMPONENT_CONCURRENCY_LIMIT, Math.round(number)));
}

// 解析组件并发输入。
function parseComponentConcurrencyLimitInput(value: string): number | '' {
  if (value === '') return '';
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  return Math.min(MAX_COMPONENT_CONCURRENCY_LIMIT, Math.max(MIN_COMPONENT_CONCURRENCY_LIMIT, Math.round(number)));
}

// 归一化组件设置状态。
function normalizeComponentsState(components?: Partial<ComponentsConfig>): SettingsPageState['components'] {
  return {
    file_parser: {
      provider: components?.file_parser?.provider || 'local',
      mineru_token: components?.file_parser?.mineru_token || '',
    },
    mermaid_concurrency_limit: normalizeComponentConcurrencyLimit(components?.mermaid_concurrency_limit),
    html_concurrency_limit: normalizeComponentConcurrencyLimit(components?.html_concurrency_limit),
    jev_base_url: components?.jev_base_url ?? '',
    jev_model_name: components?.jev_model_name ?? jevDefaults.modelName,
    jev_api_key: components?.jev_api_key ?? '',
  };
}

// 从设置状态生成可保存的组件配置。
function componentsFromState(components: SettingsPageState['components']): ComponentsConfig {
  return {
    file_parser: {
      provider: components.file_parser.provider,
      mineru_token: components.file_parser.mineru_token || '',
    },
    mermaid_concurrency_limit: normalizeComponentConcurrencyLimit(components.mermaid_concurrency_limit),
    html_concurrency_limit: normalizeComponentConcurrencyLimit(components.html_concurrency_limit),
    jev_base_url: components.jev_base_url.trim(),
    jev_model_name: components.jev_model_name.trim(),
    jev_api_key: components.jev_api_key.trim(),
  };
}

function normalizeImageModelProfiles(profiles?: Partial<ImageModelProfiles>): ImageModelProfiles {
  return imageProviders.reduce((nextProfiles, provider) => ({
    ...nextProfiles,
    [provider.value]: normalizeImageModelProfile(provider.value, profiles?.[provider.value]),
  }), {} as ImageModelProfiles);
}

// 从设置草稿生成待保存档案，官方服务使用固定配置。
function imageProfileFromState(imageModel: SettingsPageState['imageModel']): ImageModelConfig {
  if (imageModel.provider === 'official') {
    return normalizeImageModelProfile('official', {
      status: imageModel.status,
      tested_at: imageModel.tested_at,
      last_error: imageModel.last_error,
    });
  }
  return {
    provider: imageModel.provider,
    base_url: imageModel.provider === 'custom' || imageModel.provider === 'comfyui' ? imageModel.base_url || '' : imageProviderDefaults[imageModel.provider].base_url,
    api_key: imageModel.api_key,
    model_name: imageModel.model_name,
    image_size: normalizeImageSize(imageModel.provider, imageModel.image_size),
    ...(imageModel.provider === 'agnes' ? { image_ratio: imageModel.image_ratio || '1:1' } : {}),
    ...(imageModel.provider === 'volcengine' ? { image_watermark: imageModel.image_watermark === true } : {}),
    request_mode: imageModel.request_mode,
    concurrency_limit: normalizeImageConcurrencyLimit(imageModel.concurrency_limit),
    comfyui_workflow: imageModel.comfyui_workflow || '',
    status: imageModel.status || 'untested',
    tested_at: imageModel.tested_at || '',
    last_error: imageModel.last_error || '',
  };
}

const imageStatusMeta: Record<ImageModelStatus, { label: string; description: string }> = {
  untested: {
    label: '未测试',
    description: '请点击测试确认当前生图模型可用，正文生成时只有可用状态才会自动配图。',
  },
  available: {
    label: '可用',
    description: '当前生图模型已通过测试，正文生成时会按内容需要自动配图。',
  },
  unavailable: {
    label: '不可用',
    description: '当前生图模型测试失败，正文生成会跳过配图。',
  },
};

function resetImageModelStatus(imageModel: SettingsPageState['imageModel']): SettingsPageState['imageModel'] {
  return {
    ...imageModel,
    status: 'untested',
    tested_at: '',
    last_error: '',
  };
}

function formatImageTestTime(value?: string) {
  if (!value) {
    return '';
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }

  return date.toLocaleString('zh-CN', { hour12: false });
}

const fileParserProviders: Array<{ value: FileParserProvider; label: string }> = [
  { value: 'local', label: '本地解析' },
  { value: 'mineru-accurate-api', label: 'MinerU-精准解析 API' },
  { value: 'mineru-agent-api', label: 'MinerU-Agent 轻量解析 API' },
];

const parserOptions = [
  {
    title: '本地解析',
    badge: '推荐默认',
    tone: 'primary',
    summary: '覆盖大多数 Word、Excel 和带文字层 PDF，速度快、无调用限制。',
    items: [
      ['Token', '无需'],
      ['解析速度', '快'],
      ['支持格式', 'pdf、docx、doc、wps、md、xls、xlsx'],
      ['大小/页数', '无限制'],
      ['解析质量', '高'],
      ['扫描件', '不支持'],
    ],
  },
  {
    title: 'MinerU 精准解析 API',
    badge: '扫描件兜底',
    tone: 'accent',
    summary: '解析质量高，适合本地解析失败或扫描件质量要求高的文档。',
    items: [
      ['Token', '需要'],
      ['解析速度', '慢'],
      ['支持格式', 'pdf、doc、docx、ppt、pptx、图片、html；xls/xlsx 自动本地解析'],
      ['大小/页数', '≤ 200MB / ≤ 200 页'],
      ['解析质量', '高'],
      ['扫描件', '支持'],
    ],
  },
  {
    title: 'MinerU-Agent 轻量解析 API',
    badge: '轻量备用',
    tone: 'muted',
    summary: '无需 Token 但存在 IP 限频，适合轻量文档的备用解析。',
    items: [
      ['Token', '无需（IP 限频）'],
      ['解析速度', '中等'],
      ['支持格式', 'pdf、doc、docx、ppt、pptx、图片；xls/xlsx 自动本地解析'],
      ['大小/页数', '≤ 10MB / ≤ 20 页'],
      ['解析质量', '中'],
      ['扫描件', '质量差'],
    ],
  },
];

const initialState: SettingsPageState = {
  textModel: {
    provider: 'official',
    ...textProviderDefaults.official,
  },
  textModelProfiles: createDefaultTextModelProfiles(),
  officialApiModelType: 'cost-effective',
  imageModel: {
    ...imageProviderDefaults.jinlong,
  },
  imageModelProfiles: createDefaultImageModelProfiles(),
  components: normalizeComponentsState(),
  general: {
    developer_mode: false,
    developer_token_stats_auto_open: false,
    developer_agent_monitor_auto_open: false,
    update_channel: 'atomgit',
    gpu_hardware_acceleration_enabled: true,
    gpu_hardware_acceleration_configured: true,
  },
};

interface SettingsPageProps {
  onDeveloperModeChange?: (developerMode: boolean) => void;
  request?: SettingsPageRequest | null;
  onRequestHandled?: () => void;
  registerLeaveGuard?: (guard: ((nextSection?: string) => Promise<boolean>) | null) => void;
}

// 管理设置草稿、模型配置和文本与生图共用的官方账户面板。
function SettingsPage({ onDeveloperModeChange, request, onRequestHandled, registerLeaveGuard }: SettingsPageProps) {
  const [state, setState] = useState<SettingsPageState>(initialState);
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => request?.tab ?? 'general');
  const textProviderRef = useRef<HTMLSelectElement>(null);
  const [savedConfig, setSavedConfig] = useState<ClientConfig | null>(null);
  const [officialApiTab, setOfficialApiTab] = useState<OfficialApiTab>('statement');
  const [textModels, setTextModels] = useState<string[]>([]);
  const [reasoningEfforts, setReasoningEfforts] = useState<string[]>([]);
  const [imageModels, setImageModels] = useState<string[]>([]);
  const [loadingModels, setLoadingModels] = useState<'text' | 'image' | null>(null);
  const [loadingModelInfo, setLoadingModelInfo] = useState(false);
  const [testingTextModel, setTestingTextModel] = useState(false);
  const [testingImageModel, setTestingImageModel] = useState(false);
  const [testingJev, setTestingJev] = useState(false);
  const textModelBusy = loadingModels === 'text' || loadingModelInfo || testingTextModel;
  const [imageTestPreview, setImageTestPreview] = useState<{ src: string; title: string } | null>(null);
  const [appVersion, setAppVersion] = useState('');
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>('idle');
  const [updatePercent, setUpdatePercent] = useState(0);
  const [updateVersion, setUpdateVersion] = useState('');
  const [updateError, setUpdateError] = useState('');
  const [licenseStatus, setLicenseStatus] = useState<LicenseRuntimeStatus | null>(null);
  const [offlineLicenseDialogOpen, setOfflineLicenseDialogOpen] = useState(false);
  const [storageDialogOpen, setStorageDialogOpen] = useState(false);
  const [agentSelfCheckStatus, setAgentSelfCheckStatus] = useState<AgentSelfCheckUiStatus>('untested');
  const [agentSelfCheckResult, setAgentSelfCheckResult] = useState<AgentSelfCheckResult | null>(null);
  const [exportingAgentSelfCheckReport, setExportingAgentSelfCheckReport] = useState(false);
  const [agentAutoAnswerDraft, setAgentAutoAnswerDraft] = useState(false);
  const [contextLengthDialogOpen, setContextLengthDialogOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const { hasUnread: changelogUnread, markSeen: markChangelogSeen } = useChangelogUnread();
  const contextLengthLeaveResolverRef = useRef<((allowed: boolean) => void) | null>(null);
  const { showToast } = useToast();
  const { enabled: agentAutoAnswerEnabled } = useAutoAnswer();

  // 上下文长度为空时等待用户确认建议，不要求填写或修改配置。
  const confirmContextLengthLeave = useCallback(async () => {
    if (activeTab !== 'text-model' || state.textModel.context_length_limit !== '') return true;
    setContextLengthDialogOpen(true);
    return new Promise<boolean>((resolve) => {
      contextLengthLeaveResolverRef.current = resolve;
    });
  }, [activeTab, state.textModel.context_length_limit]);

  // 按用户选择继续离开，或取消跳转并留在文本模型设置页。
  const resolveContextLengthReminder = (allowed: boolean) => {
    const resolve = contextLengthLeaveResolverRef.current;
    contextLengthLeaveResolverRef.current = null;
    setContextLengthDialogOpen(false);
    resolve?.(allowed);
  };

  // 切换分类先等待离页确认，重复点击当前分类不提示。
  const changeSettingsTab = useCallback(async (tab: SettingsTab) => {
    if (tab === activeTab) return;
    if (await confirmContextLengthLeave()) setActiveTab(tab);
  }, [activeTab, confirmContextLengthLeave]);

  // 侧栏页面切换与设置分类切换共用同一确认弹窗。
  useEffect(() => {
    registerLeaveGuard?.(confirmContextLengthLeave);
    return () => registerLeaveGuard?.(null);
  }, [registerLeaveGuard, confirmContextLengthLeave]);

  useEffect(() => {
    void loadTextConfig();
    void window.yibiao?.getVersion().then(setAppVersion);
    void window.yibiao?.license?.getStatus().then(setLicenseStatus).catch(() => setLicenseStatus(null));

    const unsubs: Array<() => void> = [];
    unsubs.push(
      window.yibiao?.onUpdateProgress(({ percent }) => {
        setUpdateStatus('downloading');
        setUpdatePercent(Math.round(percent));
      }) ?? (() => {})
    );
    unsubs.push(
      window.yibiao?.onUpdateDownloaded(({ version }) => {
        if (version) {
          setUpdateVersion(version);
        }
        setUpdateStatus('downloaded');
      }) ?? (() => {})
    );
    unsubs.push(
      window.yibiao?.onUpdateError(({ message }) => {
        setUpdateStatus('error');
        setUpdateError(message);
      }) ?? (() => {})
    );

    return () => { unsubs.forEach((unsub) => unsub()); };
  }, []);

  // 复用账户通知同步自动保存的 Key，只更新该字段，不覆盖页面其他草稿。
  const configLoaded = savedConfig !== null;
  useEffect(() => {
    if (!configLoaded) return;
    let disposed = false;
    let revision = 0;
    const syncOfficialKey = async () => {
      const currentRevision = ++revision;
      try {
        const config = await window.yibiao.config.load();
        if (disposed || currentRevision !== revision) return;
        const apiKey = config.text_model_profiles.official.api_key;
        setState((prev) => ({
          ...prev,
          textModel: prev.textModel.provider === 'official' ? { ...prev.textModel, api_key: apiKey } : prev.textModel,
          textModelProfiles: {
            ...prev.textModelProfiles,
            official: { ...prev.textModelProfiles.official, api_key: apiKey },
          },
        }));
        setSavedConfig((prev) => prev ? {
          ...prev,
          ...(prev.text_model_provider === 'official' ? { api_key: apiKey } : {}),
          text_model_profiles: {
            ...prev.text_model_profiles,
            official: { ...prev.text_model_profiles.official, api_key: apiKey },
          },
        } : prev);
      } catch (error) {
        if (!disposed && currentRevision === revision) showToast(error instanceof Error ? error.message : '同步官方 API Key 失败', 'error');
      }
    };
    const unsubscribe = window.yibiao.officialAccount.onStateChanged(() => { void syncOfficialKey(); });
    void syncOfficialKey();
    return () => { disposed = true; unsubscribe(); };
  }, [configLoaded]);

  // 设置分类就绪后再打开订单或聚焦服务商，并消费本次跳转请求。
  useEffect(() => {
    if (!request) return;
    if (request.tab !== activeTab) {
      void changeSettingsTab(request.tab);
      return;
    }
    if (request.showOfficialOrders) setOfficialApiTab('orders');
    if (request.focusTextProvider) {
      const frame = requestAnimationFrame(() => {
        textProviderRef.current?.focus();
        onRequestHandled?.();
      });
      return () => cancelAnimationFrame(frame);
    }
    onRequestHandled?.();
  }, [request, activeTab, onRequestHandled, changeSettingsTab]);

  // 弹窗中的自动确认开关实时保存后，同步刷新设置页草稿和已保存基准。
  useEffect(() => {
    setAgentAutoAnswerDraft(agentAutoAnswerEnabled);
    setSavedConfig((current) => current
      ? { ...current, agent_auto_answer_enabled: agentAutoAnswerEnabled }
      : current);
  }, [agentAutoAnswerEnabled]);

  const loadTextConfig = async () => {
    try {
      const config = await window.yibiao?.config.load();
      if (!config) {
        return;
      }

      const textModelProfiles = normalizeTextModelProfiles(config.text_model_profiles);
      const activeTextProfile = normalizeTextModelProfile(config.text_model_provider, textModelProfiles[config.text_model_provider]);
      const imageModelProfiles = normalizeImageModelProfiles(config.image_model_profiles);
      const activeImageProfile = normalizeImageModelProfile(config.image_model.provider, config.image_model);
      imageModelProfiles[activeImageProfile.provider] = activeImageProfile;

      setState((prev) => ({
        ...prev,
        textModel: {
          provider: config.text_model_provider,
          ...activeTextProfile,
        },
        textModelProfiles,
        officialApiModelType: config.official_api_model_type,
        imageModel: activeImageProfile,
        imageModelProfiles,
        components: normalizeComponentsState(config.components),
        general: {
          developer_mode: Boolean(config.developer_mode),
          developer_token_stats_auto_open: Boolean(config.developer_token_stats_auto_open),
          developer_agent_monitor_auto_open: Boolean(config.developer_agent_monitor_auto_open),
          update_channel: normalizeUpdateChannel(config.update_channel),
          gpu_hardware_acceleration_enabled: Boolean(config.gpu_hardware_acceleration_enabled),
          gpu_hardware_acceleration_configured: Boolean(config.gpu_hardware_acceleration_configured),
        },
      }));
      setAgentAutoAnswerDraft(Boolean(config.agent_auto_answer_enabled));
      setSavedConfig(config);
      onDeveloperModeChange?.(Boolean(config.developer_mode));
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '加载客户端配置失败';
      showToast(errorMessage, 'error');
    }
  };

  const getCurrentTextModelProfiles = (): TextModelProfiles => ({
    ...state.textModelProfiles,
    [state.textModel.provider]: textProfileFromState(state.textModel),
  });

  const getCurrentImageModelProfiles = (): ImageModelProfiles => ({
    ...state.imageModelProfiles,
    [state.imageModel.provider]: imageProfileFromState(state.imageModel),
  });

  const createClientConfig = (options: { includeAgentAutoAnswer?: boolean } = {}): ClientConfig => {
    const textModelProfiles = getCurrentTextModelProfiles();
    const activeTextProfile = textModelProfiles[state.textModel.provider]
      || normalizeTextModelProfile(state.textModel.provider);
    const imageModelProfiles = getCurrentImageModelProfiles();
    const activeImageProfile = imageModelProfiles[state.imageModel.provider];
    return {
      text_model_provider: state.textModel.provider,
      official_api_model_type: state.officialApiModelType,
      text_model_profiles: textModelProfiles,
      api_key: activeTextProfile.api_key,
      base_url: activeTextProfile.base_url,
      model_name: activeTextProfile.model_name,
      multimodal_enabled: activeTextProfile.multimodal_enabled,
      reasoning_effort: activeTextProfile.reasoning_effort,
      context_length_limit: activeTextProfile.context_length_limit,
      output_token_limit: activeTextProfile.output_token_limit,
      concurrency_limit: activeTextProfile.concurrency_limit,
      temperature_enabled: activeTextProfile.temperature_enabled,
      temperature: activeTextProfile.temperature,
      request_mode: activeTextProfile.request_mode,
      image_model: activeImageProfile,
      image_model_profiles: imageModelProfiles,
      components: componentsFromState(state.components),
      ...(options.includeAgentAutoAnswer
        ? { agent_auto_answer_enabled: agentAutoAnswerDraft }
        : savedConfig ? { agent_auto_answer_enabled: Boolean(savedConfig.agent_auto_answer_enabled) } : {}),
      update_channel: state.general.update_channel,
      gpu_hardware_acceleration_enabled: state.general.gpu_hardware_acceleration_enabled,
      gpu_hardware_acceleration_configured: state.general.gpu_hardware_acceleration_configured,
      developer_mode: state.general.developer_mode,
      developer_token_stats_auto_open: state.general.developer_token_stats_auto_open,
      developer_agent_monitor_auto_open: state.general.developer_agent_monitor_auto_open,
    };
  };

  const checkForUpdates = async () => {
    if (updateStatus === 'checking' || updateStatus === 'downloading') {
      return;
    }

    try {
      setUpdateStatus('checking');
      setUpdatePercent(0);
      setUpdateError('');
      const result = await window.yibiao?.checkUpdate();
      if (!result?.enabled) {
        setUpdateStatus('disabled');
        showToast('开发调试模式不执行自动更新', 'info');
        return;
      }
      if (result.failed) {
        const message = result.message || '检查更新失败';
        setUpdateStatus('error');
        setUpdateError(message);
        showToast(message, 'error');
        return;
      }
      if (!result.updateAvailable) {
        setUpdateStatus('idle');
        showToast('已是最新版本', 'success');
        return;
      }

      const version = result.version || updateVersion;
      setUpdateVersion(version);
      if (result.downloaded) {
        setUpdateStatus('downloaded');
        showUpdateReadyToast(showToast, version);
        return;
      }

      setUpdateStatus('idle');
      showToast('发现新版本，但更新包尚未下载完成，请稍后重试', 'info');
    } catch (error) {
      const message = error instanceof Error ? error.message : '检查更新失败';
      setUpdateStatus('error');
      setUpdateError(message);
      showToast(message, 'error');
    }
  };

  const installDownloadedUpdate = async () => {
    try {
      const result = await window.yibiao?.quitAndInstall();
      if (result && !result.success) {
        showToast(result.message || '安装更新失败', 'error');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '安装更新失败';
      showToast(message, 'error');
    }
  };

  const updateImageModelConfig = (partial: Partial<Omit<SettingsPageState['imageModel'], 'provider'>>, options: { clearModels?: boolean } = {}) => {
    if (options.clearModels) {
      setImageModels([]);
    }

    setState((prev) => ({
      ...prev,
      ...(() => {
        const imageModel = resetImageModelStatus({ ...prev.imageModel, ...partial });
        return {
          imageModel,
          imageModelProfiles: {
            ...prev.imageModelProfiles,
            [prev.imageModel.provider]: imageProfileFromState(imageModel),
          },
        };
      })(),
    }));
  };

  const updateImageModelProvider = (provider: ImageModelProvider) => {
    setImageModels([]);
    setImageTestPreview(null);
    setState((prev) => ({
      ...prev,
      imageModelProfiles: {
        ...prev.imageModelProfiles,
        [prev.imageModel.provider]: imageProfileFromState(prev.imageModel),
      },
      imageModel: normalizeImageModelProfile(provider, prev.imageModelProfiles[provider]),
    }));
  };

  const saveClientConfig = async (config: ClientConfig) => {
    try {
      const result = await persistSettingsConfig(config);
      showToast(result?.success ? '配置已保存' : result?.message || '配置保存失败', result?.success ? 'success' : 'error');
      if (result?.success) {
        setSavedConfig(config);
        onDeveloperModeChange?.(Boolean(config.developer_mode));
        trackConfigUsage({}, config);
      }
      return Boolean(result?.success);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '配置保存失败';
      showToast(errorMessage, 'error');
      return false;
    }
  };

  const saveTextConfig = async () => {
    await saveClientConfig(createClientConfig());
  };

  const updateDeveloperMode = (developerMode: boolean) => {
    setState((prev) => ({
      ...prev,
      general: { ...prev.general, developer_mode: developerMode },
    }));
    onDeveloperModeChange?.(developerMode);
  };

  const updateDeveloperTokenStatsAutoOpen = (autoOpen: boolean) => {
    setState((prev) => ({
      ...prev,
      general: { ...prev.general, developer_token_stats_auto_open: autoOpen },
    }));
  };

  const updateDeveloperAgentMonitorAutoOpen = (autoOpen: boolean) => {
    setState((prev) => ({
      ...prev,
      general: { ...prev.general, developer_agent_monitor_auto_open: autoOpen },
    }));
  };

  const updateUpdateChannel = (updateChannel: UpdateChannel) => {
    setState((prev) => ({
      ...prev,
      general: { ...prev.general, update_channel: updateChannel },
    }));
  };

  const updateGpuHardwareAcceleration = (enabled: boolean) => {
    setState((prev) => ({
      ...prev,
      general: {
        ...prev.general,
        gpu_hardware_acceleration_enabled: enabled,
        gpu_hardware_acceleration_configured: true,
      },
    }));
  };

  const updateTextModelProvider = (provider: TextModelProvider) => {
    setTextModels([]);
    setReasoningEfforts([]);
    setState((prev) => ({
      ...prev,
      textModelProfiles: {
        ...prev.textModelProfiles,
        [prev.textModel.provider]: textProfileFromState(prev.textModel),
      },
      textModel: {
        provider,
        ...normalizeTextModelProfile(provider, prev.textModelProfiles[provider]),
      },
    }));
  };

  // 切换官方模型类型时只更新模型名称，保留 Key 和其他配置。
  const updateOfficialApiModelType = (modelType: ClientConfig['official_api_model_type']) => {
    setState((prev) => ({
      ...prev,
      officialApiModelType: modelType,
      textModel: { ...prev.textModel, model_name: modelType === 'high-quality' ? 'REASONING' : 'TEXT_GENERATION' },
    }));
  };

  const updateTextModelConfig = (partial: Partial<Omit<SettingsPageState['textModel'], 'provider'>>, options: { clearModels?: boolean } = {}) => {
    if (options.clearModels) {
      setTextModels([]);
    }

    setState((prev) => ({
      ...prev,
      ...(() => {
        const textModel = { ...prev.textModel, ...partial };
        return {
          textModel,
          textModelProfiles: {
            ...prev.textModelProfiles,
            [prev.textModel.provider]: textProfileFromState(textModel),
          },
        };
      })(),
    }));
  };

  // 更新模型名称，并清空不再适用于新模型的思考强度。
  const updateTextModelName = (modelName: string) => {
    setReasoningEfforts([]);
    setState((prev) => {
      const textModel = prev.textModel.model_name === modelName
        ? prev.textModel
        : { ...prev.textModel, model_name: modelName, reasoning_effort: '' };
      return {
        ...prev,
        textModel,
        textModelProfiles: {
          ...prev.textModelProfiles,
          [prev.textModel.provider]: textProfileFromState(textModel),
        },
      };
    });
  };

  const openTextProviderApiKeyPage = async () => {
    const url = textProviderApiKeyUrls[state.textModel.provider];
    if (!url) {
      showToast('自定义服务商没有预置 API Key 获取页面', 'info');
      return;
    }

    try {
      const result = await window.yibiao?.openExternal(url);
      if (result && !result.success) {
        showToast(result.message || '打开 API Key 获取页面失败', 'error');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开 API Key 获取页面失败', 'error');
    }
  };

  const openImageProviderApiKeyPage = async () => {
    const url = imageProviderApiKeyUrls[state.imageModel.provider];
    if (!url) {
      showToast('自定义生图服务没有预置 API Key 获取页面', 'info');
      return;
    }

    try {
      const result = await window.yibiao?.openExternal(url);
      if (result && !result.success) {
        showToast(result.message || '打开生图服务 API Key 获取页面失败', 'error');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开生图服务 API Key 获取页面失败', 'error');
    }
  };

  // 用系统浏览器打开 Jev 的密钥管理页。
  const openJevApiKeyPage = async () => {
    try {
      const result = await window.yibiao?.openExternal('https://console.typesafe.ai/keys');
      if (result && !result.success) {
        showToast(result.message || '打开 Jev API Key 获取页面失败', 'error');
      }
    } catch {
      showToast('打开 Jev API Key 获取页面失败', 'error');
    }
  };

  // 测试当前 Jev 配置草稿，不保存配置。
  const testJevConfig = async () => {
    const { jev_base_url: baseUrl, jev_model_name: modelName, jev_api_key: apiKey } = state.components;
    setTestingJev(true);
    try {
      await window.yibiao!.ai.testJev({ baseUrl, modelName, apiKey });
      showToast('Jev 测试成功', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Jev 测试失败', 'error');
    } finally {
      setTestingJev(false);
    }
  };

  const testTextConfig = async () => {
    try {
      setTestingTextModel(true);
      const config = createClientConfig();
      const result = await persistSettingsConfig(config);
      if (result?.success) {
        setSavedConfig(config);
      }
      const content = await window.yibiao?.ai.chat({
        messages: [{ role: 'user', content: 'hi' }],
        timeout_ms: 30000,
        timeout_message: '文本模型测试超时，请检查 Base URL、API Key 或模型名称',
        logTitle: '文本模型测试',
      });
      const reply = (content || '').trim();
      if (!reply) {
        throw new Error('文本模型测试失败：模型未返回有效内容');
      }
      showToast(`测试成功：${reply.slice(0, 160)}`, 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '测试失败', 'error');
    } finally {
      setTestingTextModel(false);
    }
  };

  const runAgentSelfCheck = async () => {
    if (agentSelfCheckStatus === 'checking') return;

    try {
      setAgentSelfCheckStatus('checking');
      setAgentSelfCheckResult(null);

      const result = await window.yibiao?.agent.selfCheck();
      if (!result) {
        throw new Error('智能体自检未返回结果');
      }

      setAgentSelfCheckResult(result);
      const nextStatus = result.success ? 'normal' : result.status === 'busy' ? 'busy' : 'error';
      setAgentSelfCheckStatus(nextStatus);
      showToast(
        result.success ? '智能体自检正常' : result.message || '智能体自检失败',
        result.success ? 'success' : result.status === 'busy' ? 'info' : 'error'
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '智能体自检失败';
      const failedResult: AgentSelfCheckResult = {
        success: false,
        runtime_id: 'pi',
        runtime_name: 'Pi Agent',
        status: 'error',
        message,
        checked_at: new Date().toISOString(),
        duration_ms: 0,
        log_dir: '',
        log_file: '',
        runtime_root: '',
        workspace_dir: '',
        output_file: '',
        output_path: '',
        steps: [],
        sections: [],
        error: { message },
        diagnostics: { message },
        detail_text: message,
      };
      setAgentSelfCheckResult(failedResult);
      setAgentSelfCheckStatus('error');
      showToast(message, 'error');
    }
  };

  const exportAgentSelfCheckReport = async () => {
    if (!agentSelfCheckResult || exportingAgentSelfCheckReport) return;

    try {
      setExportingAgentSelfCheckReport(true);
      const result = await window.yibiao?.agent.exportSelfCheckReport(agentSelfCheckResult);
      if (!result) {
        throw new Error('导出智能体自检报告失败');
      }
      if (result.canceled) {
        showToast(result.message || '已取消导出', 'info');
        return;
      }
      if (!result.success) {
        throw new Error(result.message || '导出智能体自检报告失败');
      }
      showToast(result.message || '智能体自检报告已导出', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '导出智能体自检报告失败', 'error');
    } finally {
      setExportingAgentSelfCheckReport(false);
    }
  };

  const saveImageConfig = async () => {
    await saveClientConfig(createClientConfig());
  };

  const testImageConfig = async () => {
    try {
      setTestingImageModel(true);
      const config = createClientConfig();
      const result = await window.yibiao?.ai.testImageModel(config);
      if (!result?.success) {
        throw new Error(result?.message || '生图模型测试失败');
      }
      const testedImageModel: ImageModelConfig = {
        ...config.image_model,
        status: 'available',
        tested_at: new Date().toISOString(),
        last_error: '',
      };
      const testedConfig: ClientConfig = {
        ...config,
        image_model: testedImageModel,
        image_model_profiles: {
          ...config.image_model_profiles,
          [testedImageModel.provider]: testedImageModel,
        },
      };
      await persistSettingsConfig(testedConfig);
      setState((prev) => ({
        ...prev,
        imageModel: testedConfig.image_model,
        imageModelProfiles: {
          ...prev.imageModelProfiles,
          [testedConfig.image_model.provider]: imageProfileFromState(testedConfig.image_model),
        },
      }));
      setSavedConfig(testedConfig);
      trackConfigUsage({}, testedConfig);
      const previewSrc = result?.image_url || (result?.image_data ? `data:${result.mime_type || 'image/png'};base64,${result.image_data}` : '');

      if (previewSrc) {
        setImageTestPreview({ src: previewSrc, title: `${imageProviderLabels[state.imageModel.provider]} 测试图片` });
      }

      showToast(result?.message || '生图模型测试成功', result?.success ? 'success' : 'error');
    } catch (error) {
      const message = error instanceof Error ? error.message : '生图模型测试失败';
      const config = createClientConfig();
      const failedImageModel: ImageModelConfig = {
        ...config.image_model,
        status: 'unavailable',
        tested_at: new Date().toISOString(),
        last_error: message,
      };
      const failedConfig: ClientConfig = {
        ...config,
        image_model: failedImageModel,
        image_model_profiles: {
          ...config.image_model_profiles,
          [failedImageModel.provider]: failedImageModel,
        },
      };
      await persistSettingsConfig(failedConfig).catch(() => undefined);
      setState((prev) => ({
        ...prev,
        imageModel: failedConfig.image_model,
        imageModelProfiles: {
          ...prev.imageModelProfiles,
          [failedConfig.image_model.provider]: imageProfileFromState(failedConfig.image_model),
        },
      }));
      setSavedConfig(failedConfig);
      trackConfigUsage({}, failedConfig);
      showToast(message, 'error');
    } finally {
      setTestingImageModel(false);
    }
  };

  const saveComponentsConfig = async () => {
    await saveClientConfig(createClientConfig());
  };

  const openConfigFolder = async () => {
    try {
      await window.yibiao?.config.openConfigFolder();
      showToast('已打开配置文件夹', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开配置文件夹失败', 'error');
    }
  };

  const fetchTextModels = async () => {
    try {
      setLoadingModels('text');
      setReasoningEfforts([]);
      const result = await window.yibiao?.config.listModels(createClientConfig());
      const models = result?.models || [];
      setTextModels(models);
      if (result?.success && models.length > 0) {
        setState((prev) => ({
          ...prev,
          ...(() => {
            const textModel = models.includes(prev.textModel.model_name)
              ? prev.textModel
              : { ...prev.textModel, model_name: models[0], reasoning_effort: '' };
            return {
              textModel,
              textModelProfiles: {
                ...prev.textModelProfiles,
                [prev.textModel.provider]: textProfileFromState(textModel),
              },
            };
          })(),
        }));
      }
      showToast(result?.message || `获取到 ${result?.models.length || 0} 个文本模型`, result?.success ? 'success' : 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '获取文本模型失败', 'error');
    } finally {
      setLoadingModels(null);
    }
  };

  // 从云端模型信息缓存一次填充当前模型可确定的高级参数。
  const fetchTextModelInfo = async () => {
    const modelName = state.textModel.model_name.trim();
    if (!modelName) {
      showToast('请先填写文本模型名称', 'info');
      return;
    }

    try {
      setLoadingModelInfo(true);
      const result = await window.yibiao?.config.getModelInfo(modelName);
      if (!result?.success || !result.model) {
        showToast(result?.message || '未获取到模型信息', 'info');
        return;
      }

      const modelInfo = result.model;
      const efforts = modelInfo.reasoningEfforts || [];
      const updates: Partial<Omit<SettingsPageState['textModel'], 'provider'>> = {
        concurrency_limit: modelInfo.concurrencyLimit,
        request_mode: modelInfo.requestMode,
      };
      if (efforts.length && state.textModel.reasoning_effort && !efforts.includes(state.textModel.reasoning_effort)) {
        updates.reasoning_effort = '';
      }
      if (modelInfo.context > 0) {
        updates.context_length_limit = modelInfo.context;
      }
      if (modelInfo.output > 0) {
        updates.output_token_limit = modelInfo.output;
      }
      if (modelInfo.imageInputStatus === 'supported' || modelInfo.imageInputStatus === 'mixed') {
        updates.multimodal_enabled = true;
      } else if (modelInfo.imageInputStatus === 'unsupported') {
        updates.multimodal_enabled = false;
      }
      if (modelInfo.temperatureStatus === 'unsupported') {
        updates.temperature_enabled = false;
      }

      setReasoningEfforts(efforts);
      updateTextModelConfig(updates);
      showToast('已获取并填写模型高级参数', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '获取模型信息失败', 'error');
    } finally {
      setLoadingModelInfo(false);
    }
  };

  const fetchImageModels = async () => {
    try {
      setLoadingModels('image');
      if (state.imageModel.provider === 'jinlong' || state.imageModel.provider === 'volcengine' || state.imageModel.provider === 'agnes' || state.imageModel.provider === 'custom') {
        const providerLabel = imageProviderLabels[state.imageModel.provider];
        const baseUrl = state.imageModel.provider === 'custom'
          ? state.imageModel.base_url || ''
          : state.imageModel.base_url || imageProviderDefaults[state.imageModel.provider].base_url || '';

        if (!state.imageModel.api_key.trim()) {
          setImageModels([]);
          showToast(`请先填写${providerLabel} API Key`, 'info');
          return;
        }

        if (!baseUrl.trim()) {
          setImageModels([]);
          showToast(`请先填写${providerLabel} Base URL`, 'info');
          return;
        }

        const config = createClientConfig();
        const result = await window.yibiao?.config.listModels({
          ...config,
          api_key: state.imageModel.api_key,
          base_url: baseUrl,
          model_name: state.imageModel.model_name,
        });
        const models = result?.models || [];
        setImageModels(models);
        if (result?.success && models.length > 0) {
          setState((prev) => ({
            ...prev,
            ...(() => {
              const imageModel = models.includes(prev.imageModel.model_name)
                ? prev.imageModel
                : resetImageModelStatus({ ...prev.imageModel, model_name: models[0] });
              return {
                imageModel,
                imageModelProfiles: {
                  ...prev.imageModelProfiles,
                  [prev.imageModel.provider]: imageProfileFromState(imageModel),
                },
              };
            })(),
          }));
        }
        showToast(result?.message || `获取到 ${models.length} 个${providerLabel}模型`, result?.success ? 'success' : 'info');
        return;
      }

      if (state.imageModel.provider === 'google-ai-studio') {
        const models = [
          'gemini-3.1-flash-image-preview',
          'gemini-3-pro-image-preview',
          'gemini-2.5-flash-image',
        ];
        setImageModels(models);
        setState((prev) => ({
          ...prev,
          ...(() => {
            const imageModel = models.includes(prev.imageModel.model_name)
              ? prev.imageModel
              : resetImageModelStatus({ ...prev.imageModel, model_name: models[0] });
            return {
              imageModel,
              imageModelProfiles: {
                ...prev.imageModelProfiles,
                [prev.imageModel.provider]: imageProfileFromState(imageModel),
              },
            };
          })(),
        }));
        showToast('已载入 Google AI Studio 生图模型', 'success');
        return;
      }

      setImageModels([]);
      showToast('该服务商模型列表接口暂未接入。');
    } finally {
      setLoadingModels(null);
    }
  };

  const isActiveTabDirty = () => {
    if (!savedConfig) {
      return false;
    }

    if (activeTab === 'text-model') {
      return JSON.stringify({
        provider: state.textModel.provider,
        profiles: getCurrentTextModelProfiles(),
        officialApiModelType: state.officialApiModelType,
      }) !== JSON.stringify({
        provider: savedConfig.text_model_provider,
        profiles: normalizeTextModelProfiles(savedConfig.text_model_profiles),
        officialApiModelType: savedConfig.official_api_model_type,
      });
    }

    if (activeTab === 'general') {
      return JSON.stringify({
        developer_mode: Boolean(state.general.developer_mode),
        developer_token_stats_auto_open: Boolean(state.general.developer_token_stats_auto_open),
        developer_agent_monitor_auto_open: Boolean(state.general.developer_agent_monitor_auto_open),
        update_channel: state.general.update_channel,
        gpu_hardware_acceleration_enabled: Boolean(state.general.gpu_hardware_acceleration_enabled),
        gpu_hardware_acceleration_configured: Boolean(state.general.gpu_hardware_acceleration_configured),
      }) !== JSON.stringify({
        developer_mode: Boolean(savedConfig.developer_mode),
        developer_token_stats_auto_open: Boolean(savedConfig.developer_token_stats_auto_open),
        developer_agent_monitor_auto_open: Boolean(savedConfig.developer_agent_monitor_auto_open),
        update_channel: normalizeUpdateChannel(savedConfig.update_channel),
        gpu_hardware_acceleration_enabled: Boolean(savedConfig.gpu_hardware_acceleration_enabled),
        gpu_hardware_acceleration_configured: Boolean(savedConfig.gpu_hardware_acceleration_configured),
      });
    }

    if (activeTab === 'image-model') {
      return JSON.stringify({
        provider: state.imageModel.provider,
        profiles: getCurrentImageModelProfiles(),
      }) !== JSON.stringify({
        provider: savedConfig.image_model.provider,
        profiles: normalizeImageModelProfiles(savedConfig.image_model_profiles),
      });
    }

    if (activeTab === 'components') {
      return JSON.stringify(componentsFromState(state.components)) !== JSON.stringify(normalizeComponentsState(savedConfig.components));
    }

    if (activeTab === 'agent') {
      return agentAutoAnswerDraft !== Boolean(savedConfig.agent_auto_answer_enabled);
    }

    return false;
  };

  const openDeveloperTokenStatsWindow = async () => {
    const nextConfig = createClientConfig();
    if (!nextConfig.developer_mode) {
      showToast('请先开启开发者模式', 'info');
      return;
    }

    if (!savedConfig?.developer_mode || isActiveTabDirty()) {
      const saved = await saveClientConfig(nextConfig);
      if (!saved) {
        return;
      }
    }

    try {
      const result = await window.yibiao?.developerTokenStats.openWindow();
      showToast(result?.success ? '已打开 Token 统计小窗' : '打开 Token 统计小窗失败', result?.success ? 'success' : 'error');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开 Token 统计小窗失败', 'error');
    }
  };

  // 保存当前开发者配置后打开独立的 Pi Agent 只读执行监视器。
  const openDeveloperAgentMonitorWindow = async () => {
    const nextConfig = createClientConfig();
    if (!nextConfig.developer_mode) {
      showToast('请先开启开发者模式', 'info');
      return;
    }

    if (!savedConfig?.developer_mode || isActiveTabDirty()) {
      const saved = await saveClientConfig(nextConfig);
      if (!saved) {
        return;
      }
    }

    try {
      const result = await window.yibiao?.developerAgentMonitor.openWindow();
      showToast(result?.success ? '已打开 Pi Agent 执行监视器' : '打开 Pi Agent 执行监视器失败', result?.success ? 'success' : 'error');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开 Pi Agent 执行监视器失败', 'error');
    }
  };

  const saveActiveTabConfig = async () => {
    if (activeTab === 'general') {
      const nextConfig = createClientConfig();
      const previousGpuEnabled = Boolean(savedConfig?.gpu_hardware_acceleration_enabled);
      const nextGpuEnabled = Boolean(state.general.gpu_hardware_acceleration_enabled);

      if (!previousGpuEnabled && nextGpuEnabled) {
        const saved = await saveClientConfig({
          ...nextConfig,
          gpu_hardware_acceleration_enabled: false,
          gpu_hardware_acceleration_configured: true,
        });
        if (saved) {
          try {
            const result = await window.yibiao?.startGpuHardwareAccelerationTrial();
            if (!result?.success) {
              throw new Error('GPU 硬件加速试启用失败');
            }
            showToast('即将重启试用 GPU 硬件加速', 'info');
          } catch (error) {
            setState((prev) => ({
              ...prev,
              general: {
                ...prev.general,
                gpu_hardware_acceleration_enabled: false,
                gpu_hardware_acceleration_configured: true,
              },
            }));
            const message = error instanceof Error ? error.message : 'GPU 硬件加速试启用失败';
            showToast(`${message}，已保持关闭，请稍后重试。`, 'error');
          }
        }
        return;
      }

      const saved = await saveClientConfig(nextConfig);
      if (saved && previousGpuEnabled !== nextGpuEnabled) {
        showToast(nextGpuEnabled ? 'GPU 硬件加速将在重启后启用' : 'GPU 硬件加速将在重启后关闭', 'info');
      }
      return;
    }
    if (activeTab === 'text-model') {
      await saveTextConfig();
      return;
    }
    if (activeTab === 'image-model') {
      await saveImageConfig();
      return;
    }
    if (activeTab === 'components') {
      await saveComponentsConfig();
      return;
    }
    if (activeTab === 'agent') {
      await saveClientConfig(createClientConfig({ includeAgentAutoAnswer: true }));
    }
  };

  const canSaveActiveTab = activeTab === 'general' || activeTab === 'text-model' || activeTab === 'image-model' || activeTab === 'components' || activeTab === 'agent';
  const activeTabDirty = isActiveTabDirty();
  const currentTextProviderDefault = textProviderDefaults[state.textModel.provider];
  const imageModelStatus: ImageModelStatus = state.imageModel.status || 'untested';
  const currentImageStatus = imageStatusMeta[imageModelStatus];
  const currentAgentSelfCheckStatus = agentSelfCheckStatusMeta[agentSelfCheckStatus];
  const imageTestTime = formatImageTestTime(state.imageModel.tested_at);
  const settingsToolbarGroups: FloatingToolbarGroup[] = canSaveActiveTab
    ? [
        {
          id: 'settings-save-state',
          actions: [
            {
              id: 'save-state',
              label: activeTabDirty ? '未保存' : '已保存',
              variant: 'ghost',
              disabled: true,
              onClick: () => undefined,
            },
          ],
        },
        {
          id: 'settings-save-action',
          actions: [
            {
              id: 'save',
              label: '保存',
              variant: 'primary',
              disabled: !activeTabDirty,
              tooltip: activeTabDirty ? '保存当前设置' : '当前设置已保存',
              onClick: saveActiveTabConfig,
            },
          ],
        },
      ]
    : [];

  const updateBusy = updateStatus === 'checking' || updateStatus === 'downloading';
  const updateStatusText = (() => {
    if (updateStatus === 'checking') return '正在检查更新...';
    if (updateStatus === 'downloading') return `正在下载 ${updatePercent}%`;
    if (updateStatus === 'downloaded') return updateVersion ? `新版本 ${updateVersion} 已准备好` : '更新已准备好';
    if (updateStatus === 'error') return `更新失败：${updateError || '未知错误'}`;
    if (updateStatus === 'disabled') return '开发调试模式不执行自动更新';
    return '启动后自动检查，每 30 分钟轮询';
  })();
  const licenseSourceLabel = getLicenseSourceLabel(licenseStatus);
  const currentImageSizeOptions = getImageSizeOptions(state.imageModel.provider, state.imageModel.model_name);
  const currentImageSizeSupported = currentImageSizeOptions.some((option) => option.value === state.imageModel.image_size);

  return (
    <div className="settings-page">
      <div className="settings-page-scroll">
        <div className="settings-tab-shell" role="tablist" aria-label="设置分类">
          {settingsTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`settings-tab ${activeTab === tab.id ? 'is-active' : ''}`}
              onClick={() => { void changeSettingsTab(tab.id); }}
              role="tab"
              aria-selected={activeTab === tab.id}
            >
              {tab.label}
            </button>
          ))}
        </div>

      {activeTab === 'general' && (
        <section className="settings-page-section">
          <div className="settings-group-title">外观</div>
          <div className="settings-list">
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>显示语言</strong>
                <span>选择界面的显示语言</span>
              </div>
              <select value="zh-CN" disabled>
                <option value="zh-CN">简体中文</option>
              </select>
            </div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>应用主题</strong>
                <span>切换深色或浅色模式</span>
              </div>
              <select value="system" disabled>
                <option value="system">跟随系统</option>
              </select>
            </div>
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>侧边栏布局</strong>
                <span>保持当前经典布局，后续可扩展为紧凑布局</span>
              </div>
              <select value="classic" disabled>
                <option value="classic">经典布局</option>
              </select>
            </div>
          </div>

          <div className="settings-group-title">更新与系统</div>
          <div className="settings-list">
            <label className="settings-row">
              <div className="settings-row-copy">
                <strong>自动更新渠道</strong>
                <span>{updateChannelOptions.find((option) => option.value === state.general.update_channel)?.description || '选择自动检查更新和下载客户端安装包的来源'}</span>
              </div>
              <select
                value={state.general.update_channel}
                onChange={(event) => updateUpdateChannel(event.target.value as UpdateChannel)}
              >
                {updateChannelOptions.map((option) => (
                  <option value={option.value} key={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
            <label className="settings-row">
              <div className="settings-row-copy">
                <strong>GPU 硬件加速</strong>
                <span>启用后界面可能更流畅；极少数电脑启用后会闪退，关闭后兼容性更好。修改后需重启生效。</span>
              </div>
              <AppSwitch checked={state.general.gpu_hardware_acceleration_enabled} onCheckedChange={(checked) => updateGpuHardwareAcceleration(checked)} />
            </label>
          </div>

          <div className="settings-group-title">存储</div>
          <div className="settings-list">
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>存储空间</strong>
                <span>查看本机数据占用，清理历史遗留文件以及临时、缓存、日志等文件</span>
              </div>
              <div className="settings-action-cell">
                <button type="button" className="inline-action" onClick={() => setStorageDialogOpen(true)}>
                  查看与清理
                </button>
              </div>
            </div>
          </div>

          <div className="settings-group-title">开发者</div>
          <div className="settings-list">
            <label className="settings-row">
              <div className="settings-row-copy">
                <strong>开发者模式</strong>
                <span>会改变部分工作流，<strong>非专业人士请勿开启</strong></span>
              </div>
              <AppSwitch checked={state.general.developer_mode} onCheckedChange={(checked) => updateDeveloperMode(checked)} />
            </label>
            {state.general.developer_mode && (
              <>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>默认打开 Token 统计小窗</strong>
                    <span>开启后，应用下次启动时自动打开开发者 Token 统计悬浮窗</span>
                  </div>
                  <AppSwitch checked={state.general.developer_token_stats_auto_open} onCheckedChange={(checked) => updateDeveloperTokenStatsAutoOpen(checked)} />
                </label>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>默认打开 Pi Agent 执行监视器</strong>
                    <span>开启后，应用下次启动时自动打开 Pi Agent 执行监视器</span>
                  </div>
                  <AppSwitch checked={state.general.developer_agent_monitor_auto_open} onCheckedChange={(checked) => updateDeveloperAgentMonitorAutoOpen(checked)} />
                </label>
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>Token 统计小窗</strong>
                    <span>半透明悬浮展示文本模型输入、输出、总量、缓存命中和请求次数</span>
                  </div>
                  <div className="settings-action-cell">
                    <button type="button" className="inline-action" onClick={openDeveloperTokenStatsWindow}>
                      打开 Token 统计小窗
                    </button>
                  </div>
                </div>
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>Pi Agent 执行监视器</strong>
                    <span>只读查看窗口打开后的任务输入、助手输出、工具调用和最终结果；关闭后立即停止采集</span>
                  </div>
                  <div className="settings-action-cell">
                    <button type="button" className="inline-action" onClick={openDeveloperAgentMonitorWindow}>
                      打开 Pi Agent 执行监视器
                    </button>
                  </div>
                </div>
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>配置文件夹</strong>
                    <span>打开本机配置、工作区缓存和诊断日志所在目录</span>
                  </div>
                  <div className="settings-action-cell">
                    <button type="button" className="inline-action" onClick={openConfigFolder}>
                      打开配置文件夹
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </section>
      )}

      {activeTab === 'text-model' && (
        <section className={`settings-page-section${state.textModel.provider === 'official' ? ' settings-official-api' : ''}`}>
          <div className="settings-group-title">服务商配置</div>
          <div className="settings-list">
            <label className="settings-row">
              <div className="settings-row-copy">
                <strong>服务提供商</strong>
                {state.textModel.provider !== 'official' && <span>选择服务商会自动使用预置 Base URL；只有自定义服务商允许修改</span>}
              </div>
              <select
                ref={textProviderRef}
                value={state.textModel.provider}
                onChange={(event) => updateTextModelProvider(event.target.value as TextModelProvider)}
              >
                {textModelProviders.map((provider) => (
                  <option value={provider.value} key={provider.value}>{provider.label}</option>
                ))}
              </select>
            </label>
          </div>
          {state.textModel.provider === 'official' ? (
            <OfficialApiPanel
              tab={officialApiTab}
              onTabChange={setOfficialApiTab}
              modelControls={(
                <label className="settings-row">
                  <div className="settings-row-copy"><strong>模型类型</strong></div>
                  <select
                    value={state.officialApiModelType}
                    onChange={(event) => updateOfficialApiModelType(event.target.value as ClientConfig['official_api_model_type'])}
                  >
                    <option value="cost-effective">性价比优先</option>
                    <option value="high-quality">高质量优先</option>
                  </select>
                </label>
              )}
            />
          ) : (
            <>
              <div className="settings-list">
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>Base URL</strong>
                    <span>OpenAI Like 接口地址，用于文本生成和分析任务</span>
                  </div>
                  <input
                    type="text"
                    value={state.textModel.base_url}
                    placeholder={currentTextProviderDefault.base_url || '例如 https://api.openai.com/v1'}
                    onChange={(event) => updateTextModelConfig({ base_url: event.target.value }, { clearModels: true })}
                    disabled={state.textModel.provider !== 'custom'}
                  />
                </label>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>API Key</strong>
                    <span>仅保存在本机配置文件中，不暴露给 Renderer 以外的原始能力</span>
                  </div>
                  <InputWithAction
                    type="password"
                    value={state.textModel.api_key}
                    placeholder="请输入文本模型 API Key"
                    onChange={(event) => updateTextModelConfig({ api_key: event.target.value }, { clearModels: true })}
                    actionLabel="获取"
                    actionTitle="打开当前服务商的 API Key 获取页面"
                    actionDisabled={!textProviderApiKeyUrls[state.textModel.provider]}
                    onAction={() => { void openTextProviderApiKeyPage(); }}
                  />
                </label>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>模型名称</strong>
                    <span>可手动录入，也可从当前 Base URL 拉取可用模型</span>
                  </div>
                  <div className="settings-control-with-action">
                    {textModels.length > 0 ? (
                      <select
                        value={state.textModel.model_name}
                        onChange={(event) => updateTextModelName(event.target.value)}
                      >
                        {textModels.map((model) => <option value={model} key={model}>{model}</option>)}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={state.textModel.model_name}
                        placeholder="例如 deepseek-chat"
                        onChange={(event) => updateTextModelName(event.target.value)}
                      />
                    )}
                    <button
                      type="button"
                      className="inline-action"
                      onClick={fetchTextModels}
                      disabled={loadingModels === 'text'}
                    >
                      {loadingModels === 'text' && <InlineSpinner />}
                      {loadingModels === 'text' ? '获取中' : '获取'}
                    </button>
                    <button type="button" className="inline-action" onClick={testTextConfig} disabled={testingTextModel}>
                      {testingTextModel && <InlineSpinner />}
                      {testingTextModel ? '测试中' : '测试'}
                    </button>
                  </div>
                </label>
              </div>

              <div className="settings-group-title settings-group-title-with-action">
                <span>高级参数</span>
                <button type="button" className="inline-action settings-group-action" onClick={fetchTextModelInfo} disabled={loadingModelInfo}>
                  {loadingModelInfo && <InlineSpinner />}
                  {loadingModelInfo ? '填充中' : '自动填充高级参数'}
                </button>
              </div>
              <div className="settings-list">
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>支持多模态</strong>
                    <span>开启后允许文本模型接收图片；关闭时带图片的请求会在本地拦截</span>
                  </div>
                  <div className="settings-action-cell">
                    <AppSwitch aria-label="支持多模态" checked={state.textModel.multimodal_enabled} onCheckedChange={(checked) => updateTextModelConfig({ multimodal_enabled: checked })} />
                  </div>
                </div>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>模型思考强度</strong>
                    <span>可手动录入，自动填充后可选择模型明确支持的档位；选择默认时不发送参数</span>
                  </div>
                  {reasoningEfforts.length > 0 ? (
                    <select
                      value={state.textModel.reasoning_effort}
                      onChange={(event) => updateTextModelConfig({ reasoning_effort: event.target.value })}
                    >
                      <option value="">默认</option>
                      {reasoningEfforts.map((effort) => <option value={effort} key={effort}>{effort}</option>)}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={state.textModel.reasoning_effort}
                      placeholder="例如 medium；留空则使用默认"
                      onChange={(event) => updateTextModelConfig({ reasoning_effort: event.target.value })}
                    />
                  )}
                </label>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>上下文长度限制</strong>
                    <span>可手动录入或自动填充；处理长文本时会自动截断并分批处理</span>
                  </div>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={state.textModel.context_length_limit}
                    placeholder={String(currentTextProviderDefault.context_length_limit)}
                    onChange={(event) => updateTextModelConfig({ context_length_limit: parseTextContextLengthInput(event.target.value) })}
                  />
                </label>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>输出token上限</strong>
                    <span>可手动录入或自动填充；留空时使用默认值 {currentTextProviderDefault.output_token_limit}</span>
                  </div>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={state.textModel.output_token_limit}
                    placeholder={String(currentTextProviderDefault.output_token_limit)}
                    onChange={(event) => updateTextModelConfig({ output_token_limit: parseTextOutputTokenLimitInput(event.target.value) })}
                  />
                </label>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>并发上限</strong>
                    <span>全局文本 AI 请求同时执行的最大数量，超出后自动排队</span>
                  </div>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={state.textModel.concurrency_limit}
                    placeholder={String(currentTextProviderDefault.concurrency_limit)}
                    onChange={(event) => updateTextModelConfig({ concurrency_limit: parseTextConcurrencyLimitInput(event.target.value) })}
                  />
                </label>
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>模型温度</strong>
                    <span>默认关闭以兼容不支持温度参数的模型；开启后数值越低输出越稳定</span>
                  </div>
                  <div className={`settings-temperature-control ${state.textModel.temperature_enabled ? '' : 'is-disabled'}`}>
                    <AppSwitch aria-label="启用模型温度" checked={state.textModel.temperature_enabled} onCheckedChange={(checked) => updateTextModelConfig({ temperature_enabled: checked })} />
                    <input
                      className="settings-temperature-slider"
                      type="range"
                      aria-label="模型温度"
                      min={0}
                      max={2}
                      step={0.1}
                      value={state.textModel.temperature}
                      disabled={!state.textModel.temperature_enabled}
                      onChange={(event) => updateTextModelConfig({ temperature: parseTextTemperatureInput(event.target.value) })}
                    />
                    <output>{state.textModel.temperature.toFixed(1)}</output>
                  </div>
                </div>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>请求方式</strong>
                    <span>流式请求只影响后端调用方式，应用仍等待完整结果后继续流程</span>
                  </div>
                  <select
                    value={state.textModel.request_mode}
                    onChange={(event) => updateTextModelConfig({ request_mode: event.target.value as AiRequestMode })}
                  >
                    {aiRequestModeOptions.map((option) => (
                      <option value={option.value} key={option.value}>{option.label}</option>
                    ))}
                  </select>
                </label>
              </div>
            </>
          )}
        </section>
      )}

      {activeTab === 'image-model' && (
        <section className={`settings-page-section${state.imageModel.provider === 'official' ? ' settings-official-api' : ''}`}>
          <div className={`image-model-status is-${imageModelStatus}`}>
            <div>
              <strong>接口状态：{currentImageStatus.label}</strong>
              <span>{currentImageStatus.description}</span>
              {imageTestTime && <small>最近测试：{imageTestTime}</small>}
              {imageModelStatus === 'unavailable' && state.imageModel.last_error && <small>失败原因：{state.imageModel.last_error}</small>}
            </div>
            <em>{currentImageStatus.label}</em>
          </div>
          <div className="settings-group-title">服务商配置</div>
          <div className="settings-list">
            <label className="settings-row">
              <div className="settings-row-copy">
                <strong>服务提供商</strong>
                {state.imageModel.provider !== 'official' && <span>各家生图接口不统一，先选择服务商再配置模型</span>}
              </div>
              <select
                value={state.imageModel.provider}
                onChange={(event) => {
                  const provider = event.target.value as ImageModelProvider;
                  updateImageModelProvider(provider);
                }}
              >
                {imageProviders.map((provider) => (
                  <option value={provider.value} key={provider.value}>{provider.label}</option>
                ))}
              </select>
            </label>
            {state.imageModel.provider !== 'official' && (
              <>
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>Base URL</strong>
                    <span>{getImageBaseUrlDescription(state.imageModel.provider)}</span>
                  </div>
                  <input
                    type="text"
                    value={state.imageModel.base_url || ''}
                    placeholder={state.imageModel.provider === 'custom' ? 'https://api.example.com/v1' : state.imageModel.provider === 'comfyui' ? 'http://127.0.0.1:8188' : imageProviderDefaults[state.imageModel.provider].base_url}
                    onChange={(event) => updateImageModelConfig({ base_url: event.target.value }, { clearModels: true })}
                    disabled={state.imageModel.provider !== 'custom' && state.imageModel.provider !== 'comfyui'}
                  />
                </label>
                {state.imageModel.provider !== 'comfyui' && (
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>API Key</strong>
                    <span>{getImageApiKeyDescription(state.imageModel.provider)}</span>
                  </div>
                  <InputWithAction
                    type="password"
                    value={state.imageModel.api_key}
                    placeholder="请输入生图服务 API Key"
                    onChange={(event) => updateImageModelConfig({ api_key: event.target.value }, { clearModels: true })}
                    actionLabel="获取"
                    actionTitle="打开当前生图服务商的 API Key 获取页面"
                    onAction={() => { void openImageProviderApiKeyPage(); }}
                  />
                </label>
                )}
                {state.imageModel.provider === 'comfyui' && (
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>工作流 JSON</strong>
                    <span>{getImageModelDescription(state.imageModel.provider)}</span>
                  </div>
                  <textarea
                    rows={6}
                    value={state.imageModel.comfyui_workflow || ''}
                    placeholder={getImageModelPlaceholder(state.imageModel.provider)}
                    onChange={(event) => updateImageModelConfig({ comfyui_workflow: event.target.value })}
                  />
                </label>
                )}
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>模型名称</strong>
                    <span>{state.imageModel.provider === 'comfyui' ? 'ComfyUI 由工作流决定模型，无需填写模型名称' : getImageModelDescription(state.imageModel.provider)}</span>
                  </div>
                  <div className="settings-control-with-action">
                    {state.imageModel.provider !== 'comfyui' && (imageModels.length > 0 ? (
                      <select
                        value={state.imageModel.model_name}
                        onChange={(event) => updateImageModelConfig({ model_name: event.target.value })}
                      >
                        {imageModels.map((model) => <option value={model} key={model}>{model}</option>)}
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={state.imageModel.model_name}
                        placeholder={getImageModelPlaceholder(state.imageModel.provider)}
                        onChange={(event) => updateImageModelConfig({ model_name: event.target.value })}
                      />
                    ))}
                    {state.imageModel.provider !== 'comfyui' && (
                    <button
                      type="button"
                      className="inline-action"
                      onClick={fetchImageModels}
                      disabled={loadingModels === 'image'}
                    >
                      {loadingModels === 'image' && <InlineSpinner />}
                      {loadingModels === 'image' ? '获取中' : '获取'}
                    </button>
                    )}
                    <button type="button" className="inline-action" onClick={testImageConfig} disabled={testingImageModel}>
                      {testingImageModel && <InlineSpinner />}
                      {testingImageModel ? '测试中' : '测试'}
                    </button>
                  </div>
                </label>
              </>
            )}
          </div>

          {state.imageModel.provider === 'official' ? (
            <OfficialApiPanel
              tab={officialApiTab}
              onTabChange={setOfficialApiTab}
              modelControls={(
                <div className="settings-row">
                  <div className="settings-row-copy"><strong>模型类型</strong></div>
                  <div className="settings-control-with-action">
                    <span>性价比优先</span>
                    <button type="button" className="inline-action" onClick={testImageConfig} disabled={testingImageModel}>
                      {testingImageModel && <InlineSpinner />}
                      {testingImageModel ? '测试中' : '测试'}
                    </button>
                  </div>
                </div>
              )}
            />
          ) : (
            <>
              <div className="settings-group-title">高级参数</div>
              <div className="settings-list">
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>图片尺寸</strong>
                    <span>{state.imageModel.provider === 'google-ai-studio'
                      ? '使用 Google AI Studio 官方 imageSize 枚举'
                      : state.imageModel.provider === 'comfyui'
                        ? '尺寸会注入工作流的 Latent 节点（宽×高）'
                        : state.imageModel.provider === 'agnes' && state.imageModel.model_name === 'agnes-image-2.1-flash'
                          ? 'Agnes Image 2.1 Flash 使用 1K 至 4K 尺寸档位'
                          : state.imageModel.provider === 'agnes'
                            ? 'Agnes Image 2.0 Flash 使用官方支持的具体尺寸'
                            : '使用 OpenAI Image API 官方常用尺寸枚举'}</span>
                  </div>
                  <select
                    value={state.imageModel.image_size}
                    onChange={(event) => updateImageModelConfig({ image_size: event.target.value as ImageModelSize })}
                  >
                    {!currentImageSizeSupported && (
                      <option value={state.imageModel.image_size} disabled>
                        {state.imageModel.image_size}（当前模型不支持，请重新选择）
                      </option>
                    )}
                    {currentImageSizeOptions.map((option) => (
                      <option value={option.value} key={option.value}>{option.label}</option>
                    ))}
                  </select>
                </label>
                {state.imageModel.provider === 'agnes' && state.imageModel.model_name === 'agnes-image-2.1-flash' && (
                  <label className="settings-row">
                    <div className="settings-row-copy">
                      <strong>图片宽高比</strong>
                      <span>与 1K 至 4K 尺寸档位配合使用</span>
                    </div>
                    <select
                      value={state.imageModel.image_ratio || '1:1'}
                      onChange={(event) => updateImageModelConfig({ image_ratio: event.target.value as ImageModelRatio })}
                    >
                      {agnesImageRatioOptions.map((option) => (
                        <option value={option.value} key={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>并发上限</strong>
                    <span>全局生图 AI 请求同时执行的最大数量，超出后自动排队</span>
                  </div>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={state.imageModel.concurrency_limit}
                    placeholder="2"
                    onChange={(event) => updateImageModelConfig({ concurrency_limit: parseImageConcurrencyLimitInput(event.target.value) })}
                  />
                </label>
                {state.imageModel.provider !== 'comfyui' && (
                <label className="settings-row">
                  <div className="settings-row-copy">
                    <strong>请求方式</strong>
                    <span>{state.imageModel.provider === 'agnes'
                      ? 'Agnes 生图接口使用普通请求'
                      : '流式请求只影响后端调用方式，应用仍等待完整图片生成后继续流程'}</span>
                  </div>
                  <select
                    value={state.imageModel.request_mode}
                    onChange={(event) => updateImageModelConfig({ request_mode: event.target.value as AiRequestMode })}
                  >
                    {aiRequestModeOptions.map((option) => (
                      <option value={option.value} key={option.value} disabled={state.imageModel.provider === 'agnes' && option.value === 'stream'}>
                        {option.label}{state.imageModel.provider === 'agnes' && option.value === 'stream' ? '（Agnes 不支持）' : ''}
                      </option>
                    ))}
                  </select>
                </label>
                )}
                {state.imageModel.provider === 'volcengine' && (
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <strong>去除AI生成水印</strong>
                    <span>开启后生成的图片右下角不再添加“AI 生成”标识；请确保使用场景符合 AI 内容标识要求</span>
                  </div>
                  <div className="settings-action-cell">
                    <AppSwitch aria-label="去除AI生成水印" checked={state.imageModel.image_watermark === false} onCheckedChange={(checked) => updateImageModelConfig({ image_watermark: !checked })} />
                  </div>
                </div>
                )}
              </div>
            </>
          )}
          {imageTestPreview && (
            <div className="image-test-preview">
              <div>
                <strong>{imageTestPreview.title}</strong>
                <span>用于确认当前生图配置可用</span>
              </div>
              <img src={imageTestPreview.src} alt="生图模型测试结果" />
            </div>
          )}
        </section>
      )}

      {activeTab === 'components' && (
        <section className="settings-page-section">
          <div className="settings-group-title">文件解析</div>
          <div className="settings-list">
            <label className="settings-row">
              <div className="settings-row-copy">
                <strong>文件解析方式</strong>
                <span>
                  优先使用本地解析，复杂扫描件可尝试 MinerU 精准解析 API
                  <DetailHelpLink title="文件解析方式说明" label="查看介绍">
                    <div className="parser-help-dialog">
                      <p className="parser-help-note">
                        招标文件大多数是 Word 或 Word 导出的带文字层 PDF，本地解析可以适应 95% 以上的情况；如果解析失败，再尝试 MinerU 精准解析 API。
                      </p>
                      <div className="parser-help-table-wrap">
                        <table className="parser-help-table">
                          <thead>
                            <tr>
                              <th scope="col">对比项</th>
                              {parserOptions.map((option) => (
                                <th scope="col" className={`parser-help-col-${option.tone}`} key={option.title}>
                                  <strong>{option.title}</strong>
                                  <span>{option.badge}</span>
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            <tr>
                              <th scope="row">说明</th>
                              {parserOptions.map((option) => (
                                <td key={`${option.title}-summary`}>{option.summary}</td>
                              ))}
                            </tr>
                            {parserOptions[0].items.map(([label], rowIndex) => (
                              <tr key={label}>
                                <th scope="row">{label}</th>
                                {parserOptions.map((option) => (
                                  <td key={`${option.title}-${label}`}>{option.items[rowIndex][1]}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </DetailHelpLink>
                </span>
              </div>
              <select
                value={state.components.file_parser.provider}
                onChange={(event) => setState((prev) => ({
                  ...prev,
                  components: {
                    ...prev.components,
                    file_parser: {
                      ...prev.components.file_parser,
                      provider: event.target.value as FileParserProvider,
                    },
                  },
                }))}
              >
                {fileParserProviders.map((provider) => (
                  <option value={provider.value} key={provider.value}>{provider.label}</option>
                ))}
              </select>
            </label>
            {state.components.file_parser.provider === 'mineru-accurate-api' && (
              <label className="settings-row">
                <div className="settings-row-copy">
                  <strong>MinerU Token</strong>
                  <span>仅精准解析 API 需要 Token；轻量解析和本地解析无需填写</span>
                </div>
                <input
                  type="password"
                  value={state.components.file_parser.mineru_token || ''}
                  placeholder="请输入 MinerU Token"
                  onChange={(event) => setState((prev) => ({
                    ...prev,
                    components: {
                      ...prev.components,
                      file_parser: {
                        ...prev.components.file_parser,
                        mineru_token: event.target.value,
                      },
                    },
                  }))}
                />
              </label>
            )}
          </div>

          <div className="settings-group-title">本地转图组件</div>
          <div className="settings-list">
            <label className="settings-row">
              <div className="settings-row-copy">
                <strong>Mermaid 转换并发量</strong>
                <span>同时本地渲染 Mermaid 图的最大任务数，默认 5</span>
              </div>
              <input
                type="number"
                min={MIN_COMPONENT_CONCURRENCY_LIMIT}
                max={MAX_COMPONENT_CONCURRENCY_LIMIT}
                value={state.components.mermaid_concurrency_limit}
                onChange={(event) => setState((prev) => ({
                  ...prev,
                  components: {
                    ...prev.components,
                    mermaid_concurrency_limit: parseComponentConcurrencyLimitInput(event.target.value),
                  },
                }))}
              />
            </label>
            <label className="settings-row">
              <div className="settings-row-copy">
                <strong>HTML 转换并发量</strong>
                <span>同时本地截取 HTML 配图的最大任务数，默认 5</span>
              </div>
              <input
                type="number"
                min={MIN_COMPONENT_CONCURRENCY_LIMIT}
                max={MAX_COMPONENT_CONCURRENCY_LIMIT}
                value={state.components.html_concurrency_limit}
                onChange={(event) => setState((prev) => ({
                  ...prev,
                  components: {
                    ...prev.components,
                    html_concurrency_limit: parseComponentConcurrencyLimitInput(event.target.value),
                  },
                }))}
              />
            </label>
          </div>

          <div className="settings-group-title">Jev</div>
          <div className="settings-list">
            <div className="settings-row">
              <label className="settings-row-copy" htmlFor="jev-base-url"><strong>Base URL</strong></label>
              <InputWithAction
                id="jev-base-url"
                type="text"
                value={state.components.jev_base_url}
                disabled={testingJev}
                onChange={(event) => setState((prev) => ({
                  ...prev,
                  components: { ...prev.components, jev_base_url: event.target.value },
                }))}
                actionLabel="重置"
                actionDisabled={testingJev || state.components.jev_base_url === jevDefaults.baseUrl}
                onAction={() => setState((prev) => ({
                  ...prev,
                  components: { ...prev.components, jev_base_url: jevDefaults.baseUrl },
                }))}
              />
            </div>
            <div className="settings-row">
              <label className="settings-row-copy" htmlFor="jev-model-name"><strong>模型名称</strong></label>
              <InputWithAction
                id="jev-model-name"
                type="text"
                value={state.components.jev_model_name}
                disabled={testingJev}
                onChange={(event) => setState((prev) => ({
                  ...prev,
                  components: { ...prev.components, jev_model_name: event.target.value },
                }))}
                actionLabel="重置"
                actionDisabled={testingJev || state.components.jev_model_name === jevDefaults.modelName}
                onAction={() => setState((prev) => ({
                  ...prev,
                  components: { ...prev.components, jev_model_name: jevDefaults.modelName },
                }))}
              />
            </div>
            <div className="settings-row">
              <label className="settings-row-copy" htmlFor="jev-api-key"><strong>API Key</strong></label>
              <div className="settings-control-with-action is-single-action">
                <InputWithAction
                  id="jev-api-key"
                  type="password"
                  value={state.components.jev_api_key}
                  placeholder="请输入 Jev API Key"
                  disabled={testingJev}
                  onChange={(event) => setState((prev) => ({
                    ...prev,
                    components: { ...prev.components, jev_api_key: event.target.value },
                  }))}
                  actionLabel="获取"
                  onAction={openJevApiKeyPage}
                />
                <button
                  type="button"
                  className="inline-action"
                  onClick={testJevConfig}
                  disabled={testingJev || !state.components.jev_api_key.trim()}
                >
                  {testingJev && <InlineSpinner />}
                  {testingJev ? '测试中' : '测试'}
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {activeTab === 'agent' && (
        <section className="settings-page-section">
          <div className="settings-group-title">智能体</div>
          <div className="settings-list">
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>当前智能体</strong>
                <span>客户端所有智能体任务固定由 Pi Agent 执行。</span>
              </div>
              <span className="settings-readonly-value">Pi Agent</span>
            </div>
          </div>

          <div className="settings-group-title">自动确认</div>
          <div className="settings-list">
            <label className="settings-row">
              <div className="settings-row-copy">
                <strong>自动采用推荐方案</strong>
                <span>开启后，需要确认的弹窗会倒计时 8 秒；期间未修改选项或手动提交时，自动执行默认方案。</span>
              </div>
              <AppSwitch checked={agentAutoAnswerDraft} onCheckedChange={(checked) => setAgentAutoAnswerDraft(checked)} />
            </label>
          </div>

          <div className="settings-group-title">智能体自检</div>
          <div className={`agent-self-check-status is-${agentSelfCheckStatus}`}>
            <div>
              <strong>自检状态</strong>
              <span>{currentAgentSelfCheckStatus.description}</span>
            </div>
            <em>{currentAgentSelfCheckStatus.label}</em>
          </div>
          <div className="settings-list">
            <div className="settings-row">
              <div className="settings-row-copy">
                <strong>运行自检</strong>
                <span>检查 Pi Agent 的模型普通/流式/工具调用、本地 AI Proxy、运行环境、工具和输出链路；失败时自动诊断并尝试安全修复。</span>
              </div>
              <div className="settings-action-cell">
                <button type="button" className="inline-action" onClick={runAgentSelfCheck} disabled={agentSelfCheckStatus === 'checking'}>
                  {agentSelfCheckStatus === 'checking' && <InlineSpinner />}
                  {agentSelfCheckStatus === 'checking' ? '自检中' : '自检'}
                </button>
              </div>
            </div>
          </div>
          {agentSelfCheckResult && (
            <div className={`agent-self-check-result is-${agentSelfCheckResult.success ? 'normal' : agentSelfCheckResult.status === 'busy' ? 'busy' : 'error'}`}>
              <div className="agent-self-check-result-head">
                <div>
                  <strong>{agentSelfCheckResult.runtime_name}：{agentSelfCheckResult.success ? agentSelfCheckResult.repaired ? '自检通过（已自动修复）' : '自检通过' : agentSelfCheckResult.status === 'busy' ? '自检跳过' : '自检失败'}</strong>
                  <span>{agentSelfCheckResult.message}</span>
                </div>
                <div className="agent-self-check-result-actions">
                  <small>{agentSelfCheckResult.duration_ms ? `${Math.round(agentSelfCheckResult.duration_ms / 1000)} 秒` : agentSelfCheckResult.checked_at}</small>
                  <button type="button" className="inline-action" onClick={exportAgentSelfCheckReport} disabled={exportingAgentSelfCheckReport}>
                    {exportingAgentSelfCheckReport && <InlineSpinner />}
                    {exportingAgentSelfCheckReport ? '导出中' : '导出报告'}
                  </button>
                </div>
              </div>
              {agentSelfCheckResult.steps.length > 0 && (
                <div className="agent-self-check-steps">
                  {agentSelfCheckResult.steps.map((step) => (
                    <div className={`agent-self-check-step is-${step.status}`} key={step.id}>
                      <strong>{step.label}</strong>
                      <span>{step.message || step.status}</span>
                    </div>
                  ))}
                </div>
              )}
              {agentSelfCheckResult.sections.map((section) => {
                const sectionMeta = agentDiagnosticStatusMeta[section.status];
                return (
                  <div className={`agent-diagnostic-section is-${section.status}`} key={section.id}>
                    <div className="agent-diagnostic-section-head">
                      <div>
                        <strong>{section.title}</strong>
                        <span>{section.summary || sectionMeta.description}</span>
                      </div>
                      <em>{sectionMeta.label}</em>
                    </div>
                    {Boolean(section.details?.length) && (
                      <div className="agent-diagnostic-detail-grid">
                        {section.details?.map((item) => (
                          <div key={`${section.id}-${item.label}`}>
                            <span>{item.label}</span>
                            <strong title={item.value}>{item.value || '-'}</strong>
                          </div>
                        ))}
                      </div>
                    )}
                    {Boolean(section.items?.length) && (
                      <div className="agent-tool-check-grid">
                        {section.items?.map((item) => {
                          const itemMeta = agentDiagnosticStatusMeta[item.status];
                          return (
                            <div className={`agent-tool-check-item is-${item.status}`} key={item.id} title={item.detail || item.message}>
                              <div>
                                <strong>{item.label}</strong>
                                <em>{itemMeta.label}</em>
                              </div>
                              <span>{item.message || itemMeta.description}</span>
                              {item.detail && <small>{item.detail}</small>}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
              <pre>{agentSelfCheckResult.detail_text}</pre>
            </div>
          )}
        </section>
      )}

      {activeTab === 'about' && (
        <section className="settings-page-section about-section">
          <div className="about-overview">
            <article className="about-update-card">
              <div className="about-card-head">
                <span>自动更新</span>
                <strong>当前版本 {appVersion || '...'}</strong>
              </div>
              <p>{updateStatusText}</p>
              <div className="about-update-actions">
                <button
                  type="button"
                  className="update-button"
                  disabled={updateBusy}
                  onClick={() => {
                    if (updateStatus === 'downloaded') {
                      void installDownloadedUpdate();
                      return;
                    }
                    void checkForUpdates();
                  }}
                >
                  {updateStatus === 'downloaded' ? '安装并重启' : updateBusy ? '检查中...' : '检查更新'}
                </button>
                <button
                  type="button"
                  className="about-changelog-link"
                  onClick={() => setChangelogOpen(true)}
                >
                  {changelogUnread ? <span className="about-changelog-dot" aria-hidden="true" /> : null}
                  查看更新日志
                </button>
              </div>
            </article>
            <article className="about-info-card about-links-card">
              <span>信息与授权</span>
              <ul className="about-links-list">
                <li className="about-links-item">
                  <span className="about-links-label">GitHub 仓库</span>
                  <a
                    className="about-links-value is-link"
                    href="https://github.com/FB208/OpenBidKit_Yibiao"
                    target="_blank"
                    rel="noreferrer"
                  >
                    FB208/OpenBidKit_Yibiao
                  </a>
                </li>
                <li className="about-links-item">
                  <span className="about-links-label">使用文档</span>
                  <a
                    className="about-links-value is-link"
                    href="https://wiki.agnet.top/"
                    target="_blank"
                    rel="noreferrer"
                  >
                    wiki.agnet.top
                  </a>
                </li>
                <li className="about-links-item">
                  <span className="about-links-label">客户端授权状态</span>
                  <span className={`about-links-value ${licenseStatus?.sourceTrusted ? 'is-trusted' : 'is-untrusted'}`}>
                    {licenseSourceLabel}
                  </span>
                </li>
              </ul>
              <button type="button" className="about-links-activate" onClick={() => setOfflineLicenseDialogOpen(true)}>
                离线激活授权
              </button>
            </article>
          </div>
          <div className="privacy-statement">
            <div className="privacy-statement-head">
              <span>Privacy</span>
              <strong>隐私声明</strong>
              <p>本工具尽量把数据处理留在本机和你自行选择的服务商之间，只保留运行所必需的最少信息。</p>
            </div>
            <div className="privacy-list">
              <article className="privacy-item">
                <span>01</span>
                <strong>你的业务数据不会被我收集</strong>
                <p>应用不会上传、收集或保存你配置的 API Key、导入的招标文件、解析后的文档内容、生成的方案正文、导出文件或其他业务结果。</p>
              </article>
              <article className="privacy-item">
                <span>02</span>
                <strong>线上 AI 请求只发送给你配置的服务商</strong>
                <p>当你使用 OpenAI 兼容接口、MinerU 或其他线上 API 时，应用会把完成任务所需的内容发送给你自行配置的服务商。这是实现文档解析、内容生成、模型测试等功能的必要步骤；这些请求不经过我的服务器，我也不会额外留存任何请求内容或生成结果。</p>
              </article>
              <article className="privacy-item">
                <span>03</span>
                <strong>匿名埋点只用于了解功能使用情况</strong>
                <p>为了判断开源项目是否有人使用、哪些功能更常用，应用会把匿名页面访问和功能使用次数上报到 Cloudflare。统计不包含文档内容、文件名、本地路径、API Key、用户输入、生成结果或任何可还原业务内容的信息。</p>
              </article>
            </div>
          </div>
        </section>
      )}
      </div>
      <AppDialog
        open={contextLengthDialogOpen}
        title="上下文长度设置提醒"
        description={<>建议设置文本模型的<strong>上下文长度限制</strong>；如果不清楚如何设置，可点击“<strong>自动填充高级参数</strong>”。</>}
        preventClose
        actions={
          <>
            <button type="button" className="secondary-action" onClick={() => resolveContextLengthReminder(true)}>
              继续离开
            </button>
            <button type="button" className="primary-action" onClick={() => resolveContextLengthReminder(false)}>
              前往设置
            </button>
          </>
        }
      />
      <OfflineLicenseActivationDialog
        open={offlineLicenseDialogOpen}
        onOpenChange={setOfflineLicenseDialogOpen}
        onActivated={setLicenseStatus}
      />
      <ChangelogDialog
        open={changelogOpen}
        onOpenChange={setChangelogOpen}
        onLoaded={markChangelogSeen}
      />
      {storageDialogOpen && <StorageSpaceDialog onClose={() => setStorageDialogOpen(false)} />}
      <FloatingToolbar groups={settingsToolbarGroups} label="设置保存工具条" />
    </div>
  );
}

export default SettingsPage;
