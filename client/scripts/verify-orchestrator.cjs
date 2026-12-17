const fs = require('node:fs');
const path = require('node:path');

// 解析待校验的 orchestrator.wasm 文件路径。
function resolveOrchestratorWasmPath() {
  const envPath = String(process.env.YIBIAO_ORCHESTRATOR_WASM_PATH || '').trim();
  if (envPath) return path.resolve(envPath);
  return path.resolve(__dirname, '..', 'vendor', 'orchestrator', 'orchestrator.wasm');
}

// 校验闭源专项指南二进制文件存在、魔数正确且为有效 WebAssembly 模块。
function verifyOrchestratorWasm(wasmPath = resolveOrchestratorWasmPath()) {
  if (!fs.existsSync(wasmPath) || !fs.statSync(wasmPath).isFile()) {
    throw new Error(`缺少专项指南模块 orchestrator.wasm：${wasmPath}`);
  }
  const buffer = fs.readFileSync(wasmPath);
  if (
    buffer.length < 8
    || buffer[0] !== 0x00
    || buffer[1] !== 0x61
    || buffer[2] !== 0x73
    || buffer[3] !== 0x6d
  ) {
    throw new Error(`专项指南模块不是有效的 WebAssembly 二进制（魔数校验失败）：${wasmPath}`);
  }
  const mod = new WebAssembly.Module(buffer);
  const exportNames = new Set(WebAssembly.Module.exports(mod).map((item) => item.name));
  for (const required of ['memory', 'alloc', 'dealloc', 'invoke']) {
    if (!exportNames.has(required)) {
      throw new Error(`专项指南模块缺少必需导出符号 ${required}：${wasmPath}`);
    }
  }
  return { path: wasmPath, size: buffer.length };
}

if (require.main === module) {
  const info = verifyOrchestratorWasm();
  console.log(`专项指南模块校验通过：${info.path} (${(info.size / 1024).toFixed(1)} KB)`);
}

module.exports = {
  resolveOrchestratorWasmPath,
  verifyOrchestratorWasm,
};
