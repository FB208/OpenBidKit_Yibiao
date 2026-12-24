// 本地开发、打包和正式发布共用转换器构建入口，安装后的客户端无需下载。
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');

const VERSION = '1.28.7';
const SOURCE_URL = `https://casper.mupdf.com/downloads/archive/mupdf-${VERSION}-source.tar.gz`;
const SHA256 = '4052527c5064dc15033f8c2d842665afd409be520c9f52945ef703e5dec9d3ea';
const PATCH = path.join(__dirname, 'mutool-docx-half-points.patch');
const VENDOR = path.join(__dirname, '..', 'vendor', 'mutool');
const run = { windowsHide: true, stdio: 'inherit' };
const capture = { windowsHide: true, encoding: 'utf8' };

/** 构建 Windows x64 目标，并按实际导入表复制 VC 运行库。 */
function buildWindows(source, output) {
  const vswhere = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe');
  const vs = execFileSync(vswhere, [
    '-latest', '-products', '*', '-version', '[17.0,18.0)', '-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath', '-utf8',
  ], capture).trim();
  if (!vs) throw new Error('构建 mutool 需要 Visual Studio 2022 的 C++ 桌面开发工具');
  const project = path.join(source, 'platform/win32');
  execFileSync(path.join(vs, 'MSBuild/Current/Bin/MSBuild.exe'), [
    path.join(project, 'mupdf.sln'), '-t:mutool', '-p:Configuration=Release', '-p:Platform=x64',
    '-p:PlatformToolset=v143', '-m:4', '-verbosity:minimal',
  ], run);
  fs.copyFileSync(path.join(project, 'x64/Release/mutool.exe'), path.join(output, 'mutool.exe'));

  const versions = path.join(vs, 'VC/Auxiliary/Build');
  const tools = fs.readFileSync(path.join(versions, 'Microsoft.VCToolsVersion.v143.default.txt'), 'utf8').trim();
  const redist = fs.readFileSync(path.join(versions, 'Microsoft.VCRedistVersion.default.txt'), 'utf8').trim();
  const dumpbin = path.join(vs, 'VC/Tools/MSVC', tools, 'bin/Hostx64/x64/dumpbin.exe');
  const crt = path.join(vs, 'VC/Redist/MSVC', redist, 'x64/Microsoft.VC143.CRT');
  // 新复制的 DLL 也可能引用其他 VC 运行库。
  const files = new Set(['mutool.exe']);
  for (const file of files) {
    const imports = execFileSync(dumpbin, ['-dependents', path.join(output, file)], capture);
    for (const name of imports.match(/\b(?:msvcp|vcruntime|concrt)140\w*\.dll/gi) || []) {
      const dll = name.toLowerCase();
      if (files.has(dll)) continue;
      fs.copyFileSync(path.join(crt, dll), path.join(output, dll));
      files.add(dll);
    }
  }
}

/** 为两种 Mac 架构分别编译、链接和校验，避免复用其他架构的中间文件。 */
function buildMac(source, output, arch) {
  const cpu = arch === 'arm64' ? 'arm64' : 'x86_64';
  const out = `build/${arch}`;
  execFileSync('make', [
    '-C', source, `-j${os.availableParallelism()}`, 'build=release', 'extract=yes', 'HAVE_LIBCRYPTO=no',
    `OUT=${out}`, `XCFLAGS=-arch ${cpu}`, `XLDFLAGS=-arch ${cpu}`, `${out}/mutool`,
  ], run);
  const binary = path.join(output, 'mutool');
  fs.copyFileSync(path.join(source, out, 'mutool'), binary);
  fs.chmodSync(binary, 0o755);
  execFileSync('lipo', [binary, '-verify_arch', cpu], run);
  const libs = execFileSync('otool', ['-L', binary], capture).trim().split('\n').slice(1);
  for (const lib of libs) {
    if (!/^\s+\/(usr\/lib|System\/Library)\//.test(lib)) throw new Error(`mutool 依赖非系统动态库：${lib}`);
  }
}

/** 随包保留许可，并指明官方源码和本版本 DOCX 补丁的位置。 */
function writeLicenses(source, output) {
  fs.copyFileSync(path.join(source, 'COPYING'), path.join(output, 'COPYING'));
  const notices = ['thirdparty/libjpeg/README', 'thirdparty/freetype/docs/FTL.TXT'];
  for (const root of ['resources/fonts', 'thirdparty']) {
    for (const dir of fs.readdirSync(path.join(source, root), { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const name of fs.readdirSync(path.join(source, root, dir.name))) {
        if (/^(COPYING|LICENSE|NOTICE|OFL|leptonica-license)(\.txt)?$/i.test(name)) notices.push(`${root}/${dir.name}/${name}`);
      }
    }
  }
  const text = notices.map(name => `${name}\n${fs.readFileSync(path.join(source, name), 'utf8')}`).join('\n\n');
  fs.writeFileSync(path.join(output, 'NOTICES.txt'), text, 'utf8');
  fs.writeFileSync(path.join(output, 'SOURCE.txt'), [
    `MuPDF ${VERSION} © 2006-2026 Artifex Software, Inc. AGPL-3.0-or-later`, SOURCE_URL, `SHA-256: ${SHA256}`,
    '易标修改：将 DOCX 的普通和复杂文字字号按整数半磅输出，按 XML 1.0 合法字符集过滤 DOCX 非法字符，按 PDF 页面显示尺寸嵌入 JPEG 或 PNG 图片，保留跨页和重复引用的图片。',
    '本版本补丁和构建脚本位于安装资源 diagnosis-source/source.zip 的 client/scripts/ 目录：',
    'mutool-docx-half-points.patch、prepare-mutool.cjs。',
  ].join('\n'), 'utf8');
}

/** 按架构复用已有产物，多个架构共用一次源码下载和补丁应用。 */
function main() {
  const { values: { platform, arch } } = parseArgs({ options: {
    platform: { type: 'string', default: process.platform },
    arch: { type: 'string', default: process.arch },
  } });
  const available = platform === 'darwin' ? ['x64', 'arm64'] : ['x64'];
  const targets = arch === 'all' ? available : [arch];
  if (platform !== process.platform || !['win32', 'darwin'].includes(platform) || targets.some(cpu => !available.includes(cpu))) {
    throw new Error(`当前系统不支持构建 mutool ${platform}-${arch}`);
  }

  // 版本和源码校验值已包含在脚本中。清单放在架构目录外，不进入安装包。
  const hash = createHash('sha256').update(fs.readFileSync(__filename)).update(fs.readFileSync(PATCH)).digest('hex');
  const pending = [];
  for (const cpu of targets) {
    const key = `${platform}-${cpu}`;
    const dest = path.join(VENDOR, key);
    const manifest = path.join(VENDOR, `${key}.json`);
    const cache = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : null;
    const ready = cache?.hash === hash && cache.files.every(({ name, size }) => {
      const stat = fs.statSync(path.join(dest, name), { throwIfNoEntry: false });
      return stat?.size === size && (name !== 'mutool' || (stat.mode & 0o111) !== 0);
    });
    if (ready) console.log(`复用 MuPDF ${VERSION}：${key}`);
    else pending.push({ cpu, key, dest, manifest });
  }
  if (!pending.length) return;

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mutool-'));
  try {
    const archive = path.join(temp, 'download', 'source.tar.gz');
    const source = path.join(temp, 'src');
    fs.mkdirSync(path.dirname(archive));
    fs.mkdirSync(source);
    execFileSync('curl', ['--fail', '--location', '--silent', '--show-error', '-o', archive, SOURCE_URL], run);
    const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    if (digest !== SHA256) throw new Error(`MuPDF 源码 SHA-256 校验失败：${digest}`);
    // Git Bash 的 tar 会把 Windows 盘符当成远程主机，解压时使用相对路径。
    execFileSync('tar', ['-xzf', 'download/source.tar.gz', '-C', 'src', '--strip-components=1'], { ...run, cwd: temp });
    execFileSync('git', ['-C', source, 'apply', '--no-index', PATCH], run);
    for (const { cpu, key, dest, manifest } of pending) {
      const output = path.join(temp, key);
      fs.mkdirSync(output);
      if (platform === 'win32') buildWindows(source, output);
      else buildMac(source, output, cpu);
      writeLicenses(source, output);
      // 分发目录只有文件，逐个复制并记录清单，避免 Windows 中文路径下递归复制异常。
      fs.mkdirSync(dest, { recursive: true });
      const files = fs.readdirSync(output).map(name => {
        const file = path.join(output, name);
        fs.copyFileSync(file, path.join(dest, name));
        return { name, size: fs.statSync(file).size };
      });
      fs.writeFileSync(manifest, JSON.stringify({ hash, files }), 'utf8');
      console.log(`MuPDF ${VERSION} 构建完成：${dest}`);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

main();
