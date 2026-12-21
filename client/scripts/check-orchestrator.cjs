const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const orchestrator = require('../electron/services/orchestratorService.cjs');
const { filterOutlineByMode, collectTemplateItems, extractAppendixSpecs } = require('../electron/services/outlineFormatExtraction.cjs');
const { validateOutlineOutput } = require('../electron/services/outlineGenerationTaskV2.cjs');
const { buildSubmittedSectionArtifacts, parseSubmittedHtmlTables } = require('../electron/services/contentGenerationSpecialized.cjs');
const { detectHasOwnCostEngineer, extractTenderUnpricedBoqMarkdown } = require('../electron/services/pricedBoqMaterialService.cjs');
const { syncLockedBidTotalToBusinessTemplate } = require('../electron/services/businessTemplateFillTask.cjs');
const { load: loadCheerio } = require('cheerio');

/** 构造含合并表头与合计行的最小 .docx 测试缓冲区，校验二维原表切片精度。 */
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

/** 验证 start_schedule 对 6 类目录 + 未知未来分类的批次编排与单节重跑直出。 */
function testStartSchedule() {
  const outline = [
    { id: 'n_toc', number: '1', title: '目录', content_mode: 'directory-generate' },
    { id: 'n_tpl', number: '2', title: '投标函', content_mode: 'template-fill' },
    { id: 'n_rule', number: '3', title: '资格审查资料检索表', content_mode: 'rule-page' },
    { id: 'n_manual', number: '4', title: '已标价工程量清单', content_mode: 'manual-fill' },
    { id: 'n_future', number: '5', title: '未来新扩展专项条目', content_mode: 'future-custom-category' },
    {
      id: 'n_tech_root',
      number: '6',
      title: '施工组织设计',
      children: [
        { id: 'n_ai_1', number: '6.1', title: '施工方案与技术措施', content_mode: 'ai-generate' },
        { id: 'n_app_1', number: '6.2', title: '拟投入本工程的主要施工设备表', content_mode: 'engineering-appendix' },
        { id: 'n_app_2', number: '6.3', title: '施工总平面图', content_mode: 'engineering-appendix' },
      ],
    },
  ];

  const initial = orchestrator.startSchedule({ outline });
  assert.ok(initial.batch, '首次调度应返回第 0 批任务');
  assert.equal(initial.batch.batch_index, 0);
  const firstModes = new Map(initial.batch.tasks.map(task => [task.content_mode, task]));
  assert.equal(firstModes.has('directory-generate'), false, 'directory-generate 不应在生成阶段派发');
  assert.equal(firstModes.has('manual-fill'), false, 'manual-fill 不应在生成阶段派发');
  assert.equal(firstModes.get('template-fill')?.handled_by, 'open-source');
  assert.equal(firstModes.get('rule-page')?.handled_by, 'open-source');
  assert.equal(firstModes.get('future-custom-category')?.handled_by, 'open-source', '未收录的新分类必须走开源通用方案，不报错不丢项');
  assert.equal(firstModes.get('ai-generate')?.handled_by, 'open-source');
  assert.equal(firstModes.has('engineering-appendix'), false, 'engineering-appendix 应等待 ai-generate 完成后再解锁');

  // 单节重跑 engineering-appendix 且前置已就绪时直接作为第一批返回
  const singleRerun = orchestrator.startSchedule({
    outline,
    target_node_ids: ['n_app_1'],
    completed_node_ids: ['n_ai_1'],
  });
  assert.ok(singleRerun.batch);
  assert.equal(singleRerun.batch.tasks.length, 1);
  assert.equal(singleRerun.batch.tasks[0].content_mode, 'engineering-appendix');
  assert.equal(singleRerun.batch.tasks[0].handled_by, 'closed-guide');

  return initial;
}

/** 验证 get_execution_plan 对明标/暗标、裁剪表与公路 S 曲线/斜率图的识别与指令生成。 */
function testGetExecutionPlan() {
  const nodes = [
    { id: 'a1', number: '6.2', title: '附表一：拟投入本工程的主要施工设备表', file: '正文/a1.html', description: '施工设备配置' },
    { id: 'a2', number: '6.3', title: '附表四：计划开、竣工日期和施工进度网络图或横道图', file: '正文/a2.html', description: '施工进度计划图' },
    { id: 'a3', number: '6.4', title: '附表五：施工总平面图', file: '正文/a3.html', description: '现场平面布置' },
    { id: 'a4', number: '6.5', title: '附表七：工程管理曲线', file: '正文/a4.html', description: '公路工程 S 曲线' },
    { id: 'a5', number: '6.6', title: '附表八：分项工程进度率计划（斜率图）', file: '正文/a5.html', description: '公路斜率图' },
  ];
  const credentials = [{ name: '履带式液压挖掘机 CAT320D', note: '自有 3 台，110kW' }];
  const forbidden = ['宏远建设集团有限公司'];

  // 1. 明标请求
  const brightRes = orchestrator.getExecutionPlan({
    requests: [{
      content_mode: 'engineering-appendix',
      nodes,
      appendix_specs: {},
      completed_body_digest: [{ id: 'n_ai_1', number: '6.1', title: '施工方案', file: '正文/n_ai_1.html', summary: '采用分段流水施工，总工期120日历天' }],
    }],
    project_overview: '某公路改扩建工程，预算 1800 万元',
    bid_requirements_text: '技术标采用明标评审，允许采用横道图或网络图表示进度计划。',
    global_facts_markdown: '## 工期及计划开竣工日期\n- 总工期：120 日历天\n- 计划开工日期：2026-05-01\n- 计划竣工日期：2026-08-28',
    credential_equipment_items: credentials,
    forbidden_identity_terms: forbidden,
    current_year: 2026,
  });
  const brightPlan = brightRes.plans['engineering-appendix'];
  assert.ok(brightPlan);
  assert.equal(brightPlan.dark_bid_monochrome, false, '明标不应开启暗标黑白限制');
  assert.deepEqual(brightPlan.allowed_image_kinds, ['html', 'svg']);
  const brightFilesText = brightPlan.workspace_files.map(file => file.content).join('\n');
  assert.ok(brightFilesText.includes('CAT320D') || brightPlan.agent_prompt.includes('CAT320D'), '明标应注入资信库自有设备');
  assert.ok(brightPlan.agent_prompt.includes('横道图'), '允许横道图或网络图时应优先推荐横道图');
  assert.ok(brightFilesText.includes('curve') || brightFilesText.includes('曲线') || brightPlan.agent_prompt.includes('曲线'), '应识别公路 S 曲线与斜率图子域');

  // 2. 暗标请求 + 仅 2 张裁剪版附表
  const darkRes = orchestrator.getExecutionPlan({
    requests: [{
      content_mode: 'engineering-appendix',
      nodes: [nodes[0], nodes[2]],
      appendix_specs: {},
      completed_body_digest: [],
    }],
    project_overview: '某市政管网改造项目',
    bid_requirements_text: '技术标（施工组织设计）采用暗标评审，全文及图表严禁出现投标人名称、彩色线条或彩色底纹。',
    global_facts_markdown: '## 工期要求\n总工期 60 日历天',
    credential_equipment_items: credentials,
    forbidden_identity_terms: forbidden,
    current_year: 2026,
  });
  const darkPlan = darkRes.plans['engineering-appendix'];
  assert.ok(darkPlan);
  assert.equal(darkPlan.dark_bid_monochrome, true, '暗标必须自动开启黑白灰阶脱敏模式');
  const darkCombined = `${darkPlan.agent_prompt}\n${darkPlan.workspace_files.map(file => file.content).join('\n')}`;
  assert.equal(darkCombined.includes('CAT320D'), false, '暗标必须严格隔离资信库设备台账防泄密');
  assert.ok(darkPlan.image_prompt_appendix.includes('黑白') || darkPlan.image_prompt_appendix.includes('灰阶'), '暗标必须向绘图源码模型下发黑白灰阶附录约束');
}

/** 验证 submit_execution_result 的 blocking 拦截、quality 条件放行与 passed 推进。 */
function testSubmitExecutionResult(initialSchedule) {
  // 先上报开源 ai-generate 完成，解锁后置的闭源 engineering-appendix 批次
  const afterAi = orchestrator.submitExecutionResult({
    schedule_state: initialSchedule.schedule_state,
    content_mode: 'ai-generate',
  });
  assert.equal(afterAi.status, 'passed');
  assert.ok(afterAi.next_batch, 'ai-generate 完成后必须解锁 engineering-appendix 批次');
  assert.equal(afterAi.next_batch.tasks[0].content_mode, 'engineering-appendix');
  const appendixScheduleState = afterAi.schedule_state;

  const laborSpec = {
    node_id: 'n_app_labor',
    original_title: '附表三：劳动力计划表',
    raw_text: '单位：人',
    tables_2d: [{
      rows: [
        [{ text: '工种', rowspan: 2, colspan: 1 }, { text: '按工程施工阶段投入劳动力情况', rowspan: 1, colspan: 4 }],
        [{ text: '', rowspan: 1, colspan: 1 }, { text: '', rowspan: 1, colspan: 1 }, { text: '', rowspan: 1, colspan: 1 }, { text: '', rowspan: 1, colspan: 1 }],
      ],
      logical_col_count: 5,
      header_row_count: 2,
      has_total_row: true,
    }],
  };

  // 1. blocking 级校验：空子表头 + 合计行算术求和错误 + 图纸缺图 + 暗标彩色源码 + 企业真名泄露
  const blockedRes = orchestrator.submitExecutionResult({
    schedule_state: appendixScheduleState,
    content_mode: 'engineering-appendix',
    dark_bid_monochrome: true,
    bid_requirements_text: '技术标采用暗标评审',
    forbidden_identity_terms: ['宏远建设集团有限公司'],
    current_year: 2026,
    sections: [
      {
        id: 'n_app_labor',
        number: '6.2',
        title: '劳动力计划表',
        file: '正文/n_app_labor.html',
        exists: true,
        html: '<!-- yibiao:block -->\n<p style="color: #ff0000">投标单位：宏远建设集团有限公司</p><table><thead><tr><th>工种</th><th>准备</th><th></th><th>收尾</th><th>竣工</th></tr></thead><tbody><tr><td>普工</td><td>10</td><td>20</td><td>10</td><td>5</td></tr><tr><td>泥工</td><td>5</td><td>15</td><td>8</td><td>2</td></tr><tr><td>合计</td><td>15</td><td>99</td><td>18</td><td>7</td></tr></tbody></table>',
        structure_errors: [],
        appendix_spec: laborSpec,
        has_restored_content: false,
        tables: [{
          logical_col_count: 5,
          header_rows: [['工种', '准备', '', '收尾', '竣工']],
          body_rows: [
            ['普工', '10', '20', '10', '5'],
            ['泥工', '5', '15', '8', '2'],
            ['合计', '15', '99', '18', '7'],
          ],
          empty_header_cell_count: 1,
        }],
        figures: [],
        image_sources: [],
      },
      {
        id: 'n_app_plan',
        number: '6.3',
        title: '施工总平面图',
        file: '正文/n_app_plan.html',
        exists: true,
        html: '<!-- yibiao:block -->\n<p>平面布置说明</p>',
        structure_errors: [],
        appendix_spec: null,
        has_restored_content: false,
        tables: [],
        figures: [],
        image_sources: [{ path: '图片/plan.svg', content: '<svg><rect fill="white" stroke="red"/></svg>' }],
      },
    ],
  });
  assert.equal(blockedRes.status, 'blocked');
  assert.equal(blockedRes.next_batch, null, '存在 blocking 问题时严禁返回 next_batch');
  assert.equal(blockedRes.schedule_state, null, '存在 blocking 问题时严禁推进 schedule_state');
  const blockedMessages = blockedRes.issues.map(item => `${item.code}:${item.message}`).join('\n');
  assert.ok(blockedRes.issues.some(item => item.severity === 'blocking'));
  assert.ok(blockedMessages.includes('表头') || blockedMessages.includes('EMPTY'), '应拦截空白子表头');
  assert.ok(blockedMessages.includes('35') || blockedMessages.includes('合计'), '应拦截合计行算术误差并提示正确值');
  assert.ok(blockedMessages.includes('图') || blockedMessages.includes('figure') || blockedMessages.includes('MISSING'), '应拦截图纸小节缺失有效 figure');
  assert.ok(blockedRes.issues.some(item => item.code === 'DARK_BID_HTML_CHROMATIC_COLOR'), '应拦截正文 HTML 中的内联彩色样式');
  assert.ok(blockedRes.issues.some(item => item.code === 'DARK_BID_CHROMATIC_COLOR' && item.message.includes('red')), '应拦截绘图源码中的 CSS 英文命名彩色（如 stroke="red"）');
  assert.ok(blockedMessages.includes('宏远建设集团有限公司'), '应拦截暗标企业名称泄露');

  // 2. quality 级校验：无 blocking，但阶段分布表连续 4 阶段填同一非零死常数；裁剪掉临时用地表时跨节临建核查不误报
  const qualityRes = orchestrator.submitExecutionResult({
    schedule_state: appendixScheduleState,
    content_mode: 'engineering-appendix',
    dark_bid_monochrome: false,
    current_year: 2026,
    sections: [
      {
        id: 'n_app_labor',
        number: '6.2',
        title: '劳动力计划表',
        file: '正文/n_app_labor.html',
        exists: true,
        html: '<!-- yibiao:block -->\n<p>单位：人</p><table><thead><tr><th>工种</th><th>阶段1</th><th>阶段2</th><th>阶段3</th><th>阶段4</th></tr></thead><tbody><tr><td>木工</td><td>12</td><td>12</td><td>12</td><td>12</td></tr><tr><td>合计</td><td>12</td><td>12</td><td>12</td><td>12</td></tr></tbody></table>',
        structure_errors: [],
        appendix_spec: laborSpec,
        has_restored_content: false,
        tables: [{
          logical_col_count: 5,
          header_rows: [['工种', '阶段1', '阶段2', '阶段3', '阶段4']],
          body_rows: [
            ['木工', '12', '12', '12', '12'],
            ['合计', '12', '12', '12', '12'],
          ],
          empty_header_cell_count: 0,
        }],
        figures: [],
        image_sources: [],
      },
      {
        id: 'n_app_plan',
        number: '6.3',
        title: '施工总平面图',
        file: '正文/n_app_plan.html',
        exists: true,
        html: '<!-- yibiao:block -->\n<figure id="f1" data-yb-generation="svgImage" data-yb-size="wide" data-yb-fit="contain"><img alt="总平面图" data-yb-asset-ref="图片/f1.png"><figcaption>施工总平面布置图</figcaption><template data-yb-role="prompt">平面图</template></figure>',
        structure_errors: [],
        appendix_spec: null,
        has_restored_content: false,
        tables: [],
        figures: [{ figure_id: 'f1', generation: 'svgImage', asset_ref: '图片/f1.png', asset_exists: true, caption: '施工总平面布置图' }],
        image_sources: [{ path: '图片/f1.svg', content: '<svg><text>施工围挡 出入口 指北针 图例</text></svg>' }],
      },
    ],
  });
  assert.equal(qualityRes.status, 'needs_quality_repair');
  assert.ok(qualityRes.issues.every(item => item.severity === 'quality'));
  assert.ok(qualityRes.schedule_state, '仅剩 quality 问题时应携带 schedule_state 供 piSubmissionPolicy 无进展放行');
  assert.equal(
    qualityRes.issues.some(item => item.message.includes('临时用地')),
    false,
    '未包含临时用地表时严禁误报平面图与临时用地表跨节核查',
  );

  // 3. 全部合规返回 passed
  const passedRes = orchestrator.submitExecutionResult({
    schedule_state: appendixScheduleState,
    content_mode: 'engineering-appendix',
    dark_bid_monochrome: true,
    bid_requirements_text: '暗标评审',
    forbidden_identity_terms: ['宏远建设集团有限公司'],
    current_year: 2026,
    sections: [
      {
        id: 'n_app_labor',
        number: '6.2',
        title: '劳动力计划表',
        file: '正文/n_app_labor.html',
        exists: true,
        html: '<!-- yibiao:block -->\n<p>单位：人</p><table><thead><tr><th>工种</th><th>施工准备</th><th>主体施工</th><th>装饰安装</th><th>竣工收尾</th></tr></thead><tbody><tr><td>木工</td><td>4</td><td>18</td><td>10</td><td>2</td></tr><tr><td>钢筋工</td><td>2</td><td>16</td><td>6</td><td>0</td></tr><tr><td>合计</td><td>6</td><td>34</td><td>16</td><td>2</td></tr></tbody></table>',
        structure_errors: [],
        appendix_spec: laborSpec,
        has_restored_content: false,
        tables: [{
          logical_col_count: 5,
          header_rows: [['工种', '施工准备', '主体施工', '装饰安装', '竣工收尾']],
          body_rows: [
            ['木工', '4', '18', '10', '2'],
            ['钢筋工', '2', '16', '6', '0'],
            ['合计', '6', '34', '16', '2'],
          ],
          empty_header_cell_count: 0,
        }],
        figures: [],
        image_sources: [],
      },
      {
        id: 'n_app_plan',
        number: '6.3',
        title: '施工总平面图',
        file: '正文/n_app_plan.html',
        exists: true,
        html: '<!-- yibiao:block -->\n<p id="prepared-item">Required items centered</p><figure id="f1" data-yb-generation="svgImage" data-yb-size="wide" data-yb-fit="contain"><img alt="总平面图" data-yb-asset-ref="图片/f1.png"><figcaption>施工总平面布置图</figcaption><template data-yb-role="prompt">平面图（禁止 red 和 #1d4ed8）</template></figure>',
        structure_errors: [],
        appendix_spec: null,
        has_restored_content: false,
        tables: [],
        figures: [{ figure_id: 'f1', generation: 'svgImage', asset_ref: '图片/f1.png', asset_exists: true, caption: '施工总平面布置图' }],
        image_sources: [{ path: '图片/f1.svg', content: '<svg><style>.box { fill: white; stroke: black; }</style><rect fill="lightgray" stroke="dimgray"/><text fill="#000000">围挡 出入口 临建 图例 指北针</text></svg>' }],
      },
    ],
  });
  assert.equal(passedRes.status, 'passed');
  assert.equal(passedRes.issues.length, 0);
  assert.equal(passedRes.next_batch, null);
}

/** 验证开源侧目录自动裁剪、.docx 二维原表切片及 HTML 提交产物解析。 */
function testOpenSourceHelpers() {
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
  const filteredTech = filterOutlineByMode(rawOutline, 'standalone-technical');
  assert.equal(filteredTech.length, 1, '独立技术标不应包含 priced-boq 商务造价清单');
  assert.equal(filteredTech[0].children.length, 2, '独立技术标应同时保留 ai-generate 与 engineering-appendix');

  const filteredBiz = filterOutlineByMode(rawOutline, 'standalone-business');
  assert.equal(filteredBiz.length, 2, '独立商务标应保留 template-fill 与 priced-boq，剔除 post_award 与技术章节');
  assert.deepEqual(filteredBiz.map(item => item.id), ['1', '4']);

  const tplItems = collectTemplateItems(rawOutline.filter(item => !item.post_award));
  assert.deepEqual(tplItems.map(item => item.id), ['1'], 'priced-boq 不得抽入通用 bid-template.docx');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yibiao-orchestrator-check-'));
  try {
    const docxPath = path.join(tempDir, 'sample.docx');
    fs.writeFileSync(docxPath, createSampleAppendixDocxBuffer());
    const specs = extractAppendixSpecs(
      rawOutline,
      { units: new Map([['sample.docx', { count: 4 }]]) },
      { resolveWorkspaceFilePath: file => path.join(tempDir, file) },
    );
    const appSpec = specs['3-app'];
    assert.ok(appSpec, '应从 .docx 切出 engineering-appendix 二维规格');
    assert.ok(specs['4'], '应从 .docx 切出 priced-boq 原章节规格');
    assert.equal(appSpec.tables_2d.length, 1);
    assert.equal(appSpec.tables_2d[0].logical_col_count, 4);
    assert.equal(appSpec.tables_2d[0].has_total_row, true);
    assert.ok(appSpec.raw_text.includes('单位：人'));

    // 验证 HTML 二维表格与图片源码关联提取
    fs.mkdirSync(path.join(tempDir, '正文'), { recursive: true });
    fs.mkdirSync(path.join(tempDir, '图片'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, '图片', 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(tempDir, '图片', 'chart.svg'), '<svg><text>横道图</text></svg>', 'utf8');
    fs.writeFileSync(path.join(tempDir, '图片', '源码映射.json'), JSON.stringify({ '图片/chart.png': '图片/chart.svg' }), 'utf8');
    fs.writeFileSync(
      path.join(tempDir, '正文', '3-app.html'),
      '<!-- yibiao:block -->\n<table><thead><tr><th rowspan="2">工种</th><th colspan="2">施工阶段</th></tr><tr><th>准备</th><th>主体</th></tr></thead><tbody><tr><td>木工</td><td>5</td><td>15</td></tr><tr><td colspan="1">合计</td><td>5</td><td>15</td></tr></tbody></table>\n<!-- yibiao:block -->\n<figure id="fig1" data-yb-generation="svgImage" data-yb-size="wide" data-yb-fit="contain"><img alt="进度图" data-yb-asset-ref="图片/chart.png"><figcaption>施工横道图</figcaption><template data-yb-role="prompt">横道图</template></figure>',
      'utf8',
    );
    const artifacts = buildSubmittedSectionArtifacts(tempDir, [{ id: '3-app', number: '1.2', title: '劳动力计划表', file: '正文/3-app.html' }], specs);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].structure_errors.length, 0);
    assert.equal(artifacts[0].tables[0].logical_col_count, 3);
    assert.deepEqual(artifacts[0].tables[0].header_rows[1], ['工种', '准备', '主体']);
    assert.equal(artifacts[0].figures[0].asset_exists, true);
    assert.equal(artifacts[0].image_sources.length, 1);
    assert.equal(artifacts[0].image_sources[0].path, '图片/chart.svg');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/** 验证缺失 orchestrator.wasm 时直接抛出明确错误，绝不静默兜底。 */
function testMissingWasmThrows() {
  const previousEnv = process.env.YIBIAO_ORCHESTRATOR_WASM_PATH;
  try {
    process.env.YIBIAO_ORCHESTRATOR_WASM_PATH = path.join(os.tmpdir(), `non-existent-${Date.now()}.wasm`);
    orchestrator.resetOrchestratorCache();
    assert.throws(
      () => orchestrator.startSchedule({ outline: [] }),
      /缺少专项指南模块 orchestrator\.wasm/,
      '缺失 orchestrator.wasm 时必须直接抛出明确错误',
    );
  } finally {
    if (previousEnv === undefined) delete process.env.YIBIAO_ORCHESTRATOR_WASM_PATH;
    else process.env.YIBIAO_ORCHESTRATOR_WASM_PATH = previousEnv;
    orchestrator.resetOrchestratorCache();
  }
}

/** 验证 priced-boq 三分支方案、算术钩稽硬校验、超最高限价拦截及解锁 template-fill 回传总报价。 */
function testPricedBoqOrchestration() {
  const outline = [
    { id: 'n_resp', number: '1', title: '响应函', content_mode: 'template-fill' },
    { id: 'n_boq', number: '4', title: '已标价的工程量清单', content_mode: 'priced-boq' },
    { id: 'n_ai', number: '5', title: '施工组织设计', content_mode: 'ai-generate' },
  ];
  const sched = orchestrator.startSchedule({ outline });
  const batch0Modes = new Map(sched.batch.tasks.map(t => [t.content_mode, t]));
  assert.equal(batch0Modes.get('priced-boq')?.handled_by, 'closed-guide', 'priced-boq 应在 Batch 0 由闭源指南驱动');
  assert.equal(batch0Modes.has('template-fill'), false, '存在 priced-boq 时 template-fill 必须延迟等待总报价锁定');

  // 1. 已上传清单分支
  const uploadedPlanRes = orchestrator.getExecutionPlan({
    requests: [{ content_mode: 'priced-boq', nodes: [{ id: 'n_boq', number: '4', title: '已标价的工程量清单', file: '正文/n_boq.html' }] }],
    global_facts_mode: 'fabricate',
    uploaded_priced_boq: { file_name: '造价导出清单.pdf', source_kind: 'pdf', extracted_markdown: '投标总价（小写）：2218560.00元' },
  });
  assert.equal(uploadedPlanRes.plans['priced-boq'].executor, 'uploaded-boq');

  // 已上传清单超限价拦截
  const overLimitUploaded = orchestrator.submitExecutionResult({
    schedule_state: sched.schedule_state,
    content_mode: 'priced-boq',
    project_overview: '最高限价：2315000元',
    uploaded_priced_boq: { file_name: '超限清单.pdf', source_kind: 'pdf', extracted_markdown: '', extracted_total_amount: 2400000 },
    sections: [{ id: 'n_boq', number: '4', title: '已标价的工程量清单', file: '正文/n_boq.html', exists: true, html: '<!-- yibiao:block -->\n<p>ok</p>', structure_errors: [], tables: [], figures: [], image_sources: [] }],
  });
  assert.equal(overLimitUploaded.status, 'blocked');
  assert.ok(overLimitUploaded.issues.some(i => i.code === 'BID_TOTAL_EXCEEDS_MAX_LIMIT'));

  // 已上传清单未能识别出总报价时严禁静默放行
  const missingTotalUploaded = orchestrator.submitExecutionResult({
    schedule_state: sched.schedule_state,
    content_mode: 'priced-boq',
    uploaded_priced_boq: { file_name: '无总价清单.pdf', source_kind: 'pdf', extracted_markdown: '仅封面无金额' },
    sections: [{ id: 'n_boq', number: '4', title: '已标价的工程量清单', file: '正文/n_boq.html', exists: true, html: '<!-- yibiao:block -->\n<p>ok</p>', structure_errors: [], tables: [], figures: [], image_sources: [] }],
  });
  assert.equal(missingTotalUploaded.status, 'blocked');
  assert.ok(missingTotalUploaded.issues.some(i => i.code === 'MISSING_UPLOADED_BOQ_TOTAL'));

  // 全目录最多只能有 1 个 priced-boq 叶子节点
  const duplicateBoqReport = validateOutlineOutput(JSON.stringify({
    outline: [
      { id: null, title: '投标总价', description: '报价扉页', content_mode: 'priced-boq' },
      { id: null, title: '工程量清单计价表', description: '计价表', content_mode: 'priced-boq' },
    ],
  }));
  assert.ok(duplicateBoqReport.issues.some(issue => issue.severity === 'blocking' && /最多只能有 1 个/.test(issue.message)));

  // 2. 胡咧咧模式方案与算术钩稽校验
  const boqSpec = {
    node_id: 'n_boq',
    original_title: '四、已标价的工程量清单',
    raw_text: '附件一：投标总价\n附件二：投标总价\n填表须知\n5. 需附《综合单价分析表》',
    tables_2d: [],
  };
  const fabPlanRes = orchestrator.getExecutionPlan({
    requests: [{
      content_mode: 'priced-boq',
      nodes: [{ id: 'n_boq', number: '4', title: '已标价的工程量清单', file: '正文/n_boq.html' }],
      appendix_specs: { n_boq: boqSpec },
    }],
    project_overview: '最高投标限价：2315000元',
    global_facts_mode: 'fabricate',
    tender_unpriced_boq_markdown: '| 序号 | 项目编码 | 项目名称 | 计量单位 | 工程量 |\n| --- | --- | --- | --- | --- |\n| 1 | 040201001001 | 挖一般土方 | m3 | 1000 |',
  });
  const fabPlan = fabPlanRes.plans['priced-boq'];
  assert.equal(fabPlan.executor, 'html-agent');
  assert.deepEqual(fabPlan.allowed_image_kinds, []);

  // 错误提交：算术不闭合 + 篡改工程量 + 双扉页
  const badFab = orchestrator.submitExecutionResult({
    schedule_state: sched.schedule_state,
    content_mode: 'priced-boq',
    global_facts_mode: 'fabricate',
    project_overview: '最高限价：2315000元',
    tender_unpriced_boq_markdown: '| 序号 | 项目编码 | 项目名称 | 计量单位 | 工程量 |\n| --- | --- | --- | --- | --- |\n| 1 | 040201001001 | 挖一般土方 | m3 | 1000 |',
    sections: [{
      id: 'n_boq',
      number: '4',
      title: '已标价的工程量清单',
      file: '正文/n_boq.html',
      exists: true,
      html: '<!-- yibiao:block -->\n<p>附件一：投标总价 附件二：投标总价 填表须知</p>',
      structure_errors: [],
      appendix_spec: boqSpec,
      tables: [
        {
          logical_col_count: 2,
          header_rows: [['项目', '内容']],
          body_rows: [['投标总价（小写）', '19999.00元']],
          empty_header_cell_count: 0,
        },
        {
          logical_col_count: 8,
          header_rows: [['序号', '项目编码', '项目名称', '项目特征', '计量单位', '工程量', '综合单价', '合价']],
          body_rows: [['1', '040201001001', '挖一般土方', '普通土', 'm3', '900', '20.00', '19999.00'], ['合计', '', '', '', '', '', '', '19999.00']],
          empty_header_cell_count: 0,
        },
      ],
      figures: [],
      image_sources: [],
    }],
  });
  assert.equal(badFab.status, 'blocked');
  const badCodes = new Set(badFab.issues.map(i => i.code));
  assert.ok(badCodes.has('DUPLICATE_MUTEX_COVER'));
  assert.ok(badCodes.has('INSTRUCTION_RESIDUE'));
  assert.ok(badCodes.has('LINE_AMOUNT_MISMATCH'));
  assert.ok(badCodes.has('BOQ_QUANTITY_MODIFIED'));

  // 正确闭合提交：1000 * 2000.00 = 2,000,000.00，措施费 50,000.00，9% 增值税 184,500.00，总价 2,234,500.00（贰佰贰拾叁万肆仟伍佰元整）
  const goodHtml = [
    '<!-- yibiao:block -->',
    '<table id="t_cover"><caption>投标总价</caption><thead><tr><th>项目</th><th>内容</th></tr></thead><tbody>',
    '<tr><th>投标总价（小写）</th><td>2234500.00元</td></tr>',
    '<tr><th>投标总价（大写）</th><td>贰佰贰拾叁万肆仟伍佰元整</td></tr>',
    '</tbody></table>',
    '<!-- yibiao:block -->',
    '<table id="t_sum"><caption>单位工程投标报价汇总表</caption><thead><tr><th>序号</th><th>汇总内容</th><th>金额（元）</th></tr></thead><tbody>',
    '<tr><td>1</td><td>分部分项工程</td><td>2000000.00</td></tr>',
    '<tr><td>2</td><td>措施项目</td><td>50000.00</td></tr>',
    '<tr><td>3</td><td>其他项目</td><td>0.00</td></tr>',
    '<tr><td>4</td><td>规费</td><td>0.00</td></tr>',
    '<tr><td>5</td><td>增值税（9%）</td><td>184500.00</td></tr>',
    '<tr><td>合计</td><td>投标总价</td><td>2234500.00</td></tr>',
    '</tbody></table>',
    '<!-- yibiao:block -->',
    '<table id="t_items"><caption>分部分项工程和单价措施项目清单与计价表</caption></table>',
    '<!-- yibiao:block -->',
    '<table id="t_ana"><caption>综合单价分析表</caption></table>',
  ].join('\n');
  const goodFab = orchestrator.submitExecutionResult({
    schedule_state: sched.schedule_state,
    content_mode: 'priced-boq',
    global_facts_mode: 'fabricate',
    project_overview: '最高限价：2315000元',
    sections: [{
      id: 'n_boq',
      number: '4',
      title: '已标价的工程量清单',
      file: '正文/n_boq.html',
      exists: true,
      html: goodHtml,
      structure_errors: [],
      appendix_spec: boqSpec,
      tables: [
        {
          logical_col_count: 2,
          header_rows: [['项目', '内容']],
          body_rows: [['投标总价（小写）', '2234500.00元'], ['投标总价（大写）', '贰佰贰拾叁万肆仟伍佰元整']],
          empty_header_cell_count: 0,
        },
        {
          logical_col_count: 3,
          header_rows: [['序号', '汇总内容', '金额（元）']],
          body_rows: [
            ['1', '分部分项工程', '2000000.00'],
            ['2', '措施项目', '50000.00'],
            ['3', '其他项目', '0.00'],
            ['4', '规费', '0.00'],
            ['5', '增值税', '184500.00'],
            ['合计', '投标总价', '2234500.00'],
          ],
          empty_header_cell_count: 0,
        },
        {
          logical_col_count: 8,
          header_rows: [['序号', '项目编码', '项目名称', '项目特征', '计量单位', '工程量', '综合单价（元）', '合价（元）']],
          body_rows: [
            ['1', '040201001001', '挖一般土方', '普通土', 'm3', '1000', '2000.00', '2000000.00'],
            ['合计', '', '', '', '', '', '', '2000000.00'],
          ],
          empty_header_cell_count: 0,
        },
        {
          logical_col_count: 9,
          header_rows: [['序号', '项目编码', '项目名称', '计量单位', '人工费（元）', '材料费（元）', '机械费（元）', '管理费和利润（元）', '综合单价（元）']],
          body_rows: [
            ['1', '040201001001', '挖一般土方', 'm3', '300.00', '1100.00', '400.00', '200.00', '2000.00'],
          ],
          empty_header_cell_count: 0,
        },
      ],
      figures: [],
      image_sources: [],
    }],
  });
  assert.equal(goodFab.status, 'passed', `应通过闭合校验，实际 issues: ${JSON.stringify(goodFab.issues)}`);
  assert.equal(goodFab.extracted_facts?.bid_total_amount, '2234500.00');
  assert.equal(goodFab.extracted_facts?.bid_total_uppercase, '贰佰贰拾叁万肆仟伍佰元整');
  assert.ok(goodFab.next_batch?.tasks?.some(t => t.content_mode === 'template-fill'), 'priced-boq 通过后必须解锁 template-fill');

  // 无 caption 时自动从表前标题段落读取 caption
  const parsedTables = parseSubmittedHtmlTables(
    loadCheerio('<!-- yibiao:block -->\n<p id="p_t"><strong>单价措施项目清单与计价表</strong></p>\n<!-- yibiao:block -->\n<table id="t_m"><thead><tr><th>序号</th><th>金额</th></tr></thead><tbody><tr><td>1</td><td>100</td></tr></tbody></table>', null, false),
  );
  assert.equal(parsedTables[0]?.caption, '单价措施项目清单与计价表');

  // 验证资信库员工真实字段 position / introduction 识别自有造价工程师
  assert.equal(detectHasOwnCostEngineer({ load: () => ({ employees: [{ name: '王工', position: '注册造价工程师' }] }) }), true);
  assert.equal(detectHasOwnCostEngineer({ load: () => ({ employees: [{ name: '李工', introduction: '持有一级造价工程师执业资格' }] }) }), true);
  assert.equal(detectHasOwnCostEngineer({ load: () => ({ employees: [{ name: '赵工', position: '施工员' }] }) }), false);

  // 验证多标段选定标段后仅从当前标段工作副本提取未标价清单，不混入其他标段原始文件
  const multiSectionBoq = extractTenderUnpricedBoqMarkdown(
    {
      readTenderMarkdown: () => '| 序号 | 项目编码 | 项目名称 | 计量单位 | 工程量 |\n| 1 | 040201001002 | 二标段挖土 | m3 | 600 |',
      readTenderSourceMarkdown: () => '| 序号 | 项目编码 | 项目名称 | 计量单位 | 工程量 |\n| 1 | 040201001001 | 一标段挖土 | m3 | 9999 |',
    },
    {
      bidSectionMode: 'multiple',
      tenderFile: { selectedSectionId: 'sec-2', selectedSectionTitle: '二标段' },
      tenderFiles: [{ id: 'f1', fileName: '全标段工程量清单.pdf' }],
    },
  );
  assert.ok(multiSectionBoq.includes('040201001002'), '应包含选定二标段的清单编码');
  assert.equal(multiSectionBoq.includes('040201001001'), false, '不得混入其他标段的清单编码');
}

/** 验证单节重新生成清单导致总报价变化时，自动同步商务模版大小写及联动字段。 */
async function testSyncLockedBidTotalToBusinessTemplate() {
  let savedEntries = null;
  let renderedFields = null;
  const mockStore = {
    hasBidTemplate: () => true,
    readBidTemplateFields: () => ({
      fields: [
        { id: 'f_resp_num', name: '投标总价（小写）', kind: 'text', fill_by: 'ai', value: '2,250,493.98' },
        { id: 'f_resp_up', name: '投标总价（大写）', kind: 'text', fill_by: 'ai', value: '贰佰贰拾伍万零肆佰玖拾叁元玖角捌分', link: { source: 'f_resp_num', form: 'uppercase' } },
        { id: 'f_open_num', name: '开标一览表报价', kind: 'text', fill_by: 'ai', value: '2,250,493.98', link: { source: 'f_resp_num', form: 'same' } },
        { id: 'f_mgr', name: '项目经理', kind: 'text', fill_by: 'ai', value: '张工' },
      ],
    }),
    saveBidTemplateFieldValues(entries) {
      savedEntries = entries;
    },
    getBidTemplateRelativePath: () => 'technical-plan/bid-template.docx',
    getBidTemplateBaseRelativePath: () => 'technical-plan/bid-template.blank.docx',
    readRulePageTables: () => null,
    loadTechnicalPlan: () => ({ outlineData: { outline: [] } }),
  };
  const syncRes = await syncLockedBidTotalToBusinessTemplate({
    workspaceStore: mockStore,
    credentialLibraryService: { load: () => ({ images: [] }) },
    openXmlHelperService: {
      async runJob(job) {
        renderedFields = job.request.values;
      },
    },
    previousLockedTotal: { bid_total_amount: '2250493.98', bid_total_uppercase: '贰佰贰拾伍万零肆佰玖拾叁元玖角捌分' },
    nextLockedTotal: { bid_total_amount: '2180000.00', bid_total_uppercase: '贰佰壹拾捌万元整' },
    businessFillState: { phase: 'completed', status: 'success' },
  });
  assert.equal(syncRes.synced, true);
  assert.equal(syncRes.mode, 'updated');
  assert.equal(savedEntries.f_resp_num.value, '2,180,000.00');
  assert.equal(savedEntries.f_open_num.value, '2,180,000.00');
  assert.equal(savedEntries.f_resp_up.value, '贰佰壹拾捌万元整');
  assert.equal(savedEntries.f_mgr.value, '张工');
  assert.ok(Array.isArray(renderedFields) && renderedFields.some(v => v.id === 'f_resp_up' && v.value === '贰佰壹拾捌万元整'));
}

async function main() {
  const initial = testStartSchedule();
  testGetExecutionPlan();
  testSubmitExecutionResult(initial);
  testPricedBoqOrchestration();
  await testSyncLockedBidTotalToBusinessTemplate();
  testOpenSourceHelpers();
  testMissingWasmThrows();
  console.log('[check-orchestrator] 全部闭源调度协议、分级校验、已标价清单钩稽、二维切片与缺失报错自检通过。');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
