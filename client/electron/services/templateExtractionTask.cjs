const fs = require('node:fs');
const path = require('node:path');
const Ajv = require('ajv');
const {
  TEMPLATE_EXTRACTION_AGENT_TASK_KEY,
} = require('./outlineGenerationAgentV2Config.cjs');
const {
  AGENT_BLOCKS_FILE,
  AGENT_FIELD_CANDIDATES_FILE,
  AGENT_TEMPLATE_PREVIEW_FILE,
  AGENT_TEMPLATE_TEXT_FILE,
  APPLY_TEMPLATE_FIELDS_ACTION,
  CONFIRM_TEMPLATE_FIELDS_ACTION,
  EXTRACT_CHAPTERS_ACTION,
  LIST_BLOCKS_ACTION,
  TEMPLATE_FIELD_CLASSIFICATION_SCHEMA,
  applyTemplateClassification,
  extractTemplateChapters,
  readTenderBlockOutline,
  scanTemplateFields,
} = require('./pi/piOpenXmlTool.cjs');
const { NATIVE_AGENT_TOOLS } = require('./agent/agentToolEnvironment.cjs');
const { CREDENTIAL_IMAGE_FIELD_KEYS, CREDENTIAL_IMAGE_FIELD_LABELS } = require('./credentialLibraryService.cjs');
const { STALL_DIAGNOSIS_LIMIT, shouldSkipDiagnosis } = require('./pi/piStallDiagnosis.cjs');
const { runWithAiRequestActivity } = require('../utils/aiRequestActivity.cjs');
const { copyFileToWorkspaceSync } = require('../utils/workspaceFile.cjs');

const TEMPLATE_FIELDS_OUTPUT_FILE = 'bid-template-fields.json';
const TEMPLATE_FIELDS_VERSION = 2;
const TEMPLATE_OUTLINE_INPUT_FILE = '已确认模板目录.json';
const TEMPLATE_CLASSIFICATION_FILE = '投标模版字段分类.json';
const GROUP_TEMPLATE_TEXT_FILE = '本组模版正文.txt';
const RESPONSE_REQUIREMENTS_FILE = '响应文件要求.md';
const PROJECT_OVERVIEW_FILE = '项目概述.md';
const LOCATE_NOTE_FILE = '抽章说明.md';
const GROUP_OUTPUT_DIR = 'bid-template-groups';
// 按章节基础审阅成本与去重后的候选复杂度分组：按目录顺序把相邻章节装进一组，一章不拆；组数不超过文本模型并发上限。
const CHAPTER_BASE_WEIGHT = 5;
const TABLE_REPEAT_ROW_WEIGHT = 0.1;
const GROUP_WORKLOAD_TARGET = 35;
const TEMPLATE_STEP_TOTAL = 3;
const GROUP_SHARED_REQUIREMENTS_MAX_CHARS = 20000;
const MAX_FIELD_CONTEXTS = 6;
const NAMING_HEARTBEAT_INTERVAL_MS = 3000;
// 原生工具由公共层统一开放；业务工具只开放 openxml 和报告失败。
const TEMPLATE_AGENT_TOOLS = [...NATIVE_AGENT_TOOLS, 'openxml', 'report-failure'];
const ajv = new Ajv({ allErrors: true, strict: true });
const validateClassification = ajv.compile(TEMPLATE_FIELD_CLASSIFICATION_SCHEMA);

const CREDENTIAL_IMAGE_OWNER_LABELS = { profile: '企业资料', certificate: '资质证书', employee: '员工', project: '业绩', other: '其他资料' };
const WORK_RULE = '请只在当前工作目录内工作。已有材料足以判断时自主执行，不要调用 ask-user。';
const COMMON_ENTITY_NAMING_RULE = '常见跨章公共实体的默认称谓（原文无特殊区分时统一采用）：本招标项目 subject 写“本项目”，名称用“项目名称”“项目编号”“项目包号”；投标单位 subject 写“投标人”，名称用“投标人名称”“投标人地址”等（制造商等第三方企业写其具体主体）；法定代表人与授权委托代表 subject 分别写“法定代表人”“投标人代表”，名称统一用“法定代表人…”“投标人代表…”；各表单通用投标签署/落款日期统一用“投标日期”（subject 写“投标人”，第三方证明出具日期等独立日期按实际主体区分）。';

// 附件可推荐范围取自资信库实际支持的图片栏目，不在提示词中写死。
function formatCredentialImageCategories() {
  return Object.entries(CREDENTIAL_IMAGE_FIELD_KEYS)
    .map(([owner, keys]) => `${CREDENTIAL_IMAGE_OWNER_LABELS[owner] || owner}（${[...keys].map((key) => CREDENTIAL_IMAGE_FIELD_LABELS[key] || key).join('、')}）`)
    .join('；');
}

// ---------------------------------------------------------------------------
// 提示词：单 Agent 和分组共用同一份分类规则，只在负责范围和产物上不同；统稿清单沿用同一命名标准。
// ---------------------------------------------------------------------------

function createGoalText() {
  return `目标：导出后每一章都是投标人可以直接提交的表单——需要投标人写入信息的地方都有填写位置；提示投标人怎么填的说明、示例写法和招标文件格式本身的文字（表单编号、格式名称、格式使用说明）在导出时不残留；其余原文保持不动。程序只负责定位和执行，哪里要填、什么要去掉、哪一段是标题都由你按含义判断，不依赖具体措辞。删掉有用的内容比留下多余文字更不能接受，拿不准时保留原文。

字段用途：后续由程序从企业资信库和招标文件信息自动填写 fill_by=ai 的字段，证件、报告、证明等附件均从资信库图片（含“其他资料”通用图片库）中选择或由填写阶段标记待补充；fill_by=manual 只用于签字、签名、签章、手印和仅需盖章的位置，由用户人工处理。需要写本投标文件某部分所在页码的位置（如“该声明函见投标文件第__页”）也作为字段，fill_by=ai，填写时由程序生成页码。auto_fill=false 的目录由用户人工填写，程序写入字段时会把这些章节中的字段统一改为 manual（与自动填写章节同名的字段沿用程序填写），分类时仍按位置语义命名，fill_by 按常规规则填写即可。rule_page=true 的目录是规则和页码章节，其中按招标文件逐条列出的表格由规则和页码 Agent 按招标文件逐项编制行内容。`;
}

function createMaterialsText({ files, grouped }) {
  const names = new Set(files.map((item) => item.path));
  return [
    `- ${TEMPLATE_OUTLINE_INPUT_FILE}：用户已确认、需要抽进投标模版的全部目录（path 是从一级目录到本目录的标题链，auto_fill 表示字段是否自动填写，rule_page 表示规则和页码章节）。`,
    ...(grouped
      ? [`- ${GROUP_TEMPLATE_TEXT_FILE}：本组章节的模版正文。`]
      : [`- ${AGENT_TEMPLATE_TEXT_FILE}：程序已按这些目录抽章并扫描出的完整模版正文。`]),
    `- ${AGENT_FIELD_CANDIDATES_FILE}：程序按版式识别出的${grouped ? '本组' : '全部'}候选。`,
    ...(names.has(RESPONSE_REQUIREMENTS_FILE) ? [`- ${RESPONSE_REQUIREMENTS_FILE}：招标文件对响应文件的要求，判断要附哪些材料、哪些是格式说明时参考。`] : []),
    ...(names.has(PROJECT_OVERVIEW_FILE) ? [`- ${PROJECT_OVERVIEW_FILE}：项目概述，理解背景和术语时参考。`] : []),
  ].join('\n');
}

function createTemplateTextGuide() {
  return `模版正文和候选的读法：
   - 模版正文每行一个段落“定位号  文字”，〔c_…〕标出候选（下划线、占位符、标签后空位、空单元格、勾选项、附件位置等），␣ 表示连续空格中的一个空格，⇥ 表示制表符，⏎ 表示段内换行或分页（不占字符），〔不可标记〕的段落不能补充位置或去掉文字；每章标题行给出章节 id 和程序按目录标题认定的默认标题段。必须通读负责的全部章节，按含义理解每张表单。
   - 候选的 context 中【▢…】标出准确位置，表格候选按网格列列出同行内容，【▢第N列】是当前单元格；suggested_name、suggested_fill_by 是程序的建议，可按语义修正；table_id、row_number、column_number 标明表格候选的行列；chapter_id 是所在章节。
   - kind=checkbox-group 是一组勾选项，options 为选项文字；kind=attachment-slot 是放置附件材料的位置；kind=attachment-note 是“后附/附：…复印件”一类说明，作为字段时程序会在其后插入附件位置。`;
}

function createBoundaryRule() {
  return `候选必须全部来自已确认目录对应的章节。如果候选上下文明显属于未选择的表单或后续附件，说明抽章边界错误：在分类文件的 boundary_issues 中写明章节 id 和问题，这些候选放入 ignored_candidate_ids，其余照常分类，程序会修正边界后重新分类；不得不写 boundary_issues 就把这些候选批量忽略来掩盖范围错误。`;
}

// 分类文件的结构、补充位置、去掉的原文、标题段、条目和字段命名规则；序号由调用方给出。
function createClassificationRules(first) {
  const n = (offset) => first + offset;
  return `${n(0)}. 写分类文件 ${TEMPLATE_CLASSIFICATION_FILE}：顶层包含 fields 和 ignored_candidate_ids 数组，以及可选的 positions、removals、headings、repeats 和 boundary_issues 数组；内容较多时可分多次写入：首次用 write，之后用 edit 补充，每次写入后保持完整有效 JSON。
   - 候选：每个候选必须且只能归入某个字段的 candidate_ids 或 ignored_candidate_ids。真实待填位置写进字段；扫描误判或无需填写的放入 ignored_candidate_ids。
   - positions：程序没有标出、但投标人需要写入信息的地方由你补充。op 取以下之一：
     insert：模版里没有空位或空位残缺（如标签后直接接单位、右括号或句号，日期只剩“年月日”），before、after 写插入点两侧紧邻的原文，至少写一个，使插入点在该段唯一；
     span：一段原文本身就是要替换成填写值的位置（如示例写法、整个括注都是在告诉投标人此处写什么、只有普通空格的空位），text 为这段原文，在该段不唯一时加 before/after 区分；
     choose：要求投标人从几个并列备选中只选一项，text 覆盖全部备选，options 逐项照抄原文中的备选；并列列举的多个事项不是择一；
     attachment：放置证件、证书等材料图片、但没有附件位置的地方（如表格单元格里只写着材料名称），at 为写着材料名称的段落，附件位置放在该段之后；章节内只有章节标题（及空白段落）、未预印具体材料粘贴提示语而要求投标人自行附材料的空白章节（不论是具体证照/报告/证明章节还是其他资料章节），以及格式备注中“证明材料附后”一类要求，均不补附件位置，保持原状交由填写时的商务生成模板按条款逐项放入；
     table：规则和页码章节没有表格时新建表格的位置，at 为编制说明所在段落（表格替换该段），章节只有标题时 at 为标题段（表格插在其后）。
     id 自拟（如 p1、p2），不得与候选 id 相同；at 填段落的定位号；before、after、text 照抄原文文字，其中连续的空格（␣）或下划线（_、＿）不论多少个都只写一个，程序按整段空白或整段下划线匹配，不要数个数；⇥ 表示制表符，⏎ 不占字符可以省略。已有候选覆盖的位置不要重复补，也不要在已有填写位置旁边再补同一项信息；要改变已有候选的处理方式（如把空单元格改为附件位），先把该候选放入 ignored_candidate_ids 再补充。每个补充位置都要写进某个字段的 candidate_ids，不需要的从 positions 中删除。
   - removals：导出时去掉的原文，每项写 at 和 text（段内不唯一时加 before/after），可选 kind。只去掉确定不属于投标内容的文字：
     1. 不写 kind（普通格式文字，导出时始终去掉）：已经有填写位置、填写后不应保留的填写说明和示例（如空位后的“（姓名）”），投标人不适用、填写后不应保留的备选说明，以及招标文件格式使用说明（如“××格式”、“以下为××格式”，或无正式表单短标题章节中仅提示“本项目……要求提供的其他证明材料。”一类的格式要求说明整句）。
     2. kind 写 "heading-number"（标题原编号，按模板统一编号时去掉、关闭统一编号时保留原样）：章节标题段开头或标题前独立成段的招标文件原有编号、附件号、格式编号（如“一、”“（一）”“1.”“附件1：”“格式一”）。
     文件标题、致函对象、项目信息、承诺内容、表格注释等投标内容一律保留，拿不准时保留。去掉的文字不能与字段位置重叠；括注本身就是填写位置时用 span 作为字段，不要再去掉。
   - headings：每章导出时作为章节标题（加大纲级别，按模板统一编号时加章节编号）的段落。投标模版正文的章节标题行给出了程序认定的默认标题段，正确时不用写；不对时写 {"chapter_id":"章节 id","at":"该章顶层段落的定位号"}，本章没有合适的标题段（例如原文仅有附件号与带句号的格式要求说明句、无正式表单短标题）时 at 写 null（并将该说明句放入 removals），导出时自动按目录中的简明标题插入标准标题段。标题段应是这张表单的名称（如“投标书”），不要把带句号的正文或格式说明句当作标题；标题段前的编号或附件号写入 removals 并标 kind="heading-number"，不要把标题段整段去掉。
   - repeats：模版中按实际情况重复填写的条目（如有多个标的或多个承接企业时依次写的“1.…”“2.…”，示例写了几条不代表实际条数）。每项是一组条目，entries 按顺序写各条的段落范围 {"from":"首段定位号","to":"末段定位号"}（只有一段时省略 to），至少两条，各条的首末段落在同一层级。填写时按实际条数使用，没用到的条目导出时删除，所以这类条目不要写入 removals。表格中逐行重复的记录按清单表处理，不写 repeats。
${n(1)}. fields 每项是一个字段，填写 name、subject、fill_by 和 candidate_ids（该字段全部位置的候选或补充位置 id），以及确有必要时的 instruction 和附件的 parts；同一字段只写一项，字段名在分类文件中唯一：
   - 命名标准：每个字段名称必须能脱离原文单独使用，只看名称，结合资信库和招标文件就能确定唯一应填写的信息。名称由“主体 + 属性”构成，属性是要填写的具体信息。
   - subject 写该位置所描述对象（某个单位、人员、项目或文件等）的完整称谓，name 必须体现该主体。主体按就近优先判断：候选所在句子的主语和前文称谓、context 中【▢】前后的文字、group_title、table_title、chapter_name；同一表单内可沿用上文已确定的主体。suggested_name 只有属性、没有主体时不得直接采用。
   - 同一主体的同一属性全文使用同一个字段；属性相同但主体不同时，name 必须能够区分；不同语义不得仅因标签相似而合并。${COMMON_ENTITY_NAMING_RULE}
   - 一个位置要求填写多项信息时，name 写明全部属性，instruction 按原文的顺序和分隔方式规定填写格式。
   - 可重复行的清单表：同一列各行是同一个字段，name 用“主体（或表名）+ 列名”，不加行号，subject 写每行记录代表的对象，程序按 table_id 和行号区分各行；键值型表格按单元格标签结合主体命名。repeats 标出的条目同样处理：各条中同一属性是同一个字段，name 用“主体 + 属性”，不加序号，subject 写每条代表的对象，程序按条区分。
   - 勾选项和择一按所选的事项命名，同样适用主体规则（如封面顶部要求在“正本（副本）”等备选中择一标注时用 op=choose、fill_by=ai）；附件按材料命名，同样适用主体规则。
   - 日期的年、月、日分成几个空位时（如“____年__月__日”），整个日期作为一个字段：这几个候选放入 ignored_candidate_ids，用 span 补充一个位置，text 从年份前的空位起、到“日”字止（含中间的“年”“月”字样，如“␣年␣月␣日”或“_年_月_日”）。按日期本身命名，不加“（年）”等后缀；同一落款日期与其他位置同名。
   - 填写处前后紧接、属于所填内容本身的原文（如项目名称空位后的“项目”、单位名称空位后的“公司”），与填写处一起作为字段，使同一项信息在各处都填写完整内容、读起来通顺，不出现“项目项目”一类重复：有空位候选的，把候选放入 ignored_candidate_ids，用 span 补充一个位置，text 从空位起到这段文字止（如“␣项目”“_公司”）；没有空位的，用 span 覆盖这段文字，不要用 insert 插在它前面。
   - fill_by 只能是 ai、manual 或 rule。签字、签名、签章、手印、仅需盖章的位置使用 manual；可由资信库或招标文件提供的内容使用 ai，即使旁边标有盖章提示。
   - 规则和页码章节：按招标文件逐条列出的表格（如点对点应答表、偏离表、逐个评分项列页码的检索表），不论数据行是空白还是已印好内容（评分项、招标要求、序号等），各行待填的格子都按清单表规则命名、fill_by=rule，只有一行也一样，行的增减和取舍由规则和页码 Agent 按招标文件决定，同一表格中不属于逐条列出部分的行（如分项报价表首行的合计总价）照常分类；章节没有表格时，用 op=table 补充表格位置（fill_by=rule，name 写表格名称，instruction 抄写原编制说明全文）。章节其他位置照常分类，rule 只用于这两种位置。
   - 附件类候选（attachment-slot、作为字段的 attachment-note 及 op=attachment）：所有证件、财务报告、纳税社保证明、信用截图、资质检测报告等材料附件统一使用 ai（资信库支持栏目：${formatCredentialImageCategories()}，其中“其他资料”可存放任意报告与证明图片，不要在提取阶段将材料附件标为 manual；仅签字、签章、手印、仅需盖章的位置使用 manual）。
   - 附件单图与多图拆分（parts）规则：一个附件控件只放一张图片，是否使用 parts **只取决于模版上的单个位置里需要放入几张图片**（注意：同一个字段的 candidate_ids 代表多处填完全相同内容的位置——若字段带有 parts，**每个 candidate_id 位置都会依次插入 parts 中的全部图片**，程序不会把多个 candidate_id 与 parts 各子项按顺序一一配对）：① 若模版已为多图材料的各个部分分设了各自独立的位置（即每个位置只放其中一张图），则每张图各自作为独立的普通附件字段分别绑定对应位置，**不使用 parts**；② 仅当模版只留了一个合并位置、但该单个位置内需要连续放入多张不同图片（或招标文件写明数量的同类多份图片，按数量拆分并在部分名称后加“（第N份）”；未写明数量的只保留单图位置，不使用 parts）时，才对该位置使用 parts 拆分。parts 至少两项，每项填写 name（可选 subject、fill_by、instruction），各部分名称不同；使用 parts 时外层 name 写材料总称，同一主体的多张图片省略部分上的 subject 和 fill_by（沿用外层），同一处合并位置包含不同主体或不同填写方式的多份材料时在各部分上分别写明各自的 subject（及 fill_by），并使各部分的 name 与其他章节同一单张材料的字段名一致。
   - attachment-note 之后已有对应附件位置（attachment-slot 或其他材料位置）时，放入 ignored_candidate_ids；否则作为附件字段。
${n(2)}. 同一项内容需要填入多处时，把这些位置都写进该字段的 candidate_ids，不要拆成同名的多项；同一字段各位置的类型（文本、勾选项、择一、附件）必须一致，拆分的附件按各部分名称判断。
${n(3)}. 写完分类文件后、调用 apply-template-fields 前自检一次：逐个字段核对是否存在缺少主体的名称、主体不同却合成一个字段、同一主体同一属性却拆成不同名称的情况；每个字段还要核对各处原句：同一个值填入每一处后都应通顺，填写处前后紧接的文字会造成重复或缺字的，按第 ${n(1)} 步的规则调整位置。有问题先修正分类文件。`;
}

function createApplyRule(index, scoped) {
  return `${index}. 调用 openxml，只传 {"action":"${APPLY_TEMPLATE_FIELDS_ACTION}","fields_file":"${TEMPLATE_CLASSIFICATION_FILE}"}。工具会读取并校验文件中的${scoped ? '本组' : '完整'}分类，只检查能否执行（定位存在且唯一、位置不重叠、同名字段一致等）。调用失败时，优先根据错误用 edit 或 write 修正同一个分类文件，再提交文件路径；错误信息不足以直接修正时，才用 read 查看相关部分。文件必须始终保留${scoped ? '本组的' : ''}完整分类，不得在调用参数里再次输出字段清单，不得只增量补交错误中列出的候选，不得使用 * 等通配符。不要直接编辑 DOCX、不要生成字段值、不要修改 ${TEMPLATE_OUTLINE_INPUT_FILE}，也不要把分类文件写到 ${TEMPLATE_FIELDS_OUTPUT_FILE}。`;
}

function createReviewRule(index, focus = '') {
  return `${index}. 应用成功后，审阅效果正文（工具返回结果含 preview_text 时即为 ${AGENT_TEMPLATE_PREVIEW_FILE} 的完整内容，直接审阅即可，无需再用 read 重复读取；超长章节未返回 preview_text 时再用 read 读取 ${AGENT_TEMPLATE_PREVIEW_FILE}；定位号与模版正文相同），以审阅人的角度按导出后的样子逐章检查${focus}：
   - 标题段是不是这张表单的名称，有没有把正文段落当成标题；
   - 需要投标人写入的信息是否都有【】填写位置；
   - 同一项信息是否在同一处重复出现（如两个相邻的同一字段、补充的插入点紧挨已有空位）；
   - 每个〔附件 …〕位置列出的图片是否与该位置实际应放的内容一致（效果正文中某位置标出多个名称如〔附件 甲、乙〕代表这一个位置内会同时插入甲和乙两张图，确认没有把本应分放不同位置的多张图重复塞进同一位置）；
   - 同名字段填入同一个值后是否通顺，有没有“项目项目”一类重复的字；
   - 填写说明、示例写法和格式文字是否已经去掉（〔已去掉〕的文字是否都不属于投标内容），章节标题原有的编号/附件号是否标为〔标题原编号〕；
   - 按实际条数重复的条目是否已用 repeats 标出（效果正文中带〔条目 …〕）。
   有问题时修改分类文件，重新调用 apply-template-fields 并再次审阅。确认无误后单独调用 openxml，只传 {"action":"${CONFIRM_TEMPLATE_FIELDS_ACTION}"}；确认成功后程序自动结束任务，无需 task_complete，不再检查文件、重复应用或输出总结。确认前不得结束任务。`;
}

function formatChapterList(chapters) {
  return chapters.map((item) => `- ${item.title}（id：${item.id}${item.auto_fill === false ? '，人工填写' : ''}${item.rule_page ? '，规则和页码' : ''}）`).join('\n');
}

/** 单个 Agent 处理全部章节：分类、写入 Word、审阅并确认，与分组前的做法一致。 */
function createSinglePrompt({ files, templateText, candidateJson }) {
  return `${WORK_RULE}

任务：程序已按用户确认的目录从招标 Word 原件抽取投标模版并扫描出候选。你识别模版中需要填写的位置，写分类文件，由工具写入 Word 内容控件和字段清单。本任务只分类和标记，不生成任何字段值，也不填写模版。

${createGoalText()}

工作区材料：
${createMaterialsText({ files, grouped: false })}

必须完成的产物：当前工作目录根目录中的 ${TEMPLATE_CLASSIFICATION_FILE}、bid-template.docx 和 ${TEMPLATE_FIELDS_OUTPUT_FILE}。程序已预建空的分类文件；空文件不算完成，首次填充必须使用 write，内容较多时可分多次写入：首次用 write，之后用 edit 补充，每次写入后保持完整有效 JSON。必须使用上述精确文件名，不得改名、移到子目录或仅在回复中输出。分类文件由你填写，最终 Word 和字段清单必须由 openxml 的 apply-template-fields 生成，不得手工写入；审阅效果正文后调用 confirm-template-fields 确认，任务才会结束。

必须按以下顺序执行：
1. 通读本提示词末尾的投标模版正文和候选（与工作区 ${AGENT_TEMPLATE_TEXT_FILE}、${AGENT_FIELD_CANDIDATES_FILE} 相同，不必再读），按含义理解每张表单。
   ${createTemplateTextGuide()}
2. ${createBoundaryRule()}
${createClassificationRules(3)}
${createApplyRule(7, false)}
${createReviewRule(8)}

投标模版正文：
${templateText}

候选：
${candidateJson}`;
}

/** 构造所有分组子会话逐字共用的系统级分类规则与公共项目材料，使并发分组对齐 system 消息边界共享前缀缓存。 */
function createGroupSharedInstructions(materials) {
  const inlinedMaterials = materials.filter((file) => (
    file.path === TEMPLATE_OUTLINE_INPUT_FILE
    || file.path === PROJECT_OVERVIEW_FILE
    || (file.path === RESPONSE_REQUIREMENTS_FILE && file.content.length <= GROUP_SHARED_REQUIREMENTS_MAX_CHARS)
  ));
  const materialBlocks = inlinedMaterials
    .map((file) => `【公共材料：${file.path}】\n${file.content}\n【公共材料结束：${file.path}】`)
    .join('\n\n');
  return {
    inlinedNames: inlinedMaterials.map((file) => file.path),
    instructions: `分组分类公共规则（各分组共用）：
${createGoalText()}

工作区材料说明：
${createMaterialsText({ files: materials, grouped: true })}

产物与执行顺序要求：
必须完成的产物：当前工作目录根目录中只含本组章节的 ${TEMPLATE_CLASSIFICATION_FILE}。程序已预建空文件；空文件不算完成，首次填充必须使用 write，内容较多时可分多次写入：首次用 write，之后用 edit 补充，每次写入后保持完整有效 JSON。apply-template-fields 只按本组章节校验分类并写出本组的 ${AGENT_TEMPLATE_PREVIEW_FILE}（体积适中时直接在 preview_text 返回全文），不生成最终 Word；审阅后调用 confirm-template-fields 确认，任务才会结束。

1. 直接阅读用户消息末尾给出的本组模版正文和本组候选（与工作区 ${GROUP_TEMPLATE_TEXT_FILE}、${AGENT_FIELD_CANDIDATES_FILE} 完全一致，不必再用 ls 或 read 读取），按含义理解本组每张表单。
   ${createTemplateTextGuide()}
2. ${createBoundaryRule()}对照下方已确认模板目录即可判断是否存在未选择的表单混入本组章节。
${createClassificationRules(3)}
${createApplyRule(7, true)}
${createReviewRule(8)}

${materialBlocks}`,
  };
}

/** 分组子会话用户消息：只含本组章节指派及本组正文与候选，跨章称谓统一交由后续统稿处理。 */
function createGroupPrompt({ group, groupCount, chapterCount, templateText, candidateJson, inlinedNames = [] }) {
  const inlineHint = inlinedNames.length
    ? `分类规则与公共材料（${inlinedNames.join('、')}）已在系统工作区说明中完整提供，下方已直接附上本组模版正文与本组候选，无需先调用 ls 或 read 读取输入材料。`
    : '下方已直接附上本组模版正文与本组候选，无需再用 read 重复读取这两份文件。';
  return `${WORK_RULE}

任务：程序已按用户确认的目录从招标 Word 原件抽取投标模版并扫描出候选。模版共 ${chapterCount} 章，按章节并发分类，你负责第 ${group.index}/${groupCount} 组，只为以下章节识别需要填写的位置并写分类文件：
${formatChapterList(group.chapters)}
其他章节由别的分组负责，不要为它们分类、补充位置、去掉文字或指定标题段；各组完成后由第 3 步统稿统一跨章的字段命名并写入 Word，你只需按命名标准写准本组各字段的“主体 + 属性”，无需查阅其他章节猜测跨组称谓。本任务只分类和标记，不生成任何字段值，也不填写模版。
${inlineHint}

本组模版正文：
${templateText}

本组候选：
${candidateJson}`;
}

/**
 * 统稿清单：各组看不到彼此的命名，由模型按命名标准给出跨章合并和改名的清单，程序据此修改分类并写入 Word。
 * 各组已审阅本组章节的补充位置、去掉的原文、标题段和条目，统稿只处理需跨章共享取值的 ai 与 manual 字段命名。
 */
function createNamingPrompt({ groupCount, chapterCount, fieldListJson, conflicts, templateText }) {
  const hasConflicts = conflicts.length > 0;
  const conflictText = hasConflicts
    ? `\n以下字段名在不同分组中的类型、主体、填写方式、说明或附件拆分不同，程序已把后出现的改名为“原名〔第N组〕”。每个带“〔第N组〕”的字段都必须写进统稿清单，处理后不得保留组号：与原名字段是同一信息的，改回原名（程序会把同名字段合成一个），需要统一主体或说明时一并写出；不是同一信息的，改用能区分的名称。结合模版正文的原句判断，仍拿不准就不合成，改用能区分的名称：\n${conflicts.map((item) => `- ${item.name}：${item.renamed.join('、')}`).join('\n')}\n`
    : '';
  return `任务：统一投标模版字段的跨章命名。模版共 ${chapterCount} 章，已按章节分成 ${groupCount} 组分别分类，各组看不到彼此的命名。下面是程序合并后的字段清单（仅含 ai 与 manual 字段，规则表字段已由程序独立处理），每行一个字段，含名称、主体、填写方式、说明、类型、所在章节、位置数和原句。你只输出一份统稿清单，由程序据此修改分类并写入 Word；不生成任何字段值。

字段用途：后续由程序从企业资信库和招标文件信息自动填写 fill_by=ai 的字段；fill_by=manual 只用于签字、签名、手印、仅需盖章的位置和资信库中没有的附件材料。

字段命名标准（与各组相同）：
   - 每个字段名称必须能脱离原文单独使用，只看名称，结合资信库和招标文件就能确定唯一应填写的信息。名称由“主体 + 属性”构成，subject 写所描述对象的完整称谓，name 必须体现该主体。
   - 同一主体的同一属性全文使用同一个字段；属性相同但主体不同时，name 必须能够区分；不同语义不得仅因标签相似而合并。${COMMON_ENTITY_NAMING_RULE}
   - 不同表格的可重复行清单列（或不同章节的可重复条目属性）各自代表对应表格的行记录，按表保持独立名称（表名或行主体 + 列名），不跨表合并；无冲突且已带表名或主体的单表多行清单列已由程序锁定保留，不在下方清单中。
   - 同一字段各位置的类型（文本、勾选项、择一、附件）必须一致；同一落款日期全文同名。
${conflictText}
要做的：只聚焦两类问题——${hasConflicts ? '（1）上面列出的〔第N组〕冲突（必须全部处理）；（2）' : ''}跨章或跨组指向同一实体同一属性却用了不同名称或不同主体称谓（如项目名称/编号/包号、投标人/供应商、法定代表人、投标人代表/授权代表、总价合计、通用落款日期），或不同信息却合成了一个字段。单章内主体与属性已明确且无跨章同义项的专有字段直接跳过，无需在思考中逐条编号复述或草拟无关字段。${hasConflicts ? '除上述冲突外，其他字段' : ''}拿不准是不是同一信息时，结合末尾模版正文中的原句判断，仍拿不准就保持原样、不写进清单${hasConflicts ? '；上面列出的冲突不能保持原样' : ''}。

输出：只输出一个 JSON 对象，不要其他文字：
{"changes":[{"from":["清单中的字段名"],"name":"处理后的名称","subject":"处理后的主体","fill_by":"ai","instruction":"处理后的说明"}]}
   - 每项把 from 中的字段合成一个字段；from 只有一个名称时就是改名或改主体、填写方式、说明。from 照抄清单中的字段名，每个字段名最多出现在一项中。
   - name 必填；subject、fill_by、instruction 省略时沿用原字段的写法（合成时取第一个有值的），需要改时写出处理后的取值。将待改字段的 name 改为清单中已有字段名时，程序自动合并两处位置，且本项写明的 subject、fill_by、instruction 会直接覆盖合并后字段的对应属性，无需为了统一属性把原同名主字段也放入 from（一并放入也合法）。
   - 不需要改的字段不要写。处理后同名的字段由程序合成为一个字段，所以只有同一信息才能用同一名称，不同信息的名称必须能区分；填写方式不同的字段要合成时，写在同一项的 from 中并写明 fill_by。
   - 类型不同的字段不要合成，也不要改成同一名称；属于同一处附件拆分（part_of 相同）的不同部分不得合并为同一名称。

字段清单：
${fieldListJson}

模版正文摘录（保留各章开篇引导段、字段与表格上下文及完整表头，无关长静态条款与连续同结构表格行已省略，拿不准时核对原句用）：
${templateText}`;
}

/** 条目缺原文位置或分类发现边界错误时，由 Agent 按原文结构定位并抽章。 */
function createLocatePrompt({ issues, files }) {
  const issueText = issues.length
    ? `\n上次抽取后，分类时发现以下章节的边界有误：\n${issues.map((item) => `- ${item.chapter_id}：${item.problem}`).join('\n')}\n请在原文结构中核对这些章节及其相邻受波及章节的真实起止块号（章节标题前紧邻独立成段的附件号、格式编号、表单编号或封面顶部的正副本/编号标注属于该章节开头，应计入该章节的 startBlock，不得留在上一章末尾）：受影响章节必须填写核对后的真实 startBlock 和 endBlock，不得照搬 ${TEMPLATE_OUTLINE_INPUT_FILE} 中原有的 source；其余未受波及的章节沿用原来的位置。\n`
    : '';
  const sourceRule = issues.length
    ? `未受上述边界问题波及且目录带 source 时，沿用 source.start 作为 startBlock、source.end 作为 endBlock（不包含在本章内），有 source.source 时填入该章的 source。需要修正边界的章节（含相邻受波及章节）以及没有 source 的目录，必须在原文结构中找到真实章节位置和完整边界`
    : `目录带 source 时，以 source.start 作为 startBlock、source.end 作为 endBlock（不包含在本章内），有 source.source 时填入该章的 source。目录没有 source 时，在原文结构中找到真实章节位置和完整边界`;
  return `${WORK_RULE}

任务：根据用户已确认的目录，从招标 Word 原件抽取投标模版章节。本任务只抽章，不识别字段，抽章成功后程序继续识别和分类。
${issueText}
工作区材料：
- ${TEMPLATE_OUTLINE_INPUT_FILE}：需要抽进投标模版的全部目录（path 是从一级目录到本目录的标题链），本任务必须只以该文件作为抽取范围依据，每个目录都要抽取，不得遗漏或增加。
- ${AGENT_BLOCKS_FILE}：程序生成的招标原文结构，每行一个非空原文块，格式为“块号 [标记] 文本”；[标题N] 表示可用 sourceTitle 定位的原文标题，空块已省略但块号保持原值。按块号用 read 定点读取需要核对的部分；只有该文件缺失时才调用一次 openxml，action=${LIST_BLOCKS_ACTION} 重新生成。
${files.some((item) => item.path === RESPONSE_REQUIREMENTS_FILE) ? `- ${RESPONSE_REQUIREMENTS_FILE}：招标文件对响应文件的要求。\n` : ''}
调用一次 openxml，action=${EXTRACT_CHAPTERS_ACTION}，每个目录抽取一章，按 items 顺序排列，id 填该目录的 id，title 使用目录标题；程序会按 id 核对是否齐全并标记是否自动填写。${sourceRule}：带 [标题N] 标记且标题前无独立附件号或版头标注段落的原文标题可提供 sourceTitle；其余情况必须提供章节起始块 startBlock（含标题前紧邻的独立附件号或版头标注段落）和下一同级章节或附件开始位置 endBlock，endBlock 不包含在本章内；不得把两个已选目录之间的其他表单，或最后一个已选目录之后的文档尾部一并抽入；多份原件时填写 source。抽章成功后程序自动结束任务。`;
}

// ---------------------------------------------------------------------------
// 程序步骤：抽章、分组、合并和字段清单。
// ---------------------------------------------------------------------------

/** 已确认目录全部带 Word 原文位置时可直接按位置抽章。 */
function hasAllSources(items) {
  return items.every((item) => Number.isFinite(Number(item.source?.start)) && Number.isFinite(Number(item.source?.end)));
}

function chaptersFromItems(items) {
  return items.map((item) => ({
    id: item.id,
    title: item.title,
    startBlock: Number(item.source.start),
    endBlock: Number(item.source.end),
    ...(item.source.source ? { source: item.source.source } : {}),
  }));
}

/**
 * 按目录顺序把相邻章节装进分组，一章不拆：每章计基础审阅权重 CHAPTER_BASE_WEIGHT，非表格候选与各表格各列首个候选各计 1，
 * 同表同列重复数据行候选按 TABLE_REPEAT_ROW_WEIGHT 折算，使散文表单与多行清单表负载均衡。
 */
function splitTemplateGroups(items, candidates, maxGroups) {
  const weights = new Map(items.map((item) => [item.id, CHAPTER_BASE_WEIGHT]));
  const seenTableCols = new Set();
  for (const candidate of candidates) {
    if (!weights.has(candidate.chapter_id)) continue;
    if (candidate.table_id) {
      const colKey = `${candidate.chapter_id}\u0000${candidate.table_id}\u0000${candidate.column_number || 0}\u0000${candidate.kind || ''}`;
      const increment = seenTableCols.has(colKey) ? TABLE_REPEAT_ROW_WEIGHT : 1;
      seenTableCols.add(colKey);
      weights.set(candidate.chapter_id, weights.get(candidate.chapter_id) + increment);
    } else {
      weights.set(candidate.chapter_id, weights.get(candidate.chapter_id) + 1);
    }
  }
  const total = [...weights.values()].reduce((sum, value) => sum + value, 0);
  const groupCount = Math.max(1, Math.min(Math.floor(maxGroups) || 1, items.length, Math.ceil(total / GROUP_WORKLOAD_TARGET)));
  if (groupCount === 1) return [items];
  const target = total / groupCount;
  const groups = [];
  let current = [];
  let load = 0;
  for (const item of items) {
    const weight = weights.get(item.id);
    // 加入本章后超出平均负载的部分多于还差的部分时，本章放到下一组。
    if (current.length && groups.length < groupCount - 1 && load + weight - target > target - load) {
      groups.push(current);
      current = [];
      load = 0;
    }
    current.push(item);
    load += weight;
  }
  groups.push(current);
  return groups;
}

/** 按章节标题行切分模版正文：开头说明、各章文字、段落定位号所在章节与原文，以及正文中候选所在定位号。 */
function splitTemplateText(templateText) {
  const header = [];
  const chapters = new Map();
  const locatorChapters = new Map();
  const locatorTexts = new Map();
  const candidateLocators = new Map();
  let current = null;
  for (const line of String(templateText || '').split('\n')) {
    const heading = line.match(/^【章节 ([^：】]+)：/);
    if (heading) {
      current = heading[1];
      chapters.set(current, [line]);
      continue;
    }
    if (!current) {
      header.push(line);
      continue;
    }
    chapters.get(current).push(line);
    const locator = line.match(/^(\S+) {2}([\s\S]*)$/);
    if (locator) {
      const loc = locator[1];
      const bodyText = locator[2];
      locatorChapters.set(loc, current);
      locatorTexts.set(loc, bodyText);
      for (const hit of bodyText.matchAll(/〔(c_[0-9a-f]+)(?:：[^〕]*)?〕/g)) {
        candidateLocators.set(hit[1], loc);
      }
    }
  }
  return { header: header.join('\n'), chapters, locatorChapters, locatorTexts, candidateLocators };
}

function sliceTemplateText(parts, chapterIds) {
  return [parts.header, ...chapterIds.map((id) => (parts.chapters.get(id) || []).join('\n'))].join('\n');
}

function sliceCandidates(candidateData, chapterIds) {
  const scope = new Set(chapterIds);
  const candidates = candidateData.candidates.filter((item) => scope.has(item.chapter_id));
  const contextIds = new Set(candidates.map((item) => item.context_id).filter(Boolean));
  return {
    ...candidateData,
    contexts: (candidateData.contexts || []).filter((item) => contextIds.has(item.context_id)),
    candidates,
  };
}

const CANDIDATE_KIND_LABELS = {
  'checkbox-group': '勾选',
  'attachment-slot': '附件',
  'attachment-note': '附件',
};
const POSITION_KIND_LABELS = { choose: '择一', attachment: '附件', table: '规则表' };

/** 一个位置的类型：候选按版式类型，补充位置按 op；同一字段各位置的类型须一致。 */
function locationKind(candidate, position) {
  return candidate ? CANDIDATE_KIND_LABELS[candidate.kind] || '文字' : POSITION_KIND_LABELS[position?.op] || '文字';
}

/** 计算单个最终字段（未拆分字段或附件拆分子项）的一致性签名。 */
function leafFieldIdentity(kind, subject, fillBy, instruction) {
  return JSON.stringify([kind, subject, fillBy, instruction || '']);
}

/** 解析附件拆分子项生效的主体、填写方式和说明（省略时沿用外层字段）。 */
function resolvePartAttributes(field, part) {
  return {
    name: part.name,
    subject: part.subject || field.subject,
    fill_by: part.fill_by || field.fill_by,
    instruction: part.instruction !== undefined ? part.instruction : (field.instruction || ''),
  };
}

/** 按外层字段属性压缩拆分子项，与外层一致的属性省略，避免落盘冗余字段。 */
function buildCompactPart(field, attrs) {
  const next = { name: attrs.name };
  if (attrs.subject && attrs.subject !== field.subject) next.subject = attrs.subject;
  if (attrs.fill_by && attrs.fill_by !== field.fill_by) next.fill_by = attrs.fill_by;
  const outerInst = field.instruction || '';
  if (attrs.instruction !== outerInst) next.instruction = attrs.instruction;
  return next;
}

/** 保证带 parts 的外层容器名不与非规则普通字段或其他容器重名，避免分类展开时报顶层名冲突。 */
function disambiguateSplitContainerNames(fields) {
  const taken = new Set(fields.filter((item) => !Array.isArray(item.parts) && item.fill_by !== 'rule').map((item) => item.name));
  for (const item of fields) {
    if (!Array.isArray(item.parts)) continue;
    let candidate = item.name;
    for (let n = 2; taken.has(candidate); n += 1) {
      candidate = `${item.name}（拆分${n}）`;
    }
    item.name = candidate;
    taken.add(candidate);
  }
}

/**
 * 确保 fill_by=rule 的规则表字段名互不冲突、且不与任何 ai/manual 字段（含附件容器与拆分子项）重名；
 * 发生重名时按表格标题、章节标题或主体确定性补前缀消歧，不生成〔第N组〕冲突项。
 */
function disambiguateRuleFieldNames(fields, resolvePrefix = (field) => field.subject) {
  const taken = new Set();
  const ruleNameCounts = new Map();
  for (const field of fields) {
    if (!Array.isArray(field.parts) && field.fill_by === 'rule') {
      ruleNameCounts.set(field.name, (ruleNameCounts.get(field.name) || 0) + 1);
      continue;
    }
    taken.add(field.name);
    if (Array.isArray(field.parts)) {
      for (const part of field.parts) taken.add(part.name);
    }
  }
  for (const field of fields) {
    if (Array.isArray(field.parts) || field.fill_by !== 'rule') continue;
    const baseName = field.name;
    let candidate = baseName;
    if (taken.has(candidate) || ruleNameCounts.get(baseName) > 1) {
      const prefix = String(resolvePrefix(field) || field.subject || '').trim();
      const prefixed = prefix && !baseName.includes(prefix) ? `${prefix}${baseName}` : `${baseName}（规则表）`;
      candidate = prefixed;
      for (let n = 2; taken.has(candidate); n += 1) {
        candidate = `${prefixed}（${n}）`;
      }
    }
    field.name = candidate;
    taken.add(candidate);
  }
}

/**
 * 合并各组分类：补充位置 id 加组前缀；ai/manual 字段（含附件拆分子项）按一致性签名比对，
 * 同名同属性合并或复用同名，不同时改名为“原名〔第N组〕”并列为冲突交给统稿；
 * fill_by=rule 字段不跨章共享取值，独立合并且按表格/章节/主体确定性消歧，不进入统稿冲突。
 */
function mergeGroupClassifications(fragments, candidateData, textParts = null, items = []) {
  const candidates = new Map(candidateData.candidates.map((item) => [item.candidate_id, item]));
  const fields = [];
  const leafVariants = new Map();
  const takenLeafNames = new Set();
  const ruleBuckets = new Map();
  const splitContainers = new Map();
  const conflicts = new Map();
  const merged = { fields, ignored_candidate_ids: [], positions: [], removals: [], headings: [], repeats: [] };

  const allocateLeafVariant = (origName, identity, groupIndex) => {
    if (!leafVariants.has(origName)) leafVariants.set(origName, []);
    const list = leafVariants.get(origName);
    const same = list.find((item) => item.identity === identity);
    if (same) return { same, name: same.name };
    let name = origName;
    if (list.length || takenLeafNames.has(name)) {
      name = `${origName}〔第${groupIndex}组〕`;
      for (let n = 2; takenLeafNames.has(name); n += 1) name = `${origName}〔第${groupIndex}组之${n}〕`;
      if (!conflicts.has(origName)) conflicts.set(origName, []);
      conflicts.get(origName).push(name);
    }
    takenLeafNames.add(name);
    const variant = { identity, name, topField: null };
    list.push(variant);
    return { same: null, name, variant };
  };

  for (const { index, classification } of fragments) {
    const prefix = `g${index}-`;
    const groupPositions = new Map((classification.positions || []).map((item) => [item.id, item]));
    const mapId = (id) => (groupPositions.has(id) ? `${prefix}${id}` : id);
    merged.positions.push(...(classification.positions || []).map((item) => ({ ...item, id: `${prefix}${item.id}` })));
    merged.ignored_candidate_ids.push(...(classification.ignored_candidate_ids || []).map(mapId));
    merged.removals.push(...(classification.removals || []));
    merged.headings.push(...(classification.headings || []));
    merged.repeats.push(...(classification.repeats || []));
    for (const field of classification.fields || []) {
      const next = { ...field, candidate_ids: field.candidate_ids.map(mapId) };
      const [firstId] = field.candidate_ids;
      const kind = locationKind(candidates.get(firstId), groupPositions.get(firstId));
      if (!Array.isArray(field.parts)) {
        const identity = leafFieldIdentity(kind, next.subject, next.fill_by, next.instruction || '');
        if (next.fill_by === 'rule') {
          const ruleKey = `${field.name}\u0000${identity}`;
          const existingRule = ruleBuckets.get(ruleKey);
          if (existingRule) {
            existingRule.candidate_ids.push(...next.candidate_ids);
            continue;
          }
          const ruleEntry = { ...next, name: field.name };
          ruleBuckets.set(ruleKey, ruleEntry);
          fields.push(ruleEntry);
          continue;
        }
        const allocated = allocateLeafVariant(field.name, identity, index);
        if (allocated.same?.topField) {
          allocated.same.topField.candidate_ids.push(...next.candidate_ids);
          continue;
        }
        const entry = { ...next, name: allocated.name };
        if (allocated.same) allocated.same.topField = entry;
        else allocated.variant.topField = entry;
        fields.push(entry);
        continue;
      }

      const resolvedParts = field.parts.map((part) => {
        const attrs = resolvePartAttributes(next, part);
        const identity = leafFieldIdentity(kind, attrs.subject, attrs.fill_by, attrs.instruction);
        const allocated = allocateLeafVariant(attrs.name, identity, index);
        return buildCompactPart(next, { ...attrs, name: allocated.name });
      });
      const containerKey = JSON.stringify([field.name, kind, next.subject, next.fill_by, next.instruction || '', resolvedParts]);
      const existingContainer = splitContainers.get(containerKey);
      if (existingContainer) {
        existingContainer.candidate_ids.push(...next.candidate_ids);
        continue;
      }
      const containerEntry = { ...next, parts: resolvedParts };
      splitContainers.set(containerKey, containerEntry);
      fields.push(containerEntry);
    }
  }
  disambiguateSplitContainerNames(fields);
  const structureContexts = new Map((candidateData.contexts || []).map((item) => [item.context_id, item]));
  const mergedPositions = new Map(merged.positions.map((item) => [item.id, item]));
  const chapterTitles = new Map(items.map((item) => [item.id, item.title]));
  disambiguateRuleFieldNames(fields, (field) => {
    const [firstId] = field.candidate_ids;
    const cand = candidates.get(firstId);
    const ctx = cand?.context_id ? structureContexts.get(cand.context_id) : null;
    if (ctx?.table_title) return ctx.table_title;
    const pos = mergedPositions.get(firstId);
    const chapterId = cand?.chapter_id || (pos && textParts ? textParts.locatorChapters.get(pos.at) : '');
    return (chapterId ? chapterTitles.get(chapterId) : '') || field.subject;
  });
  return {
    classification: merged,
    conflicts: [...conflicts.entries()].map(([name, renamed]) => ({ name, renamed })),
  };
}

/** 构造补充位置在统稿字段清单中的原句摘要，存在段落原文时一并带上完整句子语境。 */
function formatPositionContext(position, textParts) {
  const anchor = position.text || [position.before, position.after].filter(Boolean).join('…');
  const rawLine = String(textParts.locatorTexts?.get(position.at) || '').trim();
  const snippet = rawLine.length > 160 ? `${rawLine.slice(0, 160)}…` : rawLine;
  if (snippet && snippet !== anchor) {
    return `补充位置 ${position.at}（${snippet}）${anchor ? `：${anchor}` : ''}`;
  }
  return `补充位置 ${position.at}：${anchor}`;
}

/** 构造候选在统稿字段清单中的原句摘要，表格候选附带扫描器已提取的表名、分组和列头结构路径。 */
function formatCandidateContext(candidate, structureContexts, chapterLabel) {
  const rawContext = candidate?.context || '';
  const ctx = candidate?.context_id ? structureContexts.get(candidate.context_id) : null;
  if (!ctx) return rawContext;
  const pathParts = [
    ctx.table_title && ctx.table_title !== chapterLabel ? ctx.table_title : '',
    ctx.group_title || '',
    ctx.column_header || '',
  ].filter(Boolean);
  if (!pathParts.length) return rawContext;
  return rawContext ? `[${pathParts.join(' / ')}] ${rawContext}` : `[${pathParts.join(' / ')}]`;
}

/** 判断顶层普通字段是否为无冲突且已带表名/主体的单表多行清单列（此类列按表独立，不参与跨章合并，无需进入统稿）。 */
function isLockedSingleTableListField(field, candidates, structureContexts, positions, conflictBaseNames) {
  if (Array.isArray(field.parts) || field.fill_by === 'rule') return false;
  if (field.candidate_ids.length < 2) return false;
  if (conflictBaseNames.has(field.name) || /〔第\d+组(之\d+)?〕$/.test(field.name)) return false;
  let tableId = null;
  const rows = new Set();
  const columnHeaders = new Set();
  for (const id of field.candidate_ids) {
    const candidate = candidates.get(id);
    const position = positions.get(id);
    let locTableId = null;
    let locRow = 0;
    if (candidate?.table_id && Number.isInteger(candidate.row_number)) {
      locTableId = candidate.table_id;
      locRow = candidate.row_number;
      const header = candidate.context_id ? String(structureContexts.get(candidate.context_id)?.column_header || '').trim() : '';
      if (header) columnHeaders.add(header);
    } else if (position?.at) {
      const matched = position.at.match(/^(b\d+(?:\.[sxn]\d+)*)\.r(\d+)\./);
      if (matched) {
        locTableId = matched[1];
        locRow = Number(matched[2]);
      }
    }
    if (!locTableId || !locRow || (tableId !== null && tableId !== locTableId)) return false;
    tableId = locTableId;
    rows.add(locRow);
  }
  return rows.size >= 2 && columnHeaders.size > 0 && !columnHeaders.has(field.name.trim());
}

/** 统稿用的紧凑字段清单：按最终落盘字段各列一项（跳过规则表与已锁定的无冲突单表多行清单列），带类型、所在章节、位置数和代表原句。 */
function buildFieldList(classification, candidateData, textParts, items, conflicts = []) {
  const candidates = new Map(candidateData.candidates.map((item) => [item.candidate_id, item]));
  const structureContexts = new Map((candidateData.contexts || []).map((item) => [item.context_id, item]));
  const positions = new Map(classification.positions.map((item) => [item.id, item]));
  const titles = new Map(items.map((item) => [item.id, item.title]));
  const conflictBaseNames = new Set(conflicts.map((item) => item.name));
  const byLeafName = new Map();

  const appendLeaf = (leafName, attrs, kinds, chapters, count, contextItems, partOfTitle) => {
    let entry = byLeafName.get(leafName);
    if (!entry) {
      entry = {
        name: leafName,
        subject: attrs.subject,
        fill_by: attrs.fill_by,
        instruction: attrs.instruction || '',
        kinds: new Set(),
        chapters: new Set(),
        count: 0,
        contextItems: [],
        partOf: new Set(),
      };
      byLeafName.set(leafName, entry);
    }
    for (const kind of kinds) entry.kinds.add(kind);
    for (const chapter of chapters) entry.chapters.add(chapter);
    entry.count += count;
    entry.contextItems.push(...contextItems);
    if (partOfTitle) entry.partOf.add(partOfTitle);
  };

  for (const field of classification.fields) {
    if (!Array.isArray(field.parts) && field.fill_by === 'rule') continue;
    if (isLockedSingleTableListField(field, candidates, structureContexts, positions, conflictBaseNames)) continue;
    const kinds = new Set();
    const chapters = new Set();
    const contextItems = [];
    for (const id of field.candidate_ids) {
      const candidate = candidates.get(id);
      const position = positions.get(id);
      const chapterId = candidate?.chapter_id || (position ? textParts.locatorChapters.get(position.at) : '');
      const chapterLabel = chapterId ? (titles.get(chapterId) || chapterId) : '';
      if (chapterLabel) chapters.add(chapterLabel);
      kinds.add(locationKind(candidate, position));
      const context = candidate
        ? formatCandidateContext(candidate, structureContexts, chapterLabel)
        : (position ? formatPositionContext(position, textParts) : '');
      if (context) contextItems.push({ chapter: chapterLabel, context });
    }
    if (!Array.isArray(field.parts)) {
      appendLeaf(field.name, field, kinds, chapters, field.candidate_ids.length, contextItems, null);
      continue;
    }
    for (const part of field.parts) {
      const attrs = resolvePartAttributes(field, part);
      appendLeaf(attrs.name, attrs, kinds, chapters, field.candidate_ids.length, contextItems, field.name);
    }
  }

  return [...byLeafName.values()].map((entry) => {
    const contexts = [];
    const coveredChapters = new Set();
    for (const { chapter, context } of entry.contextItems) {
      if (contexts.length >= MAX_FIELD_CONTEXTS) break;
      if (chapter && !coveredChapters.has(chapter) && !contexts.includes(context)) {
        coveredChapters.add(chapter);
        contexts.push(context);
      }
    }
    for (const { context } of entry.contextItems) {
      if (contexts.length >= 2 || contexts.length >= MAX_FIELD_CONTEXTS) break;
      if (!contexts.includes(context)) contexts.push(context);
    }
    return {
      name: entry.name,
      subject: entry.subject,
      fill_by: entry.fill_by,
      ...(entry.instruction ? { instruction: entry.instruction } : {}),
      ...(entry.partOf.size ? { part_of: [...entry.partOf] } : {}),
      kind: [...entry.kinds].join('、'),
      chapters: [...entry.chapters],
      count: entry.count,
      contexts,
    };
  });
}

/**
 * 按版式结构裁剪统稿参考模版正文：跳过无待统稿字段的章节与纯清单/规则大表；有待统稿字段的章节保留标题行、开篇前 3 段、
 * 字段前后各 2 段、含待统稿字段表格前后各 3 段及表格全部非字段行（表头/分组/表注），连续同结构的数据行仅保留前 2 行。
 */
function compactTemplateTextForNaming(textParts, classification, activeFieldNames = null) {
  const positions = new Map((classification.positions || []).map((item) => [item.id, item]));
  const activeLocators = new Set();
  for (const field of classification.fields || []) {
    if (!Array.isArray(field.parts) && field.fill_by === 'rule') continue;
    if (activeFieldNames) {
      const hasActive = Array.isArray(field.parts)
        ? (activeFieldNames.has(field.name) || field.parts.some((part) => activeFieldNames.has(part.name)))
        : activeFieldNames.has(field.name);
      if (!hasActive) continue;
    }
    for (const id of field.candidate_ids || []) {
      const loc = textParts.candidateLocators?.get(id) || positions.get(id)?.at;
      if (loc) activeLocators.add(loc);
    }
  }
  const sections = [];
  if (textParts.header) sections.push(textParts.header);
  for (const lines of textParts.chapters.values()) {
    const parsed = lines.map((line, idx) => {
      if (idx === 0) return { idx, line, kind: 'heading', active: false };
      const matched = line.match(/^(\S+) {2}([\s\S]*)$/);
      if (!matched) return { idx, line, kind: 'other', active: false };
      const loc = matched[1];
      const body = matched[2];
      const active = activeLocators.has(loc);
      const tableMatch = loc.match(/^(b\d+(?:\.[sxn]\d+)*)\.r(\d+)\.c(\d+(?:\.\S+)?)$/);
      if (tableMatch) {
        return { idx, line, loc, body, kind: 'table', tableId: tableMatch[1], row: Number(tableMatch[2]), cellKey: tableMatch[3], active };
      }
      return { idx, line, loc, body, kind: 'para', active };
    });
    if (!parsed.some((item) => item.active)) continue;

    const keep = new Set([0]);
    const paraIndices = parsed.filter((item) => item.kind === 'para').map((item) => item.idx);
    for (const pi of paraIndices.slice(0, 3)) keep.add(pi);
    for (let k = 0; k < paraIndices.length; k += 1) {
      if (!parsed[paraIndices[k]].active) continue;
      for (let d = -2; d <= 2; d += 1) {
        if (paraIndices[k + d] !== undefined) keep.add(paraIndices[k + d]);
      }
    }

    const activeTables = new Set(parsed.filter((item) => item.kind === 'table' && item.active).map((item) => item.tableId));
    for (const tableId of activeTables) {
      const tableCells = parsed.filter((item) => item.kind === 'table' && item.tableId === tableId);
      const firstCellIdx = tableCells[0].idx;
      const lastCellIdx = tableCells[tableCells.length - 1].idx;
      for (const pi of paraIndices.filter((i) => i < firstCellIdx).slice(-3)) keep.add(pi);
      for (const pi of paraIndices.filter((i) => i > lastCellIdx).slice(0, 3)) keep.add(pi);

      const rows = [];
      for (const cell of tableCells) {
        if (!rows.length || rows[rows.length - 1].row !== cell.row) rows.push({ row: cell.row, cells: [] });
        rows[rows.length - 1].cells.push(cell);
      }
      let streakSig = null;
      let streakCount = 0;
      for (const row of rows) {
        const hasActive = row.cells.some((cell) => cell.active);
        const sig = hasActive
          ? row.cells.map((cell) => `${cell.cellKey}:${cell.body.replace(/〔c_[0-9a-f]+(?:：[^〕]*)?〕/g, '〔#〕')}`).join('|')
          : null;
        if (sig && sig === streakSig) {
          streakCount += 1;
          if (streakCount > 2) {
            row.omitted = true;
            continue;
          }
        } else {
          streakSig = sig;
          streakCount = sig ? 1 : 0;
        }
        for (const cell of row.cells) keep.add(cell.idx);
      }
      for (let i = 0; i < rows.length; i += 1) {
        if (!rows[i].omitted) continue;
        const anchorIdx = rows[i].cells[0].idx;
        let omittedCount = 0;
        while (i < rows.length && rows[i].omitted) {
          omittedCount += 1;
          i += 1;
        }
        i -= 1;
        parsed[anchorIdx].omittedNote = `  …（同结构表格行已省略 ${omittedCount} 行）`;
      }
    }

    const out = [];
    let skipped = false;
    for (const item of parsed) {
      if (item.omittedNote) {
        skipped = false;
        out.push(item.omittedNote);
        continue;
      }
      if (keep.has(item.idx)) {
        if (skipped) {
          out.push('  …');
          skipped = false;
        }
        out.push(item.line);
      } else if ((item.kind === 'para' || (item.kind === 'table' && !activeTables.has(item.tableId))) && item.line.trim()) {
        skipped = true;
      }
    }
    sections.push(out.join('\n'));
  }
  return sections.join('\n');
}

/** 将分组确认后的分类拆解为按 chapterId 独立的单章分类快照，供边界修正后未变动章节按章复用。 */
function splitClassificationByChapter(classification, chapterIds, candidateData, textParts) {
  const candChapter = new Map(candidateData.candidates.map((item) => [item.candidate_id, item.chapter_id]));
  const posChapter = new Map((classification.positions || []).map((pos) => [pos.id, textParts.locatorChapters.get(pos.at)]));
  const locChapter = (id) => candChapter.get(id) || posChapter.get(id);
  const byChapter = new Map(chapterIds.map((id) => [id, {
    fields: [],
    ignored_candidate_ids: [],
    positions: [],
    removals: [],
    headings: [],
    repeats: [],
  }]));

  for (const pos of classification.positions || []) {
    byChapter.get(posChapter.get(pos.id))?.positions.push({ ...pos });
  }
  for (const rem of classification.removals || []) {
    byChapter.get(textParts.locatorChapters.get(rem.at))?.removals.push({ ...rem });
  }
  for (const heading of classification.headings || []) {
    byChapter.get(heading.chapter_id)?.headings.push({ ...heading });
  }
  for (const rep of classification.repeats || []) {
    const ch = textParts.locatorChapters.get(rep.entries[0]?.from);
    byChapter.get(ch)?.repeats.push({ entries: rep.entries.map((entry) => ({ ...entry })) });
  }
  for (const id of classification.ignored_candidate_ids || []) {
    byChapter.get(locChapter(id))?.ignored_candidate_ids.push(id);
  }
  for (const field of classification.fields || []) {
    const groupedIds = new Map();
    for (const id of field.candidate_ids || []) {
      const ch = locChapter(id);
      if (!byChapter.has(ch)) continue;
      if (!groupedIds.has(ch)) groupedIds.set(ch, []);
      groupedIds.get(ch).push(id);
    }
    for (const [ch, ids] of groupedIds) {
      byChapter.get(ch).fields.push({
        ...field,
        candidate_ids: ids,
        ...(Array.isArray(field.parts) ? { parts: field.parts.map((part) => ({ ...part })) } : {}),
      });
    }
  }
  return byChapter;
}

/** 计算与全局起始块号无关的单章相对扫描指纹（块跨度、相对定位号段落文本与候选序列），用于判定重抽章后章节内容是否未变。 */
function buildChapterScanSignature(chapterId, chapterRange, candidateData, textParts) {
  const startBlock = Number(chapterRange.start_block);
  const blockSpan = Number(chapterRange.end_block) - startBlock;
  const chapterCandidates = candidateData.candidates.filter((item) => item.chapter_id === chapterId);
  const candIndex = new Map(chapterCandidates.map((item, index) => [item.candidate_id, index]));
  const toRelBlock = (text) => text.replace(/^b(\d+)/, (_, num) => `rb${Number(num) - startBlock}`);
  const replaceCandIds = (text) => text.replace(/c_[0-9a-f]+/g, (id) => (candIndex.has(id) ? `#${candIndex.get(id)}` : id));
  const rawLines = textParts.chapters.get(chapterId) || [];
  const normalizedLines = rawLines.map((line, index) => {
    if (index === 0) {
      return line.replace(/(默认标题段：)b(\d+)/, (_, prefix, num) => `${prefix}rb${Number(num) - startBlock}`);
    }
    const matched = line.match(/^(\S+)( {2}[\s\S]*)$/);
    if (!matched) return replaceCandIds(line);
    return `${toRelBlock(matched[1])}${replaceCandIds(matched[2])}`;
  });
  const candidateFeatures = chapterCandidates.map((item) => [
    item.kind,
    item.text || '',
    item.context || '',
    item.row_number || 0,
    item.column_number || 0,
    item.options || null,
  ]);
  return {
    signature: JSON.stringify({ blockSpan, lines: normalizedLines, candidates: candidateFeatures }),
    startBlock,
    candidateIds: chapterCandidates.map((item) => item.candidate_id),
  };
}

/** 将未变动章节的分类快照按新全局起始块偏移量 delta 与新候选 ID 序列原地平移升级。 */
function remapChapterClassification(classification, delta, oldCandidateIds, newCandidateIds) {
  const candMap = new Map(oldCandidateIds.map((oldId, index) => [oldId, newCandidateIds[index]]));
  const shiftLoc = (loc) => loc.replace(/^b(\d+)/, (_, num) => `b${Number(num) + delta}`);
  const mapRef = (id) => candMap.get(id) || id;
  return {
    fields: (classification.fields || []).map((field) => ({
      ...field,
      candidate_ids: field.candidate_ids.map(mapRef),
      ...(Array.isArray(field.parts) ? { parts: field.parts.map((part) => ({ ...part })) } : {}),
    })),
    ignored_candidate_ids: (classification.ignored_candidate_ids || []).map(mapRef),
    positions: (classification.positions || []).map((pos) => ({ ...pos, at: shiftLoc(pos.at) })),
    removals: (classification.removals || []).map((rem) => ({ ...rem, at: shiftLoc(rem.at) })),
    headings: (classification.headings || []).map((heading) => ({
      ...heading,
      at: heading.at === null ? null : shiftLoc(heading.at),
    })),
    repeats: (classification.repeats || []).map((rep) => ({
      entries: rep.entries.map((entry) => ({
        from: shiftLoc(entry.from),
        ...(entry.to ? { to: shiftLoc(entry.to) } : {}),
      })),
    })),
  };
}

/** 将同一原分组内多个复用章节的单章分类快照合回一个分组片段，保持原组内同名同属性字段与补充位置不冲突。 */
function combineChapterClassifications(chapterClassifications) {
  const combined = { fields: [], ignored_candidate_ids: [], positions: [], removals: [], headings: [], repeats: [] };
  const fieldBuckets = new Map();
  for (const item of chapterClassifications) {
    combined.positions.push(...item.positions);
    combined.ignored_candidate_ids.push(...item.ignored_candidate_ids);
    combined.removals.push(...item.removals);
    combined.headings.push(...item.headings);
    combined.repeats.push(...item.repeats);
    for (const field of item.fields) {
      const key = JSON.stringify([field.name, field.subject, field.fill_by, field.instruction || '', field.parts || null]);
      const existing = fieldBuckets.get(key);
      if (existing) {
        existing.candidate_ids.push(...field.candidate_ids);
      } else {
        const copy = { ...field, candidate_ids: [...field.candidate_ids] };
        fieldBuckets.set(key, copy);
        combined.fields.push(copy);
      }
    }
  }
  return combined;
}

const FILL_BY_VALUES = new Set(['ai', 'manual', 'rule']);

/**
 * 按统稿清单修改合并后的分类：同时支持修改普通字段与附件拆分子项（parts）；
 * 处理后同名的字段自动对齐主体和说明（取统稿写明的值，没写时沿用先出现的项），普通同名字段合并 candidate_ids。
 * 校验字段存在、不重复引用、无残留组号、同一附件位内拆分不重名、同名项的类型与填写方式一致。
 */
function applyNamingPlan(classification, plan, fieldList) {
  const errors = [];
  if (!Array.isArray(plan?.changes)) {
    return { classification, errors: ['统稿清单顶层必须是 {"changes":[...]}'] };
  }
  const kinds = new Map(fieldList.map((item) => [item.name, item.kind]));
  const fields = classification.fields.map((item) => ({
    ...item,
    candidate_ids: [...item.candidate_ids],
    ...(Array.isArray(item.parts) ? { parts: item.parts.map((part) => ({ ...part })) } : {}),
  }));

  // 收集可被统稿引用的目标：默认按普通字段 + 拆分子项寻址；若调用方直接把拆分容器名放入清单，也兼容容器级寻址。
  const unitsByName = new Map();
  const splitRecords = [];
  const allUnits = [];
  const lockedListNames = new Set();
  const registerUnit = (unit) => {
    allUnits.push(unit);
    if (!unitsByName.has(unit.name)) unitsByName.set(unit.name, []);
    unitsByName.get(unit.name).push(unit);
  };

  for (const field of fields) {
    if (!Array.isArray(field.parts)) {
      if (field.fill_by === 'rule') continue;
      if (!kinds.has(field.name)) {
        lockedListNames.add(field.name);
        continue;
      }
      registerUnit({
        type: 'field',
        field,
        name: field.name,
        subject: field.subject,
        fill_by: field.fill_by,
        instruction: field.instruction || '',
        kind: kinds.get(field.name) || '文字',
        partsSig: null,
      });
      continue;
    }
    const containerInList = kinds.has(field.name) && !field.parts.some((part) => kinds.has(part.name));
    if (containerInList) {
      registerUnit({
        type: 'container',
        field,
        name: field.name,
        subject: field.subject,
        fill_by: field.fill_by,
        instruction: field.instruction || '',
        kind: kinds.get(field.name) || '附件',
        partsSig: JSON.stringify(field.parts),
      });
      continue;
    }
    const partUnits = field.parts.map((part) => {
      const attrs = resolvePartAttributes(field, part);
      const unit = {
        type: 'part',
        parent: field,
        name: attrs.name,
        subject: attrs.subject,
        fill_by: attrs.fill_by,
        instruction: attrs.instruction,
        kind: kinds.get(attrs.name) || '附件',
        partsSig: null,
        changed: false,
      };
      registerUnit(unit);
      return unit;
    });
    splitRecords.push({ field, partUnits });
  }

  const written = new Map();
  const referenced = new Set();
  const removedFields = new Set();

  plan.changes.forEach((change, index) => {
    const label = `第 ${index + 1} 项`;
    const from = Array.isArray(change?.from) ? change.from.map((name) => String(name || '').trim()) : [];
    const name = String(change?.name || '').trim();
    if (!from.length) errors.push(`${label}缺少 from`);
    if (!name) errors.push(`${label}缺少 name`);
    const sourceGroups = [];
    for (const item of from) {
      if (referenced.has(item)) errors.push(`${label}：字段“${item}”在多项中出现`);
      else if (!unitsByName.has(item)) errors.push(`${label}：清单中没有字段“${item}”`);
      else sourceGroups.push(unitsByName.get(item));
      referenced.add(item);
    }
    const sources = sourceGroups.flat();
    if (!sources.length || !name) return;
    if (new Set(sources.map((item) => item.kind)).size > 1) {
      errors.push(`${label}：${from.join('、')} 的类型不同，不能合成`);
    }
    if (new Set(sources.map((item) => item.partsSig)).size > 1) {
      errors.push(`${label}：${from.join('、')} 的附件拆分不同，不能合成`);
    }
    const pick = (key) => (change[key] !== undefined ? String(change[key]).trim() : sources.find((item) => item[key])?.[key]);
    const fillBy = pick('fill_by');
    if (change.fill_by === undefined && new Set(sources.map((item) => item.fill_by)).size > 1) {
      errors.push(`${label}：${from.join('、')} 的填写方式不同，请写明 fill_by`);
    } else if (!FILL_BY_VALUES.has(fillBy)) {
      errors.push(`${label}：fill_by 只能是 ai、manual 或 rule`);
    } else if (sources.some((item) => item.type === 'part') && fillBy === 'rule') {
      errors.push(`${label}：附件拆分部分的 fill_by 只能是 ai 或 manual`);
    }

    const nextSubject = pick('subject') || sources[0].subject;
    const nextInstruction = pick('instruction') || '';
    const flags = { subject: change.subject !== undefined, instruction: change.instruction !== undefined };

    let primaryTopUnit = null;
    for (const unit of sources) {
      unit.name = name;
      unit.subject = nextSubject;
      unit.fill_by = fillBy;
      unit.instruction = nextInstruction;
      written.set(unit, flags);
      if (unit.type === 'part') {
        unit.changed = true;
        continue;
      }
      if (!primaryTopUnit) {
        primaryTopUnit = unit;
      } else {
        primaryTopUnit.field.candidate_ids.push(...unit.field.candidate_ids);
        removedFields.add(unit.field);
      }
    }
  });

  // 检查同一处附件拆分内各部分是否被改成了重名。
  for (const { field, partUnits } of splitRecords) {
    const seen = new Set();
    const duplicated = new Set();
    for (const unit of partUnits) {
      if (seen.has(unit.name)) duplicated.add(unit.name);
      seen.add(unit.name);
    }
    if (duplicated.size) {
      errors.push(`同一附件位置（${field.name}）的拆分部分不能同名：${[...duplicated].join('、')}`);
    }
  }

  // 处理后同名即同一字段：校验类型、拆分签名和填写方式一致，并统一对齐主体和说明，合并同名普通字段的位置。
  const byFinalName = new Map();
  const reported = new Set();
  for (const unit of allUnits) {
    if (unit.type !== 'part' && removedFields.has(unit.field)) continue;
    const group = byFinalName.get(unit.name);
    if (!group) {
      byFinalName.set(unit.name, { primary: unit, topUnit: unit.type !== 'part' ? unit : null, units: [unit] });
      continue;
    }
    const { primary } = group;
    const mismatch = primary.kind !== unit.kind || primary.partsSig !== unit.partsSig
      ? '类型或附件拆分不同，不能合成，请改用能区分的名称'
      : primary.fill_by !== unit.fill_by ? '填写方式不同，请写在同一项的 from 中并写明 fill_by' : '';
    if (mismatch) {
      if (!reported.has(unit.name)) errors.push(`处理后有多个字段都叫“${unit.name}”，但${mismatch}`);
      reported.add(unit.name);
      continue;
    }
    group.units.push(unit);
    for (const key of ['subject', 'instruction']) {
      if (!written.get(unit)?.[key] || written.get(primary)?.[key]) continue;
      primary[key] = unit[key];
      written.set(primary, { ...written.get(primary), [key]: true });
    }
    if (unit.type !== 'part') {
      if (!group.topUnit) {
        group.topUnit = unit;
      } else {
        group.topUnit.field.candidate_ids.push(...unit.field.candidate_ids);
        removedFields.add(unit.field);
      }
    }
  }

  for (const [finalName] of byFinalName) {
    if (lockedListNames.has(finalName)) {
      errors.push(`处理后的字段名“${finalName}”已被清单表列字段占用，请改用能区分的名称`);
    }
  }

  // 将对齐后的最终属性写回普通字段和有变动的附件拆分子项。
  for (const { primary, units } of byFinalName.values()) {
    for (const unit of units) {
      if (unit.type === 'part') {
        if (unit.name !== primary.name || unit.subject !== primary.subject || unit.fill_by !== primary.fill_by || unit.instruction !== primary.instruction) {
          unit.changed = true;
        }
        unit.name = primary.name;
        unit.subject = primary.subject;
        unit.fill_by = primary.fill_by;
        unit.instruction = primary.instruction;
      } else {
        unit.field.name = primary.name;
        unit.field.subject = primary.subject;
        unit.field.fill_by = primary.fill_by;
        if (primary.instruction) unit.field.instruction = primary.instruction;
        else delete unit.field.instruction;
      }
    }
  }

  for (const { field, partUnits } of splitRecords) {
    if (!partUnits.some((unit) => unit.changed)) continue;
    if (field.instruction && partUnits.some((unit) => !unit.instruction)) {
      delete field.instruction;
    }
    field.parts = partUnits.map((unit) => buildCompactPart(field, unit));
  }

  const next = fields.filter((item) => !removedFields.has(item));
  if (splitRecords.length) disambiguateSplitContainerNames(next);
  disambiguateRuleFieldNames(next);

  const activeNames = [
    ...next.filter((item) => !Array.isArray(item.parts)).map((item) => item.name),
    ...next.filter((item) => Array.isArray(item.parts)).flatMap((item) => [item.name, ...item.parts.map((part) => part.name)]),
  ];
  const grouped = activeNames.filter((name) => /〔第\d+组(之\d+)?〕$/.test(name));
  if (grouped.length) errors.push(`这些字段仍带组号，必须处理：${[...new Set(grouped)].join('、')}`);
  return { classification: { ...classification, fields: next }, errors };
}

function createMaterialFiles(workspaceStore, items) {
  const plan = workspaceStore.loadTechnicalPlan() || {};
  const responseRequirements = String(plan.bidAnalysisTasks?.responseFileRequirements?.content || '').trim();
  const overview = String(plan.projectOverview || '').trim();
  return [
    { path: TEMPLATE_OUTLINE_INPUT_FILE, content: JSON.stringify({ items }, null, 2) },
    ...(responseRequirements ? [{ path: RESPONSE_REQUIREMENTS_FILE, content: responseRequirements }] : []),
    ...(overview ? [{ path: PROJECT_OVERVIEW_FILE, content: overview }] : []),
  ];
}

// 工具绑定当前业务工作区的原件和输出位置；分组时产物写到该组的临时目录，只校验本组章节。
function buildOpenXmlToolOptions({ workspaceStore, openXmlHelperService, items, actions, scope, listBusinessSources, resolveAgentSources }) {
  return {
    openXmlHelperService,
    templateChapters: items,
    actions,
    listBusinessSources: listBusinessSources || (() => workspaceStore.listTenderSourceDocxRelativePaths()),
    resolveAgentSources: resolveAgentSources || ((hint) => workspaceStore.resolveTenderSourceDocxPath(hint)),
    bidTemplateSourcePath: workspaceStore.getBidTemplateSourcePath(),
    bidTemplateSourceRelativePath: workspaceStore.getBidTemplateSourceRelativePath(),
    bidTemplatePath: scope?.templatePath || workspaceStore.getBidTemplatePath(),
    bidTemplateRelativePath: scope?.templateRelativePath || workspaceStore.getBidTemplateRelativePath(),
    bidTemplateFieldsPath: scope?.fieldsPath || workspaceStore.getBidTemplateFieldsPath(),
    bidTemplateFieldsRelativePath: scope?.fieldsRelativePath || workspaceStore.getBidTemplateFieldsRelativePath(),
    ...(scope ? { scopeChapterIds: scope.chapterIds, onConfirmed: scope.onConfirmed } : {}),
  };
}

function groupOutputPaths(workspaceStore, index) {
  const relativeDir = path.posix.join(path.posix.dirname(workspaceStore.getBidTemplateRelativePath()), GROUP_OUTPUT_DIR, `g${index}`);
  const absoluteDir = path.join(path.dirname(workspaceStore.getBidTemplatePath()), GROUP_OUTPUT_DIR, `g${index}`);
  return {
    templateRelativePath: path.posix.join(relativeDir, 'bid-template.docx'),
    fieldsRelativePath: path.posix.join(relativeDir, 'bid-template-fields.json'),
    templatePath: path.join(absoluteDir, 'bid-template.docx'),
    fieldsPath: path.join(absoluteDir, 'bid-template-fields.json'),
  };
}

function parseClassification(content) {
  const issues = [];
  const text = String(content || '').trim();
  if (!text) {
    issues.push({ severity: 'blocking', file: TEMPLATE_CLASSIFICATION_FILE, message: `${TEMPLATE_CLASSIFICATION_FILE} 未生成或内容为空，请写入完整分类 JSON` });
    return { issues };
  }
  let classification;
  try {
    classification = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    issues.push({ severity: 'blocking', file: TEMPLATE_CLASSIFICATION_FILE, message: `${TEMPLATE_CLASSIFICATION_FILE} 不是合法 JSON：${error.message}` });
    return { issues };
  }
  if (!validateClassification(classification)) {
    issues.push(...validateClassification.errors.map((item) => ({
      severity: 'blocking', file: TEMPLATE_CLASSIFICATION_FILE, path: item.instancePath || '/',
      message: `${TEMPLATE_CLASSIFICATION_FILE} 结构无效：${item.instancePath || '/'} ${item.message}`,
    })));
  }
  return { classification, issues };
}

function createRetryPrompt(scoped) {
  return (request) => {
    if (request.kind === 'execution') return null;
    return `请保留当前工作区已有结果，只修复本次提交报告中的问题。必须在当前工作目录根目录中将${scoped ? '本组的' : ''}完整分类写入 ${TEMPLATE_CLASSIFICATION_FILE}，不得改名或另存到其他目录；已有内容用 edit 或 write 修复。全部分类写完后调用 openxml，参数为 {"action":"${APPLY_TEMPLATE_FIELDS_ACTION}","fields_file":"${TEMPLATE_CLASSIFICATION_FILE}"}，${scoped ? '' : '由工具生成 bid-template.docx 和 bid-template-fields.json，不得手工写入最终 Word 或字段清单；'}审阅 ${AGENT_TEMPLATE_PREVIEW_FILE} 无误后调用 {"action":"${CONFIRM_TEMPLATE_FIELDS_ACTION}"} 结束。`;
  };
}

// 只分一组时写入最终 Word 的会话：持久任务，校验分类、Word 和字段清单都已生成。
async function runWritingAgent({ agentService, workspaceStore, openXmlHelperService, items, taskId, title, prompt, files, signal, onActivity, onCheckpoint }) {
  const result = await agentService.runTask({
    task_id: taskId,
    title,
    summary_enabled: false,
    // 模版和字段清单由工具校验并落盘、Agent 审阅效果正文并确认成功后结束，不依赖模型主动标记完成。
    is_final_tool_call: (call) => call.name === 'openxml' && call.arguments?.action === CONFIRM_TEMPLATE_FIELDS_ACTION,
    prompt,
    output_file: TEMPLATE_FIELDS_OUTPUT_FILE,
    prepare_output_files: [TEMPLATE_CLASSIFICATION_FILE],
    files,
    signal,
    persistent_task: {
      task_key: TEMPLATE_EXTRACTION_AGENT_TASK_KEY,
      mode: 'create',
    },
    initial_stage: 'template-extraction',
    initial_stage_index: 0,
    active_tools: TEMPLATE_AGENT_TOOLS,
    diagnosis_editable_files: [workspaceStore.getBidTemplateSourcePath()],
    open_xml_tool: buildOpenXmlToolOptions({
      workspaceStore,
      openXmlHelperService,
      items,
      actions: [APPLY_TEMPLATE_FIELDS_ACTION, CONFIRM_TEMPLATE_FIELDS_ACTION],
    }),
    max_retries: 1,
    onActivity,
    onCheckpoint,
    buildRetryPrompt: createRetryPrompt(false),
    async validateOutput(candidate, meta) {
      const { classification, issues } = parseClassification(await meta.readFile(TEMPLATE_CLASSIFICATION_FILE));
      if (!workspaceStore.hasBidTemplate()) {
        issues.push({ severity: 'blocking', file: 'bid-template.docx',
          message: `bid-template.docx 和 ${TEMPLATE_FIELDS_OUTPUT_FILE} 尚未同时生成，请通过 openxml 的 apply-template-fields 生成` });
      }
      let payload;
      const outputContent = String(candidate.output_content || '').trim();
      if (!outputContent) {
        issues.push({ severity: 'blocking', file: TEMPLATE_FIELDS_OUTPUT_FILE,
          message: `${TEMPLATE_FIELDS_OUTPUT_FILE} 未生成或内容为空，请通过 openxml 的 apply-template-fields 生成` });
      } else {
        try {
          payload = JSON.parse(outputContent);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          issues.push({ severity: 'blocking', file: TEMPLATE_FIELDS_OUTPUT_FILE,
            message: `${TEMPLATE_FIELDS_OUTPUT_FILE} 不是合法 JSON：${error.message}` });
        }
        if (payload !== undefined) {
          if (payload?.version !== TEMPLATE_FIELDS_VERSION) issues.push({ severity: 'blocking', file: TEMPLATE_FIELDS_OUTPUT_FILE,
            path: '/version', message: `${TEMPLATE_FIELDS_OUTPUT_FILE} 的 version 必须为 ${TEMPLATE_FIELDS_VERSION}` });
          if (!Array.isArray(payload?.fields)) issues.push({ severity: 'blocking', file: TEMPLATE_FIELDS_OUTPUT_FILE,
            path: '/fields', message: `${TEMPLATE_FIELDS_OUTPUT_FILE} 的 fields 必须为数组` });
        }
      }
      return {
        value: issues.length ? null : { field_count: payload.fields.length, boundary_issues: classification.boundary_issues || [] },
        issues,
      };
    },
  });
  return {
    task_id: result.task_id,
    session_id: result.session_id,
    field_count: result.validation_result.field_count,
    boundary_issues: result.validation_result.boundary_issues,
  };
}

// 分组子会话：临时会话，产物写到本组临时目录；确认后的分类文件即本组结果。
async function runGroupAgent({ agentService, workspaceStore, openXmlHelperService, items, taskId, group, groupCount, prompt, workspaceInstructions, files, signal, onActivity }) {
  let confirmedContent = null;
  const paths = groupOutputPaths(workspaceStore, group.index);
  const result = await agentService.runTask({
    task_id: `${taskId}-g${group.index}`,
    title: `投标模版分类（第 ${group.index}/${groupCount} 组）`,
    primary_session: false,
    // 任一组失败即整体失败、取消其他组，由持有共享底稿的父步骤统一诊断，避免多组并发修改同一底稿。
    failure_handled_by_parent: true,
    delegate_diagnosis_to_parent: true,
    summary_enabled: false,
    is_final_tool_call: (call) => call.name === 'openxml' && call.arguments?.action === CONFIRM_TEMPLATE_FIELDS_ACTION,
    prompt,
    workspace_instructions: workspaceInstructions,
    output_file: TEMPLATE_CLASSIFICATION_FILE,
    prepare_output_files: [TEMPLATE_CLASSIFICATION_FILE],
    files,
    signal,
    active_tools: TEMPLATE_AGENT_TOOLS,
    diagnosis_editable_files: [workspaceStore.getBidTemplateSourcePath()],
    open_xml_tool: buildOpenXmlToolOptions({
      workspaceStore,
      openXmlHelperService,
      items,
      actions: [APPLY_TEMPLATE_FIELDS_ACTION, CONFIRM_TEMPLATE_FIELDS_ACTION],
      scope: {
        ...paths,
        chapterIds: group.chapters.map((item) => item.id),
        onConfirmed: (content) => { confirmedContent = content; },
      },
    }),
    max_retries: 1,
    onActivity,
    buildRetryPrompt: createRetryPrompt(true),
    async validateOutput(candidate) {
      const { classification, issues } = parseClassification(candidate.output_content);
      if (!issues.length && confirmedContent !== candidate.output_content) {
        issues.push({ severity: 'blocking', file: TEMPLATE_CLASSIFICATION_FILE,
          message: `${TEMPLATE_CLASSIFICATION_FILE} 尚未按当前内容应用并确认，请调用 apply-template-fields，审阅 ${AGENT_TEMPLATE_PREVIEW_FILE} 后调用 confirm-template-fields` });
      }
      return { value: issues.length ? null : classification, issues };
    },
  });
  return { index: group.index, classification: result.validation_result };
}

/**
 * 多组时的统稿：一次请求得到统稿清单，程序按清单修改合并后的分类；清单不能执行时把错误交回模型修正一次，
 * 仍不能执行时重新请求一轮（同样带一次修正）。流式接收思考或输出分片期间按固定间隔刷新步骤心跳。
 */
async function runNamingStep({ aiService, classification, fieldList, conflicts, groupCount, chapterCount, templateText, signal, onHeartbeat }) {
  const prompt = createNamingPrompt({
    groupCount,
    chapterCount,
    fieldListJson: fieldList.map((item) => JSON.stringify(item)).join('\n'),
    conflicts,
    templateText,
  });
  let applied = null;
  let lastHeartbeatAt = 0;
  const activity = onHeartbeat ? {
    onResponse() {
      const now = Date.now();
      if (now - lastHeartbeatAt < NAMING_HEARTBEAT_INTERVAL_MS) return;
      lastHeartbeatAt = now;
      onHeartbeat();
    },
  } : null;
  await runWithAiRequestActivity(activity, () => aiService.collectJsonResponse({
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_object' },
    logTitle: '投标模版统稿',
    progressLabel: '投标模版统稿',
    failureMessage: '统一投标模版跨章字段命名失败',
    max_retries: 1,
    signal,
    validator(plan) {
      const result = applyNamingPlan(classification, plan, fieldList);
      if (result.errors.length) throw new Error(result.errors.join('\n'));
      applied = result.classification;
    },
    repairMessagesBuilder: ({ invalidContent, issues }) => [
      { role: 'user', content: prompt },
      { role: 'assistant', content: String(invalidContent || '') },
      { role: 'user', content: `上面的统稿清单不能执行：\n${issues.join('\n')}\n请修正后重新输出完整的统稿清单 JSON，不要其他文字。` },
    ],
  }));
  return applied;
}

/** 条目缺原文位置或分类发现边界错误时，由临时 Agent 定位并抽章；成功以章节范围文件存在为准。 */
async function runLocateAgent({ agentService, workspaceStore, openXmlHelperService, items, taskId, files, issues, signal, onActivity, listBusinessSources, resolveAgentSources }) {
  const activeListSources = listBusinessSources || (() => workspaceStore.listTenderSourceDocxRelativePaths());
  const blocks = await readTenderBlockOutline({
    openXmlHelperService,
    sources: activeListSources(),
    signal,
  });
  const locateFiles = [...files, { path: AGENT_BLOCKS_FILE, content: blocks.text }];
  const chaptersPath = chapterRangesPath(workspaceStore);
  await agentService.runTask({
    task_id: `${taskId}-locate`,
    title: '投标模版抽章',
    primary_session: false,
    failure_handled_by_parent: true,
    // 抽章失败时统一交由外层抽章步骤创建并修复招标 Word 工作副本，避免内层误改尚未生成的底稿。
    delegate_diagnosis_to_parent: true,
    summary_enabled: false,
    is_final_tool_call: (call) => call.name === 'openxml' && call.arguments?.action === EXTRACT_CHAPTERS_ACTION,
    prompt: createLocatePrompt({ issues, files: locateFiles }),
    output_file: LOCATE_NOTE_FILE,
    files: locateFiles,
    signal,
    active_tools: TEMPLATE_AGENT_TOOLS,
    open_xml_tool: buildOpenXmlToolOptions({
      workspaceStore,
      openXmlHelperService,
      items,
      actions: [LIST_BLOCKS_ACTION, EXTRACT_CHAPTERS_ACTION],
      listBusinessSources: activeListSources,
      resolveAgentSources,
    }),
    max_retries: 1,
    onActivity,
    buildRetryPrompt: (request) => (request.kind === 'execution'
      ? null
      : `投标模版章节尚未抽取成功。请按 ${TEMPLATE_OUTLINE_INPUT_FILE} 的全部目录调用 openxml 的 ${EXTRACT_CHAPTERS_ACTION}，成功后任务自动结束。`),
    validateOutput() {
      const issueList = fs.existsSync(chaptersPath) ? [] : [{ severity: 'blocking', file: 'bid-template-source.docx',
        message: `投标模版章节尚未抽取，请调用 openxml 的 ${EXTRACT_CHAPTERS_ACTION}` }];
      return { value: issueList.length ? null : true, issues: issueList };
    },
  });
}

function chapterRangesPath(workspaceStore) {
  const parsed = path.parse(workspaceStore.getBidTemplateSourcePath());
  return path.join(parsed.dir, `${parsed.name}.chapters.json`);
}

/** 读取当前模版源文档边车 .chapters.json 中的各章顶层块区间。 */
function readChapterRangesMap(workspaceStore) {
  const payload = JSON.parse(fs.readFileSync(chapterRangesPath(workspaceStore), 'utf8'));
  return new Map((payload.chapters || []).map((chapter) => [chapter.id, chapter]));
}

// ---------------------------------------------------------------------------
// 任务入口
// ---------------------------------------------------------------------------

/**
 * 按已确认目录提取投标模版：程序抽章扫描（缺原文位置时由 Agent 定位抽章），按章节分组并发分类，
 * 多组时合并后由统稿清单统一跨章命名、程序写入 Word；候选少时只分一组，由一个 Agent 分类并写入。
 * 分类发现抽章边界错误时修正边界并重新分类一次。
 */
async function runTemplateExtractionTask({
  agentService,
  aiService,
  workspaceStore,
  openXmlHelperService,
  taskId,
  items,
  signal,
  onActivity,
  onCheckpoint,
  onStep,
}) {
  const sourcePaths = workspaceStore.listTenderSourceDocxRelativePaths();
  if (!sourcePaths.length) {
    return { status: 'skipped', field_count: 0 };
  }
  const step = (index, message) => {
    try { onStep?.({ step: index, total: TEMPLATE_STEP_TOTAL, message }); } catch {}
  };
  const materials = createMaterialFiles(workspaceStore, items);
  const maxGroups = Math.max(1, Number(aiService?.getTextQueueStatus?.()?.limit) || 1);
  const common = { agentService, workspaceStore, openXmlHelperService, items, taskId, signal, onActivity };
  const templateDir = path.dirname(workspaceStore.getBidTemplatePath());
  const groupRoot = path.join(templateDir, GROUP_OUTPUT_DIR);
  const workSourcesDir = path.join(templateDir, 'bid-template-work-sources');
  const finalClassificationPath = path.join(templateDir, 'bid-template-final-classification.json');
  let workSourceRelPaths = null;
  let workSourceAbsPaths = [];
  const ensureWorkSourceCopies = () => {
    if (workSourceRelPaths) return { relPaths: workSourceRelPaths, absPaths: workSourceAbsPaths };
    fs.mkdirSync(workSourcesDir, { recursive: true });
    workSourceRelPaths = [];
    workSourceAbsPaths = [];
    const workspaceRoot = path.dirname(templateDir);
    for (const rel of sourcePaths) {
      const absSrc = path.resolve(workspaceRoot, rel);
      const destAbs = path.join(workSourcesDir, path.basename(absSrc));
      copyFileToWorkspaceSync(absSrc, destAbs);
      workSourceAbsPaths.push(destAbs);
      workSourceRelPaths.push(path.relative(workspaceRoot, destAbs).replace(/\\/g, '/'));
    }
    return { relPaths: workSourceRelPaths, absPaths: workSourceAbsPaths };
  };
  // 统一读取当前有效来源列表（诊断建立工作副本后优先使用工作副本，不改动用户原件）。
  const listActiveSources = () => workSourceRelPaths || sourcePaths;
  // 按与 resolveTenderSourceDocxPath 一致的口径解析来源，始终返回路径数组。
  const resolveActiveSources = (sourceHint) => {
    if (!workSourceRelPaths) return workspaceStore.resolveTenderSourceDocxPath(sourceHint);
    const hint = String(sourceHint || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!hint || hint === '招标原件') return workSourceRelPaths;
    const fileName = path.posix.basename(hint);
    if (!fileName || fileName === '招标原件') return workSourceRelPaths;
    const matched = workSourceRelPaths.find((item) => path.posix.basename(item) === fileName || item === hint);
    return matched ? [matched] : [];
  };
  const notifyDiagnosis = (message) => onActivity?.({ message, visible: true });
  const sharedGroupContext = createGroupSharedInstructions(materials);
  const chapterOrder = new Map(items.map((item, index) => [item.id, index]));
  let boundaryIssues = [];
  let previousRoundState = null;
  let result;
  let writtenByAgent = false;

  try {
    for (let round = 0; round < 2; round += 1) {
      step(1, round ? '修正章节边界并重新识别待填位置' : '抽取章节并识别待填位置');
      // 旧产物会让抽章和写入校验误判完成，每轮先清掉。
      workspaceStore.clearBidTemplate();
      const runExtractChapters = async () => {
        if (!boundaryIssues.length && hasAllSources(items)) {
          await extractTemplateChapters({
            openXmlHelperService,
            businessSources: listActiveSources(),
            resolveAgentSources: resolveActiveSources,
            templateChapters: items,
            chapters: chaptersFromItems(items),
            output: workspaceStore.getBidTemplateSourceRelativePath(),
            signal,
          });
        } else {
          await runLocateAgent({
            ...common,
            files: materials,
            issues: boundaryIssues,
            listBusinessSources: listActiveSources,
            resolveAgentSources: resolveActiveSources,
          });
        }
      };
      if (typeof agentService.runStepWithDiagnosis === 'function') {
        await agentService.runStepWithDiagnosis({
          title: '投标模版提取',
          stage: '抽取章节',
          goal: '从招标 Word 原件抽出已确认目录章节，生成模版底稿',
          work: runExtractChapters,
          getEditableFiles: () => ensureWorkSourceCopies().absPaths,
          signal,
          notify: notifyDiagnosis,
        });
      } else {
        await runExtractChapters();
      }
      // 抽章与扫描分开包装，扫描失败修复底稿后直接重扫，不再重新抽章覆盖底稿。
      const runScanTemplateFields = () => scanTemplateFields({
        openXmlHelperService,
        input: workspaceStore.getBidTemplateSourceRelativePath(),
        signal,
      });
      const { candidateData, templateText } = typeof agentService.runStepWithDiagnosis === 'function'
        ? await agentService.runStepWithDiagnosis({
          title: '投标模版提取',
          stage: '扫描待填位置',
          goal: '扫描已抽出的模版底稿，识别待填候选位置与正文文本',
          work: runScanTemplateFields,
          getEditableFiles: () => (fs.existsSync(workspaceStore.getBidTemplateSourcePath()) ? [workspaceStore.getBidTemplateSourcePath()] : []),
          signal,
          notify: notifyDiagnosis,
        })
        : await runScanTemplateFields();
      const textParts = splitTemplateText(templateText);
      const chapterRanges = readChapterRangesMap(workspaceStore);
      const currentSnapshots = new Map();
      for (const item of items) {
        const range = chapterRanges.get(item.id);
        if (range) {
          currentSnapshots.set(item.id, buildChapterScanSignature(item.id, range, candidateData, textParts));
        }
      }

      // 边界修正第 2 轮：未报边界问题且重抽扫描后相对结构完全未变的章节，平移块号与候选直接复用，只重跑变动章节。
      const reusedFragments = [];
      const reusedChapterIds = new Set();
      if (round > 0 && previousRoundState) {
        for (const prevGroup of previousRoundState.groups) {
          const keptClassifications = [];
          const keptChapterIds = [];
          for (const ch of prevGroup.chapters) {
            if (previousRoundState.issueChapterIds.has(ch.id)) continue;
            const prevClassification = previousRoundState.chapterClassifications.get(ch.id);
            const prevSnap = previousRoundState.chapterSnapshots.get(ch.id);
            const nextSnap = currentSnapshots.get(ch.id);
            if (!prevClassification || !prevSnap || !nextSnap || prevSnap.signature !== nextSnap.signature) continue;
            keptClassifications.push(remapChapterClassification(
              prevClassification,
              nextSnap.startBlock - prevSnap.startBlock,
              prevSnap.candidateIds,
              nextSnap.candidateIds,
            ));
            keptChapterIds.push(ch.id);
            reusedChapterIds.add(ch.id);
          }
          if (keptClassifications.length) {
            reusedFragments.push({
              firstOrder: chapterOrder.get(keptChapterIds[0]),
              chapterIds: keptChapterIds,
              classification: combineChapterClassifications(keptClassifications),
            });
          }
        }
      }

      const targetItems = reusedChapterIds.size
        ? items.filter((item) => !reusedChapterIds.has(item.id))
        : items;
      const targetScope = new Set(targetItems.map((item) => item.id));
      const targetCandidates = reusedChapterIds.size
        ? candidateData.candidates.filter((item) => targetScope.has(item.chapter_id))
        : candidateData.candidates;
      const groups = targetItems.length
        ? splitTemplateGroups(targetItems, targetCandidates, maxGroups)
          .map((chapters, index) => ({ index: index + 1, chapters }))
        : [];

      if (!reusedChapterIds.size && groups.length === 1) {
        const fullFiles = [
          ...materials,
          { path: AGENT_TEMPLATE_TEXT_FILE, content: templateText },
          { path: AGENT_FIELD_CANDIDATES_FILE, content: `${JSON.stringify(candidateData, null, 2)}\n` },
        ];
        step(2, `识别到 ${candidateData.candidates.length} 个待填位置，正在分类`);
        result = await runWritingAgent({
          ...common,
          title: '投标模版提取',
          prompt: createSinglePrompt({ files: fullFiles, templateText, candidateJson: JSON.stringify(candidateData) }),
          files: fullFiles,
          onCheckpoint,
        });
        writtenByAgent = true;
        boundaryIssues = round === 0 ? result.boundary_issues : [];
        if (boundaryIssues.length) continue;
        break;
      }

      // 多组（或含复用章节局部重跑）时统稿由程序完成，不建持久 Session；清掉上次提取留下的会话。
      agentService.deletePersistentTask(TEMPLATE_EXTRACTION_AGENT_TASK_KEY);
      const completedFragments = new Map();
      if (!groups.length) {
        step(2, `章节内容未变化，直接复用全部 ${reusedChapterIds.size} 章分类`);
      } else {
        step(
          2,
          reusedChapterIds.size
            ? `已复用 ${reusedChapterIds.size} 章未变动分类，重跑 ${targetItems.length} 章（分 ${groups.length} 组）`
            : `识别到 ${candidateData.candidates.length} 个待填位置，分 ${groups.length} 组并发分类`,
        );
        const groupGuidance = new Map();
        const groupDiagnoses = [];
        let pendingGroupBackups = null;
        try {
          while (completedFragments.size < groups.length) {
            const remainingGroups = groups.filter((group) => !completedFragments.has(group.index));
            const controller = new AbortController();
            const groupSignal = AbortSignal.any([signal, controller.signal].filter(Boolean));
            let firstFailure = null;
            const settled = await Promise.allSettled(remainingGroups.map(async (group) => {
              const chapterIds = group.chapters.map((item) => item.id);
              const groupText = sliceTemplateText(textParts, chapterIds);
              const groupCandidates = sliceCandidates(candidateData, chapterIds);
              const files = [
                ...materials,
                { path: GROUP_TEMPLATE_TEXT_FILE, content: groupText },
                { path: AGENT_FIELD_CANDIDATES_FILE, content: `${JSON.stringify(groupCandidates, null, 2)}\n` },
              ];
              const basePrompt = createGroupPrompt({
                group,
                groupCount: groups.length,
                chapterCount: items.length,
                templateText: groupText,
                candidateJson: JSON.stringify(groupCandidates),
                inlinedNames: sharedGroupContext.inlinedNames,
              });
              const priorDiagnosis = groupGuidance.get(group.index);
              const groupPrompt = priorDiagnosis
                ? `上一次本组分类未通过，诊断结论如下：\n- 原因：${priorDiagnosis.cause}\n- 处理说明：${priorDiagnosis.guidance}\n本次为重新发起的全新会话，工作区已重置，请按上述说明完整写出本组分类文件并通过校验。\n\n${basePrompt}`
                : basePrompt;
              try {
                const fragment = await runGroupAgent({
                  ...common,
                  signal: groupSignal,
                  group,
                  groupCount: groups.length,
                  files,
                  prompt: groupPrompt,
                  workspaceInstructions: sharedGroupContext.instructions,
                });
                groupGuidance.delete(group.index);
                completedFragments.set(group.index, fragment);
                step(2, `分组分类：已完成 ${completedFragments.size}/${groups.length} 组`);
                return fragment;
              } catch (error) {
                if (!firstFailure && !groupSignal.aborted) {
                  firstFailure = { group, error };
                  controller.abort(error);
                }
                throw error;
              }
            }));
            const rejected = settled.find((item) => item.status === 'rejected');
            if (!rejected) {
              pendingGroupBackups?.cleanup();
              pendingGroupBackups = null;
              break;
            }
            const rawError = firstFailure?.error || rejected.reason;
            const failedGroupIndex = firstFailure?.group?.index;
            if (pendingGroupBackups) {
              const backups = pendingGroupBackups;
              pendingGroupBackups = null;
              backups.restore();
              if (groupDiagnoses.length > 0) {
                groupDiagnoses[groupDiagnoses.length - 1].retryError = rawError?.message || String(rawError);
              }
            }
            if (shouldSkipDiagnosis(rawError, signal) || typeof agentService.diagnoseFailure !== 'function') {
              const wrapped = new Error(failedGroupIndex ? `第 ${failedGroupIndex} 组分类失败：${rawError?.message || String(rawError)}` : (rawError?.message || String(rawError)));
              if (rawError?.code) wrapped.code = rawError.code;
              throw wrapped;
            }
            // 并行分组已全部停止，先保留分组现场与共享底稿交给父步骤统一诊断。
            const diagContext = rawError?.diagnosisContext || {};
            const outcome = await agentService.diagnoseFailure({
              mode: 'program_failure',
              title: '投标模版提取',
              stage: failedGroupIndex ? `分组分类（第 ${failedGroupIndex}/${groups.length} 组）` : '分组分类',
              goal: '所有分组均通过 apply-template-fields 试写校验并完成分类确认',
              progress: `已完成 ${completedFragments.size}/${groups.length} 组`,
              error: rawError,
              record: diagContext.record || '',
              extraSummary: '如果共享底稿本身无异常、只是该分组分类写法有误，可选 guide 并写明具体处理说明；程序会保留已完成分组，重新启动该失败分组的全新会话按说明写出完整分类文件。',
              toolCall: diagContext.toolName
                ? {
                  name: diagContext.toolName,
                  params: diagContext.params,
                  consecutiveFailures: diagContext.consecutiveFailures,
                  sameErrorFailures: diagContext.sameErrorFailures,
                  recentErrors: diagContext.recentErrors,
                }
                : null,
              workspaceDir: diagContext.workspaceDir || '',
              sessionFile: diagContext.sessionFile || '',
              readOnlyPaths: [groupRoot].filter(p => fs.existsSync(p)),
              editableFiles: fs.existsSync(workspaceStore.getBidTemplateSourcePath()) ? [workspaceStore.getBidTemplateSourcePath()] : [],
              allowGuide: true,
              allowRetry: fs.existsSync(workspaceStore.getBidTemplateSourcePath()),
              diagnoses: groupDiagnoses,
              maxAttempts: STALL_DIAGNOSIS_LIMIT,
              signal,
              notify: notifyDiagnosis,
            });
            if (outcome.skipped) {
              const wrapped = new Error(failedGroupIndex ? `第 ${failedGroupIndex} 组分类失败：${rawError?.message || String(rawError)}` : (rawError?.message || String(rawError)));
              if (rawError?.code) wrapped.code = rawError.code;
              throw wrapped;
            }
            if (outcome.action === 'retry') {
              if (failedGroupIndex && outcome.diagnosis?.guidance) {
                groupGuidance.set(failedGroupIndex, outcome.diagnosis);
              }
              pendingGroupBackups = outcome.backups;
              continue;
            }
            if (outcome.action === 'guide') {
              if (failedGroupIndex && outcome.diagnosis?.guidance) {
                groupGuidance.set(failedGroupIndex, outcome.diagnosis);
              }
              continue;
            }
            throw outcome.error || rawError;
          }
        } finally {
          if (pendingGroupBackups) {
            const backups = pendingGroupBackups;
            pendingGroupBackups = null;
            backups.restore();
          }
          fs.rmSync(groupRoot, { recursive: true, force: true });
        }
      }

      const rerunFragments = groups.map((group) => ({
        firstOrder: chapterOrder.get(group.chapters[0].id),
        chapterIds: group.chapters.map((ch) => ch.id),
        classification: completedFragments.get(group.index).classification,
      }));
      const fragments = [...reusedFragments, ...rerunFragments]
        .sort((left, right) => left.firstOrder - right.firstOrder)
        .map((entry, idx) => ({ index: idx + 1, classification: entry.classification }));

      const issues = rerunFragments.flatMap((item) => item.classification.boundary_issues || []);
      if (issues.length && round === 0) {
        const chapterClassifications = new Map();
        for (const group of groups) {
          const perChapter = splitClassificationByChapter(
            completedFragments.get(group.index).classification,
            group.chapters.map((ch) => ch.id),
            candidateData,
            textParts,
          );
          for (const [chId, cls] of perChapter) chapterClassifications.set(chId, cls);
        }
        previousRoundState = {
          groups,
          chapterClassifications,
          chapterSnapshots: currentSnapshots,
          issueChapterIds: new Set(issues.map((item) => item.chapter_id)),
        };
        boundaryIssues = issues;
        continue;
      }
      if (issues.length) onActivity?.({ message: `修正边界后仍有章节边界问题，按当前抽章继续：${issues.map((item) => item.problem).join('；')}` });

      step(3, '统一跨章字段命名');
      const { classification, conflicts } = mergeGroupClassifications(fragments, candidateData, textParts, items);
      const fieldList = buildFieldList(classification, candidateData, textParts, items, conflicts);
      const activeFieldNames = new Set(fieldList.map((item) => item.name));
      const finalClassification = fieldList.length > 1 || conflicts.length > 0
        ? await runNamingStep({
          aiService,
          classification,
          fieldList,
          conflicts,
          groupCount: fragments.length,
          chapterCount: items.length,
          templateText: compactTemplateTextForNaming(textParts, classification, activeFieldNames),
          signal,
          onHeartbeat: () => step(3, '统一跨章字段命名'),
        })
        : classification;
      step(3, '写入投标模版');
      fs.mkdirSync(templateDir, { recursive: true });
      fs.writeFileSync(finalClassificationPath, `${JSON.stringify(finalClassification, null, 2)}\n`, 'utf8');
      const writeFinalTemplate = () => applyTemplateClassification({
        openXmlHelperService,
        selections: JSON.parse(fs.readFileSync(finalClassificationPath, 'utf8')),
        input: workspaceStore.getBidTemplateSourceRelativePath(),
        output: workspaceStore.getBidTemplateRelativePath(),
        fieldsOutput: workspaceStore.getBidTemplateFieldsRelativePath(),
        signal,
      });
      if (typeof agentService.runStepWithDiagnosis === 'function') {
        await agentService.runStepWithDiagnosis({
          title: '投标模版提取',
          stage: '写入最终投标模版',
          goal: '按统稿后的完整分类将全部字段写入最终投标模版 Word 与字段清单',
          work: writeFinalTemplate,
          getEditableFiles: () => [
            finalClassificationPath,
            workspaceStore.getBidTemplateSourcePath(),
          ].filter((filePath) => fs.existsSync(filePath)),
          signal,
          notify: notifyDiagnosis,
        });
      } else {
        await writeFinalTemplate();
      }
      if (!workspaceStore.hasBidTemplate()) throw new Error('助手没有同时写出投标模版和字段清单');
      const payload = JSON.parse(fs.readFileSync(workspaceStore.getBidTemplateFieldsPath(), 'utf8'));
      result = { field_count: Array.isArray(payload?.fields) ? payload.fields.length : 0 };
      break;
    }
  } finally {
    fs.rmSync(finalClassificationPath, { force: true });
    fs.rmSync(groupRoot, { recursive: true, force: true });
    fs.rmSync(workSourcesDir, { recursive: true, force: true });
  }

  // 只有一组时由持久 Session 写入，标记其完成；多组时没有持久 Session。
  if (writtenByAgent) {
    agentService.updatePersistentTask(TEMPLATE_EXTRACTION_AGENT_TASK_KEY, {
      status: 'success',
      phase: 'completed',
      agent_connection: 'idle',
      error: null,
      completed_at: new Date().toISOString(),
    });
  }
  return {
    status: 'success',
    task_id: result.task_id,
    session_id: result.session_id,
    field_count: result.field_count,
  };
}

module.exports = {
  TEMPLATE_FIELDS_OUTPUT_FILE,
  runTemplateExtractionTask,
  // 供定向检查使用的纯函数。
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
};
