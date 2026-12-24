// 投标模版字段识别验证：在系统临时目录的中文路径下手工构造抽章后的源模版和章节范围文件，
// 经 openXmlHelperService.runJob 调用真实的 OpenXmlHelper，断言模版正文、补充位置、去掉的原文、标题段、效果正文、写入与回填，以及规则表的行模型。
// 用法（client 目录）：node --test scripts/check-template-positions.cjs
// 开发客户端正在运行、Debug 版助手被占用时，可先把助手编译到别处，再设 YIBIAO_OPENXML_HELPER_DIR 指向该目录运行。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const AdmZip = require('adm-zip');
const { createOpenXmlHelperService } = require('../electron/services/openXmlHelperService.cjs');
const samples = require('./blind-check-samples.cjs');

const { cell, para, run, sectPr, table } = samples;

const userData = fs.mkdtempSync(path.join(os.tmpdir(), '模版字段验证-'));
const workspace = path.join(userData, 'workspace');
const planDir = path.join(workspace, 'technical-plan');
const SOURCE = 'technical-plan/bid-template-source.docx';
const OUTPUT = 'technical-plan/bid-template.docx';
const FIELDS = 'technical-plan/bid-template-fields.json';
const FILLED = 'technical-plan/bid-template-filled.docx';
const app = {
  isPackaged: Boolean(process.env.YIBIAO_OPENXML_HELPER_DIR),
  getPath: () => userData,
  getAppPath: () => path.join(__dirname, '..'),
};
let service;
let scan;

const CHAPTERS = [
  { id: 'n1', title: '法定代表人资格证明书', auto_fill: true, start_block: 0, end_block: 9 },
  { id: 'n2', title: '声明函', auto_fill: true, start_block: 9, end_block: 11 },
];

// 第一章覆盖：丢了空白的空位、括号提示、择一、带书签的段落、普通空白空位、只写材料名的单元格、超链接段落、示例文字；第二章标题带表单编号。
const BODY = [
  para('法定代表人资格证明书', '<w:pStyle w:val="1"/>'),
  para('兹证明，__________（先生/女士）在我公司任职务，现进行项目的投标（项目编号：），签署投标文件。'),
  `<w:p><w:bookmarkStart w:id="0" w:name="_Toc100"/>${run('从业人员人，营业收入为万元。')}<w:bookmarkEnd w:id="0"/></w:p>`,
  para('该声明函见投标文件第  页。'),
  table([[cell(para('法定代表人身份证正面') + para('')), cell(para('身份证号码：1234 （身份证复印件附后）'))]], 'TableGrid'),
  para('属于（请填写本项目采购文件中明确的所属行业）行业；'),
  para('我____________（姓名）系本单位员工。'),
  '<w:p><w:hyperlink w:anchor="x"><w:r><w:t>甲乙</w:t></w:r></w:hyperlink></w:p>',
  para('天津市XX项目'),
  para('附件2  声明函', '<w:pStyle w:val="1"/>'),
  para('本单位承诺所提供材料真实有效。'),
  sectPr(),
].join('');

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(workspace, relativePath), 'utf8'));
}

function documentXml(relativePath) {
  return new AdmZip(path.join(workspace, relativePath)).readAsText('word/document.xml');
}

function candidate(predicate, label) {
  const found = scan.candidates.filter(predicate);
  assert.equal(found.length, 1, `应恰好找到一个候选：${label}，实际 ${found.length} 个`);
  return found[0];
}

// 应用分类，返回效果正文。
async function apply(classification) {
  const result = await service.runJob({
    action: 'apply-template-fields',
    request: { input: SOURCE, output: OUTPUT, fields_output: FIELDS, ...classification },
    timeoutMs: 60000,
  });
  return fs.readFileSync(path.join(result.jobDir, 'template-preview.txt'), 'utf8');
}

async function applyError(classification) {
  try {
    await apply(classification);
  } catch (error) {
    return error.message;
  }
  assert.fail('应当报错');
}

async function scanFile(name, body, chapters) {
  samples.buildDocx(planDir, `${name}.docx`, body);
  fs.writeFileSync(path.join(planDir, `${name}.chapters.json`), JSON.stringify({ version: 1, chapters }), 'utf8');
  const result = await service.runJob({ action: 'scan-template-fields', request: { input: `technical-plan/${name}.docx` }, timeoutMs: 60000 });
  return {
    candidates: JSON.parse(fs.readFileSync(path.join(result.jobDir, 'template-field-candidates.json'), 'utf8')).candidates,
    text: fs.readFileSync(path.join(result.jobDir, 'template-text.txt'), 'utf8'),
  };
}

before(async () => {
  service = createOpenXmlHelperService({ app });
  samples.buildDocx(planDir, 'bid-template-source.docx', BODY);
  fs.writeFileSync(path.join(planDir, 'bid-template-source.chapters.json'), JSON.stringify({ version: 1, chapters: CHAPTERS }), 'utf8');
  const result = await service.runJob({ action: 'scan-template-fields', request: { input: SOURCE }, timeoutMs: 60000 });
  scan = JSON.parse(fs.readFileSync(path.join(result.jobDir, 'template-field-candidates.json'), 'utf8'));
  scan.text = fs.readFileSync(path.join(result.jobDir, 'template-text.txt'), 'utf8');
});

after(async () => {
  await service?.close();
  fs.rmSync(userData, { recursive: true, force: true });
});

// 规则候选的默认分类：两个下划线空位和附件说明作为字段，其余忽略。
function baseClassification() {
  const blank1 = candidate((item) => item.kind === 'text-placeholder' && item.context?.includes('兹证明'), '证明书姓名空位');
  const blank2 = candidate((item) => item.kind === 'text-placeholder' && item.context?.includes('系本单位员工'), '员工姓名空位');
  const note = candidate((item) => item.kind === 'attachment-note', '身份证复印件附后');
  const fields = [
    { candidate_id: blank1.candidate_id, name: '法定代表人姓名', subject: '法定代表人', fill_by: 'ai' },
    { candidate_id: blank2.candidate_id, name: '投标代表人姓名', subject: '投标代表人', fill_by: 'ai' },
    { candidate_id: note.candidate_id, name: '法定代表人身份证复印件', subject: '法定代表人', fill_by: 'ai' },
  ];
  const used = new Set(fields.map((item) => item.candidate_id));
  return { fields, ignored: scan.candidates.filter((item) => !used.has(item.candidate_id)).map((item) => item.candidate_id) };
}

const POSITIONS = [
  { id: 'p1', at: 'b1', op: 'insert', before: '任', after: '职务' },
  { id: 'p2', at: 'b1', op: 'insert', before: '项目编号：', after: '）' },
  { id: 'p3', at: 'b1', op: 'choose', text: '先生/女士', options: ['先生', '女士'] },
  { id: 'p4', at: 'b2', op: 'insert', before: '从业人员', after: '人' },
  { id: 'p5', at: 'b4.r1.c1.p1', op: 'attachment' },
  { id: 'p6', at: 'b5', op: 'span', text: '（请填写本项目采购文件中明确的所属行业）' },
  { id: 'p7', at: 'b8', op: 'span', text: 'XX项目' },
  { id: 'p8', at: 'b3', op: 'span', text: '␣␣' },
];

const POSITION_FIELDS = [
  { candidate_id: 'p1', name: '法定代表人职务', subject: '法定代表人', fill_by: 'ai' },
  { candidate_id: 'p2', name: '项目编号', subject: '本项目', fill_by: 'ai' },
  { candidate_id: 'p3', name: '法定代表人称谓', subject: '法定代表人', fill_by: 'ai' },
  { candidate_id: 'p4', name: '投标人从业人员人数', subject: '投标人', fill_by: 'ai' },
  { candidate_id: 'p5', name: '法定代表人身份证正面', subject: '法定代表人', fill_by: 'ai' },
  { candidate_id: 'p6', name: '本项目所属行业', subject: '本项目', fill_by: 'ai' },
  { candidate_id: 'p7', name: '项目名称', subject: '本项目', fill_by: 'ai' },
  { candidate_id: 'p8', name: '中小企业声明函所在页码', subject: '投标文件', fill_by: 'manual' },
];

const REMOVALS = [
  { at: 'b6', text: '（姓名）' },
  { at: 'b9', text: '附件2␣␣' },
];

function fullClassification(patch = {}) {
  const base = baseClassification();
  return {
    fields: [...base.fields, ...POSITION_FIELDS],
    ignored_candidate_ids: base.ignored,
    positions: POSITIONS,
    removals: REMOVALS,
    // 第二章标题带表单编号，按目录标题认定不出来，由 Agent 指定。
    headings: [{ chapter_id: 'n2', at: 'b9' }],
    ...patch,
  };
}

test('模版正文：定位号、候选标记、章节 id 与默认标题段、不可标记和书签段落；不再有括注、择一、空格和格式文字候选', () => {
  assert.match(scan.text, /^【章节 n1：法定代表人资格证明书】默认标题段：b0 法定代表人资格证明书$/m);
  assert.match(scan.text, /^【章节 n2：声明函】默认标题段：无$/m, '带编号的短标题认定不出来时为无，由 Agent 指定');
  assert.match(scan.text, /^b1 {2}兹证明，〔c_[0-9a-f]+：__________〕（先生\/女士）在我公司任职务/m);
  assert.match(scan.text, /^b3 {2}该声明函见投标文件第␣␣页。$/m);
  assert.match(scan.text, /^b2 {2}从业人员人，营业收入为万元。$/m, '带书签的段落应可写、不标〔不可标记〕');
  assert.match(scan.text, /^b7 {2}〔不可标记〕/m, '含超链接的段落不可写');
  assert.match(scan.text, /^b4\.r1\.c2\.p1 {2}身份证号码：1234 （身份证复印件附后）〔c_[0-9a-f]+〕$/m);
  assert.ok(!/^b4\.r1\.c1\.p2/m.test(scan.text), '空段落应省略');
  const kinds = new Set(scan.candidates.map((item) => item.kind));
  for (const kind of ['bracket-note', 'alternatives', 'space-gap', 'format-text', 'table-slot']) assert.ok(!kinds.has(kind), `不应再有 ${kind} 候选`);
});

test('只做可执行性校验：定位不唯一、找不到、补充位置没有字段、选项自拟、不可标记、去掉的文字找不到或与字段重叠、标题段无效', async () => {
  const ok = fullClassification();
  const message = async (patch) => applyError({ ...ok, ...patch });
  assert.match(await message({ positions: [...POSITIONS, { id: 'p9', at: 'b1', op: 'insert', after: '，' }] }), /p9：在 b1 中命中 3 处/);
  assert.match(await message({ positions: [...POSITIONS, { id: 'p9', at: 'b1', op: 'span', text: '不存在的文字' }] }), /p9：在 b1 中找不到/);
  assert.match(await message({ positions: [...POSITIONS, { id: 'p9', at: 'b8', op: 'insert', after: '天津' }] }), /补充位置没有对应字段.*p9/);
  assert.match(await message({ positions: POSITIONS.map((item) => (item.id === 'p3' ? { ...item, options: ['先生', '小姐'] } : item)) }), /p3：选项必须是 text 中原有的文字.*小姐/);
  assert.match(await message({ positions: [...POSITIONS, { id: 'p9', at: 'b7', op: 'insert', before: '甲' }] }), /p9：b7 标有〔不可标记〕/);
  assert.match(await message({ removals: [...REMOVALS, { at: 'b10', text: '不存在' }] }), /removals 第 3 项（b10）：在 b10 中找不到/);
  assert.match(await message({ removals: [...REMOVALS, { at: 'b5', text: '所属行业' }] }), /同一段内重叠/);
  assert.match(await message({
    removals: [...REMOVALS, { at: 'b0', text: '法定代表人', kind: 'heading-number' }],
    positions: [...POSITIONS, { id: 'p_overlap', at: 'b0', op: 'span', text: '法定代表人' }],
    fields: [...baseClassification().fields, ...POSITION_FIELDS, { candidate_id: 'p_overlap', name: '标题测试', subject: '投标人', fill_by: 'ai' }],
  }), /同一段内重叠/);
  assert.match(await message({ headings: [{ chapter_id: 'n9', at: null }] }), /chapter_id“n9”不是已确认目录的 id/);
  assert.match(await message({ headings: [{ chapter_id: 'n1', at: 'b10' }] }), /标题段 b10 不是该章的段落/);
  assert.match(await message({ headings: [{ chapter_id: 'n1', at: 'b4.r1.c1.p1' }] }), /必须是正文顶层段落/);
  assert.match(await message({ removals: [...REMOVALS, { at: 'b0', text: '法定代表人资格证明书' }], headings: [{ chapter_id: 'n1', at: 'b0' }] }), /文字全部被去掉了/);
  // 补充位置不需要时可以放入忽略。
  await apply({ ...ok, positions: [...POSITIONS, { id: 'p9', at: 'b8', op: 'insert', after: '天津' }], ignored_candidate_ids: [...ok.ignored_candidate_ids, 'p9'] });
  // 多类前置校验错误同轮汇总返回：补充位置锚点失败 + 补充位置同段重叠 + 扫描候选漏分类，同时不把解析失败的补充位置误报为无效候选。
  const firstScanned = ok.fields.find((item) => /^c_/.test(item.candidate_id));
  const combinedError = await message({
    fields: ok.fields.filter((item) => item.candidate_id !== firstScanned.candidate_id),
    positions: [
      ...POSITIONS,
      { id: 'p9', at: 'b1', op: 'span', text: '不存在的文字' },
      { id: 'p10', at: 'b8', op: 'attachment' },
      { id: 'p11', at: 'b8', op: 'attachment' },
    ],
  });
  assert.match(combinedError, /p9：在 b1 中找不到/);
  assert.match(combinedError, /p10 与 p11/);
  assert.match(combinedError, new RegExp(`尚未分类：${firstScanned.candidate_id}`));
  assert.doesNotMatch(combinedError, /无效候选：.*p9/);
});

test('写入：补充位置、去掉的原文、择一和附件位生成对应控件，标题段写书签，效果正文按分类显示，回填择一，截章去掉原文', async () => {
  const preview = await apply(fullClassification());
  assert.match(preview, /^【章节 n1：法定代表人资格证明书】标题段：b0 法定代表人资格证明书$/m);
  assert.match(preview, /^【章节 n2：声明函】标题段：b9 附件2␣␣声明函$/m);
  assert.match(preview, /^b1 {2}兹证明，【法定代表人姓名】（〔择一 法定代表人称谓：先生\/女士〕）在我公司任【法定代表人职务】职务，现进行项目的投标（项目编号：【项目编号】）/m);
  assert.match(preview, /^b5 {2}属于【本项目所属行业←（请填写本项目采购文件中明确的所属行业）】行业；$/m);
  assert.match(preview, /^b6 {2}我【投标代表人姓名】〔已去掉：（姓名）〕系本单位员工。$/m);
  assert.match(preview, /^b8 {2}天津市【项目名称←XX项目】$/m);
  assert.match(preview, /^b3 {2}该声明函见投标文件第【中小企业声明函所在页码】页。$/m);
  assert.match(preview, /^b9 {2}〔已去掉：附件2␣␣〕声明函$/m);
  assert.match(preview, /〔附件 法定代表人身份证正面〕/);

  const definitions = readJson(FIELDS);
  const byName = new Map(definitions.fields.map((item) => [item.name, item]));
  assert.equal(byName.get('法定代表人称谓').kind, 'select');
  assert.deepEqual(byName.get('法定代表人称谓').options, ['先生', '女士']);
  assert.equal(byName.get('法定代表人身份证正面').kind, 'attachment');
  assert.equal(byName.get('法定代表人身份证正面').table_id, 't4');
  assert.match(byName.get('法定代表人职务').context, /任【▢】职务/, '字段带原句');
  assert.deepEqual(definitions.chapters.map((item) => item.heading), [true, true]);

  const xml = documentXml(OUTPUT);
  for (const field of definitions.fields) {
    assert.equal(xml.split(`yibiao:field:${field.id}"`).length - 1, 1, `${field.name} 应恰好一个控件`);
  }
  assert.ok(xml.includes('yibiao:format:rm1') && xml.includes('yibiao:format:rm2'), '去掉的原文应包成格式文字控件');
  assert.ok(xml.includes('w:name="_YbH0"') && xml.includes('w:name="_YbH1"'), '标题段应写书签');
  assert.ok(!xml.includes('请填写本项目采购文件中明确的所属行业'), '作为字段的说明括注应被占位替换');
  assert.ok(xml.includes('先生/女士'), '择一写入时保留原文');

  await service.runJob({
    action: 'fill-template-fields',
    request: {
      input: OUTPUT,
      output: FILLED,
      values: [
        { id: byName.get('法定代表人称谓').id, option: '先生' },
        { id: byName.get('法定代表人职务').id, value: '总经理' },
      ],
    },
    timeoutMs: 60000,
  });
  const filled = documentXml(FILLED);
  assert.ok(!filled.includes('先生/女士'));
  assert.match(filled.replace(/<[^>]+>/g, ''), /（先生）在我公司任总经理职务/);

  const slice = async (id) => {
    const chapter = definitions.chapters.find((item) => item.id === id);
    const bytes = await service.createTemplateChapterDocx({ input: OUTPUT, startBlock: chapter.start_block, endBlock: chapter.end_block });
    return new AdmZip(Buffer.from(bytes)).readAsText('word/document.xml').replace(/<[^>]+>/g, '');
  };
  const first = await slice('n1');
  assert.ok(!first.includes('（姓名）') && first.includes('系本单位员工'), '截章应去掉要去掉的原文');
  const second = await slice('n2');
  assert.ok(!second.includes('附件2') && second.includes('声明函'), second);
});

test('标题段：指定其他段落、写 null 表示没有标题段；默认认定找不到时也记为没有标题段', async () => {
  await apply(fullClassification({ headings: [{ chapter_id: 'n1', at: 'b1' }, { chapter_id: 'n2', at: null }] }));
  const definitions = readJson(FIELDS);
  assert.deepEqual(definitions.chapters.map((item) => item.heading), [true, false]);
  const xml = documentXml(OUTPUT);
  assert.match(xml, /w:name="_YbH0"[\s\S]*?兹证明/, '指定的段落带标题书签');
  assert.ok(!xml.includes('w:name="_YbH1"'));

  const plain = await scanFile('heading-source', [
    para('致：某某公司'),
    para('本单位承诺。'),
    sectPr(),
  ].join(''), [{ id: 'h1', title: '承诺书', auto_fill: true, start_block: 0, end_block: 2 }]);
  assert.match(plain.text, /^【章节 h1：承诺书】默认标题段：无$/m, '正文段落不当作标题');

  const leadingNotes = await scanFile('heading-notes-source', [
    para('第一条填写说明。'),
    para('第二条填写说明。'),
    para('第三条填写说明。'),
    para('承诺书'),
    sectPr(),
  ].join(''), [{ id: 'h2', title: '承诺书', auto_fill: true, start_block: 0, end_block: 4 }]);
  assert.match(leadingNotes.text, /^【章节 h2：承诺书】默认标题段：无$/m, '排除句号说明句后不越过章首前 3 段把后文小标题误认作章标题');
});

// 规则和页码表：Agent 按全部行逐行决定原地填写（from）、照某行新增（like）或整表重建；新增行落在所照行所在的分段。
const { collectRuleTableSpecs, describeRuleBasis } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
const { checkRulePageResult } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');
const { buildRuleTableFills } = require('../electron/services/rulePageTables.cjs');
const { readTemplateLayout } = require('../electron/services/pi/piOpenXmlTool.cjs');

const NODE_A = '11111111-1111-4111-8111-111111111111';
const NODE_B = '22222222-2222-4222-8222-222222222222';
const NODE_C = '33333333-3333-4333-8333-333333333333';
const RULE_OUTLINE = [
  { id: NODE_A, title: '应答表', content_mode: 'rule-page', rule_basis: 'technical' },
  { id: NODE_B, title: '页码检索表', content_mode: 'rule-page', rule_basis: 'both' },
  { id: NODE_C, title: '服务方案', content_mode: 'ai-generate' },
];

// 行为字符串时是整行合并的分段行。
function tableN(rows) {
  const count = rows.find(Array.isArray).length;
  const width = Math.floor(9000 / count);
  const tc = (text, span = 1) => `<w:tc><w:tcPr><w:tcW w:w="${width * span}" w:type="dxa"/>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ''}</w:tcPr>${para(text)}</w:tc>`;
  return '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + `<w:tblGrid>${`<w:gridCol w:w="${width}"/>`.repeat(count)}</w:tblGrid>`
    + `${rows.map((cells) => `<w:tr>${Array.isArray(cells) ? cells.map((text) => tc(text)).join('') : tc(cells, count)}</w:tr>`).join('')}</w:tbl>`;
}

function tableRowsText(xml) {
  return [...xml.matchAll(/<w:tr[ >][\s\S]*?<\/w:tr>/g)].map((match) => [...match[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)]
    .map((item) => item[0].replace(/<[^>]+>/g, '')).join('|'));
}

test('应答依据：按目录标明的依据只给对应评分要求，缺失时明确只依据原文条款', () => {
  const references = { technical: '技术评分', business: '' };
  assert.equal(describeRuleBasis('technical', references), '本表应答技术部分，参考 材料/技术评分要求.md。');
  assert.equal(describeRuleBasis('business', references), '本表应答商务部分，本次没有商务评分要求，只依据招标原文条款。');
  assert.match(describeRuleBasis('both', references), /^本表同时应答技术和商务：技术条目参考 材料\/技术评分要求\.md；商务条目本次没有商务评分要求/);
  assert.match(describeRuleBasis(undefined, references), /未指定应答依据/);
});

test('规则表：分段表格新增行落在所照行的分段、照分段行新增分组行、按印好的行定位、空行删除而预印行保留；重建替换原表；新建表含分组行', async () => {
  const name = 'rule-source';
  const { candidates } = await scanFile(name, [
    para('应答表', '<w:pStyle w:val="1"/>'),
    tableN([
      ['序号', '招标要求', '投标应答', '页码'],
      ['1', '甲要求', '', ''],
      ['2', '乙要求', '', ''],
      '二、第二部分',
      ['序号', '招标要求', '投标应答', '备注'],
      ['', '', '', ''],
      ['', '', '', ''],
    ]),
    para('页码检索表', '<w:pStyle w:val="1"/>'),
    sectPr(),
  ].join(''), [
    { id: NODE_A, title: '应答表', auto_fill: true, rule_page: true, start_block: 0, end_block: 2 },
    { id: NODE_B, title: '页码检索表', auto_fill: true, rule_page: true, start_block: 2, end_block: 3 },
  ]);
  const cellOf = (row, column) => candidates.find((item) => item.table_id === 't1' && item.row_number === row && item.column_number === column);
  const fieldOf = (row, column, fieldName) => cellOf(row, column) && { candidate_id: cellOf(row, column).candidate_id, name: fieldName, subject: '招标条款', fill_by: 'rule' };
  const fields = [
    ...[2, 3].flatMap((row) => [fieldOf(row, 3, '投标应答'), fieldOf(row, 4, '页码')]),
    ...[6, 7].flatMap((row) => [fieldOf(row, 1, '序号'), fieldOf(row, 2, '招标要求'), fieldOf(row, 3, '投标应答'), fieldOf(row, 4, '备注')]),
  ].filter(Boolean);
  assert.ok(fields.length >= 10, `规则格候选不足：${fields.length}`);
  fields.push({ candidate_id: 'p1', name: '评分因素页码检索表', subject: '投标文件', fill_by: 'rule', instruction: '逐项列出评分因素和页码' });
  const used = new Set(fields.map((item) => item.candidate_id));
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: `technical-plan/${name}.docx`,
      output: 'technical-plan/rule-template.docx',
      fields_output: 'technical-plan/rule-fields.json',
      fields,
      ignored_candidate_ids: candidates.filter((item) => !used.has(item.candidate_id)).map((item) => item.candidate_id),
      positions: [{ id: 'p1', at: 'b2', op: 'table' }],
    },
    timeoutMs: 60000,
  });

  const template = readJson('technical-plan/rule-fields.json');
  const layout = await readTemplateLayout({ openXmlHelperService: service, input: 'technical-plan/rule-template.docx' });
  const scope = {
    template,
    chapters: template.chapters.map((chapter) => ({
      ...chapter,
      blocks: layout.blocks.filter((block) => block.index >= chapter.start_block && block.index < chapter.end_block),
    })),
  };
  const specs = collectRuleTableSpecs(scope, RULE_OUTLINE);
  const [list, slot] = specs;
  assert.equal(list.basis, 'technical');
  assert.equal(slot.basis, 'both');
  assert.equal(slot.kind, 'new');
  assert.equal(list.rows.length, 7, '列出表格全部行');
  assert.deepEqual(list.rows[1].cells.map((cell) => [cell.label, cell.fill]), [['序号', false], ['招标要求', false], ['投标应答', true], ['页码', true]]);
  assert.deepEqual(list.rows[3].cells.map((cell) => cell.label), ['第1格'], '分段行');
  assert.deepEqual(list.rows[5].cells.map((cell) => cell.label), ['序号', '招标要求', '投标应答', '备注'], '第二段按本段表头命名');
  assert.match(list.rows[1].cells[2].text, /［待填：投标应答］/);

  const check = (t1, t2 = { id: 'T2', columns: ['评分因素', '页码'], rows: [{ group: '一、技术部分' }, { values: { 评分因素: '价格', 页码: '{{页码:3}}' } }] }) => checkRulePageResult(JSON.stringify({
    tables: [{ id: 'T1', ...t1 }, t2],
    unresolved: [],
  }), specs, RULE_OUTLINE);
  const messages = (t1) => check(t1).issues.map((item) => item.message).join('；');
  assert.match(messages({ rows: [{ from: 2, like: 2, values: {} }] }), /须且只能写 from 或 like/);
  assert.match(messages({ rows: [{ from: 3, values: { 投标应答: 'a', 页码: 'b' } }, { from: 2, values: { 投标应答: 'a', 页码: 'b' } }] }), /没有按行号递增/);
  assert.match(messages({ rows: [{ like: 9, values: {} }] }), /模版表格只有 7 行/);
  assert.match(messages({ rows: [{ from: 2, values: { 页码: 'x' } }] }), /“投标应答”没有取值/);
  assert.match(messages({ rows: [{ from: 2, values: { 投标应答: 'a', 页码: 'b', 备注: 'c' } }] }), /第 2 行没有的格子：备注/);
  assert.match(messages({ rows: [{ group: '三' }] }), /不写 group/);
  assert.match(messages({ columns: ['a', 'b'], rows: [] }), /不写 columns/);

  const filledRows = async (t1) => {
    const result = check(t1);
    assert.deepEqual(result.issues, []);
    await service.runJob({
      action: 'fill-template-fields',
      request: {
        input: 'technical-plan/rule-template.docx',
        output: 'technical-plan/rule-filled.docx',
        values: [],
        rule_tables: buildRuleTableFills({ tables: result.value.tables }, RULE_OUTLINE),
      },
      timeoutMs: 60000,
    });
    return documentXml('technical-plan/rule-filled.docx');
  };
  const xml = await filledRows({ rows: [
    { from: 2, values: { 投标应答: '响应甲', 页码: '{{页码:3}}' } },
    { like: 2, values: { 序号: '2', 招标要求: '甲二要求', 投标应答: '响应甲二', 页码: '{{页码:3}}' } },
    { like: 6, values: { 序号: '1', 招标要求: '丙要求', 投标应答: '响应丙', 备注: '无' } },
    { like: 6, values: { 序号: '2', 招标要求: '丁要求', 投标应答: '响应丁', 备注: '无' } },
    { like: 4, values: { 第1格: '三、第三部分' } },
    { like: 6, values: { 序号: '1', 招标要求: '戊要求', 投标应答: '响应戊', 备注: '无' } },
  ] });
  assert.deepEqual(tableRowsText(xml), [
    '序号|招标要求|投标应答|页码',
    '1|甲要求|响应甲|〔页码：服务方案〕',
    '2|甲二要求|响应甲二|〔页码：服务方案〕',
    '2|乙要求|【待填写：投标应答】|【待填写：页码】',
    '二、第二部分',
    '序号|招标要求|投标应答|备注',
    '1|丙要求|响应丙|无',
    '2|丁要求|响应丁|无',
    '三、第三部分',
    '1|戊要求|响应戊|无',
    '评分因素|页码',
    '一、技术部分',
    '价格|〔页码：服务方案〕',
  ]);
  assert.match(xml, /<w:gridSpan w:val="2" ?\/>[\s\S]*?一、技术部分/, '新建表的分组行整行合并');
  const plain = xml.replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '');
  assert.ok(plain.indexOf('页码检索表') < plain.indexOf('评分因素'), '新建表格在标题段之后');

  // 印好的分段行和小表头写成不带 values 的 from 行定位，新增的分段排在它们之后；定位行不计入行数。
  const positioned = { rows: [
    { from: 2, values: { 投标应答: '响应甲', 页码: '{{页码:3}}' } },
    { from: 3, values: { 投标应答: '响应乙', 页码: '{{页码:3}}' } },
    { from: 4 },
    { from: 5 },
    { like: 4, values: { 第1格: '（一）第一小节' } },
    { like: 6, values: { 序号: '1', 招标要求: '丙要求', 投标应答: '响应丙', 备注: '无' } },
    { like: 4, values: { 第1格: '（二）第二小节' } },
    { like: 6, values: { 序号: '2', 招标要求: '丁要求', 投标应答: '响应丁', 备注: '无' } },
  ] };
  assert.equal(check(positioned).value.stats.row_count, 8, '两张表共 8 行，不含定位行');
  assert.deepEqual(tableRowsText(await filledRows(positioned)).slice(0, 10), [
    '序号|招标要求|投标应答|页码',
    '1|甲要求|响应甲|〔页码：服务方案〕',
    '2|乙要求|响应乙|〔页码：服务方案〕',
    '二、第二部分',
    '序号|招标要求|投标应答|备注',
    '（一）第一小节',
    '1|丙要求|响应丙|无',
    '（二）第二小节',
    '2|丁要求|响应丁|无',
    '评分因素|页码',
  ]);

  const rebuilt = await filledRows({ rebuild: true, columns: ['序号', '要求', '应答'], rows: [
    { group: '一、技术' },
    { values: { 序号: '1', 要求: '甲要求', 应答: '响应甲' } },
  ] });
  assert.deepEqual(tableRowsText(rebuilt).slice(0, 3), ['序号|要求|应答', '一、技术', '1|甲要求|响应甲'], '重建替换原表');
  assert.ok(!rebuilt.includes('乙要求'));
});

// 可重复条目：Agent 标出的段落条目按条编号、逐条填写，未使用的条目整本导出时删除。
const { groupFieldUnits, buildFieldsInput, buildFillUnits, buildConfirmedEntries } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');

test('可重复条目：字段按条编号并逐条填写，只校验能否执行；未使用的条目回填时标记、截章时删除', async () => {
  const name = 'repeat-source';
  const { candidates } = await scanFile(name, [
    para('中小企业声明函', '<w:pStyle w:val="1"/>'),
    para('本公司郑重声明，具体情况如下：'),
    para('1.__________（标的名称），承接企业为__________；'),
    para('2.__________（标的名称），承接企业为__________；'),
    para('以上企业不属于大企业的分支机构。'),
    table([[cell(para('甲')), cell(para('乙'))]], 'TableGrid'),
    sectPr(),
  ].join(''), [{ id: 'm1', title: '中小企业声明函', auto_fill: true, start_block: 0, end_block: 6 }]);
  const blanks = (prefix) => candidates.filter((item) => item.kind === 'text-placeholder' && item.context?.startsWith(prefix));
  const entryFields = [1, 2].flatMap((number) => {
    const [subjectBlank, companyBlank] = blanks(`${number}.`);
    assert.ok(subjectBlank && companyBlank, `第 ${number} 条应有两个空位`);
    return [
      { candidate_id: subjectBlank.candidate_id, name: '标的名称', subject: '采购标的', fill_by: 'ai' },
      { candidate_id: companyBlank.candidate_id, name: '标的承接企业名称', subject: '标的承接企业', fill_by: 'ai' },
    ];
  });
  const used = new Set(entryFields.map((item) => item.candidate_id));
  const applyRepeats = async (repeats) => {
    const result = await service.runJob({
      action: 'apply-template-fields',
      request: {
        input: `technical-plan/${name}.docx`,
        output: 'technical-plan/repeat-template.docx',
        fields_output: 'technical-plan/repeat-fields.json',
        fields: entryFields,
        ignored_candidate_ids: candidates.filter((item) => !used.has(item.candidate_id)).map((item) => item.candidate_id),
        repeats,
      },
      timeoutMs: 60000,
    });
    return fs.readFileSync(path.join(result.jobDir, 'template-preview.txt'), 'utf8');
  };
  const repeatError = async (repeats) => {
    try {
      await applyRepeats(repeats);
    } catch (error) {
      return error.message;
    }
    assert.fail('应当报错');
  };
  assert.match(await repeatError([{ entries: [{ from: 'b2' }] }]), /至少需要两条/);
  assert.match(await repeatError([{ entries: [{ from: 'b2', to: 'b5.r1.c1.p1' }, { from: 'b3' }] }]), /不在同一层级/);
  assert.match(await repeatError([{ entries: [{ from: 'b2', to: 'b3' }, { from: 'b3' }] }]), /范围重叠/);
  assert.match(await repeatError([{ entries: [{ from: 'b2' }, { from: 'b4' }] }]), /第 2 条 中没有选用的字段/);
  assert.match(await repeatError([{ entries: [{ from: 'b3' }, { from: 'b2' }] }, { entries: [{ from: 'b1' }, { from: 'b0' }] }]), /包含章节标题段/);

  const preview = await applyRepeats([{ entries: [{ from: 'b2' }, { from: 'b3' }] }]);
  assert.match(preview, /^b2 {2}〔条目 e1·第1条〕1\.【标的名称】/m);
  assert.match(preview, /^b3 {2}〔条目 e1·第2条〕2\.【标的名称】/m);
  assert.match(preview, /^b4 {2}以上企业/m, '条目外的段落不加前缀');

  const definitions = readJson('technical-plan/repeat-fields.json');
  assert.deepEqual(
    definitions.fields.map((field) => [field.name, field.table_id, field.row, field.entry]),
    [['标的名称', 'e1', 1, true], ['标的承接企业名称', 'e1', 1, true], ['标的名称', 'e1', 2, true], ['标的承接企业名称', 'e1', 2, true]],
  );
  const units = groupFieldUnits(definitions.fields);
  assert.equal(units.length, 4, '两条各自成为填写项');
  const input = buildFieldsInput(units);
  assert.deepEqual(input.fields, []);
  assert.deepEqual(input.tables.map((item) => [item.table_id, item.entries, item.rows]), [['e1', true, [1, 2]]]);

  const [first, second] = [1, 2].map((row) => definitions.fields.filter((field) => field.row === row));
  const chapter = definitions.chapters[0];
  const fillAndSlice = async (removeIds) => {
    await service.runJob({
      action: 'fill-template-fields',
      request: {
        input: 'technical-plan/repeat-template.docx',
        output: 'technical-plan/repeat-filled.docx',
        values: [
          { id: first[0].id, value: '运维服务' },
          { id: first[1].id, value: '甲公司' },
          ...second.map((field) => ({ id: field.id, blank: true })),
        ],
        remove_row_field_ids: removeIds,
      },
      timeoutMs: 60000,
    });
    const filled = documentXml('technical-plan/repeat-filled.docx');
    const bytes = await service.createTemplateChapterDocx({ input: 'technical-plan/repeat-filled.docx', startBlock: chapter.start_block, endBlock: chapter.end_block });
    return { filled, sliced: new AdmZip(Buffer.from(bytes)).readAsText('word/document.xml') };
  };
  const removed = await fillAndSlice(second.map((field) => field.id));
  assert.ok(removed.filled.includes('w:name="_YbR1_1"') && removed.filled.includes('w:name="_YbD1_2"'), '回填时只把未使用的条目改名为待删');
  const removedText = removed.sliced.replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '');
  assert.match(removedText, /1\.运维服务（标的名称），承接企业为甲公司；/);
  assert.ok(!removedText.includes('2.'), '未使用的条目在截章时删除');
  assert.ok(removedText.includes('以上企业不属于大企业的分支机构。'));
  assert.ok(!/_YbR|_YbD/.test(removed.sliced), '截章后不留条目书签');

  const kept = await fillAndSlice([]);
  assert.ok(!kept.filled.includes('_YbD'));
  assert.ok(kept.sliced.replace(/<[^>]+>/g, '').includes('2.'), '不在未使用列表中的条目保留');
});

// 金额联动：填写 Agent 声明同值和大写，程序只校验能否执行，确认弹窗按来源同步、换算大写。
const { checkBusinessTemplateFillResult } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');

test('金额联动：links 校验能否执行并记下联动，确认时保留联动；金额换算中文大写', async () => {
  const fields = [
    { id: 'f1', name: '投标总价', subject: '投标人', fill_by: 'ai', kind: 'text' },
    { id: 'f2', name: '投标总价大写', subject: '投标人', fill_by: 'ai', kind: 'text' },
    ...[2, 3].flatMap((row) => [
      { id: `s${row}`, name: '服务名称', subject: '报价项目', fill_by: 'ai', kind: 'text', table_id: 't1', row },
      { id: `p${row}`, name: '投标总价', subject: '报价项目', fill_by: 'ai', kind: 'text', table_id: 't1', row },
    ]),
  ];
  const units = groupFieldUnits(fields);
  const tableTotal = { table_id: 't1', row: 2, name: '投标总价' };
  const check = (patch) => checkBusinessTemplateFillResult(JSON.stringify({
    values: [],
    rows: [{ table_id: 't1', row: 2, values: [{ name: '服务名称', value: '运维服务' }] }],
    unresolved: [{ name: '投标总价', reason: '金额由投标人填写' }],
    links: [
      { target: tableTotal, source: { name: '投标总价' }, form: 'same' },
      { target: { name: '投标总价大写' }, source: { name: '投标总价' }, form: 'uppercase' },
    ],
    ...patch,
  }), units);
  const messages = (patch) => check(patch).issues.map((item) => item.message).join('；');

  const result = check({});
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.value.entries.p2, { link: { source: 'f1', form: 'same' }, unresolved_reason: '随“投标总价”填写' });
  assert.deepEqual(result.value.entries.f2, { link: { source: 'f1', form: 'uppercase' }, unresolved_reason: '按“投标总价”换算大写' });
  assert.deepEqual(result.value.entries.p3, { blank: true }, '未使用的行照常留空，不带联动');

  assert.match(messages({ unresolved: [{ name: '投标总价', reason: '金额' }, { name: '投标总价大写', reason: '金额' }] }), /已声明联动/);
  assert.match(messages({ links: [
    { target: { name: '投标总价大写' }, source: { name: '投标总价' }, form: 'uppercase' },
    { target: tableTotal, source: { name: '投标总价大写' }, form: 'same' },
  ] }), /是另一条 links 的 target/);
  assert.match(messages({ links: [{ target: { ...tableTotal, row: 3 }, source: { name: '投标总价' }, form: 'same' }] }), /第 3 行没有写入 rows/);
  assert.match(messages({ links: [{ target: { name: '投标总价' }, source: { name: '投标总价' }, form: 'same' }] }), /同一个位置/);

  // 来源已有取值时，同值联动一并写入。
  const copied = check({ values: [{ name: '投标总价', value: '100000' }], unresolved: [] });
  assert.deepEqual(copied.value.entries.p2, { link: { source: 'f1', form: 'same' }, value: '100000' });

  // 确认时联动随填写项保留，弹窗提交的计算值照常写入。
  const saved = fields.map((field) => ({ ...field, ...(result.value.entries[field.id] || {}) }));
  const unitKey = (id) => units.find((unit) => unit.field_ids.includes(id)).key;
  const confirmed = buildConfirmedEntries(saved, [
    { key: unitKey('f1'), value: '123456' },
    { key: unitKey('f2'), value: '壹拾贰万叁仟肆佰伍拾陆元整' },
  ]);
  assert.deepEqual(confirmed.f2, { value: '壹拾贰万叁仟肆佰伍拾陆元整', link: { source: 'f1', form: 'uppercase' } });
  assert.deepEqual(confirmed.p2, { unresolved_reason: '随“投标总价”填写', link: { source: 'f1', form: 'same' } });

  const { toChineseAmount } = await import(require('node:url').pathToFileURL(path.join(__dirname, '../src/features/technical-plan/services/amountUppercase.ts')).href);
  assert.equal(toChineseAmount('123456'), '壹拾贰万叁仟肆佰伍拾陆元整');
  assert.equal(toChineseAmount('￥1,234,567.89元'), '壹佰贰拾叁万肆仟伍佰陆拾柒元捌角玖分');
  assert.equal(toChineseAmount('10005'), '壹万零伍元整');
  assert.equal(toChineseAmount('100000'), '壹拾万元整');
  assert.equal(toChineseAmount('1010'), '壹仟零壹拾元整');
  assert.equal(toChineseAmount('50000300'), '伍仟万零叁佰元整');
  assert.equal(toChineseAmount('100000001'), '壹亿零壹元整');
  assert.equal(toChineseAmount('12.3'), '壹拾贰元叁角整');
  assert.equal(toChineseAmount('12.05'), '壹拾贰元零伍分');
  assert.equal(toChineseAmount('0.05'), '伍分');
  assert.equal(toChineseAmount('0'), '零元整');
  assert.equal(toChineseAmount('十二万'), null);
  assert.equal(toChineseAmount('1.234'), null);
});

// 商务生成模板：填写 Agent 写出招标文件要求但模版没有格式的内容，程序只校验能否执行，助手追加到底稿末尾，导出时插在所挂小节之后。
const { defaultExportFormat } = require('../electron/services/exportFormatDefaults.cjs');
const { appendGeneratedChapters } = require('../electron/services/pi/piOpenXmlTool.cjs');

test('商务生成模板：只校验能否执行，占位与已有字段同名时合为同一填写项、新名称须给值；助手追加到底稿末尾并能回填', async () => {
  const outline = [
    { id: 'n-perf', title: '业绩一览表', content_mode: 'template-fill' },
    { id: 'n-tech', title: '服务方案', content_mode: 'ai-generate' },
    { id: 'n-other', title: '其他资料', content_mode: 'template-fill' },
  ];
  const fields = [
    { id: 'f1', name: '投标人名称', subject: '投标人', fill_by: 'ai', kind: 'text' },
    { id: 'f2', name: '投标日期', subject: '投标人', fill_by: 'ai', kind: 'text' },
    { id: 'f3', name: '投标人代表签字', subject: '投标人代表', fill_by: 'manual', kind: 'text' },
  ];
  const scope = { fields, chapters: [{ id: 'n-perf', title: '业绩一览表' }, { id: 'n-other', title: '其他资料' }] };
  const base = { values: [{ name: '投标人名称', value: '甲公司' }], rows: [], unresolved: [{ name: '投标日期', reason: '开标日期未定' }] };
  const check = (patch) => checkBusinessTemplateFillResult(JSON.stringify({ ...base, ...patch }), buildFillUnits(fields), new Set(['img1']), outline, scope);
  const messages = (patch) => check(patch).issues.map((item) => item.message).join('；');
  const commitment = {
    mode: 'attach', after: '2', title: '某某承诺书', basis: '技术要求（二）',
    blocks: [{ text: '致：采购人' }, { text: '我公司承诺：详见第{{页码:1}}页' }, { text: '投标人名称（公章）：{{投标人名称}}' }, { text: '日期：{{投标日期}}' }, { text: '投标人代表签字：{{投标人代表签字}}' }],
  };
  const material = {
    mode: 'attach', after: '1', title: '某项目合同', basis: '评分标准', blocks: [{ attachment: '某项目合同扫描件' }],
    fields: [{ name: '某项目合同扫描件', subject: '某项目', kind: 'attachment', fill_by: 'ai' }],
  };
  const body = {
    mode: 'body', after: '3', basis: '投标须知', blocks: [{ text: '我公司提供以下资料：{{其他资料说明}}' }],
    fields: [{ name: '其他资料说明', subject: '投标人', kind: 'text', fill_by: 'ai' }],
  };

  // 新名称的字段与普通字段一样必须取值、列入 blank 或列入 unresolved。
  assert.match(messages({ generated: [material] }), /“某项目合同扫描件” 尚未填写、列入 blank 或列入 unresolved/);
  const result = check({
    generated: [commitment, material, body],
    values: [...base.values, { name: '某项目合同扫描件', image_id: 'img1' }, { name: '其他资料说明', value: '营业执照' }],
  });
  assert.deepEqual(result.issues, []);
  const { chapters, fields: generatedFields } = result.value.generated;
  assert.deepEqual(chapters.map((item) => [item.mode, item.after, item.title || null, item.section]), [
    ['attach', 'n-tech', '某某承诺书', '某某承诺书'],
    ['attach', 'n-perf', '某项目合同', '某项目合同'],
    ['body', 'n-other', null, '其他资料'],
  ]);
  assert.deepEqual(generatedFields.map((item) => [item.id, item.name, item.kind, item.fill_by]), [
    ['g0001', '投标人名称', 'text', 'ai'],
    ['g0002', '投标日期', 'text', 'ai'],
    ['g0003', '投标人代表签字', 'text', 'manual'],
    ['g0004', '某项目合同扫描件', 'attachment', 'ai'],
    ['g0005', '其他资料说明', 'text', 'ai'],
  ]);
  // 与模版同名的落款字段并入同一填写项：投标人名称随模版取值，投标日期随模版列入无法确定；人工字段不由 Agent 填写。
  assert.deepEqual(result.value.entries.g0001, { value: '甲公司' });
  assert.deepEqual(result.value.entries.g0002, { unresolved_reason: '开标日期未定' });
  assert.equal(result.value.entries.g0003, undefined);
  assert.deepEqual(result.value.entries.g0004, { image_id: 'img1' });
  assert.equal(chapters[0].blocks[1].segments[0].text, '我公司承诺：详见第{{YBPAGE:n-perf}}页');

  assert.match(messages({ generated: [{ ...material, after: '9' }] }), /after“9”不是 投标文件目录\.md 中的目录叶子编号/);
  assert.match(messages({ generated: [{ ...body, after: '2' }] }), /是 body，after“2”须是商务模版章节/);
  assert.match(messages({ generated: [{ ...commitment, title: undefined }] }), /是 attach，必须写 title/);
  assert.match(messages({ generated: [{ ...commitment, blocks: [{ text: '{{未定义}}' }] }] }), /“未定义”既不是模版中已有的字段，也没有在 fields 中定义/);
  assert.match(messages({ generated: [{ ...material, blocks: [{ attachment: '投标日期' }], fields: [] }] }), /attachment 只能引用附件字段/);

  // 补充校验：title_only 章节必须用 body（禁止 attach 另建子标题）、已有正文/字段章节禁止误用 body、人工填写章节禁止挂载 generated，且 buildChapterInputs 显式透出章节状态与非签章人工字段。
  const { buildChapterInputs, buildFieldsInput, isTitleOnlyChapter } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  const richOutline = [
    ...outline,
    { id: 'n-manual', title: '图纸分册', content_mode: 'manual-fill' },
    { id: 'n-qual', title: '资格证明汇总', content_mode: 'template-fill' },
  ];
  const richFields = [
    ...fields,
    { id: 'f4', name: '特殊人工资料', subject: '投标人', fill_by: 'manual', kind: 'attachment', section: '业绩一览表' },
    { id: 'f5', name: '法定代表人签字', subject: '法定代表人', fill_by: 'manual', kind: 'text', signature: true, section: '业绩一览表' },
    { id: 'f6', name: '投标人营业执照', subject: '投标人', fill_by: 'ai', kind: 'attachment', section: '业绩一览表' },
    { id: 'f7', name: '投标人营业执照', subject: '投标人', fill_by: 'ai', kind: 'attachment', section: '资格证明汇总' },
  ];
  const richChapters = [
    {
      id: 'n-perf',
      title: '业绩一览表',
      auto_fill: true,
      blocks: [
        { type: 'paragraph', segments: [{ text: '业绩一览表' }] },
        { type: 'paragraph', segments: [{ field_id: 'f4' }, { field_id: 'f5' }, { field_id: 'f6' }] },
      ],
    },
    {
      id: 'n-other',
      title: '其他资料',
      auto_fill: true,
      blocks: [{ type: 'paragraph', segments: [{ text: '其他资料' }] }],
    },
    {
      id: 'n-manual',
      title: '图纸分册',
      auto_fill: false,
      blocks: [{ type: 'paragraph', segments: [{ text: '图纸分册' }] }],
    },
    {
      id: 'n-qual',
      title: '资格证明汇总',
      auto_fill: true,
      blocks: [
        { type: 'paragraph', segments: [{ text: '资格证明汇总' }] },
        { type: 'paragraph', segments: [{ field_id: 'f7' }] },
      ],
    },
  ];
  assert.deepEqual(buildChapterInputs(richChapters, richOutline, richFields), [
    { number: '1', title: '业绩一览表', manual_fields: ['特殊人工资料'] },
    { number: '3', title: '其他资料', title_only: true },
    { number: '4', title: '图纸分册', auto_fill: false },
    { number: '5', title: '资格证明汇总' },
  ]);
  const fieldsInput = buildFieldsInput(buildFillUnits(richFields), []);
  const licenseInput = fieldsInput.fields.find((item) => item.name === '投标人营业执照');
  assert.deepEqual(licenseInput?.sections, ['业绩一览表', '资格证明汇总'], '跨章同名字段应透出全部所属章节');
  const richBaseValues = [...base.values, { name: '投标人营业执照', image_id: 'img1' }];
  const checkRich = (generatedItems, extraValues = []) => checkBusinessTemplateFillResult(
    JSON.stringify({ ...base, values: [...richBaseValues, ...extraValues], generated: generatedItems }),
    buildFillUnits(richFields),
    new Set(['img1']),
    richOutline,
    { fields: richFields, chapters: richChapters },
  ).issues.map((item) => item.message).join('；');
  assert.match(checkRich([{ ...material, after: '3' }], [{ name: '某项目合同扫描件', image_id: 'img1' }]), /title_only=true.*必须使用 mode="body".*禁止使用 mode="attach"/);
  assert.match(checkRich([{ ...body, after: '1' }], [{ name: '其他资料说明', value: '说明' }]), /已有正文或待填字段（非 title_only）/);
  assert.match(checkRich([{ ...material, after: '4' }], [{ name: '某项目合同扫描件', image_id: 'img1' }]), /人工填写章节.*不得向人工填写章节挂载 generated/);
  assert.match(
    checkRich([{ mode: 'attach', after: '5', title: '营业执照副本', basis: '资格要求', blocks: [{ attachment: '投标人营业执照' }] }]),
    /原模版中已有附件槽位.*请勿通过 generated 重复追加/,
  );
  assert.equal(checkRich([body], [{ name: '其他资料说明', value: '营业执照' }]), '');

  // 真实 OpenXmlHelper 版式读取：独立标题原编号段（heading-number）与导出必删填写说明段（removals）不计入正文，章节仍判为 title_only=true。
  const { candidates: taxCandidates } = await scanFile('title-only-format-source', [
    para('附件2-3'),
    para('第三节 依法缴纳税收证明', '<w:pStyle w:val="1"/>'),
    para('（注：此处粘贴近半年纳税证明复印件并加盖公章）'),
    para(''),
    sectPr(),
  ].join(''), [{ id: 't-tax', title: '依法缴纳税收证明', auto_fill: true, start_block: 0, end_block: 4 }]);
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: 'technical-plan/title-only-format-source.docx',
      output: 'technical-plan/title-only-format-template.docx',
      fields_output: 'technical-plan/title-only-format-fields.json',
      fields: [],
      ignored_candidate_ids: taxCandidates.map((item) => item.candidate_id),
      headings: [{ chapter_id: 't-tax', at: 'b1' }],
      removals: [
        { at: 'b0', text: '附件2-3', kind: 'heading-number' },
        { at: 'b2', text: '（注：此处粘贴近半年纳税证明复印件并加盖公章）' },
      ],
    },
    timeoutMs: 60000,
  });
  const taxLayout = await readTemplateLayout({ openXmlHelperService: service, input: 'technical-plan/title-only-format-template.docx' });
  const taxText = taxLayout.blocks.flatMap((block) => (block.segments || []).map((seg) => seg.text || '')).join('\n');
  assert.ok(!taxText.includes('此处粘贴近半年纳税证明'), '导出必删格式说明不再出现在版式块中');
  assert.equal(isTitleOnlyChapter(taxLayout.blocks), true, '仅含独立标题编号段、标题段和待删格式说明段的章节应判为 title_only=true');

  // 助手追加到底稿末尾：提取章节块号不变，标题段带标题书签，签章标记和原句由助手补齐，之后可按字段 ID 回填。
  samples.buildDocx(planDir, 'generated-blank.docx', [para('业绩一览表'), para('正文'), sectPr()].join(''));
  const appended = await appendGeneratedChapters({
    openXmlHelperService: service,
    input: 'technical-plan/generated-blank.docx',
    output: 'technical-plan/generated-base.docx',
    chapters: chapters.map(({ id, title, blocks }) => ({ id, ...(title ? { title } : {}), blocks })),
    fields: generatedFields.map(({ generated: _generated, ...field }) => field),
  });
  assert.deepEqual(appended.chapters.map((item) => [item.start_block, item.end_block]), [[2, 8], [8, 10], [10, 11]]);
  const appendedFields = new Map(appended.fields.map((field) => [field.id, field]));
  assert.equal(appendedFields.get('g0003').signature, true);
  assert.equal(appendedFields.get('g0002').context, '日期：【▢】');
  const xml = documentXml('technical-plan/generated-base.docx');
  assert.equal((xml.match(/yibiao:field:g\d{4}/g) || []).length, 5);
  assert.match(xml, /w:name="_YbHg0"/);
  await service.runJob({
    action: 'fill-template-fields',
    request: { input: 'technical-plan/generated-base.docx', output: 'technical-plan/generated-filled.docx', values: [{ id: 'g0001', value: '甲公司' }] },
    timeoutMs: 60000,
  });
  assert.match(documentXml('technical-plan/generated-filled.docx'), /投标人名称（公章）：[\s\S]*?甲公司/);
});

test('整本导出分页：商务生成模板附在商务章节和技术小节之后另起一页、作为只有标题章节的正文紧接其后，之后的商务章节另起一页；一级标题另起页全文生效', async () => {
  // 投标书章末、资格证明书章首各有一个只承载分页的段落（模版的“附件N”去掉后留下的），声明函章首是表格；
  // 其他资料只有标题，章末有预留空段和分页段；末尾三章是商务生成模板。
  const pageBreak = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
  samples.buildDocx(planDir, 'page-break-source.docx', [
    para('投标书'), para('投标书正文'), pageBreak,
    para('授权书'), para('授权书正文'),
    pageBreak, para('资格证明书'), para('资格证明书正文'),
    table([[cell(para('声明函内容')), cell(para(''))]]), para('声明函'),
    para('其他资料'), para(''), para(''), pageBreak,
    para('投标书附件'), para('附件内容'),
    para('其他资料正文'),
    para('项目经理证书'), para('证书扫描件'),
    sectPr(),
  ].join(''));
  const chapters = [
    { id: 'b1', title: '投标书', auto_fill: true, start_block: 0, end_block: 3 },
    { id: 'b2', title: '授权书', auto_fill: true, start_block: 3, end_block: 5 },
    { id: 'b3', title: '资格证明书', auto_fill: true, start_block: 5, end_block: 8 },
    { id: 'b4', title: '声明函', auto_fill: true, start_block: 8, end_block: 10 },
    { id: 'b5', title: '其他资料', auto_fill: true, start_block: 10, end_block: 14 },
    { id: 'g1', title: '投标书附件', auto_fill: true, start_block: 14, end_block: 16, generated: { mode: 'attach', after: 'b1' } },
    { id: 'g2', title: '其他资料', auto_fill: true, start_block: 16, end_block: 17, generated: { mode: 'body', after: 'b5' } },
    { id: 'g3', title: '项目经理证书', auto_fill: true, start_block: 17, end_block: 19, generated: { mode: 'attach', after: 'tech' } },
  ];
  const chapter = (id, title, { level = 1, generated, page = 'business' } = {}) => `<section data-yb-business-chapter="${id}" data-yb-business-level="${level}" data-yb-business-title="${title}" data-yb-anchor-start="" data-yb-anchor-end=""${generated ? ` data-yb-generated="${generated}"` : ''} data-yb-export-template="false" data-yb-export-page-template="${page}"></section>`;
  const html = [
    chapter('b1', '投标书'),
    chapter('g1', '投标书附件', { level: 2, generated: 'attach' }),
    chapter('b2', '授权书'),
    chapter('b3', '资格证明书'),
    chapter('b4', '声明函'),
    chapter('b5', '其他资料'),
    chapter('g2', '其他资料', { generated: 'body' }),
    '<section data-yb-export-template="false" data-yb-export-page-template="false"><h1>服务方案</h1><p>技术正文</p></section>',
    chapter('g3', '项目经理证书', { level: 2, generated: 'attach', page: 'false' }),
    '<section data-yb-export-template="false" data-yb-export-page-template="false"><h1>附录一</h1><p>正文</p><h1>附录二</h1><p>正文</p></section>',
  ].join('\n');
  const render = async (level1PageBreak) => {
    const format = { ...defaultExportFormat, heading_level1_page_break_before: level1PageBreak };
    const converted = await service.createRestrictedHtmlDocx(html, format, {
      copyAssets: true,
      wholeDocument: true,
      businessTemplate: { input: 'technical-plan/page-break-source.docx', chapters },
    });
    const xml = new AdmZip(Buffer.from(converted.bytes)).readAsText('word/document.xml');
    const paragraphs = [...xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((match) => match[0]);
    const text = (paragraph) => [...paragraph.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((match) => match[1]).join('');
    const index = (value) => paragraphs.findIndex((paragraph) => text(paragraph) === value);
    const find = (value) => paragraphs[index(value)];
    const breakBefore = (value) => find(value).includes('<w:pageBreakBefore />');
    // 声明函表格前一段是不是段前分页的空段。
    const tableStart = xml.indexOf('<w:tbl>', xml.indexOf('授权书正文'));
    const beforeTable = xml.slice(xml.lastIndexOf('<w:p', tableStart), tableStart);
    return { paragraphs, index, find, breakBefore, tableBreak: beforeTable.includes('<w:pageBreakBefore />') && !/<w:t[ >]/.test(beforeTable) };
  };

  const off = await render(false);
  assert.ok(off.breakBefore('投标书附件'), '附在商务章节后的生成模板另起一页');
  assert.match(off.find('投标书附件'), /<w:outlineLvl w:val="1" \/>/, '生成模板标题比所挂章节低一级');
  assert.ok(off.breakBefore('授权书'), '生成模板之后的商务章节另起一页');
  assert.ok(!off.breakBefore('资格证明书'), '开关关闭时不加段前分页');
  assert.match(off.paragraphs[off.index('资格证明书') - 1], /<w:br w:type="page" \/>/, '保留模版自带的分页段');
  assert.ok(!off.tableBreak);
  assert.equal(off.index('其他资料正文') - 1, off.index('其他资料'), '只有标题的章节去掉章末空段，生成正文紧接标题');
  assert.ok(!off.breakBefore('其他资料正文'));
  assert.doesNotMatch(off.find('其他资料'), /<w:br w:type="page" \/>/);
  assert.match(off.find('其他资料正文'), /<w:outlineLvl w:val="9" \/>/, '作为正文的生成模板不写标题级别');
  assert.ok(off.breakBefore('项目经理证书'), '附在技术小节后的生成模板另起一页');
  assert.match(off.find('项目经理证书'), /<w:outlineLvl w:val="1" \/>/);
  assert.ok(!off.breakBefore('附录二'));

  const on = await render(true);
  assert.ok(!on.breakBefore('投标书'), '页面组首章不加段前分页');
  assert.ok(on.breakBefore('授权书'));
  assert.ok(on.breakBefore('资格证明书'), '商务一级章节另起一页');
  assert.equal(on.paragraphs[on.index('资格证明书') - 1].includes('<w:br w:type="page" />'), false, '章首的分页段已去掉，不与段前分页叠加');
  assert.ok(on.tableBreak, '章首是表格时前插分页空段');
  assert.ok(!on.breakBefore('服务方案'), '页面组首段不分页');
  assert.ok(on.breakBefore('附录二'), '样式范围外的一级标题同样另起一页');

  // 方案 B 专项回归：所有商务章节末尾的连续空回车/纯空格段与尾部硬分页在导出时一律清除（保留章节内部排版空行），前章末尾硬分页转为下一章段前分页且不产生空白尾页；表格已插图单元格自动清除预留空回车段。
  samples.buildDocx(planDir, 'trailing-blank-source.docx', [
    para('投标文件封面'), para(''), para(''), para('项目名称：测试'), para(''), para('  　 '),
    para('无重大违法记录声明'), para('声明正文'), para(''), para(''), para('落款日期'), para(''), para(''), para('   '), pageBreak,
    para('法定代表人身份证明'), para('证明正文'), para(''), para(''), pageBreak,
    sectPr(),
  ].join(''));
  const trailingChapters = [
    { id: 'tb1', title: '投标文件封面', auto_fill: true, start_block: 0, end_block: 6 },
    { id: 'tb2', title: '无重大违法记录声明', auto_fill: true, start_block: 6, end_block: 15 },
    { id: 'tb3', title: '法定代表人身份证明', auto_fill: true, start_block: 15, end_block: 20 },
  ];
  const trailingHtml = [
    chapter('tb1', '投标文件封面'),
    chapter('tb2', '无重大违法记录声明'),
    chapter('tb3', '法定代表人身份证明'),
  ].join('\n');
  for (const breakOnLevel1 of [false, true]) {
    const convertedTrailing = await service.createRestrictedHtmlDocx(
      trailingHtml,
      { ...defaultExportFormat, heading_level1_page_break_before: breakOnLevel1 },
      {
        copyAssets: true,
        wholeDocument: true,
        businessTemplate: { input: 'technical-plan/trailing-blank-source.docx', chapters: trailingChapters },
      },
    );
    const trailingXml = new AdmZip(Buffer.from(convertedTrailing.bytes)).readAsText('word/document.xml');
    const trailingParas = [...trailingXml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((match) => match[0]);
    const pText = (p) => [...p.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join('');
    const pTexts = trailingParas.map(pText);
    assert.deepEqual(pTexts, [
      '投标文件封面', '', '', '项目名称：测试',
      '无重大违法记录声明', '声明正文', '', '', '落款日期',
      '法定代表人身份证明', '证明正文',
    ], `level1PageBreak=${breakOnLevel1} 时应保留章节内部空行并清除全部章节尾部空段`);
    assert.doesNotMatch(trailingXml, /<w:br w:type="page" ?\/>/, '尾部硬分页符已全部收敛消除，不留空白尾页');
    const tb3Heading = trailingParas.find((p) => pText(p) === '法定代表人身份证明');
    assert.ok(tb3Heading?.includes('<w:pageBreakBefore />'), '前章末尾原本的换页意图转为下一章段前分页');
  }

  // 表格单元格插入图片后清除同格内预留撑高的纯空白回车段，未插图单元格保持原样。
  const { candidates: idCardCandidates } = await scanFile('cell-image-blanks-source', [
    para('身份证明', '<w:pStyle w:val="1"/>'),
    table([[
      cell(para('法定代表人身份证正面') + para('') + para('') + para('   ') + para('')),
      cell(para('法定代表人身份证背面') + para('') + para('') + para('')),
    ]], 'TableGrid'),
    sectPr(),
  ].join(''), [{ id: 'id1', title: '身份证明', auto_fill: true, start_block: 0, end_block: 2 }]);
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: 'technical-plan/cell-image-blanks-source.docx',
      output: 'technical-plan/cell-image-blanks-template.docx',
      fields_output: 'technical-plan/cell-image-blanks-fields.json',
      fields: [
        { candidate_id: 'p_front', name: '身份证正面', subject: '法定代表人', fill_by: 'ai' },
        { candidate_id: 'p_back', name: '身份证背面', subject: '法定代表人', fill_by: 'ai' },
      ],
      ignored_candidate_ids: idCardCandidates.map((item) => item.candidate_id),
      positions: [
        { id: 'p_front', at: 'b1.r1.c1.p1', op: 'attachment' },
        { id: 'p_back', at: 'b1.r1.c2.p1', op: 'attachment' },
      ],
    },
    timeoutMs: 60000,
  });
  const onePixelPng = path.join(planDir, 'one-pixel-id.png');
  fs.writeFileSync(onePixelPng, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  const idFieldMap = new Map(readJson('technical-plan/cell-image-blanks-fields.json').fields.map((item) => [item.name, item.id]));
  await service.runJob({
    action: 'fill-template-fields',
    request: {
      input: 'technical-plan/cell-image-blanks-template.docx',
      output: 'technical-plan/cell-image-blanks-filled.docx',
      values: [{ id: idFieldMap.get('身份证正面'), image: 'technical-plan/one-pixel-id.png' }],
    },
    timeoutMs: 60000,
  });
  const idFilledXml = documentXml('technical-plan/cell-image-blanks-filled.docx');
  assertWordStructure(idFilledXml, '插图单元格去空行');
  const [leftCellXml, rightCellXml] = [...idFilledXml.matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((match) => match[0]);
  assert.equal((leftCellXml.match(/<w:p[ >]/g) || []).length, 2, '已插入图片的左格应只保留标题段与图片段，清除预留空回车');
  assert.equal((rightCellXml.match(/<w:p[ >]/g) || []).length, 4, '未插入图片的右格保留原有预留空回车与待填写占位段');
});

test('标题样式遵循模板样式范围，按模板统一标题序号独立控制商务模版编号与标题原编号保留', async () => {
  const { candidates } = await scanFile('heading-style-source', [
    para([run('投标文件', '<w:sz w:val="52"/>')], '<w:jc w:val="center"/>'),
    para('封面正文'),
    para('附件1：授权书', '<w:ind w:firstLine="420"/>'),
    para('（按招标文件格式填写）'),
    para('授权书正文：____'),
    sectPr(),
  ].join(''), [
    { id: 'c0', title: '投标文件封面', auto_fill: true, start_block: 0, end_block: 2 },
    { id: 'c1', title: '授权书', auto_fill: true, start_block: 2, end_block: 5 },
  ]);
  const blank = candidates.find((item) => item.kind === 'text-placeholder');
  assert.ok(blank, '扫描到授权书正文空位');
  const applied = await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: 'technical-plan/heading-style-source.docx',
      output: 'technical-plan/heading-style-template.docx',
      fields_output: 'technical-plan/heading-style-fields.json',
      fields: [{ candidate_id: blank.candidate_id, name: '授权内容', subject: '投标人', fill_by: 'ai' }],
      ignored_candidate_ids: [],
      removals: [
        { at: 'b2', text: '附件1：', kind: 'heading-number' },
        { at: 'b3', text: '（按招标文件格式填写）' },
      ],
    },
  });
  const preview = fs.readFileSync(path.join(applied.jobDir, 'template-preview.txt'), 'utf8');
  assert.match(preview, /〔标题原编号：附件1：〕/, '效果正文区分显示标题原编号');
  assert.match(preview, /〔已去掉：（按招标文件格式填写）〕/, '效果正文正常显示普通格式移除');
  const chapters = JSON.parse(fs.readFileSync(path.join(planDir, 'heading-style-fields.json'), 'utf8')).chapters;

  // 单章预览去掉普通格式说明，保留标题原编号并解壳。
  const sliced = await service.runJob({
    action: 'slice-template-chapter',
    request: {
      input: 'technical-plan/heading-style-template.docx',
      start_block: chapters[1].start_block,
      end_block: chapters[1].end_block,
    },
  });
  const slicedXml = new AdmZip(path.join(sliced.jobDir, 'chapter.docx')).readAsText('word/document.xml');
  assert.match(slicedXml, /附件1：/, '单章预览保留标题原编号');
  assert.doesNotMatch(slicedXml, /yibiao:heading-number:/, '单章预览解壳不留标题原编号控件');
  assert.doesNotMatch(slicedXml, /按招标文件格式填写/, '单章预览仍去掉普通格式说明');

  const format = {
    ...defaultExportFormat,
    headings: defaultExportFormat.headings.map((heading, index) => (index === 0
      ? { ...heading, font: '楷体', size: '三号', alignment: '左对齐', bold: true, text_color: '#FF0000', spacing_before_pt: 24, first_line_indent_chars: 2, numbering_format: 'custom', numbering_template: '第{zh}章' }
      : heading)),
  };
  const renderCase = async ({ useTemplate, unifyNumber }) => {
    const chapter = (id, title, number) => `<section data-yb-business-chapter="${id}" data-yb-business-level="1" data-yb-business-title="${title}"${number ? ` data-yb-outline-number="${number}"` : (id === 'c0' ? ' data-yb-front-page="true"' : '')} data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="${useTemplate}" data-yb-export-page-template="business"></section>`;
    const html = [
      chapter('c0', '投标文件封面', ''),
      chapter('c1', '授权书', unifyNumber ? '2' : ''),
      `<section data-yb-export-template="${useTemplate}" data-yb-export-page-template="${useTemplate}"><h1 data-yb-outline-number="3">附录</h1><p>正文</p></section>`,
    ].join('\n');
    const converted = await service.createRestrictedHtmlDocx(html, format, {
      copyAssets: true,
      wholeDocument: true,
      businessTemplate: { input: 'technical-plan/heading-style-template.docx', chapters },
    });
    const zip = new AdmZip(Buffer.from(converted.bytes));
    const docXml = zip.readAsText('word/document.xml');
    const paragraphs = [...docXml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((match) => match[0]);
    const find = (value) => paragraphs.find((paragraph) => [...paragraph.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((match) => match[1]).join('') === value);
    const styled = (paragraph) => Boolean(paragraph) && paragraph.includes('w:eastAsia="楷体"') && /<w:color w:val="FF0000" ?\/>/.test(paragraph);
    return { zip, docXml, find, styled };
  };

  // 1. 仅技术方案 + 开启统一标题序号：商务保留原模板标题外观，但去掉原编号并套用导出模板编号。
  const aiOnlyUnified = await renderCase({ useTemplate: false, unifyNumber: true });
  const aiOnlyTitle = aiOnlyUnified.find('第二章 授权书');
  assert.ok(aiOnlyTitle, '仅技术方案且开启统一序号时，去掉原标题编号并按模板编号');
  assert.ok(!aiOnlyUnified.styled(aiOnlyTitle), '仅技术方案时，商务标题外观保留原模版不套用导出模板');
  assert.doesNotMatch(aiOnlyUnified.docXml, /按招标文件格式填写/, '普通格式说明始终去掉');
  const aiOnlyAppendix = aiOnlyUnified.find('第三章 附录');
  assert.ok(aiOnlyAppendix && !aiOnlyUnified.styled(aiOnlyAppendix), '样式范围外程序标题保持基础外观，但编号格式仍与模板一致');
  assert.doesNotMatch(aiOnlyUnified.zip.readAsText('word/styles.xml'), /楷体/, '基础默认标题样式不混入模板外观');

  // 2. 整个文件 + 开启统一标题序号：商务标题同时套用模板外观与编号，前置页仍保持原样。
  const docUnified = await renderCase({ useTemplate: true, unifyNumber: true });
  const docTitle = docUnified.find('第二章 授权书');
  assert.ok(docTitle && docUnified.styled(docTitle) && /<w:sz w:val="32" ?\/>/.test(docTitle) && /<w:b ?\/>/.test(docTitle), '整个文件时商务标题套用一级标题外观');
  assert.match(docTitle, /<w:jc w:val="left" ?\/>/);
  assert.match(docTitle, /w:before="480"/);
  assert.match(docTitle, /<w:ind w:firstLine="420" ?\/>/, '首行缩进保留模版原样');
  assert.ok(!docUnified.styled(docUnified.find('投标文件')), '前置页封面标题始终保持模版原样');

  // 3. 仅技术方案 + 关闭统一标题序号：商务保留原模板标题和原编号且解壳，后续章节顺延为第三章。
  const aiOnlyOriginal = await renderCase({ useTemplate: false, unifyNumber: false });
  const originalTitle = aiOnlyOriginal.find('附件1：授权书');
  assert.ok(originalTitle, '关闭统一序号时保留招标原模板标题与原编号');
  assert.ok(!aiOnlyOriginal.styled(originalTitle), '仅技术方案下商务标题外观保持原模版');
  assert.doesNotMatch(aiOnlyOriginal.docXml, /yibiao:heading-number:/, '保留原编号时已解壳，不残留内容控件');
  assert.doesNotMatch(aiOnlyOriginal.docXml, /按招标文件格式填写/, '关闭统一序号时普通格式说明仍去掉');
  assert.ok(aiOnlyOriginal.find('第三章 附录'), '关闭统一序号后，其余章节编号按整本目录顺延');

  // 4. 整个文件 + 关闭统一标题序号：商务保留原编号，同时套用导出模板标题外观。
  const docOriginal = await renderCase({ useTemplate: true, unifyNumber: false });
  const docOriginalTitle = docOriginal.find('附件1：授权书');
  assert.ok(docOriginalTitle && docOriginal.styled(docOriginalTitle), '整个文件且关闭统一序号时，保留原编号但套用模板标题外观');
});

test('回填不改取值文字：后文是另一个标签时只补空格，取值与后文重复的字由填写 Agent 按原句处理', async () => {
  const name = 'fit-source';
  const { candidates } = await scanFile(name, [
    para('单位信息', '<w:pStyle w:val="1"/>'),
    para('单位名称：____公司地址：____'),
    para('参加____项目（项目编号：____）'),
    sectPr(),
  ].join(''), [{ id: 'f1', title: '单位信息', auto_fill: true, start_block: 0, end_block: 3 }]);
  const blanks = candidates.filter((item) => item.kind === 'text-placeholder');
  assert.equal(blanks.length, 4);
  const names = ['单位名称', '单位地址', '项目名称', '项目编号'];
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: `technical-plan/${name}.docx`,
      output: 'technical-plan/fit-template.docx',
      fields_output: 'technical-plan/fit-fields.json',
      fields: blanks.map((item, index) => ({ candidate_id: item.candidate_id, name: names[index], subject: '投标人', fill_by: 'ai' })),
      ignored_candidate_ids: candidates.filter((item) => !blanks.includes(item)).map((item) => item.candidate_id),
    },
    timeoutMs: 60000,
  });
  const ids = new Map(readJson('technical-plan/fit-fields.json').fields.map((item) => [item.name, item.id]));
  await service.runJob({
    action: 'fill-template-fields',
    request: {
      input: 'technical-plan/fit-template.docx',
      output: 'technical-plan/fit-filled.docx',
      values: [
        { id: ids.get('单位名称'), value: '北京建设公司' },
        { id: ids.get('单位地址'), value: '北京市朝阳区' },
        { id: ids.get('项目名称'), value: '某某运维' },
        { id: ids.get('项目编号'), value: 'ZX-1' },
      ],
    },
    timeoutMs: 60000,
  });
  const text = documentXml('technical-plan/fit-filled.docx').replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '');
  assert.ok(text.includes('单位名称：北京建设公司　　公司地址：北京市朝阳区'), text);
  assert.ok(text.includes('参加某某运维项目（项目编号：ZX-1）'), text);
});

test('制表符和分页段落可写入且保留断点；去掉的章末附件编号在截章时去掉', async () => {
  const name = 'mark-source';
  const { candidates: list, text } = await scanFile(name, [
    para('授权书', '<w:pStyle w:val="1"/>'),
    '<w:p><w:r><w:t xml:space="preserve">职务：</w:t><w:tab/><w:t>____</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>投标人名称：____</w:t><w:br w:type="page"/><w:t>附件4</w:t></w:r></w:p>',
    sectPr(),
  ].join(''), [{ id: 'm1', title: '授权书', auto_fill: true, start_block: 0, end_block: 3 }]);
  assert.match(text, /^b1 {2}职务：⇥〔c_[0-9a-f]+：____〕$/m);
  assert.match(text, /^b2 {2}投标人名称：〔c_[0-9a-f]+：____〕⏎附件4$/m);
  const duty = list.find((item) => item.context?.includes('职务'));
  const bidder = list.find((item) => item.context?.includes('投标人名称'));
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: `technical-plan/${name}.docx`,
      output: 'technical-plan/mark-template.docx',
      fields_output: 'technical-plan/mark-fields.json',
      fields: [
        { candidate_id: duty.candidate_id, name: '法定代表人职务', subject: '法定代表人', fill_by: 'ai' },
        { candidate_id: bidder.candidate_id, name: '投标人名称', subject: '投标人', fill_by: 'ai' },
      ],
      ignored_candidate_ids: list.filter((item) => item !== duty && item !== bidder).map((item) => item.candidate_id),
      removals: [{ at: 'b2', text: '附件4' }],
    },
    timeoutMs: 60000,
  });
  const template = readJson('technical-plan/mark-fields.json');
  const ids = new Map(template.fields.map((item) => [item.name, item.id]));
  await service.runJob({
    action: 'fill-template-fields',
    request: {
      input: 'technical-plan/mark-template.docx',
      output: 'technical-plan/mark-filled.docx',
      values: [{ id: ids.get('法定代表人职务'), value: '总经理' }, { id: ids.get('投标人名称'), value: '北京建设公司' }],
    },
    timeoutMs: 60000,
  });
  const xml = documentXml('technical-plan/mark-filled.docx');
  const dutyParagraph = xml.match(/<w:p>(?:(?!<\/w:p>).)*总经理(?:(?!<\/w:p>).)*<\/w:p>/s)?.[0] || '';
  const tab = dutyParagraph.search(/<w:tab ?\/>/);
  assert.ok(tab >= 0 && tab < dutyParagraph.indexOf('总经理'), '制表符保留在值之前');
  const bidderParagraph = xml.match(/<w:p>(?:(?!<\/w:p>).)*北京建设公司(?:(?!<\/w:p>).)*<\/w:p>/s)?.[0] || '';
  const pageBreak = bidderParagraph.search(/<w:br w:type="page" ?\/>/);
  assert.ok(pageBreak > bidderParagraph.indexOf('北京建设公司') && pageBreak < bidderParagraph.indexOf('附件4'), '分页保留在值之后、附件4之前');
  const chapter = template.chapters[0];
  const bytes = await service.createTemplateChapterDocx({ input: 'technical-plan/mark-filled.docx', startBlock: chapter.start_block, endBlock: chapter.end_block });
  const sliced = new AdmZip(Buffer.from(bytes)).readAsText('word/document.xml').replace(/<[^>]+>/g, '');
  assert.ok(sliced.includes('投标人名称：北京建设公司') && !sliced.includes('附件4'), sliced);
});

test('锚点：连续空格和下划线不论写几个都按整段匹配，仍须段内唯一；回填后不残留空位', async () => {
  const name = 'anchor-source';
  const { candidates, text } = await scanFile(name, [
    para('投标书', '<w:pStyle w:val="1"/>'),
    para(`项目名称：${' '.repeat(25)}项目`),
    para(`日期：${' '.repeat(7)}年${' '.repeat(6)}月${' '.repeat(6)}日`),
    para('参加______单位的______项目'),
    para(`电话：${' '.repeat(8)}传真：`),
    sectPr(),
  ].join(''), [{ id: 'a1', title: '投标书', auto_fill: true, start_block: 0, end_block: 5 }]);
  assert.match(text, /^b1 {2}项目名称：␣{25}项目$/m, '模版正文仍按实际个数显示空位');
  const request = (positions) => ({
    input: `technical-plan/${name}.docx`,
    output: 'technical-plan/anchor-template.docx',
    fields_output: 'technical-plan/anchor-fields.json',
    fields: [
      { candidate_id: 'p1', name: '项目名称', subject: '本项目', fill_by: 'ai' },
      { candidate_id: 'p2', name: '投标日期', subject: '投标人', fill_by: 'ai' },
      { candidate_id: 'p3', name: '项目名称', subject: '本项目', fill_by: 'ai' },
      { candidate_id: 'p4', name: '投标人电话', subject: '投标人', fill_by: 'ai' },
    ],
    ignored_candidate_ids: candidates.map((item) => item.candidate_id),
    positions,
  });
  const positions = [
    { id: 'p1', at: 'b1', op: 'span', text: '␣项目' },
    // 个数写错也按整段匹配。
    { id: 'p2', at: 'b2', op: 'span', text: '␣年␣␣月␣日' },
    { id: 'p3', at: 'b3', op: 'span', text: '_项目' },
    { id: 'p4', at: 'b4', op: 'insert', before: '电话：␣' },
  ];
  const ambiguous = await service.runJob({
    action: 'apply-template-fields',
    request: request(positions.map((item) => (item.id === 'p3' ? { ...item, text: '_' } : item))),
    timeoutMs: 60000,
  }).then(() => '', (error) => error.message);
  assert.match(ambiguous, /p3：在 b3 中命中 2 处/);

  const result = await service.runJob({ action: 'apply-template-fields', request: request(positions), timeoutMs: 60000 });
  const preview = fs.readFileSync(path.join(result.jobDir, 'template-preview.txt'), 'utf8');
  assert.match(preview, /^b1 {2}项目名称：【项目名称←␣{25}项目】$/m);
  assert.match(preview, /^b2 {2}日期：【投标日期←␣{7}年␣{6}月␣{6}日】$/m);
  assert.match(preview, /^b3 {2}参加______单位的【项目名称←______项目】$/m);
  assert.match(preview, /^b4 {2}电话：␣{8}【投标人电话】传真：$/m, '插入点落在整段空白之后');

  const values = { 项目名称: '某某运维项目', 投标日期: '2026年11月5日' };
  await service.runJob({
    action: 'fill-template-fields',
    request: {
      input: 'technical-plan/anchor-template.docx',
      output: 'technical-plan/anchor-filled.docx',
      values: readJson('technical-plan/anchor-fields.json').fields
        .filter((item) => values[item.name])
        .map((item) => ({ id: item.id, value: values[item.name] })),
    },
    timeoutMs: 60000,
  });
  const filled = documentXml('technical-plan/anchor-filled.docx').replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '');
  assert.ok(filled.includes('项目名称：某某运维项目\n'), filled);
  assert.ok(filled.includes('日期：2026年11月5日\n'), filled);
  assert.ok(filled.includes('参加______单位的某某运维项目\n'), filled);
});

test('分组校验：候选带章节 id；按 scope_chapter_ids 只要求本组候选归类、拒绝其他章节的内容，效果正文只写本组', async () => {
  const name = 'scope-source';
  const { candidates } = await scanFile(name, [
    para('授权书', '<w:pStyle w:val="1"/>'),
    para('被授权人：____'),
    para('承诺书', '<w:pStyle w:val="1"/>'),
    para('承诺单位：____'),
    para('联系人：____'),
    sectPr(),
  ].join(''), [
    { id: 's1', title: '授权书', auto_fill: true, start_block: 0, end_block: 2 },
    { id: 's2', title: '承诺书', auto_fill: true, start_block: 2, end_block: 5 },
  ]);
  const first = candidates.filter((item) => item.chapter_id === 's1');
  const second = candidates.filter((item) => item.chapter_id === 's2');
  assert.ok(first.length >= 1 && second.length >= 2, JSON.stringify(candidates));
  const unit = second.find((item) => item.context?.includes('承诺单位'));
  const contact = second.find((item) => item.context?.includes('联系人'));
  const run = (patch) => service.runJob({
    action: 'apply-template-fields',
    request: {
      input: `technical-plan/${name}.docx`,
      output: 'technical-plan/bid-template-groups/g2/bid-template.docx',
      fields_output: 'technical-plan/bid-template-groups/g2/bid-template-fields.json',
      scope_chapter_ids: ['s2'],
      fields: [
        { candidate_id: unit.candidate_id, name: '承诺单位名称', subject: '投标人', fill_by: 'ai' },
        { candidate_id: contact.candidate_id, name: '投标人联系人', subject: '投标人', fill_by: 'ai' },
      ],
      ignored_candidate_ids: second.filter((item) => item !== unit && item !== contact).map((item) => item.candidate_id),
      ...patch,
    },
    timeoutMs: 60000,
  });
  const failure = (patch) => run(patch).then(() => '', (error) => error.message);

  const result = await run({});
  const preview = fs.readFileSync(path.join(result.jobDir, 'template-preview.txt'), 'utf8');
  assert.match(preview, /^【章节 s2：承诺书】/m);
  assert.ok(!preview.includes('【章节 s1'), '效果正文只写本组章节');
  assert.match(preview, /承诺单位：【承诺单位名称】/);

  assert.match(await failure({ fields: [{ candidate_id: unit.candidate_id, name: '承诺单位名称', subject: '投标人', fill_by: 'ai' }] }), /尚未分类/);
  assert.match(await failure({
    fields: [
      { candidate_id: unit.candidate_id, name: '承诺单位名称', subject: '投标人', fill_by: 'ai' },
      { candidate_id: contact.candidate_id, name: '投标人联系人', subject: '投标人', fill_by: 'ai' },
      { candidate_id: first[0].candidate_id, name: '被授权人姓名', subject: '被授权人', fill_by: 'ai' },
    ],
  }), /不属于本组章节/);
  assert.match(await failure({ positions: [{ id: 'p1', at: 'b0', op: 'insert', after: '授权书' }] }), /不在本组章节内/);
  assert.match(await failure({ headings: [{ chapter_id: 's1', at: null }] }), /不在本组章节内/);
  assert.match(await failure({ scope_chapter_ids: ['s9'] }), /scope_chapter_ids 无效/);
});

test('分组提取走通（假 Agent）：程序抽章扫描、按章节分组并发、各组按范围确认、合并时改名冲突、统稿清单校验失败后修正、程序全文写入；并发上限为 1 时由一个 Agent 写入', async () => {
  const { createPiOpenXmlTool } = require('../electron/services/pi/piOpenXmlTool.cjs');
  const { runTemplateExtractionTask } = require('../electron/services/templateExtractionTask.cjs');
  const blanks = (label, count) => Array.from({ length: count }, (_, index) => para(`${label}${index + 1}：____`));
  // 原件三章：前两章各 20 个空位，第三章 2 个，按候选数分成两组。
  samples.buildDocx(planDir, 'flow-tender.docx', [
    para('投标书', '<w:pStyle w:val="1"/>'), para('投标人名称：____'), ...blanks('事项', 19),
    para('授权书', '<w:pStyle w:val="1"/>'), para('投标人名称：____'), ...blanks('条款', 19),
    para('承诺书', '<w:pStyle w:val="1"/>'), para('投标人名称：____'), para('日期：____'),
    sectPr(),
  ].join(''));
  const items = [
    { id: 'f1', title: '投标书', path: '投标书', auto_fill: true, source: { start: 0, end: 21 } },
    { id: 'f2', title: '授权书', path: '授权书', auto_fill: true, source: { start: 21, end: 42 } },
    { id: 'f3', title: '承诺书', path: '承诺书', auto_fill: true, source: { start: 42, end: 45 } },
  ];
  const planFile = (name) => path.join(planDir, name);
  const store = {
    listTenderSourceDocxRelativePaths: () => ['technical-plan/flow-tender.docx'],
    resolveTenderSourceDocxPath: () => ['technical-plan/flow-tender.docx'],
    loadTechnicalPlan: () => ({ projectOverview: '测试项目' }),
    getBidTemplateSourcePath: () => planFile('flow-source.docx'),
    getBidTemplateSourceRelativePath: () => 'technical-plan/flow-source.docx',
    getBidTemplatePath: () => planFile('flow-template.docx'),
    getBidTemplateRelativePath: () => 'technical-plan/flow-template.docx',
    getBidTemplateFieldsPath: () => planFile('flow-fields.json'),
    getBidTemplateFieldsRelativePath: () => 'technical-plan/flow-fields.json',
    hasBidTemplate: () => fs.existsSync(planFile('flow-template.docx')) && fs.existsSync(planFile('flow-fields.json')),
    clearBidTemplate: () => {
      for (const name of ['flow-source.docx', 'flow-source.chapters.json', 'flow-template.docx', 'flow-fields.json']) fs.rmSync(planFile(name), { force: true });
    },
  };
  // 假 Agent：按原句标签命名，第二组的“投标人名称”主体不同以制造跨组冲突；应用并确认后按业务校验返回结果。
  const Type = new Proxy({}, { get: () => (...args) => ({ args }) });
  const tasks = [];
  const persistent = [];
  const agentService = {
    updatePersistentTask(key, state) { persistent.push(`update:${state.status}`); },
    deletePersistentTask() { persistent.push('delete'); },
    async runTask(payload) {
      tasks.push(payload.title);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), '假Agent-'));
      for (const file of payload.files) fs.writeFileSync(path.join(dir, file.path), file.content, 'utf8');
      const tool = createPiOpenXmlTool({ workspaceDir: dir, Type, ...payload.open_xml_tool });
      {
        const { candidates } = JSON.parse(fs.readFileSync(path.join(dir, '投标模版字段候选.json'), 'utf8'));
        const fields = new Map();
        for (const candidate of candidates) {
          const label = candidate.context.split('：')[0];
          const key = label === '投标人名称' ? label : `${label}-${candidate.chapter_id}`;
          const subject = label !== '投标人名称' ? '本项目' : payload.title.includes('第 2/') ? '承诺人' : '投标人';
          if (!fields.has(key)) fields.set(key, { name: key, subject, fill_by: 'ai', candidate_ids: [] });
          fields.get(key).candidate_ids.push(candidate.candidate_id);
        }
        fs.writeFileSync(path.join(dir, '投标模版字段分类.json'), JSON.stringify({ fields: [...fields.values()], ignored_candidate_ids: [] }), 'utf8');
      }
      const applyResult = await tool.execute('1', { action: 'apply-template-fields', fields_file: '投标模版字段分类.json' });
      const applyPayload = JSON.parse(applyResult.content[0].text);
      assert.ok(typeof applyPayload.preview_text === 'string' && applyPayload.preview_text.length > 0, '直接内联返回效果正文');
      assert.equal(applyResult.details.preview_inlined, true);
      if (payload.title.includes('组）')) {
        assert.ok(!payload.files.some((file) => file.path === '投标模版正文.txt'), '分组工作区不再挂载整本模版全文');
        assert.ok(typeof payload.workspace_instructions === 'string' && payload.workspace_instructions.includes('分组分类公共规则'));
      }
      await tool.execute('2', { action: 'confirm-template-fields' });
      const report = await payload.validateOutput(
        { output_content: fs.readFileSync(path.join(dir, payload.output_file), 'utf8') },
        { readFile: async (file) => fs.readFileSync(path.join(dir, file), 'utf8') },
      );
      assert.deepEqual(report.issues, [], `${payload.title}：${JSON.stringify(report.issues)}`);
      return { task_id: payload.task_id, session_id: 's', validation_result: report.value };
    },
  };
  // 假统稿：第一次漏掉冲突，校验报错后按修复消息给出能执行的清单。
  const namingIssues = [];
  const aiService = (limit) => ({
    getTextQueueStatus: () => ({ limit }),
    async collectJsonResponse(request) {
      assert.match(request.messages[0].content, /投标人名称：投标人名称〔第2组〕/);
      const invalid = { changes: [{ from: ['投标人名称'], name: '投标人名称' }] };
      try {
        request.validator(invalid);
      } catch (error) {
        namingIssues.push(error.message);
        const repair = request.repairMessagesBuilder({ invalidContent: JSON.stringify(invalid), issues: [error.message] });
        assert.equal(repair[1].role, 'assistant');
      }
      const plan = { changes: [{ from: ['投标人名称', '投标人名称〔第2组〕'], name: '投标人名称', subject: '投标人' }] };
      request.validator(plan);
      return plan;
    },
  });
  const extract = (limit) => runTemplateExtractionTask({
    agentService,
    aiService: aiService(limit),
    workspaceStore: store,
    openXmlHelperService: service,
    taskId: 'flow',
    items,
  });

  const result = await extract(4);
  assert.deepEqual(tasks, ['投标模版分类（第 1/2 组）', '投标模版分类（第 2/2 组）']);
  assert.equal(namingIssues.length, 1);
  assert.match(namingIssues[0], /仍带组号.*投标人名称〔第2组〕/);
  assert.deepEqual(persistent, ['delete'], '多组时不建持久 Session，只清掉上次的');
  const definitions = readJson('technical-plan/flow-fields.json');
  assert.deepEqual(definitions.chapters.map((item) => item.id), ['f1', 'f2', 'f3']);
  assert.equal(result.field_count, definitions.fields.length);
  const names = new Set(definitions.fields.map((item) => item.name));
  assert.ok(names.has('投标人名称') && ![...names].some((name) => name.includes('〔第')), [...names].join('、'));
  assert.equal(definitions.fields.filter((item) => item.name === '投标人名称').length, 3, '三章的投标人名称合成一个字段');
  assert.ok(!fs.existsSync(planFile('bid-template-groups')), '分组临时目录已删除');

  tasks.length = 0;
  persistent.length = 0;
  const single = await extract(1);
  assert.deepEqual(tasks, ['投标模版提取']);
  assert.deepEqual(persistent, ['update:success']);
  assert.equal(single.field_count, readJson('technical-plan/flow-fields.json').fields.length);

  // 分组诊断返回 guide 时：保留已完成分组，仅重跑失败分组并把诊断说明带入提示词。
  const guidedRuns = [];
  const diagCalls = [];
  let failGroup2Once = true;
  const guidedAgentService = {
    deletePersistentTask() {},
    async diagnoseFailure(options) {
      diagCalls.push(options);
      assert.equal(options.allowGuide, true);
      assert.equal(options.toolCall.sameErrorFailures, 3);
      assert.equal(options.toolCall.recentErrors.length, 3);
      return {
        action: 'guide',
        diagnosis: { category: 'guide', cause: '第 2 组漏分类了一个候选', guidance: '补齐漏掉的候选后重新应用并确认' },
      };
    },
    async runTask(payload) {
      guidedRuns.push({ title: payload.title, prompt: payload.prompt });
      if (payload.title.includes('第 2/2 组') && failGroup2Once) {
        failGroup2Once = false;
        const err = new Error('候选分类未通过：尚未分类：c_demo');
        err.diagnosisContext = {
          toolName: 'openxml',
          params: { action: 'apply-template-fields' },
          consecutiveFailures: 3,
          sameErrorFailures: 3,
          recentErrors: ['错误1', '错误2', '候选分类未通过：尚未分类：c_demo'],
          workspaceDir: path.join(planDir, 'nonexistent-workspace'),
        };
        throw err;
      }
      return agentService.runTask(payload);
    },
  };
  await runTemplateExtractionTask({
    agentService: guidedAgentService,
    aiService: aiService(4),
    workspaceStore: store,
    openXmlHelperService: service,
    taskId: 'flow-guide',
    items,
  });
  assert.equal(diagCalls.length, 1);
  assert.equal(guidedRuns.filter((item) => item.title.includes('第 2/2 组')).length, 2, '第 2 组带指导重跑一次');
  const retryGroup2 = guidedRuns.filter((item) => item.title.includes('第 2/2 组'))[1];
  assert.match(retryGroup2.prompt, /补齐漏掉的候选后重新应用并确认/);

  // 边界修正增量重跑：第 1 章末尾误含下一章的独立附件号段落，修正后第 3 章（第 2 组）未变动直接平移复用，不重跑第 3 章。
  samples.buildDocx(planDir, 'flow-boundary.docx', [
    para('投标书', '<w:pStyle w:val="1"/>'), para('投标人名称：____'), ...blanks('事项', 34),
    para('附件二'),
    para('授权书', '<w:pStyle w:val="1"/>'), para('投标人名称：____'), ...blanks('条款', 34),
    para('承诺书', '<w:pStyle w:val="1"/>'), para('投标人名称：____'), ...blanks('承诺', 34),
    sectPr(),
  ].join(''));
  const boundaryItems = [
    { id: 'b1', title: '投标书', path: '投标书', auto_fill: true, source: { start: 0, end: 37 } },
    { id: 'b2', title: '授权书', path: '授权书', auto_fill: true, source: { start: 37, end: 73 } },
    { id: 'b3', title: '承诺书', path: '承诺书', auto_fill: true, source: { start: 73, end: 109 } },
  ];
  const boundaryStore = {
    ...store,
    listTenderSourceDocxRelativePaths: () => ['technical-plan/flow-boundary.docx'],
    resolveTenderSourceDocxPath: () => ['technical-plan/flow-boundary.docx'],
  };
  const boundaryRuns = [];
  let reportedOnce = false;
  const boundaryAgentService = {
    deletePersistentTask() {},
    async runTask(payload) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), '假边界Agent-'));
      for (const file of payload.files) fs.writeFileSync(path.join(dir, file.path), file.content, 'utf8');
      const tool = createPiOpenXmlTool({ workspaceDir: dir, Type, ...payload.open_xml_tool });
      if (payload.title === '投标模版抽章') {
        assert.match(payload.prompt, /不得照搬.*原有的 source/);
        await tool.execute('loc', {
          action: 'extract-chapters',
          chapters: [
            { id: 'b1', title: '投标书', startBlock: 0, endBlock: 36 },
            { id: 'b2', title: '授权书', startBlock: 36, endBlock: 73 },
            { id: 'b3', title: '承诺书', startBlock: 73, endBlock: 109 },
          ],
        });
        return { task_id: payload.task_id, session_id: 'loc', validation_result: true };
      }
      const { candidates } = JSON.parse(fs.readFileSync(path.join(dir, '投标模版字段候选.json'), 'utf8'));
      const chapterSet = [...new Set(candidates.map((item) => item.chapter_id))];
      boundaryRuns.push({ title: payload.title, chapters: chapterSet });
      const fields = new Map();
      for (const candidate of candidates) {
        const label = candidate.context.split('：')[0];
        const key = label === '投标人名称' ? label : `${label}-${candidate.chapter_id}`;
        if (!fields.has(key)) fields.set(key, { name: key, subject: '投标人', fill_by: 'ai', candidate_ids: [] });
        fields.get(key).candidate_ids.push(candidate.candidate_id);
      }
      const boundaryIssues = (!reportedOnce && chapterSet.includes('b1'))
        ? [{ chapter_id: 'b1', problem: '末尾的附件二属于下一章授权书' }]
        : [];
      if (boundaryIssues.length) reportedOnce = true;
      fs.writeFileSync(path.join(dir, '投标模版字段分类.json'), JSON.stringify({
        fields: [...fields.values()],
        ignored_candidate_ids: [],
        ...(boundaryIssues.length ? { boundary_issues: boundaryIssues } : {}),
      }), 'utf8');
      await tool.execute('1', { action: 'apply-template-fields', fields_file: '投标模版字段分类.json' });
      await tool.execute('2', { action: 'confirm-template-fields' });
      const report = await payload.validateOutput({ output_content: fs.readFileSync(path.join(dir, payload.output_file), 'utf8') });
      assert.deepEqual(report.issues, []);
      return { task_id: payload.task_id, session_id: 's', validation_result: report.value };
    },
  };
  const simpleNamingAi = {
    getTextQueueStatus: () => ({ limit: 4 }),
    async collectJsonResponse(request) {
      const plan = { changes: [] };
      request.validator(plan);
      return plan;
    },
  };
  const boundaryResult = await runTemplateExtractionTask({
    agentService: boundaryAgentService,
    aiService: simpleNamingAi,
    workspaceStore: boundaryStore,
    openXmlHelperService: service,
    taskId: 'flow-boundary',
    items: boundaryItems,
  });
  // 第 1 轮跑了 b1、b2、b3 三组；第 2 轮未变动的 b3 直接复用，仅重跑边界变化的 b1、b2。
  assert.equal(boundaryRuns.filter((run) => run.chapters.includes('b3')).length, 1, '未变动的第 3 章不重跑');
  assert.equal(boundaryRuns.filter((run) => run.chapters.includes('b1')).length, 2, '边界变化的第 1 章重跑一次');
  assert.equal(boundaryRuns.filter((run) => run.chapters.includes('b2')).length, 2, '相邻边界变化的第 2 章重跑一次');
  assert.equal(boundaryResult.field_count, 105);

  // 分组模式（scoped=true）下若单章效果正文超过 40,000 字符上限，工具结果不再直接塞入 preview_text，但仍写出文件供分段读取。
  const hugeDir = fs.mkdtempSync(path.join(os.tmpdir(), '超长分组预览-'));
  const hugeText = '超长技术参数预印条款文字'.repeat(3600);
  samples.buildDocx(planDir, 'huge-group-source.docx', [
    para('大表章节', '<w:pStyle w:val="1"/>'),
    para(hugeText),
    para('响应人：____'),
    sectPr(),
  ].join(''));
  fs.writeFileSync(
    planFile('huge-group-source.chapters.json'),
    JSON.stringify({ version: 1, chapters: [{ id: 'hg1', title: '大表章节', auto_fill: true, start_block: 0, end_block: 3 }] }),
    'utf8',
  );
  const { candidateData: hugeCand } = await service.runJob({
    action: 'scan-template-fields',
    request: { input: 'technical-plan/huge-group-source.docx' },
  }).then((res) => ({
    candidateData: JSON.parse(fs.readFileSync(path.join(res.jobDir, 'template-field-candidates.json'), 'utf8')),
  }));
  fs.writeFileSync(path.join(hugeDir, '投标模版字段分类.json'), JSON.stringify({
    fields: [{ name: '响应人名称', subject: '响应人', fill_by: 'ai', candidate_ids: [hugeCand.candidates[0].candidate_id] }],
    ignored_candidate_ids: [],
  }), 'utf8');
  const hugeTool = createPiOpenXmlTool({
    workspaceDir: hugeDir,
    Type,
    openXmlHelperService: service,
    listBusinessSources: () => ['technical-plan/huge-group-source.docx'],
    resolveAgentSources: () => ['technical-plan/huge-group-source.docx'],
    bidTemplateSourcePath: planFile('huge-group-source.docx'),
    bidTemplateSourceRelativePath: 'technical-plan/huge-group-source.docx',
    bidTemplatePath: planFile('huge-group-out.docx'),
    bidTemplateRelativePath: 'technical-plan/huge-group-out.docx',
    bidTemplateFieldsPath: planFile('huge-group-fields.json'),
    bidTemplateFieldsRelativePath: 'technical-plan/huge-group-fields.json',
    templateChapters: [{ id: 'hg1', title: '大表章节', auto_fill: true }],
    actions: ['apply-template-fields', 'confirm-template-fields'],
    scopeChapterIds: ['hg1'],
  });
  const hugeApply = await hugeTool.execute('1', { action: 'apply-template-fields', fields_file: '投标模版字段分类.json' });
  const hugePayload = JSON.parse(hugeApply.content[0].text);
  assert.equal(hugePayload.preview_text, undefined, '分组模式下超过 40,000 字符的效果正文不塞进工具结果');
  assert.equal(hugeApply.details.preview_inlined, false);
  assert.ok(fs.existsSync(path.join(hugeDir, '投标模版效果.txt')), '效果正文文件仍正常落盘供分段读取');
});

// 结构规则回归：单元格里唯一的段落整段是格式文字时，截章和整本导出都要留下这个段落（Word 要求单元格以段落结尾），书签不只剩一半。
function assertWordStructure(xml, label) {
  for (const [cellXml] of xml.matchAll(/<w:tc>(?:(?!<w:tc>)[\s\S])*?<\/w:tc>/g)) {
    assert.match(cellXml, /<\/w:p>(?:\s*<w:bookmarkEnd [^>]*\/>)*\s*<\/w:tc>$/, `${label}：单元格须以段落结尾：${cellXml.slice(0, 200)}`);
  }
  const ids = (pattern) => new Set([...xml.matchAll(pattern)].map((match) => match[1]));
  const starts = ids(/<w:bookmarkStart\b[^>]*\bw:id="([^"]+)"/g);
  const ends = ids(/<w:bookmarkEnd\b[^>]*\bw:id="([^"]+)"/g);
  assert.deepEqual([...starts].filter((id) => !ends.has(id)), [], `${label}：书签只有起点`);
  assert.deepEqual([...ends].filter((id) => !starts.has(id)), [], `${label}：书签只有终点`);
}

test('结构规则：单元格唯一段落整段是格式文字时，截章和整本导出都保留空段落，书签不丢一半', async () => {
  const name = 'cell-format-source';
  const { candidates: list } = await scanFile(name, [
    para('投标响应表', '<w:pStyle w:val="1"/>'),
    table([[
      cell(`<w:p><w:bookmarkStart w:id="5" w:name="_Toc500"/>${run('按招标文件规定填写')}<w:bookmarkEnd w:id="5"/></w:p>`),
      cell(para('投标人：____')),
    ]], 'TableGrid'),
    para('表后说明'),
    sectPr(),
  ].join(''), [{ id: 'r1', title: '投标响应表', auto_fill: true, start_block: 0, end_block: 3 }]);
  const blank = list.find((item) => item.context?.includes('投标人'));
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: `technical-plan/${name}.docx`,
      output: 'technical-plan/cell-format-template.docx',
      fields_output: 'technical-plan/cell-format-fields.json',
      fields: [{ candidate_id: blank.candidate_id, name: '投标人名称', subject: '投标人', fill_by: 'ai' }],
      ignored_candidate_ids: list.filter((item) => item !== blank).map((item) => item.candidate_id),
      removals: [{ at: 'b1.r1.c1.p1', text: '按招标文件规定填写' }],
    },
    timeoutMs: 60000,
  });
  const template = readJson('technical-plan/cell-format-fields.json');
  const chapter = template.chapters[0];
  const bytes = await service.createTemplateChapterDocx({ input: 'technical-plan/cell-format-template.docx', startBlock: chapter.start_block, endBlock: chapter.end_block });
  const sliced = new AdmZip(Buffer.from(bytes)).readAsText('word/document.xml');
  assert.ok(!sliced.includes('按招标文件规定填写'), '格式文字已去掉');
  assertWordStructure(sliced, '截章');

  const html = `<section data-yb-business-chapter="${chapter.id}" data-yb-business-level="1" data-yb-business-title="投标响应表" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="business"></section>`;
  const converted = await service.createRestrictedHtmlDocx(html, defaultExportFormat, {
    copyAssets: true,
    wholeDocument: true,
    businessTemplate: { input: 'technical-plan/cell-format-template.docx', chapters: template.chapters },
  });
  const exported = new AdmZip(Buffer.from(converted.bytes)).readAsText('word/document.xml');
  assert.ok(!exported.includes('按招标文件规定填写') && exported.includes('表后说明'), '整本导出并入了商务章节并去掉格式文字');
  assertWordStructure(exported, '整本导出');
});

// 结构规则回归：章节页框把正文段落、配图段落和业务表的行直接移进页框表格，移完不能再被当成原位置的残留删掉。
test('结构规则：开启章节页框时，正文文字、配图和表格内容都完整移进页框', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const html = '<h1>第一章 工程概况</h1><p>页框里的正文第一段。</p>'
    + '<figure data-yb-size="wide"><img alt="示意图" data-yb-asset-ref="frame-figure.png"><figcaption>图 1 示意图</figcaption></figure>'
    + '<table><tbody><tr><td>表格甲<td>表格乙</table><p>页框里的正文末段。</p>';
  const exportFormat = { ...defaultExportFormat, heading_border: { ...defaultExportFormat.heading_border, enabled: true } };
  const converted = await service.createRestrictedHtmlDocx(html, exportFormat, { copyAssets: true, assets: new Map([['frame-figure.png', png]]) });
  const xml = new AdmZip(Buffer.from(converted.bytes)).readAsText('word/document.xml');
  const frame = [...xml.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>/g)].map((match) => match[0]).find((item) => item.includes('页框里的正文第一段'));
  assert.ok(frame, '正文进了页框表格');
  const frameText = frame.replace(/<[^>]+>/g, '');
  for (const text of ['页框里的正文第一段。', '图 1 示意图', '表格甲', '表格乙', '页框里的正文末段。']) assert.ok(frameText.includes(text), `页框里缺少「${text}」：${frameText}`);
  assert.match(frame, /<w:drawing>/, '配图留在页框里');
  assert.equal(xml.split('页框里的正文第一段。').length, 2, '正文只出现一次，没有留下原位置的副本');
  assertWordStructure(xml, '章节页框');
});

test('结构规则：抽章只保留选中的块，跨章的书签补齐到章内、跨章的域退化为文字，整对在章外的书签不带进来', async () => {
  const name = 'extract-pairs-source';
  samples.buildDocx(planDir, `${name}.docx`, [
    para('第一章 投标函'),
    `<w:p><w:bookmarkStart w:id="7" w:name="_Toc700"/>${run('跨章书签起点')}</w:p>`,
    para('第二章 开标一览表'),
    `<w:p>${run('跨章书签终点')}<w:bookmarkEnd w:id="7"/></w:p>`,
    `<w:p>${run('页码')}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run('1')}</w:p>`,
    `<w:p>${run('2')}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`,
    `<w:p><w:bookmarkStart w:id="8" w:name="_Toc800"/>${run('第三章')}<w:bookmarkEnd w:id="8"/></w:p>`,
    sectPr(),
  ].join(''));
  await service.runJob({
    action: 'extract-chapters',
    request: {
      sources: [`technical-plan/${name}.docx`],
      chapters: [{ id: 'x1', title: '开标一览表', startBlock: 2, endBlock: 5 }],
      output: 'technical-plan/extract-pairs.docx',
    },
    timeoutMs: 60000,
  });
  const xml = documentXml('technical-plan/extract-pairs.docx');
  assertWordStructure(xml, '抽章');
  const text = xml.replace(/<[^>]+>/g, '');
  assert.ok(text.includes('第二章 开标一览表') && text.includes('页码1') && !text.includes('第三章'), text);
  assert.match(xml, /<w:bookmarkStart\b[^>]*w:name="_Toc700"/, '跨章书签的起点补到章内');
  assert.doesNotMatch(xml, /_Toc800/, '整对在章外的书签不带进来');
  assert.doesNotMatch(xml, /<w:fldChar\b/, '只抽到一半的域退化为普通文字');
});

// 页码引用：普通字段和规则表共用换算，Agent 按原句选数字或文字写法，助手按写法生成页码域并按域代码回填。
const { convertAgentPageRefs, toAgentPageRefs, numberedNodes, createPageRefDisplay } = require('../electron/services/rulePageTables.cjs');

test('页码引用：两种写法换成节点标记并可换回，字段值校验与确认换回，预览和相邻合并，助手按写法回填页码', async () => {
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const T = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const outline = [
    { id: A, title: '中小企业声明函', content_mode: 'template-fill' },
    { id: D, title: '残疾人声明函', content_mode: 'template-fill' },
    { id: T, title: '目录', content_mode: 'directory-generate' },
  ];
  const nodes = numberedNodes(outline);
  assert.deepEqual(convertAgentPageRefs('见{{页码:1}}；{{页码文字：2}}', nodes, '目录.md'), { value: `见{{YBPAGE:${A}}}；{{YBPAGE:${D}|text}}`, problems: [] });
  assert.match(convertAgentPageRefs('{{页码:9}}', nodes, '目录.md').problems.join(''), /目录编号不存在，编号须取自 目录\.md/);
  assert.match(convertAgentPageRefs('{{页码:3}}', nodes, '目录.md').problems.join(''), /指向投标文件目录/);
  assert.match(convertAgentPageRefs('{{其他:1}}', nodes, '目录.md').problems.join(''), /无法识别的 \{\{…\}\}/);
  assert.equal(toAgentPageRefs(`{{YBPAGE:${A}}}、{{YBPAGE:${D}|text}}`, new Map([[A, '1'], [D, '2']])), '{{页码:1}}、{{页码文字:2}}');

  // 商务填写：字段值里的引用换成标记；确认时弹窗显示的写法换回，手填数字照原样保存。
  const fields = [{ id: 'f1', name: '中小企业声明函所在页码', subject: '投标文件', fill_by: 'ai', kind: 'text' }];
  const units = groupFieldUnits(fields);
  const filled = checkBusinessTemplateFillResult(JSON.stringify({ values: [{ name: '中小企业声明函所在页码', value: '{{页码:1}}' }], rows: [], unresolved: [] }), units, new Set(), outline);
  assert.deepEqual(filled.issues, []);
  assert.deepEqual(filled.value.entries.f1, { value: `{{YBPAGE:${A}}}` });
  assert.match(checkBusinessTemplateFillResult(JSON.stringify({ values: [{ name: '中小企业声明函所在页码', value: '{{页码:9}}' }], rows: [], unresolved: [] }), units, new Set(), outline).issues[0].message, /“中小企业声明函所在页码”：页码引用 \{\{页码:9\}\} 中的目录编号不存在/);
  assert.deepEqual(buildConfirmedEntries(fields, [{ key: units[0].key, value: '{{页码文字:2}}' }], outline).f1, { value: `{{YBPAGE:${D}|text}}` });
  assert.deepEqual(buildConfirmedEntries(fields, [{ key: units[0].key, value: '12' }], outline).f1, { value: '12' });

  // 预览显示小节标题；导出时只合并同一写法的相邻小节。
  assert.equal(createPageRefDisplay(outline)(`第{{YBPAGE:${A}}}页`), '第〔页码：中小企业声明函〕页');
  const exportDisplay = createPageRefDisplay(outline, { forExport: true });
  assert.equal(exportDisplay(`{{YBPAGE:${A}|text}}、{{YBPAGE:${D}|text}}`), `{{YBPAGE:${A}:${D}|text}}`);
  assert.equal(exportDisplay(`{{YBPAGE:${A}}}、{{YBPAGE:${D}|text}}`), `{{YBPAGE:${A}}}、{{YBPAGE:${D}|text}}`);

  // 真实助手：数字写法和文字写法分别生成 IF 域，回填后为“3-5”“第3页至第5页”，起止相同时为“3”“第3页”。
  const html = `<section data-yb-export-template="false" data-yb-export-page-template="false"><p>YIBIAOANCHOR:S:${A}</p><h1>中小企业声明函</h1><p>声明内容</p><p>YIBIAOANCHOR:E:${A}</p><p>数字：见第{{YBPAGE:${A}}}页。</p><p>文字：见{{YBPAGE:${A}|text}}。</p></section>`;
  const converted = await service.createRestrictedHtmlDocx(html, defaultExportFormat, { copyAssets: true, wholeDocument: true });
  assert.equal(converted.pageRefs?.count, 2);
  const bookmark = (prefix) => `${prefix}${A.replace(/-/g, '')}`;
  // 段落的显示文字：域外文字和最外层域的结果，嵌套 PAGEREF 属于域代码，不计入。
  const visibleText = (paragraph) => {
    const stack = [];
    let text = '';
    for (const match of paragraph.matchAll(/<w:fldChar w:fldCharType="(begin|separate|end)"|<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)) {
      if (match[1] === 'begin') stack.push({ result: false });
      else if (match[1] === 'separate') stack.at(-1).result = true;
      else if (match[1] === 'end') stack.pop();
      else if (!stack.length || (stack.length === 1 && stack[0].result)) text += match[2];
    }
    return text;
  };
  const resultText = async (start, end) => {
    const output = await service.fillTocPageNumbers(Buffer.from(converted.bytes), null, { [bookmark('_YbPS')]: start, [bookmark('_YbPE')]: end });
    assert.equal(output.refMissingCount, 0);
    const xml = new AdmZip(Buffer.from(output.bytes)).readAsText('word/document.xml');
    return [...xml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((match) => visibleText(match[0])).filter((text) => /^(数字|文字)/.test(text));
  };
  assert.deepEqual(await resultText('3', '5'), ['数字：见第3-5页。', '文字：见第3页至第5页。']);
  assert.deepEqual(await resultText('3', '3'), ['数字：见第3页。', '文字：见第3页。']);
});

// 资信库企业资料补充字段：填写 Agent 的资信库输入带上有值的新字段，空值不输出。
test('资信库输入：邮编、传真、法定代表人身份证号和上年度规模指标有值时输出，空值不输出', () => {
  const { buildCredentialLibraryInput } = require('../electron/services/materialCatalog.cjs');
  const input = buildCredentialLibraryInput({
    profile: {
      companyName: '甲公司', phone: '021-1', fax: '021-2', postalCode: '200000', legalRepresentative: '张三',
      legalRepresentativeIdNumber: '110101198001011234', lastYearEmployeeCount: '86', lastYearRevenue: '1200', lastYearTotalAssets: '',
    },
  });
  assert.deepEqual(Object.entries(input.基本信息).filter(([key]) => /传真|邮政编码|身份证号|上年度/.test(key)), [
    ['传真', '021-2'],
    ['邮政编码', '200000'],
    ['法定代表人身份证号', '110101198001011234'],
    ['上年度从业人员（人）', '86'],
    ['上年度营业收入（万元）', '1200'],
  ]);
});

// 双模态商务专项指南回归：固定表格行高自动松绑为最小值、blank 合法留空零标红底纹、跨章切片落盘无互相覆盖且同名公共字段自动归一。
test('双模态商务专项指南底座：固定行高 Exact 松绑为 AtLeast、blank 合法留空零标红、跨章切片并发落盘与同名字段归一', async () => {
  const { commitScopedBusinessFill, unifySharedScalarFieldValues } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');

  const name = 'eco-dual-source';
  const exactTable = '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>'
    + `<w:tr>${cell(para('产品名称'))}${cell(para('认证证书编号'))}</w:tr>`
    + `<w:tr><w:trPr><w:trHeight w:val="280" w:hRule="exact"/></w:trPr>${cell(para(''))}${cell(para(''))}</w:tr>`
    + '</w:tbl>';
  const dualBody = [
    para('第一章 投标书', '<w:pStyle w:val="1"/>'),
    para('项目包号：__________'),
    para('第六章 节能环保清单', '<w:pStyle w:val="1"/>'),
    para('包号：__________'),
    exactTable,
    sectPr(),
  ].join('');
  const dualChapters = [
    { id: 'c_bid', title: '投标书', auto_fill: true, start_block: 0, end_block: 2 },
    { id: 'c_eco', title: '节能环保清单', auto_fill: true, start_block: 2, end_block: 5 },
  ];
  const { candidates: dualCands } = await scanFile(name, dualBody, dualChapters);
  const pkg1 = dualCands.find(item => item.kind === 'text-placeholder' && item.chapter_id === 'c_bid');
  const pkg2 = dualCands.find(item => item.kind === 'text-placeholder' && item.chapter_id === 'c_eco');
  const cellProd = dualCands.find(item => item.table_id === 't4' && item.row_number === 2 && item.column_number === 1);
  const cellCert = dualCands.find(item => item.table_id === 't4' && item.row_number === 2 && item.column_number === 2);
  assert.ok(pkg1 && pkg2 && cellProd && cellCert, '应扫描出两章包号与表格待填格候选');

  const picked = [
    { candidate_id: pkg1.candidate_id, name: '项目包号', subject: '本项目', fill_by: 'ai' },
    { candidate_id: pkg2.candidate_id, name: '项目包号', subject: '本项目', fill_by: 'ai' },
    { candidate_id: cellProd.candidate_id, name: '节能产品名称', subject: '节能产品', fill_by: 'ai' },
    { candidate_id: cellCert.candidate_id, name: '节能认证证书编号', subject: '节能产品', fill_by: 'ai' },
  ];
  const pickedSet = new Set(picked.map(item => item.candidate_id));
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: `technical-plan/${name}.docx`,
      output: 'technical-plan/eco-dual-blank.docx',
      fields_output: 'technical-plan/eco-dual-fields.json',
      fields: picked,
      ignored_candidate_ids: dualCands.filter(item => !pickedSet.has(item.candidate_id)).map(item => item.candidate_id),
    },
    timeoutMs: 60000,
  });

  // 1. 验证 apply-template-fields 已将表格行 w:hRule="exact" 松绑为 atLeast
  const blankXml = documentXml('technical-plan/eco-dual-blank.docx');
  assert.doesNotMatch(blankXml, /w:hRule="exact"/, '带控件的表格行固定行高 exact 必须松绑，防止双行文字被垂直裁切');
  assert.match(blankXml, /w:hRule="atLeast"/);

  // 2. 验证按章切片校验 + blank 合法留空 + 并发切片生成的 generated 字段 ID 互不冲突
  const outline = [
    { id: 'c_bid', title: '投标书', content_mode: 'template-fill' },
    { id: 'c_eco', title: '节能环保清单', content_mode: 'energy-eco-list' },
  ];
  let fieldsPayload = readJson('technical-plan/eco-dual-fields.json');
  let blankPath = 'technical-plan/eco-dual-blank.docx';
  let generatedBaseExists = false;

  const mockStore = {
    hasBidTemplate: () => true,
    ensureBidTemplateBlank: () => {},
    getBidTemplateBlankRelativePath: () => blankPath,
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/eco-dual-generated-base.docx',
    getBidTemplateBaseRelativePath: () => (generatedBaseExists ? 'technical-plan/eco-dual-generated-base.docx' : blankPath),
    getBidTemplateRelativePath: () => 'technical-plan/eco-dual-filled.docx',
    readBidTemplateFields: () => JSON.parse(JSON.stringify(fieldsPayload)),
    writeBidTemplateFieldsPayload: (next) => { fieldsPayload = JSON.parse(JSON.stringify(next)); },
    resolveWorkspaceFilePath: (rel) => path.join(workspace, rel),
    readRulePageTables: () => null,
    loadTechnicalPlan: () => ({ outlineData: { outline } }),
    saveBidTemplateFieldValues(entries, options = {}) {
      const scopedSet = Array.isArray(options.scopedFieldIds) ? new Set(options.scopedFieldIds) : null;
      fieldsPayload.fields = fieldsPayload.fields.map((field) => {
        if (scopedSet && !scopedSet.has(field.id)) return field;
        const next = { ...field };
        for (const k of ['value', 'selected', 'image_id', 'unresolved_reason', 'blank', 'link', 'fact_ref']) delete next[k];
        const entry = entries[field.id];
        return entry ? { ...next, ...entry } : next;
      });
    },
  };

  // 切片 A（c_bid）：投标书章节暂将项目包号列入 unresolved，并追加一条 attach 声明
  const bidFields = fieldsPayload.fields.filter(f => f.section === '投标书');
  const bidRes = checkBusinessTemplateFillResult(
    JSON.stringify({
      values: [],
      rows: [],
      unresolved: [{ name: '项目包号', reason: '未识别包号' }],
      generated: [{
        mode: 'attach',
        after: '1',
        title: '投标补充承诺',
        basis: '投标须知',
        blocks: [{ text: '补充承诺：{{补充承诺内容}}' }],
        fields: [{ name: '补充承诺内容', subject: '投标人', kind: 'text', fill_by: 'ai' }],
      }],
    }),
    buildFillUnits(bidFields),
    new Set(),
    outline,
    { fields: bidFields, chapters: [fieldsPayload.chapters[0]] },
    {},
    { targetNodeIds: ['c_bid'] },
  );
  // 补齐 generated 新字段取值后再校验通过
  const bidValid = checkBusinessTemplateFillResult(
    JSON.stringify({
      values: [{ name: '补充承诺内容', value: '完全响应招标要求' }],
      rows: [],
      unresolved: [{ name: '项目包号', reason: '未识别包号' }],
      generated: [{
        mode: 'attach',
        after: '1',
        title: '投标补充承诺',
        basis: '投标须知',
        blocks: [{ text: '补充承诺：{{补充承诺内容}}' }],
        fields: [{ name: '补充承诺内容', subject: '投标人', kind: 'text', fill_by: 'ai' }],
      }],
    }),
    buildFillUnits(bidFields),
    new Set(),
    outline,
    { fields: bidFields, chapters: [fieldsPayload.chapters[0]] },
    {},
    { targetNodeIds: ['c_bid'] },
  );
  assert.equal(bidRes.issues.length > 0, true);
  assert.deepEqual(bidValid.issues, []);
  assert.match(bidValid.value.generated.fields[0].id, /^g_[0-9a-f]{6}_0001$/, '按章切片的 generated 字段 ID 必须带确定性哈希前缀避免跨任务冲突');

  // 切片 B（c_eco）：节能环保清单专项指南正确填出项目包号 "/"，并将两个非必填产品字段放入 blank
  const ecoFields = fieldsPayload.fields.filter(f => f.section === '节能环保清单');
  const ecoValid = checkBusinessTemplateFillResult(
    JSON.stringify({
      values: [{ name: '项目包号', value: '/' }],
      rows: [],
      unresolved: [],
      blank: [
        { name: '节能产品名称', reason: '非强制节能优惠项无证书留空' },
        { name: '节能认证证书编号', reason: '非强制节能优惠项无证书留空' },
      ],
    }),
    buildFillUnits(ecoFields),
    new Set(),
    outline,
    { fields: ecoFields, chapters: [fieldsPayload.chapters[1]] },
    {},
    { targetNodeIds: ['c_eco'] },
  );
  assert.deepEqual(ecoValid.issues, []);

  // 顺序/并发提交两份章节切片，验证互不覆盖且同名公共字段由 unifySharedScalarFieldValues 自动以有效取值归一
  await commitScopedBusinessFill({
    workspaceStore: mockStore,
    openXmlHelperService: service,
    chapterIds: ['c_bid'],
    generated: bidValid.value.generated,
    entries: bidValid.value.entries,
  });
  generatedBaseExists = fs.existsSync(path.join(workspace, 'technical-plan/eco-dual-generated-base.docx'));
  await commitScopedBusinessFill({
    workspaceStore: mockStore,
    openXmlHelperService: service,
    chapterIds: ['c_eco'],
    generated: ecoValid.value.generated,
    entries: ecoValid.value.entries,
  });
  const unified = unifySharedScalarFieldValues(fieldsPayload.fields);
  assert.equal(unified.syncedFieldCount, 1, '投标书中 unresolved 的同名“项目包号”应自动被节能环保清单已填出的“/”归一补齐');
  mockStore.saveBidTemplateFieldValues(unified.entriesPatch, {
    scopedFieldIds: Object.keys(unified.entriesPatch),
  });
  assert.ok(fieldsPayload.fields.filter(f => f.name === '项目包号').every(f => f.value === '/' && !f.unresolved_reason));
  assert.equal(fieldsPayload.chapters.filter(c => c.generated).length, 1, '另一切片提交不得清空前一切片的 generated 章节');

  // 3. 真实回填 Word：验证 blank: true 单元格干净留白，既无【待填写】字样也无 FCE8E6 粉色底纹，且不计入导出待处理项
  const { renderBusinessTemplate, countPendingUnits } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  assert.equal(countPendingUnits(fieldsPayload.fields, fieldsPayload.fields.map(f => f.id)), 0, 'blank 留空项与已归一字段均不计入待人工处理项');
  await renderBusinessTemplate({
    workspaceStore: mockStore,
    credentialLibraryService: { load: () => ({ images: [] }) },
    openXmlHelperService: service,
    fields: fieldsPayload.fields,
    runtimeFacts: {},
  });
  const filledXml = documentXml('technical-plan/eco-dual-filled.docx');
  assert.doesNotMatch(filledXml, /【待填写/, 'blank 留空字段与已归一的包号均不得出现【待填写】');
  assert.doesNotMatch(filledXml, /FCE8E6/i, 'blank 留空字段不得写入粉色警示底纹');
  assert.doesNotMatch(filledXml, /w:hRule="exact"/, '回填后的表格行不得残留 exact 固定行高');

  // 4. 验证确认弹窗清空已填普通字段/动态报价字段 vs 保留选填 blank 字段：
  // 主动删空普通已填项（含解绑报价）必须回到未填写待处理状态，不得静默转为 blank；原本为 blank 的选填项未手填时保持 blank。
  const { summarizeFillStats } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  const dialogFields = [
    { id: 'df_name', name: '投标人名称', subject: '投标人', fill_by: 'ai', kind: 'text', value: '甲公司' },
    { id: 'df_price', name: '投标总价', subject: '投标人', fill_by: 'ai', kind: 'text', value: '120000.00', fact_ref: { fact_key: 'bid_total_amount', form: 'amount' } },
    { id: 'df_opt', name: '节能产品名称', subject: '节能产品', fill_by: 'ai', kind: 'text', blank: true },
  ];
  const afterClearEntries = buildConfirmedEntries(
    dialogFields,
    [], // 用户在弹窗中删空了投标人名称与投标总价，且未填写节能产品名称
    outline,
    { bid_total_amount: { status: 'ready', value: '120000.00', uppercase: '壹拾贰万元整' } },
  );
  assert.equal(afterClearEntries.df_name, undefined, '删空普通必填字段不得静默写入 blank: true');
  assert.equal(afterClearEntries.df_price, undefined, '删空动态报价字段须解除 fact_ref 绑定且不得静默转为 blank');
  assert.deepEqual(afterClearEntries.df_opt, { blank: true }, '原本为选填留空 blank 的字段未输入内容时仍保持 blank');
  const mergedDialogFields = dialogFields.map((f) => {
    const clean = { id: f.id, name: f.name, subject: f.subject, fill_by: f.fill_by, kind: f.kind };
    return afterClearEntries[f.id] ? { ...clean, ...afterClearEntries[f.id] } : clean;
  });
  const afterClearStats = summarizeFillStats(mergedDialogFields);
  assert.equal(afterClearStats.unresolved.length, 2, '被删空的普通字段与报价字段均计入待处理项');
  assert.equal(countPendingUnits(mergedDialogFields, ['df_name', 'df_price', 'df_opt']), 2, '导出待处理计数为 2，选填留空项不计入');

  // 5. 验证按章切片 generated.after 跨章挂载拦截与按任务归属精准清理不重复
  const fullOutline = [
    ...outline,
    { id: 'c_tech', title: '技术服务方案', content_mode: 'ai-generate' },
  ];
  // 5.1 专项任务（energy-eco-list）或单节重跑（single-section）跨章挂到技术章或其他商务章必须作为阻塞错误拒绝
  const crossFromEco = checkBusinessTemplateFillResult(
    JSON.stringify({
      values: [{ name: '项目包号', value: '/' }, { name: '越界说明', value: '测试' }],
      rows: [],
      unresolved: [],
      blank: [
        { name: '节能产品名称', reason: '无证书留空' },
        { name: '节能认证证书编号', reason: '无证书留空' },
      ],
      generated: [{
        mode: 'attach',
        after: '3',
        title: '越界挂到技术章的附件',
        basis: '测试',
        blocks: [{ text: '{{越界说明}}' }],
        fields: [{ name: '越界说明', subject: '投标人', kind: 'text', fill_by: 'ai' }],
      }],
    }),
    buildFillUnits(ecoFields),
    new Set(),
    fullOutline,
    { fields: ecoFields, chapters: [fieldsPayload.chapters[1]] },
    {},
    { targetNodeIds: ['c_eco'], ruleId: 'energy-eco-list', mode: 'single-section', activeTemplateChapterIds: ['c_bid', 'c_eco'] },
  );
  assert.ok(crossFromEco.issues.some(i => i.severity === 'blocking' && /不在当前任务负责的目标章节范围内/.test(i.message)));

  // 5.2 通用模板填写（template-fill）禁止挂到专项商务章 c_eco，但允许挂到技术章 c_tech，且重试时自动替换不重复、其他章单节重跑时保留不误删
  const crossToSpecialized = checkBusinessTemplateFillResult(
    JSON.stringify({
      values: [{ name: '项目包号', value: '/' }, { name: '跨任务说明', value: '测试' }],
      rows: [],
      unresolved: [],
      generated: [{
        mode: 'attach',
        after: '2',
        title: '误挂到节能环保清单的附件',
        basis: '测试',
        blocks: [{ text: '{{跨任务说明}}' }],
        fields: [{ name: '跨任务说明', subject: '投标人', kind: 'text', fill_by: 'ai' }],
      }],
    }),
    buildFillUnits(bidFields),
    new Set(),
    fullOutline,
    { fields: bidFields, chapters: [fieldsPayload.chapters[0]] },
    {},
    { targetNodeIds: ['c_bid'], ruleId: 'template-fill', mode: 'normal', activeTemplateChapterIds: ['c_bid', 'c_eco'] },
  );
  assert.ok(crossToSpecialized.issues.some(i => i.severity === 'blocking' && /由独立专项商务指南负责/.test(i.message)));

  const attachOnTech = (textVal) => checkBusinessTemplateFillResult(
    JSON.stringify({
      values: [{ name: '项目包号', value: '/' }, { name: '技术承诺内容', value: textVal }],
      rows: [],
      unresolved: [],
      generated: [{
        mode: 'attach',
        after: '3',
        title: '技术服务专项承诺书',
        basis: '技术要求',
        blocks: [{ text: '承诺：{{技术承诺内容}}' }],
        fields: [{ name: '技术承诺内容', subject: '投标人', kind: 'text', fill_by: 'ai' }],
      }],
    }),
    buildFillUnits(bidFields),
    new Set(),
    fullOutline,
    { fields: bidFields, chapters: [fieldsPayload.chapters[0]] },
    {},
    { targetNodeIds: ['c_bid'], ruleId: 'template-fill', mode: 'normal', activeTemplateChapterIds: ['c_bid', 'c_eco'] },
  );
  const techFirst = attachOnTech('第一版承诺');
  assert.deepEqual(techFirst.issues, []);
  await commitScopedBusinessFill({
    workspaceStore: mockStore,
    openXmlHelperService: service,
    chapterIds: ['c_bid'],
    recordOwnerRuleId: 'template-fill',
    cleanOwnerRuleIds: ['template-fill'],
    generated: techFirst.value.generated,
    entries: techFirst.value.entries,
  });
  // 重试 template-fill 时应替换挂在 c_tech 上的旧承诺书而非重复叠加
  const techRetry = attachOnTech('重试更新版承诺');
  await commitScopedBusinessFill({
    workspaceStore: mockStore,
    openXmlHelperService: service,
    chapterIds: ['c_bid'],
    recordOwnerRuleId: 'template-fill',
    cleanOwnerRuleIds: ['template-fill'],
    generated: techRetry.value.generated,
    entries: techRetry.value.entries,
  });
  assert.equal(fieldsPayload.chapters.filter(c => c.generated && c.generated.after === 'c_tech').length, 1, '重试通用模板填写不得在技术章后重复叠加生成章');
  // 单节重跑 c_eco 时不得误删挂在 c_tech 上的通用模板承诺书
  await commitScopedBusinessFill({
    workspaceStore: mockStore,
    openXmlHelperService: service,
    chapterIds: ['c_eco'],
    recordOwnerRuleId: 'energy-eco-list',
    cleanOwnerRuleIds: [],
    generated: ecoValid.value.generated,
    entries: ecoValid.value.entries,
  });
  assert.equal(fieldsPayload.chapters.filter(c => c.generated && c.generated.after === 'c_tech').length, 1, '单节重跑节能环保清单不得误删技术章附后承诺书');
});
