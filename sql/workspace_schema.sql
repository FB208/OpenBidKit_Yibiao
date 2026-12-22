-- 工作区 SQLite 目标完整数据结构（设计说明）
--
-- 说明：
-- 1. 本文件用于开源开发者阅读、评审和排查问题，展示 workspace/yibiao.sqlite 的目标完整表结构。
-- 2. 用户运行客户端时不需要手动执行本文件。
-- 3. 客户端运行时建表和升级以 Electron Main 侧 migration 代码为准。
-- 4. 当前运行代码已落地 technical_plan_* v1、duplicate_check_* / rejection_check_* v2、knowledge_* v3、technical_plan_global_fact_groups v4、标段兼容 v5/v6、标段选择 v7、旧待选择标段兼容字段 v8、工作流类型和原方案文件状态 v9、招标解析项选择配置 v10、知识库排序 v11、废标项检查多投标文件 v12、已有方案目录配置 v13、多标段优化状态 v14、导出模板库 v15、多招标文件 v16、全文图片编排 v17、目录字数控制 v18、全局事实补全模式 v22、可行性研究报告 v23、官方 API 开票信息 v24、统一生成配置 v25、单企业资信库 v26、导出模板样式范围 v32、暗标合规检查 v38、规则和页码应答依据 v43、资信库企业资料补充字段 v44、投标文件 AI 调整启用标记 v45、已标价工程量清单文件状态 v49、暗标自动识别状态 v50 目标结构。
-- 5. 每次表结构调整后，需要同步更新本文件和 runtime migration 版本。
-- 6. 本文件不保存历史版本，每次更新都写入最新目标完整结构。

PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

-- 目标完整结构版本。
-- 运行时代码应通过 PRAGMA user_version 判断是否需要自动升级。
PRAGMA user_version = 50;

-- ============================================================================
-- 技术方案 technical_plan_*（v1 已落地）
-- ============================================================================

-- 技术方案单例元数据。
-- 只保留一行 id = 1，用于保存当前步骤、招标文件/原方案 Markdown 元数据和任务运行状态。
-- 招标文件 Markdown 原文不进入 SQLite，原始文件保存到 userData/workspace/technical-plan/tender-original.md，当前投标范围工作副本保存到 userData/workspace/technical-plan/tender.md。
-- 原方案 Markdown 原文不进入 SQLite，保存到 userData/workspace/technical-plan/original-plan.md。
-- pending_tender_* 为旧版 Step01 标段待选择兼容清理字段，新流程不再写入。
CREATE TABLE IF NOT EXISTS technical_plan_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  step TEXT NOT NULL DEFAULT 'document-analysis',
  tender_file_name TEXT,
  tender_markdown_path TEXT,
  tender_markdown_hash TEXT,
  tender_markdown_chars INTEGER NOT NULL DEFAULT 0,
  tender_parser_label TEXT,
  tender_imported_at TEXT,
  -- v16 多份招标文件单份元数据 JSON；tender_markdown_* 继续代表纯拼接后的权威合并正文。
  tender_files_json TEXT,
  -- v14 多标段优化：原始招标文件 Markdown 状态，tender_markdown_* 继续代表当前工作副本。
  tender_original_markdown_path TEXT,
  tender_original_markdown_hash TEXT,
  tender_original_markdown_chars INTEGER NOT NULL DEFAULT 0,
  -- v9 用户上传的原方案文件状态
  original_plan_file_name TEXT,
  original_plan_markdown_path TEXT,
  original_plan_markdown_hash TEXT,
  original_plan_markdown_chars INTEGER NOT NULL DEFAULT 0,
  original_plan_parser_label TEXT,
  original_plan_imported_at TEXT,
  -- v49 用户上传的已标价工程量清单状态
  priced_boq_file_name TEXT,
  priced_boq_markdown_path TEXT,
  priced_boq_markdown_hash TEXT,
  priced_boq_markdown_chars INTEGER NOT NULL DEFAULT 0,
  priced_boq_parser_label TEXT,
  priced_boq_source_path TEXT,
  priced_boq_source_kind TEXT,
  priced_boq_imported_at TEXT,
  -- v50 当前投标范围工作副本的暗标自动识别结论与来源哈希
  dark_bid_mode TEXT,
  dark_bid_source_hash TEXT,
  -- v8 旧版 Step01 多标段待选择恢复状态（新流程仅用于兼容清理）
  pending_tender_markdown_path TEXT,
  pending_tender_file_name TEXT,
  pending_tender_parser_label TEXT,
  pending_tender_sections_json TEXT,
  pending_tender_total_declared INTEGER,
  pending_tender_created_at TEXT,
  bid_sections_json TEXT,
  bid_section_auto_result_json TEXT,
  bid_section_extraction_status TEXT NOT NULL DEFAULT 'idle',
  bid_section_extraction_error TEXT,
  -- 目录生成成功时固化的字数控制生效快照；当前可编辑配置在统一生成配置表。
  outline_word_control_snapshot_json TEXT,
  outline_project_name TEXT,
  outline_project_overview TEXT,
  content_generation_runtime_json TEXT,
  -- v45 用户确认启用投标文件 AI 调整的时间；为空时目录和正文仍可手动调整。
  document_adjustment_enabled_at TEXT,
  -- v6 兼容字段（旧版客户端遗留，新代码不再使用但保留以兼容）
  current_bid_section_id TEXT,
  bid_sections_extracted INTEGER,
  -- v7 标段选择字段；selected_section_head_line 为旧展示字段，新流程从 bid_sections_json 读取 AI 结果。
  selected_section_id TEXT,
  selected_section_title TEXT,
  selected_section_head_line TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- v25 当前项目统一生成配置；只保留一行 id = 1。
CREATE TABLE IF NOT EXISTS technical_plan_generation_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bid_analysis_mode TEXT NOT NULL DEFAULT 'key',
  bid_section_mode TEXT NOT NULL DEFAULT 'single',
  bid_section_auto_enabled INTEGER NOT NULL DEFAULT 0,
  outline_mode TEXT NOT NULL DEFAULT 'response-file',
  outline_expansion_mode TEXT NOT NULL DEFAULT 'ai-complement',
  minimum_words INTEGER NOT NULL DEFAULT 0,
  maximum_words INTEGER NOT NULL DEFAULT 0,
  section_words INTEGER NOT NULL DEFAULT 0,
  global_facts_mode TEXT NOT NULL DEFAULT 'fabricate',
  -- v29 当前项目明确选择的 Word 导出模板。
  export_template_id TEXT NOT NULL DEFAULT '',
  -- v32 模板样式范围：ai-only 仅 AI 生成目录，document 整个文件；页面基础布局始终全文件。
  export_template_scope TEXT NOT NULL DEFAULT 'ai-only',
  -- v48 按模板统一标题序号：1 开启（商务模版章节按导出模板统一编号），0 关闭（商务模版章节保留原模板标题和序号）。
  unify_heading_numbering INTEGER NOT NULL DEFAULT 1,
  use_ai_images INTEGER NOT NULL DEFAULT 1,
  use_html_images INTEGER NOT NULL DEFAULT 1,
  table_requirement TEXT NOT NULL DEFAULT 'heavy',
  image_quantity INTEGER NOT NULL DEFAULT 30,
  -- v47 HTML 与 SVG 统一使用 Coding 绘图优化开关，并移除 Mermaid 与 HTML 允许类型列。
  coding_image_optimization INTEGER NOT NULL DEFAULT 0,
  word_count_repair INTEGER NOT NULL DEFAULT 0,
  layout_check INTEGER NOT NULL DEFAULT 0,
  -- v37 配图布局开关：1 表示用户未手动关闭；实际是否生效还取决于配图比例档位默认份额。
  use_single_image_layout INTEGER NOT NULL DEFAULT 1,
  use_image_text_layout INTEGER NOT NULL DEFAULT 1,
  use_three_images_layout INTEGER NOT NULL DEFAULT 1,
  use_four_images_layout INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- v25 统一配置中选择的招标解析项。
CREATE TABLE IF NOT EXISTS technical_plan_generation_bid_tasks (
  task_id TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_technical_plan_generation_bid_tasks_order
ON technical_plan_generation_bid_tasks(sort_order);

-- v25 统一配置中选择的参考知识库文档。
CREATE TABLE IF NOT EXISTS technical_plan_generation_reference_docs (
  document_id TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_technical_plan_generation_reference_docs_order
ON technical_plan_generation_reference_docs(sort_order);

-- 技术方案后台任务状态。
CREATE TABLE IF NOT EXISTS technical_plan_tasks (
  type TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  stats_json TEXT,
  error TEXT,
  pause_requested INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 当前任务的有限日志明细，三个任务域共用；不保存历史任务。
CREATE TABLE IF NOT EXISTS task_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_domain TEXT NOT NULL,
  task_type TEXT NOT NULL,
  task_id TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_logs_task
ON task_logs(task_domain, task_type, task_id, id DESC);

-- 全文图片计划头与图片项目按行存储，单张图片状态变化只更新对应项目。

-- 技术方案招标文件解析项。
CREATE TABLE IF NOT EXISTS technical_plan_bid_items (
  item_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  status TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  error TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_technical_plan_bid_items_order
ON technical_plan_bid_items(sort_order);

-- 技术方案目录树节点。
-- 目录结构和正文内容的权威来源。
CREATE TABLE IF NOT EXISTS technical_plan_outline_nodes (
  node_id TEXT PRIMARY KEY,
  parent_node_id TEXT,
  sort_order INTEGER NOT NULL,
  level INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content_mode TEXT,
  content_mode_note TEXT,
  -- 规则和页码叶子的应答依据：technical / business / both，其他节点为空。
  rule_basis TEXT,
  source_requirement_id TEXT,
  source_requirement_title TEXT,
  knowledge_item_ids_json TEXT,
  content TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (parent_node_id) REFERENCES technical_plan_outline_nodes(node_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_technical_plan_outline_parent_order
ON technical_plan_outline_nodes(parent_node_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_technical_plan_outline_level
ON technical_plan_outline_nodes(level);

-- 技术方案正文生成小节状态。
-- 不重复保存正文内容，正文内容在 technical_plan_outline_nodes.content。
-- status: idle / running / success / error。
CREATE TABLE IF NOT EXISTS technical_plan_content_sections (
  node_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'idle',
  error TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (node_id) REFERENCES technical_plan_outline_nodes(node_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_technical_plan_content_sections_status
ON technical_plan_content_sections(status);

-- 技术方案正文编排计划。
CREATE TABLE IF NOT EXISTS technical_plan_content_plans (
  node_id TEXT PRIMARY KEY,
  plan_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (node_id) REFERENCES technical_plan_outline_nodes(node_id) ON DELETE CASCADE
);

-- 技术方案全局事实大项。
-- 用于在正文生成前统一约束人员资质、供货周期、金额数字、品牌型号等全文一致性事实。
CREATE TABLE IF NOT EXISTS technical_plan_global_fact_groups (
  group_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_technical_plan_global_fact_groups_order
ON technical_plan_global_fact_groups(sort_order);

-- ============================================================================
-- 标书查重 duplicate_check_*（v2 目标设计）
-- ============================================================================

-- 标书查重单例页面状态。
CREATE TABLE IF NOT EXISTS duplicate_check_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  step TEXT NOT NULL DEFAULT 'upload',
  active_analysis_tab TEXT NOT NULL DEFAULT 'metadata',
  current_signature TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 标书查重当前文件选择。
-- role: tender / bid。招标文件可为空，投标文件至少一份才能开始分析。
CREATE TABLE IF NOT EXISTS duplicate_check_files (
  file_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  extension TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  modified_at TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_files_role_order
ON duplicate_check_files(role, sort_order);

-- 标书查重外层后台任务状态。
CREATE TABLE IF NOT EXISTS duplicate_check_tasks (
  type TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  stats_json TEXT,
  error TEXT,
  payload_signature TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 标书查重四类分析子状态。
-- section: metadata / outline / content / image。
CREATE TABLE IF NOT EXISTS duplicate_check_analysis_sections (
  section TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  signature TEXT,
  stats_json TEXT,
  started_at TEXT,
  updated_at TEXT NOT NULL
);

-- 标书查重 Markdown 正文提取结果。
-- Markdown 原文保存到 userData/workspace/duplicate-check/contents/<fileId>.md。
CREATE TABLE IF NOT EXISTS duplicate_check_content_files (
  file_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  content_path TEXT,
  content_length INTEGER NOT NULL DEFAULT 0,
  parser_label TEXT,
  error TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (file_id) REFERENCES duplicate_check_files(file_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_content_files_status
ON duplicate_check_content_files(status);

-- 标书查重元数据项。
CREATE TABLE IF NOT EXISTS duplicate_check_metadata_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id TEXT NOT NULL,
  key TEXT NOT NULL,
  label TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  normalized TEXT,
  date_day TEXT,
  comparable INTEGER NOT NULL DEFAULT 0,
  date_comparable INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (file_id) REFERENCES duplicate_check_files(file_id) ON DELETE CASCADE,
  UNIQUE(file_id, key)
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_metadata_file_order
ON duplicate_check_metadata_items(file_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_metadata_key
ON duplicate_check_metadata_items(key);

-- 标书查重目录提取项。
-- 业务目录项 ID 仅在单个文件内唯一，落库时 item_id / parent_item_id 使用 file_id::item_id 作用域 ID。
CREATE TABLE IF NOT EXISTS duplicate_check_outline_items (
  item_id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  parent_item_id TEXT,
  level INTEGER NOT NULL,
  number TEXT,
  title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  path_titles_json TEXT NOT NULL,
  normalized_path TEXT NOT NULL,
  source TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  from_tender INTEGER NOT NULL DEFAULT 0,
  matched_tender_sentence TEXT,
  FOREIGN KEY (file_id) REFERENCES duplicate_check_files(file_id) ON DELETE CASCADE,
  FOREIGN KEY (parent_item_id) REFERENCES duplicate_check_outline_items(item_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_outline_file_order
ON duplicate_check_outline_items(file_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_outline_normalized
ON duplicate_check_outline_items(normalized_title, normalized_path);

-- 标书查重目录重复/相似组。
CREATE TABLE IF NOT EXISTS duplicate_check_outline_groups (
  group_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  score REAL NOT NULL DEFAULT 0,
  file_ids_json TEXT NOT NULL,
  item_ids_json TEXT NOT NULL,
  paths_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_outline_groups_order
ON duplicate_check_outline_groups(sort_order);

-- 标书查重目录两两相似度。
CREATE TABLE IF NOT EXISTS duplicate_check_outline_pairwise (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_a_id TEXT NOT NULL,
  file_b_id TEXT NOT NULL,
  score REAL NOT NULL DEFAULT 0,
  title_overlap REAL NOT NULL DEFAULT 0,
  path_overlap REAL NOT NULL DEFAULT 0,
  order_similarity REAL NOT NULL DEFAULT 0,
  shared_count INTEGER NOT NULL DEFAULT 0,
  risk TEXT NOT NULL DEFAULT 'none',
  FOREIGN KEY (file_a_id) REFERENCES duplicate_check_files(file_id) ON DELETE CASCADE,
  FOREIGN KEY (file_b_id) REFERENCES duplicate_check_files(file_id) ON DELETE CASCADE,
  UNIQUE(file_a_id, file_b_id)
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_outline_pairwise_score
ON duplicate_check_outline_pairwise(score DESC);

-- 标书查重正文重复句。
CREATE TABLE IF NOT EXISTS duplicate_check_content_duplicates (
  duplicate_id TEXT PRIMARY KEY,
  sentence TEXT NOT NULL,
  normalized TEXT NOT NULL,
  file_ids_json TEXT NOT NULL,
  first_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_content_duplicates_order
ON duplicate_check_content_duplicates(first_order);

-- 标书查重重复句在文件中的出现次数。
CREATE TABLE IF NOT EXISTS duplicate_check_content_occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  duplicate_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (duplicate_id) REFERENCES duplicate_check_content_duplicates(duplicate_id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES duplicate_check_files(file_id) ON DELETE CASCADE,
  UNIQUE(duplicate_id, file_id)
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_content_occ_file
ON duplicate_check_content_occurrences(file_id);

-- 标书查重单文件图片统计。
CREATE TABLE IF NOT EXISTS duplicate_check_image_files (
  file_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  image_count INTEGER NOT NULL DEFAULT 0,
  unique_image_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (file_id) REFERENCES duplicate_check_files(file_id) ON DELETE CASCADE
);

-- 标书查重重复图片组。
CREATE TABLE IF NOT EXISTS duplicate_check_duplicate_images (
  image_id TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  preview_url TEXT NOT NULL,
  file_ids_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_duplicate_images_hash
ON duplicate_check_duplicate_images(hash);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_duplicate_images_order
ON duplicate_check_duplicate_images(sort_order);

-- 标书查重重复图片在文件中的出现次数和位置。
CREATE TABLE IF NOT EXISTS duplicate_check_image_occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  image_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  occurrence_count INTEGER NOT NULL DEFAULT 0,
  locations_json TEXT,
  FOREIGN KEY (image_id) REFERENCES duplicate_check_duplicate_images(image_id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES duplicate_check_files(file_id) ON DELETE CASCADE,
  UNIQUE(image_id, file_id)
);

CREATE INDEX IF NOT EXISTS idx_duplicate_check_image_occ_file
ON duplicate_check_image_occurrences(file_id);

-- ============================================================================
-- 废标项检查 rejection_check_*（v2 目标设计）
-- ============================================================================

-- 废标项检查单例页面状态。
CREATE TABLE IF NOT EXISTS rejection_check_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  step TEXT NOT NULL DEFAULT 'documents',
  active_document_tab TEXT NOT NULL DEFAULT 'tender',
  active_result_tab TEXT NOT NULL DEFAULT 'analysis',
  active_check_result_tab TEXT NOT NULL DEFAULT 'rejection',
  custom_check_items TEXT NOT NULL DEFAULT '',
  check_options_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 废标项检查招标/投标文档元数据。
-- 招标文件和投标文件均可多份；招标文件合并正文保存到 rejection-check/tender.md，单份来源保存到 rejection-check/tenders/<document_id>.md，投标文件保存到 rejection-check/bids/<document_id>.md。
CREATE TABLE IF NOT EXISTS rejection_check_documents (
  document_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  source TEXT NOT NULL,
  file_name TEXT NOT NULL,
  markdown_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  content_chars INTEGER NOT NULL DEFAULT 0,
  parser_label TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  imported_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rejection_check_documents_role_order
ON rejection_check_documents(role, sort_order);

-- 废标项检查后台任务状态。
CREATE TABLE IF NOT EXISTS rejection_check_tasks (
  type TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  stats_json TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 任务删除或同类型任务换代时，数据库同步删除已失效日志。
CREATE TRIGGER IF NOT EXISTS trg_technical_plan_task_logs_delete
AFTER DELETE ON technical_plan_tasks
BEGIN
  DELETE FROM task_logs
  WHERE task_domain = 'technical-plan' AND task_type = OLD.type AND task_id = OLD.task_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_rejection_check_task_logs_delete
AFTER DELETE ON rejection_check_tasks
BEGIN
  DELETE FROM task_logs
  WHERE task_domain = 'rejection-check' AND task_type = OLD.type AND task_id = OLD.task_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_duplicate_check_task_logs_delete
AFTER DELETE ON duplicate_check_tasks
BEGIN
  DELETE FROM task_logs
  WHERE task_domain = 'duplicate-check' AND task_type = OLD.type AND task_id = OLD.task_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_technical_plan_task_logs_replace
AFTER UPDATE OF task_id ON technical_plan_tasks
WHEN OLD.task_id <> NEW.task_id
BEGIN
  DELETE FROM task_logs
  WHERE task_domain = 'technical-plan' AND task_type = OLD.type AND task_id = OLD.task_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_rejection_check_task_logs_replace
AFTER UPDATE OF task_id ON rejection_check_tasks
WHEN OLD.task_id <> NEW.task_id
BEGIN
  DELETE FROM task_logs
  WHERE task_domain = 'rejection-check' AND task_type = OLD.type AND task_id = OLD.task_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_duplicate_check_task_logs_replace
AFTER UPDATE OF task_id ON duplicate_check_tasks
WHEN OLD.task_id <> NEW.task_id
BEGIN
  DELETE FROM task_logs
  WHERE task_domain = 'duplicate-check' AND task_type = OLD.type AND task_id = OLD.task_id;
END;

-- 无效投标与废标项解析结果。
CREATE TABLE IF NOT EXISTS rejection_check_extraction (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'idle',
  content TEXT NOT NULL DEFAULT '',
  source TEXT,
  tender_signature TEXT,
  error TEXT,
  updated_at TEXT
);

-- 三类检查结果状态。
-- result_type: rejection / typo / logic。
CREATE TABLE IF NOT EXISTS rejection_check_results (
  result_type TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'idle',
  input_signature TEXT,
  active_finding_id TEXT,
  progress_message TEXT,
  error TEXT,
  updated_at TEXT
);

-- 废标项检查风险结果。
CREATE TABLE IF NOT EXISTS rejection_check_risk_findings (
  finding_id TEXT PRIMARY KEY,
  bid_document_id TEXT,
  type TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  requirement TEXT NOT NULL,
  bid_evidence TEXT NOT NULL,
  risk_reason TEXT NOT NULL,
  suggestion TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rejection_check_risk_order
ON rejection_check_risk_findings(sort_order);

CREATE INDEX IF NOT EXISTS idx_rejection_check_risk_severity
ON rejection_check_risk_findings(severity);

-- 错别字检查结果。
CREATE TABLE IF NOT EXISTS rejection_check_typo_findings (
  finding_id TEXT PRIMARY KEY,
  bid_document_id TEXT,
  wrong_text TEXT NOT NULL,
  correct_text TEXT NOT NULL,
  original_excerpt TEXT NOT NULL,
  reason TEXT NOT NULL,
  location_hint TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rejection_check_typo_order
ON rejection_check_typo_findings(sort_order);

-- 逻辑谬误检查结果。
CREATE TABLE IF NOT EXISTS rejection_check_logic_findings (
  finding_id TEXT PRIMARY KEY,
  bid_document_id TEXT,
  title TEXT NOT NULL,
  original_text TEXT NOT NULL,
  location_hint TEXT NOT NULL,
  fallacy_reason TEXT NOT NULL,
  suggestion TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rejection_check_logic_order
ON rejection_check_logic_findings(sort_order);

-- ============================================================================
-- 知识库 knowledge_*（v3 目标设计）
-- ============================================================================

-- 知识库文件夹。
CREATE TABLE IF NOT EXISTS knowledge_folders (
  folder_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_knowledge_folders_order
ON knowledge_folders(sort_order, created_at);

-- 知识库文档元数据和处理状态。
-- 原始文件和 Markdown 原文仍保存在 knowledge-base/folders/<folderId>/documents/<documentId>/ 下。
CREATE TABLE IF NOT EXISTS knowledge_documents (
  document_id TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  document_dir TEXT NOT NULL,
  source_path TEXT NOT NULL,
  markdown_path TEXT NOT NULL,
  markdown_hash TEXT,
  markdown_chars INTEGER NOT NULL DEFAULT 0,
  source_extension TEXT,
  status TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  error TEXT,
  item_count INTEGER NOT NULL DEFAULT 0,
  block_count INTEGER NOT NULL DEFAULT 0,
  filtered_block_count INTEGER NOT NULL DEFAULT 0,
  candidate_item_count INTEGER NOT NULL DEFAULT 0,
  discarded_block_count INTEGER NOT NULL DEFAULT 0,
  system_discarded_after_retry_count INTEGER NOT NULL DEFAULT 0,
  last_batch_size INTEGER,
  parser_label TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (folder_id) REFERENCES knowledge_folders(folder_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_knowledge_documents_folder_order
ON knowledge_documents(folder_id, sort_order, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_knowledge_documents_status
ON knowledge_documents(status);

-- 知识库有效 block 和筛除 block。
-- is_filtered = 0 表示进入 AI 分析的有效 block；is_filtered = 1 表示程序筛除的 block。
CREATE TABLE IF NOT EXISTS knowledge_blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  type TEXT NOT NULL,
  heading_path_json TEXT,
  content TEXT NOT NULL,
  content_chars INTEGER NOT NULL DEFAULT 0,
  is_filtered INTEGER NOT NULL DEFAULT 0,
  filter_reason TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (document_id) REFERENCES knowledge_documents(document_id) ON DELETE CASCADE,
  UNIQUE(document_id, block_id, is_filtered)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_blocks_document_order
ON knowledge_blocks(document_id, is_filtered, sort_order);

CREATE INDEX IF NOT EXISTS idx_knowledge_blocks_block_id
ON knowledge_blocks(document_id, block_id);

-- 知识库候选条目。
-- 来源包括首轮提取、补充提取和补漏新增；当前实现可先用 source 记录 first/supplement/recovery。
CREATE TABLE IF NOT EXISTS knowledge_candidate_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  source TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (document_id) REFERENCES knowledge_documents(document_id) ON DELETE CASCADE,
  UNIQUE(document_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_candidate_items_document_order
ON knowledge_candidate_items(document_id, sort_order);

-- 知识库最终条目。
-- item_id 仍保持单文档内 K000001 形式；跨文档引用由服务层返回 documentId::itemId。
CREATE TABLE IF NOT EXISTS knowledge_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  resume TEXT NOT NULL,
  content TEXT NOT NULL,
  source_file TEXT,
  content_chars INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (document_id) REFERENCES knowledge_documents(document_id) ON DELETE CASCADE,
  UNIQUE(document_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_items_document_order
ON knowledge_items(document_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_knowledge_items_title
ON knowledge_items(title);

-- 最终条目引用的来源 block。
CREATE TABLE IF NOT EXISTS knowledge_item_blocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (document_id) REFERENCES knowledge_documents(document_id) ON DELETE CASCADE,
  UNIQUE(document_id, item_id, block_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_item_blocks_item_order
ON knowledge_item_blocks(document_id, item_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_knowledge_item_blocks_block
ON knowledge_item_blocks(document_id, block_id);

-- AI 舍弃和系统重试后舍弃的 block 组。
-- source: ai / system。
CREATE TABLE IF NOT EXISTS knowledge_discarded_groups (
  group_id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL,
  source TEXT NOT NULL,
  reason TEXT NOT NULL,
  block_ids_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (document_id) REFERENCES knowledge_documents(document_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_knowledge_discarded_document_order
ON knowledge_discarded_groups(document_id, source, sort_order);

-- 知识库分析报告。
CREATE TABLE IF NOT EXISTS knowledge_reports (
  document_id TEXT PRIMARY KEY,
  total_blocks INTEGER NOT NULL DEFAULT 0,
  filtered_blocks_count INTEGER NOT NULL DEFAULT 0,
  candidate_items_count INTEGER NOT NULL DEFAULT 0,
  final_items_count INTEGER NOT NULL DEFAULT 0,
  matched_blocks_count INTEGER NOT NULL DEFAULT 0,
  discarded_blocks_count INTEGER NOT NULL DEFAULT 0,
  system_discarded_after_retry_count INTEGER NOT NULL DEFAULT 0,
  new_items_from_recovery_count INTEGER NOT NULL DEFAULT 0,
  recovery_attempt_count INTEGER NOT NULL DEFAULT 0,
  batch_size INTEGER NOT NULL DEFAULT 20,
  coverage_rate REAL NOT NULL DEFAULT 0,
  matched_rate REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (document_id) REFERENCES knowledge_documents(document_id) ON DELETE CASCADE
);

-- 知识库文档处理步骤状态，用于失败后从可信断点重试。
CREATE TABLE IF NOT EXISTS knowledge_document_steps (
  document_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  result_json TEXT,
  error TEXT,
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (document_id, step_key),
  FOREIGN KEY (document_id) REFERENCES knowledge_documents(document_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_knowledge_document_steps_status
ON knowledge_document_steps(document_id, status);

-- 知识库段落匹配批次状态，用于只重试失败或缺失的批次。
CREATE TABLE IF NOT EXISTS knowledge_match_batches (
  document_id TEXT NOT NULL,
  batch_index INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  item_ids_json TEXT NOT NULL DEFAULT '[]',
  matches_json TEXT,
  error TEXT,
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (document_id, batch_index),
  FOREIGN KEY (document_id) REFERENCES knowledge_documents(document_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_knowledge_match_batches_status
ON knowledge_match_batches(document_id, status, batch_index);

-- ============================================================================
-- 单企业资信库 credential_library_*（v26 已落地）
-- ============================================================================

-- 企业基础、介绍、财务、开户行和水印配置单例。
CREATE TABLE IF NOT EXISTS credential_library_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  company_name TEXT,
  unified_social_credit_code TEXT,
  phone TEXT,
  email TEXT,
  legal_representative TEXT,
  registered_capital TEXT,
  operating_period_start TEXT,
  operating_period_end TEXT,
  address TEXT,
  business_scope TEXT,
  industry TEXT,
  company_type TEXT,
  insured_employee_count TEXT,
  postal_code TEXT,
  fax TEXT,
  legal_representative_id_number TEXT,
  last_year_employee_count TEXT,
  last_year_revenue TEXT,
  last_year_total_assets TEXT,
  company_intro TEXT,
  tax_certificate_date TEXT,
  tax_certificate_note TEXT,
  audit_report_date TEXT,
  audit_report_note TEXT,
  social_security_certificate_date TEXT,
  social_security_certificate_note TEXT,
  bank_account_name TEXT,
  bank_account_number TEXT,
  bank_name TEXT,
  bank_routing_number TEXT,
  watermark_enabled INTEGER NOT NULL DEFAULT 0,
  watermark_content TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 用户自定义的其他证书。
CREATE TABLE IF NOT EXISTS credential_library_certificates (
  certificate_id TEXT PRIMARY KEY,
  name TEXT,
  number TEXT,
  validity_mode TEXT,
  valid_from TEXT,
  valid_to TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 企业人员档案。
CREATE TABLE IF NOT EXISTS credential_library_employees (
  employee_id TEXT PRIMARY KEY,
  name TEXT,
  id_number TEXT,
  position TEXT,
  professional_title TEXT,
  gender TEXT,
  phone TEXT,
  id_validity_mode TEXT,
  id_valid_from TEXT,
  id_valid_to TEXT,
  education TEXT,
  school TEXT,
  major TEXT,
  introduction TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 企业项目业绩。
CREATE TABLE IF NOT EXISTS credential_library_projects (
  project_id TEXT PRIMARY KEY,
  project_name TEXT,
  project_number TEXT,
  customer_name TEXT,
  project_type TEXT,
  project_manager TEXT,
  contract_amount TEXT,
  start_date TEXT,
  end_date TEXT,
  project_status TEXT,
  introduction TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 其他自定义资料。
CREATE TABLE IF NOT EXISTS credential_library_other_materials (
  material_id TEXT PRIMARY KEY,
  name TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 所有原图统一保存到 credential-library/images/，这里只记录相对路径和业务归属。
CREATE TABLE IF NOT EXISTS credential_library_images (
  image_id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  original_name TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  custom_name TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_credential_library_images_owner
ON credential_library_images(owner_type, owner_id, field_key, sort_order, created_at);

-- ============================================================================
-- 导出模板 export_templates（v15 建表，v31 增加系统预设标记）
-- ============================================================================

-- 标书导出模板库。
-- config_json 保存完整 ExportFormatConfig，由技术方案生成设置里的
-- technical_plan_generation_config.export_template_id 引用，Word 导出时按它排版。
-- is_system = 1 是系统预设模板：真源在 electron/services/systemExportTemplates.cjs，
-- 每次启动幂等同步进来，用户不可编辑不可删除，只能复制成自己的模板。
CREATE TABLE IF NOT EXISTS export_templates (
  template_id TEXT PRIMARY KEY,
  template_name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_export_templates_updated
ON export_templates(updated_at DESC);

-- ============================================================================
-- 可行性研究报告 feasibility_report_*（v23 已落地）
-- ============================================================================

-- 可研报告单例元数据。只保留一行 id = 1。
-- 导入资料 Markdown 保存在 userData/workspace/feasibility-report/sources/，不进入 SQLite。
-- 目录与正文权威来源是 feasibility_report_outline_nodes.content。
CREATE TABLE IF NOT EXISTS feasibility_report_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  step TEXT NOT NULL DEFAULT 'materials',
  project_info_json TEXT,
  source_files_json TEXT,
  analysis_markdown TEXT,
  outline_template TEXT NOT NULL DEFAULT 'government',
  target_words INTEGER NOT NULL DEFAULT 30000,
  reference_document_ids_json TEXT,
  key_parameters_markdown TEXT,
  outline_project_name TEXT,
  outline_project_overview TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feasibility_report_tasks (
  type TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  stats_json TEXT,
  error TEXT,
  pause_requested INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feasibility_report_outline_nodes (
  node_id TEXT PRIMARY KEY,
  parent_node_id TEXT,
  sort_order INTEGER NOT NULL,
  level INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  knowledge_item_ids_json TEXT,
  content TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (parent_node_id) REFERENCES feasibility_report_outline_nodes(node_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_feasibility_report_outline_parent_order
ON feasibility_report_outline_nodes(parent_node_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_feasibility_report_outline_level
ON feasibility_report_outline_nodes(level);

-- 官方 API 开票信息（v24）：当前工作区保存一份。
CREATE TABLE IF NOT EXISTS official_invoice_info (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  title_type TEXT NOT NULL DEFAULT 'enterprise',
  buyer TEXT NOT NULL DEFAULT '',
  tax_number TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT ''
);

-- 暗标合规检查 blind_check_*（v38）：单个待检文档、用户格式预设、检查任务与归并后的问题分组。
-- 内置格式预设定义在 electron/services/blindCheckPresets.cjs，不入库。
CREATE TABLE IF NOT EXISTS blind_check_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  step TEXT NOT NULL DEFAULT 'upload',
  preset_id TEXT NOT NULL DEFAULT 'builtin-general',
  preset_tab TEXT NOT NULL DEFAULT 'page',
  result_tab TEXT NOT NULL DEFAULT 'all',
  use_credential_words INTEGER NOT NULL DEFAULT 1,
  file_id TEXT,
  file_name TEXT,
  source_path TEXT,
  original_path TEXT,
  file_size INTEGER NOT NULL DEFAULT 0,
  file_modified_at TEXT,
  content_hash TEXT,
  imported_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  fix_rules_json TEXT,
  ai_review_enabled INTEGER NOT NULL DEFAULT 1,
  -- v42：上次修复是否选择了程序修复 + AI 修复，作为下次修复弹窗的默认选项；ai_review_enabled 同样记的是上次检查的选择。
  fix_ai_enabled INTEGER NOT NULL DEFAULT 1
);

-- source_json（v40）：AI 从招标文件提取生成的预设记录出处（招标文件名、各字段的值与原文依据、未要求项、需人工核对的条款）。
CREATE TABLE IF NOT EXISTS blind_check_presets (
  preset_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  profile_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  source_json TEXT
);

CREATE TABLE IF NOT EXISTS blind_check_tasks (
  type TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  stats_json TEXT,
  error TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blind_check_results (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'idle',
  input_signature TEXT,
  preset_name TEXT,
  summary_json TEXT,
  stats_json TEXT,
  rule_errors_json TEXT,
  error TEXT,
  updated_at TEXT
);

-- candidate、items_json（v41）：候选问题（规则只能初筛，交 AI 复核判定）及其带段落编号的定位条目，只有候选组保存条目。
CREATE TABLE IF NOT EXISTS blind_check_finding_groups (
  group_id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  rule_title TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  finding_count INTEGER NOT NULL DEFAULT 0,
  samples_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  candidate INTEGER NOT NULL DEFAULT 0,
  items_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_blind_check_finding_groups_order
ON blind_check_finding_groups(sort_order);

-- 暗标 AI 复核（v41）：程序检查后由持久 Agent 对照招标文件补漏、判定候选问题、逐条对照招标条款；
-- review_json 保存条款对照、候选判定、补充问题和总结，与检查结果按输入签名绑定。
CREATE TABLE IF NOT EXISTS blind_check_reviews (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'idle',
  input_signature TEXT,
  tender_name TEXT,
  review_json TEXT,
  error TEXT,
  updated_at TEXT
);

-- 暗标自动修复（v39）：修复副本在 workspace/blind-check/fixed/，原文件不改动；
-- 单行记录本次修复的勾选项、修改统计、校验结果与修复前后汇总，复查剩余的问题分组单独存放。
CREATE TABLE IF NOT EXISTS blind_check_fix_results (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'idle',
  input_signature TEXT,
  fix_rules_json TEXT,
  output_path TEXT,
  source_bytes INTEGER NOT NULL DEFAULT 0,
  output_bytes INTEGER NOT NULL DEFAULT 0,
  fixes_json TEXT,
  notes_json TEXT,
  validation_json TEXT,
  before_summary_json TEXT,
  before_rule_counts_json TEXT,
  after_summary_json TEXT,
  after_stats_json TEXT,
  error TEXT,
  updated_at TEXT,
  -- v41：与检查结果逐条对应的修复结论、修复后新出现的问题、修复后的条款对照、AI 修复阶段的状态与修改记录。
  items_json TEXT,
  new_groups_json TEXT,
  clauses_json TEXT,
  agent_json TEXT
);

CREATE TABLE IF NOT EXISTS blind_check_fix_groups (
  group_id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  rule_title TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  finding_count INTEGER NOT NULL DEFAULT 0,
  samples_json TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_blind_check_fix_groups_order
ON blind_check_fix_groups(sort_order);
