const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TOOL_ID = 'boq-price-calculator';
const AMOUNT_DIGITS = '零壹贰叁肆伍陆柒捌玖';
const AMOUNT_PLACES = ['仟', '佰', '拾', ''];
const AMOUNT_SECTIONS = ['', '万', '亿', '万亿'];
const OTHER_ITEM_CATEGORY_ALIASES = {
  provisional_sum: 'provisional_sum',
  '暂列金额': 'provisional_sum',
  professional_estimate: 'professional_estimate',
  '专业工程暂估价': 'professional_estimate',
  '暂估价': 'professional_estimate',
  daywork: 'daywork',
  '计日工': 'daywork',
  general_contracting_service: 'general_contracting_service',
  '总承包服务费': 'general_contracting_service',
};

// 将整数分格式化为两位小数元字符串（如 221856000 -> "2218560.00"）。
function centsToYuanString(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(cents));
  const yuan = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, '0');
  return `${sign}${yuan}.${rem}`;
}

// 将金额数字字符串或整数分精确换算为标准人民币中文大写（与前端 amountUppercase.ts 同口径）。
function toChineseAmount(input) {
  const text = typeof input === 'number' && Number.isInteger(input)
    ? centsToYuanString(input)
    : String(input ?? '').replace(/[,，\s￥¥]/g, '').replace(/元$/, '');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  const integer = match[1].replace(/^0+(?=\d)/, '');
  if (integer.length > 16) return null;
  const [jiao, fen] = (match[2] || '').padEnd(2, '0').split('').map(Number);
  let yuan = '';
  if (integer !== '0') {
    const groups = [];
    for (let end = integer.length; end > 0; end -= 4) {
      groups.unshift(integer.slice(Math.max(0, end - 4), end).padStart(4, '0'));
    }
    let zero = false;
    groups.forEach((group, index) => {
      if (/^0+$/.test(group)) {
        zero = yuan.length > 0;
        return;
      }
      for (let place = 0; place < 4; place += 1) {
        const digit = Number(group[place]);
        if (digit === 0) {
          if (yuan) zero = true;
          continue;
        }
        if (zero) yuan += '零';
        zero = false;
        yuan += AMOUNT_DIGITS[digit] + AMOUNT_PLACES[place];
      }
      yuan += AMOUNT_SECTIONS[groups.length - 1 - index];
    });
  }
  if (!yuan && !jiao && !fen) return '零元整';
  let result = yuan ? `${yuan}元` : '';
  if (jiao) result += `${AMOUNT_DIGITS[jiao]}角`;
  else if (yuan && fen) result += '零';
  return fen ? `${result}${AMOUNT_DIGITS[fen]}分` : `${result}整`;
}

// 原子写入 JSON 文件。
function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, filePath);
}

// 将产出的 bid_total_amount 动态事实幂等合并写入会话工作区的 .produced-facts.json。
function writeProducedFact(sessionWorkspaceDir, factKey, factValue) {
  const filePath = path.join(sessionWorkspaceDir, '.produced-facts.json');
  const existing = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : {};
  existing[factKey] = factValue;
  writeJsonAtomic(filePath, existing);
  return filePath;
}

// 解析并校验非负金额（元）转为整数分。
function parseNonNegativeCents(raw, label) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${label} 必须为非负数字，实际收到：${raw}`);
  }
  return Math.round(num * 100);
}

// 计算单条分部分项或单价措施清单行（含综合单价分析表尾差精确平差）。
function computeBoqLineItem(item, index, groupLabel) {
  const label = `${groupLabel}第 ${index + 1} 项（${item?.code || ''} ${item?.name || ''}）`;
  const code = String(item?.code || '').trim();
  const name = String(item?.name || '').trim();
  const unit = String(item?.unit || '').trim();
  if (!code || !name || !unit) {
    throw new Error(`${label} 缺少必填的 code、name 或 unit`);
  }
  const quantity = Number(item?.quantity);
  if (!Number.isFinite(quantity) || quantity < 0) {
    throw new Error(`${label} 的 quantity 必须为非负数值`);
  }
  const unitPriceRaw = item?.unit_price_yuan ?? item?.unit_price;
  const unitPriceCents = parseNonNegativeCents(unitPriceRaw, `${label} 的综合单价`);
  const lineTotalCents = Math.round(quantity * unitPriceCents);

  let costBreakdown;
  if (item?.cost_breakdown && typeof item.cost_breakdown === 'object') {
    const laborCents = parseNonNegativeCents(item.cost_breakdown.labor ?? 0, `${label} 人工费`);
    const materialCents = parseNonNegativeCents(item.cost_breakdown.material ?? 0, `${label} 材料费`);
    const machineryCents = parseNonNegativeCents(item.cost_breakdown.machinery ?? 0, `${label} 机械费`);
    const mgmtInput = item.cost_breakdown.management_and_profit !== undefined
      ? item.cost_breakdown.management_and_profit
      : Number(item.cost_breakdown.management ?? 0) + Number(item.cost_breakdown.profit ?? 0);
    const rawMgmtCents = parseNonNegativeCents(mgmtInput, `${label} 管理费和利润`);
    const tailDiff = unitPriceCents - (laborCents + materialCents + machineryCents + rawMgmtCents);
    const adjustedMgmtCents = rawMgmtCents + tailDiff;
    if (adjustedMgmtCents < 0) {
      throw new Error(
        `${label} 综合单价构成（人工+材料+机械=${centsToYuanString(laborCents + materialCents + machineryCents)}）超过综合单价 ${centsToYuanString(unitPriceCents)}，请修正 cost_breakdown`,
      );
    }
    costBreakdown = {
      labor: centsToYuanString(laborCents),
      material: centsToYuanString(materialCents),
      machinery: centsToYuanString(machineryCents),
      management_and_profit: centsToYuanString(adjustedMgmtCents),
    };
  }

  return {
    code,
    name,
    ...(item?.features !== undefined ? { features: String(item.features || '') } : {}),
    unit,
    quantity,
    unit_price: centsToYuanString(unitPriceCents),
    line_total: centsToYuanString(lineTotalCents),
    line_total_cents: lineTotalCents,
    ...(costBreakdown ? { cost_breakdown: costBreakdown } : {}),
  };
}

// 定位计价入参文件（优先从共享 contentBodyDir 读取，兼容会话工作区相对路径）。
function resolveBoqInputFilePath(inputFile, contentBodyDir, sessionWorkspaceDir) {
  const rel = String(inputFile || '专项数据/priced-boq-input.json').replace(/^content-body[\\/]/, '');
  const primary = path.join(contentBodyDir, rel);
  if (fs.existsSync(primary)) return primary;
  const secondary = path.join(sessionWorkspaceDir, rel);
  if (fs.existsSync(secondary)) return secondary;
  throw new Error(`未找到工程量清单计价输入文件：${rel}（请先写入 专项数据/priced-boq-input.json）`);
}

// 执行清单计价、已上传总价标准化或占位事实输出。
function executeBoqPriceCalculation(params = {}, { contentBodyDir, sessionWorkspaceDir }) {
  const targetSessionDir = sessionWorkspaceDir || contentBodyDir;
  const targetBodyDir = contentBodyDir || sessionWorkspaceDir;
  const mode = String(params.mode || '').trim();

  if (mode === 'emit_placeholder') {
    const fact = {
      status: 'placeholder',
      cents: null,
      value: '【待填写：投标总价】',
      uppercase: '【待填写：投标总价大写】',
      source: 'placeholder',
    };
    writeProducedFact(targetSessionDir, 'bid_total_amount', fact);
    return { mode, bid_total_amount: fact };
  }

  if (mode === 'normalize_uploaded_total') {
    const totalNum = Number(params.total_amount_yuan);
    if (!Number.isFinite(totalNum) || totalNum <= 0) {
      throw new Error('normalize_uploaded_total 模式必须提供大于 0 的 total_amount_yuan（含税投标总价，单位：元）');
    }
    const totalCents = Math.round(totalNum * 100);
    const maxLimitRaw = params.max_bid_limit_yuan;
    if (maxLimitRaw !== undefined && maxLimitRaw !== null) {
      const limitNum = Number(maxLimitRaw);
      if (!Number.isFinite(limitNum) || limitNum <= 0) {
        throw new Error(`max_bid_limit_yuan 必须为正数或 null，实际收到：${maxLimitRaw}`);
      }
      const limitCents = Math.round(limitNum * 100);
      if (totalCents > limitCents) {
        throw new Error(
          `已上传清单投标总价 ${centsToYuanString(totalCents)} 元超出招标最高投标限价 ${centsToYuanString(limitCents)} 元（超出 ${centsToYuanString(totalCents - limitCents)} 元）`,
        );
      }
    }
    const value = centsToYuanString(totalCents);
    const uppercase = toChineseAmount(value);
    if (!uppercase) throw new Error(`无法将投标总价 ${value} 换算为人民币中文大写`);
    const fact = {
      status: 'ready',
      cents: totalCents,
      value,
      uppercase,
      source: 'uploaded',
    };
    writeProducedFact(targetSessionDir, 'bid_total_amount', fact);
    return { mode, bid_total_amount: fact };
  }

  if (mode !== 'calculate_boq') {
    throw new Error(`未知的 boq-price-calculator 模式：${mode}（可选：calculate_boq | normalize_uploaded_total | emit_placeholder）`);
  }

  const inputPath = resolveBoqInputFilePath(params.input_file, targetBodyDir, targetSessionDir);
  const rawInput = JSON.parse(fs.readFileSync(inputPath, 'utf8').replace(/^\uFEFF/, ''));
  const projectName = String(rawInput.project_name || '').trim();
  if (!projectName) throw new Error('priced-boq-input.json 缺少非空的 project_name');

  const taxRate = rawInput.tax_rate === undefined ? 0.09 : Number(rawInput.tax_rate);
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1) {
    throw new Error(`tax_rate 必须是 0~1 之间的小数（如 0.09），实际收到：${rawInput.tax_rate}`);
  }
  const maxLimitRaw = params.max_bid_limit_yuan !== undefined
    ? params.max_bid_limit_yuan
    : (rawInput.max_bid_limit_yuan !== undefined ? rawInput.max_bid_limit_yuan : rawInput.max_bid_limit);
  const maxLimitYuan = maxLimitRaw === undefined || maxLimitRaw === null
    ? null
    : Number(maxLimitRaw);
  if (maxLimitYuan !== null && (!Number.isFinite(maxLimitYuan) || maxLimitYuan <= 0)) {
    throw new Error(`max_bid_limit_yuan 必须为正数或 null，实际收到：${maxLimitRaw}`);
  }

  if (!Array.isArray(rawInput.sub_items) || rawInput.sub_items.length === 0) {
    throw new Error('priced-boq-input.json 的 sub_items 至少应包含 1 条分部分项工程量清单子目');
  }

  const subItems = rawInput.sub_items.map((item, idx) => computeBoqLineItem(item, idx, '分部分项清单'));
  const unitMeasureItems = (rawInput.unit_measure_items || []).map((item, idx) => computeBoqLineItem(item, idx, '单价措施清单'));
  const lumpMeasureItems = (rawInput.lump_measure_items || []).map((item, idx) => {
    const name = String(item?.name || '').trim();
    if (!name) throw new Error(`总价措施项目第 ${idx + 1} 项缺少 name`);
    let amountCents;
    if (item?.amount_yuan !== undefined || item?.amount !== undefined) {
      amountCents = parseNonNegativeCents(item?.amount_yuan ?? item?.amount, `总价措施“${name}”金额`);
    } else if (item?.base_amount !== undefined && (item?.rate !== undefined || item?.rate_percent !== undefined)) {
      const baseCents = parseNonNegativeCents(item.base_amount, `总价措施“${name}”计算基数`);
      const factor = item.rate !== undefined ? Number(item.rate) : Number(item.rate_percent) / 100;
      if (!Number.isFinite(factor) || factor < 0) throw new Error(`总价措施“${name}”费率无效`);
      amountCents = Math.round(baseCents * factor);
    } else {
      throw new Error(`总价措施“${name}”必须提供 amount_yuan（或 base_amount + rate_percent）`);
    }
    const ratePercent = item?.rate_percent !== undefined
      ? (item.rate_percent === null ? null : Number(item.rate_percent))
      : (item?.rate !== undefined ? Number((Number(item.rate) * 100).toFixed(4)) : undefined);
    return {
      ...(item?.code ? { code: String(item.code).trim() } : {}),
      name,
      ...(item?.calculation_basis ? { calculation_basis: String(item.calculation_basis).trim() } : {}),
      ...(ratePercent !== undefined ? { rate_percent: ratePercent } : {}),
      amount: centsToYuanString(amountCents),
      amount_cents: amountCents,
    };
  });
  const otherItems = (rawInput.other_items || []).map((item, idx) => {
    const rawCat = String(item?.category || '').trim();
    const category = OTHER_ITEM_CATEGORY_ALIASES[rawCat];
    const name = String(item?.name || '').trim();
    if (!category) {
      throw new Error(`其他项目清单第 ${idx + 1} 项 category 无效：${rawCat}（可选：provisional_sum/暂列金额、professional_estimate/专业工程暂估价、daywork/计日工、general_contracting_service/总承包服务费）`);
    }
    if (!name) throw new Error(`其他项目清单第 ${idx + 1} 项缺少 name`);
    const amountCents = parseNonNegativeCents(item?.amount_yuan ?? item?.amount ?? 0, `其他项目“${name}”金额`);
    return {
      category,
      name,
      amount: centsToYuanString(amountCents),
      amount_cents: amountCents,
    };
  });
  const regulatoryFeeItems = (rawInput.regulatory_fee_items || []).map((item, idx) => {
    const name = String(item?.name || '').trim();
    if (!name) throw new Error(`规费第 ${idx + 1} 项缺少 name`);
    let amountCents;
    if (item?.amount_yuan !== undefined || item?.amount !== undefined) {
      amountCents = parseNonNegativeCents(item?.amount_yuan ?? item?.amount, `规费“${name}”金额`);
    } else if (item?.base_amount !== undefined && (item?.rate !== undefined || item?.rate_percent !== undefined)) {
      const baseCents = parseNonNegativeCents(item.base_amount, `规费“${name}”计算基数`);
      const factor = item.rate !== undefined ? Number(item.rate) : Number(item.rate_percent) / 100;
      if (!Number.isFinite(factor) || factor < 0) throw new Error(`规费“${name}”费率无效`);
      amountCents = Math.round(baseCents * factor);
    } else {
      throw new Error(`规费“${name}”必须提供 amount_yuan（或 base_amount + rate_percent）`);
    }
    return {
      name,
      amount: centsToYuanString(amountCents),
      amount_cents: amountCents,
    };
  });

  const subTotalCents = subItems.reduce((sum, row) => sum + row.line_total_cents, 0);
  const unitMeasureTotalCents = unitMeasureItems.reduce((sum, row) => sum + row.line_total_cents, 0);
  const lumpMeasureTotalCents = lumpMeasureItems.reduce((sum, row) => sum + row.amount_cents, 0);
  const measureTotalCents = unitMeasureTotalCents + lumpMeasureTotalCents;
  const otherTotalCents = otherItems.reduce((sum, row) => sum + row.amount_cents, 0);
  const regulatoryFeeTotalCents = regulatoryFeeItems.reduce((sum, row) => sum + row.amount_cents, 0);
  const preTaxTotalCents = subTotalCents + measureTotalCents + otherTotalCents + regulatoryFeeTotalCents;
  const taxCents = Math.round(preTaxTotalCents * taxRate);
  const bidTotalCents = preTaxTotalCents + taxCents;

  if (bidTotalCents <= 0) {
    throw new Error('计算出的含税投标总价必须大于 0 元，请检查清单单价与工程量');
  }

  if (maxLimitYuan !== null) {
    const maxLimitCents = Math.round(maxLimitYuan * 100);
    if (bidTotalCents > maxLimitCents) {
      const exceedYuan = centsToYuanString(bidTotalCents - maxLimitCents);
      const suggestedFactor = ((maxLimitCents * 0.96) / bidTotalCents).toFixed(4);
      const err = new Error(
        `含税投标总价 ${centsToYuanString(bidTotalCents)} 元超出招标最高投标限价 ${centsToYuanString(maxLimitCents)} 元（超出 ${exceedYuan} 元）。请按建议调减系数约 ${suggestedFactor} 下调可竞争综合单价（保持暂列金额、专业工程暂估价与工程量不变）后重新调用 boq-price-calculator。`,
      );
      err.code = 'BOQ_EXCEEDS_MAX_BID_LIMIT';
      err.details = {
        bid_total: centsToYuanString(bidTotalCents),
        max_bid_limit: centsToYuanString(maxLimitCents),
        exceed_amount: exceedYuan,
        suggested_scale_factor: Number(suggestedFactor),
      };
      throw err;
    }
  }

  const bidTotalStr = centsToYuanString(bidTotalCents);
  const bidTotalUppercase = toChineseAmount(bidTotalStr);
  if (!bidTotalUppercase) {
    throw new Error(`无法将含税投标总价 ${bidTotalStr} 换算为人民币中文大写`);
  }

  const computed = {
    project_name: projectName,
    tax_rate: taxRate,
    max_bid_limit_yuan: maxLimitYuan,
    sub_items: subItems,
    unit_measure_items: unitMeasureItems,
    lump_measure_items: lumpMeasureItems,
    other_items: otherItems,
    regulatory_fee_items: regulatoryFeeItems,
    summary: {
      sub_total: centsToYuanString(subTotalCents),
      sub_total_cents: subTotalCents,
      unit_measure_total: centsToYuanString(unitMeasureTotalCents),
      unit_measure_total_cents: unitMeasureTotalCents,
      lump_measure_total: centsToYuanString(lumpMeasureTotalCents),
      lump_measure_total_cents: lumpMeasureTotalCents,
      measure_total: centsToYuanString(measureTotalCents),
      measure_total_cents: measureTotalCents,
      other_total: centsToYuanString(otherTotalCents),
      other_total_cents: otherTotalCents,
      regulatory_fee_total: centsToYuanString(regulatoryFeeTotalCents),
      regulatory_fee_total_cents: regulatoryFeeTotalCents,
      pre_tax_total: centsToYuanString(preTaxTotalCents),
      pre_tax_total_cents: preTaxTotalCents,
      tax_amount: centsToYuanString(taxCents),
      tax_cents: taxCents,
      bid_total: bidTotalStr,
      bid_total_cents: bidTotalCents,
      bid_total_uppercase: bidTotalUppercase,
    },
    updated_at: new Date().toISOString(),
  };

  const computedRelPath = '专项数据/priced-boq-computed.json';
  writeJsonAtomic(path.join(targetBodyDir, computedRelPath), computed);
  if (targetSessionDir !== targetBodyDir) {
    writeJsonAtomic(path.join(targetSessionDir, computedRelPath), computed);
  }

  const fact = {
    status: 'ready',
    cents: bidTotalCents,
    value: bidTotalStr,
    uppercase: bidTotalUppercase,
    source: 'generated',
  };
  writeProducedFact(targetSessionDir, 'bid_total_amount', fact);

  return {
    mode,
    within_limit: true,
    computed_file: computedRelPath,
    summary: computed.summary,
    item_counts: {
      sub_items: subItems.length,
      unit_measure_items: unitMeasureItems.length,
      lump_measure_items: lumpMeasureItems.length,
      other_items: otherItems.length,
      regulatory_fee_items: regulatoryFeeItems.length,
    },
    bid_total_amount: fact,
  };
}

// 创建挂载给持久 Agent 会话的清单价格计算工具定义。
function createAgentTool({ Type, contentBodyDir, sessionWorkspaceDir, recordInvocation }) {
  return {
    name: TOOL_ID,
    label: '工程量清单精确计价与限价核验',
    executionMode: 'sequential',
    description: '按整数分精确核算已标价工程量清单全套分项合价、措施费、其他项目费、规费、增值税、含税投标总价与人民币大写，核验不超招标最高投标限价，写出 专项数据/priced-boq-computed.json 与 bid_total_amount 动态事实。支持三种 mode：calculate_boq（读取 专项数据/priced-boq-input.json 全套核算）、normalize_uploaded_total（校验并标准化已上传外部清单总价）、emit_placeholder（未上传清单留空/占位模式产出占位事实）。',
    parameters: Type.Object({
      mode: Type.Union([
        Type.Literal('calculate_boq'),
        Type.Literal('normalize_uploaded_total'),
        Type.Literal('emit_placeholder'),
      ]),
      input_file: Type.Optional(Type.String({ description: 'calculate_boq 模式下的输入 JSON 相对路径，默认 专项数据/priced-boq-input.json' })),
      total_amount_yuan: Type.Optional(Type.Number({ description: 'normalize_uploaded_total 模式下提取的含税投标总价（单位：元）' })),
      max_bid_limit_yuan: Type.Optional(Type.Union([Type.Number(), Type.Null()], { description: '招标最高投标限价（单位：元），无限价传 null' })),
    }, { additionalProperties: false }),
    async execute(_callId, params) {
      const details = executeBoqPriceCalculation(params, { contentBodyDir, sessionWorkspaceDir });
      recordInvocation?.(TOOL_ID, { mode: params.mode });
      return {
        content: [{ type: 'text', text: JSON.stringify(details, null, 2) }],
        details,
      };
    },
  };
}

module.exports = {
  TOOL_ID,
  centsToYuanString,
  toChineseAmount,
  executeBoqPriceCalculation,
  createAgentTool,
};
