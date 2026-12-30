const {
  CONSISTENCY_TOOLS,
  LEDGER_FILE,
  LEDGER_JSON,
  LEDGER_VOLUMES_DIR,
  buildLedgerArtifacts,
  writeLedgerArtifacts,
  listLedgerProtectedFiles,
  extractConsistencyLedger,
  buildConsistencyPrompt,
  collectConsistencySubmissionIssues,
  assertConsistencyCompletion,
  buildConsistencyReminder,
  finalizeConsistencyAudit,
  createContentGenerationConsistencyTools,
} = require('../contentGenerationConsistencyTools.cjs');

const TOOL_ID = 'consistency-ledger-tools';

// 创建挂载给一致性审计会话的跨节检索、单节重核、并发派发修复与轮次提交工具组。
function createAgentTools(sessionContext, piToolContext) {
  const {
    agentService,
    aiService,
    signal,
    activity = { pending: 0 },
    inspectSection,
    expectedImages,
    onActivity,
    consistency,
    protectLedger = () => {},
    failTask = () => {},
    contentBodyDir,
    recordInvocation,
  } = sessionContext;

  const tools = createContentGenerationConsistencyTools({
    agentService,
    aiService,
    signal,
    activity,
    inspectSection,
    expectedImages,
    onActivity,
    consistency,
    protectLedger,
    failTask,
    contentBodyDir,
  }, piToolContext);

  return tools.map(tool => ({
    ...tool,
    async execute(...args) {
      const res = await tool.execute(...args);
      recordInvocation?.(TOOL_ID, { tool: tool.name });
      return res;
    },
  }));
}

// 执行一致性审计阶段前后台账提取与最终收尾动作。
async function executeDirect({
  options = {},
  aiService,
  sessionWorkspaceDir,
  contentBodyDir,
  consistencyHolder,
  agentRunResult,
  signal,
  onActivity,
}) {
  const action = options.action;
  if (action === 'prepare-audit-ledger') {
    if (consistencyHolder.get()?.program_finalizing) {
      await finalizeConsistencyAudit({
        aiService,
        workspaceDir: sessionWorkspaceDir,
        contentBodyDir,
        consistency: consistencyHolder,
        signal,
        onActivity,
        reason: consistencyHolder.get()?.program_finalize_reason || '',
      });
      return {};
    }
    const current = consistencyHolder.get() || {
      status: 'extracting',
      round: 1,
      extract_completed: 0,
      extract_total: 0,
      remaining_issues: [],
      failed_sections: [],
      repaired_section_ids: [],
      summary: '',
      submission: null,
    };
    if (!consistencyHolder.get()) consistencyHolder.save(current);
    if (current.status !== 'completed') {
      const ledger = await extractConsistencyLedger({
        aiService,
        workspaceDir: sessionWorkspaceDir,
        contentBodyDir,
        checkChanges: current.status !== 'running',
        onProgress: (completed, total) => consistencyHolder.save({
          ...consistencyHolder.get(),
          extract_completed: completed,
          extract_total: total,
        }),
        signal,
        onActivity,
      });
      const failed = Object.keys(ledger.failures || {}).length;
      if (failed) {
        onActivity?.({ message: `${failed} 个小节一致性核对失败，已写入台账交由主 Agent 重新核对或自行核对。` });
      }
      consistencyHolder.save({
        ...consistencyHolder.get(),
        status: 'running',
      });
    }
    return {};
  }
  if (action === 'finalize-audit') {
    const current = consistencyHolder.get();
    if (current?.submission) {
      const submitted = current.submission;
      const accepted = (agentRunResult?.accepted_issues || []).map(i => i.message);
      consistencyHolder.save({
        ...current,
        ...submitted,
        submission: null,
        status: 'completed',
        remaining_issues: [...(submitted.remaining_issues || []), ...accepted],
      });
    }
    return {};
  }
  throw new Error(`consistency-ledger-tools 不支持的直调动作：${action}`);
}

// 仅在会话连续空转且经外部诊断判定由程序代收尾时调用。
async function finishStalledStage({
  meta,
  aiService,
  contentBodyDir,
  consistencyHolder,
  signal,
  onActivity,
  protectLedger = () => {},
}) {
  await finalizeConsistencyAudit({
    aiService,
    workspaceDir: meta.workspace_dir,
    contentBodyDir,
    signal: meta.signal || signal,
    onActivity: meta.onActivity || onActivity,
    consistency: consistencyHolder,
    protectLedger,
    acceptedMessages: (meta.accepted_issues || []).map(item => item.message),
    reason: meta.diagnosis?.user_message || '',
  });
  return { complete: true };
}

module.exports = {
  TOOL_ID,
  CONSISTENCY_TOOLS,
  LEDGER_FILE,
  LEDGER_JSON,
  LEDGER_VOLUMES_DIR,
  buildLedgerArtifacts,
  writeLedgerArtifacts,
  listLedgerProtectedFiles,
  extractConsistencyLedger,
  buildConsistencyPrompt,
  collectConsistencySubmissionIssues,
  assertConsistencyCompletion,
  buildConsistencyReminder,
  finalizeConsistencyAudit,
  createContentGenerationConsistencyTools,
  createAgentTools,
  executeDirect,
  finishStalledStage,
};
