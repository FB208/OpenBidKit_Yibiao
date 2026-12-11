const { execFile } = require('node:child_process');

function execFileUtf8(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 20000,
      ...options,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function normalizeFontName(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function addFontName(target, value) {
  const name = normalizeFontName(value);
  if (!name) return;
  target.add(name);
}

const HAS_CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/** 字体名称排序：含汉字的字体排在前面，组内按简体中文习惯排序。 */
function sortFontNames(fonts) {
  return Array.from(fonts).sort((a, b) => {
    const aRank = HAS_CJK_RE.test(a) ? 0 : 1;
    const bRank = HAS_CJK_RE.test(b) ? 0 : 1;
    if (aRank !== bRank) return aRank - bRank;
    return a.localeCompare(b, 'zh-Hans-CN');
  });
}

/** 读取 Windows 已安装字体：GDI+ 取简体中文名，并用 DirectWrite 补齐 OTF 与用户目录字体。 */
async function listWindowsFonts() {
  const script = [
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Drawing',
    'Add-Type -AssemblyName PresentationCore',
    "$set = New-Object 'System.Collections.Generic.HashSet[string]'",
    '(New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $n = $_.GetName(2052); if ($n) { [void]$set.Add($n) } }',
    "$langs = @('zh-cn','zh-hans','zh-tw','zh-hk','en-us') | ForEach-Object { [System.Windows.Markup.XmlLanguage]::GetLanguage($_) }",
    "$ignore = @('Global User Interface','Global Monospace','Global Sans Serif','Global Serif')",
    '$wpfList = New-Object System.Collections.ArrayList',
    '[void]$wpfList.AddRange([System.Windows.Media.Fonts]::SystemFontFamilies)',
    "$userDir = Join-Path $env:LOCALAPPDATA 'Microsoft\\Windows\\Fonts'",
    'if (Test-Path $userDir) { [void]$wpfList.AddRange([System.Windows.Media.Fonts]::GetFontFamilies($userDir)) }',
    'foreach ($fam in $wpfList) { $picked = $null; foreach ($l in $langs) { $v = $null; if ($fam.FamilyNames.TryGetValue($l, [ref]$v) -and $v) { $picked = $v; break } }; if (-not $picked) { foreach ($v in $fam.FamilyNames.Values) { if ($v) { $picked = $v; break } } }; if ($picked -and ($ignore -notcontains $picked)) { [void]$set.Add($picked) } }',
    '$set',
  ].join('; ');
  const output = await execFileUtf8('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]);
  const fonts = new Set();
  output.split(/\r?\n/).forEach((line) => addFontName(fonts, line));
  return sortFontNames(fonts);
}

/** 提取 macOS system_profiler 单条字体记录中的家族名，排除文件名与 PostScript 字重名。 */
function collectMacFontRecord(fonts, record) {
  if (!record || typeof record !== 'object') return;
  addFontName(fonts, record.family);

  const typefaces = Array.isArray(record.typefaces) ? record.typefaces : [];
  typefaces.forEach((typeface) => {
    addFontName(fonts, typeface.family);
  });
}

async function listMacFonts() {
  const output = await execFileUtf8('/usr/sbin/system_profiler', ['SPFontsDataType', '-json'], { timeout: 30000 });
  const payload = JSON.parse(output || '{}');
  const fonts = new Set();
  const records = Array.isArray(payload.SPFontsDataType) ? payload.SPFontsDataType : [];
  records.forEach((record) => collectMacFontRecord(fonts, record));
  return sortFontNames(fonts);
}

function createSystemFontService() {
  let cache = null;

  async function list() {
    if (cache) return cache;

    if (process.platform === 'win32') {
      cache = await listWindowsFonts();
      return cache;
    }

    if (process.platform === 'darwin') {
      cache = await listMacFonts();
      return cache;
    }

    cache = [];
    return cache;
  }

  return { list };
}

module.exports = {
  createSystemFontService,
};
