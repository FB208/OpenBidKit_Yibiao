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
  assert.deepEqual(byIdDual.get('cat:template-fill').targetNodeIds, ['n_tpl'], 'cat:template-fill 严禁混入 rule-page 章节');
  assert.deepEqual(byIdDual.get('cat:rule-page').targetNodeIds, ['n_rule']);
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

// 校验 PowerShell 启动前缀、一致性台账按读取上限动态装册与审计提示词契约。
async function testConsistencyLedgerVolumesAndShellPrefix() {
  const { buildShellCommandPrefix } = require('../electron/services/pi/piEnvironment.cjs');
  const {
    LEDGER_FILE,
    LEDGER_JSON,
    LEDGER_VOLUMES_DIR,
    writeLedgerArtifacts,
    listLedgerProtectedFiles,
  } = require('../electron/services/contentTools/consistencyLedgerTools.cjs');
  const { buildAuditStagePrompt } = require('../electron/services/contentRules/fixedFlows/consistencyAuditRule.cjs');

  // 1. 平台无关的 PowerShell 启动前缀断言
  const winPrefix = buildShellCommandPrefix('win32');
  for (const cmd of ['Get-Content', 'Set-Content', 'Add-Content', 'Out-File']) {
    assert.ok(winPrefix.includes(`$PSDefaultParameterValues['${cmd}:Encoding'] = 'utf8'`), `Windows 前缀应包含 ${cmd} 默认 UTF-8`);
  }
  assert.ok(!winPrefix.includes('Select-String:Encoding'), 'Select-String 无需额外覆盖默认编码');
  assert.equal(buildShellCommandPrefix('darwin'), '');
  assert.equal(buildShellCommandPrefix('linux'), '');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-ledger-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, LEDGER_JSON), '{"sections":{}}', 'utf8');
    fs.mkdirSync(path.join(tmpDir, LEDGER_VOLUMES_DIR), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, LEDGER_VOLUMES_DIR, '残留分册.md'), 'old', 'utf8');

    // 2. 小台账：单文件内联输出，并自动清理残留的旧分册目录
    const smallSections = [
      { id: 'sec_a', number: '1.1', title: '总体概述' },
      { id: 'sec_b', number: '1.2', title: '实施范围', reference: true },
    ];
    const smallLedger = {
      sections: {
        sec_a: {
          issues: [{ block_id: 'p1', type: '小节内部矛盾', problem: '人数矛盾', evidence: '原文', suggestion: '统一10人' }],
          facts: [{ category: '人数与数量', subject: '团队总人数', value: '10人', block_id: 'p1', quote: '团队总人数10人' }],
        },
        sec_b: {
          issues: [],
          facts: [{ category: '人数与数量', subject: '团队总人数', value: '10人', block_id: 'p2', quote: '项目组共10人' }],
        },
      },
      failures: {},
    };
    const smallRes = await writeLedgerArtifacts(tmpDir, smallSections, smallLedger, 'D:/mock/content-body');
    assert.equal(smallRes.volumes.length, 0, '小台账不应拆分分册');
    assert.equal(fs.existsSync(path.join(tmpDir, LEDGER_VOLUMES_DIR)), false, '小台账应清理残留分册目录');
    assert.ok(smallRes.main.includes('D:/mock/content-body/正文/<小节ID>.html'));
    assert.ok(smallRes.main.includes('- 团队总人数：10人 —— 1.1[p1]、1.2（参考）[p2]'));
    assert.ok(!smallRes.main.includes('“团队总人数10人”'), '单值主体应省略冗余 quote');

    // 3. 大台账（含单类超 50KB 续册、跨节同值多引文去重与分组保留、跨类同主体多值、增量参考小节）
    const bigSections = [
      { id: 's1', number: '3.1', title: '技术指标一' },
      { id: 's2', number: '3.2', title: '技术指标二' },
      { id: 's3', number: '3.3', title: '参考章节', reference: true },
    ];
    const s1Facts = [
      { category: '人数与数量', subject: '专线数量', value: '20条', block_id: 'b1', quote: '配置20条专线' },
      { category: '人数与数量', subject: '驻场人数', value: '10人', block_id: 'p1', quote: '施工期驻场10人' },
      { category: '日期与期限', subject: '健康检查报告周期', value: '每季度', block_id: 'b2', quote: '每季度提交健康检查报告' },
    ];
    const s2Facts = [
      { category: '人数与数量', subject: '专线数量', value: '20条', block_id: 'b3', quote: '共20条专线' },
      { category: '人数与数量', subject: '驻场人数', value: '10人', block_id: 'p2', quote: '验收期驻场10人' },
      { category: '频次与时限', subject: '健康检查报告周期', value: '每年度', block_id: 'b4', quote: '每年度编制健康检查报告' },
    ];
    const s3Facts = [
      { category: '人数与数量', subject: '专线数量', value: '20条', block_id: 'b5', quote: '20条光纤专线' },
      { category: '人数与数量', subject: '驻场人数', value: '10人', block_id: 'p3', quote: '施工期驻场10人' },
      { category: '人数与数量', subject: '驻场人数', value: '12人', block_id: 'p4', quote: '验收期驻场12人' },
    ];
    // 构造单类超过 50KB 的技术参数（确保触发同类续册且同一主体不跨册）
    for (let i = 1; i <= 320; i += 1) {
      const subj = `核心设备参数指标项_${String(i).padStart(3, '0')}`;
      s1Facts.push({
        category: '技术参数',
        subject: subj,
        value: `指标响应值A_${i}_满足连续稳定运行与高精度采样传输要求`,
        block_id: `tbl_${i}`,
        quote: `第${i}项设备在满载工况下保持高精度采样与稳定传输A`,
      });
      s2Facts.push({
        category: '技术参数',
        subject: subj,
        value: `指标响应值B_${i}_满足极端环境抗干扰与冗余切换要求`,
        block_id: `tbl_${i}`,
        quote: `第${i}项设备支持极端环境抗干扰与毫秒级冗余切换B`,
      });
    }
    const totalInputFacts = s1Facts.length + s2Facts.length + s3Facts.length;
    const bigLedger = {
      sections: {
        s1: { issues: [], facts: s1Facts },
        s2: { issues: [], facts: s2Facts },
        s3: { issues: [], facts: s3Facts },
      },
      failures: {},
    };
    const bigRes = await writeLedgerArtifacts(tmpDir, bigSections, bigLedger, 'D:/mock/content-body');
    assert.ok(bigRes.volumes.length >= 3, '超限台账应自动拆分为多个分册');
    assert.ok(bigRes.volumes.some(v => v.categories.includes('技术参数（续）')), '单类超限时应自动生成续册');
    assert.ok(Buffer.byteLength(bigRes.main, 'utf8') <= bigRes.limits.maxBytes, '主台账字节数不得超限');
    assert.ok(bigRes.main.split('\n').length <= bigRes.limits.maxLines, '主台账行数不得超限');
    assert.ok(
      bigRes.main.indexOf('## 分册清单') > 0 && bigRes.main.indexOf('## 分册清单') < bigRes.main.indexOf('## 小节目录'),
      '分册清单须置顶于小节目录之前',
    );

    let sumRaw = 0;
    const techSubjectVolume = new Map();
    for (const [volIdx, vol] of bigRes.volumes.entries()) {
      const bytes = Buffer.byteLength(vol.content, 'utf8');
      const lines = vol.content.split('\n').length;
      assert.ok(bytes <= bigRes.limits.maxBytes, `${vol.file} 字节数 ${bytes} 不得超过 ${bigRes.limits.maxBytes}`);
      assert.ok(lines <= bigRes.limits.maxLines, `${vol.file} 行数 ${lines} 不得超过 ${bigRes.limits.maxLines}`);
      sumRaw += vol.raw;

      for (const line of vol.content.split('\n')) {
        if (!line.startsWith('- 核心设备参数指标项_')) continue;
        const subject = line.slice(2, line.indexOf('：'));
        if (techSubjectVolume.has(subject)) {
          assert.equal(techSubjectVolume.get(subject), volIdx, `同一主体 ${subject} 不得跨续册拆分`);
        } else {
          techSubjectVolume.set(subject, volIdx);
        }
      }
    }
    assert.equal(sumRaw, totalInputFacts, '全部分册原始事实合计须与输入完全一致（零丢失）');

    const allVolumesText = bigRes.volumes.map(v => v.content).join('\n');
    assert.ok(allVolumesText.includes('- 专线数量：20条 —— 3.1[b1]、3.2[b3]、3.3（参考）[b5]'), '同值合并须保留全部引用与参考标记');
    assert.ok(!allVolumesText.includes('“配置20条专线”'), '单值合并项应省略 quote');
    assert.ok(
      allVolumesText.includes('- 驻场人数：10人 —— 3.1[p1]、3.3（参考）[p3]“施工期驻场10人”；3.2[p2]“验收期驻场10人”'),
      '多值主体同值合并须按不同引文分组保留全部证据且相同引文不重复打印',
    );
    assert.ok(allVolumesText.includes('- 驻场人数：12人 —— 3.3（参考）[p4]“验收期驻场12人”'), '多值主体另一取值须完整保留引文');
    assert.ok(allVolumesText.includes('“每季度提交健康检查报告”') && allVolumesText.includes('“每年度编制健康检查报告”'), '跨类同主体多值项应保留 quote');

    const protectedFiles = listLedgerProtectedFiles(tmpDir);
    assert.deepEqual(
      protectedFiles,
      [LEDGER_JSON, LEDGER_FILE, ...bigRes.volumes.map(v => v.file)],
      '只读基线保护列表须覆盖 JSON、主台账与全部分册',
    );

    // 4. 超大目录与大量单节问题（主台账溢出拆册 + 10 册以上自然排序保护）
    const hugeSections = [];
    const hugeLedgerSections = {};
    for (let i = 1; i <= 520; i += 1) {
      const id = `sec_huge_${String(i).padStart(4, '0')}`;
      hugeSections.push({
        id,
        number: `8.${i}`,
        title: `大型智慧消防与物联网感知终端系统建设与运维保障实施方案细则第${i}分项`,
      });
      hugeLedgerSections[id] = {
        issues: i <= 120 ? [{
          block_id: `blk_${i}`,
          type: '与全局事实冲突',
          problem: `问题说明_${i}_本节承诺的应急响应到达现场时限、备品备件储备比例与驻场巡检人数同全局事实设定存在明显数值不一致`,
          evidence: `全局事实设定明确规定核心城区2小时内到达现场、备件储备不低于10%，本节第${i}段写为4小时到达且备件比例5%`,
          suggestion: `统一按全局事实设定修改为2小时内到达现场、备件储备比例不低于10%`,
        }] : [],
        facts: [{
          category: '技术参数',
          subject: `超大规模参数项_${String(i).padStart(4, '0')}`,
          value: i % 2 === 0 ? `双通道热备冗余采样率_${i}Hz_连续72小时满载无丢包` : `单通道标准采样率_${i}Hz_满足常规巡检传输要求`,
          block_id: `f_${i}`,
          quote: `第${i}节原文摘录：设备采样与传输技术参数配置满足设计指标要求`,
        }, {
          category: '技术参数',
          subject: `超大规模参数项_${String(i).padStart(4, '0')}`,
          value: `对照参数值_${i}_支持断网本地缓存与断点续传机制`,
          block_id: `f2_${i}`,
          quote: `第${i}节补充摘录：支持断网缓存与恢复后自动续传`,
        }, {
          category: '频次与时限',
          subject: `超大规模巡检时限_${String(i).padStart(4, '0')}`,
          value: `${(i % 4) + 1}小时内完成现场复核与闭环上报`,
          block_id: `f3_${i}`,
          quote: `第${i}节时限承诺：接报后迅速抵达现场完成复核闭环`,
        }],
      };
    }
    const hugeRes = await writeLedgerArtifacts(tmpDir, hugeSections, { sections: hugeLedgerSections, failures: {} }, 'D:/mock/content-body');
    assert.ok(hugeRes.volumes.length >= 10, `超大台账应生成至少 10 个分册，实际 ${hugeRes.volumes.length} 册`);
    assert.ok(Buffer.byteLength(hugeRes.main, 'utf8') <= hugeRes.limits.maxBytes, '超大台账的主文件字节数不得超过单次 read 上限');
    assert.ok(hugeRes.main.split('\n').length <= hugeRes.limits.maxLines, '超大台账的主文件行数不得超过单次 read 上限');
    for (const vol of hugeRes.volumes) {
      assert.ok(hugeRes.main.includes(vol.file), `主台账置顶分册清单须完整包含 ${vol.file}`);
      assert.ok(Buffer.byteLength(vol.content, 'utf8') <= hugeRes.limits.maxBytes, `${vol.file} 字节数不得超过单次 read 上限`);
      assert.ok(vol.content.split('\n').length <= hugeRes.limits.maxLines, `${vol.file} 行数不得超过单次 read 上限`);
    }
    const combinedHugeText = `${hugeRes.main}\n${hugeRes.volumes.map(v => v.content).join('\n')}`;
    assert.ok(combinedHugeText.includes('sec_huge_0001') && combinedHugeText.includes('sec_huge_0520'), '拆册后首尾小节目录 ID 均不得丢失');
    assert.ok(combinedHugeText.includes('问题说明_1_') && combinedHugeText.includes('问题说明_120_'), '拆册后首尾单节问题均不得丢失');
    assert.deepEqual(
      listLedgerProtectedFiles(tmpDir),
      [LEDGER_JSON, LEDGER_FILE, ...hugeRes.volumes.map(v => v.file)],
      '10 册以上分册保护文件列表须按自然序号严格对齐',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. 审计提示词契约断言
  const auditPrompt = buildAuditStagePrompt({ hasUploadedPricedBoq: false });
  assert.ok(!auditPrompt.includes('如存在的'), '审计提示词不应包含诱发探目录的“如存在的”模糊措辞');
  assert.ok(auditPrompt.includes('当前工作区') && auditPrompt.includes('程序清单/一致性修复结果.json'), '审计提示词须指明程序清单位于当前工作区');
  assert.ok(!/\d+\s*个(?:事实)?分册/.test(auditPrompt), '审计提示词不应写死分册数量');
}

// 12. 验证跨仓商务 Schema 完全同构、新增计价入参 Schema、目录调整/无评分审核契约及直连 JSON 严格校验不静默吞错。
async function testJsonSkeletonsAndStrictValidators() {
  const strictAjv = new Ajv({ allErrors: true, strict: true });
  const {
    BUSINESS_TEMPLATE_FILL_JSON_SCHEMA,
    RULE_PAGE_RESULT_SCHEMA,
  } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');
  const { executeAppendixTableCalculation } = require('../electron/services/contentTools/appendixTableCalculatorTool.cjs');
  const {
    createNoTechnicalScoreReviewPrompt,
    deriveTargetLeafCount,
    enforceMinimumLeafTarget,
    runOutlineGenerationTaskV2,
    validateOutlineOutput,
  } = require('../electron/services/outlineGenerationTaskV2.cjs');
  const { createOutlineAdjustmentPrompt } = require('../electron/services/outlineAdjustmentTask.cjs');
  const rulePageRule = require('../electron/services/contentRules/builtinCategories/rulePageRule.cjs');
  const { validateRulePageResult } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  const { validateGlobalFactsOutput } = require('../electron/services/globalFactsTaskV2.cjs');
  const { validateFeasibilityOutlineOutput } = require('../electron/services/feasibilityOutlineTask.cjs');
  const { validateAnalysisJsonPayload } = require('../electron/services/feasibilityReportPrompts.cjs');

  // 1) 跨仓商务 Schema 100% 深度同构断言（杜绝 Rust 与客户端 Schema 漂移）
  const tplCtx = makeProjectContext({
    targetNodes: [{
      id: 'n_sync_check',
      number: '3',
      title: '政策声明函',
      description: '跨仓 Schema 对齐检查',
      chapterPath: '第三章 政策声明函',
      file: '正文/n_sync_check.html',
      hasRestoredDraft: false,
      hasTemplateForm: true,
    }],
  });
  const policyVal = orchestrator.getGuideValidationRules({
    ruleId: 'policy-declaration',
    stage: 'fill',
    hardRuleKeys: ['business_fill_schema', 'business_fill_contract'],
    agentReviewKeys: [],
    projectContext: tplCtx,
  });
  assert.deepEqual(
    policyVal.hardRules.jsonSchemas.business_fill_schema.schema,
    BUSINESS_TEMPLATE_FILL_JSON_SCHEMA,
    'WASM 导出的 business_fill_schema 必须与客户端 BUSINESS_TEMPLATE_FILL_JSON_SCHEMA 深度完全一致',
  );
  const validateBiz = strictAjv.compile(BUSINESS_TEMPLATE_FILL_JSON_SCHEMA);
  const validateRule = strictAjv.compile(RULE_PAGE_RESULT_SCHEMA);
  assert.equal(validateBiz({
    template: {
      fields: [{ name: '错填rule', subject: '本项目', fill_by: 'rule', candidate_ids: ['c_1'] }],
      ignored_candidate_ids: [],
    },
    fill: { values: [], rows: [], unresolved: [] },
  }), false, '普通商务章节 Schema 必须拦截 fill_by="rule"');
  assert.equal(validateRule({
    template: {
      fields: [{ name: '检索页码', subject: '检索表', fill_by: 'rule', candidate_ids: ['c_1'] }],
      ignored_candidate_ids: [],
    },
    tables: [{ id: 'T1', rows: [{ from: 1 }] }],
    unresolved: [],
  }), true, '规则页码章节 Schema 正常允许 fill_by="rule"');

  // 2) 新增计价与占位入参 Schema 严格编译校验
  const boqVal = orchestrator.getGuideValidationRules({
    ruleId: 'priced-boq',
    stage: 'generate',
    hardRuleKeys: ['boq_input_schema', 'boq_computed_schema'],
    agentReviewKeys: [],
    projectContext: makeProjectContext({ globalFactsMode: 'fabricate', hasUploadedPricedBoq: false }),
  });
  const validateBoqInput = strictAjv.compile(boqVal.hardRules.jsonSchemas.boq_input_schema.schema);
  assert.equal(validateBoqInput({
    project_name: '测试工程',
    tax_rate: 0.09,
    max_bid_limit_yuan: 100000,
    sub_items: [{ code: '030401001001', name: '配电箱', unit: '台', quantity: 2, unit_price_yuan: 1500 }],
  }), true);
  assert.equal(validateBoqInput({
    project_name: '测试工程',
    sub_items: [{ name: '缺编码项', unit: '台', quantity: 2, unit_price_yuan: 1500 }],
  }), false, 'priced-boq-input.json 缺 code 必须被 Schema 拦截');

  const phVal = orchestrator.getGuideValidationRules({
    ruleId: 'itemized-pricing',
    stage: 'generate',
    hardRuleKeys: ['itemized_pricing_placeholder_schema'],
    agentReviewKeys: [],
    projectContext: makeProjectContext({ globalFactsMode: 'placeholder' }),
  });
  const validatePlaceholder = strictAjv.compile(phVal.hardRules.jsonSchemas.itemized_pricing_placeholder_schema.schema);
  assert.equal(validatePlaceholder({
    project_name: '消防物联网采购',
    package_number: '/',
    mode: 'placeholder',
    items: [{ seq: '1', category: '一、前端设备', name: '用户信息传输装置', unit: '台', quantity: 20 }],
  }), true);

  // 3) 工程附表工具缺值不再静默补 0 / 补 1
  const tmpAppDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-app-calc-'));
  try {
    assert.throws(() => executeAppendixTableCalculation({
      table_id: 'labor_1',
      kind: 'stage_matrix',
      stages: ['准备期', '安装期'],
      rows: [{ 工种: '电工', stage_values: { 准备期: 2 } }],
    }, { contentBodyDir: tmpAppDir, sessionWorkspaceDir: tmpAppDir }), /缺少阶段“安装期”的数值/);
    assert.throws(() => executeAppendixTableCalculation({
      table_id: 'sched_1',
      kind: 'schedule_milestones',
      rows: [{ name: '工序A' }],
    }, { contentBodyDir: tmpAppDir, sessionWorkspaceDir: tmpAppDir }), /缺少必填的 start_day/);
  } finally {
    fs.rmSync(tmpAppDir, { recursive: true, force: true });
  }

  // 4) 目录无评分项审核骨架、目录 AI 调整既有待分类节点放行与严格树校验、可研目录与资料分析校验
  const noScoreReviewPrompt = createNoTechnicalScoreReviewPrompt({
    targetLeafCount: 10,
    actualLeafCount: 10,
    originalOnly: false,
    inputFiles: [],
  });
  assert.ok(noScoreReviewPrompt.includes('"summary"') && noScoreReviewPrompt.includes('"confirmation_required"'));

  const existingId = '11111111-1111-4111-8111-111111111111';
  const classifiedId = '22222222-2222-4222-8222-222222222222';
  const knownIds = new Set([existingId, classifiedId]);
  const allowedUnclassified = new Set([existingId]);
  const okAdj = validateOutlineOutput(JSON.stringify({
    outline: [
      { id: existingId, title: '用户新增未分类章', description: '待分类', content_mode: 'unclassified' },
      { id: classifiedId, title: '技术方案', description: '正文', content_mode: 'ai-generate' },
    ],
  }), knownIds, { allowUnclassifiedIds: allowedUnclassified });
  assert.equal(okAdj.issues.length, 0, JSON.stringify(okAdj.issues));

  const badNewUnclassified = validateOutlineOutput(JSON.stringify({
    outline: [
      { id: null, title: 'Agent违规新建待分类', description: '违规', content_mode: 'unclassified' },
    ],
  }), knownIds, { allowUnclassifiedIds: allowedUnclassified });
  assert.ok(badNewUnclassified.issues.some(x => x.message.includes('不得设为 unclassified')));

  const badBranchWithMode = validateOutlineOutput(JSON.stringify({
    outline: [
      {
        id: classifiedId,
        title: '非法父节点带分类',
        description: '说明',
        content_mode: 'ai-generate',
        children: [{ id: null, title: '子节', description: '子说明', content_mode: 'ai-generate' }],
      },
    ],
  }), knownIds, { allowUnclassifiedIds: allowedUnclassified });
  assert.ok(badBranchWithMode.issues.length > 0, '目录 AI 调整必须拦截父节点同时携带 children 与 content_mode');

  const badFeasibilityOutline = validateFeasibilityOutlineOutput(JSON.stringify({
    outline: [{ title: '第一章', description: '说明', knowledge_item_ids: ['missing-kb'] }],
  }), new Set(['kb-1']));
  assert.ok(badFeasibilityOutline.issues.some(x => x.message.includes('missing-kb')));
  assert.throws(() => validateAnalysisJsonPayload({ project_overview: '仅1个字段' }), /缺少必填字段/);

  // 5) 完整投标文件（response-file）字数预算小于技术挂载分支数时，自动上调至结构下限并顺利通过 leaf_allocation 校验
  assert.equal(deriveTargetLeafCount({ minimumWords: 0, maximumWords: 6000, sectionWords: 3000 }), 1);
  assert.equal(deriveTargetLeafCount({ minimumWords: 0, maximumWords: 9000, sectionWords: 3000 }), 1);
  assert.equal(enforceMinimumLeafTarget(1, 0, 2), 2);
  assert.equal(enforceMinimumLeafTarget(2, 2, 2), 4);

  let finalSavedWorkspacePatch = null;
  let observedLeafContext = null;
  let mockTaskState = { task_id: 't-outline-v2-budget', status: 'running', progress: 0, logs: [], stats: {} };
  const mockAgentService = {
    updatePersistentTask() {},
    loadPersistentTask() { return null; },
    async runTask(opts) {
      if (opts.initial_stage === 'initial-outline') {
        const initialJson = JSON.stringify({
          basis: 'response-requirements',
          format_scope: null,
          outline: [
            { id: null, title: '技术实施方案', description: '实施总体规划', content_mode: 'ai-generate' },
            { id: null, title: '售后服务方案', description: '售后运维保障', content_mode: 'ai-generate' },
          ],
        });
        const report = await opts.validateOutput({ output_content: initialJson });
        assert.equal(report.issues.length, 0, JSON.stringify(report.issues));
        await opts.continueTask({ output_content: initialJson }, {
          validation_result: report.value,
          async writeFiles() {},
        });
        return { output_content: initialJson, validation_result: report.value };
      }

      // 阶段推进模拟：score-planning -> leaf_allocation -> children_generation -> outline_review
      const memFiles = new Map((opts.files || []).map(f => [f.path, f.content]));
      const meta = {
        workflow_stage: opts.initial_stage,
        user_question_answers: [],
        async readFile(filePath) { return memFiles.get(filePath) || ''; },
        async writeFiles(files) {
          for (const f of files || []) memFiles.set(f.path, f.content);
        },
      };

      // Stage 1: score-planning（两个技术分支，原字数预算仅算得 1 节）
      const lockedOutline = JSON.parse(memFiles.get('outline.json')).outline;
      assert.equal(lockedOutline.length, 2);
      memFiles.set('technical-score-groups.json', JSON.stringify({
        groups: [
          { requirement_id: 'R1', title: '技术实施方案', description: '实施方案要求', detail_points: ['总体架构'] },
          { requirement_id: 'R2', title: '售后服务方案', description: '售后要求', detail_points: ['响应时效'] },
        ],
      }));
      memFiles.set('score-directory-plan.json', JSON.stringify({
        allow_root_changes: false,
        branches: [
          { node_id: lockedOutline[0].id, node_title: '技术实施方案', score_item_level: 1, mappings: [{ requirement_id: 'R1', target_title: '技术实施方案' }] },
          { node_id: lockedOutline[1].id, node_title: '售后服务方案', score_item_level: 1, mappings: [{ requirement_id: 'R2', target_title: '售后服务方案' }] },
        ],
        extra_titles: [],
      }));
      let report = await opts.validateOutput({ output_content: memFiles.get('outline.json') }, meta);
      assert.equal(report.issues.length, 0, JSON.stringify(report.issues));
      meta.validation_result = report.value;
      let nextStep = await opts.continueTask({ output_content: memFiles.get('outline.json') }, meta);
      assert.equal(nextStep.stage, 'leaf_allocation');
      for (const f of nextStep.files || []) memFiles.set(f.path, f.content);

      // Stage 2: leaf_allocation（核实预算已从 1 自动上调至 2，[1, 1] 顺利通过校验）
      observedLeafContext = JSON.parse(memFiles.get('leaf-allocation-context.json'));
      assert.equal(observedLeafContext.target_ai_leaf_count, 2);
      assert.equal(observedLeafContext.allocatable_ai_leaf_count, 2);
      memFiles.set('leaf-allocation.json', JSON.stringify({
        mode: 'allocated',
        target_ai_leaf_count: 2,
        fixed_ai_leaf_count: 0,
        allocatable_ai_leaf_count: 2,
        allocations: [
          { node_id: lockedOutline[0].id, leaf_count: 1 },
          { node_id: lockedOutline[1].id, leaf_count: 1 },
        ],
      }));
      meta.workflow_stage = 'leaf_allocation';
      report = await opts.validateOutput({ output_content: memFiles.get('outline.json') }, meta);
      assert.equal(report.issues.length, 0, JSON.stringify(report.issues));
      meta.validation_result = report.value;
      nextStep = await opts.continueTask({ output_content: memFiles.get('outline.json') }, meta);
      assert.equal(nextStep.stage, 'children_generation');
      for (const f of nextStep.files || []) memFiles.set(f.path, f.content);

      // Stage 3: children_generation（2 个分支各保留 1 节，总叶数=2，直接进入 outline_review）
      meta.workflow_stage = 'children_generation';
      report = await opts.validateOutput({ output_content: memFiles.get('outline.json') }, meta);
      assert.equal(report.issues.length, 0, JSON.stringify(report.issues));
      meta.validation_result = report.value;
      nextStep = await opts.continueTask({ output_content: memFiles.get('outline.json') }, meta);
      assert.equal(nextStep.stage, 'outline_review');
      for (const f of nextStep.files || []) memFiles.set(f.path, f.content);

      // Stage 4: outline_review
      memFiles.set('outline-review.json', JSON.stringify({
        status: 'passed',
        issues: [],
        user_feedback: '',
        summary: '完整投标文件双技术分支保底 2 节审核通过',
      }));
      meta.workflow_stage = 'outline_review';
      report = await opts.validateOutput({ output_content: memFiles.get('outline.json') }, meta);
      assert.equal(report.issues.length, 0, JSON.stringify(report.issues));
      meta.validation_result = report.value;
      nextStep = await opts.continueTask({ output_content: memFiles.get('outline.json') }, meta);
      assert.equal(nextStep.complete, true);
      return { output_content: memFiles.get('outline.json'), validation_result: report.value };
    },
  };

  await runOutlineGenerationTaskV2({
    agentService: mockAgentService,
    ordinaryAgentService: mockAgentService,
    aiService: {},
    workspaceStore: {
      loadTechnicalPlan: () => ({
        outlineMode: 'response-file',
        outlineWordControlOptions: { minimumWords: 0, maximumWords: 9000, sectionWords: 3000 },
        techRequirements: '## 技术评分项\n1. 技术实施方案（30分）\n2. 售后服务方案（20分）',
        projectOverview: '测试项目',
        bidAnalysisTasks: {
          techRequirements: { status: 'success', content: '## 技术评分项\n1. 技术实施方案（30分）\n2. 售后服务方案（20分）' },
          responseFileRequirements: { status: 'success', content: '包含技术实施方案与售后服务方案' },
        },
      }),
      listTenderSourceDocxRelativePaths: () => [],
      listTenderSourceMarkdownsWithoutDocx: () => [],
      readTenderMarkdown: () => '# 招标文件\n## 响应要求\n1. 技术实施方案\n2. 售后服务方案',
      writeAppendixSpecs() {},
      clearBidTemplate() {},
      hasBidTemplate: () => false,
    },
    knowledgeBaseService: null,
    openXmlHelperService: null,
    updateTask: (patch) => {
      mockTaskState = { ...mockTaskState, ...patch };
      return mockTaskState;
    },
    checkpointTask: (taskPatch, workspacePatch) => {
      mockTaskState = { ...mockTaskState, ...taskPatch };
      if (workspacePatch) finalSavedWorkspacePatch = workspacePatch;
      return { task: mockTaskState };
    },
    taskControl: { signal: new AbortController().signal },
    payload: { outline_mode: 'response-file' },
  });
  assert.equal(mockTaskState.status, 'success');
  assert.ok(mockTaskState.logs.some(log => log.includes('将 AI 生成叶子目标从 1 调整为 2')));
  assert.equal(finalSavedWorkspacePatch?.outlineData?.outline?.length, 2);

  // 6) 核验投标目录调整提示词示例、规则和页码提示词示例均能 0 报错通过真实校验器，且全局事实 V2 拦截全空白标题
  const adjPrompt = createOutlineAdjustmentPrompt('微调标题');
  const adjExampleMatch = adjPrompt.match(/标准结构示例：(\{"outline":\[[\s\S]*?\]\})（/);
  assert.ok(adjExampleMatch, '目录调整提示词须包含标准结构示例 JSON');
  const parentUuid = '33333333-3333-4333-8333-333333333333';
  const ruleUuid = '44444444-4444-4444-8444-444444444444';
  const adjSampleJson = adjExampleMatch[1]
    .replace('已有父节点ID', parentUuid)
    .replace('已有规则表ID', ruleUuid);
  const adjSampleReport = validateOutlineOutput(adjSampleJson, new Set([parentUuid, ruleUuid]), {
    allowUnclassifiedIds: new Set(),
  });
  assert.equal(adjSampleReport.issues.length, 0, `目录调整提示词示例未能通过校验：${JSON.stringify(adjSampleReport.issues)}`);

  const ruleCompilePrompt = rulePageRule.getExecutionRules({}).stages[0].prompt;
  const ruleJsonMatch = ruleCompilePrompt.match(/```json\n([\s\S]*?)\n```/);
  assert.ok(ruleJsonMatch, '规则和页码提示词须包含完整 JSON 骨架代码块');
  const ruleSample = JSON.parse(ruleJsonMatch[1]);
  assert.equal(validateRule(ruleSample), true, JSON.stringify(validateRule.errors));
  const ruleTableReport = validateRulePageResult(
    { tables: ruleSample.tables, unresolved: ruleSample.unresolved },
    [
      {
        id: 'T1',
        kind: 'list',
        chapter: '第一部分 评分索引表',
        field_ids: ['f_1'],
        rows: [
          { row: 1, cells: [{ column: 0, label: '序号', fill: false }, { column: 1, label: '评分因素', fill: false }, { column: 2, label: '评分标准', fill: false }, { column: 3, label: '页码', fill: false }] },
          { row: 2, cells: [{ column: 0, label: '序号', fill: false }, { column: 1, label: '评分因素', fill: false }, { column: 2, label: '评分标准', fill: false }, { column: 3, label: '页码', fill: true }] },
        ],
      },
      {
        id: 'T2',
        kind: 'new',
        chapter: '第二部分 商务要求应答表',
        name: '商务要求应答表',
        slot: 'f_2',
      },
    ],
    [
      { id: '00000000-0000-4000-8000-000000000001', title: '评分索引表', description: '索引', content_mode: 'rule-page', rule_basis: 'both' },
      { id: '00000000-0000-4000-8000-000000000002', title: '投标函', description: '投标函', content_mode: 'bid-letter' },
      { id: '00000000-0000-4000-8000-000000000003', title: '商务应答表', description: '应答', content_mode: 'rule-page', rule_basis: 'business' },
      { id: parentUuid, title: '开标一览表', description: '报价', content_mode: 'bid-opening-summary' },
      { id: ruleUuid, title: '技术方案', description: '技术响应', content_mode: 'ai-generate' },
    ],
    { outputFile: '规则表结果.json', tablesInputFile: '识别出的规则表规格.json', outlineInputFile: '材料/投标文件目录.md' },
  );
  assert.equal(ruleTableReport.issues.length, 0, `规则页码提示词示例未能通过 validateRulePageResult：${JSON.stringify(ruleTableReport.issues)}`);

  const blankTitleFacts = validateGlobalFactsOutput(JSON.stringify({
    groups: [{ id: 'g1', title: '   ', content: '- 某项事实' }],
  }));
  assert.ok(blankTitleFacts.issues.length > 0, '全局事实 V2 必须拦截全空白标题分组');

  // 7) 核验双目录计价入参同源定位与同步、附表 column_sum 按列自适应小数精度，以及闭源指南定位号/重复组 ID 示例无误
  const { executeBoqPriceCalculation } = require('../electron/services/contentTools/boqPriceCalculatorTool.cjs');
  const { validateJsonSchemasMap } = require('../electron/services/contentTools/jsonSchemaValidatorTool.cjs');
  const dualRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-boq-dual-'));
  try {
    const bodyDir = path.join(dualRoot, 'content-body');
    const sessDir = path.join(dualRoot, 'session-ws');
    fs.mkdirSync(path.join(bodyDir, '专项数据'), { recursive: true });
    fs.mkdirSync(path.join(sessDir, '专项数据'), { recursive: true });

    // 先在共享目录写入旧入参（单价 1000），再在会话目录写入新入参（单价 2500，mtime 更新）
    const oldPath = path.join(bodyDir, '专项数据', 'itemized-pricing-input.json');
    const newPath = path.join(sessDir, '专项数据', 'itemized-pricing-input.json');
    fs.writeFileSync(oldPath, JSON.stringify({
      project_name: '测试采购',
      items: [{ seq: '1', name: '主机', unit: '台', quantity: 2, unit_price_yuan: 1000 }],
    }), 'utf8');
    const pastTime = new Date(Date.now() - 10_000);
    fs.utimesSync(oldPath, pastTime, pastTime);
    fs.writeFileSync(newPath, JSON.stringify({
      project_name: '测试采购',
      items: [{ seq: '1', name: '主机', unit: '台', quantity: 2, unit_price_yuan: 2500 }],
    }), 'utf8');

    const calcRes = executeBoqPriceCalculation(
      { mode: 'calculate_price_schedule' },
      { contentBodyDir: bodyDir, sessionWorkspaceDir: sessDir },
    );
    assert.equal(calcRes.summary.bid_total, '5000.00', '计算器须读取最新会话目录入参而非旧共享目录残留文件');
    assert.ok(calcRes.input_sha256, '计算器须返回本次参与计价的 input_sha256');
    assert.equal(
      fs.readFileSync(oldPath, 'utf8'),
      fs.readFileSync(newPath, 'utf8'),
      '计算完成后共享目录与会话目录的计价入参必须同步一致',
    );

    const itemizedVal = orchestrator.getGuideValidationRules({
      ruleId: 'itemized-pricing',
      stage: 'generate',
      hardRuleKeys: ['itemized_pricing_input_schema', 'itemized_pricing_computed_schema'],
      agentReviewKeys: [],
      projectContext: makeProjectContext({ globalFactsMode: 'fabricate' }),
    });
    const mapRes = validateJsonSchemasMap(itemizedVal.hardRules.jsonSchemas, {
      contentBodyDir: bodyDir,
      sessionWorkspaceDir: sessDir,
    });
    assert.equal(mapRes.valid, true, JSON.stringify(mapRes.issues));
    assert.equal(
      mapRes.sha256ByKey.itemized_pricing_input_schema,
      calcRes.input_sha256,
      '阶段 Schema 校验读取的入参哈希必须与实际计价入参哈希完全一致',
    );

    // 附表 column_sum：未传 precision 时整数台数列保持整数，0.2 kW 小数功率列自动保留小数不归零
    const singleRowEquip = executeAppendixTableCalculation({
      table_id: 'main_equipment',
      section_id: 'sec-eq-1',
      title: '拟投入本标段的主要施工设备表',
      kind: 'column_sum',
      sum_columns: ['数量', '总功率kW'],
      rows: [{ 设备名称: '光纤熔接机', 型号规格: 'FSM-80S', 数量: 2, 总功率kW: 0.2 }],
    }, { contentBodyDir: bodyDir, sessionWorkspaceDir: sessDir });
    assert.equal(singleRowEquip.table.computed_rows[0].数量, '2');
    assert.equal(singleRowEquip.table.computed_rows[0].总功率kW, '0.2');
    assert.equal(singleRowEquip.table.totals_row.数量, '2');
    assert.equal(singleRowEquip.table.totals_row.总功率kW, '0.2');
    assert.equal(singleRowEquip.table.precision, 1);

    const multiRowEquip = executeAppendixTableCalculation({
      table_id: 'main_equipment_2',
      section_id: 'sec-eq-2',
      title: '检测仪器表',
      kind: 'column_sum',
      sum_columns: ['数量', '总功率kW'],
      rows: [
        { 设备名称: '光纤熔接机', 数量: 2, 总功率kW: 0.2 },
        { 设备名称: '电锤', 数量: 3, 总功率kW: 0.85 },
      ],
    }, { contentBodyDir: bodyDir, sessionWorkspaceDir: sessDir });
    assert.equal(multiRowEquip.table.computed_rows[0].数量, '2');
    assert.equal(multiRowEquip.table.computed_rows[0].总功率kW, '0.20');
    assert.equal(multiRowEquip.table.totals_row.数量, '5');
    assert.equal(multiRowEquip.table.totals_row.总功率kW, '1.05');
    assert.equal(multiRowEquip.table.precision, 2);
  } finally {
    fs.rmSync(dualRoot, { recursive: true, force: true });
  }

  const cfgPrompt = orchestrator.getGuideExecutionRules({
    ruleId: 'product-config-list',
    projectContext: tplCtx,
  }).stages[0].prompt;
  assert.ok(cfgPrompt.includes('b12.r2.c1.p1') && !cfgPrompt.includes('t12/r2/c1/p1'));

  const policyPrompt = orchestrator.getGuideExecutionRules({
    ruleId: 'policy-declaration',
    projectContext: tplCtx,
  }).stages[0].prompt;
  assert.ok(policyPrompt.includes('"table_id":"e1"') && !policyPrompt.includes('"table_id":"r1"'));

  // 8) 核验产品配置保留范围符号、进度附表总工期精确闭合、报价限价 0 拒绝及 omit 模式 HTML 统一输出【待填写：…】
  assert.ok(cfgPrompt.includes('功耗≤15W') && !cfgPrompt.includes('最大功耗 15W'));

  const schedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-sched-close-'));
  try {
    assert.throws(() => executeAppendixTableCalculation({
      table_id: 'schedule_plan',
      kind: 'schedule_milestones',
      expected_total_days: 180,
      rows: [{ name: '现场踏勘与深化设计', start_day: 1, end_day: 15 }],
    }, { contentBodyDir: schedRoot, sessionWorkspaceDir: schedRoot }), /与项目总工期 180 日历天不闭合（不足 165 日历天）/);

    const closedSched = executeAppendixTableCalculation({
      table_id: 'schedule_plan',
      kind: 'schedule_milestones',
      expected_total_days: 180,
      rows: [
        { name: '现场踏勘与深化设计', start_day: 1, end_day: 15 },
        { name: '主体施工与联调验收', start_day: 16, end_day: 180 },
      ],
    }, { contentBodyDir: schedRoot, sessionWorkspaceDir: schedRoot });
    assert.equal(closedSched.table.summary.total_duration_days, 180);
  } finally {
    fs.rmSync(schedRoot, { recursive: true, force: true });
  }

  assert.equal(validateBoqInput({
    project_name: '测试工程',
    max_bid_limit_yuan: 0,
    sub_items: [{ code: '030401001001', name: '配电箱', unit: '台', quantity: 2, unit_price_yuan: 1500 }],
  }), false, 'priced-boq-input.json 必须拒绝 max_bid_limit_yuan=0');
  assert.equal(validateBoqInput({
    project_name: '测试工程',
    max_bid_limit_yuan: null,
    sub_items: [{ code: '030401001001', name: '配电箱', unit: '台', quantity: 2, unit_price_yuan: 1500 }],
  }), true);

  const itemizedFabVal = orchestrator.getGuideValidationRules({
    ruleId: 'itemized-pricing',
    stage: 'generate',
    hardRuleKeys: ['itemized_pricing_input_schema'],
    agentReviewKeys: [],
    projectContext: makeProjectContext({ globalFactsMode: 'fabricate' }),
  });
  const validateItemizedInput = strictAjv.compile(itemizedFabVal.hardRules.jsonSchemas.itemized_pricing_input_schema.schema);
  assert.equal(validateItemizedInput({
    project_name: '测试采购',
    max_bid_limit_yuan: 0,
    items: [{ name: '主机', unit: '台', quantity: 1, unit_price_yuan: 1000 }],
  }), false, 'itemized-pricing-input.json 必须拒绝 max_bid_limit_yuan=0');
  assert.equal(validateItemizedInput({
    project_name: '测试采购',
    max_bid_limit_yuan: null,
    items: [{ name: '赠品线缆', unit: '批', quantity: 1, unit_price_yuan: 0 }],
  }), true, 'itemized-pricing-input.json 允许 max_bid_limit_yuan=null 且保留免费配套项 unit_price_yuan=0');

  for (const htmlRuleId of [
    'bid-letter',
    'bid-opening-summary',
    'itemized-pricing',
    'priced-boq',
    'product-config-list',
    'energy-eco-list',
  ]) {
    const omitHtmlPrompt = orchestrator.getGuideExecutionRules({
      ruleId: htmlRuleId,
      projectContext: makeProjectContext({
        globalFactsMode: 'omit',
        hasUploadedPricedBoq: false,
        targetNodes: [{
          id: `n_${htmlRuleId}_omit`,
          number: '3',
          title: '测试章节',
          description: '说明',
          chapterPath: '第三章 测试章节',
          file: `正文/n_${htmlRuleId}_omit.html`,
          hasRestoredDraft: false,
          hasTemplateForm: false,
        }],
      }),
    }).stages[0].prompt;
    assert.ok(omitHtmlPrompt.includes('【待填写：'), `${htmlRuleId} 在 omit 模式的 HTML 分支必须统一输出【待填写：…】`);
  }

  // 9) 核验 rule-page 边界隔离、清单表行列颠倒结构诊断与自检工具正式文件锁定/长预览裁剪
  const { createMaterialCatalog } = require('../electron/services/materialCatalog.cjs');
  const {
    FILL_OUTPUT_FILE,
    FILLED_PREVIEW_OUTPUT_FILE,
    validateUnifiedBusinessFillContract,
    createAgentTool: createBusinessValidatorAgentTool,
  } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');
  const { splitAndSaveUnifiedChapterArtifacts } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');

  const tplCheckRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yb-tpl-isolation-'));
  try {
    const chTplId = '11111111-1111-4111-8111-111111111111';
    const chRuleId = '22222222-2222-4222-8222-222222222222';
    const mockOutline = [
      { id: chTplId, title: '主要相关项目业绩一览表', content_mode: 'template-fill', children: [] },
      { id: chRuleId, title: '商务要求点对点应答表', content_mode: 'rule-page', rule_basis: 'business', children: [] },
    ];
    const mockScan = {
      chapters: [
        { id: chTplId, title: '主要相关项目业绩一览表', auto_fill: true, rule_page: false, has_body_content: true, has_table: true, candidate_count: 4, start_block: 0, end_block: 2 },
        { id: chRuleId, title: '商务要求点对点应答表', auto_fill: true, rule_page: true, has_body_content: true, has_table: true, candidate_count: 2, start_block: 2, end_block: 4 },
      ],
      contexts: [],
      candidates: [
        { candidate_id: 'c_1', chapter_id: chTplId, table_id: 't498', row_number: 2, column_number: 1, kind: 'empty-cell', suggested_name: '序号' },
        { candidate_id: 'c_2', chapter_id: chTplId, table_id: 't498', row_number: 2, column_number: 2, kind: 'empty-cell', suggested_name: '用户单位' },
        { candidate_id: 'c_3', chapter_id: chTplId, table_id: 't498', row_number: 3, column_number: 1, kind: 'empty-cell', suggested_name: '序号' },
        { candidate_id: 'c_4', chapter_id: chTplId, table_id: 't498', row_number: 3, column_number: 2, kind: 'empty-cell', suggested_name: '用户单位' },
        { candidate_id: 'c_r1', chapter_id: chRuleId, table_id: 't456', row_number: 2, column_number: 3, kind: 'empty-cell', suggested_name: '应答' },
        { candidate_id: 'c_r2', chapter_id: chRuleId, table_id: 't456', row_number: 3, column_number: 3, kind: 'empty-cell', suggested_name: '应答' },
      ],
    };
    const mockTemplateText = [
      `===== 章节：主要相关项目业绩一览表（chapter_id=${chTplId}） =====`,
      'b1.r2.c1.p1  〔c_1〕',
      `===== 章节：商务要求点对点应答表（chapter_id=${chRuleId}） =====`,
      'b3.r2.c3.p1  〔c_r1〕',
    ].join('\n');

    const writtenChapterArtifacts = new Map();
    const mockStore = {
      hasBidTemplate: () => true,
      readBidTemplateScan: () => mockScan,
      readBidTemplateChapterMetadata: () => mockScan,
      readBidTemplateText: () => mockTemplateText,
      getBidTemplateScanPath: () => path.join(tplCheckRoot, 'scan.json'),
      getBidTemplateFieldsPath: () => path.join(tplCheckRoot, 'fields.json'),
      getBidTemplateBaseRelativePath: () => 'bid-template-base.docx',
      getBidTemplateBlankRelativePath: () => 'bid-template-blank.docx',
      getBidTemplateGeneratedBaseRelativePath: () => 'bid-template-gen.docx',
      getBidTemplateRelativePath: () => 'technical-plan/bid-template.docx',
      getBidTemplateSourceRelativePath: () => 'technical-plan/bid-template-source.docx',
      getBidTemplatePath: () => path.join(tplCheckRoot, 'technical-plan/bid-template.docx'),
      resolveWorkspaceFilePath: rel => path.join(tplCheckRoot, rel),
      loadTechnicalPlan: () => ({ outlineData: { outline: mockOutline } }),
      getContentBodyDir: () => tplCheckRoot,
      removeBusinessChapterArtifacts: () => {},
      writeBusinessChapterArtifact: (key, data) => { writtenChapterArtifacts.set(key, data); },
    };

    // 9a) 即使显式传入含 rule-page 章节的 targetNodeIds，bid_template.fields 与非规则产物落盘也严格剔除规则章节
    const cat = createMaterialCatalog({ workspaceStore: mockStore, credentialLibraryService: { load: () => ({ images: [] }) } });
    const mountedFiles = await cat.collectWorkspaceFiles(['bid_template.fields'], { targetNodeIds: [chTplId, chRuleId] });
    const candsJson = JSON.parse(mountedFiles.find(f => f.path.endsWith('本章模版候选与章节信息.json')).content);
    assert.deepEqual(candsJson.chapters.map(c => c.chapter_id), [chTplId]);
    assert.ok(candsJson.candidates.every(c => c.chapter_id === chTplId));

    splitAndSaveUnifiedChapterArtifacts({
      workspaceStore: mockStore,
      outline: mockOutline,
      ruleId: 'template-fill',
      isRulePage: false,
      scopedChapterIds: [chTplId, chRuleId],
      template: { fields: [], ignored_candidate_ids: ['c_1', 'c_2', 'c_3', 'c_4'] },
      fill: { values: [], rows: [], unresolved: [] },
    });
    assert.equal(writtenChapterArtifacts.has(chTplId), true);
    assert.equal(writtenChapterArtifacts.has(chRuleId), false, '非规则任务落盘严禁写出 rule-page 章节文件');

    // 9b) 模拟把 t498 按“行”错绑为单行字段并在 fill.rows 引用 t498 -> 精确触发行列颠倒结构诊断
    let capturedScopeChapterIds = null;
    const mockOpenXmlHelper = {
      async runJob({ request }) {
        capturedScopeChapterIds = request.scope_chapter_ids;
        const jobDir = fs.mkdtempSync(path.join(tplCheckRoot, 'job-'));
        const outFieldsAbs = mockStore.resolveWorkspaceFilePath(request.fields_output);
        fs.mkdirSync(path.dirname(outFieldsAbs), { recursive: true });
        fs.writeFileSync(outFieldsAbs, JSON.stringify({
          chapters: [{ id: chTplId, title: '主要相关项目业绩一览表', start_block: 0, end_block: 2 }],
          fields: [
            { id: 'f1', name: '业绩一览表序号', subject: '业绩', kind: 'text', fill_by: 'ai', table_id: 't498', row: 2 },
            { id: 'f2', name: '业绩一览表序号', subject: '业绩', kind: 'text', fill_by: 'ai', table_id: 't498', row: 2 },
            { id: 'f3', name: '业绩一览表用户单位', subject: '业绩', kind: 'text', fill_by: 'ai', table_id: 't498', row: 3 },
            { id: 'f4', name: '业绩一览表用户单位', subject: '业绩', kind: 'text', fill_by: 'ai', table_id: 't498', row: 3 },
          ],
        }), 'utf8');
        fs.writeFileSync(path.join(jobDir, 'template-preview.txt'), '预览占位', 'utf8');
        return { jobDir, output: request.output };
      },
    };

    const transposedPayload = JSON.stringify({
      template: {
        fields: [
          { name: '业绩一览表序号', subject: '业绩', fill_by: 'ai', candidate_ids: ['c_1', 'c_2'] },
          { name: '业绩一览表用户单位', subject: '业绩', fill_by: 'ai', candidate_ids: ['c_3', 'c_4'] },
        ],
        ignored_candidate_ids: [],
      },
      fill: {
        values: [],
        rows: [
          { table_id: 't498', row: 2, values: [{ name: '业绩一览表序号', value: '1' }] },
        ],
        unresolved: [],
      },
    });
    const diagReport = await validateUnifiedBusinessFillContract({
      rawContent: transposedPayload,
      sessionWorkspaceDir: tplCheckRoot,
      workspaceStore: mockStore,
      openXmlHelperService: mockOpenXmlHelper,
      catalog: {
        read(key) {
          if (key === 'outline.tree') return { outline: mockOutline, leaves: mockOutline.map(item => ({ item })) };
          if (key === 'credentials.library') return { imageIds: new Set() };
          if (key === 'runtime.facts') return {};
          throw new Error(`unexpected key: ${key}`);
        },
      },
      targetNodeIds: [chTplId, chRuleId],
      ruleId: 'template-fill',
      mode: 'normal',
    });
    assert.deepEqual(capturedScopeChapterIds, [chTplId], '沙盒校验范围必须自动剔除 rule-page 章节');
    assert.ok(
      diagReport.issues.some(i => i.message.includes('表格 t498 结构诊断') && i.message.includes('table_id + column_number')),
      '按行错绑字段时必须输出精确的表格结构诊断提示',
    );
    assert.ok(
      diagReport.issues.some(i => i.message.includes('当前 template.fields 已识别出的多行清单表/重复条目组：无')),
      '缺失目标表时必须同步列出当前实际已识别的清单表摘要',
    );

    // 9c) 核验自检工具拒绝临时探测文件，且超 4000 字符预览只写盘不内联
    let validateCallCount = 0;
    let nextPreviewLen = 1200;
    const fakeType = {
      Object: (props, opts) => ({ type: 'object', properties: props, ...opts }),
      Optional: inner => inner,
      String: opts => ({ type: 'string', ...opts }),
    };
    fs.writeFileSync(path.join(tplCheckRoot, '探测.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(tplCheckRoot, FILL_OUTPUT_FILE), '{}', 'utf8');
    const validatorTool = createBusinessValidatorAgentTool({
      Type: fakeType,
      sessionWorkspaceDir: tplCheckRoot,
      getBusinessValidationHandler: () => ({
        outputFile: FILL_OUTPUT_FILE,
        async validate(_raw, wsDir) {
          validateCallCount += 1;
          const preview = '预'.repeat(nextPreviewLen);
          fs.writeFileSync(path.join(wsDir, FILLED_PREVIEW_OUTPUT_FILE), preview, 'utf8');
          return {
            value: { stats: { field_count: 2, filled_count: 2 } },
            issues: [],
            filledPreviewText: preview,
          };
        },
      }),
    });

    const scratchRes = await validatorTool.execute('call_1', { file_path: '探测.json' });
    const scratchBody = JSON.parse(scratchRes.content[0].text);
    assert.equal(scratchBody.valid, false);
    assert.equal(validateCallCount, 0, '传入非正式探测文件时严禁启动 C# 沙盒');
    assert.ok(scratchBody.issues[0].message.includes('禁止传入临时探测文件'));

    const shortRes = await validatorTool.execute('call_2', { file_path: FILL_OUTPUT_FILE });
    const shortBody = JSON.parse(shortRes.content[0].text);
    assert.equal(shortBody.valid, true);
    assert.equal(shortBody.filled_preview_chars, 1200);
    assert.equal(shortBody.filled_preview_text.length, 1200, '短预览（<=4000 字符）保留内联以便零额外轮次核对');

    nextPreviewLen = 5000;
    const longRes = await validatorTool.execute('call_3', {});
    const longBody = JSON.parse(longRes.content[0].text);
    assert.equal(longBody.valid, true);
    assert.equal(longBody.filled_preview_path, FILLED_PREVIEW_OUTPUT_FILE);
    assert.equal(longBody.filled_preview_chars, 5000);
    assert.equal(Object.hasOwn(longBody, 'filled_preview_text'), false, '超 4000 字符长预览严禁内联塞入工具返回');

    // 9d) 核验 200+ 条报错双端折叠（保留真实总计数、末尾规格提示及修复进展判定）
    const { createSubmissionPolicy, buildSubmissionRepairPrompt } = require('../electron/services/pi/piSubmissionPolicy.cjs');
    const { prepareBusinessValidationHandler } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');
    const contentRules = require('../electron/services/contentRules/index.cjs');

    const bulkIssues = [
      ...Array.from({ length: 229 }, (_, idx) => ({ severity: 'blocking', message: `表格 T2 第 ${idx + 1} 行“投标应答”没有取值` })),
      { severity: 'blocking', message: '当前 template 识别出的规则表规格如下：T2（商务要求点对点应答表，kind=list）' },
    ];
    const foldingTool = createBusinessValidatorAgentTool({
      Type: fakeType,
      sessionWorkspaceDir: tplCheckRoot,
      getBusinessValidationHandler: () => ({
        outputFile: FILL_OUTPUT_FILE,
        async validate() {
          return { value: null, issues: bulkIssues, filledPreviewText: '' };
        },
      }),
    });
    const foldRes = await foldingTool.execute('call_fold', {});
    const foldBody = JSON.parse(foldRes.content[0].text);
    assert.equal(foldBody.blocking_count, 230, 'blocking_count 必须保持真实总条数');
    assert.equal(foldBody.issues.length, 21, '返回给模型的 issues 数组应折叠为 18 头 + 1 汇总 + 2 尾');
    assert.ok(foldBody.issues[18].message.includes('其余 210 项同类问题已折叠'));
    assert.ok(foldBody.issues[20].message.includes('当前 template 识别出的规则表规格如下'), '末尾规格诊断提示严禁被折叠截掉');

    const policy = createSubmissionPolicy();
    const d1 = policy.inspect({ value: null, issues: bulkIssues });
    assert.equal(d1.action, 'repair');
    assert.equal(d1.mode, 'normal');
    const repairText1 = buildSubmissionRepairPrompt({ value: null, issues: bulkIssues }, d1, '');
    assert.ok(repairText1.includes('中间其余 210 项同类问题已折叠'));
    assert.ok(repairText1.includes('230. 当前 template 识别出的规则表规格如下'));
    const reducedIssues = bulkIssues.slice(180); // 剩余 50 条（仍 > 20，但较 230 有实质进展）
    const d2 = policy.inspect({ value: null, issues: reducedIssues });
    assert.equal(d2.mode, 'normal', '即使两轮均超过 20 条折叠阈值，真实阻塞数从 230 降至 50 仍须判定为有进展');

    // 9e) 核验 prepareBusinessValidationHandler 单阶段 SHA-256 沙盒缓存复用（同内容 3 次校验仅跑 1 次沙盒，改动内容立即重跑）
    let sandboxRunCount = 0;
    const cachedHandler = await prepareBusinessValidationHandler({
      kind: 'business-fill',
      workspaceStore: mockStore,
      openXmlHelperService: {
        async runJob({ request }) {
          sandboxRunCount += 1;
          const jobDir = fs.mkdtempSync(path.join(tplCheckRoot, 'cache-job-'));
          const outFieldsAbs = mockStore.resolveWorkspaceFilePath(request.fields_output);
          fs.mkdirSync(path.dirname(outFieldsAbs), { recursive: true });
          fs.writeFileSync(outFieldsAbs, JSON.stringify({
            chapters: [{ id: chTplId, title: '主要相关项目业绩一览表', start_block: 0, end_block: 2 }],
            fields: [],
          }), 'utf8');
          fs.writeFileSync(path.join(jobDir, 'template-preview.txt'), '缓存预览正文', 'utf8');
          return { jobDir, output: request.output };
        },
      },
      catalog: {
        read(key) {
          if (key === 'outline.tree') return { outline: mockOutline, leaves: mockOutline.map(item => ({ item })) };
          if (key === 'credentials.library') return { imageIds: new Set() };
          if (key === 'runtime.facts') return {};
          throw new Error(`unexpected key: ${key}`);
        },
      },
      targetNodeIds: [chTplId],
      ruleId: 'template-fill',
      mode: 'normal',
    });
    const validEmptyFill = JSON.stringify({
      template: { fields: [], ignored_candidate_ids: ['c_1', 'c_2', 'c_3', 'c_4'] },
      fill: { values: [], rows: [], unresolved: [] },
    });
    const r1 = await cachedHandler.validate(validEmptyFill, tplCheckRoot);
    assert.equal(Boolean(r1.value), true);
    assert.equal(sandboxRunCount, 1);
    fs.rmSync(path.join(tplCheckRoot, FILLED_PREVIEW_OUTPUT_FILE), { force: true });
    const r2 = await cachedHandler.validate(validEmptyFill, tplCheckRoot);
    const r3 = await cachedHandler.validate(validEmptyFill, tplCheckRoot);
    assert.equal(sandboxRunCount, 1, '未改动 JSON 内容在阶段验收与自检验收时必须命中缓存，不重复启动 C# 沙盒');
    assert.equal(r2, r1);
    assert.equal(r3, r1);
    assert.equal(fs.existsSync(path.join(tplCheckRoot, FILLED_PREVIEW_OUTPUT_FILE)), true, '命中缓存时若预览文件缺失须自动补写');
    await cachedHandler.validate(`${validEmptyFill}\n`, tplCheckRoot);
    assert.equal(sandboxRunCount, 2, 'JSON 内容变化后必须重新执行底层沙盒校验');

    // 9f) 核验方案 A 的 agentReviewKeys 裁剪矩阵（4 类确定性计算/清单为空，4 类高语义风险保留）
    for (const closedRuleId of ['itemized-pricing', 'bid-opening-summary', 'product-config-list', 'energy-eco-list']) {
      for (const hasTpl of [true, false]) {
        for (const factsMode of ['fabricate', 'placeholder']) {
          const exec = orchestrator.getGuideExecutionRules({
            ruleId: closedRuleId,
            projectContext: makeProjectContext({
              globalFactsMode: factsMode,
              targetNodes: [{
                id: `n_${closedRuleId}`,
                number: '4',
                title: '测试节',
                description: '说明',
                chapterPath: '第四章 测试节',
                file: `正文/n_${closedRuleId}.html`,
                hasRestoredDraft: false,
                hasTemplateForm: hasTpl,
              }],
            }),
          });
          assert.deepEqual(exec.stages[0].validationConfig.agentReviewKeys, [], `${closedRuleId} 应关闭二阶段软自检`);
        }
      }
    }
    for (const keptGuideId of ['bid-letter', 'policy-declaration']) {
      const exec = orchestrator.getGuideExecutionRules({
        ruleId: keptGuideId,
        projectContext: makeProjectContext({
          targetNodes: [{
            id: `n_${keptGuideId}`,
            number: '2',
            title: '测试节',
            description: '说明',
            chapterPath: '第二章 测试节',
            file: `正文/n_${keptGuideId}.html`,
            hasRestoredDraft: false,
            hasTemplateForm: true,
          }],
        }),
      });
      assert.equal(exec.stages[0].validationConfig.agentReviewKeys.length, 1, `${keptGuideId} 应保留二阶段软自检`);
    }
    assert.equal(contentRules.getBuiltinExecutionRules({ ruleId: 'template-fill', projectContext: {} }).stages[0].validationConfig.agentReviewKeys.length, 1);
    const rulePageExec = contentRules.getBuiltinExecutionRules({ ruleId: 'rule-page', projectContext: {} });
    assert.equal(rulePageExec.stages[0].validationConfig.agentReviewKeys.length, 1);
    assert.ok(rulePageExec.stages[0].prompt.includes('"tables": []'), '规则页码提示词须包含空 tables 先探规格指引');

    // 9g) 方案 A：材料按 targetNodeIds 精准裁剪（tender.originals + runtime.restored_drafts）、报价表精简材料、计价直返行明细与 HTML 表格核验摘要
    const origMarkdown = '# 原方案正文';
    const origHash = require('node:crypto').createHash('sha256').update(origMarkdown, 'utf8').digest('hex');
    const restoredDir = path.join(tplCheckRoot, '已还原底稿');
    fs.mkdirSync(restoredDir, { recursive: true });
    fs.writeFileSync(path.join(restoredDir, 'index.json'), JSON.stringify({
      source_hash: origHash,
      drafts: {
        n_tech_1: { content: '第一章 技术底稿', words: 7 },
        n_itemized: { content: '分项报价底稿', words: 6 },
      },
    }), 'utf8');

    const scopedMockStore = {
      ...mockStore,
      listTenderSourceDocxRelativePaths: () => ['tender-originals/a.docx'],
      readAppendixSpecs: () => ({
        n_itemized: { node_id: 'n_itemized', original_title: '附件4', raw_text: '开标分项一览表', tables: [] },
        n_summary: { node_id: 'n_summary', original_title: '附件3', raw_text: '开标一览表', tables: [] },
        n_other: { node_id: 'n_other', original_title: '附件9', raw_text: '其他附表', tables: [] },
      }),
      loadTechnicalPlan: () => ({
        outlineData: {
          outline: [
            { id: 'n_tech_1', title: '技术方案', content_mode: 'ai-generate', children: [] },
            { id: 'n_itemized', title: '开标分项一览表', content_mode: 'itemized-pricing', children: [] },
            { id: 'n_summary', title: '开标一览表', content_mode: 'bid-opening-summary', children: [] },
          ],
        },
        originalPlanFile: { markdownPath: 'technical-plan/original-plan.md' },
      }),
      readOriginalPlanMarkdown: () => origMarkdown,
    };
    const scopedCat = createMaterialCatalog({
      workspaceStore: scopedMockStore,
      credentialLibraryService: { load: () => ({ images: [] }) },
    });

    // 目标节点为 n_summary（无还原底稿）：tender.originals 仅含 n_summary，runtime.restored_drafts 返回空（不挂 已还原底稿/）
    const summaryScopedFiles = await scopedCat.collectWorkspaceFiles(
      ['tender.originals', 'runtime.restored_drafts'],
      { targetNodeIds: ['n_summary'] },
    );
    const summarySpecsParsed = JSON.parse(summaryScopedFiles.find(f => f.path === '材料/招标附表原表二维结构.json').content);
    assert.deepEqual(Object.keys(summarySpecsParsed), ['n_summary'], 'tender.originals 须按 targetNodeIds 精准裁剪');
    assert.equal(
      summaryScopedFiles.some(f => f.path.startsWith('已还原底稿/')),
      false,
      '目标小节无还原底稿时严禁挂载其他小节的 已还原底稿/',
    );

    // 目标节点为 n_itemized（有还原底稿）：仅挂载 n_itemized 自身的还原底稿，不夹带 n_tech_1
    const itemizedScopedFiles = await scopedCat.collectWorkspaceFiles(
      ['tender.originals', 'runtime.restored_drafts'],
      { targetNodeIds: ['n_itemized'] },
    );
    assert.deepEqual(
      Object.keys(JSON.parse(itemizedScopedFiles.find(f => f.path === '材料/招标附表原表二维结构.json').content)),
      ['n_itemized'],
    );
    const restoredPaths = itemizedScopedFiles.filter(f => f.path.startsWith('已还原底稿/')).map(f => f.path).sort();
    assert.deepEqual(restoredPaths, ['已还原底稿/index.json', '已还原底稿/n_itemized.md']);

    // 未传 targetNodeIds 时保持输出全量
    const unscopedFiles = await scopedCat.collectWorkspaceFiles(['tender.originals']);
    assert.deepEqual(
      Object.keys(JSON.parse(unscopedFiles[0].content)).sort(),
      ['n_itemized', 'n_other', 'n_summary'],
    );

    // 验证两张报价表精简材料与按需挂载 runtime.restored_drafts
    for (const pricingRuleId of ['itemized-pricing', 'bid-opening-summary']) {
      const noRestoredExec = orchestrator.getGuideExecutionRules({
        ruleId: pricingRuleId,
        projectContext: makeProjectContext({
          targetNodes: [{
            id: 'n_p1',
            number: '5',
            title: '报价表',
            description: '报价',
            chapterPath: '报价表',
            file: '正文/n_p1.html',
            hasRestoredDraft: false,
            hasTemplateForm: false,
          }],
        }),
      });
      for (const removedMat of ['project.settings', 'tender.analysis', 'outline.tree', 'runtime.restored_drafts']) {
        assert.equal(noRestoredExec.requiredMaterials.includes(removedMat), false, `${pricingRuleId} 无底稿时不应挂载 ${removedMat}`);
      }
      const withRestoredExec = orchestrator.getGuideExecutionRules({
        ruleId: pricingRuleId,
        projectContext: makeProjectContext({
          targetNodes: [{
            id: 'n_p2',
            number: '5',
            title: '报价表',
            description: '报价',
            chapterPath: '报价表',
            file: '正文/n_p2.html',
            hasRestoredDraft: true,
            hasTemplateForm: false,
          }],
        }),
      });
      assert.equal(withRestoredExec.requiredMaterials.includes('runtime.restored_drafts'), true, `${pricingRuleId} 有底稿时须挂载 runtime.restored_drafts`);
    }

    // 验证 calculate_price_schedule 常规规模（<=80 项）内联返回 items，超过 80 项折叠为 items_omitted_note
    const smallPricingDir = fs.mkdtempSync(path.join(tplCheckRoot, 'pricing-inline-'));
    fs.mkdirSync(path.join(smallPricingDir, '专项数据'), { recursive: true });
    fs.writeFileSync(path.join(smallPricingDir, '专项数据', 'itemized-pricing-input.json'), JSON.stringify({
      project_name: '内联明细测试',
      items: [
        { seq: '1', name: '主机', unit: '台', quantity: 2, unit_price_yuan: 1500 },
        { seq: '2', name: '模块', unit: '块', quantity: 5, unit_price_yuan: 200 },
      ],
    }), 'utf8');
    const inlineCalcRes = executeBoqPriceCalculation(
      { mode: 'calculate_price_schedule' },
      { contentBodyDir: smallPricingDir, sessionWorkspaceDir: smallPricingDir },
    );
    assert.equal(Array.isArray(inlineCalcRes.items), true, '<=80 项时应直接内联返回算好的 items 明细');
    assert.equal(inlineCalcRes.items.length, 2);
    assert.equal(inlineCalcRes.items[0].line_total, '3000.00');

    fs.writeFileSync(path.join(smallPricingDir, '专项数据', 'large-input.json'), JSON.stringify({
      project_name: '超大清单折叠测试',
      items: Array.from({ length: 81 }, (_, idx) => ({
        seq: String(idx + 1),
        name: `品目${idx + 1}`,
        unit: '项',
        quantity: 1,
        unit_price_yuan: 100,
      })),
    }), 'utf8');
    const largeCalcRes = executeBoqPriceCalculation(
      { mode: 'calculate_price_schedule', input_file: '专项数据/large-input.json' },
      { contentBodyDir: smallPricingDir, sessionWorkspaceDir: smallPricingDir },
    );
    assert.equal(largeCalcRes.items, undefined, '>80 项时不应内联塞入超大 items 数组');
    assert.ok(String(largeCalcRes.items_omitted_note || '').includes('80'));

    // 验证 restricted-html-builder 返回 structure_valid 与 tables_summary
    const htmlBuildRes = executeRestrictedHtmlBuild({
      section_id: 'n_tbl_summary',
      mode: 'write_full',
      blocks: [
        { type: 'paragraph', text: '项目名称：测试项目' },
        {
          type: 'table',
          preset: 'headerRow',
          header_rows: [['序号', '品目', '单价（元）', '合价（元）']],
          body_rows: [
            ['1', '主机', '1500.00', '3000.00'],
            [{ text: '合计：3000.00 元（大写：叁仟元整）', colspan: 4, bold: true }],
          ],
        },
      ],
    }, { contentBodyDir: smallPricingDir, sessionWorkspaceDir: smallPricingDir });
    assert.equal(htmlBuildRes.structure_valid, true);
    assert.ok(htmlBuildRes.char_count > 50);
    assert.equal(Array.isArray(htmlBuildRes.tables_summary), true);
    assert.equal(htmlBuildRes.tables_summary[0].header_rows, 1);
    assert.equal(htmlBuildRes.tables_summary[0].body_rows, 2);
    assert.equal(htmlBuildRes.tables_summary[0].columns, 4);

    // 验证 restricted-html-builder 顶层 paragraph 含 \n 或 <br>（含跨行 strong）时自动拆分为独立 <p> 块，表格单元格内换行保留 <br />
    const multiLineBuildRes = executeRestrictedHtmlBuild({
      section_id: 'n_multiline_summary',
      mode: 'write_full',
      blocks: [
        {
          type: 'paragraph',
          id: 's_3_p001',
          inline_html: '项目名称：天津港运维项目<br>项目编号：ZXGP-2024-F-107<br><strong>包号：/<br>单位：元</strong>',
        },
        {
          type: 'table',
          id: 's_3_tbl001',
          preset: 'headerRow',
          header_rows: [['序号', '备注']],
          body_rows: [['1', '服务期一年\n含值守服务']],
        },
      ],
    }, { contentBodyDir: smallPricingDir, sessionWorkspaceDir: smallPricingDir });
    assert.equal(multiLineBuildRes.structure_valid, true);
    assert.equal(multiLineBuildRes.block_count, 5, '4 行段落 + 1 张表应拆出 5 个顶层块');
    assert.equal(multiLineBuildRes.block_ids[0], 's_3_p001');
    const multiLineHtml = fs.readFileSync(path.join(smallPricingDir, '正文/n_multiline_summary.html'), 'utf8');
    assert.doesNotMatch(multiLineHtml.split('<table')[0], /<br\b/i, '顶层 <p> 内不得残留 <br>');
    assert.match(multiLineHtml, /<p id="s_3_p001">项目名称：天津港运维项目<\/p>/);
    assert.match(multiLineHtml, /<strong>包号：\/<\/strong><\/p>/);
    assert.match(multiLineHtml, /<strong>单位：元<\/strong><\/p>/);
    assert.match(multiLineHtml.slice(multiLineHtml.indexOf('<table')), /服务期一年<br \/>含值守服务/, '单元格内换行仍保留 <br />');

    const replacedMultiRes = executeRestrictedHtmlBuild({
      section_id: 'n_multiline_summary',
      mode: 'replace_blocks',
      blocks: [
        { type: 'paragraph', target_id: 's_3_p001', text: '项目名称：替换后项目\n项目联系人：王工' },
      ],
    }, { contentBodyDir: smallPricingDir, sessionWorkspaceDir: smallPricingDir });
    assert.equal(replacedMultiRes.structure_valid, true);
    assert.equal(replacedMultiRes.block_count, 2, 'replace_blocks 多行段落也应拆分为 2 个独立 <p> 块');

    // 9h) 核验规则页码第 1 步空 tables: [] 探针直返 rule_spec（大表自动折叠 + 阶段验收仍严格拦截）与通用正文知识库动态裁剪/移除死产物清单
    const { RULE_PAGE_OUTPUT_FILE } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');
    const buildRuleSandboxHelper = (extraRowCount = 1) => ({
      async runJob({ action, request }) {
        const jobDir = fs.mkdtempSync(path.join(tplCheckRoot, 'rule-probe-job-'));
        if (action === 'apply-template-fields') {
          const outFieldsAbs = mockStore.resolveWorkspaceFilePath(request.fields_output);
          fs.mkdirSync(path.dirname(outFieldsAbs), { recursive: true });
          const ruleFields = Array.from({ length: extraRowCount }, (_, idx) => ({
            id: `rf_${idx + 1}`,
            name: '评分检索页码',
            subject: '评分检索表',
            kind: 'text',
            fill_by: 'rule',
            table_id: 't_rule_1',
            row: idx + 2,
          }));
          fs.writeFileSync(outFieldsAbs, JSON.stringify({
            chapters: [{ id: chRuleId, title: '评分因素及评标标准页码检索表', rule_page: true, start_block: 0, end_block: 2 }],
            fields: [
              { id: 'af_1', name: '项目名称', subject: '本项目', kind: 'text', fill_by: 'ai' },
              ...ruleFields,
            ],
          }), 'utf8');
          fs.writeFileSync(path.join(jobDir, 'template-preview.txt'), '规则预览占位', 'utf8');
          return { jobDir, output: request.output };
        }
        if (action === 'read-template-layout') {
          const dataRows = Array.from({ length: extraRowCount }, (_, idx) => ({
            cells: [
              { column: 0, blocks: [{ type: 'paragraph', segments: [{ text: String(idx + 1) }] }] },
              { column: 1, blocks: [{ type: 'paragraph', segments: [{ text: `评分细则描述条款第${idx + 1}项：需要核查对应的实施方案与证明材料详情说明文本` }] }] },
              { column: 2, blocks: [{ type: 'paragraph', segments: [{ field_id: `rf_${idx + 1}` }] }] },
            ],
          }));
          fs.writeFileSync(path.join(jobDir, 'template-layout.json'), JSON.stringify({
            blocks: [
              { index: 0, type: 'paragraph', segments: [{ text: '项目名称：' }, { field_id: 'af_1' }] },
              {
                index: 1,
                type: 'table',
                rows: [
                  {
                    cells: [
                      { column: 0, blocks: [{ type: 'paragraph', segments: [{ text: '序号' }] }] },
                      { column: 1, blocks: [{ type: 'paragraph', segments: [{ text: '评分标准' }] }] },
                      { column: 2, blocks: [{ type: 'paragraph', segments: [{ text: '所在页码' }] }] },
                    ],
                  },
                  ...dataRows,
                ],
              },
            ],
          }), 'utf8');
          return { jobDir };
        }
        throw new Error(`unexpected action: ${action}`);
      },
    });

    const ruleCatalogMock = {
      read(key) {
        if (key === 'outline.tree') return { outline: mockOutline, leaves: mockOutline.map(item => ({ item })) };
        if (key === 'tender.analysis') return { scoringReferences: { technical: '技术评分内容' } };
        if (key === 'credentials.library') return { imageIds: new Set() };
        if (key === 'runtime.facts') return {};
        throw new Error(`unexpected key: ${key}`);
      },
    };

    const ruleProbeDir = fs.mkdtempSync(path.join(tplCheckRoot, 'rule-probe-ws-'));
    const probePayloadJson = JSON.stringify({
      template: {
        fields: [
          { name: '项目名称', subject: '本项目', fill_by: 'ai', candidate_ids: ['c_1'] },
          { name: '评分检索页码', subject: '评分检索表', fill_by: 'rule', candidate_ids: ['c_2'] },
        ],
        ignored_candidate_ids: [],
      },
      tables: [],
      unresolved: [],
    });
    fs.writeFileSync(path.join(ruleProbeDir, RULE_PAGE_OUTPUT_FILE), probePayloadJson, 'utf8');

    const smallRuleHandler = await prepareBusinessValidationHandler({
      kind: 'rule-page',
      workspaceStore: mockStore,
      openXmlHelperService: buildRuleSandboxHelper(2),
      catalog: ruleCatalogMock,
      targetNodeIds: [chRuleId],
    });
    const smallProbeTool = createBusinessValidatorAgentTool({
      Type: fakeType,
      sessionWorkspaceDir: ruleProbeDir,
      getBusinessValidationHandler: () => smallRuleHandler,
    });
    const probeToolRes = await smallProbeTool.execute('call_rule_probe_1', {});
    const probeToolBody = JSON.parse(probeToolRes.content[0].text);
    assert.equal(probeToolBody.valid, false, '空 tables 探针严禁标记为最终 valid=true');
    assert.equal(probeToolBody.probe_passed, true, '第 1 步空 tables 探针沙盒通过后应返回 probe_passed=true');
    assert.equal(probeToolBody.rule_spec.inline_complete, true);
    assert.equal(probeToolBody.rule_spec.extra_ai_fields.length, 1);
    assert.equal(probeToolBody.rule_spec.extra_ai_fields[0].name, '项目名称');
    assert.equal(probeToolBody.rule_spec.tables.length, 1);
    assert.equal(probeToolBody.rule_spec.tables[0].id, 'T1');
    assert.equal(Object.hasOwn(probeToolBody.rule_spec.tables[0], 'chapter_text'), false, '内联 rule_spec 不应重复塞入已读过的章节模版全文');
    assert.deepEqual(probeToolBody.rule_spec.tables[0].template_rows[1].fill, ['所在页码']);

    // 阶段验收（validateOutput 共用 handler.validate）对同一份空 tables 探针仍必须严格拦截，绝不能放行半成品
    const stageGateReport = await smallRuleHandler.validate(probePayloadJson, ruleProbeDir);
    assert.equal(stageGateReport.value, null, '空 tables 探针在阶段提交验收中必须保持 value=null 拦截');
    assert.equal(stageGateReport.issues.some(i => i.severity === 'blocking' && i.message.includes('缺少表格 T1')), true);

    // 超长预印表（>12000 字符）自动折叠为 inline_complete=false + row_shapes + 首尾示例行
    const largeRuleHandler = await prepareBusinessValidationHandler({
      kind: 'rule-page',
      workspaceStore: mockStore,
      openXmlHelperService: buildRuleSandboxHelper(140),
      catalog: ruleCatalogMock,
      targetNodeIds: [chRuleId],
    });
    const largeProbeTool = createBusinessValidatorAgentTool({
      Type: fakeType,
      sessionWorkspaceDir: ruleProbeDir,
      getBusinessValidationHandler: () => largeRuleHandler,
    });
    const largeProbeRes = await largeProbeTool.execute('call_rule_probe_large', {});
    const largeProbeBody = JSON.parse(largeProbeRes.content[0].text);
    assert.equal(largeProbeBody.probe_passed, true);
    assert.equal(largeProbeBody.rule_spec.inline_complete, false, '超 12000 字符预印大表应自动启用紧凑摘要避免撑爆上下文');
    assert.equal(largeProbeBody.rule_spec.tables[0].row_count, 141);
    assert.equal(largeProbeBody.rule_spec.tables[0].sample_rows.length, 10);
    assert.equal(Array.isArray(largeProbeBody.rule_spec.tables[0].row_shapes), true);

    // 验证 buildProjectContext 的 hasSelectedKnowledge 与 ai-generate 提示词动态裁剪及移除 正文生成结果.json
    const ctxNoKb = scopedCat.buildProjectContext({ targetNodes: ['n_tech_1'] });
    assert.equal(ctxNoKb.hasSelectedKnowledge, false);
    const scopedCatWithKb = createMaterialCatalog({
      workspaceStore: {
        ...scopedMockStore,
        loadTechnicalPlan: () => ({
          ...scopedMockStore.loadTechnicalPlan(),
          referenceKnowledgeDocumentIds: ['kb-doc-1'],
        }),
      },
      credentialLibraryService: { load: () => ({ images: [] }) },
      knowledgeBaseService: { readReferences: () => [] },
    });
    assert.equal(scopedCatWithKb.buildProjectContext({ targetNodes: ['n_tech_1'] }).hasSelectedKnowledge, true);

    const aiExecNoKb = contentRules.getBuiltinExecutionRules({
      ruleId: 'ai-generate',
      projectContext: {
        ...ctxNoKb,
        hasSelectedKnowledge: false,
      },
    });
    assert.deepEqual(aiExecNoKb.prepareOutputFiles, ['任务/基础编排.json'], '应移除无人读取的死产物 正文生成结果.json');
    assert.deepEqual(aiExecNoKb.stages[1].validationConfig.hardRuleKeys, ['ai_generate_artifact_contract']);
    assert.equal(aiExecNoKb.stages[0].prompt.includes('- 知识库/索引.json'), false, '未选知识库时阶段 1 材料清单不应列出 知识库/索引.json');
    assert.equal(aiExecNoKb.stages[0].prompt.includes('本次未选择参考知识库'), true);
    assert.equal(aiExecNoKb.stages[1].prompt.includes('知识库/索引.json'), false, '未选知识库时阶段 2 提示词不应提及 知识库/索引.json');
    assert.equal(aiExecNoKb.stages[1].prompt.includes('正文生成结果.json'), false);
    assert.equal(aiExecNoKb.stages[1].prompt.includes('check-word-count'), true);

    const aiExecWithKb = contentRules.getBuiltinExecutionRules({
      ruleId: 'ai-generate',
      projectContext: {
        ...ctxNoKb,
        hasSelectedKnowledge: true,
      },
    });
    assert.equal(aiExecWithKb.stages[0].prompt.includes('- 知识库/索引.json：'), true, '已选知识库时阶段 1 必须列出 知识库/索引.json');
    assert.equal(aiExecWithKb.stages[1].prompt.includes('知识库/索引.json'), true, '已选知识库时阶段 2 必须提示按需查阅 知识库/索引.json');

    // 9i. 验证目录节点分类示例合法性、错别字检查单/多文件 bidDocumentId 校验及暗标格式提取未知/空值字段放行
    const {
      createClassificationPrompt,
      validateClassificationOutput,
    } = require('../electron/services/outlineNodeClassificationTask.cjs');
    for (const testOutlineMode of ['response-file', 'standalone-technical']) {
      const clsPrompt = createClassificationPrompt({
        structure: { units: new Map([['招标文件原文（带行号）.md', { kind: 'lines', min: 1, end: 500 }]]), multipleSources: false },
        outlineMode: testOutlineMode,
        sectionHint: '',
        existingSpecialCounts: { directoryGenerate: 0, pricedBoq: 0 },
      });
      const sampleLine = clsPrompt.split('\n').find(line => line.startsWith('{"items":['));
      assert.ok(sampleLine, `目录分类提示词（${testOutlineMode}）必须包含单行完整 JSON 示例`);
      const clsReport = validateClassificationOutput(sampleLine, {
        targetNodeMap: new Map([
          ['从待分类清单复制的节点ID', { node_id: '从待分类清单复制的节点ID', number: '4.1', title: '技术方案' }],
          ['另一待分类节点ID', { node_id: '另一待分类节点ID', number: '5.1', title: '索引或附表' }],
        ]),
        existingLeaves: [],
        outlineMode: testOutlineMode,
        structure: { units: new Map([['招标文件原文（带行号）.md', { kind: 'lines', min: 1, end: 500 }]]), multipleSources: false },
      });
      assert.equal(clsReport.issues.length, 0, `目录分类示例（${testOutlineMode}）自身必须 100% 通过校验：${JSON.stringify(clsReport.issues)}`);
      assert.ok(clsReport.value);
    }

    const {
      buildTypoCheckMessages,
      normalizeTypoCheckFindings,
      validateTypoFindingsPayload,
    } = require('../electron/services/rejectionCheckTask.cjs');
    const singleDoc = [{ id: 'doc-1', fileName: '单本投标文件.docx', content: '系统现场安装调式完成后提交验收报告。' }];
    const missingIdTypoPayload = {
      findings: [
        {
          wrongText: '安装调式',
          correctText: '安装调试',
          originalExcerpt: '系统现场安装调式完成后提交验收报告',
          reason: '“调式”应为“调试”',
        },
      ],
    };
    validateTypoFindingsPayload(missingIdTypoPayload, singleDoc);
    const normalizedSingleTypos = normalizeTypoCheckFindings(missingIdTypoPayload, singleDoc);
    assert.equal(normalizedSingleTypos.length, 1);
    assert.equal(normalizedSingleTypos[0].bidDocumentId, 'doc-1', '单文件缺省 bidDocumentId 时应自动绑定唯一文件 ID');
    assert.throws(
      () => validateTypoFindingsPayload({ findings: [{ ...missingIdTypoPayload.findings[0], bidDocumentId: 'wrong-doc' }] }, singleDoc),
      /doc-1/,
      '显式填错 bidDocumentId 时报错须携带真实有效 ID',
    );
    const multiDocs = [
      ...singleDoc,
      { id: 'doc-2', fileName: '商务分册.docx', content: '商务响应正文。' },
    ];
    assert.throws(
      () => validateTypoFindingsPayload(missingIdTypoPayload, multiDocs),
      /doc-1、doc-2/,
      '多文件漏填 bidDocumentId 时必须报错并列出全部有效 ID',
    );
    const typoMessages = buildTypoCheckMessages({ bidDocuments: multiDocs });
    const lastTypoInstruction = typoMessages[typoMessages.length - 1].content;
    assert.equal(lastTypoInstruction.includes('"doc-1"（单本投标文件.docx）'), true, '末尾 JSON 格式区须包含真实 bidDocumentId 与文件名供修复请求截取');

    const { validatePresetExtractionPayload } = require('../electron/services/blindCheckPresetExtractionTask.cjs');
    const { normalizeExtraction } = require('../electron/services/blindCheckPresetExtraction.cjs');
    const mixedPresetPayload = {
      fields: {
        'body.size_pt': { value: '四号', evidence: '正文部分字体采用四号宋体' },
        'unknown.extra': { value: '自造值', evidence: '' },
        'table.allow_bold': { value: null, evidence: '' },
      },
      manual: ['图表居中放置'],
    };
    validatePresetExtractionPayload(mixedPresetPayload);
    const normalizedPreset = normalizeExtraction(mixedPresetPayload, '正文部分字体采用四号宋体，图表居中放置。');
    assert.equal(normalizedPreset.fields['body.size_pt'].value, 14);
    assert.equal(normalizedPreset.fields['body.size_pt'].verified, true);
    assert.equal(normalizedPreset.dropped.some(item => item.startsWith('unknown.extra')), true);
    assert.throws(
      () => validatePresetExtractionPayload({ fields: { 'body.size_pt': { value: '四号', evidence: '' } } }),
      /evidence/,
      '已知非空字段全部缺失原文依据时仍须拦截重试',
    );
    assert.throws(
      () => validatePresetExtractionPayload({ fields: { fontSize: { value: '四号', evidence: '正文部分字体采用四号宋体' } } }),
      /body\.size_pt/,
      '全部为未知字段路径且无 manual 时应拦截提示使用标准字段路径',
    );

    // 9j. SVG 配图路由优化回归：默认全开配置下彻底清零 svg:diagram，仅在关闭 HTML 时按预期降级；infographic 提示词含自动图与时序模板且无硬编码彩色色值。
    const { buildImageTypeTable } = require('../electron/services/contentImageKinds.cjs');
    const { buildImageSourceSystemPrompt } = require('../electron/services/contentGenerationImageTools.cjs');
    const rawTypeTable = fs.readFileSync(
      path.join(__dirname, '../electron/resources/content-generation/配图类型对照表.md'),
      'utf8',
    );
    const allEnabledTable = buildImageTypeTable(rawTypeTable, ['ai', 'html', 'svg']);
    assert.equal(/=svg:diagram\b/.test(allEnabledTable.content), false, '默认全开配图模式下对照表不应再包含 svg:diagram');
    for (const expectedInfographic of ['流程图', '拓扑图', '实体关系图', '逻辑关系图', '时序图', '状态图', '进度网络图', '泳道图']) {
      assert.equal(allEnabledTable.content.includes(`${expectedInfographic}=svg:infographic`), true, `${expectedInfographic} 应路由至 svg:infographic`);
    }
    for (const expectedHtml of ['雷达图', '桑基图', '韦恩图']) {
      assert.equal(allEnabledTable.content.includes(`${expectedHtml}=html`), true, `${expectedHtml} 应归入 html`);
    }
    const htmlOffTable = buildImageTypeTable(rawTypeTable, ['ai', 'svg']);
    assert.equal(htmlOffTable.demotedFromHtml, true);
    assert.equal(htmlOffTable.content.includes('时间轴图=svg:infographic'), true);
    for (const demotedDiagram of ['甘特图', '瀑布图', '雷达图', '桑基图', '韦恩图']) {
      assert.equal(htmlOffTable.content.includes(`${demotedDiagram}=svg:diagram`), true, `关闭 HTML 时 ${demotedDiagram} 应降级为 svg:diagram`);
    }

    const infographicSysPrompt = buildImageSourceSystemPrompt('svg', 'infographic', '');
    for (const tplName of [
      'relation-dagre-flow-lr-badge-card',
      'relation-dagre-flow-tb-badge-card',
      'relation-dagre-flow-lr-compact-card',
      'sequence-interaction-default-rounded-rect-node',
      'sequence-interaction-default-badge-card',
      'sequence-snake-steps-compact-card',
    ]) {
      assert.equal(infographicSysPrompt.includes(tplName), true, `svg:infographic 提示词须包含模板 ${tplName}`);
    }
    assert.equal(/#[0-9a-fA-F]{6}\b/.test(infographicSysPrompt), false, 'svg:infographic 提示词不应含硬编码彩色十六进制色值以免干扰暗标灰阶');

    const appendixDefaultExec = orchestrator.getGuideExecutionRules({
      ruleId: 'engineering-appendix',
      projectContext: makeProjectContext({ useAiImages: true, useHtmlImages: true }),
    });
    assert.equal(appendixDefaultExec.stages[0].prompt.includes('svg_mode="infographic"'), true, '工程附表强制网络图应路由至 svg_mode="infographic"');
    assert.equal(appendixDefaultExec.stages[0].prompt.includes('svg_mode="diagram"'), false, '默认开启 AI 与 HTML 时工程附表不应再出现 svg_mode="diagram"');
    assert.equal(appendixDefaultExec.stages[0].prompt.includes('relation-dagre-flow-lr-compact-card'), false, '主 Agent 提示词不应包含内部 AntV 模板代码名');
    assert.equal(appendixDefaultExec.stages[0].prompt.includes('紧前紧后连线关系'), true, '工程附表配图要求应写明紧前紧后连线关系传给下游子模型');

    // 9k. SVG/HTML 配图回填时自动补齐或修正 data-yb-fit="contain"，防止紧致比例图片在 Word 导出时被默认 cover 裁边。
    const { createContentGenerationImageTools } = require('../electron/services/contentGenerationImageTools.cjs');
    const fitTestRoot = path.join(tplCheckRoot, 'fit-lock');
    fs.mkdirSync(path.join(fitTestRoot, '正文'), { recursive: true });
    fs.mkdirSync(path.join(fitTestRoot, '图片'), { recursive: true });
    fs.mkdirSync(path.join(fitTestRoot, '任务'), { recursive: true });
    fs.writeFileSync(path.join(fitTestRoot, '图片/top.png'), Buffer.from('png'));
    fs.writeFileSync(path.join(fitTestRoot, '图片/gantt.png'), Buffer.from('png'));
    fs.writeFileSync(path.join(fitTestRoot, '图片/photo.png'), Buffer.from('png'));
    const fitSectionFile = '正文/sec1.html';
    fs.writeFileSync(path.join(fitTestRoot, fitSectionFile), [
      '<figure id="f_svg" data-yb-generation="svgImage" data-yb-size="wide">',
      '  <template data-yb-role="prompt">网络拓扑图</template>',
      '  <img alt="网络拓扑图">',
      '  <figcaption>网络拓扑图</figcaption>',
      '</figure>',
      '<figure id="f_html" data-yb-generation="htmlImage" data-yb-size="wide" data-yb-fit="cover">',
      '  <template data-yb-role="prompt">进度甘特图</template>',
      '  <img alt="进度甘特图">',
      '  <figcaption>进度甘特图</figcaption>',
      '</figure>',
      '<figure id="f_ai" data-yb-generation="aiImage" data-yb-size="wide" data-yb-fit="cover">',
      '  <template data-yb-role="prompt">机房实景</template>',
      '  <img alt="机房实景">',
      '  <figcaption>机房实景</figcaption>',
      '</figure>',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(fitTestRoot, '任务/图片回填.json'), JSON.stringify({
      images: [
        { image_id: 'sec1/f_svg', asset_ref: '图片/top.png', previous_asset_ref: '' },
        { image_id: 'sec1/f_html', asset_ref: '图片/gantt.png', previous_asset_ref: '' },
        { image_id: 'sec1/f_ai', asset_ref: '图片/photo.png', previous_asset_ref: '' },
      ],
    }), 'utf8');
    const mockType = {
      Object: (props) => ({ type: 'object', properties: props }),
      Optional: (inner) => inner,
      Array: (inner) => ({ type: 'array', items: inner }),
      String: () => ({ type: 'string' }),
      Boolean: () => ({ type: 'boolean' }),
    };
    const imgTools = createContentGenerationImageTools({
      imageKinds: ['ai', 'html', 'svg'],
      sections: [{ id: 'sec1', file: fitSectionFile }],
    }, { Type: mockType, workspaceDir: fitTestRoot });
    const applyTool = imgTools.find(t => t.name === 'apply-section-images');
    await applyTool.execute('call_fit', {});
    const updatedHtml = fs.readFileSync(path.join(fitTestRoot, fitSectionFile), 'utf8');
    assert.equal(updatedHtml.includes('id="f_svg" data-yb-generation="svgImage" data-yb-size="wide" data-yb-fit="contain"'), true, '缺省 data-yb-fit 的 svgImage 回填后应自动补入 contain');
    assert.equal(updatedHtml.includes('id="f_html" data-yb-generation="htmlImage" data-yb-size="wide" data-yb-fit="contain"'), true, '误写 cover 的 htmlImage 回填后应修正为 contain');
    assert.equal(updatedHtml.includes('id="f_ai" data-yb-generation="aiImage" data-yb-size="wide" data-yb-fit="cover"'), true, 'aiImage 的 cover 保持原样不变');
  } finally {
    fs.rmSync(tplCheckRoot, { recursive: true, force: true });
  }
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
  await testConsistencyLedgerVolumesAndShellPrefix();
  await testJsonSkeletonsAndStrictValidators();
  console.log('[check-orchestrator] 全部 8 类专项指南纯规则三接口、全分支 Ajv 严格 Schema、双模态商务规则、二维原表切片、fact_ref 精确重代入隔离、正文调度并发依赖、一致性台账动态装册及全项目 JSON 严格校验契约自检全部通过。');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
