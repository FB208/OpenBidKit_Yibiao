const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { pipeline } = require('node:stream');

const MAX_REDIRECTS = 5;

function requestModuleForUrl(url) {
  if (url.protocol === 'https:') return https;
  if (url.protocol === 'http:') return http;
  throw new Error(`不支持的下载地址协议：${url.protocol}`);
}

/**
 * 下载文件到指定路径：先写临时文件，完成后替换目标文件。
 * options.expectedSize 大于 0 时校验大小；onProgress 收到 0-100 的百分比；
 * label 是错误文案里的文件称呼，incompleteMessage 可覆盖大小不符时的提示。
 */
function downloadFile(url, destinationPath, options = {}, redirectCount = 0) {
  const { expectedSize = 0, onProgress, label = '文件' } = options;
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      reject(new Error(`${label}下载地址无效`));
      return;
    }

    let settled = false;
    let tempPath = '';
    let activeResponse = null;
    let activeOutput = null;
    let request = null;

    const removeTempFile = () => {
      if (!tempPath) return;
      const target = tempPath;
      tempPath = '';
      try { fs.rmSync(target, { force: true }); } catch {}
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      activeResponse?.destroy();
      request?.destroy();
      if (activeOutput && !activeOutput.closed) {
        activeOutput.once('close', removeTempFile);
        activeOutput.destroy();
      } else {
        removeTempFile();
      }
      reject(error);
    };

    try {
      fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
      request = requestModuleForUrl(parsedUrl).get(parsedUrl, { headers: { 'User-Agent': 'yibiao-client' } }, (response) => {
        if (settled) {
          response.destroy();
          return;
        }

        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.destroy();
          if (redirectCount >= MAX_REDIRECTS) {
            fail(new Error(`${label}下载重定向次数过多`));
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(response.headers.location, parsedUrl).toString();
          } catch (error) {
            fail(error);
            return;
          }
          settled = true;
          downloadFile(nextUrl, destinationPath, options, redirectCount + 1)
            .then(resolve, reject);
          return;
        }

        if (response.statusCode < 200 || response.statusCode >= 300) {
          response.destroy();
          fail(new Error(`${label}下载失败：${response.statusCode}`));
          return;
        }

        activeResponse = response;
        tempPath = `${destinationPath}.${process.pid}.${Date.now()}.tmp`;
        const output = fs.createWriteStream(tempPath);
        activeOutput = output;
        const total = Number(response.headers['content-length'] || expectedSize || 0);
        let downloaded = 0;

        response.on('data', (chunk) => {
          downloaded += chunk.length;
          if (total > 0) {
            onProgress?.(Math.max(0, Math.min(100, (downloaded / total) * 100)));
          }
        });

        pipeline(response, output, (pipelineError) => {
          if (pipelineError) {
            fail(pipelineError);
            return;
          }
          if (settled) return;

          try {
            fs.rmSync(destinationPath, { force: true });
            fs.renameSync(tempPath, destinationPath);
            tempPath = '';
            if (expectedSize && fs.statSync(destinationPath).size !== expectedSize) {
              fs.rmSync(destinationPath, { force: true });
              throw new Error(options.incompleteMessage || `${label}下载不完整，请重试`);
            }
            onProgress?.(100);
            settled = true;
            resolve(destinationPath);
          } catch (error) {
            fail(error);
          }
        });
      });
    } catch (error) {
      fail(error);
      return;
    }

    request.on('error', fail);
    request.setTimeout(60000, () => {
      request.destroy(new Error(`下载${label}超时`));
    });
  });
}

module.exports = { downloadFile };
