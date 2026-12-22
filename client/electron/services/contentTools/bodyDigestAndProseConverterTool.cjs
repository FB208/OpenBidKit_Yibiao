const fs = require('node:fs');
const path = require('node:path');
const { load } = require('cheerio');
const { collectOutlineLeaves, numberOutline } = require('../technicalPlanOutline.cjs');
const {
  TABLE_CLEANUP_TOOL,
  TABLE_CLEANUP_TOOLS,
  hasDataTables,
  buildTableCleanupPrompt,
  createContentGenerationTableTools,
  removeDataTables,
  summarizeTableCleanup,
  scanTables,
  numbersOf,
} = require('../contentGenerationTableTools.cjs');

const TOOL_ID = 'body-digest-and-prose-converter';
const IMAGE_TABLE_PRESETS = new Set(['imageText', 'threeImages', 'fourImages']);

// 从共享正文目录已落盘的通用 AI 正文 HTML 中提取轻量摘要（核心段落要点、表题/表头、配图图注）。
function collectCompletedBodyDigest(contentBodyDir, outline = []) {
  if (!contentBodyDir) return [];
  const numbered = numberOutline(outline);
  const aiLeaves = collectOutlineLeaves(numbered).filter(({ item }) => item.content_mode === 'ai-generate');
  const digests = [];
  for (const { item } of aiLeaves) {
    const file = `正文/${encodeURIComponent(item.id)}.html`;
    const fullPath = path.join(contentBodyDir, file);
    if (!fs.existsSync(fullPath)) continue;
    const html = fs.readFileSync(fullPath, 'utf8').trim();
    if (!html) continue;
    const $ = load(html, null, false);
    $('template').remove();
    const parts = [];
    const bolds = $('strong, b').toArray()
      .map(el => $(el).text().replace(/\s+/g, ' ').trim())
      .filter(text => text.length >= 2 && text.length <= 36)
      .slice(0, 6);
    if (bolds.length) parts.push(`要点：${[...new Set(bolds)].join('、')}`);
    const tables = $('table').toArray()
      .filter(el => !IMAGE_TABLE_PRESETS.has($(el).attr('data-yb-preset')))
      .map(el => {
        const caption = $(el).children('caption').text().replace(/\s+/g, ' ').trim();
        const headers = $(el).find('thead th, tr:first-child th, tr:first-child td').toArray()
          .map(cell => $(cell).text().replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .slice(0, 6);
        return caption || headers.join('/');
      })
      .filter(Boolean)
      .slice(0, 3);
    if (tables.length) parts.push(`表：${tables.join('；')}`);
    const figures = $('figcaption').toArray()
      .map(el => $(el).text().replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3);
    if (figures.length) parts.push(`图：${figures.join('；')}`);
    const leadText = $('p, li').toArray()
      .map(el => $(el).text().replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('；')
      .slice(0, 180);
    if (leadText) parts.push(leadText);
    digests.push({
      id: item.id,
      number: item.number || '',
      title: item.title || '',
      file,
      summary: parts.join(' | ').slice(0, 380),
    });
  }
  return digests;
}

// 供工具执行器（flow:table-cleanup）无会话直接调用：仅扫描目标通用 AI 正文小节将非配图数据表改写为段落/列表。
async function executeDirect({
  catalog,
  aiService,
  targetNodeIds = [],
  signal,
  onActivity,
  initialState = null,
  onState = () => {},
}) {
  const contentBodyDir = catalog.getContentBodyDir();
  const { outline } = catalog.read('outline.tree');
  const wantedIds = new Set(targetNodeIds);
  const targets = collectOutlineLeaves(outline)
    .map(({ item }) => item)
    .filter(item => item.content_mode === 'ai-generate' && wantedIds.has(item.id))
    .map(item => ({
      id: item.id,
      number: item.number,
      title: item.title,
      content_mode: 'ai-generate',
      file: `正文/${encodeURIComponent(item.id)}.html`,
    }))
    .filter(section => fs.existsSync(path.join(contentBodyDir, section.file)));

  let current = initialState || {
    status: 'running',
    section_ids: [],
    completed_section_ids: [],
    failures: {},
    remaining: [],
    remaining_section_ids: [],
  };
  const state = {
    get: () => current,
    save: (next) => {
      current = next;
      onState(current);
    },
  };

  if (targets.length > 0 && current.status !== 'completed') {
    await removeDataTables({
      aiService,
      workspaceDir: contentBodyDir,
      contentBodyDir,
      targets,
      signal,
      onActivity,
      state,
    });
  } else {
    const summary = summarizeTableCleanup(contentBodyDir, current, '转换未完成', { contentBodyDir, targets });
    state.save({ ...current, ...summary, status: 'completed' });
  }
  state.save({ ...current, status: 'completed' });
  return {
    completedNodeIds: targets.map(t => t.id),
    failedNodes: [],
    state: current,
  };
}

module.exports = {
  TOOL_ID,
  TABLE_CLEANUP_TOOL,
  TABLE_CLEANUP_TOOLS,
  collectCompletedBodyDigest,
  hasDataTables,
  buildTableCleanupPrompt,
  createContentGenerationTableTools,
  removeDataTables,
  summarizeTableCleanup,
  scanTables,
  numbersOf,
  executeDirect,
};
