const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getBundledMutoolPath } = require('../../utils/paths.cjs');
const { compressGeneratedImage } = require('../../utils/imageCompression.cjs');

const TOOL_ID = 'pdf-mutool-renderer';

// 调用随包内置 mutool 将 PDF 逐页渲染为 200 DPI PNG 文件并返回按页序排列的路径数组。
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
        reject(new Error(`渲染 PDF 页面失败：${String(stderr || error.message).trim()}`));
        return;
      }
      const files = fs.readdirSync(outputDir)
        .filter(name => /^page-\d+\.png$/i.test(name))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map(name => path.join(outputDir, name));
      if (!files.length) {
        reject(new Error('PDF 未渲染出任何有效页面'));
      } else {
        resolve(files);
      }
    });
  });
}

// 将外部 PDF 逐页渲染压缩并落盘至 content-body/图片/，输出可直接传给 restricted-html-builder 的 figure_blocks。
async function executePdfMutoolRender(params = {}, { app, workspaceStore, contentBodyDir, sessionWorkspaceDir, signal }) {
  const targetBodyDir = contentBodyDir || sessionWorkspaceDir;
  const boqInfo = workspaceStore?.getPricedBoqSourceInfo?.();
  const pdfPath = params.pdf_path
    ? (path.isAbsolute(params.pdf_path) ? params.pdf_path : path.join(sessionWorkspaceDir || targetBodyDir, params.pdf_path))
    : boqInfo?.absoluteSourcePath;
  if (!pdfPath || !fs.existsSync(pdfPath)) {
    throw new Error('未找到待渲染的已上传 PDF 原件文件');
  }
  const titlePrefix = String(params.caption_prefix || boqInfo?.fileName?.replace(/\.pdf$/i, '') || '已标价工程量清单').trim();
  const shortHash = crypto.createHash('sha256').update(fs.readFileSync(pdfPath)).digest('hex').slice(0, 8);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-mutool-pdf-'));

  try {
    const pngPaths = await renderPdfPagesWithMutool({ app, pdfPath, outputDir: tempDir, signal });
    const imageDir = path.join(targetBodyDir, '图片');
    fs.mkdirSync(imageDir, { recursive: true });
    const pages = pngPaths.map((pngPath, index) => {
      const pageNo = index + 1;
      const compressed = compressGeneratedImage(fs.readFileSync(pngPath), 'png');
      const ext = compressed.extension || 'jpg';
      const fileName = `priced-boq-${shortHash}-p${String(pageNo).padStart(3, '0')}.${ext}`;
      fs.writeFileSync(path.join(imageDir, fileName), compressed.buffer);
      const frameSize = Number(compressed.height) > Number(compressed.width) ? 'tall' : 'wide';
      return {
        page_no: pageNo,
        asset_ref: `图片/${fileName}`,
        frame_size: frameSize,
        width: compressed.width,
        height: compressed.height,
      };
    });

    const figureBlocks = pages.map(page => ({
      type: 'figure',
      id: `s_boq_${shortHash}_p${page.page_no}`,
      generation: 'original',
      size: page.frame_size,
      fit: 'contain',
      prompt: `复用已上传《${titlePrefix}》原件第 ${page.page_no} 页`,
      asset_ref: page.asset_ref,
      alt: `${titlePrefix}（第 ${page.page_no} 页）`,
      caption: `${titlePrefix}（第 ${page.page_no} 页 / 共 ${pages.length} 页）`,
    }));

    return {
      page_count: pages.length,
      pages,
      figure_blocks: figureBlocks,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// 创建挂载给持久会话的外部 PDF 逐页渲染工具定义。
function createAgentTool({ Type, app, workspaceStore, contentBodyDir, sessionWorkspaceDir, signal, recordInvocation }) {
  return {
    name: TOOL_ID,
    label: '外部 PDF 原件逐页渲染转图',
    executionMode: 'sequential',
    description: '调用内置 mutool 按 200 DPI 将已上传的外部 PDF 清单原件逐页渲染为压缩图片写入 图片/ 目录，并返回可直接传给 restricted-html-builder 的 figure_blocks 数组。',
    parameters: Type.Object({
      pdf_path: Type.Optional(Type.String({ description: '可选 PDF 路径；省略时自动读取已上传的已标价工程量清单 PDF 原件' })),
      caption_prefix: Type.Optional(Type.String({ description: '可选图注标题前缀，默认使用已标价工程量清单' })),
    }, { additionalProperties: false }),
    async execute(_callId, params, toolSignal) {
      const combinedSignal = AbortSignal.any([signal, toolSignal].filter(Boolean));
      const details = await executePdfMutoolRender(params, {
        app,
        workspaceStore,
        contentBodyDir,
        sessionWorkspaceDir,
        signal: combinedSignal,
      });
      recordInvocation?.(TOOL_ID, { page_count: details.page_count });
      return {
        content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
        details,
      };
    },
  };
}

module.exports = {
  TOOL_ID,
  renderPdfPagesWithMutool,
  executePdfMutoolRender,
  createAgentTool,
};
