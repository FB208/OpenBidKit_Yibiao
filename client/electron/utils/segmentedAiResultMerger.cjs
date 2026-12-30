function formatSegmentResults(segmentResults) {
  const items = Array.isArray(segmentResults) ? segmentResults : [];
  return items
    .map((item, index) => {
      const segmentIndex = item?.segmentIndex || index + 1;
      const totalSegments = item?.totalSegments || items.length;
      return `## 第 ${segmentIndex}/${totalSegments} 段解析结果\n${String(item?.content || '').trim()}`;
    })
    .join('\n\n');
}

function buildMergeMessages({ segmentResults, taskPrompt, output, systemPrompt, sectionHint, taskLabel, schemaHint }) {
  const messages = [];
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  if (sectionHint) {
    messages.push({ role: 'system', content: sectionHint });
  }

  const outputRequirement = output === 'json'
    ? '最终只返回一个 JSON 对象，严格保持目标 JSON 格式中的全部键名与结构不变（禁止修改、遗漏或新增 key），不要输出 Markdown、代码块、解释或额外文字。'
    : '最终只返回整理后的 Markdown 内容，不要输出解释、过程或额外提示语。';
  const schemaSection = output === 'json' && schemaHint
    ? `\n目标 JSON 格式：\n${schemaHint}\n`
    : '';

  messages.push({
    role: 'user',
    content: `以下内容来自同一份招标文件按段分别解析后的结果。每段结果只代表该片段内的信息，不代表整份文件的完整结论。

当前合并任务：${taskLabel || '招标文件解析结果合并'}

合并要求：
1. 如果某段写“没有提及”“原文未提及”“本段未提及”或整段只有“未提取到”，只表示该片段没有相关信息；如果其他片段提供了有效信息，应以有效信息为准。
2. 删除重复、空泛、冲突的片段性表述，保留更完整、更具体的信息。
3. 保留所有有价值、可用于最终结果的信息，不要遗漏分段结果中的明确内容。
4. 不要新增分段结果中没有的信息，不要自行编造。
5. 如果所有分段都没有有效信息，遵守原始任务中的整体无结果规则。
6. 最终输出必须符合原始任务要求。
7. ${outputRequirement}
${schemaSection}
原始任务要求：
${taskPrompt}

分段解析结果：
${formatSegmentResults(segmentResults)}`,
  });

  return messages;
}

// 合并分段 AI 结果：JSON 输出强制走 collectJsonResponse 执行解析、结构校验与自动修复。
async function mergeSegmentedAiResults({
  aiService,
  segmentResults,
  taskPrompt,
  output,
  systemPrompt,
  sectionHint,
  taskLabel,
  logTitle,
  schemaHint,
  jsonValidator,
}) {
  const messages = buildMergeMessages({ segmentResults, taskPrompt, output, systemPrompt, sectionHint, taskLabel, schemaHint });
  const resolvedLogTitle = logTitle || `分段结果合并-${taskLabel || 'AI任务'}`;
  if (output === 'json') {
    const validated = await aiService.collectJsonResponse({
      messages,
      response_format: { type: 'json_object' },
      logTitle: resolvedLogTitle,
      progressLabel: `${taskLabel || '分段结果'}合并`,
      failureMessage: `“${taskLabel || '分段结果'}”合并返回的 JSON 格式无效`,
      schemaHint,
      validator: jsonValidator,
    });
    return JSON.stringify(validated, null, 2);
  }
  return aiService.chat({
    messages,
    logTitle: resolvedLogTitle,
  });
}

module.exports = {
  mergeSegmentedAiResults,
};
