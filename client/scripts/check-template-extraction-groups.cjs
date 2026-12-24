// 投标模版分组提取的程序步骤：分类按字段写的展开、按章节分组、模版正文和候选切分、各组分类合并、统稿字段清单与按统稿清单修改分类。
// 用法（client 目录）：node --test scripts/check-template-extraction-groups.cjs
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { expandClassification } = require('../electron/services/pi/piOpenXmlTool.cjs');
const {
  splitTemplateGroups,
  splitTemplateText,
  sliceTemplateText,
  sliceCandidates,
  mergeGroupClassifications,
  buildFieldList,
  compactTemplateTextForNaming,
  splitClassificationByChapter,
  buildChapterScanSignature,
  remapChapterClassification,
  combineChapterClassifications,
  applyNamingPlan,
  chaptersFromItems,
  hasAllSources,
} = require('../electron/services/templateExtractionTask.cjs');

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

test('分类按字段写：展开为逐候选结构，同名同属性的多项合并，属性不同时报错', () => {
  const expanded = expandClassification({
    fields: [
      { name: '投标人名称', subject: '投标人', fill_by: 'ai', candidate_ids: ['c1', 'p1'] },
      { name: '投标人名称', subject: '投标人', fill_by: 'ai', candidate_ids: ['c2'] },
      { name: '法定代表人身份证', subject: '法定代表人', fill_by: 'ai', candidate_ids: ['c3'], parts: [{ name: '人像面' }, { name: '国徽面' }] },
    ],
    ignored_candidate_ids: ['c4'],
    positions: [{ id: 'p1', at: 'b1', op: 'span', text: '␣项目' }],
  });
  assert.deepEqual(expanded.fields.map((item) => [item.candidate_id, item.name]), [
    ['c1', '投标人名称'], ['p1', '投标人名称'], ['c2', '投标人名称'], ['c3', '法定代表人身份证'],
  ]);
  assert.deepEqual(expanded.fields[3].parts, [{ name: '人像面' }, { name: '国徽面' }]);
  assert.deepEqual(expanded.ignored_candidate_ids, ['c4']);
  assert.equal(expanded.positions[0].text, '␣项目');
  assert.throws(() => expandClassification({
    fields: [
      { name: '项目名称', subject: '本项目', fill_by: 'ai', candidate_ids: ['c1'] },
      { name: '项目名称', subject: '本项目', fill_by: 'manual', candidate_ids: ['c2'] },
    ],
    ignored_candidate_ids: [],
  }), /字段名重复且主体、填写方式、说明或附件拆分不同：项目名称/);
});

test('分组：工作量少时只分一组；按目录顺序装相邻章节并折算同表重复行，一章不拆，组数不超过并发上限和章节数', () => {
  assert.equal(splitTemplateGroups(ITEMS, candidatesFor({ a: 3, b: 3, c: 3, d: 3 }), 10).length, 1);
  const groups = splitTemplateGroups(ITEMS, candidatesFor({ a: 40, b: 30, c: 5, d: 30 }), 10);
  // 负载 45/35/10/35（每章基础权重 5），按 4 组均分约 31.25；c 加入 b 组会超出更多，放到下一组与 d 同组。
  assert.deepEqual(groups.map((group) => group.map((item) => item.id)), [['a'], ['b'], ['c', 'd']]);
  assert.equal(splitTemplateGroups(ITEMS, candidatesFor({ a: 40, b: 30, c: 5, d: 30 }), 2).length, 2);
  assert.deepEqual(splitTemplateGroups(ITEMS, candidatesFor({ a: 400 }), 10).map((group) => group.map((item) => item.id)), [['a'], ['b', 'c', 'd']], '一章不拆');
  assert.equal(splitTemplateGroups(ITEMS, candidatesFor({ a: 100, b: 100, c: 100, d: 100 }), 10).length, 4, '组数不超过章节数');
  assert.equal(splitTemplateGroups(ITEMS, candidatesFor({ a: 400 }), 0).length, 1, '并发上限无效时只分一组');
  assert.deepEqual(splitTemplateGroups(ITEMS, candidatesFor({ a: 40, b: 30, c: 5, d: 30 }), 10).flat().map((item) => item.id), ['a', 'b', 'c', 'd']);

  // 多章散文表单 + 单张 10 行×8 列大表（80 个重复行候选）：大表重复行折算后不挤占槽位，前 3 章散文表单被拆开不扎堆。
  const mixedItems = [
    { id: 'p1', title: '封面' },
    { id: 'p2', title: '检索表' },
    { id: 'p3', title: '投标书' },
    { id: 't1', title: '开标一览表' },
  ];
  const tableCandidates = Array.from({ length: 10 }, (_, row) => Array.from({ length: 8 }, (__, col) => ({
    candidate_id: `c_t_${row}_${col}`,
    kind: 'empty-table-cell',
    chapter_id: 't1',
    table_id: 'b20',
    row_number: row + 2,
    column_number: col + 1,
  }))).flat();
  const mixedGroups = splitTemplateGroups(
    mixedItems,
    [...candidatesFor({ p1: 15, p2: 0, p3: 25 }), ...tableCandidates],
    3,
  );
  assert.deepEqual(
    mixedGroups.map((group) => group.map((item) => item.id)),
    [['p1', 'p2'], ['p3'], ['t1']],
    '大表 80 格重复行去重折算后，封面与投标书自动拆到不同分组',
  );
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

test('合并：补充位置 id 加组前缀并同步引用；同名同属性合并，属性不同改名并列为冲突；统稿字段清单', () => {
  const { classification, conflicts } = mergeGroupClassifications([
    {
      index: 1,
      classification: {
        fields: [
          { name: '投标人名称', subject: '投标人', fill_by: 'ai', candidate_ids: ['c_a0', 'p1'] },
          { name: '投标日期', subject: '投标文件', fill_by: 'ai', candidate_ids: ['p2'] },
        ],
        ignored_candidate_ids: ['c_a1'],
        positions: [{ id: 'p1', at: 'b1', op: 'span', text: '␣项目' }, { id: 'p2', at: 'b1', op: 'insert', before: '日期：' }],
        removals: [{ at: 'b0', text: '格式1' }],
        headings: [{ chapter_id: 'a', at: 'b0' }],
        boundary_issues: [{ chapter_id: 'a', problem: '混入了其他表单' }],
      },
    },
    {
      index: 2,
      classification: {
        fields: [
          { name: '投标人名称', subject: '投标人', fill_by: 'ai', candidate_ids: ['c_b0'] },
          { name: '投标日期', subject: '授权书', fill_by: 'ai', candidate_ids: ['p1'] },
        ],
        ignored_candidate_ids: ['p9'],
        positions: [{ id: 'p1', at: 'b5', op: 'span', text: '_年_月_日' }, { id: 'p9', at: 'b5', op: 'insert', after: '被' }],
        repeats: [{ entries: [{ from: 'b5' }, { from: 'b6' }] }],
      },
    },
  ], { candidates: candidatesFor({ a: 2, b: 1 }) });
  assert.deepEqual(classification.positions.map((item) => item.id), ['g1-p1', 'g1-p2', 'g2-p1', 'g2-p9']);
  assert.deepEqual(classification.ignored_candidate_ids, ['c_a1', 'g2-p9']);
  assert.deepEqual(classification.fields.map((item) => [item.name, item.candidate_ids]), [
    ['投标人名称', ['c_a0', 'g1-p1', 'c_b0']],
    ['投标日期', ['g1-p2']],
    ['投标日期〔第2组〕', ['g2-p1']],
  ]);
  assert.deepEqual(conflicts, [{ name: '投标日期', renamed: ['投标日期〔第2组〕'] }]);
  assert.equal(classification.removals.length, 1);
  assert.equal(classification.headings.length, 1);
  assert.equal(classification.repeats.length, 1);
  assert.ok(!('boundary_issues' in classification), '边界问题不进入合并后的分类');
  // 合并结果能按字段展开交给助手，冲突已改名不会报重复。
  assert.equal(expandClassification(classification).fields.length, 5);

  const textParts = splitTemplateText('说明\n【章节 a：投标书】默认标题段：无\nb1  日期：\n【章节 b：授权书】默认标题段：无\nb5  年月日\n');
  const list = buildFieldList(classification, { candidates: candidatesFor({ a: 2, b: 1 }) }, textParts, ITEMS);
  assert.deepEqual(list[0], {
    name: '投标人名称', subject: '投标人', fill_by: 'ai', kind: '文字', chapters: ['投标书', '授权书'], count: 3,
    contexts: ['a 第 0 处【▢】', 'b 第 0 处【▢】'],
  });
  assert.deepEqual(list[1].contexts, ['补充位置 b1：日期：']);
  assert.deepEqual(list[2].chapters, ['授权书']);
});

test('合并：跨组同名且主体、填写方式、说明都相同但类型不同的字段不合并，改名列为冲突交给统稿', () => {
  const candidates = [
    { candidate_id: 'c_a0', kind: 'text-placeholder', chapter_id: 'a' },
    { candidate_id: 'c_b0', kind: 'attachment-slot', chapter_id: 'b' },
    { candidate_id: 'c_c0', kind: 'checkbox-group', chapter_id: 'c' },
  ];
  const field = (ids) => ({ name: '营业执照', subject: '投标人', fill_by: 'ai', candidate_ids: ids });
  const { classification, conflicts } = mergeGroupClassifications([
    { index: 1, classification: { fields: [field(['c_a0'])], ignored_candidate_ids: [] } },
    { index: 2, classification: { fields: [field(['c_b0'])], ignored_candidate_ids: [] } },
    { index: 3, classification: { fields: [field(['p1'])], ignored_candidate_ids: [], positions: [{ id: 'p1', at: 'b9', op: 'attachment' }] } },
    { index: 4, classification: { fields: [field(['c_c0'])], ignored_candidate_ids: [] } },
  ], { candidates });
  // 与先出现的文字字段类型不同的改名列为冲突（补充的附件位置按 op 认定为附件），是否同一信息由统稿决定；
  // 第 2、3 组的附件写法类型和属性都相同，并成同一个改名字段。
  assert.deepEqual(classification.fields.map((item) => [item.name, item.candidate_ids]), [
    ['营业执照', ['c_a0']],
    ['营业执照〔第2组〕', ['c_b0', 'g3-p1']],
    ['营业执照〔第4组〕', ['c_c0']],
  ]);
  assert.deepEqual(conflicts, [{ name: '营业执照', renamed: ['营业执照〔第2组〕', '营业执照〔第4组〕'] }]);
  const list = buildFieldList(classification, { candidates }, splitTemplateText(''), ITEMS);
  assert.deepEqual(list.map((item) => item.kind), ['文字', '附件', '勾选']);
  // 统稿可以改名，不能把不同类型合成，也不能改成同名。
  const fieldList = list.map((item) => ({ name: item.name, kind: item.kind }));
  assert.deepEqual(applyNamingPlan(classification, { changes: [
    { from: ['营业执照〔第2组〕'], name: '营业执照扫描件' },
    { from: ['营业执照〔第4组〕'], name: '投标人是否提供营业执照勾选' },
  ] }, fieldList).errors, []);
  assert.match(applyNamingPlan(classification, { changes: [
    { from: ['营业执照', '营业执照〔第2组〕', '营业执照〔第4组〕'], name: '营业执照' },
  ] }, fieldList).errors.join('；'), /类型不同，不能合成/);
  assert.match(applyNamingPlan(classification, { changes: [
    { from: ['营业执照〔第2组〕'], name: '营业执照' },
    { from: ['营业执照〔第4组〕'], name: '投标人是否提供营业执照勾选' },
  ] }, fieldList).errors.join('；'), /都叫“营业执照”，但类型或附件拆分不同/);
});

test('合并：组内按章各写的同名同属性多项并成一个改名字段，统稿合回原名或只改回原名都能执行', () => {
  const candidates = ['c1', 'c4a', 'c4b', 'c5'].map((id) => ({ candidate_id: id, kind: 'text-placeholder', chapter_id: 'a' }));
  const own = (ids) => ({ name: '招标项目名称', subject: '本招标项目', fill_by: 'ai', candidate_ids: ids });
  const { classification, conflicts } = mergeGroupClassifications([
    { index: 1, classification: { fields: [{ name: '招标项目名称', subject: '本项目', fill_by: 'ai', candidate_ids: ['c1'] }] } },
    { index: 4, classification: { fields: [own(['c4a']), own(['c4b'])] } },
    { index: 5, classification: { fields: [own(['c5'])] } },
  ], { candidates });
  assert.deepEqual(classification.fields.map((item) => [item.name, item.candidate_ids]), [
    ['招标项目名称', ['c1']],
    ['招标项目名称〔第4组〕', ['c4a', 'c4b', 'c5']],
  ]);
  assert.deepEqual(conflicts, [{ name: '招标项目名称', renamed: ['招标项目名称〔第4组〕'] }]);
  const fieldList = buildFieldList(classification, { candidates }, splitTemplateText(''), ITEMS);
  const merged = applyNamingPlan(classification, { changes: [
    { from: ['招标项目名称', '招标项目名称〔第4组〕'], name: '招标项目名称', subject: '本招标项目' },
  ] }, fieldList);
  assert.deepEqual(merged.errors, []);
  assert.deepEqual(merged.classification.fields.map((item) => [item.name, item.subject, item.candidate_ids]), [
    ['招标项目名称', '本招标项目', ['c1', 'c4a', 'c4b', 'c5']],
  ]);
  // 只把改名字段改回原名：程序合成同名字段，主体取统稿写明的值，没写时沿用先出现的字段。
  const renamedBack = applyNamingPlan(classification, { changes: [{ from: ['招标项目名称〔第4组〕'], name: '招标项目名称', subject: '招标项目' }] }, fieldList);
  assert.deepEqual(renamedBack.errors, []);
  assert.deepEqual(renamedBack.classification.fields.map((item) => [item.name, item.subject, item.candidate_ids]), [
    ['招标项目名称', '招标项目', ['c1', 'c4a', 'c4b', 'c5']],
  ]);
  assert.equal(applyNamingPlan(classification, { changes: [{ from: ['招标项目名称〔第4组〕'], name: '招标项目名称' }] }, fieldList)
    .classification.fields[0].subject, '本项目');
  assert.match(applyNamingPlan(classification, { changes: [] }, fieldList).errors.join(), /仍带组号，必须处理：招标项目名称〔第4组〕/);
});

test('统稿清单：合成、改名、省略时沿用原写法，以及各类不能执行的情况', () => {
  const classification = {
    fields: [
      { name: '投标人名称', subject: '投标人', fill_by: 'ai', instruction: '填写全称', candidate_ids: ['c1'] },
      { name: '供应商名称', subject: '供应商', fill_by: 'ai', candidate_ids: ['c2'] },
      { name: '投标人名称〔第2组〕', subject: '承诺人', fill_by: 'ai', candidate_ids: ['c3'] },
      { name: '投标代表人姓名', subject: '投标代表人', fill_by: 'ai', candidate_ids: ['c4'] },
      { name: '投标人代表签字', subject: '投标人代表', fill_by: 'manual', candidate_ids: ['c5'] },
      { name: '营业执照', subject: '投标人', fill_by: 'ai', candidate_ids: ['c6'] },
      { name: '身份证', subject: '投标人代表', fill_by: 'ai', candidate_ids: ['c7'], parts: [{ name: '人像面' }, { name: '国徽面' }] },
    ],
    ignored_candidate_ids: ['c9'],
    positions: [{ id: 'g1-p1', at: 'b1', op: 'span', text: '␣' }],
  };
  const fieldList = classification.fields.map((item) => ({ name: item.name, kind: ['营业执照', '身份证'].includes(item.name) ? '附件' : '文字' }));
  const { classification: next, errors } = applyNamingPlan(classification, {
    changes: [
      { from: ['投标人名称', '供应商名称', '投标人名称〔第2组〕'], name: '投标人名称', subject: '投标人' },
      { from: ['投标代表人姓名'], name: '投标人代表姓名', subject: '投标人代表', instruction: '' },
    ],
  }, fieldList);
  assert.deepEqual(errors, []);
  assert.deepEqual(next.fields.map((item) => [item.name, item.subject, item.fill_by, item.instruction, item.candidate_ids]), [
    ['投标人名称', '投标人', 'ai', '填写全称', ['c1', 'c2', 'c3']],
    ['投标人代表姓名', '投标人代表', 'ai', undefined, ['c4']],
    ['投标人代表签字', '投标人代表', 'manual', undefined, ['c5']],
    ['营业执照', '投标人', 'ai', undefined, ['c6']],
    ['身份证', '投标人代表', 'ai', undefined, ['c7']],
  ]);
  assert.deepEqual(next.positions, classification.positions, '补充位置、忽略等其他内容不变');
  assert.equal(classification.fields.length, 7, '不改动传入的分类');

  const failures = (changes) => applyNamingPlan(classification, { changes }, fieldList).errors.join('\n');
  assert.match(applyNamingPlan(classification, {}, fieldList).errors[0], /changes/);
  assert.match(failures([{ from: ['投标人名称〔第2组〕'], name: '承诺人名称' }]), /^$/);
  assert.match(failures([]), /仍带组号，必须处理：投标人名称〔第2组〕/);
  assert.match(failures([{ from: ['不存在'], name: 'x' }]), /清单中没有字段“不存在”/);
  assert.match(failures([{ from: ['供应商名称'], name: 'a' }, { from: ['供应商名称'], name: 'b' }]), /在多项中出现/);
  // 改成已有字段的名称即合成到该字段；填写方式不同时须写在同一项并写明 fill_by。
  const renamedInto = applyNamingPlan(classification, { changes: [
    { from: ['供应商名称'], name: '投标人名称' },
    { from: ['投标人名称〔第2组〕'], name: '承诺人名称' },
  ] }, fieldList);
  assert.deepEqual(renamedInto.errors, []);
  assert.deepEqual(renamedInto.classification.fields[0], { name: '投标人名称', subject: '投标人', fill_by: 'ai', instruction: '填写全称', candidate_ids: ['c1', 'c2'] });
  assert.match(failures([{ from: ['投标代表人姓名'], name: '投标人代表签字' }, { from: ['投标人名称〔第2组〕'], name: '承诺人名称' }]), /都叫“投标人代表签字”，但填写方式不同/);
  assert.match(failures([{ from: ['供应商名称'], name: '营业执照' }, { from: ['投标人名称〔第2组〕'], name: '承诺人名称' }]), /都叫“营业执照”，但类型或附件拆分不同/);
  assert.match(failures([{ from: ['投标代表人姓名', '投标人代表签字'], name: '投标人代表' }]), /填写方式不同，请写明 fill_by/);
  assert.match(failures([{ from: ['投标代表人姓名'], name: '投标人代表姓名', fill_by: 'auto' }]), /fill_by 只能是/);
  assert.match(failures([{ from: ['供应商名称', '营业执照'], name: '供应商材料' }]), /类型不同，不能合成/);
  assert.match(failures([{ from: ['营业执照', '身份证'], name: '证件' }]), /附件拆分不同，不能合成/);
});

test('附件拆分子项（parts）：跨组同名拆分子项主体冲突自动改名进统稿、统稿按子项统一主体后展开无冲突，且拒绝同处拆分子项重名', () => {
  const candidates = [
    { candidate_id: 'c_a0', kind: 'attachment-note', chapter_id: 'a', context: '附：法定代表人身份证（正、反面）扫描件【▢】' },
    { candidate_id: 'c_b0', kind: 'attachment-note', chapter_id: 'b', context: '附：法定代表人及委托代理人身份证（正、反面）扫描件【▢】' },
  ];
  const { classification, conflicts } = mergeGroupClassifications([
    {
      index: 1,
      classification: {
        fields: [{
          name: '法定代表人身份证（正、反面）扫描件',
          subject: '供应商法定代表人',
          fill_by: 'ai',
          candidate_ids: ['c_a0'],
          parts: [
            { name: '法定代表人身份证国徽面' },
            { name: '法定代表人身份证人像面' },
          ],
        }],
      },
    },
    {
      index: 2,
      classification: {
        fields: [{
          name: '法定代表人及委托代理人身份证扫描件',
          subject: '法定代表人及委托代理人',
          fill_by: 'ai',
          candidate_ids: ['c_b0'],
          parts: [
            { name: '法定代表人身份证人像面' },
            { name: '法定代表人身份证国徽面' },
            { name: '委托代理人身份证人像面' },
            { name: '委托代理人身份证国徽面' },
          ],
        }],
      },
    },
  ], { candidates });

  assert.deepEqual(conflicts, [
    { name: '法定代表人身份证人像面', renamed: ['法定代表人身份证人像面〔第2组〕'] },
    { name: '法定代表人身份证国徽面', renamed: ['法定代表人身份证国徽面〔第2组〕'] },
  ]);

  const fieldList = buildFieldList(classification, { candidates }, splitTemplateText(''), ITEMS);
  assert.deepEqual(fieldList.map((item) => [item.name, item.subject]), [
    ['法定代表人身份证国徽面', '供应商法定代表人'],
    ['法定代表人身份证人像面', '供应商法定代表人'],
    ['法定代表人身份证人像面〔第2组〕', '法定代表人及委托代理人'],
    ['法定代表人身份证国徽面〔第2组〕', '法定代表人及委托代理人'],
    ['委托代理人身份证人像面', '法定代表人及委托代理人'],
    ['委托代理人身份证国徽面', '法定代表人及委托代理人'],
  ]);

  // 同一处附件的两个拆分子项不能被改成同一名称。
  assert.match(applyNamingPlan(classification, {
    changes: [
      { from: ['法定代表人身份证人像面〔第2组〕', '法定代表人身份证国徽面〔第2组〕'], name: '法定代表人身份证' },
    ],
  }, fieldList).errors.join('\n'), /拆分部分不能同名：法定代表人身份证/);

  // 统稿统一法定代表人子项主体与名称，并修正委托代理人子项主体。
  const unified = applyNamingPlan(classification, {
    changes: [
      { from: ['法定代表人身份证人像面', '法定代表人身份证人像面〔第2组〕'], name: '法定代表人身份证人像面', subject: '供应商法定代表人' },
      { from: ['法定代表人身份证国徽面', '法定代表人身份证国徽面〔第2组〕'], name: '法定代表人身份证国徽面', subject: '供应商法定代表人' },
      { from: ['委托代理人身份证人像面'], name: '委托代理人身份证人像面', subject: '供应商委托代理人' },
      { from: ['委托代理人身份证国徽面'], name: '委托代理人身份证国徽面', subject: '供应商委托代理人' },
    ],
  }, fieldList);
  assert.deepEqual(unified.errors, []);

  const expanded = expandClassification(unified.classification);
  assert.equal(expanded.fields.length, 2);
  assert.deepEqual(expanded.fields[0].parts, [
    { name: '法定代表人身份证国徽面' },
    { name: '法定代表人身份证人像面' },
  ]);
  assert.deepEqual(expanded.fields[1].parts, [
    { name: '法定代表人身份证人像面', subject: '供应商法定代表人' },
    { name: '法定代表人身份证国徽面', subject: '供应商法定代表人' },
    { name: '委托代理人身份证人像面', subject: '供应商委托代理人' },
    { name: '委托代理人身份证国徽面', subject: '供应商委托代理人' },
  ]);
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

  // 1. 连续 3 次不同报错不触发诊断；第 4 次成功后清零。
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
  assert.equal(calls1.length, 0, '3 次不同报错不应提前熔断');
  assert.deepEqual(await tool1.execute('id', { action: 'apply-template-fields' }), { ok: true });

  // 2. 相同报错连续 3 次立即触发诊断并带完整历史。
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
  assert.deepEqual(calls2[0].recentErrors, ['同一个错误', '同一个错误', '同一个错误']);
  assert.equal(guided.details.diagnosed, true);

  // 3. 每次报错都不同，累计 6 次触发诊断。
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
  assert.equal(calls3[0].sameErrorFailures, 1);
  assert.equal(calls3[0].recentErrors.length, 6);

  // 4. 程序执行现场包含逐次报错摘要；原会话记录在超长首轮提示下仍控制在 50KB 内且保留末尾报错。
  const ctxMd = buildProgramContextMarkdown({
    title: '投标模版提取',
    stage: '分组分类（第 6/16 组）',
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
  assert.match(ctxMd, /最近连续失败报错记录/);
  assert.match(ctxMd, /1\. 不同错误-1/);
  assert.match(ctxMd, /6\. 不同错误-6/);

  const hugePrompt = '中文长提示内容'.repeat(4000);
  const fakeBranch = [
    { type: 'message', id: '1', message: { role: 'user', content: [{ type: 'text', text: hugePrompt }] } },
    { type: 'message', id: '2', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'openxml', arguments: { action: 'apply-template-fields' } }] } },
    { type: 'message', id: '3', message: { role: 'toolResult', toolName: 'openxml', isError: true, content: [{ type: 'text', text: '最终关键报错：尚未分类 c_demo' }] } },
  ];
  const record = extractSessionRecord({ getBranch: () => fakeBranch }, null, { stage: 'test' });
  assert.ok(Buffer.byteLength(record, 'utf8') < 50 * 1024, '原会话记录应小于 50KB 单次读取上限');
  assert.match(record, /最终关键报错：尚未分类 c_demo/);
});

test('统稿正文裁剪与表格上下文：保留开篇引导段、多列表头与表前后说明，折叠连续同结构数据行与中间长静态条款，并在字段清单附带表名与列头', () => {
  const fullText = [
    '投标模版正文：说明',
    '【章节 a：投标书】默认标题段：b0 投标书',
    'b0  投标书',
    'b1  致：天津某采购中心',
    'b2  兹授权本单位参与本项目投标并承诺如下：',
    'b3  长篇静态条款一',
    'b4  长篇静态条款二',
    'b5  长篇静态条款三',
    'b6  长篇静态条款四',
    'b7  以下填写项目基本信息：',
    'b8  项目名称：〔c_a100aa：____〕',
    'b9  表一：主要项目业绩一览表',
    'b10.r1.c1.p1  序号',
    'b10.r1.c2.p1  用户单位名称',
    'b10.r1.c3.p1  合同金额',
    'b10.r2.c1.p1  （空）〔c_2100aaaa〕',
    'b10.r2.c2.p1  （空）〔c_2200aaaa〕',
    'b10.r2.c3.p1  （空）〔c_2300aaaa〕',
    'b10.r3.c1.p1  （空）〔c_3100aaaa〕',
    'b10.r3.c2.p1  （空）〔c_3200aaaa〕',
    'b10.r3.c3.p1  （空）〔c_3300aaaa〕',
    'b10.r4.c1.p1  （空）〔c_4100aaaa〕',
    'b10.r4.c2.p1  （空）〔c_4200aaaa〕',
    'b10.r4.c3.p1  （空）〔c_4300aaaa〕',
    'b10.r5.c1.p1  （空）〔c_5100aaaa〕',
    'b10.r5.c2.p1  （空）〔c_5200aaaa〕',
    'b10.r5.c3.p1  （空）〔c_5300aaaa〕',
    'b11  注：上表业绩须附合同复印件。',
    'b12  投标日期：____年__月__日',
    '【章节 b：纯说明章节】默认标题段：b20 说明',
    'b20  本章只有忽略候选〔c_b200bb〕',
  ].join('\n');
  const parts = splitTemplateText(fullText);
  const classification = {
    fields: [
      { name: '项目名称', subject: '本项目', fill_by: 'ai', candidate_ids: ['c_a100aa'] },
      { name: '业绩用户单位', subject: '投标人业绩', fill_by: 'ai', candidate_ids: ['c_2200aaaa', 'c_3200aaaa', 'c_4200aaaa', 'c_5200aaaa'] },
      { name: '投标日期', subject: '投标文件', fill_by: 'ai', candidate_ids: ['g1-p1'] },
    ],
    ignored_candidate_ids: ['c_b200bb', 'c_2100aaaa', 'c_2300aaaa', 'c_3100aaaa', 'c_3300aaaa', 'c_4100aaaa', 'c_4300aaaa', 'c_5100aaaa', 'c_5300aaaa'],
    positions: [{ id: 'g1-p1', at: 'b12', op: 'span', text: '_年_月_日' }],
  };
  const compact = compactTemplateTextForNaming(parts, classification);
  assert.ok(compact.includes('b1  致：天津某采购中心') && compact.includes('b2  兹授权本单位参与本项目投标并承诺如下：'), '保留开篇致函与主语声明段');
  assert.ok(!compact.includes('b4  长篇静态条款二') && !compact.includes('b5  长篇静态条款三'), '折叠中间远离字段的连续长静态条款');
  assert.ok(compact.includes('  …'), '跳过静态段落处标记省略');
  assert.ok(compact.includes('b9  表一：主要项目业绩一览表'), '保留表前标题段');
  assert.ok(
    compact.includes('b10.r1.c1.p1  序号')
    && compact.includes('b10.r1.c2.p1  用户单位名称')
    && compact.includes('b10.r1.c3.p1  合同金额'),
    '多列表头全部完整保留，不丢失前序表头列',
  );
  assert.ok(compact.includes('b10.r2.c2.p1') && compact.includes('b10.r3.c2.p1'), '保留前 2 行同结构数据行作为样本');
  assert.ok(!compact.includes('b10.r4.c2.p1') && !compact.includes('b10.r5.c2.p1'), '第 3 行起的连续同结构数据行被折叠');
  assert.ok(compact.includes('  …（同结构表格行已省略 2 行）'));
  assert.ok(compact.includes('b11  注：上表业绩须附合同复印件。'), '保留表后填表说明');
  assert.ok(!compact.includes('【章节 b：纯说明章节】'), '无选用字段的章节整章不进入统稿正文');

  const candidateData = {
    contexts: [{ context_id: 'ctx_perf', chapter_name: '投标书', table_title: '主要项目业绩一览表', group_title: '近三年业绩', column_header: '用户单位名称' }],
    candidates: [
      { candidate_id: 'c_a100aa', kind: 'underlined-space', chapter_id: 'a', context: '项目名称：【▢】' },
      { candidate_id: 'c_2200aaaa', kind: 'empty-table-cell', chapter_id: 'a', context_id: 'ctx_perf', context: '【▢第2列】' },
      { candidate_id: 'c_3200aaaa', kind: 'empty-table-cell', chapter_id: 'a', context_id: 'ctx_perf', context: '【▢第2列】' },
      { candidate_id: 'c_4200aaaa', kind: 'empty-table-cell', chapter_id: 'a', context_id: 'ctx_perf', context: '【▢第2列】' },
      { candidate_id: 'c_5200aaaa', kind: 'empty-table-cell', chapter_id: 'a', context_id: 'ctx_perf', context: '【▢第2列】' },
    ],
  };
  const fieldList = buildFieldList(classification, candidateData, parts, ITEMS);
  const perfField = fieldList.find((item) => item.name === '业绩用户单位');
  assert.deepEqual(perfField.contexts, ['[主要项目业绩一览表 / 近三年业绩 / 用户单位名称] 【▢第2列】']);
});

test('边界修正按章增量复用：拆分单章快照、识别相对指纹恒等章节并按块号偏移与新候选 ID 原地升级', () => {
  const oldText = splitTemplateText([
    '说明',
    '【章节 a：投标书】默认标题段：b0 投标书',
    'b0  投标书',
    'b1  投标人：〔c_1111aaaa：____〕',
    'b2  附件2（误抽入的下一章编号）',
    '【章节 c：承诺书】默认标题段：b10 承诺书',
    'b10  格式三',
    'b11  承诺书',
    'b12  承诺人：〔c_2222bbbb：____〕',
    'b13  签署日期：____年__月__日',
  ].join('\n'));
  const oldCandidates = {
    candidates: [
      { candidate_id: 'c_1111aaaa', kind: 'underlined-space', chapter_id: 'a', text: '____', context: '投标人：【▢】' },
      { candidate_id: 'c_2222bbbb', kind: 'underlined-space', chapter_id: 'c', text: '____', context: '承诺人：【▢】' },
    ],
  };
  const groupCls = {
    fields: [
      { name: '投标人名称', subject: '投标人', fill_by: 'ai', candidate_ids: ['c_1111aaaa', 'c_2222bbbb'] },
      { name: '签署日期', subject: '承诺书', fill_by: 'ai', candidate_ids: ['p1'] },
    ],
    ignored_candidate_ids: [],
    positions: [{ id: 'p1', at: 'b13', op: 'span', text: '_年_月_日' }],
    removals: [{ at: 'b10', text: '格式三', kind: 'heading-number' }],
    headings: [{ chapter_id: 'c', at: 'b11' }],
    repeats: [{ entries: [{ from: 'b12' }, { from: 'b13' }] }],
  };
  const byChapter = splitClassificationByChapter(groupCls, ['a', 'c'], oldCandidates, oldText);
  assert.deepEqual(byChapter.get('a').fields.map((f) => f.candidate_ids), [['c_1111aaaa']]);
  assert.deepEqual(byChapter.get('c').fields.map((f) => [f.name, f.candidate_ids]), [
    ['投标人名称', ['c_2222bbbb']],
    ['签署日期', ['p1']],
  ]);

  // 重抽章后：a 去掉了末尾误抽块（0..2），c 物理内容未变但全局块号从 10..14 平移为 8..12，候选哈希也因块号改变而变化。
  const newText = splitTemplateText([
    '说明',
    '【章节 a：投标书】默认标题段：b0 投标书',
    'b0  投标书',
    'b1  投标人：〔c_1111aaaa：____〕',
    '【章节 c：承诺书】默认标题段：b8 承诺书',
    'b8  格式三',
    'b9  承诺书',
    'b10  承诺人：〔c_9999ffff：____〕',
    'b11  签署日期：____年__月__日',
  ].join('\n'));
  const newCandidates = {
    candidates: [
      { candidate_id: 'c_1111aaaa', kind: 'underlined-space', chapter_id: 'a', text: '____', context: '投标人：【▢】' },
      { candidate_id: 'c_9999ffff', kind: 'underlined-space', chapter_id: 'c', text: '____', context: '承诺人：【▢】' },
    ],
  };
  const oldSigA = buildChapterScanSignature('a', { start_block: 0, end_block: 3 }, oldCandidates, oldText);
  const newSigA = buildChapterScanSignature('a', { start_block: 0, end_block: 2 }, newCandidates, newText);
  assert.notEqual(oldSigA.signature, newSigA.signature, '边界变化的章节指纹不同');

  const oldSigC = buildChapterScanSignature('c', { start_block: 10, end_block: 14 }, oldCandidates, oldText);
  const newSigC = buildChapterScanSignature('c', { start_block: 8, end_block: 12 }, newCandidates, newText);
  assert.equal(oldSigC.signature, newSigC.signature, '仅全局块号平移且候选哈希变化的未改动章节相对指纹恒等');

  const remappedC = remapChapterClassification(
    byChapter.get('c'),
    newSigC.startBlock - oldSigC.startBlock,
    oldSigC.candidateIds,
    newSigC.candidateIds,
  );
  assert.deepEqual(remappedC.fields.map((f) => [f.name, f.candidate_ids]), [
    ['投标人名称', ['c_9999ffff']],
    ['签署日期', ['p1']],
  ]);
  assert.equal(remappedC.positions[0].at, 'b11');
  assert.equal(remappedC.removals[0].at, 'b8');
  assert.equal(remappedC.headings[0].at, 'b9');
  assert.deepEqual(remappedC.repeats[0].entries, [{ from: 'b10' }, { from: 'b11' }]);
  const combined = combineChapterClassifications([remappedC]);
  assert.equal(combined.fields.length, 2);
});

test('规则表字段（fill_by=rule）隔离：合并时不抢占 ai 原名也不生成〔第N组〕冲突，不进入统稿清单与规则大表正文，统稿改名撞上时自动避让', () => {
  const ruleItems = [
    { id: 'r1', title: '评分因素页码检索表' },
    { id: 'a1', title: '开标一览表' },
    { id: 'r2', title: '商务要求点对点应答表' },
    { id: 'a2', title: '开标分项一览表' },
  ];
  const fullText = [
    '投标模版正文：说明',
    '【章节 r1：评分因素页码检索表】默认标题段：b0 评分因素页码检索表',
    'b0  评分因素页码检索表',
    'b1.r1.c1.p1  序号',
    'b1.r2.c1.p1  （空）〔c_1000aaaa〕',
    '【章节 a1：开标一览表】默认标题段：b10 开标一览表',
    'b10  开标一览表',
    'b11.r1.c1.p1  序号',
    'b11.r2.c1.p1  （空）〔c_2000aaaa〕',
    '【章节 r2：商务要求点对点应答表】默认标题段：b20 商务要求点对点应答表',
    'b20  商务要求点对点应答表',
    'b21.r1.c1.p1  序号',
    'b21.r1.c2.p1  招标要求',
    'b21.r2.c1.p1  （空）〔c_3000aaaa〕',
    'b21.r2.c2.p1  （空）〔c_3100aaaa〕',
    'b22  投标人代表签字：〔c_3200aaaa：____〕',
    '【章节 a2：开标分项一览表】默认标题段：b30 开标分项一览表',
    'b30  开标分项一览表',
    'b31.r1.c1.p1  序号',
    'b31.r2.c1.p1  （空）〔c_4000aaaa〕',
  ].join('\n');
  const textParts = splitTemplateText(fullText);
  const candidateData = {
    contexts: [
      { context_id: 'ctx_r2', table_title: '商务应答总表', column_header: '序号' },
    ],
    candidates: [
      { candidate_id: 'c_1000aaaa', kind: 'empty-table-cell', chapter_id: 'r1', context: '【▢第1列】' },
      { candidate_id: 'c_2000aaaa', kind: 'empty-table-cell', chapter_id: 'a1', context: '【▢第1列】' },
      { candidate_id: 'c_3000aaaa', kind: 'empty-table-cell', chapter_id: 'r2', context_id: 'ctx_r2', context: '【▢第1列】' },
      { candidate_id: 'c_3100aaaa', kind: 'empty-table-cell', chapter_id: 'r2', context: '【▢第2列】' },
      { candidate_id: 'c_3200aaaa', kind: 'underlined-space', chapter_id: 'r2', context: '投标人代表签字：【▢】' },
      { candidate_id: 'c_4000aaaa', kind: 'empty-table-cell', chapter_id: 'a2', context: '【▢第1列】' },
    ],
  };

  // 第 1 组先出现 rule“序号”，第 2 组出现 ai“序号”，第 3 组出现 rule“序号”+“招标要求”+ manual 签字，第 4 组出现不同主体的 ai“序号”。
  const { classification, conflicts } = mergeGroupClassifications([
    {
      index: 1,
      classification: {
        fields: [{ name: '序号', subject: '检索条目', fill_by: 'rule', candidate_ids: ['c_1000aaaa'] }],
      },
    },
    {
      index: 2,
      classification: {
        fields: [{ name: '序号', subject: '投标货物', fill_by: 'ai', candidate_ids: ['c_2000aaaa'] }],
      },
    },
    {
      index: 3,
      classification: {
        fields: [
          { name: '序号', subject: '商务应答条目', fill_by: 'rule', candidate_ids: ['c_3000aaaa'] },
          { name: '招标要求', subject: '商务应答条目', fill_by: 'rule', candidate_ids: ['c_3100aaaa'] },
          { name: '投标人代表签字', subject: '投标人代表', fill_by: 'manual', candidate_ids: ['c_3200aaaa'] },
        ],
      },
    },
    {
      index: 4,
      classification: {
        fields: [{ name: '序号', subject: '分项货物', fill_by: 'ai', candidate_ids: ['c_4000aaaa'] }],
      },
    },
  ], candidateData, textParts, ruleItems);

  // rule 字段不抢占第 2 组 ai“序号”的原名，也不产生 rule 的〔第N组〕冲突；冲突只包含第 2、4 组两个 ai“序号”。
  assert.deepEqual(conflicts, [{ name: '序号', renamed: ['序号〔第4组〕'] }]);
  assert.deepEqual(classification.fields.map((item) => [item.name, item.fill_by]), [
    ['评分因素页码检索表序号', 'rule'],
    ['序号', 'ai'],
    ['商务应答总表序号', 'rule'],
    ['招标要求', 'rule'],
    ['投标人代表签字', 'manual'],
    ['序号〔第4组〕', 'ai'],
  ]);
  assert.equal(expandClassification(classification).fields.length, 6, '合并后直接展开无任何同名冲突');

  // 统稿字段清单不出现任何 fill_by=rule 字段。
  const fieldList = buildFieldList(classification, candidateData, textParts, ruleItems);
  assert.deepEqual(fieldList.map((item) => [item.name, item.fill_by]), [
    ['序号', 'ai'],
    ['投标人代表签字', 'manual'],
    ['序号〔第4组〕', 'ai'],
  ]);

  // 统稿正文裁剪：纯 rule 章节 r1 整章跳过；混合章节 r2 保留表尾签字段落但跳过整张 rule 大表。
  const compactText = compactTemplateTextForNaming(textParts, classification);
  assert.ok(!compactText.includes('【章节 r1：评分因素页码检索表】'), '纯规则表章节整章不进入统稿正文');
  assert.ok(compactText.includes('【章节 r2：商务要求点对点应答表】') && compactText.includes('b22  投标人代表签字'), '混合章节保留表尾人工签字上下文');
  assert.ok(!compactText.includes('b21.r1.c2.p1  招标要求') && !compactText.includes('c_3100aaaa'), '混合章节中的纯规则表不进入统稿正文');

  // 统稿改名：即使模型把某个 ai 字段改名到恰好与未进清单的 rule 字段（“招标要求”）同名，rule 字段也会自动避让消歧。
  const applied = applyNamingPlan(classification, {
    changes: [
      { from: ['序号'], name: '开标一览表货物序号' },
      { from: ['序号〔第4组〕'], name: '招标要求', subject: '分项货物' },
    ],
  }, fieldList);
  assert.deepEqual(applied.errors, []);
  assert.deepEqual(applied.classification.fields.map((item) => [item.name, item.fill_by]), [
    ['评分因素页码检索表序号', 'rule'],
    ['开标一览表货物序号', 'ai'],
    ['商务应答总表序号', 'rule'],
    ['商务应答条目招标要求', 'rule'],
    ['投标人代表签字', 'manual'],
    ['招标要求', 'ai'],
  ]);
  assert.equal(expandClassification(applied.classification).fields.length, 6, '统稿避让后展开无同名冲突');
});

test('单表多行清单列二次瘦身：无冲突且已带表名修饰的清单列不进统稿清单与参考正文，裸列名或冲突列仍保留，改名撞上锁定清单列报错', () => {
  const listItems = [
    { id: 'k1', title: '开标一览表' },
    { id: 'k2', title: '投标产品配置清单' },
  ];
  const fullText = [
    '说明',
    '【章节 k1：开标一览表】默认标题段：b0 开标一览表',
    'b0  开标一览表',
    'b1  项目名称：〔c_1001aaaa：____〕',
    'b2.r1.c1.p1  货物名称',
    'b2.r1.c2.p1  备注',
    'b2.r2.c1.p1  （空）〔c_1002aaaa〕',
    'b2.r2.c2.p1  （空）〔c_1003aaaa〕',
    'b2.r3.c1.p1  （空）〔c_1004aaaa〕',
    'b2.r3.c2.p1  （空）〔c_1005aaaa〕',
    '【章节 k2：投标产品配置清单】默认标题段：b10 投标产品配置清单',
    'b10  投标产品配置清单',
    'b11  本项目名称：〔c_2001aaaa：____〕',
    'b12.r1.c1.p1  设备名称',
    'b12.r2.c1.p1  （空）〔c_2002aaaa〕',
    'b12.r3.c1.p1  （空）〔c_2003aaaa〕',
  ].join('\n');
  const textParts = splitTemplateText(fullText);
  const candidateData = {
    contexts: [
      { context_id: 'ctx_k1_name', table_title: '开标一览表', column_header: '货物名称' },
      { context_id: 'ctx_k1_note', table_title: '开标一览表', column_header: '备注' },
      { context_id: 'ctx_k2_dev', table_title: '投标产品配置清单', column_header: '设备名称' },
    ],
    candidates: [
      { candidate_id: 'c_1001aaaa', kind: 'underlined-space', chapter_id: 'k1', context: '项目名称：【▢】' },
      { candidate_id: 'c_1002aaaa', kind: 'empty-table-cell', chapter_id: 'k1', table_id: 'b2', row_number: 2, column_number: 1, context_id: 'ctx_k1_name', context: '【▢第1列】' },
      { candidate_id: 'c_1003aaaa', kind: 'empty-table-cell', chapter_id: 'k1', table_id: 'b2', row_number: 2, column_number: 2, context_id: 'ctx_k1_note', context: '【▢第2列】' },
      { candidate_id: 'c_1004aaaa', kind: 'empty-table-cell', chapter_id: 'k1', table_id: 'b2', row_number: 3, column_number: 1, context_id: 'ctx_k1_name', context: '【▢第1列】' },
      { candidate_id: 'c_1005aaaa', kind: 'empty-table-cell', chapter_id: 'k1', table_id: 'b2', row_number: 3, column_number: 2, context_id: 'ctx_k1_note', context: '【▢第2列】' },
      { candidate_id: 'c_2001aaaa', kind: 'underlined-space', chapter_id: 'k2', context: '本项目名称：【▢】' },
      { candidate_id: 'c_2002aaaa', kind: 'empty-table-cell', chapter_id: 'k2', table_id: 'b12', row_number: 2, column_number: 1, context_id: 'ctx_k2_dev', context: '【▢第1列】' },
      { candidate_id: 'c_2003aaaa', kind: 'empty-table-cell', chapter_id: 'k2', table_id: 'b12', row_number: 3, column_number: 1, context_id: 'ctx_k2_dev', context: '【▢第1列】' },
    ],
  };

  const { classification, conflicts } = mergeGroupClassifications([
    {
      index: 1,
      classification: {
        fields: [
          { name: '项目名称', subject: '本项目', fill_by: 'ai', candidate_ids: ['c_1001aaaa'] },
          { name: '开标一览表货物名称', subject: '投标货物', fill_by: 'ai', candidate_ids: ['c_1002aaaa', 'c_1004aaaa'] },
          { name: '备注', subject: '投标货物', fill_by: 'ai', candidate_ids: ['c_1003aaaa', 'c_1005aaaa'] },
        ],
      },
    },
    {
      index: 2,
      classification: {
        fields: [
          { name: '本项目名称', subject: '本项目', fill_by: 'ai', candidate_ids: ['c_2001aaaa'] },
          { name: '配置清单设备名称', subject: '配置产品', fill_by: 'ai', candidate_ids: ['c_2002aaaa', 'c_2003aaaa'] },
        ],
      },
    },
  ], candidateData, textParts, listItems);

  const fieldList = buildFieldList(classification, candidateData, textParts, listItems, conflicts);
  // “开标一览表货物名称”和“配置清单设备名称”均为无冲突单表多行且已带修饰，排除出统稿清单；裸列名“备注”仍保留。
  assert.deepEqual(fieldList.map((item) => item.name), ['项目名称', '备注', '本项目名称']);

  const activeNames = new Set(fieldList.map((item) => item.name));
  const compact = compactTemplateTextForNaming(textParts, classification, activeNames);
  assert.ok(!compact.includes('b12.r1.c1.p1  设备名称') && !compact.includes('c_2002aaaa'), '全部列均已锁定的清单大表整表不进统稿正文');
  assert.ok(compact.includes('b11  本项目名称'), '同章标量字段段落正常保留');
  assert.ok(compact.includes('b2.r1.c2.p1  备注'), '含裸列名的表格仍保留供统稿核对');

  // 统稿不能引用已锁定的清单列，也不能把其他字段改名到与锁定清单列重名。
  assert.match(
    applyNamingPlan(classification, { changes: [{ from: ['开标一览表货物名称'], name: '货物名称' }] }, fieldList).errors.join('\n'),
    /清单中没有字段“开标一览表货物名称”/,
  );
  assert.match(
    applyNamingPlan(classification, { changes: [{ from: ['本项目名称'], name: '配置清单设备名称' }] }, fieldList).errors.join('\n'),
    /已被清单表列字段占用/,
  );

  const ok = applyNamingPlan(classification, {
    changes: [
      { from: ['本项目名称'], name: '项目名称' },
      { from: ['备注'], name: '开标一览表备注' },
    ],
  }, fieldList);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.classification.fields.map((item) => item.name), [
    '项目名称',
    '开标一览表货物名称',
    '开标一览表备注',
    '配置清单设备名称',
  ]);
  assert.equal(expandClassification(ok.classification).fields.length, 8);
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

  // 1. leaf_adjustment 内联最新 outline.json（含刚分配的正式节点 UUID），且超长未内联时文案不自相矛盾。
  const assignedId = '11111111-2222-4333-8444-555555555555';
  const latestFiles = [
    { path: 'outline.json', content: JSON.stringify({ outline: [{ id: assignedId, title: '总体实施方案', content_mode: 'ai-generate' }] }) },
    { path: 'score-directory-plan.json', content: JSON.stringify({ allow_root_changes: false, branches: [], extra_titles: [] }) },
  ];
  const baseLeafPrompt = createLeafAdjustmentPrompt(20, 15, { noTechnicalScoreMode: false, originalOnly: false });
  const inlinedLeafPrompt = appendInlineInputFiles(baseLeafPrompt, latestFiles);
  assert.ok(inlinedLeafPrompt.includes('【文件开始：outline.json】') && inlinedLeafPrompt.includes(assignedId), '内联附上带正式节点 ID 的最新目录');
  assert.match(createOutputFileRequirements('leaf_adjustment'), /超长未附上时先用 read 读取工作区文件/);

  // 2. 校验失败修复提示词在全部阶段均贴合工作区已有草稿现场，不声称“空白目标文件”或“下文”。
  for (const stage of ['initial-outline', 'score-planning', 'leaf_allocation', 'children_generation', 'leaf_adjustment', 'outline_review']) {
    const repair = createOutputRepairPrompt({ kind: 'validation' }, { workflow_stage: stage });
    assert.ok(!repair.includes('空白目标文件') && !repair.includes('下文'), `${stage} 修复提示不得包含阶段开场误导词`);
    assert.match(repair, /已通过校验的文件保持原样/);
  }
  assert.equal(createOutputRepairPrompt({ kind: 'execution' }, { workflow_stage: 'initial-outline' }), null);

  // 3. 封面从顶部“格式1 / 正本（副本） / 项目编号 / 包号 / 某某项目”起算，第 6 个非空块为“投 标 文 件”时核对通过；错位区间仍拦截。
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
      { id: null, title: '投标书', description: '响应函', content_mode: 'template-fill', source: { start: 20, end: 25 } },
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

  // 4. 仅有“附件2”与带句号长说明句、无正式短标题的条目：直接照抄整句说明被拦截，基于原文核心词提炼简明标题通过，无关标题仍拦截。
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
  assert.equal(copiedLongIssues.length, 2, '父章节与子章节直接把说明长句当标题均须拦截');
  assert.ok(copiedLongIssues.every((issue) => /说明长句直接当作了目录标题/.test(issue.message)));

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

  const unrelatedShortIssues = validateFormatOutline({
    basis: FORMAT_TEMPLATE_BASIS,
    format_scope: [{ start: 10, end: 50 }],
    outline: [{
      id: null,
      title: '售后服务网点及备品备件清单',
      description: '无关标题',
      content_mode: 'template-fill',
      source: { start: 10, end: 50 },
    }],
  }, longNoteStructure, 'outline.json');
  assert.equal(unrelatedShortIssues.length, 1);
});
