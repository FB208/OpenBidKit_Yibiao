const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');

const TOOL_ID = 'json-schema-validator';
const ajvInstance = new Ajv({ allErrors: true, strict: false });

// 原子写入文本文件（目标内容未变化时不重写，避免无故刷新 mtime）。
function syncTextFileIfNeeded(filePath, text) {
  if (!filePath) return;
  if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === text) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, text, 'utf8');
  fs.renameSync(tempPath, filePath);
}

// 定位目标 JSON 文件：会话目录与共享正式目录同时存在时统一取修改时间更新（mtimeMs 更大，相同时优先当前会话目录）的物理文件。
function resolveTargetJsonFile(targetFile, { contentBodyDir, sessionWorkspaceDir }) {
  const cleanRel = String(targetFile || '').trim().replace(/^content-body[\\/]/, '');
  if (path.isAbsolute(cleanRel)) return cleanRel;
  const candidates = [
    sessionWorkspaceDir ? path.join(sessionWorkspaceDir, cleanRel) : '',
    contentBodyDir ? path.join(contentBodyDir, cleanRel) : '',
  ].filter((p, idx, arr) => Boolean(p) && arr.indexOf(p) === idx);
  const existing = candidates.filter(p => fs.existsSync(p));
  if (!existing.length) return candidates[0] || '';
  if (existing.length === 1) return existing[0];
  return existing.reduce((best, curr) => (
    fs.statSync(curr).mtimeMs > fs.statSync(best).mtimeMs ? curr : best
  ));
}

// 对单个目标 JSON 文件执行标准 JSON Schema 校验，返回统一 blocking 问题数组与内容哈希。
function validateJsonFileAgainstSchema({ targetFile, schema, contentBodyDir, sessionWorkspaceDir }) {
  const cleanRel = String(targetFile || '').trim().replace(/^content-body[\\/]/, '');
  const resolvedPath = resolveTargetJsonFile(cleanRel, { contentBodyDir, sessionWorkspaceDir });
  if (!resolvedPath || !fs.existsSync(resolvedPath)) {
    return {
      valid: false,
      value: null,
      sha256: '',
      issues: [{
        severity: 'blocking',
        file: targetFile,
        path: '/',
        message: `目标 JSON 文件不存在：${targetFile}`,
      }],
    };
  }
  const raw = fs.readFileSync(resolvedPath, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    return {
      valid: false,
      value: null,
      sha256: '',
      issues: [{
        severity: 'blocking',
        file: targetFile,
        path: '/',
        message: `目标 JSON 文件内容为空：${targetFile}`,
      }],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      valid: false,
      value: null,
      sha256: '',
      issues: [{
        severity: 'blocking',
        file: targetFile,
        path: '/',
        message: `${targetFile} 不是合法 JSON：${error.message}`,
      }],
    };
  }
  const validate = ajvInstance.compile(schema);
  if (!validate(parsed)) {
    return {
      valid: false,
      value: null,
      sha256: '',
      issues: (validate.errors || []).map(err => ({
        severity: 'blocking',
        file: targetFile,
        path: err.instancePath || '/',
        message: `${targetFile} 字段校验未通过（${err.instancePath || '/'}）：${err.message}`,
      })),
    };
  }
  // 校验通过的 专项数据/*.json 自动对齐共享目录与会话目录，确保下游材料挂载与单节续跑读取同一份最新文件。
  if (!path.isAbsolute(cleanRel) && /^专项数据[\\/]/.test(cleanRel)) {
    const syncedText = `${raw}\n`;
    if (contentBodyDir) syncTextFileIfNeeded(path.join(contentBodyDir, cleanRel), syncedText);
    if (sessionWorkspaceDir && sessionWorkspaceDir !== contentBodyDir) {
      syncTextFileIfNeeded(path.join(sessionWorkspaceDir, cleanRel), syncedText);
    }
  }
  const sha256 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
  return { valid: true, value: parsed, sha256, issues: [] };
}

// 批量校验规则层下发的 hardRules.jsonSchemas 字典。
function validateJsonSchemasMap(jsonSchemas = {}, { contentBodyDir, sessionWorkspaceDir }) {
  const issues = [];
  const parsedByKey = {};
  const sha256ByKey = {};
  for (const [key, rule] of Object.entries(jsonSchemas || {})) {
    const res = validateJsonFileAgainstSchema({
      targetFile: rule.targetFile,
      schema: rule.schema,
      contentBodyDir,
      sessionWorkspaceDir,
    });
    if (!res.valid) {
      issues.push(...res.issues);
    } else {
      parsedByKey[key] = res.value;
      sha256ByKey[key] = res.sha256;
    }
  }
  return { valid: issues.length === 0, parsedByKey, sha256ByKey, issues };
}

// 创建挂载给持久会话的 JSON Schema 自查工具定义。
function createAgentTool({ Type, contentBodyDir, sessionWorkspaceDir, getRegisteredSchemas, recordInvocation }) {
  return {
    name: TOOL_ID,
    label: 'JSON Schema 结构校验',
    description: '对照当前阶段的标准 JSON Schema 校验指定 JSON 文件结构，输出精确到字段路径的校验结果。',
    parameters: Type.Object({
      file_path: Type.String({ minLength: 1, description: '待校验 JSON 文件的相对路径（如 专项数据/engineering-appendix.json）' }),
    }, { additionalProperties: false }),
    async execute(_callId, params) {
      const targetFile = String(params.file_path || '').trim().replace(/^content-body[\\/]/, '');
      const registered = typeof getRegisteredSchemas === 'function' ? (getRegisteredSchemas() || {}) : {};
      const matchedSchema = registered[targetFile]
        || Object.values(registered).find(entry => entry?.targetFile === targetFile)?.schema
        || null;
      if (!matchedSchema) {
        const resolved = resolveTargetJsonFile(targetFile, { contentBodyDir, sessionWorkspaceDir });
        if (!resolved || !fs.existsSync(resolved)) {
          const payload = { valid: false, issues: [{ path: '/', message: `文件不存在：${targetFile}` }] };
          return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
        }
        try {
          JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
          recordInvocation?.(TOOL_ID, { file_path: targetFile });
          const payload = { valid: true, note: 'JSON 语法合法（该路径未绑定专属 Schema）', issues: [] };
          return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
        } catch (err) {
          const payload = { valid: false, issues: [{ path: '/', message: `JSON 语法错误：${err.message}` }] };
          return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
        }
      }
      const res = validateJsonFileAgainstSchema({
        targetFile,
        schema: matchedSchema,
        contentBodyDir,
        sessionWorkspaceDir,
      });
      recordInvocation?.(TOOL_ID, { file_path: targetFile, valid: res.valid });
      const payload = { valid: res.valid, issues: res.issues };
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
    },
  };
}

module.exports = {
  TOOL_ID,
  resolveTargetJsonFile,
  syncTextFileIfNeeded,
  validateJsonFileAgainstSchema,
  validateJsonSchemasMap,
  createAgentTool,
};
