export type TextModelProvider = 'official' | 'jinlong' | 'volcengine' | 'deepseek' | 'minimax' | 'minimax-cn' | 'agnes' | 'custom';
export type AiRequestMode = 'normal' | 'stream';
export type UpdateChannel = 'github' | 'cloudflare' | 'atomgit';

export interface TextModelConfig {
  api_key: string;
  base_url: string;
  model_name: string;
  multimodal_enabled: boolean;
  reasoning_effort: string;
  context_length_limit: number;
  output_token_limit: number;
  concurrency_limit: number;
  temperature_enabled: boolean;
  temperature: number;
  request_mode: AiRequestMode;
}

export type TextModelProfiles = Record<TextModelProvider, TextModelConfig>;

export interface AiConfig extends TextModelConfig {
  text_model_provider: TextModelProvider;
  text_model_profiles: TextModelProfiles;
}

export interface ConfigSaveResult {
  success: boolean;
  message: string;
  config_path?: string;
}

export interface ModelListResult {
  success: boolean;
  message: string;
  models: string[];
}

export interface ImageModelTestResult {
  success: boolean;
  message: string;
  image_url?: string;
  image_data?: string;
  mime_type?: string;
}

export type ImageModelProvider = 'official' | 'jinlong' | 'volcengine' | 'google-ai-studio' | 'agnes' | 'custom' | 'comfyui';
export type ImageModelStatus = 'untested' | 'available' | 'unavailable';
export type ImageModelSize = 'auto' | '512' | '1K' | '2K' | '3K' | '4K' | '1024x768' | '1024x1024' | '768x1024' | '1536x1024' | '1024x1536' | '2048x2048' | '2048x1152' | '3840x2160' | '2160x3840';
export type ImageModelRatio = '1:1' | '3:4' | '4:3' | '16:9' | '9:16' | '2:3' | '3:2' | '21:9';

export interface ImageModelConfig {
  provider: ImageModelProvider;
  base_url?: string;
  api_key: string;
  model_name: string;
  image_size: ImageModelSize;
  image_ratio?: ImageModelRatio;
  image_watermark?: boolean;
  request_mode: AiRequestMode;
  concurrency_limit: number;
  comfyui_workflow?: string;
  status?: ImageModelStatus;
  tested_at?: string;
  last_error?: string;
}

export type ImageModelProfiles = Record<ImageModelProvider, ImageModelConfig>;

export type FileParserProvider = 'local' | 'mineru-accurate-api' | 'mineru-agent-api';

export interface FileParserConfig {
  provider: FileParserProvider;
  mineru_token?: string;
}

export interface ComponentsConfig {
  file_parser: FileParserConfig;
  mermaid_concurrency_limit: number;
  html_concurrency_limit: number;
  jev_base_url: string;
  jev_model_name: string;
  jev_api_key: string;
}

export interface ClientConfig extends AiConfig {
  official_api_model_type: 'cost-effective' | 'high-quality';
  image_model: ImageModelConfig;
  image_model_profiles: ImageModelProfiles;
  components: ComponentsConfig;
  agent_auto_answer_enabled?: boolean;
  update_channel?: UpdateChannel;
  gpu_hardware_acceleration_enabled?: boolean;
  gpu_hardware_acceleration_configured?: boolean;
  export_format?: import('./exportFormat').ExportFormatConfig;
  technical_plan_default_export_template_id?: string;
  developer_mode?: boolean;
  developer_token_stats_auto_open?: boolean;
  developer_agent_monitor_auto_open?: boolean;
  storage_cleanup_version?: number;
  analytics_client_id?: string;
  analytics_created_at?: string;
}

export type ModelImageInputStatus = 'supported' | 'unsupported' | 'mixed' | 'unknown';
export type ModelTemperatureStatus = 'supported' | 'unsupported' | 'mixed' | 'unknown';

export interface ModelInfoCacheEntry {
  reasoningEfforts: string[];
  context: number;
  output: number;
  inputModalities: string[];
  outputModalities: string[];
  imageInputStatus: ModelImageInputStatus;
  temperatureStatus: ModelTemperatureStatus;
  concurrencyLimit: number;
  requestMode: AiRequestMode;
  sourceCount: number;
}

export interface ModelInfoResult {
  success: boolean;
  message: string;
  modelName: string;
  model: ModelInfoCacheEntry | null;
  syncedAt: string;
}
