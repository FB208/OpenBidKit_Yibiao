import * as Dialog from '@radix-ui/react-dialog';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import DocumentAnalysisPage from './DocumentAnalysisPage';
import GenerationSettingsPage from './GenerationSettingsPage';
import BidAnalysisPage from './BidAnalysisPage';
import OutlineEditPage from './OutlineEditPage';
import GlobalFactsPage from './GlobalFactsPage';
import ContentEditPage from './ContentEditPage';
import { useTechnicalPlanWorkflow } from '../hooks/useTechnicalPlanWorkflow';
import { generationSettingsTabs, type GenerationSettingsTab } from '../generationSettingsTabs';
import { bidAnalysisTasks, getRequiredBidAnalysisTasks, isMissingBidAnalysisResult, isMissingTechnicalScoreItems } from '../services/bidAnalysisWorkflow';
import { trackPageView } from '../../../shared/analytics/analytics';
import { AppDialog, FloatingToolbar, ProgressBar, ToolbarArrowLeftIcon, ToolbarArrowRightIcon, ToolbarDocumentIcon, ToolbarSparkleIcon, useToast } from '../../../shared/ui';
import type { BackgroundTaskState, BidAnalysisTasks, BidTemplateInspection, BusinessFillReviewSubmission, ContentGenerationOptions, GlobalFactGroupState, GlobalFactsMode, SaveOutlineRequest, TechnicalPlanState, TechnicalPlanStep } from '../types';
import { isEffectiveHtmlBodyContentLeaf } from '../../../shared/types';
import type { TechnicalPlanOutlineData as OutlineData, TechnicalPlanOutlineItem as OutlineItem, OutlineMode, OutlineWordControlOptions, WordExportProgressEvent } from '../../../shared/types';
import type { ExportTemplateRecord, ExportTemplateScope } from '../../../shared/types/exportFormat';
import { ExportTemplateEditorDialog } from '../../export-format/pages/ExportFormatPage';

interface TechnicalPlanHomeProps {
  registerLeaveGuard?: (guard: ((nextSection?: string) => Promise<boolean>) | null) => void;
}

interface OutlineSortGuard {
  hasUnsavedSort: () => boolean;
  saveSort: () => Promise<void>;
  discardSort: () => void;
}

type BidTemplateMismatchChoice = 'extract' | 'continue' | 'cancel';

interface WordControlWarningMetric {
  label: string;
  expected: string;
  actual: string;
}

interface WordControlWarningDialogState {
  taskId: string;
  title: string;
  message: string;
  metrics: WordControlWarningMetric[];
}

const PET_PLUGIN_ID = 'openbidkit-pet';

const technicalPlanSteps: TechnicalPlanStep[] = [
  'document-analysis',
  'generation-settings',
  'bid-analysis',
  'outline-generation',
  'global-facts',
  'content-edit',
  'expand',
];

const stepLabels: Record<TechnicalPlanStep, string> = {
  'document-analysis': '选择标书',
  'generation-settings': '生成设置',
  'bid-analysis': '招标文件解析',
  'outline-generation': '目录生成',
  'global-facts': '全局事实设定',
  'content-edit': '生成正文',
  expand: '扩写改写',
};

function collectLeafItems(items: OutlineItem[]): OutlineItem[] {
  return items.flatMap((item) => item.children?.length ? collectLeafItems(item.children) : [item]);
}

function isOutlineLeafCountOutsideRange(outlineData: OutlineData, options: OutlineWordControlOptions) {
  if (options.minimumWords === 0 && options.maximumWords === 0) return false;
  const effectiveSectionWords = options.sectionWords > 0 ? options.sectionWords : 3000;
  const leafCount = collectLeafItems(outlineData.outline || []).filter((item) => item.content_mode === 'ai-generate').length;
  if (leafCount === 0) return false;
  const minimumLeafCount = options.minimumWords > 0 ? Math.ceil(options.minimumWords / effectiveSectionWords) : null;
  const maximumLeafCount = options.maximumWords > 0 ? Math.floor(options.maximumWords / effectiveSectionWords) : null;
  return (minimumLeafCount !== null && leafCount < minimumLeafCount)
    || (maximumLeafCount !== null && leafCount > maximumLeafCount);
}

interface ExportProgressState {
  open: boolean;
  running: boolean;
  progress: number;
  message: string;
  warnings: string[];
  filePath?: string;
  error?: string;
}

const initialExportProgress: ExportProgressState = {
  open: false,
  running: false,
  progress: 0,
  message: '',
  warnings: [],
};

const MAX_UI_TASK_LOGS = 80;

function hasOwnField<T extends object>(value: T, field: PropertyKey) {
  return Object.prototype.hasOwnProperty.call(value, field);
}

function trimTaskLogs(task?: BackgroundTaskState): BackgroundTaskState | undefined {
  if (!task?.logs || task.logs.length <= MAX_UI_TASK_LOGS) {
    return task;
  }

  return { ...task, logs: task.logs.slice(-MAX_UI_TASK_LOGS) };
}

function formatCountRange(minimum: number, maximum: number, unit: string) {
  if (minimum > 0 && maximum > 0) return `${minimum.toLocaleString('zh-CN')} 至 ${maximum.toLocaleString('zh-CN')} ${unit}`;
  if (minimum > 0) return `不少于 ${minimum.toLocaleString('zh-CN')} ${unit}`;
  if (maximum > 0) return `不超过 ${maximum.toLocaleString('zh-CN')} ${unit}`;
  return '未限制';
}

// 根据任务最终统计构建需要用户处理的字数警告弹窗。
function buildWordControlWarningDialog(task: BackgroundTaskState): WordControlWarningDialogState | null {
  const outlineStats = task.stats?.outline;
  if (outlineStats?.word_adjustment_warning) {
    // 质量类：叶子数量已达标，仅二审发现可优化点，不展示会误导的叶子数对比。
    if (outlineStats.word_adjustment_warning_kind === 'quality') {
      return {
        taskId: task.task_id,
        title: '目录已生成，建议人工核对',
        message: outlineStats.word_adjustment_warning,
        metrics: [],
      };
    }
    // 数量类：叶子数量未进入区间，展示预期与实际对比。
    const minimumLeafCount = outlineStats.minimum_leaf_count || 0;
    const maximumLeafCount = outlineStats.maximum_leaf_count || 0;
    const targetLeafCount = outlineStats.target_leaf_count;
    const currentLeafCount = outlineStats.current_leaf_count || 0;
    return {
      taskId: task.task_id,
      title: 'AI生成小节数量未达到预期',
      message: outlineStats.word_adjustment_warning,
      metrics: [{
        label: 'AI生成小节',
        expected: typeof targetLeafCount === 'number'
          ? `${targetLeafCount.toLocaleString('zh-CN')} 个`
          : formatCountRange(minimumLeafCount, maximumLeafCount, '个'),
        actual: `${currentLeafCount.toLocaleString('zh-CN')} 个`,
      }],
    };
  }

  return null;
}

function areRequiredBidAnalysisTasksReady(tasks: BidAnalysisTasks, outlineMode: OutlineMode) {
  return getRequiredBidAnalysisTasks(outlineMode).every((task) => {
    const state = tasks[task.id];
    return state?.status === 'success' && state.content.trim();
  });
}

function updateOutlineItemContent(items: OutlineItem[], itemId: string, content: string): OutlineItem[] {
  return items.map((item) => {
    if (item.id === itemId) {
      return { ...item, content };
    }

    return item.children?.length
      ? { ...item, children: updateOutlineItemContent(item.children, itemId, content) }
      : item;
  });
}

function TechnicalPlanHome({ registerLeaveGuard }: TechnicalPlanHomeProps) {
  const { hydrated, state, setState } = useTechnicalPlanWorkflow();
  const { showToast } = useToast();
  const [tenderMarkdown, setTenderMarkdown] = useState('');
  const [exportProgress, setExportProgress] = useState<ExportProgressState>(initialExportProgress);
  // 启用 AI 调整的确认：按钮入口为空对象；导出失败入口携带失败现场和原错误。
  const [adjustmentEnableDialog, setAdjustmentEnableDialog] = useState<{ exportFailureId?: string; exportMessage?: string } | null>(null);
  const [enablingAdjustment, setEnablingAdjustment] = useState(false);
  // 整本导出前发现正文结构问题时，由用户决定是否继续；继续导出沿用同一次请求。
  const [exportTemplates, setExportTemplates] = useState<ExportTemplateRecord[]>([]);
  const [exportTemplatesLoading, setExportTemplatesLoading] = useState(false);
  const [exportTemplateEditorOpen, setExportTemplateEditorOpen] = useState(false);
  const [sortLeaveDialogOpen, setSortLeaveDialogOpen] = useState(false);
  const [outlineWordControlLeaveDialogOpen, setOutlineWordControlLeaveDialogOpen] = useState(false);
  const [bidTemplateMismatch, setBidTemplateMismatch] = useState<BidTemplateInspection | null>(null);
  const [wordControlWarningDialog, setWordControlWarningDialog] = useState<WordControlWarningDialogState | null>(null);
  const [pendingWordControlWarningTaskId, setPendingWordControlWarningTaskId] = useState<string | null>(null);
  const [savingSortBeforeLeave, setSavingSortBeforeLeave] = useState(false);
  const [petInstallDialogOpen, setPetInstallDialogOpen] = useState(false);
  const [installingPetPlugin, setInstallingPetPlugin] = useState(false);
  const [bidAnalysisFocusRequest, setBidAnalysisFocusRequest] = useState<{ taskId: string } | null>(null);
  const [globalFactsFocusRequest, setGlobalFactsFocusRequest] = useState<{ groupId: string } | null>(null);
  const [generationSettingsTab, setGenerationSettingsTab] = useState<GenerationSettingsTab>('content');
  const [isResetting, setIsResetting] = useState(false);
  const sortGuardRef = useRef<OutlineSortGuard | null>(null);
  const sortLeaveResolverRef = useRef<((allowed: boolean) => void) | null>(null);
  const outlineWordControlLeaveResolverRef = useRef<((allowed: boolean) => void) | null>(null);
  const bidTemplateMismatchResolverRef = useRef<((choice: BidTemplateMismatchChoice) => void) | null>(null);
  const pendingOutlineNextRef = useRef<{
    stage: 'classifying' | 'extracting-template';
    taskId?: string;
    targetStep: TechnicalPlanStep;
  } | null>(null);
  const shownWordControlWarningTaskIdsRef = useRef(new Set<string>());
  const steps = technicalPlanSteps;
  const activeIndex = Math.max(0, steps.indexOf(state.step));
  const activeStepNumber = String(activeIndex + 1).padStart(2, '0');
  const requiredBidAnalysisReady = areRequiredBidAnalysisTasksReady(state.bidAnalysisTasks, state.outlineMode);
  const isBidSectionExtractionRunning = state.bidSectionExtractionTask?.status === 'running' || state.bidSectionExtractionTask?.status === 'pausing';
  const isBidAnalysisTaskRunning = state.bidAnalysisTask?.status === 'running' || state.bidAnalysisTask?.status === 'pausing';
  const selectedBidSectionValid = state.bidSectionMode !== 'multiple'
    || Boolean(state.tenderFile?.selectedSectionId && state.bidSections.some((section) => section.id === state.tenderFile?.selectedSectionId));
  const autoSectionReady = !state.bidSectionAutoEnabled || state.bidSectionAutoMode === state.bidSectionMode;
  const bidSectionReady = autoSectionReady && !isBidSectionExtractionRunning && (state.bidSectionMode !== 'multiple'
    || (state.bidSectionExtractionStatus === 'success' && selectedBidSectionValid));
  const bidAnalysisReady = requiredBidAnalysisReady && !isBidAnalysisTaskRunning && bidSectionReady;
  const technicalScoreMissing = state.bidAnalysisTasks.techRequirements?.status === 'success'
    && isMissingTechnicalScoreItems(state.bidAnalysisTasks.techRequirements.content);
  // 技术评分项缺失另有无技术评分项模式；商务评分要求整项缺失（如最低价法）按没有商务评分处理，都不拦截下一步。
  const firstMissingBidAnalysisTask = bidAnalysisTasks.find((task) => (
    task.id !== 'techRequirements'
    && task.id !== 'businessScoring'
    && state.bidAnalysisSelectedTaskIds.includes(task.id)
    && isMissingBidAnalysisResult(task, state.bidAnalysisTasks[task.id]?.content)
  ));
  const globalFactsReady = state.globalFacts.length > 0 && state.globalFactsTask?.status === 'success';
  const firstGlobalFactWithPlaceholder = state.globalFacts.find((group) => `${group.title || ''}${group.content || ''}`.includes('【待填写】'));
  const globalFactsHasPlaceholder = Boolean(firstGlobalFactWithPlaceholder);
  const isGlobalFactsAdjusting = state.globalFactsAdjustmentTask?.status === 'running' || state.globalFactsAdjustmentTask?.status === 'pausing';
  const contentTaskStatus = state.contentGenerationTask?.status;
  const isBidTemplateExtracting = state.bidTemplateExtractionTask?.status === 'running' || state.bidTemplateExtractionTask?.status === 'pausing';
  const isOutlineClassifying = state.outlineNodeClassificationTask?.status === 'running' || state.outlineNodeClassificationTask?.status === 'pausing';
  const hasExistingBusinessOrRuleResults = Boolean(
    state.contentGenerationRuntime?.business_fill || state.contentGenerationRuntime?.rule_page,
  );
  // HTML 正文小节在共享正式产物目录中；已完成记录及生成中保存的进度都需要清空确认。
  const hasGeneratedBody = Boolean(state.contentGenerationTask?.stats?.content?.generation_completed)
    || collectLeafItems(state.outlineData?.outline || []).some(item => isEffectiveHtmlBodyContentLeaf(item, state.bidTemplateChapterIds) && (
      state.contentGenerationSections?.[item.id]?.status === 'success'
      || Object.hasOwn(state.contentGenerationRuntime?.section_words || {}, item.id)
      || state.contentGenerationRuntime?.html_output?.word_sections.some(section => section.section_id === item.id)
      || state.contentGenerationRuntime?.tasks?.some(t => t.outputKind === 'section-html' && t.completedNodeIds?.includes(item.id))
    ));
  // 任一技术方案任务进行中（含正文已暂停）都锁定导出；失败不算进行中，导出时由 Main 跳过未完成小节。
  const exportBlockingTask = ([
    ['标段识别', state.bidSectionExtractionTask],
    ['招标文件解析', state.bidAnalysisTask],
    ['目录生成', state.outlineGenerationTask],
    ['目录AI调整', state.outlineAdjustmentTask],
    ['目录分类识别', state.outlineNodeClassificationTask],
    ['投标模版提取', state.bidTemplateExtractionTask],
    ['规则和页码编制', state.rulePageCompileTask],
    ['全局事实设定', state.globalFactsTask],
    ['全局事实AI调整', state.globalFactsAdjustmentTask],
    ['正文生成', state.contentGenerationTask],
    ['投标文件AI调整', state.bidDocumentAdjustmentTask],
  ] as const).find(([, task]) => task?.status === 'running' || task?.status === 'pausing' || task?.status === 'paused');
  const isExporting = exportProgress.running;
  const generatedOutlineMode = state.outlineGenerationTask?.stats?.agent?.resume_payload?.outline_mode;
  // 混合上传时只要有可用 Word 原件，就仍可生成商务标。
  const businessBlockedByPdf = state.tenderFiles.some((file) => file.pdfHasTextLayer === false)
    && !state.tenderFiles.some((file) => file.sourceDocxPath);
  const outlineModeRequiresRegeneration = Boolean(
    state.outlineData && generatedOutlineMode && generatedOutlineMode !== state.outlineMode,
  );
  const isNextDisabled = activeIndex >= steps.length - 1
    || (state.step === 'document-analysis' && !state.tenderFile)
    || (state.step === 'bid-analysis' && !bidAnalysisReady)
    || (state.step === 'outline-generation' && (!state.outlineData || !state.outlineWordControlSnapshot || isBidTemplateExtracting || isOutlineClassifying))
    || (state.step === 'global-facts' && (!globalFactsReady || isGlobalFactsAdjusting));
  const nextTooltip = state.step === 'document-analysis' && !state.tenderFile
      ? '上传完招标文件后才能进入下一步'
      : state.step === 'bid-analysis' && isBidSectionExtractionRunning
          ? '标段识别任务仍在运行，请等待当前任务结束'
          : state.step === 'bid-analysis' && !autoSectionReady
            ? '请先完成自动识别标段'
          : state.step === 'bid-analysis' && state.bidSectionMode === 'multiple' && state.bidSectionExtractionStatus === 'error'
            ? '请重新识别标段或切回单标段'
            : state.step === 'bid-analysis' && state.bidSectionMode === 'multiple' && !selectedBidSectionValid
              ? '请先选择本次投标范围'
              : state.step === 'bid-analysis' && isBidAnalysisTaskRunning
                ? '招标文件解析任务仍在运行，请等待当前任务结束'
                : state.step === 'bid-analysis' && firstMissingBidAnalysisTask
                  ? `${firstMissingBidAnalysisTask.label}未提取到有效内容，点击后定位到该项`
                : state.step === 'bid-analysis' && !requiredBidAnalysisReady
                  ? '招标文件解析完成后才能进入目录生成'
                  : state.step === 'outline-generation' && !state.outlineData
                    ? '目录生成完成后才能进入全局事实设定'
                    : state.step === 'outline-generation' && !state.outlineWordControlSnapshot
                      ? '当前目录缺少字数控制生效配置，请重新生成目录'
                    : state.step === 'outline-generation' && isOutlineClassifying
                      ? '正在自动识别待分类目录节点，请稍候'
                    : state.step === 'outline-generation' && isBidTemplateExtracting
                      ? '投标模版正在重新提取，请等待结束后再进入下一步'
                    : state.step === 'global-facts' && isGlobalFactsAdjusting
                      ? '全局事实正在 AI 调整，请等待结束后再进入正文生成'
                    : state.step === 'global-facts' && !globalFactsReady
                      ? '全局事实设定完成后才能进入正文生成'
                      : state.step === 'global-facts' && globalFactsHasPlaceholder
                        ? '请先将【待填写】替换为实际内容后再进入正文生成'
                        : activeIndex >= steps.length - 1
                          ? '当前已经是最后一步'
                          : `进入${stepLabels[steps[activeIndex + 1]]}`;

  const resolveSortLeave = (allowed: boolean) => {
    sortLeaveResolverRef.current?.(allowed);
    sortLeaveResolverRef.current = null;
    setSortLeaveDialogOpen(false);
  };

  const resolveOutlineWordControlLeave = (allowed: boolean) => {
    outlineWordControlLeaveResolverRef.current?.(allowed);
    outlineWordControlLeaveResolverRef.current = null;
    setOutlineWordControlLeaveDialogOpen(false);
  };

  const confirmOutlineWordControlLeave = () => {
    setOutlineWordControlLeaveDialogOpen(true);
    return new Promise<boolean>((resolve) => {
      outlineWordControlLeaveResolverRef.current = resolve;
    });
  };

  const resolveBidTemplateMismatch = (choice: BidTemplateMismatchChoice) => {
    bidTemplateMismatchResolverRef.current?.(choice);
    bidTemplateMismatchResolverRef.current = null;
    setBidTemplateMismatch(null);
  };

  // 目录中的商务节点与投标模版不一致时，由用户决定重新提取、照常继续或留在目录页。
  const confirmBidTemplateMismatch = (inspection: BidTemplateInspection) => {
    setBidTemplateMismatch(inspection);
    return new Promise<BidTemplateMismatchChoice>((resolve) => {
      bidTemplateMismatchResolverRef.current = resolve;
    });
  };

  const startBidTemplateExtraction = async () => {
    try {
      const started = await window.yibiao!.tasks.startBidTemplateExtraction() as BackgroundTaskState | undefined;
      showToast('投标模版提取已在后台启动', 'success');
      return started;
    } catch (error) {
      showToast(error instanceof Error ? error.message : '启动投标模版提取失败', 'error');
      return undefined;
    }
  };

  const confirmSortLeaveOnly = useCallback(async () => {
    const guard = sortGuardRef.current;
    if (!guard?.hasUnsavedSort()) {
      return true;
    }

    setSortLeaveDialogOpen(true);
    return new Promise<boolean>((resolve) => {
      sortLeaveResolverRef.current = resolve;
    });
  }, []);

  const confirmPendingSortLeave = useCallback(() => confirmSortLeaveOnly(), [confirmSortLeaveOnly]);

  const continueSorting = () => {
    resolveSortLeave(false);
  };

  const discardSortAndLeave = () => {
    sortGuardRef.current?.discardSort();
    resolveSortLeave(true);
  };

  const saveSortAndLeave = async () => {
    const guard = sortGuardRef.current;
    if (!guard) {
      resolveSortLeave(true);
      return;
    }

    try {
      setSavingSortBeforeLeave(true);
      await guard.saveSort();
      resolveSortLeave(true);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存排序失败', 'error');
    } finally {
      setSavingSortBeforeLeave(false);
    }
  };

  useEffect(() => {
    if (!hydrated) return;

    const analyticsSection = state.originalPlanFile ? 'existing-plan-expansion' : 'technical-plan';
    trackPageView(`${analyticsSection}/${state.step}`);
    void window.yibiao?.ui?.setCurrentView({ section: 'technical-plan', step: state.step });
  }, [hydrated, state.originalPlanFile, state.step]);

  useEffect(() => {
    if (!hydrated || wordControlWarningDialog) return;
    const currentStepTask = state.step === 'outline-generation'
      ? state.outlineGenerationTask
      : state.step === 'content-edit'
        ? state.contentGenerationTask
        : undefined;
    const task = pendingWordControlWarningTaskId
      ? [state.outlineGenerationTask, state.contentGenerationTask]
          .find((candidate) => candidate?.task_id === pendingWordControlWarningTaskId)
      : currentStepTask;
    if (!task || task.status !== 'success' || shownWordControlWarningTaskIdsRef.current.has(task.task_id)) return;
    const dialog = buildWordControlWarningDialog(task);
    if (!dialog) return;
    shownWordControlWarningTaskIdsRef.current.add(task.task_id);
    setPendingWordControlWarningTaskId(null);
    setWordControlWarningDialog(dialog);
  }, [hydrated, pendingWordControlWarningTaskId, state, wordControlWarningDialog]);

  useEffect(() => {
    if (!registerLeaveGuard) return;
    registerLeaveGuard(confirmPendingSortLeave);
    return () => registerLeaveGuard(null);
  }, [confirmPendingSortLeave, registerLeaveGuard]);

  const switchStep = async (step: TechnicalPlanStep, options?: { generationSettingsTab?: GenerationSettingsTab }) => {
    if (step === state.step) {
      return;
    }
    if (state.step === 'bid-analysis' && step === 'outline-generation' && firstMissingBidAnalysisTask) {
      setBidAnalysisFocusRequest({ taskId: firstMissingBidAnalysisTask.id });
      showToast(`“${firstMissingBidAnalysisTask.label}”自动重试后仍未提取到有效内容，请重新解析该项后再进入下一步`, 'info');
      return;
    }
    if (state.step === 'global-facts' && step === 'content-edit' && firstGlobalFactWithPlaceholder) {
      setGlobalFactsFocusRequest({ groupId: firstGlobalFactWithPlaceholder.id });
      showToast('存在待填写，请您改为真实数据后再继续', 'info');
      return;
    }
    const allowed = await confirmPendingSortLeave();
    if (!allowed) {
      return;
    }

    let targetStep = step;
    // 从目录生成进入下一步前核对最新目录，并按其是否有 AI 小节决定进入全局事实还是生成正文。
    if (state.step === 'outline-generation' && (step === 'global-facts' || step === 'content-edit')) {
      const latestState = await window.yibiao!.technicalPlan.loadState();
      setState((prev) => ({ ...prev, ...latestState }));
      const finalOutlineData = latestState.outlineData;
      const snapshot = latestState.outlineWordControlSnapshot;
      if (finalOutlineData && !snapshot) {
        showToast('当前目录缺少字数控制生效配置，请重新生成目录后再进入下一步', 'info');
        return;
      }
      const leaves = collectLeafItems(finalOutlineData?.outline || []);
      if (leaves.some((item) => item.content_mode === 'unclassified')) {
        try {
          const started = await window.yibiao!.tasks.startOutlineNodeClassification() as BackgroundTaskState | undefined;
          pendingOutlineNextRef.current = {
            stage: 'classifying',
            taskId: started?.task_id,
            targetStep: step,
          };
          showToast('存在待分类目录节点，正在自动识别分类', 'info');
        } catch (error) {
          pendingOutlineNextRef.current = null;
          showToast(error instanceof Error ? error.message : '启动目录分类识别失败', 'error');
        }
        return;
      }
      // 整本导出只在一个“目录生成”小节处生成目录。
      const tocItems = leaves.filter((item) => item.content_mode === 'directory-generate');
      if (tocItems.length > 1) {
        showToast(`目录中有 ${tocItems.length} 个“目录生成”小节（${tocItems.map((item) => [item.number, item.title].filter(Boolean).join(' ')).join('、')}），整本导出只能生成一个目录，请删除多余的小节或改为其他处理方式`, 'error');
        return;
      }
      if (finalOutlineData && snapshot && isOutlineLeafCountOutsideRange(finalOutlineData, snapshot)) {
        const continueAnyway = await confirmOutlineWordControlLeave();
        if (!continueAnyway) return;
      }
      // 启用 AI 调整后商务模版由 AI 维护，不再提示重新提取。
      if (!latestState.documentAdjustmentEnabled) {
        const inspection = await window.yibiao!.technicalPlan.inspectBidTemplate();
        if (inspection.added.length || inspection.changed.length) {
          const choice = await confirmBidTemplateMismatch(inspection);
          if (choice === 'cancel') return;
          if (choice === 'extract') {
            const started = await startBidTemplateExtraction();
            if (started) {
              pendingOutlineNextRef.current = {
                stage: 'extracting-template',
                taskId: started.task_id,
                targetStep: 'global-facts',
              };
            }
            return;
          }
        }
      }
      targetStep = 'global-facts';
    }

    // 进入生成设置时决定落在哪个页签：默认第一项，从后一步退回时落在最后一项。
    if (step === 'generation-settings') {
      setGenerationSettingsTab(options?.generationSettingsTab ?? 'content');
    }

    setState((prev) => ({ ...prev, step: targetStep }));
    window.yibiao?.technicalPlan.updateStep(targetStep).catch((error) => {
      showToast(error instanceof Error ? error.message : '保存技术方案步骤失败', 'error');
    });
  };

  const goToOffset = async (offset: number) => {
    const nextStep = steps[activeIndex + offset];
    if (nextStep) {
      await switchStep(nextStep, offset < 0 && nextStep === 'generation-settings'
        ? { generationSettingsTab: generationSettingsTabs[generationSettingsTabs.length - 1].id }
        : undefined);
    }
  };

  useEffect(() => {
    if (!window.yibiao?.tasks) {
      return;
    }

    const unsubscribe = window.yibiao.tasks.onTaskEvent<typeof state>((event) => {
      const taskType = (event.task as { type?: string } | undefined)?.type;
      const latestTask = trimTaskLogs(event.task as BackgroundTaskState | undefined);
      const technicalPlan = event.technicalPlanPatch || event.technicalPlan;

      if (!technicalPlan) {
        return;
      }

      if (latestTask?.status === 'success' && !shownWordControlWarningTaskIdsRef.current.has(latestTask.task_id)) {
        const warning = latestTask.stats?.outline?.word_adjustment_warning;
        if (warning) {
          setPendingWordControlWarningTaskId(latestTask.task_id);
        }
      }

      setState((prev) => {
        if (hasOwnField(technicalPlan, 'bidDocumentAdjustmentTask')) {
          prev = { ...prev, bidDocumentAdjustmentTask: trimTaskLogs(technicalPlan.bidDocumentAdjustmentTask) };
        }
        if (hasOwnField(technicalPlan, 'documentAdjustmentEnabled')) {
          prev = { ...prev, documentAdjustmentEnabled: technicalPlan.documentAdjustmentEnabled };
        }
        if (taskType === 'bid-document-adjustment') {
          return { ...prev, ...technicalPlan,
            bidDocumentAdjustmentTask: trimTaskLogs(technicalPlan.bidDocumentAdjustmentTask) || latestTask };
        }
        if (taskType === 'bid-section-extraction') {
          return {
            ...prev,
            bidSectionExtractionTask: trimTaskLogs(technicalPlan.bidSectionExtractionTask) || latestTask,
            bidSectionMode: technicalPlan.bidSectionMode ?? prev.bidSectionMode,
            bidSectionAutoEnabled: technicalPlan.bidSectionAutoEnabled ?? prev.bidSectionAutoEnabled,
            bidSectionAutoMode: hasOwnField(technicalPlan, 'bidSectionAutoMode') ? technicalPlan.bidSectionAutoMode ?? null : prev.bidSectionAutoMode,
            bidSections: Array.isArray(technicalPlan.bidSections) ? technicalPlan.bidSections : prev.bidSections,
            bidSectionExtractionStatus: technicalPlan.bidSectionExtractionStatus ?? prev.bidSectionExtractionStatus,
            bidSectionExtractionError: hasOwnField(technicalPlan, 'bidSectionExtractionError') ? technicalPlan.bidSectionExtractionError : prev.bidSectionExtractionError,
            tenderFile: technicalPlan.tenderFile ?? prev.tenderFile,
            darkBidMode: hasOwnField(technicalPlan, 'darkBidMode') ? (technicalPlan.darkBidMode ?? null) : prev.darkBidMode,
            darkBidSourceHash: hasOwnField(technicalPlan, 'darkBidSourceHash') ? (technicalPlan.darkBidSourceHash ?? null) : prev.darkBidSourceHash,
            bidAnalysisTask: hasOwnField(technicalPlan, 'bidAnalysisTask') ? trimTaskLogs(technicalPlan.bidAnalysisTask) : prev.bidAnalysisTask,
            bidAnalysisTasks: hasOwnField(technicalPlan, 'bidAnalysisTasks') ? (technicalPlan.bidAnalysisTasks || {}) : prev.bidAnalysisTasks,
            bidAnalysisProgress: technicalPlan.bidAnalysisProgress ?? prev.bidAnalysisProgress,
            projectOverview: technicalPlan.projectOverview ?? prev.projectOverview,
            techRequirements: technicalPlan.techRequirements ?? prev.techRequirements,
            outlineData: hasOwnField(technicalPlan, 'outlineData') ? (technicalPlan.outlineData || null) : prev.outlineData,
            outlineWordControlSnapshot: hasOwnField(technicalPlan, 'outlineWordControlSnapshot') ? technicalPlan.outlineWordControlSnapshot : prev.outlineWordControlSnapshot,
            outlineGenerationTask: hasOwnField(technicalPlan, 'outlineGenerationTask') ? trimTaskLogs(technicalPlan.outlineGenerationTask) : prev.outlineGenerationTask,
            referenceKnowledgeDocumentIds: Array.isArray(technicalPlan.referenceKnowledgeDocumentIds) ? technicalPlan.referenceKnowledgeDocumentIds : prev.referenceKnowledgeDocumentIds,
            globalFactsTask: hasOwnField(technicalPlan, 'globalFactsTask') ? trimTaskLogs(technicalPlan.globalFactsTask) : prev.globalFactsTask,
            globalFactsAdjustmentTask: hasOwnField(technicalPlan, 'globalFactsAdjustmentTask') ? trimTaskLogs(technicalPlan.globalFactsAdjustmentTask) : prev.globalFactsAdjustmentTask,
            globalFacts: hasOwnField(technicalPlan, 'globalFacts') ? (technicalPlan.globalFacts || []) : prev.globalFacts,
            contentGenerationTask: hasOwnField(technicalPlan, 'contentGenerationTask') ? trimTaskLogs(technicalPlan.contentGenerationTask) : prev.contentGenerationTask,
            contentGenerationOptions: hasOwnField(technicalPlan, 'contentGenerationOptions') ? technicalPlan.contentGenerationOptions : prev.contentGenerationOptions,
            contentGenerationSections: hasOwnField(technicalPlan, 'contentGenerationSections') ? (technicalPlan.contentGenerationSections || {}) : prev.contentGenerationSections,
            contentGenerationPlans: hasOwnField(technicalPlan, 'contentGenerationPlans') ? (technicalPlan.contentGenerationPlans || {}) : prev.contentGenerationPlans,
            contentGenerationRuntime: hasOwnField(technicalPlan, 'contentGenerationRuntime') ? technicalPlan.contentGenerationRuntime : prev.contentGenerationRuntime,
          };
        }

        if (taskType === 'bid-analysis') {
          const outlineDataReset = hasOwnField(technicalPlan, 'outlineData') && technicalPlan.outlineData === null;
          return {
            ...prev,
            bidAnalysisTask: trimTaskLogs(technicalPlan.bidAnalysisTask) || latestTask,
            bidAnalysisMode: technicalPlan.bidAnalysisMode ?? prev.bidAnalysisMode,
            bidAnalysisSelectedTaskIds: Array.isArray(technicalPlan.bidAnalysisSelectedTaskIds)
              ? technicalPlan.bidAnalysisSelectedTaskIds
              : prev.bidAnalysisSelectedTaskIds,
            bidAnalysisTasks: {
              ...prev.bidAnalysisTasks,
              ...(technicalPlan.bidAnalysisTasks || {}),
              ...(event.bidItem ? { [event.bidItem.id]: event.bidItem } : {}),
            },
            bidAnalysisProgress: technicalPlan.bidAnalysisProgress ?? prev.bidAnalysisProgress,
            projectOverview: technicalPlan.projectOverview ?? prev.projectOverview,
            techRequirements: technicalPlan.techRequirements ?? prev.techRequirements,
            darkBidMode: hasOwnField(technicalPlan, 'darkBidMode') ? (technicalPlan.darkBidMode ?? null) : prev.darkBidMode,
            darkBidSourceHash: hasOwnField(technicalPlan, 'darkBidSourceHash') ? (technicalPlan.darkBidSourceHash ?? null) : prev.darkBidSourceHash,
            outlineGenerationTask: outlineDataReset ? undefined : prev.outlineGenerationTask,
            globalFactsTask: outlineDataReset ? undefined : prev.globalFactsTask,
            globalFactsAdjustmentTask: outlineDataReset ? undefined : prev.globalFactsAdjustmentTask,
            globalFacts: outlineDataReset ? [] : prev.globalFacts,
            contentGenerationTask: outlineDataReset ? undefined : prev.contentGenerationTask,
            contentGenerationSections: outlineDataReset ? {} : prev.contentGenerationSections,
            contentGenerationPlans: outlineDataReset ? {} : prev.contentGenerationPlans,
            contentGenerationRuntime: outlineDataReset ? undefined : prev.contentGenerationRuntime,
            outlineWordControlSnapshot: outlineDataReset ? undefined : prev.outlineWordControlSnapshot,
            outlineData: hasOwnField(technicalPlan, 'outlineData') ? (technicalPlan.outlineData || null) : prev.outlineData,
          };
        }

        if (taskType === 'outline-generation') {
          const hasOutlineData = hasOwnField(technicalPlan, 'outlineData');
          const nextOutlineData = hasOutlineData ? (technicalPlan.outlineData || null) : prev.outlineData;
          const outlineDataChanged = nextOutlineData !== prev.outlineData;

          return {
            ...prev,
            outlineGenerationTask: trimTaskLogs(technicalPlan.outlineGenerationTask) || latestTask,
            outlineMode: technicalPlan.outlineMode ?? prev.outlineMode,
            outlineExpansionMode: technicalPlan.outlineExpansionMode ?? prev.outlineExpansionMode,
            outlineWordControlOptions: technicalPlan.outlineWordControlOptions ?? prev.outlineWordControlOptions,
            outlineWordControlSnapshot: hasOwnField(technicalPlan, 'outlineWordControlSnapshot') ? technicalPlan.outlineWordControlSnapshot : prev.outlineWordControlSnapshot,
            referenceKnowledgeDocumentIds: Array.isArray(technicalPlan.referenceKnowledgeDocumentIds)
              ? technicalPlan.referenceKnowledgeDocumentIds
              : prev.referenceKnowledgeDocumentIds,
            outlineData: nextOutlineData,
            globalFactsTask: hasOwnField(technicalPlan, 'globalFactsTask') ? trimTaskLogs(technicalPlan.globalFactsTask) : prev.globalFactsTask,
            globalFactsAdjustmentTask: hasOwnField(technicalPlan, 'globalFactsAdjustmentTask') ? trimTaskLogs(technicalPlan.globalFactsAdjustmentTask) : prev.globalFactsAdjustmentTask,
            globalFacts: hasOwnField(technicalPlan, 'globalFacts') ? (technicalPlan.globalFacts || []) : prev.globalFacts,
            contentGenerationTask: hasOwnField(technicalPlan, 'contentGenerationTask') ? trimTaskLogs(technicalPlan.contentGenerationTask) : (outlineDataChanged ? undefined : prev.contentGenerationTask),
            contentGenerationSections: hasOwnField(technicalPlan, 'contentGenerationSections') ? (technicalPlan.contentGenerationSections || {}) : (outlineDataChanged ? {} : prev.contentGenerationSections),
            contentGenerationPlans: hasOwnField(technicalPlan, 'contentGenerationPlans') ? (technicalPlan.contentGenerationPlans || {}) : (outlineDataChanged ? {} : prev.contentGenerationPlans),
            contentGenerationRuntime: hasOwnField(technicalPlan, 'contentGenerationRuntime') ? technicalPlan.contentGenerationRuntime : (outlineDataChanged ? undefined : prev.contentGenerationRuntime),
            bidTemplateExists: hasOwnField(technicalPlan, 'bidTemplateExists') ? Boolean(technicalPlan.bidTemplateExists) : prev.bidTemplateExists,
            bidTemplateChapterIds: hasOwnField(technicalPlan, 'bidTemplateChapterIds') ? technicalPlan.bidTemplateChapterIds : prev.bidTemplateChapterIds,
          };
        }

        if (taskType === 'outline-adjustment') {
          const hasOutlineData = hasOwnField(technicalPlan, 'outlineData');
          return {
            ...prev,
            outlineAdjustmentTask: trimTaskLogs(technicalPlan.outlineAdjustmentTask) || latestTask,
            outlineData: hasOutlineData ? (technicalPlan.outlineData || null) : prev.outlineData,
            contentGenerationTask: hasOwnField(technicalPlan, 'contentGenerationTask') ? trimTaskLogs(technicalPlan.contentGenerationTask) : prev.contentGenerationTask,
            contentGenerationSections: hasOwnField(technicalPlan, 'contentGenerationSections') ? (technicalPlan.contentGenerationSections || {}) : prev.contentGenerationSections,
            contentGenerationPlans: hasOwnField(technicalPlan, 'contentGenerationPlans') ? (technicalPlan.contentGenerationPlans || {}) : prev.contentGenerationPlans,
            contentGenerationRuntime: hasOwnField(technicalPlan, 'contentGenerationRuntime') ? technicalPlan.contentGenerationRuntime : prev.contentGenerationRuntime,
          };
        }

        if (taskType === 'outline-node-classification') {
          const hasOutlineData = hasOwnField(technicalPlan, 'outlineData') || hasOwnField(event, 'outlineData');
          const patchOutlineData = hasOwnField(technicalPlan, 'outlineData') ? technicalPlan.outlineData : event.outlineData;
          return {
            ...prev,
            outlineNodeClassificationTask: trimTaskLogs(technicalPlan.outlineNodeClassificationTask) || latestTask,
            outlineData: hasOutlineData ? (patchOutlineData || null) : prev.outlineData,
            outlineGenerationTask: hasOwnField(technicalPlan, 'outlineGenerationTask')
              ? trimTaskLogs(technicalPlan.outlineGenerationTask)
              : prev.outlineGenerationTask,
            contentGenerationRuntime: hasOwnField(technicalPlan, 'contentGenerationRuntime')
              ? technicalPlan.contentGenerationRuntime
              : prev.contentGenerationRuntime,
          };
        }

        if (taskType === 'bid-template-extraction') {
          return {
            ...prev,
            bidTemplateExtractionTask: trimTaskLogs(technicalPlan.bidTemplateExtractionTask) || latestTask,
            bidTemplateExists: hasOwnField(technicalPlan, 'bidTemplateExists') ? Boolean(technicalPlan.bidTemplateExists) : prev.bidTemplateExists,
            bidTemplateChapterIds: hasOwnField(technicalPlan, 'bidTemplateChapterIds') ? technicalPlan.bidTemplateChapterIds : prev.bidTemplateChapterIds,
            contentGenerationRuntime: hasOwnField(technicalPlan, 'contentGenerationRuntime')
              ? technicalPlan.contentGenerationRuntime
              : prev.contentGenerationRuntime,
          };
        }

        if (taskType === 'rule-page-compile') {
          return {
            ...prev,
            rulePageCompileTask: trimTaskLogs(technicalPlan.rulePageCompileTask) || latestTask,
            contentGenerationRuntime: hasOwnField(technicalPlan, 'contentGenerationRuntime') ? technicalPlan.contentGenerationRuntime : prev.contentGenerationRuntime,
          };
        }

        if (taskType === 'global-facts-generation') {
          const hasGlobalFacts = hasOwnField(technicalPlan, 'globalFacts');
          return {
            ...prev,
            globalFactsTask: trimTaskLogs(technicalPlan.globalFactsTask) || latestTask,
            globalFactsAdjustmentTask: hasOwnField(technicalPlan, 'globalFactsAdjustmentTask') ? trimTaskLogs(technicalPlan.globalFactsAdjustmentTask) : prev.globalFactsAdjustmentTask,
            globalFacts: hasGlobalFacts ? (technicalPlan.globalFacts || []) : prev.globalFacts,
            contentGenerationTask: hasOwnField(technicalPlan, 'contentGenerationTask') ? trimTaskLogs(technicalPlan.contentGenerationTask) : prev.contentGenerationTask,
            contentGenerationSections: hasOwnField(technicalPlan, 'contentGenerationSections') ? (technicalPlan.contentGenerationSections || {}) : prev.contentGenerationSections,
            contentGenerationPlans: hasOwnField(technicalPlan, 'contentGenerationPlans') ? (technicalPlan.contentGenerationPlans || {}) : prev.contentGenerationPlans,
            contentGenerationRuntime: hasOwnField(technicalPlan, 'contentGenerationRuntime') ? technicalPlan.contentGenerationRuntime : prev.contentGenerationRuntime,
          };
        }

        if (taskType === 'global-facts-adjustment') {
          const hasGlobalFacts = hasOwnField(technicalPlan, 'globalFacts');
          return {
            ...prev,
            globalFactsAdjustmentTask: trimTaskLogs(technicalPlan.globalFactsAdjustmentTask) || latestTask,
            globalFacts: hasGlobalFacts ? (technicalPlan.globalFacts || []) : prev.globalFacts,
            contentGenerationTask: hasOwnField(technicalPlan, 'contentGenerationTask') ? trimTaskLogs(technicalPlan.contentGenerationTask) : prev.contentGenerationTask,
            contentGenerationSections: hasOwnField(technicalPlan, 'contentGenerationSections') ? (technicalPlan.contentGenerationSections || {}) : prev.contentGenerationSections,
            contentGenerationPlans: hasOwnField(technicalPlan, 'contentGenerationPlans') ? (technicalPlan.contentGenerationPlans || {}) : prev.contentGenerationPlans,
            contentGenerationRuntime: hasOwnField(technicalPlan, 'contentGenerationRuntime') ? technicalPlan.contentGenerationRuntime : prev.contentGenerationRuntime,
          };
        }

        if (taskType === 'content-generation') {
          const hasPatchOutlineData = hasOwnField(technicalPlan, 'outlineData') || hasOwnField(event, 'outlineData');
          const patchOutlineData = hasOwnField(technicalPlan, 'outlineData') ? technicalPlan.outlineData : event.outlineData;
          const contentSection = event.contentSection;
          const nextSections = hasOwnField(technicalPlan, 'contentGenerationSections')
            ? (technicalPlan.contentGenerationSections || {})
            : contentSection
              ? { ...prev.contentGenerationSections, [contentSection.id]: contentSection }
              : prev.contentGenerationSections;
          const nextOutlineData = hasPatchOutlineData
            ? (patchOutlineData || null)
            : contentSection?.content !== undefined && prev.outlineData
              ? { ...prev.outlineData, outline: updateOutlineItemContent(prev.outlineData.outline, contentSection.id, contentSection.content) }
              : prev.outlineData;
          return {
            ...prev,
            contentGenerationTask: latestTask || trimTaskLogs(technicalPlan.contentGenerationTask),
            outlineWordControlSnapshot: hasOwnField(technicalPlan, 'outlineWordControlSnapshot') ? technicalPlan.outlineWordControlSnapshot : prev.outlineWordControlSnapshot,
            outlineMode: technicalPlan.outlineMode ?? prev.outlineMode,
            referenceKnowledgeDocumentIds: Array.isArray(technicalPlan.referenceKnowledgeDocumentIds)
              ? technicalPlan.referenceKnowledgeDocumentIds
              : prev.referenceKnowledgeDocumentIds,
            contentGenerationSections: nextSections,
            contentGenerationPlans: hasOwnField(technicalPlan, 'contentGenerationPlans') ? (technicalPlan.contentGenerationPlans || {}) : prev.contentGenerationPlans,
            contentGenerationRuntime: hasOwnField(technicalPlan, 'contentGenerationRuntime') ? technicalPlan.contentGenerationRuntime : prev.contentGenerationRuntime,
            outlineData: nextOutlineData,
          };
        }

        return prev;
      });
    });
    window.yibiao.tasks.getActiveTasks().catch((error) => {
      console.warn('获取后台任务状态失败', error);
    });

    return unsubscribe;
  }, [setState, showToast]);

  useEffect(() => {
    if (state.step !== 'document-analysis') {
      return;
    }
    if (!state.tenderFile) {
      setTenderMarkdown('');
      return;
    }
    let mounted = true;
    window.yibiao?.technicalPlan.readTenderMarkdown().then((markdown) => {
      if (mounted) setTenderMarkdown(markdown || '');
    }).catch((error) => {
      if (mounted) showToast(error instanceof Error ? error.message : '读取招标文件 Markdown 失败', 'error');
    });
    return () => {
      mounted = false;
    };
  }, [showToast, state.step, state.tenderFile]);

  const loadExportTemplates = useCallback(async () => {
    setExportTemplatesLoading(true);
    try {
      const templates = await window.yibiao?.templates.list();
      const nextTemplates = templates || [];
      setExportTemplates(nextTemplates);
    } catch (error) {
      setExportTemplates([]);
      showToast(error instanceof Error ? error.message : '读取导出模板失败', 'error');
    } finally {
      setExportTemplatesLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    const pending = pendingOutlineNextRef.current;
    if (!pending) return;
    if (state.step !== 'outline-generation') {
      pendingOutlineNextRef.current = null;
      return;
    }

    if (pending.stage === 'classifying') {
      const classificationTask = state.outlineNodeClassificationTask;
      if (!classificationTask || (pending.taskId && classificationTask.task_id !== pending.taskId)) return;
      if (classificationTask.status === 'error') {
        pendingOutlineNextRef.current = null;
        showToast(classificationTask.error || '目录分类识别失败', 'error');
      } else if (classificationTask.status === 'success') {
        pendingOutlineNextRef.current = null;
        void switchStep(pending.targetStep);
      }
      return;
    }

    if (pending.stage === 'extracting-template') {
      const extractionTask = state.bidTemplateExtractionTask;
      if (!extractionTask || (pending.taskId && extractionTask.task_id !== pending.taskId)) return;
      if (extractionTask.status === 'error') {
        pendingOutlineNextRef.current = null;
      } else if (extractionTask.status === 'success') {
        pendingOutlineNextRef.current = null;
        setState((prev) => ({ ...prev, step: pending.targetStep }));
        window.yibiao?.technicalPlan.updateStep(pending.targetStep).catch((error) => {
          showToast(error instanceof Error ? error.message : '保存技术方案步骤失败', 'error');
        });
      }
    }
  });

  useEffect(() => {
    if (state.step === 'generation-settings') void loadExportTemplates();
  }, [loadExportTemplates, state.step]);

  // 检查不通过时只提示转入正文修复，成功导出才提供文件入口。
  const runExportWord = async () => {
    if (!state.outlineData?.outline?.length) {
      showToast('请先生成目录', 'info');
      return;
    }

    const requestId = `export-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let unsubscribe: (() => void) | undefined;

    try {
      setExportProgress({
        open: true,
        running: true,
        progress: 2,
        message: '正在准备导出 Word。',
        warnings: [],
      });

      unsubscribe = window.yibiao?.export.onWordExportProgress((event: WordExportProgressEvent) => {
        if (event.requestId && event.requestId !== requestId) {
          return;
        }

        setExportProgress((prev) => ({
          ...prev,
          open: true,
          running: event.phase === 'running',
          progress: event.progress,
          message: event.message,
          warnings: event.warnings || prev.warnings,
          error: event.phase === 'error' ? event.message : undefined,
        }));
      });

      const result = await window.yibiao?.export.exportWord({
        requestId,
        source: 'technical-plan',
      });
      if (result?.canceled) {
        setExportProgress(initialExportProgress);
        showToast('已取消导出', 'info');
        return;
      }
      if (result?.success === false) {
        const message = result.message || '本次未导出 Word。';
        setExportProgress({ open: true, running: false, progress: 100, message, warnings: [] });
        // 尚未启用 AI 调整时由用户确认是否启用并修复。
        if (result.adjustment_failure_id) {
          setAdjustmentEnableDialog({ exportFailureId: result.adjustment_failure_id, exportMessage: message });
          return;
        }
        showToast(message, 'info');
        return;
      }
      setExportProgress((prev) => ({
        ...prev,
        open: true,
        running: false,
        progress: 100,
        message: result?.message || 'Word 已导出，请打开文档核对图片、表格和版式。',
        warnings: result?.warnings || prev.warnings,
        filePath: result?.path,
      }));
      showToast(result?.message || 'Word 已导出', result?.warnings?.length ? 'info' : 'success');
    } catch (error) {
      const message = error instanceof Error ? error.message : '导出 Word 失败';
      setExportProgress((prev) => ({
        ...prev,
        open: true,
        running: false,
        progress: 100,
        message,
        error: message,
      }));
      showToast(message, 'error');
    } finally {
      unsubscribe?.();
    }
  };

  const handleOpenExportedFile = async () => {
    if (!exportProgress.filePath) return;

    try {
      await window.yibiao?.export.openFile(exportProgress.filePath);
    } catch (error) {
      const message = error instanceof Error ? error.message : '打开文件失败';
      showToast(message, 'error');
    }
  };

  // 使用“长嘛样”保存的模板直接导出，不再临时改选。
  const exportWordWithConfiguredTemplate = async () => {
    const templateId = state.exportTemplateId.trim();
    if (!templateId) {
      showToast('请先到生成设置的“长嘛样”选择导出模板', 'info');
      return;
    }
    await runExportWord();
  };

  const createExportTemplate = () => {
    setExportTemplateEditorOpen(true);
  };

  const saveBusinessFillReview = async (submission: BusinessFillReviewSubmission) => {
    const saved = await window.yibiao!.technicalPlan.saveBusinessFillReview(submission);
    setState((prev) => ({ ...prev, ...saved }));
  };

  // 无论操作成功或失败，都读取后台完整快照，让正文及 Word 缓存跟随实际状态。
  const runAndRefreshTechnicalPlan = async <T,>(action: () => Promise<T>): Promise<T> => {
    let operationFailed = false;
    try {
      return await action();
    } catch (error) {
      operationFailed = true;
      throw error;
    } finally {
      try {
        const latestState = await window.yibiao!.technicalPlan.loadState();
        setState(latestState);
      } catch (error) {
        const message = `刷新技术方案状态失败：${error instanceof Error ? error.message : String(error)}`;
        // 刷新失败不能覆盖原操作异常；操作成功时则阻止调用方继续提示成功。
        if (!operationFailed) throw new Error(message);
        showToast(message, 'error');
      }
    }
  };

  // 重置整个投标流程，并在成功、失败时同步后台实际状态。
  const resetTechnicalPlan = async () => {
    if (isResetting) return;
    if (!window.confirm('会清空整个技术方案编写进度，是否确认？')) {
      return;
    }

    setIsResetting(true);
    showToast('正在重置技术方案，将停止后台任务并清理工作区文件，请稍候…', 'info');
    try {
      const result = await runAndRefreshTechnicalPlan(async () => {
        const response = await window.yibiao!.technicalPlan.clear();
        if (!response.success) throw new Error(response.message || '重置技术方案失败');
        return response;
      });
      showToast(result.message || '技术方案已重置', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '重置技术方案失败', 'error');
    } finally {
      setIsResetting(false);
    }
  };

  const saveContentGenerationOptions = async (contentGenerationOptions: ContentGenerationOptions) => {
    const saved = await window.yibiao?.technicalPlan.saveContentGenerationOptions(contentGenerationOptions);
    setState((prev) => ({ ...prev, ...(saved || {}), contentGenerationOptions }));
  };

  // 重置正文阶段；清理报错后也同步已提交的正文状态。
  const resetContentGeneration = async () => {
    await runAndRefreshTechnicalPlan(() => window.yibiao!.technicalPlan.resetContentGeneration());
  };

  // 保存全局事实后同步快照，包含已失效的正文与任务。
  const saveGlobalFacts = async (globalFacts: GlobalFactGroupState[]) => {
    await runAndRefreshTechnicalPlan(() => window.yibiao!.technicalPlan.saveGlobalFacts(globalFacts));
  };

  // 保存目录后同步快照，不用提交前的目录覆盖后台实际结果。
  const saveOutline = async (request: SaveOutlineRequest) => {
    await runAndRefreshTechnicalPlan(() => window.yibiao!.technicalPlan.saveOutline(request));
  };

  const saveGenerationOutlineMode = async (outlineMode: TechnicalPlanState['outlineMode']) => {
    const saved = await window.yibiao!.technicalPlan.saveGenerationConfig({ outlineMode });
    setState((prev) => ({ ...prev, outlineMode: saved.outlineMode }));
  };

  const saveGenerationOutlineExpansionMode = async (outlineExpansionMode: TechnicalPlanState['outlineExpansionMode']) => {
    const saved = await window.yibiao!.technicalPlan.saveGenerationConfig({ outlineExpansionMode });
    setState((prev) => ({ ...prev, outlineExpansionMode: saved.outlineExpansionMode }));
  };

  const saveGenerationWordControlOptions = async (outlineWordControlOptions: OutlineWordControlOptions) => {
    const saved = await window.yibiao!.technicalPlan.saveGenerationConfig({ outlineWordControlOptions });
    setState((prev) => ({ ...prev, outlineWordControlOptions: saved.outlineWordControlOptions }));
  };

  const saveGenerationReferenceKnowledge = async (referenceKnowledgeDocumentIds: string[]) => {
    const saved = await window.yibiao!.technicalPlan.saveGenerationConfig({ referenceKnowledgeDocumentIds });
    setState((prev) => ({ ...prev, referenceKnowledgeDocumentIds: saved.referenceKnowledgeDocumentIds }));
  };

  const saveGenerationGlobalFactsMode = async (globalFactsMode: GlobalFactsMode) => {
    const saved = await window.yibiao!.technicalPlan.saveGenerationConfig({ globalFactsMode });
    setState((prev) => ({ ...prev, globalFactsMode: saved.globalFactsMode }));
  };

  const saveGenerationExportTemplate = async (exportTemplateId: string) => {
    const saved = await window.yibiao!.technicalPlan.saveGenerationConfig({ exportTemplateId });
    setState((prev) => ({ ...prev, exportTemplateId: saved.exportTemplateId }));
  };

  // 独立保存模板样式范围，只合并本字段，避免覆盖同时保存的模板和任务状态。
  const saveGenerationExportTemplateScope = async (exportTemplateScope: ExportTemplateScope) => {
    const saved = await window.yibiao!.technicalPlan.saveGenerationConfig({ exportTemplateScope });
    setState((prev) => ({ ...prev, exportTemplateScope: saved.exportTemplateScope }));
  };

  // 独立保存按模板统一标题序号开关，导出时实时生效。
  const saveGenerationUnifyHeadingNumbering = async (unifyHeadingNumbering: boolean) => {
    const saved = await window.yibiao!.technicalPlan.saveGenerationConfig({ unifyHeadingNumbering });
    setState((prev) => ({ ...prev, unifyHeadingNumbering: saved.unifyHeadingNumbering }));
  };

  const handleExportTemplateSaved = async (template: ExportTemplateRecord) => {
    await loadExportTemplates();
    try {
      await saveGenerationExportTemplate(template.template_id);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存导出模板选择失败', 'error');
    }
  };

  const openBidTemplate = async () => {
    const result = await window.yibiao?.technicalPlan.openBidTemplate();
    if (!result?.success) {
      showToast(result?.message || '无法打开投标模版', 'error');
    }
  };

  const outlineGenerationStatus = state.outlineGenerationTask?.status;
  const isOutlineGenerating = outlineGenerationStatus === 'running' || outlineGenerationStatus === 'pausing';
  const outlineAdjustmentStatus = state.outlineAdjustmentTask?.status;
  const isOutlineAdjusting = outlineAdjustmentStatus === 'running' || outlineAdjustmentStatus === 'pausing';
  const generationConfigLocked = Boolean(state.contentGenerationRuntime?.generation_started || state.contentGenerationTask);
  const outlineConfigLocked = generationConfigLocked || isOutlineGenerating;
  const isGlobalFactsGenerating = state.globalFactsTask?.status === 'running' || state.globalFactsTask?.status === 'pausing';
  const globalFactsConfigLocked = generationConfigLocked || isGlobalFactsGenerating || isGlobalFactsAdjusting;
  const contentConfigLocked = generationConfigLocked;
  const isFactsAiStep = state.step === 'global-facts';
  const isDocumentAiStep = state.step === 'content-edit';
  const isDocumentAdjusting = state.bidDocumentAdjustmentTask?.status === 'running' || state.bidDocumentAdjustmentTask?.status === 'pausing';
  const isAiAdjusting = isDocumentAiStep ? isDocumentAdjusting : isFactsAiStep ? isGlobalFactsAdjusting : isOutlineAdjusting;
  const aiAdjustDisabled = isDocumentAiStep ? !state.outlineData || Boolean(exportBlockingTask) || isExporting : isFactsAiStep
    ? !state.globalFacts.length || isGlobalFactsGenerating || isGlobalFactsAdjusting
    : !state.outlineData || !state.outlineWordControlSnapshot || isOutlineGenerating || isOutlineAdjusting || isBidTemplateExtracting || isOutlineClassifying;
  const documentAdjustmentEnabled = Boolean(state.documentAdjustmentEnabled);
  const aiAdjustTooltip = isDocumentAiStep ? (isDocumentAdjusting ? 'AI 正在调整投标文件' : documentAdjustmentEnabled ? '通过桌宠 AI 对话调整投标文件' : '启用 AI 调整后，通过桌宠 AI 对话调整投标文件') : isFactsAiStep
    ? (isGlobalFactsAdjusting
      ? 'AI 正在按要求调整全局事实，请稍候'
      : isGlobalFactsGenerating || !state.globalFacts.length
        ? '全局事实设定结束后才能使用 AI 调整'
        : '通过桌宠 AI 对话调整当前全局事实')
    : (isOutlineAdjusting
      ? 'AI 正在按要求调整目录，请稍候'
      : isOutlineClassifying
        ? '正在自动识别待分类目录节点，请等待结束后再调整目录'
      : isBidTemplateExtracting
        ? '投标模版正在重新提取，请等待结束后再调整目录'
      : isOutlineGenerating || !state.outlineData
        ? '目录生成结束后才能使用 AI 调整'
        : !state.outlineWordControlSnapshot
          ? '当前目录缺少字数控制生效配置，请重新生成目录'
          : '通过桌宠 AI 对话调整当前目录');

  const openPetAiChat = useCallback(async () => {
    if (isDocumentAiStep) await window.yibiao!.technicalPlan.activateAdjustment();
    await window.yibiao!.plugins.notifyEvent(PET_PLUGIN_ID, 'open-ai-chat');
  }, [isDocumentAiStep]);

  const handleAiAdjustClick = useCallback(async () => {
    try {
      const plugins = await window.yibiao!.plugins.getAvailablePlugins();
      const pet = plugins.find((plugin) => plugin.id === PET_PLUGIN_ID);
      if (!pet) {
        showToast('插件市场中未找到桌宠插件，请在插件市场刷新后重试', 'error');
        return;
      }
      if (!pet.installed || !pet.enabled) {
        setPetInstallDialogOpen(true);
        return;
      }
      // 正文页首次使用需确认启用 AI 调整，确认后再打开对话。
      if (isDocumentAiStep && !documentAdjustmentEnabled) {
        setAdjustmentEnableDialog({});
        return;
      }
      await openPetAiChat();
      showToast('请在桌宠对话框中输入调整要求', 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开桌宠 AI 对话失败', 'error');
    }
  }, [documentAdjustmentEnabled, isDocumentAiStep, openPetAiChat, showToast]);

  // 确认启用 AI 调整：导出失败入口同时开始修复，按钮入口打开桌宠对话。
  const confirmEnableDocumentAdjustment = useCallback(async () => {
    const exportFailureId = adjustmentEnableDialog?.exportFailureId;
    setEnablingAdjustment(true);
    try {
      const latestState = await window.yibiao!.technicalPlan.enableDocumentAdjustment(exportFailureId ? { exportFailureId } : undefined);
      setState((prev) => ({ ...prev, documentAdjustmentEnabled: latestState.documentAdjustmentEnabled }));
      setAdjustmentEnableDialog(null);
      if (exportFailureId) {
        showToast('已启用 AI 调整，正在诊断并修复导出问题，结束后请重新导出', 'success');
        return;
      }
      await openPetAiChat();
      showToast('已启用 AI 调整，请在桌宠对话框中输入调整要求', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '启用 AI 调整失败', 'error');
    } finally {
      setEnablingAdjustment(false);
    }
  }, [adjustmentEnableDialog, openPetAiChat, showToast]);

  const cancelEnableDocumentAdjustment = useCallback(() => {
    if (adjustmentEnableDialog?.exportMessage) showToast(adjustmentEnableDialog.exportMessage, 'error');
    setAdjustmentEnableDialog(null);
  }, [adjustmentEnableDialog, showToast]);

  const installPetPluginAndOpenChat = useCallback(async () => {
    setInstallingPetPlugin(true);
    try {
      const plugins = await window.yibiao!.plugins.getAvailablePlugins();
      const pet = plugins.find((plugin) => plugin.id === PET_PLUGIN_ID);
      if (!pet) {
        throw new Error('插件市场中未找到桌宠插件');
      }
      if (!pet.installed) {
        await window.yibiao!.plugins.install(PET_PLUGIN_ID);
      }
      await window.yibiao!.plugins.enable(PET_PLUGIN_ID);
      setPetInstallDialogOpen(false);
      if (isDocumentAiStep && !documentAdjustmentEnabled) {
        setAdjustmentEnableDialog({});
        return;
      }
      await openPetAiChat();
      showToast('桌宠已启用，请在桌宠对话框中输入调整要求', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '安装桌宠插件失败', 'error');
    } finally {
      setInstallingPetPlugin(false);
    }
  }, [documentAdjustmentEnabled, isDocumentAiStep, openPetAiChat, showToast]);
  // 生成设置页内，上一步/下一步先在页签间逐项移动，到首尾页签再切换步骤。
  // “跳过设置”始终保留、上一项按钮固定最小宽度，保证连续点击时“下一项”位置不变。
  const isGenerationSettingsStep = state.step === 'generation-settings';
  const generationSettingsTabIndex = generationSettingsTabs.findIndex((tab) => tab.id === generationSettingsTab);
  const previousGenerationSettingsTab = isGenerationSettingsStep ? generationSettingsTabs[generationSettingsTabIndex - 1] : undefined;
  const nextGenerationSettingsTab = isGenerationSettingsStep ? generationSettingsTabs[generationSettingsTabIndex + 1] : undefined;
  const previousActionClassName = isGenerationSettingsStep ? 'generation-settings-previous-action' : undefined;
  const navigationActions = state.step === 'content-edit'
    ? [
      {
        id: 'previous-step',
        label: '上一步',
        icon: <ToolbarArrowLeftIcon />,
        disabled: activeIndex <= 0,
        tooltip: activeIndex <= 0 ? '当前已经是第一步' : `返回${stepLabels[steps[activeIndex - 1]]}`,
        onClick: () => { void goToOffset(-1); },
      },
      {
        id: 'export-word',
        label: isExporting ? '导出中...' : '导出 Word',
        icon: <ToolbarDocumentIcon />,
        variant: 'primary' as const,
        disabled: Boolean(exportBlockingTask) || isExporting || !state.outlineData,
        tooltip: contentTaskStatus === 'paused' ? '正文任务已暂停，请继续完成后导出' : exportBlockingTask ? `${exportBlockingTask[0]}进行中，完成后再导出` : isExporting ? 'Word 正在导出，请稍候' : '导出整本 Word，未完成的 AI 小节只保留标题',
        onClick: () => { void exportWordWithConfiguredTemplate(); },
      },
    ]
    : [
      previousGenerationSettingsTab ? {
        id: 'previous-step',
        label: `上一项：${previousGenerationSettingsTab.label}`,
        icon: <ToolbarArrowLeftIcon />,
        tooltip: `返回“${previousGenerationSettingsTab.label}”设置`,
        className: previousActionClassName,
        onClick: () => setGenerationSettingsTab(previousGenerationSettingsTab.id),
      } : {
        id: 'previous-step',
        label: '上一步',
        icon: <ToolbarArrowLeftIcon />,
        disabled: activeIndex <= 0,
        tooltip: activeIndex <= 0 ? '当前已经是第一步' : `返回${stepLabels[steps[activeIndex - 1]]}`,
        className: previousActionClassName,
        onClick: () => { void goToOffset(-1); },
      },
      ...(isGenerationSettingsStep ? [{
        id: 'skip-generation-settings',
        label: '跳过设置',
        variant: 'secondary' as const,
        tooltip: `不再逐项查看，直接进入${stepLabels[steps[activeIndex + 1]]}`,
        onClick: () => { void goToOffset(1); },
      }] : []),
      nextGenerationSettingsTab ? {
        id: 'next-step',
        label: `下一项：${nextGenerationSettingsTab.label}`,
        icon: <ToolbarArrowRightIcon />,
        variant: 'primary' as const,
        tooltip: `查看“${nextGenerationSettingsTab.label}”设置`,
        onClick: () => setGenerationSettingsTab(nextGenerationSettingsTab.id),
      } : {
        id: 'next-step',
        label: '下一步',
        icon: <ToolbarArrowRightIcon />,
        variant: 'primary' as const,
        disabled: isNextDisabled,
        tooltip: nextTooltip,
        onClick: () => { void goToOffset(1); },
      },
    ];

  const toolbarGroups = [
    {
      id: 'technical-plan-reset',
      actions: [
        {
          id: 'reset',
          label: isResetting ? '重置中...' : '重置',
          variant: 'danger' as const,
          disabled: isResetting,
          tooltip: isResetting ? '正在停止后台任务并清理工作区文件，请稍候' : '清空当前技术方案流程',
          onClick: resetTechnicalPlan,
        },
        {
          id: 'home',
          label: '首页',
          variant: state.step === 'document-analysis' ? 'primary' as const : 'secondary' as const,
          tooltip: '回到选择标书',
          onClick: () => { void switchStep('document-analysis'); },
        },
      ],
    },
    ...(state.step === 'outline-generation' || state.step === 'global-facts' || state.step === 'content-edit' ? [{
      id: 'technical-plan-ai',
      actions: [
        {
          id: 'ai-adjust',
          label: isAiAdjusting ? 'AI调整中' : 'AI调整',
          icon: <ToolbarSparkleIcon />,
          variant: 'ai' as const,
          disabled: aiAdjustDisabled,
          tooltip: aiAdjustTooltip,
          onClick: () => { void handleAiAdjustClick(); },
        },
      ],
    }] : []),
    ...((state.step === 'outline-generation' || state.step === 'content-edit') && state.bidTemplateExists ? [{
      id: 'technical-plan-template',
      actions: [
        {
          id: 'view-bid-template',
          label: '查看投标模版',
          icon: <ToolbarDocumentIcon />,
          variant: 'secondary' as const,
          tooltip: '在 Word 中查看投标模版；在 Word 中的手工修改会在回填时被覆盖',
          onClick: () => { void openBidTemplate(); },
        },
      ],
    }] : []),
    {
      id: 'technical-plan-navigation',
      actions: navigationActions,
    },
  ];

  return (
    <div className="page-stack technical-workbench">
      {state.step === 'document-analysis' && (
        <DocumentAnalysisPage
          tenderFile={state.tenderFile}
          tenderFiles={state.tenderFiles || []}
          tenderMarkdown={tenderMarkdown}
          onFileImported={(nextState, markdown) => {
            setState((prev) => ({ ...prev, ...nextState }));
            setTenderMarkdown(markdown);
          }}
        />
      )}

      {state.step === 'generation-settings' && (
        <GenerationSettingsPage
          activeTab={generationSettingsTab}
          onActiveTabChange={setGenerationSettingsTab}
          originalPlanFile={state.originalPlanFile}
          pricedBoqFile={state.pricedBoqFile}
          outlineMode={state.outlineMode}
          businessBlockedByPdf={businessBlockedByPdf}
          outlineModeRequiresRegeneration={outlineModeRequiresRegeneration}
          outlineExpansionMode={state.outlineExpansionMode || 'ai-complement'}
          outlineWordControlOptions={state.outlineWordControlOptions}
          outlineWordControlSnapshot={state.outlineWordControlSnapshot}
          referenceKnowledgeDocumentIds={state.referenceKnowledgeDocumentIds}
          globalFactsMode={state.globalFactsMode || 'fabricate'}
          exportTemplateId={state.exportTemplateId}
          exportTemplateScope={state.exportTemplateScope}
          unifyHeadingNumbering={state.unifyHeadingNumbering}
          exportTemplates={exportTemplates}
          exportTemplatesLoading={exportTemplatesLoading}
          contentGenerationOptions={state.contentGenerationOptions}
          hasOutlineData={Boolean(state.outlineData)}
          outlineConfigLocked={outlineConfigLocked}
          globalFactsConfigLocked={globalFactsConfigLocked}
          contentConfigLocked={contentConfigLocked}
          generationConfigLocked={generationConfigLocked}
          onOriginalPlanChanged={(nextState) => setState((prev) => ({ ...prev, ...nextState }))}
          onOutlineModeChange={saveGenerationOutlineMode}
          onOutlineExpansionModeChange={saveGenerationOutlineExpansionMode}
          onOutlineWordControlOptionsChange={saveGenerationWordControlOptions}
          onReferenceKnowledgeDocumentIdsChange={saveGenerationReferenceKnowledge}
          onGlobalFactsModeChange={saveGenerationGlobalFactsMode}
          onExportTemplateIdChange={saveGenerationExportTemplate}
          onExportTemplateScopeChange={saveGenerationExportTemplateScope}
          onUnifyHeadingNumberingChange={saveGenerationUnifyHeadingNumbering}
          onCreateExportTemplate={createExportTemplate}
          onContentGenerationOptionsChange={saveContentGenerationOptions}
        />
      )}

      <ExportTemplateEditorDialog
        open={exportTemplateEditorOpen}
        mode="create"
        returnLabel="返回生成设置"
        onOpenChange={setExportTemplateEditorOpen}
        onSaved={handleExportTemplateSaved}
      />

      {state.step === 'bid-analysis' && (
        <BidAnalysisPage
          stepNumber={activeStepNumber}
          hasTenderFile={Boolean(state.tenderFile)}
          mode={state.bidAnalysisMode}
          outlineMode={state.outlineMode}
          selectedTaskIds={state.bidAnalysisSelectedTaskIds}
          bidSectionMode={state.bidSectionMode}
          bidSectionAutoEnabled={state.bidSectionAutoEnabled}
          bidSectionAutoMode={state.bidSectionAutoMode}
          bidSections={state.bidSections}
          bidSectionExtractionTask={state.bidSectionExtractionTask}
          bidSectionExtractionStatus={state.bidSectionExtractionStatus}
          bidSectionExtractionError={state.bidSectionExtractionError}
          selectedSectionTitle={state.tenderFile?.selectedSectionTitle}
          darkBidMode={state.darkBidMode}
          tasks={state.bidAnalysisTasks}
          task={state.bidAnalysisTask}
          progress={state.bidAnalysisProgress}
          focusTaskRequest={bidAnalysisFocusRequest}
          onProgressChange={(progress) => setState((prev) => ({ ...prev, bidAnalysisProgress: progress }))}
          onConfigSaved={(nextState) => setState((prev) => ({ ...prev, ...nextState }))}
        />
      )}
      {state.step === 'outline-generation' && (
        <OutlineEditPage
          documentAdjustmentEnabled={documentAdjustmentEnabled}
          stepNumber={activeStepNumber}
          hasOriginalPlan={Boolean(state.originalPlanFile)}
          projectOverview={state.projectOverview}
          bidAnalysisReady={bidAnalysisReady && !firstMissingBidAnalysisTask}
          technicalScoreMissing={technicalScoreMissing}
          outlineMode={state.outlineMode}
          outlineModeRequiresRegeneration={outlineModeRequiresRegeneration}
          outlineExpansionMode={state.outlineExpansionMode || 'ai-complement'}
          outlineWordControlOptions={state.outlineWordControlOptions}
          referenceKnowledgeDocumentIds={state.referenceKnowledgeDocumentIds}
          outlineData={state.outlineData}
          task={state.outlineGenerationTask}
          contentTaskStatus={state.contentGenerationTask?.status}
          aiAdjustmentRunning={isOutlineAdjusting}
          templateExtractionTask={state.bidTemplateExtractionTask}
          classificationTask={state.outlineNodeClassificationTask}
          rulePageCompileTask={state.rulePageCompileTask}
          onOutlineSaved={saveOutline}
          onSortGuardChange={(guard) => {
            sortGuardRef.current = guard;
          }}
        />
      )}
      {state.step === 'global-facts' && (
        <GlobalFactsPage
          stepNumber={activeStepNumber}
          outlineData={state.outlineData}
          globalFacts={state.globalFacts}
          globalFactsMode={state.globalFactsMode || 'fabricate'}
          task={state.globalFactsTask}
          aiAdjustmentRunning={isGlobalFactsAdjusting}
          contentTaskStatus={contentTaskStatus}
          rulePageCompileStatus={state.rulePageCompileTask?.status}
          hasGeneratedBody={hasGeneratedBody}
          focusGroupRequest={globalFactsFocusRequest}
          onGlobalFactsSaved={saveGlobalFacts}
        />
      )}
      {state.step === 'content-edit' && (
        <ContentEditPage
          adjustmentTask={state.bidDocumentAdjustmentTask}
          documentAdjustmentEnabled={documentAdjustmentEnabled}
          documentExporting={isExporting}
          stepNumber={activeStepNumber}
          hasOriginalPlan={Boolean(state.originalPlanFile?.markdownPath)}
          hasPricedBoq={Boolean(state.pricedBoqFile)}
          pricedBoqSourceKind={state.pricedBoqFile?.sourceKind}
          originalPlanContentHash={state.originalPlanFile?.contentHash}
          outlineWordControlSnapshot={state.outlineWordControlSnapshot}
          outlineData={state.outlineData}
          task={state.contentGenerationTask}
          rulePageCompileTask={state.rulePageCompileTask}
          contentGenerationRuntime={state.contentGenerationRuntime}
          contentGenerationOptions={state.contentGenerationOptions}
          exportTemplateId={state.exportTemplateId}
          sections={state.contentGenerationSections}
          bidTemplateExists={Boolean(state.bidTemplateExists)}
          bidTemplateChapterIds={state.bidTemplateChapterIds}
          onOpenGenerationSettingsAppearance={() => {
            void switchStep('generation-settings', { generationSettingsTab: 'appearance' });
          }}
          onContentGenerationOptionsChange={saveContentGenerationOptions}
          onContentGenerationReset={resetContentGeneration}
          onBusinessFillReviewSave={saveBusinessFillReview}
        />
      )}
      {state.step === 'expand' && (
        <section className="empty-panel compact-placeholder">
          <div className="feature-under-development-overlay" role="status" aria-live="polite">
            <strong>正在开发中，敬请期待</strong>
            <span>此功能尚未完成，请先不要使用。</span>
          </div>
          <span className="section-kicker">STEP {activeStepNumber}</span>
          <h3>扩写改写</h3>
          <p>后续接入旧方案导入、章节扩写和人工校准。</p>
        </section>
      )}

      <AppDialog
        open={Boolean(adjustmentEnableDialog)}
        onOpenChange={(open) => !open && !enablingAdjustment && cancelEnableDocumentAdjustment()}
        kicker="AI 调整"
        title={adjustmentEnableDialog?.exportFailureId ? '启用 AI 调整并修复导出问题？' : '启用 AI 调整？'}
        description={(
          <>
            {adjustmentEnableDialog?.exportFailureId && <>{adjustmentEnableDialog.exportMessage}<br />修复需要启用 AI 调整。<br /></>}
            启用后不能再手动调整目录和正文，只能通过“AI调整”指挥 AI 完成后续修改；目录排序、商务字段编辑和规则重新编制不受影响。如需恢复手动调整，可重置正文阶段后重新生成。
          </>
        )}
        actions={(
          <>
            <button type="button" className="secondary-action" onClick={cancelEnableDocumentAdjustment} disabled={enablingAdjustment}>取消</button>
            <button type="button" className="primary-action" onClick={() => { void confirmEnableDocumentAdjustment(); }} disabled={enablingAdjustment}>
              {enablingAdjustment ? '正在启用...' : adjustmentEnableDialog?.exportFailureId ? '启用并修复' : '确认启用'}
            </button>
          </>
        )}
      />

      <AppDialog
        open={sortLeaveDialogOpen}
        onOpenChange={(open) => !open && continueSorting()}
        kicker="目录排序"
        title="排序结果是否保存"
        description="当前目录排序还没有保存。保存后会更新目录编号并保留已生成正文；不保存则丢弃本次排序草稿。"
        cardClassName="outline-sort-leave-card"
        actions={(
          <>
            <button type="button" className="secondary-action" onClick={continueSorting} disabled={savingSortBeforeLeave}>继续排序</button>
            <button type="button" className="secondary-action" onClick={discardSortAndLeave} disabled={savingSortBeforeLeave}>不保存</button>
            <button type="button" className="primary-action" onClick={() => { void saveSortAndLeave(); }} disabled={savingSortBeforeLeave}>
              {savingSortBeforeLeave ? '正在保存...' : '保存排序'}
            </button>
          </>
        )}
      />

      <AppDialog
        open={Boolean(wordControlWarningDialog)}
        onOpenChange={(open) => !open && setWordControlWarningDialog(null)}
        kicker="结果提醒"
        title={wordControlWarningDialog?.title}
        description={wordControlWarningDialog?.message}
        cardClassName="word-control-result-card"
        actions={<Dialog.Close className="primary-action" type="button">知道了</Dialog.Close>}
      >
        <div className="word-control-result-body">
              <div className="word-control-result-metrics">
                {wordControlWarningDialog?.metrics.map((metric) => (
                  <section className="word-control-result-metric" key={metric.label}>
                    <strong>{metric.label}</strong>
                    <dl>
                      <div>
                        <dt>预期</dt>
                        <dd>{metric.expected}</dd>
                      </div>
                      <div>
                        <dt>实际</dt>
                        <dd>{metric.actual}</dd>
                      </div>
                    </dl>
                  </section>
                ))}
              </div>
        </div>
      </AppDialog>

      <AppDialog
        open={petInstallDialogOpen}
        onOpenChange={(open) => !open && !installingPetPlugin && setPetInstallDialogOpen(false)}
        kicker="AI 调整"
        title="需要安装桌宠插件"
        description="AI 调整通过桌宠的 AI 对话完成。当前桌宠插件尚未安装或未启用，是否立即安装并启用？"
        actions={(
          <>
            <button type="button" className="secondary-action" onClick={() => setPetInstallDialogOpen(false)} disabled={installingPetPlugin}>取消</button>
            <button type="button" className="primary-action" onClick={() => { void installPetPluginAndOpenChat(); }} disabled={installingPetPlugin}>
              {installingPetPlugin ? '正在安装...' : '安装并启用'}
            </button>
          </>
        )}
      />

      <AppDialog
        open={outlineWordControlLeaveDialogOpen}
        onOpenChange={(open) => !open && resolveOutlineWordControlLeave(false)}
        kicker="字数检查"
        title="AI生成小节数量未达预期"
        description="您手动修改的目录可能导致生成正文字数不符合预期"
        actions={(
          <>
            <button type="button" className="secondary-action" onClick={() => resolveOutlineWordControlLeave(false)}>再修改目录</button>
            <button type="button" className="primary-action" onClick={() => resolveOutlineWordControlLeave(true)}>仍然继续</button>
          </>
        )}
      />

      <AppDialog
        open={Boolean(bidTemplateMismatch)}
        onOpenChange={(open) => !open && resolveBidTemplateMismatch('cancel')}
        kicker="投标模版"
        title="目录与投标模版不一致"
        description={hasExistingBusinessOrRuleResults
          ? '目录中的商务或规则章节已变更，重新提取投标模版将清空已生成的商务模版填写与规则和页码结果（已有技术正文不受影响），是否重新提取？'
          : '当前投标模版中没有这些章节或填写方式不符，是否重新提取投标模版？重新提取会替换现有模版，耗时数分钟。'}
        cardClassName="bid-template-mismatch-card"
        actions={(
          <>
            <button type="button" className="secondary-action" onClick={() => resolveBidTemplateMismatch('continue')}>暂不提取，继续</button>
            <button type="button" className="primary-action" onClick={() => resolveBidTemplateMismatch('extract')}>重新提取</button>
          </>
        )}
      >
        <div className="bid-template-mismatch-body">
          {Boolean(bidTemplateMismatch?.added.length) && (
            <section className="bid-template-mismatch-group">
              <strong>{`新增 ${bidTemplateMismatch?.added.length} 个商务节点`}</strong>
              <ul>
                {bidTemplateMismatch?.added.map((item) => <li key={item.id}>{[item.number, item.title].filter(Boolean).join(' ')}</li>)}
              </ul>
            </section>
          )}
          {Boolean(bidTemplateMismatch?.changed.length) && (
            <section className="bid-template-mismatch-group">
              <strong>{`${bidTemplateMismatch?.changed.length} 个节点的填写方式已变化`}</strong>
              <ul>
                {bidTemplateMismatch?.changed.map((item) => (
                  <li key={item.id}>{`${[item.number, item.title].filter(Boolean).join(' ')}（改为${item.rule_page ? '规则和页码' : item.auto_fill ? '自动填写' : '人工填写'}）`}</li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </AppDialog>


      <Dialog.Root
        open={exportProgress.open}
        onOpenChange={(open) => {
          if (!open && !exportProgress.running) {
            setExportProgress(initialExportProgress);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="content-regenerate-modal" />
          <Dialog.Content className="export-progress-card" aria-describedby={undefined}>
            <div className="content-regenerate-card-head">
              <span className="section-kicker">Word 导出</span>
              <Dialog.Title>{exportProgress.running ? '正在导出 Word' : exportProgress.error ? '导出失败' : exportProgress.filePath ? '导出完成' : '本次未导出'}</Dialog.Title>
            </div>
            <div className="export-progress-body">
              <ProgressBar value={exportProgress.progress} label={`Word 导出进度 ${exportProgress.progress}%`} />
              {/* 导出完成且有提示时，汇总消息与“需要核对”重复，只保留后者。 */}
              {(exportProgress.running || exportProgress.error || !exportProgress.warnings.length) && <p>{exportProgress.message || '正在处理导出任务，请稍候。'}</p>}
              {exportProgress.warnings.length > 0 && (
                <div className="export-warning-list">
                  <strong>需要核对</strong>
                  {exportProgress.warnings.slice(0, 4).map((warning) => <small key={warning}>{warning}</small>)}
                  {exportProgress.warnings.length > 4 && <small>还有 {exportProgress.warnings.length - 4} 条提示，请打开导出的 Word 核对。</small>}
                </div>
              )}
            </div>
            {!exportProgress.running && (
              <div className="content-regenerate-actions">
                {!exportProgress.error && exportProgress.filePath && <button className="primary-action" type="button" onClick={() => { void handleOpenExportedFile(); }}>打开文件</button>}
                <Dialog.Close className={exportProgress.filePath && !exportProgress.error ? 'secondary-action' : 'primary-action'} type="button">知道了</Dialog.Close>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <FloatingToolbar groups={toolbarGroups} label="技术方案工具条" />
    </div>
  );
}

export default TechnicalPlanHome;
