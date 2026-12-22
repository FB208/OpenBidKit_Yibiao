const fs = require('node:fs');
const path = require('node:path');
const { NATIVE_AGENT_TOOLS } = require('../agent/agentToolEnvironment.cjs');
const { safeTaskKey } = require('../pi/piPersistentTaskStore.cjs');

const TOOL_ID = 'agent-session-runtime';
const CONTENT_TASK_KEY_PREFIX = 'technical-plan-content:';
const CONTENT_TASK_SAFE_DIR_PREFIX = safeTaskKey(CONTENT_TASK_KEY_PREFIX);
const CONTINUE_PROMPT = '继续之前的任务';
const BASELINE_GROUPS = {
  sections: 'content-sections',
  originalImages: 'original-images',
  ledger: 'consistency-ledger',
};

// 生成标准正文持久任务会话 Key（如 technical-plan-content:cat:ai-generate）。
function buildContentTaskKey(taskId) {
  return `${CONTENT_TASK_KEY_PREFIX}${String(taskId || '').trim()}`;
}

// 判断给定持久任务 Key 或落盘安全目录名是否属于正文生成阶段会话。
function isContentTaskKey(keyOrDirName) {
  const value = String(keyOrDirName || '').trim();
  return value.startsWith(CONTENT_TASK_KEY_PREFIX) || value.startsWith(CONTENT_TASK_SAFE_DIR_PREFIX);
}

// 判断持久会话是否已经发送过当前阶段的完整提示词。
function wasStagePrompted(state, stage) {
  return Boolean(stage) && state?.prompted_stage === stage;
}

// 列出正文根目录下已落盘的全部小节受限 HTML 相对路径。
function listSectionFiles(contentBodyDir) {
  const dir = path.join(contentBodyDir, '正文');
  return fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(name => name.endsWith('.html')).map(name => `正文/${name}`)
    : [];
}

// 在空转与故障诊断自愈守护下运行无会话单步程序任务。
async function runStepWithDiagnosis(agentService, options) {
  if (typeof agentService?.runStepWithDiagnosis === 'function') {
    return agentService.runStepWithDiagnosis(options);
  }
  return options.work();
}

module.exports = {
  TOOL_ID,
  NATIVE_AGENT_TOOLS,
  CONTENT_TASK_KEY_PREFIX,
  CONTENT_TASK_SAFE_DIR_PREFIX,
  CONTINUE_PROMPT,
  BASELINE_GROUPS,
  buildContentTaskKey,
  isContentTaskKey,
  wasStagePrompted,
  listSectionFiles,
  runStepWithDiagnosis,
};
