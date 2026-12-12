import { assertReady, buildRangeQuery, getEncodedProjectAndDays, loadProjectOptions, requestJson, saveSettings } from '../api.js';
import { escapeHtml, formatNumber } from '../render.js';
import { state } from '../state.js';

// 将配置统计取值转换为中文名称，包含官方生图服务。
function labelConfigValue(groupKey, value) {
  const labels = {
    fileParserProviders: {
      local: '本地解析',
      'mineru-accurate-api': 'MinerU 精准解析 API',
      'mineru-agent-api': 'MinerU-Agent 轻量解析 API',
    },
    textModelProviders: {
      jinlong: '金龙中转站',
      volcengine: '火山方舟',
      deepseek: 'DeepSeek',
      agnes: 'Agnes AI',
      custom: '自定义文本服务',
    },
    imageProviders: { official: '易标官方API', jinlong: '金龙中转站', volcengine: '火山方舟', 'google-ai-studio': 'Google AI Studio', agnes: 'Agnes AI', custom: '自定义生图服务' },
    imageModelStatuses: { untested: '未测试', available: '可用', unavailable: '不可用' },
    bidAnalysisModes: { key: '只解析关键项', full: '完整解析' },
    outlineModes: {
      free: '自由生成',
      aligned: '按评分项对齐',
      'response-file': '完整投标文件',
      'standalone-technical': '技术文件独立成册',
      'standalone-business': '商务标独立成册',
    },
    outlineExpansionModes: {
      'original-only': '仅使用原方案目录',
      'ai-complement': 'AI基于原方案补充',
    },
    tableRequirements: { none: '不要', light: '少量', moderate: '适中', heavy: '大量' },
    useSvgImages: { true: '开启', false: '关闭' },
    useMermaidImages: { true: '开启', false: '关闭' },
    useAiImages: { true: '开启', false: '关闭' },
    imageQuantities: Object.fromEntries(Array.from({ length: 11 }, (_, index) => index * 10).map((ratio) => [String(ratio), ratio ? `${ratio}%` : '0%（无图）'])),
    imageLayoutSingle: { true: '开启', false: '关闭' },
    imageLayoutImageText: { true: '开启', false: '关闭' },
    imageLayoutThreeImages: { true: '开启', false: '关闭' },
    imageLayoutFourImages: { true: '开启', false: '关闭' },
    enableConsistencyAudit: { true: '开启', false: '关闭' },
    consistencyRepairModes: { normal: '普通修复', agent: 'Agent 修复' },
    enableOriginalPlanCoverageAudit: { true: '开启', false: '关闭' },
    wordControlEnabled: { true: '开启', false: '关闭' },
    contentGenerationActions: {
      start: '首次生成',
      'continue': '继续生成',
      regenerate: '重新生成正文',
      retry_minimum_words: '继续补足字数',
      regenerate_section: '小节重新生成',
      recompile_rule_page: '规则和页码重新编制',
    },
  };

  return labels[groupKey]?.[value] || value || '-';
}

function labelModelProvider(groupKey, value) {
  return labelConfigValue(groupKey === 'textModelUsage' ? 'textModelProviders' : 'imageProviders', value);
}

const configUsageGroups = [
  ['fileParserProviders', '文件解析方式'],
  ['imageProviders', '生图服务商'],
  ['imageModelStatuses', '生图模型状态'],
  ['bidAnalysisModes', 'Step 03 解析模式'],
  ['outlineModes', 'Step 02 生成范围'],
  ['outlineExpansionModes', 'Step 02 原方案目录模式'],
  ['tableRequirements', '正文表格需求'],
  ['wordControlEnabled', '控制字数'],
  ['minimumWords', '最少字数'],
  ['maximumWords', '最多字数'],
  ['sectionWords', '每小节字数'],
  ['contentConcurrencies', '正文生成并发速度'],
    ['contentGenerationActions', '正文生成动作'],
    ['enableConsistencyAudit', '全文一致性审计'],
    ['consistencyRepairModes', '全文一致性修复方式'],
    ['enableOriginalPlanCoverageAudit', '原方案覆盖审计'],
    ['useSvgImages', 'SVG 图片'],
    ['useMermaidImages', 'Mermaid 图片（历史）'],
  ['useAiImages', 'AI 生图'],
  ['imageQuantities', '配图比例'],
  ['imageLayoutSingle', '布局·单张图片'],
  ['imageLayoutImageText', '布局·图片表格'],
  ['imageLayoutThreeImages', '布局·三列图片'],
  ['imageLayoutFourImages', '布局·四宫格'],
];

const modelUsageGroups = [
  ['textModelUsage', '文本模型请求'],
  ['imageModelUsage', '生图模型请求'],
];

function renderUsageGroups(target, usage, groups) {
  target.innerHTML = `<div class="usage-grid">${groups.map(([key, label]) => {
    const rows = usage?.[key] || [];
    const body = rows.length
      ? `<table><thead><tr><th>取值</th><th>次数</th></tr></thead><tbody>${rows.map((row) => `
          <tr>
            <td><code>${escapeHtml(labelConfigValue(key, row.value))}</code></td>
            <td>${formatNumber(row.events)}</td>
          </tr>
        `).join('')}</tbody></table>`
      : '<div class="empty">暂无数据</div>';
    return `<div class="usage-card"><h3>${escapeHtml(label)}</h3>${body}</div>`;
  }).join('')}</div>`;
}

function renderModelUsageGroups(target, usage, groups) {
  target.innerHTML = `<div class="usage-grid">${groups.map(([key, label]) => {
    const rows = usage?.[key] || [];
    const body = rows.length
      ? `<table><thead><tr><th>服务商</th><th>域名</th><th>模型</th><th>次数</th><th>Total Tokens</th></tr></thead><tbody>${rows.map((row) => `
          <tr>
            <td><code>${escapeHtml(labelModelProvider(key, row.provider))}</code></td>
            <td><code>${escapeHtml(row.endpoint_host || row.base_url || '-')}</code></td>
            <td><code>${escapeHtml(row.model || '-')}</code></td>
            <td>${formatNumber(row.events)}</td>
            <td>${formatNumber(row.totalTokens)}</td>
          </tr>
        `).join('')}</tbody></table>`
      : '<div class="empty">暂无数据</div>';
    return `<div class="usage-card usage-card-wide"><h3>${escapeHtml(label)}</h3>${body}</div>`;
  }).join('')}</div>`;
}

function fillDatalist(target, values) {
  target.innerHTML = '';
  for (const value of Array.from(new Set(values.filter(Boolean))).sort((a, b) => a.localeCompare(b, 'zh-CN'))) {
    const option = document.createElement('option');
    option.value = value;
    target.appendChild(option);
  }
}

async function loadConfigUsageData(rangeValue) {
  assertReady();
  await loadProjectOptions();
  saveSettings();

  const range = String(rangeValue || 'history');
  const { projectName } = getEncodedProjectAndDays();
  return requestJson(`/api/config-usage?projectName=${projectName}&${buildRangeQuery(range)}`);
}

async function loadModelUsageData(rangeValue) {
  assertReady();
  await loadProjectOptions();
  saveSettings();

  const range = String(rangeValue || 'history');
  const { projectName } = getEncodedProjectAndDays();
  const params = new URLSearchParams(buildRangeQuery(range));
  const provider = state.modelProviderFilter.value.trim();
  const endpointHost = state.modelEndpointFilter.value.trim();
  const model = state.modelNameFilter.value.trim();
  if (provider) params.set('provider', provider);
  if (endpointHost) params.set('endpointHost', endpointHost);
  if (model) params.set('model', model);
  return requestJson(`/api/model-usage?projectName=${projectName}&${params.toString()}`);
}

export async function loadConfigUsage() {
  const data = await loadConfigUsageData(state.configRange.value);
  renderUsageGroups(state.configUsage, data.usage || {}, configUsageGroups);
}

export async function loadModelUsage() {
  const data = await loadModelUsageData(state.modelRange.value);
  const summary = data.summary || {};
  state.modelTextTokens.textContent = formatNumber(summary.textModelUsage?.totalTokens);
  state.modelImageRequests.textContent = formatNumber(summary.imageModelUsage?.events);
  const rows = Object.values(data.usage || {}).flat();
  fillDatalist(state.modelProviderOptions, rows.map((row) => row.provider));
  fillDatalist(state.modelEndpointOptions, rows.map((row) => row.endpoint_host));
  fillDatalist(state.modelNameOptions, rows.map((row) => row.model));
  renderModelUsageGroups(state.modelUsage, data.usage || {}, modelUsageGroups);
}
