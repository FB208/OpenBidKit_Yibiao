const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const Ajv = require('ajv');
const { load: loadCheerio } = require('cheerio');

const orchestrator = require('../electron/services/orchestratorService.cjs');
const { filterOutlineByMode, collectTemplateItems, extractAppendixSpecs } = require('../electron/services/outlineFormatExtraction.cjs');
const { validateOutlineOutput } = require('../electron/services/outlineGenerationTaskV2.cjs');
const {
  parseSubmittedHtmlTables,
  inspectSectionArtifact,
  validateArtifactContract,
} = require('../electron/services/contentTools/htmlAndImageInspectorTool.cjs');
const { detectHasOwnCostEngineer } = require('../electron/services/materialCatalog.cjs');
const { resubstituteBusinessTemplateFacts } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');

// 构造与 materialCatalog.buildProjectContext() 及 protocol.rs 完全一致的 ProjectContext。
function makeProjectContext(overrides = {}) {
  return {
    mode: 'normal',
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

// 2. 验证 getGuideDeclarations 返回纯规则依赖声明与后置流程参与开关。
function testGuideDeclarations() {
  orchestrator.verifyOrchestratorReady();
  const decls = orchestrator.getGuideDeclarations();
  const byMode = new Map(decls.map(item => [item.contentMode, item]));
  assert.equal(byMode.size, 2, '当前专项指南应注册 engineering-appendix 与 priced-boq 两类声明');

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
  assert.deepEqual(boq.beforeModes, ['template-fill']);
  assert.deepEqual(boq.producedFacts, ['bid_total_amount']);
  assert.equal(boq.flowFlags.joinAudit, true);
  assert.equal(boq.flowFlags.joinTableCleanup, false);
  assert.equal(boq.flowFlags.joinLayoutCheck, false);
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
  assert.deepEqual(filterOutlineByMode(rawOutline, 'standalone-business').map(item => item.id), ['1', '4']);
  assert.deepEqual(collectTemplateItems(rawOutline.filter(item => !item.post_award)).map(item => item.id), ['1']);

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

async function main() {
  testMissingAndCorruptedWasmThrows();
  testGuideDeclarations();
  testEngineeringAppendixRules();
  testPricedBoqRules();
  testClientCatalogAndInspectorHelpers();
  await testFactRefResubstitutionIsolation();
  console.log('[check-orchestrator] 专项指南纯规则三接口、全分支 Ajv 严格 Schema、二维原表切片与 fact_ref 精确重代入隔离自检全部通过。');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
