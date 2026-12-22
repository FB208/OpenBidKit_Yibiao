// 将多行文本压缩为单行锚点文本。
function singleLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

// 统一换行符为 LF。
function developerReplaceTestNormalizeNewlines(value) {
  return String(value || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// 规范化模型输出的 Markdown 换行标签。
function normalizeGeneratedMarkdown(content) {
  return String(content || '')
    .split(/\r?\n/)
    .map((line) => {
      const normalizedLine = line.replace(/<br\s*\/?\s*>/gi, '<br />');
      if (normalizedLine.trim().startsWith('|')) {
        return normalizedLine;
      }
      return normalizedLine.replace(/\s*<br \/>\s*/g, '  \n');
    })
    .join('\n');
}

// 按行切分文本并记录每行在原文中的起止偏移。
function splitLinesWithRanges(content) {
  const text = String(content || '');
  const lines = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char !== '\r' && char !== '\n') {
      continue;
    }
    const lineEnd = index;
    const newlineEnd = char === '\r' && text[index + 1] === '\n' ? index + 2 : index + 1;
    lines.push({ text: text.slice(start, lineEnd), start, end: lineEnd, newlineEnd });
    start = newlineEnd;
    if (newlineEnd > index + 1) {
      index += 1;
    }
  }
  if (start < text.length || !lines.length) {
    lines.push({ text: text.slice(start), start, end: text.length, newlineEnd: text.length });
  }
  return lines;
}

// 将正文按双空行拆分为段落列表。
function normalizeParagraphs(content) {
  return String(content || '').split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
}

// 归一化开发者局部扩写测试返回的 patch 对象。
function normalizeContentExpansionPatch(value) {
  const source = value?.result && typeof value.result === 'object' ? value.result : value || {};
  const rawPatch = Array.isArray(source.operations) ? source.operations[0] : Array.isArray(source.patches) ? source.patches[0] : source;
  const operation = String(rawPatch.operation || rawPatch.type || '').trim().toLowerCase();
  const anchor = singleLine(rawPatch.anchor || rawPatch.position || rawPatch.after || rawPatch.target || rawPatch.replace_target || 'end') || 'end';
  const targetText = developerReplaceTestNormalizeNewlines(rawPatch.target_text ?? rawPatch.targetText ?? rawPatch.old_text ?? rawPatch.oldText ?? '').trim();
  const content = normalizeGeneratedMarkdown(String(rawPatch.content || rawPatch.paragraph || rawPatch.text || rawPatch.new_content || ''))
    .replace(/```[\s\S]*?```/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .trim();
  return { operation, anchor, target_text: targetText, content };
}

// 校验扩写 patch 必填字段合法性。
function validateContentExpansionPatch(patch) {
  if (!patch || !['insert', 'replace'].includes(patch.operation)) {
    throw new Error(`扩写结果 operation 无效：${patch?.operation || '空'}，只能是 insert 或 replace`);
  }
  if (patch.operation === 'replace' && !String(patch.target_text || '').trim()) {
    throw new Error('扩写 replace 结果缺少 target_text');
  }
  if (!String(patch.content || '').trim()) {
    throw new Error('扩写结果缺少 content');
  }
}

// 构造局部扩写 JSON 修复消息。
function buildContentExpansionRepairMessages({ invalidContent, issues }, currentContent = '') {
  const issueLines = (issues || []).map((item, index) => `${index + 1}. ${item}`).join('\n');
  const currentContentBlock = String(currentContent || '').trim()
    ? [{ role: 'user', content: `当前正文，用于 replace 时逐字复制 target_text：\n${String(currentContent || '').slice(0, 60000)}` }]
    : [];
  return [
    {
      role: 'user',
      content: `你是严格的 JSON 修复器。请把模型输出修复为“正文局部扩写”JSON。

必须满足：
1. 顶层只能包含 operation、anchor、target_text、content。
2. operation 只能是 "insert" 或 "replace"。
3. 严禁使用 delete、rewrite_full、rewrite、append、update 或其他 operation。
4. insert 表示新增段落；anchor 写建议插入在哪个原段落之后，无法确定时写 "end"。
5. replace 表示重写并扩写一个完整 Markdown 原文块；target_text 必须逐字复制完整待替换块，不得摘要、改写或只返回其中一句。
6. content 只能是新增或替换后的正文片段，不要返回完整章节正文。
7. content 不得包含章节标题、Markdown 标题、图片 Markdown、代码块或解释文字。
8. insert 时 target_text 留空；replace 时 anchor 可留空，但 target_text 必须非空。
9. 只返回 JSON，不要输出 Markdown 代码围栏或解释。`,
    },
    { role: 'user', content: `错误列表：\n${issueLines}` },
    ...currentContentBlock,
    { role: 'user', content: `待修复内容：\n\`\`\`json\n${String(invalidContent || '').slice(0, 60000)}\n\`\`\`` },
  ];
}

// 查找目标片段在原文中的全部精确匹配区间。
function findContentExpansionNeedleRanges(content, targetText) {
  const source = developerReplaceTestNormalizeNewlines(content);
  const target = developerReplaceTestNormalizeNewlines(targetText).trim();
  const matches = [];
  if (!target) {
    return matches;
  }

  let index = 0;
  while ((index = source.indexOf(target, index)) >= 0) {
    matches.push({ start: index, end: index + target.length, strategy: 'target_text-exact' });
    index += Math.max(1, target.length);
  }
  return matches;
}

// 在正文中唯一匹配待替换的 target_text（支持精确匹配与去首尾空白逐行匹配）。
function findContentExpansionTargetTextMatch(content, targetText) {
  const source = developerReplaceTestNormalizeNewlines(content).trim();
  const target = developerReplaceTestNormalizeNewlines(targetText).trim();
  if (!target) {
    return { found: false, unique: false, count: 0, strategy: '', match: null, error: 'replace patch 缺少 target_text' };
  }

  const exactMatches = findContentExpansionNeedleRanges(source, target);
  if (exactMatches.length === 1) {
    return { found: true, unique: true, count: 1, strategy: exactMatches[0].strategy, match: exactMatches[0], error: '' };
  }
  if (exactMatches.length > 1) {
    return { found: true, unique: false, count: exactMatches.length, strategy: 'target_text-exact', match: null, error: `replace target_text 精确命中 ${exactMatches.length} 处，拒绝替换` };
  }

  const sourceLines = splitLinesWithRanges(source);
  const targetLines = target.split('\n').map((line) => line.trim());
  const lineMatches = [];
  if (targetLines.length <= sourceLines.length) {
    for (let startIndex = 0; startIndex <= sourceLines.length - targetLines.length; startIndex += 1) {
      const matched = targetLines.every((line, offset) => sourceLines[startIndex + offset].text.trim() === line);
      if (!matched) {
        continue;
      }
      const firstLine = sourceLines[startIndex];
      const lastLine = sourceLines[startIndex + targetLines.length - 1];
      lineMatches.push({ start: firstLine.start, end: lastLine.end, strategy: 'target_text-line-trimmed' });
    }
  }

  if (lineMatches.length === 1) {
    return { found: true, unique: true, count: 1, strategy: lineMatches[0].strategy, match: lineMatches[0], error: '' };
  }
  if (lineMatches.length > 1) {
    return { found: true, unique: false, count: lineMatches.length, strategy: 'target_text-line-trimmed', match: null, error: `replace target_text 逐行匹配命中 ${lineMatches.length} 处，拒绝替换` };
  }

  return { found: false, unique: false, count: 0, strategy: '', match: null, error: 'replace target_text 未在当前章节正文中唯一命中' };
}

// 将局部扩写 patch 应用到原章节文本。
function applyContentExpansionPatch(content, patch) {
  const normalizedContent = developerReplaceTestNormalizeNewlines(String(content || '')).trim();
  const patchContent = normalizeGeneratedMarkdown(patch.content).trim();
  if (!normalizedContent) {
    if (patch.operation === 'replace') {
      throw new Error('当前章节正文为空，replace target_text 无法执行替换');
    }
    return patchContent;
  }

  if (patch.operation === 'replace') {
    const targetMatch = findContentExpansionTargetTextMatch(normalizedContent, patch.target_text);
    if (!targetMatch.unique || !targetMatch.match) {
      throw new Error(targetMatch.error || 'replace target_text 未命中');
    }
    return `${normalizedContent.slice(0, targetMatch.match.start)}${patchContent}${normalizedContent.slice(targetMatch.match.end)}`;
  }

  const paragraphs = normalizeParagraphs(normalizedContent);
  const anchor = String(patch.anchor || '').trim();
  const anchorKey = anchor.replace(/\s+/g, ' ').trim();
  const anchorIndex = anchorKey && !/^end$/i.test(anchorKey)
    ? paragraphs.findIndex((paragraph) => paragraph.replace(/\s+/g, ' ').includes(anchorKey) || anchorKey.includes(paragraph.replace(/\s+/g, ' ')))
    : -1;

  if (/^start$/i.test(anchorKey)) {
    return [patchContent, ...paragraphs].join('\n\n');
  }

  if (anchorIndex >= 0) {
    const next = [...paragraphs];
    next.splice(anchorIndex + 1, 0, patchContent);
    return next.join('\n\n');
  }

  return `${normalizedContent}\n\n${patchContent}`;
}

// 统计目标片段在文本中的出现次数。
function developerReplaceTestCountOccurrences(content, needle) {
  const source = String(content || '');
  const target = String(needle || '');
  if (!target) return 0;

  let count = 0;
  let index = 0;
  while ((index = source.indexOf(target, index)) >= 0) {
    count += 1;
    index += Math.max(1, target.length);
  }
  return count;
}

function developerReplaceTestNormalizeFormalReplacePatch(value) {
  return normalizeContentExpansionPatch(value);
}

function developerReplaceTestValidateFormalReplacePatch(patch) {
  validateContentExpansionPatch(patch);
  if (patch.operation !== 'replace') {
    throw new Error(`正式替换逻辑测试要求 operation 必须为 replace，当前为 ${patch.operation || '空'}`);
  }
}

function developerReplaceTestBuildMessages(payload) {
  const sectionId = String(payload?.sectionId || '').trim() || 'unknown';
  const sectionTitle = String(payload?.sectionTitle || '').trim() || '未命名章节';
  const sectionDescription = String(payload?.sectionDescription || '').trim() || '未提供';
  const currentContent = String(payload?.content || '').trim();
  const selectedText = String(payload?.selectedText || '').trim();

  return [
    {
      role: 'user',
      content: `你是投标技术方案正文扩写替换测试助手。此请求只用于开发者模式局部测试当前正式正文扩写 replace patch 逻辑，不会直接写入真实方案。

要求：
1. 只返回 JSON，不要输出解释、总结或 Markdown 代码围栏。
2. operation 必须是 "replace"，不得返回 insert、append、rewrite_full 或其他操作。
3. target_text 必须逐字复制当前章节完整正文中的完整 Markdown 原文块。
4. target_text 必须覆盖“本次开发者测试指定要替换的目标块”。
5. 如果目标块是 Markdown 列表、表格、引用、加粗引导块或连续多行结构，target_text 必须包含完整结构，不得只返回第一项、表头、关键句或摘要。
6. target_text 不得改写标点、空格、换行、列表符号、表格分隔线或 Markdown 标记。
7. content 写对整个 target_text 替换并扩写后的正文片段，不要包含章节标题，不要输出完整章节正文。
8. 禁止输出图片 Markdown、代码块或其他图表代码。

返回格式：
{
  "operation": "replace",
  "target_text": "逐字复制的完整待替换 Markdown 原文块",
  "content": "替换并扩写后的正文片段"
}`,
    },
    { role: 'user', content: `当前章节：${sectionId} ${sectionTitle}\n章节描述：${sectionDescription}` },
    { role: 'user', content: `当前章节完整正文：\n${currentContent}` },
    { role: 'user', content: `本次开发者测试指定要替换的目标块：\n${selectedText}\n\n请只针对这个完整目标块生成正式 replace JSON。` },
  ];
}

function developerReplaceTestDiagnoseApplication(originalContent, patch, nextContent, applyError) {
  const normalizedOriginal = developerReplaceTestNormalizeNewlines(originalContent).trim();
  const normalizedNext = developerReplaceTestNormalizeNewlines(nextContent).trim();
  const matchResult = findContentExpansionTargetTextMatch(normalizedOriginal, patch.target_text);
  const match = matchResult.match || null;
  const matchedText = match ? normalizedOriginal.slice(match.start, match.end) : '';
  const contentOccurrencesBefore = developerReplaceTestCountOccurrences(normalizedOriginal, patch.content);
  const contentOccurrencesAfter = developerReplaceTestCountOccurrences(normalizedNext, patch.content);

  return {
    status: applyError ? 'blocked' : 'replace-success',
    targetTextMatched: Boolean(matchResult.unique && match),
    targetTextKey: String(patch.target_text || '').trim().replace(/\s+/g, ' ').trim(),
    matchStrategy: matchResult.strategy || '',
    matchStart: match ? match.start : -1,
    matchEnd: match ? match.end : -1,
    matchedText,
    candidateCount: matchResult.count || 0,
    contentOccurrencesBefore,
    contentOccurrencesAfter,
    charsBefore: normalizedOriginal.length,
    charsAfter: normalizedNext.length,
    deltaChars: normalizedNext.length - normalizedOriginal.length,
    error: applyError || matchResult.error || '',
  };
}

// 创建开发者模式局部扩写替换测试服务（独立内聚，不依赖正式正文编排入口）。
function createDeveloperExpansionReplaceTestService({ aiService }) {
  async function run(payload) {
    const originalContent = String(payload?.content || '').trim();
    const selectedText = String(payload?.selectedText || '').trim();
    if (!originalContent || !selectedText) {
      throw new Error('正式替换逻辑测试需要传入当前章节正文和待替换目标块');
    }

    const rawPatch = await aiService.collectJsonResponse({
      messages: developerReplaceTestBuildMessages(payload),
      logTitle: `开发者正式扩写替换测试-${payload?.sectionId || 'unknown'}-${payload?.sectionTitle || '未命名章节'}`,
      progressLabel: '开发者正式扩写替换测试',
      failureMessage: '模型返回的正式扩写替换测试 JSON 无效',
      normalizer: developerReplaceTestNormalizeFormalReplacePatch,
      validator: developerReplaceTestValidateFormalReplacePatch,
      repairMessagesBuilder: (contextForRepair) => buildContentExpansionRepairMessages(contextForRepair, originalContent),
      max_retries: 1,
    });

    let nextContent = '';
    let applyError = '';
    try {
      nextContent = applyContentExpansionPatch(originalContent, rawPatch);
    } catch (error) {
      applyError = error?.message || String(error);
    }

    const diagnostics = developerReplaceTestDiagnoseApplication(originalContent, rawPatch, nextContent, applyError);
    return {
      success: !applyError,
      status: diagnostics.status,
      sectionId: String(payload?.sectionId || ''),
      sectionTitle: String(payload?.sectionTitle || ''),
      rawPatch,
      appliedPatch: rawPatch,
      diagnostics,
      applyError: applyError || undefined,
      originalContent,
      selectedText,
      nextContent,
    };
  }

  return { run };
}

module.exports = {
  createDeveloperExpansionReplaceTestService,
};
