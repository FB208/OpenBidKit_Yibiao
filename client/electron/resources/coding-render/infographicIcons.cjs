// 离线 SVG 图标字典：供 @antv/infographic 的 registerResourceLoader 本地加载，避免离线或断网时请求外网图标库。
// 图标采用统一的 24x24 简洁商务线框风格，颜色继承 currentColor，由 AntV 信息图引擎自动着色。

const SVG_OPEN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">';
const SVG_CLOSE = '</svg>';

const wrap = (body) => `${SVG_OPEN}${body}${SVG_CLOSE}`;

const RAW_ICONS = {
  // 系统与设备
  server: '<rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><circle cx="7" cy="7" r="0.8" fill="currentColor"/><circle cx="7" cy="17" r="0.8" fill="currentColor"/><line x1="11" y1="7" x2="17" y2="7"/><line x1="11" y1="17" x2="17" y2="17"/>',
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/>',
  network: '<circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="18" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M12 7.5v4.5M12 12l-5.5 4M12 12l5.5 4"/>',
  cloud: '<path d="M6.5 19h11a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.6 9.4 3.8 3.8 0 0 0 6.5 19z"/>',
  sensor: '<circle cx="12" cy="12" r="2.5"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.5 5.5a9 9 0 0 0 0 13M18.5 5.5a9 9 0 0 1 0 13"/>',
  camera: '<path d="M4 8h3l2-2.5h6L17 8h3a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 4 8z"/><circle cx="12" cy="14" r="3.5"/>',
  cpu: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><rect x="10" y="10" width="4" height="4"/><path d="M9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  antenna: '<path d="M12 11v10M8 21h8M12 11l-5-7M12 11l5-7M6 7h12"/>',
  power: '<path d="M13 2 4.5 13h6.5L10 22l9.5-11H13z"/>',
  device: '<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16v4"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M12.5 15h4.5"/>',
  dashboard: '<path d="M4 17a8 8 0 1 1 16 0"/><path d="m12 17 4-5"/><circle cx="12" cy="17" r="1.5"/>',
  wifi: '<path d="M4 9.5a11.5 11.5 0 0 1 16 0M7.2 13a7 7 0 0 1 9.6 0M10.4 16.5a2.5 2.5 0 0 1 3.2 0"/><circle cx="12" cy="19.5" r="0.8" fill="currentColor"/>',
  code: '<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 6l-3 12"/>',

  // 人员与组织
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  team: '<circle cx="9" cy="8" r="3"/><path d="M3 20a6 6 0 0 1 12 0"/><circle cx="17" cy="9" r="2.2"/><path d="M16 14.5a4.5 4.5 0 0 1 5 5.5"/>',
  manager: '<circle cx="12" cy="7" r="3.2"/><path d="M5 20a7 7 0 0 1 14 0"/><path d="m12 13 1.5 3.5L12 19l-1.5-2.5z"/>',
  engineer: '<path d="M5 12a7 7 0 0 1 14 0"/><path d="M3 12h18M12 5v4"/><path d="M7 16a5 5 0 0 0 10 0"/>',
  support: '<path d="M4 13v-1a8 8 0 0 1 16 0v1"/><rect x="3" y="13" width="3.5" height="6" rx="1.5"/><rect x="17.5" y="13" width="3.5" height="6" rx="1.5"/><path d="M18 19v1a2 2 0 0 1-2 2h-4"/>',
  training: '<path d="m2 9 10-5 10 5-10 5z"/><path d="M6 11v5c0 1.8 2.7 3 6 3s6-1.2 6-3v-5"/><path d="M22 9v6"/>',
  badge: '<rect x="4" y="5" width="16" height="14" rx="2"/><circle cx="9.5" cy="11.5" r="2"/><path d="M14 10h4M14 14h3.5"/>',
  phone: '<path d="M6.5 3h3l1.5 4-2 1.8a12 12 0 0 0 6.2 6.2L17 13l4 1.5v3a2 2 0 0 1-2.2 2A16.5 16.5 0 0 1 4.5 5.2 2 2 0 0 1 6.5 3z"/>',

  // 流程与管理
  check: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.8-5.2"/>',
  shield: '<path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6z"/><path d="m9.2 12 2 2 3.8-4"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11"/><circle cx="12" cy="16" r="1.2" fill="currentColor"/>',
  alert: '<path d="M10.6 4.2 3.2 17.5A1.6 1.6 0 0 0 4.6 20h14.8a1.6 1.6 0 0 0 1.4-2.5L13.4 4.2a1.6 1.6 0 0 0-2.8 0z"/><line x1="12" y1="9.5" x2="12" y2="14"/><circle cx="12" cy="17" r="0.8" fill="currentColor"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M8 3v4M16 3v4M3.5 10h17M8 14h3M13 14h3M8 17.5h3"/>',
  clipboard: '<rect x="5" y="4.5" width="14" height="16.5" rx="2"/><path d="M9 3h6v3H9zM8.5 11h7M8.5 15h5"/>',
  document: '<path d="M6 3.5h8l4 4v13H6z"/><path d="M14 3.5v4h4M9 12h6M9 16h6"/>',
  folder: '<path d="M3 6.5a1.5 1.5 0 0 1 1.5-1.5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  wrench: '<path d="M14.7 6.3a4.5 4.5 0 0 0-5.8 5.8L4 17l3 3 4.9-4.9a4.5 4.5 0 0 0 5.8-5.8l-2.6 2.6-2.2-2.2z"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M4.2 7.5l2.2 1.2M17.6 15.3l2.2 1.2M3 12h2.5M18.5 12H21M4.2 16.5l2.2-1.2M17.6 8.7l2.2-1.2"/>',
  sync: '<path d="M4 11a8 8 0 0 1 13.7-5.3L20 8M20 4v4h-4"/><path d="M20 13a8 8 0 0 1-13.7 5.3L4 16M4 20v-4h4"/>',
  target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>',
  flag: '<path d="M5 3v18M5 4h11l-2.2 4L16 12H5"/>',
  star: '<path d="m12 3.5 2.6 5.3 5.9.9-4.2 4.1 1 5.8L12 16.8l-5.3 2.8 1-5.8-4.2-4.1 5.9-.9z"/>',
  layers: '<path d="m12 3 9 4.8-9 4.8-9-4.8z"/><path d="m3 12.2 9 4.8 9-4.8M3 16.4l9 4.8 9-4.8"/>',
  workflow: '<rect x="3" y="4" width="6" height="5" rx="1"/><rect x="15" y="4" width="6" height="5" rx="1"/><rect x="9" y="15" width="6" height="5" rx="1"/><path d="M9 6.5h6M12 9v6"/>',
  award: '<circle cx="12" cy="9" r="5.5"/><path d="M9 14v7l3-2 3 2v-7"/>',
  book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 0 4 22z"/><path d="M4 17.5h16"/>',
  key: '<circle cx="8" cy="12" r="3.8"/><path d="M11.8 12H21M18 12v3M15 12v2"/>',
  bell: '<path d="M6 15.5h12l-1.5-2.5V10a4.5 4.5 0 0 0-9 0v3z"/><path d="M10 18.5a2 2 0 0 0 4 0"/>',
  list: '<line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="5" cy="6" r="1" fill="currentColor"/><circle cx="5" cy="12" r="1" fill="currentColor"/><circle cx="5" cy="18" r="1" fill="currentColor"/>',
  scale: '<path d="M12 4v16M6 20h12M4 8h16"/><path d="m6 8-2.5 5h5zM18 8l-2.5 5h5z"/>',

  // 工程、现场与数据
  building: '<rect x="5" y="3" width="14" height="18" rx="1"/><path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2M10 21v-3h4v3"/>',
  factory: '<path d="M3 20V10l5 3V10l5 3V6h8v14z"/><path d="M16 11h2M16 15h2"/>',
  hospital: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M12 8v8M8 12h8"/>',
  map: '<path d="M3 6.5 9 4l6 2.5L21 4v13.5L15 20l-6-2.5L3 20z"/><path d="M9 4v13.5M15 6.5V20"/>',
  route: '<circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="6" r="2.2"/><path d="M8.2 18H14a3 3 0 0 0 0-6H10a3 3 0 0 1 0-6h5.8"/>',
  truck: '<rect x="2.5" y="6" width="12.5" height="10" rx="1"/><path d="M15 9h4l2.5 3.5V16H15z"/><circle cx="7" cy="18" r="2"/><circle cx="18" cy="18" r="2"/>',
  warehouse: '<path d="M3 9 12 4l9 5v11H3z"/><path d="M7 20v-7h10v7M10 16h4"/>',
  fire: '<path d="M12 3c2.5 3 5 5.4 5 9a5 5 0 1 1-10 0c0-2 .9-3.8 2.2-5.2 0 1.6.9 2.7 2 3.2.2-2.4.8-4.8.8-7z"/>',
  medical: '<path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6z"/>',
  leaf: '<path d="M5 19c2-7 7-12 15-14-1 9-6 14-13 14-1 0-1.5 0-2 0z"/><path d="M5 19 12 12"/>',
  'chart-bar': '<path d="M4 20h16"/><rect x="6" y="12" width="3" height="8"/><rect x="11" y="7" width="3" height="13"/><rect x="16" y="10" width="3" height="10"/>',
  'chart-line': '<path d="M4 20h16M4 4v16"/><path d="m7 15 4-4 3 2.5 5-6"/>',
  'chart-pie': '<path d="M12 3v9h9A9 9 0 1 1 12 3z"/><path d="M14.5 3.4A9 9 0 0 1 20.6 9.5H14.5z"/>',
  'trend-up': '<path d="m4 17 6-6 4 4 6-7"/><path d="M15 8h5v5"/>',
  money: '<circle cx="12" cy="12" r="9"/><path d="M14.8 9.2c-.5-1-1.6-1.5-2.8-1.5-1.6 0-2.8.9-2.8 2.1s1.1 1.8 2.8 2.2c1.8.4 3 1 3 2.4s-1.3 2.3-3 2.3c-1.5 0-2.6-.6-3.1-1.7M12 6.2v11.6"/>',
  box: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12 4 7.5M12 12l8-4.5M12 12v9"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2.2 5.2-5.2 2.2 2.2-5.2z"/>',
  globe: '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3.5 9h17M3.5 15h17"/>',
  lightbulb: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.7.6 1 1.3 1 2.1h5c0-.8.3-1.5 1-2.1A6 6 0 0 0 12 3z"/>',
};

// 中文与常见英文别名映射到标准字典 key，兼容模型自由填写或 mdi/<name> 习惯。
const ICON_ALIASES = {
  // 英文别名
  'shield-check': 'shield', 'security': 'shield', 'safe': 'shield', 'safety': 'shield',
  'check-circle': 'check', 'done': 'check', 'verify': 'check', 'ok': 'check', 'approve': 'check',
  'account': 'user', 'person': 'user', 'people': 'team', 'group': 'team', 'users': 'team', 'org': 'team',
  'warning': 'alert', 'error': 'alert', 'risk': 'alert', 'danger': 'alert',
  'time': 'clock', 'schedule': 'calendar', 'plan': 'calendar', 'milestone': 'flag',
  'file': 'document', 'doc': 'document', 'report': 'document', 'note': 'clipboard', 'checklist': 'clipboard',
  'tool': 'wrench', 'tools': 'wrench', 'repair': 'wrench', 'maintain': 'wrench', 'maintenance': 'wrench',
  'settings': 'gear', 'cog': 'gear', 'config': 'gear', 'process': 'workflow', 'flow': 'workflow',
  'refresh': 'sync', 'cycle': 'sync', 'loop': 'sync', 'pdca': 'sync',
  'monitor': 'device', 'desktop': 'device', 'computer': 'device', 'screen': 'device',
  'chart': 'chart-bar', 'bar': 'chart-bar', 'line': 'chart-line', 'pie': 'chart-pie', 'analytics': 'trend-up', 'growth': 'trend-up',
  'cost': 'money', 'budget': 'money', 'finance': 'money',
  'site': 'building', 'office': 'building', 'construction': 'factory', 'plant': 'factory',
  'health': 'hospital', 'clinic': 'medical', 'clean': 'leaf', 'green': 'leaf', 'eco': 'leaf',
  'logistics': 'truck', 'delivery': 'truck', 'transport': 'truck', 'storage': 'warehouse',
  'location': 'map', 'path': 'route', 'navigation': 'compass', 'idea': 'lightbulb', 'innovation': 'lightbulb',
  'quality': 'award', 'certificate': 'award', 'rule': 'scale', 'standard': 'book', 'law': 'scale',
  'service': 'support', 'headset': 'support', 'help': 'support', 'education': 'training', 'learn': 'training',
  'iot': 'sensor', 'signal': 'antenna', 'wireless': 'wifi', 'electric': 'power', 'energy': 'power',
  'package': 'box', 'cube': 'box', 'module': 'layers', 'architecture': 'layers', 'stack': 'layers',
  // 中文关键词
  '服务器': 'server', '机房': 'server', '数据库': 'database', '数据': 'database', '网络': 'network', '云': 'cloud',
  '传感': 'sensor', '监测': 'sensor', '监控': 'camera', '芯片': 'cpu', '算力': 'cpu', '通信': 'antenna', '电力': 'power', '设备': 'device', '终端': 'terminal', '仪表': 'dashboard',
  '人员': 'user', '团队': 'team', '组织': 'team', '管理': 'manager', '项目经理': 'manager', '工程': 'engineer', '施工': 'engineer', '运维': 'support', '售后': 'support', '服务': 'support', '培训': 'training', '资质': 'badge', '电话': 'phone',
  '验收': 'check', '合格': 'check', '通过': 'check', '安全': 'shield', '防护': 'shield', '保密': 'lock', '权限': 'lock', '风险': 'alert', '告警': 'alert', '应急': 'alert', '时间': 'clock', '响应': 'clock', '进度': 'calendar', '计划': 'calendar', '清单': 'clipboard', '检查': 'clipboard', '文档': 'document', '归档': 'folder', '巡检': 'search', '排查': 'search', '维修': 'wrench', '调试': 'wrench', '配置': 'gear', '闭环': 'sync', '循环': 'sync', '目标': 'target', '里程碑': 'flag', '重点': 'star', '分层': 'layers', '架构': 'layers', '流程': 'workflow', '质量': 'award', '规范': 'book', '标准': 'scale', '通知': 'bell',
  '建筑': 'building', '园区': 'building', '厂房': 'factory', '医院': 'hospital', '医疗': 'medical', '平面': 'map', '路线': 'route', '物流': 'truck', '运输': 'truck', '仓储': 'warehouse', '备件': 'box', '消防': 'fire', '环保': 'leaf', '绿色': 'leaf', '统计': 'chart-bar', '趋势': 'trend-up', '成本': 'money', '预算': 'money', '创新': 'lightbulb',
};

const FALLBACK_ICON_SVG = wrap('<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.2" fill="currentColor"/>');

const INFOGRAPHIC_ICONS = Object.fromEntries(
  Object.entries(RAW_ICONS).map(([key, body]) => [key, wrap(body)]),
);

const INFOGRAPHIC_ICON_KEYS = Object.keys(INFOGRAPHIC_ICONS);

// 按原始字符串归一化并查找本地离线 SVG 图标，未命中时返回简洁几何圆点徽标，确保零外网请求。
function resolveOfflineIconSvg(raw) {
  const text = String(raw || '').trim();
  if (!text) return FALLBACK_ICON_SVG;
  const lower = text.toLowerCase();
  const stripped = lower.replace(/^(?:local|mdi|lucide|icon|ref:custom):?\//, '').replace(/^(?:local|mdi|lucide):/, '').trim();
  if (INFOGRAPHIC_ICONS[stripped]) return INFOGRAPHIC_ICONS[stripped];
  if (ICON_ALIASES[stripped]) return INFOGRAPHIC_ICONS[ICON_ALIASES[stripped]];
  for (const [alias, target] of Object.entries(ICON_ALIASES)) {
    if (lower.includes(alias) || text.includes(alias)) return INFOGRAPHIC_ICONS[target];
  }
  for (const key of INFOGRAPHIC_ICON_KEYS) {
    if (stripped.includes(key)) return INFOGRAPHIC_ICONS[key];
  }
  return FALLBACK_ICON_SVG;
}

module.exports = {
  INFOGRAPHIC_ICONS,
  INFOGRAPHIC_ICON_KEYS,
  ICON_ALIASES,
  FALLBACK_ICON_SVG,
  resolveOfflineIconSvg,
};
