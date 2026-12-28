const fs = require('node:fs');
const AdmZip = require('adm-zip');
const cheerio = require('cheerio');
const { numberMarkdownLines } = require('../utils/markdownLineView.cjs');
const { buildBidSectionContextHint } = require('../utils/bidSectionContext.cjs');
const { AGENT_BLOCKS_FILE, readTenderBlockOutline } = require('./pi/piOpenXmlTool.cjs');
const {
  APPENDIX_SPEC_CONTENT_MODES,
  collectOutlineLeaves,
  isAutoFillTemplateMode,
  isHtmlBodyMode,
  numberOutline,
} = require('./technicalPlanOutline.cjs');

// 完整投标文件和商务标独立成册的一级目录依据：招标文件格式章节，或找不到格式章节时的响应文件要求。
const FORMAT_TEMPLATE_BASIS = 'format-template';
const RESPONSE_REQUIREMENTS_BASIS = 'response-requirements';
const OUTLINE_BASES = [FORMAT_TEMPLATE_BASIS, RESPONSE_REQUIREMENTS_BASIS];
const MARKDOWN_STRUCTURE_FILE = '招标原文（带行号）.md';
// 原文位置和“中标后使用”只在一级目录确认阶段使用，进入后续阶段前去掉。
const SELECTION_ONLY_FIELDS = ['source', 'post_award'];
// 标题核对取条目起始位置后的前几个非空块，兼容标题前有独立附件号、格式编号以及封面顶部“正本（副本）/项目编号/项目名称”等多段前置标注的版式。
const TITLE_CHECK_UNIT_COUNT = 6;
const EXCERPT_CHARS = 60;
const BUSINESS_DEFAULT_CONTENT_MODES = new Set([
  'template-fill',
  'bid-letter',
  'policy-declaration',
  'product-config-list',
  'priced-boq',
  'bid-opening-summary',
  'itemized-pricing',
  'energy-eco-list',
  'rule-page',
  'directory-generate',
  'manual-fill',
]);
// 投标书/投标函的判断口径：生成和调整目录提示词共用。
const BID_LETTER_RULE = '“投标书/投标函”（content_mode=bid-letter）指投标人向采购人或代理机构正式提交投标报价、工期/交货期、投标有效期及法定响应承诺的独立函件章节（如投标书、投标函、响应函、报价函、磋商响应函等，含其附带的投标函附录），不要归为 template-fill 或 bid-opening-summary。';
// 政策类声明函的判断口径：生成和调整目录提示词共用。
const POLICY_DECLARATION_RULE = '“政策类声明函”（content_mode=policy-declaration）指政府采购政策扶持类的企业性质与规模专项声明或证明章节，专门涵盖中小企业声明函（中小微企业声明函）、残疾人福利性单位声明函、监狱企业证明文件/声明函（含三者独立成节或合并在同一叶子节点的情形），不要归为 template-fill。无重大违法记录声明、非联合体投标声明、履约承诺函、保密承诺书等常规资格与商务声明仍归为 template-fill。';
// 投标产品配置清单的判断口径：生成和调整目录提示词共用。
const PRODUCT_CONFIG_LIST_RULE = '“投标产品配置清单”（content_mode=product-config-list）指不含单价与合价金额分解、专门填列所投货物/设备名称、品牌、规格型号、制造商/产地、数量、单位及详细技术配置参数的清单章节（如投标产品配置清单、货物技术参数及配置详单、主要设备材料配置表、供货范围及设备清单等，不论招标文件提供固定表头还是要求自拟），不要归为 template-fill 或 itemized-pricing。含单价、合价报价分解的明细表归为 itemized-pricing。';
// 已标价工程量清单的判断口径：生成和调整目录提示词共用。
const PRICED_BOQ_RULE = '“已标价工程量清单”（content_mode=priced-boq）指建设工程响应文件中承载分部分项工程和单价/总价措施项目清单与计价表、其他项目、规费税金及投标报价汇总表的工程造价清单章节（如已标价的工程量清单、已标价工程量清单、工程预算书、工程量清单计价表等，含原文中仅给出《投标总价》扉页或《已标价工程量清单》填表须知而要求投标人附入造价清单表的章节，统一作为一个 priced-boq 叶子节点，不要归为 manual-fill 或 template-fill）。';
// 开标一览表的判断口径：生成和调整目录提示词共用。
const BID_OPENING_SUMMARY_RULE = '“开标一览表”（content_mode=bid-opening-summary）指非工程量清单计价模式下的唱标与总价汇总章节（如开标一览表、报价一览表、唱标表、投标报价汇总表等，包括仅汇总填报总价/交货期/质保期的汇总式开标一览表，也包括列出货物名称、品牌型号、数量及分项总价的明细式开标一览表），不要归为 template-fill。独立的投标函/投标书/响应函正文归为 bid-letter。';
// 开标分项一览表的判断口径：生成和调整目录提示词共用。
const ITEMIZED_PRICING_RULE = '“开标分项一览表”（content_mode=itemized-pricing）指货物、信息化集成或服务类响应文件中对投标总价进行逐项单价与合价分解的明细报价章节（如开标分项一览表、分项报价表、分项报价明细表、报价明细表、服务费用测算明细表等，含招标文件提供固定表头或要求格式自拟的分项报价表），不要归为 template-fill 或 manual-fill。不涉及单价合价分解的纯设备技术配置表（如投标产品配置清单）归为 product-config-list，政府采购节能环保产品清单归为 energy-eco-list。';
// 节能环保清单的判断口径：生成和调整目录提示词共用。
const ENERGY_ECO_LIST_RULE = '“节能环保清单”（content_mode=energy-eco-list）指政府采购响应文件中申报节能产品、环境标志产品（环保产品）认证证书编号、获证产品金额及占投标总价比重的政策优惠明细章节（如节能环保清单、节能环保产品明细表、节能产品及环境标志产品清单、政府采购节能环保产品汇总表等，不论招标文件提供固定样表还是仅列标题要求自拟，均归为 energy-eco-list，不要归为 template-fill 或 itemized-pricing）。中小企业声明函、残疾人福利性单位声明函、监狱企业证明归为 policy-declaration。';
// 工程附表的判断口径：生成和调整目录提示词共用。
const ENGINEERING_APPENDIX_RULE = '“工程附表”（content_mode=engineering-appendix）指附属于施工组织设计或技术实施部分的工程施工图表、资源计划表与工程图纸条目（如拟投入本工程的主要施工设备表、拟配备的试验和检测仪器设备表、劳动力计划表、计划开竣工日期和施工进度网络图或横道图/施工总体计划表、工程管理曲线/S曲线图、分项工程进度率计划斜率图、分项工程生产率和施工周期表、施工总平面图/临时设施布置图、临时用地表、主要材料或周转材料进场计划表、外供水电需求计划表等；不论原文有几张表、使用“附表X”还是独立标题，每个独立附表条目拆为单独的 engineering-appendix 叶子节点）。企业过往业绩表、项目管理机构及人员简历表、资格审查表、报价清单表等商务资信与报价表单不属于工程附表。';
// 投标文件目录的判断口径，生成和调整目录的提示词共用。
const DIRECTORY_GENERATE_RULE = '“目录生成”（content_mode=directory-generate）只指投标文件自身的目录页：列出本文件各章节标题和页码，导出时按实际页码自动生成，全目录最多一个。标题带“目录”“检索”“页码”“清单”等字样、但行内容由招标文件规定的表格（如评分因素页码检索表、资料清单）不是目录。';
// 规则和页码的判断口径：按招标文件逐项列出、每行对应一条要求或评分项的表格，并标明应答依据（rule_basis）；生成和调整目录的提示词共用。
const RULE_PAGE_RULE = '“规则和页码”（content_mode=rule-page）指每一行对应招标文件一条评审标准或技术/商务条款要求、需逐条应答或标注页码的表格，如评分因素页码检索表、商务或技术要求点对点应答表、偏离表，不论是否标注本投标文件页码；唱标汇总类的开标一览表/报价一览表用 bid-opening-summary，逐项填报产品/服务单价合价的开标分项一览表/分项报价明细表用 itemized-pricing，建设工程类的已标价工程量清单用 priced-boq。rule-page 叶子必须填写 rule_basis，表示这张表应答的部分：应答技术要求或技术评分项的填 technical，应答商务要求或商务评分项的填 business，同时涵盖技术和商务的（如列出全部评分项的页码检索表、技术商务合在一起的偏离表）填 both；其他叶子不填写 rule_basis。';
// 通用模板填写与人工填写的边界口径：含仅给出章节标题的证照/报告/证明/补充资料章节均归入 template-fill；生成和调整目录提示词共用。
const TEMPLATE_FILL_RULE = '“通用模板填写”（content_mode=template-fill）涵盖除专项分类外的常规商务、资格审查与资信证明条目：既包括有固定表单格式的投标文件封面、法定代表人身份证明、授权委托书、普通资格声明（如无重大违法记录声明、非联合体声明）、承诺书、人员简历表、业绩表，也包括招标文件仅给出章节标题（无预印表格或填空句）、要求投标人附上证照/财务状况报告/纳税与社保证明/信用记录/资质认证/检测报告等扫描件或自行出具商务承诺、补充证明材料的章节（由商务模版流程自动从企业资信库匹配图片或生成正文，缺失时保留标准待填写占位），不得因原文只有标题无预印表单而归为 manual-fill。“人工填写”（content_mode=manual-fill）仅用于既非技术方案正文、也无法通过企业资信库图文或商务表单编制的外部独立非标交付物（如须由外部专业软件导出的独立 CAD 图纸册、实物样品或光盘介质提交确认单等）。';
// 统一 13 项叶子分类规则，生成与调整目录提示词共用。
const LEAF_CATEGORY_RULE = `每个最终叶子节点必须填写 content_mode（共 13 类），父节点只包含 children，不得包含 content_mode：需要投标人自行编写的技术方案正文、实施方案及无法归入其他特定专项分类的条目统一填 ai-generate（通用AI生成）；常规商务、资格审查与资信证明材料（含封面、授权书、普通声明承诺、业绩人员表及原文仅给标题要求附证照/报告/纳税社保证明/其他资料的章节）填 template-fill（通用模板填写）；独立的投标书、投标函、响应函、报价函章节填 bid-letter（投标书/投标函）；政府采购中小企业声明函、残疾人福利性单位声明函、监狱企业证明/声明函章节填 policy-declaration（政策类声明函）；不含单价合价分解的所投货物/设备技术配置与规格型号清单填 product-config-list（投标产品配置清单）；建设工程类的已标价工程量清单、工程预算书、工程量清单计价表章节填 priced-boq（已标价工程量清单）；货物/信息化/服务类的开标一览表、报价一览表、唱标表填 bid-opening-summary（开标一览表）；货物/信息化/服务类的开标分项一览表、分项报价表、分项报价明细表、报价明细表填 itemized-pricing（开标分项一览表）；政府采购节能产品、环境标志产品（节能环保清单/明细表）章节填 energy-eco-list（节能环保清单）；工程施工附表与工程图纸条目填 engineering-appendix（工程附表）；按招标文件评审标准或技术/商务条款逐条列出的页码检索/点对点应答/偏离表填 rule-page（规则和页码）；投标文件自身的目录页填 directory-generate（目录生成）；无法通过资信库图文或商务表单编制的外部独立非标交付物填 manual-fill（人工填写）。${TEMPLATE_FILL_RULE}${BID_LETTER_RULE}${POLICY_DECLARATION_RULE}${PRODUCT_CONFIG_LIST_RULE}${PRICED_BOQ_RULE}${BID_OPENING_SUMMARY_RULE}${ITEMIZED_PRICING_RULE}${ENERGY_ECO_LIST_RULE}${ENGINEERING_APPENDIX_RULE}${DIRECTORY_GENERATE_RULE}${RULE_PAGE_RULE}`;

function normalizeSourcePath(value) {
  return String(value || '').trim().replace(/\\/g, '/');
}

// 去掉空白、标点和 Markdown 标记后比较标题，只容忍序号和格式标注的删减。
function normalizeTitleText(value) {
  return String(value || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

function truncateText(value, maxChars = EXCERPT_CHARS) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return Array.from(text).length > maxChars ? `${Array.from(text).slice(0, maxChars).join('')}…` : text;
}

/**
 * 准备一级目录阶段的原文结构，覆盖全部导入文件：Word 原件用助手列块（位置为块号）；
 * 没有 Word 原件的文件合并后加行号（位置为行号），全部没有 Word 原件时对当前招标正文加行号。
 * units 按来源（原件路径或带行号原文文件名）保存位置类型、非空块（或行）及位置上界，供程序核对 Agent 填写的原文位置。
 */
async function prepareTenderStructure({ workspaceStore, openXmlHelperService, signal }) {
  const sources = workspaceStore.listTenderSourceDocxRelativePaths();
  const files = [];
  const units = new Map();
  if (sources.length) {
    if (!openXmlHelperService?.runJob) throw new Error('Open XML 助手尚未初始化');
    const outline = await readTenderBlockOutline({ openXmlHelperService, sources, signal });
    files.push({ path: AGENT_BLOCKS_FILE, content: outline.text });
    for (const source of outline.sources) {
      const blocks = Array.isArray(source.blocks) ? source.blocks : [];
      units.set(normalizeSourcePath(source.path), {
        kind: 'blocks',
        min: 0,
        end: blocks.reduce((max, block) => Math.max(max, Number(block.index) + 1), 0),
        entries: blocks
          .filter((block) => !block.empty && String(block.text || '').trim())
          .map((block) => ({ position: Number(block.index), text: String(block.text || '') })),
      });
    }
  }
  // 混合导入时只补充没有 Word 原件的文件，避免同一份内容出现两套位置。
  const markdown = sources.length
    ? workspaceStore.listTenderSourceMarkdownsWithoutDocx()
      .map((file) => `【文件：${file.fileName}】\n${file.markdown.trim()}`)
      .join('\n\n')
    : String(workspaceStore.readTenderMarkdown() || '');
  if (markdown.trim()) {
    const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
    files.push({ path: MARKDOWN_STRUCTURE_FILE, content: numberMarkdownLines(markdown) });
    units.set(MARKDOWN_STRUCTURE_FILE, {
      kind: 'lines',
      min: 1,
      end: lines.length + 1,
      entries: lines
        .map((text, index) => ({ position: index + 1, text }))
        .filter((entry) => entry.text.trim()),
    });
  } else if (!sources.length) {
    throw new Error('请先导入招标文件，再生成目录');
  }
  return { files, units, multipleSources: units.size > 1 };
}

// 多标段时说明当前投标范围；原文结构来自完整原件，可能包含其他标段的格式。
function buildOutlineSectionHint(storedPlan) {
  const selectedSectionId = storedPlan?.tenderFile?.selectedSectionId;
  const selectedSection = selectedSectionId && Array.isArray(storedPlan?.bidSections)
    ? storedPlan.bidSections.find((section) => section.id === selectedSectionId)
    : null;
  const hint = buildBidSectionContextHint(selectedSection, {
    hasSelectedSection: storedPlan?.bidSectionMode === 'multiple' && Boolean(selectedSectionId),
  });
  return hint
    ? `${hint}\n原文结构来自完整的招标原件，可能包含其他标段的内容；各标段的投标文件格式不同时，只提取当前标段适用的格式。`
    : '';
}

/** 构造完整投标文件和商务标独立成册的一级目录提示词；只写通用原则，不列举章节名或表单名。 */
function createFormatOutlinePrompt({ structure, fallbackInstruction, sectionHint, outputRequirements, outputFile }) {
  const hasBlocks = [...structure.units.values()].some((unit) => unit.kind === 'blocks');
  const hasLines = structure.units.has(MARKDOWN_STRUCTURE_FILE);
  const structureDescriptions = [
    hasBlocks ? `${AGENT_BLOCKS_FILE}：招标 Word 原件的原文结构，每行一个非空原文块，格式为“块号 [标记] 文本”，位置编号就是块号。` : '',
    hasLines
      ? `${MARKDOWN_STRUCTURE_FILE}：${hasBlocks ? '没有 Word 原件的招标文件（如 PDF）的正文，按文件依次排列，每份以“【文件：文件名】”开头；' : '招标文件正文，'}每行以“L+六位行号 |”开头，位置编号取 L 后的行号数字（去掉前导 0）；同一行号带 [n/m] 的是超长行的分片。`
      : '',
  ].filter(Boolean);
  const sourceInstruction = structure.multipleSources
    ? `原文来自多份文件，format_scope 的每一段和每个节点的 source 都要填写 source 字段：位于 Word 原件中的，填写该原件在 ${AGENT_BLOCKS_FILE} 中“原件：”后列出的完整路径${hasLines ? `；位于 ${MARKDOWN_STRUCTURE_FILE} 中的，填写 ${MARKDOWN_STRUCTURE_FILE}` : ''}。`
    : '只有一份原文，source 中不需要填写 source 字段。';
  return `请只在当前工作目录内工作。
${outputRequirements}

任务：
我们的目标是为编写投标文件准备目录。招标文件通常会规定投标文件由哪些文件组成，并给出这些文件的格式供投标人照着编制；目录必须忠实取自这部分内容。${sectionHint ? `\n${sectionHint}` : ''}

材料：
${structureDescriptions.map((item) => `- ${item}`).join('\n')}
- 上述原文是判断和提取目录的依据，需要完整阅读后再判断。${structureDescriptions.length > 1 ? '格式章节可能只在其中一份中，也可能分布在两份中。' : ''}
- 其他文件只在没有找到格式章节时按下文第三步使用，或用于理解项目背景和术语。

第一步：判断招标文件是否给出了投标文件的组成和格式。
1. 按内容功能判断：招标文件中规定投标人应提交哪些文件、并给出这些文件的格式、样式或待填写文本的部分，就是格式章节。它可能是一个独立章节，也可能是集中放在文件末尾的一组附件。不同招标文件对这部分的叫法不同，判断依据是内容，不是标题用语。须知、评审办法等只提到应提交某些材料而没有给出格式的内容，不算格式章节。
2. 找到格式章节时，basis 填 ${FORMAT_TEMPLATE_BASIS}，format_scope 是数组，填该部分的位置，通常只有一段；格式分在几处（例如部分格式在另一份文件中）时，按招标文件规定的投标文件组成顺序逐段填写。找不到时 basis 填 ${RESPONSE_REQUIREMENTS_BASIS}，format_scope 填 null，并按第三步处理。

第二步（basis=${FORMAT_TEMPLATE_BASIS}）：按格式章节提取目录。
1. 格式章节自身列出的每一个文件或格式条目对应一个节点，按原文顺序排列。格式章节的顶层条目作为一级目录；只有格式章节本身把若干条目归在某个上级条目之下时，才按原文层级生成子目录，不得自行归类或增加层级。
2. 不合并、不拆分、不新增、不删除条目。招标文件其他位置对材料的统称不另建节点，它们指的就是格式章节中对应的文件。
3. title 提取规则：
   - 原文有正式短标题的条目（如“附件1”下有“投标书”），title 取该正式标题，只去掉序号、附件编号、章节编号等前缀和仅表示格式或样式的标注，其余文字原样保留，不改写、不补充、不概括；
   - 原文无正式短标题，仅给出独立编号（如“附件2”“附件2-7”“格式三”）且紧跟一整句带句号或超过 25 字的材料要求/填写说明句时，**严禁把整段说明长句直接抄作 title**！应将该完整说明句放入 description，并仅使用该段说明中的原文核心词将 title 提炼为 **20 字以内、不带句号的简明目录标题**（例如将“本项目招标文件第一部分‘供应商实质性资格要求’中要求提供的相应材料和……声明函或证明文件。”提炼为“供应商实质性资格证明材料及声明函”）。
4. 原文只给出标题、要求投标人自行编写内容的条目，同样作为节点。
5. 只在中标后、签订合同或履约验收时使用、投标阶段不需要提交的条目也要列出，并设置 post_award=true；其他节点不填写 post_award。
6. 位置规则：start 为起始位置；end 为结束位置之后的第一个位置，不包含在范围内。format_scope 的各段合起来覆盖整个格式章节。每个节点必须填写 source：若原文中该条目标题前紧邻独立成段的附件号、格式编号、表单编号或封面顶部的正副本/编号标注（如单独一行的“附件1”“格式二”“附件2-5（2）”“正本（副本）”），该前置标注段落属于本条目开头，start 从该段落所在位置起算，否则取该条目标题所在位置；end 为同一段内下一个同级条目的起始位置，最后一个条目取父节点或该段的 end。每个一级目录必须完整位于 format_scope 的某一段内，一级目录按 format_scope 的段落顺序排列；子节点必须与父节点位于同一份文件且范围位于父节点内，同级节点按位置递增且不重叠。${sourceInstruction}
7. 原文中有投标文件目录或组成清单时，用它核对条目是否齐全、顺序是否一致。
8. 当某个上级格式条目（如施工组织设计、技术方案等）本身既要求投标人自行编写方案正文，又在其下直接列出了若干工程附表或子格式条目（如附表一、附表二……）时：该上级条目保留为带 children 的父节点，在其 children 的第 1 项生成一个与父节点同标题的 content_mode="ai-generate" 正文挂载子叶子（其 source.start 取父条目 source.start，source.end 取其后第 1 个子条目的 source.start，用于承载该章方案正文的后续多级展开），后面再按原文顺序依次排列各子条目（如各 engineering-appendix 叶子）。仅作为纯粹分卷/分组标题、自身不要求编写方案正文的上级条目，不要额外生成同名子叶子。

第三步（basis=${RESPONSE_REQUIREMENTS_BASIS}）：${fallbackInstruction}只生成平铺的一级目录，不生成 children，不填写 source 和 post_award。

字段要求：
1. 顶层必须是对象，包含 basis、format_scope 和 outline。所有节点 id 填 null，程序接收后分配唯一 ID；数组顺序表示目录顺序；number 由程序计算，不要用编号充当 ID。
2. ${LEAF_CATEGORY_RULE}
3. description 简要说明该文件的用途。
4. 结构示例（只示意字段，标题、层级和数量以原文为准）：{"basis":"${FORMAT_TEMPLATE_BASIS}","format_scope":[{"start":120,"end":480}],"outline":[{"id":null,"title":"原文条目标题","description":"用途说明","content_mode":"template-fill","source":{"start":121,"end":160}},{"id":null,"title":"施工组织设计","description":"技术方案及工程附表","source":{"start":160,"end":320},"children":[{"id":null,"title":"施工组织设计","description":"施工组织设计正文","content_mode":"ai-generate","source":{"start":160,"end":185}},{"id":null,"title":"拟投入本工程的主要施工设备表","description":"主要施工机械设备配置表","content_mode":"engineering-appendix","source":{"start":185,"end":220}}]}]}
5. ${outputFile} 必须是纯 JSON，不包含 Markdown 代码块或解释文字。程序已预置 Schema，可用 json-validation 自查，只传 file_path；本阶段结束后程序会校验结构，并逐项核对 source 位置与原文标题，不通过会退回问题清单继续修复。`;
}

// 核对格式条目 title 与起始范围原文：拦截说明长句直接充当标题，常规短标题逐字匹配，仅含编号+长说明句的条目允许基于原文核心词提炼简明标题。
function verifyFormatEntryTitle(rawTitle, units, rangeStart, strictMessage = true) {
  const trimmed = String(rawTitle || '').trim();
  const charLen = Array.from(trimmed).length;
  const title = normalizeTitleText(trimmed);
  const haystack = normalizeTitleText(units.map((entry) => entry.text).join(''));
  const copiedLongSentence = /[。！？；]$/.test(trimmed)
    || (charLen > 28 && units.some((u) => /[。；]/.test(u.text) && normalizeTitleText(u.text).includes(title)));
  if (copiedLongSentence) {
    return `「${rawTitle}」把原文说明长句直接当作了目录标题；该条目原文仅有编号与说明句、无正式短标题，请将完整说明句放入 description，并用该段原文核心词将 title 提炼为 20 字以内、不带句号的简明目录标题。`;
  }
  if (title && haystack.includes(title)) return null;

  const hasLongExplanation = units.some((u) => /[。；]/.test(u.text) || Array.from(normalizeTitleText(u.text)).length > 22);
  if (hasLongExplanation && title && charLen >= 4 && charLen <= 24) {
    const titleChars = Array.from(title);
    const haystackChars = new Set(Array.from(haystack));
    const charHits = titleChars.filter((ch) => haystackChars.has(ch)).length;
    const bigrams = titleChars.length > 1
      ? titleChars.slice(0, -1).map((ch, idx) => ch + titleChars[idx + 1])
      : titleChars;
    const bigramHits = bigrams.filter((bg) => haystack.includes(bg)).length;
    if (charHits / titleChars.length >= 0.8 && bigramHits / bigrams.length >= 0.5) {
      return null;
    }
  }

  const excerpt = units.map((entry) => `${entry.position} ${truncateText(entry.text)}`).join('；') || '（该范围内没有文字）';
  if (!strictMessage) {
    return `「${rawTitle}」与位置 ${rangeStart} 起的原文不符，该位置开始的原文为：${excerpt}`;
  }
  return `「${rawTitle}」与位置 ${rangeStart} 起的原文不符，该位置开始的原文为：${excerpt}。有正式短标题的条目只能去掉序号、编号前缀和格式标注，其余照抄原文；仅有编号+长说明句、无正式短标题的条目，请仅用该段原文核心词提炼 20 字以内的简明标题（完整说明放入 description）；位置有误时请把 source.start 改为该条目起始位置（标题前紧邻独立成段的附件号、格式编号、表单编号或封面顶部的正副本/编号标注时从该段落起算，否则取标题所在位置）。`;
}

/** 核对格式章节目录的原文位置与标题；返回统一提交报告的 blocking 问题。 */
function validateFormatOutline(generated, structure, file) {
  const issues = [];
  const addIssue = (path, message) => issues.push({ severity: 'blocking', file, path, message });
  const outline = Array.isArray(generated?.outline) ? generated.outline : [];

  if (generated?.basis !== FORMAT_TEMPLATE_BASIS) {
    if (generated?.format_scope !== null) {
      addIssue('/format_scope', `basis=${RESPONSE_REQUIREMENTS_BASIS} 时 format_scope 必须为 null`);
    }
    outline.forEach((item, index) => {
      if (item.children?.length || item.source !== undefined || item.post_award !== undefined) {
        addIssue(`/outline/${index}`, `basis=${RESPONSE_REQUIREMENTS_BASIS} 时只生成平铺的一级目录，「${item.title}」不得填写 children、source 或 post_award`);
      }
    });
    return issues;
  }

  // 解析来源并检查位置上下界；无法解析时记录问题并返回 null。
  const resolveRange = (anchor, path, label) => {
    if (!anchor) {
      addIssue(path, `${label}缺少 source 原文位置`);
      return null;
    }
    let key;
    if (anchor.source) {
      key = normalizeSourcePath(anchor.source);
      if (!structure.units.has(key)) {
        addIssue(`${path}/source`, `${label}的 source「${anchor.source}」不是原文结构中列出的来源，可选值：${[...structure.units.keys()].join('、')}`);
        return null;
      }
    } else if (structure.units.size === 1) {
      key = structure.units.keys().next().value;
    } else {
      addIssue(`${path}/source`, `原文来自多份文件，${label}必须填写 source 字段`);
      return null;
    }
    const unit = structure.units.get(key);
    const { start, end } = anchor;
    if (start >= end) {
      addIssue(path, `${label}的位置 [${start}, ${end}) 无效，start 必须小于 end`);
      return null;
    }
    if (start < unit.min || end > unit.end) {
      addIssue(path, `${label}的位置 [${start}, ${end}) 超出原文范围 [${unit.min}, ${unit.end})`);
      return null;
    }
    return { key, unit, start, end };
  };

  // 格式章节可以分在几处，各段不得重叠；只有一段时沿用“格式章节”的称呼。
  const scopeAnchors = Array.isArray(generated.format_scope) ? generated.format_scope : [];
  const scopeLabel = (index) => (scopeAnchors.length > 1 ? `格式章节第 ${index + 1} 段` : '格式章节');
  const scopes = scopeAnchors.map((anchor, index) => {
    const range = resolveRange(anchor, `/format_scope/${index}`, scopeLabel(index));
    return range && { ...range, label: scopeLabel(index) };
  });
  if (!scopes.length) addIssue('/format_scope', `basis=${FORMAT_TEMPLATE_BASIS} 时 format_scope 必须填写格式章节的位置`);
  if (!scopes.length || scopes.some((scope) => !scope)) return issues;
  scopes.forEach((scope, index) => {
    const overlapped = scopes.findIndex((other, otherIndex) => otherIndex < index
      && other.key === scope.key && other.start < scope.end && scope.start < other.end);
    if (overlapped >= 0) addIssue(`/format_scope/${index}`, `${scope.label}与${scopes[overlapped].label}的位置重叠`);
  });
  if (issues.length) return issues;

  const checkTitle = (item, range, path) => {
    const units = range.unit.entries
      .filter((entry) => entry.position >= range.start && entry.position < range.end)
      .slice(0, TITLE_CHECK_UNIT_COUNT);
    const message = verifyFormatEntryTitle(item.title, units, range.start, true);
    if (message) addIssue(`${path}/title`, message);
  };

  // 节点须位于上级范围内：一级目录的上级是 format_scope 的各段，并按段落顺序排列；子目录的上级是父节点。
  // 同一上级范围内的同级节点按位置递增且不重叠。
  const visit = (items, parents, path) => {
    let parentIndex = 0;
    let previousEnd = parents[0].start;
    items.forEach((item, index) => {
      const nodePath = `${path}/${index}`;
      const label = `「${item.title}」`;
      const range = resolveRange(item.source, `${nodePath}/source`, label);
      if (!range) return;
      const matched = parents.findIndex((parent) => parent.key === range.key
        && range.start >= parent.start && range.end <= parent.end);
      if (matched < 0) {
        const sameSource = parents.filter((parent) => parent.key === range.key);
        addIssue(`${nodePath}/source`, sameSource.length
          ? `${label}的位置 [${range.start}, ${range.end}) 超出${sameSource.map((parent) => `${parent.label}的范围 [${parent.start}, ${parent.end})`).join('、')}`
          : `${label}必须与${parents.map((parent) => parent.label).join('或')}位于同一份文件`);
      } else if (matched < parentIndex) {
        addIssue(`${nodePath}/source`, `${label}位于${parents[matched].label}，一级目录须按 format_scope 的段落顺序排列`);
      } else {
        if (matched > parentIndex) {
          parentIndex = matched;
          previousEnd = parents[matched].start;
        }
        if (range.start < previousEnd) {
          addIssue(`${nodePath}/source`, `${label}的位置 [${range.start}, ${range.end}) 与前一个同级目录重叠或顺序颠倒；同级目录须按原文顺序排列，end 取下一个同级目录的起始位置`);
        }
        previousEnd = Math.max(previousEnd, range.end);
      }
      checkTitle(item, range, nodePath);
      if (item.children?.length) visit(item.children, [{ ...range, label }], `${nodePath}/children`);
    });
  };
  visit(outline, scopes, '/outline');
  return issues;
}

/**
 * 核对独立技术标等场景下部分节点附带的 source 原文位置与标题（不要求全树都有 format_scope）。
 */
function validateAttachedNodeSources(items, structure, file) {
  if (!structure?.units?.size) return [];
  const issues = [];
  const addIssue = (nodePath, message) => issues.push({ severity: 'blocking', file, path: nodePath, message });
  const visit = (nodes, pathPrefix) => {
    (nodes || []).forEach((item, index) => {
      const nodePath = `${pathPrefix}/${index}`;
      if (item.source) {
        const label = `「${item.title}」`;
        let key = '';
        if (item.source.source) {
          key = normalizeSourcePath(item.source.source);
          if (!structure.units.has(key)) {
            addIssue(`${nodePath}/source`, `${label}的 source「${item.source.source}」不是原文结构中列出的来源，可选值：${[...structure.units.keys()].join('、')}`);
          }
        } else if (structure.units.size === 1) {
          key = structure.units.keys().next().value;
        } else {
          addIssue(`${nodePath}/source`, `原文来自多份文件，${label}必须填写 source 字段`);
        }
        if (key && structure.units.has(key)) {
          const unit = structure.units.get(key);
          const { start, end } = item.source;
          if (start >= end) {
            addIssue(`${nodePath}/source`, `${label}的位置 [${start}, ${end}) 无效，start 必须小于 end`);
          } else if (start < unit.min || end > unit.end) {
            addIssue(`${nodePath}/source`, `${label}的位置 [${start}, ${end}) 超出原文范围 [${unit.min}, ${unit.end})`);
          } else {
            const units = unit.entries
              .filter((entry) => entry.position >= start && entry.position < end)
              .slice(0, TITLE_CHECK_UNIT_COUNT);
            const message = verifyFormatEntryTitle(item.title, units, start, false);
            if (message) addIssue(`${nodePath}/title`, message);
          }
        }
      }
      if (item.children?.length) visit(item.children, `${nodePath}/children`);
    });
  };
  visit(items, '/outline');
  return issues;
}

/**
 * 按成册模式自动裁剪一级目录（剔除 post_award 中标后使用条目，并按叶子分类过滤分册）：
 * - 完整投标文件（response-file）：保留全部非 post_award 叶子；
 * - 技术文件独立成册（standalone-technical）：只保留 ai-generate 与 engineering-appendix 叶子；
 * - 商务标独立成册（standalone-business）：保留 template-fill、priced-boq、rule-page、directory-generate、manual-fill 叶子。
 */
function filterOutlineByMode(items, outlineMode) {
  const keepLeaf = (item) => {
    if (outlineMode === 'standalone-technical') {
      return item.content_mode === 'ai-generate' || item.content_mode === 'engineering-appendix';
    }
    if (outlineMode === 'standalone-business') return BUSINESS_DEFAULT_CONTENT_MODES.has(item.content_mode);
    return true;
  };
  const visit = (nodes) => (nodes || []).flatMap((item) => {
    if (item.post_award) return [];
    if (!item.children?.length) return keepLeaf(item) ? [item] : [];
    const children = visit(item.children);
    return children.length ? [{ ...item, children }] : [];
  });
  return numberOutline(visit(items));
}

// 收集目录树各节点的原文位置映射（供后续重新提取投标模版按稳定 ID 查找）。
function collectFormatSources(items, map = {}) {
  for (const item of items || []) {
    if (item.id && item.source) {
      map[item.id] = item.source;
    }
    if (item.children?.length) collectFormatSources(item.children, map);
  }
  return map;
}

/**
 * 收集要抽进商务模版的叶子：排除 HTML 正文小节（通用AI生成、工程附表、已标价工程量清单）与目录生成叶子；
 * 带 Word 原文位置的其余叶子均抽取，处理方式决定字段是否自动填写（auto_fill）；没有原文位置时只按标题抽取通用模板填写和规则和页码叶子。
 */
function collectTemplateItems(items) {
  return collectOutlineLeaves(items)
    .filter(({ item }) => item.content_mode !== 'directory-generate' && !isHtmlBodyMode(item.content_mode))
    .filter(({ item }) => (item.source
      ? normalizeSourcePath(item.source.source) !== MARKDOWN_STRUCTURE_FILE
      : isAutoFillTemplateMode(item.content_mode)))
    .map(({ item, path }) => ({
      id: item.id,
      title: item.title,
      path: path.join(' / '),
      auto_fill: isAutoFillTemplateMode(item.content_mode),
      ...(item.content_mode === 'rule-page' ? { rule_page: true } : {}),
      ...(item.source ? { source: item.source } : {}),
    }));
}

function xmlLocalName(node) {
  return String(node?.tagName || node?.name || '').split(':').pop();
}

function xmlAttr($el, attrName) {
  const attribs = $el[0]?.attribs || {};
  if (attribs[attrName] !== undefined) return attribs[attrName];
  const suffix = `:${attrName}`;
  const foundKey = Object.keys(attribs).find((key) => key.endsWith(suffix));
  return foundKey ? attribs[foundKey] : undefined;
}

// 提取 OpenXML 段落纯文本。
function extractOoxmlParagraphText($, pEl) {
  const parts = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.type !== 'tag') continue;
      const name = xmlLocalName(node);
      if (name === 't') {
        parts.push($(node).text());
      } else if (name === 'tab') {
        parts.push(' ');
      } else if (name === 'br' || name === 'cr') {
        parts.push('\n');
      } else if (node.children?.length) {
        walk(node.children);
      }
    }
  };
  walk(pEl.children);
  return parts.join('').replace(/[ \t]+/g, ' ').trim();
}

// 解析 OpenXML <w:tbl> 为真实二维网格（保留 colspan、rowspan、空白子表头列及预置合计行）。
function parseOoxmlTable2D($, tblEl) {
  const trEls = $(tblEl).children().toArray().filter((el) => xmlLocalName(el) === 'tr');
  const rows = [];
  const activeVmergeByCol = new Map();
  const explicitHeaderFlags = [];
  let logicalColCount = 0;

  for (const trEl of trEls) {
    const trChildren = $(trEl).children().toArray();
    const trPr = trChildren.find((el) => xmlLocalName(el) === 'trPr');
    const isExplicitHeader = Boolean(
      trPr && $(trPr).children().toArray().some((el) => {
        if (xmlLocalName(el) !== 'tblHeader') return false;
        const val = String(xmlAttr($(el), 'val') || '').toLowerCase();
        return val !== '0' && val !== 'false' && val !== 'off';
      }),
    );
    explicitHeaderFlags.push(isExplicitHeader);

    const tcEls = trChildren.filter((el) => xmlLocalName(el) === 'tc');
    const rowCells = [];
    let col = 0;
    if (trPr) {
      const gridBeforeEl = $(trPr).children().toArray().find((el) => xmlLocalName(el) === 'gridBefore');
      const beforeCols = gridBeforeEl ? Number.parseInt(String(xmlAttr($(gridBeforeEl), 'val') || '0'), 10) : 0;
      if (beforeCols > 0) col += beforeCols;
    }

    let lastHmergeOrigin = null;
    for (const tcEl of tcEls) {
      const tcChildren = $(tcEl).children().toArray();
      const tcPr = tcChildren.find((el) => xmlLocalName(el) === 'tcPr');
      const tcPrChildren = tcPr ? $(tcPr).children().toArray() : [];
      const gridSpanEl = tcPrChildren.find((el) => xmlLocalName(el) === 'gridSpan');
      const parsedSpan = gridSpanEl ? Number.parseInt(String(xmlAttr($(gridSpanEl), 'val') || '1'), 10) : 1;
      const colspan = Number.isFinite(parsedSpan) && parsedSpan > 1 ? parsedSpan : 1;

      const hMergeEl = tcPrChildren.find((el) => xmlLocalName(el) === 'hMerge');
      const hMergeVal = hMergeEl ? String(xmlAttr($(hMergeEl), 'val') || 'continue').toLowerCase() : '';
      if (hMergeEl && hMergeVal !== 'restart' && lastHmergeOrigin) {
        lastHmergeOrigin.colspan += colspan;
        col += colspan;
        logicalColCount = Math.max(logicalColCount, col);
        continue;
      }

      const vMergeEl = tcPrChildren.find((el) => xmlLocalName(el) === 'vMerge');
      const vMergeVal = vMergeEl ? String(xmlAttr($(vMergeEl), 'val') || 'continue').toLowerCase() : '';
      if (vMergeEl && vMergeVal !== 'restart') {
        const origin = activeVmergeByCol.get(col);
        if (origin) {
          origin.rowspan += 1;
          col += colspan;
          logicalColCount = Math.max(logicalColCount, col);
          continue;
        }
      }

      const paragraphTexts = tcChildren
        .filter((el) => xmlLocalName(el) === 'p')
        .map((pEl) => extractOoxmlParagraphText($, pEl))
        .filter(Boolean);
      const cellText = paragraphTexts.join(' ').replace(/\s+/g, ' ').trim();
      const cellSpec = { text: cellText, rowspan: 1, colspan };
      rowCells.push(cellSpec);
      lastHmergeOrigin = hMergeEl && hMergeVal === 'restart' ? cellSpec : null;

      for (let c = col; c < col + colspan; c += 1) {
        if (vMergeEl && vMergeVal === 'restart') {
          activeVmergeByCol.set(c, c === col ? cellSpec : null);
        } else {
          activeVmergeByCol.delete(c);
        }
      }
      col += colspan;
      logicalColCount = Math.max(logicalColCount, col);
    }
    rows.push(rowCells);
  }

  let headerRowCount = 0;
  while (headerRowCount < explicitHeaderFlags.length && explicitHeaderFlags[headerRowCount]) {
    headerRowCount += 1;
  }
  if (headerRowCount === 0 && rows.length > 0) {
    const firstRowMaxSpan = rows[0].reduce((max, cell) => Math.max(max, cell.rowspan || 1), 1);
    headerRowCount = Math.min(rows.length, firstRowMaxSpan);
  }

  const hasTotalRow = rows.slice(headerRowCount).some((row) => {
    const firstNonEmpty = row.map((cell) => cell.text.trim()).find(Boolean) || '';
    return /^(合\s*计|总\s*计|小\s*计)/.test(firstNonEmpty);
  });

  return {
    rows,
    logical_col_count: logicalColCount,
    header_row_count: headerRowCount,
    has_total_row: hasTotalRow,
  };
}

// 从带行号 Markdown 切片中解析管道表格与表外原文说明。
function parseMarkdownAppendixSlice(lines) {
  const tables2d = [];
  const rawTextLines = [];
  let index = 0;
  const isPipeRow = (line) => /^\|.*\|$/.test(line.trim());
  const isSeparatorRow = (line) => /^\|[\s:|-]+\|$/.test(line.trim()) && line.includes('-');
  const splitPipeCells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());

  while (index < lines.length) {
    if (isPipeRow(lines[index]) && index + 1 < lines.length && isSeparatorRow(lines[index + 1])) {
      const headerCells = splitPipeCells(lines[index]).map((text) => ({ text, rowspan: 1, colspan: 1 }));
      const rows = [headerCells];
      let logicalColCount = headerCells.length;
      index += 2;
      while (index < lines.length && isPipeRow(lines[index])) {
        if (!isSeparatorRow(lines[index])) {
          const rowCells = splitPipeCells(lines[index]).map((text) => ({ text, rowspan: 1, colspan: 1 }));
          logicalColCount = Math.max(logicalColCount, rowCells.length);
          rows.push(rowCells);
        }
        index += 1;
      }
      const hasTotalRow = rows.slice(1).some((row) => {
        const firstNonEmpty = row.map((cell) => cell.text).find(Boolean) || '';
        return /^(合\s*计|总\s*计|小\s*计)/.test(firstNonEmpty);
      });
      tables2d.push({
        rows,
        logical_col_count: logicalColCount,
        header_row_count: 1,
        has_total_row: hasTotalRow,
      });
      continue;
    }
    if (lines[index].trim()) rawTextLines.push(lines[index].trim());
    index += 1;
  }

  return {
    raw_text: rawTextLines.join('\n'),
    tables_2d: tables2d,
  };
}

/**
 * 按目录树中保留的专项 HTML 叶子（engineering-appendix、priced-boq、bid-opening-summary、itemized-pricing）的 source 区间提取原文二维网格与表前/表底原注。
 * Word 原件直接读取 word/document.xml 对应块号区间；非 Word 原件按行号切取 Markdown。
 */
function extractAppendixSpecs(selectedOutline, tenderStructure, workspaceStore) {
  const appendixLeaves = collectOutlineLeaves(selectedOutline)
    .map(({ item }) => item)
    .filter((item) => APPENDIX_SPEC_CONTENT_MODES.has(item.content_mode));
  if (!appendixLeaves.length || !tenderStructure?.units?.size) return {};

  const docxCache = new Map();
  const loadDocxBody = (relativeKey) => {
    if (docxCache.has(relativeKey)) return docxCache.get(relativeKey);
    const absPath = workspaceStore.resolveWorkspaceFilePath(relativeKey);
    if (!absPath || !fs.existsSync(absPath)) {
      docxCache.set(relativeKey, null);
      return null;
    }
    const zip = new AdmZip(absPath);
    const xml = zip.readAsText('word/document.xml', 'utf8');
    const $ = cheerio.load(xml, { xmlMode: true });
    const bodyEl = $('*').toArray().find((el) => xmlLocalName(el) === 'body');
    const children = bodyEl ? $(bodyEl).children().toArray() : [];
    const parsed = { $, children };
    docxCache.set(relativeKey, parsed);
    return parsed;
  };

  let markdownLinesCache = null;
  const loadMarkdownLines = () => {
    if (markdownLinesCache) return markdownLinesCache;
    const fileEntry = (tenderStructure.files || []).find((file) => file.path === MARKDOWN_STRUCTURE_FILE);
    const byLine = new Map();
    for (const rawLine of String(fileEntry?.content || '').split(/\r?\n/)) {
      const matched = rawLine.match(/^L0*(\d+)(?:\s*\[\d+\/\d+\])?\s*\|\s?(.*)$/);
      if (!matched) continue;
      const lineNo = Number(matched[1]);
      byLine.set(lineNo, (byLine.get(lineNo) || '') + matched[2]);
    }
    markdownLinesCache = byLine;
    return byLine;
  };

  const specs = {};
  for (const leaf of appendixLeaves) {
    const anchor = leaf.source;
    if (!anchor) continue;
    const key = anchor.source
      ? normalizeSourcePath(anchor.source)
      : (tenderStructure.units.size === 1 ? tenderStructure.units.keys().next().value : '');
    if (!key || !tenderStructure.units.has(key)) continue;

    if (key === MARKDOWN_STRUCTURE_FILE) {
      const byLine = loadMarkdownLines();
      const sliceLines = [];
      for (let lineNo = anchor.start; lineNo < anchor.end; lineNo += 1) {
        if (byLine.has(lineNo)) sliceLines.push(byLine.get(lineNo));
      }
      const parsedMd = parseMarkdownAppendixSlice(sliceLines);
      specs[leaf.id] = {
        node_id: leaf.id,
        original_title: sliceLines[0] || leaf.title,
        raw_text: parsedMd.raw_text,
        tables_2d: parsedMd.tables_2d,
      };
      continue;
    }

    const docx = loadDocxBody(key);
    if (!docx) continue;
    const { $, children } = docx;
    const sliceBlocks = children.slice(Math.max(0, anchor.start), Math.min(children.length, anchor.end));
    const tables2d = [];
    const textLines = [];
    let originalTitle = '';

    const inspectBlock = (blockEl) => {
      const name = xmlLocalName(blockEl);
      if (name === 'tbl') {
        tables2d.push(parseOoxmlTable2D($, blockEl));
        return;
      }
      if (name === 'p') {
        const text = extractOoxmlParagraphText($, blockEl);
        if (text) {
          if (!originalTitle) originalTitle = text;
          textLines.push(text);
        }
        return;
      }
      if (name === 'sdt') {
        const contentEl = $(blockEl).children().toArray().find((el) => xmlLocalName(el) === 'sdtContent');
        if (contentEl) {
          $(contentEl).children().toArray().forEach(inspectBlock);
        }
      }
    };
    sliceBlocks.forEach(inspectBlock);

    specs[leaf.id] = {
      node_id: leaf.id,
      original_title: originalTitle || leaf.title,
      raw_text: textLines.join('\n'),
      tables_2d: tables2d,
    };
  }
  return specs;
}

module.exports = {
  PRICED_BOQ_RULE,
  BID_OPENING_SUMMARY_RULE,
  ITEMIZED_PRICING_RULE,
  ENERGY_ECO_LIST_RULE,
  ENGINEERING_APPENDIX_RULE,
  DIRECTORY_GENERATE_RULE,
  RULE_PAGE_RULE,
  LEAF_CATEGORY_RULE,
  MARKDOWN_STRUCTURE_FILE,
  FORMAT_TEMPLATE_BASIS,
  RESPONSE_REQUIREMENTS_BASIS,
  OUTLINE_BASES,
  SELECTION_ONLY_FIELDS,
  prepareTenderStructure,
  buildOutlineSectionHint,
  createFormatOutlinePrompt,
  validateFormatOutline,
  validateAttachedNodeSources,
  filterOutlineByMode,
  collectFormatSources,
  collectTemplateItems,
  extractAppendixSpecs,
};
