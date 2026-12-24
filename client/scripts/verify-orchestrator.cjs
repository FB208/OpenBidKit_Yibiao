const fs = require('node:fs');
const path = require('node:path');
const { CONTENT_MODES } = require('../electron/services/technicalPlanOutline.cjs');
const { getBuiltinDeclarations } = require('../electron/services/contentRules/index.cjs');

// 解析待校验的 orchestrator.wasm 文件路径。
function resolveOrchestratorWasmPath() {
  const envPath = String(process.env.YIBIAO_ORCHESTRATOR_WASM_PATH || '').trim();
  if (envPath) return path.resolve(envPath);
  return path.resolve(__dirname, '..', 'vendor', 'orchestrator', 'orchestrator.wasm');
}

// 计算客户端当前要求闭源专项指南 WASM 必须注册的分类全集。
function getRequiredGuideModes() {
  const builtinModes = new Set(getBuiltinDeclarations().categories.map(item => item.contentMode));
  return CONTENT_MODES.filter(mode => !builtinModes.has(mode));
}

// 在指定 WASM 实例上调用 get_guide_declarations 读取其实际注册的分类集合。
function readRegisteredGuideModes(mod, wasmPath) {
  const instance = new WebAssembly.Instance(mod, {});
  const wasm = instance.exports;
  const reqBytes = Buffer.from(JSON.stringify({ action: 'get_guide_declarations', payload: {} }), 'utf8');
  const inPtr = wasm.alloc(reqBytes.length);
  if (!inPtr) {
    throw new Error(`专项指南模块内存分配失败：${wasmPath}`);
  }
  let outPtr = 0;
  let outLen = 0;
  let responseText = '';
  try {
    Buffer.from(wasm.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
    const packed = BigInt.asUintN(64, wasm.invoke(inPtr, reqBytes.length));
    outPtr = Number((packed >> 32n) & 0xffffffffn);
    outLen = Number(packed & 0xffffffffn);
    if (!outPtr || !outLen) {
      throw new Error(`专项指南模块 get_guide_declarations 返回空结果：${wasmPath}`);
    }
    responseText = Buffer.from(wasm.memory.buffer, outPtr, outLen).toString('utf8');
  } finally {
    wasm.dealloc(inPtr, reqBytes.length);
    if (outPtr && outLen) wasm.dealloc(outPtr, outLen);
  }
  const parsed = JSON.parse(responseText);
  if (!parsed?.ok || !Array.isArray(parsed?.data?.declarations)) {
    throw new Error(`专项指南模块 get_guide_declarations 响应异常：${parsed?.error || responseText}`);
  }
  return new Set(parsed.data.declarations.map(item => item.contentMode).filter(Boolean));
}

// 校验闭源专项指南二进制文件存在、魔数与导出符号合法，且注册分类完整覆盖客户端所需全部专项分类。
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
  const registeredModes = readRegisteredGuideModes(mod, wasmPath);
  const requiredModes = getRequiredGuideModes();
  const missingModes = requiredModes.filter(mode => !registeredModes.has(mode));
  if (missingModes.length > 0) {
    throw new Error(
      `专项指南模块缺少客户端必需的分类规则：${missingModes.join('、')}（请先发布最新闭源专项指南资产）：${wasmPath}`,
    );
  }
  return { path: wasmPath, size: buffer.length, guideModes: [...registeredModes] };
}

if (require.main === module) {
  const info = verifyOrchestratorWasm();
  console.log(`专项指南模块校验通过：${info.path} (${(info.size / 1024).toFixed(1)} KB，已注册 ${info.guideModes.length} 类：${info.guideModes.join(', ')})`);
}

module.exports = {
  resolveOrchestratorWasmPath,
  getRequiredGuideModes,
  verifyOrchestratorWasm,
};
