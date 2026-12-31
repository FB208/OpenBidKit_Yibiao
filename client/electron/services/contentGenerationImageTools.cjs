const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { load } = require('cheerio');
const { applyRangeEdits } = require('../utils/textEdit.cjs');
const { extractAiSource } = require('../utils/aiSourceExtraction.cjs');
const { AI_IMAGE_STYLES } = require('./aiImageStyles.cjs');
const { TASK_DIR, LIST_DIR, TASK_FILE_WRITING, taskFilePath, readTaskFile, writeListFile, compactResults } = require('./contentGenerationTaskFiles.cjs');
const { isInsufficientBalanceError } = require('../utils/aiHttpError.cjs');
const { createAiBatchGuard, isBatchCancelled } = require('../utils/aiBatchGuard.cjs');
const { compressGeneratedImage } = require('../utils/imageCompression.cjs');
const { ORIGINAL_GENERATION, allowedImageGenerations, imageKindList } = require('./contentImageKinds.cjs');
const { INFOGRAPHIC_ICON_KEYS } = require('../resources/coding-render/infographicIcons.cjs');

const AI_IMAGE_STYLE_OPTIONS = Object.entries(AI_IMAGE_STYLES).map(([key, { label, usage }]) => `${key}=${label}（${usage}）`).join('；');
const SVG_MODE_EXTENSIONS = { infographic: '.infographic', diagram: '.svg', anatomy: '.iso.js' };
const INFOGRAPHIC_ICON_LIST = INFOGRAPHIC_ICON_KEYS.join('、');
const IMAGE_SOURCE_MAP_FILE = '图片/源码映射.json';
const CODING_SOURCE_MAX_REPAIRS = 2;
const CODING_SOURCE_FIRST_BYTE_TIMEOUT_MS = 150000;
const CODING_SOURCE_STREAM_IDLE_TIMEOUT_MS = 60000;
const CODING_SOURCE_NORMAL_TIMEOUT_MS = 210000;
const CODING_SOURCE_MAX_ATTEMPTS = 2;

// Agent 的源码路径和正文图片引用均限定为当前工作区内的相对路径。
function resolveImageWorkspaceFile(workspaceDir, file) {
  if (!file || file.includes('\\') || path.isAbsolute(file) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(file) || file.split('/').includes('..')) {
    throw new Error('图片或源码路径必须是当前工作区内使用正斜杠的相对路径');
  }
  return path.join(workspaceDir, file);
}

// 完成正文时检查真实图片引用，未生成的占位不得作为最终结果提交。
function validateContentImageReferences(workspaceDir, html) {
  const $ = require('cheerio').load(html, null, false);
  $('img').each((_index, element) => {
    const reference = $(element).attr('data-yb-asset-ref');
    if (!reference) throw new Error(`图片尚未生成或未填写 data-yb-asset-ref：${$(element).attr('alt') || '未命名图片'}`);
    const file = resolveImageWorkspaceFile(workspaceDir, reference);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`正文引用的图片文件不存在：${reference}`);
  });
}

// 读取最新正文并保留原文位置；不重新序列化 HTML，避免改变正文和图组布局。
// 原图（original 标记、原图/ 引用或本节原图对应关系，兼容旧正文的 aiImage 标记）只复用；
// 生成方式只约束待生成的图片，已有有效图片即使所用方式已关闭（如生图模型不可用后关闭 AI 生图）也照常读取和复用。
function readSectionImages(workspaceDir, section, generations) {
  const file = resolveImageWorkspaceFile(workspaceDir, section.file);
  const html = fs.readFileSync(file, 'utf8');
  const $ = load(html, { sourceCodeLocationInfo: true }, false);
  const ids = new Set();
  const images = $('figure').toArray().map(figure => {
    const node = $(figure);
    const id = node.attr('id');
    if (!id?.trim() || ids.has(id)) throw new Error(`小节 ${section.id} 的 figure id 为空或重复：${id || '空'}`);
    ids.add(id);
    const image = node.find('img');
    const prompt = node.find('template[data-yb-role="prompt"]');
    const generation = node.attr('data-yb-generation');
    const frameSize = node.attr('data-yb-size');
    if (node.find('figure').length || image.length !== 1 || prompt.length !== 1 || !prompt.text().trim()) {
      throw new Error(`图片 ${id} 必须有一个 img 和一个非空提示词，不能嵌套 figure`);
    }
    if (!['square', 'wide', 'tall', 'panorama'].includes(frameSize)) throw new Error(`图片 ${id} 的画框比例无效`);
    const reference = image.attr('data-yb-asset-ref') || '';
    const reusedOriginal = generation === ORIGINAL_GENERATION || reference.startsWith('原图/')
      || Boolean(section.restored_content?.images?.some(item => item.asset_ref === reference));
    const exists = reference ? fs.existsSync(resolveImageWorkspaceFile(workspaceDir, reference))
      && fs.statSync(resolveImageWorkspaceFile(workspaceDir, reference)).isFile() : false;
    if (!reusedOriginal && !exists && !generations.has(generation)) throw new Error(`图片 ${id} 的生成方式无效，请按配图类型对照表填写`);
    const table = node.closest('table');
    const layout = table.length ? table.attr('data-yb-preset') || '' : 'single';
    return {
      image_id: `${encodeURIComponent(section.id)}/${encodeURIComponent(id)}`,
      section_id: section.id, file: section.file, figure_id: id,
      generation, frame_size: frameSize, prompt: prompt.text().trim(),
      alt: image.attr('alt') || '', caption: node.find('figcaption').text().trim(),
      asset_ref: reference, asset_exists: exists,
      reused_original: reusedOriginal,
      fit: node.attr('data-yb-fit') || '',
      layout, table: table[0], image_text_left: layout === 'imageText' && node.closest('td').prevAll('td').length === 0,
      location: image[0].sourceCodeLocation,
      figure_location: figure.sourceCodeLocation,
    };
  });
  if ($('img').length !== images.length) throw new Error(`小节 ${section.id} 存在 figure 之外的图片，请先修复正文结构`);
  return { file, html, images };
}

// 仅替换或插入图片引用属性；位置来自解析器，其他原始字符保持不变。
function imageReferenceEdit(html, image, assetRef) {
  const location = image.location;
  if (!location?.startTag) throw new Error(`无法定位图片原始标签：${image.image_id}`);
  const attribute = location.attrs?.['data-yb-asset-ref'];
  const value = assetRef.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const text = `data-yb-asset-ref="${value}"`;
  if (attribute) return { start: attribute.startOffset, end: attribute.endOffset, newText: text };
  const tag = html.slice(location.startTag.startOffset, location.startTag.endOffset);
  const closing = tag.search(/\s*\/?>$/);
  if (closing < 0) throw new Error(`无法定位图片标签结尾：${image.image_id}`);
  const offset = location.startTag.startOffset + closing;
  return { start: offset, end: offset, newText: ` ${text}` };
}

// 为 SVG/HTML 图框补齐或修正 data-yb-fit 属性，确保导出 Word 时按真实比例等比容纳而不触发居中裁切。
function figureFitEdit(html, image, fitValue) {
  const startTag = image.figure_location?.startTag;
  if (!startTag) throw new Error(`无法定位 figure 原始标签：${image.image_id}`);
  const attribute = image.figure_location.attrs?.['data-yb-fit'] || startTag.attrs?.['data-yb-fit'];
  const text = `data-yb-fit="${fitValue}"`;
  if (attribute) return { start: attribute.startOffset, end: attribute.endOffset, newText: text };
  const tag = html.slice(startTag.startOffset, startTag.endOffset);
  const closing = tag.search(/\s*>$/);
  if (closing < 0) throw new Error(`无法定位 figure 标签结尾：${image.image_id}`);
  const offset = startTag.startOffset + closing;
  return { start: offset, end: offset, newText: ` ${text}` };
}

// 构造与具体画框尺寸无关的固定子引擎 system 提示词，使同一引擎不同比例的配图共享前缀缓存。
function buildImageSourceSystemPrompt(kind, svgMode = 'diagram', imagePromptAppendix = '') {
  const withAppendix = text => (String(imagePromptAppendix || '').trim() ? `${text}\n\n${String(imagePromptAppendix).trim()}` : text);
  const common = '你负责生成投标文件中一张独立配图的源码。只返回源码，不输出 Markdown 围栏或解释。仅使用本次请求提供的内容和数据，不虚构具体数值、型号、品牌或承诺；你没有检索、文件写入或渲染工具，不负责正文编排、生成其他图片或回填正文。';
  if (kind === 'svg') {
    if (svgMode === 'infographic') {
      return withAppendix(`${common}
生成纯 AntV Infographic 缩进 DSL 源码（严禁输出 HTML、SVG 标签、CSS 或 Markdown 代码围栏）。按用户消息指定的画框比例与固定像素尺寸构图，程序由本地离线 AntV Infographic 引擎自动排版并按 2 倍像素输出。
语法规则：
1. 第一行必须为 "infographic <模板名>"，模板名严格从下方精选列表中任选一个最契合内容与画框比例的模板，严禁自造模板名。
2. 统一使用 2 空格缩进，对象字段为 "键 值"，数组项以 "- " 开头；中文标签精炼（4～12 字），说明文字简短清晰（8～24 字），每个模块不超过 2 行要点，避免塞入大段文字。
3. 严禁使用 ref:remote / ref:url / ref:search 等外网资源；icon 字段只从本地离线图标键中选择：${INFOGRAPHIC_ICON_LIST}。
4. 程序已内置正式配图主题、配色与中文字体，禁止在源码中编写 theme、palette 或任何颜色色值。

精选可用模板与对应数据键（括号内为 data 下的主数据键与推荐画框）：
- 多路拓扑/分支与回环流程/逻辑与实体关系/状态迁移/进度网络图（items + relations：items 每项必填唯一 id、label，可选 desc、icon、group，相同 group 自动同色；relations 每项必填 from、to，可选简短 label（≤6 字，分支条件、协议或时差直接写在连线 label 上）与 direction both）：
  - relation-dagre-flow-lr-badge-card（横向有向拓扑/架构图，带图标，wide/panorama）
  - relation-dagre-flow-tb-badge-card（纵向分支/回环流程图，带图标，square/tall/wide）
  - relation-dagre-flow-lr-compact-card / relation-dagre-flow-tb-compact-card（紧凑卡片版，适合实体关系、状态图、进度网络图与逻辑关系图）
- 跨角色时序图/泳道交互流转图（items + relations：items 顶层每项为一个角色/泳道，仅填 label 与可选 icon，顶层禁填 desc；children 每项必填唯一 id、label 与从 0 起算的整数行号 step，子动作节点不填 icon 即可居中单行显示；relations 每项填 from、to，可选简短 label、lineStyle dashed、direction both）：
  - sequence-interaction-default-badge-card（首选，带角色图标头的时序与跨泳道交互图，wide/square/tall）
  - sequence-interaction-default-rounded-rect-node（加宽胶囊框角色生命线时序图，wide/square/tall）
- 思维导图：hierarchy-mindmap-branch-gradient-capsule-item（root，wide/panorama/square）、hierarchy-mindmap-level-gradient-rounded-rect（root，wide/square）
- 层级/架构分层：hierarchy-structure（items：每项代表一层，含 label 与 children，wide/square/tall）、hierarchy-tree-tech-style-badge-card（root，自顶向下树，适合组织架构/系统层级，wide/panorama）
- 鱼骨图/因果归因：hierarchy-tree-rl-tech-style-badge-card（root，右向汇总因果树，主结果在右、各原因分支在左，wide/panorama）、hierarchy-tree-lr-curved-line-rounded-rect-node（root，左向展开归因树，wide/panorama）
- 循环图/闭环管理：sequence-circular-simple（sequences，square/wide）、sequence-circle-arrows-indexed-card（sequences，带编号环形箭头卡，square/wide）
- 金字塔图：sequence-pyramid-simple（sequences，从顶层到底层递进，square/wide/tall）、list-pyramid-badge-card（lists，wide/square）
- 多维协同关系：relation-circle-icon-badge（nodes，环形多维协同，square/wide）、list-sector-simple（lists，扇形辐射聚合，square/wide）
- 对比/矩阵/四象限：compare-binary-horizontal-badge-card-vs（compares：2 项左右对比，各带 children，wide/panorama）、compare-quadrant-quarter-simple-card（compares：4 项四象限，每项 label 限 4～6 字，square/wide）、compare-swot（compares：4 项四维矩阵，各带 children，square/wide）
- 时间轴/线性或蛇形步骤/漏斗/卡片网格：sequence-timeline-simple（sequences，wide/panorama）、sequence-steps-badge-card（sequences，wide/panorama）、sequence-snake-steps-compact-card（sequences，多步折返线性流程，wide/square）、sequence-funnel-simple（sequences，square/tall/wide）、list-grid-badge-card（lists，wide/square/tall）
- 简洁数据图表（values：每项含 label 与纯数字 value）：chart-column-simple（柱状图/直方图）、chart-bar-plain-text（横向条形图）、chart-pie-donut-plain-text（饼图/环形图）、chart-line-plain-text（折线图/面积图，自带渐变面积填充）

DSL 范例 1（拓扑/分支流程/状态/进度网络）：
infographic relation-dagre-flow-tb-badge-card
data
  title 进场材料报验与处置流程
  desc 全批次闭环核验与退场追溯
  items
    - id s1
      label 材料到场报验
      desc 核对合格证与质保书
      icon clipboard
      group 报验
    - id s2
      label 见证取样复试
      desc 对照规范技术指标
      icon search
      group 检验
    - id s3
      label 准予入库使用
      desc 分区挂牌登记台账
      icon check
      group 合格
    - id s4
      label 隔离清退重采
      desc 封存退场并追溯复检
      icon alert
      group 不合格
  relations
    - from s1
      to s2
    - from s2
      to s3
      label 检验合格
    - from s2
      to s4
      label 检验不合格
    - from s4
      to s1
      label 重新报验

DSL 范例 2（时序/跨泳道流转）：
infographic sequence-interaction-default-badge-card
data
  title 告警联动处置时序
  desc 监测发现至复核销号交互
  items
    - label 监控平台
      icon monitor
      children
        - id m1
          label 触发越限告警
          step 0
        - id m2
          label 归档闭环销号
          step 2
    - label 现场抢修组
      icon wrench
      children
        - id f1
          label 到场排障复测
          step 1
  relations
    - from m1
      to f1
      label 下发工单
    - from f1
      to m2
      label 回传复测回执
      lineStyle dashed`);
    }
    if (svgMode === 'anatomy') {
      return withAppendix(`${common}
生成一段纯 JavaScript 构图脚本函数体（严禁写 import/export、严禁 Markdown 围栏）。程序会将你的脚本包裹在 (function(kit, width, height) { ... }) 中本地执行（具体画框比例与 width、height 像素值见用户消息），你必须通过 return kit.bidFigureSvg(...) 返回完整亮色 3D 等轴测工程图 <svg> 字符串。

可用 kit 核心 API（内置 3D 等轴测数学投影引擎，坐标系 x 向右前、y 向左前、z 向上）：
- 投影适配：const proj = kit.fitProjection(samplePoints3D, width, height, { pad: 150, headroom: 105, azimuth: 45, elevation: 30 })（当左右放中文引出标注时 pad 至少 150～190，headroom 留 105 给顶部标题，底部为图例留出空间）
- 坐标与深度：kit.iso([x, y, z], proj) -> [sx, sy]；kit.depthOf([x, y, z], proj) -> 数值（用于画家算法按深度升序 sort 排列 3D 实体，先画远处再画近处！）
- 3D 几何体：
  - kit.slabOf({ x, y, w, d, r }, z, h, proj, steps?, bevel?)：带圆角的 3D 立方体/建筑/机柜/底座（r 为圆角半径，h 为高度）
  - kit.cylinder(cx, cy, radius, z, h, proj, steps?, bevel?)：3D 圆柱/储罐/柱体/传感器
  - kit.extrude(ring2D, z, h, proj, { convex: false })：任意多边形 2D 平面轮廓拉伸成 3D 立体（如 L 形建筑、异形场地、剖面壳体）
  - kit.insetPlan(plan, by)：向内缩进矩形 plan
- 顶面与空间线稿：kit.planOutline(plan, z, proj)、kit.onTop(pts2D, z, proj, closed)、kit.lineOnTop(a2D, b2D, z, proj)、kit.segment(p1_3D, p2_3D, proj)、kit.rise([x,y], z0, z1, proj)、kit.ring(cx, cy, r, z, proj)、kit.dotGrid(x, y, cols, rows, gap, z, proj)
- 转 SVG 片段：
  - kit.solidSvg(paths, { tone: 'hi'|'mid'|'lo', crease: 'faint'|'lo'|'none', halo: false, lit: false, className: 'iso-tint-blue'|'iso-tint-green'|'iso-tint-amber'|'iso-tint-red'|'iso-tint-slate' })
  - kit.lineSvg(d, { tone: 'hi'|'mid'|'lo'|'blue'|'green'|'red', dashed, dotted })
  - kit.wireSvg(from2D, to2D, { via, tone, dashed, ends })
  - kit.dotsSvg(pts2D, { size: 1.8, tone })
- 2D 清晰中文引出标注（自动生成白底胶囊，绝不穿框压线）：
  - kit.calloutSvg({ anchor: kit.iso([x, y, z], proj), elbow: [ex, ey], labelPos: [lx, ly], text: '简短中文标注', align: 'left'|'right'|'center', tone: 'blue'|'green'|'amber'|'red'|'slate' })
- 最终输出整图：
  - return kit.bidFigureSvg({ width, height, title: '主标题', subtitle: '副标题', body: [...], overlays: [...], legend: [{ tint: 'blue', label: '图例项' }, ...] })

工程构图规范（极其重要）：
1. 实体优先、多部件组合：所有建筑、功能区、机柜、设备、通道、结构层都用不同长宽高与高度落差的 3D 实体组合表现，放在清晰的底座板（base slab）上；严禁画成空荡荡的平面网格或空方框！
2. 画家算法排序：先画底座与地面通道/网格，再把全部立起部件放进数组按 kit.depthOf(center3D, proj) 从小到大排序后依次调用 kit.solidSvg，保证立体遮挡关系完全真实。
3. 中文标注整齐不重叠：把所有 calloutSvg 的标签整齐分列在画布左边缘（lx=48, align:'left'）和右边缘（lx=width-48, align:'right'），同侧标签纵向间距 ≥ 58px，y 范围控制在 140..(height-110)，不要把标签堆在 3D 实体正上方遮挡主体或互相重叠。
4. 平面布置/路线分布图可在底座顶面用 kit.onTop / kit.lineOnTop 绘制通行道路、围挡虚线与流向折线，用 5 组 iso-tint-* 区分功能区；物理结构/原理/剖视/爆炸图可按分层 z 轴错开呈现内部核心部件与装配关系。

脚本骨架范例：
const base = { x: 0, y: 0, w: 120, d: 80, r: 3 };
const blocks = [
  { plan: { x: 8, y: 8, w: 42, d: 30, r: 2 }, z: 4, h: 18, tint: 'iso-tint-blue', name: '核心机房区', tone: 'blue' },
  { plan: { x: 60, y: 10, w: 48, d: 28, r: 2 }, z: 4, h: 12, tint: 'iso-tint-green', name: '调试检验区', tone: 'green' },
  { plan: { x: 14, y: 48, w: 36, d: 24, r: 2 }, z: 4, h: 10, tint: 'iso-tint-amber', name: '配电与备件区', tone: 'amber' },
];
const proj = kit.fitProjection(kit.boxCorners(base, 0, 26), width, height, { pad: 175, headroom: 105 });
const body = [kit.solidSvg(kit.slabOf(base, 0, 4, proj), { tone: 'mid', halo: true, className: 'iso-tint-slate' })];
body.push(kit.lineSvg(kit.lineOnTop([8, 43], [112, 43], 4.1, proj), { tone: 'blue', dashed: true }));
blocks
  .slice()
  .sort((a, b) => kit.depthOf([a.plan.x + a.plan.w / 2, a.plan.y + a.plan.d / 2, a.z], proj) - kit.depthOf([b.plan.x + b.plan.w / 2, b.plan.y + b.plan.d / 2, b.z], proj))
  .forEach((b) => body.push(kit.solidSvg(kit.slabOf(b.plan, b.z, b.h, proj), { tone: 'hi', className: b.tint })));
const overlays = [
  kit.calloutSvg({ anchor: kit.iso([29, 23, 22], proj), elbow: [310, 200], labelPos: [48, 200], text: '核心机房区', align: 'left', tone: 'blue' }),
  kit.calloutSvg({ anchor: kit.iso([84, 24, 16], proj), elbow: [930, 210], labelPos: [width - 48, 210], text: '调试检验区', align: 'right', tone: 'green' }),
  kit.calloutSvg({ anchor: kit.iso([32, 60, 14], proj), elbow: [310, 420], labelPos: [48, 420], text: '配电与备件区', align: 'left', tone: 'amber' }),
];
return kit.bidFigureSvg({
  width, height,
  title: '安装调试阶段场地空间布置示意',
  subtitle: '分区作业与主通道隔离管控',
  body, overlays,
  legend: [{ tint: 'blue', label: '核心机房' }, { tint: 'green', label: '调试区' }, { tint: 'amber', label: '配电备件' }],
});`);
    }
    return withAppendix(`${common}
生成完整独立的出版级蓝图风纯 SVG 文档，根节点必须是 <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1240 H" width="1240" height="H">…</svg>（其中 H 为用户消息指定的画布像素高度）；不输出 HTML/body 外壳，不使用 <script>、外部字体或网络图片。
按用户消息给定的画布比例与固定坐标系（1240×H）排布，四周留约 40px 安全边距（内容集中在 x: 40..1200、y: 40..(H-40)），程序按 2 倍像素输出。有效图形应均衡铺满主体空间，避免底部或四周大片留白。

出版级专业设计规范（反廉价卡片、彻底杜绝穿框压线）：
1. 视觉风格：干净纸白底（#ffffff），节点采用 1px～1.5px 精细描边与克制圆角（rx="8"），禁止厚重投影、花哨渐变和廉价仪表盘块。采用深石板灰文字（#0f172a 主字 / #475569 辅字）、单一商务主色（#1d4ed8，浅底 #eff6ff）+ 最多 1 个辅助语义色（#0f766e 或 #d97706）。
2. 信息密度与预设节点尺寸档位（直接套用标准档位排布，无需逐字做算术公式验算）：主节点建议 ≤ 9 个、主要连线 ≤ 12 条；常规单行/短副标节点直接选用 240×92（字数略多用 280×96），三行说明节点选用 300×116，菱形判断框选用 240×96；连线白底胶囊标签直接选用 128×40（2～4 字）或 160×40（5～6 字）。严禁使用仅含标题的等大空白矩形网格敷衍绘图。
3. 正交圆角连线与充裕跨层/胶囊净距：非同轴节点走带圆角（r=8）的水平/垂直正交折线，禁止斜线穿越节点，连线箭头使用 <marker> 定义；横向相邻节点净距 ≥ 48px，纵向跨层节点净距 ≥ 80px（两层之间含连线胶囊标签时层间净距留 ≥ 96px）。凡连线上的文字说明必须垫不透明白底圆角胶囊（<rect fill="#ffffff" stroke="#cbd5e1" rx="6"/>），胶囊居中置于连线直线段中点，与任何节点框边或菱形斜边保持 ≥ 14px 净距，严禁贴靠框边或压住菱形尖角！
4. 严格四层 Z-order 绘制顺序：源码必须严格按 <g id="layer-bg">（白底、分区浅底与标题）→ <g id="layer-links">（所有连线与箭头）→ <g id="layer-nodes">（所有实体节点框）→ <g id="layer-labels">（白底胶囊与全部文字）分层排列，从结构上杜绝线条穿字、矩形盖字。
5. 精炼文字排版：字体固定 font-family="Microsoft YaHei, PingFang SC, Noto Sans SC, sans-serif"，主标题 32～36px、节点正文 22px、副标与胶囊文字 20～22px；节点单行文案控制在 8～10 字以内（超出用 <tspan dy="30"> 换两行）并在预设框内居中排布，保证文字不顶破边框、不重叠、不越界。`);
  }
  return withAppendix(`${common}
生成完整独立 HTML 文档，用于排版类与数据统计图表类配图（如甘特图、时间轴图、界面原型图、热力图、散点图、瀑布图、箱线图、仪表图、雷达图、桑基图、韦恩图等），可用 HTML/CSS 与内嵌图表图形，不受正文受限 HTML 标签限制；不使用脚本、外部资源或网络依赖。
按用户消息指定的画布比例与固定设计尺寸（1240×H px）排版，以 body 为画布，宽高包含程序统一设置的四周40px内边距，内部可用区域为 1160×(H-80) px；程序按2倍像素输出。保持 body 的 Flex/Grid 布局，不额外包一层画布或重复添加外层边距。
采用正式简洁的配色、清晰层次、统一字体和线条，正文及节点文字不小于24px。标题和主体共同利用可用空间，主体用 Flex/Grid 分配剩余高度，卡片、节点及图形均衡分布，不在底部留下大块空白。
内容不得侵入边距或超出画布，不通过无意义文字、拉伸图形、仅含标题的空卡片或整体缩小内容填满版面，不用隐藏溢出来掩盖裁切。`);
}

// 拼装当前配图的画框比例、像素尺寸约束与具体内容要求作为首条 user 消息。
function buildImageFrameUserPrompt(kind, frameSize, svgMode = 'diagram', prompt = '') {
  const height = { square: 1240, wide: 827, tall: 1653, panorama: 698 }[frameSize];
  if (!height) throw new Error(`${kind.toUpperCase()} 配图必须提供合法的 frame_size：square、wide、tall 或 panorama`);
  let frameInstruction;
  if (kind === 'svg') {
    if (svgMode === 'infographic') {
      frameInstruction = `本次画框比例：${frameSize}（固定设计尺寸 1240×${height}）。`;
    } else if (svgMode === 'anatomy') {
      frameInstruction = `本次画框比例：${frameSize}（运行时传入 width=1240、height=${height}，标注纵向安全范围建议控制在 140..${height - 110}）。`;
    } else {
      frameInstruction = `本次画框比例：${frameSize}，固定画布尺寸 1240×${height}（根节点属性写 viewBox="0 0 1240 ${height}" width="1240" height="${height}"，安全内容区域 x: 40..1200、y: 40..${height - 40}）。`;
    }
  } else {
    frameInstruction = `本次画框比例：${frameSize}，固定设计尺寸 1240×${height}px（含四周 40px 内边距，内部可用区域 1160×${height - 80}px）。`;
  }
  return `${frameInstruction}\n\n配图内容要求：\n${prompt}`;
}

// 图片与独立源码均保存在当前工作区；源码生成使用文本队列，转图复用本地 Coding 转图并发队列。
// 任务从 taskDir 下的任务文件读取，完整图片清单写入 listDir；单节修改使用独立子目录。
// 服务端连续失败时 failTask 结束所属任务，本批已完成图片仍随工具结果保留。
// 已开启的生成方式名称，供调用方设置 active_tools；清单与回填始终可用。
function imageToolNames(kinds) {
  return ['list-section-images', 'apply-section-images', ...(kinds.length ? ['generate-section-images'] : []),
    ...['html', 'svg'].filter(kind => kinds.includes(kind)).map(kind => `render-${kind}-image`)];
}

// registerImageKinds 控制会话启动时注册的工具集合；getImageConfig 支持在普通正文阶段与专项指南阶段之间动态切换生效的生成方式和源码附加规则。
function createContentGenerationImageTools({
  aiService, signal, localImageRenderService, onActivity, activity = { pending: 0 }, allowAsyncBatch = false, codingImageOptimization = false,
  imageKinds = [], registerImageKinds = imageKinds, imagePromptAppendix = '', aiImagePromptAppendix = '', monochrome = false,
  getImageConfig = () => ({ imageKinds, imagePromptAppendix, aiImagePromptAppendix, monochrome }),
  sections = [], getSections = () => sections, beforeApply = () => {}, failTask = () => {},
  taskDir = TASK_DIR, listDir = LIST_DIR, resourceWorkspaceDir, contentBodyDir,
}, { Type, workspaceDir: taskWorkspaceDir }) {
  // 调整会话或分类会话把任务清单留在自己的工作区，正文、图片和源码统一落在共享正式资源根 contentBodyDir。
  const workspaceDir = contentBodyDir || resourceWorkspaceDir || taskWorkspaceDir;
  // 记录已耗尽过一轮内部自循环仍无法成图的 image_id，限制最多 1 次简化换图重绘。
  const exhaustedImageIds = new Set();
  // 跨多批 wait=false 非阻塞投递共享的在途配图会话，在 wait=true 汇合或任务中止时释放。
  let flightSession = null;

  function releaseFlightSession(session) {
    if (!session || session.released) return;
    session.released = true;
    if (session.pendingTracked) {
      session.pendingTracked = false;
      activity.pending = Math.max(0, activity.pending - 1);
    }
    if (flightSession === session) flightSession = null;
  }
  const activeConfig = () => {
    const config = getImageConfig() || {};
    const kinds = Array.isArray(config.imageKinds) ? config.imageKinds : imageKinds;
    return {
      kinds,
      generations: allowedImageGenerations(kinds),
      promptAppendix: config.imagePromptAppendix ?? imagePromptAppendix,
      aiPromptAppendix: config.aiImagePromptAppendix ?? aiImagePromptAppendix,
      monochrome: Boolean(config.monochrome ?? monochrome),
    };
  };
  // 记录图片产物与对应 Coding 源码文件的精确关联，供专项校验按实际引用图片定位源码。
  function recordImageSourceMapping(assetRef, sourceFile) {
    if (!assetRef || !sourceFile) return;
    const mapPath = path.join(workspaceDir, IMAGE_SOURCE_MAP_FILE);
    fs.mkdirSync(path.dirname(mapPath), { recursive: true });
    const current = fs.existsSync(mapPath) ? JSON.parse(fs.readFileSync(mapPath, 'utf8')) : {};
    current[assetRef] = sourceFile;
    fs.writeFileSync(mapPath, JSON.stringify(current, null, 2), 'utf8');
  }
  // 进度只发给业务程序，不增加模型上下文或工具调用；已有图片跳过的项按完成展示。
  const report = (step, label, items, extra = {}) => onActivity?.({ progress: { step, label, unit: '张', items, ...extra } });
  const imageProgress = result => ({ id: result.image_id, status: result.status === 'skipped' ? 'success' : result.status || 'rendering', kind: result.kind,
    source_ready: Boolean(result.source_file), source_file: result.source_file, asset_ref: result.asset_ref });
  // 图片和源码每次生成独立文件，失败或重新生成不会覆盖已有产物。
  function saveImage(buffer, extension) {
    const assetRef = `图片/${crypto.randomUUID()}${extension}`;
    fs.mkdirSync(path.join(workspaceDir, '图片'), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, assetRef), buffer);
    return assetRef;
  }

  // 返回紧凑文字结果及结构化详情，不把图片二进制塞进模型上下文。
  function toolResult(result, text = result) {
    return { content: [{ type: 'text', text: JSON.stringify(text) }], details: result };
  }

  // 按小节合并回填，同一小节原子保存、失败整节不写；批量回填工具与生成、转图后的逐张回填共用。
  function applyImageReferences(items, combinedSignal) {
    const targets = getTargets();
    const groups = new Map();
    const results = new Map();
    for (const item of items) {
      try {
        const parts = item.image_id.split('/');
        const id = decodeURIComponent(parts[0]);
        if (parts.length !== 2 || !targets.has(id)) throw new Error('图片不属于本次目标小节，请使用清单中的 image_id');
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(item);
      } catch (error) { results.set(item.image_id, { image_id: item.image_id, status: 'error', error: error.message }); }
    }
    const { generations } = activeConfig();
    for (const [id, group] of groups) {
      combinedSignal?.throwIfAborted();
      try {
        const { file, html, images: current } = readSectionImages(workspaceDir, targets.get(id), generations);
        const edits = [];
        for (const item of group) {
          const image = current.find(image => image.image_id === item.image_id);
          if (!image) throw new Error(`图片标识不存在：${item.image_id}`);
          const asset = resolveImageWorkspaceFile(workspaceDir, item.asset_ref);
          if (!fs.existsSync(asset) || !fs.statSync(asset).isFile()) throw new Error(`图片文件不存在：${item.asset_ref}`);
          if (!/\.(?:png|jpe?g|webp|gif|bmp)$/i.test(item.asset_ref)) throw new Error('回填必须使用图片资源，不能使用绘图源码');
          if (image.asset_ref !== item.asset_ref && image.asset_ref !== item.previous_asset_ref) {
            throw new Error(`图片引用已变化，请刷新清单：${item.image_id}`);
          }
          if ((image.generation === 'svgImage' || image.generation === 'htmlImage') && image.fit !== 'contain') {
            edits.push(figureFitEdit(html, image, 'contain'));
          }
          if (image.asset_ref !== item.asset_ref) {
            edits.push(imageReferenceEdit(html, image, item.asset_ref));
          }
        }
        if (edits.length) {
          const edited = applyRangeEdits(html, edits);
          if (edited.errors.length) throw new Error(edited.errors.join('；'));
          combinedSignal?.throwIfAborted();
          const temporary = `${file}.images.tmp`;
          try { fs.writeFileSync(temporary, edited.content, 'utf8'); fs.renameSync(temporary, file); }
          finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
        }
        for (const item of group) results.set(item.image_id, { image_id: item.image_id, section_id: id, status: 'success', asset_ref: item.asset_ref });
      } catch (error) {
        for (const item of group) results.set(item.image_id, { image_id: item.image_id, section_id: id, status: 'error', error: error.message });
      }
    }
    return items.map(item => results.get(item.image_id));
  }

  // 生成前读取最新正文确认图片位置，记录原引用供成功后回填及跳过已完成图片；找不到的图片不请求模型。
  function readImageReferences(images) {
    const { generations } = activeConfig();
    const targets = getTargets();
    const references = new Map();
    const errors = new Map();
    for (const id of new Set(images.map(image => decodeURIComponent(image.image_id.split('/')[0])))) {
      try {
        if (!targets.has(id)) throw new Error('图片不属于本次目标小节，请使用清单中的 image_id');
        for (const image of readSectionImages(workspaceDir, targets.get(id), generations).images) references.set(image.image_id, image);
      } catch (error) { errors.set(id, error.message); }
    }
    return image => {
      if (image.image_id.split('/').length === 2 && references.has(image.image_id)) return references.get(image.image_id);
      throw new Error(errors.get(decodeURIComponent(image.image_id.split('/')[0])) || `正文中不存在该图片，请使用清单中的 image_id：${image.image_id}`);
    };
  }

  // 已有有效图片视为完成，重复提交同一任务文件不重新生成；regenerate 明确要求替换，原方案图片始终复用。
  // 所用生成方式已关闭的已有图片只复用，不重新生成，避免改用其他方式悄悄替换。
  function completedImage(current, image) {
    const { generations } = activeConfig();
    if (current.reused_original && !current.asset_exists) throw new Error('原方案图片不重新生成，请修复原图引用');
    if (image.regenerate && !current.reused_original && !generations.has(current.generation)) throw new Error('该图片只能复用，不能重新生成');
    return current.asset_exists && (current.reused_original || !image.regenerate);
  }

  // 按源码类型与后缀路由到本地 Coding 转图引擎渲染，返回图像 Buffer 与可选排版质检结果。
  async function renderCodingSource(kind, source, sourceFile, frameSize, combinedSignal) {
    combinedSignal.throwIfAborted();
    const renderer = localImageRenderService || require('./localImageRenderService.cjs').getLocalImageRenderService();
    const pauseOptions = { isPauseRequested: () => combinedSignal.aborted, createPauseError: () => combinedSignal.reason };
    const { monochrome: isMonochrome } = activeConfig();
    const renderOptions = { ...pauseOptions, frameSize, checkLayout: codingImageOptimization, monochrome: isMonochrome };
    let rendered;
    if (kind === 'html') {
      rendered = await renderer.renderHtmlToPng(source, renderOptions);
    } else if (sourceFile.endsWith('.infographic')) {
      rendered = await renderer.renderInfographicToPng(source, renderOptions);
    } else if (sourceFile.endsWith('.iso.js')) {
      rendered = await renderer.renderIsoScriptToPng(source, renderOptions);
    } else {
      rendered = await renderer.renderSvgToPng(source, renderOptions);
    }
    combinedSignal.throwIfAborted();
    return rendered;
  }

  // 供独立 render 工具重新渲染已有源码文件；SVG 按扩展名自动路由到对应子引擎。
  async function renderImage(result, combinedSignal) {
    combinedSignal.throwIfAborted();
    const source = fs.readFileSync(resolveImageWorkspaceFile(workspaceDir, result.source_file), 'utf8');
    report('images', '正在生成图片与本地转图', [imageProgress(result)]);
    const rendered = await renderCodingSource(result.kind, source, result.source_file, result.frame_size, combinedSignal);
    // 转图结果落盘前压缩，Word 转换和格式自检直接使用压缩后的图片。
    const compressed = compressGeneratedImage(rendered.buffer, 'png');
    const assetRef = saveImage(compressed.buffer, `.${compressed.extension}`);
    recordImageSourceMapping(assetRef, result.source_file);
    Object.assign(result, {
      asset_ref: assetRef, width: compressed.width, height: compressed.height,
      layout_issues: rendered.layout_issues,
      status: rendered.layout_issues?.length ? 'needs_repair' : 'success',
    });
  }

  // Coding 配图单图闭环生成与轻量修复：提取失败、渲染报错或版面瑕疵均在内部最多修 2 次，已出图候选保底采纳。
  async function generateAndRepairCodingImage(image, result, promptAppendix, combinedSignal) {
    const { image_id, kind, prompt, frame_size, svg_mode } = image;
    const extractKind = kind === 'svg' ? svg_mode : kind;
    const ext = kind === 'html' ? '.html' : SVG_MODE_EXTENSIONS[svg_mode];
    const logKind = kind === 'svg' ? `svg-${svg_mode}` : kind;
    const systemPrompt = buildImageSourceSystemPrompt(kind, svg_mode, promptAppendix);
    const userPrompt = buildImageFrameUserPrompt(kind, frame_size, svg_mode, prompt);
    let messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }];
    let bestCandidate = null;
    let lastError = '';

    for (let attempt = 0; attempt <= CODING_SOURCE_MAX_REPAIRS; attempt += 1) {
      const response = await aiService.chat({
        signal: combinedSignal,
        logTitle: `Agent 配图源码-${logKind}-${image_id}${attempt ? `-修复${attempt}` : ''}`,
        messages,
        first_byte_timeout_ms: CODING_SOURCE_FIRST_BYTE_TIMEOUT_MS,
        stream_idle_timeout_ms: CODING_SOURCE_STREAM_IDLE_TIMEOUT_MS,
        normal_timeout_ms: CODING_SOURCE_NORMAL_TIMEOUT_MS,
        max_attempts: CODING_SOURCE_MAX_ATTEMPTS,
      });
      combinedSignal.throwIfAborted();

      let source;
      try {
        source = extractAiSource(response, extractKind);
      } catch (extractError) {
        lastError = extractError.message;
        if (attempt < CODING_SOURCE_MAX_REPAIRS) {
          messages = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
            { role: 'assistant', content: response },
            { role: 'user', content: `上一版输出未能提取有效源码：${lastError}\n请在上一版内容基础上修正格式与完整性问题，只返回完整的纯源码，不要输出 Markdown 代码围栏或任何解释文字。` },
          ];
        }
        continue;
      }

      const sourceFile = saveImage(Buffer.from(source, 'utf8'), ext);
      report('images', '正在生成图片与本地转图', [{ id: image_id, status: 'rendering', kind, source_ready: true, source_file: sourceFile }]);
      let rendered;
      try {
        rendered = await renderCodingSource(kind, source, sourceFile, frame_size, combinedSignal);
      } catch (renderError) {
        combinedSignal.throwIfAborted();
        lastError = renderError.message;
        if (attempt < CODING_SOURCE_MAX_REPAIRS) {
          messages = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
            { role: 'assistant', content: source },
            { role: 'user', content: `上一版源码本地转图渲染失败：${lastError}\n请在上一版源码基础上修正该报错，保持原有准确内容与画框尺寸不变，只返回修正后的完整源码，不要输出 Markdown 代码围栏或解释。` },
          ];
        }
        continue;
      }

      const issues = rendered.layout_issues || [];
      if (!bestCandidate || issues.length < bestCandidate.issues.length) {
        bestCandidate = { rendered, sourceFile, issues };
      }
      if (!issues.length) break;
      if (attempt < CODING_SOURCE_MAX_REPAIRS) {
        messages = [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
          { role: 'assistant', content: source },
          { role: 'user', content: `本地渲染版面体检发现以下排版问题：\n- ${issues.join('\n- ')}\n请在上一版源码基础上仅针对上述问题做最小必要修正（保持原有准确数据、主体结构与画框比例不变），只返回修正后的完整源码，不要输出 Markdown 代码围栏或解释。` },
        ];
      }
    }

    if (bestCandidate) {
      const compressed = compressGeneratedImage(bestCandidate.rendered.buffer, 'png');
      const assetRef = saveImage(compressed.buffer, `.${compressed.extension}`);
      recordImageSourceMapping(assetRef, bestCandidate.sourceFile);
      Object.assign(result, {
        source_file: bestCandidate.sourceFile,
        asset_ref: assetRef,
        width: compressed.width,
        height: compressed.height,
        status: 'success',
      });
      return null;
    }

    if (exhaustedImageIds.has(image_id)) {
      const fatal = new Error(`配图 ${image_id} 在更换简化内容重绘后仍无法生成（最后错误：${lastError}）`);
      fatal.diagnosed = true;
      Object.assign(result, { status: 'error', stage: 'exhausted', error: fatal.message });
      return fatal;
    }

    exhaustedImageIds.add(image_id);
    Object.assign(result, {
      status: 'error',
      stage: 'exhausted',
      error: `内部自动生成与 ${CODING_SOURCE_MAX_REPAIRS} 次源码修复均无法成图（最后错误：${lastError}）。原提示词构图过于复杂或无法完成绘图，禁止读取或修改旧源码；请将该插图位置更换为节点更少、结构更简单的图片内容（按需同步调整正文 figure 提示词与图注）后重新提交 generate-section-images（仅限 1 次简化重绘机会）。`,
    });
    return null;
  }

  // 等待整批退出后返回结果；每张成功后立即回填正文，暂停时已完成图片已落入正文。
  // details 保留逐项完整结果供程序和会话恢复，模型文本只列未成功或未回填项。
  async function runImageBatch(images, toolSignal, onUpdate, processImage) {
    const combinedSignal = AbortSignal.any([signal, toolSignal].filter(Boolean));
    combinedSignal.throwIfAborted();
    beforeApply();
    if (new Set(images.map(image => image.image_id)).size !== images.length) throw new Error('同一任务文件中图片的 image_id 不能重复');
    const currentImage = readImageReferences(images);
    const skipped = image => { try { return completedImage(currentImage(image), image); } catch { return false; } };
    report('images', '正在生成图片与本地转图', images.map(image => skipped(image)
      ? { id: image.image_id, kind: image.kind, status: 'success', asset_ref: currentImage(image).asset_ref }
      : { id: image.image_id, kind: image.kind, status: image.source_file ? 'rendering' : 'generating', source_ready: Boolean(image.source_file) }));
    let completed = 0;
    let batchFatalError = null;
    let balanceError = null;
    const guard = createAiBatchGuard({ signal: combinedSignal });
    const results = await Promise.all(images.map(async image => {
      const result = { image_id: image.image_id, kind: image.kind,
        ...(image.source_file ? { source_file: image.source_file } : {}),
        ...(image.kind !== 'ai' ? { frame_size: image.frame_size } : {}),
        stage: image.source_file ? 'render' : 'generate' };
      try {
        guard.signal.throwIfAborted();
        const current = currentImage(image);
        if (completedImage(current, image)) {
          Object.assign(result, { status: 'skipped', stage: 'complete', asset_ref: current.asset_ref });
        } else {
          const fatal = await processImage(image, result, guard.signal, current);
          if (fatal && !batchFatalError) batchFatalError = fatal;
          guard.success();
          if (result.status === 'success') {
            result.stage = 'complete';
            // 回填为同步读写，成功图片不因随后暂停而丢失；失败保留图片地址供批量回填工具重试。
            const [applied] = applyImageReferences([{ image_id: image.image_id, asset_ref: result.asset_ref, previous_asset_ref: current.asset_ref }]);
            Object.assign(result, applied.status === 'success' ? { applied: true } : { applied: false, previous_asset_ref: current.asset_ref, apply_error: applied.error });
          }
        }
      } catch (error) {
        if (isInsufficientBalanceError(error) && !balanceError) balanceError = error;
        const cancelled = isBatchCancelled(error, guard.signal);
        if (!cancelled) guard.failure(error);
        Object.assign(result, { status: cancelled ? 'cancelled' : 'error', error: error.message });
      }
      report('images', '正在生成图片与本地转图', [imageProgress(result)]);
      onUpdate?.(toolResult({ completed: ++completed, total: images.length, result }));
      return result;
    }));
    const applied = results.filter(result => result.applied !== undefined);
    if (applied.length) report('image-apply', '正在回填图片地址', applied.map(result => ({ id: result.image_id, status: result.applied ? 'success' : 'error' })));
    const finalBalanceError = balanceError || aiService?.getScopeHaltedError?.();
    if (finalBalanceError) {
      failTask(finalBalanceError);
      throw finalBalanceError;
    }
    // 与暂停一样先保留本批结果，再由所属任务以服务端错误或二次重绘耗尽错误结束。
    if (guard.error) failTask(guard.error);
    if (!guard.error && batchFatalError && !combinedSignal.aborted) {
      failTask(batchFatalError);
      throw batchFatalError;
    }
    const unresolved = results.filter(result => result.status !== 'skipped' && (result.status !== 'success' || !result.applied));
    const cancelled = guard.signal.aborted ? { cancelled: true } : {};
    const output = toolResult({ results, ...cancelled }, { total: results.length, applied: applied.filter(result => result.applied).length,
      skipped: results.filter(result => result.status === 'skipped').length, unresolved, ...cancelled });
    if (unresolved.length) output.isError = true;
    return output;
  }

  // 支持多批 wait=false 非阻塞投递与末批 wait=true 统一汇合；相同 image_id 在途或本轮已成图自动去重复用。
  async function submitOrJoinImageFlight(images, wait, toolSignal, onUpdate, processImage) {
    const callerSignal = AbortSignal.any([signal, toolSignal].filter(Boolean));
    callerSignal.throwIfAborted();
    beforeApply();
    if (new Set(images.map(image => image.image_id)).size !== images.length) throw new Error('同一任务文件中图片的 image_id 不能重复');
    const currentImage = readImageReferences(images);
    const skipped = image => { try { return completedImage(currentImage(image), image); } catch { return false; } };

    let session = flightSession;
    if (!session) {
      session = {
        entries: new Map(),
        guard: createAiBatchGuard({ signal }),
        fatalError: null,
        balanceError: null,
        pendingTracked: false,
        released: false,
      };
      flightSession = session;
      signal?.addEventListener?.('abort', () => releaseFlightSession(session), { once: true });
    }

    const newImages = images.filter((image) => {
      const existing = session.entries.get(image.image_id);
      if (!existing) return true;
      if (!existing.settled) return false;
      return existing.result.status !== 'success' && existing.result.status !== 'skipped';
    });

    if (newImages.length) {
      report('images', '正在生成图片与本地转图', newImages.map(image => skipped(image)
        ? { id: image.image_id, kind: image.kind, status: 'success', asset_ref: currentImage(image).asset_ref }
        : { id: image.image_id, kind: image.kind, status: 'generating', source_ready: false }));
    }

    for (const image of newImages) {
      const result = {
        image_id: image.image_id,
        kind: image.kind,
        ...(image.kind !== 'ai' ? { frame_size: image.frame_size } : {}),
        stage: 'generate',
      };
      const entry = { result, settled: false, promise: null };
      entry.promise = (async () => {
        try {
          session.guard.signal.throwIfAborted();
          const current = currentImage(image);
          if (completedImage(current, image)) {
            Object.assign(result, { status: 'skipped', stage: 'complete', asset_ref: current.asset_ref });
          } else {
            const fatal = await processImage(image, result, session.guard.signal, current);
            if (fatal && !session.fatalError) session.fatalError = fatal;
            session.guard.success();
            if (result.status === 'success') {
              result.stage = 'complete';
              const latestCurrent = readImageReferences([image])(image);
              const [applied] = applyImageReferences([{ image_id: image.image_id, asset_ref: result.asset_ref, previous_asset_ref: latestCurrent.asset_ref }]);
              Object.assign(result, applied.status === 'success' ? { applied: true } : { applied: false, previous_asset_ref: latestCurrent.asset_ref, apply_error: applied.error });
            }
          }
        } catch (error) {
          if (isInsufficientBalanceError(error) && !session.balanceError) session.balanceError = error;
          const cancelled = isBatchCancelled(error, session.guard.signal);
          if (!cancelled) session.guard.failure(error);
          Object.assign(result, { status: cancelled ? 'cancelled' : 'error', error: error.message });
        } finally {
          entry.settled = true;
        }
        report('images', '正在生成图片与本地转图', [imageProgress(result)]);
        return result;
      })();
      session.entries.set(image.image_id, entry);
    }

    if (wait === false) {
      if (!session.pendingTracked) {
        session.pendingTracked = true;
        activity.pending += 1;
      }
      const allEntries = [...session.entries.values()];
      const summary = {
        queued_this_batch: newImages.length,
        total_submitted: allEntries.length,
        in_flight: allEntries.filter(entry => !entry.settled).length,
        completed_so_far: allEntries.filter(entry => entry.settled && entry.result.status === 'success').length,
        skipped_so_far: allEntries.filter(entry => entry.settled && entry.result.status === 'skipped').length,
        waiting: false,
      };
      return toolResult(summary);
    }

    try {
      const allPromises = Promise.all([...session.entries.values()].map(entry => entry.promise));
      if (toolSignal) {
        await Promise.race([
          allPromises,
          new Promise((_, reject) => {
            if (toolSignal.aborted) reject(toolSignal.reason || new Error('工具调用已取消'));
            else toolSignal.addEventListener('abort', () => reject(toolSignal.reason || new Error('工具调用已取消')), { once: true });
          }),
        ]);
      } else {
        await allPromises;
      }
    } finally {
      if ([...session.entries.values()].every(entry => entry.settled) || signal?.aborted) {
        releaseFlightSession(session);
      }
    }

    const results = [...session.entries.values()].map(entry => entry.result);
    const applied = results.filter(result => result.applied !== undefined);
    if (applied.length) report('image-apply', '正在回填图片地址', applied.map(result => ({ id: result.image_id, status: result.applied ? 'success' : 'error' })));
    const finalBalanceError = session.balanceError || aiService?.getScopeHaltedError?.();
    if (finalBalanceError) {
      failTask(finalBalanceError);
      throw finalBalanceError;
    }
    if (session.guard.error) failTask(session.guard.error);
    if (!session.guard.error && session.fatalError && !callerSignal.aborted) {
      failTask(session.fatalError);
      throw session.fatalError;
    }
    const unresolved = results.filter(result => result.status !== 'skipped' && (result.status !== 'success' || !result.applied));
    const cancelled = session.guard.signal.aborted ? { cancelled: true } : {};
    const output = toolResult({ results, ...cancelled }, {
      total: results.length,
      applied: applied.filter(result => result.applied).length,
      skipped: results.filter(result => result.status === 'skipped').length,
      unresolved,
      ...cancelled,
    });
    if (unresolved.length) output.isError = true;
    onUpdate?.(toolResult({ completed: results.length, total: results.length }));
    return output;
  }

  // 主流程在编排与还原后提供最终目标；单节修改直接传入固定目标；投标文件调整按当前目录读取 AI 小节。
  const getTargets = () => new Map(getSections().map(section => [section.id, section]));
  const listFile = `${listDir}/正文图片清单.json`;
  const taskFile = key => taskFilePath(key, taskDir);
  const skipNote = '对应图片已有有效引用时自动跳过，重复提交同一任务文件不会重新生成；需要替换已有图片时该项加 "regenerate": true，原方案图片不重新生成。';
  const hasAi = registerImageKinds.includes('ai');
  const hasSvg = registerImageKinds.includes('svg');
  const sourceKinds = ['html', 'svg'].filter(kind => registerImageKinds.includes(kind));
  const sourceLabel = sourceKinds.map(kind => kind.toUpperCase()).join('/');
  const generateDescription = [
    `读取 ${taskFile('images')} 中的全部图片任务并提交生成，格式为 {"images":[{"image_id":"清单标识","kind":"${imageKindList(registerImageKinds)}","prompt":"…"}]}。image_id 原样使用正文图片清单标识，文件内唯一；kind 须属于当前阶段允许的配图方式。`,
    hasAi ? `AI 项 prompt 按主体、可见元素、视角景别与构图、环境光线依次正向描述画面，写出区分本图的具体视觉元素，保留与正文画框一致的宽高比例及构图方向；画面形式由 style 决定，不写冲突的风格描述，品牌、水印和无关文字的限制由程序统一追加，无须重复罗列。AI 项必填 style，按该图 template 中注明的画面形式选择：${AI_IMAGE_STYLE_OPTIONS}；可选 title 为简短图名；生图尺寸由程序按对应正文 figure 的 data-yb-size 画框比例与当前生图服务自动匹配，不得填写 size。` : '',
    sourceKinds.length ? `${sourceLabel} 项必填 frame_size（与正文 figure 的 data-yb-size 一致）${hasSvg ? '；SVG 项另必填 svg_mode（按配图类型对照表.md 中 svg: 后的子模式填写 infographic、diagram 或 anatomy：infographic=AntV信息图DSL，diagram=出版级蓝图纯SVG，anatomy=iso-kit 3D等轴测工程图脚本）' : ''}，prompt 写明图片类型、表达目的、主要对象/分区/节点及其空间或逻辑关系、准确内容和数据，保留与正文画框一致的宽高比例及构图方向，不只给文件路径或要求模型检索。` : '',
    `${skipNote}${TASK_FILE_WRITING}`,
    `${[hasAi && 'AI 使用生图队列', sourceKinds.length && `${sourceLabel} 使用文本队列生成源码并自动进入本地 Coding 转图队列（工具内自动完成源码提取校验、报错修复与版面优化）`].filter(Boolean).join('，')}；超限自动排队。`,
    allowAsyncBatch ? '图片较少时一次写完直接调用（默认 wait=true）；图片较多需分多批编写时，前几批传 {"wait":false} 非阻塞投递后台并发执行并立即返回，无须等待即可继续覆盖编写并提交下一批，最后一批传 {"wait":true}（或不传 wait）统一等待全部批次完成并汇总结果。' : '',
    `每张成功后程序立即回填正文图片引用，无须再调用回填工具。${allowAsyncBatch ? 'wait=true 汇合时' : ''}返回全量 total、applied（成功并回填数量）、skipped（已有图片跳过数量）和 unresolved；unresolved 只列未成功或回填失败的项，含 status、stage、asset_ref、error，回填失败另有 apply_error 与 previous_asset_ref，可刷新清单后用回填工具重试。`,
    sourceKinds.length ? `${sourceLabel} 若返回 stage="exhausted" 表示内部自动修复已耗尽、原提示词无法成图：禁止读取或修改旧源码，直接将该插图位置更换为节点更少、结构更简单的图片内容（按需同步调整正文 figure 提示词与图注）后重新提交本工具重绘（仅限 1 次机会，二次仍失败任务将终止）。` : '',
    '暂停结果保留已完成产物，恢复仅补未完成项。',
  ].join('');
  const tools = [{
    name: 'list-section-images', label: '读取正文图片清单', executionMode: 'sequential',
    description: `读取本轮目标小节的最新 HTML，整理每张图片的 image_id、生成方式、比例、适配方式、提示词、图注、当前引用及文件存在状态；没有图片的小节不列出。不传 section_ids 时读取全部目标，完整清单写入 ${listFile}，返回 summary：本轮新增图片数、生成方式分布、各布局组数，以及缺少图注、data-yb-fit 或有效引用的图片数量；具体 image_id 见清单文件中的 summary，布局核对和分布统计直接使用 summary。传 section_ids 时只读取这些小节，直接返回其图片明细，不改写清单文件。image_id 原样传给图片工具及回填工具，不自行拼接。reused_original 为原方案图片，只复用、不重新生成。`,
    parameters: Type.Object({ section_ids: Type.Optional(Type.Array(Type.String(), { uniqueItems: true })) }, { additionalProperties: false }),
    async execute(_callId, { section_ids }, toolSignal) {
      const combinedSignal = AbortSignal.any([signal, toolSignal].filter(Boolean));
      combinedSignal.throwIfAborted();
      const { generations } = activeConfig();
      const targets = getTargets();
      report('image-list', '正在整理正文图片清单', (section_ids || [...targets.keys()]).map(id => ({ id, status: 'running' })), { unit: '节' });
      const parsed = [];
      const results = (section_ids || [...targets.keys()]).map(id => {
        combinedSignal.throwIfAborted();
        try {
          if (!targets.has(id)) throw new Error(`不能读取非目标小节：${id}`);
          const { images } = readSectionImages(workspaceDir, targets.get(id), generations);
          parsed.push(...images);
          // 小节 ID 和文件已由分组给出，布局等统计信息汇总到 summary。
          return { section_id: id, status: 'success', images: images.map(({ location, figure_location, section_id, file, layout, table, image_text_left, ...image }) => image) };
        } catch (error) { return { section_id: id, status: 'error', error: error.message }; }
      });
      report('image-list', '图片清单检查完成', results.map(result => ({ id: result.section_id, status: result.status })), { unit: '节', done: true });
      const images = results.flatMap(result => result.images || []);
      const added = parsed.filter(image => !image.reused_original);
      const count = (list, key) => list.reduce((counts, item) => ({ ...counts, [key(item)]: (counts[key(item)] || 0) + 1 }), {});
      const tables = new Set(added.filter(image => image.table).map(image => image.table));
      const inFlightCount = flightSession ? [...flightSession.entries.values()].filter(entry => !entry.settled).length : 0;
      const summary = {
        new_images: added.length, reused_original_images: parsed.length - added.length,
        ...(inFlightCount ? { in_flight_images: inFlightCount } : {}),
        new_images_by_generation: { ...Object.fromEntries([...generations].map(generation => [generation, 0])), ...count(added, image => image.generation) },
        new_layout_groups: { single: added.filter(image => image.layout === 'single').length, imageText: 0, threeImages: 0, fourImages: 0,
          ...count([...tables], table => table.attribs['data-yb-preset'] || 'unknown') },
        missing_caption: parsed.filter(image => !image.caption && !image.image_text_left).map(image => image.image_id),
        missing_fit: parsed.filter(image => !image.fit).map(image => image.image_id),
        missing_asset: parsed.filter(image => !image.asset_exists).map(image => image.image_id),
      };
      const items = images.filter(image => !image.reused_original).map(image => ({ id: image.image_id, kind: ({ aiImage: 'ai', htmlImage: 'html', svgImage: 'svg' })[image.generation], ...(image.asset_exists ? { status: 'success', asset_ref: image.asset_ref } : {}) }));
      if (results.every(result => result.status === 'success')) report('images', `图片清单已整理，复用原图 ${images.filter(image => image.reused_original).length} 张`, items, { inventory: results.filter(result => result.status === 'success').map(result => result.section_id) });
      const listed = results.filter(result => result.status !== 'success' || result.images.length);
      if (section_ids) return toolResult({ summary, results: listed });
      // 全量清单随小节数增长，写入文件供按需读取；模型只接收数量统计和读取失败的小节。
      const { missing_caption, missing_fit, missing_asset, ...counts } = summary;
      const errors = results.filter(result => result.status !== 'success');
      const file = writeListFile(taskWorkspaceDir, 'images', { summary, results: listed }, listDir);
      return toolResult({ summary, results: listed, file }, { file, summary: { ...counts, missing_caption_count: missing_caption.length,
        missing_fit_count: missing_fit.length, missing_asset_count: missing_asset.length }, ...(errors.length ? { errors } : {}) });
    },
  }, {
    name: 'apply-section-images', label: '批量回填正文图片', executionMode: 'sequential',
    description: `图片工具已自动回填成功图片，本工具只用于重试 applied=false 的项或修复原图引用。读取 ${taskFile('applyImages')} 中的全部回填项并提交，格式为 {"images":[{"image_id":"清单标识","asset_ref":"图片工具返回的 asset_ref","previous_asset_ref":"图片工具返回的 previous_asset_ref 或清单中的原引用，未填写时为空字符串"}]}。${TASK_FILE_WRITING}按小节合并保存，只修改 img 的 data-yb-asset-ref。引用已变化则先刷新清单；同一地址重复提交不会重复修改。未成功的项不要写入，原图直接复用。返回 total、success 和 unresolved（回填失败的项及原因），只在本次所需回填全部成功后标记任务完成。`,
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_callId, _params, toolSignal) {
      const combinedSignal = AbortSignal.any([signal, toolSignal].filter(Boolean));
      combinedSignal.throwIfAborted();
      if (flightSession && [...flightSession.entries.values()].some(entry => !entry.settled)) {
        throw new Error('仍有后台配图批次正在生成，请先调用 generate-section-images（wait=true）等待全部配图汇合完成');
      }
      beforeApply();
      const { images } = readTaskFile(taskWorkspaceDir, 'applyImages', taskDir);
      report('image-apply', '正在回填图片地址', images.map(image => ({ id: image.image_id, status: 'running' })));
      if (new Set(images.map(item => item.image_id)).size !== images.length) throw new Error('同一任务文件中回填的 image_id 不能重复');
      const ordered = applyImageReferences(images, combinedSignal);
      report('image-apply', '正在回填图片地址', ordered.map(item => ({ id: item.image_id, status: item.status })));
      return toolResult({ results: ordered }, compactResults(ordered));
    },
  }, ...(registerImageKinds.length ? [{
    name: 'generate-section-images', label: '批量生成正文图片', executionMode: 'sequential',
    description: generateDescription,
    parameters: Type.Object(allowAsyncBatch ? {
      wait: Type.Optional(Type.Boolean({ description: '是否等待已投递批次全部完成后再返回；多批投递时前几批传 false 立即返回继续准备下一批，最后一批传 true（默认 true）统一汇合结果。' })),
    } : {}, { additionalProperties: false }),
    async execute(_callId, params, toolSignal, onUpdate) {
      const { kinds: currentKinds, promptAppendix, aiPromptAppendix } = activeConfig();
      if (!currentKinds.length) throw new Error('当前阶段未开启图片生成');
      const { images } = readTaskFile(taskWorkspaceDir, 'images', taskDir, currentKinds);
      const wait = !allowAsyncBatch || params?.wait !== false;
      return submitOrJoinImageFlight(images, wait, toolSignal, onUpdate, async (image, result, combinedSignal, current) => {
        if (image.kind === 'ai') {
          const { image_id: _id, kind: _kind, regenerate: _regenerate, ...params } = image;
          const aiAppendix = String(aiPromptAppendix || '').trim();
          const finalPrompt = aiAppendix ? `${params.prompt}\n\n${aiAppendix}` : params.prompt;
          const generated = await aiService.generateImage({
            ...params,
            frame_size: current.frame_size,
            prompt: finalPrompt,
            signal: combinedSignal,
          });
          combinedSignal.throwIfAborted();
          // 生图服务的本地路径和预览地址只供程序复制，不写入模型上下文。
          Object.assign(result, { status: 'success', asset_ref: saveImage(fs.readFileSync(generated.file_path), path.extname(generated.file_path)) });
        } else {
          return generateAndRepairCodingImage(image, result, promptAppendix, combinedSignal);
        }
      });
    },
  }] : []), ...sourceKinds.map(kind => ({
    name: `render-${kind}-image`, label: kind === 'html' ? '批量 HTML 转图片' : '批量 SVG 转图片',
    description: `仅用于对工作区已有独立源码文件重新本地转图（如专项校验要求调整配色或用户明确要求局部微调已有图片文字样式后重转）；首次生图由 generate-section-images 自动完成转图与源码修复，无须调用本工具。读取 ${taskFile(kind === 'html' ? 'renderHtml' : 'renderSvg')} 中的全部转图任务并提交，格式为 {"images":[{"image_id":"沿用图片清单中的 image_id","source_file":"当前工作区内的源码相对路径，如 ${kind === 'html' ? '图片/示意图.html' : '图片/示意图.infographic、.svg 或 .iso.js'}","frame_size":"与正文 figure 的 data-yb-size 一致"}]}，源码使用 UTF-8，不带 Markdown 围栏。frame_size 设计尺寸：square=1240×1240，wide=1240×827，tall=1240×1653，panorama=1240×698；${kind === 'html' ? 'HTML 以 body 为固定画布（包含四周40px内边距），程序以2倍像素输出。' : '本工具按 source_file 后缀自动路由：.infographic 走本地 AntV Infographic 信息图引擎，.svg 走纯静态 SVG 渲染（含穿框/压线/重叠质检），.iso.js 走内置 iso-kit 3D 等轴测编译后渲染，统一按固定画布以2倍像素输出。'}提交条目默认按最新 source_file 重新转图并自动回填替换正文已有图片引用（原方案图片不重新生成）。${TASK_FILE_WRITING}由本地 Coding 转图队列控制并发并转为图片。返回 total、applied、skipped 和 unresolved，unresolved 只列未成功或回填失败的项及其 status、源码路径、layout_issues、error 或 apply_error。${codingImageOptimization ? '返回 needs_repair 时，按 layout_issues 修改源码后重新渲染，直到成功。' : ''}只对需要修正的项修改源码后重新提交，保留其他结果。`,
    executionMode: 'sequential',
    parameters: Type.Object({}, { additionalProperties: false }),
    // 对工作区已修改的源码重新本地转图并替换正文旧图片引用；默认启用 regenerate（原方案图片仍受保护跳过）。
    async execute(_callId, _params, toolSignal, onUpdate) {
      const { kinds: currentKinds } = activeConfig();
      if (!currentKinds.includes(kind)) throw new Error(`当前阶段未开启 ${kind.toUpperCase()} 转图`);
      const { images } = readTaskFile(taskWorkspaceDir, kind === 'html' ? 'renderHtml' : 'renderSvg', taskDir);
      return runImageBatch(images.map(image => ({ ...image, kind, regenerate: image.regenerate ?? true })), toolSignal, onUpdate,
        async (_image, result, combinedSignal) => renderImage(result, combinedSignal));
    },
  }))];
  const externalRoot = contentBodyDir || resourceWorkspaceDir;
  return externalRoot && externalRoot !== taskWorkspaceDir ? tools.map(tool => ({
    ...tool, description: `任务 JSON 和清单位于当前工作区；正文、图片及 source_file 相对路径属于正式资源根 ${externalRoot}。${tool.description}`,
  })) : tools;
}

module.exports = { IMAGE_SOURCE_MAP_FILE, buildImageSourceSystemPrompt, createContentGenerationImageTools, validateContentImageReferences, imageToolNames };
