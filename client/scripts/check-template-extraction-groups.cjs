// 投标模版预扫描切分、分类展开、正文阶段多章分片拆解摘要与目录校验程序步骤回归测试。
// 用法（client 目录）：node --test scripts/check-template-extraction-groups.cjs
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { expandClassification } = require('../electron/services/pi/piOpenXmlTool.cjs');
const {
  splitTemplateText,
  sliceTemplateText,
  sliceCandidates,
  disambiguateRuleFieldNames,
  disambiguateSplitContainerNames,
  chaptersFromItems,
  hasAllSources,
} = require('../electron/services/templateExtractionTask.cjs');
const {
  inferTableExpansions,
  renderFilledPreviewText,
  splitAndSaveUnifiedChapterArtifacts,
  summarizeBusinessChapterArtifacts,
} = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');

const ITEMS = [
  { id: 'a', title: '投标书', source: { start: 0, end: 5 } },
  { id: 'b', title: '授权书', source: { start: 5, end: 9, source: '招标文件.docx' } },
  { id: 'c', title: '承诺书', source: { start: 9, end: 12 } },
  { id: 'd', title: '附件', source: { start: 12, end: 15 } },
];

function candidatesFor(counts) {
  return Object.entries(counts).flatMap(([chapter, count]) => Array.from({ length: count }, (_, index) => ({
    candidate_id: `c_${chapter}${index}`,
    kind: 'text-placeholder',
    chapter_id: chapter,
    context: `${chapter} 第 ${index} 处【▢】`,
    context_id: `ctx_${chapter}`,
  })));
}

test('分类按字段写：展开为逐候选结构并透传 table_expansions，同名同属性合并，属性不同报错', () => {
  const expanded = expandClassification({
    fields: [
      { name: '投标人名称', subject: '投标人', fill_by: 'ai', candidate_ids: ['c1', 'p1'] },
      { name: '投标人名称', subject: '投标人', fill_by: 'ai', candidate_ids: ['c2'] },
      { name: '法定代表人身份证', subject: '法定代表人', fill_by: 'ai', candidate_ids: ['c3'], parts: [{ name: '人像面' }, { name: '国徽面' }] },
    ],
    ignored_candidate_ids: ['c4'],
    positions: [{ id: 'p1', at: 'b1', op: 'span', text: '␣项目' }],
    table_expansions: [{ table_id: 't5', template_row: 2, row_count: 23 }],
  });
  assert.deepEqual(expanded.fields.map((item) => [item.candidate_id, item.name]), [
    ['c1', '投标人名称'], ['p1', '投标人名称'], ['c2', '投标人名称'], ['c3', '法定代表人身份证'],
  ]);
  assert.deepEqual(expanded.fields[3].parts, [{ name: '人像面' }, { name: '国徽面' }]);
  assert.deepEqual(expanded.ignored_candidate_ids, ['c4']);
  assert.equal(expanded.positions[0].text, '␣项目');
  assert.deepEqual(expanded.table_expansions, [{ table_id: 't5', template_row: 2, row_count: 23 }]);
  assert.throws(() => expandClassification({
    fields: [
      { name: '项目名称', subject: '本项目', fill_by: 'ai', candidate_ids: ['c1'] },
      { name: '项目名称', subject: '本项目', fill_by: 'manual', candidate_ids: ['c2'] },
    ],
    ignored_candidate_ids: [],
  }), /字段名重复且主体、填写方式、说明或附件拆分不同：项目名称/);
});

test('切分：模版正文按章节标题行切分并保留开头说明；候选和上下文按章节切分', () => {
  const text = [
    '投标模版正文：说明',
    '第二行说明',
    '',
    '【章节 a：投标书】默认标题段：b0 投标书',
    'b0  投标书',
    'b1  项目名称：〔c_a0：␣␣〕项目',
    '',
    '【章节 b：授权书】默认标题段：无',
    'b5  被授权人：〔c_b0：____〕',
    '',
  ].join('\n');
  const parts = splitTemplateText(text);
  assert.equal(parts.locatorChapters.get('b1'), 'a');
  assert.equal(parts.locatorChapters.get('b5'), 'b');
  const sliced = sliceTemplateText(parts, ['b']);
  assert.ok(sliced.startsWith('投标模版正文：说明\n第二行说明'));
  assert.ok(sliced.includes('【章节 b：授权书】') && !sliced.includes('【章节 a'));
  const candidateData = { version: 1, contexts: [{ context_id: 'ctx_a' }, { context_id: 'ctx_b' }], candidates: candidatesFor({ a: 2, b: 1 }) };
  const slice = sliceCandidates(candidateData, ['b']);
  assert.deepEqual(slice.candidates.map((item) => item.candidate_id), ['c_b0']);
  assert.deepEqual(slice.contexts, [{ context_id: 'ctx_b' }]);
});

test('一体化按章分片拆分、自动扩行推理、填值效果预览与商务摘要生成', () => {
  const fullText = [
    '投标模版正文：说明',
    '【章节 a：投标书】默认标题段：b0 投标书',
    'b0  投标书',
    'b1  投标人名称：〔c_a0：____〕',
    'b2  总价：￥     元',
    '【章节 b：产品配置表】默认标题段：b5 产品配置表',
    'b5  产品配置表',
    'b6.r1.c1.p1  序号',
    'b6.r1.c2.p1  设备名称',
    'b6.r2.c1.p1  1',
    'b6.r2.c2.p1  （空）〔c_b0〕',
  ].join('\n');
  const scan = {
    version: 1,
    chapters: [
      { id: 'a', title: '投标书', auto_fill: true, start_block: 0, end_block: 3, has_body_content: true },
      { id: 'b', title: '产品配置表', auto_fill: true, start_block: 5, end_block: 7, has_body_content: true },
    ],
    contexts: [],
    candidates: [
      { candidate_id: 'c_a0', kind: 'text-placeholder', chapter_id: 'a' },
      { candidate_id: 'c_b0', kind: 'empty-table-cell', chapter_id: 'b', table_id: 't6', row_number: 2, column_number: 2 },
    ],
  };

  // 1. 验证从 fill.rows 自动推理 table_expansions
  const expandedTpl = inferTableExpansions(
    {
      fields: [
        { name: '序号', subject: '产品', fill_by: 'ai', candidate_ids: ['p_seq'] },
        { name: '设备名称', subject: '产品', fill_by: 'ai', candidate_ids: ['c_b0'] },
      ],
      ignored_candidate_ids: [],
      positions: [{ id: 'p_seq', at: 'b6.r2.c1.p1', op: 'span', text: '1' }],
    },
    {
      rows: [
        { table_id: 't6', row: 2, values: [{ name: '序号', value: '1' }, { name: '设备名称', value: '主机' }] },
        { table_id: 't6', row: 3, values: [{ name: '序号', value: '2' }, { name: '设备名称', value: '探测器' }] },
        { table_id: 't6', row: 4, values: [{ name: '序号', value: '3' }, { name: '设备名称', value: '网关' }] },
      ],
    },
    scan.candidates,
  );
  assert.deepEqual(expandedTpl.table_expansions, [{ table_id: 't6', template_row: 2, row_count: 3 }]);

  // 2. 验证 renderFilledPreviewText 将字段实际值代入预览正文
  const preview = renderFilledPreviewText({
    previewText: '【章节 a：投标书】标题段：b0 投标书\nb1  投标人名称：【投标人名称】\nb2  总价：￥【投标总价←␣】元',
    fields: [
      { id: 'f1', name: '投标人名称', kind: 'text', fill_by: 'ai' },
      { id: 'f2', name: '投标总价', kind: 'text', fill_by: 'ai' },
    ],
    entries: {
      f1: { value: '易标测试科技有限公司' },
      f2: { value: '689400.00' },
    },
  });
  assert.match(preview, /投标人名称：易标测试科技有限公司/);
  assert.match(preview, /总价：￥689400\.00元/);

  // 3. 验证单次多章任务输出按章拆分落盘及 runtime.business_summary 摘要提取
  const artifacts = new Map();
  const mockStore = {
    readBidTemplateScan: () => scan,
    readBidTemplateText: () => fullText,
    readBusinessChapterArtifact: id => artifacts.get(id) || null,
    writeBusinessChapterArtifact: (id, data) => artifacts.set(id, data),
    readBusinessChapterArtifacts: () => [...artifacts.entries()].map(([key, data]) => ({ key, data })),
    removeBusinessChapterArtifacts: (filter = null) => {
      for (const [key, data] of [...artifacts.entries()]) {
        const hit = filter === null
          ? true
          : Array.isArray(filter)
            ? filter.includes(key)
            : typeof filter === 'function'
              ? Boolean(filter(data, key))
              : false;
        if (hit) artifacts.delete(key);
      }
    },
  };
  const outline = [
    { id: 'a', title: '投标书', content_mode: 'template-fill' },
    { id: 'b', title: '产品配置表', content_mode: 'template-fill' },
    { id: 'tech_1', title: '项目实施团队', content_mode: 'ai-generate' },
  ];
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: mockStore,
    scopedChapterIds: ['a', 'b'],
    ruleId: 'template-fill',
    isSingleSection: false,
    template: {
      fields: [
        { name: '投标人名称', subject: '投标人', fill_by: 'ai', candidate_ids: ['c_a0'] },
        { name: '投标总价', subject: '本项目', fill_by: 'ai', candidate_ids: ['p_amt'] },
        { name: '设备名称', subject: '产品', fill_by: 'ai', candidate_ids: ['c_b0'] },
      ],
      ignored_candidate_ids: [],
      positions: [{ id: 'p_amt', at: 'b2', op: 'span', before: '￥', text: '␣', after: '元' }],
    },
    fill: {
      values: [
        { name: '投标人名称', value: '易标测试科技有限公司' },
        { name: '投标总价', fact_ref: { fact_key: 'bid_total_amount', form: 'amount' } },
        { name: '设备名称', value: '用户信息传输装置' },
        { name: '项目经理社保证明', image_id: 'img_li_ss' },
      ],
      rows: [],
      unresolved: [],
      generated: [{
        mode: 'attach',
        after: '3',
        title: '项目经理李晓明社保证明',
        basis: '人员配备评分要求',
        blocks: [{ attachment: '项目经理社保证明' }],
        fields: [{ name: '项目经理社保证明', subject: '李晓明', kind: 'attachment', fill_by: 'ai' }],
      }],
    },
    outline,
  });

  assert.ok(artifacts.has('a') && artifacts.has('b') && artifacts.has('_attached_tech_1'));
  assert.deepEqual(artifacts.get('a').template.positions.map(p => p.id), ['p_amt']);
  assert.deepEqual(artifacts.get('b').template.positions, []);

  const summary = summarizeBusinessChapterArtifacts({ workspaceStore: mockStore, outline });
  assert.equal(summary.chapters.length, 2);
  assert.equal(summary.cross_track_attachments.length, 1);
  assert.equal(summary.cross_track_attachments[0].after_number, '3');
  assert.equal(summary.cross_track_attachments[0].generated_sections[0].title, '项目经理李晓明社保证明');

  // 4. 验证规则表字段与拆分子项容器字段自动消歧辅助函数
  const ruleAndAiFields = [
    { name: '序号', subject: '评分因素页码检索表', fill_by: 'rule', candidate_ids: ['c_r1'] },
    { name: '序号', subject: '投标产品', fill_by: 'ai', candidate_ids: ['c_b0'] },
  ];
  disambiguateRuleFieldNames(ruleAndAiFields);
  assert.deepEqual(ruleAndAiFields.map(f => f.name), ['评分因素页码检索表序号', '序号']);

  const splitFields = [
    { name: '法定代表人身份证', subject: '法定代表人', fill_by: 'ai', candidate_ids: ['c0'] },
    { name: '法定代表人身份证', subject: '法定代表人', fill_by: 'ai', candidate_ids: ['c1'], parts: [{ name: '身份证人像面' }, { name: '身份证国徽面' }] },
  ];
  disambiguateSplitContainerNames(splitFields);
  assert.equal(splitFields[1].name, '法定代表人身份证（拆分2）', '外层容器字段与普通字段同名时自动改名消歧');
});

test('全部条目带原文位置时直接得到抽章参数', () => {
  assert.equal(hasAllSources(ITEMS), true);
  assert.equal(hasAllSources([...ITEMS, { id: 'e', title: '其他' }]), false);
  assert.deepEqual(chaptersFromItems(ITEMS.slice(0, 2)), [
    { id: 'a', title: '投标书', startBlock: 0, endBlock: 5 },
    { id: 'b', title: '授权书', startBlock: 5, endBlock: 9, source: '招标文件.docx' },
  ]);
});

test('业务工具连续失败诊断阈值与诊断现场记录：不同报错不 3 次误杀，相同报错 3 次触发，总失败 6 次触发', async () => {
  const {
    wrapBusinessToolWithDiagnosis,
    BUSINESS_TOOL_SAME_ERROR_THRESHOLD,
    BUSINESS_TOOL_TOTAL_FAILURE_THRESHOLD,
  } = require('../electron/services/pi/piSessionFactory.cjs');
  const {
    buildProgramContextMarkdown,
    extractSessionRecord,
  } = require('../electron/services/pi/piStallDiagnosis.cjs');

  assert.equal(BUSINESS_TOOL_SAME_ERROR_THRESHOLD, 3);
  assert.equal(BUSINESS_TOOL_TOTAL_FAILURE_THRESHOLD, 6);

  const calls1 = [];
  const errors1 = ['补充位置 p6 找不到', '补充位置 p1 与 p2 重叠', '尚未分类：c_1'];
  let idx1 = 0;
  const tool1 = wrapBusinessToolWithDiagnosis({
    name: 'openxml',
    async execute() {
      if (idx1 < errors1.length) throw new Error(errors1[idx1++]);
      return { ok: true };
    },
  }, (payload) => { calls1.push(payload); return null; });
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(() => tool1.execute('id', { action: 'apply-template-fields' }));
  }
  assert.equal(calls1.length, 0);
  assert.deepEqual(await tool1.execute('id', { action: 'apply-template-fields' }), { ok: true });

  const calls2 = [];
  const tool2 = wrapBusinessToolWithDiagnosis({
    name: 'openxml',
    async execute() { throw new Error('同一个错误'); },
  }, (payload) => { calls2.push(payload); return { action: 'guide', guidance: '按提示修复' }; });
  await assert.rejects(() => tool2.execute('id', { action: 'apply-template-fields' }));
  await assert.rejects(() => tool2.execute('id', { action: 'apply-template-fields' }));
  const guided = await tool2.execute('id', { action: 'apply-template-fields' });
  assert.equal(calls2.length, 1);
  assert.equal(calls2[0].consecutiveFailures, 3);
  assert.equal(calls2[0].sameErrorFailures, 3);
  assert.equal(guided.details.diagnosed, true);

  const calls3 = [];
  let idx3 = 0;
  const tool3 = wrapBusinessToolWithDiagnosis({
    name: 'openxml',
    async execute() { throw new Error(`不同错误-${++idx3}`); },
  }, (payload) => { calls3.push(payload); return null; });
  for (let i = 0; i < 6; i += 1) {
    await assert.rejects(() => tool3.execute('id', { action: 'apply-template-fields' }));
  }
  assert.equal(calls3.length, 1);
  assert.equal(calls3[0].consecutiveFailures, 6);

  const ctxMd = buildProgramContextMarkdown({
    title: '商务模版填写',
    stage: '章节填写',
    error: new Error('不同错误-6'),
    toolCall: {
      name: 'openxml',
      params: { action: 'apply-template-fields' },
      consecutiveFailures: 6,
      sameErrorFailures: 1,
      recentErrors: calls3[0].recentErrors,
    },
  });
  assert.match(ctxMd, /连续失败次数：6（其中相同报错连续 1 次）/);

  const hugePrompt = '中文长提示内容'.repeat(4000);
  const fakeBranch = [
    { type: 'message', id: '1', message: { role: 'user', content: [{ type: 'text', text: hugePrompt }] } },
    { type: 'message', id: '2', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'openxml', arguments: { action: 'apply-template-fields' } }] } },
    { type: 'message', id: '3', message: { role: 'toolResult', toolName: 'openxml', isError: true, content: [{ type: 'text', text: '最终关键报错：尚未分类 c_demo' }] } },
  ];
  const record = extractSessionRecord({ getBranch: () => fakeBranch }, null, { stage: 'test' });
  assert.ok(Buffer.byteLength(record, 'utf8') < 50 * 1024);
  assert.match(record, /最终关键报错：尚未分类 c_demo/);
});

test('目录阶段提示词一致性与多行版头封面标题核对：leaf_adjustment 内联最新目录、修复提示不含空文件或下文误导、封面第 6 非空块标题核对通过', () => {
  const {
    createLeafAdjustmentPrompt,
    createOutputFileRequirements,
    createOutputRepairPrompt,
    appendInlineInputFiles,
  } = require('../electron/services/outlineGenerationTaskV2.cjs');
  const {
    FORMAT_TEMPLATE_BASIS,
    validateFormatOutline,
  } = require('../electron/services/outlineFormatExtraction.cjs');

  const assignedId = '11111111-2222-4333-8444-555555555555';
  const latestFiles = [
    { path: 'outline.json', content: JSON.stringify({ outline: [{ id: assignedId, title: '总体实施方案', content_mode: 'ai-generate' }] }) },
    { path: 'score-directory-plan.json', content: JSON.stringify({ allow_root_changes: false, branches: [], extra_titles: [] }) },
  ];
  const baseLeafPrompt = createLeafAdjustmentPrompt(20, 15, { noTechnicalScoreMode: false, originalOnly: false });
  const inlinedLeafPrompt = appendInlineInputFiles(baseLeafPrompt, latestFiles);
  assert.ok(inlinedLeafPrompt.includes('【文件开始：outline.json】') && inlinedLeafPrompt.includes(assignedId));
  assert.match(createOutputFileRequirements('leaf_adjustment'), /超长未附上时先用 read 读取工作区文件/);

  for (const stage of ['initial-outline', 'score-planning', 'leaf_allocation', 'children_generation', 'leaf_adjustment', 'outline_review']) {
    const repair = createOutputRepairPrompt({ kind: 'validation' }, { workflow_stage: stage });
    assert.ok(!repair.includes('空白目标文件') && !repair.includes('下文'));
    assert.match(repair, /已通过校验的文件保持原样/);
  }
  assert.equal(createOutputRepairPrompt({ kind: 'execution' }, { workflow_stage: 'initial-outline' }), null);

  const structure = {
    multipleSources: false,
    units: new Map([
      ['tender.docx', {
        kind: 'blocks',
        min: 0,
        end: 30,
        entries: [
          { position: 1, text: '格式一' },
          { position: 2, text: '正本（副本）' },
          { position: 4, text: '项目编号：ZB-2026-001' },
          { position: 5, text: '包号：第一包' },
          { position: 7, text: '西青区消防物联网系统新增联网单位项目' },
          { position: 10, text: '投  标  文  件' },
          { position: 15, text: '投标人名称：________' },
          { position: 20, text: '附件2  投标书' },
          { position: 22, text: '致：采购人' },
        ],
      }],
    ]),
  };
  const validIssues = validateFormatOutline({
    basis: FORMAT_TEMPLATE_BASIS,
    format_scope: [{ start: 1, end: 25 }],
    outline: [
      { id: null, title: '投标文件', description: '封面', content_mode: 'template-fill', source: { start: 1, end: 20 } },
      { id: null, title: '投标书', description: '响应函', content_mode: 'bid-letter', source: { start: 20, end: 25 } },
    ],
  }, structure, 'outline.json');
  assert.deepEqual(validIssues, []);

  const wrongRangeIssues = validateFormatOutline({
    basis: FORMAT_TEMPLATE_BASIS,
    format_scope: [{ start: 1, end: 25 }],
    outline: [
      { id: null, title: '法定代表人授权书', description: '错位标题', content_mode: 'template-fill', source: { start: 1, end: 20 } },
    ],
  }, structure, 'outline.json');
  assert.equal(wrongRangeIssues.length, 1);
  assert.match(wrongRangeIssues[0].message, /与位置 1 起的原文不符/);

  const longNoteStructure = {
    multipleSources: false,
    units: new Map([
      ['tender.docx', {
        kind: 'blocks',
        min: 0,
        end: 60,
        entries: [
          { position: 10, text: '附件2' },
          { position: 11, text: '本项目招标文件第一部分“供应商实质性资格要求”中要求提供的相应材料和投标人若为中小微企业/残疾人福利性单位/监狱企业出具的声明函或证明文件。' },
          { position: 15, text: '附件2-1' },
          { position: 16, text: '营业执照（或其他）' },
          { position: 30, text: '附件2-7' },
          { position: 31, text: '本项目 “供应商实质性资格要求”中要求提供的其他证明材料。' },
        ],
      }],
    ]),
  };
  const copiedLongIssues = validateFormatOutline({
    basis: FORMAT_TEMPLATE_BASIS,
    format_scope: [{ start: 10, end: 50 }],
    outline: [{
      id: null,
      title: '本项目招标文件第一部分“供应商实质性资格要求”中要求提供的相应材料和投标人若为中小微企业/残疾人福利性单位/监狱企业出具的声明函或证明文件',
      description: '资格证明材料',
      source: { start: 10, end: 50 },
      children: [
        { id: null, title: '营业执照（或其他）', description: '营业执照', content_mode: 'template-fill', source: { start: 15, end: 30 } },
        { id: null, title: '本项目 “供应商实质性资格要求”中要求提供的其他证明材料。', description: '其他证明', content_mode: 'template-fill', source: { start: 30, end: 50 } },
      ],
    }],
  }, longNoteStructure, 'outline.json');
  assert.equal(copiedLongIssues.length, 2);

  const condensedValidIssues = validateFormatOutline({
    basis: FORMAT_TEMPLATE_BASIS,
    format_scope: [{ start: 10, end: 50 }],
    outline: [{
      id: null,
      title: '供应商实质性资格证明材料及声明函',
      description: '本项目招标文件第一部分“供应商实质性资格要求”中要求提供的相应材料及声明函',
      source: { start: 10, end: 50 },
      children: [
        { id: null, title: '营业执照（或其他）', description: '营业执照', content_mode: 'template-fill', source: { start: 15, end: 30 } },
        { id: null, title: '其他实质性资格证明材料', description: '其他资格证明材料', content_mode: 'template-fill', source: { start: 30, end: 50 } },
      ],
    }],
  }, longNoteStructure, 'outline.json');
  assert.deepEqual(condensedValidIssues, []);
});
