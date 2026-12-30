const Ajv = require('ajv');
const { buildBidSectionContextHint } = require('../utils/bidSectionContext.cjs');
const { GLOBAL_FACTS_AGENT_TASK_KEY } = require('./globalFactsAgentV2Config.cjs');
const { buildCredentialLibraryInput } = require('./materialCatalog.cjs');

// 规范化全局事实不确定信息补全模式。
function normalizeGlobalFactsMode(value) {
  return value === 'omit' || value === 'placeholder' ? value : 'fabricate';
}

function singleLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeFactId(value, index) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || `fact_${String(index + 1).padStart(3, '0')}`;
}

function ensureUniqueId(id, used) {
  let nextId = id;
  let suffix = 2;
  while (used.has(nextId)) {
    nextId = `${id}_${suffix}`;
    suffix += 1;
  }
  used.add(nextId);
  return nextId;
}

// 规范化通过 Schema 校验后的全局事实分组（去首尾空白并保证分组 ID 唯一）。
function normalizeGlobalFactsResponse(value) {
  const used = new Set();
  const groups = (Array.isArray(value?.groups) ? value.groups : [])
    .map((group, index) => {
      const title = singleLine(group?.title);
      const content = String(group?.content || '').trim();
      if (!title || !content) return null;
      const id = ensureUniqueId(normalizeFactId(group?.id || title, index), used);
      return { id, title, content };
    })
    .filter(Boolean);
  return { groups };
}

// 校验规范化后的全局事实分组非空且字段有效。
function validateGlobalFactsResponse(value) {
  if (!Array.isArray(value?.groups) || !value.groups.length) {
    throw new Error('全局事实结果缺少有效的非空 groups');
  }
  value.groups.forEach((group, index) => {
    if (!group.id || !group.title || !String(group.content || '').trim()) {
      throw new Error(`全局事实第 ${index + 1} 项缺少有效 id、title 或 content`);
    }
  });
}

// 将目录树整理为供全局事实 Agent 阅读的缩进文本。
function formatOutlineForPrompt(items, level = 1, lines = []) {
  for (const item of items || []) {
    const number = singleLine(item.number);
    const title = singleLine(item?.title || '未命名章节');
    const description = singleLine(item?.description || '');
    const label = number ? `${number} ${title}` : title;
    lines.push(`${'  '.repeat(Math.max(0, level - 1))}- ${label}${description ? `：${description}` : ''}`);
    if (item?.children?.length) formatOutlineForPrompt(item.children, level + 1, lines);
  }
  return lines.join('\n');
}

// 提取去重后的参考知识库文档 ID 列表。
function normalizeReferenceDocumentIds(storedPlan) {
  const raw = storedPlan?.referenceKnowledgeDocumentIds || [];
  return Array.isArray(raw) ? [...new Set(raw.map((id) => String(id || '').trim()).filter(Boolean))] : [];
}

// 读取选定的参考知识库完整条目列表。
function loadKnowledgeItems(knowledgeBaseService, documentIds, log) {
  if (!documentIds.length) {
    log('未选择参考知识库，本次只基于招标文件解析结果和目录预设关键信息。', 12);
    return [];
  }
  if (!knowledgeBaseService?.readReferences) {
    log('未找到知识库读取服务，本次不使用知识库条目。', 12);
    return [];
  }
  const items = [];
  for (const reference of knowledgeBaseService.readReferences(documentIds) || []) {
    const documentId = String(reference?.document?.id || '').trim();
    for (const item of Array.isArray(reference?.items) ? reference.items : []) {
      const title = singleLine(item?.title);
      const content = String(item?.content || '').trim();
      if (!title || !content) continue;
      items.push({
        id: `${documentId}::${singleLine(item?.id)}`,
        title,
        resume: singleLine(item?.resume),
        content,
      });
    }
  }
  log(items.length ? `已读取 ${items.length} 条知识库完整条目。` : '未读取到可用知识库完整条目。', 14);
  return items;
}

// 汇总已完成的招标文件关键信息解析结果。
function formatBidAnalysisFactsForPrompt(storedPlan) {
  const pick = (itemId, label) => {
    const item = storedPlan?.bidAnalysisTasks?.[itemId];
    const content = item?.status === 'success' ? String(item.content || '').trim() : '';
    return content ? `## ${label}\n${content}` : '';
  };
  return [
    pick('projectInfo', '项目信息'),
    pick('partAInfo', '甲方信息'),
    pick('deliveryAndServiceRequirements', '交货和服务要求'),
    pick('responseFileRequirements', '响应文件要求'),
  ].filter(Boolean).join('\n\n') || '未提供招标文件关键解析结果。';
}

const GLOBAL_FACTS_OUTPUT_FILE = 'global-facts.json';
const CREDENTIAL_FACTS_FILE = '资信库.json';

const GLOBAL_FACTS_JSON_SCHEMA = {
  type: 'object',
  required: ['groups'],
  additionalProperties: false,
  properties: {
    groups: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['id', 'title', 'content'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1 },
          content: { type: 'string', minLength: 1 },
        },
      },
    },
  },
};

// 规范化任务进度文案中的空白字符，保留完整提示与诊断信息。
function formatProgressTitle(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

const factsAjv = new Ajv({ allErrors: true, strict: true });
const validateFactsSchema = factsAjv.compile(GLOBAL_FACTS_JSON_SCHEMA);

// 生成与 AI 调整共用提交报告；明确的产物问题阻止提交，未知执行错误继续抛出。
function validateGlobalFactsOutput(content) {
  let generated;
  try {
    generated = JSON.parse(String(content || '').trim());
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { value: null, issues: [{ severity: 'blocking', file: GLOBAL_FACTS_OUTPUT_FILE,
      message: `${GLOBAL_FACTS_OUTPUT_FILE}不是合法 JSON：${error.message}` }] };
  }
  if (!validateFactsSchema(generated)) {
    return { value: generated, issues: validateFactsSchema.errors.map(item => ({
      severity: 'blocking', file: GLOBAL_FACTS_OUTPUT_FILE, path: item.instancePath || '/',
      message: `${GLOBAL_FACTS_OUTPUT_FILE} 格式错误：${item.instancePath || '/'} ${item.message}`,
    })) };
  }
  const normalized = normalizeGlobalFactsResponse(generated);
  try {
    validateGlobalFactsResponse(normalized);
  } catch (error) {
    if (error?.code || error?.constructor !== Error) throw error;
    return { value: normalized, issues: [{ severity: 'blocking', file: GLOBAL_FACTS_OUTPUT_FILE, message: error.message }] };
  }
  return { value: normalized, issues: [] };
}

function sanitizeFileName(value, fallback = '招标文件') {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
    .replace(/\.md$/i, '');
  const stem = cleaned || fallback;
  return Array.from(stem).slice(0, 80).join('');
}

function padIndex(index) {
  return String(index + 1).padStart(2, '0');
}

function buildMissingValueRule(mode) {
  if (mode === 'omit') {
    return '用户资料已经给出明确事实时，使用资料中的事实值。用户资料没有给出具体值时，该项仍须保留，写成不涉及具体时间、地点、人员、业绩、证书、规格型号、工艺步骤、数量指标的正确笼统承诺，表明本投标文件按招标要求执行该项，但不展开具体做法。严禁省略该项，严禁杜撰具体值或编造投标报价金额。凡招标文件中存在工期（总工期/施工周期/计划开竣工日期/合同履行期限）、交货期、服务期/运维期、质保期/缺陷责任期/保修期、投标有效期等要求的，必须逐类独立建项或独立写出 bullet，其中只要存在工期或施工履约期限要求就必须独立写明工期，绝不得用保修期/缺陷责任期/运维期替代工期；已给明确天数的照录，未给具体开竣工日期的部分使用按合同约定执行的笼统承诺，不要编造日期。笼统但正确的承诺口径不是空泛内容，定稿时不得因不够具体而删除。';
  }
  if (mode === 'placeholder') {
    return '用户资料已经给出明确事实时，使用资料中的事实值。用户资料没有给出具体值时，该项仍须保留，值必须逐字写成【待填写】，不要改写成“待定”“TBD”或其他说法，也不要编造具体值或投标报价金额。严禁省略该项。凡招标文件中存在工期（总工期/施工周期/计划开竣工日期/合同履行期限）、交货期、服务期/运维期、质保期/缺陷责任期/保修期、投标有效期等要求的，必须逐类独立建项或独立写出 bullet，其中只要存在工期或施工履约期限要求就必须独立写明总工期及计划开竣工日期，绝不得用保修期/缺陷责任期/运维期替代工期；已给明确值的照录，未给具体值的部分逐字使用【待填写】。【待填写】不是空泛内容，定稿时不得因不够具体而删除。';
  }
  return '用户资料已经给出明确事实时，使用资料中的事实值。用户资料没有给出具体值，但该信息对整本投标文件一致性重要时，根据项目语境补足一套合理、稳定、不冲突的具体事实值（不在此阶段编造具体投标报价金额，全书投标总报价统一在已标价工程量清单核验阶段唯一确定）。凡招标文件中存在工期（总工期/施工周期/计划开竣工日期/合同履行期限）、交货期、服务期/运维期、质保期/缺陷责任期/保修期、投标有效期等要求的，必须逐类独立建项或独立写出 bullet，绝不得用保修期、缺陷责任期或运维期替代工期；只要存在工期或施工履约期限要求，必须同时写明总工期（如总日历天）与计划开工日期、计划竣工日期（招标文件只给总工期天数或只给竣工截止日、未写死具体开竣工日时，结合开标/响应提交截止日期向后合理推算补齐一套前后严格自洽的计划开竣工日期与总日历天数）。';
}

function buildJsonExample(mode) {
  if (mode === 'placeholder') {
    return `{
  "groups": [
    {
      "id": "project_team",
      "title": "项目角色变量",
      "content": "- 项目经理：【待填写】。\\n- 技术负责人：【待填写】。"
    }
  ]
}`;
  }
  if (mode === 'omit') {
    return `{
  "groups": [
    {
      "id": "project_team",
      "title": "项目角色变量",
      "content": "- 项目经理：按招标文件对该岗位的要求配备。\\n- 技术负责人：按招标文件对该岗位的要求配备。"
    }
  ]
}`;
  }
  return `{
  "groups": [
    {
      "id": "project_team",
      "title": "项目角色变量",
      "content": "- 项目经理：张伟，负责总体协调。\\n- 技术负责人：李明，负责方案设计和联调验收。"
    }
  ]
}`;
}

function hasSelectedBidSection(storedPlan) {
  return storedPlan?.bidSectionMode === 'multiple' && Boolean(storedPlan?.tenderFile?.selectedSectionId);
}

function readWorkingCopySource(workspaceStore, fileName = '当前投标范围', isWorkingCopy = true) {
  const markdown = String(workspaceStore.readTenderMarkdown?.() || '').trim();
  if (!markdown) return [];
  return [{ fileName, markdown, isWorkingCopy }];
}

function collectTenderSourceFiles(workspaceStore, storedPlan) {
  if (hasSelectedBidSection(storedPlan)) {
    return readWorkingCopySource(workspaceStore, '当前投标范围', true);
  }

  const listed = Array.isArray(storedPlan.tenderFiles) ? storedPlan.tenderFiles : [];
  const sources = [];
  listed.forEach((file, index) => {
    const markdown = String(workspaceStore.readTenderSourceMarkdown?.(file?.id) || '').trim();
    if (!markdown) return;
    sources.push({
      fileName: file?.fileName || `招标文件${index + 1}`,
      markdown,
      isWorkingCopy: false,
    });
  });
  if (sources.length) return sources;
  return readWorkingCopySource(workspaceStore, storedPlan.tenderFile?.fileName || '招标文件', false);
}

function formatKnowledgeItemFile(item) {
  const title = String(item?.title || '知识库条目').trim();
  const resume = String(item?.resume || '').trim() || '无';
  const content = String(item?.content || '').trim();
  return `# ${title}\n\n简介：${resume}\n\n${content}`.trim();
}

// 只取正文可能统一引用的资信库事实；证件号、联系方式、财务信息和图片不进入全局事实，也就不会进入正文提示词。
const CREDENTIAL_FACT_FIELDS = {
  基本信息: ['公司名称', '法定代表人', '地址', '所在行业', '公司性质', '注册资本', '经营范围', '公司介绍'],
  资质: ['名称', '编号', '有效期'],
  员工: ['姓名', '职务', '职称', '学历', '专业', '人员简介'],
  业绩: ['项目名称', '客户名称', '项目类型', '项目负责人', '合同金额', '开始日期', '结束日期', '项目介绍'],
};

/** 按类别整理资信库，只保留有内容的类别；全部为空时返回空对象，提示词不提资信库。 */
function buildCredentialFacts(snapshot) {
  const input = buildCredentialLibraryInput(snapshot);
  const pick = (record, fields) => Object.fromEntries(fields.filter(field => record?.[field]).map(field => [field, record[field]]));
  return Object.fromEntries(Object.entries(CREDENTIAL_FACT_FIELDS)
    .map(([section, fields]) => [section, Array.isArray(input[section])
      ? input[section].map(record => pick(record, fields)).filter(record => Object.keys(record).length)
      : pick(input[section], fields)])
    .filter(([, value]) => Object.keys(value).length));
}

function buildFileCatalog({ tenderPaths, isWorkingCopy, hasSectionHint, knowledgeCount, hasOriginalPlan, credentialSections }) {
  const lines = [];
  if (tenderPaths.length) {
    const listed = tenderPaths.join('、');
    if (isWorkingCopy) {
      lines.push(`- ${listed}：排除其他标段后的当前投标范围正文，用于确定大项并提取明确事实；不要扩展到其他标段。`);
    } else {
      const multiNote = tenderPaths.length > 1 ? '；多份都要看' : '';
      lines.push(`- ${listed}：招标原文，用于确定大项并提取明确事实${multiNote}。`);
    }
  }
  lines.push('- 项目概述.md：项目背景、工程/采购范围与关键约束，用于确定大项。');
  lines.push('- 招标解析结果.md：招标文件解析阶段已抽出的项目信息、甲方信息、交货和服务要求、响应文件要求，用于确定大项并提取明确值。');
  lines.push('- 投标文件目录.md：已生成的投标文件完整目录（含技术正文、工程附表与商务章节），用于判断整本投标文件会反复用到哪些统一口径。');
  if (hasSectionHint) {
    lines.push('- 标段说明.md：本次投标范围，只关注该范围内的事实。');
  }
  if (knowledgeCount > 0) {
    lines.push('- 参考知识库/条目-*.md：补充已有大项的具体内容。');
  }
  if (hasOriginalPlan) {
    lines.push('- 原方案.md：用户上传的优化扩写底稿，补充已有大项的具体内容。');
  }
  if (credentialSections.length) {
    lines.push(`- ${CREDENTIAL_FACTS_FILE}：投标人资信库中的${credentialSections.join('、')}，用于确定投标人自身的事实。`);
  }
  lines.push('- 材料说明.md：本次实际提供的文件清单，与上述用途一致。');
  return lines.join('\n');
}

function buildWorkPrinciples({ hasKnowledge, hasOriginalPlan, credentialSections }) {
  const supplementNames = [
    hasKnowledge ? '知识库' : '',
    hasOriginalPlan ? '原方案' : '',
  ].filter(Boolean);
  const principles = [
    '1. 先根据招标文件（含招标公告、须知前附表、合同条款、技术/服务要求等全部章节）、项目概述、招标解析结果和投标文件目录，确定全部全局事实大项（id、title）。全局事实同时服务整本投标文件的技术正文、工程附表与商务响应文件（如投标函工期/有效期、项目团队、质量安全标准等），凡整本投标文件需要统一确定性口径的事项都必须建项；招标文件有多份时要综合全部招标原文，不要因为某一份没写就漏项。',
  ];
  let fillRule = '2. 再为每个大项填写 content。优先使用招标文件和招标解析结果中的明确值';
  if (supplementNames.length) {
    fillRule += `；然后再用${supplementNames.join('、')}补充这些已有大项的具体内容`;
  }
  principles.push(`${fillRule}。`);

  let next = 3;
  if (supplementNames.length) {
    principles.push(`${next}. ${supplementNames.join('和')}只用于补充已有大项的 content，不要靠它们新增大项。`);
    next += 1;
  }
  principles.push(`${next}. 全局事实不是招标要求摘录、评分规则或待办清单，而是整本投标文件要统一采用的确定性事实、响应设定、承诺口径或执行安排。材料给出的是要求或约束时，不要原样摘录要求句，应转写为本投标文件统一口径。`);
  next += 1;
  principles.push(`${next}. 每条 content 只写简体中文短 bullet，回答“整本投标文件遇到这个事项时统一写什么”。不写分析过程、来源说明、风险提示、正文草稿，也不编造具体投标报价金额（全书投标总报价与单价由后续已标价清单核验与商务回填环节唯一确定）。${credentialSections.length ? `按下文规则从 ${CREDENTIAL_FACTS_FILE} 写入的投标人信息和项目人员属于核心统一事实。` : ''}`);
  next += 1;
  principles.push(`${next}. 期限与工期独立必出规则：凡招标文件中存在工期（总工期、施工周期、计划开竣工日期、合同履行期限）、交货期、服务期/运维期、质保期/缺陷责任期/保修期、投标有效期要求的，必须逐类独立输出，绝不得用保修期、缺陷责任期或运维期替代工期！只要招标文件有工期（或施工类合同履行期限）要求，必须明确写出总工期与计划开工日期、计划竣工日期口径；缺具体值时按“缺具体值时的写法”处理，严禁漏掉工期项。`);
  next += 1;
  principles.push(`${next}. 投标签署与授权代表全书统一口径：对照 投标文件目录.md${credentialSections.includes('员工') ? ` 与 ${CREDENTIAL_FACTS_FILE}` : ''} 明确全书唯一的“投标签署代表（投标人代表）姓名及真实职务”（同时写明法定代表人姓名）——若目录包含《法定代表人授权书 / 授权委托书》章节${credentialSections.includes('员工') ? `且 ${CREDENTIAL_FACTS_FILE} 有可用在职员工` : ''}，选定唯一一名授权委托代表并写明其真实职务（如项目经理），作为《投标书/投标函》《法定代表人授权书》《开标一览表》《开标分项一览表》及各商务表单落款统一采用的签署代表与职务；若目录不含授权委托书而由法定代表人直接签署，则明确投标签署代表为法定代表人（职务为法定代表人）；缺具体人员时按“缺具体值时的写法”处理，杜绝各表签署职务前后冲突。`);
  next += 1;
  principles.push(`${next}. 项目团队总人数与分岗定额算术闭合口径：凡建立项目实施、管理或运维团队配置大项，若同时给出团队总人数与各岗位（或各专业组）人数，必须严格保证“团队总人数 = 各岗位配备人数之和”（兼任不重复计入总人数的须明文标出），直接给出算术闭合的分岗定额。`);
  next += 1;
  principles.push(`${next}. 材料较长时，先结合章节结构分段检查，再用 grep 定位具体事实和关联条款。多份招标材料分别跟踪已处理范围，逐步整理事实大项；补充具体值时按主题读取相关材料。可用 node、jq 辅助合并条目和定位重复项，事实含义及冲突由你判断。`);
  if (hasKnowledge) {
    next += 1;
    principles.push(`${next}. 用参考知识库补充已有大项的具体内容，不要仅因知识库出现新话题就新增大项。`);
  }
  if (hasOriginalPlan) {
    next += 1;
    principles.push(`${next}. 用原方案补充已有大项的具体内容；原方案与招标明确事实冲突时，原方案已落地的安排优先替换对应 bullet。不要仅因原方案出现新话题就新增大项。`);
  }
  // 资信库规则只按实际存在的类别给出，不让 Agent 判断有没有、用不用。
  if (credentialSections.includes('基本信息')) {
    next += 1;
    principles.push(`${next}. 投标人名称等企业事实取 ${CREDENTIAL_FACTS_FILE} 基本信息中的原值，不改写。`);
  }
  if (credentialSections.includes('员工')) {
    next += 1;
    principles.push(`${next}. 项目经理、技术负责人等项目角色，按招标文件对岗位的资格要求从 ${CREDENTIAL_FACTS_FILE} 的员工中选人，写真实姓名和职称；没有符合要求的员工时，按“缺具体值时的写法”处理。`);
  }
  const recordSections = ['资质', '业绩'].filter(section => credentialSections.includes(section));
  if (recordSections.length) {
    next += 1;
    principles.push(`${next}. 正文需要统一引用的${recordSections.join('或')}，只用 ${CREDENTIAL_FACTS_FILE} 中的真实记录。`);
  }
  return principles.join('\n');
}

function createGlobalFactsPrompt({ fileCatalog, hasKnowledge, hasOriginalPlan, credentialSections, globalFactsMode }) {
  return `请只在当前工作目录内工作。已有材料足以判断时自主执行，不要调用 ask-user。

任务：整理整本投标文件（含技术正文、工程附表与商务响应文件）必须统一采用的全局事实变量，写入 ${GLOBAL_FACTS_OUTPUT_FILE}。

工作流程由你自主安排，但必须遵守下面的材料用途和先后原则。

材料用途：
${fileCatalog}

工作原则：
${buildWorkPrinciples({ hasKnowledge, hasOriginalPlan, credentialSections })}

缺具体值时的写法：
${buildMissingValueRule(globalFactsMode)}

输出：
1. 最终结果写入 ${GLOBAL_FACTS_OUTPUT_FILE}，必须是纯 JSON，不要 Markdown 代码块。
2. 根对象只有 groups；每项包含 id、title、content。
3. 程序已为该文件预置 Schema，可用 json-validation 自查，只传 file_path。确认全部工作完成时，在最后一次成功的写入或修改中传 task_complete=true；结束后程序统一校验，不通过会退回问题清单继续修复。

格式示意：
${buildJsonExample(globalFactsMode)}`;
}

async function runGlobalFactsTaskV2({
  agentService,
  workspaceStore,
  knowledgeBaseService,
  credentialLibraryService,
  updateTask,
  checkpointTask,
  taskControl,
  payload,
}) {
  let logs = ['开始生成全局事实变量。'];
  let currentProgress = 5;
  let task = checkpointTask({ status: 'running', progress: currentProgress, logs }, { globalFacts: [] }).task;

  function publish(message, progress, statsPatch = {}) {
    const text = String(message || '').trim();
    if (text && text !== logs[logs.length - 1]) logs = [...logs, text];
    currentProgress = Math.max(currentProgress, progress || currentProgress);
    task = updateTask({
      status: 'running',
      progress: currentProgress,
      logs,
      stats: { ...(task.stats || {}), ...statsPatch },
    });
  }

  function updateAgentState(partial = {}) {
    const checkpoint = checkpointTask({
      stats: {
        ...(task.stats || {}),
        agent: {
          ...(task.stats?.agent || {}),
          task_key: GLOBAL_FACTS_AGENT_TASK_KEY,
          run_id: task.task_id,
          resume_payload: {
            globalFactsMode: payload?.globalFactsMode || payload?.global_facts_mode,
          },
          ...partial,
        },
      },
    });
    task = checkpoint.task;
  }

  function publishAgentActivity(event = {}) {
    const title = formatProgressTitle(event.message);
    if (!title || event.visible === false) return;
    publish(title, Math.max(currentProgress, 20));
  }

  function syncAgentCheckpoint(checkpoint) {
    updateAgentState({
      status: checkpoint.status,
      phase: checkpoint.phase,
      agent_connection: checkpoint.agent_connection,
      session_file: checkpoint.session_file,
    });
  }

  const storedPlan = workspaceStore.loadTechnicalPlan() || {};
  const globalFactsMode = normalizeGlobalFactsMode(payload?.globalFactsMode || payload?.global_facts_mode || storedPlan.globalFactsMode);
  const tenderSources = collectTenderSourceFiles(workspaceStore, storedPlan);
  if (!tenderSources.length) {
    throw new Error('请先上传招标文件，再生成全局事实');
  }

  const outlineData = storedPlan.outlineData;
  if (!outlineData?.outline?.length) {
    throw new Error('请先生成目录，再生成全局事实');
  }

  const hasOriginalPlan = Boolean(storedPlan.originalPlanFile);
  let originalPlanMarkdown = '';
  if (hasOriginalPlan) {
    originalPlanMarkdown = String(workspaceStore.readOriginalPlanMarkdown?.() || '').trim();
    if (!originalPlanMarkdown) {
      throw new Error('请先上传原方案，再生成全局事实');
    }
  }

  const selectedSectionId = storedPlan.tenderFile?.selectedSectionId;
  const selectedSection = selectedSectionId && Array.isArray(storedPlan.bidSections)
    ? storedPlan.bidSections.find((section) => section.id === selectedSectionId)
    : null;
  const usingWorkingCopy = tenderSources.some((source) => source.isWorkingCopy);
  const sectionHint = usingWorkingCopy
    ? buildBidSectionContextHint(selectedSection, {
      hasSelectedSection: true,
    })
    : '';

  const referenceDocumentIds = normalizeReferenceDocumentIds(storedPlan);
  const knowledgeItems = referenceDocumentIds.length
    ? loadKnowledgeItems(knowledgeBaseService, referenceDocumentIds, publish)
    : [];
  if (!referenceDocumentIds.length) {
    publish('未选择参考知识库。', 8);
  }

  publish('正在准备全局事实工作区材料。', 12);

  const tenderFiles = tenderSources.map((source, index) => {
    if (source.isWorkingCopy) {
      return {
        path: '招标文件/招标文件-当前投标范围.md',
        content: source.markdown,
      };
    }
    const fileName = sanitizeFileName(source.fileName, `招标文件${index + 1}`);
    return {
      path: `招标文件/招标文件-${padIndex(index)}-${fileName}.md`,
      content: source.markdown,
    };
  });
  const files = [
    ...tenderFiles,
    { path: '项目概述.md', content: String(storedPlan.projectOverview || '').trim() || '未提供项目概述。' },
    { path: '招标解析结果.md', content: formatBidAnalysisFactsForPrompt(storedPlan) },
    { path: '投标文件目录.md', content: formatOutlineForPrompt(outlineData.outline || []) },
  ];
  if (sectionHint) {
    files.push({ path: '标段说明.md', content: sectionHint });
  }
  knowledgeItems.forEach((item, index) => {
    files.push({
      path: `参考知识库/条目-${index + 1}.md`,
      content: formatKnowledgeItemFile(item),
    });
  });
  if (originalPlanMarkdown) {
    files.push({ path: '原方案.md', content: originalPlanMarkdown });
  }
  const credentialFacts = buildCredentialFacts(credentialLibraryService.load());
  const credentialSections = Object.keys(credentialFacts);
  if (credentialSections.length) {
    files.push({ path: CREDENTIAL_FACTS_FILE, content: `${JSON.stringify(credentialFacts, null, 2)}\n` });
  }

  const fileCatalog = buildFileCatalog({
    tenderPaths: tenderFiles.map((file) => file.path),
    isWorkingCopy: usingWorkingCopy,
    hasSectionHint: Boolean(sectionHint),
    knowledgeCount: knowledgeItems.length,
    hasOriginalPlan: Boolean(originalPlanMarkdown),
    credentialSections,
  });
  files.push({
    path: '材料说明.md',
    content: `本次任务实际提供的材料如下。只使用这些文件，不要猜测未提供的材料。\n\n${fileCatalog}`,
  });

  const prompt = createGlobalFactsPrompt({
    fileCatalog,
    hasKnowledge: knowledgeItems.length > 0,
    hasOriginalPlan: Boolean(originalPlanMarkdown),
    credentialSections,
    globalFactsMode,
  });

  updateAgentState({ status: 'running', phase: 'global-facts', agent_connection: 'running', session_file: '' });
  publish('Agent 正在整理全局事实变量。', 18);

  const agentResult = await agentService.runTask({
    task_id: task.task_id,
    title: '全局事实变量生成',
    summary_enabled: false,
    prompt,
    output_file: GLOBAL_FACTS_OUTPUT_FILE,
    files,
    signal: taskControl.signal,
    persistent_task: {
      task_key: GLOBAL_FACTS_AGENT_TASK_KEY,
      mode: 'create',
    },
    initial_stage: 'global-facts',
    initial_stage_index: 0,
    json_validation_schemas: {
      [GLOBAL_FACTS_OUTPUT_FILE]: GLOBAL_FACTS_JSON_SCHEMA,
    },
    max_retries: 0,
    validateOutput: candidate => validateGlobalFactsOutput(candidate.output_content),
    onActivity: publishAgentActivity,
    onCheckpoint: syncAgentCheckpoint,
  });

  const normalized = agentResult.validation_result;

  publish(`全局事实变量整理完成：${normalized.groups.length} 个大项。`, 95);
  const finalCheckpoint = checkpointTask(
    { status: 'success', progress: 100, logs: [...logs, '全局事实变量生成完成。'] },
    { globalFacts: normalized.groups },
  );
  task = finalCheckpoint.task;
  agentService.updatePersistentTask(GLOBAL_FACTS_AGENT_TASK_KEY, {
    status: 'success',
    phase: 'completed',
    agent_connection: 'idle',
    error: null,
    completed_at: new Date().toISOString(),
  });
}

module.exports = {
  GLOBAL_FACTS_OUTPUT_FILE,
  GLOBAL_FACTS_JSON_SCHEMA,
  validateGlobalFactsOutput,
  formatProgressTitle,
  runGlobalFactsTaskV2,
};
