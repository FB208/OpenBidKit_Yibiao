const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');
const { countReadableWords } = require('../../utils/wordCount.cjs');
const { numberMarkdownLines } = require('../../utils/markdownLineView.cjs');

const TOOL_ID = 'original-range-restorer';
const ORIGINAL_PLAN_HEADING_INSTRUCTION = 'node_id 只用于关联结果，不是章节编号；方案中的编号应该遵循新目录提供的显示编号 number 和目录结构，根据标题在新目录中的作用决定保留或删除。与目标小节外层标题重复的标题不再保留；仍用于组织内部内容的标题保留原意，并按新目录层级和显示编号重新编号，保持顺序连续。当前小节的外层标题由程序生成，不要重复输出。年份、型号及“3D”等属于标题含义的文字必须保留，不得当作编号删除。保留的内部标题用单行加粗文字表示。';
const NUMBERED_VIEW_PART_MAX_BYTES = 40 * 1024;
const NUMBERED_VIEW_PART_PREFIX = 'original-plan-numbered-part-';

// 提取导入图片引用，保留出现顺序和次数，兼容正文及 HTML 表格内图片。
function originalImageReferences(content) {
  const references = [];
  const pattern = /!\[[^\]]*\]\(<?(yibiao-asset:\/\/imported-images\/[^\s<>)]*)>?(?:\s+"[^"]*")?\)|<img\b[^>]*\bsrc=["'](yibiao-asset:\/\/imported-images\/[^"']+)["'][^>]*>/gi;
  for (const match of String(content || '').matchAll(pattern)) references.push(match[1] || match[2]);
  return references;
}

// 核对已有原图原序保留且不引入其他小节原图。
function validateOriginalImages(expected, content, sourceImages = expected) {
  const known = new Set([...sourceImages, ...expected]);
  const actual = originalImageReferences(content).filter(url => known.has(url));
  if (actual.length !== expected.length || actual.some((url, index) => url !== expected[index])) {
    throw new Error('原方案图片遗漏、重复或顺序/归属改变，请原样保留本小节全部原图引用');
  }
}

// 按行区间与标题调整指令从原方案逐字重建小节底稿。
function restoredAssignmentContent(source, assignment) {
  if (!Array.isArray(assignment.heading_edits)) throw new Error('还原项必须提供 heading_edits 数组，无标题时填 []');
  const headings = new Map();
  for (const edit of assignment.heading_edits) {
    const { line, content } = edit || {};
    if (!Number.isInteger(line) || headings.has(line)
      || !assignment.source_ranges.some(range => line >= range.start_line && line <= range.end_line)
      || source.tables.some(table => line >= table.start_line && line <= table.end_line)) {
      throw new Error(`标题行无效、重复或位于表格中：${line}`);
    }
    if (!source.lines[line - 1].trim() || /[<>]|!\[/.test(source.lines[line - 1])
      || typeof content !== 'string' || /[<>\n\r]|!\[/.test(content)) {
      throw new Error('标题调整只能处理独立文字标题，内容须为单行文字或空字符串');
    }
    headings.set(line, content);
  }
  const bodyLines = assignment.source_ranges.flatMap(range => source.lines.slice(range.start_line - 1, range.end_line)
    .filter((line, index) => !headings.has(range.start_line + index) && line.trim()));
  if (!bodyLines.length) throw new Error('仅有标题、没有正文或图片的范围应列入 unassigned');
  return assignment.source_ranges.map(range => source.lines.slice(range.start_line - 1, range.end_line)
    .flatMap((line, index) => {
      const lineNumber = range.start_line + index;
      if (!headings.has(lineNumber)) return [line];
      const heading = headings.get(lineNumber);
      return heading === '' ? [] : [heading];
    }).join('\n')).join('\n\n').trim();
}

// 为完整原方案建立行索引、表格区间与导入图片清单。
function createOriginalSource(markdown) {
  const content = String(markdown || '').replace(/\r\n?/g, '\n');
  const lines = content.split('\n');
  const tables = [];
  let depth = 0;
  let tableStart = 0;
  for (let index = 0; index < lines.length; index += 1) {
    for (const match of lines[index].matchAll(/<\/?table\b[^>]*>/gi)) {
      if (/^<\//.test(match[0])) {
        if (depth > 0 && --depth === 0) tables.push({ start_line: tableStart, end_line: index + 1 });
      } else if (depth++ === 0) tableStart = index + 1;
    }
    if (index > 0 && lines[index - 1].includes('|') && lines[index].includes('|')
      && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[index])) {
      let end = index;
      while (end + 1 < lines.length && lines[end + 1].trim() && lines[end + 1].includes('|')) end += 1;
      tables.push({ start_line: index, end_line: end + 1 });
    }
  }
  if (depth) tables.push({ start_line: tableStart, end_line: lines.length });
  return { content, lines, tables, images: originalImageReferences(content) };
}

// 按行区间读取原文切片。
function readOriginalRange(source, range) {
  return source.lines.slice(range.start_line - 1, range.end_line).join('\n');
}

// 将完整行号视图切成约 40KB 的固定分片。
function splitNumberedView(numberedView) {
  const parts = [];
  let lines = [];
  let bytes = 0;
  const flush = () => {
    if (!lines.length) return;
    const firstLine = Number(/^L(\d+)/u.exec(lines[0])?.[1] || 0);
    const lastLine = Number(/^L(\d+)/u.exec(lines[lines.length - 1])?.[1] || 0);
    parts.push({
      path: `${NUMBERED_VIEW_PART_PREFIX}${String(parts.length + 1).padStart(3, '0')}.md`,
      content: lines.join('\n'),
      start_line: firstLine,
      end_line: lastLine,
    });
    lines = [];
    bytes = 0;
  };
  for (const line of String(numberedView || '').split('\n')) {
    const lineBytes = Buffer.byteLength(line, 'utf8');
    const separatorBytes = lines.length ? 1 : 0;
    if (lines.length && bytes + separatorBytes + lineBytes > NUMBERED_VIEW_PART_MAX_BYTES) flush();
    lines.push(line);
    bytes += (lines.length > 1 ? 1 : 0) + lineBytes;
  }
  flush();
  return parts;
}

// 格式化 6 位行号标签。
function lineLabel(line) {
  return `L${String(line).padStart(6, '0')}`;
}

// 提取候选标题导航线索。
function headingCandidates(source) {
  const inTable = line => source.tables.some(table => line >= table.start_line && line <= table.end_line);
  const numberedHeading = /^(?:第[一二三四五六七八九十百千万0-9]+[章节篇部分][、.．：:\s]*|[一二三四五六七八九十百千万]+[、.．]\s*|[（(][一二三四五六七八九十百千万0-9]+[）)]\s*|\d+(?:[.．]\d+){0,5}[、.．）)\s]+)\S/u;
  return source.lines.flatMap((line, index) => {
    const trimmed = line.trim();
    const lineNumber = index + 1;
    if (!trimmed || trimmed.length > 160 || inTable(lineNumber) || originalImageReferences(line).length) return [];
    const explicitHeading = /^#{1,6}\s+\S/u.test(trimmed) || /^\*\*[^*].*\*\*$/u.test(trimmed);
    const shortNumberedHeading = trimmed.length <= 60
      && numberedHeading.test(trimmed)
      && !/[，；。!?！？]/u.test(trimmed.replace(/[：:]$/u, ''));
    if (!explicitHeading && !shortNumberedHeading) return [];
    return [{ line: lineNumber, content: trimmed }];
  });
}

// 构建原方案结构导航索引 Markdown。
function buildOriginalPlanIndex(source, numberedParts) {
  const tableLines = source.tables.map((table) => {
    const kind = /<table\b/iu.test(source.lines[table.start_line - 1] || '') ? 'HTML 表格' : 'Markdown 表格';
    return `- ${lineLabel(table.start_line)}-${lineLabel(table.end_line)}：${kind}`;
  });
  const imageLines = source.lines.flatMap((line, index) => {
    const count = originalImageReferences(line).length;
    return count ? [`- ${lineLabel(index + 1)}：${count} 个图片引用`] : [];
  });
  const candidateLines = headingCandidates(source)
    .map(candidate => `- ${lineLabel(candidate.line)} | ${candidate.content}`);
  return `# 原方案导航索引\n\n本索引仅用于快速定位，候选标题可能包含编号列表。语义归类、标题处理和来源范围仍以完整行号视图及原文为准。\n同一真实行的多个展示分片可能跨相邻文件，因此分片行号范围允许重叠。\n\n## 基本信息\n\n- 原文真实行数：${source.lines.length}\n- 行号视图分片数：${numberedParts.length}\n\n## 行号视图分片\n\n${numberedParts.map(part => `- ${part.path}：${lineLabel(part.start_line)}-${lineLabel(part.end_line)}`).join('\n') || '- 无'}\n\n## 表格范围\n\n${tableLines.join('\n') || '- 无'}\n\n## 图片位置\n\n${imageLines.join('\n') || '- 无'}\n\n## 候选标题行\n\n${candidateLines.join('\n') || '- 无'}`;
}

// 构建原方案还原工作区全套输入文件列表。
function buildOriginalRestorationFiles({ source, targetsText, contextText, coveredRanges = [] }) {
  const numberedView = numberMarkdownLines(source.content);
  const numberedParts = splitNumberedView(numberedView);
  return {
    numberedPartPaths: numberedParts.map(p => p.path),
    files: [
      { path: 'original-plan-index.md', content: buildOriginalPlanIndex(source, numberedParts) },
      ...numberedParts.map(({ path: p, content }) => ({ path: p, content })),
      { path: 'original-plan-numbered.md', content: numberedView },
      { path: 'original-plan.md', content: source.content },
      { path: 'restore-targets.md', content: targetsText },
      { path: 'context.md', content: contextText },
      { path: 'covered-ranges.json', content: JSON.stringify(coveredRanges) },
    ],
  };
}

const ORIGINAL_RESTORATION_JSON_SCHEMA = {
  type: 'object',
  required: ['assignments', 'unassigned'],
  additionalProperties: false,
  $defs: {
    range: {
      type: 'object',
      required: ['start_line', 'end_line'],
      additionalProperties: false,
      properties: {
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
      },
    },
  },
  properties: {
    assignments: {
      type: 'array',
      items: {
        type: 'object',
        required: ['node_id', 'source_ranges', 'heading_edits'],
        additionalProperties: false,
        properties: {
          node_id: { type: 'string', minLength: 1 },
          source_ranges: { type: 'array', minItems: 1, items: { $ref: '#/$defs/range' } },
          heading_edits: {
            type: 'array',
            items: {
              type: 'object',
              required: ['line', 'content'],
              additionalProperties: false,
              properties: {
                line: { type: 'integer', minimum: 1 },
                content: { type: 'string' },
              },
            },
          },
        },
      },
    },
    unassigned: {
      type: 'array',
      items: {
        type: 'object',
        required: ['start_line', 'end_line', 'reason'],
        additionalProperties: false,
        properties: {
          start_line: { type: 'integer', minimum: 1 },
          end_line: { type: 'integer', minimum: 1 },
          reason: { type: 'string', minLength: 1 },
        },
      },
    },
  },
};

const restorationAjv = new Ajv({ allErrors: true, strict: true });
const validateRestorationSchema = restorationAjv.compile(ORIGINAL_RESTORATION_JSON_SCHEMA);

// 校验 original-restore-result.json 满足 Schema 结构。
function assertOriginalRestorationSchema(value) {
  if (validateRestorationSchema(value)) return value;
  const error = new Error(`original-restore-result.json 格式错误：${restorationAjv.errorsText(validateRestorationSchema.errors, { dataVar: 'original-restore-result.json' })}`);
  error.issues = validateRestorationSchema.errors.map(item => `${item.instancePath || '/'} ${item.message}`);
  throw error;
}

// 验证行区间、表格不切断、原图不遗漏及全文非空行 100% 交代去向，并逐字重建各节底稿。
function validateOriginalRestoration(value, { source, allowedNodeIds, coveredRanges = [] }) {
  if (!Array.isArray(value?.assignments) || !Array.isArray(value?.unassigned)) {
    throw new Error('原方案还原结果必须包含 assignments 和 unassigned 数组');
  }
  const restoredLines = new Set();
  const unassignedLines = new Set();
  const nodeIds = new Set();
  const assignments = [];

  function claim(range, unassigned = false) {
    const { start_line: start, end_line: end } = range || {};
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > source.lines.length) {
      throw new Error(`原文行范围无效：${JSON.stringify(range)}`);
    }
    for (let index = start - 1; index < end; index += 1) {
      if (unassigned && (restoredLines.has(index) || unassignedLines.has(index))) {
        throw new Error(`原文第 ${index + 1} 行已覆盖或重复列入未还原范围`);
      }
      (unassigned ? unassignedLines : restoredLines).add(index);
    }
    for (const table of source.tables) {
      if (start <= table.end_line && end >= table.start_line && (start > table.start_line || end < table.end_line)) {
        throw new Error(`第 ${table.start_line}-${table.end_line} 行表格被切断，请完整分配`);
      }
    }
  }

  for (const range of coveredRanges) claim(range);
  for (const assignment of value.assignments) {
    if (!allowedNodeIds.has(assignment.node_id) || nodeIds.has(assignment.node_id)) {
      throw new Error(`还原小节 ID 无效或重复：${assignment.node_id}`);
    }
    nodeIds.add(assignment.node_id);
    if (!Array.isArray(assignment.source_ranges) || !assignment.source_ranges.length) {
      throw new Error(`小节 ${assignment.node_id} 缺少 source_ranges`);
    }
    let lastEnd = 0;
    for (const range of assignment.source_ranges) {
      claim(range);
      if (range.start_line <= lastEnd) throw new Error(`小节 ${assignment.node_id} 的原文范围须按原文顺序排列`);
      lastEnd = range.end_line;
    }
    assignments.push({ ...assignment, content: restoredAssignmentContent(source, assignment) });
  }
  for (const range of value.unassigned) {
    if (typeof range.reason !== 'string' || !range.reason.trim()) throw new Error('未还原原文必须说明原因');
    claim(range, true);
    if (originalImageReferences(readOriginalRange(source, range)).length) {
      throw new Error('原方案图片不得遗漏，请将图片还原到对应小节');
    }
  }
  const missing = source.lines.findIndex((line, index) => line.trim() && !restoredLines.has(index) && !unassignedLines.has(index));
  if (missing >= 0) throw new Error(`原文第 ${missing + 1} 行未交代去向，请还原或填写未还原原因`);
  return { ...value, assignments };
}

// 计算原方案还原字数、图片数与还原率统计。
function calculateOriginalRestoration(source, ranges, sourceHash) {
  const selected = new Set();
  for (const range of ranges) {
    for (let line = range.start_line; line <= range.end_line; line += 1) selected.add(line);
  }
  const totalWords = countReadableWords(source.content);
  const selectedText = source.lines.map((line, index) => (selected.has(index + 1) ? line : '')).join('\n');
  const restoredWords = countReadableWords(selectedText);
  const restoredImages = originalImageReferences(selectedText).length;
  return {
    source_hash: sourceHash,
    total_words: totalWords,
    restored_words: restoredWords,
    rate: totalWords > 0 ? (restoredWords / totalWords) * 100 : null,
    total_images: source.images.length,
    restored_images: restoredImages,
  };
}

// 将校验通过的按节还原底稿持久化写入 content-body/已还原底稿/ 并返回还原统计。
function persistRestoredDraftsToContentBody({ contentBodyDir, source, sourceHash, validated, existingDrafts = {} }) {
  const draftsDir = path.join(contentBodyDir, '已还原底稿');
  fs.mkdirSync(draftsDir, { recursive: true });
  const drafts = { ...existingDrafts };
  for (const item of validated.assignments) {
    const relFile = `已还原底稿/${encodeURIComponent(item.node_id)}.md`;
    const fullPath = path.join(contentBodyDir, relFile);
    const tempPath = `${fullPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tempPath, item.content, 'utf8');
    fs.renameSync(tempPath, fullPath);
    const images = [...new Set(originalImageReferences(item.content))].map(source_ref => ({
      source_ref,
      asset_ref: `原图/${crypto.createHash('sha256').update(source_ref).digest('hex')}${path.posix.extname(decodeURIComponent(new URL(source_ref).pathname))}`,
    }));
    drafts[item.node_id] = {
      node_id: item.node_id,
      file: relFile,
      content: item.content,
      words: countReadableWords(item.content),
      source_ranges: item.source_ranges,
      images,
    };
  }
  const allRanges = Object.values(drafts).flatMap(entry => entry.source_ranges || []);
  const stats = calculateOriginalRestoration(source, allRanges, sourceHash);
  const indexPath = path.join(draftsDir, 'index.json');
  const tempIdx = `${indexPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempIdx, `${JSON.stringify({ source_hash: sourceHash, stats, drafts }, null, 2)}\n`, 'utf8');
  fs.renameSync(tempIdx, indexPath);
  return { drafts, stats };
}

// 从材料供给层构造原方案还原校验上下文。
function buildRestorationContext({ catalog, targetNodeIds = [] }) {
  const orig = catalog.read('uploads.original_plan');
  return {
    source: orig.source,
    sourceHash: orig.sourceHash,
    allowedNodeIds: new Set(targetNodeIds),
    coveredRanges: [],
  };
}

// 执行原方案还原通过后的正式底稿落盘与还原率统计回调。
async function executeDirect({
  options = {},
  catalog,
  contentBodyDir,
  validatedValue,
  onOriginalRestored = () => {},
}) {
  if (options.action !== 'commit-restoration') {
    throw new Error(`original-range-restorer 不支持的直调动作：${options.action}`);
  }
  if (!validatedValue?.assignments) return {};
  const orig = catalog.read('uploads.original_plan');
  const existing = catalog.read('runtime.restored_drafts').drafts || {};
  const { stats } = persistRestoredDraftsToContentBody({
    contentBodyDir,
    source: orig.source,
    sourceHash: orig.sourceHash,
    validated: validatedValue,
    existingDrafts: existing,
  });
  onOriginalRestored({
    sourceHash: orig.sourceHash,
    assignments: validatedValue.assignments,
    unassigned: validatedValue.unassigned || [],
    stats,
  });
  return { stats };
}

// 创建挂载给原方案还原 Agent 会话的即时自查与底稿重建工具。
function createAgentTool({ Type, sessionWorkspaceDir, getRestorationContext, catalog, targetNodeIds, recordInvocation }) {
  return {
    name: TOOL_ID,
    label: '校验并预览原方案行范围还原结果',
    executionMode: 'sequential',
    description: '对当前工作区的 original-restore-result.json 执行与提交验收完全一致的 JSON Schema、行覆盖率、表格完整性与原图零遗漏校验，返回阻塞错误或重建统计摘要。',
    parameters: Type.Object({
      file_path: Type.Optional(Type.String({ description: '默认 original-restore-result.json' })),
    }, { additionalProperties: false }),
    async execute(_callId, params) {
      const rel = String(params?.file_path || 'original-restore-result.json').trim();
      const targetPath = path.join(sessionWorkspaceDir, rel);
      if (!fs.existsSync(targetPath)) {
        const report = { valid: false, issues: [`${rel} 尚未写入`] };
        return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }], details: report };
      }
      const ctx = typeof getRestorationContext === 'function'
        ? getRestorationContext()
        : buildRestorationContext({ catalog, targetNodeIds });
      try {
        const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8').replace(/^\uFEFF/, ''));
        assertOriginalRestorationSchema(parsed);
        const validated = validateOriginalRestoration(parsed, ctx);
        const ranges = [...(ctx.coveredRanges || []), ...validated.assignments.flatMap(a => a.source_ranges)];
        const stats = calculateOriginalRestoration(ctx.source, ranges, ctx.sourceHash);
        recordInvocation?.(TOOL_ID, { assigned_nodes: validated.assignments.length });
        const payload = { valid: true, assigned_nodes: validated.assignments.length, stats };
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
      } catch (error) {
        const payload = { valid: false, issues: error.issues || [error.message] };
        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], details: payload };
      }
    },
  };
}

module.exports = {
  TOOL_ID,
  ORIGINAL_PLAN_HEADING_INSTRUCTION,
  ORIGINAL_RESTORATION_JSON_SCHEMA,
  originalImageReferences,
  validateOriginalImages,
  restoredAssignmentContent,
  createOriginalSource,
  readOriginalRange,
  splitNumberedView,
  buildOriginalRestorationFiles,
  assertOriginalRestorationSchema,
  validateOriginalRestoration,
  calculateOriginalRestoration,
  persistRestoredDraftsToContentBody,
  buildRestorationContext,
  executeDirect,
  createAgentTool,
};
