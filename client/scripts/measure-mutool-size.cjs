// 仅首次集成时，在 Windows NSIS 或 macOS DMG 构建完成后运行。Windows 须早于 MSI 构建。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build, Platform, archFromString, getArchSuffix } = require('electron-builder');
const { build: config, version } = require('../package.json');

/** 用同一份已打包应用生成不含转换器的对照安装包，正式应用和上传目录保持原样。 */
async function measure() {
  const client = path.join(__dirname, '..');
  const release = path.join(client, config.directories.output);
  const mac = process.platform === 'darwin';
  const platform = mac ? Platform.MAC : Platform.WINDOWS;
  const arch = archFromString(process.arch);
  const suffix = getArchSuffix(arch, config[platform.buildConfigurationKey].defaultArch);
  const app = mac ? path.join(release, `mac${suffix}`, `${config.productName}.app`) : path.join(release, `win${suffix}-unpacked`);
  const resources = mac ? path.join(app, 'Contents', 'Resources') : path.join(app, 'resources');
  const converter = path.join(resources, 'mutool');
  fs.accessSync(path.join(converter, `${process.platform}-${process.arch}`, mac ? 'mutool' : 'mutool.exe'));
  const ext = mac ? 'dmg' : 'exe';
  const name = config.artifactName.replace('${version}', version).replace('${os}', platform.buildConfigurationKey)
    .replace('${arch}', process.arch).replace('${ext}', ext);
  const withTool = fs.statSync(path.join(release, name)).size;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mutool-size-'));
  try {
    const copy = path.join(temp, path.basename(app));
    const output = path.join(temp, 'output');
    fs.cpSync(app, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, filter: src => src !== converter });
    await build({
      projectDir: client,
      prepackaged: copy,
      targets: platform.createTarget(mac ? 'dmg' : 'nsis', arch),
      publish: 'never',
      config: { directories: { output }, npmRebuild: false },
    });
    const withoutTool = fs.statSync(path.join(output, name)).size;
    const message = `${name}：含转换器 ${withTool} 字节，不含转换器 ${withoutTool} 字节，增量 ${withTool - withoutTool} 字节。`;
    console.log(message);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`, 'utf8');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

measure();
