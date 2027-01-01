const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Ajv = require('ajv');
const { STAGE_LOOP_LIMIT } = require('./piStageLoopGuard.cjs');
const { copyFileToWorkspaceSync } = require('../../utils/workspaceFile.cjs');

// 通用任务故障诊断与修复：主程序和 Agent 共用同一规则。
// 在原流程判定失败前或 Agent 陷入空转时启动诊断 Agent，允许其按现场修复工作副本或指导原 Agent，
// 再由原流程重试并按原业务标准验收；无法恢复时产出面向普通用户的明确中文说明。
const AGENT_STALLED_LOOP_CODE = 'AGENT_STALLED_LOOP';
const TASK_DIAGNOSED_FAILURE_CODE = 'TASK_DIAGNOSED_FAILURE';
const STALL_DIAGNOSIS_LIMIT = 2;
const DIAGNOSIS_OUTPUT_FILE = '诊断结论.json';
const SESSION_RECORD_FILE = '原会话记录.md';
const PROGRAM_CONTEXT_FILE = '程序执行现场.md';
const DIAGNOSIS_TIMEOUT_MS = 10 * 60 * 1000;
const DIAGNOSIS_MAX_TURNS = 30;
// 摘录总字数控制在单次 read 工具 50KB 上限内，避免首轮长提示把末尾真实报错挤出视野。
const RECORD_LIMITS = { prompt: 2500, text: 1200, args: 1500, result: 1200, error: 4000, total: 15000 };
const CATEGORY_LABELS = {
  retry: '已修复工作材料，请重试',
  guide: '原 Agent 调整操作后继续',
  stop: '无法自动恢复，需要停止',
  finish: '执行空转收尾',
};

// 这些错误属于主动暂停/取消、模型通道不可用或已明确的本机环境占用，不启动诊断 Agent。
const SHORT_CIRCUIT_ERROR_CODES = new Set([
  'TASK_CANCELLED',
  'CONTENT_GENERATION_PAUSED',
  'AI_QUEUE_SCOPE_PAUSED',
  'AI_UPSTREAM_UNAVAILABLE',
  'AI_BALANCE_INSUFFICIENT',
  'OPENXML_ENVIRONMENT',
  'BID_TEMPLATE_IN_USE',
  'AGENT_DISCONNECTED',
  AGENT_STALLED_LOOP_CODE,
  TASK_DIAGNOSED_FAILURE_CODE,
]);

function createStalledLoopError(message) {
  const error = new Error(message);
  error.code = AGENT_STALLED_LOOP_CODE;
  error.diagnosed = true;
  error.userMessage = message;
  return error;
}

/** 构造已由诊断生成的面向用户失败错误，保留原始异常供本地日志排查。 */
function createDiagnosedFailureError(userMessage, { cause, diagnosis, diagnosisFailed = false } = {}) {
  const message = String(userMessage || '').trim() || '当前步骤未能完成，请稍后重试或查看本地日志。';
  const error = new Error(message);
  error.code = TASK_DIAGNOSED_FAILURE_CODE;
  error.diagnosed = true;
  error.userMessage = message;
  if (diagnosis) error.diagnosis = diagnosis;
  if (diagnosisFailed) error.diagnosisFailed = true;
  if (cause) error.originalError = cause;
  return error;
}

/** 判断错误是否应跳过诊断直接交回原流程（取消、暂停、余额不足、模型接口不可用、文件被占用、已诊断等）。 */
function shouldSkipDiagnosis(error, signal) {
  if (signal?.aborted) return true;
  if (!error) return true;
  if (error.diagnosed === true) return true;
  if (error.name === 'AbortError') return true;
  // 未拿到模型回复的底层接口通信故障直接原样透出真实报错，不启动故障诊断 Agent。
  if (error.isAiRequestError === true || Boolean(error.piAssistantError)) return true;
  const code = String(error.code || '').trim();
  if (SHORT_CIRCUIT_ERROR_CODES.has(code)) return true;
  // 用户在终止确认弹窗中明确选择终止任务时不再诊断。
  if (code === 'AGENT_REPORTED_FAILURE' && error.userConfirmedTermination === true) return true;
  // 官方 API 余额不足（HTTP 402）或模型未配置/鉴权失败时，诊断 Agent 同样无法调用模型。
  if (error.status === 402 || error.statusCode === 402) return true;
  const message = String(error.message || '');
  if (/insufficient_balance|余额不足|未配置.*模型|API\s*Key.*未配置|401\s*Unauthorized/i.test(message)) return true;
  return false;
}

function clip(value, limit) {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}\n…（已截断，原文 ${text.length} 字符）` : text;
}

function textOf(content) {
  if (!Array.isArray(content)) return String(content ?? '');
  return content.filter(part => part?.type === 'text').map(part => part.text || '').join('\n');
}

function argumentsText(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value ?? {}); } catch { return String(value); }
}

// 从会话分支摘录本阶段记录：逐轮列出程序提示、助手文字、工具调用和结果；跳过思考内容，重复提示合并，超长时保留首条提示和最近记录。
function extractSessionRecord(sessionManager, fromEntryId, { stage = '', sessionFile = '' } = {}) {
  const branch = sessionManager?.getBranch?.() || [];
  const startIndex = fromEntryId ? branch.findIndex(entry => entry.id === fromEntryId) + 1 : 0;
  const blocks = [];
  let lastPrompt = null;
  let round = 0;
  for (const entry of branch.slice(Math.max(0, startIndex))) {
    if (entry.type === 'compaction') {
      blocks.push(`> 上下文压缩：${clip(entry.summary, 500)}`);
      continue;
    }
    if (entry.type !== 'message' || !entry.message) continue;
    const message = entry.message;
    if (message.role === 'user') {
      round += 1;
      const text = textOf(message.content);
      blocks.push(`## 第 ${round} 轮 程序提示\n${text === lastPrompt ? '（与上一条程序提示相同）' : clip(text, RECORD_LIMITS.prompt)}`);
      lastPrompt = text;
    } else if (message.role === 'assistant') {
      const lines = [];
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part?.type === 'text' && part.text?.trim()) lines.push(`助手：${clip(part.text.trim(), RECORD_LIMITS.text)}`);
        else if (part?.type === 'toolCall') lines.push(`调用 ${part.name}：${clip(argumentsText(part.arguments), RECORD_LIMITS.args)}`);
      }
      if (message.stopReason === 'error' || message.errorMessage) lines.push(`助手请求出错：${clip(message.errorMessage || message.stopReason, RECORD_LIMITS.error)}`);
      if (lines.length) blocks.push(lines.join('\n'));
    } else if (message.role === 'toolResult') {
      blocks.push(`结果 ${message.toolName}${message.isError ? '（报错）' : ''}：${clip(textOf(message.content), message.isError ? RECORD_LIMITS.error : RECORD_LIMITS.result)}`);
    }
  }
  const header = `# 原会话记录\n阶段：${stage || '未命名'}；范围：本次运行进入该阶段以后的会话记录（共 ${round} 轮程序提示）。${sessionFile ? `完整会话文件：${sessionFile}` : ''}`;
  let total = header.length;
  const kept = [];
  // 首条阶段提示必须保留，其余从最近的记录往前取，超出上限时标明省略。
  const first = blocks.length ? blocks[0] : '';
  total += first.length;
  let index = blocks.length - 1;
  for (; index > 0; index -= 1) {
    if (total + blocks[index].length > RECORD_LIMITS.total) break;
    total += blocks[index].length;
    kept.unshift(blocks[index]);
  }
  const omitted = index;
  return [header, first, ...(omitted > 0 ? [`…（中间 ${omitted} 条记录已省略，需要时检索完整会话文件）`] : []), ...kept].filter(Boolean).join('\n\n');
}

/** 组装主程序步骤或工具失败时的执行现场说明，供诊断 Agent 读取。 */
function buildProgramContextMarkdown({ title, stage, goal, progress, error, toolCall, extraSummary, openxml }) {
  const lines = [
    '# 程序执行现场',
    `- 任务：${title || '未命名任务'}`,
    ...(stage ? [`- 当前步骤/阶段：${stage}`] : []),
    ...(goal ? [`- 步骤目标：${goal}`] : []),
    ...(progress ? [`- 当前进度：${progress}`] : []),
  ];
  if (toolCall) {
    lines.push('', '## 失败的工具调用');
    lines.push(`- 工具：${toolCall.name || '未知'}`);
    if (toolCall.params !== undefined) lines.push(`- 参数：${clip(argumentsText(toolCall.params), RECORD_LIMITS.args)}`);
    if (toolCall.consecutiveFailures) {
      const sameNote = toolCall.sameErrorFailures
        ? `（其中相同报错连续 ${toolCall.sameErrorFailures} 次）`
        : '';
      lines.push(`- 连续失败次数：${toolCall.consecutiveFailures}${sameNote}`);
    }
    if (Array.isArray(toolCall.recentErrors) && toolCall.recentErrors.length > 1) {
      lines.push('- 最近连续失败报错记录：');
      toolCall.recentErrors.forEach((item, index) => {
        lines.push(`  ${index + 1}. ${clip(item, 500)}`);
      });
    }
  }
  if (error) {
    lines.push('', '## 原始错误信息');
    lines.push(`- 消息：${clip(error.message || String(error), RECORD_LIMITS.error)}`);
    if (error.code) lines.push(`- 错误码：${error.code}`);
    if (error.stack) lines.push(`- 调用栈：\n\`\`\`\n${clip(error.stack, 4000)}\n\`\`\``);
  }
  const ox = openxml || error?.openxml;
  if (ox) {
    lines.push('', '## Open XML 助手调用记录');
    if (ox.action) lines.push(`- 动作：${ox.action}`);
    if (ox.jobDir) lines.push(`- 任务目录：${ox.jobDir}`);
    if (ox.requestPath) lines.push(`- 请求文件：${ox.requestPath}`);
    if (ox.resultPath) lines.push(`- 结果文件：${ox.resultPath}`);
  }
  if (extraSummary) {
    lines.push('', '## 补充现场', clip(extraSummary, 20000));
  }
  return lines.join('\n');
}

/** 为允许诊断 Agent 修改的目标工作副本建立快照；验收失败时自动还原。 */
function createEditableBackups(editableFiles = []) {
  const normalized = [...new Set(
    (Array.isArray(editableFiles) ? editableFiles : [])
      .map(item => (typeof item === 'string' ? item.trim() : String(item?.path || '').trim()))
      .filter(Boolean)
      .map(filePath => path.resolve(filePath)),
  )];
  if (!normalized.length) {
    return {
      files: [],
      restore() {},
      cleanup() {},
    };
  }
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-diag-bak-'));
  const entries = normalized.map((targetPath, index) => {
    const exists = fs.existsSync(targetPath);
    const stat = exists ? fs.statSync(targetPath) : null;
    const backupPath = path.join(backupDir, `item-${index}`);
    if (exists) {
      if (stat.isDirectory()) {
        fs.cpSync(targetPath, backupPath, { recursive: true, force: true });
      } else {
        copyFileToWorkspaceSync(targetPath, backupPath);
      }
    }
    return { targetPath, backupPath, exists, isDir: Boolean(stat?.isDirectory()) };
  });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
  };
  const restore = () => {
    if (cleaned) return;
    const failures = [];
    for (const entry of entries) {
      try {
        if (!entry.exists) {
          fs.rmSync(entry.targetPath, { recursive: true, force: true });
        } else if (entry.isDir) {
          // 同级目录先完整复制再切换，避免半途失败破坏原目录或跨盘符 rename 失败。
          const parentDir = path.dirname(entry.targetPath);
          fs.mkdirSync(parentDir, { recursive: true });
          const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const stagingDir = path.join(parentDir, `.yibiao-restore-${stamp}`);
          const oldDir = path.join(parentDir, `.yibiao-restore-old-${stamp}`);
          let movedOld = false;
          try {
            fs.cpSync(entry.backupPath, stagingDir, { recursive: true, force: true });
            if (fs.existsSync(entry.targetPath)) {
              fs.renameSync(entry.targetPath, oldDir);
              movedOld = true;
            }
            fs.renameSync(stagingDir, entry.targetPath);
            if (movedOld) {
              try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch {}
            }
          } catch (dirError) {
            try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
            if (movedOld && !fs.existsSync(entry.targetPath) && fs.existsSync(oldDir)) {
              try { fs.renameSync(oldDir, entry.targetPath); } catch {}
            }
            throw dirError;
          }
        } else {
          copyFileToWorkspaceSync(entry.backupPath, entry.targetPath);
        }
      } catch (error) {
        failures.push(`${entry.targetPath}（${error?.message || String(error)}）`);
      }
    }
    if (failures.length) {
      const restoreError = new Error(`自动诊断修改回滚失败，原始备份已保留在 ${backupDir}：${failures.join('；')}`);
      restoreError.backupDir = backupDir;
      throw restoreError;
    }
    cleanup();
  };
  return { files: normalized, restore, cleanup };
}

function diagnosisSchema(categories) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['category', 'cause', 'evidence'],
    properties: {
      category: { type: 'string', enum: categories },
      cause: { type: 'string', minLength: 1 },
      evidence: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
      repair_summary: { type: 'string' },
      guidance: { type: 'string' },
      user_message: { type: 'string' },
    },
  };
}

// 结果文件先按 Schema 校验，再检查各类结论的必填说明；问题交回诊断 Agent 修复。
function parseDiagnosis(content, categories) {
  const issue = message => ({ value: null, issues: [{ severity: 'blocking', file: DIAGNOSIS_OUTPUT_FILE, message }] });
  let value;
  try {
    value = JSON.parse(String(content || ''));
  } catch (error) {
    return issue(`${DIAGNOSIS_OUTPUT_FILE} 不是有效 JSON：${error.message}`);
  }
  const validate = new Ajv({ allErrors: true, strict: true }).compile(diagnosisSchema(categories));
  if (!validate(value)) return issue(`${DIAGNOSIS_OUTPUT_FILE} 不符合要求：${validate.errors.map(error => `${error.instancePath || '/'} ${error.message}`).join('；')}`);
  if (value.category === 'guide' && !value.guidance?.trim()) return issue('category 为 guide 时必须填写 guidance：给原 Agent 的具体处理说明。');
  if (value.category === 'retry' && !value.repair_summary?.trim()) return issue('category 为 retry 时必须填写 repair_summary：简述已对工作副本或中间产物做了什么修复。');
  if ((value.category === 'stop' || value.category === 'finish') && !value.user_message?.trim()) {
    return issue(`category 为 ${value.category} 时必须填写 user_message：面向不懂软件开发用户的简短中文说明。`);
  }
  return { value, issues: [] };
}

function describePrevious(previous) {
  return previous.map((item, index) => item.diagnosis
    ? `第 ${index + 1} 次诊断：结论 ${item.diagnosis.category}（${CATEGORY_LABELS[item.diagnosis.category] || item.diagnosis.category}）；原因：${item.diagnosis.cause}${item.diagnosis.repair_summary ? `；已做修复：${item.diagnosis.repair_summary}` : ''}${item.diagnosis.guidance ? `；给原 Agent 的说明：${item.diagnosis.guidance}` : ''}${item.retryError ? `；重试验收仍失败：${clip(item.retryError, 600)}` : ''}`
    : `第 ${index + 1} 次诊断未能完成：${item.error}`).join('\n');
}

function buildDiagnosisPrompt({
  mode = 'stall',
  title,
  stage,
  prompt,
  sourceDir,
  workspaceDir,
  sessionFile,
  stateFile,
  hasSessionRecord = true,
  hasProgramContext = false,
  readOnlyPaths = [],
  editableFiles = [],
  categories,
  attempt,
  previous,
}) {
  const allowRetry = categories.includes('retry');
  const allowGuide = categories.includes('guide');
  const allowFinish = categories.includes('finish');

  const sources = [];
  let idx = 1;
  if (hasSessionRecord) {
    sources.push(`${idx++}. 当前工作区中的 ${SESSION_RECORD_FILE}：程序从原会话摘录的本阶段记录，逐轮列出程序提示、原 Agent 的工具调用和结果。先读它，重点看最后几轮。`);
  }
  if (hasProgramContext) {
    sources.push(`${idx++}. 当前工作区中的 ${PROGRAM_CONTEXT_FILE}：失败步骤的目标、进度、原始错误和调用记录。先读它定位直接故障。`);
  }
  if (sourceDir) {
    sources.push(`${idx++}. 诊断资料目录（只读）：${sourceDir}。这是本客户端的源码，按仓库原目录结构存放（sql/、client/、openxmlhelper/）。需要确认步骤逻辑、校验口径或相关工具时按关键词检索。`);
  }
  if (workspaceDir) {
    sources.push(`${idx++}. 原任务工作区（只读）：${workspaceDir}。`);
  }
  if (sessionFile) {
    sources.push(`${idx++}. 原会话文件（只读）：${sessionFile}。JSONL 格式，摘录不够时用 rg 检索。`);
  }
  if (stateFile) {
    sources.push(`${idx++}. 任务状态（只读）：${stateFile}。`);
  }
  for (const extra of readOnlyPaths) {
    sources.push(`${idx++}. 现场参考路径（只读）：${extra}`);
  }

  const editableSection = editableFiles.length
    ? `\n允许直接修复的工作副本 / 中间产物（仅限以下路径，程序已在诊断前做快照备份）：\n${editableFiles.map(item => `- ${item}`).join('\n')}\n你可以在当前诊断工作区编写并执行临时脚本来检查或修复上述工作副本，修复完成后由原程序重新执行并按原业务标准验收。\n`
    : '\n本次没有开放可写工作副本，请勿修改原任务或工作区外的任何文件。\n';

  const modeDescription = mode === 'stall'
    ? `另一个 Agent（下称原 Agent）正在执行「${title}」任务，在阶段「${stage}」连续 ${STAGE_LOOP_LIMIT} 轮结束本轮都没有完成阶段要求，程序每轮原样重发了同一条提示。程序已暂停原 Agent。`
    : mode === 'tool_failure'
      ? `原 Agent 正在执行「${title}」任务（阶段「${stage || '当前阶段'}」），同一业务工具连续多次执行失败，程序已暂停等待诊断。`
      : mode === 'agent_failure'
        ? `原 Agent 正在执行「${title}」任务（阶段「${stage || '当前阶段'}」），在重试或提交校验后仍无法通过，原流程准备判定失败，已先交给你诊断。`
        : `主程序正在执行「${title}」任务（步骤「${stage || '当前步骤'}」），执行出错并准备判定失败，已先保留现场交给你诊断。`;

  const categoryRules = [
    ...(allowRetry ? ['- retry：你已直接修复允许修改的工作副本或中间产物，让原程序重新执行该步骤并按原标准验收。在 repair_summary 中写明实际做了什么修改；若同时需要原 Agent 配合调整，可补写 guidance。不要把尚未动手的猜测标为 retry。'] : []),
    ...(allowGuide ? ['- guide：原 Agent 用当前阶段已有的工具就能解决。在 guidance 中直接对原 Agent 写处理说明：下一步调用哪个工具、关键参数、完成标记放在哪个调用上以及要避免的做法；不要让它重做已完成的工作，也不写核对、验证或重新检查一类的步骤。'] : []),
    ...(allowFinish ? ['- finish：仅用于空转且剩余工作对后续流程没有严重影响，可由程序执行既定收尾函数。在 user_message 中面向普通用户说明哪些工作没有完成及影响，不出现软件术语。'] : []),
    '- stop：问题出在无法自动修复的数据、外部条件或程序限制上，继续执行无法通过验收或会损坏结果。在 user_message 中面向不懂软件开发的用户，用普通中文写清：哪一步没完成、原因（未查明就如实说明）、实际影响以及用户可行的下一步操作；不得出现文件名、字段名、XML 标签或代码术语。',
  ];

  const orderHints = [
    ...(allowRetry ? ['能通过修复允许修改的工作副本解决时选 retry'] : []),
    ...(allowGuide ? ['原 Agent 调整操作就能完成时选 guide'] : []),
    ...(allowFinish ? ['原 Agent 无法处理且剩余工作不影响后续流程时选 finish'] : []),
    '否则选 stop',
  ];

  return `你的任务是找出当前任务失败或卡住的直接原因；如果能在允许范围内修复工作副本或指导原 Agent 恢复，就执行并交给原程序重试验收；不能恢复时给用户清晰易懂的中文说明。

完成标准：说清直接原因并给出可执行结论即可提交，依据 1～3 条。
安全约束：
- 绝不修改、删除或移动用户原件、已确认的业务内容、数据库（yibiao.sqlite）、源码目录以及程序运行环境；
- 只能在当前诊断工作区写笔记和临时脚本，且只允许修改“允许直接修复的工作副本 / 中间产物”中明确列出的路径；
- 不新建工程或重新编译客户端程序；不要替原流程跳过步骤或伪造验收结果。

当前问题：
${modeDescription}
${prompt ? `\n当前阶段/操作提示：\n<<<\n${clip(prompt, 8000)}\n>>>\n` : ''}
可以阅读的只读资料：
${sources.join('\n')}
${editableSection}
分析方式：
对照现场记录、原始报错和工作文件定位直接故障；只在需要确认步骤逻辑、校验口径或工具行为时检索只读源码。依据引用具体的会话轮次、报错内容、工作文件或源码位置。

结论要求：
结论只能选一类（category）：
${categoryRules.join('\n')}
选择顺序：${orderHints.join('；')}。
${previous.length ? `\n这是第 ${attempt} 次诊断。之前的情况：\n${describePrevious(previous)}\n请结合上次诊断及之后的实际结果，避免重复无效做法，决定本次结论。\n` : ''}
输出字段（严格纯 JSON 对象，禁止未声明属性；注意 evidence 必须是非空字符串数组 string[]，不得写成对象数组）：
- category：${categories.join('、')} 之一；
- cause：问题直接原因，一两句话；
- evidence：字符串数组（至少 1 条），每条格式为“出处：具体依据内容”；
${allowRetry ? '- repair_summary：category 为 retry 时必填字符串；\n' : ''}${allowGuide ? '- guidance：category 为 guide 时必填字符串（retry 时可选）；\n' : ''}- user_message：category 为 ${categories.filter(item => item === 'stop' || item === 'finish').join(' 或 ')} 时必填字符串。

完整 JSON 结构示例：
\`\`\`json
{
  "category": "${allowGuide ? 'guide' : 'stop'}",
  "cause": "直接故障原因简述",
  "evidence": [
    "${SESSION_RECORD_FILE} 第 6 轮：具体报错与参数内容"
  ],
  ${allowGuide ? '"guidance": "下一步直接调用对应工具的具体参数与完成标记说明"' : '"user_message": "面向用户的通俗中文说明及可执行下一步建议"'}
}
\`\`\`

提交与结束：
将诊断结论写入当前工作区的 ${DIAGNOSIS_OUTPUT_FILE}，用 json-validation 自查。在提交结论的最后一次工具调用中设置 task_complete=true，结束本任务。`;
}

// 诊断任务的工作区约定例外：显式区分只读路径与允许修复的工作副本路径。
function buildWorkspaceInstructions(readablePaths, editableFiles = []) {
  const sections = [];
  if (readablePaths.length) {
    sections.push(`本任务例外（只读）：除当前工作区外，可以只读访问以下路径：\n${readablePaths.map(item => `- ${item}`).join('\n')}\n不得修改、删除或移动这些只读路径中的任何文件。`);
  }
  if (editableFiles.length) {
    sections.push(`本任务例外（可写工作副本）：仅允许直接修改以下工作副本 / 中间产物，供原流程重试验收：\n${editableFiles.map(item => `- ${item}`).join('\n')}\n严禁改动上述列表之外的任何文件、用户原件、数据库或程序运行环境。`);
  }
  sections.push('其余工作区约定不变。');
  return sections.join('\n\n');
}

// 发给原 Agent 的续接提示：说明程序检测到的情况和诊断结论，最后附上原阶段要求。
function buildGuidancePrompt(diagnosis, stagePrompt, { mode = 'stall' } = {}) {
  const lead = mode === 'stall'
    ? `程序检测到你在当前阶段连续 ${STAGE_LOOP_LIMIT} 轮结束本轮都没有完成阶段要求，已暂停并诊断了原因。`
    : '程序检测到当前步骤连续受阻，已通过外部诊断分析现场。';
  const details = [
    `诊断原因：${diagnosis.cause}`,
    ...(diagnosis.repair_summary ? [`外部已做的修复：${diagnosis.repair_summary}`] : []),
    ...(diagnosis.guidance ? [`处理说明：${diagnosis.guidance}`] : []),
    '请按上述结论继续完成本阶段，保留已完成的内容，并由程序按原标准验收。',
  ];
  return `${lead}\n${details.join('\n')}${stagePrompt ? `\n\n本阶段要求：\n${stagePrompt}` : ''}`;
}

// 启动一次诊断子任务并返回已校验的结论；子任务失败时抛出错误，由上层计次。
async function runDiagnosisTask({
  runChildTask,
  mode = 'stall',
  title,
  stage,
  prompt = '',
  sourceDir,
  workspaceDir = '',
  sessionFile = '',
  stateFile = '',
  record = '',
  programContext = '',
  readOnlyPaths = [],
  editableFiles = [],
  categories,
  attempt,
  previous,
  signal,
  onActivity,
}) {
  // 临时子会话结束后工作区可能已清理，只向诊断 Agent 暴露实际存在的只读路径。
  const existingPath = value => (value && fs.existsSync(value) ? value : '');
  const activeWorkspaceDir = existingPath(workspaceDir);
  const activeSessionFile = existingPath(sessionFile);
  const activeStateFile = existingPath(stateFile);
  const activeReadOnlyPaths = (Array.isArray(readOnlyPaths) ? readOnlyPaths : []).filter(existingPath);
  const editableSet = new Set(editableFiles.map(item => path.resolve(item)));
  const readable = [...new Set([
    sourceDir,
    activeWorkspaceDir,
    activeSessionFile,
    activeStateFile,
    ...activeReadOnlyPaths,
  ].filter(Boolean).map(item => path.resolve(item)))]
    .filter(item => !editableSet.has(item));

  const files = [
    ...(record ? [{ path: SESSION_RECORD_FILE, content: record }] : []),
    ...(programContext ? [{ path: PROGRAM_CONTEXT_FILE, content: programContext }] : []),
  ];

  const result = await runChildTask({
    title: `故障诊断：${title}`,
    primary_session: false,
    failure_handled_by_parent: true,
    is_diagnosis: true,
    summary_enabled: false,
    max_turns_per_prompt: DIAGNOSIS_MAX_TURNS,
    prompt: buildDiagnosisPrompt({
      mode,
      title,
      stage,
      prompt,
      sourceDir,
      workspaceDir: activeWorkspaceDir,
      sessionFile: activeSessionFile,
      stateFile: activeStateFile,
      hasSessionRecord: Boolean(record),
      hasProgramContext: Boolean(programContext),
      readOnlyPaths: activeReadOnlyPaths,
      editableFiles,
      categories,
      attempt,
      previous,
    }),
    files,
    output_file: DIAGNOSIS_OUTPUT_FILE,
    json_validation_schemas: { [DIAGNOSIS_OUTPUT_FILE]: diagnosisSchema(categories) },
    workspace_instructions: buildWorkspaceInstructions(readable, editableFiles),
    max_retries: 1,
    timeout_ms: DIAGNOSIS_TIMEOUT_MS,
    signal,
    onActivity,
    validateOutput: candidate => parseDiagnosis(candidate.output_content, categories),
  });
  return result.validation_result;
}

/**
 * 通用故障诊断入口（供 Agent 运行时、工具包装器与主程序步骤共用）。
 * 返回：
 * - { skipped: true }：属于取消/暂停/模型不可用/环境占用等短路错误，不介入；
 * - { action: 'retry', diagnosis, backups }：已修复工作副本，调用方需重调原操作验收，成功后 backups.cleanup()，失败 backups.restore()；
 * - { action: 'guide', diagnosis }：已生成给原 Agent 的处理说明；
 * - { action: 'stop', diagnosis?, error }：不可恢复或诊断未完成，error 已携带面向用户的中文 userMessage。
 */
async function diagnoseFailure({
  mode = 'program_failure',
  title,
  stage = '',
  goal = '',
  progress = '',
  prompt = '',
  error,
  record = '',
  extraSummary = '',
  toolCall = null,
  workspaceDir = '',
  sessionFile = '',
  stateFile = '',
  readOnlyPaths = [],
  editableFiles = [],
  allowGuide = false,
  allowRetry = false,
  diagnoses = [],
  maxAttempts = STALL_DIAGNOSIS_LIMIT,
  runChildTask,
  sourceDir,
  signal,
  notify,
  onActivity,
  onLogError,
}) {
  if (shouldSkipDiagnosis(error, signal)) return { skipped: true };

  onLogError?.('diagnosis.triggered', {
    mode,
    title,
    stage,
    error: error?.message || String(error),
    code: error?.code || '',
    attempt: diagnoses.length + 1,
  });

  const categories = [
    ...(allowRetry && editableFiles.length ? ['retry'] : []),
    ...(allowGuide ? ['guide'] : []),
    'stop',
  ];

  const openxmlPaths = [
    error?.openxml?.jobDir,
    error?.openxml?.requestPath,
    error?.openxml?.resultPath,
  ].filter(Boolean);
  const allReadOnly = [...new Set([...readOnlyPaths, ...openxmlPaths].filter(Boolean))];
  const programContext = buildProgramContextMarkdown({
    title,
    stage,
    goal,
    progress,
    error,
    toolCall,
    extraSummary,
    openxml: error?.openxml,
  });

  if (diagnoses.length >= maxAttempts) {
    const done = diagnoses.filter(item => item.diagnosis);
    const lastStop = [...done].reverse().find(item => item.diagnosis?.user_message);
    const message = lastStop?.diagnosis.user_message
      || (done.length
        ? `「${title}」${stage ? `在“${stage}”` : ''}经过 ${diagnoses.length} 次自动诊断与重试后仍未能通过验收，当前步骤已停止。`
        : `「${title}」${stage ? `在“${stage}”` : ''}执行失败，且自动诊断未能完成，当前步骤已停止。`);
    return {
      action: 'stop',
      error: createDiagnosedFailureError(message, { cause: error, diagnosisFailed: !done.length }),
    };
  }

  const attempt = diagnoses.length + 1;
  notify?.(`「${title}」${stage ? `（${stage}）` : ''}遇到异常，正在自动诊断原因（第 ${attempt}/${maxAttempts} 次）`);
  const backups = createEditableBackups(allowRetry ? editableFiles : []);
  let diagnosis = null;
  try {
    diagnosis = await runDiagnosisTask({
      runChildTask,
      mode,
      title,
      stage,
      prompt,
      sourceDir,
      workspaceDir,
      sessionFile,
      stateFile,
      record,
      programContext,
      readOnlyPaths: allReadOnly,
      editableFiles: backups.files,
      categories,
      attempt,
      previous: [...diagnoses],
      signal,
      onActivity,
    });
    diagnoses.push({ diagnosis });
  } catch (diagError) {
    backups.restore();
    if (signal?.aborted) throw signal.reason || diagError;
    const reason = diagError?.message || String(diagError);
    diagnoses.push({ error: reason });
    onLogError?.('diagnosis.failed', { mode, title, stage, attempt, error: reason });
    notify?.(`自动诊断未能完成：${reason.slice(0, 160)}`);
    const originalReason = String(error?.message || error || '').trim();
    const message = `「${title}」${stage ? `在“${stage}”` : ''}执行失败${originalReason ? `（${originalReason}）` : ''}，且自动诊断未能完成（${reason.slice(0, 160)}），当前步骤已停止。`;
    return {
      action: 'stop',
      error: createDiagnosedFailureError(message, { cause: error, diagnosisFailed: true }),
    };
  }

  if (diagnosis.category === 'retry') {
    notify?.(`诊断完成：${diagnosis.cause}。已尝试修复工作材料，正在重新执行并验收。`);
    return { action: 'retry', diagnosis, backups };
  }

  if (diagnosis.category === 'guide') {
    backups.restore();
    notify?.(`诊断完成：${diagnosis.cause}。已将处理说明发给 Agent 继续执行。`);
    return { action: 'guide', diagnosis };
  }

  backups.restore();
  notify?.(`诊断结论：${diagnosis.cause}。当前步骤无法自动恢复。`);
  return {
    action: 'stop',
    diagnosis,
    error: createDiagnosedFailureError(diagnosis.user_message, { cause: error, diagnosis }),
  };
}

/**
 * 主程序独立步骤/并行步骤的通用故障诊断与重试包装器：
 * 执行 work() 出错时先保留现场进入诊断；若诊断返回 retry，则重调 work() 按原业务标准验收；
 * 验收通过清理备份，仍失败则自动回滚该轮修改，最多诊断 maxAttempts 次；不能恢复时抛出面向用户的中文说明。
 */
async function runStepWithDiagnosis({
  title,
  stage = '',
  goal = '',
  progress = '',
  work,
  getEditableFiles,
  getReadOnlyPaths,
  getExtraSummary,
  maxAttempts = STALL_DIAGNOSIS_LIMIT,
  diagnose,
  signal,
  notify,
  onLogError,
}) {
  const diagnoses = [];
  let attemptIndex = 0;
  let pendingError = null;
  let lastDiagnosis = null;

  while (true) {
    if (!pendingError) {
      try {
        return await work({ attempt: attemptIndex, diagnoses, diagnosis: lastDiagnosis });
      } catch (error) {
        if (shouldSkipDiagnosis(error, signal) || typeof diagnose !== 'function') throw error;
        pendingError = error;
      }
    }

    const error = pendingError;
    pendingError = null;
    const editableFiles = typeof getEditableFiles === 'function' ? await getEditableFiles(error) : [];
    const readOnlyPaths = typeof getReadOnlyPaths === 'function' ? await getReadOnlyPaths(error) : [];
    const extraSummary = typeof getExtraSummary === 'function' ? await getExtraSummary(error) : '';
    const outcome = await diagnose({
      mode: 'program_failure',
      title,
      stage,
      goal,
      progress,
      error,
      extraSummary,
      readOnlyPaths,
      editableFiles,
      allowGuide: false,
      allowRetry: editableFiles.length > 0,
      diagnoses,
      maxAttempts,
      signal,
      notify,
      onLogError,
    });
    if (outcome.skipped) throw error;
    if (outcome.action !== 'retry') throw outcome.error || error;

    attemptIndex += 1;
    lastDiagnosis = outcome.diagnosis;
    try {
      const result = await work({ attempt: attemptIndex, diagnoses, diagnosis: outcome.diagnosis });
      outcome.backups.cleanup();
      return result;
    } catch (retryError) {
      // 验收未通过时先回滚本次修改，记录失败原因后进入下一轮诊断或停止。
      outcome.backups.restore();
      if (shouldSkipDiagnosis(retryError, signal)) throw retryError;
      if (diagnoses.length > 0) {
        diagnoses[diagnoses.length - 1].retryError = retryError?.message || String(retryError);
      }
      pendingError = retryError;
    }
  }
}

// 判定空转后按诊断结论处理并返回最终续接：guide 换成诊断说明，stop 抛出停止错误，finish 交给本阶段登记的收尾函数。
// diagnoses 为本阶段已用的诊断记录（含失败），每阶段最多 STALL_DIAGNOSIS_LIMIT 次，用完后再空转直接停止。
async function resolveStall({ continuation, diagnoses, guard, finisher, meta, runDiagnosis, notify, signal }) {
  const categories = finisher ? ['guide', 'stop', 'finish'] : ['guide', 'stop'];
  const retryHint = '已完成的进度保留，可继续任务重试。';
  let diagnosis = null;
  while (!diagnosis) {
    if (diagnoses.length >= STALL_DIAGNOSIS_LIMIT) {
      const done = diagnoses.filter(item => item.diagnosis);
      throw createStalledLoopError(done.length
        ? `Agent 在当前阶段经过 ${diagnoses.length} 次诊断处理后仍没有完成阶段要求，任务已停止；${retryHint}诊断原因：${done.map(item => item.diagnosis.cause).join('；')}`
        : `Agent 在当前阶段连续多轮没有完成阶段要求，诊断未能完成，任务已停止；${retryHint}诊断失败原因：${diagnoses.map(item => item.error).join('；')}`);
    }
    const attempt = diagnoses.length + 1;
    notify(`Agent 在当前阶段连续 ${STAGE_LOOP_LIMIT} 轮没有完成阶段要求，正在诊断原因（第 ${attempt}/${STALL_DIAGNOSIS_LIMIT} 次）`);
    try {
      diagnosis = await runDiagnosis({ attempt, previous: [...diagnoses], categories });
      diagnoses.push({ diagnosis });
    } catch (error) {
      if (signal?.aborted) throw signal.reason || error;
      const reason = error?.message || String(error);
      diagnoses.push({ error: reason });
      notify(`诊断未能完成：${reason.slice(0, 200)}`);
    }
  }
  if (diagnosis.category === 'guide') {
    notify(`诊断结论：${diagnosis.cause}。已把处理说明发给 Agent 继续执行。`);
    guard.restart();
    return { ...continuation, prompt: buildGuidancePrompt(diagnosis, continuation.prompt, { mode: 'stall' }) };
  }
  if (diagnosis.category === 'finish') {
    notify(`诊断结论：${diagnosis.cause}。由程序结束本阶段：${diagnosis.user_message}`);
    return finisher({ ...meta, diagnosis });
  }
  throw createStalledLoopError(`Agent 在当前阶段连续多轮没有完成阶段要求，经诊断需要停止任务。${diagnosis.user_message}\n${retryHint}`);
}

module.exports = {
  AGENT_STALLED_LOOP_CODE,
  TASK_DIAGNOSED_FAILURE_CODE,
  STALL_DIAGNOSIS_LIMIT,
  DIAGNOSIS_OUTPUT_FILE,
  SESSION_RECORD_FILE,
  PROGRAM_CONTEXT_FILE,
  DIAGNOSIS_MAX_TURNS,
  createStalledLoopError,
  createDiagnosedFailureError,
  shouldSkipDiagnosis,
  createEditableBackups,
  extractSessionRecord,
  buildProgramContextMarkdown,
  diagnosisSchema,
  parseDiagnosis,
  buildDiagnosisPrompt,
  buildWorkspaceInstructions,
  buildGuidancePrompt,
  runDiagnosisTask,
  diagnoseFailure,
  runStepWithDiagnosis,
  resolveStall,
};
