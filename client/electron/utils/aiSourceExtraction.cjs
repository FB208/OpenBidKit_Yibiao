// 提取唯一完整代码块，忽略外围说明；保留源码内部字符，不拼接或修复源码。
function extractAiSource(response, kind) {
  const text = response.trim();
  const fences = [...text.matchAll(/^[ \t]*`{3,}[^\r\n]*\r?$/gm)];
  let source = text;
  if (fences.length) {
    const wrapped = text.match(/^[ \t]*```([^\r\n`]*)\r?\n([\s\S]*?)(?:\r?\n)?^[ \t]*```[ \t]*\r?$/m);
    if (fences.length !== 2 || !wrapped) {
      throw new Error('AI 源码须为纯源码或唯一完整代码块，不能包含多个代码块或未闭合围栏');
    }
    const language = wrapped[1].trim().toLowerCase();
    const allowedMap = {
      html: ['html'],
      svg: ['svg', 'xml'],
      diagram: ['svg', 'xml'],
      infographic: ['infographic', 'yaml', 'yml', 'text', 'txt', 'dsl'],
      anatomy: ['js', 'javascript', 'mjs'],
    };
    const allowed = allowedMap[kind] || [kind];
    if (language && !allowed.includes(language)) {
      throw new Error(`源码围栏语言应为 ${allowed.join('/')}，实际为 ${language}`);
    }
    source = wrapped[2];
  }
  const trimmed = source.trim();
  if (!trimmed) throw new Error('AI 源码不能为空');
  if ((kind === 'svg' || kind === 'diagram') && (!/<svg[\s>]/i.test(source) || !/<\/svg>/i.test(source))) {
    throw new Error('SVG 源码必须包含完整的 <svg>…</svg> 元素');
  }
  if (kind === 'infographic' && !/^infographic\s+\S+/i.test(trimmed)) {
    throw new Error('Infographic 源码首行必须为 "infographic <模板名>"');
  }
  if (kind === 'anatomy' && !/\breturn\b/.test(trimmed)) {
    throw new Error('Anatomy 等轴测脚本必须包含 return 语句以返回完整 <svg> 字符串');
  }
  return source;
}

module.exports = { extractAiSource };
