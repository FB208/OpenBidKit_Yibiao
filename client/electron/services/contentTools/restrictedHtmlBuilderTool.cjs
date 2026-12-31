const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { load } = require('cheerio');
const { findHtmlStructureIssues } = require('../../utils/htmlStructure.cjs');
const { topLevelNodes, spliceHtml, collectIds, uniqueId } = require('../contentGenerationAiBatch.cjs');

const TOOL_ID = 'restricted-html-builder';
const ALLOWED_INLINE_TAGS = new Set(['strong', 'em', 'sup', 'sub', 'br', 'code', 'span']);
const ALLOWED_FRAME_SIZES = new Set(['square', 'wide', 'tall', 'panorama']);
const ALLOWED_GENERATIONS = new Set(['aiImage', 'htmlImage', 'svgImage', 'original']);
const ALLOWED_TABLE_PRESETS = new Set(['plain', 'headerRow', 'headerColumn', 'headerRowAndColumn']);

// 转义 HTML 普通文本内容与属性值。
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 校验内联 HTML 仅使用受限 HTML 规范允许的行内标签且自身结构闭合。
function sanitizeOrVerifyInlineHtml(inlineHtml) {
  const raw = String(inlineHtml ?? '').trim();
  const $ = load(`<div>${raw}</div>`, null, false);
  $('div *').each((_idx, el) => {
    if (!ALLOWED_INLINE_TAGS.has(el.name)) {
      throw new Error(`inline_html 中包含不允许的标签 <${el.name}>，行内仅允许 strong、em、sup、sub、br`);
    }
  });
  return $('div').html() || '';
}

// 生成符合受限 HTML 规范的块稳定 ID。
function makeBlockId(rawId, prefix, index, usedIds) {
  if (rawId && String(rawId).trim()) {
    const clean = String(rawId).trim().replace(/[^A-Za-z0-9_-]/g, '_');
    return uniqueId(clean, usedIds);
  }
  return uniqueId(`${prefix}_${index + 1}`, usedIds);
}

// 渲染单个表格单元格（th 或 td），支持 scope、rowspan、colspan、加粗与换行。
function renderTableCell(cell, tagName, scope = '') {
  const isObj = cell !== null && typeof cell === 'object' && !Array.isArray(cell);
  const rawText = isObj ? (cell.text ?? '') : (cell ?? '');
  const scopeAttr = tagName === 'th' && scope ? ` scope="${scope}"` : '';
  const rowspan = isObj && Number.isInteger(cell.rowspan) && cell.rowspan > 1 ? ` rowspan="${cell.rowspan}"` : '';
  const colspan = isObj && Number.isInteger(cell.colspan) && cell.colspan > 1 ? ` colspan="${cell.colspan}"` : '';
  const escaped = escapeHtml(rawText).replace(/\r?\n/g, '<br />');
  const inner = isObj && cell.bold && tagName === 'td' && escaped ? `<strong>${escaped}</strong>` : escaped;
  return `<${tagName}${scopeAttr}${rowspan}${colspan}>${inner}</${tagName}>`;
}

// 展开校验二维表格逻辑列宽一致且表头无空单元格。
function verifyTableGrid(headerRows, bodyRows, tableLabel) {
  const allRows = [
    ...headerRows.map(row => ({ isHeader: true, cells: row })),
    ...bodyRows.map(row => ({ isHeader: false, cells: row })),
  ];
  const grid = [];
  let expectedCols = null;

  for (let r = 0; r < allRows.length; r += 1) {
    if (!grid[r]) grid[r] = [];
    const { isHeader, cells } = allRows[r];
    let cursor = 0;
    for (const rawCell of cells) {
      while (grid[r][cursor] !== undefined) cursor += 1;
      const isObj = rawCell !== null && typeof rawCell === 'object' && !Array.isArray(rawCell);
      const text = String(isObj ? (rawCell.text ?? '') : (rawCell ?? '')).trim();
      const rowspan = isObj && Number.isInteger(rawCell.rowspan) && rawCell.rowspan > 1 ? rawCell.rowspan : 1;
      const colspan = isObj && Number.isInteger(rawCell.colspan) && rawCell.colspan > 1 ? rawCell.colspan : 1;
      if (isHeader && !text) {
        throw new Error(`${tableLabel} 第 ${r + 1} 行表头存在空白单元格，受限 HTML 表格表头必须全部填写明确列名`);
      }
      for (let dr = 0; dr < rowspan; dr += 1) {
        if (!grid[r + dr]) grid[r + dr] = [];
        for (let dc = 0; dc < colspan; dc += 1) {
          if (grid[r + dr][cursor + dc] !== undefined) {
            throw new Error(`${tableLabel} 第 ${r + 1} 行存在 rowspan/colspan 单元格坐标冲突`);
          }
          grid[r + dr][cursor + dc] = text;
        }
      }
      cursor += colspan;
    }
    const rowWidth = grid[r].length;
    for (let c = 0; c < rowWidth; c += 1) {
      if (grid[r][c] === undefined) {
        throw new Error(`${tableLabel} 第 ${r + 1} 行第 ${c + 1} 列缺少单元格（请检查上一行 rowspan/colspan）`);
      }
    }
    if (expectedCols === null) expectedCols = rowWidth;
    else if (rowWidth !== expectedCols) {
      throw new Error(`${tableLabel} 第 ${r + 1} 行逻辑列数为 ${rowWidth}，与首行逻辑列数 ${expectedCols} 不一致`);
    }
  }
  return expectedCols || 0;
}

// 按 <br> 递归切分行内 HTML 为多行独立片段，保留跨行行内标签闭合结构并剔除空行。
function splitInlineHtmlByBr(inlineHtml) {
  const $ = load(`<div>${inlineHtml}</div>`, null, false);
  function splitContainer(container) {
    const lines = [[]];
    for (const child of container.children || []) {
      if (child.type === 'tag' && child.name === 'br') {
        lines.push([]);
        continue;
      }
      if (child.type === 'tag' && $(child).find('br').length > 0) {
        const subLines = splitContainer(child);
        const tag = child.name;
        const attrs = Object.entries(child.attribs || {})
          .map(([k, v]) => ` ${k}="${escapeHtml(v)}"`)
          .join('');
        subLines.forEach((seg, idx) => {
          if (idx > 0) lines.push([]);
          if (seg.length > 0) {
            lines[lines.length - 1].push(`<${tag}${attrs}>${seg.join('')}</${tag}>`);
          }
        });
        continue;
      }
      lines[lines.length - 1].push($.html(child));
    }
    return lines;
  }
  const root = $('div')[0];
  return splitContainer(root)
    .map(parts => parts.join('').trim())
    .filter((segment) => {
      if (!segment) return false;
      const probe = load(`<div>${segment}</div>`, null, false);
      return probe('div').text().trim().length > 0;
    });
}

// 将单个结构化 block 对象构建为带 <!-- yibiao:block --> 标记的受限 HTML 顶层块（多行段落自动拆为多个独立 <p> 块）。
function renderStructuredBlock(block, index, sectionPrefix, usedIds) {
  const type = String(block?.type || '').trim();
  const id = makeBlockId(block?.id, `${sectionPrefix}_${type || 'blk'}`, index, usedIds);

  if (type === 'paragraph') {
    const inner = block.inline_html !== undefined
      ? sanitizeOrVerifyInlineHtml(block.inline_html)
      : escapeHtml(block.text ?? '').replace(/\r?\n/g, '<br />');
    const segments = splitInlineHtmlByBr(inner);
    if (!segments.length) throw new Error(`第 ${index + 1} 个块（paragraph）内容不能为空`);
    const ids = segments.map((_seg, segIdx) => (segIdx === 0
      ? id
      : makeBlockId(block?.id ? `${id}_${segIdx + 1}` : '', `${sectionPrefix}_paragraph`, index + segIdx, usedIds)));
    const html = segments
      .map((seg, segIdx) => `<!-- yibiao:block -->\n<p id="${escapeHtml(ids[segIdx])}">${seg}</p>`)
      .join('\n\n');
    return { id: ids[0], ids, html };
  }

  if (type === 'list') {
    if (!Array.isArray(block.items) || block.items.length === 0) {
      throw new Error(`第 ${index + 1} 个块（list）的 items 必须为非空字符串数组`);
    }
    const tag = block.ordered ? 'ol' : 'ul';
    const lis = block.items.map((item, itemIdx) => {
      const text = typeof item === 'object' && item !== null && item.inline_html !== undefined
        ? sanitizeOrVerifyInlineHtml(item.inline_html)
        : escapeHtml(typeof item === 'object' && item !== null ? item.text : item);
      if (!text.trim()) throw new Error(`第 ${index + 1} 个块（list）第 ${itemIdx + 1} 项内容不能为空`);
      return `  <li>${text}</li>`;
    }).join('\n');
    return { id, html: `<!-- yibiao:block -->\n<${tag} id="${escapeHtml(id)}">\n${lis}\n</${tag}>` };
  }

  if (type === 'table') {
    const preset = String(block.preset || 'headerRow').trim();
    if (!ALLOWED_TABLE_PRESETS.has(preset)) {
      throw new Error(`第 ${index + 1} 个块（table）的 preset 无效：${preset}（可选：plain | headerRow | headerColumn | headerRowAndColumn）`);
    }
    const headerRows = Array.isArray(block.header_rows) ? block.header_rows : [];
    const bodyRows = Array.isArray(block.body_rows) ? block.body_rows : [];
    const requiresHeaderRows = preset === 'headerRow' || preset === 'headerRowAndColumn';
    if (requiresHeaderRows && !headerRows.length) {
      throw new Error(`第 ${index + 1} 个块（table，preset=${preset}）必须提供非空的 header_rows`);
    }
    if (!bodyRows.length) throw new Error(`第 ${index + 1} 个块（table）必须提供非空的 body_rows`);
    const tableLabel = `表格“${block.caption || id}”`;
    const columns = verifyTableGrid(headerRows, bodyRows, tableLabel);

    const captionHtml = block.caption && String(block.caption).trim()
      ? `\n  <caption>${escapeHtml(String(block.caption).trim())}</caption>`
      : '';
    const theadHtml = headerRows.length
      ? `\n  <thead>\n${headerRows.map(row => `    <tr>${row.map(cell => renderTableCell(cell, 'th', 'col')).join('')}</tr>`).join('\n')}\n  </thead>`
      : '';
    const useFirstColHeader = preset === 'headerColumn' || preset === 'headerRowAndColumn';
    const tbodyHtml = bodyRows.map((row) => {
      const cellsHtml = row.map((cell, colIdx) => (useFirstColHeader && colIdx === 0
        ? renderTableCell(cell, 'th', 'row')
        : renderTableCell(cell, 'td'))).join('');
      return `    <tr>${cellsHtml}</tr>`;
    }).join('\n');
    return {
      id,
      tableSummary: {
        id,
        header_rows: headerRows.length,
        body_rows: bodyRows.length,
        columns,
      },
      html: `<!-- yibiao:block -->\n<table id="${escapeHtml(id)}" data-yb-preset="${escapeHtml(preset)}">${captionHtml}${theadHtml}\n  <tbody>\n${tbodyHtml}\n  </tbody>\n</table>`,
    };
  }

  if (type === 'figure') {
    const generation = String(block.generation || 'svgImage').trim();
    if (!ALLOWED_GENERATIONS.has(generation)) {
      throw new Error(`figure 块 ${id} 的 generation 无效：${generation}（可选：aiImage | htmlImage | svgImage | original）`);
    }
    const size = String(block.size || 'wide').trim();
    if (!ALLOWED_FRAME_SIZES.has(size)) {
      throw new Error(`figure 块 ${id} 的 size 无效：${size}（可选：square | wide | tall | panorama）`);
    }
    const fit = String(block.fit || 'contain').trim();
    const prompt = String(block.prompt || '').trim();
    if (!prompt) throw new Error(`figure 块 ${id} 必须提供非空的 prompt`);
    const caption = String(block.caption || '').trim();
    if (!caption) throw new Error(`figure 块 ${id} 必须提供非空的 caption`);
    const alt = String(block.alt || caption).trim();
    const assetRef = String(block.asset_ref || '').trim();
    const assetAttr = assetRef ? ` data-yb-asset-ref="${escapeHtml(assetRef)}"` : '';
    return {
      id,
      html: [
        '<!-- yibiao:block -->',
        `<figure id="${escapeHtml(id)}" data-yb-generation="${escapeHtml(generation)}" data-yb-size="${escapeHtml(size)}" data-yb-fit="${escapeHtml(fit)}">`,
        `  <template data-yb-role="prompt">${escapeHtml(prompt)}</template>`,
        `  <img alt="${escapeHtml(alt)}"${assetAttr} />`,
        `  <figcaption>${escapeHtml(caption)}</figcaption>`,
        '</figure>',
      ].join('\n'),
    };
  }

  throw new Error(`不支持的受限 HTML 块类型：${type}（可选：paragraph | list | table | figure）`);
}

// 原子写入小节受限 HTML 文件。
function writeHtmlAtomic(targetPath, html) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, `${html.trim()}\n`, 'utf8');
  fs.renameSync(tempPath, targetPath);
}

// 执行受限 HTML 全文构建或按块 ID 局部安全替换。
function executeRestrictedHtmlBuild(params = {}, { contentBodyDir, sessionWorkspaceDir, onSectionSaved }) {
  const targetBodyDir = contentBodyDir || sessionWorkspaceDir;
  const sectionId = String(params.section_id || '').trim();
  if (!sectionId) throw new Error('restricted-html-builder 必须提供非空的 section_id');
  const mode = String(params.mode || 'write_full').trim();
  const blocks = params.blocks;
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error('restricted-html-builder 的 blocks 必须是非空数组');
  }

  const relFile = `正文/${encodeURIComponent(sectionId)}.html`;
  const targetPath = path.join(targetBodyDir, relFile);
  const sectionPrefix = `s_${crypto.createHash('sha1').update(sectionId).digest('hex').slice(0, 8)}`;

  let finalHtml = '';
  const writtenBlockIds = [];
  const tablesSummary = [];

  if (mode === 'write_full') {
    const usedIds = new Set();
    const rendered = blocks.map((block, idx) => {
      const built = renderStructuredBlock(block, idx, sectionPrefix, usedIds);
      writtenBlockIds.push(...(built.ids || [built.id]));
      if (built.tableSummary) tablesSummary.push(built.tableSummary);
      return built.html;
    });
    finalHtml = rendered.join('\n\n');
  } else if (mode === 'replace_blocks') {
    if (!fs.existsSync(targetPath)) {
      throw new Error(`目标小节文件不存在，无法执行 replace_blocks：${relFile}`);
    }
    const currentHtml = fs.readFileSync(targetPath, 'utf8');
    const { $, nodes } = topLevelNodes(currentHtml);
    const usedIds = collectIds($);
    for (const block of blocks) {
      if (block?.id) usedIds.delete(String(block.id).trim());
    }

    const edits = [];
    blocks.forEach((block, idx) => {
      const targetId = String(block?.target_id || block?.id || '').trim();
      if (!targetId) {
        throw new Error(`replace_blocks 第 ${idx + 1} 项必须指定要替换的块 id（或 target_id）`);
      }
      const elemIndex = nodes.findIndex(item => item.kind === 'element' && $(item.node).attr('id') === targetId);
      if (elemIndex < 0) {
        throw new Error(`在 ${relFile} 中未找到 id="${targetId}" 的顶层块`);
      }
      const elem = nodes[elemIndex];
      const prevMarker = elemIndex > 0 && nodes[elemIndex - 1].kind === 'marker' ? nodes[elemIndex - 1] : null;
      const start = prevMarker ? prevMarker.start : elem.start;
      const end = elem.end;
      const built = renderStructuredBlock({ ...block, id: block.id || targetId }, idx, sectionPrefix, usedIds);
      writtenBlockIds.push(...(built.ids || [built.id]));
      if (built.tableSummary) tablesSummary.push(built.tableSummary);
      edits.push({ start, end, text: built.html });
    });
    finalHtml = spliceHtml(currentHtml, edits);
  } else {
    throw new Error(`未知的 restricted-html-builder 模式：${mode}（可选：write_full | replace_blocks）`);
  }

  const issues = findHtmlStructureIssues(finalHtml);
  if (issues.length) {
    throw new Error(`构建出的受限 HTML 存在结构错误：${issues.join('；')}`);
  }

  writeHtmlAtomic(targetPath, finalHtml);
  onSectionSaved?.({ sectionId, file: relFile, targetPath });

  return {
    section_id: sectionId,
    file: relFile,
    mode,
    structure_valid: true,
    char_count: finalHtml.length,
    block_count: writtenBlockIds.length,
    block_ids: writtenBlockIds,
    ...(tablesSummary.length ? { tables_summary: tablesSummary } : {}),
  };
}

// 创建挂载给持久 Agent 会话的受限 HTML 构建工具定义。
function createAgentTool({ Type, contentBodyDir, sessionWorkspaceDir, onSectionSaved, recordInvocation }) {
  return {
    name: TOOL_ID,
    label: '受限 HTML 确定性构建与块替换',
    executionMode: 'sequential',
    description: '将结构化段落（paragraph）、有序/无序列表（list）、支持多级表头 rowspan/colspan 的数据表格（table）以及标准配图框（figure）确定性构建为带 <!-- yibiao:block --> 和稳定块 id 的受限 HTML，经结构闭合与二维表网格零错误校验后原子写入 正文/<ID>.html。支持 write_full（整节覆盖构建）与 replace_blocks（按顶层块 id 局部安全替换）。',
    parameters: Type.Object({
      section_id: Type.String({ minLength: 1, description: '目标目录叶子小节的稳定 UUID（原样使用 id，不用显示编号 number）' }),
      mode: Type.Union([Type.Literal('write_full'), Type.Literal('replace_blocks')]),
      blocks: Type.Array(Type.Object({
        type: Type.Union([
          Type.Literal('paragraph'),
          Type.Literal('list'),
          Type.Literal('table'),
          Type.Literal('figure'),
        ]),
        id: Type.Optional(Type.String({ description: '可选块稳定 ID；replace_blocks 时为待替换的目标块 ID' })),
        target_id: Type.Optional(Type.String({ description: 'replace_blocks 时可选指定待替换的原块 ID' })),
        text: Type.Optional(Type.String({ description: 'paragraph 块的纯文本内容（自动 HTML 转义）' })),
        inline_html: Type.Optional(Type.String({ description: 'paragraph 块含 strong/em/sup/sub/br 的行内 HTML' })),
        ordered: Type.Optional(Type.Boolean({ description: 'list 块是否为有序列表 <ol>' })),
        items: Type.Optional(Type.Array(Type.Any(), { description: 'list 块的列表项字符串数组' })),
        caption: Type.Optional(Type.String({ description: 'table 块表题或 figure 块图注' })),
        preset: Type.Optional(Type.Union([
          Type.Literal('plain'),
          Type.Literal('headerRow'),
          Type.Literal('headerColumn'),
          Type.Literal('headerRowAndColumn'),
        ], { description: 'table 块表头预设（默认 headerRow；无顶部列名表头的键值表使用 headerColumn 或 plain）' })),
        header_rows: Type.Optional(Type.Array(Type.Array(Type.Any()), { description: 'table 块顶部表头行二维数组（preset=headerColumn 或 plain 时可省略），单元格可为字符串或 { text, rowspan?, colspan? }' })),
        body_rows: Type.Optional(Type.Array(Type.Array(Type.Any()), { description: 'table 块数据行二维数组，单元格可为字符串或 { text, rowspan?, colspan?, bold? }' })),
        generation: Type.Optional(Type.Union([
          Type.Literal('aiImage'),
          Type.Literal('htmlImage'),
          Type.Literal('svgImage'),
          Type.Literal('original'),
        ])),
        size: Type.Optional(Type.Union([
          Type.Literal('square'),
          Type.Literal('wide'),
          Type.Literal('tall'),
          Type.Literal('panorama'),
        ])),
        fit: Type.Optional(Type.String()),
        prompt: Type.Optional(Type.String({ description: 'figure 块的生图/制图提示词' })),
        asset_ref: Type.Optional(Type.String({ description: 'figure 块已落盘图片的相对路径（如 图片/xxx.jpg）' })),
        alt: Type.Optional(Type.String()),
      }, { additionalProperties: false }), { minItems: 1 }),
    }, { additionalProperties: false }),
    async execute(_callId, params) {
      const details = executeRestrictedHtmlBuild(params, { contentBodyDir, sessionWorkspaceDir, onSectionSaved });
      recordInvocation?.(TOOL_ID, { section_id: params.section_id, mode: params.mode, block_count: details.block_count });
      return {
        content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
        details,
      };
    },
  };
}

module.exports = {
  TOOL_ID,
  escapeHtml,
  renderStructuredBlock,
  executeRestrictedHtmlBuild,
  createAgentTool,
};
