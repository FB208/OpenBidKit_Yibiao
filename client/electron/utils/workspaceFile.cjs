const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { clearReadonlyDeep } = require('./forceRemove.cjs');

/** 异步复制文件到工作区：自动建目录，覆盖前与复制后均去掉只读属性，避免 Windows 继承源文件只读位导致后续写入或删除报 EPERM。 */
async function copyFileToWorkspace(sourcePath, destPath) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) await fsp.chmod(destPath, 0o666);
  await fsp.copyFile(sourcePath, destPath);
  await fsp.chmod(destPath, 0o666);
}

/** 同步复制文件到工作区：自动建目录，覆盖前与复制后均去掉只读属性。 */
function copyFileToWorkspaceSync(sourcePath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  if (fs.existsSync(destPath)) fs.chmodSync(destPath, 0o666);
  fs.copyFileSync(sourcePath, destPath);
  fs.chmodSync(destPath, 0o666);
}

/** 删除工作区内的文件或目录：先递归清掉只读属性再删除，兼容此前遗留的只读副本。 */
function removeWorkspaceEntrySync(targetPath) {
  clearReadonlyDeep(targetPath);
  fs.rmSync(targetPath, { recursive: true, force: true });
}

module.exports = {
  copyFileToWorkspace,
  copyFileToWorkspaceSync,
  removeWorkspaceEntrySync,
};
