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
  const parsed = JSON.parse(fs.readFileSync(path.join(result.jobDir, 'template-field-candidates.json'), 'utf8'));
  return {
    candidates: parsed.candidates,
    chapters: parsed.chapters || [],
    contexts: parsed.contexts || [],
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

// 规则候选的默认分类：两个下划线空位作为字段，其余忽略（附件位改由 Agent 语义通过 positions 标注）。
function baseClassification() {
  const blank1 = candidate((item) => item.kind === 'text-placeholder' && item.context?.includes('兹证明'), '证明书姓名空位');
  const blank2 = candidate((item) => item.kind === 'text-placeholder' && item.context?.includes('系本单位员工'), '员工姓名空位');
  const fields = [
    { candidate_id: blank1.candidate_id, name: '法定代表人姓名', subject: '法定代表人', fill_by: 'ai' },
    { candidate_id: blank2.candidate_id, name: '投标代表人姓名', subject: '投标代表人', fill_by: 'ai' },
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
  { id: 'p5_note', at: 'b4.r1.c2.p1', op: 'attachment' },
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
  { candidate_id: 'p5_note', name: '法定代表人身份证复印件', subject: '法定代表人', fill_by: 'ai' },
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
  assert.match(scan.text, /^b4\.r1\.c2\.p1 {2}身份证号码：1234 （身份证复印件附后）$/m, '强语义附件说明不再由正则自动扫描，由 Agent 用 op=attachment 标注');
  assert.ok(!/^b4\.r1\.c1\.p2/m.test(scan.text), '空段落应省略');
  const kinds = new Set(scan.candidates.map((item) => item.kind));
  for (const kind of ['bracket-note', 'alternatives', 'space-gap', 'format-text', 'table-slot', 'attachment-note', 'attachment-slot', 'hint-placeholder']) {
    assert.ok(!kinds.has(kind), `不应再有强语义或已废弃的 ${kind} 候选`);
  }
  assert.ok(scan.candidates.every((item) => item.suggested_fill_by === undefined), '扫描器不再基于语义词表输出 suggested_fill_by');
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
  assert.match(messages({ rows: [{ like: 2, values: { 招标要求: '甲二要求', 投标应答: '响应甲二', 页码: '{{页码:3}}' } }] }), /“序号”没有取值/);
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
  assert.ok(off.breakBefore('资格证明书'), '独立商务表单即使关闭一级标题另起页也统一按段前分页独立起页');
  assert.equal(off.paragraphs[off.index('资格证明书') - 1].includes('<w:br w:type="page" />'), false, '章首自带分页段转为段前分页，不叠加空白页');
  assert.ok(off.tableBreak, '章首是表格的独立商务表单同样前插分页空段');
  assert.equal(off.index('其他资料正文') - 1, off.index('其他资料'), '只有标题的章节去掉章末空段，生成正文紧接标题');
  assert.ok(!off.breakBefore('其他资料正文'));
  assert.doesNotMatch(off.find('其他资料'), /<w:br w:type="page" \/>/);
  assert.match(off.find('其他资料正文'), /<w:outlineLvl w:val="9" \/>/, '作为正文的生成模板不写标题级别');
  assert.ok(off.breakBefore('项目经理证书'), '附在技术小节后的生成模板另起一页');
  assert.match(off.find('项目经理证书'), /<w:outlineLvl w:val="1" \/>/);
  assert.ok(!off.breakBefore('附录二'), '普通 HTML 章节仍受一级标题另起页开关控制');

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

test('按模板统一章节标题：开启时全书标题统一套用模板样式并清除原件缩进与修饰，关闭时仅提取商务章保留原件标题与原编号', async () => {
  const { candidates } = await scanFile('heading-style-source', [
    para([run('投标文件', '<w:sz w:val="52"/>')], '<w:jc w:val="center"/>'),
    para('封面正文'),
    para([
      run('附件1：', '<w:b/><w:u w:val="single"/>'),
      run('授权书', '<w:b/><w:u w:val="single"/>'),
    ], '<w:jc w:val="center"/><w:ind w:firstLine="420" w:firstLineChars="200"/>'),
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
  const baseChapters = JSON.parse(fs.readFileSync(path.join(planDir, 'heading-style-fields.json'), 'utf8')).chapters;
  await service.runJob({
    action: 'append-generated-chapters',
    request: {
      input: 'technical-plan/heading-style-template.docx',
      output: 'technical-plan/heading-style-base.docx',
      chapters: [{ id: 'g1', title: '资格证明附件', blocks: [{ segments: [{ text: '证明说明' }] }] }],
      fields: [],
    },
  }).then((res) => {
    const gen = JSON.parse(fs.readFileSync(path.join(res.jobDir, 'generated-chapters.json'), 'utf8'));
    baseChapters.push({ id: 'g1', title: '资格证明附件', auto_fill: true, heading: true, start_block: gen.chapters[0].start_block, end_block: gen.chapters[0].end_block });
  });

  // 单章预览去掉普通格式说明，保留标题原编号并解壳。
  const sliced = await service.runJob({
    action: 'slice-template-chapter',
    request: {
      input: 'technical-plan/heading-style-template.docx',
      start_block: baseChapters[1].start_block,
      end_block: baseChapters[1].end_block,
    },
  });
  const slicedXml = new AdmZip(path.join(sliced.jobDir, 'chapter.docx')).readAsText('word/document.xml');
  assert.match(slicedXml, /附件1：/, '单章预览保留标题原编号');
  assert.doesNotMatch(slicedXml, /yibiao:heading-number:/, '单章预览解壳不留标题原编号控件');
  assert.doesNotMatch(slicedXml, /按招标文件格式填写/, '单章预览仍去掉普通格式说明');

  const format = {
    ...defaultExportFormat,
    headings: defaultExportFormat.headings.map((heading, index) => {
      if (index === 0) {
        return { ...heading, font: '楷体', size: '三号', alignment: '居中对齐', bold: false, text_color: '#FF0000', spacing_before_pt: 24, first_line_indent_chars: 0, numbering_format: 'custom', numbering_template: '第{zh}章' };
      }
      if (index === 1) {
        return { ...heading, font: '仿宋', size: '四号', alignment: '左对齐', bold: true, text_color: '#112233', spacing_before_pt: 12, first_line_indent_chars: 0 };
      }
      return heading;
    }),
  };
  const renderCase = async ({ unifyHeading }) => {
    const html = [
      '<section data-yb-business-chapter="c0" data-yb-business-level="1" data-yb-business-title="投标文件封面" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-front-page="true" data-yb-cover-page="true" data-yb-export-template="true" data-yb-export-page-template="business"></section>',
      '<section data-yb-export-template="true" data-yb-export-page-template="true"><h1>投标文件总目录</h1><p>YIBIAOTOC</p></section>',
      `<section data-yb-business-chapter="c1" data-yb-business-level="1" data-yb-business-title="授权书"${unifyHeading ? ' data-yb-outline-number="1"' : ''} data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="${unifyHeading}" data-yb-export-page-template="business"></section>`,
      '<section data-yb-business-chapter="g1" data-yb-business-level="2" data-yb-business-title="资格证明附件" data-yb-generated="attach" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="true" data-yb-export-page-template="business"></section>',
      '<section data-yb-export-template="true" data-yb-export-page-template="true"><h1 data-yb-outline-number="2">附录</h1><p>正文</p></section>',
    ].join('\n');
    const converted = await service.createRestrictedHtmlDocx(html, format, {
      copyAssets: true,
      wholeDocument: true,
      businessTemplate: { input: 'technical-plan/heading-style-base.docx', chapters: baseChapters },
    });
    const zip = new AdmZip(Buffer.from(converted.bytes));
    const docXml = zip.readAsText('word/document.xml');
    const paragraphs = [...docXml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((match) => match[0]);
    const find = (value) => paragraphs.find((paragraph) => [...paragraph.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((match) => match[1]).join('') === value);
    const styledLevel1 = (paragraph) => Boolean(paragraph) && paragraph.includes('w:eastAsia="楷体"') && /<w:color w:val="FF0000" ?\/>/.test(paragraph) && /<w:sz w:val="32" ?\/>/.test(paragraph);
    const styledLevel2 = (paragraph) => Boolean(paragraph) && paragraph.includes('w:eastAsia="仿宋"') && /<w:color w:val="112233" ?\/>/.test(paragraph) && /<w:sz w:val="28" ?\/>/.test(paragraph);
    return { zip, docXml, find, styledLevel1, styledLevel2 };
  };

  // 1. 开启按模板统一章节标题：总目录、商务提取章、附后证明材料与 HTML 章全部按所选模板统一排版，清除原件首行缩进与粗体/下划线残留，封面保持原样。
  const unified = await renderCase({ unifyHeading: true });
  assert.match(unified.zip.readAsText('word/styles.xml'), /楷体/, '全局样式表按所选导出模板写入标题样式');
  const unifiedTocTitle = unified.find('投标文件总目录');
  assert.ok(unified.styledLevel1(unifiedTocTitle), '总目录标题套用所选导出模板一级标题样式，不落入硬编码蓝灰兜底');
  const unifiedBizTitle = unified.find('第一章 授权书');
  assert.ok(unified.styledLevel1(unifiedBizTitle), '商务提取章标题套用导出模板一级标题样式与序号');
  assert.match(unifiedBizTitle, /<w:pStyle w:val="Heading1" ?\/>/, '商务提取章标题切换为 Heading1 样式');
  assert.match(unifiedBizTitle, /<w:jc w:val="center" ?\/>/);
  assert.match(unifiedBizTitle, /w:before="480"/);
  assert.doesNotMatch(unifiedBizTitle, /<w:ind\b/, '清除原件标题携带的首行缩进，避免居中标题向右偏移');
  assert.doesNotMatch(unifiedBizTitle, /<w:b[\s/>]/, '模板不加粗时清除原件标题加粗');
  assert.doesNotMatch(unifiedBizTitle, /<w:u[\s/>]/, '清除原件标题残留的下划线修饰');
  assert.doesNotMatch(unified.docXml, /按招标文件格式填写/, '普通格式说明始终去掉');
  const unifiedAttachTitle = unified.find('资格证明附件');
  assert.ok(unified.styledLevel2(unifiedAttachTitle), '附在商务章后的证明材料标题统一按导出模板对应级别排版');
  const unifiedHtmlTitle = unified.find('第二章 附录');
  assert.ok(unified.styledLevel1(unifiedHtmlTitle), 'HTML 章节标题与商务章节标题外观一致');
  assert.ok(!unified.styledLevel1(unified.find('投标文件')), '前置页封面标题始终保持模版原样');

  // 2. 关闭按模板统一章节标题：仅提取商务章保留招标原件标题文字、原编号与原标题外观，总目录/附后证明材料/HTML 章节仍使用导出模板样式。
  const original = await renderCase({ unifyHeading: false });
  const originalBizTitle = original.find('附件1：授权书');
  assert.ok(originalBizTitle, '关闭统一章节标题时保留招标原模板标题与原编号');
  assert.ok(!original.styledLevel1(originalBizTitle), '关闭统一章节标题时商务提取章保留原模版外观');
  assert.match(originalBizTitle, /w:firstLine="420"/, '关闭统一章节标题时保留原模版缩进');
  assert.doesNotMatch(original.docXml, /yibiao:heading-number:/, '保留原编号时已解壳，不残留内容控件');
  assert.doesNotMatch(original.docXml, /按招标文件格式填写/, '关闭统一章节标题时普通格式说明仍去掉');
  assert.ok(original.styledLevel1(original.find('投标文件总目录')), '关闭统一章节标题时总目录标题仍按所选导出模板排版');
  assert.ok(original.styledLevel2(original.find('资格证明附件')), '关闭统一章节标题时程序新增的附后证明材料标题仍按所选导出模板排版');
  assert.ok(original.styledLevel1(original.find('第二章 附录')), '关闭统一章节标题时 HTML 章节编号顺延且按所选导出模板排版');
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

test('模版纯抽章与预扫描走通：带 source 零 Agent 直接抽章扫描落盘、缺 source 时调用抽章定位 Agent 一次并落盘预扫描结果；超长分组预览自动裁剪', async () => {
  const { createPiOpenXmlTool } = require('../electron/services/pi/piOpenXmlTool.cjs');
  const { runTemplateExtractionTask } = require('../electron/services/templateExtractionTask.cjs');
  const blanks = (label, count) => Array.from({ length: count }, (_, index) => para(`${label}${index + 1}：____`));
  samples.buildDocx(planDir, 'flow-tender.docx', [
    para('投标书', '<w:pStyle w:val="1"/>'), para('投标人名称：____'), ...blanks('事项', 5),
    para('授权书', '<w:pStyle w:val="1"/>'), para('投标人名称：____'), ...blanks('条款', 5),
    para('空壳章', '<w:pStyle w:val="1"/>'),
    sectPr(),
  ].join(''));
  const items = [
    { id: 'f1', title: '投标书', path: '投标书', auto_fill: true, source: { start: 0, end: 7 } },
    { id: 'f2', title: '授权书', path: '授权书', auto_fill: true, source: { start: 7, end: 14 } },
    { id: 'f3', title: '空壳章', path: '空壳章', auto_fill: true, source: { start: 14, end: 15 } },
  ];
  const planFile = (name) => path.join(planDir, name);
  let savedScan = null;
  let savedText = '';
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
    writeBidTemplateScan: (scanPayload) => { savedScan = scanPayload; },
    writeBidTemplateText: (txt) => { savedText = txt; },
    hasBidTemplate: () => fs.existsSync(planFile('flow-source.docx')) && Boolean(savedScan),
    clearBidTemplate: () => {
      savedScan = null;
      savedText = '';
      for (const name of ['flow-source.docx', 'flow-source.chapters.json', 'flow-template.docx', 'flow-fields.json']) fs.rmSync(planFile(name), { force: true });
    },
  };

  // 1. 全部条目带 source 时：零 Agent 调用，纯程序抽章 + 预扫描直接完成
  const agentCalls = [];
  const Type = new Proxy({}, { get: () => (...args) => ({ args }) });
  const agentService = {
    deletePersistentTask() {},
    async runTask(payload) {
      agentCalls.push(payload.title);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), '假抽章Agent-'));
      for (const file of payload.files) fs.writeFileSync(path.join(dir, file.path), file.content, 'utf8');
      const tool = createPiOpenXmlTool({ workspaceDir: dir, Type, ...payload.open_xml_tool });
      await tool.execute('loc', {
        action: 'extract-chapters',
        chapters: [
          { id: 'f1', title: '投标书', startBlock: 0, endBlock: 7 },
          { id: 'f2', title: '授权书', startBlock: 7, endBlock: 14 },
          { id: 'f3', title: '空壳章', startBlock: 14, endBlock: 15 },
        ],
      });
      return { task_id: payload.task_id, session_id: 'loc', validation_result: true };
    },
  };

  const result = await runTemplateExtractionTask({
    agentService,
    workspaceStore: store,
    openXmlHelperService: service,
    taskId: 'flow',
    items,
  });
  assert.deepEqual(agentCalls, [], '带 source 的目录条目在 STEP 04 不得启动任何分类或统稿 Agent');
  assert.ok(savedScan && Array.isArray(savedScan.chapters) && savedScan.chapters.length === 3);
  assert.equal(savedScan.chapters.find(c => c.id === 'f1')?.has_body_content, true);
  assert.equal(savedScan.chapters.find(c => c.id === 'f3')?.has_body_content, false);
  assert.equal(result.field_count, savedScan.candidates.length);
  assert.equal(result.chapter_count, 3);
  assert.ok(savedText.includes('【章节 f1：投标书】'));

  // 2. 存在未带 source 的目录条目时：仅调用一次定位抽章 Agent，随后同样纯程序预扫描落盘
  const itemsWithoutSource = items.map(({ source: _s, ...rest }) => rest);
  await runTemplateExtractionTask({
    agentService,
    workspaceStore: store,
    openXmlHelperService: service,
    taskId: 'flow-locate',
    items: itemsWithoutSource,
  });
  assert.deepEqual(agentCalls, ['投标模版抽章'], '缺 source 时只调用 1 次定位抽章 Agent');
  assert.equal(savedScan.chapters.length, 3);

  // 3. 分组模式（scoped=true）下若单章效果正文超过 40,000 字符上限，工具结果不再直接塞入 preview_text，但仍写出文件供分段读取。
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
  const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const T = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const outline = [
    { id: C, title: '投标文件', content_mode: 'template-fill' },
    { id: T, title: '目录', content_mode: 'directory-generate' },
    { id: A, title: '中小企业声明函', content_mode: 'template-fill' },
    { id: D, title: '残疾人声明函', content_mode: 'template-fill' },
  ];
  const nodes = numberedNodes(outline);
  assert.equal(nodes.has(''), false);
  assert.deepEqual(convertAgentPageRefs('见{{页码:1}}；{{页码文字：2}}', nodes, '目录.md'), { value: `见{{YBPAGE:${A}}}；{{YBPAGE:${D}|text}}`, problems: [] });
  assert.match(convertAgentPageRefs('{{页码:9}}', nodes, '目录.md').problems.join(''), /目录编号不存在，编号须取自 目录\.md/);
  assert.match(convertAgentPageRefs('{{页码:3}}', new Map([['3', { id: T, title: '目录', content_mode: 'directory-generate' }]]), '目录.md').problems.join(''), /指向投标文件目录/);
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

// 双模态商务一体化底座回归：预扫描 has_body_content、1→23 行动态扩行顺延表尾、普通空格补挖《投标书》总价槽、不适用声明函零残句、跨轨技术章附后证明、同名字段归一与人工修改值保留。
test('双模态商务一体化底座：has_body_content 空壳判定、table_expansions 1→23 动态扩行、按章一体化挖槽填值汇总回填与确认弹窗保留', async () => {
  const {
    splitAndSaveUnifiedChapterArtifacts,
    assembleBusinessTemplateFromChapterArtifacts,
    persistUserOverridesToChapterArtifacts,
    renderBusinessTemplate,
    countPendingUnits,
    summarizeFillStats,
    buildConfirmedEntries,
  } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  const { validateUnifiedBusinessFillContract } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');

  const name = 'unified-dual-source';
  // 构造覆盖全部核心场景的抽章源文档：
  // 1) c_bid（投标书）：普通空格留空总价 `￥     元（人民币），大写：   元整。`（0 初始价格候选） + 包号下划线；
  // 2) c_policy（残疾人福利性单位声明函）：预印肯定句与 `日期：20__年__月__日`（不适用时整章忽略候选，保持原貌且 has_body_content=true 不漂移）；
  // 3) c_cfg（投标产品配置清单）：仅印了 1 行数据行（首列预印固定序号 `1`）+ 1 行表底合计说明行（测试 1 → 23 行动态扩行与表尾顺延）；
  // 4) c_eco（节能环保清单）：固定行高 exact + 选填 blank 零标红 + 包号 `/` 跨章归一；
  // 5) c_shell（空标题壳章）：只有附件号与标题，无实质正文（验证 has_body_content=false）。
  const configTable = '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="1200"/><w:gridCol w:w="3800"/><w:gridCol w:w="4000"/></w:tblGrid>'
    + `<w:tr>${cell(para('序号'))}${cell(para('产品名称'))}${cell(para('品牌及规格型号'))}</w:tr>`
    + `<w:tr>${cell(para('1'))}${cell(para(''))}${cell(para(''))}</w:tr>`
    + `<w:tr>${cell(para('表底说明'))}${cell(para('供货周期承诺：__________'))}${cell(para('完全响应'))}</w:tr>`
    + '</w:tbl>';
  const exactEcoTable = '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>'
    + `<w:tr>${cell(para('产品名称'))}${cell(para('认证证书编号'))}</w:tr>`
    + `<w:tr><w:trPr><w:trHeight w:val="280" w:hRule="exact"/></w:trPr>${cell(para(''))}${cell(para(''))}</w:tr>`
    + '</w:tbl>';
  const dualBody = [
    para('第二章 投标书', '<w:pStyle w:val="1"/>'),
    para('项目包号：__________'),
    para('1. 所附投标报价表中规定的货物投标总价为：￥     元（人民币），大写：   元整。'),
    para('第三章 残疾人福利性单位声明函', '<w:pStyle w:val="1"/>'),
    para('本单位（属于/不属于）符合条件的残疾人福利性单位。'),
    para('日期：20____年____月____日'),
    para('第七章 投标产品配置清单', '<w:pStyle w:val="1"/>'),
    configTable,
    para('第八章 节能环保清单', '<w:pStyle w:val="1"/>'),
    para('包号：__________'),
    exactEcoTable,
    para('附件9'),
    para('第九章 空壳自拟表', '<w:pStyle w:val="1"/>'),
    sectPr(),
  ].join('');
  const dualChapters = [
    { id: 'c_bid', title: '投标书', auto_fill: true, start_block: 0, end_block: 3 },
    { id: 'c_policy', title: '残疾人福利性单位声明函', auto_fill: true, start_block: 3, end_block: 6 },
    { id: 'c_cfg', title: '投标产品配置清单', auto_fill: true, start_block: 6, end_block: 8 },
    { id: 'c_eco', title: '节能环保清单', auto_fill: true, start_block: 8, end_block: 11 },
    { id: 'c_shell', title: '空壳自拟表', auto_fill: true, start_block: 11, end_block: 13 },
  ];
  const scanned = await scanFile(name, dualBody, dualChapters);

  // 1. 验证 scan-template-fields 输出 chapters[*].has_body_content 客观判定
  const chapterMetaById = new Map(scanned.chapters.map(ch => [ch.id, ch]));
  assert.equal(chapterMetaById.get('c_bid')?.has_body_content, true, '含普通空格报价段的投标书属于实质表单章');
  assert.equal(chapterMetaById.get('c_policy')?.has_body_content, true);
  assert.equal(chapterMetaById.get('c_cfg')?.has_body_content, true);
  assert.equal(chapterMetaById.get('c_eco')?.has_body_content, true);
  assert.equal(chapterMetaById.get('c_shell')?.has_body_content, false, '仅有附件号与标题的空壳章 has_body_content 必须为 false');

  const outline = [
    { id: 'c_bid', title: '投标书', content_mode: 'bid-letter' },
    { id: 'c_policy', title: '残疾人福利性单位声明函', content_mode: 'policy-declaration' },
    { id: 'c_cfg', title: '投标产品配置清单', content_mode: 'product-config-list' },
    { id: 'c_eco', title: '节能环保清单', content_mode: 'energy-eco-list' },
    { id: 'c_shell', title: '空壳自拟表', content_mode: 'energy-eco-list' },
    { id: 'c_tech', title: '项目实施团队配置', content_mode: 'ai-generate' },
  ];
  const runtimeFacts = {
    bid_total_amount: {
      status: 'ready',
      value: '689400.00',
      uppercase: '陆拾捌万玖仟肆佰元整',
      cents: 68940000,
    },
  };

  // 构造内存中模拟 technicalPlanStore 的完整读写接口（真实落盘 .docx 到临时中文工作区）
  let fieldsPayload = null;
  let ruleTablesPayload = null;
  const chapterArtifacts = new Map();
  const mockCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline };
      if (key === 'credentials.library') return { imageIds: new Set() };
      if (key === 'runtime.facts') return runtimeFacts;
      throw new Error(`unexpected catalog key: ${key}`);
    },
  };
  const mockStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => Boolean(fieldsPayload),
    readBidTemplateScan: () => ({ version: 1, chapters: scanned.chapters, contexts: scanned.contexts, candidates: scanned.candidates }),
    readBidTemplateText: () => scanned.text,
    readContentGenerationRuntime: () => ({ runtimeFacts }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${name}.docx`,
    getBidTemplateBlankRelativePath: () => 'technical-plan/unified-dual-blank.docx',
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/unified-dual-generated-base.docx',
    getBidTemplateBaseRelativePath: () => (fs.existsSync(path.join(workspace, 'technical-plan/unified-dual-generated-base.docx'))
      ? 'technical-plan/unified-dual-generated-base.docx'
      : 'technical-plan/unified-dual-blank.docx'),
    getBidTemplateRelativePath: () => 'technical-plan/unified-dual-filled.docx',
    getBidTemplateFieldsRelativePath: () => 'technical-plan/unified-dual-fields.json',
    getBidTemplateFieldsPath: () => path.join(workspace, 'technical-plan/unified-dual-fields.json'),
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => {
      const diskFields = path.join(workspace, 'technical-plan/unified-dual-fields.json');
      if (!fs.existsSync(diskFields)) return null;
      fieldsPayload = JSON.parse(fs.readFileSync(diskFields, 'utf8'));
      return JSON.parse(JSON.stringify(fieldsPayload));
    },
    writeBidTemplateFieldsPayload: next => {
      fieldsPayload = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, 'technical-plan/unified-dual-fields.json'), JSON.stringify(next, null, 2), 'utf8');
    },
    readRulePageTables: () => ruleTablesPayload,
    writeRulePageTables: next => { ruleTablesPayload = JSON.parse(JSON.stringify(next)); },
    readBusinessChapterArtifact: id => (chapterArtifacts.has(id) ? JSON.parse(JSON.stringify(chapterArtifacts.get(id))) : null),
    writeBusinessChapterArtifact: (id, payload) => { chapterArtifacts.set(id, JSON.parse(JSON.stringify(payload))); },
    readBusinessChapterArtifacts: () => [...chapterArtifacts.entries()].map(([key, val]) => ({ key, data: JSON.parse(JSON.stringify(val)) })),
    removeBusinessChapterArtifacts: (filter = null) => {
      for (const [key, data] of [...chapterArtifacts.entries()]) {
        const hit = filter === null
          ? true
          : Array.isArray(filter) || filter instanceof Set
            ? [...filter].includes(key)
            : typeof filter === 'function'
              ? Boolean(filter(data, key))
              : false;
        if (hit) chapterArtifacts.delete(key);
      }
    },
    loadTechnicalPlan: () => ({ outlineData: { outline } }),
    saveBidTemplateFieldValues(entries, options = {}) {
      const current = this.readBidTemplateFields();
      const scopedSet = Array.isArray(options.scopedFieldIds) ? new Set(options.scopedFieldIds) : null;
      current.fields = current.fields.map((field) => {
        if (scopedSet && !scopedSet.has(field.id)) return field;
        const next = { ...field };
        for (const k of ['value', 'selected', 'image_id', 'unresolved_reason', 'blank', 'link', 'fact_ref']) delete next[k];
        const entry = entries[field.id];
        return entry ? { ...next, ...entry } : next;
      });
      this.writeBidTemplateFieldsPayload(current);
    },
  };

  // 2. 各任务独立验证并落盘章节分片：
  // 2.1 c_bid（投标书）：补挖普通空格大小写总价槽位 + fact_ref 绑定，包号暂标 unresolved（测试后续被 c_eco 归一）
  const pkgBid = scanned.candidates.find(c => c.chapter_id === 'c_bid');
  const bidUnified = {
    template: {
      fields: [
        { name: '项目包号', subject: '本项目', fill_by: 'ai', candidate_ids: [pkgBid.candidate_id] },
        { name: '投标总报价小写', subject: '本项目', fill_by: 'ai', candidate_ids: ['p1'] },
        { name: '投标总报价大写', subject: '本项目', fill_by: 'ai', candidate_ids: ['p2'] },
      ],
      ignored_candidate_ids: [],
      positions: [
        { id: 'p1', at: 'b2', op: 'span', before: '￥', text: '␣', after: '元（人民币）' },
        { id: 'p2', at: 'b2', op: 'span', before: '大写：', text: '␣元整', after: '。' },
      ],
    },
    fill: {
      values: [
        { name: '投标总报价小写', fact_ref: { fact_key: 'bid_total_amount', form: 'amount' } },
        { name: '投标总报价大写', fact_ref: { fact_key: 'bid_total_amount', form: 'uppercase' } },
      ],
      rows: [],
      unresolved: [{ name: '项目包号', reason: '待核定包号' }],
    },
  };
  const bidCheck = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify(bidUnified),
    workspaceStore: mockStore,
    openXmlHelperService: service,
    catalog: mockCatalog,
    targetNodeIds: ['c_bid'],
    ruleId: 'bid-letter',
    mode: 'normal',
  });
  assert.deepEqual(bidCheck.issues, []);
  assert.match(bidCheck.filledPreviewText, /￥689400\.00元（人民币），大写：陆拾捌万玖仟肆佰元整。/, '预览正文必须精确呈现大小写总价且无重复元整');
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: mockStore,
    scopedChapterIds: ['c_bid'],
    ruleId: 'bid-letter',
    template: bidUnified.template,
    fill: bidUnified.fill,
    outline,
  });

  // 2.2 c_policy（残疾人福利性单位声明函）：不适用企业整章忽略候选，零虚假声明、零“日期：20”残字
  const policyCandIds = scanned.candidates.filter(c => c.chapter_id === 'c_policy').map(c => c.candidate_id);
  const policyUnified = {
    template: {
      fields: [],
      ignored_candidate_ids: policyCandIds,
    },
    fill: { values: [], rows: [], unresolved: [] },
  };
  const policyCheck = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify(policyUnified),
    workspaceStore: mockStore,
    openXmlHelperService: service,
    catalog: mockCatalog,
    targetNodeIds: ['c_policy'],
    ruleId: 'policy-declaration',
    mode: 'normal',
  });
  assert.deepEqual(policyCheck.issues, []);
  assert.match(policyCheck.filledPreviewText, /本单位（属于\/不属于）符合条件的残疾人福利性单位。/, '不适用声明函保持原表完整括注无虚假肯定句');
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: mockStore,
    scopedChapterIds: ['c_policy'],
    ruleId: 'policy-declaration',
    template: policyUnified.template,
    fill: policyUnified.fill,
    outline,
  });

  // 2.3 c_cfg（投标产品配置清单）：原表只有 1 行样板数据行（row=2，首列印死 "1"）+ 表底行（row=3），通过 fill.rows 自动推理扩行至 23 行！
  const cfgCands = scanned.candidates.filter(c => c.chapter_id === 'c_cfg');
  const cfgSeqCand = cfgCands.find(c => c.row_number === 2 && c.column_number === 1);
  const cfgNameCand = cfgCands.find(c => c.row_number === 2 && c.column_number === 2);
  const cfgModelCand = cfgCands.find(c => c.row_number === 2 && c.column_number === 3);
  const cfgFooterCand = cfgCands.find(c => c.row_number === 3);
  assert.ok(cfgSeqCand && cfgNameCand && cfgModelCand && cfgFooterCand, '空数据样板行首列纯数字 1 应自动扫为候选');
  assert.notEqual(cfgNameCand.suggested_name, '1', '首列纯数字序号不得污染右侧单元格的 suggested_name');
  const cfgRows = Array.from({ length: 23 }, (_, idx) => ({
    table_id: cfgNameCand.table_id,
    row: 2 + idx,
    values: [
      { name: '产品序号', value: String(idx + 1) },
      { name: '产品名称', value: `消防物联网终端-${idx + 1}` },
      { name: '品牌及规格型号', value: `海湾 GST-NT80${String(idx + 1).padStart(2, '0')}` },
    ],
  }));
  const cfgUnified = {
    template: {
      fields: [
        { name: '产品序号', subject: '投标产品', fill_by: 'ai', candidate_ids: [cfgSeqCand.candidate_id] },
        { name: '产品名称', subject: '投标产品', fill_by: 'ai', candidate_ids: [cfgNameCand.candidate_id] },
        { name: '品牌及规格型号', subject: '投标产品', fill_by: 'ai', candidate_ids: [cfgModelCand.candidate_id] },
        { name: '供货周期承诺', subject: '本项目', fill_by: 'ai', candidate_ids: [cfgFooterCand.candidate_id] },
        { name: '配置表响应结论', subject: '本项目', fill_by: 'ai', candidate_ids: ['p1'] },
      ],
      ignored_candidate_ids: [],
      // 注意这里故意同样使用 id="p1"，验证多章汇总时自动加章节前缀与 c_bid 的 p1 互不冲突，并验证表底顺延行上的 positions 正确移位！
      positions: [
        { id: 'p1', at: 'b7.r3.c3.p1', op: 'span', text: '完全响应' },
      ],
    },
    fill: {
      values: [
        { name: '供货周期承诺', value: '合同签订后30日历天内全部交付安装完毕' },
        { name: '配置表响应结论', value: '全部完全响应' },
      ],
      rows: cfgRows,
      unresolved: [],
    },
  };
  const cfgCheck = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify(cfgUnified),
    workspaceStore: mockStore,
    openXmlHelperService: service,
    catalog: mockCatalog,
    targetNodeIds: ['c_cfg'],
    ruleId: 'product-config-list',
    mode: 'normal',
  });
  assert.deepEqual(cfgCheck.issues, [], `23 行动态扩行校验应零报错：${JSON.stringify(cfgCheck.issues)}`);
  assert.match(cfgCheck.filledPreviewText, /GST-NT8023/, '效果预览应完整包含扩充出的第 23 行产品型号');
  assert.match(cfgCheck.filledPreviewText, /合同签订后30日历天内全部交付安装完毕/, '顺延后的表底第 25 行字段也须准确回填预览');
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: mockStore,
    scopedChapterIds: ['c_cfg'],
    ruleId: 'product-config-list',
    template: cfgUnified.template,
    fill: cfgUnified.fill,
    outline,
  });

  // 2.4 c_eco（节能环保清单）：填出项目包号 "/" + 两个非必填项合法留空 blank
  const ecoCands = scanned.candidates.filter(c => c.chapter_id === 'c_eco');
  const pkgEco = ecoCands.find(c => c.kind === 'text-placeholder');
  const ecoProd = ecoCands.find(c => c.column_number === 1);
  const ecoCert = ecoCands.find(c => c.column_number === 2);
  const ecoUnified = {
    template: {
      fields: [
        { name: '项目包号', subject: '本项目', fill_by: 'ai', candidate_ids: [pkgEco.candidate_id] },
        { name: '节能产品名称', subject: '节能产品', fill_by: 'ai', candidate_ids: [ecoProd.candidate_id] },
        { name: '节能认证证书编号', subject: '节能产品', fill_by: 'ai', candidate_ids: [ecoCert.candidate_id] },
      ],
      ignored_candidate_ids: [],
    },
    fill: {
      values: [{ name: '项目包号', value: '/' }],
      rows: [],
      unresolved: [],
      blank: [
        { name: '节能产品名称', reason: '非强制节能优惠项无认证证书留空' },
        { name: '节能认证证书编号', reason: '非强制节能优惠项无认证证书留空' },
      ],
    },
  };
  const ecoCheck = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify(ecoUnified),
    workspaceStore: mockStore,
    openXmlHelperService: service,
    catalog: mockCatalog,
    targetNodeIds: ['c_eco'],
    ruleId: 'energy-eco-list',
    mode: 'normal',
  });
  assert.deepEqual(ecoCheck.issues, []);

  // 验证专项任务（energy-eco-list）越界挂接附件到技术章 c_tech（编号 6）会被硬校验直接拦截
  const illegalCrossCheck = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify({
      ...ecoUnified,
      fill: {
        ...ecoUnified.fill,
        values: [...ecoUnified.fill.values, { name: '越界说明', value: '越界测试' }],
        generated: [{
          mode: 'attach',
          after: '6',
          title: '越界挂到技术章的附件',
          basis: '测试',
          blocks: [{ text: '{{越界说明}}' }],
          fields: [{ name: '越界说明', subject: '投标人', kind: 'text', fill_by: 'ai' }],
        }],
      },
    }),
    workspaceStore: mockStore,
    openXmlHelperService: service,
    catalog: mockCatalog,
    targetNodeIds: ['c_eco'],
    ruleId: 'energy-eco-list',
    mode: 'normal',
  });
  assert.ok(illegalCrossCheck.issues.some(i => i.severity === 'blocking' && /不在当前任务负责的目标章节范围内/.test(i.message)));

  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: mockStore,
    scopedChapterIds: ['c_eco'],
    ruleId: 'energy-eco-list',
    template: ecoUnified.template,
    fill: ecoUnified.fill,
    outline,
  });

  // 2.5 模拟通用模板填写任务（template-fill）把项目经理李晓明资信证明跨轨挂接到纯 HTML 技术小节 c_tech（目录编号 6）之后
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: mockStore,
    scopedChapterIds: [],
    ruleId: 'template-fill',
    isSingleSection: false,
    template: { fields: [], ignored_candidate_ids: [] },
    fill: {
      values: [{ name: '项目经理人员证明说明', value: '项目经理李晓明身份证、职称证与近三个月社保证明附后' }],
      rows: [],
      unresolved: [],
      generated: [{
        mode: 'attach',
        after: '6',
        title: '项目经理李晓明资格及社保证明材料',
        basis: '技术评分人员配备要求',
        blocks: [{ text: '{{项目经理人员证明说明}}' }],
        fields: [{ name: '项目经理人员证明说明', subject: '项目经理李晓明', kind: 'text', fill_by: 'ai' }],
      }],
    },
    outline,
  });
  assert.ok(chapterArtifacts.has('_attached_c_tech'), '跨轨挂接到技术小节后的附件应独立保存为 _attached_c_tech 分片');

  // 3. 执行全文唯一汇总组装与一次性回填渲染
  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: mockStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  assert.ok(fieldsPayload.fields.filter(f => f.name === '项目包号').every(f => f.value === '/' && !f.unresolved_reason), '跨章同名项目包号自动归一为 "/"');
  assert.equal(fieldsPayload.fields.filter(f => f.name === '品牌及规格型号').length, 23, '配置清单表扩充出完整 23 行字段控件');
  assert.equal(fieldsPayload.chapters.filter(c => c.generated && c.generated.after === 'c_tech').length, 1, '跨轨附后证明章节成功追加至底稿');
  const policyChapterOut = fieldsPayload.chapters.find(c => c.id === 'c_policy');
  assert.equal(policyChapterOut?.has_body_content, true, '0 字段的不适用政策声明函仍保留 has_body_content=true 路由标记');

  // 验证固定行高 exact 已松绑为 atLeast，且确认弹窗布局读取（read-template-layout）对 23 行扩行底稿完全通过
  const { readTemplateLayout } = require('../electron/services/pi/piOpenXmlTool.cjs');
  const blankXml = documentXml('technical-plan/unified-dual-blank.docx');
  assert.doesNotMatch(blankXml, /w:hRule="exact"/);
  assert.match(blankXml, /w:hRule="atLeast"/);
  const layoutJson = await readTemplateLayout({
    openXmlHelperService: service,
    input: mockStore.getBidTemplateBaseRelativePath(),
  });
  assert.ok(Array.isArray(layoutJson.blocks) && layoutJson.blocks.length >= 5);

  assert.equal(countPendingUnits(fieldsPayload.fields, fieldsPayload.fields.map(f => f.id)), 0, '全部必填已填且选填为 blank，待人工处理项应为 0');
  await renderBusinessTemplate({
    workspaceStore: mockStore,
    credentialLibraryService: { load: () => ({ images: [] }) },
    openXmlHelperService: service,
    fields: fieldsPayload.fields,
    runtimeFacts,
  });
  const filledXml = documentXml('technical-plan/unified-dual-filled.docx');
  const plainFilledText = filledXml.replace(/<[^>]+>/g, '');
  assert.match(plainFilledText, /￥689400\.00元（人民币），大写：陆拾捌万玖仟肆佰元整。/, '导出 Word《投标书》普通空格位置必须准确填入大小写总报价');
  assert.match(plainFilledText, /GST-NT8001/);
  assert.match(plainFilledText, /GST-NT8023/, '导出 Word《投标产品配置清单》必须包含动态扩充的第 23 行产品');
  assert.match(plainFilledText, /合同签订后30日历天内全部交付安装完毕/, '顺延后的表底行回填无误');
  assert.doesNotMatch(filledXml, /【待填写/, '全书零残留【待填写】');
  assert.doesNotMatch(filledXml, /FCE8E6/i, 'blank 留空项零粉色警示底纹');

  // 4. 验证用户在弹窗中人工改写某字段值后，单节重新生成其他章节重建底稿时人工修改值与跨轨技术章附件均 100% 保留！
  const footerField = fieldsPayload.fields.find(f => f.name === '供货周期承诺');
  await persistUserOverridesToChapterArtifacts({
    workspaceStore: mockStore,
    openXmlHelperService: service,
    prevFields: fieldsPayload.fields,
    nextEntries: {
      [footerField.id]: { value: '合同签订后20日历天内加急交付（人工确认修改）' },
    },
  });
  // 单节重跑 c_eco（isSingleSection = true）
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: mockStore,
    scopedChapterIds: ['c_eco'],
    ruleId: 'energy-eco-list',
    isSingleSection: true,
    template: ecoUnified.template,
    fill: ecoUnified.fill,
    outline,
  });
  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: mockStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
    preferredNodeIds: ['c_eco'],
  });
  assert.equal(
    fieldsPayload.fields.find(f => f.name === '供货周期承诺')?.value,
    '合同签订后20日历天内加急交付（人工确认修改）',
    '单节重跑其他章节重建底稿后，用户手工确认修改的值必须无损保留',
  );
  assert.equal(
    fieldsPayload.chapters.filter(c => c.generated && c.generated.after === 'c_tech').length,
    1,
    '单节重跑其他章节不得误删挂接在技术小节后的人员证明附件',
  );

  // 5. 验证确认弹窗清空已填普通字段/动态报价字段 vs 保留选填 blank 字段
  const dialogFields = [
    { id: 'df_name', name: '投标人名称', subject: '投标人', fill_by: 'ai', kind: 'text', value: '甲公司' },
    { id: 'df_price', name: '投标总价', subject: '投标人', fill_by: 'ai', kind: 'text', value: '120000.00', fact_ref: { fact_key: 'bid_total_amount', form: 'amount' } },
    { id: 'df_opt', name: '节能产品名称', subject: '节能产品', fill_by: 'ai', kind: 'text', blank: true },
  ];
  const afterClearEntries = buildConfirmedEntries(
    dialogFields,
    [],
    outline,
    { bid_total_amount: { status: 'ready', value: '120000.00', uppercase: '壹拾贰万元整' } },
  );
  assert.equal(afterClearEntries.df_name, undefined);
  assert.equal(afterClearEntries.df_price, undefined);
  assert.deepEqual(afterClearEntries.df_opt, { blank: true });
  const mergedDialogFields = dialogFields.map((f) => {
    const clean = { id: f.id, name: f.name, subject: f.subject, fill_by: f.fill_by, kind: f.kind };
    return afterClearEntries[f.id] ? { ...clean, ...afterClearEntries[f.id] } : clean;
  });
  assert.equal(summarizeFillStats(mergedDialogFields).unresolved.length, 2);
  assert.equal(countPendingUnits(mergedDialogFields, ['df_name', 'df_price', 'df_opt']), 2);
});

// 评审五项缺陷回归：1) 同章两张同结构规则表乱序 [T2, T1] 不串位；2) 改清单表第 2 行不覆盖第 3 行；3) 不同主体同名字段不误合并；4) 复合表自动扩行不复制表头不漏扩；5) 含纵向合并空白续接格的样板行扩行不报错。
test('评审五项缺陷回归：规则表乱序防串位、清单单行人工覆盖隔离、跨章不同主体防合并、复合表自动扩行、纵向合并续接格扩行', async () => {
  const {
    inferTableExpansions,
    splitAndSaveUnifiedChapterArtifacts,
    assembleBusinessTemplateFromChapterArtifacts,
    persistUserOverridesToChapterArtifacts,
    renderBusinessTemplate,
  } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  const {
    validateUnifiedBusinessFillContract,
    validateUnifiedRulePageContract,
  } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');

  // === 1. 同章两张同结构规则表按 [T2, T1] 乱序提交：汇总后各回各表，绝不互换 ===
  const ruleTableXml = (clauseText) => '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>'
    + `<w:tr>${cell(para('条款内容'))}${cell(para('响应情况'))}</w:tr>`
    + `<w:tr>${cell(para(clauseText))}${cell(para(''))}</w:tr>`
    + '</w:tbl>';
  const rpSourceName = 'review-rule-order-source';
  const rpScanned = await scanFile(rpSourceName, [
    para('偏离表汇总', '<w:pStyle w:val="1"/>'),
    para('一、技术偏离表'),
    ruleTableXml('技术条款A'),
    para('二、商务偏离表'),
    ruleTableXml('商务条款B'),
    sectPr(),
  ].join(''), [
    { id: 'c_rp', title: '偏离表汇总', auto_fill: true, rule_page: true, start_block: 0, end_block: 5 },
  ]);
  const rpOutline = [{ id: 'c_rp', title: '偏离表汇总', content_mode: 'rule-page', rule_basis: 'both' }];
  const rpCands = rpScanned.candidates.filter(c => c.chapter_id === 'c_rp');
  assert.equal(rpCands.length, 2, '应扫出两张规则表各自的 1 个待填格');
  const rpArts = new Map();
  let rpFieldsPayload = null;
  let rpSavedRules = null;
  const rpStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => Boolean(rpFieldsPayload),
    readBidTemplateScan: () => ({ version: 1, chapters: rpScanned.chapters, contexts: rpScanned.contexts, candidates: rpScanned.candidates }),
    readBidTemplateText: () => rpScanned.text,
    readContentGenerationRuntime: () => ({ runtimeFacts: {} }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${rpSourceName}.docx`,
    getBidTemplateBlankRelativePath: () => 'technical-plan/review-rp-blank.docx',
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/review-rp-gen.docx',
    getBidTemplateBaseRelativePath: () => 'technical-plan/review-rp-blank.docx',
    getBidTemplateRelativePath: () => 'technical-plan/review-rp-filled.docx',
    getBidTemplateFieldsRelativePath: () => 'technical-plan/review-rp-fields.json',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, 'technical-plan/review-rp-fields.json'), 'utf8')),
    writeBidTemplateFieldsPayload: next => {
      rpFieldsPayload = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, 'technical-plan/review-rp-fields.json'), JSON.stringify(next, null, 2), 'utf8');
      return rpFieldsPayload;
    },
    readRulePageTables: () => rpSavedRules,
    saveRulePageTables: next => { rpSavedRules = JSON.parse(JSON.stringify(next)); },
    readBusinessChapterArtifact: id => (rpArts.has(id) ? JSON.parse(JSON.stringify(rpArts.get(id))) : null),
    writeBusinessChapterArtifact: (id, data) => { rpArts.set(id, JSON.parse(JSON.stringify(data))); },
    readBusinessChapterArtifacts: () => [...rpArts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
    removeBusinessChapterArtifacts: () => {},
    loadTechnicalPlan: () => ({ outlineData: { outline: rpOutline } }),
  };
  const rpCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline: rpOutline };
      if (key === 'tender.analysis') return { scoringReferences: {} };
      if (key === 'credentials.library') return { imageIds: new Set() };
      if (key === 'runtime.facts') return {};
      throw new Error(`unexpected key: ${key}`);
    },
  };
  // 故意按 [T2, T1] 倒序提交两张规则表
  const rpPayload = {
    template: {
      fields: [
        { name: '技术偏离响应', subject: '技术偏离表', fill_by: 'rule', candidate_ids: [rpCands[0].candidate_id] },
        { name: '商务偏离响应', subject: '商务偏离表', fill_by: 'rule', candidate_ids: [rpCands[1].candidate_id] },
      ],
      ignored_candidate_ids: [],
    },
    tables: [
      { id: 'T2', rows: [{ from: 2, values: { 响应情况: '商务无偏离-应入表二' } }] },
      { id: 'T1', rows: [{ from: 2, values: { 响应情况: '技术无偏离-应入表一' } }] },
    ],
    unresolved: [],
  };
  const rpValidated = await validateUnifiedRulePageContract({
    rawContent: JSON.stringify(rpPayload),
    workspaceStore: rpStore,
    openXmlHelperService: service,
    catalog: rpCatalog,
    targetNodeIds: ['c_rp'],
  });
  assert.deepEqual(rpValidated.issues, []);
  assert.deepEqual(rpValidated.value.rawTables.map(t => [t.source_spec_id, t.chapter_spec_index]), [['T1', 0], ['T2', 1]]);
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: rpStore,
    outline: rpOutline,
    ruleId: 'rule-page',
    isRulePage: true,
    scopedChapterIds: ['c_rp'],
    template: rpValidated.value.template,
    fill: rpValidated.value.fill,
    ruleTables: rpValidated.value.rawTables,
    ruleUnresolved: rpValidated.value.rawUnresolved,
  });
  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: rpStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  await renderBusinessTemplate({
    workspaceStore: rpStore,
    credentialLibraryService: { load: () => ({ images: [] }) },
    openXmlHelperService: service,
    fields: rpFieldsPayload.fields,
  });
  const rpXml = documentXml('technical-plan/review-rp-filled.docx');
  const rpTablesXml = [...rpXml.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>/g)].map(m => m[0].replace(/<[^>]+>/g, ''));
  assert.equal(rpTablesXml.length, 2);
  assert.match(rpTablesXml[0], /技术条款A[\s\S]*技术无偏离-应入表一/, '第一张表必须填入 T1 的内容');
  assert.match(rpTablesXml[1], /商务条款B[\s\S]*商务无偏离-应入表二/, '第二张表必须填入 T2 的内容');

  // === 2 & 3. 清单表仅改第 2 行不覆盖第 3 行 + 跨章不同主体同名字段（投标人/制造商「联系电话」）不误合并 ===
  const listAndSubjectName = 'review-override-subject-source';
  const multiRowTable = '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>'
    + `<w:tr>${cell(para('产品名称'))}${cell(para('规格型号'))}</w:tr>`
    + `<w:tr>${cell(para(''))}${cell(para(''))}</w:tr>`
    + `<w:tr>${cell(para(''))}${cell(para(''))}</w:tr>`
    + `<w:tr>${cell(para(''))}${cell(para(''))}</w:tr>`
    + '</w:tbl>';
  const lsScanned = await scanFile(listAndSubjectName, [
    para('投标书', '<w:pStyle w:val="1"/>'),
    para('联系电话：__________'),
    para('制造商授权书', '<w:pStyle w:val="1"/>'),
    para('联系电话：__________'),
    para('配置清单', '<w:pStyle w:val="1"/>'),
    multiRowTable,
    sectPr(),
  ].join(''), [
    { id: 'c_b', title: '投标书', auto_fill: true, start_block: 0, end_block: 2 },
    { id: 'c_m', title: '制造商授权书', auto_fill: true, start_block: 2, end_block: 4 },
    { id: 'c_l', title: '配置清单', auto_fill: true, start_block: 4, end_block: 6 },
  ]);
  const lsOutline = [
    { id: 'c_b', title: '投标书', content_mode: 'bid-letter' },
    { id: 'c_m', title: '制造商授权书', content_mode: 'template-fill' },
    { id: 'c_l', title: '配置清单', content_mode: 'product-config-list' },
  ];
  const lsArts = new Map();
  let lsFieldsPayload = null;
  const lsStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => Boolean(lsFieldsPayload),
    readBidTemplateScan: () => ({ version: 1, chapters: lsScanned.chapters, contexts: lsScanned.contexts, candidates: lsScanned.candidates }),
    readBidTemplateText: () => lsScanned.text,
    readContentGenerationRuntime: () => ({ runtimeFacts: {} }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${listAndSubjectName}.docx`,
    getBidTemplateBlankRelativePath: () => 'technical-plan/review-ls-blank.docx',
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/review-ls-gen.docx',
    getBidTemplateBaseRelativePath: () => 'technical-plan/review-ls-blank.docx',
    getBidTemplateRelativePath: () => 'technical-plan/review-ls-filled.docx',
    getBidTemplateFieldsRelativePath: () => 'technical-plan/review-ls-fields.json',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, 'technical-plan/review-ls-fields.json'), 'utf8')),
    writeBidTemplateFieldsPayload: next => {
      lsFieldsPayload = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, 'technical-plan/review-ls-fields.json'), JSON.stringify(next, null, 2), 'utf8');
      return lsFieldsPayload;
    },
    readRulePageTables: () => null,
    readBusinessChapterArtifact: id => (lsArts.has(id) ? JSON.parse(JSON.stringify(lsArts.get(id))) : null),
    writeBusinessChapterArtifact: (id, data) => { lsArts.set(id, JSON.parse(JSON.stringify(data))); },
    readBusinessChapterArtifacts: () => [...lsArts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
    removeBusinessChapterArtifacts: () => {},
    loadTechnicalPlan: () => ({ outlineData: { outline: lsOutline } }),
  };
  const bidderPhoneCand = lsScanned.candidates.find(c => c.chapter_id === 'c_b');
  const mfrPhoneCand = lsScanned.candidates.find(c => c.chapter_id === 'c_m');
  const listCands = lsScanned.candidates.filter(c => c.chapter_id === 'c_l');
  const listTableId = listCands[0].table_id;
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: lsStore,
    outline: lsOutline,
    ruleId: 'bid-letter',
    scopedChapterIds: ['c_b'],
    template: {
      fields: [{ name: '联系电话', subject: '投标人', fill_by: 'ai', candidate_ids: [bidderPhoneCand.candidate_id] }],
      ignored_candidate_ids: [],
    },
    fill: { values: [{ name: '联系电话', value: '022-11111111' }], rows: [], unresolved: [] },
  });
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: lsStore,
    outline: lsOutline,
    ruleId: 'template-fill',
    scopedChapterIds: ['c_m'],
    template: {
      fields: [{ name: '联系电话', subject: '制造商', fill_by: 'ai', candidate_ids: [mfrPhoneCand.candidate_id] }],
      ignored_candidate_ids: [],
    },
    fill: { values: [{ name: '联系电话', value: '010-99999999' }], rows: [], unresolved: [] },
  });
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: lsStore,
    outline: lsOutline,
    ruleId: 'product-config-list',
    scopedChapterIds: ['c_l'],
    template: {
      fields: [
        { name: '产品名称', subject: '投标产品', fill_by: 'ai', candidate_ids: listCands.filter(c => c.column_number === 1).map(c => c.candidate_id) },
        { name: '规格型号', subject: '投标产品', fill_by: 'ai', candidate_ids: listCands.filter(c => c.column_number === 2).map(c => c.candidate_id) },
      ],
      ignored_candidate_ids: [],
    },
    fill: {
      values: [],
      rows: [
        { table_id: listTableId, row: 2, values: [{ name: '产品名称', value: '设备甲' }, { name: '规格型号', value: 'M-01' }] },
        { table_id: listTableId, row: 3, values: [{ name: '产品名称', value: '设备乙' }, { name: '规格型号', value: 'M-02' }] },
        { table_id: listTableId, row: 4, values: [{ name: '产品名称', value: '设备丙' }, { name: '规格型号', value: 'M-03' }] },
      ],
      unresolved: [],
    },
  });
  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: lsStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  const bidderPhoneField = lsFieldsPayload.fields.find(f => f.subject === '投标人');
  const mfrPhoneField = lsFieldsPayload.fields.find(f => f.subject === '制造商');
  assert.ok(bidderPhoneField && mfrPhoneField && bidderPhoneField.name !== mfrPhoneField.name, '不同主体的同名字段必须拆分为独立字段名');
  assert.equal(bidderPhoneField.value, '022-11111111');
  assert.equal(mfrPhoneField.value, '010-99999999', '投标人与制造商联系电话不得共用同一号码');

  // 仅人工修改第 2 行（row=2）的“规格型号”，验证重建底稿后第 3、4 行不被覆盖
  const row2ModelField = lsFieldsPayload.fields.find(f => f.name === '规格型号' && f.row === 2);
  const fullEntries = Object.fromEntries(lsFieldsPayload.fields.map(f => [f.id, { value: f.value }]));
  fullEntries[row2ModelField.id] = { value: 'M-01-人工改' };
  await persistUserOverridesToChapterArtifacts({
    workspaceStore: lsStore,
    openXmlHelperService: service,
    prevFields: lsFieldsPayload.fields,
    nextEntries: fullEntries,
  });
  assert.equal(lsArts.get('c_l').user_overrides['name\u0000规格型号'], undefined, '表格行修改不得写入整列通用覆盖键');
  // 模拟重生成其他章后重新汇总组装底稿
  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: lsStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
    preferredNodeIds: ['c_b'],
  });
  assert.equal(lsFieldsPayload.fields.find(f => f.name === '规格型号' && f.row === 2)?.value, 'M-01-人工改');
  assert.equal(lsFieldsPayload.fields.find(f => f.name === '规格型号' && f.row === 3)?.value, 'M-02', '未修改的第 3 行不得被第 2 行覆盖');
  assert.equal(lsFieldsPayload.fields.find(f => f.name === '规格型号' && f.row === 4)?.value, 'M-03', '未修改的第 4 行不得被第 2 行覆盖');

  // === 4. 复合表格（第 1 行投标人信息 + 第 2 行列头 + 第 3 行数据样板 + 第 4 行合计）自动扩行不复制表头不漏扩 ===
  const compositeTable = '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="3500"/><w:gridCol w:w="3500"/></w:tblGrid>'
    + `<w:tr>${cell(para('投标人名称：__________'), '<w:gridSpan w:val="3"/>')}</w:tr>`
    + `<w:tr>${cell(para('序号'))}${cell(para('产品名称'))}${cell(para('数量'))}</w:tr>`
    + `<w:tr>${cell(para('1'))}${cell(para(''))}${cell(para(''))}</w:tr>`
    + `<w:tr>${cell(para('合计'))}${cell(para('总数量：__________'), '<w:gridSpan w:val="2"/>')}</w:tr>`
    + '</w:tbl>';
  const compName = 'review-composite-expand-source';
  const compScanned = await scanFile(compName, [
    para('产品配置清单', '<w:pStyle w:val="1"/>'),
    compositeTable,
    sectPr(),
  ].join(''), [{ id: 'c_comp', title: '产品配置清单', auto_fill: true, start_block: 0, end_block: 2 }]);
  const compOutline = [{ id: 'c_comp', title: '产品配置清单', content_mode: 'product-config-list' }];
  const compCands = compScanned.candidates;
  const headerCand = compCands.find(c => c.row_number === 1);
  const seqCand = compCands.find(c => c.row_number === 3 && c.column_number === 1);
  const prodCand = compCands.find(c => c.row_number === 3 && c.column_number === 2);
  const qtyCand = compCands.find(c => c.row_number === 3 && c.column_number === 3);
  const totalCand = compCands.find(c => c.row_number === 4);
  assert.ok(seqCand, '复合表第 3 行空数据样板行首列数字 1 应自动扫为候选');
  const compTableId = prodCand.table_id;
  const compTemplate = {
    fields: [
      { name: '投标人名称', subject: '投标人', fill_by: 'ai', candidate_ids: [headerCand.candidate_id] },
      { name: '序号', subject: '投标产品', fill_by: 'ai', candidate_ids: [seqCand.candidate_id] },
      { name: '产品名称', subject: '投标产品', fill_by: 'ai', candidate_ids: [prodCand.candidate_id] },
      { name: '数量', subject: '投标产品', fill_by: 'ai', candidate_ids: [qtyCand.candidate_id] },
      { name: '总数量', subject: '投标产品', fill_by: 'ai', candidate_ids: [totalCand.candidate_id] },
    ],
    ignored_candidate_ids: [],
  };
  const makeCompFill = (count) => ({
    values: [
      { name: '投标人名称', value: '易标测试科技有限公司' },
      { name: '总数量', value: `${count * 10}台` },
    ],
    rows: Array.from({ length: count }, (_, idx) => ({
      table_id: compTableId,
      row: 3 + idx,
      values: [
        { name: '序号', value: String(idx + 1) },
        { name: '产品名称', value: `主机-${idx + 1}` },
        { name: '数量', value: '10台' },
      ],
    })),
    unresolved: [],
  });
  // 填 2 条数据（row 3, 4）-> 必须从 template_row=3 扩成 2 行，绝不漏扩
  assert.deepEqual(inferTableExpansions(compTemplate, makeCompFill(2), compCands).table_expansions, [
    { table_id: compTableId, template_row: 3, row_count: 2 },
  ]);
  // 填 3 条数据（row 3, 4, 5）-> 必须从 template_row=3 扩成 3 行，绝不复制第 1 行投标人信息
  assert.deepEqual(inferTableExpansions(compTemplate, makeCompFill(3), compCands).table_expansions, [
    { table_id: compTableId, template_row: 3, row_count: 3 },
  ]);
  const compStore = {
    hasBidTemplate: () => true,
    readBidTemplateScan: () => ({ version: 1, chapters: compScanned.chapters, contexts: compScanned.contexts, candidates: compCands }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${compName}.docx`,
    getBidTemplateRelativePath: () => 'technical-plan/review-comp-filled.docx',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
  };
  const compCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline: compOutline };
      if (key === 'credentials.library') return { imageIds: new Set() };
      if (key === 'runtime.facts') return {};
      throw new Error(`unexpected key: ${key}`);
    },
  };
  for (const rowCount of [2, 3]) {
    const checkRes = await validateUnifiedBusinessFillContract({
      rawContent: JSON.stringify({ template: compTemplate, fill: makeCompFill(rowCount) }),
      workspaceStore: compStore,
      openXmlHelperService: service,
      catalog: compCatalog,
      targetNodeIds: ['c_comp'],
      ruleId: 'product-config-list',
      mode: 'normal',
    });
    assert.deepEqual(checkRes.issues, [], `复合表填 ${rowCount} 行应零报错：${JSON.stringify(checkRes.issues)}`);
    assert.equal((checkRes.filledPreviewText.match(/易标测试科技有限公司/g) || []).length, 1, '表头投标人信息行只能出现 1 次，不得被扩行复制');
    assert.match(checkRes.filledPreviewText, new RegExp(`主机-${rowCount}`), '应包含扩出的最后一条数据');
    assert.match(checkRes.filledPreviewText, new RegExp(`总数量：${rowCount * 10}台`), '表底合计行应顺延并正常填入');
  }

  // === 5. 样板行含纵向合并空白续接格（vMerge continue）时扩行不报错且保留合并续接标记 ===
  const vMergeTable = '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="2200"/><w:gridCol w:w="3800"/><w:gridCol w:w="3000"/></w:tblGrid>'
    + `<w:tr>${cell(para('系统分类'))}${cell(para('设备名称'))}${cell(para('数量'))}</w:tr>`
    + `<w:tr>${cell(para('核心设备'), '<w:vMerge w:val="restart"/>')}${cell(para('示例主机（参考）'))}${cell(para('1台'))}</w:tr>`
    + `<w:tr>${cell(para(''), '<w:vMerge/>')}${cell(para(''))}${cell(para(''))}</w:tr>`
    + '</w:tbl>';
  const vmName = 'review-vmerge-expand-source';
  const vmScanned = await scanFile(vmName, [
    para('分系统设备表', '<w:pStyle w:val="1"/>'),
    vMergeTable,
    sectPr(),
  ].join(''), [{ id: 'c_vm', title: '分系统设备表', auto_fill: true, start_block: 0, end_block: 2 }]);
  assert.equal(vmScanned.candidates.length, 2, '第 3 行纵向合并空白续接格不生成候选，仅第 2、3 列生成 2 个候选');
  const vmDevCand = vmScanned.candidates.find(c => c.column_number === 2);
  const vmQtyCand = vmScanned.candidates.find(c => c.column_number === 3);
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: `technical-plan/${vmName}.docx`,
      output: 'technical-plan/review-vmerge-template.docx',
      fields_output: 'technical-plan/review-vmerge-fields.json',
      fields: [
        { candidate_id: vmDevCand.candidate_id, name: '设备名称', subject: '投标产品', fill_by: 'ai' },
        { candidate_id: vmQtyCand.candidate_id, name: '数量', subject: '投标产品', fill_by: 'ai' },
      ],
      ignored_candidate_ids: [],
      table_expansions: [{ table_id: vmDevCand.table_id, template_row: 3, row_count: 4 }],
    },
    timeoutMs: 60000,
  });
  const vmDefs = readJson('technical-plan/review-vmerge-fields.json');
  assert.equal(vmDefs.fields.length, 8, '扩至 4 行数据后应准确生成 4×2=8 个字段控件，不因续接格多出未分类候选');
  const vmOutXml = documentXml('technical-plan/review-vmerge-template.docx');
  assertWordStructure(vmOutXml, '纵向合并续接格扩行');
  const vmRows = [...vmOutXml.matchAll(/<w:tr[\s\S]*?<\/w:tr>/g)].map(m => m[0]);
  assert.equal(vmRows.length, 6, '表头 1 行 + 起始示例 1 行 + 扩行后数据 4 行 = 共 6 行');
  for (let rowIdx = 2; rowIdx < 6; rowIdx += 1) {
    const firstCell = vmRows[rowIdx].match(/<w:tc>[\s\S]*?<\/w:tc>/)?.[0] || '';
    assert.match(firstCell, /<w:vMerge\s*\/>/, `第 ${rowIdx + 1} 行首列应保留纵向合并续接属性`);
  }
});

// 评审二轮两项缺陷回归：1) 跨章金额联动（甲章绑定动态事实，乙章 links 引用甲章）拆分与组装后保留取值、fact_ref、弹窗联动并支持改价刷新；2) 仅含标题+待删格式说明段的章节在 removals 清理后允许 generated mode="body" 补写正文。
test('评审二轮回归：跨章金额联动保留与改价刷新、删除格式说明后允许 mode=body 补写正文', async () => {
  const {
    splitAndSaveUnifiedChapterArtifacts,
    assembleBusinessTemplateFromChapterArtifacts,
    applyRuntimeFactsToFields,
    loadBusinessFillReview,
  } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  const {
    validateUnifiedBusinessFillContract,
  } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');

  // === 1. 跨章金额联动：甲章小写总价绑定动态事实，乙章大写金额引用甲章 ===
  const linkSourceName = 'review2-cross-link-source';
  const linkScanned = await scanFile(linkSourceName, [
    para('投标书', '<w:pStyle w:val="1"/>'),
    para('本项目投标总价小写：_____元。'),
    para('唱标一览表', '<w:pStyle w:val="1"/>'),
    para('本项目投标总价大写：_____。'),
    sectPr(),
  ].join(''), [
    { id: 'c_bid', title: '投标书', auto_fill: true, start_block: 0, end_block: 2 },
    { id: 'c_open', title: '唱标一览表', auto_fill: true, start_block: 2, end_block: 4 },
  ]);
  const linkOutline = [
    { id: 'c_bid', title: '投标书', content_mode: 'template-fill' },
    { id: 'c_open', title: '唱标一览表', content_mode: 'template-fill' },
  ];
  const bidCand = linkScanned.candidates.find(c => c.chapter_id === 'c_bid');
  const openCand = linkScanned.candidates.find(c => c.chapter_id === 'c_open');
  assert.ok(bidCand && openCand, '甲乙两章应各扫出 1 个金额待填候选');

  let currentFacts = {
    bid_total_amount: { value: '689400.00', uppercase: '陆拾捌万玖仟肆佰元整' },
  };
  const linkArts = new Map();
  let linkFieldsPayload = null;
  const linkStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => Boolean(linkFieldsPayload),
    readBidTemplateScan: () => ({ version: 1, chapters: linkScanned.chapters, contexts: linkScanned.contexts, candidates: linkScanned.candidates }),
    readBidTemplateText: () => linkScanned.text,
    readContentGenerationRuntime: () => ({ runtimeFacts: currentFacts }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${linkSourceName}.docx`,
    getBidTemplateBlankRelativePath: () => 'technical-plan/review2-link-blank.docx',
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/review2-link-gen.docx',
    getBidTemplateBaseRelativePath: () => 'technical-plan/review2-link-blank.docx',
    getBidTemplateRelativePath: () => 'technical-plan/review2-link-filled.docx',
    getBidTemplateFieldsRelativePath: () => 'technical-plan/review2-link-fields.json',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, 'technical-plan/review2-link-fields.json'), 'utf8')),
    writeBidTemplateFieldsPayload: next => {
      linkFieldsPayload = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, 'technical-plan/review2-link-fields.json'), JSON.stringify(next, null, 2), 'utf8');
      return linkFieldsPayload;
    },
    readRulePageTables: () => null,
    readBusinessChapterArtifact: id => (linkArts.has(id) ? JSON.parse(JSON.stringify(linkArts.get(id))) : null),
    writeBusinessChapterArtifact: (id, data) => { linkArts.set(id, JSON.parse(JSON.stringify(data))); },
    readBusinessChapterArtifacts: () => [...linkArts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
    removeBusinessChapterArtifacts: () => {},
    loadTechnicalPlan: () => ({ outlineData: { outline: linkOutline } }),
  };
  const linkCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline: linkOutline };
      if (key === 'credentials.library') return { imageIds: new Set() };
      if (key === 'runtime.facts') return currentFacts;
      throw new Error(`unexpected key: ${key}`);
    },
  };
  const linkPayload = {
    template: {
      fields: [
        { name: '投标总价小写', subject: '本项目', fill_by: 'ai', candidate_ids: [bidCand.candidate_id] },
        { name: '投标总价大写', subject: '本项目', fill_by: 'ai', candidate_ids: [openCand.candidate_id] },
      ],
      ignored_candidate_ids: [],
    },
    fill: {
      values: [
        { name: '投标总价小写', fact_ref: { fact_key: 'bid_total_amount', form: 'amount' } },
      ],
      rows: [],
      unresolved: [],
      links: [
        { target: { name: '投标总价大写' }, source: { name: '投标总价小写' }, form: 'uppercase' },
      ],
    },
  };
  const linkChecked = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify(linkPayload),
    workspaceStore: linkStore,
    openXmlHelperService: service,
    catalog: linkCatalog,
    targetNodeIds: ['c_bid', 'c_open'],
    ruleId: 'template-fill',
    mode: 'normal',
  });
  assert.deepEqual(linkChecked.issues, [], `跨章联动沙盒校验应零报错：${JSON.stringify(linkChecked.issues)}`);
  assert.match(linkChecked.filledPreviewText, /陆拾捌万玖仟肆佰元整/);

  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: linkStore,
    outline: linkOutline,
    ruleId: 'template-fill',
    isRulePage: false,
    isSingleSection: false,
    scopedChapterIds: ['c_bid', 'c_open'],
    template: linkChecked.value.template,
    fill: linkChecked.value.fill,
  });
  const savedOpenArt = linkArts.get('c_open');
  assert.equal(savedOpenArt.fill.links.length, 1, '拆分保存后乙章应保留跨章联动声明');
  assert.equal(savedOpenArt.fill.links[0].source.source_chapter_id, 'c_bid', '跨章联动应记录来源章节 ID');

  const assembledLink = await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: linkStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  const lowerField = assembledLink.payload.fields.find(f => f.name === '投标总价小写');
  const upperField = assembledLink.payload.fields.find(f => f.name === '投标总价大写');
  assert.equal(lowerField?.value, '689400.00');
  assert.equal(upperField?.value, '陆拾捌万玖仟肆佰元整', '组装后乙章大写金额应保留换算结果');
  assert.deepEqual(upperField?.fact_ref, { fact_key: 'bid_total_amount', form: 'uppercase' }, '组装后乙章应派生并保留动态事实绑定');
  assert.deepEqual(upperField?.link, { source: lowerField.id, form: 'uppercase' }, '组装后乙章应保留指向甲章最新字段 ID 的联动');

  // 模拟单节改价刷新动态事实，甲乙两章均同步更新
  currentFacts = {
    bid_total_amount: { value: '712000.00', uppercase: '柒拾壹万贰仟元整' },
  };
  const refreshed = applyRuntimeFactsToFields(assembledLink.payload.fields, currentFacts);
  assert.equal(refreshed.nextFields.find(f => f.name === '投标总价小写')?.value, '712000.00');
  assert.equal(refreshed.nextFields.find(f => f.name === '投标总价大写')?.value, '柒拾壹万贰仟元整');

  // 确认弹窗快照仍保留跨章联动关系，前端改甲章小写可实时联动乙章大写
  const reviewSnapshot = await loadBusinessFillReview({
    workspaceStore: linkStore,
    credentialLibraryService: { load: () => ({ images: [] }) },
    openXmlHelperService: service,
  });
  const upperReviewUnit = reviewSnapshot.units.find(u => u.name === '投标总价大写');
  assert.equal(upperReviewUnit?.value, '柒拾壹万贰仟元整');
  assert.deepEqual(upperReviewUnit?.link, {
    key: 'name\u0000投标总价小写',
    form: 'uppercase',
    source_name: '投标总价小写',
  });

  // === 2. 待删格式说明段经 removals 清理后，允许 generated mode="body" 补写正文 ===
  const noteSourceName = 'review2-removable-note-source';
  const noteText = '（注：此处附投标人近六个月依法缴纳税收证明复印件并加盖公章）';
  const noteScanned = await scanFile(noteSourceName, [
    para('依法缴纳税收证明', '<w:pStyle w:val="1"/>'),
    para(noteText),
    sectPr(),
  ].join(''), [
    { id: 'c_tax', title: '依法缴纳税收证明', auto_fill: true, start_block: 0, end_block: 2 },
  ]);
  assert.equal(noteScanned.chapters[0]?.has_body_content, true, '预扫描删前应因存在格式说明段判为 has_body_content=true');
  const noteOutline = [{ id: 'c_tax', title: '依法缴纳税收证明', content_mode: 'template-fill' }];
  const noteArts = new Map();
  let noteFieldsPayload = null;
  const noteStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => Boolean(noteFieldsPayload),
    readBidTemplateScan: () => ({ version: 1, chapters: noteScanned.chapters, contexts: noteScanned.contexts, candidates: noteScanned.candidates }),
    readBidTemplateText: () => noteScanned.text,
    readContentGenerationRuntime: () => ({ runtimeFacts: {} }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${noteSourceName}.docx`,
    getBidTemplateBlankRelativePath: () => 'technical-plan/review2-note-blank.docx',
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/review2-note-gen.docx',
    getBidTemplateBaseRelativePath: () => (
      fs.existsSync(path.join(workspace, 'technical-plan/review2-note-gen.docx'))
        ? 'technical-plan/review2-note-gen.docx'
        : 'technical-plan/review2-note-blank.docx'
    ),
    getBidTemplateRelativePath: () => 'technical-plan/review2-note-filled.docx',
    getBidTemplateFieldsRelativePath: () => 'technical-plan/review2-note-fields.json',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, 'technical-plan/review2-note-fields.json'), 'utf8')),
    writeBidTemplateFieldsPayload: next => {
      noteFieldsPayload = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, 'technical-plan/review2-note-fields.json'), JSON.stringify(next, null, 2), 'utf8');
      return noteFieldsPayload;
    },
    readRulePageTables: () => null,
    readBusinessChapterArtifact: id => (noteArts.has(id) ? JSON.parse(JSON.stringify(noteArts.get(id))) : null),
    writeBusinessChapterArtifact: (id, data) => { noteArts.set(id, JSON.parse(JSON.stringify(data))); },
    readBusinessChapterArtifacts: () => [...noteArts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
    removeBusinessChapterArtifacts: () => {},
    loadTechnicalPlan: () => ({ outlineData: { outline: noteOutline } }),
  };
  const noteCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline: noteOutline };
      if (key === 'credentials.library') return { imageIds: new Set(['img_tax']) };
      if (key === 'runtime.facts') return {};
      throw new Error(`unexpected key: ${key}`);
    },
  };
  const ignoredNoteCands = noteScanned.candidates.map(c => c.candidate_id);
  const bodyGenFill = {
    values: [{ name: '纳税证明材料说明', value: '本单位近六个月依法缴纳税收，相关完税凭证如下。' }],
    rows: [],
    unresolved: [],
    generated: [
      {
        mode: 'body',
        after: '1',
        basis: '资格审查要求提供依法缴纳税收证明',
        blocks: [{ text: '{{纳税证明材料说明}}' }],
        fields: [{ name: '纳税证明材料说明', subject: '投标人', kind: 'text', fill_by: 'ai' }],
      },
    ],
  };

  // 未删除格式说明时仍被拦截，防止误覆盖真实正文
  const blockedWithoutRemoval = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify({
      template: { fields: [], ignored_candidate_ids: ignoredNoteCands },
      fill: bodyGenFill,
    }),
    workspaceStore: noteStore,
    openXmlHelperService: service,
    catalog: noteCatalog,
    targetNodeIds: ['c_tax'],
    ruleId: 'template-fill',
    mode: 'normal',
  });
  assert.equal(blockedWithoutRemoval.value, null, '未删除说明段时不应允许 mode="body" 补写正文');
  assert.match(blockedWithoutRemoval.issues.map(i => i.message).join('\n'), /已有正文或待填字段/);

  // 将格式说明段列入 removals 清理后，沙盒校验通过
  const passedWithRemoval = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify({
      template: {
        fields: [],
        ignored_candidate_ids: ignoredNoteCands,
        removals: [{ at: 'b1', text: noteText }],
      },
      fill: bodyGenFill,
    }),
    workspaceStore: noteStore,
    openXmlHelperService: service,
    catalog: noteCatalog,
    targetNodeIds: ['c_tax'],
    ruleId: 'template-fill',
    mode: 'normal',
  });
  assert.deepEqual(passedWithRemoval.issues, [], `删除格式说明后应允许 mode="body" 补写正文：${JSON.stringify(passedWithRemoval.issues)}`);

  // 拆分落盘并全局组装，确认生成的 body 正文章节与填值完整保留（不被二次组装丢弃）
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: noteStore,
    outline: noteOutline,
    ruleId: 'template-fill',
    isRulePage: false,
    isSingleSection: false,
    scopedChapterIds: ['c_tax'],
    template: passedWithRemoval.value.template,
    fill: passedWithRemoval.value.fill,
  });
  const assembledNote = await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: noteStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  const bodyGenChapter = assembledNote.payload.chapters.find(ch => ch.generated?.mode === 'body' && ch.generated?.after === 'c_tax');
  assert.ok(bodyGenChapter, '全局组装后应保留经 removals 清理后补充的 mode="body" 正文章节');
  const bodyGenField = assembledNote.payload.fields.find(f => f.name === '纳税证明材料说明');
  assert.equal(bodyGenField?.value, '本单位近六个月依法缴纳税收，相关完税凭证如下。');

  // === 3. 万元动态事实绑定 amount_wan：精确整数分折算、占位态与改价同步刷新 ===
  const { resolveFactRefDisplayValue } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  assert.equal(
    resolveFactRefDisplayValue({ fact_key: 'bid_total_amount', form: 'amount_wan' }, { bid_total_amount: { status: 'ready', cents: 68940000, value: '689400.00' } }),
    '68.94',
  );
  assert.equal(
    resolveFactRefDisplayValue({ fact_key: 'bid_total_amount', form: 'amount_wan' }, { bid_total_amount: { status: 'ready', cents: 68945025, value: '689450.25' } }),
    '68.945025',
  );
  assert.equal(
    resolveFactRefDisplayValue({ fact_key: 'bid_total_amount', form: 'amount_wan' }, { bid_total_amount: { status: 'ready', cents: 70000000, value: '700000.00' } }),
    '70.00',
  );
  assert.equal(
    resolveFactRefDisplayValue({ fact_key: 'bid_total_amount', form: 'amount_wan' }, { bid_total_amount: { status: 'placeholder', cents: null, value: '【待填写：投标总价】' } }),
    '【待填写：投标总价（万元）】',
  );

  const wanSourceName = 'review2-wan-factref-source';
  const wanScanned = await scanFile(wanSourceName, [
    para('投标函', '<w:pStyle w:val="1"/>'),
    para('投标总报价：_____万元，大写：_____。'),
    sectPr(),
  ].join(''), [
    { id: 'c_wan', title: '投标函', auto_fill: true, start_block: 0, end_block: 2 },
  ]);
  const wanOutline = [{ id: 'c_wan', title: '投标函', content_mode: 'bid-letter' }];
  const [wanLowerCand, wanUpperCand] = wanScanned.candidates;
  let wanFacts = {
    bid_total_amount: { status: 'ready', cents: 68940000, value: '689400.00', uppercase: '陆拾捌万玖仟肆佰元整' },
  };
  const wanStore = {
    hasBidTemplate: () => true,
    readBidTemplateScan: () => ({ version: 1, chapters: wanScanned.chapters, contexts: wanScanned.contexts, candidates: wanScanned.candidates }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${wanSourceName}.docx`,
    getBidTemplateRelativePath: () => 'technical-plan/review2-wan-filled.docx',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
  };
  const wanCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline: wanOutline };
      if (key === 'credentials.library') return { imageIds: new Set() };
      if (key === 'runtime.facts') return wanFacts;
      throw new Error(`unexpected key: ${key}`);
    },
  };
  const wanChecked = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify({
      template: {
        fields: [
          { name: '投标总报价万元', subject: '本项目', fill_by: 'ai', candidate_ids: [wanLowerCand.candidate_id] },
          { name: '投标总报价大写', subject: '本项目', fill_by: 'ai', candidate_ids: [wanUpperCand.candidate_id] },
        ],
        ignored_candidate_ids: [],
      },
      fill: {
        values: [
          { name: '投标总报价万元', fact_ref: { fact_key: 'bid_total_amount', form: 'amount_wan' } },
          { name: '投标总报价大写', fact_ref: { fact_key: 'bid_total_amount', form: 'uppercase' } },
        ],
        rows: [],
        unresolved: [],
      },
    }),
    workspaceStore: wanStore,
    openXmlHelperService: service,
    catalog: wanCatalog,
    targetNodeIds: ['c_wan'],
    ruleId: 'bid-letter',
    mode: 'normal',
  });
  assert.deepEqual(wanChecked.issues, [], `万元 fact_ref 校验应零报错：${JSON.stringify(wanChecked.issues)}`);
  assert.match(wanChecked.filledPreviewText, /68\.94万元/);
  assert.match(wanChecked.filledPreviewText, /陆拾捌万玖仟肆佰元整/);

  const wanFieldsBefore = [
    { id: 'f0001', name: '投标总报价万元', kind: 'text', fill_by: 'ai', value: '68.94', fact_ref: { fact_key: 'bid_total_amount', form: 'amount_wan' } },
    { id: 'f0002', name: '投标总报价大写', kind: 'text', fill_by: 'ai', value: '陆拾捌万玖仟肆佰元整', fact_ref: { fact_key: 'bid_total_amount', form: 'uppercase' } },
  ];
  const wanRefreshed = applyRuntimeFactsToFields(wanFieldsBefore, {
    bid_total_amount: { status: 'ready', cents: 71250050, value: '712500.50', uppercase: '柒拾壹万贰仟伍佰元伍角' },
  });
  assert.equal(wanRefreshed.nextFields[0].value, '71.25005', '改价后万元小写应同步精确刷新');
  assert.equal(wanRefreshed.nextFields[1].value, '柒拾壹万贰仟伍佰元伍角', '改价后大写金额同步刷新');
});

// 评审三轮六项缺陷回归：1) 无表头规则表跨章改名不丢结果；2) 前章增删重复条目不串后章人工覆盖；3) 生成附件同名不同主体不误合并；4) 目标章含同名清单列时跨章金额联动不丢失；5) 合计行共用列名不触发多扩一行；6) 无标题单段正文不误判为纯标题空壳。
test('评审三轮回归：规则表改名防丢、重复条目人工值隔离、生成附件防串主体、同名列跨章联动、合计行防多扩、无标题正文判空壳', async () => {
  const {
    inferTableExpansions,
    isTitleOnlyChapter,
    splitAndSaveUnifiedChapterArtifacts,
    assembleBusinessTemplateFromChapterArtifacts,
    persistUserOverridesToChapterArtifacts,
  } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  const {
    validateUnifiedBusinessFillContract,
    validateUnifiedRulePageContract,
  } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');

  // === 1. 无表头规则表字段与商务章撞名消歧后，汇总同步重映射列名并成功落盘 ===
  const headlessRuleTable = '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>'
    + `<w:tr>${cell(para('条款一'))}${cell(para(''))}</w:tr>`
    + '</w:tbl>';
  const rpName = 'review3-rule-rename-source';
  const rpScanned = await scanFile(rpName, [
    para('投标书', '<w:pStyle w:val="1"/>'),
    para('响应情况：_____'),
    para('偏离表', '<w:pStyle w:val="1"/>'),
    headlessRuleTable,
    sectPr(),
  ].join(''), [
    { id: 'c_b', title: '投标书', auto_fill: true, start_block: 0, end_block: 2 },
    { id: 'c_r', title: '偏离表', auto_fill: true, rule_page: true, start_block: 2, end_block: 4 },
  ]);
  const rpOutline = [
    { id: 'c_b', title: '投标书', content_mode: 'template-fill' },
    { id: 'c_r', title: '偏离表', content_mode: 'rule-page', rule_basis: 'both' },
  ];
  const bizCand = rpScanned.candidates.find(c => c.chapter_id === 'c_b');
  const ruleCand = rpScanned.candidates.find(c => c.chapter_id === 'c_r');
  const rpArts = new Map();
  let rpFields = null;
  let rpSaved = null;
  const rpStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => Boolean(rpFields),
    readBidTemplateScan: () => ({ version: 1, chapters: rpScanned.chapters, contexts: rpScanned.contexts, candidates: rpScanned.candidates }),
    readBidTemplateText: () => rpScanned.text,
    readContentGenerationRuntime: () => ({ runtimeFacts: {} }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${rpName}.docx`,
    getBidTemplateBlankRelativePath: () => 'technical-plan/review3-rp-blank.docx',
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/review3-rp-gen.docx',
    getBidTemplateBaseRelativePath: () => 'technical-plan/review3-rp-blank.docx',
    getBidTemplateRelativePath: () => 'technical-plan/review3-rp-filled.docx',
    getBidTemplateFieldsRelativePath: () => 'technical-plan/review3-rp-fields.json',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, 'technical-plan/review3-rp-fields.json'), 'utf8')),
    writeBidTemplateFieldsPayload: next => {
      rpFields = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, 'technical-plan/review3-rp-fields.json'), JSON.stringify(next, null, 2), 'utf8');
      return rpFields;
    },
    readRulePageTables: () => rpSaved,
    saveRulePageTables: next => { rpSaved = JSON.parse(JSON.stringify(next)); },
    readBusinessChapterArtifact: id => (rpArts.has(id) ? JSON.parse(JSON.stringify(rpArts.get(id))) : null),
    writeBusinessChapterArtifact: (id, data) => { rpArts.set(id, JSON.parse(JSON.stringify(data))); },
    readBusinessChapterArtifacts: () => [...rpArts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
    removeBusinessChapterArtifacts: () => {},
    loadTechnicalPlan: () => ({ outlineData: { outline: rpOutline } }),
  };
  const rpCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline: rpOutline };
      if (key === 'tender.analysis') return { scoringReferences: {} };
      if (key === 'credentials.library') return { imageIds: new Set() };
      if (key === 'runtime.facts') return {};
      throw new Error(`unexpected key: ${key}`);
    },
  };
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: rpStore,
    outline: rpOutline,
    ruleId: 'template-fill',
    isRulePage: false,
    isSingleSection: false,
    scopedChapterIds: ['c_b'],
    template: { fields: [{ name: '响应情况', subject: '投标人', fill_by: 'ai', candidate_ids: [bizCand.candidate_id] }], ignored_candidate_ids: [] },
    fill: { values: [{ name: '响应情况', value: '商务全部响应' }], rows: [], unresolved: [] },
  });
  const rpCheck = await validateUnifiedRulePageContract({
    rawContent: JSON.stringify({
      template: { fields: [{ name: '响应情况', subject: '偏离表', fill_by: 'rule', candidate_ids: [ruleCand.candidate_id] }], ignored_candidate_ids: [] },
      tables: [{ id: 'T1', rows: [{ from: 1, values: { 响应情况: '技术条款完全响应' } }] }],
      unresolved: [],
    }),
    workspaceStore: rpStore,
    openXmlHelperService: service,
    catalog: rpCatalog,
    targetNodeIds: ['c_r'],
  });
  assert.deepEqual(rpCheck.issues, [], `无表头规则表校验应通过：${JSON.stringify(rpCheck.issues)}`);
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: rpStore,
    outline: rpOutline,
    ruleId: 'rule-page',
    isRulePage: true,
    isSingleSection: false,
    scopedChapterIds: ['c_r'],
    template: rpCheck.value.template,
    fill: rpCheck.value.fill,
    ruleTables: rpCheck.value.rawTables,
    ruleUnresolved: rpCheck.value.rawUnresolved,
  });
  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: rpStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  assert.ok(rpSaved?.tables?.length === 1, '规则字段撞名改名后仍应成功保存规则表，不得整批丢失');
  assert.equal(rpSaved.tables[0].rows[0].cells[0].value, '技术条款完全响应');

  // === 2. 前一章新增重复条目导致后一章全局编号顺延，后章两组同名重复条目人工值不串位 ===
  const repName = 'review3-repeat-shift-source';
  const repScanned = await scanFile(repName, [
    para('第一章 前置章', '<w:pStyle w:val="1"/>'),
    para('前A1：_____'),
    para('前A2：_____'),
    para('前B1：_____'),
    para('前B2：_____'),
    para('第二章 目标章', '<w:pStyle w:val="1"/>'),
    para('组一-1：_____'),
    para('组一-2：_____'),
    para('组二-1：_____'),
    para('组二-2：_____'),
    sectPr(),
  ].join(''), [
    { id: 'c_p1', title: '第一章 前置章', auto_fill: true, start_block: 0, end_block: 5 },
    { id: 'c_p2', title: '第二章 目标章', auto_fill: true, start_block: 5, end_block: 10 },
  ]);
  const repOutline = [
    { id: 'c_p1', title: '第一章 前置章', content_mode: 'template-fill' },
    { id: 'c_p2', title: '第二章 目标章', content_mode: 'template-fill' },
  ];
  const p1Cands = repScanned.candidates.filter(c => c.chapter_id === 'c_p1');
  const p2Cands = repScanned.candidates.filter(c => c.chapter_id === 'c_p2');
  const repArts = new Map();
  let repFields = null;
  const repStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => Boolean(repFields),
    readBidTemplateScan: () => ({ version: 1, chapters: repScanned.chapters, contexts: repScanned.contexts, candidates: repScanned.candidates }),
    readBidTemplateText: () => repScanned.text,
    readContentGenerationRuntime: () => ({ runtimeFacts: {} }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${repName}.docx`,
    getBidTemplateBlankRelativePath: () => 'technical-plan/review3-rep-blank.docx',
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/review3-rep-gen.docx',
    getBidTemplateBaseRelativePath: () => 'technical-plan/review3-rep-blank.docx',
    getBidTemplateRelativePath: () => 'technical-plan/review3-rep-filled.docx',
    getBidTemplateFieldsRelativePath: () => 'technical-plan/review3-rep-fields.json',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, 'technical-plan/review3-rep-fields.json'), 'utf8')),
    writeBidTemplateFieldsPayload: next => {
      repFields = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, 'technical-plan/review3-rep-fields.json'), JSON.stringify(next, null, 2), 'utf8');
      return repFields;
    },
    readRulePageTables: () => null,
    readBusinessChapterArtifact: id => (repArts.has(id) ? JSON.parse(JSON.stringify(repArts.get(id))) : null),
    writeBusinessChapterArtifact: (id, data) => { repArts.set(id, JSON.parse(JSON.stringify(data))); },
    readBusinessChapterArtifacts: () => [...repArts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
    removeBusinessChapterArtifacts: () => {},
    loadTechnicalPlan: () => ({ outlineData: { outline: repOutline } }),
  };
  // 第 1 次：前章 1 组重复条目（e1），后章 2 组同名重复条目（e2, e3）
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: repStore,
    outline: repOutline,
    ruleId: 'template-fill',
    isRulePage: false,
    isSingleSection: true,
    scopedChapterIds: ['c_p1'],
    template: {
      fields: [{ name: '前项', subject: '前置', fill_by: 'ai', candidate_ids: [p1Cands[0].candidate_id, p1Cands[1].candidate_id] }],
      ignored_candidate_ids: [p1Cands[2].candidate_id, p1Cands[3].candidate_id],
      repeats: [{ entries: [{ from: 'b1' }, { from: 'b2' }] }],
    },
    fill: { values: [], rows: [{ table_id: 'e1', row: 1, values: [{ name: '前项', value: '前A1值' }] }], unresolved: [] },
  });
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: repStore,
    outline: repOutline,
    ruleId: 'template-fill',
    isRulePage: false,
    isSingleSection: true,
    scopedChapterIds: ['c_p2'],
    template: {
      fields: [{ name: '联系人', subject: '目标', fill_by: 'ai', candidate_ids: p2Cands.map(c => c.candidate_id) }],
      ignored_candidate_ids: [],
      repeats: [
        { entries: [{ from: 'b6' }, { from: 'b7' }] },
        { entries: [{ from: 'b8' }, { from: 'b9' }] },
      ],
    },
    fill: {
      values: [],
      rows: [
        { table_id: 'e1', row: 1, values: [{ name: '联系人', value: '一组原值' }] },
        { table_id: 'e2', row: 1, values: [{ name: '联系人', value: '二组原值' }] },
      ],
      unresolved: [],
    },
  });
  const repFirst = await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: repStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  const e3Row1 = repFirst.payload.fields.find(f => f.table_id === 'e3' && f.row === 1);
  assert.equal(e3Row1?.value, '二组原值');
  const nextEntries = {};
  for (const f of repFirst.payload.fields) {
    if (f.id === e3Row1.id) nextEntries[f.id] = { value: '人工改二组' };
    else if (f.value) nextEntries[f.id] = { value: f.value };
    else if (f.blank) nextEntries[f.id] = { blank: true };
  }
  await persistUserOverridesToChapterArtifacts({
    workspaceStore: repStore,
    openXmlHelperService: service,
    prevFields: repFirst.payload.fields,
    nextEntries,
  });
  // 第 2 次：前章新增 1 组重复条目（变 e1, e2），导致后章两组顺延为 e3, e4
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: repStore,
    outline: repOutline,
    ruleId: 'template-fill',
    isRulePage: false,
    isSingleSection: true,
    scopedChapterIds: ['c_p1'],
    template: {
      fields: [{ name: '前项', subject: '前置', fill_by: 'ai', candidate_ids: p1Cands.map(c => c.candidate_id) }],
      ignored_candidate_ids: [],
      repeats: [
        { entries: [{ from: 'b1' }, { from: 'b2' }] },
        { entries: [{ from: 'b3' }, { from: 'b4' }] },
      ],
    },
    fill: {
      values: [],
      rows: [
        { table_id: 'e1', row: 1, values: [{ name: '前项', value: '前A1值' }] },
        { table_id: 'e2', row: 1, values: [{ name: '前项', value: '前B1值' }] },
      ],
      unresolved: [],
    },
  });
  const repSecond = await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: repStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  assert.equal(repSecond.payload.fields.find(f => f.table_id === 'e3' && f.row === 1)?.value, '一组原值', '顺延后第一组（现 e3）不得误用原 e3（第二组）的人工值');
  assert.equal(repSecond.payload.fields.find(f => f.table_id === 'e4' && f.row === 1)?.value, '人工改二组', '顺延后第二组（现 e4）应保留其人工修改值');

  // === 3. 跨轨生成附件同名不同主体字段自动消歧，不被原模板其他主体覆盖 ===
  const attName = 'review3-attached-subject-source';
  const attScanned = await scanFile(attName, [
    para('投标书', '<w:pStyle w:val="1"/>'),
    para('联系人：_____'),
    sectPr(),
  ].join(''), [
    { id: 'c_att_b', title: '投标书', auto_fill: true, start_block: 0, end_block: 2 },
  ]);
  const attOutline = [
    { id: 'c_att_b', title: '投标书', content_mode: 'template-fill' },
    { id: 'tech_1', title: '技术响应', content_mode: 'ai-generate' },
  ];
  const attArts = new Map();
  let attFields = null;
  const attStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => Boolean(attFields),
    readBidTemplateScan: () => ({ version: 1, chapters: attScanned.chapters, contexts: attScanned.contexts, candidates: attScanned.candidates }),
    readBidTemplateText: () => attScanned.text,
    readContentGenerationRuntime: () => ({ runtimeFacts: {} }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${attName}.docx`,
    getBidTemplateBlankRelativePath: () => 'technical-plan/review3-att-blank.docx',
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/review3-att-gen.docx',
    getBidTemplateBaseRelativePath: () => 'technical-plan/review3-att-gen.docx',
    getBidTemplateRelativePath: () => 'technical-plan/review3-att-filled.docx',
    getBidTemplateFieldsRelativePath: () => 'technical-plan/review3-att-fields.json',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, 'technical-plan/review3-att-fields.json'), 'utf8')),
    writeBidTemplateFieldsPayload: next => {
      attFields = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, 'technical-plan/review3-att-fields.json'), JSON.stringify(next, null, 2), 'utf8');
      return attFields;
    },
    readRulePageTables: () => null,
    readBusinessChapterArtifact: id => (attArts.has(id) ? JSON.parse(JSON.stringify(attArts.get(id))) : null),
    writeBusinessChapterArtifact: (id, data) => { attArts.set(id, JSON.parse(JSON.stringify(data))); },
    readBusinessChapterArtifacts: () => [...attArts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
    removeBusinessChapterArtifacts: () => {},
    loadTechnicalPlan: () => ({ outlineData: { outline: attOutline } }),
  };
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: attStore,
    outline: attOutline,
    ruleId: 'template-fill',
    isRulePage: false,
    isSingleSection: true,
    scopedChapterIds: ['c_att_b'],
    template: { fields: [{ name: '联系人', subject: '投标人', fill_by: 'ai', candidate_ids: [attScanned.candidates[0].candidate_id] }], ignored_candidate_ids: [] },
    fill: { values: [{ name: '联系人', value: '张三（投标人）' }], rows: [], unresolved: [] },
  });
  attStore.writeBusinessChapterArtifact('_attached_tech_1', {
    version: 1,
    kind: 'attached',
    after_node_id: 'tech_1',
    owner_rule_id: 'product-config-list',
    generated: [
      {
        mode: 'attach',
        after: '2',
        title: '制造商售后承诺',
        basis: '技术评分要求提供制造商联系人',
        blocks: [{ text: '制造商联系人：{{联系人}}' }],
        fields: [{ name: '联系人', subject: '制造商', kind: 'text', fill_by: 'ai' }],
      },
    ],
    fill: { values: [{ name: '联系人', value: '李四（制造商）' }], rows: [], unresolved: [], blank: [], links: [] },
    user_overrides: {},
  });
  const attAssembled = await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: attStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  const bidderContact = attAssembled.payload.fields.find(f => !f.generated);
  const makerContact = attAssembled.payload.fields.find(f => f.generated);
  assert.equal(bidderContact?.subject, '投标人');
  assert.equal(bidderContact?.value, '张三（投标人）');
  assert.equal(makerContact?.subject, '制造商', '生成附件字段主体不得被原模版同名不同主体字段覆盖');
  assert.equal(makerContact?.value, '李四（制造商）', '生成附件字段值不得被投标人字段值覆盖');
  assert.notEqual(bidderContact?.name, makerContact?.name);

  // === 4. 目标章含与来源标量同名的清单列时，跨章金额联动仍精准识别来源章 ===
  const sameColTable = '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr>'
    + '<w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>'
    + `<w:tr>${cell(para('品目'))}${cell(para('投标总价'))}</w:tr>`
    + `<w:tr>${cell(para(''))}${cell(para(''))}</w:tr>`
    + `<w:tr>${cell(para(''))}${cell(para(''))}</w:tr>`
    + '</w:tbl>';
  const clName = 'review3-crosslink-samecol-source';
  const clScanned = await scanFile(clName, [
    para('投标书', '<w:pStyle w:val="1"/>'),
    para('投标总价：_____元'),
    para('报价汇总', '<w:pStyle w:val="1"/>'),
    para('投标总价大写：_____'),
    sameColTable,
    sectPr(),
  ].join(''), [
    { id: 'c_cl_a', title: '投标书', auto_fill: true, start_block: 0, end_block: 2 },
    { id: 'c_cl_b', title: '报价汇总', auto_fill: true, start_block: 2, end_block: 5 },
  ]);
  const clOutline = [
    { id: 'c_cl_a', title: '投标书', content_mode: 'template-fill' },
    { id: 'c_cl_b', title: '报价汇总', content_mode: 'template-fill' },
  ];
  const clACand = clScanned.candidates.find(c => c.chapter_id === 'c_cl_a');
  const clBUpperCand = clScanned.candidates.find(c => c.chapter_id === 'c_cl_b' && !c.table_id);
  const clBItemCands = clScanned.candidates.filter(c => c.chapter_id === 'c_cl_b' && c.column_number === 1);
  const clBPriceCands = clScanned.candidates.filter(c => c.chapter_id === 'c_cl_b' && c.column_number === 2);
  const clTableId = clBItemCands[0].table_id;
  const clFacts = { bid_total_amount: { status: 'ready', cents: 50000000, value: '500000.00', uppercase: '伍拾万元整' } };
  const clArts = new Map();
  let clFields = null;
  const clStore = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => Boolean(clFields),
    readBidTemplateScan: () => ({ version: 1, chapters: clScanned.chapters, contexts: clScanned.contexts, candidates: clScanned.candidates }),
    readBidTemplateText: () => clScanned.text,
    readContentGenerationRuntime: () => ({ runtimeFacts: clFacts }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${clName}.docx`,
    getBidTemplateBlankRelativePath: () => 'technical-plan/review3-cl-blank.docx',
    getBidTemplateGeneratedBaseRelativePath: () => 'technical-plan/review3-cl-gen.docx',
    getBidTemplateBaseRelativePath: () => 'technical-plan/review3-cl-blank.docx',
    getBidTemplateRelativePath: () => 'technical-plan/review3-cl-filled.docx',
    getBidTemplateFieldsRelativePath: () => 'technical-plan/review3-cl-fields.json',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, 'technical-plan/review3-cl-fields.json'), 'utf8')),
    writeBidTemplateFieldsPayload: next => {
      clFields = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, 'technical-plan/review3-cl-fields.json'), JSON.stringify(next, null, 2), 'utf8');
      return clFields;
    },
    readRulePageTables: () => null,
    readBusinessChapterArtifact: id => (clArts.has(id) ? JSON.parse(JSON.stringify(clArts.get(id))) : null),
    writeBusinessChapterArtifact: (id, data) => { clArts.set(id, JSON.parse(JSON.stringify(data))); },
    readBusinessChapterArtifacts: () => [...clArts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
    removeBusinessChapterArtifacts: () => {},
    loadTechnicalPlan: () => ({ outlineData: { outline: clOutline } }),
  };
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: clStore,
    outline: clOutline,
    ruleId: 'template-fill',
    isRulePage: false,
    isSingleSection: false,
    scopedChapterIds: ['c_cl_a', 'c_cl_b'],
    template: {
      fields: [
        { name: '投标总价', subject: '本项目', fill_by: 'ai', candidate_ids: [clACand.candidate_id] },
        { name: '投标总价大写', subject: '本项目', fill_by: 'ai', candidate_ids: [clBUpperCand.candidate_id] },
        { name: '品目', subject: '分项', fill_by: 'ai', candidate_ids: clBItemCands.map(c => c.candidate_id) },
        { name: '投标总价', subject: '分项', fill_by: 'ai', candidate_ids: clBPriceCands.map(c => c.candidate_id) },
      ],
      ignored_candidate_ids: [],
    },
    fill: {
      values: [{ name: '投标总价', fact_ref: { fact_key: 'bid_total_amount', form: 'amount' } }],
      rows: [{ table_id: clTableId, row: 2, values: [{ name: '品目', value: '主机' }, { name: '投标总价', value: '500000.00' }] }],
      unresolved: [],
      links: [{ target: { name: '投标总价大写' }, source: { name: '投标总价' }, form: 'uppercase' }],
    },
  });
  assert.equal(clArts.get('c_cl_b').fill.links[0]?.source?.source_chapter_id, 'c_cl_a', '目标章存在同名清单列时仍应将来源标量指向甲章');
  const clAssembled = await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: clStore,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });
  const clUpper = clAssembled.payload.fields.find(f => f.name === '投标总价大写');
  assert.equal(clUpper?.value, '伍拾万元整');
  assert.deepEqual(clUpper?.fact_ref, { fact_key: 'bid_total_amount', form: 'uppercase' });

  // === 5. 合计行共用金额列名时，不撑大显式/隐式 table_expansions ===
  const sumCands = [
    { candidate_id: 'c_item', table_id: 't1', row_number: 2 },
    { candidate_id: 'c_amt', table_id: 't1', row_number: 2 },
    { candidate_id: 'c_sum_amt', table_id: 't1', row_number: 3 },
  ];
  const sumTplBase = {
    fields: [
      { name: '品目', subject: '产品', fill_by: 'ai', candidate_ids: ['c_item'] },
      { name: '金额', subject: '产品', fill_by: 'ai', candidate_ids: ['c_amt', 'c_sum_amt'] },
    ],
    ignored_candidate_ids: [],
  };
  const sumFill = {
    values: [],
    rows: [
      { table_id: 't1', row: 2, values: [{ name: '品目', value: 'A' }, { name: '金额', value: '100' }] },
      { table_id: 't1', row: 3, values: [{ name: '品目', value: 'B' }, { name: '金额', value: '200' }] },
      { table_id: 't1', row: 4, values: [{ name: '金额', value: '300' }] },
    ],
    unresolved: [],
  };
  assert.deepEqual(
    inferTableExpansions({ ...sumTplBase, table_expansions: [{ table_id: 't1', template_row: 2, row_count: 2 }] }, sumFill, sumCands).table_expansions,
    [{ table_id: 't1', template_row: 2, row_count: 2 }],
    '显式声明 2 条数据行时，第 4 行合计不得把 row_count 撑大成 3',
  );
  assert.deepEqual(
    inferTableExpansions(sumTplBase, sumFill, sumCands).table_expansions,
    [{ table_id: 't1', template_row: 2, row_count: 2 }],
    '自动推断时，第 4 行合计同样不得触发多扩一行',
  );

  // === 6. 无标题段、仅含一段真实正文的章节不误判为纯标题空壳 ===
  const singleParaBlocks = [{ type: 'paragraph', segments: [{ text: '我方郑重承诺严格遵守招标文件全部实质性条款。' }] }];
  assert.equal(isTitleOnlyChapter(singleParaBlocks, { hasHeading: false }), false, '无标题段且含 1 段真实正文不得判为纯标题空壳');
  assert.equal(isTitleOnlyChapter([], { hasHeading: false }), true, '无标题段且删空所有正文时应判为空壳');

  const noHeadName = 'review3-no-heading-body-source';
  const noHeadScanned = await scanFile(noHeadName, [
    para('我方郑重承诺严格遵守招标文件全部实质性条款并按期交付。'),
    sectPr(),
  ].join(''), [
    { id: 'c_nh', title: '履约承诺', auto_fill: true, start_block: 0, end_block: 1 },
  ]);
  const noHeadOutline = [{ id: 'c_nh', title: '履约承诺', content_mode: 'template-fill' }];
  const noHeadStore = {
    hasBidTemplate: () => true,
    readBidTemplateScan: () => ({ version: 1, chapters: noHeadScanned.chapters, contexts: noHeadScanned.contexts, candidates: noHeadScanned.candidates }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${noHeadName}.docx`,
    getBidTemplateRelativePath: () => 'technical-plan/review3-nh-filled.docx',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
  };
  const noHeadCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline: noHeadOutline };
      if (key === 'credentials.library') return { imageIds: new Set() };
      if (key === 'runtime.facts') return {};
      throw new Error(`unexpected key: ${key}`);
    },
  };
  const noHeadIgnored = noHeadScanned.candidates.map(c => c.candidate_id);
  const nhBodyBlocked = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify({
      template: { fields: [], ignored_candidate_ids: noHeadIgnored, headings: [{ chapter_id: 'c_nh', at: null }] },
      fill: {
        values: [{ name: '补充说明', value: '额外说明' }],
        rows: [],
        unresolved: [],
        generated: [{ mode: 'body', after: '1', basis: '测试', blocks: [{ text: '{{补充说明}}' }], fields: [{ name: '补充说明', subject: '投标人', kind: 'text', fill_by: 'ai' }] }],
      },
    }),
    workspaceStore: noHeadStore,
    openXmlHelperService: service,
    catalog: noHeadCatalog,
    targetNodeIds: ['c_nh'],
    ruleId: 'template-fill',
    mode: 'normal',
  });
  assert.equal(nhBodyBlocked.value, null, '无标题单段真实正文不得允许 mode="body" 覆盖');
  assert.match(nhBodyBlocked.issues.map(i => i.message).join('\n'), /已有正文或待填字段/);

  const nhAttachPassed = await validateUnifiedBusinessFillContract({
    rawContent: JSON.stringify({
      template: { fields: [], ignored_candidate_ids: noHeadIgnored, headings: [{ chapter_id: 'c_nh', at: null }] },
      fill: {
        values: [{ name: '补充说明', value: '额外说明' }],
        rows: [],
        unresolved: [],
        generated: [{ mode: 'attach', after: '1', title: '补充承诺材料', basis: '测试', blocks: [{ text: '{{补充说明}}' }], fields: [{ name: '补充说明', subject: '投标人', kind: 'text', fill_by: 'ai' }] }],
      },
    }),
    workspaceStore: noHeadStore,
    openXmlHelperService: service,
    catalog: noHeadCatalog,
    targetNodeIds: ['c_nh'],
    ruleId: 'template-fill',
    mode: 'normal',
  });
  assert.deepEqual(nhAttachPassed.issues, [], `无标题单段真实正文应允许 mode="attach" 附材料：${JSON.stringify(nhAttachPassed.issues)}`);
});

test('目录编号统一：前置页与目录生成节点不编号，正文从1起编且与导出入口一致', () => {
  const { numberOutline, buildOutlineInput } = require('../electron/services/technicalPlanOutline.cjs');
  const { collectOutlineExportEntries } = require('../electron/services/exportService.cjs');

  // 1. 有封面（含子树）+ 一级目录生成节点 + 正文章节
  const withFront = [
    {
      id: 'cover', title: '投标文件',
      children: [{ id: 'cover-sub', title: '封面说明', content_mode: 'template-fill' }],
    },
    { id: 'toc', title: '文件总目录', content_mode: 'directory-generate' },
    { id: 'score', title: '评分因素及评标标准页码检索', content_mode: 'rule-page' },
    {
      id: 'tech', title: '整体服务方案',
      children: [
        { id: 'tech-1', title: '项目实施团队配置', content_mode: 'ai-generate' },
        { id: 'tech-2', title: '施工方案', content_mode: 'ai-generate' },
      ],
    },
  ];
  const numbered = numberOutline(withFront);
  assert.equal(numbered[0].number, '');
  assert.equal(numbered[0].children[0].number, '');
  assert.equal(numbered[1].number, '');
  assert.equal(numbered[2].number, '1');
  assert.equal(numbered[3].number, '2');
  assert.equal(numbered[3].children[0].number, '2.1');
  assert.equal(numbered[3].children[1].number, '2.2');

  const md = buildOutlineInput(withFront);
  assert.match(md, /- 投标文件（前置页，不编号）/);
  assert.match(md, /- 文件总目录（目录生成）/);
  assert.match(md, /- 1 评分因素及评标标准页码检索/);
  assert.match(md, /- 2\.1 项目实施团队配置/);

  const exportEntries = collectOutlineExportEntries(withFront);
  assert.deepEqual(
    exportEntries.map(({ item }) => [item.id, item.number]),
    [
      ['cover', ''],
      ['cover-sub', ''],
      ['toc', ''],
      ['score', '1'],
      ['tech', '2'],
      ['tech-1', '2.1'],
      ['tech-2', '2.2'],
    ],
  );

  // 2. 纯技术标（无目录生成节点）：一级节点直接从 1 起编
  const pureTech = [
    { id: 'p1', title: '总体建设方案', content_mode: 'ai-generate' },
    { id: 'p2', title: '售后服务方案', content_mode: 'ai-generate' },
  ];
  assert.deepEqual(numberOutline(pureTech).map(item => item.number), ['1', '2']);

  // 3. 非一级子树内的目录生成节点：自身不编号，同级正文顺延
  const nestedToc = [
    {
      id: 'n1', title: '技术方案',
      children: [
        { id: 'n1-toc', title: '分册目录', content_mode: 'directory-generate' },
        { id: 'n1-a', title: '实施计划', content_mode: 'ai-generate' },
        { id: 'n1-b', title: '质量保障', content_mode: 'ai-generate' },
      ],
    },
    { id: 'n2', title: '其他资料', content_mode: 'template-fill' },
  ];
  const nestedNumbered = numberOutline(nestedToc);
  assert.equal(nestedNumbered[0].number, '1');
  assert.deepEqual(nestedNumbered[0].children.map(item => item.number), ['', '1.1', '1.2']);
  assert.equal(nestedNumbered[1].number, '2');

  // 4. 组装阶段通过 after_node_id 定位移至总目录前的无编号章节，不丢生成附件；AI 路径传空 after 仍报错
  const { readGeneratedTemplates } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');
  const { numberedNodes } = require('../electron/services/rulePageTables.cjs');
  const movedOutline = [
    { id: 'moved-front', title: '投标函', content_mode: 'bid-letter' },
    { id: 'toc', title: '文件总目录', content_mode: 'directory-generate' },
    { id: 'body-1', title: '资格声明', content_mode: 'template-fill' },
  ];
  const scope = {
    chapters: [
      { id: 'moved-front', title: '投标函', auto_fill: true, has_body_content: true },
      { id: 'body-1', title: '资格声明', auto_fill: true, has_body_content: true },
    ],
    fields: [],
  };
  const pageNodes = numberedNodes(movedOutline);
  const byIdIssues = [];
  const byIdResult = readGeneratedTemplates([
    {
      mode: 'attach',
      after: '',
      after_node_id: 'moved-front',
      title: '补充承诺函',
      basis: '招标要求',
      blocks: [{ text: '说明：{{补充项}}' }],
      fields: [{ name: '补充项', subject: '投标人', kind: 'text', fill_by: 'ai' }],
    },
    {
      mode: 'attach',
      after: '',
      after_node_id: 'body-1',
      title: '资格附表',
      basis: '招标要求',
      blocks: [{ text: '资格：{{资格项}}' }],
      fields: [{ name: '资格项', subject: '投标人', kind: 'text', fill_by: 'ai' }],
    },
  ], scope, movedOutline, pageNodes, byIdIssues);
  assert.deepEqual(byIdIssues, [], `按 after_node_id 定位无编号前置章不应报错：${JSON.stringify(byIdIssues)}`);
  assert.deepEqual(byIdResult.chapters.map(ch => ch.after), ['moved-front', 'body-1']);

  const agentIssues = [];
  readGeneratedTemplates([
    {
      mode: 'attach',
      after: '',
      title: '非法空编号挂载',
      basis: '测试',
      blocks: [{ text: '说明：{{补充项}}' }],
      fields: [{ name: '补充项', subject: '投标人', kind: 'text', fill_by: 'ai' }],
    },
  ], scope, movedOutline, pageNodes, agentIssues);
  assert.ok(agentIssues.some(issue => issue.severity === 'blocking' && /不是 .* 中的目录叶子编号/.test(issue.message)), JSON.stringify(agentIssues));
});

test('零强语义正则、方案 A 纯格式表格扫描、规则表单元补位与填后表格预览回归', async () => {
  const {
    validateUnifiedRulePageContract,
    FILLED_PREVIEW_OUTPUT_FILE,
  } = require('../electron/services/contentTools/businessAndRuleValidatorTool.cjs');

  // 1. 零强语义正则 + 零正则签章判定（auto_fill=true 的 manual -> signature=true；auto_fill=false 不标签章）
  const semName = 'zero-semantic-regex-source';
  const semScan = await scanFile(semName, [
    para('自动填写声明', '<w:pStyle w:val="1"/>'),
    para('联系人（姓名），地址（住所），营业执照（复印件附后）。'),
    para('此处粘贴营业执照扫描件'),
    para('供应商签字：    （签字）'),
    para('手动填写页', '<w:pStyle w:val="1"/>'),
    para('手工录入项：__________'),
    sectPr(),
  ].join(''), [
    { id: 's_auto', title: '自动填写声明', auto_fill: true, start_block: 0, end_block: 4 },
    { id: 's_manual', title: '手动填写页', auto_fill: false, start_block: 4, end_block: 6 },
  ]);
  const semAutoCands = semScan.candidates.filter(c => c.chapter_id === 's_auto');
  assert.equal(semAutoCands.length, 1, `不应因姓名/住所/复印件/扫描件词表产生强语义候选，仅应命中纯格式 BlankGap：${JSON.stringify(semAutoCands)}`);
  assert.equal(semAutoCands[0].kind, 'blank-gap');
  assert.equal(semAutoCands[0].suggested_fill_by, undefined);
  const semManualCand = semScan.candidates.find(c => c.chapter_id === 's_manual');
  assert.ok(semManualCand);
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: `technical-plan/${semName}.docx`,
      output: 'technical-plan/zero-sem-template.docx',
      fields_output: 'technical-plan/zero-sem-fields.json',
      fields: [
        { candidate_id: semAutoCands[0].candidate_id, name: '代表手写确认栏', subject: '投标人', fill_by: 'manual' },
        { candidate_id: semManualCand.candidate_id, name: '手工录入项', subject: '投标人', fill_by: 'manual' },
      ],
      ignored_candidate_ids: [],
    },
    timeoutMs: 60000,
  });
  const semDefs = readJson('technical-plan/zero-sem-fields.json');
  const sigField = semDefs.fields.find(f => f.name === '代表手写确认栏');
  const manualPageField = semDefs.fields.find(f => f.name === '手工录入项');
  assert.equal(sigField?.signature, true, 'auto_fill=true 章节中的 manual 字段无需正则词表即可判定 signature=true');
  assert.equal(manualPageField?.signature, undefined, 'auto_fill=false 整章手动页中的 manual 字段不得误标 signature');

  // 2. 方案 A 纯格式表格扫描 + 左侧序号不污染列头 + 预印条款/合计行零误伤 + 规则表单元格 positions(span) 放开 + like 缺列拦阻 + 规则表填后预览
  const rpName = 'plan-a-rule-table-source';
  const rpTable = tableN([
    ['序号', '招标要求', '投标应答', '备注'],
    ['1', '', '', ''],
    ['2', '', '', ''],
    ['…', '', '', ''],
    ['3', '预印固定条款要求', '', ''],
    ['合计', '', '', '0'],
  ]);
  const rTechId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const rSrvId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const rpScan = await scanFile(rpName, [
    para('附件1'),
    para('技术要求点对点应答表', '<w:pStyle w:val="1"/>'),
    rpTable,
    sectPr(),
  ].join(''), [
    { id: rTechId, title: '技术要求点对点应答表', auto_fill: true, rule_page: true, start_block: 0, end_block: 3 },
  ]);

  const byRC = (r, c) => rpScan.candidates.find(item => item.row_number === r && item.column_number === c);
  assert.equal(byRC(2, 1)?.kind, 'text-placeholder', '空数据样板行第 2 行首列纯数字 1 自动扫为候选');
  assert.equal(byRC(3, 1)?.kind, 'text-placeholder', '空数据样板行第 3 行首列纯数字 2 自动扫为候选');
  assert.equal(byRC(4, 1)?.kind, 'text-placeholder', '纯省略号单元格 … 自动扫为候选');
  assert.equal(byRC(5, 1), undefined, '含预印条款文字的第 5 行首列数字 3 不得被误扫');
  assert.equal(byRC(6, 1), undefined, '合计行首列不得被误扫');
  assert.equal(byRC(6, 4), undefined, '合计行末列数字 0（同行含“合计”）不得被误扫');
  assert.notEqual(byRC(2, 2)?.suggested_name, '1', '第 2 行第 2 列 suggested_name 不被左侧序号 1 污染');
  assert.notEqual(byRC(4, 2)?.suggested_name, '…', '第 4 行第 2 列 suggested_name 不被左侧省略号污染');

  // 演示规则表单元格内用 positions(op="span") 建 fill_by="rule" 槽位（覆盖第 5 行预印条款格，及用自动候选覆盖第 2-4 行序号）
  const ruleFieldDefs = [];
  for (const row of [2, 3, 4]) {
    ruleFieldDefs.push(
      { name: '序号', subject: '技术应答', fill_by: 'rule', candidate_ids: [byRC(row, 1).candidate_id] },
      { name: '招标要求', subject: '技术应答', fill_by: 'rule', candidate_ids: [byRC(row, 2).candidate_id] },
      { name: '投标应答', subject: '技术应答', fill_by: 'rule', candidate_ids: [byRC(row, 3).candidate_id] },
      { name: '备注', subject: '技术应答', fill_by: 'rule', candidate_ids: [byRC(row, 4).candidate_id] },
    );
  }
  // 合并同名字段的 candidate_ids（符合 Schema 唯一字段名约定）
  const mergedFieldsMap = new Map();
  for (const item of ruleFieldDefs) {
    if (!mergedFieldsMap.has(item.name)) mergedFieldsMap.set(item.name, { ...item, candidate_ids: [...item.candidate_ids] });
    else mergedFieldsMap.get(item.name).candidate_ids.push(...item.candidate_ids);
  }
  mergedFieldsMap.get('招标要求').candidate_ids.push('p_preprint');
  mergedFieldsMap.get('投标应答').candidate_ids.push(byRC(5, 3).candidate_id);
  mergedFieldsMap.get('备注').candidate_ids.push(byRC(5, 4).candidate_id);
  const usedIds = new Set([...mergedFieldsMap.values()].flatMap(f => f.candidate_ids));
  const ignoredIds = rpScan.candidates.filter(c => !usedIds.has(c.candidate_id)).map(c => c.candidate_id);

  const rpOutline = [
    { id: rTechId, title: '技术要求点对点应答表', content_mode: 'rule-page', rule_basis: 'technical' },
    { id: rSrvId, title: '技术方案', content_mode: 'ai-generate' },
  ];
  const rpStore = {
    hasBidTemplate: () => true,
    readBidTemplateScan: () => ({ version: 1, chapters: rpScan.chapters, contexts: rpScan.contexts, candidates: rpScan.candidates }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${rpName}.docx`,
    getBidTemplateRelativePath: () => 'technical-plan/plan-a-rule-filled.docx',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
  };
  const rpCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline: rpOutline };
      if (key === 'tender.analysis') return { scoringReferences: {} };
      if (key === 'credentials.library') return { imageIds: new Set() };
      if (key === 'runtime.facts') return {};
      throw new Error(`unexpected key: ${key}`);
    },
  };
  const rpTemplate = {
    fields: [...mergedFieldsMap.values()],
    ignored_candidate_ids: ignoredIds,
    positions: [{ id: 'p_preprint', at: 'b2.r5.c2.p1', op: 'span', text: '预印固定条款要求' }],
  };

  // 2.1 like 行省略“序号”列 -> 必须拦截报错
  const missingSeqReport = await validateUnifiedRulePageContract({
    rawContent: JSON.stringify({
      template: rpTemplate,
      tables: [{
        id: 'T1',
        rows: [
          { from: 1 },
          { from: 2, values: { 序号: '1', 招标要求: '要求一', 投标应答: '满足一', 备注: '无' } },
          { like: 5, values: { 招标要求: '新增要求', 投标应答: '满足新增', 备注: '见{{页码:2}}' } },
        ],
      }],
      unresolved: [],
    }),
    workspaceStore: rpStore,
    openXmlHelperService: service,
    catalog: rpCatalog,
    targetNodeIds: [rTechId],
  });
  assert.ok(
    missingSeqReport.issues.some(i => i.severity === 'blocking' && /“序号”没有取值/.test(i.message)),
    `like 行漏填序号列必须被拦阻：${JSON.stringify(missingSeqReport.issues)}`,
  );

  // 2.2 补齐全部列 -> 规则表单元格 positions(span) 合法通过，且生成带页码还原的 Markdown 表格预览文件
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), '规则表预览-'));
  try {
    const okReport = await validateUnifiedRulePageContract({
      rawContent: JSON.stringify({
        template: rpTemplate,
        tables: [{
          id: 'T1',
          rows: [
            { from: 1 },
            { from: 2, values: { 序号: '1', 招标要求: '要求一', 投标应答: '满足一', 备注: '无' } },
            { from: 5, values: { 招标要求: '改写后条款三', 投标应答: '满足三', 备注: '见{{页码:2}}' } },
            { like: 5, values: { 序号: '4', 招标要求: '新增要求四', 投标应答: '满足四', 备注: '见{{页码:2}}' } },
          ],
        }],
        unresolved: [],
      }),
      sessionWorkspaceDir: sessionDir,
      workspaceStore: rpStore,
      openXmlHelperService: service,
      catalog: rpCatalog,
      targetNodeIds: [rTechId],
    });
    assert.deepEqual(okReport.issues, [], `规则表补位与全列 like 行应零报错：${JSON.stringify(okReport.issues)}`);
    assert.match(okReport.filledPreviewText, /### T1：技术要求点对点应答表（照模版填写，共 5 行）/, '预览行数应包含未删除的表底原印刷保留行');
    assert.match(okReport.filledPreviewText, /\| 4 \| 4 \| 新增要求四 \| 满足四 \| 见\{\{页码:2\}\} \|/, '预览应完整展示新增行序号、内容与可读目录页码');
    assert.match(okReport.filledPreviewText, /\| 5 \| 合计 \|  \|  \| 0 \|/, '未被引用且非空白的表底合计行应在预览中保留');
    assert.ok(fs.existsSync(path.join(sessionDir, FILLED_PREVIEW_OUTPUT_FILE)), '应在工作区落盘 本章填值后效果预览.txt');
  } finally {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }

  // 2.3 端到端一致性回归：格内局部 span（结论 XX）在 from/like 行保留固定前缀，且预览各行与真实 RuleTableWriter 导出的 Word 逐行完全一致
  const alignName = 'rule-preview-word-align-source';
  const alignNodeId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const alignScan = await scanFile(alignName, [
    para('应答核对表', '<w:pStyle w:val="1"/>'),
    tableN([
      ['序号', '条款', '应答'],
      ['1', '预印条款甲', '结论 XX'],
      ['2', '未处理预印条款乙', ''],
      ['', '', ''],
      ['表尾说明', '原样保留说明', '无'],
    ]),
    sectPr(),
  ].join(''), [
    { id: alignNodeId, title: '应答核对表', auto_fill: true, rule_page: true, start_block: 0, end_block: 2 },
  ]);
  const aCell = (r, c) => alignScan.candidates.find(item => item.row_number === r && item.column_number === c);
  const alignTemplate = {
    fields: [
      { name: '序号', subject: '应答条款', fill_by: 'rule', candidate_ids: [aCell(4, 1).candidate_id] },
      { name: '条款', subject: '应答条款', fill_by: 'rule', candidate_ids: [aCell(4, 2).candidate_id] },
      { name: '应答', subject: '应答条款', fill_by: 'rule', candidate_ids: ['p_xx', aCell(3, 3).candidate_id, aCell(4, 3).candidate_id] },
    ],
    ignored_candidate_ids: [],
    positions: [{ id: 'p_xx', at: 'b1.r2.c3.p1', op: 'span', before: '结论 ', text: 'XX' }],
  };
  const alignOutline = [{ id: alignNodeId, title: '应答核对表', content_mode: 'rule-page', rule_basis: 'technical' }];
  const alignStore = {
    hasBidTemplate: () => true,
    readBidTemplateScan: () => ({ version: 1, chapters: alignScan.chapters, contexts: alignScan.contexts, candidates: alignScan.candidates }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${alignName}.docx`,
    getBidTemplateRelativePath: () => 'technical-plan/rule-preview-word-align-filled.docx',
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
  };
  const alignCatalog = {
    read(key) {
      if (key === 'outline.tree') return { outline: alignOutline };
      if (key === 'tender.analysis') return { scoringReferences: {} };
      if (key === 'credentials.library') return { imageIds: new Set() };
      if (key === 'runtime.facts') return {};
      throw new Error(`unexpected key: ${key}`);
    },
  };
  const alignPayload = {
    template: alignTemplate,
    tables: [{
      id: 'T1',
      rows: [
        { from: 2, values: { 应答: 'First' } },
        { like: 2, values: { 序号: '1-补', 条款: '新增条款', 应答: 'Second' } },
      ],
    }],
    unresolved: [],
  };
  const alignReport = await validateUnifiedRulePageContract({
    rawContent: JSON.stringify(alignPayload),
    workspaceStore: alignStore,
    openXmlHelperService: service,
    catalog: alignCatalog,
    targetNodeIds: [alignNodeId],
  });
  assert.deepEqual(alignReport.issues, [], `局部 span 与保留行预览校验应无报错：${JSON.stringify(alignReport.issues)}`);

  // 用完全相同的模板分类与编译结果走真实 C# apply-template-fields + fill-template-fields 写入 Word，逐行比对
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: `technical-plan/${alignName}.docx`,
      output: 'technical-plan/rule-preview-word-align-template.docx',
      fields_output: 'technical-plan/rule-preview-word-align-fields.json',
      fields: alignTemplate.fields.flatMap(f => f.candidate_ids.map(cid => ({
        candidate_id: cid,
        name: f.name,
        subject: f.subject,
        fill_by: f.fill_by,
      }))),
      ignored_candidate_ids: alignTemplate.ignored_candidate_ids,
      positions: alignTemplate.positions,
    },
    timeoutMs: 60000,
  });
  await service.runJob({
    action: 'fill-template-fields',
    request: {
      input: 'technical-plan/rule-preview-word-align-template.docx',
      output: 'technical-plan/rule-preview-word-align-filled.docx',
      values: [],
      rule_tables: buildRuleTableFills({ tables: alignReport.value.tables }, alignOutline),
    },
    timeoutMs: 60000,
  });
  const actualWordRows = tableRowsText(documentXml('technical-plan/rule-preview-word-align-filled.docx'));
  const previewRows = alignReport.filledPreviewText
    .split('\n')
    .filter(line => /^\| \d+ \| /.test(line))
    .map(line => line.split(' | ').slice(1).map((cell, idx, arr) => (idx === arr.length - 1 ? cell.replace(/ \|$/, '') : cell)).join('|'));
  assert.deepEqual(previewRows, actualWordRows, '规则表预览的每一行、每一格必须与 RuleTableWriter 导出的真实 Word 表格完全一致');
  assert.deepEqual(actualWordRows, [
    '序号|条款|应答',
    '1|预印条款甲|结论 First',
    '1-补|新增条款|结论 Second',
    '2|未处理预印条款乙|【待填写：应答】',
    '表尾说明|原样保留说明|无',
  ]);
});

test('分散对齐冒号标签扫描与跨章带文字 span 汇总自动隔离回归', async () => {
  const {
    assembleBusinessTemplateFromChapterArtifacts,
    renderBusinessTemplate,
    splitAndSaveUnifiedChapterArtifacts,
  } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');

  const uRun = (txt) => `<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">${txt}</w:t></w:r>`;

  // 1. 源头扫描：地<u>    </u>址：/电<u>    </u>话：/传<u>    </u>真：/联 系 人：____/日  期：<u>      </u>
  const spacedName = 'spaced-label-scan-source';
  const spacedScan = await scanFile(spacedName, [
    para('投标书', '<w:pStyle w:val="1"/>'),
    `<w:p>${run('地')}${uRun('    ')}${run('址：')}</w:p>`,
    `<w:p>${run('电')}${uRun('    ')}${run('话：')}</w:p>`,
    `<w:p>${run('传')}${uRun('    ')}${run('真：')}</w:p>`,
    para('联 系 人：______'),
    `<w:p>${run('日')}${uRun('  ')}${run('期：')}${uRun('      ')}</w:p>`,
    sectPr(),
  ].join(''), [{ id: 'ch_spaced', title: '投标书', auto_fill: true, start_block: 0, end_block: 6 }]);

  assert.equal(spacedScan.candidates.length, 5, `5 行应各恰好产出 1 个有效候选，绝不把字间对齐空格扫成假空位：${JSON.stringify(spacedScan.candidates)}`);
  assert.deepEqual(
    spacedScan.candidates.map(c => [c.kind, c.suggested_name]),
    [
      ['after-label', '地址'],
      ['after-label', '电话'],
      ['after-label', '传真'],
      ['text-placeholder', '联系人'],
      ['underlined-space', '日期'],
    ],
  );
  assert.match(spacedScan.text, /^b1 {2}地␣␣␣␣址：〔c_[0-9a-f]+〕$/m);
  assert.match(spacedScan.text, /^b2 {2}电␣␣␣␣话：〔c_[0-9a-f]+〕$/m);

  // 2. 汇总层跨章带文字 span 隔离：封面纯值 vs 投标书 span 吞标签带前缀，正反顺序均不吞前缀也不叠字，且同值日期与 unresolved 包号仍照常共享
  for (const letterFirst of [false, true]) {
    const tag = letterFirst ? 'rev' : 'fwd';
    const isoName = `span-isolate-${tag}-source`;
    const coverBlocks = [
      para('投标文件封面', '<w:pStyle w:val="1"/>'),
      para('投标人地址：'),
      para('项目包号：__________'),
      para('日期：  年  月  日'),
    ];
    const letterBlocks = [
      para('投标书', '<w:pStyle w:val="1"/>'),
      para('通讯地址：'),
      para('项目包号：__________'),
      para('日期：  年  月  日  '),
    ];
    const bodyXml = (letterFirst ? [...letterBlocks, ...coverBlocks] : [...coverBlocks, ...letterBlocks]).concat([sectPr()]).join('');
    const coverId = `c_cover_${tag}`;
    const letterId = `c_letter_${tag}`;
    const chapters = letterFirst
      ? [
          { id: letterId, title: '投标书', auto_fill: true, start_block: 0, end_block: 4 },
          { id: coverId, title: '投标文件封面', auto_fill: true, start_block: 4, end_block: 8 },
        ]
      : [
          { id: coverId, title: '投标文件封面', auto_fill: true, start_block: 0, end_block: 4 },
          { id: letterId, title: '投标书', auto_fill: true, start_block: 4, end_block: 8 },
        ];
    const isoScan = await scanFile(isoName, bodyXml, chapters);
    const letterBase = letterFirst ? 0 : 4;
    const coverBase = letterFirst ? 4 : 0;

    const coverAddrCand = isoScan.candidates.find(c => c.chapter_id === coverId && c.kind === 'after-label');
    const coverPkgCand = isoScan.candidates.find(c => c.chapter_id === coverId && c.kind === 'text-placeholder');
    const coverDateCands = isoScan.candidates.filter(c => c.chapter_id === coverId && c.kind === 'blank-gap').map(c => c.candidate_id);

    const letterAddrCand = isoScan.candidates.find(c => c.chapter_id === letterId && c.kind === 'after-label');
    const letterPkgCand = isoScan.candidates.find(c => c.chapter_id === letterId && c.kind === 'text-placeholder');
    const letterDateCands = isoScan.candidates.filter(c => c.chapter_id === letterId && c.kind === 'blank-gap').map(c => c.candidate_id);

    const outline = letterFirst
      ? [
          { id: letterId, title: '投标书', content_mode: 'bid-letter' },
          { id: coverId, title: '投标文件封面', content_mode: 'template-fill' },
        ]
      : [
          { id: coverId, title: '投标文件封面', content_mode: 'template-fill' },
          { id: letterId, title: '投标书', content_mode: 'bid-letter' },
        ];

    const artifacts = new Map();
    let fieldsPayload = null;
    const blankRel = `technical-plan/span-isolate-${tag}-blank.docx`;
    const genBaseRel = `technical-plan/span-isolate-${tag}-gen-base.docx`;
    const filledRel = `technical-plan/span-isolate-${tag}-filled.docx`;
    const fieldsRel = `technical-plan/span-isolate-${tag}-fields.json`;
    const store = {
      hasBidTemplate: () => true,
      readBidTemplateScan: () => ({ version: 1, chapters: isoScan.chapters, contexts: isoScan.contexts, candidates: isoScan.candidates }),
      readBidTemplateText: () => isoScan.text,
      readContentGenerationRuntime: () => ({ runtimeFacts: {} }),
      getBidTemplateSourceRelativePath: () => `technical-plan/${isoName}.docx`,
      getBidTemplateBlankRelativePath: () => blankRel,
      getBidTemplateGeneratedBaseRelativePath: () => genBaseRel,
      getBidTemplateBaseRelativePath: () => (fs.existsSync(path.join(workspace, genBaseRel)) ? genBaseRel : blankRel),
      getBidTemplateRelativePath: () => filledRel,
      getBidTemplateFieldsRelativePath: () => fieldsRel,
      resolveWorkspaceFilePath: rel => path.join(workspace, rel),
      readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, fieldsRel), 'utf8')),
      writeBidTemplateFieldsPayload: next => {
        fieldsPayload = JSON.parse(JSON.stringify(next));
        fs.writeFileSync(path.join(workspace, fieldsRel), JSON.stringify(next, null, 2), 'utf8');
        return fieldsPayload;
      },
      readRulePageTables: () => null,
      writeRulePageTables: () => {},
      readBusinessChapterArtifact: id => (artifacts.has(id) ? JSON.parse(JSON.stringify(artifacts.get(id))) : null),
      writeBusinessChapterArtifact: (id, payload) => { artifacts.set(id, JSON.parse(JSON.stringify(payload))); },
      readBusinessChapterArtifacts: () => [...artifacts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
      removeBusinessChapterArtifacts: () => {},
      loadTechnicalPlan: () => ({ outlineData: { outline } }),
    };

    // 封面：标准 after-label 填裸地址、日期 span 填标准日期、包号 unresolved
    splitAndSaveUnifiedChapterArtifacts({
      workspaceStore: store,
      scopedChapterIds: [coverId],
      ruleId: 'template-fill',
      template: {
        fields: [
          { name: '投标人地址', subject: '投标人', fill_by: 'ai', candidate_ids: [coverAddrCand.candidate_id] },
          { name: '项目包号', subject: '本项目', fill_by: 'ai', candidate_ids: [coverPkgCand.candidate_id] },
          { name: '投标日期', subject: '投标人', fill_by: 'ai', candidate_ids: ['p_date'] },
        ],
        ignored_candidate_ids: coverDateCands,
        positions: [{ id: 'p_date', at: `b${coverBase + 3}`, op: 'span', before: '日期：', text: '␣年␣月␣日' }],
      },
      fill: {
        values: [
          { name: '投标人地址', value: '上海市浦东新区测试路88号' },
          { name: '投标日期', value: '2023年12月12日' },
        ],
        rows: [],
        unresolved: [{ name: '项目包号', reason: '封面未写包号待同步' }],
      },
      outline,
    });

    // 投标书：故意用 op="span" 吞掉“通讯地址：”标签并自带前缀填写；包号实填 "1"；日期同值
    splitAndSaveUnifiedChapterArtifacts({
      workspaceStore: store,
      scopedChapterIds: [letterId],
      ruleId: 'bid-letter',
      template: {
        fields: [
          { name: '投标人地址', subject: '投标人', fill_by: 'ai', candidate_ids: ['p_addr'] },
          { name: '项目包号', subject: '本项目', fill_by: 'ai', candidate_ids: [letterPkgCand.candidate_id] },
          { name: '投标日期', subject: '投标人', fill_by: 'ai', candidate_ids: ['p_date'] },
        ],
        ignored_candidate_ids: [letterAddrCand.candidate_id, ...letterDateCands],
        positions: [
          { id: 'p_addr', at: `b${letterBase + 1}`, op: 'span', text: '通讯地址：' },
          { id: 'p_date', at: `b${letterBase + 3}`, op: 'span', before: '日期：', text: '␣年␣月␣日␣' },
        ],
      },
      fill: {
        values: [
          { name: '投标人地址', value: '地址：上海市浦东新区测试路88号' },
          { name: '项目包号', value: '1' },
          { name: '投标日期', value: '2023年12月12日' },
        ],
        rows: [],
        unresolved: [],
      },
      outline,
    });

    await assembleBusinessTemplateFromChapterArtifacts({
      workspaceStore: store,
      openXmlHelperService: service,
      credentialLibraryService: { load: () => ({ images: [] }) },
    });

    // 地址必须拆成两个独立字段并各自保留完整值；日期（同值）和包号（unresolved 补齐）仍共享同名
    const addrFields = fieldsPayload.fields.filter(f => f.name.startsWith('投标人地址'));
    assert.equal(addrFields.length, 2, `[${tag}] 带文字 span 且值不同时必须拆成独立字段`);
    assert.deepEqual(
      addrFields.map(f => f.value).sort(),
      ['上海市浦东新区测试路88号', '地址：上海市浦东新区测试路88号'],
    );
    const dateNames = new Set(fieldsPayload.fields.filter(f => f.name.startsWith('投标日期')).map(f => f.name));
    assert.equal(dateNames.size, 1, `[${tag}] 同值日期 span 仍应共享同一字段名`);
    const pkgFields = fieldsPayload.fields.filter(f => f.name === '项目包号');
    assert.equal(pkgFields.length, 2, `[${tag}] 普通空位包号仍应跨章合并`);
    assert.ok(pkgFields.every(f => f.value === '1' && !f.unresolved_reason), `[${tag}] 封面 unresolved 包号应自动补齐为 "1"`);

    await renderBusinessTemplate({
      workspaceStore: store,
      credentialLibraryService: { load: () => ({ images: [] }) },
      openXmlHelperService: service,
      fields: fieldsPayload.fields,
      runtimeFacts: {},
    });
    const plain = documentXml(filledRel).replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '');
    assert.match(plain, /投标人地址：上海市浦东新区测试路88号/, `[${tag}] 封面应保留单前缀、不叠字`);
    assert.match(plain, /\n地址：上海市浦东新区测试路88号\n/, `[${tag}] 投标书应保留自带“地址：”前缀、不被裸值吞掉`);
  }
});

test('跨章消歧字段按本地名保存人工修改且多章同值 span 复用已拆出分组回归', async () => {
  const {
    assembleBusinessTemplateFromChapterArtifacts,
    buildConfirmedEntries,
    groupFieldUnits,
    persistUserOverridesToChapterArtifacts,
    renderBusinessTemplate,
    splitAndSaveUnifiedChapterArtifacts,
  } = require('../electron/services/contentTools/openxmlBusinessTemplateTool.cjs');

  const name = 'span-override-and-reuse-source';
  const coverId = 'c_ovr_cover';
  const letterId = 'c_ovr_letter';
  const annexId = 'c_ovr_annex';
  const scan = await scanFile(name, [
    para('投标文件封面', '<w:pStyle w:val="1"/>'),
    para('投标人地址：'),
    para('投标书', '<w:pStyle w:val="1"/>'),
    para('通讯地址：'),
    para('廉洁承诺书', '<w:pStyle w:val="1"/>'),
    para('联系地址：'),
    sectPr(),
  ].join(''), [
    { id: coverId, title: '投标文件封面', auto_fill: true, start_block: 0, end_block: 2 },
    { id: letterId, title: '投标书', auto_fill: true, start_block: 2, end_block: 4 },
    { id: annexId, title: '廉洁承诺书', auto_fill: true, start_block: 4, end_block: 6 },
  ]);

  const coverAddrCand = scan.candidates.find(c => c.chapter_id === coverId && c.kind === 'after-label');
  const letterAddrCand = scan.candidates.find(c => c.chapter_id === letterId && c.kind === 'after-label');
  const annexAddrCand = scan.candidates.find(c => c.chapter_id === annexId && c.kind === 'after-label');
  const outline = [
    { id: coverId, title: '投标文件封面', content_mode: 'template-fill' },
    { id: letterId, title: '投标书', content_mode: 'bid-letter' },
    { id: annexId, title: '廉洁承诺书', content_mode: 'template-fill' },
  ];

  const artifacts = new Map();
  let fieldsPayload = null;
  const blankRel = 'technical-plan/span-override-reuse-blank.docx';
  const genBaseRel = 'technical-plan/span-override-reuse-gen-base.docx';
  const filledRel = 'technical-plan/span-override-reuse-filled.docx';
  const fieldsRel = 'technical-plan/span-override-reuse-fields.json';
  const store = {
    hasBidTemplate: () => true,
    hasAssembledBidTemplate: () => fs.existsSync(path.join(workspace, fieldsRel)),
    readBidTemplateScan: () => ({ version: 1, chapters: scan.chapters, contexts: scan.contexts, candidates: scan.candidates }),
    readBidTemplateText: () => scan.text,
    readContentGenerationRuntime: () => ({ runtimeFacts: {} }),
    getBidTemplateSourceRelativePath: () => `technical-plan/${name}.docx`,
    getBidTemplateBlankRelativePath: () => blankRel,
    getBidTemplateGeneratedBaseRelativePath: () => genBaseRel,
    getBidTemplateBaseRelativePath: () => (fs.existsSync(path.join(workspace, genBaseRel)) ? genBaseRel : blankRel),
    getBidTemplateRelativePath: () => filledRel,
    getBidTemplateFieldsRelativePath: () => fieldsRel,
    resolveWorkspaceFilePath: rel => path.join(workspace, rel),
    readBidTemplateFields: () => JSON.parse(fs.readFileSync(path.join(workspace, fieldsRel), 'utf8')),
    writeBidTemplateFieldsPayload: next => {
      fieldsPayload = JSON.parse(JSON.stringify(next));
      fs.writeFileSync(path.join(workspace, fieldsRel), JSON.stringify(next, null, 2), 'utf8');
      return fieldsPayload;
    },
    readRulePageTables: () => null,
    writeRulePageTables: () => {},
    readBusinessChapterArtifact: id => (artifacts.has(id) ? JSON.parse(JSON.stringify(artifacts.get(id))) : null),
    writeBusinessChapterArtifact: (id, payload) => { artifacts.set(id, JSON.parse(JSON.stringify(payload))); },
    readBusinessChapterArtifacts: () => [...artifacts.entries()].map(([key, data]) => ({ key, data: JSON.parse(JSON.stringify(data)) })),
    removeBusinessChapterArtifacts: () => {},
    loadTechnicalPlan: () => ({ outlineData: { outline } }),
  };

  // 1. 三章汇总：封面填裸地址；投标书与廉洁承诺书均用带文字 span 填同一带前缀地址 -> 应只拆出 2 个确认项（后两章复用同一分组）
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: store,
    scopedChapterIds: [coverId],
    ruleId: 'template-fill',
    template: {
      fields: [{ name: '投标人地址', subject: '投标人', fill_by: 'ai', candidate_ids: [coverAddrCand.candidate_id] }],
      ignored_candidate_ids: [],
      positions: [],
    },
    fill: { values: [{ name: '投标人地址', value: '上海市A路1号' }], rows: [], unresolved: [] },
    outline,
  });
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: store,
    scopedChapterIds: [letterId],
    ruleId: 'bid-letter',
    template: {
      fields: [{ name: '投标人地址', subject: '投标人', fill_by: 'ai', candidate_ids: ['p_letter_addr'] }],
      ignored_candidate_ids: [letterAddrCand.candidate_id],
      positions: [{ id: 'p_letter_addr', at: 'b3', op: 'span', text: '通讯地址：' }],
    },
    fill: { values: [{ name: '投标人地址', value: '地址：上海市A路1号' }], rows: [], unresolved: [] },
    outline,
  });
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: store,
    scopedChapterIds: [annexId],
    ruleId: 'template-fill',
    template: {
      fields: [{ name: '投标人地址', subject: '投标人', fill_by: 'ai', candidate_ids: ['p_annex_addr'] }],
      ignored_candidate_ids: [annexAddrCand.candidate_id],
      positions: [{ id: 'p_annex_addr', at: 'b5', op: 'span', text: '联系地址：' }],
    },
    fill: { values: [{ name: '投标人地址', value: '地址：上海市A路1号' }], rows: [], unresolved: [] },
    outline,
  });

  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: store,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
  });

  const unitsRound1 = groupFieldUnits(fieldsPayload.fields);
  assert.equal(unitsRound1.length, 2, `同格式同值的后两章应复用已拆出分组，只生成 2 个确认项：${JSON.stringify(unitsRound1.map(u => u.name))}`);
  const sharedPrefixedUnit = unitsRound1.find(u => u.name === '投标人地址（投标书）');
  assert.ok(sharedPrefixedUnit, '应生成带后缀的共享分组“投标人地址（投标书）”');
  assert.equal(sharedPrefixedUnit.field_ids.length, 2, '投标书和廉洁承诺书应共用同一确认项');
  assert.ok(
    sharedPrefixedUnit.field_ids.every(fid => fieldsPayload.fields.find(f => f.id === fid)?.local_name === '投标人地址'),
    '共用拆出分组的两章控件均应记录稳定本地名 local_name',
  );

  // 2. 手工修改共享拆出分组为新地址，验证两章单章 JSON 均按本地名键写入 user_overrides，绝不写入带章节后缀的易变全局键
  const prevFields = fieldsPayload.fields;
  const coverUnit = unitsRound1.find(u => u.name === '投标人地址');
  const confirmedEntries = buildConfirmedEntries(prevFields, [
    { key: coverUnit.key, value: '上海市A路1号' },
    { key: sharedPrefixedUnit.key, value: '地址：上海市B路99号' },
  ], outline, {});
  await persistUserOverridesToChapterArtifacts({
    workspaceStore: store,
    openXmlHelperService: service,
    prevFields,
    nextEntries: confirmedEntries,
  });
  assert.equal(artifacts.get(letterId).user_overrides['name\u0000投标人地址']?.value, '地址：上海市B路99号');
  assert.equal(artifacts.get(annexId).user_overrides['name\u0000投标人地址']?.value, '地址：上海市B路99号');
  assert.equal(artifacts.get(letterId).user_overrides['name\u0000投标人地址（投标书）'], undefined, '不得以带章节后缀的全局名写回 user_overrides');

  // 3a. 重生成封面使其原始值等于投标书的旧 AI 值“地址：上海市A路1号” -> 投标书/附件仍读到最新人工值，不误合并、不丢人工值
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: store,
    scopedChapterIds: [coverId],
    ruleId: 'template-fill',
    template: {
      fields: [{ name: '投标人地址', subject: '投标人', fill_by: 'ai', candidate_ids: [coverAddrCand.candidate_id] }],
      ignored_candidate_ids: [],
      positions: [],
    },
    fill: { values: [{ name: '投标人地址', value: '地址：上海市A路1号' }], rows: [], unresolved: [] },
    outline,
  });
  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: store,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
    preferredNodeIds: [coverId],
  });
  const unitsRound2 = groupFieldUnits(fieldsPayload.fields);
  assert.equal(unitsRound2.length, 2, '重生成封面为旧 AI 值时，不应与已有不同人工值的后两章误合并');
  assert.equal(
    fieldsPayload.fields.filter(f => f.name === '投标人地址（投标书）').every(f => f.value === '地址：上海市B路99号'),
    true,
    '后两章的人工修改值必须完整保留',
  );

  // 3b. 重生成封面使其值也变为“地址：上海市B路99号” -> 重新合并为单一字段后，仍保持人工值绝不回滚旧值
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: store,
    scopedChapterIds: [coverId],
    ruleId: 'template-fill',
    template: {
      fields: [{ name: '投标人地址', subject: '投标人', fill_by: 'ai', candidate_ids: [coverAddrCand.candidate_id] }],
      ignored_candidate_ids: [],
      positions: [],
    },
    fill: { values: [{ name: '投标人地址', value: '地址：上海市B路99号' }], rows: [], unresolved: [] },
    outline,
  });
  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: store,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
    preferredNodeIds: [coverId],
  });
  assert.equal(groupFieldUnits(fieldsPayload.fields).length, 1, '三章值一致时应重新合并为 1 个确认项');
  assert.ok(fieldsPayload.fields.every(f => f.value === '地址：上海市B路99号'), '重新合并后应保持最新人工值');

  // 3c. 重生成封面移除该地址字段 -> 投标书/附件恢复无后缀全局名“投标人地址”，仍通过本地名命中人工修改值并准确渲染到 Word
  splitAndSaveUnifiedChapterArtifacts({
    workspaceStore: store,
    scopedChapterIds: [coverId],
    ruleId: 'template-fill',
    template: {
      fields: [],
      ignored_candidate_ids: [coverAddrCand.candidate_id],
      positions: [],
    },
    fill: { values: [], rows: [], unresolved: [] },
    outline,
  });
  await assembleBusinessTemplateFromChapterArtifacts({
    workspaceStore: store,
    openXmlHelperService: service,
    credentialLibraryService: { load: () => ({ images: [] }) },
    preferredNodeIds: [coverId],
  });
  assert.equal(groupFieldUnits(fieldsPayload.fields).length, 1);
  assert.equal(fieldsPayload.fields[0].name, '投标人地址', '不再撞名时应恢复无后缀全局名');
  assert.ok(fieldsPayload.fields.every(f => f.value === '地址：上海市B路99号'), '恢复原名后仍应完整保留人工修改值');

  await renderBusinessTemplate({
    workspaceStore: store,
    credentialLibraryService: { load: () => ({ images: [] }) },
    openXmlHelperService: service,
    fields: fieldsPayload.fields,
    runtimeFacts: {},
  });
  const renderedPlain = documentXml(filledRel).replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '');
  const hits = renderedPlain.match(/地址：上海市B路99号/g) || [];
  assert.equal(hits.length, 2, `投标书与廉洁承诺书均应渲染最新人工修改值，实际正文：\n${renderedPlain}`);
});

test('整本导出全局页眉页脚页码与纸张页边距统一（封面隐藏、外部横向 Word 保留原纸张边距）', async () => {
  const { defaultExportFormat } = require('../electron/services/exportFormatDefaults.cjs');

  // 1. 构造商务模版源文档（使用 2.54cm=1440 twips 页边距与 Letter 纸张，验证导出后统一被导出模板 A4 + 2.0cm 覆盖）
  const bizDocRel = 'technical-plan/global-page-biz-source.docx';
  const bizSect = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>';
  samples.buildDocx(planDir, 'global-page-biz-source.docx', [
    para('投标文件封面'),
    para('招标项目封面信息'),
    para('投标书', '<w:pStyle w:val="1"/>'),
    para('商务投标书正文'),
    bizSect,
  ].join(''));

  // 2. 构造外部上传横向宽表 Word 文档（如已标价工程量清单：A4 横向 16838x11906 + 1.5cm=850 twips 边距），验证保留自身纸张/方向/边距同时带全局页眉页脚页码
  const extDocRel = 'technical-plan/global-page-ext-boq.docx';
  const extSect = '<w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/><w:pgMar w:top="850" w:right="850" w:bottom="850" w:left="850" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>';
  samples.buildDocx(planDir, 'global-page-ext-boq.docx', [
    para('已标价工程量清单', '<w:pStyle w:val="1"/>'),
    para('横向宽表工程量清单内容'),
    extSect,
  ].join(''));

  const exportFormat = {
    ...defaultExportFormat,
    page: {
      ...defaultExportFormat.page,
      paper_size: 'a4',
      orientation: 'portrait',
      margin_top_cm: 2,
      margin_bottom_cm: 2,
      margin_left_cm: 2,
      margin_right_cm: 2,
      header_enabled: true,
      header_text: '全本统一页眉',
      footer_enabled: false,
      page_number_enabled: true,
      page_number_format: '第{page}页',
      page_number_start: 1,
    },
  };

  // 模拟整本导出组装出的混排 HTML：
  // 节 1：商务封面（cover-page=true）
  // 节 2：总目录
  // 节 3：商务模版章（pageKind=business）
  // 节 4：技术方案 HTML 正文
  // 节 5：外部横向工程量清单（pageKind=external:ext_boq）
  const html = [
    '<section data-yb-business-chapter="ch_cover" data-yb-business-level="1" data-yb-business-title="投标文件封面" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-front-page="true" data-yb-cover-page="true" data-yb-export-template="false" data-yb-export-page-template="business"></section>',
    '<section data-yb-export-template="false" data-yb-export-page-template="false"><h1>总目录</h1><p>YIBIAOTOC</p></section>',
    '<section data-yb-business-chapter="ch_letter" data-yb-business-level="1" data-yb-business-title="投标书" data-yb-outline-number="1" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="business"></section>',
    '<section data-yb-export-template="true" data-yb-export-page-template="true"><h1 data-yb-outline-number="2">技术方案</h1><p>技术方案正文内容</p></section>',
    '<section data-yb-external-chapter="ext_boq" data-yb-business-level="1" data-yb-business-title="已标价工程量清单" data-yb-outline-number="3" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="external:ext_boq"></section>',
  ].join('\n');

  const converted = await service.createRestrictedHtmlDocx(html, exportFormat, {
    copyAssets: true,
    wholeDocument: true,
    businessTemplate: {
      input: bizDocRel,
      chapters: [
        { id: 'ch_cover', title: '投标文件封面', auto_fill: true, start_block: 0, end_block: 2 },
        { id: 'ch_letter', title: '投标书', auto_fill: true, start_block: 2, end_block: 4 },
      ],
    },
    externalChapters: [{ id: 'ext_boq', input: extDocRel }],
  });

  const zip = new AdmZip(Buffer.from(converted.bytes));
  const relsXml = zip.readAsText('word/_rels/document.xml.rels');
  const rels = new Map([...relsXml.matchAll(/<Relationship\b[^>]*>/g)].map((m) => {
    const id = m[0].match(/\bId="([^"]+)"/)?.[1];
    const target = m[0].match(/\bTarget="([^"]+)"/)?.[1];
    return [id, target ? target.replace(/^\/?(?:word\/)?/, 'word/') : ''];
  }));
  const docXml = zip.readAsText('word/document.xml');
  const sectXmls = [...docXml.matchAll(/<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/g)].map(m => m[0]);
  const stripTags = xml => xml.replace(/<[^>]+>/g, '');
  const sections = sectXmls.map((sp) => {
    const pgSz = sp.match(/<w:pgSz\b([^>]*)\/>/)?.[1] || '';
    const pgMar = sp.match(/<w:pgMar\b([^>]*)\/>/)?.[1] || '';
    const pgNum = sp.match(/<w:pgNumType\b([^>]*)\/>/)?.[1] || '';
    const hId = sp.match(/<w:headerReference\b[^>]*r:id="([^"]+)"/)?.[1] || null;
    const fId = sp.match(/<w:footerReference\b[^>]*r:id="([^"]+)"/)?.[1] || null;
    const hXml = hId && rels.has(hId) ? zip.readAsText(rels.get(hId)) : '';
    const fXml = fId && rels.has(fId) ? zip.readAsText(rels.get(fId)) : '';
    const attr = (str, key) => str.match(new RegExp(`${key}="([^"]+)"`))?.[1] ?? null;
    return {
      w: attr(pgSz, 'w:w') ? Number(attr(pgSz, 'w:w')) : null,
      h: attr(pgSz, 'w:h') ? Number(attr(pgSz, 'w:h')) : null,
      orient: attr(pgSz, 'w:orient'),
      left: attr(pgMar, 'w:left') ? Number(attr(pgMar, 'w:left')) : null,
      top: attr(pgMar, 'w:top') ? Number(attr(pgMar, 'w:top')) : null,
      pgStart: attr(pgNum, 'w:start'),
      header: stripTags(hXml),
      footer: stripTags(fXml),
      hasPageField: fXml.includes('PAGE'),
    };
  });
  assert.equal(sections.length, 5, `应产出 5 个分节（封面、目录、商务、技术、外部清单），实际：${JSON.stringify(sections)}`);

  // 以技术方案 HTML 节的模板纸张/边距为基准（A4 纵向 + 2.0cm），断言封面、总目录、商务模版章与之 100% 一致
  const tplWidth = sections[3].w;
  const tplHeight = sections[3].h;
  const tplLeft = sections[3].left;
  assert.ok(Math.abs(tplWidth - 11906) <= 2, `模板 A4 纸宽应约 11906 twips，实际 ${tplWidth}`);
  assert.ok(Math.abs(tplHeight - 16838) <= 3, `模板 A4 纸高应约 16838 twips，实际 ${tplHeight}`);
  assert.equal(tplLeft, 1134, '模板 2.0cm 左边距应为 1134 twips');

  // 1. 封面节：统一采用模板 A4 与 2.0cm 边距，不显示页眉、页脚与页码
  assert.equal(sections[0].w, tplWidth, '封面应统一为导出模板 A4 纸宽');
  assert.equal(sections[0].h, tplHeight, '封面应统一为导出模板 A4 纸高');
  assert.equal(sections[0].left, tplLeft, '封面应统一为导出模板 2.0cm 左边距');
  assert.equal(sections[0].header, '', '封面不得显示页眉');
  assert.equal(sections[0].hasPageField, false, '封面不得显示页码');
  assert.equal(sections[0].pgStart, '1', '全书仅第 1 节写起始页码');

  // 2~4. 总目录、商务模版章（原 2.54cm Letter）、技术方案 HTML 章：全部统一为 A4 + 2.0cm 边距 + 全局页眉 + 连续页码
  for (const [idx, label] of [[1, '总目录'], [2, '商务模版章'], [3, '技术方案 HTML 章']]) {
    assert.equal(sections[idx].w, tplWidth, `${label}应统一为导出模板 A4 纸宽`);
    assert.equal(sections[idx].h, tplHeight, `${label}应统一为导出模板 A4 纸高`);
    assert.equal(sections[idx].left, tplLeft, `${label}应统一为导出模板 2.0cm 边距（覆盖商务原 2.54cm）`);
    assert.equal(sections[idx].header, '全本统一页眉', `${label}应显示全局页眉`);
    assert.equal(sections[idx].hasPageField, true, `${label}应显示连续页码`);
    assert.equal(sections[idx].pgStart, null, `${label}不得重启页码`);
  }

  // 5. 外部上传横向 Word 章（选项 A）：保留原横向纸张（16838x11906）与原边距（850 twips），同时带上全局页眉与连续页码
  assert.equal(sections[4].w, 16838, '外部上传横向 Word 应保留自身横向纸宽');
  assert.equal(sections[4].h, 11906, '外部上传横向 Word 应保留自身横向纸高');
  assert.equal(sections[4].orient, 'landscape', '外部上传横向 Word 应保留横向方向');
  assert.equal(sections[4].left, 850, '外部上传 Word 应保留原文档边距');
  assert.equal(sections[4].header, '全本统一页眉', '外部上传 Word 应显示全局页眉');
  assert.equal(sections[4].hasPageField, true, '外部上传 Word 应显示连续页码');
  assert.equal(sections[4].pgStart, null, '外部上传 Word 不得重启页码');
});

test('混合方向商务模版抽章与整本导出（统一纸张大小保留原方向、双方向装饰页眉页脚与外部多分节适配）', async () => {
  const { pathToFileURL } = require('node:url');
  const { defaultExportFormat } = require('../electron/services/exportFormatDefaults.cjs');
  const chromeMod = await import(pathToFileURL(path.join(__dirname, '..', 'electron', 'shared', 'chrome', 'index.mjs')).href);

  // 1. 构造混合方向原招标文件（3 章：章1纵向 Letter、章2横向宽表 Letter 且开头夹带上一节分节空段、章3纵向 Letter）
  const tenderName = 'mixed-orient-tender.docx';
  const tenderRel = `technical-plan/${tenderName}`;
  const portraitLetterSect = '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>';
  const landscapeLetterSect = '<w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/><w:pgMar w:top="1000" w:right="1000" w:bottom="1000" w:left="1000"/></w:sectPr>';
  samples.buildDocx(planDir, tenderName, [
    // b0..b1：第 1 章（纵向）
    para('投标函', '<w:pStyle w:val="1"/>'),
    para('投标人名称：_____'),
    // b2：结束第 1 章纵向节的空分节段落（特意划入第 2 章开头，验证不会被误判为纵向）
    `<w:p><w:pPr>${portraitLetterSect}</w:pPr></w:p>`,
    // b3..b5：第 2 章（横向宽表，24.7cm ≈ 14005 twips；b5 结束横向节）
    para('分项报价表', '<w:pStyle w:val="1"/>'),
    table([[cell(para('序号')), cell(para('货物名称')), cell(para('总价'))]], 'TableGrid'),
    `<w:p><w:pPr>${landscapeLetterSect}</w:pPr><w:r><w:t>报价说明：_____</w:t></w:r></w:p>`,
    // b6..b7：第 3 章（回到纵向，归属文档末尾纵向 sectPr）
    para('中小企业声明函', '<w:pStyle w:val="1"/>'),
    para('本公司郑重声明。'),
    portraitLetterSect,
  ].join(''));

  const extractedRel = 'technical-plan/mixed-orient-extracted.docx';
  const blankRel = 'technical-plan/mixed-orient-blank.docx';
  const fieldsRel = 'technical-plan/mixed-orient-fields.json';
  await service.runJob({
    action: 'extract-chapters',
    request: {
      sources: [tenderRel],
      output: extractedRel,
      chapters: [
        { id: 'c_p1', title: '投标函', source: tenderRel, startBlock: 0, endBlock: 2, auto_fill: true },
        { id: 'c_l2', title: '分项报价表', source: tenderRel, startBlock: 2, endBlock: 6, auto_fill: true },
        { id: 'c_p3', title: '中小企业声明函', source: tenderRel, startBlock: 6, endBlock: 8, auto_fill: true },
      ],
    },
    timeoutMs: 60000,
  });

  // 1a. 验证 .chapters.json、scan 与 apply 全程透传每章原始纸张方向
  const extractedChapters = readJson('technical-plan/mixed-orient-extracted.chapters.json').chapters;
  assert.deepEqual(
    extractedChapters.map(ch => [ch.id, ch.orientation]),
    [['c_p1', 'portrait'], ['c_l2', 'landscape'], ['c_p3', 'portrait']],
    '抽章应准确记录每章在原招标文件中的纸张方向（忽略章首前节分节空段）',
  );
  const scanRes = await service.runJob({
    action: 'scan-template-fields',
    request: { input: extractedRel },
    timeoutMs: 60000,
  });
  const scannedPayload = JSON.parse(fs.readFileSync(path.join(scanRes.jobDir, 'template-field-candidates.json'), 'utf8'));
  assert.deepEqual(
    scannedPayload.chapters.map(ch => [ch.id, ch.orientation]),
    [['c_p1', 'portrait'], ['c_l2', 'landscape'], ['c_p3', 'portrait']],
    '预扫描摘要应完整透传各章纸张方向',
  );
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: extractedRel,
      output: blankRel,
      fields_output: fieldsRel,
      fields: [],
      ignored_candidate_ids: scannedPayload.candidates.map(c => c.candidate_id),
    },
    timeoutMs: 60000,
  });
  const finalChapters = readJson(fieldsRel).chapters;
  assert.deepEqual(
    finalChapters.map(ch => [ch.id, ch.orientation]),
    [['c_p1', 'portrait'], ['c_l2', 'landscape'], ['c_p3', 'portrait']],
    '最终字段定义应完整透传各章纸张方向',
  );

  // 2. 构造内部含“纵向 + 横向”双分节的外部上传 Word（如封面纵向、清单表横向的已标价工程量清单）
  const extMultiRel = 'technical-plan/mixed-orient-ext-multi.docx';
  const extPortraitSect = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="850" w:right="850" w:bottom="850" w:left="850"/></w:sectPr>';
  const extLandscapeSect = '<w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/><w:pgMar w:top="850" w:right="850" w:bottom="850" w:left="850"/></w:sectPr>';
  samples.buildDocx(planDir, 'mixed-orient-ext-multi.docx', [
    `<w:p><w:pPr><w:pStyle w:val="1"/>${extPortraitSect}</w:pPr><w:r><w:t>已标价工程量清单编制说明</w:t></w:r></w:p>`,
    para('横向清单明细表内容'),
    extLandscapeSect,
  ].join(''));

  // 3. 准备纵向 A4 + 装饰样式（band 通栏色带）的双方向装饰资产（纯 Node 下用 1x1 最小合法 PNG 代替 BrowserWindow 截图，验证 C# 双方向装饰装配与坐标）
  const chromeDir = path.join(workspace, 'chrome-assets');
  fs.mkdirSync(chromeDir, { recursive: true });
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');
  for (const name of ['h-portrait.png', 'f-portrait.png', 'h-landscape.png', 'f-landscape.png']) {
    fs.writeFileSync(path.join(chromeDir, name), tinyPng);
  }
  const bandPage = {
    ...defaultExportFormat.page,
    paper_size: 'a4',
    orientation: 'portrait',
    margin_top_cm: 2,
    margin_bottom_cm: 2,
    margin_left_cm: 2,
    margin_right_cm: 2,
    header_enabled: true,
    header_text: '通栏装饰页眉',
    header_footer_style: 'band',
    footer_enabled: true,
    footer_text: '通栏装饰页脚',
    footer_distance_cm: 1.0,
    page_number_enabled: true,
    page_number_format: '第{page}页',
    page_number_start: 1,
  };
  const bandExportFormat = { ...defaultExportFormat, page: bandPage };
  const portraitResolved = chromeMod.resolveChromeLayoutWithText(bandPage);
  const landscapeResolved = chromeMod.resolveChromeLayoutWithText({ ...bandPage, orientation: 'landscape' });
  const makeChromePayload = (resolved, header, footer) => ({
    root: 'chrome-assets',
    header,
    footer,
    header_height_cm: resolved.layout.headerHeightCm,
    footer_height_cm: resolved.layout.footerHeightCm,
    footer_top_cm: resolved.layout.footerTopCm,
    footer_distance_cm: resolved.layout.footerDistanceCm,
    header_distance_cm: resolved.layout.headerDistanceCm,
    margin_top_cm: resolved.layout.marginTopCm,
    margin_bottom_cm: resolved.layout.marginBottomCm,
    text_layout: resolved.textLayout,
  });

  // 整本 HTML：商务父目录（应自动跟随首章方向） + 商务章1(纵) + 商务章2(横) + 商务章3(纵) + 外部双分节 Word(纵+横)
  const mixedHtml = [
    '<section data-yb-export-template="false" data-yb-export-page-template="business"><h1 data-yb-outline-number="1">商务文件</h1></section>',
    '<section data-yb-business-chapter="c_p1" data-yb-business-level="2" data-yb-business-title="投标函" data-yb-outline-number="1.1" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="business"></section>',
    '<section data-yb-business-chapter="c_l2" data-yb-business-level="2" data-yb-business-title="分项报价表" data-yb-outline-number="1.2" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="business"></section>',
    '<section data-yb-business-chapter="c_p3" data-yb-business-level="2" data-yb-business-title="中小企业声明函" data-yb-outline-number="1.3" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="business"></section>',
    '<section data-yb-external-chapter="ext_multi" data-yb-business-level="1" data-yb-business-title="已标价工程量清单" data-yb-outline-number="2" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="external:ext_multi"></section>',
  ].join('\n');

  const renderedJob = await service.runJob({
    action: 'render-restricted-html-docx',
    request: {
      html: mixedHtml,
      whole_document: true,
      export_format: bandExportFormat,
      asset_root: 'technical-plan',
      asset_types: {},
      chrome_assets: makeChromePayload(portraitResolved, 'h-portrait.png', 'f-portrait.png'),
      alt_chrome_assets: makeChromePayload(landscapeResolved, 'h-landscape.png', 'f-landscape.png'),
      business_template: { input: blankRel, chapters: finalChapters },
      external_chapters: [{ id: 'ext_multi', input: extMultiRel }],
    },
    timeoutMs: 60000,
  });

  const zip = new AdmZip(path.join(renderedJob.jobDir, 'preview.docx'));
  const relsXml = zip.readAsText('word/_rels/document.xml.rels');
  const rels = new Map([...relsXml.matchAll(/<Relationship\b[^>]*>/g)].map((m) => {
    const id = m[0].match(/\bId="([^"]+)"/)?.[1];
    const target = m[0].match(/\bTarget="([^"]+)"/)?.[1];
    return [id, target ? target.replace(/^\/?(?:word\/)?/, 'word/') : ''];
  }));
  const docXml = zip.readAsText('word/document.xml');
  const sectXmls = [...docXml.matchAll(/<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/g)].map(m => m[0]);
  const inspectChrome = (xml) => {
    const extentCx = [...xml.matchAll(/<wp:extent\b[^>]*cx="(\d+)"/g)].map(m => Number(m[1]));
    const posV = [...xml.matchAll(/<wp:positionV\b[^>]*><wp:posOffset>(-?\d+)<\/wp:posOffset><\/wp:positionV>/g)].map(m => Number(m[1]));
    return {
      maxWidthCm: extentCx.length ? Math.max(...extentCx) / 360000 : 0,
      maxTopCm: posV.length ? Math.max(...posV) / 360000 : 0,
    };
  };
  const sections = sectXmls.map((sp) => {
    const pgSz = sp.match(/<w:pgSz\b([^>]*)\/>/)?.[1] || '';
    const pgMar = sp.match(/<w:pgMar\b([^>]*)\/>/)?.[1] || '';
    const pgNum = sp.match(/<w:pgNumType\b([^>]*)\/>/)?.[1] || '';
    const hId = sp.match(/<w:headerReference\b[^>]*r:id="([^"]+)"/)?.[1] || null;
    const fId = sp.match(/<w:footerReference\b[^>]*r:id="([^"]+)"/)?.[1] || null;
    const hXml = hId && rels.has(hId) ? zip.readAsText(rels.get(hId)) : '';
    const fXml = fId && rels.has(fId) ? zip.readAsText(rels.get(fId)) : '';
    const attr = (str, key) => str.match(new RegExp(`${key}="([^"]+)"`))?.[1] ?? null;
    return {
      w: Number(attr(pgSz, 'w:w')),
      h: Number(attr(pgSz, 'w:h')),
      orient: attr(pgSz, 'w:orient'),
      left: Number(attr(pgMar, 'w:left')),
      pgStart: attr(pgNum, 'w:start'),
      headerChrome: inspectChrome(hXml),
      footerChrome: inspectChrome(fXml),
      hasPageField: fXml.includes('PAGE'),
    };
  });

  // 应产出 5 节：商务(父标题+章1 纵) | 商务(章2 横) | 商务(章3 纵) | 外部Word第1节(纵) | 外部Word第2节(横)
  assert.equal(sections.length, 5, `混合方向导出应产出 5 个分节，实际：${JSON.stringify(sections)}`);

  // 节 0：商务父标题 + 章 1（原纵向 Letter → 统一为 A4 纵向 + 2.0cm 边距 + 纵向装饰 21cm 宽、页脚 y ≈ 28cm）
  assert.equal(sections[0].w, 11907);
  assert.equal(sections[0].h, 16840);
  assert.equal(sections[0].orient, 'portrait');
  assert.equal(sections[0].left, 1134);
  assert.equal(sections[0].pgStart, '1');
  assert.ok(Math.abs(sections[0].headerChrome.maxWidthCm - 21.0) < 0.2, `纵向节页眉装饰应约 21cm 宽，实际 ${sections[0].headerChrome.maxWidthCm}`);
  assert.ok(sections[0].footerChrome.maxTopCm > 26 && sections[0].footerChrome.maxTopCm < 29.7, `纵向节页脚应落在 29.7cm 纸底附近，实际 ${sections[0].footerChrome.maxTopCm}`);

  // 节 1：商务章 2（原横向 Letter 宽表 → 统一纸张大小为 A4 但保留横向 29.7x21cm + 2.0cm 边距 + 横向装饰 29.7cm 宽、页脚 y 落在 21cm 纸高内！）
  assert.equal(sections[1].w, 16840, '横向商务章应统一为 A4 横向纸宽（29.7cm）');
  assert.equal(sections[1].h, 11907, '横向商务章应统一为 A4 横向纸高（21.0cm）');
  assert.equal(sections[1].orient, 'landscape', '横向商务章必须保留横向方向，不得压回纵向');
  assert.equal(sections[1].left, 1134, '横向商务章应统一采用导出模板 2.0cm 左边距');
  assert.equal(sections[1].pgStart, null, '后续分节不得重启页码');
  assert.equal(sections[1].hasPageField, true);
  assert.ok(Math.abs(sections[1].headerChrome.maxWidthCm - 29.7) < 0.2, `横向节页眉装饰应按 29.7cm 铺满，实际 ${sections[1].headerChrome.maxWidthCm}`);
  assert.ok(sections[1].footerChrome.maxTopCm > 18 && sections[1].footerChrome.maxTopCm < 21.0, `横向节页脚必须落在 21cm 纸高内，实际 ${sections[1].footerChrome.maxTopCm}`);

  // 节 2：商务章 3（自动切回 A4 纵向 + 纵向装饰）
  assert.equal(sections[2].w, 11907);
  assert.equal(sections[2].h, 16840);
  assert.equal(sections[2].orient, 'portrait');
  assert.ok(Math.abs(sections[2].headerChrome.maxWidthCm - 21.0) < 0.2);
  assert.ok(sections[2].footerChrome.maxTopCm > 26 && sections[2].footerChrome.maxTopCm < 29.7);

  // 节 3 & 节 4：外部双分节 Word（第 1 节纵向 + 纵向装饰，第 2 节横向 + 横向装饰，且各自保留 850 twips 边距）
  assert.equal(sections[3].w, 11906);
  assert.equal(sections[3].h, 16838);
  assert.equal(sections[3].left, 850);
  assert.ok(Math.abs(sections[3].headerChrome.maxWidthCm - 21.0) < 0.2, `外部纵向节页眉装饰应约 21cm，实际 ${sections[3].headerChrome.maxWidthCm}`);
  assert.ok(sections[3].footerChrome.maxTopCm > 26 && sections[3].footerChrome.maxTopCm < 29.7, `外部纵向节页脚应落在 29.7cm 内，实际 ${sections[3].footerChrome.maxTopCm}`);

  assert.equal(sections[4].w, 16838);
  assert.equal(sections[4].h, 11906);
  assert.equal(sections[4].orient, 'landscape');
  assert.equal(sections[4].left, 850);
  assert.ok(Math.abs(sections[4].headerChrome.maxWidthCm - 29.7) < 0.2, `外部横向节页眉装饰应约 29.7cm，实际 ${sections[4].headerChrome.maxWidthCm}`);
  assert.ok(sections[4].footerChrome.maxTopCm > 18 && sections[4].footerChrome.maxTopCm < 21.0, `外部横向节页脚必须落在 21cm 内，实际 ${sections[4].footerChrome.maxTopCm}`);

  // 4. 回归：未记录章节级 orientation 的整份横向商务底稿，经 createRestrictedHtmlDocx 导出仍自动沿用底稿横向方向
  const legacyLandRel = 'technical-plan/legacy-landscape-biz.docx';
  samples.buildDocx(planDir, 'legacy-landscape-biz.docx', [
    para('宽表商务报价单', '<w:pStyle w:val="1"/>'),
    table([[cell(para('列1')), cell(para('列2')), cell(para('列3'))]], 'TableGrid'),
    landscapeLetterSect,
  ].join(''));
  const plainExport = await service.createRestrictedHtmlDocx(
    '<section data-yb-business-chapter="ch_land" data-yb-business-level="1" data-yb-business-title="宽表商务报价单" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="business"></section>',
    {
      ...defaultExportFormat,
      page: { ...defaultExportFormat.page, paper_size: 'a4', orientation: 'portrait', page_number_enabled: true },
    },
    {
      copyAssets: true,
      wholeDocument: true,
      businessTemplate: {
        input: legacyLandRel,
        chapters: [{ id: 'ch_land', title: '宽表商务报价单', auto_fill: true, start_block: 0, end_block: 2 }],
      },
    },
  );
  const legacyDocXml = new AdmZip(Buffer.from(plainExport.bytes)).readAsText('word/document.xml');
  const legacyPgSz = legacyDocXml.match(/<w:pgSz\b([^>]*)\/>/)?.[1] || '';
  assert.ok(legacyPgSz.includes('w:w="16840"') && legacyPgSz.includes('w:h="11907"') && legacyPgSz.includes('w:orient="landscape"'),
    `未带单章 orientation 的横向商务底稿应保持 A4 横向，实际：${legacyPgSz}`);
});

test('封面拉宽空格标题识别与防多插标题、二级商务表单独立起页、签字栏清过宽缩进及落款与短注释防拆页', async () => {
  // 1. 验证拉宽空格封面标题“投  标  文  件”可被 TemplateHeadings 正常识别为 heading: true
  const coverScan = await scanFile('cover-spaced-title', [
    para('正本（副本）'),
    para(''),
    para([run('投  标  文  件', '<w:sz w:val="84"/>')], '<w:jc w:val="center"/>'),
    para('项目名称：____'),
    sectPr(),
  ].join(''), [
    { id: 'cv1', title: '投标文件', auto_fill: true, start_block: 0, end_block: 4 },
  ]);
  const coverBlank = coverScan.candidates.find((item) => item.kind === 'text-placeholder');
  assert.ok(coverBlank, '扫描到封面项目名称填空位');
  await service.runJob({
    action: 'apply-template-fields',
    request: {
      input: 'technical-plan/cover-spaced-title.docx',
      output: 'technical-plan/cover-spaced-title-template.docx',
      fields_output: 'technical-plan/cover-spaced-title-fields.json',
      fields: [{ candidate_id: coverBlank.candidate_id, name: '项目名称', subject: '项目', fill_by: 'ai' }],
      ignored_candidate_ids: [],
    },
    timeoutMs: 60000,
  });
  const coverFieldsJson = readJson('technical-plan/cover-spaced-title-fields.json');
  assert.equal(coverFieldsJson.chapters[0].heading, true, '拉宽空格的“投  标  文  件”应被识别为标题段');

  // 2. 整本导出回归：
  //    - 封面即便 heading: false 也不得在顶部额外插入目录标题，且不污染大纲级别；
  //    - 同商务组内父标题下首个二级商务表单紧接父标题，后续二级商务表单在关闭一级标题另起页时也独立起页；
  //    - 右对齐签字栏清理过宽 firstLine/left 缩进，左对齐大缩进落款保留原缩进；
  //    - 右对齐签字栏（含段间盖章空行）、大缩进落款和短注释块自动绑定 keepNext + keepLines，超长说明块不强行绑定。
  const longNoteLine = '这是一段很长的填报说明文字用于测试超过四百字阈值时不会整块绑定导致前页出现大段留白，确保长说明可以自然跨页流式排布。';
  samples.buildDocx(planDir, 'flow-and-cover-source.docx', [
    // 封面 (0..3)，故意不含“投标文件”且在 chapters 中标为 heading: false
    para('正本（副本）'),
    para('某某市政工程项目'),
    para('投标日期：2026年12月29日'),
    // 二级商务表单 1：中小企业声明函 + 大缩进落款 + 短注释 (3..11)
    para('第一节 中小企业声明函', '<w:jc w:val="center"/>'),
    para('本公司郑重声明符合条件。'),
    para('企业名称：易标测试科技有限公司', '<w:ind w:firstLine="5040" w:firstLineChars="2100"/>'),
    para('日期：2026年12月29日', '<w:ind w:firstLine="5040" w:firstLineChars="2100"/>'),
    para('注：', '<w:ind w:firstLine="480"/>'),
    para('1. 标的名称按采购文件填写。', '<w:ind w:firstLine="480"/>'),
    para('2. 从业人员填报上一年度数据。', '<w:ind w:firstLine="480"/>'),
    para('3. 虚假声明承担法律责任。', '<w:ind w:firstLine="480"/>'),
    // 二级商务表单 2：商务应答表 + 顶层 chars 优先右对齐段 + 表格内右对齐数字格 + 过宽缩进右对齐三行签字栏 + 含空行盖章右对齐落款 + 超长说明块 (11..33)
    para('第二节 商务要求点对点应答表', '<w:jc w:val="center"/>'),
    para('单位：万元', '<w:jc w:val="right"/><w:ind w:left="1440" w:leftChars="100"/>'),
    table([
      [cell(para('序号')), cell(para('金额')), cell(para('数量'))],
      [
        cell(para('1')),
        cell(para('68.94', '<w:jc w:val="right"/><w:ind w:left="1440" w:leftChars="100"/>')),
        cell(para('100', '<w:jc w:val="right"/><w:ind w:left="1800"/>')),
      ],
    ], 'TableGrid'),
    para('投标人代表签字：张三', '<w:jc w:val="right"/><w:ind w:left="192" w:firstLine="3948"/>'),
    para('职务：经理 日期：2026年12月29日', '<w:jc w:val="right"/><w:ind w:left="3000" w:firstLine="3948" w:firstLineChars="1600"/>'),
    para('投标人名称（公章）：易标测试科技有限公司', '<w:jc w:val="right"/><w:ind w:left="192" w:firstLine="3948"/>'),
    para('以下为另一项承诺正文，用于分隔两组独立落款。'),
    para('投标单位（盖章）：易标测试科技有限公司', '<w:jc w:val="right"/>'),
    para('', '<w:jc w:val="right"/>'),
    para('', '<w:jc w:val="right"/>'),
    para('法定代表人（签字或盖章）：李四', '<w:jc w:val="right"/>'),
    para('', '<w:jc w:val="right"/>'),
    para('2026年12月29日', '<w:jc w:val="right"/>'),
    para(''),
    para('说明：'),
    para(`1. ${longNoteLine}`),
    para(`2. ${longNoteLine}`),
    para(`3. ${longNoteLine}`),
    para(`4. ${longNoteLine}`),
    para(`5. ${longNoteLine}`),
    para(`6. ${longNoteLine}`),
    para(`7. ${longNoteLine}`),
    sectPr(),
  ].join(''));

  const flowChapters = [
    { id: 'c_cover', title: '投标文件', auto_fill: true, start_block: 0, end_block: 3, heading: false },
    { id: 'c_sme', title: '第一节 中小企业声明函', auto_fill: true, start_block: 3, end_block: 11, heading: true },
    { id: 'c_resp', title: '第二节 商务要求点对点应答表', auto_fill: true, start_block: 11, end_block: 33, heading: true },
  ];
  const flowHtml = [
    '<section data-yb-business-chapter="c_cover" data-yb-business-level="1" data-yb-business-title="投标文件" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-front-page="true" data-yb-cover-page="true" data-yb-export-template="false" data-yb-export-page-template="business"></section>',
    '<section data-yb-export-template="false" data-yb-export-page-template="business"><h1 data-yb-outline-number="1">资格声明与商务应答</h1></section>',
    '<section data-yb-business-chapter="c_sme" data-yb-business-level="2" data-yb-business-title="第一节 中小企业声明函" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="business"></section>',
    '<section data-yb-business-chapter="c_resp" data-yb-business-level="2" data-yb-business-title="第二节 商务要求点对点应答表" data-yb-anchor-start="" data-yb-anchor-end="" data-yb-export-template="false" data-yb-export-page-template="business"></section>',
  ].join('\n');

  const rendered = await service.createRestrictedHtmlDocx(
    flowHtml,
    { ...defaultExportFormat, heading_level1_page_break_before: false },
    {
      copyAssets: true,
      wholeDocument: true,
      businessTemplate: { input: 'technical-plan/flow-and-cover-source.docx', chapters: flowChapters },
    },
  );
  const docXml = new AdmZip(Buffer.from(rendered.bytes)).readAsText('word/document.xml');
  assertWordStructure(docXml, '封面防插与签字注释流式排版');
  const paragraphs = [...docXml.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)].map((m) => m[0]);
  const pText = (p) => [...p.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join('');
  const findP = (text) => paragraphs.find((p) => pText(p) === text);

  // 封面不额外插“投标文件”标题，且封面首段保持正本（副本）、大纲级别为正文 9
  assert.equal(pText(paragraphs[0]), '正本（副本）', '封面首段不得被额外插入“投标文件”顶下去');
  assert.equal(findP('投标文件'), undefined, '封面 heading=false 时不得额外插入目录标题段');
  assert.match(paragraphs[0], /<w:outlineLvl w:val="9" ?\/>/, '封面段落不写入大纲标题级别');

  // 二级商务表单分页：父标题下首个二级表单不强行另起页，第二个独立二级表单自动段前分页
  const smeTitle = findP('第一节 中小企业声明函');
  const respTitle = findP('第二节 商务要求点对点应答表');
  assert.ok(smeTitle && !smeTitle.includes('<w:pageBreakBefore />'), '父目录标题下的首个商务表单紧接父标题，不制造孤立父标题页');
  assert.ok(respTitle && respTitle.includes('<w:pageBreakBefore />'), '同组后续二级商务表单独立起页，不挤在上页尾部');

  // 右对齐签字栏清理过宽缩进，保留无害小 left；左对齐大缩进落款保持原缩进
  const sig1 = findP('投标人代表签字：张三');
  const sig2 = findP('职务：经理 日期：2026年12月29日');
  const sig3 = findP('投标人名称（公章）：易标测试科技有限公司');
  assert.ok(sig1 && !sig1.includes('firstLine="3948"') && sig1.includes('w:left="192"'), '右对齐签字栏应清掉 3948 过宽首行缩进并保留小边距 left=192');
  assert.ok(sig2 && !sig2.includes('firstLine="3948"') && !sig2.includes('w:left="3000"') && !sig2.includes('firstLineChars="1600"'), '右对齐签字栏应一并清掉过宽 left 与 firstLineChars');
  assert.ok(sig3 && !sig3.includes('firstLine="3948"'), '公章行清理过宽缩进后不再单字折行');

  // 三行右对齐签字栏绑定同页
  assert.ok(sig1.includes('<w:keepNext />') && sig1.includes('<w:keepLines />'));
  assert.ok(sig2.includes('<w:keepNext />') && sig2.includes('<w:keepLines />'));
  assert.ok(!sig3.includes('<w:keepNext />') && sig3.includes('<w:keepLines />'), '签字块末行不加 keepNext');

  // 含 2 个盖章空行的右对齐落款整块绑定
  const stampIdx = paragraphs.findIndex((p) => pText(p) === '投标单位（盖章）：易标测试科技有限公司');
  assert.ok(stampIdx >= 0);
  for (let offset = 0; offset < 5; offset += 1) {
    assert.ok(paragraphs[stampIdx + offset].includes('<w:keepNext />') && paragraphs[stampIdx + offset].includes('<w:keepLines />'), `含空行落款第 ${offset} 段应与下段同页`);
  }
  assert.ok(!paragraphs[stampIdx + 5].includes('<w:keepNext />') && paragraphs[stampIdx + 5].includes('<w:keepLines />'), '含空行落款末行（日期）不加 keepNext');

  // 左对齐大缩进落款保留原缩进且绑定同页
  const smeCompany = findP('企业名称：易标测试科技有限公司');
  const smeDate = findP('日期：2026年12月29日');
  assert.ok(smeCompany && smeCompany.includes('w:firstLine="5040"'), '左对齐大缩进落款必须保留其视觉右移缩进');
  assert.ok(smeCompany.includes('<w:keepNext />') && smeCompany.includes('<w:keepLines />'));
  assert.ok(smeDate && !smeDate.includes('<w:keepNext />') && smeDate.includes('<w:keepLines />'));

  // 短注释块（4 段）绑定同页
  const noteHead = findP('注：');
  const note1 = findP('1. 标的名称按采购文件填写。');
  const note2 = findP('2. 从业人员填报上一年度数据。');
  const note3 = findP('3. 虚假声明承担法律责任。');
  assert.ok(noteHead && noteHead.includes('<w:keepNext />') && noteHead.includes('<w:keepLines />'));
  assert.ok(note1 && note1.includes('<w:keepNext />') && note1.includes('<w:keepLines />'));
  assert.ok(note2 && note2.includes('<w:keepNext />') && note2.includes('<w:keepLines />'));
  assert.ok(note3 && !note3.includes('<w:keepNext />') && note3.includes('<w:keepLines />'), '短注释末条不加 keepNext');

  // 超长说明块（8 段 > 6 且 > 400 字）不绑定 keepNext
  const longHead = findP('说明：');
  assert.ok(longHead && !longHead.includes('<w:keepNext />'), '超长说明块不得强行绑定同页');

  // 顶层右对齐段落存在 leftChars=100（1 字符）时优先按 chars 判断不误删，表格内右对齐数字格缩进完全保留
  const unitLine = findP('单位：万元');
  assert.ok(unitLine && unitLine.includes('w:left="1440"') && unitLine.includes('w:leftChars="100"'), '顶层段落有 leftChars=100 生效时不得按旧 twips 误删缩进');
  const amtCell = findP('68.94');
  const qtyCell = findP('100');
  assert.ok(amtCell && amtCell.includes('w:left="1440"') && amtCell.includes('w:leftChars="100"'), '表格单元格右对齐数字的 left/leftChars 必须原样保留');
  assert.ok(qtyCell && qtyCell.includes('w:left="1800"'), '表格单元格右对齐数字的纯 twips 缩进也不得被顶层清理逻辑误改');

  // 3. 抽章标题精确匹配严格高于去空格匹配：前文有同级标题“AB 12”、后文有“AB12”时，按“AB12”必须抽出后一章正文
  samples.buildDocx(planDir, 'exact-vs-compact-title.docx', [
    para('AB 12', '<w:pStyle w:val="1"/>'),
    para('错章正文内容'),
    para('AB12', '<w:pStyle w:val="1"/>'),
    para('目标正文内容'),
    sectPr(),
  ].join(''));
  await service.runJob({
    action: 'extract-chapters',
    request: {
      sources: ['technical-plan/exact-vs-compact-title.docx'],
      output: 'technical-plan/exact-vs-compact-out.docx',
      chapters: [{ id: 't_ab12', title: 'AB12', sourceTitle: 'AB12', auto_fill: true }],
    },
    timeoutMs: 60000,
  });
  const exactOutXml = documentXml('technical-plan/exact-vs-compact-out.docx');
  assert.match(exactOutXml, /目标正文内容/, '精确标题 AB12 必须优先于前文带空格的 AB 12 被抽出');
  assert.doesNotMatch(exactOutXml, /错章正文内容/, '不得因去空格同分误抽前文 AB 12 章节');
});

test('受限 HTML 顶层段落 <br> 自动拆分为独立段落且开启软回车不拉伸（表格单元格与列表项内保留 <br>）', async () => {
  const html = [
    '<section data-yb-export-template="true" data-yb-export-page-template="true">',
    '  <h1 data-yb-outline-number="3">开标一览表</h1>',
    '  <p>YIBIAOLAYOUT:yb_layout_0</p>',
    '  <p id="s_3_p001">项目名称：天津港消防物联网运维项目<br>项目编号：ZXGP-2024-F-107<br><strong>包号：/<br>单位：元</strong></p>',
    '  <ul id="s_3_ul001"><li>第一项承诺<br>续行说明</li></ul>',
    '  <table id="s_3_tbl001" data-yb-preset="headerRow">',
    '    <caption>开标一览表</caption>',
    '    <thead><tr><th scope="col">序号</th><th scope="col">备注</th></tr></thead>',
    '    <tbody><tr><td>1</td><td>服务期：365日历天<br>质保按合同执行</td></tr></tbody>',
    '  </table>',
    '</section>',
  ].join('\n');

  const format = {
    ...defaultExportFormat,
    body_text: {
      ...defaultExportFormat.body_text,
      alignment: '两端对齐',
      first_line_indent_chars: 2,
    },
  };

  const exported = await service.createRestrictedHtmlDocx(html, format, { wholeDocument: true });
  const zip = new AdmZip(Buffer.from(exported.bytes));
  const settingsXml = zip.readAsText('word/settings.xml');
  assert.match(settingsXml, /<w:doNotExpandShiftReturn\s*\/>/, 'settings.xml 须开启 doNotExpandShiftReturn 防止两端对齐拉宽软回车短行');

  const docXml = zip.readAsText('word/document.xml');
  const topLevelParagraphs = [];
  // 截取表格之前的所有顶层段落
  const beforeTableXml = docXml.split('<w:tbl>')[0];
  for (const match of beforeTableXml.matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g)) {
    topLevelParagraphs.push(match[0]);
  }
  const pText = (pXml) => [...pXml.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map(m => m[1]).join('');
  const findTopP = (expected) => topLevelParagraphs.find(p => pText(p) === expected);

  const line1 = findTopP('项目名称：天津港消防物联网运维项目');
  const line2 = findTopP('项目编号：ZXGP-2024-F-107');
  const line3 = findTopP('包号：/');
  const line4 = findTopP('单位：元');
  assert.ok(line1 && line2 && line3 && line4, '顶层段落中的 <br> 必须拆分为 4 个独立 Word 段落');
  assert.match(line1, /yb_layout_0/, '自检布局书签仍应绑定在拆分后的首段上');
  for (const [idx, pXml] of [line1, line2, line3, line4].entries()) {
    assert.doesNotMatch(pXml, /<w:br\b/, `拆分后第 ${idx + 1} 段不应残留软回车 <w:br/>`);
    assert.match(pXml, /w:firstLine="480"/, `拆分后第 ${idx + 1} 段均应具备一致的首行缩进`);
    assert.match(pXml, /w:jc w:val="both"/, `拆分后第 ${idx + 1} 段应正常应用正文两端对齐`);
  }
  assert.match(line3, /<w:b\s*\/>/, '跨 <br> 的 <strong> 行内加粗在拆分后的前半段应完整保留');
  assert.match(line4, /<w:b\s*\/>/, '跨 <br> 的 <strong> 行内加粗在拆分后的后半段应完整保留');

  const listP = topLevelParagraphs.find(p => pText(p).includes('第一项承诺'));
  assert.ok(listP && /<w:br\b/.test(listP), '列表项 <li> 内的 <br> 应继续保留为段内软换行');

  const afterTableXml = docXml.slice(docXml.indexOf('<w:tbl>'));
  assert.match(afterTableXml, /服务期：365日历天[\s\S]*?<w:br\s*\/>[\s\S]*?质保按合同执行/, '表格单元格内的 <br> 应继续保留为软换行');
});

test('受限 HTML 满宽表格与章节页框表格均写入完整网格列宽与跨列/跨行单元格宽度（兼容 macOS WPS）', async () => {
  const html = [
    '<section data-yb-export-template="true" data-yb-export-page-template="true">',
    '  <h1 data-yb-outline-number="4">开标分项一览表</h1>',
    '  <p id="s_4_p001">单位：元</p>',
    '  <table id="s_4_tbl001" data-yb-preset="headerRow">',
    '    <caption>开标分项一览表</caption>',
    '    <thead>',
    '      <tr><th scope="col">项号</th><th scope="col">服务名称</th><th scope="col">总价</th><th scope="col">数量</th><th scope="col">备注</th></tr>',
    '    </thead>',
    '    <tbody>',
    '      <tr><td>1</td><td>消防物联网远程监控系统运维服务</td><td>1563860.00</td><td>1 项</td><td>总价与开标一览表一致</td></tr>',
    '      <tr><td colspan="5"><strong>其中</strong></td></tr>',
    '      <tr><td colspan="2">分项名称</td><td>价格</td><td>数量</td><td>备注</td></tr>',
    '      <tr><td rowspan="2" colspan="2">一、监控中心与 IDC 机房场地</td><td>132000.00</td><td>1 项</td><td>监控中心场地</td></tr>',
    '      <tr><td>78000.00</td><td>1 项</td><td>IDC 机房机柜租赁</td></tr>',
    '    </tbody>',
    '  </table>',
    '</section>',
  ].join('\n');

  const verifyTableGridAndCells = (docXml, modeLabel) => {
    const sectMatch = docXml.match(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/);
    assert.ok(sectMatch, `${modeLabel}：应包含分节属性 sectPr`);
    const pgSzMatch = sectMatch[0].match(/<w:pgSz\b[^>]*\bw:w="(\d+)"/);
    const pgMarLeftMatch = sectMatch[0].match(/<w:pgMar\b[^>]*\bw:left="(\d+)"/);
    const pgMarRightMatch = sectMatch[0].match(/<w:pgMar\b[^>]*\bw:right="(\d+)"/);
    assert.ok(pgSzMatch && pgMarLeftMatch && pgMarRightMatch, `${modeLabel}：应包含纸张宽度与左右页边距`);
    const expectedContentWidth = Number(pgSzMatch[1]) - Number(pgMarLeftMatch[1]) - Number(pgMarRightMatch[1]);

    const tables = [...docXml.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>/g)].map((m) => m[0]);
    assert.equal(tables.length, 1, `${modeLabel}：应生成 1 张顶层表格`);
    const tblXml = tables[0];

    const tblPrMatch = tblXml.match(/<w:tblPr>[\s\S]*?<\/w:tblPr>/);
    assert.ok(tblPrMatch, `${modeLabel}：应包含 tblPr`);
    assert.match(tblPrMatch[0], /<w:tblW\b(?=[^>]*\bw:type="pct")(?=[^>]*\bw:w="5000")[^>]*\/>/, `${modeLabel}：tblW 必须保持 pct 5000`);
    assert.match(tblPrMatch[0], /<w:tblLayout\b[^>]*\bw:type="fixed"/, `${modeLabel}：满宽表格必须保持 fixed 固定布局`);

    const gridMatch = tblXml.match(/<w:tblGrid>[\s\S]*?<\/w:tblGrid>/);
    assert.ok(gridMatch, `${modeLabel}：应包含 tblGrid`);
    const gridColTags = [...gridMatch[0].matchAll(/<w:gridCol\b[^>]*\/>/g)].map((m) => m[0]);
    assert.equal(gridColTags.length, 5, `${modeLabel}：tblGrid 应包含 5 列`);
    const gridWidths = gridColTags.map((tag, colIdx) => {
      const widthMatch = tag.match(/\bw:w="(\d+)"/);
      assert.ok(widthMatch && Number(widthMatch[1]) > 0, `${modeLabel}：第 ${colIdx + 1} 列 gridCol 必须包含正整数 w:w`);
      return Number(widthMatch[1]);
    });
    const gridSum = gridWidths.reduce((sum, w) => sum + w, 0);
    assert.equal(gridSum, expectedContentWidth, `${modeLabel}：gridCol 宽度总和应严格等于分节正文栏宽`);

    const rows = [...tblXml.matchAll(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/g)].map((m) => m[0]);
    assert.ok(rows.length >= 6, `${modeLabel}：表格行数应完整`);
    let sawFullSpan5 = false;
    let sawPartialSpan2 = false;
    let sawVMergeContinueSpan2 = false;

    rows.forEach((rowXml, rowIdx) => {
      const cells = [...rowXml.matchAll(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/g)].map((m) => m[0]);
      let colCursor = 0;
      let rowWidthSum = 0;
      cells.forEach((cellXml, cellIdx) => {
        const tcPrMatch = cellXml.match(/<w:tcPr>([\s\S]*?)<\/w:tcPr>/);
        assert.ok(tcPrMatch, `${modeLabel}：第 ${rowIdx + 1} 行第 ${cellIdx + 1} 格必须包含 tcPr`);
        const tcPrInner = tcPrMatch[1];
        const tcWMatch = tcPrInner.match(/<w:tcW\b(?=[^>]*\bw:type="dxa")(?=[^>]*\bw:w="(\d+)")[^>]*\/>/);
        assert.ok(tcWMatch, `${modeLabel}：第 ${rowIdx + 1} 行第 ${cellIdx + 1} 格必须包含 dxa 类型的 tcW`);
        const actualWidth = Number(tcWMatch[1]);
        const spanMatch = tcPrInner.match(/<w:gridSpan\b[^>]*\bw:val="(\d+)"/);
        const span = spanMatch ? Number(spanMatch[1]) : 1;
        const expectedCellWidth = gridWidths.slice(colCursor, colCursor + span).reduce((sum, w) => sum + w, 0);
        assert.equal(
          actualWidth,
          expectedCellWidth,
          `${modeLabel}：第 ${rowIdx + 1} 行第 ${cellIdx + 1} 格（跨 ${span} 列）tcW=${actualWidth} 应等于所跨 gridCol 之和 ${expectedCellWidth}`,
        );
        // 校验 CT_TcPr 子元素顺序：tcW 必须位于 gridSpan / vMerge / tcBorders / shd / tcMar 之前
        const tcWPos = tcPrInner.indexOf('<w:tcW');
        for (const afterTag of ['<w:gridSpan', '<w:vMerge', '<w:tcBorders', '<w:shd', '<w:tcMar', '<w:vAlign']) {
          const afterPos = tcPrInner.indexOf(afterTag);
          if (afterPos >= 0) {
            assert.ok(tcWPos < afterPos, `${modeLabel}：tcPr 中 <w:tcW> 必须排在 ${afterTag} 之前`);
          }
        }
        if (span === 5) sawFullSpan5 = true;
        if (span === 2) sawPartialSpan2 = true;
        if (span === 2 && /<w:vMerge\b[^>]*\bw:val="continue"|<w:vMerge\s*\/>/.test(tcPrInner)) {
          sawVMergeContinueSpan2 = true;
        }
        colCursor += span;
        rowWidthSum += actualWidth;
      });
      assert.equal(colCursor, 5, `${modeLabel}：第 ${rowIdx + 1} 行所有单元格跨列之和应覆盖全部 5 列`);
      assert.equal(rowWidthSum, expectedContentWidth, `${modeLabel}：第 ${rowIdx + 1} 行所有单元格 tcW 之和应等于正文栏宽`);
    });

    assert.ok(sawFullSpan5, `${modeLabel}：应覆盖 colspan=5 整行合并单元格`);
    assert.ok(sawPartialSpan2, `${modeLabel}：应覆盖 colspan=2 局部合并单元格`);
    assert.ok(sawVMergeContinueSpan2, `${modeLabel}：应覆盖 rowspan+colspan 的 vMerge 续格且零宽残留已被覆盖为真实跨列宽度`);
  };

  // 1. 关闭章节页框（普通满宽受限 HTML 表格）
  const plainExported = await service.createRestrictedHtmlDocx(
    html,
    {
      ...defaultExportFormat,
      heading_border: { ...(defaultExportFormat.heading_border || {}), enabled: false },
    },
    { wholeDocument: true },
  );
  verifyTableGridAndCells(new AdmZip(Buffer.from(plainExported.bytes)).readAsText('word/document.xml'), '关闭章节页框');

  // 2. 开启章节页框（正文段与业务表融合为同一张平面网格表）
  const framedExported = await service.createRestrictedHtmlDocx(
    html,
    {
      ...defaultExportFormat,
      heading_border: { ...(defaultExportFormat.heading_border || {}), enabled: true, border_color: '#cfd8ee' },
    },
    { wholeDocument: true },
  );
  verifyTableGridAndCells(new AdmZip(Buffer.from(framedExported.bytes)).readAsText('word/document.xml'), '开启章节页框');
});
