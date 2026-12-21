const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');
const mimeTypes = require('mime-types');
const { formatDocumentParseError, isLibreOfficeMissingError, normalizeDocumentParseError } = require('./documentParseErrors.cjs');
const { compactLogError, createDeveloperLogger, textMetrics } = require('../utils/developerLog.cjs');
const { getBundledMutoolPath, getImportedImagesDir } = require('../utils/paths.cjs');
const { copyFileToWorkspace } = require('../utils/workspaceFile.cjs');

const parserLabels = {
  local: '本地解析',
  'mineru-accurate-api': 'MinerU 精准解析 API',
  'mineru-agent-api': 'MinerU-Agent 轻量解析 API',
};

const localSupportedExtensions = new Set(['.txt', '.md', '.markdown', '.docx', '.pdf', '.doc', '.wps', '.xls', '.xlsx']);
const mineruAgentSupportedExtensions = new Set([
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.png', '.jpg', '.jpeg', '.jp2', '.webp', '.gif', '.bmp',
]);
const mineruAccurateSupportedExtensions = new Set([
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.png', '.jpg', '.jpeg', '.jp2', '.webp', '.gif', '.bmp', '.html',
]);
const duplicateCheckSupportedExtensions = new Set(['.doc', '.docx', '.wps', '.pdf', '.md', '.markdown', '.xls', '.xlsx']);
const remoteImageTimeoutMs = 10000;
const markdownImagePattern = /!\[(?<alt>[^\]]*)\]\((?<target><[^>]+>|[^)\s]+)(?<title>\s+"[^"]*")?\)/gi;
const htmlImageSrcPattern = /(<img\b[^>]*?\bsrc=["'])(?<src>[^"']+)(["'][^>]*>)/gi;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 把招标 Word 原件落到工作区；.doc/.wps 先转成 .docx。 */
async function persistTenderSourceDocx(sourcePath, destPath) {
  const input = String(sourcePath || '').trim();
  const output = String(destPath || '').trim();
  if (!input || !output) return false;
  const ext = path.extname(input).toLowerCase();
  if (ext === '.docx') {
    await copyFileToWorkspace(input, output);
  } else if (ext === '.doc' || ext === '.wps') {
    const { withLegacyWordDocxFile } = await import('./doc2markdown/convert.mjs');
    await withLegacyWordDocxFile(input, async (docxPath) => {
      await copyFileToWorkspace(docxPath, output);
    });
  } else {
    return false;
  }
  return true;
}

function getSupportedExtensions(provider) {
  if (provider === 'mineru-agent-api') {
    return mineruAgentSupportedExtensions;
  }
  if (provider === 'mineru-accurate-api') {
    return mineruAccurateSupportedExtensions;
  }
  return localSupportedExtensions;
}

function getSelectableExtensions(provider) {
  if (provider === 'local') {
    return localSupportedExtensions;
  }
  return new Set([...getSupportedExtensions(provider), ...localSupportedExtensions]);
}

function resolveFileParser(config, filePath) {
  const requestedProvider = config.components?.file_parser?.provider || 'local';
  const ext = path.extname(filePath).toLowerCase();
  const requestedSupported = getSupportedExtensions(requestedProvider).has(ext);
  if (requestedSupported) {
    return { provider: requestedProvider, requestedProvider, ext, supported: true, fallbackToLocal: false };
  }

  if (requestedProvider !== 'local' && localSupportedExtensions.has(ext)) {
    return { provider: 'local', requestedProvider, ext, supported: true, fallbackToLocal: true };
  }

  return { provider: requestedProvider, requestedProvider, ext, supported: false, fallbackToLocal: false };
}

async function summarizeFileForLog(filePath) {
  const summary = {
    file_name: path.basename(filePath || ''),
    extension: path.extname(filePath || '').toLowerCase(),
  };
  try {
    const stats = await fs.stat(filePath);
    summary.size = stats.size;
    summary.modified_at = stats.mtime.toISOString();
  } catch {
    summary.size = null;
    summary.modified_at = '';
  }
  return summary;
}

function summarizeParserForLog(parser, options = {}) {
  return {
    provider: parser.provider,
    requested_provider: parser.requestedProvider,
    extension: parser.ext,
    supported: parser.supported,
    fallback_to_local: parser.fallbackToLocal,
    preserve_images: options.preserveImages === true,
    asset_scope: String(options.assetScope || 'documents'),
  };
}

/** 将招标 PDF 的文字层回调传给本地解析器。 */
async function parseLocalDocument(filePath, options = {}) {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.txt') {
    return fs.readFile(filePath, 'utf-8');
  }

  const { convertPathToMarkdown } = await import('./doc2markdown/convert.mjs');
  return convertPathToMarkdown(filePath, {
    includeImages: options.preserveImages,
    imageResolver: options.imageResolver,
    onLegacyDocxConverted: options.onLegacyDocxConverted,
    onPdfTextLayer: options.onPdfTextLayer,
  });
}

function formatImportError(error, filePath) {
  const normalized = normalizeDocumentParseError(error, filePath);
  if (isLibreOfficeMissingError(normalized)) {
    return normalized.message;
  }

  const rawMessage = formatDocumentParseError(normalized, filePath);
  if (/Can't find end of central directory|is this a zip file/i.test(rawMessage)) {
    return '文件解析失败：该文件不是有效的 DOCX 文档，请用 Word/WPS 另存为标准 DOCX 后重试';
  }
  return `文件解析失败：${rawMessage || '未知错误'}`;
}

async function parseWithMineruAgent(filePath, options = {}) {
  const fileName = path.basename(filePath);
  const createResponse = await fetch('https://mineru.net/api/v1/agent/parse/file', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file_name: fileName,
      language: 'ch',
      enable_table: true,
      is_ocr: true,
      enable_formula: true,
    }),
  });
  const createResult = await createResponse.json();
  if (!createResponse.ok || createResult.code !== 0) {
    throw new Error(`申请 MinerU-Agent 上传链接失败：HTTP ${createResponse.status}，${JSON.stringify(createResult)}`);
  }

  const taskId = createResult.data?.task_id;
  const fileUrl = createResult.data?.file_url;
  if (!taskId || !fileUrl) {
    throw new Error(`MinerU-Agent 响应缺少 task_id/file_url：${JSON.stringify(createResult)}`);
  }

  await uploadFile(fileUrl, filePath);
  const finalResult = await pollMineruAgent(taskId, fileName);
  const markdownUrl = finalResult.data.markdown_url;
  if (!markdownUrl) {
    throw new Error('MinerU-Agent 解析完成但未返回 markdown_url');
  }
  return downloadText(markdownUrl, '下载 MinerU-Agent Markdown 失败').then((markdown) => (
    options.preserveImages
      ? rewriteMarkdownImages(markdown, options.assets, { baseUrl: markdownUrl })
      : stripMarkdownImages(markdown)
  ));
}

async function pollMineruAgent(taskId, fileName) {
  const startedAt = Date.now();
  const timeoutMs = 300000;
  const intervalMs = 3000;

  while (Date.now() - startedAt < timeoutMs) {
    const response = await fetch(`https://mineru.net/api/v1/agent/parse/${taskId}`);
    const result = await response.json();
    if (!response.ok || result.code !== 0) {
      throw new Error(`查询 MinerU-Agent 任务失败：HTTP ${response.status}，${JSON.stringify(result)}`);
    }

    const data = result.data || {};
    if (data.state === 'done') {
      return { raw: result, data };
    }
    if (data.state === 'failed') {
      throw new Error(`MinerU-Agent 解析失败：${data.err_msg || '未知错误'}${data.err_code ? ` (${data.err_code})` : ''}`);
    }
    console.log(`WAIT ${fileName}: ${data.state || 'unknown'}`);
    await sleep(intervalMs);
  }

  throw new Error(`MinerU-Agent 轮询超时，请稍后重试，task_id: ${taskId}`);
}

async function parseWithMineruAccurate(filePath, token, options = {}) {
  if (!token) {
    throw new Error('请先在设置中填写 MinerU Token');
  }

  const fileName = path.basename(filePath);
  const createResponse = await fetch('https://mineru.net/api/v4/file-urls/batch', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      files: [{ name: fileName, data_id: makeDataId(fileName), is_ocr: true }],
      model_version: 'vlm',
      language: 'ch',
      enable_table: true,
      enable_formula: true,
    }),
  });
  const createResult = await createResponse.json();
  if (!createResponse.ok || createResult.code !== 0) {
    throw new Error(`申请 MinerU 精准解析上传链接失败：HTTP ${createResponse.status}，${JSON.stringify(createResult)}`);
  }

  const batchId = createResult.data?.batch_id;
  const fileUrl = createResult.data?.file_urls?.[0];
  if (!batchId || !fileUrl) {
    throw new Error(`MinerU 精准解析响应缺少 batch_id/file_url：${JSON.stringify(createResult)}`);
  }

  await uploadFile(fileUrl, filePath);
  const finalResult = await pollMineruAccurate(token, batchId, fileName);
  const fullZipUrl = finalResult.item.full_zip_url;
  if (!fullZipUrl) {
    throw new Error('MinerU 精准解析完成但未返回 full_zip_url');
  }
  const zipBuffer = await downloadBuffer(fullZipUrl);
  return extractMarkdownFromZip(zipBuffer, options);
}

async function pollMineruAccurate(token, batchId, fileName) {
  const startedAt = Date.now();
  const timeoutMs = 600000;
  const intervalMs = 5000;

  while (Date.now() - startedAt < timeoutMs) {
    const response = await fetch(`https://mineru.net/api/v4/extract-results/batch/${batchId}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: '*/*' },
    });
    const result = await response.json();
    if (!response.ok || result.code !== 0) {
      throw new Error(`查询 MinerU 精准解析任务失败：HTTP ${response.status}，${JSON.stringify(result)}`);
    }

    const items = result.data?.extract_result || [];
    const item = items.find((candidate) => candidate.file_name === fileName) || items[0];
    if (item?.state === 'done') {
      return { raw: result, item };
    }
    if (item?.state === 'failed') {
      throw new Error(`MinerU 精准解析失败：${item.err_msg || '未知错误'}`);
    }
    console.log(`WAIT ${fileName}: ${item?.state || 'unknown'}`);
    await sleep(intervalMs);
  }

  throw new Error(`MinerU 精准解析轮询超时，请稍后重试，batch_id: ${batchId}`);
}

async function uploadFile(fileUrl, filePath) {
  const buffer = await fs.readFile(filePath);
  const response = await fetch(fileUrl, { method: 'PUT', body: buffer });
  if (!response.ok) {
    throw new Error(`文件上传失败：HTTP ${response.status}，${await response.text()}`);
  }
}

async function downloadText(url, fallbackMessage) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${fallbackMessage}：HTTP ${response.status}`);
  }
  return response.text();
}

async function downloadBuffer(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`下载 MinerU 精准解析结果失败：HTTP ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

async function extractMarkdownFromZip(zipBuffer, options = {}) {
  const zip = new AdmZip(zipBuffer);
  const entries = zip.getEntries();
  const fullMd = entries.find((entry) => /(^|[/\\])full\.md$/i.test(entry.entryName));
  const anyMd = entries.find((entry) => entry.entryName.toLowerCase().endsWith('.md'));
  const target = fullMd || anyMd;
  if (!target) {
    throw new Error('MinerU 精准解析结果 zip 中未找到 Markdown 文件');
  }
  const markdown = target.getData().toString('utf8');
  if (!options.preserveImages) {
    return stripMarkdownImages(markdown);
  }
  return rewriteMarkdownImages(markdown, options.assets, {
    zipEntries: entries,
    markdownEntryName: target.entryName,
  });
}

function makeDataId(fileName) {
  return fileName.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 96) || 'document';
}

async function createLocalFileSelection(filePath) {
  const stats = await fs.stat(filePath);
  const extension = path.extname(filePath).toLowerCase();
  return {
    id: crypto.createHash('sha1').update(filePath).digest('hex'),
    file_name: path.basename(filePath),
    file_path: filePath,
    extension,
    size: stats.size,
    modified_at: stats.mtime.toISOString(),
  };
}

function stripMarkdownImages(text) {
  return String(text || '')
    .replace(markdownImagePattern, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n');
}

function createAssetContext(app, scope = 'documents') {
  if (!app?.getPath) return null;
  const safeScope = String(scope || 'documents').replace(/[^A-Za-z0-9._-]+/g, '_') || 'documents';
  const batchId = `${safeScope}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  return {
    baseDir: path.join(getImportedImagesDir(app), batchId),
    urlPrefix: `yibiao-asset://imported-images/${encodeURIComponent(batchId)}`,
    index: 0,
  };
}

async function deleteImportedImageAssets(assets) {
  if (!assets?.baseDir) return;
  await fs.rm(assets.baseDir, { recursive: true, force: true });
}

// 导入图片的扩展名保留来源声明的图片类型，Word 导出时文件头无法识别的图片据此原样嵌入。
function imageExtensionFromMime(mime) {
  const normalized = String(mime || '').toLowerCase();
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return '.jpg';
  if (normalized.includes('png')) return '.png';
  if (normalized.includes('gif')) return '.gif';
  if (normalized.includes('bmp')) return '.bmp';
  if (normalized.includes('webp')) return '.webp';
  // Word 以 image/x-emf、image/x-wmf 声明图元文件，标准类型库未登记这两个类型的扩展名。
  if (normalized === 'image/x-emf') return '.emf';
  if (normalized === 'image/x-wmf') return '.wmf';
  const extension = normalized.startsWith('image/') && mimeTypes.extension(normalized);
  return extension ? `.${extension}` : '';
}

function imageExtensionFromPath(value) {
  const ext = path.extname(String(value || '').split(/[?#]/)[0]).toLowerCase();
  if (ext === '.jpeg') return '.jpg';
  return String(mimeTypes.lookup(ext) || '').startsWith('image/') ? ext : '';
}

async function saveImportedImage(assets, buffer, sourceName, mime) {
  if (!assets || !buffer?.length) return null;
  const ext = imageExtensionFromMime(mime) || imageExtensionFromPath(sourceName) || '.png';
  assets.index += 1;
  const fileName = `image-${String(assets.index).padStart(4, '0')}${ext}`;
  await fs.mkdir(assets.baseDir, { recursive: true });
  await fs.writeFile(path.join(assets.baseDir, fileName), buffer);
  return `${assets.urlPrefix}/${encodeURIComponent(fileName)}`;
}

function createImageResolver(assets) {
  if (!assets) return null;
  return ({ buffer, mime, sourceName }) => saveImportedImage(assets, Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer), sourceName, mime);
}

function cleanMarkdownImageTarget(target) {
  const value = String(target || '').trim();
  return value.startsWith('<') && value.endsWith('>') ? value.slice(1, -1) : value;
}

function parseDataUrl(value) {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(String(value || ''));
  if (!match) return null;
  return { mime: match[1], buffer: Buffer.from(match[2], 'base64') };
}

async function loadRemoteImage(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), remoteImageTimeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType && !/^image\//i.test(contentType)) return null;
    return { buffer: Buffer.from(await response.arrayBuffer()), mime: contentType };
  } finally {
    clearTimeout(timeout);
  }
}

function findZipEntryImage(zipEntries, imagePath, markdownEntryName) {
  let decodedPath = imagePath;
  try {
    decodedPath = decodeURIComponent(imagePath);
  } catch {
    decodedPath = imagePath;
  }
  const normalized = decodedPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const markdownDir = path.posix.dirname(String(markdownEntryName || '').replace(/\\/g, '/'));
  const candidates = [
    normalized,
    path.posix.normalize(path.posix.join(markdownDir === '.' ? '' : markdownDir, normalized)),
  ].map((item) => item.replace(/^\/+/, '').toLowerCase());
  const direct = zipEntries.find((entry) => candidates.includes(entry.entryName.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()));
  if (direct) return direct;
  const basename = path.posix.basename(normalized).toLowerCase();
  return zipEntries.find((entry) => path.posix.basename(entry.entryName.replace(/\\/g, '/')).toLowerCase() === basename);
}

function isPathInsideDirectory(baseDir, targetPath) {
  const relative = path.relative(baseDir, targetPath);
  return relative === '' || (relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

async function resolveImageToAssetUrl(source, assets, context = {}) {
  const value = cleanMarkdownImageTarget(source);
  if (!value) return null;
  if (/^yibiao-asset:\/\//i.test(value)) return value;

  const data = parseDataUrl(value);
  if (data) {
    return saveImportedImage(assets, data.buffer, 'data-image', data.mime);
  }

  if (/^https?:\/\//i.test(value) || context.baseUrl) {
    try {
      const url = /^https?:\/\//i.test(value) ? value : new URL(value, context.baseUrl).toString();
      const loaded = await loadRemoteImage(url);
      if (loaded) {
        return saveImportedImage(assets, loaded.buffer, url, loaded.mime);
      }
    } catch {
      return null;
    }
  }

  if (context.zipEntries) {
    const entry = findZipEntryImage(context.zipEntries, value, context.markdownEntryName);
    if (entry && !entry.isDirectory) {
      return saveImportedImage(assets, entry.getData(), entry.entryName, '');
    }
  }

  if (context.localBaseDir && !/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    try {
      let decodedValue = value;
      try {
        decodedValue = decodeURIComponent(value);
      } catch {
        decodedValue = value;
      }
      if (path.isAbsolute(decodedValue)) {
        return null;
      }
      const baseDir = path.resolve(context.localBaseDir);
      const localPath = path.resolve(baseDir, decodedValue);
      if (!isPathInsideDirectory(baseDir, localPath)) {
        return null;
      }
      const buffer = await fs.readFile(localPath);
      return saveImportedImage(assets, buffer, localPath, '');
    } catch {
      return null;
    }
  }

  return null;
}

async function rewriteMarkdownImages(markdown, assets, context = {}) {
  let result = await replaceMatchesAsync(String(markdown || ''), markdownImagePattern, async (match) => {
    const nextUrl = await resolveImageToAssetUrl(match.groups?.target || '', assets, context);
    const alt = match.groups?.alt || '';
    const title = match.groups?.title || '';
    return nextUrl ? `![${alt}](${nextUrl}${title})` : '';
  });

  result = await replaceMatchesAsync(result, htmlImageSrcPattern, async (match) => {
    const nextUrl = await resolveImageToAssetUrl(match.groups?.src || '', assets, context);
    return nextUrl ? `${match[1]}${nextUrl}${match[3]}` : '';
  });
  return result;
}

async function replaceMatchesAsync(text, pattern, createReplacement) {
  const matches = [...String(text || '').matchAll(pattern)];
  if (!matches.length) return text;

  const parts = [];
  let lastIndex = 0;
  for (const match of matches) {
    const index = match.index ?? 0;
    parts.push(text.slice(lastIndex, index));
    parts.push(await createReplacement(match));
    lastIndex = index + match[0].length;
  }
  parts.push(text.slice(lastIndex));
  return parts.join('');
}

// 按当前解析器配置解析文档并记录诊断过程。
async function parseDocumentWithConfig(app, filePath, config, options = {}) {
  const startedAt = Date.now();
  const parser = resolveFileParser(config, filePath);
  const developerLogger = createDeveloperLogger({
    app,
    moduleName: 'file-parser',
    name: path.basename(filePath || 'document'),
    meta: summarizeParserForLog(parser, options),
  });
  developerLogger.write('file.parse.started', {
    file: await summarizeFileForLog(filePath),
    parser: summarizeParserForLog(parser, options),
  });
  if (!parser.supported) {
    const error = new Error(`当前${parserLabels[parser.requestedProvider] || '解析方式'}不支持该文件格式`);
    developerLogger.write('file.parse.error', {
      duration_ms: Date.now() - startedAt,
      parser: summarizeParserForLog(parser, options),
      error: compactLogError(error),
    });
    throw error;
  }
  const provider = parser.provider;
  const preserveImages = options.preserveImages === true;
  const assets = preserveImages ? createAssetContext(app, options.assetScope || 'documents') : null;
  const parseOptions = {
    preserveImages,
    assets,
    imageResolver: createImageResolver(assets),
    onLegacyDocxConverted: options.onLegacyDocxConverted,
    onPdfTextLayer: options.onPdfTextLayer,
  };
  let markdown = '';
  try {
    if (options.onPdfTextLayer && provider !== 'local') {
      const { readPdfTextLayer } = await import('./doc2markdown/convert.mjs');
      options.onPdfTextLayer(await readPdfTextLayer(filePath));
    }
    if (provider === 'mineru-agent-api') {
      markdown = await parseWithMineruAgent(filePath, parseOptions);
    } else if (provider === 'mineru-accurate-api') {
      markdown = await parseWithMineruAccurate(filePath, config.components?.file_parser?.mineru_token || '', parseOptions);
    } else {
      markdown = await parseLocalDocument(filePath, parseOptions);
      markdown = preserveImages ? await rewriteMarkdownImages(markdown, assets, { localBaseDir: path.dirname(filePath) }) : stripMarkdownImages(markdown);
    }
  } catch (error) {
    await deleteImportedImageAssets(assets).catch(() => undefined);
    developerLogger.write('file.parse.error', {
      duration_ms: Date.now() - startedAt,
      parser: summarizeParserForLog(parser, options),
      asset_count: assets?.index || 0,
      error: compactLogError(error),
    });
    throw normalizeDocumentParseError(error, filePath);
  }
  const result = preserveImages ? markdown : stripMarkdownImages(markdown);
  developerLogger.write('file.parse.completed', {
    duration_ms: Date.now() - startedAt,
    parser: summarizeParserForLog(parser, options),
    asset_count: assets?.index || 0,
    markdown_metrics: textMetrics(result),
  });
  return result;
}

function createFileService({ app, configStore } = {}) {
  // 延迟加载 Electron dialog，避免纯 Node/utilityProcess 复用文档解析能力时受主进程模块限制。
  const { dialog } = require('electron');
  /** 拖拽上传等场景直接给定文件路径时跳过系统选择弹窗 */
  function normalizeProvidedFilePaths(filePaths) {
    if (!Array.isArray(filePaths)) return [];
    return filePaths.map((item) => String(item || '').trim()).filter(Boolean);
  }

  // 逐份解析，只有招标 PDF 需要记录原始文字层。
  async function importTechnicalPlanDocument(documentLabel = '招标文件', options = {}) {
    const label = String(documentLabel || '招标文件').trim() || '招标文件';
    const multiple = options?.multiple === true;
    const config = configStore ? configStore.load() : { components: { file_parser: { provider: 'local' } } };
    const provider = config.components?.file_parser?.provider || 'local';
    const providerExtensions = getSelectableExtensions(provider);
    const allowedExtensionList = Array.isArray(options?.allowedExtensions)
      ? options.allowedExtensions.map((ext) => String(ext || '').trim().toLowerCase()).filter(Boolean)
      : null;
    const supportedExtensions = allowedExtensionList
      ? new Set(allowedExtensionList.filter((ext) => providerExtensions.has(ext) || ['.pdf', '.docx', '.doc'].includes(ext)))
      : providerExtensions;
    let selectedPaths = normalizeProvidedFilePaths(options?.filePaths);
    if (!multiple && selectedPaths.length > 1) {
      selectedPaths = selectedPaths.slice(0, 1);
    }
    if (!selectedPaths.length) {
      const result = await dialog.showOpenDialog({
        title: `选择${label}`,
        properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
        filters: [
          { name: allowedExtensionList ? label : (parserLabels[provider] || label), extensions: [...supportedExtensions].map((item) => item.slice(1)) },
          ...(allowedExtensionList ? [] : [{ name: '所有文件', extensions: ['*'] }]),
        ],
      });

      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, message: '已取消选择' };
      }
      selectedPaths = result.filePaths;
    }

    const parsedDocuments = [];
    const errors = [];
    for (const filePath of selectedPaths) {
      const ext = path.extname(filePath).toLowerCase();
      const parser = resolveFileParser(config, filePath);
      if (!supportedExtensions.has(ext)) {
        const allowedHint = allowedExtensionList
          ? `仅支持 ${[...supportedExtensions].map((item) => item.slice(1).toUpperCase()).join(' / ')} 格式`
          : `当前${parserLabels[provider] || '解析方式'}不支持该文件格式`;
        errors.push(`${path.basename(filePath)}：${allowedHint}`);
        continue;
      }

      let pdfHasTextLayer;
      let fileContent = '';
      try {
        const assetHash = crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 12);
        fileContent = (await parseDocumentWithConfig(app, filePath, config, {
          assetScope: `${options?.assetScopePrefix || 'technical-plan'}-${assetHash}`,
          preserveImages: options.preserveImages === true,
          onPdfTextLayer: options.tender && ext === '.pdf' ? (present) => { pdfHasTextLayer = present; } : undefined,
        })).trim();
      } catch (error) {
        errors.push(`${path.basename(filePath)}：${formatImportError(error, filePath)}`);
        continue;
      }

      if (!fileContent) {
        errors.push(`${path.basename(filePath)}：未提取到有效 Markdown 内容，请检查文件内容`);
        continue;
      }

      parsedDocuments.push({
        pdfHasTextLayer,
        file_content: fileContent,
        file_name: path.basename(filePath),
        source_path: filePath,
        parser_provider: parser.provider,
        parser_label: parserLabels[parser.provider] || '本地解析',
        fallback_to_local: Boolean(parser.fallbackToLocal),
      });
    }

    if (!parsedDocuments.length) {
      return { success: false, message: (options.tender ? errors.join('；') : errors[0]) || '未提取到有效 Markdown 内容，请检查文件内容', documents: [] };
    }

    const fallbackToLocal = parsedDocuments.some((item) => item.fallback_to_local);
    const messageParts = [multiple ? `文件解析完成，共 ${parsedDocuments.length} 份` : '文件解析完成'];
    if (fallbackToLocal) messageParts.push('当前格式已自动使用本地解析');
    if (errors.length) messageParts.push(`失败 ${errors.length} 份`);
    const first = parsedDocuments[0];

    return {
      success: true,
      message: messageParts.join('，'),
      file_content: first.file_content,
      file_name: first.file_name,
      parser_provider: first.parser_provider,
      parser_label: first.parser_label,
      documents: parsedDocuments,
      errors,
    };
  }

  return {
    // 选择和拖入招标文件共用此入口。
    async importDocument(options = {}) {
      return importTechnicalPlanDocument('招标文件', { ...options, tender: true });
    },

    // 转换错误交给整批导入处理，保留原文件名和程序错误。
    async convertTenderPdf(source, output) {
      const { convertTenderPdfToDocx } = await import('./doc2markdown/convert.mjs');
      try {
        await convertTenderPdfToDocx(getBundledMutoolPath(app), source, output);
      } catch (error) {
        throw new Error(`${path.basename(source)}：PDF 转 Word 失败：${error.message}`, { cause: error });
      }
    },

    persistTenderSourceDocx,

    importTechnicalPlanDocument,

    async importRejectionCheckDocument(role = 'tender', filePaths) {
      const documentRole = role === 'bid' ? 'bid' : 'tender';
      const documentLabel = documentRole === 'bid' ? '投标文件' : '招标文件';
      const config = configStore ? configStore.load() : { components: { file_parser: { provider: 'local' } } };
      const provider = config.components?.file_parser?.provider || 'local';
      const supportedExtensions = getSelectableExtensions(provider);
      const multiple = documentRole === 'bid' || documentRole === 'tender';
      let selectedPaths = normalizeProvidedFilePaths(filePaths);
      if (!selectedPaths.length) {
        const result = await dialog.showOpenDialog({
          title: `选择${documentLabel}`,
          properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
          filters: [
            { name: parserLabels[provider] || documentLabel, extensions: [...supportedExtensions].map((item) => item.slice(1)) },
            { name: '所有文件', extensions: ['*'] },
          ],
        });

        if (result.canceled || result.filePaths.length === 0) {
          return { success: false, message: '已取消选择' };
        }
        selectedPaths = result.filePaths;
      }

      const parsedDocuments = [];
      const errors = [];
      for (const filePath of selectedPaths) {
        const ext = path.extname(filePath).toLowerCase();
        const parser = resolveFileParser(config, filePath);
        if (!supportedExtensions.has(ext)) {
          errors.push(`${path.basename(filePath)}：当前${parserLabels[provider] || '解析方式'}不支持该文件格式`);
          continue;
        }

        let fileContent = '';
        try {
          const assetHash = crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 12);
          fileContent = (await parseDocumentWithConfig(app, filePath, config, { assetScope: `rejection-check-${documentRole}-${assetHash}`, preserveImages: false })).trim();
        } catch (error) {
          errors.push(`${path.basename(filePath)}：${formatImportError(error, filePath)}`);
          continue;
        }

        if (!fileContent) {
          errors.push(`${path.basename(filePath)}：未提取到有效 Markdown 内容，请检查文件内容`);
          continue;
        }

        parsedDocuments.push({
          file_content: fileContent,
          file_name: path.basename(filePath),
          parser_provider: parser.provider,
          parser_label: parserLabels[parser.provider] || '本地解析',
          fallback_to_local: Boolean(parser.fallbackToLocal),
        });
      }

      if (!parsedDocuments.length) {
        return {
          success: false,
          message: errors[0] || '未提取到有效 Markdown 内容，请检查文件内容',
          documents: [],
        };
      }

      const fallbackToLocal = parsedDocuments.some((item) => item.fallback_to_local);
      const messageParts = [multiple ? `文件解析完成，共 ${parsedDocuments.length} 份` : '文件解析完成'];
      if (fallbackToLocal) messageParts.push('当前格式已自动使用本地解析');
      if (errors.length) messageParts.push(`失败 ${errors.length} 份`);
      return {
        success: true,
        message: messageParts.join('，'),
        file_content: parsedDocuments[0].file_content,
        file_name: parsedDocuments[0].file_name,
        parser_provider: parsedDocuments[0].parser_provider,
        parser_label: parsedDocuments[0].parser_label,
        documents: parsedDocuments,
        errors,
      };
    },

    async selectDuplicateCheckFiles(options = {}) {
      const multiple = options?.multiple !== false;
      const title = String(options?.title || '').trim() || (multiple ? '选择投标文件' : '选择招标文件');
      let selectedPaths = normalizeProvidedFilePaths(options?.filePaths);
      if (!multiple && selectedPaths.length > 1) {
        selectedPaths = selectedPaths.slice(0, 1);
      }
      if (!selectedPaths.length) {
        const result = await dialog.showOpenDialog({
          title,
          properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
          filters: [
            { name: '标书文档', extensions: [...duplicateCheckSupportedExtensions].map((item) => item.slice(1)) },
            { name: '所有文件', extensions: ['*'] },
          ],
        });

        if (result.canceled || result.filePaths.length === 0) {
          return { success: false, message: '已取消选择', files: [] };
        }
        selectedPaths = result.filePaths;
      }

      const supportedPaths = selectedPaths.filter((filePath) => duplicateCheckSupportedExtensions.has(path.extname(filePath).toLowerCase()));
      if (!supportedPaths.length) {
        return { success: false, message: '未选择支持的文件类型', files: [] };
      }

      const files = await Promise.all(supportedPaths.map(createLocalFileSelection));
      return {
        success: true,
        message: `已选择 ${files.length} 个文件`,
        files,
      };
    },

    /** 暗标格式提取用的招标文件：只选择，解析放到后台任务里做。 */
    async selectBlindCheckTenderFile() {
      const config = configStore ? configStore.load() : { components: { file_parser: { provider: 'local' } } };
      const provider = config.components?.file_parser?.provider || 'local';
      const supportedExtensions = getSelectableExtensions(provider);
      const result = await dialog.showOpenDialog({
        title: '选择招标文件',
        properties: ['openFile'],
        filters: [
          { name: parserLabels[provider] || '招标文件', extensions: [...supportedExtensions].map((item) => item.slice(1)) },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, message: '已取消选择', files: [] };
      }
      if (!supportedExtensions.has(path.extname(result.filePaths[0]).toLowerCase())) {
        return { success: false, message: `当前${parserLabels[provider] || '解析方式'}不支持该文件格式`, files: [] };
      }
      return { success: true, message: '已选择 1 个文件', files: [await createLocalFileSelection(result.filePaths[0])] };
    },

    /** 按当前解析配置把招标文件转成 Markdown，不保留图片。 */
    async parseBlindCheckTender(filePath) {
      const config = configStore ? configStore.load() : { components: { file_parser: { provider: 'local' } } };
      const parser = resolveFileParser(config, filePath);
      const assetHash = crypto.createHash('sha1').update(String(filePath)).digest('hex').slice(0, 12);
      let content = '';
      try {
        content = (await parseDocumentWithConfig(app, filePath, config, { assetScope: `blind-check-tender-${assetHash}`, preserveImages: false })).trim();
      } catch (error) {
        throw new Error(`${path.basename(filePath)}：${formatImportError(error, filePath)}`);
      }
      if (!content) throw new Error(`${path.basename(filePath)}：未提取到有效文字，请检查文件内容`);
      return { fileName: path.basename(filePath), content, parserLabel: parserLabels[parser.provider] || '本地解析' };
    },

    /** 暗标合规检查只接受 .docx：.doc/.wps 转换会改变格式，检查结果就不准了。 */
    async selectBlindCheckFile(options = {}) {
      let selectedPaths = normalizeProvidedFilePaths(options?.filePaths).slice(0, 1);
      if (!selectedPaths.length) {
        const result = await dialog.showOpenDialog({
          title: '选择需要检查的投标文件',
          properties: ['openFile'],
          filters: [{ name: 'Word 文档', extensions: ['docx'] }],
        });
        if (result.canceled || result.filePaths.length === 0) {
          return { success: false, message: '已取消选择', files: [] };
        }
        selectedPaths = result.filePaths.slice(0, 1);
      }
      if (path.extname(selectedPaths[0]).toLowerCase() !== '.docx') {
        return { success: false, message: '暗标合规检查仅支持 .docx，请先在 Word / WPS 中另存为 .docx', files: [] };
      }
      return { success: true, message: '已选择 1 个文件', files: [await createLocalFileSelection(selectedPaths[0])] };
    },
  };
}

module.exports = {
  createFileService,
  parseDocumentWithConfig,
  resolveFileParser,
};
