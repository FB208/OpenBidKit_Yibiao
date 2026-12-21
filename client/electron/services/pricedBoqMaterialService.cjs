const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getBundledMutoolPath } = require('../utils/paths.cjs');
const { compressGeneratedImage } = require('../utils/imageCompression.cjs');

const BOQ_CODE_GLOBAL_RE = /\b0[1-9]\d{7,10}\b/g;
const BOQ_KEYWORD_RE = /工程量清单|分部分项|单价措施|总价措施|综合单价|计价表/;
const MAX_UNPRICED_BOQ_CHARS = 100000;

// 检查资信库员工或企业证书中是否包含自有造价工程师。
function detectHasOwnCostEngineer(credentialLibraryService) {
  const snapshot = credentialLibraryService?.load?.() || {};
  for (const emp of snapshot.employees || []) {
    const joined = [emp?.position, emp?.professionalTitle, emp?.major, emp?.introduction]
      .map(v => String(v || ''))
      .join(' ');
    if (joined.includes('造价工程师') || joined.includes('注册造价')) return true;
  }
  for (const cert of snapshot.certificates || []) {
    const name = String(cert?.name || '');
    if (name.includes('造价工程师') || name.includes('注册造价')) return true;
  }
  return false;
}

// 从单份招标来源 Markdown 中截取未标价工程量清单核心段落，避免把整本数百页招标书无关章节塞入上下文。
function sliceBoqMarkdownSegment(fileName, markdown) {
  const text = String(markdown || '').trim();
  if (!text) return '';
  const codeMatches = text.match(BOQ_CODE_GLOBAL_RE) || [];
  const nameLooksLikeBoq = /清单|工程量|控制价|预算/.test(String(fileName || ''));
  if (!nameLooksLikeBoq && codeMatches.length < 1 && !BOQ_KEYWORD_RE.test(text)) {
    return '';
  }
  if (text.length <= MAX_UNPRICED_BOQ_CHARS && (nameLooksLikeBoq || codeMatches.length >= 1)) {
    return `【来源文件：${fileName}】\n${text}`;
  }
  const lines = text.split(/\r?\n/);
  const hitIndices = [];
  lines.forEach((line, idx) => {
    if (/\b0[1-9]\d{7,10}\b/.test(line) || /工程量清单|分部分项工程|措施项目清单|其他项目清单|规费|税金项目/.test(line)) {
      hitIndices.push(idx);
    }
  });
  if (!hitIndices.length) return '';
  const startLine = Math.max(0, hitIndices[0] - 25);
  const endLine = Math.min(lines.length, hitIndices[hitIndices.length - 1] + 40);
  const sliced = lines.slice(startLine, endLine).join('\n').slice(0, MAX_UNPRICED_BOQ_CHARS);
  return `【来源文件：${fileName}】\n${sliced}`;
}

// 扫描已导入的招标文件来源，提取招标人给定的未标价空白工程量清单原文（多标段已选定标段时仅从当前投标范围工作副本提取）。
function extractTenderUnpricedBoqMarkdown(workspaceStore, storedPlan = {}) {
  const hasSelectedBidSection = storedPlan?.bidSectionMode === 'multiple'
    && Boolean(storedPlan?.tenderFile?.selectedSectionId);
  if (hasSelectedBidSection) {
    const workingCopy = String(workspaceStore?.readTenderMarkdown?.() || '').trim();
    const seg = sliceBoqMarkdownSegment(storedPlan.tenderFile?.selectedSectionTitle || '当前投标范围', workingCopy);
    return seg ? seg.slice(0, MAX_UNPRICED_BOQ_CHARS) : '';
  }
  const segments = [];
  const listed = Array.isArray(storedPlan.tenderFiles) ? storedPlan.tenderFiles : [];
  for (const file of listed) {
    const md = String(workspaceStore?.readTenderSourceMarkdown?.(file?.id) || '').trim();
    if (!md) continue;
    const seg = sliceBoqMarkdownSegment(file?.fileName || '招标文件', md);
    if (seg) segments.push(seg);
  }
  if (!segments.length) {
    const fallback = String(workspaceStore?.readTenderMarkdown?.() || '').trim();
    const seg = sliceBoqMarkdownSegment(storedPlan.tenderFile?.fileName || '招标文件', fallback);
    if (seg) segments.push(seg);
  }
  return segments.join('\n\n').slice(0, MAX_UNPRICED_BOQ_CHARS);
}

// 构造传递给闭源编排器的已上传《已标价工程量清单》描述对象；未上传时返回 null。
function buildUploadedPricedBoqSpec(workspaceStore) {
  const info = workspaceStore?.getPricedBoqSourceInfo?.();
  if (!info) return null;
  return {
    file_name: info.fileName,
    source_kind: info.sourceKind,
    extracted_markdown: String(info.markdown || workspaceStore?.readPricedBoqMarkdown?.() || ''),
  };
}

// 为超长已上传清单提取带上下文的汇总关键片段（覆盖首部扉页、中部跨行汇总表与尾部汇总页）。
function buildUploadedBoqTotalExcerpt(raw) {
  if (raw.length <= 24000) return raw;
  const head = raw.slice(0, 12000);
  const tail = raw.slice(-10000);
  const middle = raw.slice(12000, -10000);
  const midLines = middle.split(/\r?\n/);
  const pickedLineIndices = new Set();
  const keyPattern = /投标总价|总报价|报价汇总|汇总表|合\s*计|总\s*计|小写|大写|￥|¥/;
  midLines.forEach((line, idx) => {
    if (keyPattern.test(line)) {
      for (let offset = -3; offset <= 3; offset += 1) {
        const target = idx + offset;
        if (target >= 0 && target < midLines.length) pickedLineIndices.add(target);
      }
    }
  });
  const midContext = [...pickedLineIndices]
    .sort((a, b) => a - b)
    .map(idx => midLines[idx])
    .join('\n')
    .slice(0, 8000);
  return [
    '【清单前部内容】\n' + head,
    midContext ? '【清单中部汇总关键上下文】\n' + midContext : '',
    '【清单尾部内容】\n' + tail,
  ].filter(Boolean).join('\n\n');
}

// 调用轻量模型从已上传清单文本中结构化提取真实投标总报价（单位：元）。
async function extractUploadedBoqTotalAmount({ aiService, markdown, signal }) {
  const raw = String(markdown || '').trim();
  if (!raw || !aiService?.chat) return null;
  const excerpt = buildUploadedBoqTotalExcerpt(raw);
  const reply = await aiService.chat({
    signal,
    logTitle: '提取已标价工程量清单投标总价',
    reject_truncated_output: false,
    messages: [
      {
        role: 'system',
        content: '你负责从用户上传的《已标价工程量清单》解析文本中提取最终“投标总价”（含税汇总总报价，单位为“元”）。注意：若表中单位为“万元”，须换算为“元”；不要把单张分部分项小计误当成含税投标总价。只输出纯 JSON：{"bid_total_amount": 数字或null}，不输出任何其他文字。',
      },
      {
        role: 'user',
        content: excerpt,
      },
    ],
  });
  const matched = String(reply || '').match(/\{[\s\S]*\}/);
  if (!matched) {
    throw new Error('提取已上传《已标价工程量清单》投标总报价失败：模型未返回有效的 JSON 结果');
  }
  const parsed = JSON.parse(matched[0]);
  const val = parsed?.bid_total_amount === null ? null : Number(parsed?.bid_total_amount);
  return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null;
}

// 调用随包内置的 mutool 将 PDF 逐页渲染为 200 DPI PNG 文件并返回按页序排列的路径数组。
function renderPdfPagesWithMutool({ app, pdfPath, outputDir, signal }) {
  const mutoolPath = getBundledMutoolPath(app);
  if (!fs.existsSync(mutoolPath)) {
    throw new Error(`未找到内置 PDF 渲染工具 mutool：${mutoolPath}`);
  }
  const outputPattern = path.join(outputDir, 'page-%04d.png');
  return new Promise((resolve, reject) => {
    execFile(mutoolPath, ['draw', '-r', '200', '-o', outputPattern, pdfPath], {
      windowsHide: true,
      timeout: 5 * 60 * 1000,
      signal,
    }, (error, _stdout, stderr) => {
      if (error) {
        reject(new Error(`渲染已标价工程量清单 PDF 页面失败：${String(stderr || error.message).trim()}`));
        return;
      }
      const files = fs.readdirSync(outputDir)
        .filter(name => /^page-\d+\.png$/i.test(name))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map(name => path.join(outputDir, name));
      if (!files.length) {
        reject(new Error('已标价工程量清单 PDF 未渲染出任何有效页面'));
        return;
      }
      resolve(files);
    });
  });
}

// 将用户上传的外部《已标价工程量清单》（PDF 或 Word）落盘为正文工作区产物并提取总报价。
async function prepareUploadedPricedBoqSections({
  app,
  workspaceStore,
  aiService,
  workspaceDir,
  wordOutputDir,
  targetNodes = [],
  signal,
  onActivity,
}) {
  const sourceInfo = workspaceStore?.getPricedBoqSourceInfo?.();
  const sourceFilePath = sourceInfo?.absoluteSourcePath;
  if (!sourceInfo || !sourceFilePath || !fs.existsSync(sourceFilePath)) {
    throw new Error('未找到已上传的《已标价工程量清单》原件，请重新上传');
  }
  const markdown = String(sourceInfo.markdown || workspaceStore.readPricedBoqMarkdown?.() || '');
  onActivity?.({ message: `正在处理已上传清单《${sourceInfo.fileName}》并核验投标总报价` });
  const extractedTotalAmount = await extractUploadedBoqTotalAmount({ aiService, markdown, signal });
  signal?.throwIfAborted();

  const shortHash = crypto.createHash('sha256')
    .update(String(markdown || sourceInfo.fileName))
    .digest('hex')
    .slice(0, 8);

  if (sourceInfo.sourceKind === 'pdf') {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-priced-boq-pdf-'));
    let renderedPages = [];
    try {
      const pngPaths = await renderPdfPagesWithMutool({
        app,
        pdfPath: sourceFilePath,
        outputDir: tempDir,
        signal,
      });
      const imageDir = path.join(workspaceDir, '图片');
      fs.mkdirSync(imageDir, { recursive: true });
      renderedPages = pngPaths.map((pngPath, index) => {
        const pageNo = index + 1;
        const rawBuffer = fs.readFileSync(pngPath);
        const compressed = compressGeneratedImage(rawBuffer, 'png');
        const ext = compressed.extension || 'jpg';
        const fileName = `priced-boq-${shortHash}-p${String(pageNo).padStart(3, '0')}.${ext}`;
        fs.writeFileSync(path.join(imageDir, fileName), compressed.buffer);
        const isPortrait = Number(compressed.height) > Number(compressed.width);
        return {
          pageNo,
          assetRef: `图片/${fileName}`,
          frameSize: isPortrait ? 'tall' : 'wide',
        };
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    for (const node of targetNodes) {
      const htmlBlocks = renderedPages.map(page => [
        '<!-- yibiao:block -->',
        `<figure id="s_boq_${shortHash}_p${page.pageNo}" data-yb-generation="original" data-yb-size="${page.frameSize}" data-yb-fit="contain">`,
        `  <template data-yb-role="prompt">复用已上传《已标价工程量清单》原件第 ${page.pageNo} 页</template>`,
        `  <img alt="已标价工程量清单（第 ${page.pageNo} 页）" data-yb-asset-ref="${page.assetRef}" />`,
        `  <figcaption>已标价工程量清单（第 ${page.pageNo} 页 / 共 ${renderedPages.length} 页）</figcaption>`,
        '</figure>',
      ].join('\n'));
      const targetHtmlPath = path.join(workspaceDir, node.file);
      fs.mkdirSync(path.dirname(targetHtmlPath), { recursive: true });
      fs.writeFileSync(targetHtmlPath, `${htmlBlocks.join('\n\n')}\n`, 'utf8');
    }
  } else {
    for (const node of targetNodes) {
      const targetHtmlPath = path.join(workspaceDir, node.file);
      fs.mkdirSync(path.dirname(targetHtmlPath), { recursive: true });
      const html = [
        '<!-- yibiao:block -->',
        `<p id="s_boq_docx_${shortHash}" data-yb-uploaded-docx="true">已关联用户上传的《${sourceInfo.fileName.replace(/[<>&"]/g, '')}》Word 原件，导出时原样并入。</p>`,
      ].join('\n');
      fs.writeFileSync(targetHtmlPath, `${html}\n`, 'utf8');
      if (wordOutputDir) {
        fs.mkdirSync(wordOutputDir, { recursive: true });
        const docxTarget = path.join(wordOutputDir, `${encodeURIComponent(node.id)}.docx`);
        fs.copyFileSync(sourceFilePath, `${docxTarget}.tmp`);
        fs.renameSync(`${docxTarget}.tmp`, docxTarget);
      }
    }
  }

  return {
    uploadedSpec: {
      file_name: sourceInfo.fileName,
      source_kind: sourceInfo.sourceKind,
      extracted_markdown: markdown,
      ...(extractedTotalAmount ? { extracted_total_amount: extractedTotalAmount } : {}),
    },
  };
}

module.exports = {
  detectHasOwnCostEngineer,
  extractTenderUnpricedBoqMarkdown,
  buildUploadedPricedBoqSpec,
  extractUploadedBoqTotalAmount,
  prepareUploadedPricedBoqSections,
};
