import { corsHeaders, methodNotAllowed } from '../http.js';
import { queryPublicDailyTokenTrend } from '../services/analyticsStatsStore.js';
import { logQueryError } from '../utils.js';

const PUBLIC_TREND_PROJECT_NAME = 'yibiao-client';
const PUBLIC_TREND_DAYS = new Set([7, 30, 90]);
const SVG_CACHE_CONTROL = 'public, max-age=1800, s-maxage=3600';
const FONT_FAMILY = "'PingFang SC', 'Microsoft YaHei', 'Hiragino Sans GB', 'Noto Sans CJK SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";

const THEMES = {
  light: {
    bg: '#ffffff',
    border: '#e2e8f0',
    title: '#0f172a',
    subtitle: '#64748b',
    cardBg: '#f8fafc',
    cardBorder: '#e2e8f0',
    cardLabel: '#64748b',
    cardValue: '#0f172a',
    cardAccent: '#2563eb',
    grid: '#e2e8f0',
    axis: '#64748b',
    line: '#2563eb',
    areaTop: '#3b82f6',
    areaTopOpacity: '0.24',
    areaBottomOpacity: '0.01',
    dotFill: '#ffffff',
    peakHalo: '#93c5fd',
    peakBg: '#eff6ff',
    peakBorder: '#bfdbfe',
    peakText: '#1d4ed8',
  },
  dark: {
    bg: '#0d1117',
    border: '#30363d',
    title: '#f0f6fc',
    subtitle: '#8b949e',
    cardBg: '#161b22',
    cardBorder: '#30363d',
    cardLabel: '#8b949e',
    cardValue: '#f0f6fc',
    cardAccent: '#60a5fa',
    grid: '#21262d',
    axis: '#8b949e',
    line: '#60a5fa',
    areaTop: '#3b82f6',
    areaTopOpacity: '0.32',
    areaBottomOpacity: '0.02',
    dotFill: '#0d1117',
    peakHalo: '#1d4ed8',
    peakBg: '#172554',
    peakBorder: '#1e40af',
    peakText: '#bfdbfe',
  },
};

// 格式化 Token 数值为简洁英文或中文单位。
function formatTokens(value, lang = 'zh') {
  const num = Number(value) || 0;
  const fixed = (ratio) => {
    const text = ratio >= 100 ? ratio.toFixed(0) : ratio.toFixed(1);
    return text.replace(/\.0$/, '');
  };
  if (lang === 'en') {
    if (num >= 1e12) return `${fixed(num / 1e12)}T`;
    if (num >= 1e9) return `${fixed(num / 1e9)}B`;
    if (num >= 1e6) return `${fixed(num / 1e6)}M`;
    if (num >= 1e3) return `${fixed(num / 1e3)}K`;
    return String(Math.round(num));
  }
  if (num >= 1e12) return `${fixed(num / 1e12)}万亿`;
  if (num >= 1e8) return `${fixed(num / 1e8)}亿`;
  if (num >= 1e4) return `${fixed(num / 1e4)}万`;
  return String(Math.round(num));
}

// 计算规整的纵轴步长，确保刻度易读。
function niceStep(rough) {
  const pow = Math.pow(10, Math.floor(Math.log10(rough || 1)));
  for (const multiplier of [1, 2, 5, 10]) {
    if (rough <= multiplier * pow) return multiplier * pow;
  }
  return 10 * pow;
}

// 转义 SVG 文本中的特殊字符。
function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// 将每日文本 Token 总量数据渲染为跨平台兼容的纯内联 SVG 折线图（支持 zh / en）。
export function renderDailyTokenTrendSvg(trend, themeName = 'light', lang = 'zh') {
  const palette = THEMES[themeName] || THEMES.light;
  const isEn = lang === 'en';
  const dates = trend.dates || [];
  const total = trend.total || [];
  const days = trend.days || dates.length || 30;

  const width = 960;
  const height = 356;
  const chartLeft = 72;
  const chartRight = 932;
  const chartTop = 104;
  const chartBottom = 310;
  const innerWidth = chartRight - chartLeft;
  const innerHeight = chartBottom - chartTop;

  const sumTokens = total.reduce((acc, value) => acc + value, 0);
  const avgTokens = dates.length ? sumTokens / dates.length : 0;
  let peakIndex = 0;
  let peakTokens = 0;
  for (let index = 0; index < total.length; index += 1) {
    if (total[index] >= peakTokens) {
      peakTokens = total[index];
      peakIndex = index;
    }
  }

  const windowRangeText = dates.length >= 2
    ? `${dates[0]} ~ ${dates[dates.length - 1]}`
    : (dates[0] || (isEn ? 'No data' : '暂无数据'));
  const titleText = isEn
    ? 'OpenBidKit AI · Daily Global Text Token Usage'
    : '易标 AI · 全网每日文本 Token 用量趋势';
  const ariaLabel = isEn
    ? 'OpenBidKit daily global text token usage trend chart'
    : '易标投标工具箱全网每日文本 Token 用量趋势图';
  const subtitle = isEn
    ? `Last ${days} completed days (${windowRangeText} · updated daily)`
    : `近 ${days} 天完整日全网文本 Token 统计（${windowRangeText}，每日自动更新）`;

  const cards = [
    { label: isEn ? `${days}-Day Total` : `近 ${days} 天累计`, value: formatTokens(sumTokens, lang), accent: true },
    { label: isEn ? 'Daily Avg' : '日均用量', value: formatTokens(avgTokens, lang), accent: false },
    { label: isEn ? 'Daily Peak' : '单日峰值', value: formatTokens(peakTokens, lang), accent: false },
  ];

  const cardWidth = 122;
  const cardGap = 10;
  const cardsStartX = width - 28 - cards.length * cardWidth - (cards.length - 1) * cardGap;
  const cardMarkup = cards.map((card, index) => {
    const cx = cardsStartX + index * (cardWidth + cardGap);
    const valueColor = card.accent ? palette.cardAccent : palette.cardValue;
    return [
      `<rect x="${cx}" y="20" width="${cardWidth}" height="56" rx="10" fill="${palette.cardBg}" stroke="${palette.cardBorder}" stroke-width="1"/>`,
      `<text x="${cx + 12}" y="40" fill="${palette.cardLabel}" font-size="11.5" font-weight="500">${escapeXml(card.label)}</text>`,
      `<text x="${cx + 12}" y="63" fill="${valueColor}" font-size="17" font-weight="700">${escapeXml(card.value)}</text>`,
    ].join('');
  }).join('');

  const maxValue = Math.max(1, peakTokens);
  const step = niceStep(maxValue / 4);
  const yMax = step * Math.ceil(maxValue / step);
  const xAt = (index) => chartLeft + (dates.length <= 1 ? innerWidth / 2 : (index * innerWidth) / (dates.length - 1));
  const yAt = (value) => chartBottom - (Math.max(0, value) / yMax) * innerHeight;

  const gridLines = [];
  const yLabels = [];
  for (let value = 0; value <= yMax + 1e-6; value += step) {
    const py = yAt(value);
    const isBaseline = value === 0;
    gridLines.push(
      `<line x1="${chartLeft}" y1="${py.toFixed(1)}" x2="${chartRight}" y2="${py.toFixed(1)}" stroke="${palette.grid}" stroke-width="1"${isBaseline ? '' : ' stroke-dasharray="4 4"'}/>`,
    );
    yLabels.push(
      `<text x="${chartLeft - 10}" y="${(py + 4).toFixed(1)}" text-anchor="end" fill="${palette.axis}" font-size="12">${escapeXml(formatTokens(value, lang))}</text>`,
    );
  }

  const xStep = Math.max(1, Math.ceil(dates.length / 6));
  const xLabels = dates.map((date, index) => {
    const isEdge = index === 0 || index === dates.length - 1;
    const nearEnd = index !== dates.length - 1 && dates.length - 1 - index < Math.ceil(xStep / 2);
    if (!isEdge && (index % xStep !== 0 || nearEnd)) return '';
    const anchor = index === 0 ? 'start' : index === dates.length - 1 ? 'end' : 'middle';
    return `<text x="${xAt(index).toFixed(1)}" y="${chartBottom + 22}" text-anchor="${anchor}" fill="${palette.axis}" font-size="12">${escapeXml(date.slice(5))}</text>`;
  }).join('');

  let chartSeriesMarkup = '';
  if (dates.length > 0 && sumTokens > 0) {
    const coords = total.map((value, index) => ({
      x: Number(xAt(index).toFixed(1)),
      y: Number(yAt(value).toFixed(1)),
    }));
    const linePoints = coords.map((pt) => `${pt.x},${pt.y}`).join(' ');
    const areaPath = [
      `M ${coords[0].x} ${chartBottom}`,
      ...coords.map((pt) => `L ${pt.x} ${pt.y}`),
      `L ${coords[coords.length - 1].x} ${chartBottom}`,
      'Z',
    ].join(' ');

    const dots = coords.map((pt, index) => {
      if (index === peakIndex) return '';
      return `<circle cx="${pt.x}" cy="${pt.y}" r="2.6" fill="${palette.dotFill}" stroke="${palette.line}" stroke-width="1.8"/>`;
    }).join('');

    const peakPt = coords[peakIndex];
    const peakDate = (dates[peakIndex] || '').slice(5);
    const badgeText = isEn
      ? `Peak ${formatTokens(peakTokens, lang)} (${peakDate})`
      : `峰值 ${formatTokens(peakTokens, lang)} (${peakDate})`;
    const textVisualWidth = Array.from(badgeText).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 11.5 : 6.8), 0);
    const badgeWidth = Math.max(116, textVisualWidth + 24);
    const badgeX = Math.max(chartLeft + 6, Math.min(chartRight - badgeWidth - 6, peakPt.x - badgeWidth / 2));
    const badgeY = peakPt.y - 38 >= chartTop - 8 ? peakPt.y - 36 : peakPt.y + 14;

    chartSeriesMarkup = [
      `<path d="${areaPath}" fill="url(#ybTrendArea)"/>`,
      `<polyline points="${linePoints}" fill="none" stroke="${palette.line}" stroke-width="2.8" stroke-linejoin="round" stroke-linecap="round"/>`,
      dots,
      `<circle cx="${peakPt.x}" cy="${peakPt.y}" r="8.5" fill="${palette.peakHalo}" fill-opacity="0.35"/>`,
      `<circle cx="${peakPt.x}" cy="${peakPt.y}" r="4.5" fill="${palette.line}" stroke="${palette.bg}" stroke-width="2"/>`,
      `<rect x="${badgeX.toFixed(1)}" y="${badgeY.toFixed(1)}" width="${badgeWidth.toFixed(1)}" height="24" rx="12" fill="${palette.peakBg}" stroke="${palette.peakBorder}" stroke-width="1"/>`,
      `<text x="${(badgeX + badgeWidth / 2).toFixed(1)}" y="${(badgeY + 16).toFixed(1)}" text-anchor="middle" fill="${palette.peakText}" font-size="11.5" font-weight="600">${escapeXml(badgeText)}</text>`,
    ].join('');
  } else {
    chartSeriesMarkup = `<text x="${(chartLeft + chartRight) / 2}" y="${(chartTop + chartBottom) / 2}" text-anchor="middle" fill="${palette.subtitle}" font-size="14">${isEn ? 'No data available' : '暂无统计数据'}</text>`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(ariaLabel)}">
  <defs>
    <linearGradient id="ybTrendArea" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${palette.areaTop}" stop-opacity="${palette.areaTopOpacity}"/>
      <stop offset="100%" stop-color="${palette.areaTop}" stop-opacity="${palette.areaBottomOpacity}"/>
    </linearGradient>
    <style>
      text { font-family: ${FONT_FAMILY}; }
    </style>
  </defs>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="16" fill="${palette.bg}" stroke="${palette.border}" stroke-width="1"/>
  <circle cx="36" cy="37" r="5" fill="${palette.line}"/>
  <text x="50" y="43" fill="${palette.title}" font-size="18" font-weight="700">${escapeXml(titleText)}</text>
  <text x="31" y="67" fill="${palette.subtitle}" font-size="12.5">${escapeXml(subtitle)}</text>
  ${cardMarkup}
  ${gridLines.join('')}
  ${yLabels.join('')}
  ${xLabels}
  ${chartSeriesMarkup}
</svg>`;
}

// 公开免鉴权模型趋势 SVG 接口，供 GitHub / AtomGit / Gitee README 直接引用。
export async function handlePublicModelTrendSvg(request, env, url, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return methodNotAllowed();
  }

  const rawDays = Number(url.searchParams.get('days'));
  const days = PUBLIC_TREND_DAYS.has(rawDays) ? rawDays : 30;
  const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
  const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'zh';

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheUrl = new URL(url.origin + url.pathname);
  cacheUrl.searchParams.set('days', String(days));
  cacheUrl.searchParams.set('theme', theme);
  cacheUrl.searchParams.set('lang', lang);
  const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

  if (cache) {
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      return request.method === 'HEAD'
        ? new Response(null, { status: cachedResponse.status, headers: cachedResponse.headers })
        : cachedResponse;
    }
  }

  try {
    const trend = await queryPublicDailyTokenTrend(env, PUBLIC_TREND_PROJECT_NAME, days);
    const svg = renderDailyTokenTrendSvg(trend, theme, lang);
    const headers = {
      ...corsHeaders,
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': SVG_CACHE_CONTROL,
      'X-Content-Type-Options': 'nosniff',
    };
    const response = new Response(svg, { status: 200, headers });

    if (cache) {
      const putPromise = cache.put(cacheKey, response.clone());
      if (ctx?.waitUntil) {
        ctx.waitUntil(putPromise);
      } else {
        await putPromise;
      }
    }

    return request.method === 'HEAD'
      ? new Response(null, { status: 200, headers })
      : response;
  } catch (error) {
    logQueryError('public-model-trend', error);
    return new Response('model trend unavailable', {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}
