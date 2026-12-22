const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TOOL_ID = 'appendix-table-calculator';
const ALLOWED_KINDS = new Set([
  'stage_matrix',
  'column_sum',
  'area_product_sum',
  'schedule_milestones',
]);

// 按指定小数位格式化数值（精度为 0 时输出整数字符串，>0 时输出固定小数位字符串）。
function formatScaledValue(scaledInt, factor, precision) {
  if (precision === 0) return String(Math.round(scaledInt));
  const sign = scaledInt < 0 ? '-' : '';
  const abs = Math.abs(Math.round(scaledInt));
  const intPart = Math.floor(abs / factor);
  const decPart = String(abs % factor).padStart(precision, '0');
  return `${sign}${intPart}.${decPart}`;
}

// 解析非负数值并按精度缩放为整数避免浮点累加误差。
function toScaledInt(raw, factor, label) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${label} 必须为非负数字，实际收到：${raw}`);
  }
  return Math.round(num * factor);
}

// 原子写入 JSON 文件。
function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, filePath);
}

// 执行工程附表结构化数据精确核算并持久化至 专项数据/engineering-appendix.json。
function executeAppendixTableCalculation(params = {}, { contentBodyDir, sessionWorkspaceDir }) {
  const targetBodyDir = contentBodyDir || sessionWorkspaceDir;
  const targetSessionDir = sessionWorkspaceDir || contentBodyDir;
  const tableId = String(params.table_id || '').trim();
  if (!tableId) throw new Error('appendix-table-calculator 必须提供非空的 table_id');
  const kind = String(params.kind || '').trim();
  if (!ALLOWED_KINDS.has(kind)) {
    throw new Error(`未知的附表核算类型 kind="${kind}"（可选：stage_matrix | column_sum | area_product_sum | schedule_milestones）`);
  }
  const rows = params.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`附表 ${tableId} 的 rows 必须是非空数组`);
  }

  const defaultPrecision = kind === 'area_product_sum' ? 2 : 0;
  const precision = params.precision === undefined ? defaultPrecision : Number(params.precision);
  if (!Number.isInteger(precision) || precision < 0 || precision > 4) {
    throw new Error('precision 必须是 0~4 之间的整数');
  }
  const factor = 10 ** precision;

  let stages;
  let computedRows = [];
  let totalsRow = null;
  let summary = {};

  if (kind === 'stage_matrix') {
    const inferredStages = Array.isArray(params.stages) && params.stages.length
      ? params.stages.map(s => String(s).trim()).filter(Boolean)
      : [...new Set(rows.flatMap(row => Object.keys(row?.stage_values || row?.values || {})))];
    if (!inferredStages.length) {
      throw new Error(`stage_matrix 附表 ${tableId} 必须提供 stages 数组或在每行 stage_values 中包含阶段键值`);
    }
    stages = inferredStages;
    const stageSumsScaled = Object.fromEntries(stages.map(stage => [stage, 0]));

    computedRows = rows.map((row, idx) => {
      const sourceValues = row?.stage_values || row?.values || row || {};
      const formattedStageValues = {};
      let rowPeakScaled = 0;
      let rowSumScaled = 0;
      for (const stage of stages) {
        const scaled = toScaledInt(sourceValues[stage] ?? 0, factor, `${tableId} 第 ${idx + 1} 行阶段“${stage}”`);
        stageSumsScaled[stage] += scaled;
        rowSumScaled += scaled;
        if (scaled > rowPeakScaled) rowPeakScaled = scaled;
        formattedStageValues[stage] = formatScaledValue(scaled, factor, precision);
      }
      const { stage_values: _sv, values: _v, ...meta } = row || {};
      return {
        ...meta,
        stage_values: formattedStageValues,
        row_peak: formatScaledValue(rowPeakScaled, factor, precision),
        row_sum: formatScaledValue(rowSumScaled, factor, precision),
      };
    });

    let peakStage = stages[0];
    let peakScaled = stageSumsScaled[peakStage];
    const formattedStageTotals = {};
    for (const stage of stages) {
      const val = stageSumsScaled[stage];
      formattedStageTotals[stage] = formatScaledValue(val, factor, precision);
      if (val > peakScaled) {
        peakScaled = val;
        peakStage = stage;
      }
    }
    totalsRow = { label: '合计', stage_totals: formattedStageTotals };
    summary = {
      row_count: computedRows.length,
      stage_totals: formattedStageTotals,
      peak_stage: peakStage,
      peak_total: formatScaledValue(peakScaled, factor, precision),
    };
  } else if (kind === 'column_sum') {
    const sumColumns = Array.isArray(params.sum_columns) && params.sum_columns.length
      ? params.sum_columns.map(c => String(c).trim()).filter(Boolean)
      : Object.keys(rows[0] || {}).filter(key => typeof rows[0][key] === 'number');
    if (!sumColumns.length) {
      throw new Error(`column_sum 附表 ${tableId} 需指定 sum_columns 或在行对象中包含数值列`);
    }
    const colSumsScaled = Object.fromEntries(sumColumns.map(col => [col, 0]));
    computedRows = rows.map((row, idx) => {
      const next = { ...row };
      for (const col of sumColumns) {
        const rawVal = row?.[col];
        if (rawVal === undefined || rawVal === null || rawVal === '') {
          next[col] = formatScaledValue(0, factor, precision);
          continue;
        }
        const scaled = toScaledInt(rawVal, factor, `${tableId} 第 ${idx + 1} 行列“${col}”`);
        colSumsScaled[col] += scaled;
        next[col] = formatScaledValue(scaled, factor, precision);
      }
      return next;
    });
    const formattedTotals = Object.fromEntries(
      sumColumns.map(col => [col, formatScaledValue(colSumsScaled[col], factor, precision)]),
    );
    totalsRow = { label: '合计', ...formattedTotals };
    summary = {
      row_count: computedRows.length,
      column_totals: formattedTotals,
    };
  } else if (kind === 'area_product_sum') {
    let totalAreaScaled = 0;
    computedRows = rows.map((row, idx) => {
      const hasDimensions = row?.length !== undefined && row?.width !== undefined
        && row.length !== null && row.width !== null && row.length !== '' && row.width !== '';
      let areaScaled;
      if (hasDimensions) {
        const lenNum = Number(row.length);
        const widNum = Number(row.width);
        if (!Number.isFinite(lenNum) || lenNum < 0 || !Number.isFinite(widNum) || widNum < 0) {
          throw new Error(`${tableId} 第 ${idx + 1} 行的 length/width 必须为非负数字`);
        }
        const countNum = row.count === undefined ? 1 : Number(row.count);
        if (!Number.isFinite(countNum) || countNum < 0) {
          throw new Error(`${tableId} 第 ${idx + 1} 行的 count 必须为非负数字`);
        }
        areaScaled = Math.round(lenNum * widNum * countNum * factor);
      } else {
        areaScaled = toScaledInt(row?.area, factor, `${tableId} 第 ${idx + 1} 行 area`);
      }
      totalAreaScaled += areaScaled;
      return {
        ...row,
        area: formatScaledValue(areaScaled, factor, precision),
      };
    });
    const totalAreaStr = formatScaledValue(totalAreaScaled, factor, precision);
    totalsRow = { label: '合计', total_area: totalAreaStr };
    summary = {
      row_count: computedRows.length,
      total_area: totalAreaStr,
    };
  } else if (kind === 'schedule_milestones') {
    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = 0;
    computedRows = rows.map((row, idx) => {
      const name = String(row?.name || row?.task || '').trim();
      if (!name) throw new Error(`${tableId} 第 ${idx + 1} 条工序缺少 name`);
      const startDay = Number(row?.start_day ?? 1);
      const endDay = row?.end_day !== undefined
        ? Number(row.end_day)
        : startDay + Number(row?.duration_days ?? 1) - 1;
      if (!Number.isFinite(startDay) || !Number.isFinite(endDay) || startDay < 1 || endDay < startDay) {
        throw new Error(`${tableId} 工序“${name}”起止天数无效（start_day=${row?.start_day}, end_day=${endDay}）`);
      }
      const durationDays = endDay - startDay + 1;
      if (startDay < minStart) minStart = startDay;
      if (endDay > maxEnd) maxEnd = endDay;
      return {
        ...row,
        name,
        start_day: startDay,
        end_day: endDay,
        duration_days: durationDays,
      };
    });
    const totalDurationDays = computedRows.length ? (maxEnd - minStart + 1) : 0;
    if (params.expected_total_days !== undefined && params.expected_total_days !== null) {
      const expected = Number(params.expected_total_days);
      if (Number.isFinite(expected) && expected > 0 && totalDurationDays > expected) {
        throw new Error(
          `进度计划 ${tableId} 计算总跨度 ${totalDurationDays} 日历天超出项目规定总工期 ${expected} 日历天，请调整工序搭接关系`,
        );
      }
    }
    totalsRow = { label: '总工期跨度', start_day: minStart, end_day: maxEnd, total_duration_days: totalDurationDays };
    summary = {
      milestone_count: computedRows.length,
      start_day: minStart,
      end_day: maxEnd,
      total_duration_days: totalDurationDays,
    };
  }

  const nowIso = new Date().toISOString();
  const tableEntry = {
    table_id: tableId,
    ...(params.section_id ? { section_id: String(params.section_id) } : {}),
    ...(params.title ? { title: String(params.title) } : {}),
    kind,
    precision,
    ...(stages ? { stages } : {}),
    computed_rows: computedRows,
    totals_row: totalsRow,
    summary,
    updated_at: nowIso,
  };

  const appendixRelPath = '专项数据/engineering-appendix.json';
  const bodyAppendixPath = path.join(targetBodyDir, appendixRelPath);
  const existing = fs.existsSync(bodyAppendixPath)
    ? JSON.parse(fs.readFileSync(bodyAppendixPath, 'utf8'))
    : { tables: {} };
  const nextPayload = {
    updated_at: nowIso,
    tables: {
      ...(existing.tables || {}),
      [tableId]: tableEntry,
    },
  };
  writeJsonAtomic(bodyAppendixPath, nextPayload);
  if (targetSessionDir !== targetBodyDir) {
    writeJsonAtomic(path.join(targetSessionDir, appendixRelPath), nextPayload);
  }

  return {
    appendix_file: appendixRelPath,
    table: tableEntry,
  };
}

// 创建挂载给持久 Agent 会话的工程附表计算工具定义。
function createAgentTool({ Type, contentBodyDir, sessionWorkspaceDir, recordInvocation }) {
  return {
    name: TOOL_ID,
    label: '工程附表行列与工期精确计算',
    executionMode: 'sequential',
    description: '对工程附表执行精确行列汇总或工期跨度校验，并将结果持久化至 专项数据/engineering-appendix.json。支持四种 kind：stage_matrix（劳动力/材料分阶段投入矩阵求和与峰值）、column_sum（施工机械/试验检测仪器数值列精确求和）、area_product_sum（临时用地长×宽乘积与总面积合计）、schedule_milestones（施工进度工序起止天数与总工期跨度校验）。',
    parameters: Type.Object({
      table_id: Type.String({ minLength: 1, description: '附表唯一标识（如 labor_plan、main_equipment、temp_land、schedule_plan）' }),
      section_id: Type.Optional(Type.String({ description: '关联的目录小节稳定 ID' })),
      title: Type.Optional(Type.String({ description: '附表名称' })),
      kind: Type.Union([
        Type.Literal('stage_matrix'),
        Type.Literal('column_sum'),
        Type.Literal('area_product_sum'),
        Type.Literal('schedule_milestones'),
      ]),
      precision: Type.Optional(Type.Integer({ minimum: 0, maximum: 4, description: '小数位数（默认面积 2 位、其余 0 位）' })),
      stages: Type.Optional(Type.Array(Type.String(), { description: 'stage_matrix 模式下的有序施工阶段列名数组' })),
      sum_columns: Type.Optional(Type.Array(Type.String(), { description: 'column_sum 模式下需要求和的数值字段名数组' })),
      expected_total_days: Type.Optional(Type.Union([Type.Number(), Type.Null()], { description: 'schedule_milestones 模式下核验的项目总工期日历天上限' })),
      rows: Type.Array(Type.Record(Type.String(), Type.Any()), { minItems: 1, description: '待计算的明细行对象数组' }),
    }, { additionalProperties: false }),
    async execute(_callId, params) {
      const details = executeAppendixTableCalculation(params, { contentBodyDir, sessionWorkspaceDir });
      recordInvocation?.(TOOL_ID, { table_id: params.table_id, kind: params.kind });
      return {
        content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
        details,
      };
    },
  };
}

module.exports = {
  TOOL_ID,
  executeAppendixTableCalculation,
  createAgentTool,
};
