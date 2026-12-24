const fs = require('node:fs');
const path = require('node:path');
const { load } = require('cheerio');
const { findHtmlStructureIssues } = require('../../utils/htmlStructure.cjs');
const { IMAGE_SOURCE_MAP_FILE, validateContentImageReferences } = require('../contentGenerationImageTools.cjs');
const { countHtmlWords } = require('../contentGenerationWordTools.cjs');
const { imageStructure } = require('../contentGenerationEditTools.cjs');
const { hasDataTables } = require('../contentGenerationTableTools.cjs');
const { checkSectionHtml } = require('./aiBatchRequesterTool.cjs');

const TOOL_ID = 'html-and-image-inspector';
const IMAGE_TABLE_PRESETS = new Set(['imageText', 'threeImages', 'fourImages']);
const COLOR_RATIO_THRESHOLD = 0.01;
const HEX_COLOR_RE = /#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b/g;
const RGB_COLOR_RE = /rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/gi;

// 将 HTML 数据表格按 rowspan/colspan 展开为二维逻辑网格，检查列数一致性与空白表头格。
function parseSubmittedHtmlTables($) {
  return $('table').toArray()
    .filter(table => !IMAGE_TABLE_PRESETS.has($(table).attr('data-yb-preset')))
    .map(table => {
      const $table = $(table);
      const preset = ($table.attr('data-yb-preset') || '').trim();
      const theadRows = $table.children('thead').children('tr').toArray();
      const tbodyRows = [
        ...$table.children('tbody').children('tr').toArray(),
        ...$table.children('tr').toArray(),
        ...$table.children('tfoot').children('tr').toArray(),
      ];
      let headerTrs = theadRows;
      let bodyTrs = tbodyRows;
      if (!headerTrs.length && bodyTrs.length && preset !== 'headerColumn' && preset !== 'plain') {
        let headerCount = 0;
        while (headerCount < bodyTrs.length) {
          const cells = $(bodyTrs[headerCount]).children('th, td').toArray();
          if (cells.length && cells.every(cell => cell.name === 'th')) headerCount += 1;
          else break;
        }
        if (headerCount > 0) {
          headerTrs = bodyTrs.slice(0, headerCount);
          bodyTrs = bodyTrs.slice(headerCount);
        } else if (bodyTrs.length > 1) {
          headerTrs = [bodyTrs[0]];
          bodyTrs = bodyTrs.slice(1);
        }
      }

      const allTrs = [...headerTrs, ...bodyTrs];
      const headerRowLimit = headerTrs.length;
      const grid = [];
      let maxCols = 0;
      let emptyHeaderCellCount = 0;
      const rowLogicalWidths = [];

      for (let r = 0; r < allTrs.length; r += 1) {
        if (!grid[r]) grid[r] = [];
        const isHeader = r < headerRowLimit;
        let colCursor = 0;
        const cells = $(allTrs[r]).children('th, td').toArray();
        for (const cell of cells) {
          while (grid[r][colCursor] !== undefined) colCursor += 1;
          const text = $(cell).text().replace(/\s+/g, ' ').trim();
          const colspan = Math.max(1, Number.parseInt($(cell).attr('colspan') || '1', 10) || 1);
          const rowspan = Math.max(1, Number.parseInt($(cell).attr('rowspan') || '1', 10) || 1);
          if (isHeader && !text) emptyHeaderCellCount += colspan;
          for (let dr = 0; dr < rowspan; dr += 1) {
            const targetRow = r + dr;
            if (!grid[targetRow]) grid[targetRow] = [];
            for (let dc = 0; dc < colspan; dc += 1) {
              grid[targetRow][colCursor + dc] = text;
            }
          }
          colCursor += colspan;
          if (colCursor > maxCols) maxCols = colCursor;
        }
        rowLogicalWidths.push(grid[r].length);
      }

      const normalizeRows = (start, end) => {
        const out = [];
        for (let r = start; r < end; r += 1) {
          const row = [];
          for (let c = 0; c < maxCols; c += 1) row.push(grid[r]?.[c] ?? '');
          out.push(row);
        }
        return out;
      };

      const ownCaption = $table.children('caption').text().replace(/\s+/g, ' ').trim();
      const mismatchedRowIndex = rowLogicalWidths.findIndex(w => w !== maxCols);
      return {
        caption: ownCaption,
        logical_col_count: maxCols,
        header_rows: normalizeRows(0, headerRowLimit),
        body_rows: normalizeRows(headerRowLimit, allTrs.length),
        empty_header_cell_count: emptyHeaderCellCount,
        mismatched_row_index: mismatchedRowIndex,
      };
    });
}

// 检查绘图源码文本中是否包含非中性彩色色值（R=G=B 为合法黑白灰）。
function findNonMonochromeColorsInSource(sourceText) {
  const offenders = new Set();
  for (const match of String(sourceText || '').matchAll(HEX_COLOR_RE)) {
    const hex = match[1].toLowerCase();
    const [r, g, b] = hex.length === 3
      ? [hex[0] + hex[0], hex[1] + hex[1], hex[2] + hex[2]].map(v => Number.parseInt(v, 16))
      : [hex.slice(0, 2), hex.slice(2, 4), hex.slice(4, 6)].map(v => Number.parseInt(v, 16));
    if (Math.max(r, g, b) - Math.min(r, g, b) > 12) offenders.add(`#${hex}`);
  }
  for (const match of String(sourceText || '').matchAll(RGB_COLOR_RE)) {
    const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (Math.max(r, g, b) - Math.min(r, g, b) > 12) offenders.add(match[0]);
  }
  return [...offenders];
}

// 在 Electron 运行时抽样检测 PNG/JPEG 彩色像素占比（纯 Node 单测环境下安全跳过位图解码）。
function sampleRasterColorRatioIfAvailable(buffer) {
  const electron = require('electron');
  if (!electron || typeof electron !== 'object' || !electron.nativeImage) return null;
  const { __test__ } = require('../blindCheckImageColor.cjs');
  return __test__.sampleColorRatio(buffer);
}

// 检测小节引用的配图源码与位图是否符合暗标纯黑白灰阶要求。
function inspectDarkBidMonochromeForSection(contentBodyDir, section, html) {
  const issues = [];
  const mapPath = path.join(contentBodyDir, IMAGE_SOURCE_MAP_FILE);
  const sourceMap = fs.existsSync(mapPath) ? JSON.parse(fs.readFileSync(mapPath, 'utf8')) : {};
  const $ = load(html, null, false);

  $('figure').each((_idx, fig) => {
    const $fig = $(fig);
    const generation = ($fig.attr('data-yb-generation') || '').trim();
    if (generation === 'original') return;
    const assetRef = ($fig.find('img').first().attr('data-yb-asset-ref') || '').trim();
    if (!assetRef || assetRef.startsWith('原图/')) return;

    const sourceRel = sourceMap[assetRef];
    if (sourceRel) {
      const sourcePath = path.join(contentBodyDir, sourceRel);
      if (fs.existsSync(sourcePath)) {
        const colors = findNonMonochromeColorsInSource(fs.readFileSync(sourcePath, 'utf8'));
        if (colors.length) {
          issues.push({
            section_id: section.id,
            file: section.file,
            type: 'dark-bid-color',
            severity: 'blocking',
            fixable: false,
            message: `暗标模式下配图源码 ${sourceRel} 存在彩色色值（${colors.slice(0, 5).join('、')}），请改为纯黑白灰阶后重新转图`,
          });
        }
      }
    }

    const assetPath = path.join(contentBodyDir, assetRef);
    if (fs.existsSync(assetPath) && /\.(png|jpe?g)$/i.test(assetPath)) {
      const ratio = sampleRasterColorRatioIfAvailable(fs.readFileSync(assetPath));
      if (ratio !== null && ratio >= COLOR_RATIO_THRESHOLD) {
        issues.push({
          section_id: section.id,
          file: section.file,
          type: 'dark-bid-color',
          severity: 'blocking',
          fixable: false,
          message: `暗标模式下配图 ${assetRef} 检测到彩色像素占比 ${(ratio * 100).toFixed(2)}% 超出黑白灰阶阈值，请重新生成纯黑白灰阶图片`,
        });
      }
    }
  });
  return issues;
}

// 检查单个小节受限 HTML 产物结构、图片引用、图片块保护与可选二维表格网格。
function inspectSectionArtifact(contentBodyDir, section, {
  recordedImages = null,
  checkStructure = true,
  checkSourceCompleteness = true,
  checkTable2DGrid = false,
  darkBidMonochromeCheck = false,
} = {}) {
  const file = section.file || `正文/${encodeURIComponent(section.id)}.html`;
  const base = {
    section_id: section.id,
    number: section.number,
    title: section.title,
    file,
    ...(section.content_mode ? { content_mode: section.content_mode } : {}),
  };
  const target = path.join(contentBodyDir, file);
  if (!fs.existsSync(target)) {
    return {
      section: { ...base, words: 0 },
      issues: [{ ...base, type: 'missing', severity: 'blocking', message: `小节 HTML 文件不存在：${file}`, fixable: false }],
      facts: { has_data_tables: false },
    };
  }
  const html = fs.readFileSync(target, 'utf8');
  const words = countHtmlWords(html);
  const issues = [];

  try {
    checkSectionHtml(html);
  } catch (error) {
    issues.push({ ...base, type: 'content', severity: 'blocking', message: error.message, fixable: Boolean(words) });
  }
  try {
    validateContentImageReferences(contentBodyDir, html);
  } catch (error) {
    if (error.code) throw error;
    issues.push({ ...base, type: 'image-ref', severity: 'blocking', message: error.message, fixable: false });
  }
  if (checkStructure) {
    for (const message of findHtmlStructureIssues(html, { checkSourceCompleteness })) {
      issues.push({ ...base, type: 'structure', severity: 'blocking', message, fixable: true });
    }
  }
  if (recordedImages && imageStructure(html) !== recordedImages.structure) {
    issues.push({
      ...base,
      type: 'image-block',
      severity: 'blocking',
      message: '图片块、图注、提示词、图片引用、数量、顺序或图片表格布局与图片保护开始时不一致',
      original_image_blocks: recordedImages.blocks,
      fixable: true,
    });
  }
  if (checkTable2DGrid) {
    const $ = load(html, null, false);
    const tables = parseSubmittedHtmlTables($);
    tables.forEach((tbl, idx) => {
      const label = tbl.caption ? `表格“${tbl.caption}”` : `第 ${idx + 1} 张数据表`;
      if (tbl.empty_header_cell_count > 0) {
        issues.push({
          ...base,
          type: 'table-grid',
          severity: 'blocking',
          fixable: true,
          message: `${label} 存在 ${tbl.empty_header_cell_count} 个空白表头单元格，表头必须全部填写明确列名`,
        });
      }
      if (tbl.mismatched_row_index >= 0) {
        issues.push({
          ...base,
          type: 'table-grid',
          severity: 'blocking',
          fixable: true,
          message: `${label} 第 ${tbl.mismatched_row_index + 1} 行逻辑列宽与总列数 ${tbl.logical_col_count} 不一致（请检查 rowspan/colspan）`,
        });
      }
    });
  }
  if (darkBidMonochromeCheck) {
    issues.push(...inspectDarkBidMonochromeForSection(contentBodyDir, { ...section, file }, html));
  }

  return {
    section: { ...base, words },
    issues,
    facts: { has_data_tables: hasDataTables(html) },
  };
}

// 按 ValidationRulesResponse.hardRules.artifactContract 对本阶段产物执行硬契约核验。
function validateArtifactContract({
  contract = {},
  contentBodyDir,
  wordOutputDir,
  targetNodes = [],
  imageProtection = null,
  acceptedTableSectionIds = [],
}) {
  const issues = [];
  const inspections = [];

  if (contract.requireSectionHtml || contract.checkTable2DGrid || contract.darkBidMonochromeCheck || contract.checkProseNoResidualTables) {
    for (const node of targetNodes) {
      const file = node.file || `正文/${encodeURIComponent(node.id)}.html`;
      const recordedImages = contract.protectBaselineImages ? (imageProtection?.recorded?.(file) || null) : null;
      const inspected = inspectSectionArtifact(contentBodyDir, { ...node, file }, {
        recordedImages,
        checkStructure: Boolean(contract.requireSectionHtml),
        checkSourceCompleteness: Boolean(contract.requireSectionHtml),
        checkTable2DGrid: Boolean(contract.checkTable2DGrid),
        darkBidMonochromeCheck: Boolean(contract.darkBidMonochromeCheck),
      });
      inspections.push(inspected);
      issues.push(...inspected.issues);
    }
  }

  if (contract.checkProseNoResidualTables) {
    const accepted = new Set(acceptedTableSectionIds);
    for (const item of inspections) {
      if (item.facts.has_data_tables && !accepted.has(item.section.section_id)) {
        issues.push({
          ...item.section,
          type: 'table',
          severity: 'quality',
          fixable: true,
          message: '仍有数据表格未转换为段落或列表',
        });
      }
    }
  }

  if (contract.requireSectionDocx && wordOutputDir) {
    for (const node of targetNodes) {
      const docxFile = `${encodeURIComponent(node.id)}.docx`;
      const docxPath = path.join(wordOutputDir, docxFile);
      if (!fs.existsSync(docxPath) || fs.statSync(docxPath).size <= 0) {
        issues.push({
          section_id: node.id,
          file: docxFile,
          type: 'missing-docx',
          severity: 'blocking',
          fixable: false,
          message: `单节 Word 文件未生成或为空：${docxFile}`,
        });
      }
    }
  }

  return {
    valid: !issues.some(item => item.severity === 'blocking'),
    issues,
    inspections,
  };
}

module.exports = {
  TOOL_ID,
  parseSubmittedHtmlTables,
  findNonMonochromeColorsInSource,
  inspectDarkBidMonochromeForSection,
  inspectSectionArtifact,
  validateArtifactContract,
};
