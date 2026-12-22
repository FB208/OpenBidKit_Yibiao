import type { ExportTemplateScope, OutlineContentMode, TechnicalPlanOutlineData as OutlineData, OutlineExpansionMode, OutlineMode, OutlineWordControlOptions } from '../../shared/types';

export type TechnicalPlanStep = 'document-analysis' | 'generation-settings' | 'bid-analysis' | 'outline-generation' | 'global-facts' | 'content-edit' | 'expand';
export type BidAnalysisMode = 'key' | 'full' | 'custom';
export type BidAnalysisTaskStatus = 'idle' | 'running' | 'success' | 'error';
export type BidSectionMode = 'single' | 'multiple';
export type BidSectionChoice = BidSectionMode | 'auto';

export interface BidAnalysisStartRequest {
  mode: BidAnalysisMode;
  selected_task_ids: string[];
  task_ids?: string[];
  force_rerun: boolean;
}

export type BidAnalysisLaunchResult =
  | { phase: 'analysis-started' | 'preparing'; taskId: string }
  | { phase: 'waiting-selection' };
export type BidSectionExtractionStatus = 'idle' | 'running' | 'success' | 'error';
export type BackgroundTaskType = 'bid-section-extraction' | 'bid-analysis' | 'outline-generation' | 'outline-adjustment' | 'outline-node-classification' | 'bid-template-extraction' | 'rule-page-compile' | 'global-facts-generation' | 'global-facts-adjustment' | 'content-generation' | 'bid-document-adjustment';
export type BackgroundTaskStatus = 'running' | 'pausing' | 'paused' | 'success' | 'error';
export type ContentGenerationSectionStatus = 'idle' | 'running' | 'success' | 'error';
export type ContentGenerationPhase = 'planning' | 'restoring' | 'generating' | 'specialized-generating' | 'sections-completed' | 'word-converting' | 'word-completed' | 'auditing' | 'table-cleaning' | 'layout-checking' | 'business-filling' | 'done';
export type ContentTableRequirement = 'none' | 'light' | 'moderate' | 'heavy';
export type SaveOutlineReason = 'sort' | 'edit' | 'delete' | 'add-root' | 'add-child' | 'replace';
export type GlobalFactsMode = 'fabricate' | 'omit' | 'placeholder';

export interface SaveOutlineRequest {
  outlineData: OutlineData;
  reason: SaveOutlineReason;
  affectedNodeIds?: string[];
}

// 目录节点在招标原文中的位置区间，供后续重新提取投标模版按 ID 查找。
export interface OutlineSourceRange {
  source?: string;
  start: number;
  end: number;
}

export type ContentImageQuantity = 0 | 10 | 20 | 30 | 40 | 50 | 60 | 70 | 80 | 90 | 100;

export interface ContentGenerationOptions {
  imageQuantity: ContentImageQuantity;
  useAiImages: boolean;
  useHtmlImages: boolean;
  codingImageOptimization: boolean;
  wordCountRepair: boolean;
  layoutCheck: boolean;
  useSingleImageLayout: boolean;
  useImageTextLayout: boolean;
  useThreeImagesLayout: boolean;
  useFourImagesLayout: boolean;
  tableRequirement: ContentTableRequirement;
}

export interface TechnicalPlanGenerationConfig {
  bidAnalysisMode: BidAnalysisMode;
  bidAnalysisSelectedTaskIds: string[];
  bidSectionMode: BidSectionMode;
  bidSectionAutoEnabled: boolean;
  outlineMode: OutlineMode;
  outlineExpansionMode: OutlineExpansionMode;
  outlineWordControlOptions: OutlineWordControlOptions;
  referenceKnowledgeDocumentIds: string[];
  globalFactsMode: GlobalFactsMode;
  exportTemplateId: string;
  exportTemplateScope: ExportTemplateScope;
  unifyHeadingNumbering: boolean;
  contentGenerationOptions: ContentGenerationOptions;
}

export interface ContentGenerationProgressItem {
  status: 'pending' | 'running' | 'generating' | 'rendering' | 'success' | 'error' | 'needs_repair' | 'cancelled';
  kind?: 'ai' | 'html' | 'svg';
  source_ready?: boolean;
  source_file?: string;
  asset_ref?: string;
}

export interface ContentGenerationWorkflowProgress {
  phase: ContentGenerationPhase;
  round: number;
  step: string;
  label: string;
  started_at: string;
  activity: string;
  steps: Record<string, { items: Record<string, ContentGenerationProgressItem>; unit?: string; total?: number; done?: boolean }>;
}

export interface ContentGenerationProgressDetail {
  mode: 'full' | 'html' | 'html-single' | 'correction' | 'business';
  phase: ContentGenerationPhase;
  phase_label: string;
  phase_progress: number;
  completed: number;
  total: number;
  step: string;
  step_label: string;
  unit?: string;
  failed?: number;
  running?: number;
  pending?: number;
  cancelled?: number;
  indeterminate?: boolean;
  // Agent 分批派发的编辑类步骤没有程序可知的总数，只展示累计完成数。
  cumulative?: boolean;
  started_at?: string;
  activity?: string;
  detail_text?: string;
  done?: boolean;
}

export interface BackgroundTaskState {
  task_id: string;
  type: BackgroundTaskType;
  status: BackgroundTaskStatus;
  progress: number;
  progress_detail?: ContentGenerationProgressDetail;
  logs: string[];
  started_at: string;
  updated_at: string;
  error?: string;
  stats?: {
    adjustment?: {
      origin?: 'user' | 'export';
      requirement?: string;
      section_ids?: string[];
      phase?: string;
      summary?: string;
      failure_id?: string;
      changed_node_ids?: string[];
      content_revision?: string;
      rule_page_recompile?: boolean;
      export_verified?: boolean;
      warnings?: string[];
    };
    agent?: {
      task_key: string;
      run_id: string;
      status: 'created' | 'running' | 'success' | 'interrupted' | 'error';
      phase?: 'initial-outline' | 'score-planning' | 'leaf_allocation' | 'children_generation' | 'leaf_adjustment' | 'leaf_final_decision' | 'outline_review_compaction' | 'outline_review' | 'completed' | string;
      agent_connection?: 'idle' | 'running';
      session_file?: string;
      resume_payload?: {
        reference_knowledge_document_ids?: string[];
        outline_mode?: OutlineMode;
        outline_expansion_mode?: OutlineExpansionMode;
        word_control_options?: OutlineWordControlOptions;
        no_technical_score_mode?: boolean;
      };
    };
    format_sources?: Record<string, OutlineSourceRange>;
    no_format_node_ids?: string[];
    /** 目录生成时并行的投标模版提取；status=error 时目录已保存，模版需在“下一步”时重新提取。 */
    template_agent?: {
      task_key: string;
      run_id: string;
      status: 'running' | 'success' | 'skipped' | 'error' | 'interrupted' | string;
      phase?: string;
      agent_connection?: 'idle' | 'running';
      field_count?: number;
      error?: string;
      session_id?: string;
      session_file?: string;
    };
    outline?: {
      phase: 'generating' | 'reviewing' | 'word-adjusting' | 'second-review' | 'done';
      current_leaf_count: number;
      target_leaf_count?: number | null;
      leaf_counts_by_mode?: Partial<Record<OutlineContentMode, number>>;
      minimum_leaf_count?: number;
      maximum_leaf_count?: number;
      word_adjustment_attempts: number;
      word_adjustment_warning?: string;
      word_adjustment_warning_kind?: 'leaf-count' | 'quality';
    };
    content?: {
      phase: ContentGenerationPhase;
      planning_total: number;
      planning_completed: number;
      restoration_total?: number;
      restoration_completed?: number;
      /** 原方案还原保存后按原文可读字数统计，不代表扩写后的内容保留率。 */
      original_restoration?: {
        source_hash: string;
        total_words: number;
        restored_words: number;
        total_images: number;
        restored_images: number;
        rate: number | null;
      };
      generation_total: number;
      generation_completed: number;
      /** 已有非空 HTML 的小节，仅用于预览展示，不代表正式流程完成。 */
      preview_ready_section_ids?: string[];
      generated_html_words?: number;
      generated_html_workspace?: string;
      word_conversion_total?: number;
      word_conversion_completed?: number;
      output_progress?: ContentGenerationProgressDetail;
      workflow_progress?: ContentGenerationWorkflowProgress;
      minimum_words?: number;
      maximum_words?: number;
      section_words?: number;
      current_words?: number;
      consistency_status?: '' | 'extracting' | 'running' | 'completed';
      consistency_extract_completed?: number;
      consistency_extract_total?: number;
      consistency_summary?: string;
      consistency_remaining_issues?: string[];
      table_cleanup_total?: number;
      table_cleanup_completed?: number;
      layout_status?: 'checking' | 'supplementing' | 'rechecking' | 'completed';
      layout_total?: number;
      layout_completed?: number;
      developer_stage_gate?: ContentGenerationPhase;
      business_fill?: BusinessTemplateFillState;
      rule_page?: RulePageState;
    };
  };
}

export interface BidAnalysisTaskState {
  id: string;
  label: string;
  status: BidAnalysisTaskStatus;
  content: string;
  error?: string;
}

export type BidAnalysisTasks = Record<string, BidAnalysisTaskState>;

export interface GlobalFactGroupState {
  id: string;
  title: string;
  content: string;
  updated_at?: string;
}

export interface ContentGenerationSectionState {
  id: string;
  title: string;
  status: ContentGenerationSectionStatus;
  content: string;
  error?: string;
  updated_at?: string;
}

export type ContentGenerationSections = Record<string, ContentGenerationSectionState>;

export type ContentIllustrationKind = 'ai' | 'html' | 'svg';

export interface ContentGenerationPlanData {
  writing_focus?: string;
  /** 小节配图适配性，0-10 分，目前仅供正文编排记录。 */
  image_suitability_score: number;
  /** 编排后由程序按全文评分和配图比例决定是否参与新增配图。 */
  image_needed: boolean;
  knowledge: {
    item_ids: string[];
  };
  table: {
    needed: boolean;
    purpose: string;
  };
  original_material?: {
    restored: boolean;
    optimized: boolean;
    source_hash: string;
    /** 原文件行号从 1 开始，包含首尾；不同小节的范围不可重叠。 */
    source_ranges: { start_line: number; end_line: number }[];
    restored_words: number;
    restored_at?: string;
    optimized_at?: string;
  };
}

export interface ContentGenerationPlanState {
  plan_version: number;
  plan: ContentGenerationPlanData;
  table_requirement?: 'none' | 'light' | 'moderate' | 'heavy';
  updated_at?: string;
}

export type ContentGenerationPlans = Record<string, ContentGenerationPlanState>;

/** 规则和页码编制状态：正文生成时与商务模版填写并行，或在正文页“重新编制”时单独运行。 */
export interface RulePageState {
  phase: 'compiling' | 'rendering' | 'completed';
  status: 'running' | 'paused' | 'interrupted' | 'error' | 'success';
  table_count: number;
  row_count: number;
  unresolved: Array<{ label: string; reason: string }>;
  error?: string | null;
  updated_at?: string;
}

/** 商务模版填写副流程状态，统计以填写项为单位（同名字段或表格单元格）。 */
export interface BusinessTemplateFillState {
  phase: 'filling' | 'reviewing' | 'rendering' | 'completed';
  status: 'running' | 'paused' | 'interrupted' | 'error' | 'success' | 'skipped_missing_fact';
  field_count: number;
  filled_count: number;
  manual_count: number;
  unresolved: Array<{ label: string; reason: string }>;
  /** 逐行清单表中未使用、已留空的行数。 */
  blank_row_count?: number;
  /** 连续修复无改善后按原样放行的质量问题。 */
  accepted_issues?: string[];
  error?: string | null;
  /** 等待确认字段值时自动确认的截止时间。 */
  auto_answer_at?: string;
  /** 字段值由用户确认还是自动确认。 */
  confirmed_by?: 'user' | 'auto';
  updated_at?: string;
}

/** 商务模版确认弹窗中的一个填写项：同名字段合并，逐行清单表按表格和行号区分。 */
export interface BusinessFillReviewUnit {
  key: string;
  name: string;
  /** choice 为勾选项（可多选），select 为择一（只选一项，填写后原文换成选中项）。 */
  kind: 'text' | 'choice' | 'select' | 'attachment';
  fill_by: 'ai' | 'manual';
  /** 该填写项展开到的模版字段，同名字段在版式中的多处位置共用一个值。 */
  field_ids: string[];
  /** 签字、签章、手印、盖章位置，只能线下处理。 */
  signature?: boolean;
  /** 字段描述的对象。 */
  subject?: string;
  /** 所在章节与表格标题。 */
  section?: string;
  instruction?: string;
  options?: string[];
  table_id?: string;
  row?: number;
  /** 可重复条目中的填写项：table_id 为条目清单 id，row 为第几条。 */
  entry?: boolean;
  /** 填写 Agent 声明的联动：随来源填写项同值（same）或为其金额大写（uppercase），弹窗中只读。 */
  link?: { key: string; form: 'same' | 'uppercase'; source_name: string };
  value?: string;
  selected?: string[];
  image_id?: string;
  blank?: boolean;
  unresolved_reason?: string;
}

/** 资信库图片选项，group 为所属记录。 */
export interface BusinessFillReviewImage {
  image_id: string;
  group: string;
  label: string;
  name: string;
  asset_url: string;
}

/** 商务模版版式片段：文字（可带加粗、下划线）、行内字段、换行或制表位。 */
export interface BusinessFillLayoutSegment {
  text?: string;
  bold?: boolean;
  underline?: boolean;
  field_id?: string;
  break?: boolean;
  tab?: boolean;
}

export interface BusinessFillLayoutCell {
  col_span?: number;
  row_span?: number;
  /** 只在单元格显式去掉四边边框时为 false。 */
  borders?: boolean;
  blocks: BusinessFillLayoutBlock[];
}

/** 商务模版版式块：段落、表格或块级字段控件；缩进以 em 计，size 为磅值。 */
export interface BusinessFillLayoutBlock {
  type: 'paragraph' | 'table' | 'field';
  index?: number;
  align?: 'center' | 'right' | 'justify';
  indent?: { first_line?: number; left?: number };
  heading?: boolean;
  label?: string;
  size?: number;
  segments?: BusinessFillLayoutSegment[];
  columns?: number[];
  borders?: boolean;
  rows?: Array<{ cells: BusinessFillLayoutCell[] }>;
  field_id?: string;
  blocks?: BusinessFillLayoutBlock[];
}

/** 商务模版章节；auto_fill 为 false 时章节字段由用户人工填写；attached_to 为附在其他小节后的商务生成模板所挂小节的“编号 标题”。 */
export interface BusinessFillReviewChapter {
  id?: string;
  title: string;
  auto_fill: boolean;
  attached_to?: string;
  blocks: BusinessFillLayoutBlock[];
}

export interface BusinessFillReview {
  units: BusinessFillReviewUnit[];
  /** 规则和页码编制的字段，只读显示。 */
  rule_field_ids?: string[];
  images: BusinessFillReviewImage[];
  /** 正文默认字号（磅）。 */
  base_size: number;
  chapters: BusinessFillReviewChapter[];
}

/** 投标模版与当前目录不一致的非 AI 叶子；auto_fill 为当前处理方式对应的字段是否自动填写，rule_page 为是否规则和页码。 */
export interface BidTemplateInspectionItem {
  id: string;
  number: string;
  title: string;
  auto_fill: boolean;
  rule_page: boolean;
}

/** “下一步”前的投标模版核对：added 为模版缺少的章节，changed 为填写方式已变化的章节。 */
export interface BidTemplateInspection {
  added: BidTemplateInspectionItem[];
  changed: BidTemplateInspectionItem[];
}

/** 用户确认的填写项值，空值不提交。 */
export interface BusinessFillReviewValue {
  key: string;
  value?: string;
  selected?: string[];
  image_id?: string;
}

/** 确认弹窗提交的字段值（含商务生成模板的字段）。 */
export interface BusinessFillReviewSubmission {
  values: BusinessFillReviewValue[];
}

export interface PlannedTaskState {
  taskId: string;
  kind: 'category' | 'fixed-flow';
  label: string;
  ruleSource: 'builtin' | 'specialized-guide';
  ruleId: string;
  executorType: 'agent' | 'tool';
  outputKind: 'section-html' | 'business-template' | 'rule-table' | 'none';
  targetNodeIds: string[];
  dependsOnTaskIds: string[];
  strictDependsOnTaskIds?: string[];
  requiredFacts: string[];
  producedFacts: string[];
  status: 'pending' | 'running' | 'waiting_review' | 'success' | 'error' | 'skipped_missing_fact' | 'skipped_upstream_error';
  sessionStarted?: boolean;
  currentStage?: string;
  completedNodeIds: string[];
  failedNodes: Array<{ nodeId: string; error: string }>;
  error: string | null;
}

export interface RuntimeFactEntry {
  status: 'ready' | 'placeholder';
  value: string;
  uppercase?: string;
  cents?: number | null;
  source?: 'generated' | 'uploaded' | 'placeholder';
  sourceNodeId?: string;
  updatedAt: string;
}

export interface ContentGenerationRuntimeState {
  version?: number;
  mode?: 'normal' | 'single-section' | 'rule-page-only';
  restored_original_source_hash?: string;
  tasks?: PlannedTaskState[];
  runtimeFacts?: Record<string, RuntimeFactEntry>;
  /** 独立调整修改正式文件后使技术、商务预览同时失效。 */
  content_revision?: string;
  /** 已确认的 HTML 实际字数，按稳定小节 ID 保存，不保存 HTML 正文。 */
  section_words?: Record<string, number>;
  /** HTML 位于 Agent 会话目录；Word 文件相对于独立的业务输出目录。 */
  html_output?: {
    workspace_dir: string;
    word_output_dir: string;
    word_sections: Array<{ section_id: string; file: string }>;
  };
  generation_started?: boolean;
  direct_generation_item_ids?: string[];
  pending_item_ids?: string[];
  phase?: string;
  touched_item_ids?: string[];
  completed_stages?: string[];
  developer_stage_gate?: ContentGenerationPhase | '';
  target_item_id?: string;
  regenerate_requirement?: string;
  business_fill?: BusinessTemplateFillState;
  rule_page?: RulePageState;
  updated_at?: string;
}

export interface TechnicalPlanTenderFile {
  fileName: string;
  markdownPath: string;
  markdownChars: number;
  contentHash: string;
  originalMarkdownPath?: string;
  originalMarkdownChars?: number;
  originalContentHash?: string;
  parserLabel?: string;
  importedAt?: string;
  selectedSectionId?: string;
  selectedSectionTitle?: string;
  updatedAt: string;
}

export interface TechnicalPlanTenderSourceFile {
  id: string;
  fileName: string;
  markdownPath: string;
  markdownChars: number;
  contentHash: string;
  parserLabel?: string;
  sourceDocxPath?: string;
  pdfHasTextLayer?: boolean;
  importedAt?: string;
  updatedAt: string;
}

export interface TechnicalPlanOriginalPlanFile {
  fileName: string;
  markdownPath: string;
  markdownChars: number;
  contentHash: string;
  parserLabel?: string;
  importedAt?: string;
  updatedAt: string;
}

export interface TechnicalPlanPricedBoqFile {
  fileName: string;
  markdownPath: string;
  markdownChars: number;
  contentHash: string;
  parserLabel?: string;
  sourcePath?: string;
  sourceKind?: 'pdf' | 'docx';
  importedAt?: string;
  updatedAt: string;
}

export interface BidSectionLineRange {
  startLine: number;
  endLine: number;
  reason?: string;
}

export interface DetectedBidSection {
  id: string;
  index: number;
  unit: string;
  title: string;
  headLine: string;
  description: string;
  includeRanges?: BidSectionLineRange[];
  evidence?: string[];
}

export interface TechnicalPlanState {
  step: TechnicalPlanStep;
  tenderFile: TechnicalPlanTenderFile | null;
  tenderFiles: TechnicalPlanTenderSourceFile[];
  originalPlanFile: TechnicalPlanOriginalPlanFile | null;
  pricedBoqFile: TechnicalPlanPricedBoqFile | null;
  darkBidMode?: 'bright' | 'dark' | null;
  darkBidSourceHash?: string | null;
  projectOverview: string;
  techRequirements: string;
  bidAnalysisMode: BidAnalysisMode;
  bidAnalysisSelectedTaskIds: string[];
  bidAnalysisTasks: BidAnalysisTasks;
  bidAnalysisProgress: number;
  bidSectionMode: BidSectionMode;
  bidSectionAutoEnabled: boolean;
  bidSectionAutoMode: BidSectionMode | null;
  bidSections: DetectedBidSection[];
  bidSectionExtractionStatus: BidSectionExtractionStatus;
  bidSectionExtractionError?: string;
  outlineMode: OutlineMode;
  outlineExpansionMode: OutlineExpansionMode;
  outlineWordControlOptions: OutlineWordControlOptions;
  outlineWordControlSnapshot?: OutlineWordControlOptions;
  referenceKnowledgeDocumentIds: string[];
  bidSectionExtractionTask?: BackgroundTaskState;
  bidAnalysisTask?: BackgroundTaskState;
  outlineGenerationTask?: BackgroundTaskState;
  outlineAdjustmentTask?: BackgroundTaskState;
  outlineNodeClassificationTask?: BackgroundTaskState;
  bidTemplateExtractionTask?: BackgroundTaskState;
  rulePageCompileTask?: BackgroundTaskState;
  globalFactsMode: GlobalFactsMode;
  globalFactsTask?: BackgroundTaskState;
  globalFactsAdjustmentTask?: BackgroundTaskState;
  globalFacts: GlobalFactGroupState[];
  contentGenerationTask?: BackgroundTaskState;
  bidDocumentAdjustmentTask?: BackgroundTaskState;
  /** 用户已确认启用投标文件 AI 调整：目录和正文只通过 AI 调整修改，重置正文阶段后恢复。 */
  documentAdjustmentEnabled?: boolean;
  exportTemplateId: string;
  exportTemplateScope: ExportTemplateScope;
  unifyHeadingNumbering: boolean;
  contentGenerationOptions?: ContentGenerationOptions;
  contentGenerationSections: ContentGenerationSections;
  contentGenerationPlans: ContentGenerationPlans;
  contentGenerationRuntime?: ContentGenerationRuntimeState;
  bidTemplateExists?: boolean;
  bidTemplateChapterIds?: string[];
  outlineData: OutlineData | null;
}
