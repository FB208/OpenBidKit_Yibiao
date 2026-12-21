const fs = require('node:fs');
const path = require('node:path');
const { load } = require('cheerio');
const { findHtmlStructureIssues } = require('../utils/htmlStructure.cjs');
const { IMAGE_SOURCE_MAP_FILE, validateContentImageReferences } = require('./contentGenerationImageTools.cjs');
const { collectOutlineLeaves, numberOutline } = require('./technicalPlanOutline.cjs');
const { countHtmlWords } = require('./contentGenerationWordTools.cjs');
const { detectHasOwnCostEngineer } = require('./pricedBoqMaterialService.cjs');

const IMAGE_TABLE_PRESETS = new Set(['imageText', 'threeImages', 'fourImages']);
const EQUIPMENT_KEYWORDS = ['设备', '机械', '仪器', '仪表', '机具', '车辆', '挖', '吊', '泵', '焊', '压路', '摊铺', '搅拌', '检测', '测量', '全站仪', '水准仪', '经纬仪', '试验'];

/** 从资信库提取自有设备/仪器参考条目与企业身份禁用词清单。 */
function extractCredentialSpecializedInputs(credentialLibraryService) {
  const snapshot = credentialLibraryService?.load?.() || {};
  const profile = snapshot.profile || {};
  const forbidden = new Set();
  for (const raw of [profile.companyName, profile.bankAccountName, profile.unifiedSocialCreditCode]) {
    const term = String(raw || '').trim();
    if (term.length >= 2) forbidden.add(term);
  }
  const equipmentItems = [];
  for (const item of snapshot.otherMaterials || []) {
    const name = String(item?.name || '').trim();
    const note = String(item?.note || '').trim();
    const text = `${name} ${note}`;
    if (name && (EQUIPMENT_KEYWORDS.some(keyword => text.includes(keyword)) || note)) {
      equipmentItems.push({ name, ...(note ? { note } : {}) });
    }
  }
  for (const cert of snapshot.certificates || []) {
    const name = String(cert?.name || '').trim();
    if (name && EQUIPMENT_KEYWORDS.some(keyword => name.includes(keyword))) {
      equipmentItems.push({ name, ...(cert.number ? { number: cert.number } : {}) });
    }
  }
  return {
    credential_equipment_items: equipmentItems,
    forbidden_identity_terms: [...forbidden],
    has_own_cost_engineer: detectHasOwnCostEngineer(credentialLibraryService),
  };
}

/** 汇总标书分析中的响应要求、技术要求、废标项与符合性检查文本（供识别暗标及编制约束）。 */
function buildBidRequirementsText(storedPlan = {}) {
  const tasks = storedPlan.bidAnalysisTasks || {};
  const blocks = [
    ['响应文件要求', tasks.responseFileRequirements],
    ['技术要求', tasks.techRequirements],
    ['交货和服务要求', tasks.deliveryAndServiceRequirements],
    ['符合性检查', tasks.complianceCheck],
    ['无效标与废标项', tasks.discardedBids],
  ].flatMap(([label, task]) => {
    const content = task?.status === 'success' ? String(task.content || '').trim() : '';
    return content ? [`## ${label}\n${content}`] : [];
  });
  if (!blocks.length && String(storedPlan.techRequirements || '').trim()) {
    blocks.push(`## 技术要求\n${String(storedPlan.techRequirements).trim()}`);
  }
  return blocks.join('\n\n');
}

/** 从工作区已落盘的通用 AI 正文 HTML 中提取轻量摘要（核心段落要点、表格标题/表头、配图图注）。 */
function collectCompletedBodyDigest(workspaceDir, outline = []) {
  if (!workspaceDir) return [];
  const numbered = numberOutline(outline);
  const aiLeaves = collectOutlineLeaves(numbered).filter(({ item }) => item.content_mode === 'ai-generate');
  const digests = [];
  for (const { item } of aiLeaves) {
    const file = `正文/${encodeURIComponent(item.id)}.html`;
    const fullPath = path.join(workspaceDir, file);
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

/** 将 HTML 数据表格按 rowspan/colspan 展开为二维逻辑网格，供闭源 Rust 校验表头、列数、阶段分布与合计行求和。 */
function parseSubmittedHtmlTables($) {
  return $('table').toArray()
    .filter(table => !IMAGE_TABLE_PRESETS.has($(table).attr('data-yb-preset')))
    .map(table => {
      const $table = $(table);
      const theadRows = $table.children('thead').children('tr').toArray();
      const tbodyRows = [
        ...$table.children('tbody').children('tr').toArray(),
        ...$table.children('tr').toArray(),
        ...$table.children('tfoot').children('tr').toArray(),
      ];
      let headerTrs = theadRows;
      let bodyTrs = tbodyRows;
      if (!headerTrs.length && bodyTrs.length) {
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
      }

      const normalizeRows = (start, end) => {
        const out = [];
        for (let r = start; r < end; r += 1) {
          const row = [];
          for (let c = 0; c < maxCols; c += 1) {
            row.push(grid[r]?.[c] ?? '');
          }
          out.push(row);
        }
        return out;
      };

      const ownCaption = $table.children('caption').text().replace(/\s+/g, ' ').trim();
      let prevHeading = '';
      if (!ownCaption) {
        const prevText = $table.prev('p, h1, h2, h3, h4, h5, h6').text().replace(/\s+/g, ' ').trim();
        if (prevText.length > 0 && prevText.length <= 60) prevHeading = prevText;
      }

      return {
        caption: ownCaption || prevHeading,
        logical_col_count: maxCols,
        header_rows: normalizeRows(0, headerRowLimit),
        body_rows: normalizeRows(headerRowLimit, allTrs.length),
        empty_header_cell_count: emptyHeaderCellCount,
      };
    });
}

/** 检查受限 HTML 片段格式合法性（支持段落、列表、表格或纯工程图 figure）。 */
function checkSpecializedHtml(html) {
  const content = String(html || '').trim();
  if (!content.startsWith('<!-- yibiao:block -->') || content.includes('```') || !/<(?:p|ol|ul|table|figure)\b/i.test(content) || !countHtmlWords(content)) {
    throw new Error('必须输出带 yibiao:block 分隔的有效受限 HTML 正文，不得输出 Markdown 或代码围栏');
  }
  return content;
}

/** 读取目标专项小节的 HTML、表格二维结构、figure 落盘状态及关联的本地 Coding 绘图源码，供 submit_execution_result 校验。 */
function buildSubmittedSectionArtifacts(workspaceDir, targetNodes = [], appendixSpecs = {}) {
  const mapPath = path.join(workspaceDir, IMAGE_SOURCE_MAP_FILE);
  const sourceMap = fs.existsSync(mapPath) ? JSON.parse(fs.readFileSync(mapPath, 'utf8')) : {};
  return targetNodes.map(node => {
    const file = node.file || `正文/${encodeURIComponent(node.id)}.html`;
    const fullPath = path.join(workspaceDir, file);
    const exists = fs.existsSync(fullPath);
    const html = exists ? fs.readFileSync(fullPath, 'utf8') : '';
    const structureErrors = [];
    let tables = [];
    let figures = [];
    const imageSources = [];
    const seenSourcePaths = new Set();

    if (exists && html.trim()) {
      try {
        checkSpecializedHtml(html);
      } catch (error) {
        structureErrors.push(error.message);
      }
      structureErrors.push(...findHtmlStructureIssues(html));
      try {
        validateContentImageReferences(workspaceDir, html);
      } catch (error) {
        if (error.code) throw error;
        structureErrors.push(error.message);
      }
      const $ = load(html, null, false);
      tables = parseSubmittedHtmlTables($);
      figures = $('figure').toArray().map(fig => {
        const $fig = $(fig);
        const $img = $fig.children('img').first();
        const assetRef = ($img.attr('data-yb-asset-ref') || '').trim();
        const assetFullPath = assetRef && !assetRef.includes('\\') && !path.isAbsolute(assetRef) && !assetRef.split('/').includes('..')
          ? path.join(workspaceDir, assetRef)
          : '';
        const assetExists = Boolean(assetFullPath && fs.existsSync(assetFullPath) && fs.statSync(assetFullPath).isFile());
        const sourceFile = assetRef ? sourceMap[assetRef] : '';
        if (sourceFile && !seenSourcePaths.has(sourceFile)) {
          const sourceFullPath = path.join(workspaceDir, sourceFile);
          if (fs.existsSync(sourceFullPath) && fs.statSync(sourceFullPath).isFile()) {
            seenSourcePaths.add(sourceFile);
            imageSources.push({ path: sourceFile, content: fs.readFileSync(sourceFullPath, 'utf8') });
          }
        }
        return {
          figure_id: ($fig.attr('id') || '').trim(),
          generation: ($fig.attr('data-yb-generation') || '').trim(),
          asset_ref: assetRef,
          asset_exists: assetExists,
          caption: $fig.find('figcaption').text().replace(/\s+/g, ' ').trim(),
        };
      });
    }

    return {
      id: node.id,
      number: node.number || '',
      title: node.title || '',
      file,
      exists: Boolean(exists && html.trim()),
      html,
      structure_errors: structureErrors,
      appendix_spec: appendixSpecs?.[node.id] || null,
      has_restored_content: Boolean(node.restored_content),
      tables,
      figures,
      image_sources: imageSources,
    };
  });
}

module.exports = {
  extractCredentialSpecializedInputs,
  buildBidRequirementsText,
  collectCompletedBodyDigest,
  parseSubmittedHtmlTables,
  buildSubmittedSectionArtifacts,
};
