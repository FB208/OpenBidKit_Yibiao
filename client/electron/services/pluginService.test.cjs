const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const Module = require('node:module');
const { PassThrough } = require('node:stream');

// electron / adm-zip 在纯 Node 下不可用，也和下载逻辑无关，这里只替换它们
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return { BrowserWindow: class {} };
  if (request === 'adm-zip') return class {};
  return realLoad.call(this, request, ...rest);
};
const pluginService = require('./pluginService.cjs');
Module._load = realLoad;

function withFakeHttps(body) {
  const realGet = https.get;
  https.get = (url, cb) => {
    const req = new PassThrough();
    process.nextTick(() => {
      const res = new PassThrough();
      res.statusCode = 200;
      cb(res);
      res.end(body);
    });
    return req;
  };
  return () => { https.get = realGet; };
}

test('downloadPlugin: 写入失败时 reject，而不是抛出未捕获异常', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-plugin-test-'));
  const restore = withFakeHttps('zip-bytes');
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    pluginService.app = { getPath: () => tmp };
    // 目标 zip 路径被一个目录占用，createWriteStream 会触发 EISDIR 的 'error'
    fs.mkdirSync(path.join(tmp, 'yibiao-plugins', 'plugin.zip'), { recursive: true });

    await assert.rejects(
      pluginService.downloadPlugin('https://example.com/releases/plugin.zip'),
      (err) => err.code === 'EISDIR',
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(uncaught.map((e) => e.code), []);
  } finally {
    process.off('uncaughtException', onUncaught);
    restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('downloadPlugin: 正常下载写出文件并返回路径', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-plugin-test-'));
  const restore = withFakeHttps('zip-bytes');
  try {
    pluginService.app = { getPath: () => tmp };
    const zipPath = await pluginService.downloadPlugin('https://example.com/releases/plugin.zip');
    assert.equal(fs.readFileSync(zipPath, 'utf8'), 'zip-bytes');
  } finally {
    restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('downloadPlugin: 写入失败时中止仍在进行的 HTTP 传输', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-plugin-test-'));
  const realGet = https.get;
  let response;
  https.get = (url, cb) => {
    const req = new PassThrough();
    process.nextTick(() => {
      response = new PassThrough();
      response.statusCode = 200;
      cb(response);
      // 不调用 end()：模拟大文件仍在传输
      response.write('partial');
    });
    return req;
  };
  try {
    pluginService.app = { getPath: () => tmp };
    fs.mkdirSync(path.join(tmp, 'yibiao-plugins', 'plugin.zip'), { recursive: true });
    await assert.rejects(
      pluginService.downloadPlugin('https://example.com/releases/plugin.zip'),
      (err) => err.code === 'EISDIR',
    );
    assert.equal(response.destroyed, true);
  } finally {
    https.get = realGet;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('downloadPlugin: 响应头到达前写入失败时中止请求，并丢弃迟到的响应', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-plugin-test-'));
  const realGet = https.get;
  const requests = [];
  let deliver;
  https.get = (url, cb) => {
    const req = new PassThrough();
    requests.push(req);
    deliver = cb;
    return req;
  };
  try {
    pluginService.app = { getPath: () => tmp };
    fs.mkdirSync(path.join(tmp, 'yibiao-plugins', 'plugin.zip'), { recursive: true });
    await assert.rejects(
      pluginService.downloadPlugin('https://example.com/releases/plugin.zip'),
      (err) => err.code === 'EISDIR',
    );
    assert.equal(requests[0].destroyed, true);

    const late = new PassThrough();
    late.statusCode = 302;
    late.headers = { location: 'https://example.com/elsewhere.zip' };
    deliver(late);
    assert.equal(late.destroyed, true);
    assert.equal(requests.length, 1);
  } finally {
    https.get = realGet;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('downloadPlugin: 跟随重定向时关闭原响应，不再继续接收其响应体', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-plugin-test-'));
  const realGet = https.get;
  const responses = [];
  https.get = (url, cb) => {
    const req = new PassThrough();
    process.nextTick(() => {
      const res = new PassThrough();
      responses.push(res);
      if (responses.length === 1) {
        res.statusCode = 302;
        res.headers = { location: 'https://cdn.example.com/plugin.zip' };
        cb(res);
        // 不调用 end()：模拟重定向响应体仍在传输
        res.write('redirecting');
      } else {
        res.statusCode = 200;
        cb(res);
        res.end('zip-bytes');
      }
    });
    return req;
  };
  try {
    pluginService.app = { getPath: () => tmp };
    const zipPath = await pluginService.downloadPlugin('https://example.com/releases/plugin.zip');
    assert.equal(fs.readFileSync(zipPath, 'utf8'), 'zip-bytes');
    assert.equal(responses[0].destroyed, true);
  } finally {
    https.get = realGet;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
