const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const aiBatchRequesterTool = require('./aiBatchRequesterTool.cjs');
const agentSessionRuntimeTool = require('./agentSessionRuntimeTool.cjs');
const subagentSectionEditorTool = require('./subagentSectionEditorTool.cjs');
const boqPriceCalculatorTool = require('./boqPriceCalculatorTool.cjs');
const appendixTableCalculatorTool = require('./appendixTableCalculatorTool.cjs');
const restrictedHtmlBuilderTool = require('./restrictedHtmlBuilderTool.cjs');
const htmlWordAdjusterTool = require('./htmlWordAdjusterTool.cjs');
const originalRangeRestorerTool = require('./originalRangeRestorerTool.cjs');
const bodyDigestAndProseConverterTool = require('./bodyDigestAndProseConverterTool.cjs');
const sectionImageListerTool = require('./sectionImageListerTool.cjs');
const sectionImageGeneratorTool = require('./sectionImageGeneratorTool.cjs');
const localCodingRerendererTool = require('./localCodingRerendererTool.cjs');
const pdfMutoolRendererTool = require('./pdfMutoolRendererTool.cjs');
const jsonSchemaValidatorTool = require('./jsonSchemaValidatorTool.cjs');
const htmlAndImageInspectorTool = require('./htmlAndImageInspectorTool.cjs');
const businessAndRuleValidatorTool = require('./businessAndRuleValidatorTool.cjs');
const consistencyLedgerTools = require('./consistencyLedgerTools.cjs');
const openxmlHtmlDocxConverterTool = require('./openxmlHtmlDocxConverterTool.cjs');
const openxmlBusinessTemplateTool = require('./openxmlBusinessTemplateTool.cjs');
const wordLayoutGapMeasurerTool = require('./wordLayoutGapMeasurerTool.cjs');

const TOOL_MODULES = {
  [aiBatchRequesterTool.TOOL_ID]: aiBatchRequesterTool,
  [agentSessionRuntimeTool.TOOL_ID]: agentSessionRuntimeTool,
  [subagentSectionEditorTool.TOOL_ID]: subagentSectionEditorTool,
  [boqPriceCalculatorTool.TOOL_ID]: boqPriceCalculatorTool,
  [appendixTableCalculatorTool.TOOL_ID]: appendixTableCalculatorTool,
  [restrictedHtmlBuilderTool.TOOL_ID]: restrictedHtmlBuilderTool,
  [htmlWordAdjusterTool.TOOL_ID]: htmlWordAdjusterTool,
  [originalRangeRestorerTool.TOOL_ID]: originalRangeRestorerTool,
  [bodyDigestAndProseConverterTool.TOOL_ID]: bodyDigestAndProseConverterTool,
  [sectionImageListerTool.TOOL_ID]: sectionImageListerTool,
  [sectionImageGeneratorTool.TOOL_ID]: sectionImageGeneratorTool,
  [localCodingRerendererTool.TOOL_ID]: localCodingRerendererTool,
  [pdfMutoolRendererTool.TOOL_ID]: pdfMutoolRendererTool,
  [jsonSchemaValidatorTool.TOOL_ID]: jsonSchemaValidatorTool,
  [htmlAndImageInspectorTool.TOOL_ID]: htmlAndImageInspectorTool,
  [businessAndRuleValidatorTool.TOOL_ID]: businessAndRuleValidatorTool,
  [consistencyLedgerTools.TOOL_ID]: consistencyLedgerTools,
  [openxmlHtmlDocxConverterTool.TOOL_ID]: openxmlHtmlDocxConverterTool,
  [openxmlBusinessTemplateTool.TOOL_ID]: openxmlBusinessTemplateTool,
  [wordLayoutGapMeasurerTool.TOOL_ID]: wordLayoutGapMeasurerTool,
};

const ALL_TOOL_IDS = Object.freeze(Object.keys(TOOL_MODULES));

// 在会话私有工作区 .tool-invocations.json 记录工具成功调用凭证（供 mustInvokeTools 硬契约核验）。
function recordToolInvocation(sessionWorkspaceDir, toolId, meta = {}) {
  if (!sessionWorkspaceDir || !toolId) return;
  const filePath = path.join(sessionWorkspaceDir, '.tool-invocations.json');
  fs.mkdirSync(sessionWorkspaceDir, { recursive: true });
  const current = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : {};
  const prev = current[toolId] || { count: 0 };
  current[toolId] = {
    count: (prev.count || 0) + 1,
    last_invoked_at: new Date().toISOString(),
    last_meta: meta,
  };
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, filePath);
}

// 读取会话工作区已记录的工具调用凭证字典。
function readToolInvocations(sessionWorkspaceDir) {
  if (!sessionWorkspaceDir) return {};
  const filePath = path.join(sessionWorkspaceDir, '.tool-invocations.json');
  return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : {};
}

// 按唯一 toolId 获取工具模块（供工具执行器直调或硬校验器调用）。
function get(toolId) {
  const mod = TOOL_MODULES[toolId];
  if (!mod) throw new Error(`未注册的工具层 toolId：${toolId}`);
  return mod;
}

// 按规则声明的 toolIds 数组创建挂载给持久 Agent 会话的工具列表（支持 fixed_tool_list: true 固定挂载）。
function createAgentTools(toolIds = [], sessionContext = {}, piToolContext = {}) {
  const sessionWorkspaceDir = sessionContext.sessionWorkspaceDir || piToolContext.workspaceDir;
  const recordInvocation = (id, meta) => recordToolInvocation(sessionWorkspaceDir, id, meta);
  const sharedContext = {
    ...sessionContext,
    sessionWorkspaceDir,
    recordInvocation,
  };

  const mounted = [];
  const seenToolNames = new Set();

  for (const toolId of toolIds) {
    const mod = get(toolId);
    let created = [];
    if (typeof mod.createAgentTools === 'function') {
      created = mod.createAgentTools(sharedContext, piToolContext) || [];
    } else if (typeof mod.createAgentTool === 'function') {
      const single = mod.createAgentTool({ ...sharedContext, ...piToolContext });
      created = single ? [single] : [];
    }
    for (const tool of created) {
      if (!tool || seenToolNames.has(tool.name)) continue;
      seenToolNames.add(tool.name);
      mounted.push({
        ...tool,
        async execute(...args) {
          const output = await tool.execute(...args);
          if (!output?.isError) {
            recordInvocation(toolId, { tool_name: tool.name });
            if (tool.name !== toolId) recordInvocation(tool.name, { parent_tool_id: toolId });
          }
          return output;
        },
      });
    }
  }

  return mounted;
}

module.exports = {
  ALL_TOOL_IDS,
  TOOL_MODULES,
  get,
  recordToolInvocation,
  readToolInvocations,
  createAgentTools,
};
