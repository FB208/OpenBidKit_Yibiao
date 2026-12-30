const fs = require('node:fs');
const path = require('node:path');
const { getAgentRuntimeDir } = require('../../utils/paths.cjs');
const {
  applyAgentToolEnvironment,
  ensureAgentToolEnvironment,
  getAgentWorkspaceInstructions,
} = require('../agent/agentToolEnvironment.cjs');

const PI_RUNTIME_ID = 'pi';

// 创建 Pi 独立运行目录，避免读取用户的 Pi 配置目录。
function createPiEnvironmentLayout(app) {
  const runtimeRoot = path.join(getAgentRuntimeDir(app), PI_RUNTIME_ID);
  const serviceRoot = path.join(runtimeRoot, 'service');
  const homeDir = path.join(serviceRoot, 'home');
  return {
    runtimeRoot,
    serviceRoot,
    workspaceDir: path.join(serviceRoot, 'workspace'),
    tasksRoot: path.join(runtimeRoot, 'tasks'),
    homeDir,
    agentDir: path.join(homeDir, '.pi', 'agent'),
    tempDir: path.join(serviceRoot, 'tmp'),
  };
}

// 生成 Windows PowerShell 5.1 启动前缀：移除与垫片同名的别名、统一控制台 UTF-8，文件读写默认 UTF-8。
function buildShellCommandPrefix(platform) {
  if (platform !== 'win32') return '';
  return [
    "@('cat', 'cp', 'ls', 'mkdir', 'mv', 'pwd', 'rm', 'sort') | ForEach-Object { Remove-Item -LiteralPath \"Alias:$_\" -Force -ErrorAction SilentlyContinue; Remove-Item -LiteralPath \"Function:$_\" -Force -ErrorAction SilentlyContinue }",
    '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    "$PSDefaultParameterValues['Get-Content:Encoding'] = 'utf8'",
    "$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'",
    "$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'",
    "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'",
  ].join('\n');
}

// 创建 Pi 运行所需目录和共享命令环境。
function preparePiEnvironment(app) {
  const layout = createPiEnvironmentLayout(app);
  Object.values(layout).forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
  const toolEnvironment = ensureAgentToolEnvironment({
    app,
    runtimeRoot: layout.serviceRoot,
    workspaceDir: layout.workspaceDir,
    writeInstructions: false,
  });
  const env = applyAgentToolEnvironment({
    ...process.env,
    HOME: layout.homeDir,
    USERPROFILE: layout.homeDir,
    TEMP: layout.tempDir,
    TMP: layout.tempDir,
    TMPDIR: layout.tempDir,
  }, toolEnvironment);
  const shellPath = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : '/bin/sh';
  const shellCommandPrefix = buildShellCommandPrefix(process.platform);
  return {
    layout,
    env,
    shellPath,
    shellCommandPrefix,
    toolEnvironment,
    instructions: getAgentWorkspaceInstructions(process.platform),
  };
}

module.exports = {
  buildShellCommandPrefix,
  createPiEnvironmentLayout,
  preparePiEnvironment,
};
