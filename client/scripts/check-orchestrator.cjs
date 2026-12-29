const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const Ajv = require('ajv');
const { load: loadCheerio } = require('cheerio');

const orchestrator = require('../electron/services/orchestratorService.cjs');
const { verifyOrchestratorWasm } = require('./verify-orchestrator.cjs');
const { filterOutlineByMode, collectTemplateItems, extractAppendixSpecs } = require('../electron/services/outlineFormatExtraction.cjs');
const { collectActiveBidTemplateChapterIds, isEffectiveHtmlBodyLeaf } = require('../electron/services/technicalPlanOutline.cjs');
const { validateOutlineOutput } = require('../electron/services/outlineGenerationTaskV2.cjs');
const {
  parseSubmittedHtmlTables,
  inspectSectionArtifact,
  validateArtifactContract,
} = require('../electron/services/contentTools/htmlAndImageInspectorTool.cjs');
const { detectHasOwnCostEngineer } = require('../electron/services/materialCatalog.cjs');
const { executeBoqPriceCalculation } = require('../electron/services/contentTools/boqPriceCalculatorTool.cjs');
const { executeRestrictedHtmlBuild } = require('../electron/services/contentTools/restrictedHtmlBuilderTool.cjs');
const { resubstituteBusinessTemplateFacts } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');

// 构造与 materialCatalog.buildProjectContext() 及 protocol.rs 完全一致的 ProjectContext。
function makeProjectContext(overrides = {}) {
  return {
    mode: 'normal',
    bidSectionMode: 'single',
    isDarkBid: false,
    globalFactsMode: 'fabricate',
    useAiImages: true,
    useHtmlImages: true,
    imageQuantity: 30,
    codingImageOptimization: false,
    tableRequirement: 'moderate',
    wordCountRepair: false,
    layoutCheck: false,
    minimumWords: 50000,
    maximumWords: 80000,
    sectionWords: 2000,
    hasOriginalPlan: false,
    hasRestoredDrafts: false,
    hasBidTemplate: true,
    hasRulePageChapters: true,
    hasUploadedPricedBoq: false,
    uploadedPricedBoqKind: null,
    hasOwnCostEngineer: false,
    targetNodes: [
      {
        id: 'n_target_1',
        number: '6.2',
        title: '附表一：拟投入本工程的主要施工设备表',
        description: '按招标附表格式编制',
        chapterPath: '施工组织设计 > 附表一：拟投入本工程的主要施工设备表',
        file: '正文/n_target_1.html',
        hasRestoredDraft: false,
      },
    ],
    ...overrides,
  };
}

// 使用 Ajv 严格模式编译返回的所有硬校验 JSON Schema。
function assertValidJsonSchemas(valRules, label, { allowEmpty = false } = {}) {
  const ajv = new Ajv({ allErrors: true, strict: true });
  const schemas = valRules?.hardRules?.jsonSchemas || {};
  const entries = Object.entries(schemas);
  if (!allowEmpty) {
    assert.ok(entries.length > 0, `${label} 必须返回至少 1 项 hardRules.jsonSchemas`);
  }
  for (const [key, entry] of entries) {
    assert.ok(entry.targetFile, `${label} Schema ${key} 缺少 targetFile`);
    assert.doesNotThrow(() => ajv.compile(entry.schema), `${label} Schema ${key} 无法通过 Ajv strict 编译`);
  }
}

// 1. 验证缺失或损坏 orchestrator.wasm 时直接报错不兜底。
function testMissingAndCorruptedWasmThrows() {
  const previousEnv = process.env.YIBIAO_ORCHESTRATOR_WASM_PATH;
  const corruptedFile = path.join(os.tmpdir(), `corrupted-orchestrator-${Date.now()}.wasm`);
  try {
    process.env.YIBIAO_ORCHESTRATOR_WASM_PATH = path.join(os.tmpdir(), `non-existent-${Date.now()}.wasm`);
    orchestrator.resetOrchestratorCache();
    assert.throws(
      () => orchestrator.verifyOrchestratorReady(),
      /缺少专项指南模块 orchestrator\.wasm/,
      '缺失 orchestrator.wasm 时必须直接抛出明确错误',
    );

    fs.writeFileSync(corruptedFile, Buffer.from('not-a-valid-wasm-binary', 'utf8'));
    process.env.YIBIAO_ORCHESTRATOR_WASM_PATH = corruptedFile;
    orchestrator.resetOrchestratorCache();
    assert.throws(
      () => orchestrator.verifyOrchestratorReady(),
      /专项指南模块不是有效的 WebAssembly 文件|加载或初始化失败/,
      '损坏的 orchestrator.wasm 必须直接抛出初始化错误',
    );
  } finally {
    fs.rmSync(corruptedFile, { force: true });
    if (previousEnv === undefined) delete process.env.YIBIAO_ORCHESTRATOR_WASM_PATH;
    else process.env.YIBIAO_ORCHESTRATOR_WASM_PATH = previousEnv;
    orchestrator.resetOrchestratorCache();
  }
}

// 2. 验证 getGuideDeclarations 返回纯规则依赖声明与后置流程参与开关，且发版校验脚本核对全部必需分类。
function testGuideDeclarations() {
  const verifiedInfo = verifyOrchestratorWasm();
  for (const requiredMode of ['bid-letter', 'policy-declaration', 'product-config-list', 'energy-eco-list']) {
    assert.ok(verifiedInfo.guideModes.includes(requiredMode), `verify-orchestrator 发版校验必须核验 ${requiredMode} 已注册`);
  }
  orchestrator.verifyOrchestratorReady();
  const decls = orchestrator.getGuideDeclarations();
  const byMode = new Map(decls.map(item => [item.contentMode, item]));
  assert.equal(
    byMode.size,
    8,
    '当前专项指南应注册全部 8 类声明（含工程附表、3 类报价与 4 类双模态商务专项）',
  );

  const appendix = byMode.get('engineering-appendix');
  assert.ok(appendix);
  assert.equal(appendix.executorType, 'agent');
  assert.equal(appendix.outputKind, 'section-html');
  assert.deepEqual(appendix.afterModes, ['ai-generate']);
  assert.equal(appendix.flowFlags.needsRestoredDraft, true);
  assert.equal(appendix.flowFlags.joinAudit, true);
  assert.equal(appendix.flowFlags.joinTableCleanup, false);
  assert.equal(appendix.flowFlags.joinLayoutCheck, false);

  const boq = byMode.get('priced-boq');
  assert.ok(boq);
  assert.equal(boq.executorType, 'agent');
  assert.equal(boq.outputKind, 'section-html');
  assert.deepEqual(boq.beforeModes, ['template-fill', 'rule-page']);
  assert.deepEqual(boq.producedFacts, ['bid_total_amount']);
  assert.equal(boq.flowFlags.joinAudit, true);
  assert.equal(boq.flowFlags.joinTableCleanup, false);
  assert.equal(boq.flowFlags.joinLayoutCheck, false);

  const itemized = byMode.get('itemized-pricing');
  assert.ok(itemized);
  assert.equal(itemized.label, '开标分项一览表');
  assert.equal(itemized.outputKind, 'section-html');
  assert.deepEqual(itemized.beforeModes, ['bid-opening-summary', 'template-fill', 'rule-page']);
  assert.deepEqual(itemized.producedFacts, ['bid_total_amount']);
  assert.equal(itemized.flowFlags.joinAudit, true);
  assert.equal(itemized.flowFlags.joinTableCleanup, false);

  const summary = byMode.get('bid-opening-summary');
  assert.ok(summary);
  assert.equal(summary.label, '开标一览表');
  assert.equal(summary.outputKind, 'section-html');
  assert.deepEqual(summary.afterModes, ['itemized-pricing']);
  assert.deepEqual(summary.beforeModes, ['template-fill', 'rule-page']);
  assert.deepEqual(summary.producedFacts, ['bid_total_amount']);
  assert.equal(summary.flowFlags.joinAudit, true);
  assert.equal(summary.flowFlags.joinTableCleanup, false);

  const bidLetter = byMode.get('bid-letter');
  assert.ok(bidLetter);
  assert.equal(bidLetter.label, '投标书/投标函');
  assert.equal(bidLetter.outputKind, 'adaptive-business');
  assert.deepEqual(bidLetter.beforeModes, ['rule-page']);
  assert.deepEqual(bidLetter.requiredFacts, ['bid_total_amount']);

  const policy = byMode.get('policy-declaration');
  assert.ok(policy);
  assert.equal(policy.label, '政策类声明函');
  assert.equal(policy.outputKind, 'adaptive-business');
  assert.deepEqual(policy.beforeModes, ['rule-page']);

  const configList = byMode.get('product-config-list');
  assert.ok(configList);
  assert.equal(configList.label, '投标产品配置清单');
  assert.equal(configList.outputKind, 'adaptive-business');
  assert.deepEqual(configList.beforeModes, ['rule-page']);

  const eco = byMode.get('energy-eco-list');
  assert.ok(eco);
  assert.equal(eco.label, '节能环保清单');
  assert.equal(eco.outputKind, 'adaptive-business');
  assert.deepEqual(eco.afterModes, ['priced-boq', 'itemized-pricing', 'bid-opening-summary']);
  assert.deepEqual(eco.beforeModes, ['rule-page']);
  assert.deepEqual(eco.requiredFacts, ['bid_total_amount']);
  assert.equal(eco.flowFlags.needsRestoredDraft, true);
  assert.equal(eco.flowFlags.joinAudit, true);
  assert.equal(eco.flowFlags.joinTableCleanup, false);
  assert.equal(eco.flowFlags.joinLayoutCheck, false);
}

// 3. 验证 engineering-appendix 明标/暗标与正常/单节模式下的执行规则与分段验收规则。
function testEngineeringAppendixRules() {
  for (const isDarkBid of [false, true]) {
    for (const mode of ['normal', 'single-section']) {
      const ctx = makeProjectContext({
        isDarkBid,
        mode,
        ...(mode === 'single-section' ? { userRequirement: '将挖掘机台数增加到 4 台' } : {}),
      });
      const execRules = orchestrator.getGuideExecutionRules({
        ruleId: 'engineering-appendix',
        projectContext: ctx,
      });
      assert.equal(execRules.ruleId, 'engineering-appendix');
      assert.equal(execRules.executorType, 'agent');
      assert.ok(execRules.requiredMaterials.includes('tender.originals'));
      assert.ok(execRules.requiredMaterials.includes('runtime.section_artifacts'));
      assert.ok(execRules.requiredTools.includes('appendix-table-calculator'));
      assert.ok(execRules.requiredTools.includes('restricted-html-builder'));
      assert.ok(execRules.stages.length >= 1);

      const stage = execRules.stages[0];
      assert.equal(stage.validationConfig.enabled, true);
      if (isDarkBid) {
        assert.ok(stage.prompt.includes('暗标') && (stage.prompt.includes('黑白') || stage.prompt.includes('灰阶')));
      }
      if (mode === 'single-section') {
        assert.ok(stage.prompt.includes('将挖掘机台数增加到 4 台'));
      }

      const valRules = orchestrator.getGuideValidationRules({
        ruleId: 'engineering-appendix',
        stage: stage.stage,
        hardRuleKeys: stage.validationConfig.hardRuleKeys,
        agentReviewKeys: stage.validationConfig.agentReviewKeys,
        projectContext: ctx,
      });
      assertValidJsonSchemas(valRules, `engineering-appendix(dark=${isDarkBid},mode=${mode})`);
      assert.ok(valRules.hardRules.artifactContract.mustInvokeTools.includes('appendix-table-calculator'));
      assert.ok(valRules.hardRules.artifactContract.mustInvokeTools.includes('restricted-html-builder'));
      assert.equal(Boolean(valRules.hardRules.artifactContract.darkBidMonochromeCheck), isDarkBid);
      assert.ok(valRules.agentReviews.length >= 1);
    }
  }
}

// 4. 验证 priced-boq 三分支（上传 PDF/Word、未上传占位、未上传国标拟价）× 有无自有造价师 × 明/暗标的执行与验收规则。
function testPricedBoqRules() {
  const boqTarget = [{
    id: 'n_boq',
    number: '4',
    title: '已标价的工程量清单',
    description: '工程量清单报价',
    chapterPath: '商务部分 > 已标价的工程量清单',
    file: '正文/n_boq.html',
    hasRestoredDraft: false,
  }];

  // 分支 A：已上传 PDF 与已上传 Word 原件
  for (const sourceKind of ['pdf', 'docx']) {
    const ctx = makeProjectContext({
      targetNodes: boqTarget,
      hasUploadedPricedBoq: true,
      uploadedPricedBoqKind: sourceKind,
    });
    const execRules = orchestrator.getGuideExecutionRules({ ruleId: 'priced-boq', projectContext: ctx });
    assert.ok(execRules.requiredMaterials.includes('uploads.priced_boq'));
    assert.ok(execRules.requiredTools.includes('boq-price-calculator'));
    if (sourceKind === 'pdf') {
      assert.ok(execRules.requiredTools.includes('pdf-mutool-renderer'));
    }
    const stage = execRules.stages[0];
    const valRules = orchestrator.getGuideValidationRules({
      ruleId: 'priced-boq',
      stage: stage.stage,
      hardRuleKeys: stage.validationConfig.hardRuleKeys,
      agentReviewKeys: stage.validationConfig.agentReviewKeys,
      projectContext: ctx,
    });
    assertValidJsonSchemas(valRules, `priced-boq(uploaded-${sourceKind})`, { allowEmpty: true });
    assert.deepEqual(valRules.hardRules.artifactContract.requiredProducedFacts, ['bid_total_amount']);
  }

  // 分支 B：未上传且 globalFactsMode 为 placeholder / omit
  for (const globalFactsMode of ['placeholder', 'omit']) {
    const ctx = makeProjectContext({
      targetNodes: boqTarget,
      globalFactsMode,
      hasUploadedPricedBoq: false,
      uploadedPricedBoqKind: null,
    });
    const execRules = orchestrator.getGuideExecutionRules({ ruleId: 'priced-boq', projectContext: ctx });
    const stage = execRules.stages[0];
    const valRules = orchestrator.getGuideValidationRules({
      ruleId: 'priced-boq',
      stage: stage.stage,
      hardRuleKeys: stage.validationConfig.hardRuleKeys,
      agentReviewKeys: stage.validationConfig.agentReviewKeys,
      projectContext: ctx,
    });
    assertValidJsonSchemas(valRules, `priced-boq(${globalFactsMode})`, { allowEmpty: true });
    assert.ok(valRules.hardRules.artifactContract.mustInvokeTools.includes('boq-price-calculator'));
    assert.ok(valRules.hardRules.artifactContract.mustInvokeTools.includes('restricted-html-builder'));
    assert.deepEqual(valRules.hardRules.artifactContract.requiredProducedFacts, ['bid_total_amount']);
  }

  // 分支 C：未上传且 fabricate 拟价（核验有无自有造价师对扉页附件一/附件二的精确指定）
  for (const hasOwnCostEngineer of [true, false]) {
    const ctx = makeProjectContext({
      targetNodes: boqTarget,
      globalFactsMode: 'fabricate',
      hasOwnCostEngineer,
      isDarkBid: true,
    });
    const execRules = orchestrator.getGuideExecutionRules({ ruleId: 'priced-boq', projectContext: ctx });
    const stage = execRules.stages[0];
    if (hasOwnCostEngineer) {
      assert.ok(stage.prompt.includes('附件一'), '有自有注册造价工程师时必须明确指定选用扉页附件一');
    } else {
      assert.ok(stage.prompt.includes('附件二'), '无自有注册造价工程师时必须明确指定选用扉页附件二');
    }
    const valRules = orchestrator.getGuideValidationRules({
      ruleId: 'priced-boq',
      stage: stage.stage,
      hardRuleKeys: stage.validationConfig.hardRuleKeys,
      agentReviewKeys: stage.validationConfig.agentReviewKeys,
      projectContext: ctx,
    });
    assertValidJsonSchemas(valRules, `priced-boq(fabricate,ownCostEngineer=${hasOwnCostEngineer})`);
    assert.ok(valRules.hardRules.artifactContract.mustInvokeTools.includes('boq-price-calculator'));
    assert.ok(valRules.hardRules.artifactContract.mustInvokeTools.includes('restricted-html-builder'));
    assert.deepEqual(valRules.hardRules.artifactContract.requiredProducedFacts, ['bid_total_amount']);
    assert.ok(valRules.agentReviews.length >= 1);
  }
}

// 构造含合并表头与合计行的最小 .docx 测试缓冲区，校验二维原表切片精度。
function createSampleAppendixDocxBuffer() {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>附表三：劳动力计划表</w:t></w:r></w:p>
    <w:p><w:r><w:t>单位：人</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>工种</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:gridSpan w:val="3"/></w:tcPr><w:p><w:r><w:t>按工程施工阶段投入劳动力情况</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t></w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t></w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t></w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>钢筋工</w:t></w:r></w:p></w:tc>
        <w:tc><w:p/></w:tc>
        <w:tc><w:p/></w:tc>
        <w:tc><w:p/></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>合计</w:t></w:r></w:p></w:tc>
        <w:tc><w:p/></w:tc>
        <w:tc><w:p/></w:tc>
        <w:tc><w:p/></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:t>注：投标人应按所列格式提交包括分包人在内的估计劳动力计划表。</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  const zip = new AdmZip();
  zip.addFile('word/document.xml', Buffer.from(documentXml, 'utf8'));
  return zip.toBuffer();
}

// 5. 验证客户端材料供给层、目录校验与 HTML/暗标检查器配套能力。
function testClientCatalogAndInspectorHelpers() {
  const duplicateBoqReport = validateOutlineOutput(JSON.stringify({
    outline: [
      { id: null, title: '投标总价', description: '报价扉页', content_mode: 'priced-boq' },
      { id: null, title: '工程量清单计价表', description: '计价表', content_mode: 'priced-boq' },
    ],
  }));
  assert.ok(duplicateBoqReport.issues.some(issue => issue.severity === 'blocking' && /最多只能有 1 个/.test(issue.message)));

  const rawOutline = [
    { id: '1', title: '投标函', content_mode: 'template-fill', source: { start: 0, end: 1 } },
    { id: '2', title: '履约担保', content_mode: 'template-fill', post_award: true },
    { id: '4', title: '已标价的工程量清单', content_mode: 'priced-boq', source: { start: 0, end: 4 } },
    { id: '5', title: '节能环保清单', content_mode: 'energy-eco-list', source: { start: 0, end: 2 } },
    {
      id: '3',
      title: '施工组织设计',
      children: [
        { id: '3-body', title: '施工组织设计', content_mode: 'ai-generate', source: { start: 0, end: 1 } },
        { id: '3-app', title: '附表三：劳动力计划表', content_mode: 'engineering-appendix', source: { start: 0, end: 4 } },
      ],
    },
  ];
  assert.equal(filterOutlineByMode(rawOutline, 'standalone-technical').length, 1);
  assert.deepEqual(filterOutlineByMode(rawOutline, 'standalone-business').map(item => item.id), ['1', '4', '5']);
  assert.deepEqual(collectTemplateItems(rawOutline.filter(item => !item.post_award)).map(item => item.id), ['1', '5']);

  // 验证双模态商务章节有效模板表单判定：基于预扫描客观测量的 has_body_content 保持全程路由恒定（即使不适用声明函忽略全部候选也不会退化为 HTML 叶子）
  const activeWithForm = new Set(collectActiveBidTemplateChapterIds({
    chapters: [
      { id: '1', title: '投标函', has_body_content: false },
      { id: '5', title: '节能环保清单', has_body_content: true },
    ],
    fields: [],
  }, rawOutline));
  assert.equal(activeWithForm.has('1'), true, '通用模板填写空标题壳仍留商务模板管线由 generated body 补齐');
  assert.equal(activeWithForm.has('5'), true, 'has_body_content=true 的双模态章节即使 0 字段也稳定走原生商务模板管线');
  assert.equal(isEffectiveHtmlBodyLeaf(rawOutline[3], activeWithForm), false);

  const activeTitleOnly = new Set(collectActiveBidTemplateChapterIds({
    chapters: [
      { id: '1', title: '投标函', has_body_content: false },
      { id: '5', title: '节能环保清单', has_body_content: false },
    ],
    fields: [],
  }, rawOutline));
  assert.equal(activeTitleOnly.has('5'), false, 'has_body_content=false 的空标题壳双模态章节自动降级为受限 HTML 管线');
  assert.equal(isEffectiveHtmlBodyLeaf(rawOutline[3], activeTitleOnly), true);

  assert.equal(detectHasOwnCostEngineer({ employees: [{ name: '王工', position: '注册造价工程师' }] }), true);
  assert.equal(detectHasOwnCostEngineer({ employees: [{ name: '李工', introduction: '持有一级造价工程师执业资格' }] }), true);
  assert.equal(detectHasOwnCostEngineer({ employees: [{ name: '赵工', position: '施工员' }] }), false);

  const parsedTables = parseSubmittedHtmlTables(
    loadCheerio('<!-- yibiao:block -->\n<table id="t_m"><caption>单价措施项目清单与计价表</caption><thead><tr><th rowspan="2">序号</th><th colspan="2">金额（元）</th></tr><tr><th>单价</th><th>合价</th></tr></thead><tbody><tr><td>1</td><td>100.00</td><td>200.00</td></tr></tbody></table>', null, false),
  );
  assert.equal(parsedTables[0]?.caption, '单价措施项目清单与计价表');
  assert.equal(parsedTables[0]?.logical_col_count, 3);
  assert.equal(parsedTables[0]?.empty_header_cell_count, 0);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-orchestrator-check-'));
  try {
    const docxPath = path.join(tempDir, 'sample.docx');
    fs.writeFileSync(docxPath, createSampleAppendixDocxBuffer());
    const specs = extractAppendixSpecs(
      rawOutline,
      { units: new Map([['sample.docx', { count: 4 }]]) },
      { resolveWorkspaceFilePath: file => path.join(tempDir, file) },
    );
    assert.ok(specs['3-app']);
    assert.equal(specs['3-app'].tables_2d[0].logical_col_count, 4);
    assert.equal(specs['3-app'].tables_2d[0].has_total_row, true);

    fs.mkdirSync(path.join(tempDir, '正文'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, '图片'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, '图片', 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(tempDir, '图片', 'chart.svg'), '<svg><rect fill="white" stroke="black"/><text>横道图</text></svg>', 'utf8');
    fs.writeFileSync(path.join(tempDir, '图片', '源码映射.json'), JSON.stringify({ '图片/chart.png': '图片/chart.svg' }), 'utf8');
    fs.writeFileSync(
      path.join(tempDir, '正文', '3-app.html'),
      '<!-- yibiao:block -->\n<table><thead><tr><th rowspan="2">工种</th><th colspan="2">施工阶段</th></tr><tr><th>准备</th><th>主体</th></tr></thead><tbody><tr><td>木工</td><td>5</td><td>15</td></tr><tr><td colspan="1">合计</td><td>5</td><td>15</td></tr></tbody></table>\n<!-- yibiao:block -->\n<figure id="fig1" data-yb-generation="svgImage" data-yb-size="wide" data-yb-fit="contain"><img alt="进度图" data-yb-asset-ref="图片/chart.png"><figcaption>施工横道图</figcaption><template data-yb-role="prompt">横道图</template></figure>',
      'utf8',
    );
    const inspected = inspectSectionArtifact(
      tempDir,
      { id: '3-app', number: '1.2', title: '劳动力计划表', file: '正文/3-app.html' },
      { checkStructure: true, checkSourceCompleteness: true, checkTable2DGrid: true, darkBidMonochromeCheck: true },
    );
    assert.deepEqual(inspected.issues, []);

    const contractRes = validateArtifactContract({
      contract: { requireSectionHtml: true, checkTable2DGrid: true, darkBidMonochromeCheck: true },
      contentBodyDir: tempDir,
      targetNodes: [{ id: '3-app', number: '1.2', title: '劳动力计划表', file: '正文/3-app.html' }],
    });
    assert.equal(contractRes.valid, true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// 6. 验证基于显式 fact_ref 绑定的报价重代入：只改绑定字段与联动项，绝不误伤包含相同金额子串的业绩合同额！
async function testFactRefResubstitutionIsolation() {
  let savedEntries = null;
  let renderedValues = null;
  const mockStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => true,
    readBidTemplateFields: () => ({
      fields: [
        {
          id: 'f_bid_num',
          name: '投标总价（小写）',
          kind: 'text',
          fill_by: 'ai',
          value: '2250493.98',
          fact_ref: { fact_key: 'bid_total_amount', form: 'amount' },
        },
        {
          id: 'f_bid_up',
          name: '投标总价（大写）',
          kind: 'text',
          fill_by: 'ai',
          value: '贰佰贰拾伍万零肆佰玖拾叁元玖角捌分',
          link: { source: 'f_bid_num', form: 'uppercase' },
        },
        {
          id: 'f_perf_contains',
          name: '类似业绩一合同金额',
          kind: 'text',
          fill_by: 'ai',
          value: '12250493.98元',
        },
        {
          id: 'f_perf_equal',
          name: '类似业绩二合同金额',
          kind: 'text',
          fill_by: 'ai',
          value: '2250493.98',
        },
      ],
    }),
    saveBidTemplateFieldValues(entries) {
      savedEntries = entries;
    },
    getBidTemplateRelativePath: () => 'technical-plan/bid-template.docx',
    getBidTemplateBaseRelativePath: () => 'technical-plan/bid-template-blank.docx',
    readRulePageTables: () => null,
    loadTechnicalPlan: () => ({ outlineData: { outline: [] } }),
  };

  const syncRes = await resubstituteBusinessTemplateFacts({
    workspaceStore: mockStore,
    credentialLibraryService: { load: () => ({ images: [] }) },
    openXmlHelperService: {
      async runJob(job) {
        renderedValues = job.request.values;
      },
    },
    runtimeFacts: {
      bid_total_amount: {
        status: 'ready',
        value: '2180000.00',
        uppercase: '贰佰壹拾捌万元整',
        cents: 218000000,
        updatedAt: new Date().toISOString(),
      },
    },
    businessFillState: { phase: 'completed', status: 'success' },
  });

  assert.equal(syncRes.synced, true);
  assert.equal(savedEntries.f_bid_num.value, '2180000.00');
  assert.equal(savedEntries.f_bid_up.value, '贰佰壹拾捌万元整');
  assert.equal(savedEntries.f_perf_contains.value, '12250493.98元', '包含旧报价子串的业绩合同金额严禁被篡改');
  assert.equal(savedEntries.f_perf_equal.value, '2250493.98', '数值碰巧相等的未绑定业绩金额严禁被篡改');
  assert.ok(Array.isArray(renderedValues) && renderedValues.some(v => v.id === 'f_bid_num' && v.value === '2180000.00'));
}

// 7. 验证开标分项一览表与开标一览表专项规则、分项计价整数分核算、标段包号透传及键值型开标一览表构建。
function testItemizedPricingAndBidOpeningSummaryRules() {
  const itemizedTargets = [{
    id: 'n_itemized',
    number: '7',
    title: '开标分项一览表',
    description: '分项报价明细',
    chapterPath: '开标分项一览表',
    file: '正文/n_itemized.html',
    hasRestoredDraft: false,
  }];
  const summaryTargets = [{
    id: 'n_summary',
    number: '6',
    title: '开标一览表',
    description: '唱标总价汇总',
    chapterPath: '开标一览表',
    file: '正文/n_summary.html',
    hasRestoredDraft: false,
  }];

  // 单标段与多标段包号提示词与严格 Schema 编译验证
  for (const multiSection of [false, true]) {
    const ctx = makeProjectContext({
      targetNodes: itemizedTargets,
      globalFactsMode: 'fabricate',
      bidSectionMode: multiSection ? 'multiple' : 'single',
      ...(multiSection ? {
        selectedBidSection: {
          id: 'sec-2',
          index: 2,
          unit: '包',
          title: '第2包：消防物联网前端终端',
          headLine: '第二包 消防物联网前端终端采购',
          description: '新增20家单位终端',
        },
      } : {}),
    });
    const execRules = orchestrator.getGuideExecutionRules({ ruleId: 'itemized-pricing', projectContext: ctx });
    const stage = execRules.stages[0];
    if (multiSection) {
      assert.ok(stage.prompt.includes('第2包：消防物联网前端终端'));
    } else {
      assert.ok(stage.prompt.includes('单标段整包投标') && stage.prompt.includes('`/`'));
    }
    const valRules = orchestrator.getGuideValidationRules({
      ruleId: 'itemized-pricing',
      stage: stage.stage,
      hardRuleKeys: stage.validationConfig.hardRuleKeys,
      agentReviewKeys: stage.validationConfig.agentReviewKeys,
      projectContext: ctx,
    });
    assertValidJsonSchemas(valRules, `itemized-pricing(multi=${multiSection})`);
    assert.deepEqual(valRules.hardRules.artifactContract.requiredProducedFacts, ['bid_total_amount']);

    // 验证实际工具 calculate_price_schedule 产出的 JSON 严格通过 WASM 返回的 Schema
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-price-schedule-'));
    try {
      fs.mkdirSync(path.join(tempDir, '专项数据'), { recursive: true });
      fs.writeFileSync(
        path.join(tempDir, '专项数据', 'itemized-pricing-input.json'),
        JSON.stringify({
          project_name: '西青区消防物联网系统新增联网单位项目',
          project_code: 'ZJGP-2023-B-1093',
          package_number: multiSection ? '第2包' : '/',
          max_bid_limit_yuan: 722250,
          items: [
            {
              seq: '1',
              category: '一、软件平台数据对接',
              name: '消防物联网平台数据对接',
              brand: '易标测试',
              model: '定制V1.0',
              manufacturer: '易标测试科技有限公司',
              origin: '上海市',
              product_attribute: '无',
              unit: '项',
              quantity: 1,
              unit_price_yuan: 48000,
              remark: '',
            },
            {
              seq: '2',
              category: '二、前端采集设备',
              name: '用户信息传输装置',
              brand: '海湾安全',
              model: 'GST-GM9200',
              manufacturer: '海湾安全技术有限公司',
              origin: '河北省',
              product_attribute: '无',
              unit: '台',
              quantity: 20,
              unit_price_yuan: 3200,
              remark: '',
            },
            {
              seq: '3',
              category: '三、链路服务',
              name: '物联网卡通讯服务',
              brand: '中国移动',
              model: '100M/月',
              manufacturer: '中国移动通信集团天津有限公司',
              origin: '天津市',
              product_attribute: '无',
              unit: '张',
              quantity: 170,
              period_multiplier: 12,
              unit_price_yuan: 5,
              remark: '含1年流量',
            },
          ],
        }),
        'utf8',
      );

      const calcRes = executeBoqPriceCalculation(
        { mode: 'calculate_price_schedule' },
        { contentBodyDir: tempDir, sessionWorkspaceDir: tempDir },
      );
      // 48000 + 20*3200(64000) + 170*12*5(10200) = 122200.00
      assert.equal(calcRes.summary.bid_total, '122200.00');
      assert.equal(calcRes.bid_total_amount.value, '122200.00');
      assert.equal(calcRes.bid_total_amount.uppercase, '壹拾贰万贰仟贰佰元整');

      const ajv = new Ajv({ allErrors: true, strict: true });
      const validateComputed = ajv.compile(valRules.hardRules.jsonSchemas.itemized_pricing_computed_schema.schema);
      const computedDisk = JSON.parse(fs.readFileSync(path.join(tempDir, '专项数据', 'itemized-pricing-computed.json'), 'utf8'));
      assert.equal(validateComputed(computedDisk), true, JSON.stringify(validateComputed.errors));

      // 超采购预算必须直接拦截并给出下浮系数
      assert.throws(
        () => executeBoqPriceCalculation(
          { mode: 'calculate_price_schedule', max_bid_limit_yuan: 100000 },
          { contentBodyDir: tempDir, sessionWorkspaceDir: tempDir },
        ),
        /超出采购预算\/最高限价/,
      );

      // 验证十进制精确四舍五入（1.05 * 2.3 = 2.415 -> 2.42 元，不发生 IEEE-754 浮点少算 1 分钱漏过 2.41 限价）
      fs.writeFileSync(
        path.join(tempDir, '专项数据', 'decimal-half-up-input.json'),
        JSON.stringify({
          project_name: '十进制精度核验项目',
          items: [
            { seq: '1', name: '信号线缆', unit: 'km', quantity: 2.3, unit_price_yuan: 1.05 },
          ],
        }),
        'utf8',
      );
      const halfUpRes = executeBoqPriceCalculation(
        { mode: 'calculate_price_schedule', input_file: '专项数据/decimal-half-up-input.json' },
        { contentBodyDir: tempDir, sessionWorkspaceDir: tempDir },
      );
      assert.equal(halfUpRes.summary.bid_total, '2.42');
      assert.throws(
        () => executeBoqPriceCalculation(
          {
            mode: 'calculate_price_schedule',
            input_file: '专项数据/decimal-half-up-input.json',
            max_bid_limit_yuan: 2.41,
          },
          { contentBodyDir: tempDir, sessionWorkspaceDir: tempDir },
        ),
        /超出采购预算\/最高限价/,
      );

      // 验证键值型（headerColumn，无顶部列名表头）开标一览表构建并通过 checkTable2DGrid
      executeRestrictedHtmlBuild({
        section_id: 'n_summary',
        mode: 'write_full',
        blocks: [
          { type: 'paragraph', text: '项目编号：ZJGP-2023-B-1093    包号：/' },
          {
            type: 'table',
            preset: 'headerColumn',
            caption: '开标一览表',
            body_rows: [
              ['项目名称', '西青区消防物联网系统新增联网单位项目'],
              ['投标总报价（小写）', '122200.00元'],
              ['投标总报价（大写）', '壹拾贰万贰仟贰佰元整'],
              ['建设期', '签订合同之日起6个月'],
              ['质保期', '验收合格之日起1年'],
            ],
          },
          { type: 'paragraph', text: '投标人代表签字：________    投标人名称（公章）：易标测试科技有限公司' },
        ],
      }, { contentBodyDir: tempDir, sessionWorkspaceDir: tempDir });

      const summaryInspected = inspectSectionArtifact(
        tempDir,
        { id: 'n_summary', number: '6', title: '开标一览表', file: '正文/n_summary.html' },
        { checkStructure: true, checkSourceCompleteness: true, checkTable2DGrid: true },
      );
      assert.deepEqual(summaryInspected.issues, []);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  // 验证开标一览表执行与验收规则（含 runtime.facts 挂载）
  for (const globalFactsMode of ['fabricate', 'placeholder', 'omit']) {
    const summaryCtx = makeProjectContext({ targetNodes: summaryTargets, globalFactsMode });
    const summaryExec = orchestrator.getGuideExecutionRules({ ruleId: 'bid-opening-summary', projectContext: summaryCtx });
    assert.ok(summaryExec.requiredMaterials.includes('runtime.facts'));
    assert.ok(summaryExec.requiredMaterials.includes('tender.originals'));
    const stage = summaryExec.stages[0];
    const summaryVal = orchestrator.getGuideValidationRules({
      ruleId: 'bid-opening-summary',
      stage: stage.stage,
      hardRuleKeys: stage.validationConfig.hardRuleKeys,
      agentReviewKeys: stage.validationConfig.agentReviewKeys,
      projectContext: summaryCtx,
    });
    assertValidJsonSchemas(summaryVal, `bid-opening-summary(${globalFactsMode})`, { allowEmpty: true });
    assert.deepEqual(summaryVal.hardRules.artifactContract.requiredProducedFacts, ['bid_total_amount']);
  }
}

// 8. 验证 energy-eco-list（节能环保清单）双模态规则：有原生 Word 模板走按章切片填空（含 blank Schema），无模板走财库〔2019〕9/18/19号文标准受限 HTML。
function testEnergyEcoListDualModeRules() {
  // 分支 A：有原生 Word 模板表单（hasTemplateForm = true）
  const tplCtx = makeProjectContext({
    mode: 'single-section',
    userRequirement: '无节能环保认证证书，非必填项留空',
    targetNodes: [{
      id: 'n_eco_tpl',
      number: '6',
      title: '第六章 节能环保清单',
      description: '节能产品、环境标志产品明细表',
      chapterPath: '第六章 节能环保清单',
      file: '正文/n_eco_tpl.html',
      hasRestoredDraft: false,
      hasTemplateForm: true,
    }],
  });
  const tplExec = orchestrator.getGuideExecutionRules({ ruleId: 'energy-eco-list', projectContext: tplCtx });
  assert.ok(tplExec.requiredMaterials.includes('bid_template.fields'));
  assert.ok(tplExec.requiredTools.includes('business-and-rule-validator'));
  assert.deepEqual(tplExec.prepareOutputFiles, ['商务模版填写结果.json']);
  const tplStage = tplExec.stages[0];
  assert.equal(tplStage.stage, 'fill');
  assert.equal(tplStage.beforeStageTool?.options?.action, 'check-scoped-empty-fill-shortcut');
  assert.equal(tplStage.afterStageTool?.options?.action, 'commit-scoped-fill');
  assert.ok(tplStage.prompt.includes('blank') && tplStage.prompt.includes('财库〔2019〕9号'));
  assert.ok(tplStage.prompt.includes('无节能环保认证证书，非必填项留空'));

  const tplVal = orchestrator.getGuideValidationRules({
    ruleId: 'energy-eco-list',
    stage: tplStage.stage,
    hardRuleKeys: tplStage.validationConfig.hardRuleKeys,
    agentReviewKeys: tplStage.validationConfig.agentReviewKeys,
    projectContext: tplCtx,
  });
  assertValidJsonSchemas(tplVal, 'energy-eco-list(template-fill)');
  assert.equal(tplVal.hardRules.artifactContract.businessValidationKind, 'business-fill');
  const ajv = new Ajv({ allErrors: true, strict: true });
  const validateFill = ajv.compile(tplVal.hardRules.jsonSchemas.business_fill_schema.schema);
  assert.equal(validateFill({
    template: {
      fields: [
        { name: '项目包号', subject: '本项目', fill_by: 'ai', candidate_ids: ['c_01'] },
        { name: '节能产品名称', subject: '节能产品', fill_by: 'ai', candidate_ids: ['c_02'] },
      ],
      ignored_candidate_ids: [],
    },
    fill: {
      values: [{ name: '项目包号', value: '/' }],
      rows: [],
      unresolved: [],
      blank: [{ name: '节能产品名称', reason: '非强制优惠选填项无认证证书佐证留空' }],
    },
  }), true, JSON.stringify(validateFill.errors));

  // 分支 B：无原生 Word 模板表单（hasTemplateForm = false）
  const htmlCtx = makeProjectContext({
    isDarkBid: true,
    targetNodes: [{
      id: 'n_eco_html',
      number: '6',
      title: '第六章 节能环保清单',
      description: '节能产品、环境标志产品明细表',
      chapterPath: '第六章 节能环保清单',
      file: '正文/n_eco_html.html',
      hasRestoredDraft: false,
      hasTemplateForm: false,
    }],
  });
  const htmlExec = orchestrator.getGuideExecutionRules({ ruleId: 'energy-eco-list', projectContext: htmlCtx });
  assert.ok(htmlExec.requiredTools.includes('restricted-html-builder'));
  const htmlStage = htmlExec.stages[0];
  assert.equal(htmlStage.stage, 'generate');
  assert.equal(htmlStage.beforeStageTool, undefined);
  const htmlVal = orchestrator.getGuideValidationRules({
    ruleId: 'energy-eco-list',
    stage: htmlStage.stage,
    hardRuleKeys: htmlStage.validationConfig.hardRuleKeys,
    agentReviewKeys: htmlStage.validationConfig.agentReviewKeys,
    projectContext: htmlCtx,
  });
  assertValidJsonSchemas(htmlVal, 'energy-eco-list(section-html)', { allowEmpty: true });
  assert.equal(htmlVal.hardRules.artifactContract.requireSectionHtml, true);
  assert.equal(htmlVal.hardRules.artifactContract.darkBidMonochromeCheck, true);
}

// 9. 验证新增三类双模态商务专项指南（bid-letter、policy-declaration、product-config-list）在 Word 模板分支与受限 HTML 分支的执行和 Ajv 严格 Schema 校验。
function testNewAdaptiveBusinessDualModeRules() {
  const ajv = new Ajv({ allErrors: true, strict: true });
  for (const ruleId of ['bid-letter', 'policy-declaration', 'product-config-list']) {
    const tplCtx = makeProjectContext({
      targetNodes: [{
        id: `n_${ruleId}_tpl`,
        number: '2',
        title: `第二章 ${ruleId}`,
        description: '测试双模态商务章节',
        chapterPath: `第二章 ${ruleId}`,
        file: `正文/n_${ruleId}_tpl.html`,
        hasRestoredDraft: false,
        hasTemplateForm: true,
      }],
    });
    const tplExec = orchestrator.getGuideExecutionRules({ ruleId, projectContext: tplCtx });
    assert.ok(tplExec.requiredMaterials.includes('bid_template.fields'));
    assert.ok(tplExec.requiredTools.includes('business-and-rule-validator'));
    const tplStage = tplExec.stages[0];
    assert.equal(tplStage.stage, 'fill');
    const tplVal = orchestrator.getGuideValidationRules({
      ruleId,
      stage: tplStage.stage,
      hardRuleKeys: tplStage.validationConfig.hardRuleKeys,
      agentReviewKeys: tplStage.validationConfig.agentReviewKeys,
      projectContext: tplCtx,
    });
    assertValidJsonSchemas(tplVal, `${ruleId}(template-fill)`);
    assert.equal(tplVal.hardRules.artifactContract.businessValidationKind, 'business-fill');
    const validateUnified = ajv.compile(tplVal.hardRules.jsonSchemas.business_fill_schema.schema);
    assert.equal(validateUnified({
      template: {
        fields: [{ name: '投标总报价小写', subject: '本项目', fill_by: 'ai', candidate_ids: ['p_amt'] }],
        ignored_candidate_ids: [],
        positions: [{ id: 'p_amt', at: 'b1', op: 'span', before: '￥', text: '␣', after: '元' }],
        table_expansions: [{ table_id: 't2', template_row: 2, row_count: 23 }],
      },
      fill: {
        values: [{ name: '投标总报价小写', fact_ref: { fact_key: 'bid_total_amount', form: 'amount' } }],
        rows: [],
        unresolved: [],
      },
    }), true, JSON.stringify(validateUnified.errors));

    const htmlCtx = makeProjectContext({
      isDarkBid: true,
      targetNodes: [{
        id: `n_${ruleId}_html`,
        number: '2',
        title: `第二章 ${ruleId}`,
        description: '测试双模态受限 HTML 分支',
        chapterPath: `第二章 ${ruleId}`,
        file: `正文/n_${ruleId}_html.html`,
        hasRestoredDraft: false,
        hasTemplateForm: false,
      }],
    });
    const htmlExec = orchestrator.getGuideExecutionRules({ ruleId, projectContext: htmlCtx });
    assert.ok(htmlExec.requiredTools.includes('restricted-html-builder'));
    const htmlStage = htmlExec.stages[0];
    assert.equal(htmlStage.stage, 'generate');
    const htmlVal = orchestrator.getGuideValidationRules({
      ruleId,
      stage: htmlStage.stage,
      hardRuleKeys: htmlStage.validationConfig.hardRuleKeys,
      agentReviewKeys: htmlStage.validationConfig.agentReviewKeys,
      projectContext: htmlCtx,
    });
    assertValidJsonSchemas(htmlVal, `${ruleId}(section-html)`, { allowEmpty: true });
    assert.equal(htmlVal.hardRules.artifactContract.requireSectionHtml, true);
    assert.equal(htmlVal.hardRules.artifactContract.darkBidMonochromeCheck, true);
  }
}

// 10. 验证正文调度器并发上限直接复用用户设置，且同时存在分项报价表与开标一览表时自动消解商务冗余等待。
function testContentSchedulerConcurrencyAndRedundantFactDeps() {
  const {
    resolveMaxConcurrentAgents,
    buildExecutionPlan,
  } = require('../electron/services/contentScheduler.cjs');

  // 直接复用用户设置的并发上限，不做 3 或 10 的二次封顶
  assert.equal(resolveMaxConcurrentAgents({ concurrency_limit: 300 }), 300);
  assert.equal(resolveMaxConcurrentAgents({ concurrency_limit: 2 }), 2);
  assert.equal(resolveMaxConcurrentAgents({}), 10);

  function buildPlanForLeaves(leafSpecs) {
    const outline = leafSpecs.map((spec, idx) => ({
      id: spec.id,
      number: String(idx + 1),
      title: spec.title,
      content_mode: spec.mode,
      children: [],
    }));
    const leaves = outline.map(item => ({ item }));
    const templateChapterIds = leafSpecs
      .filter(spec => spec.hasTemplate)
      .map(spec => ({ id: spec.id, title: spec.title, auto_fill: true, rule_page: spec.mode === 'rule-page' }));
    const catalog = {
      read(key) {
        if (key === 'outline.tree') return { outline, leaves };
        if (key === 'bid_template.fields') return { chapters: templateChapterIds };
        throw new Error(`unexpected catalog.read(${key})`);
      },
      has(key) {
        return key === 'bid_template.base_docx';
      },
      getContentBodyDir() {
        return path.join(os.tmpdir(), 'yibiao-check-scheduler-body');
      },
      buildProjectContext({ mode, targetNodes }) {
        return {
          mode,
          targetNodes: (targetNodes || []).map(id => ({ id })),
          hasOriginalPlan: false,
          hasRestoredDrafts: false,
          tableRequirement: 'moderate',
          layoutCheck: false,
        };
      },
    };
    const workspaceStore = {
      getContentWordOutputDir() {
        return path.join(os.tmpdir(), 'yibiao-check-scheduler-word');
      },
      hasBidTemplate() {
        return true;
      },
      readBidTemplateScan() {
        return { chapters: templateChapterIds };
      },
      readBidTemplateChapterMetadata() {
        return { chapters: templateChapterIds };
      },
      readRulePageTables() {
        return null;
      },
    };
    return buildExecutionPlan({
      mode: 'normal',
      payload: { regenerate: true },
      plan: {},
      catalog,
      workspaceStore,
      orchestratorService: orchestrator,
    });
  }

  // 场景 A：同时存在开标分项一览表与开标一览表 -> 商务与开标一览表在分项表完成后并行，后置审计与转 Word 仍等待开标一览表
  const dualPlan = buildPlanForLeaves([
    { id: 'n_ai', title: '技术方案', mode: 'ai-generate', hasTemplate: false },
    { id: 'n_item', title: '开标分项一览表', mode: 'itemized-pricing', hasTemplate: false },
    { id: 'n_sum', title: '开标一览表', mode: 'bid-opening-summary', hasTemplate: false },
    { id: 'n_letter', title: '投标书', mode: 'bid-letter', hasTemplate: true },
    { id: 'n_policy', title: '政策声明函', mode: 'policy-declaration', hasTemplate: true },
    { id: 'n_eco', title: '节能环保清单', mode: 'energy-eco-list', hasTemplate: true },
    { id: 'n_cfg', title: '产品配置清单', mode: 'product-config-list', hasTemplate: true },
    { id: 'n_tpl', title: '通用商务章节', mode: 'template-fill', hasTemplate: true },
    { id: 'n_rule', title: '规则应答表', mode: 'rule-page', hasTemplate: true },
  ]);
  const byIdDual = new Map(dualPlan.tasks.map(t => [t.taskId, t]));
  assert.deepEqual(byIdDual.get('cat:bid-opening-summary').dependsOnTaskIds, ['cat:itemized-pricing']);
  for (const bizId of ['cat:bid-letter', 'cat:policy-declaration', 'cat:energy-eco-list', 'cat:product-config-list', 'cat:template-fill']) {
    const deps = byIdDual.get(bizId).dependsOnTaskIds;
    assert.ok(deps.includes('cat:itemized-pricing'), `${bizId} 应依赖分项报价表`);
    assert.ok(!deps.includes('cat:bid-opening-summary'), `${bizId} 不应冗余等待开标一览表`);
  }
  assert.ok(byIdDual.get('cat:rule-page').dependsOnTaskIds.includes('cat:template-fill'));
  assert.ok(!byIdDual.get('cat:rule-page').dependsOnTaskIds.includes('cat:bid-opening-summary'));
  assert.ok(byIdDual.get('flow:audit').dependsOnTaskIds.includes('cat:bid-opening-summary'));
  assert.ok(byIdDual.get('flow:word-convert').dependsOnTaskIds.includes('flow:audit'));

  // 场景 B：无分项报价表、仅有开标一览表 -> 商务任务依然严格等待开标一览表
  const summaryOnlyPlan = buildPlanForLeaves([
    { id: 'n_sum', title: '开标一览表', mode: 'bid-opening-summary', hasTemplate: false },
    { id: 'n_letter', title: '投标书', mode: 'bid-letter', hasTemplate: true },
    { id: 'n_tpl', title: '通用商务章节', mode: 'template-fill', hasTemplate: true },
  ]);
  const byIdOnly = new Map(summaryOnlyPlan.tasks.map(t => [t.taskId, t]));
  assert.deepEqual(byIdOnly.get('cat:bid-letter').dependsOnTaskIds, ['cat:bid-opening-summary']);
  assert.deepEqual(byIdOnly.get('cat:template-fill').dependsOnTaskIds, ['cat:bid-opening-summary']);
}

async function main() {
  testMissingAndCorruptedWasmThrows();
  testGuideDeclarations();
  testEngineeringAppendixRules();
  testPricedBoqRules();
  testClientCatalogAndInspectorHelpers();
  await testFactRefResubstitutionIsolation();
  testItemizedPricingAndBidOpeningSummaryRules();
  testEnergyEcoListDualModeRules();
  testNewAdaptiveBusinessDualModeRules();
  testContentSchedulerConcurrencyAndRedundantFactDeps();
  console.log('[check-orchestrator] 全部 8 类专项指南纯规则三接口、全分支 Ajv 严格 Schema、双模态商务规则、二维原表切片、fact_ref 精确重代入隔离与正文调度并发依赖自检全部通过。');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
