const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { resolveTargetJsonFile, syncTextFileIfNeeded } = require('./jsonSchemaValidatorTool.cjs');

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

// 解析非负十进制数字或数字字符串为精确十进制尾数与小数位数（避免 IEEE-754 二进制浮点乘法尾差）。
function parseNonNegativeDecimal(raw, label) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`${label} 必须为非负数字，实际收到：${raw}`);
  }
  const text = typeof raw === 'number' ? String(raw) : String(raw).trim();
  const match = /^\+?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) {
    throw new Error(`${label} 必须为有效的十进制非负数字，实际收到：${raw}`);
  }
  const intPart = match[1] || '0';
  const fracPart = match[2] ?? match[3] ?? '';
  const exp = match[4] ? Number.parseInt(match[4], 10) : 0;
  const digits = (`${intPart}${fracPart}`).replace(/^0+(?=\d)/, '') || '0';
  const rawScale = fracPart.length - exp;
  if (rawScale <= 0) {
    return { mantissa: BigInt(digits) * (10n ** BigInt(-rawScale)), scale: 0, num };
  }
  return { mantissa: BigInt(digits), scale: rawScale, num };
}

// 按十进制标准四舍五入（half-up）将放大后的非负 BigInt 还原为整数。
function roundScaledBigInt(numerator, scale) {
  if (scale <= 0) {
    return Number(numerator * (10n ** BigInt(-scale)));
  }
  const denom = 10n ** BigInt(scale);
  return Number((numerator + denom / 2n) / denom);
}

// 将整数分基数与若干十进制精确因子相乘，按十进制标准四舍五入返回整数分。
function multiplyCentsByDecimals(baseCents, decimals) {
  let numerator = BigInt(baseCents);
  let totalScale = 0;
  for (const dec of decimals) {
    numerator *= dec.mantissa;
    totalScale += dec.scale;
  }
  return roundScaledBigInt(numerator, totalScale);
}

// 解析并校验非负金额（元）按十进制精确四舍五入转为整数分。
function parseNonNegativeCents(raw, label) {
  const dec = parseNonNegativeDecimal(raw, label);
  return roundScaledBigInt(dec.mantissa, dec.scale - 2);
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
  const quantityDec = parseNonNegativeDecimal(item?.quantity, `${label} 的 quantity`);
  const quantity = quantityDec.num;
  const unitPriceRaw = item?.unit_price_yuan ?? item?.unit_price;
  const unitPriceCents = parseNonNegativeCents(unitPriceRaw, `${label} 的综合单价`);
  const lineTotalCents = multiplyCentsByDecimals(unitPriceCents, [quantityDec]);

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

// 定位计价入参文件（与 json-schema-validator 共用同一物理文件选择规则，杜绝校验与计价读到不同副本）。
function resolveBoqInputFilePath(inputFile, contentBodyDir, sessionWorkspaceDir, defaultRel = '专项数据/priced-boq-input.json') {
  const relPath = String(inputFile || defaultRel).trim().replace(/^content-body[\\/]/, '');
  const resolvedPath = resolveTargetJsonFile(relPath, { contentBodyDir, sessionWorkspaceDir });
  if (resolvedPath && fs.existsSync(resolvedPath)) return { resolvedPath, relPath };
  throw new Error(`未找到计价输入文件：${relPath}（请先写入 ${defaultRel}）`);
}

// 按整数分精确计算政府采购货物/服务/信息化分项报价表并核验采购预算上限。
function calculatePriceSchedule(params, { targetBodyDir, targetSessionDir }) {
  const { resolvedPath: inputPath, relPath: inputRelPath } = resolveBoqInputFilePath(
    params.input_file,
    targetBodyDir,
    targetSessionDir,
    '专项数据/itemized-pricing-input.json',
  );
  const normalizedInputRaw = fs.readFileSync(inputPath, 'utf8').replace(/^\uFEFF/, '').trim();
  const inputSha256 = crypto.createHash('sha256').update(normalizedInputRaw, 'utf8').digest('hex');
  const rawInput = JSON.parse(normalizedInputRaw);
  const projectName = String(rawInput.project_name || '').trim();
  if (!projectName) throw new Error('itemized-pricing-input.json 缺少非空的 project_name');

  const maxLimitRaw = params.max_bid_limit_yuan !== undefined
    ? params.max_bid_limit_yuan
    : (rawInput.max_bid_limit_yuan !== undefined ? rawInput.max_bid_limit_yuan : rawInput.max_bid_limit);
  const maxLimitDec = maxLimitRaw === undefined || maxLimitRaw === null
    ? null
    : parseNonNegativeDecimal(maxLimitRaw, 'max_bid_limit_yuan');
  const maxLimitYuan = maxLimitDec ? maxLimitDec.num : null;
  if (maxLimitYuan !== null && maxLimitYuan <= 0) {
    throw new Error(`max_bid_limit_yuan 必须为正数或 null，实际收到：${maxLimitRaw}`);
  }

  if (!Array.isArray(rawInput.items) || rawInput.items.length === 0) {
    throw new Error('itemized-pricing-input.json 的 items 至少应包含 1 条分项报价明细');
  }

  const categoryAccumulator = new Map();
  const computedItems = rawInput.items.map((item, idx) => {
    const seq = String(item?.seq ?? (idx + 1)).trim() || String(idx + 1);
    const label = `分项报价第 ${idx + 1} 项（序号 ${seq} ${item?.name || ''}）`;
    const name = String(item?.name || '').trim();
    const unit = String(item?.unit || '').trim();
    if (!name || !unit) {
      throw new Error(`${label} 缺少必填的 name 或 unit`);
    }
    const quantityDec = parseNonNegativeDecimal(item?.quantity, `${label} 的 quantity`);
    const quantity = quantityDec.num;
    const periodRaw = item?.period_multiplier === undefined || item?.period_multiplier === null
      ? 1
      : item.period_multiplier;
    const periodDec = parseNonNegativeDecimal(periodRaw, `${label} 的 period_multiplier`);
    const periodMultiplier = periodDec.num;
    const unitPriceRaw = item?.unit_price_yuan ?? item?.unit_price ?? 0;
    const unitPriceCents = parseNonNegativeCents(unitPriceRaw, `${label} 的单价`);
    const lineTotalCents = multiplyCentsByDecimals(unitPriceCents, [quantityDec, periodDec]);
    const category = item?.category !== undefined ? String(item.category || '').trim() : '';

    if (category) {
      const prev = categoryAccumulator.get(category) || { item_count: 0, subtotal_cents: 0 };
      categoryAccumulator.set(category, {
        item_count: prev.item_count + 1,
        subtotal_cents: prev.subtotal_cents + lineTotalCents,
      });
    }

    return {
      seq,
      ...(category ? { category } : {}),
      name,
      ...(item?.brand !== undefined ? { brand: String(item.brand || '').trim() } : {}),
      ...(item?.model !== undefined ? { model: String(item.model || '').trim() } : {}),
      ...(item?.manufacturer !== undefined ? { manufacturer: String(item.manufacturer || '').trim() } : {}),
      ...(item?.origin !== undefined ? { origin: String(item.origin || '').trim() } : {}),
      ...(item?.product_attribute !== undefined ? { product_attribute: String(item.product_attribute || '').trim() } : {}),
      unit,
      quantity,
      period_multiplier: periodMultiplier,
      unit_price: centsToYuanString(unitPriceCents),
      line_total: centsToYuanString(lineTotalCents),
      line_total_cents: lineTotalCents,
      ...(item?.remark !== undefined ? { remark: String(item.remark || '').trim() } : {}),
    };
  });

  const bidTotalCents = computedItems.reduce((sum, row) => sum + row.line_total_cents, 0);
  if (bidTotalCents <= 0) {
    throw new Error('计算出的含税投标总价必须大于 0 元，请检查分项单价与采购数量');
  }

  if (maxLimitDec !== null) {
    const maxLimitCents = roundScaledBigInt(maxLimitDec.mantissa, maxLimitDec.scale - 2);
    if (bidTotalCents > maxLimitCents) {
      const exceedYuan = centsToYuanString(bidTotalCents - maxLimitCents);
      const suggestedFactor = ((maxLimitCents * 0.95) / bidTotalCents).toFixed(4);
      const err = new Error(
        `分项报价汇总投标总价 ${centsToYuanString(bidTotalCents)} 元超出采购预算/最高限价 ${centsToYuanString(maxLimitCents)} 元（超出 ${exceedYuan} 元）。请按建议调减系数约 ${suggestedFactor} 下调各分项单价（保持采购数量与品目不变）后重新调用 boq-price-calculator。`,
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
    throw new Error(`无法将投标总价 ${bidTotalStr} 换算为人民币中文大写`);
  }

  const categorySubtotals = [...categoryAccumulator.entries()].map(([category, acc]) => ({
    category,
    item_count: acc.item_count,
    subtotal: centsToYuanString(acc.subtotal_cents),
    subtotal_cents: acc.subtotal_cents,
  }));

  const computed = {
    project_name: projectName,
    ...(rawInput.project_code !== undefined ? { project_code: String(rawInput.project_code || '').trim() } : {}),
    ...(rawInput.package_number !== undefined ? { package_number: String(rawInput.package_number || '').trim() } : {}),
    max_bid_limit_yuan: maxLimitYuan,
    items: computedItems,
    category_subtotals: categorySubtotals,
    summary: {
      item_count: computedItems.length,
      bid_total: bidTotalStr,
      bid_total_cents: bidTotalCents,
      bid_total_uppercase: bidTotalUppercase,
    },
    updated_at: new Date().toISOString(),
  };

  const computedRelPath = '专项数据/itemized-pricing-computed.json';
  if (!path.isAbsolute(inputRelPath)) {
    const syncedInputText = `${normalizedInputRaw}\n`;
    syncTextFileIfNeeded(path.join(targetBodyDir, inputRelPath), syncedInputText);
    if (targetSessionDir !== targetBodyDir) {
      syncTextFileIfNeeded(path.join(targetSessionDir, inputRelPath), syncedInputText);
    }
  }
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

  const inlineItemsMaxCount = 80;
  return {
    mode: 'calculate_price_schedule',
    within_limit: true,
    input_file: inputRelPath,
    input_sha256: inputSha256,
    computed_file: computedRelPath,
    summary: computed.summary,
    category_subtotals: categorySubtotals,
    ...(computedItems.length <= inlineItemsMaxCount
      ? { items: computedItems }
      : { items_omitted_note: '分项品目超过 80 项，请按当前工作区相对路径读取 专项数据/itemized-pricing-computed.json' }),
    bid_total_amount: fact,
  };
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
    const totalCents = parseNonNegativeCents(params.total_amount_yuan, 'total_amount_yuan');
    const maxLimitRaw = params.max_bid_limit_yuan;
    if (maxLimitRaw !== undefined && maxLimitRaw !== null) {
      const limitNum = Number(maxLimitRaw);
      if (!Number.isFinite(limitNum) || limitNum <= 0) {
        throw new Error(`max_bid_limit_yuan 必须为正数或 null，实际收到：${maxLimitRaw}`);
      }
      const limitCents = parseNonNegativeCents(maxLimitRaw, 'max_bid_limit_yuan');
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

  if (mode === 'calculate_price_schedule') {
    return calculatePriceSchedule(params, { targetBodyDir, targetSessionDir });
  }

  if (mode !== 'calculate_boq') {
    throw new Error(`未知的 boq-price-calculator 模式：${mode}（可选：calculate_boq | calculate_price_schedule | normalize_uploaded_total | emit_placeholder）`);
  }

  const { resolvedPath: inputPath, relPath: inputRelPath } = resolveBoqInputFilePath(params.input_file, targetBodyDir, targetSessionDir);
  const normalizedInputRaw = fs.readFileSync(inputPath, 'utf8').replace(/^\uFEFF/, '').trim();
  const inputSha256 = crypto.createHash('sha256').update(normalizedInputRaw, 'utf8').digest('hex');
  const rawInput = JSON.parse(normalizedInputRaw);
  const projectName = String(rawInput.project_name || '').trim();
  if (!projectName) throw new Error('priced-boq-input.json 缺少非空的 project_name');

  const taxRateRaw = rawInput.tax_rate === undefined ? 0.09 : rawInput.tax_rate;
  const taxRate = Number(taxRateRaw);
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1) {
    throw new Error(`tax_rate 必须是 0~1 之间的小数（如 0.09），实际收到：${rawInput.tax_rate}`);
  }
  const taxRateDec = parseNonNegativeDecimal(taxRateRaw, 'tax_rate');
  const maxLimitRaw = params.max_bid_limit_yuan !== undefined
    ? params.max_bid_limit_yuan
    : (rawInput.max_bid_limit_yuan !== undefined ? rawInput.max_bid_limit_yuan : rawInput.max_bid_limit);
  const maxLimitDec = maxLimitRaw === undefined || maxLimitRaw === null
    ? null
    : parseNonNegativeDecimal(maxLimitRaw, 'max_bid_limit_yuan');
  const maxLimitYuan = maxLimitDec ? maxLimitDec.num : null;
  if (maxLimitYuan !== null && maxLimitYuan <= 0) {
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
      const factorDec = item.rate !== undefined
        ? parseNonNegativeDecimal(item.rate, `总价措施“${name}”费率`)
        : (() => {
            const pct = parseNonNegativeDecimal(item.rate_percent, `总价措施“${name}”费率`);
            return { mantissa: pct.mantissa, scale: pct.scale + 2 };
          })();
      amountCents = multiplyCentsByDecimals(baseCents, [factorDec]);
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
      const factorDec = item.rate !== undefined
        ? parseNonNegativeDecimal(item.rate, `规费“${name}”费率`)
        : (() => {
            const pct = parseNonNegativeDecimal(item.rate_percent, `规费“${name}”费率`);
            return { mantissa: pct.mantissa, scale: pct.scale + 2 };
          })();
      amountCents = multiplyCentsByDecimals(baseCents, [factorDec]);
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
  const taxCents = multiplyCentsByDecimals(preTaxTotalCents, [taxRateDec]);
  const bidTotalCents = preTaxTotalCents + taxCents;

  if (bidTotalCents <= 0) {
    throw new Error('计算出的含税投标总价必须大于 0 元，请检查清单单价与工程量');
  }

  if (maxLimitDec !== null) {
    const maxLimitCents = roundScaledBigInt(maxLimitDec.mantissa, maxLimitDec.scale - 2);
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
  if (!path.isAbsolute(inputRelPath)) {
    const syncedInputText = `${normalizedInputRaw}\n`;
    syncTextFileIfNeeded(path.join(targetBodyDir, inputRelPath), syncedInputText);
    if (targetSessionDir !== targetBodyDir) {
      syncTextFileIfNeeded(path.join(targetSessionDir, inputRelPath), syncedInputText);
    }
  }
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
    input_file: inputRelPath,
    input_sha256: inputSha256,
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
    description: '按整数分精确核算工程量清单或政府采购开标分项报价表、核验不超招标采购预算/最高投标限价、换算人民币中文大写并写出 bid_total_amount 动态事实。支持四种 mode：calculate_boq（建设工程 GB50500 清单核算，读取 专项数据/priced-boq-input.json）、calculate_price_schedule（货物/服务/信息化分项报价核算，读取 专项数据/itemized-pricing-input.json 并写出 专项数据/itemized-pricing-computed.json）、normalize_uploaded_total（校验并标准化含税投标总价）、emit_placeholder（留空/占位模式产出占位事实）。',
    parameters: Type.Object({
      mode: Type.Union([
        Type.Literal('calculate_boq'),
        Type.Literal('calculate_price_schedule'),
        Type.Literal('normalize_uploaded_total'),
        Type.Literal('emit_placeholder'),
      ]),
      input_file: Type.Optional(Type.String({ description: 'calculate_boq 或 calculate_price_schedule 模式下的输入 JSON 相对路径' })),
      total_amount_yuan: Type.Optional(Type.Number({ description: 'normalize_uploaded_total 模式下提取的含税投标总价（单位：元）' })),
      max_bid_limit_yuan: Type.Optional(Type.Union([Type.Number(), Type.Null()], { description: '招标最高投标限价（单位：元），无限价传 null' })),
    }, { additionalProperties: false }),
    async execute(_callId, params) {
      const details = executeBoqPriceCalculation(params, { contentBodyDir, sessionWorkspaceDir });
      recordInvocation?.(TOOL_ID, {
        mode: params.mode,
        ...(details.input_file ? { input_file: details.input_file, input_sha256: details.input_sha256 } : {}),
      });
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
