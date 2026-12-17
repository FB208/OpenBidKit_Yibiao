const fs = require('node:fs');
const path = require('node:path');

let cachedRuntime = null;

// 判断当前是否运行在已打包的 Electron 客户端内。
function isPackagedApp() {
  if (typeof process.resourcesPath !== 'string' || !process.resourcesPath) return false;
  if (process.defaultApp) return false;
  const execName = path.basename(process.execPath || '').toLowerCase();
  if (execName === 'node' || execName === 'node.exe' || execName === 'electron' || execName === 'electron.exe') {
    return false;
  }
  return true;
}

// 解析运行时闭源专项指南 orchestrator.wasm 文件路径。
function getOrchestratorWasmPath() {
  if (isPackagedApp()) {
    return path.join(process.resourcesPath, 'orchestrator', 'orchestrator.wasm');
  }
  const envPath = String(process.env.YIBIAO_ORCHESTRATOR_WASM_PATH || '').trim();
  if (envPath) return path.resolve(envPath);
  return path.resolve(__dirname, '..', '..', 'vendor', 'orchestrator', 'orchestrator.wasm');
}

// 同步加载并实例化 orchestrator.wasm，缺失或非法时直接抛错（不做降级兜底）。
function loadOrchestratorInstance() {
  const wasmPath = getOrchestratorWasmPath();
  if (cachedRuntime && cachedRuntime.wasmPath === wasmPath) {
    return cachedRuntime.exports;
  }
  if (!fs.existsSync(wasmPath) || !fs.statSync(wasmPath).isFile()) {
    throw new Error(`缺少专项指南模块 orchestrator.wasm：${wasmPath}`);
  }
  const bytes = fs.readFileSync(wasmPath);
  if (
    bytes.length < 8
    || bytes[0] !== 0x00
    || bytes[1] !== 0x61
    || bytes[2] !== 0x73
    || bytes[3] !== 0x6d
  ) {
    throw new Error(`专项指南模块不是有效的 WebAssembly 文件：${wasmPath}`);
  }
  const wasmModule = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(wasmModule, {});
  const exports = instance.exports;
  for (const symbol of ['memory', 'alloc', 'dealloc', 'invoke']) {
    if (!exports[symbol]) {
      throw new Error(`专项指南模块缺少必需导出符号 ${symbol}：${wasmPath}`);
    }
  }
  cachedRuntime = { wasmPath, exports };
  return exports;
}

// 重置内存缓存（供定向自检脚本切换环境变量测试缺失 .wasm 报错行为）。
function resetOrchestratorCache() {
  cachedRuntime = null;
}

// 通过 C-ABI 同步调用闭源专项指南动作，自动管理 WASM 线性内存分配与释放。
function invokeOrchestrator(action, payload = {}) {
  const wasm = loadOrchestratorInstance();
  const requestBytes = Buffer.from(JSON.stringify({ action, payload }), 'utf8');
  const inLen = requestBytes.length;
  const inPtr = wasm.alloc(inLen);
  if (!inPtr && inLen > 0) {
    throw new Error('专项指南模块内存分配失败');
  }

  let outPtr = 0;
  let outLen = 0;
  let responseText = '';
  try {
    if (inLen > 0) {
      Buffer.from(wasm.memory.buffer, inPtr, inLen).set(requestBytes);
    }
    const packed = BigInt.asUintN(64, wasm.invoke(inPtr, inLen));
    outPtr = Number((packed >> 32n) & 0xffffffffn);
    outLen = Number(packed & 0xffffffffn);
    if (!outPtr || !outLen) {
      throw new Error(`专项指南模块调用 ${action} 返回空结果`);
    }
    responseText = Buffer.from(wasm.memory.buffer, outPtr, outLen).toString('utf8');
  } finally {
    if (inPtr && inLen > 0) wasm.dealloc(inPtr, inLen);
    if (outPtr && outLen > 0) wasm.dealloc(outPtr, outLen);
  }

  const parsed = JSON.parse(responseText);
  if (!parsed?.ok) {
    throw new Error(parsed?.error || `专项指南动作 ${action} 执行失败`);
  }
  return parsed.data;
}

// 正文生成启动时排定各目录分类的串并行执行批次。
function startSchedule(payload) {
  return invokeOrchestrator('start_schedule', payload);
}

// 获取闭源专项分类的执行方案（支持一次请求多类）。
function getExecutionPlan(payload) {
  return invokeOrchestrator('get_execution_plan', payload);
}

// 提交某分类执行结果，执行分级校验并推进下一批次。
function submitExecutionResult(payload) {
  return invokeOrchestrator('submit_execution_result', payload);
}

module.exports = {
  getOrchestratorWasmPath,
  resetOrchestratorCache,
  invokeOrchestrator,
  startSchedule,
  getExecutionPlan,
  submitExecutionResult,
};
