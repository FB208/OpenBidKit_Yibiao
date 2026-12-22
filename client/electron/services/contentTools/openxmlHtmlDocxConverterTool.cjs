const fs = require('node:fs');
const path = require('node:path');
const { collectOutlineLeaves } = require('../technicalPlanOutline.cjs');
const { countHtmlWords } = require('../contentGenerationWordTools.cjs');
const {
  scanGeneratedSections,
  previewContentSection,
  convertContentSections,
} = require('../contentGenerationOutput.cjs');

const TOOL_ID = 'openxml-html-docx-converter';

// 供工具执行器（flow:word-convert）无会话直接调用：将目标成功 HTML 小节逐节转换为正式单节 Word。
async function executeDirect({
  catalog,
  workspaceStore,
  openXmlHelperService,
  targetNodeIds = [],
  completedWordSections = [],
  signal,
  onActivity,
  onProgress = () => {},
  onStructureRepaired,
  onImagesSkipped,
  runSectionStep,
}) {
  const contentBodyDir = catalog.getContentBodyDir();
  const outputDir = workspaceStore.getContentWordOutputDir();
  const { outline } = catalog.read('outline.tree');
  const wanted = new Set(targetNodeIds);
  const leafById = new Map(collectOutlineLeaves(outline).map(({ item }) => [item.id, item]));

  const sections = [];
  for (const nodeId of targetNodeIds) {
    if (!wanted.has(nodeId)) continue;
    const item = leafById.get(nodeId);
    if (!item) continue;
    const relFile = `正文/${encodeURIComponent(nodeId)}.html`;
    const fullPath = path.join(contentBodyDir, relFile);
    const boqInfo = item.content_mode === 'priced-boq' ? workspaceStore.getPricedBoqSourceInfo?.() : null;
    const isUploadedDocx = boqInfo?.sourceKind === 'docx' && fs.existsSync(boqInfo.absoluteSourcePath);
    if (!isUploadedDocx && (!fs.existsSync(fullPath) || !fs.readFileSync(fullPath, 'utf8').trim())) continue;
    const words = fs.existsSync(fullPath) ? countHtmlWords(fs.readFileSync(fullPath, 'utf8')) : 1;
    sections.push({
      section_id: nodeId,
      number: item.number,
      title: item.title,
      file: relFile,
      words,
    });
  }

  const converted = await convertContentSections({
    result: { workspaceDir: contentBodyDir, sections },
    contentBodyDir,
    outputDir,
    openXmlHelperService,
    workspaceStore,
    signal,
    completed: completedWordSections,
    onProgress,
    onActivity,
    onStructureRepaired,
    onImagesSkipped,
    runSectionStep,
  });

  return {
    completedNodeIds: converted.map(item => item.section_id),
    failedNodes: [],
    wordSections: converted,
  };
}

module.exports = {
  TOOL_ID,
  scanGeneratedSections,
  previewContentSection,
  convertContentSections,
  executeDirect,
};
