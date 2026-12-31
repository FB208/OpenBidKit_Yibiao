import * as Dialog from '@radix-ui/react-dialog';
import * as Popover from '@radix-ui/react-popover';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { trackConfigUsage } from '../../../shared/analytics/analytics';
import { AppDialog, ProgressBar, useToast } from '../../../shared/ui';
import { isAdaptiveBusinessContentMode, isEffectiveHtmlBodyContentLeaf, OUTLINE_CONTENT_MODE_LABELS } from '../../../shared/types';
import type { ClientConfig, HtmlBodyOutlineContentMode, OutlineContentMode, TechnicalPlanOutlineData as OutlineData, TechnicalPlanOutlineItem as OutlineItem, OutlineWordControlOptions } from '../../../shared/types';
import type { BackgroundTaskState, BusinessFillReview, BusinessTemplateFillState, BusinessFillReviewSubmission, ContentGenerationOptions, ContentGenerationRuntimeState, ContentGenerationSectionStatus, ContentGenerationSections, RulePageState } from '../types';
import BusinessFillReviewDialog from '../components/BusinessFillReviewDialog';
import ContentWordPreview from '../components/ContentWordPreview';
import { normalizeContentGenerationOptions } from '../contentGenerationOptions';
import type { ExportFormatConfig } from '../../../shared/types/exportFormat';
import { DEFAULT_EXPORT_FORMAT } from '../../../shared/types/exportFormat';
import { formatOutlineTitle } from '../../../shared/utils/outlineNumbering';
import { getDefaultImageLayoutShares, type ImageLayoutKey } from '../../../../electron/shared/imageLayout/index.mjs';

interface ContentEditPageProps {
  stepNumber: string;
  hasOriginalPlan: boolean;
  hasPricedBoq?: boolean;
  pricedBoqSourceKind?: 'pdf' | 'docx';
  originalPlanContentHash?: string;
  outlineWordControlSnapshot?: OutlineWordControlOptions;
  outlineData: OutlineData | null;
  task?: BackgroundTaskState;
  adjustmentTask?: BackgroundTaskState;
  /** 已启用投标文件 AI 调整：小节修改交给调整任务，主按钮只做全文重新生成。 */
  documentAdjustmentEnabled?: boolean;
  documentExporting?: boolean;
  rulePageCompileTask?: BackgroundTaskState;
  contentGenerationRuntime?: ContentGenerationRuntimeState;
  contentGenerationOptions?: ContentGenerationOptions;
  exportTemplateId: string;
  sections: ContentGenerationSections;
  bidTemplateExists?: boolean;
  bidTemplateChapterIds?: string[];
  onOpenGenerationSettingsAppearance: () => void;
  onContentGenerationOptionsChange: (options: ContentGenerationOptions) => Promise<void>;
  onContentGenerationReset: () => Promise<void>;
  onBusinessFillReviewSave: (submission: BusinessFillReviewSubmission) => Promise<void>;
}

type TreeStatus = ContentGenerationSectionStatus | 'partial' | 'planning' | 'pending' | 'export';

interface OutlineNodeMeta {
  status: TreeStatus;
  leafCount: number;
  words: number;
}

type ContentGenerationAction = 'start' | 'continue' | 'regenerate' | 'regenerate_section';

const OUTLINE_SPLITTER_WIDTH = 8;

// 布局开关只上报当前配图比例档位可用的布局，档位份额为 0 的布局不计入统计。
function buildImageLayoutUsage(options: ContentGenerationOptions) {
  const defaultShares = getDefaultImageLayoutShares(options.imageQuantity);
  const usage = (key: ImageLayoutKey, enabled: boolean) => (defaultShares[key] > 0 ? enabled : undefined);
  return {
    image_layout_single: usage('single', options.useSingleImageLayout),
    image_layout_image_text: usage('imageText', options.useImageTextLayout),
    image_layout_three_images: usage('threeImages', options.useThreeImagesLayout),
    image_layout_four_images: usage('fourImages', options.useFourImagesLayout),
  };
}

const statusLabels: Record<TreeStatus, string> = {
  idle: '待生成',
  running: '生成中',
  success: '已生成',
  error: '失败',
  partial: '部分生成',
  planning: '编排中',
  pending: '待处理',
  export: '导出生成',
};

const pendingModeDescriptions: Record<Exclude<OutlineContentMode, HtmlBodyOutlineContentMode>, string> = {
  'template-fill': '商务模版中没有该小节的章节（如招标文件为 PDF），导出时保留“待填写”提示，请导出后按招标文件格式补充。',
  'bid-letter': '点击生成正文后，后台将结合投标总价与全局事实自动填写本投标书/投标函。',
  'policy-declaration': '点击生成正文后，后台将核验企业资信与分项报价台账自动填写本政策声明函。',
  'product-config-list': '点击生成正文后，后台将对齐已核定分项报价台账自动填写本产品配置清单。',
  'energy-eco-list': '点击生成正文后，后台将结合企业资信库与招标文件自动填写本清单。',
  'rule-page': '商务模版中没有该小节的章节（如招标文件为 PDF），导出时保留“待填写”提示，请导出后按招标文件要求逐项编制并填写页码。',
  'directory-generate': '导出时根据实际页码自动生成目录。',
  'manual-fill': '该小节已标记为人工填写，请在导出后补充内容。',
  unclassified: '该小节尚未完成分类，请返回目录页点击“下一步”完成自动分类。',
};

function collectLeafItems(items: OutlineItem[]): OutlineItem[] {
  return items.flatMap((item) => item.children?.length ? collectLeafItems(item.children) : [item]);
}

// 查找从目录根节点到目标节点的路径。
function findItemPath(items: OutlineItem[], id: string): OutlineItem[] | null {
  for (const item of items) {
    if (item.id === id) {
      return [item];
    }

    if (item.children?.length) {
      const path = findItemPath(item.children, id);
      if (path) {
        return [item, ...path];
      }
    }
  }

  return null;
}

function getLeafContent(item: OutlineItem, sections: ContentGenerationSections) {
  const section = sections[item.id];
  return section && Object.prototype.hasOwnProperty.call(section, 'content')
    ? section.content || ''
    : item.content || '';
}

// 非 HTML 正文小节由商务模版章节决定状态（见 buildOutlineMeta）；目录在导出时自动生成，标记为独立导出态且不算待处理。
function getLeafStatus(item: OutlineItem, sections: ContentGenerationSections, businessChapterIds?: ReadonlySet<string>): TreeStatus {
  if (item.content_mode === 'directory-generate') return 'export';
  if (!isEffectiveHtmlBodyContentLeaf(item, businessChapterIds)) return 'pending';
  const section = sections[item.id];
  if (section?.status) {
    return section.status;
  }

  if (getLeafContent(item, sections).trim()) return 'success';
  return 'idle';
}

function getTreeStatus(item: OutlineItem, sections: ContentGenerationSections, businessChapterIds?: ReadonlySet<string>): TreeStatus {
  if (!item.children?.length) {
    return getLeafStatus(item, sections, businessChapterIds);
  }

  const childStatuses = item.children.map((child) => getTreeStatus(child, sections, businessChapterIds));
  if (childStatuses.some((status) => status === 'running')) {
    return 'running';
  }
  if (childStatuses.every((status) => status === 'export')) {
    return 'export';
  }
  if (childStatuses.every((status) => status === 'success' || status === 'export')) {
    return 'success';
  }
  if (childStatuses.every((status) => status === 'pending')) {
    return 'pending';
  }
  if (childStatuses.some((status) => status === 'error')) {
    return 'error';
  }
  if (childStatuses.some((status) => status === 'success' || status === 'partial' || status === 'pending')) {
    return 'partial';
  }

  return 'idle';
}

function getParentStatus(childStatuses: TreeStatus[]): TreeStatus {
  if (childStatuses.some((status) => status === 'running')) return 'running';
  if (childStatuses.every((status) => status === 'export')) return 'export';
  if (childStatuses.every((status) => status === 'success' || status === 'export')) return 'success';
  if (childStatuses.every((status) => status === 'pending')) return 'pending';
  if (childStatuses.some((status) => status === 'error')) return 'error';
  if (childStatuses.some((status) => status === 'success' || status === 'partial' || status === 'pending')) return 'partial';
  if (childStatuses.some((status) => status === 'planning')) return 'planning';
  return 'idle';
}

// 按整本导出规则展开总目录预览条目（自动跳过一级目录小节之前的封面等前置页并同步顺延章节号）。
function buildTocPreviewEntries(items: OutlineItem[], headings: ExportFormatConfig['headings']) {
  const flat: Array<{ item: OutlineItem; level: number }> = [];
  const walk = (nodes: OutlineItem[], level: number) => {
    for (const node of nodes) {
      flat.push({ item: node, level });
      if (node.children?.length) walk(node.children, level + 1);
    }
  };
  walk(items, 1);

  const firstToc = flat.find(({ item }) => !item.children?.length && item.content_mode === 'directory-generate')?.item;
  const tocId = firstToc?.id;
  const tocTopIndex = tocId ? flat.findIndex(({ item, level }) => level === 1 && item.id === tocId) : -1;

  return flat
    .map((entry, index) => ({ ...entry, index }))
    .filter(({ item, index }) => index > tocTopIndex && item.id !== tocId)
    .map(({ item, level }) => {
      const displayTitle = formatOutlineTitle(item.number || '', item.title, headings[Math.min(level - 1, 5)]);
      return {
        id: item.id,
        item,
        level,
        displayTitle,
      };
    });
}

// 商务模版整份一起填写，各章节共用填写状态；标签与页头“商务模版”一致。
function getBusinessFillPhaseLabel(businessFill: BusinessTemplateFillState | undefined, { paused, taskInFlight }: { paused: boolean; taskInFlight: boolean }) {
  if (!businessFill) return '待填写';
  if (businessFill.phase === 'completed') return '已完成';
  if (businessFill.status === 'skipped_missing_fact') return '未执行';
  if (businessFill.status === 'error') return '填写失败';
  if (businessFill.status === 'paused' || (paused && businessFill.status === 'running')) return '已暂停';
  if (businessFill.status === 'interrupted' || !taskInFlight) return '已中断';
  return businessFill.phase === 'reviewing' ? '待确认' : businessFill.phase === 'rendering' ? '回填 Word 中' : '填写中';
}

// 规则和页码各章节一起编制，共用编制状态。
function getRulePageLabel(rulePage: RulePageState | undefined, { paused, inFlight }: { paused: boolean; inFlight: boolean }) {
  if (!rulePage) return '待编制';
  if (rulePage.phase === 'completed') return '已编制';
  if (rulePage.status === 'error') return '编制失败';
  if (rulePage.status === 'paused' || (paused && rulePage.status === 'running')) return '已暂停';
  if (rulePage.status === 'interrupted' || !inFlight) return '已中断';
  return rulePage.phase === 'rendering' ? '回填 Word 中' : '编制中';
}

function getRulePageTreeStatus(rulePage: RulePageState | undefined, inFlight: boolean): TreeStatus {
  if (rulePage?.phase === 'completed') return 'success';
  if (rulePage?.status === 'error') return 'error';
  if (inFlight && rulePage?.status === 'running') return 'running';
  return 'pending';
}

// 商务章节在目录树中的圆点与父目录汇总沿用现有状态。
function getBusinessTreeStatus(businessFill: BusinessTemplateFillState | undefined, taskInFlight: boolean): TreeStatus {
  if (businessFill?.phase === 'completed') return 'success';
  if (businessFill?.status === 'error') return 'error';
  if (taskInFlight && businessFill?.status === 'running' && (businessFill.phase === 'filling' || businessFill.phase === 'rendering')) return 'running';
  return 'pending';
}

function buildOutlineMeta(
  items: OutlineItem[],
  sections: ContentGenerationSections,
  planning: boolean,
  sectionWords: Record<string, number> = {},
  businessChapterIds: Set<string> = new Set(),
  businessTreeStatus: TreeStatus = 'pending',
  ruleChapterIds: Set<string> = new Set(),
  ruleTreeStatus: TreeStatus = 'pending',
  runningHtmlNodeIds: Set<string> = new Set(),
  previewReadySectionIds: Set<string> = new Set(),
  taskInFlight = false,
) {
  const meta = new Map<string, OutlineNodeMeta>();

  function visit(item: OutlineItem): OutlineNodeMeta {
    if (!item.children?.length) {
      const htmlBody = isEffectiveHtmlBodyContentLeaf(item, businessChapterIds);
      const ai = item.content_mode === 'ai-generate';
      const baseStatus = ruleChapterIds.has(item.id) ? ruleTreeStatus
        : htmlBody || !businessChapterIds.has(item.id) ? getLeafStatus(item, sections, businessChapterIds) : businessTreeStatus;
      const words = htmlBody ? sectionWords[item.id] || 0 : 0;
      const hasDraft = htmlBody && (previewReadySectionIds.has(item.id) || words > 0);
      let status: TreeStatus = baseStatus;
      if (htmlBody && baseStatus === 'idle') {
        if (planning && ai) status = 'planning';
        else if (taskInFlight && (runningHtmlNodeIds.has(item.id) || hasDraft)) status = 'running';
        else if (hasDraft) status = 'partial';
      }
      const nodeMeta: OutlineNodeMeta = { status, leafCount: 1, words };
      meta.set(item.id, nodeMeta);
      return nodeMeta;
    }

    const children = item.children.map(visit);
    const nodeMeta = {
      status: getParentStatus(children.map((child) => child.status)),
      leafCount: children.reduce((sum, child) => sum + child.leafCount, 0),
      words: children.reduce((sum, child) => sum + child.words, 0),
    };
    meta.set(item.id, nodeMeta);
    return nodeMeta;
  }

  items.forEach(visit);
  return meta;
}

function ContentEditPage({
  stepNumber,
  hasOriginalPlan,
  hasPricedBoq = false,
  pricedBoqSourceKind,
  originalPlanContentHash,
  outlineWordControlSnapshot,
  outlineData,
  task,
  rulePageCompileTask,
  contentGenerationRuntime,
  adjustmentTask,
  documentAdjustmentEnabled = false,
  documentExporting = false,
  contentGenerationOptions,
  exportTemplateId,
  sections,
  bidTemplateExists = false,
  bidTemplateChapterIds,
  onOpenGenerationSettingsAppearance,
  onContentGenerationOptionsChange,
  onContentGenerationReset,
  onBusinessFillReviewSave,
}: ContentEditPageProps) {
  const { showToast } = useToast();
  const outline = outlineData?.outline;
  const allLeaves = useMemo(() => outline ? collectLeafItems(outline) : [], [outline]);
  const businessChapterIds = useMemo(() => {
    const tocIds = new Set(allLeaves.filter((item) => item.content_mode === 'directory-generate').map((item) => item.id));
    return new Set((bidTemplateChapterIds || []).filter((id) => !tocIds.has(id)));
  }, [allLeaves, bidTemplateChapterIds]);
  const leaves = useMemo(() => allLeaves.filter((item) => isEffectiveHtmlBodyContentLeaf(item, businessChapterIds)), [allLeaves, businessChapterIds]);
  const aiLeafCount = useMemo(() => allLeaves.filter((item) => item.content_mode === 'ai-generate').length, [allLeaves]);
  const [selectedItemId, setSelectedItemId] = useState('');
  const [collapsedOutlineIds, setCollapsedOutlineIds] = useState(() => new Set<string>());
  const workspaceRef = useRef<HTMLElement>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState<number>();
  const [outlineWidth, setOutlineWidth] = useState(360);
  const outlineDragStart = useRef({ x: 0, width: 0 });
  const hasOutline = Boolean(outline?.length);
  const maxOutlineWidth = workspaceWidth === undefined ? 560 : Math.min(560, Math.floor((workspaceWidth - OUTLINE_SPLITTER_WIDTH) / 2));
  const minOutlineWidth = Math.min(280, maxOutlineWidth);
  // 显示宽度、指针和键盘共用边界，右侧预览至少保留一半可用宽度。
  const clampOutlineWidth = (width: number) => Math.min(maxOutlineWidth, Math.max(minOutlineWidth, width));
  const visibleOutlineWidth = clampOutlineWidth(outlineWidth);

  // 主导航收展或窗口变窄时，按正文工作区的实际尺寸重新限宽。
  useLayoutEffect(() => {
    if (!hasOutline) return;
    const workspace = workspaceRef.current!;
    const measure = () => setWorkspaceWidth(workspace.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    return () => observer.disconnect();
  }, [hasOutline]);

  const [wordPreviewRequest, setWordPreviewRequest] = useState<{ sectionId: string; context: object; version: number }>();
  const [confirmRegenerateItem, setConfirmRegenerateItem] = useState<OutlineItem | null>(null);
  const [requirementItem, setRequirementItem] = useState<OutlineItem | null>(null);
  const [regenerateRequirement, setRegenerateRequirement] = useState('');
  const [statsCollapsed, setStatsCollapsed] = useState(false);
  const [progressNow, setProgressNow] = useState(Date.now);
  const [pausePending, setPausePending] = useState(false);
  const [developerStageActionPending, setDeveloperStageActionPending] = useState<'continue' | 'restart' | null>(null);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const [resetPending, setResetPending] = useState(false);
  const [sectionSubmitting, setSectionSubmitting] = useState(false);
  const [templateRequiredDialogOpen, setTemplateRequiredDialogOpen] = useState(false);
  const [concurrencyWarning, setConcurrencyWarning] = useState('');
  const [aiImageUnavailableTarget, setAiImageUnavailableTarget] = useState<'generation' | 'section' | null>(null);
  const [generationSubmitting, setGenerationSubmitting] = useState(false);
  const generationStarting = useRef(false);
  const [exportFormat, setExportFormat] = useState<ExportFormatConfig>(DEFAULT_EXPORT_FORMAT);
  const [developerMode, setDeveloperMode] = useState(false);
  // confirm：任务等待确认时打开；edit：填写完成后从“编辑提取结果”打开。
  const [businessReviewMode, setBusinessReviewMode] = useState<'confirm' | 'edit' | null>(null);
  const businessReviewOpen = businessReviewMode !== null;
  const [businessReview, setBusinessReview] = useState<BusinessFillReview | null>(null);
  const [businessReviewSaving, setBusinessReviewSaving] = useState(false);
  const firstLeafId = allLeaves[0]?.id || '';
  const selectedItem = useMemo(() => outline && selectedItemId ? findItemPath(outline, selectedItemId)?.at(-1) ?? null : null, [outline, selectedItemId]);
  // 定位到目录项时展开它的上级；手动折叠不经过这里。
  const selectOutlineItemById = useCallback((id: string) => {
    setSelectedItemId(id);
    setCollapsedOutlineIds((previous) => {
      if (!previous.size) return previous;
      const next = new Set(previous);
      findItemPath(outline!, id)?.slice(0, -1).forEach((item) => next.delete(item.id));
      return next.size === previous.size ? previous : next;
    });
  }, [outline]);
  const selectedIsLeaf = Boolean(selectedItem && !selectedItem.children?.length);
  const selectedIsWord = selectedIsLeaf && isEffectiveHtmlBodyContentLeaf(selectedItem, businessChapterIds);
  const selectedIsDirectory = selectedIsLeaf && selectedItem?.content_mode === 'directory-generate';
  const tocPreviewEntries = useMemo(
    () => (selectedIsDirectory && outline ? buildTocPreviewEntries(outline, exportFormat.headings) : []),
    [selectedIsDirectory, outline, exportFormat.headings],
  );
  // 清空、目录变化或新任务使旧预览失效；扫描和正式转换进度不触发临时转换。
  const hasContentTask = Boolean(
    task
    || contentGenerationRuntime?.html_output
    || Object.keys(contentGenerationRuntime?.section_words || {}).length
    || contentGenerationRuntime?.tasks?.length,
  );
  const wordContentContext = useMemo(() => ({}), [outlineData, hasContentTask, task?.task_id,
    contentGenerationRuntime?.content_revision, adjustmentTask?.task_id, adjustmentTask?.status]);
  const running = task?.status === 'running';
  const pausing = task?.status === 'pausing' || pausePending;
  const paused = task?.status === 'paused';
  const taskFailed = task?.status === 'error';
  const taskInFlight = running || pausing;
  const phaseVisible = taskInFlight || paused || taskFailed;
  useEffect(() => {
    if (!taskInFlight) return;
    setProgressNow(Date.now());
    const timer = window.setInterval(() => setProgressNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [taskInFlight]);
  const documentAdjusting = adjustmentTask?.status === 'running' || adjustmentTask?.status === 'pausing';
  const documentWriteBusy = documentAdjusting || documentExporting;
  const taskBlocksGeneration = taskInFlight || paused || sectionSubmitting || generationSubmitting || documentWriteBusy;
  const contentStats = task?.stats?.content;
  const previewReadySectionIds = useMemo(() => new Set(contentStats?.preview_ready_section_ids || []), [contentStats?.preview_ready_section_ids]);
  const originalRestoration = hasOriginalPlan && typeof contentStats?.original_restoration?.total_words === 'number' && contentStats.original_restoration.source_hash === originalPlanContentHash
    ? contentStats?.original_restoration : undefined;
  const developerStageGate = developerMode && paused ? contentStats?.developer_stage_gate : undefined;
  const progressDetail = task?.progress_detail || contentStats?.output_progress;
  const planning = phaseVisible && contentStats?.phase === 'planning';
  const restoring = phaseVisible && contentStats?.phase === 'restoring';
  const auditing = phaseVisible && contentStats?.phase === 'auditing';
  const tableCleaning = phaseVisible && contentStats?.phase === 'table-cleaning';
  const layoutChecking = phaseVisible && contentStats?.phase === 'layout-checking';
  const contentCorrecting = auditing || tableCleaning;
  const sectionWords = contentGenerationRuntime?.section_words;
  // 商务模版填写与正文并行；没有 AI 小节时只填写商务模版。
  const businessFill = contentGenerationRuntime?.business_fill ?? contentStats?.business_fill;
  const businessTreeStatus = getBusinessTreeStatus(businessFill, taskInFlight);
  const businessPhaseLabel = getBusinessFillPhaseLabel(businessFill, { paused, taskInFlight });
  // 规则和页码与商务模版填写并行编制，也可单独“重新编制”；有商务模版章节的规则和页码小节按编制状态显示。
  const rulePage = contentGenerationRuntime?.rule_page ?? contentStats?.rule_page;
  const rulePageCompiling = rulePageCompileTask?.status === 'running' || rulePageCompileTask?.status === 'pausing';
  const rulePageInFlight = taskInFlight || rulePageCompiling;
  const ruleChapterIds = useMemo(() => new Set(allLeaves
    .filter((item) => item.content_mode === 'rule-page' && businessChapterIds.has(item.id))
    .map((item) => item.id)), [allLeaves, businessChapterIds]);
  const rulePageLabel = getRulePageLabel(rulePage, { paused, inFlight: rulePageInFlight });
  const ruleTreeStatus = getRulePageTreeStatus(rulePage, rulePageInFlight);
  const runningHtmlNodeIds = useMemo(() => new Set(
    (contentGenerationRuntime?.tasks || [])
      .filter((t) => t.status === 'running' && (t.outputKind === 'section-html' || t.kind === 'fixed-flow'))
      .flatMap((t) => t.targetNodeIds || []),
  ), [contentGenerationRuntime?.tasks]);
  const canPreviewHtmlLeaf = useCallback((item: OutlineItem | null | undefined) => {
    if (!item || item.children?.length || !isEffectiveHtmlBodyContentLeaf(item, businessChapterIds)) return false;
    if (item.content_mode === 'priced-boq' && hasPricedBoq && pricedBoqSourceKind === 'docx') return true;
    const leafStatus = getLeafStatus(item, sections, businessChapterIds);
    return leafStatus === 'success' || previewReadySectionIds.has(item.id) || (sectionWords?.[item.id] || 0) > 0;
  }, [businessChapterIds, hasPricedBoq, previewReadySectionIds, pricedBoqSourceKind, sectionWords, sections]);
  const outlineMeta = useMemo(() => outlineData?.outline
    ? buildOutlineMeta(
        outlineData.outline,
        sections,
        planning,
        sectionWords,
        businessChapterIds,
        businessTreeStatus,
        ruleChapterIds,
        ruleTreeStatus,
        runningHtmlNodeIds,
        previewReadySectionIds,
        taskInFlight,
      )
    : new Map<string, OutlineNodeMeta>(), [outlineData, planning, sections, sectionWords, businessChapterIds, businessTreeStatus, ruleChapterIds, ruleTreeStatus, runningHtmlNodeIds, previewReadySectionIds, taskInFlight]);
  const contentSummary = useMemo(() => leaves.reduce((summary, item) => {
    const status = getLeafStatus(item, sections, businessChapterIds);
    return {
      completedCount: summary.completedCount + (status === 'success' ? 1 : 0),
      failedCount: summary.failedCount + (status === 'error' ? 1 : 0),
      totalWords: summary.totalWords + (outlineMeta.get(item.id)?.words || 0),
    };
  }, { completedCount: 0, failedCount: 0, totalWords: 0 }), [businessChapterIds, leaves, outlineMeta, sections]);
  const { completedCount, failedCount, totalWords } = contentSummary;
  // 待处理只统计没有商务模版章节的非 HTML 正文小节，有章节的按商务填写状态显示；目录在导出时自动生成，不计入。
  const modeCounts = allLeaves.reduce<Record<OutlineContentMode, number>>((counts, item) => {
    if (item.content_mode && !(!isEffectiveHtmlBodyContentLeaf(item, businessChapterIds) && businessChapterIds.has(item.id))) counts[item.content_mode] += 1;
    return counts;
  }, { 'ai-generate': 0, 'template-fill': 0, 'bid-letter': 0, 'policy-declaration': 0, 'product-config-list': 0, 'priced-boq': 0, 'bid-opening-summary': 0, 'itemized-pricing': 0, 'energy-eco-list': 0, 'engineering-appendix': 0, 'rule-page': 0, 'directory-generate': 0, 'manual-fill': 0, unclassified: 0 });
  const pendingCount = modeCounts['template-fill'] + modeCounts['rule-page'] + modeCounts['manual-fill'];
  const progress = leaves.length ? Math.round((completedCount / leaves.length) * 100) : 0;
  const planningTotal = contentStats?.planning_total || aiLeafCount;
  const planningCompleted = contentStats?.planning_completed || 0;
  const planningProgress = planningTotal ? Math.round((planningCompleted / planningTotal) * 100) : 0;
  const minimumWords = contentStats?.minimum_words ?? outlineWordControlSnapshot?.minimumWords ?? 0;
  const maximumWords = contentStats?.maximum_words ?? outlineWordControlSnapshot?.maximumWords ?? 0;
  const currentWords = contentStats?.current_words ?? totalWords;
  const retryingTableCleanup = taskFailed && contentStats?.phase === 'table-cleaning';
  const retryingLayoutCheck = taskFailed && contentStats?.phase === 'layout-checking';
  const retryingWordConversion = taskFailed && ['sections-completed', 'word-converting'].includes(contentStats?.phase || '');
  const retryingConsistency = taskFailed && contentStats?.phase === 'auditing';
  const retryingSectionModification = taskFailed && (contentGenerationRuntime?.mode === 'single-section' || Boolean(contentGenerationRuntime?.target_item_id)) && ['generating', 'specialized-generating'].includes(contentStats?.phase || '');
  const retryingBodyGeneration = taskFailed && contentGenerationRuntime?.mode !== 'single-section' && !contentGenerationRuntime?.target_item_id && ['generating', 'specialized-generating'].includes(contentStats?.phase || '');
  const retryingPlannedTasks = taskFailed && Boolean(contentGenerationRuntime?.tasks?.some((item) => (item.status === 'error' || item.status === 'skipped_missing_fact') && item.ruleId !== 'rule-page'));
  const selectedIsRuleChapter = Boolean(selectedItem && ruleChapterIds.has(selectedItem.id));
  // 规则和页码尚未编制完成时不预览，显示编制状态。
  const selectedIsBusinessWord = Boolean(selectedItem && selectedIsLeaf && !isEffectiveHtmlBodyContentLeaf(selectedItem, businessChapterIds) && businessChapterIds.has(selectedItem.id)
    && (!selectedIsRuleChapter || rulePage?.phase === 'completed'));
  // 结果文档重新回填（商务回填完成、编辑保存、规则和页码编制完成）或目录、章节变化时撤下旧的商务预览。
  const businessDocumentVersion = businessFill?.phase === 'completed' ? businessFill.updated_at : businessFill?.phase;
  const rulePageDocumentVersion = rulePage?.phase === 'completed' ? rulePage.updated_at : rulePage?.phase;
  const businessWordContext = useMemo(() => ({}), [wordContentContext, bidTemplateChapterIds, businessDocumentVersion, rulePageDocumentVersion]);
  const rulePageRecompileDisabled = taskBlocksGeneration || rulePageCompiling || task?.status === 'error';
  const recompileRulePage = async () => {
    try {
      await window.yibiao!.tasks.startRulePageCompile();
      trackConfigUsage({ content_generation_action: 'recompile_rule_page' });
      showToast('已开始重新编制规则和页码小节', 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '重新编制失败', 'error');
    }
  };
  const selectedCanPreviewHtmlWord = selectedIsWord && canPreviewHtmlLeaf(selectedItem);
  const selectedWordContext = selectedIsBusinessWord ? businessWordContext : wordContentContext;
  const wordRequestVersion = wordPreviewRequest?.sectionId === selectedItemId && wordPreviewRequest.context === selectedWordContext
    ? wordPreviewRequest.version : 0;

  useEffect(() => {
    if (!selectedItemId || wordRequestVersion > 0) return;
    if (selectedCanPreviewHtmlWord) {
      setWordPreviewRequest((previous) => ({ sectionId: selectedItemId, context: wordContentContext, version: (previous?.version || 0) + 1 }));
    } else if (selectedIsBusinessWord) {
      setWordPreviewRequest((previous) => ({ sectionId: selectedItemId, context: businessWordContext, version: (previous?.version || 0) + 1 }));
    }
  }, [businessWordContext, selectedCanPreviewHtmlWord, selectedIsBusinessWord, selectedItemId, wordContentContext, wordRequestVersion]);
  const businessOnly = !leaves.length && bidTemplateExists;
  const businessFillPending = bidTemplateExists && businessFill?.phase !== 'completed';
  const retryingBusinessFill = taskFailed && (businessFill?.status === 'error' || businessFill?.status === 'skipped_missing_fact');
  const canContinueFailedTask = taskFailed && (
    Boolean(contentGenerationRuntime?.tasks?.some((item) => item.status !== 'success'))
    || retryingWordConversion
    || retryingConsistency
    || retryingSectionModification
    || retryingBodyGeneration
    || retryingTableCleanup
    || retryingLayoutCheck
    || retryingBusinessFill
    || retryingPlannedTasks
  );
  const businessCompleted = businessOnly && task?.status === 'success' && businessFill?.phase === 'completed';
  const businessFillSummary = businessFill?.phase === 'completed'
    ? `已填 ${businessFill.filled_count} 项，人工 ${businessFill.manual_count} 项，无法确定 ${businessFill.unresolved.length} 项`
    : '';
  const businessFillLabel = businessFill?.phase === 'completed' ? businessFillSummary : businessPhaseLabel;
  // 与一级目录确认相同：任务运行中等待确认时自动弹窗，关闭后可从命令栏重新打开。
  const awaitingBusinessReview = taskInFlight && businessFill?.phase === 'reviewing' && businessFill.status === 'running';
  // 等待确认时打开确认弹窗；填写完成后可随时编辑，与正文生成并行不冲突。
  const businessReviewEditable = awaitingBusinessReview || businessFill?.phase === 'completed';
  const businessFillTitle = businessFill?.status === 'error'
    ? `失败原因：${businessFill.error || '未知错误'}`
    : businessFill?.phase === 'completed' && businessFill.unresolved.length
      ? `无法确定的字段：\n${businessFill.unresolved.map((item) => `${item.label}：${item.reason}`).join('\n')}`
      : `商务模版的 AI 字段和附件由副 Agent 结合资信库、招标文件和全局事实填写，确认后回填 Word；签字和盖章保留人工处理。`;
  const latestTaskLog = task?.logs?.[task.logs.length - 1] || '';
  const taskErrorMessage = task?.error || latestTaskLog || '正文生成任务失败';
  // 单轮审计：先并发核对各小节事实，再由主 Agent 跨节比对并统一修复。
  const consistencyStatus = contentStats?.consistency_status || 'extracting';
  const consistencyExtractCompleted = contentStats?.consistency_extract_completed || 0;
  const consistencyExtractTotal = contentStats?.consistency_extract_total || 0;
  const auditProgress = consistencyStatus === 'completed' ? 100 : consistencyStatus === 'running' ? 60
    : consistencyExtractTotal ? Math.round((consistencyExtractCompleted / consistencyExtractTotal) * 50) : 0;
  const tableCleanupTotal = contentStats?.table_cleanup_total || 0;
  const tableCleanupCompleted = contentStats?.table_cleanup_completed || 0;
  const tableCleanupProgress = tableCleanupTotal ? Math.round((tableCleanupCompleted / tableCleanupTotal) * 100) : 0;
  const auditCorrectionCount = consistencyStatus === 'completed' ? '已完成' : consistencyStatus === 'running' ? '比对修复中'
    : `${consistencyExtractCompleted}/${consistencyExtractTotal}`;
  const contentCorrectionProgress = tableCleaning ? tableCleanupProgress : auditProgress;
  const contentCorrectionCount = tableCleaning
    ? tableCleanupTotal ? `${tableCleanupCompleted}/${tableCleanupTotal}` : '检查中'
    : auditCorrectionCount;
  const wordTargetText = minimumWords > 0 && maximumWords > 0 ? `${minimumWords} 至 ${maximumWords} 字` : minimumWords > 0 ? `不少于 ${minimumWords} 字` : maximumWords > 0 ? `不超过 ${maximumWords} 字` : '未限制';
  const htmlOutputProgress = progressDetail?.mode === 'html' || progressDetail?.mode === 'html-single';
  const currentProgressDetail = (phaseVisible || htmlOutputProgress) && progressDetail?.phase === contentStats?.phase ? progressDetail : undefined;
  // 任务成功且 Word 全部转换后展示整体完成信号，只改页面文案，不改变后端阶段和进度计算。
  const contentCompleted = htmlOutputProgress && task?.status === 'success' && currentProgressDetail?.phase === 'word-completed';
  const singleSectionCompleted = contentCompleted && currentProgressDetail?.mode === 'html-single';
  const completedLabel = singleSectionCompleted ? '小节修改完成' : '全部完成';
  const completedImageCount = Object.values(contentStats?.workflow_progress?.steps['generating/0/images']?.items || {})
    .filter((item) => item.status === 'success').length;
  const completedDescription = singleSectionCompleted
    ? '小节修改完成，Word 已更新。'
    : `正文生成全部完成：共 ${currentProgressDetail?.total || 0} 个小节，实际 ${contentStats?.generated_html_words || 0} 字${completedImageCount ? `，新增配图 ${completedImageCount} 张` : ''}，Word 已全部生成。`;
  const displayProgress = htmlOutputProgress ? task?.progress || 0 : currentProgressDetail ? currentProgressDetail.phase_progress : planning ? planningProgress : contentCorrecting ? contentCorrectionProgress : progress;
  const displayProgressLabel = contentCompleted ? completedLabel : currentProgressDetail ? currentProgressDetail.phase_label : planning ? '编排统计' : restoring ? '原方案还原' : contentCorrecting ? '内容矫正' : '生成统计';
  // 编辑类步骤按累计完成数展示，不以随分批派发增长的已派发数作分母。
  const displayProgressCount = currentProgressDetail?.cumulative && currentProgressDetail.unit
    ? `已完成 ${currentProgressDetail.completed} ${currentProgressDetail.unit}${currentProgressDetail.failed ? `，失败 ${currentProgressDetail.failed} ${currentProgressDetail.unit}` : ''}`
    : currentProgressDetail?.unit
    ? `${currentProgressDetail.completed}/${currentProgressDetail.total}${currentProgressDetail.unit}`
    : currentProgressDetail?.indeterminate ? '处理中' : auditing ? auditCorrectionCount : htmlOutputProgress && currentProgressDetail
    ? `${currentProgressDetail.completed}/${currentProgressDetail.total}`
    : planning
    ? `${planningCompleted}/${planningTotal}`
    : restoring && currentProgressDetail
      ? `${currentProgressDetail.completed}/${currentProgressDetail.total}`
    : contentCorrecting
      ? contentCorrectionCount
          : `${completedCount}/${leaves.length}`;
  const progressPhaseLabel = contentCompleted ? completedLabel : currentProgressDetail ? currentProgressDetail.phase_label : planning ? '正文编排' : restoring ? '原方案还原' : contentCorrecting ? '内容矫正' : '正文生成';
  const progressTone = planning || contentCompleted
    ? 'success'
    : contentCorrecting
      ? 'sky'
      : 'primary';
  const progressActive = taskInFlight && (htmlOutputProgress || planning || restoring || contentCorrecting);
  const stepSeconds = currentProgressDetail?.started_at
    ? Math.max(0, Math.floor(((taskInFlight ? progressNow : Date.parse(task?.updated_at || currentProgressDetail.started_at)) - Date.parse(currentProgressDetail.started_at)) / 1000)) : 0;
  const workflowDescription = currentProgressDetail?.started_at ? [
    currentProgressDetail.step_label,
    currentProgressDetail.unit
      ? `成功 ${currentProgressDetail.completed}${currentProgressDetail.cumulative ? '' : `/${currentProgressDetail.total}`} ${currentProgressDetail.unit}` : '',
    currentProgressDetail.running ? `处理中 ${currentProgressDetail.running}（含队列等待）` : '',
    currentProgressDetail.pending ? `待处理 ${currentProgressDetail.pending}` : '',
    currentProgressDetail.failed ? `失败或待修复 ${currentProgressDetail.failed}` : '',
    currentProgressDetail.cancelled ? `已中断 ${currentProgressDetail.cancelled}` : '',
    currentProgressDetail.detail_text, currentProgressDetail.activity,
    `本次步骤用时 ${Math.floor(stepSeconds / 60)}分${stepSeconds % 60}秒`,
  ].filter(Boolean).join('；') : '';
  const progressDescription = developerStageGate
    ? `${progressPhaseLabel}阶段已完成。可继续下一阶段，或从正文编排重新执行全部阶段。`
    : taskFailed
    ? taskErrorMessage
    : contentCompleted
    ? completedDescription
    : workflowDescription
    ? `${paused ? '已暂停：' : ''}${workflowDescription}`
    : layoutChecking
    ? `${paused ? '已暂停：' : ''}${currentProgressDetail?.step_label || '正在检测页栏留白'}，补写 ${contentStats?.layout_completed || 0}/${contentStats?.layout_total || 0} 个小节。`
    : htmlOutputProgress && currentProgressDetail && ['generating', 'specialized-generating', 'sections-completed', 'word-converting', 'word-completed'].includes(currentProgressDetail.phase)
    ? `${paused ? '已暂停：' : ''}${currentProgressDetail.phase_label}，${['generating', 'specialized-generating'].includes(currentProgressDetail.phase) ? '已保存' : '已完成'} ${currentProgressDetail.completed}/${currentProgressDetail.total} 个小节。`
    : planning
    ? paused ? `正文生成已暂停在编排阶段，已完成 ${planningCompleted}/${planningTotal} 个小节。` : `正在编排正文结构，已完成 ${planningCompleted}/${planningTotal} 个小节。`
    : restoring
      ? paused
        ? `正文生成已暂停在原方案还原阶段，已完成 ${progressDetail?.completed || 0}/${progressDetail?.total || 0} 个小节。`
        : `${progressDetail?.step_label || '正在还原原方案内容'}，已完成 ${progressDetail?.completed || 0}/${progressDetail?.total || 0} 个小节。`
    : auditing
      ? `${paused ? '已暂停：' : ''}${consistencyStatus === 'extracting'
        ? `一致性审计：正在并发核对小节事实，已完成 ${consistencyExtractCompleted}/${consistencyExtractTotal} 个小节。`
        : `一致性审计：主 Agent 跨节比对并统一修复。${contentStats?.consistency_summary || ''}`}`
      : tableCleaning
        ? `${paused ? '已暂停：' : ''}将数据表格转换为普通文字，保留图片表格。${tableCleanupTotal ? `已处理 ${tableCleanupCompleted}/${tableCleanupTotal} 个小节。` : '正在检查本次正文。'}`
          : pausing
            ? '正在暂停正文生成，已发出的 AI 请求完成后会停止调度新任务。'
            : running
              ? latestTaskLog || '正文生成任务正在运行。'
              : paused
                ? '正文生成已暂停，可点击继续。'
                : completedCount
                  ? `已生成 ${completedCount} 个小节，共 ${totalWords} 字。`
                  : '点击生成正文后，目录会实时显示每个小节状态。';
  // 没有 AI 小节时进度区改为展示商务模版填写状态。
  const businessPanel = businessOnly ? {
    progress: businessCompleted ? 100 : task?.progress || 0,
    label: businessCompleted ? '商务模版填写完成' : '商务模版填写',
    count: businessFillLabel,
    tone: businessCompleted ? 'success' as const : 'primary' as const,
    description: taskFailed
      ? taskErrorMessage
      : businessCompleted
        ? `商务模版填写完成：${businessFillSummary}。`
        : pausing
          ? '正在暂停商务模版填写。'
          : paused
            ? '商务模版填写已暂停，可点击继续。'
            : running
              ? latestTaskLog || '商务模版填写中。'
              : '当前目录没有 AI 生成小节，点击“填写商务模版”后将结合资信库和招标文件填写商务模版。',
    ...(ruleChapterIds.size ? { rulePage: `规则和页码：${rulePage?.phase === 'completed' ? `已编制 ${rulePage.table_count} 张表，${rulePage.row_count} 行` : rulePageLabel}` } : {}),
  } : null;
  const selectedStatus = selectedItem ? outlineMeta.get(selectedItem.id)?.status || 'idle' : 'idle';
  useEffect(() => {
    if (!awaitingBusinessReview) {
      setBusinessReviewMode((current) => current === 'confirm' ? null : current);
      return;
    }
    setBusinessReviewMode('confirm');
  }, [awaitingBusinessReview, task?.task_id]);

  useEffect(() => {
    if (!businessReviewOpen) return;
    let cancelled = false;
    setBusinessReview(null);
    window.yibiao.technicalPlan.getBusinessFillReview()
      .then((review) => { if (!cancelled) setBusinessReview(review); })
      .catch((error) => { if (!cancelled) showToast(error instanceof Error ? error.message : '读取商务模版字段值失败', 'error'); });
    return () => { cancelled = true; };
  }, [businessReviewOpen, showToast]);

  const confirmBusinessReview = async (submission: BusinessFillReviewSubmission) => {
    if (!task?.task_id) return;
    try {
      setBusinessReviewSaving(true);
      await window.yibiao.tasks.confirmBusinessFillReview({ taskId: task.task_id, ...submission });
      setBusinessReviewMode(null);
      showToast('已确认商务模版字段值，正在回填 Word', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '确认商务模版字段值失败', 'error');
    } finally {
      setBusinessReviewSaving(false);
    }
  };

  // 填写完成后编辑字段值：Main 按新值重新回填 Word 后保存。
  const saveBusinessReviewEdit = async (submission: BusinessFillReviewSubmission) => {
    try {
      setBusinessReviewSaving(true);
      await onBusinessFillReviewSave(submission);
      setBusinessReviewMode(null);
      showToast('商务模版字段值已保存，并重新回填 Word', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存商务模版字段值失败', 'error');
    } finally {
      setBusinessReviewSaving(false);
    }
  };

  // 确认模式下点击“稍后处理”时，立即按当前 AI 填写结果回填初版商务 Word 收尾，不挂起后台任务。
  const deferBusinessReview = async () => {
    if (businessReviewMode !== 'confirm') {
      setBusinessReviewMode(null);
      return;
    }
    if (!task?.task_id) return;
    try {
      setBusinessReviewSaving(true);
      await window.yibiao.tasks.confirmBusinessFillReview({ taskId: task.task_id, values: null });
      setBusinessReviewMode(null);
      showToast('已先按当前结果回填商务模版，可随时点击“编辑提取结果”继续核对修改', 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '确认商务模版字段值失败', 'error');
    } finally {
      setBusinessReviewSaving(false);
    }
  };

  // 用户修改字段值时停止当前弹窗的自动确认计时。
  const suppressBusinessReviewAutoConfirmation = () => {
    if (!task?.task_id) return;
    void window.yibiao.tasks.suppressBusinessFillReviewAutoConfirmation({ taskId: task.task_id }).catch(() => undefined);
  };

  const generationButtonLabel = pausing
    ? '正在暂停中...'
    : running
      ? '暂停'
      : paused
        ? '继续'
        : retryingSectionModification
          ? '继续小节修改'
        : retryingConsistency
          ? '继续一致性审计'
        : retryingWordConversion
          ? '继续 Word 转换'
        : retryingTableCleanup
          ? '继续去表格'
        : retryingLayoutCheck
          ? '继续格式自检'
        : retryingBusinessFill && businessOnly
          ? '继续填写商务模版'
        : canContinueFailedTask
          ? (businessOnly ? '继续填写商务模版' : '继续生成')
        : businessOnly
          ? businessFill?.phase === 'completed' || documentAdjustmentEnabled ? '重新填写商务模版' : '填写商务模版'
          // 启用 AI 调整后只能全文重新生成（同时退出 AI 调整），小节补写和修改通过 AI 调整完成。
          : documentAdjustmentEnabled
            ? '重新生成正文'
          : completedCount === leaves.length && leaves.length
              ? businessFillPending ? '填写商务模版' : '重新生成正文'
              : completedCount > 0
                ? '继续生成正文'
                : '生成正文';

  useEffect(() => {
    if (!outline?.length) {
      setSelectedItemId('');
      return;
    }

    if (!selectedItem) {
      selectOutlineItemById(firstLeafId || outline[0].id);
    }
  }, [firstLeafId, outline, selectedItem, selectOutlineItemById]);

  useEffect(() => {
    window.yibiao?.config.load()
      .then((config) => {
        setDeveloperMode(Boolean(config.developer_mode));
        if (config.export_format) {
          setExportFormat(config.export_format);
        }
      })
      .catch((error) => console.warn('读取开发者模式失败', error));
  }, []);

  useEffect(() => {
    if (task?.status !== 'running') {
      setPausePending(false);
    }
    if (task?.status !== 'paused') {
      setDeveloperStageActionPending(null);
    }
  }, [task?.status]);

  const pauseGeneration = async () => {
    if (!running) {
      return;
    }

    setPausePending(true);
    try {
      await window.yibiao?.tasks.pauseContentGeneration();
      showToast('正在暂停正文生成，当前 AI 请求完成后会停止调度新任务', 'info');
    } catch (error) {
      setPausePending(false);
      showToast(error instanceof Error ? error.message : '暂停正文生成失败', 'error');
    }
  };

  const resumeGeneration = async () => {
    if (!paused) {
      return;
    }

    if (developerStageGate) setDeveloperStageActionPending('continue');
    try {
      await window.yibiao?.tasks.startContentGeneration({
        resume: true,
        ...(developerStageGate ? { developerStageAction: 'continue', developerStage: developerStageGate } : {}),
      });
      showToast(developerStageGate ? '已开始执行下一阶段' : '已继续正文生成任务', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '继续正文生成失败', 'error');
    } finally {
      setDeveloperStageActionPending(null);
    }
  };

  // 新建正文会话前确认“长嘛样”中保存的模板仍然存在。
  const ensureValidContentTemplate = async () => {
    const template = exportTemplateId ? await window.yibiao?.templates.get(exportTemplateId) : null;
    if (template) return true;
    setTemplateRequiredDialogOpen(true);
    return false;
  };

  // 开发者阶段停点直接复用全量重新生成，不保留当前阶段产物。
  const restartContentGeneration = async () => {
    if (!developerStageGate || developerStageActionPending) return;
    try {
      if (!await ensureValidContentTemplate()) return;
      setDeveloperStageActionPending('restart');
      await window.yibiao?.tasks.startContentGeneration({ developerRestart: true, regenerate: true });
      showToast('已从正文编排重新执行全部阶段', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '重新执行正文生成失败', 'error');
    } finally {
      setDeveloperStageActionPending(null);
    }
  };

  // 停止当前任务并清空正文阶段，供开发者从头重试完整流程。
  const resetContentGeneration = async () => {
    if (resetPending) return;
    setResetPending(true);
    try {
      await onContentGenerationReset();
      setResetDialogOpen(false);
      showToast('正文阶段已重置', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '重置正文阶段失败', 'error');
    } finally {
      setResetPending(false);
    }
  };

  // 失败续跑统一续接未完成的正文会话及后处理阶段，已落盘产物与健康会话均保留。
  const retryFailedSections = async () => {
    if (taskBlocksGeneration || !canContinueFailedTask) return;
    try {
      await window.yibiao?.tasks.startContentGeneration({ retryFailedSections: true });
      trackConfigUsage({ content_generation_action: 'retry_failed_sections' });
      showToast(retryingBusinessFill && !retryingWordConversion && !retryingConsistency && !retryingSectionModification && !retryingBodyGeneration && !retryingTableCleanup && !retryingLayoutCheck
        ? '商务模版填写已从原会话继续'
        : retryingLayoutCheck ? '格式自检已从原进度继续' : retryingTableCleanup ? '去表格已从原会话继续' : retryingSectionModification ? '小节修改已从原会话继续' : retryingConsistency ? '一致性审计已从原会话继续' : retryingWordConversion ? 'Word 转换已在后台继续' : '正文生成已从断点继续', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '继续正文生成失败', 'error');
    }
  };

  // 暂停继续与失败续跑按当前阶段统一从断点恢复，避免中断后误入全量重新生成。
  const handleGenerationButtonClick = () => {
    if (running) {
      void pauseGeneration();
      return;
    }
    if (paused) {
      void resumeGeneration();
      return;
    }
    if (canContinueFailedTask) {
      void retryFailedSections();
      return;
    }
    void startGeneration();
  };

  const launchContentGeneration = async ({
    savedGenerationOptions,
    config,
    regenerate,
    contentGenerationAction,
  }: {
    savedGenerationOptions: ContentGenerationOptions;
    config?: ClientConfig | null;
    regenerate: boolean;
    contentGenerationAction: ContentGenerationAction;
  }) => {
    if (!outlineData?.outline?.length) {
      showToast('请先生成目录', 'info');
      return;
    }

    await window.yibiao?.tasks.startContentGeneration({
      regenerate,
      generationOptions: savedGenerationOptions,
    });
    trackConfigUsage({
      table_requirement: savedGenerationOptions.tableRequirement,
      use_svg_images: savedGenerationOptions.imageQuantity > 0,
      use_ai_images: savedGenerationOptions.useAiImages,
      image_quantity: savedGenerationOptions.imageQuantity,
      ...buildImageLayoutUsage(savedGenerationOptions),
      content_generation_action: contentGenerationAction,
      enable_consistency_audit: true,
      consistency_repair_mode: 'agent',
      enable_original_plan_coverage_audit: false,
    }, config);
    showToast(businessOnly
      ? '商务模版填写任务已在后台启动'
      : regenerate ? '正文重新生成任务已在后台启动' : '正文生成任务已在后台启动', 'success');
  };

  // AI 生图开启但生图模型不可用时先弹窗提醒；用户继续后直接关闭本项目 AI 生图，编排阶段不再安排 AI 图片。
  const resolveAiImageOptions = async (
    options: ContentGenerationOptions,
    imageModelAvailable: boolean,
    target: 'generation' | 'section',
    disableAiImages: boolean,
  ) => {
    if (options.imageQuantity <= 0 || !options.useAiImages) return options;
    if (disableAiImages) {
      const nextOptions = { ...options, useAiImages: false };
      await onContentGenerationOptionsChange(nextOptions);
      return nextOptions;
    }
    if (imageModelAvailable) return options;
    setAiImageUnavailableTarget(target);
    return null;
  };

  // 启动前提醒当前模型并发偏低；用户确认后仍使用最新配置，重复点击不重复提交。
  const startGeneration = async (confirmedConcurrency = false, disableAiImages = false) => {
    if (generationStarting.current || taskBlocksGeneration || (concurrencyWarning && !confirmedConcurrency)) return;
    if (!outlineData?.outline?.length) {
      showToast('请先生成目录', 'info');
      return;
    }

    generationStarting.current = true;
    setGenerationSubmitting(true);
    if (confirmedConcurrency) setConcurrencyWarning('');
    try {
      // 没有 AI 小节时只填写商务模版，不需要正文模板和并发提示。
      if (leaves.length && !await ensureValidContentTemplate()) return;
      const config = await window.yibiao?.config.load();
      if (leaves.length && config && !confirmedConcurrency && (config.concurrency_limit < 50 || config.image_model.concurrency_limit < 50)) {
        setConcurrencyWarning(`当前设置的文本模型并发${config.concurrency_limit}，生图模型并发${config.image_model.concurrency_limit}，建议设置50或更高，否则生成速度会比较慢`);
        return;
      }
      const nextImageModelStatus = config?.image_model?.status || 'untested';
      const nextImageModelAvailable = nextImageModelStatus === 'available';
      const normalizedOptions = normalizeContentGenerationOptions(contentGenerationOptions, nextImageModelAvailable);
      // 没有 AI 小节时只填写商务模版，不涉及生图，不提示 AI 生图不可用。
      const savedGenerationOptions = leaves.length
        ? await resolveAiImageOptions(normalizedOptions, nextImageModelAvailable, 'generation', disableAiImages)
        : normalizedOptions;
      if (!savedGenerationOptions) return;
      // 启用 AI 调整后主按钮只做全文重新生成。
      const regenerate = documentAdjustmentEnabled || (leaves.length > 0
        ? completedCount === leaves.length && !businessFillPending
        : businessFill?.phase === 'completed');
      const contentGenerationAction: ContentGenerationAction = regenerate
          ? 'regenerate'
          : completedCount > 0
            ? 'continue'
            : 'start';
      await launchContentGeneration({ savedGenerationOptions, config, regenerate, contentGenerationAction });
    } catch (error) {
      showToast(error instanceof Error ? error.message : '启动正文生成任务失败', 'error');
    } finally {
      generationStarting.current = false;
      setGenerationSubmitting(false);
    }
  };

  const startSectionRegeneration = async (disableAiImages = false) => {
    if (taskBlocksGeneration || !outlineData?.outline?.length || !requirementItem) {
      return;
    }

    setSectionSubmitting(true);
    try {
      const config = await window.yibiao?.config.load();
      const nextImageModelStatus = config?.image_model?.status || 'untested';
      const nextImageModelAvailable = nextImageModelStatus === 'available';
      const savedGenerationOptions = requirementItem.content_mode === 'engineering-appendix'
        || requirementItem.content_mode === 'priced-boq'
        || isAdaptiveBusinessContentMode(requirementItem.content_mode)
        ? normalizeContentGenerationOptions(contentGenerationOptions, nextImageModelAvailable)
        : await resolveAiImageOptions(
            normalizeContentGenerationOptions(contentGenerationOptions, nextImageModelAvailable),
            nextImageModelAvailable,
            'section',
            disableAiImages,
          );
      if (!savedGenerationOptions) return;
      // 启用 AI 调整前由原正文会话修改小节；启用后交给投标文件调整任务。
      if (documentAdjustmentEnabled) {
        await window.yibiao?.tasks.startBidDocumentAdjustment({
          sectionIds: [requirementItem.id],
          requirement: regenerateRequirement,
        });
      } else {
        await window.yibiao?.tasks.startContentGeneration({
          regenerate: true,
          targetItemId: requirementItem.id,
          requirement: regenerateRequirement,
        });
      }
      trackConfigUsage({
        table_requirement: savedGenerationOptions.tableRequirement,
        use_svg_images: savedGenerationOptions.imageQuantity > 0,
        use_ai_images: savedGenerationOptions.useAiImages,
        content_generation_action: 'regenerate_section',
        enable_consistency_audit: false,
        consistency_repair_mode: 'agent',
        enable_original_plan_coverage_audit: false,
      }, config);
      selectOutlineItemById(requirementItem.id);
      setRequirementItem(null);
      setRegenerateRequirement('');
      showToast(documentAdjustmentEnabled ? '小节修改已交给 AI 调整，正在后台处理' : '小节重新生成任务已在后台启动', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '启动小节修改失败', 'error');
    } finally {
      setSectionSubmitting(false);
    }
  };

  // 每次明确点击可预览小节都读取最新正文；尚未落盘的小节不发无效预览请求。
  const selectOutlineItem = (item: OutlineItem) => {
    selectOutlineItemById(item.id);
    if (item.children?.length) return;
    if (isEffectiveHtmlBodyContentLeaf(item, businessChapterIds)) {
      if (canPreviewHtmlLeaf(item)) {
        setWordPreviewRequest((previous) => ({ sectionId: item.id, context: wordContentContext, version: (previous?.version || 0) + 1 }));
      }
    } else if (businessChapterIds.has(item.id)) {
      setWordPreviewRequest((previous) => ({ sectionId: item.id, context: businessWordContext, version: (previous?.version || 0) + 1 }));
    }
  };

  // 每行独立缩进，收起分组时只隐藏目录子树。
  const renderTree = (items: OutlineItem[], level = 0): ReactNode => items.map((item) => {
    const meta = outlineMeta.get(item.id);
    const status = meta?.status || 'idle';
    const isLeaf = !item.children?.length;
    const isHtmlBodyLeaf = isLeaf && isEffectiveHtmlBodyContentLeaf(item, businessChapterIds);
    const isAdaptiveTemplateLeaf = isLeaf && !isHtmlBodyLeaf && isAdaptiveBusinessContentMode(item.content_mode) && businessChapterIds.has(item.id);
    const isExpanded = !collapsedOutlineIds.has(item.id);
    const title = formatOutlineTitle(item.number, item.title, exportFormat.headings[Math.min(level, 5)]);
    const canPreview = isHtmlBodyLeaf && canPreviewHtmlLeaf(item);
    const leafWords = meta?.words || 0;
    const leafCount = meta?.leafCount || 0;
    const modeLabel = isLeaf && item.content_mode ? OUTLINE_CONTENT_MODE_LABELS[item.content_mode] : '';
    const htmlSubtitle = isHtmlBodyLeaf
      ? status === 'success'
        ? `${modeLabel} · 已完成${leafWords > 0 ? `（${leafWords} 字）` : ''} · Word 预览`
        : status === 'error'
          ? `${modeLabel} · 生成失败${canPreview ? ' · Word 预览' : ''}`
          : canPreview
            ? `${modeLabel} · ${taskInFlight ? '正文已生成，后处理中' : '已生成待转 Word'}${leafWords > 0 ? `（${leafWords} 字）` : ''} · Word 预览`
            : `${modeLabel} · ${statusLabels[status]}`
      : '';

    return (
      <div className="content-outline-node" key={item.id}>
        <div className="content-outline-row" style={{ '--content-level': level } as CSSProperties}>
          {!isLeaf && (
            <button
              type="button"
              className="content-outline-toggle"
              aria-label={`${isExpanded ? '折叠' : '展开'} ${title}`}
              aria-expanded={isExpanded}
              onClick={() => setCollapsedOutlineIds((previous) => {
                const next = new Set(previous);
                if (next.has(item.id)) next.delete(item.id);
                else next.add(item.id);
                return next;
              })}
            >
              <span aria-hidden="true">›</span>
            </button>
          )}
          <button
            type="button"
            className={`content-outline-item is-${status}${selectedItemId === item.id ? ' is-active' : ''}`}
            onClick={() => selectOutlineItem(item)}
          >
            <span className="content-outline-dot" aria-hidden="true" />
            <span className="content-outline-text">
              <strong title={title}>{title}</strong>
              <small>{isLeaf ? isHtmlBodyLeaf ? htmlSubtitle
                : ruleChapterIds.has(item.id) ? `${modeLabel} · ${rulePageLabel}${rulePage?.phase === 'completed' ? ' · Word 预览' : ''}`
                : businessChapterIds.has(item.id) ? `${modeLabel} · ${businessPhaseLabel} · Word 预览`
                  : item.content_mode === 'directory-generate' ? `${modeLabel} · 导出时生成` : `${modeLabel || '未标记'} · ${statusLabels[status]}` : `${leafCount} 个小节`}</small>
            </span>
            {((isHtmlBodyLeaf && !(item.content_mode === 'priced-boq' && hasPricedBoq)) || isAdaptiveTemplateLeaf) && (status === 'success' || status === 'error') ? (
              <Popover.Root
                open={!taskBlocksGeneration && confirmRegenerateItem?.id === item.id}
                onOpenChange={(open) => setConfirmRegenerateItem(open && !taskBlocksGeneration ? item : null)}
              >
                <Popover.Trigger asChild>
                  <em
                    className={taskBlocksGeneration ? undefined : 'is-clickable'}
                    aria-disabled={taskBlocksGeneration}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (taskBlocksGeneration) event.preventDefault();
                    }}
                  >重新生成</em>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content className="content-regenerate-popover" side="top" align="end" sideOffset={8}>
                    <strong>重新生成此小节？</strong>
                    <span>{status === 'error' ? '将重新尝试生成失败的小节。' : '将覆盖当前正文内容。'}</span>
                    <div>
                      <button
                        type="button"
                        className="primary-action"
                        disabled={taskBlocksGeneration}
                        onClick={() => {
                          setRequirementItem(item);
                          setRegenerateRequirement('');
                          setConfirmRegenerateItem(null);
                        }}
                      >是</button>
                      <Popover.Close className="secondary-action" type="button">否</Popover.Close>
                    </div>
                    <Popover.Arrow className="content-regenerate-popover-arrow" />
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            ) : (
              <em>{isHtmlBodyLeaf ? (canPreview ? '查看 Word' : statusLabels[status]) : statusLabels[status]}</em>
            )}
          </button>
        </div>
        {isExpanded && item.children?.length ? renderTree(item.children, level + 1) : null}
      </div>
    );
  });

  if (!outlineData?.outline?.length) {
    return (
      <div className="plan-step-body content-generation-page">
        <section className="markdown-empty-state content-generation-empty">
          <strong>暂无目录</strong>
          <p>请先在目录生成步骤完成技术方案目录，再进入正文生成。</p>
        </section>
      </div>
    );
  }

  return (
    <div className="plan-step-body content-generation-page">
      <section className="content-generation-command-bar content-generation-command-bar--stacked">
        <div>
          <span className="section-kicker">STEP {stepNumber}</span>
          <strong>正文生成</strong>
          <p>对标记为“AI生成”的叶子小节生成正文；存在商务模版时同步填写模版字段，其他模式保留为待处理。</p>
        </div>
        <div className="content-generation-actions">
          {bidTemplateExists && (
            <button
              type="button"
              className="secondary-action"
              onClick={() => setBusinessReviewMode(awaitingBusinessReview ? 'confirm' : 'edit')}
              disabled={!businessReviewEditable || documentWriteBusy}
              title={businessReviewEditable ? undefined : '商务模版字段值填写完成或等待确认时可编辑'}
            >
              编辑提取结果
            </button>
          )}
          {developerMode && (
            <button
              type="button"
              className="danger-action"
              onClick={() => setResetDialogOpen(true)}
              disabled={resetPending || documentExporting}
            >
              {resetPending ? '正在重置...' : '重置正文阶段'}
            </button>
          )}
          {developerStageGate ? (
            <>
              <button
                type="button"
                className="secondary-action"
                onClick={() => void restartContentGeneration()}
                disabled={documentWriteBusy || Boolean(developerStageActionPending)}
              >
                {developerStageActionPending === 'restart' ? '正在重新执行...' : '从正文编排重新执行'}
              </button>
              <button
                type="button"
                className="primary-action"
                onClick={() => void resumeGeneration()}
                disabled={documentWriteBusy || Boolean(developerStageActionPending)}
              >
                {developerStageActionPending === 'continue' ? '正在继续...' : '继续下一阶段'}
              </button>
            </>
          ) : (
            <button type="button" className="primary-action" onClick={handleGenerationButtonClick} disabled={documentWriteBusy || generationSubmitting || sectionSubmitting || pausing || (!leaves.length && !bidTemplateExists)}>
              {generationButtonLabel}
            </button>
          )}
        </div>
        <div className="content-generation-stats" aria-label="正文生成统计">
          <span><strong>{leaves.length}</strong> 个 AI 小节</span>
          {typeof contentStats?.word_conversion_completed === 'number' && <span><strong>{contentStats.word_conversion_completed}</strong> 本次 Word 已转换</span>}
          <span title={`通用模板填写 ${modeCounts['template-fill']}，规则和页码 ${modeCounts['rule-page']}，人工填写 ${modeCounts['manual-fill']}`}><strong>{pendingCount}</strong> 待处理</span>
          {bidTemplateExists && (
            <span className={`content-business-fill-status${businessFill?.status === 'error' ? ' is-error' : ''}`} title={businessFillTitle}>
              商务模版 <strong>{businessFillLabel}</strong>
            </span>
          )}
          {hasOriginalPlan && (
            <span title="按原方案导入的图片引用统计，回填时同时核对本地资源；原图不受新增配图数量设置影响。">
              原方案图片 <strong>{originalRestoration && typeof originalRestoration.total_images === 'number'
                ? `${originalRestoration.restored_images}/${originalRestoration.total_images}` : '待统计'}</strong>
            </span>
          )}
          {hasOriginalPlan && (
            <span title={originalRestoration
              ? `已回填 ${originalRestoration.restored_words.toLocaleString()} / 原文共 ${originalRestoration.total_words.toLocaleString()} 字。已还原原文字数 ÷ 原方案总字数，使用相同可读字数口径，不计新增目录标题和结构标记，不代表后续扩写的内容保留率。${originalRestoration.rate === null ? '没有可统计内容。' : ''}`
              : '原方案还原完成后统计。'}>
              原方案还原率 <strong>{originalRestoration
                ? originalRestoration.rate === null ? '—' : `${originalRestoration.rate.toFixed(1)}%`
                : '待统计'}</strong>
            </span>
          )}
        </div>
      </section>

      <section
        className="content-generation-workspace content-generation-workspace--technical"
        ref={workspaceRef}
        style={{
          '--content-outline-width': `${visibleOutlineWidth}px`,
          '--content-outline-splitter-width': `${OUTLINE_SPLITTER_WIDTH}px`,
        } as CSSProperties}
      >
        <aside className="content-outline-panel" id="technical-content-outline">
          <div className="analysis-result-head">
            <strong>标书目录</strong>
            <span>{leaves.length} 个小节</span>
          </div>
          <div className={`content-outline-stats${statsCollapsed ? ' is-collapsed' : ''}`}>
            <button type="button" onClick={() => setStatsCollapsed((prev) => !prev)} aria-expanded={!statsCollapsed}>
              <span>{documentAdjusting ? ({
                preparing: '准备调整', diagnosing: '诊断导出问题', adjusting: 'AI调整中',
                refreshing: '刷新内容', verifying: '复核整本转换',
              } as Record<string, string>)[adjustmentTask?.stats?.adjustment?.phase || ''] || 'AI调整中' : businessPanel?.label ?? displayProgressLabel}</span>
              <strong>{businessPanel?.count ?? displayProgressCount}</strong>
              <em>{statsCollapsed ? '展开' : '折叠'}</em>
            </button>
            {!statsCollapsed && (
              <div className="content-outline-stats-body">
                <ProgressBar
                  value={businessPanel?.progress ?? displayProgress}
                  tone={businessPanel?.tone ?? progressTone}
                  active={progressActive || (businessOnly && taskInFlight)}
                  label={`${businessPanel?.label ?? progressPhaseLabel}进度 ${businessPanel?.progress ?? displayProgress}%`}
                />
                <p>{businessPanel?.description ?? progressDescription}</p>
                {documentAdjustmentEnabled && <p>已启用 AI 调整：目录和正文请通过“AI调整”修改；如需手动调整，请重置正文阶段。</p>}
                {adjustmentTask?.status === 'error' && <>
                  <p role="alert">{adjustmentTask.error}</p>
                  <button type="button" className="secondary-action" disabled={taskBlocksGeneration} onClick={async () => {
                    try {
                      await window.yibiao!.tasks.startBidDocumentAdjustment({ resume: true });
                    } catch (error) {
                      showToast(error instanceof Error ? error.message : '继续调整失败', 'error');
                    }
                  }}>继续调整</button>
                </>}
                {documentAdjusting && <p>{adjustmentTask?.logs.at(-1)}</p>}
                {businessPanel?.rulePage && <p>{businessPanel.rulePage}</p>}
                {failedCount > 0 && <small>失败 {failedCount} 个小节</small>}
              </div>
            )}
          </div>
          <div className="content-outline-list">
            {renderTree(outlineData.outline)}
          </div>
        </aside>

        <div
          className="content-outline-resize-handle"
          role="separator"
          tabIndex={0}
          aria-label="标书目录宽度"
          aria-controls="technical-content-outline"
          aria-orientation="vertical"
          aria-valuemin={minOutlineWidth}
          aria-valuemax={maxOutlineWidth}
          aria-valuenow={visibleOutlineWidth}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            // 捕获指针，移出窄拖柄也能继续拖动；松开或取消时由浏览器释放。
            event.preventDefault();
            event.currentTarget.focus({ preventScroll: true });
            outlineDragStart.current = { x: event.clientX, width: visibleOutlineWidth };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            // 以按下时的宽度和实际位移调整，拖柄不会跳动。
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              const { x, width } = outlineDragStart.current;
              setOutlineWidth(clampOutlineWidth(width + event.clientX - x));
            }
          }}
          onKeyDown={(event) => {
            // 分隔线获得焦点后，左右键调整目录宽度。
            const delta = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0;
            if (delta) {
              event.preventDefault();
              setOutlineWidth(clampOutlineWidth(visibleOutlineWidth + delta));
            }
          }}
        />

        <article className="content-reader-panel">
          <div className="content-reader-head">
            <div>
              <span className="section-kicker">正文内容</span>
              <strong>{selectedItem ? [selectedItem.number, selectedItem.title].filter(Boolean).join(' ') : '选择小节'}</strong>
              <p>{selectedItem?.description || '选择左侧目录项查看生成正文。'}</p>
            </div>
            <div className="content-reader-actions">
              {selectedIsRuleChapter && (
                <button
                  type="button"
                  className="secondary-action"
                  disabled={rulePageRecompileDisabled}
                  title={rulePageRecompileDisabled ? '正文任务未结束或正在编制时不能重新编制' : '按当前目录重新编制全部规则和页码小节'}
                  onClick={() => void recompileRulePage()}
                >重新编制</button>
              )}
              <span className={`content-status-badge is-${selectedCanPreviewHtmlWord || selectedIsBusinessWord ? 'pending' : selectedStatus}`}>{selectedCanPreviewHtmlWord || selectedIsBusinessWord ? 'Word 只读预览' : statusLabels[selectedStatus]}</span>
            </div>
          </div>

          {selectedItem && selectedCanPreviewHtmlWord ? (
            <ContentWordPreview key={selectedItem.id} sectionId={selectedItem.id} requestVersion={wordRequestVersion} contentContext={wordContentContext} />
          ) : selectedItem && selectedIsBusinessWord ? (
            <ContentWordPreview key={`business-${selectedItem.id}`} source="business" sectionId={selectedItem.id} requestVersion={wordRequestVersion} contentContext={businessWordContext} />
          ) : selectedItem && selectedIsDirectory ? (
            <div className="content-toc-preview">
              <div className="content-toc-sheet">
                <h3 className="content-toc-sheet-title">{selectedItem.title || '目录'}</h3>
                {tocPreviewEntries.length > 0 ? (
                  <ol className="content-toc-list">
                    {tocPreviewEntries.map((entry) => (
                      <li
                        key={entry.id}
                        className={`content-toc-entry is-level-${Math.min(entry.level, 6)}`}
                        style={{ '--toc-level': entry.level - 1 } as CSSProperties}
                      >
                        <button
                          type="button"
                          className="content-toc-row"
                          title={entry.displayTitle}
                          onClick={() => selectOutlineItemById(entry.id)}
                        >
                          <span className="content-toc-title">{entry.displayTitle}</span>
                          <span className="content-toc-leader" aria-hidden="true" />
                          <span className="content-toc-page">—</span>
                        </button>
                      </li>
                    ))}
                  </ol>
                ) : null}
              </div>
            </div>
          ) : selectedItem && selectedIsRuleChapter ? (
            <div className="markdown-empty-state content-generation-empty">
              <strong>{rulePage?.status === 'error' ? `编制失败：${rulePage.error || '未知错误'}` : `规则和页码${rulePageLabel}`}</strong>
              <p>{rulePageInFlight
                ? '正在按招标文件逐项编制表格，完成后在这里预览。'
                : '生成正文时与商务模版填写并行编制，页码在导出时按实际排版填写；目录变更后需重新编制，可点击“重新编制”单独编制。'}</p>
            </div>
          ) : selectedItem && selectedIsLeaf ? (
            <div className="markdown-empty-state content-generation-empty">
              <strong>{selectedStatus === 'error'
                ? sections[selectedItem.id]?.error || '正文生成失败'
                : isEffectiveHtmlBodyContentLeaf(selectedItem, businessChapterIds)
                  ? selectedStatus === 'planning' ? '正在编排正文结构'
                    : selectedStatus === 'running' ? '正在生成本节正文'
                      : '正文待生成'
                  : selectedItem.content_mode === 'directory-generate' ? '导出时生成目录' : '该小节等待后续处理'}</strong>
              <p>{selectedItem.content_mode && !isEffectiveHtmlBodyContentLeaf(selectedItem, businessChapterIds)
                ? pendingModeDescriptions[selectedItem.content_mode as Exclude<OutlineContentMode, HtmlBodyOutlineContentMode>]
                : taskInFlight ? '本节受限 HTML 落盘后将自动在此处渲染 Word 预览。' : paused ? '任务已暂停，可点击继续。' : '点击生成正文后，后台会自动生成该小节内容。'}</p>
            </div>
          ) : (
            <div className="markdown-empty-state content-generation-empty">
              <strong>当前是目录分组</strong>
              <p>该目录下包含 {selectedItem?.children ? collectLeafItems(selectedItem.children).length : 0} 个小节，请选择叶子小节查看具体正文。</p>
            </div>
          )}
        </article>
      </section>

      <AppDialog
        open={Boolean(concurrencyWarning)}
        onOpenChange={(open) => { if (!open) setConcurrencyWarning(''); }}
        title="生成速度提醒"
        description={concurrencyWarning}
        actions={(
          <>
            <button type="button" className="secondary-action" onClick={() => setConcurrencyWarning('')}>取消</button>
            <button type="button" className="primary-action" disabled={generationSubmitting} onClick={() => void startGeneration(true)}>继续生成</button>
          </>
        )}
      />

      <AppDialog
        open={Boolean(aiImageUnavailableTarget)}
        onOpenChange={(open) => { if (!open) setAiImageUnavailableTarget(null); }}
        title="AI 生图不可用"
        description="您启用了AI生图，但检测结果显示不可用。继续生成将关闭本项目的AI生图，原AI图片类型将自动改由SVG矢量图绘制，是否继续"
        actions={(
          <>
            <button type="button" className="secondary-action" onClick={() => setAiImageUnavailableTarget(null)}>取消</button>
            <button
              type="button"
              className="primary-action"
              disabled={generationSubmitting || sectionSubmitting}
              onClick={() => {
                const target = aiImageUnavailableTarget;
                setAiImageUnavailableTarget(null);
                void (target === 'section' ? startSectionRegeneration(true) : startGeneration(true, true));
              }}
            >
              继续
            </button>
          </>
        )}
      />

      <AppDialog
        open={templateRequiredDialogOpen}
        onOpenChange={setTemplateRequiredDialogOpen}
        kicker="正文生成"
        title="未选择有效的正文模板"
        description="正文生成前，请先在 STEP 02“长嘛样”中选择有效的正文模板。"
        actions={(
          <button
            type="button"
            className="primary-action"
            onClick={() => {
              setTemplateRequiredDialogOpen(false);
              onOpenGenerationSettingsAppearance();
            }}
          >
            确定
          </button>
        )}
      />

      <BusinessFillReviewDialog
        open={businessReviewOpen}
        mode={businessReviewMode || 'confirm'}
        review={businessReview}
        autoAnswerAt={businessFill?.auto_answer_at}
        saving={businessReviewSaving}
        onDismiss={() => { void deferBusinessReview(); }}
        onInteraction={businessReviewMode === 'confirm' ? suppressBusinessReviewAutoConfirmation : undefined}
        onConfirm={(submission) => { void (businessReviewMode === 'edit' ? saveBusinessReviewEdit(submission) : confirmBusinessReview(submission)); }}
      />

      <Dialog.Root
        open={resetDialogOpen}
        onOpenChange={(open) => {
          if (!resetPending) setResetDialogOpen(open);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="content-regenerate-modal" />
          <Dialog.Content className="content-regenerate-card">
            <div className="content-regenerate-card-head">
              <Dialog.Title>重置正文阶段？</Dialog.Title>
              <Dialog.Description>
                将停止当前正文任务，并清空已生成正文、生成进度、正文编排缓存；已填写的商务模版恢复为待填写。目录、全局事实及 Step 02 生成设置会保留。
              </Dialog.Description>
            </div>
            <div className="content-regenerate-actions">
              <Dialog.Close className="secondary-action" type="button" disabled={resetPending}>取消</Dialog.Close>
              <button type="button" className="danger-action" onClick={() => void resetContentGeneration()} disabled={resetPending}>
                {resetPending ? '正在重置...' : '确认重置'}
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={Boolean(requirementItem)}
        onOpenChange={(open) => {
          if (!open) {
            setRequirementItem(null);
            setRegenerateRequirement('');
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="content-regenerate-modal" />
          <Dialog.Content className="content-regenerate-card">
            <div className="content-regenerate-card-head">
              <span className="section-kicker">重新生成</span>
              <Dialog.Title>{requirementItem ? [requirementItem.number, requirementItem.title].filter(Boolean).join(' ') : ''}</Dialog.Title>
              <Dialog.Description>输入本次重新生成的具体要求，AI 会只覆盖当前小节正文。</Dialog.Description>
            </div>
            <textarea
              value={regenerateRequirement}
              onChange={(event) => setRegenerateRequirement(event.target.value)}
              placeholder={requirementItem?.content_mode === 'engineering-appendix'
                ? '例如：补充主要施工机械与检测仪器型号，核对各施工阶段劳动力安排。'
                : requirementItem?.content_mode === 'priced-boq'
                  ? '例如：调整分部分项综合单价区间，将投标总报价控制在最高限价的95%左右。'
                  : requirementItem?.content_mode === 'itemized-pricing'
                    ? '例如：将投标总报价控制在预算的95%左右，调整核心设备品牌与单价。'
                    : requirementItem?.content_mode === 'bid-opening-summary'
                      ? '例如：核对交货期、质保期与备注说明，保持报价与分项一览表一致。'
                      : requirementItem?.content_mode === 'bid-letter'
                        ? '例如：核对大小写投标总价、交付期、投标有效期与授权代表签署信息。'
                        : requirementItem?.content_mode === 'policy-declaration'
                          ? '例如：按企业规模与制造商划型如实填报声明函，不满足政策条件时保持不适用说明或空白。'
                          : requirementItem?.content_mode === 'product-config-list'
                            ? '例如：对齐分项报价表逐项填报全部所投产品品牌、规格型号、数量及确定性配置参数。'
                            : requirementItem?.content_mode === 'energy-eco-list'
                              ? '例如：按资信库认证证书填报获证节能或环境标志产品明细，无认证产品保持空白。'
                              : '例如：强化实施步骤，减少背景描述，突出设备配置与运维响应。'}
            />
            <div className="content-regenerate-actions">
              <Dialog.Close className="secondary-action" type="button">取消</Dialog.Close>
              <button type="button" className="primary-action" onClick={() => void startSectionRegeneration()} disabled={taskBlocksGeneration}>开始重新生成</button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

export default ContentEditPage;
