const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  getTechnicalPlanContentBodyDir,
  getTechnicalPlanOriginalPlanMarkdownPath,
  getTechnicalPlanTenderMarkdownPath,
  getTechnicalPlanTenderOriginalsDir,
} = require('../utils/paths.cjs');
const { countReadableWords } = require('../utils/wordCount.cjs');
const { numberMarkdownLines } = require('../utils/markdownLineView.cjs');
const { MARKDOWN_MISSING_RESULT } = require('./bidAnalysisTask.cjs');
const { CREDENTIAL_IMAGE_FIELD_LABELS } = require('./credentialLibraryService.cjs');
const { resolveImageKinds, renderImageKindText, buildImageTypeTable, filterTemplateSample } = require('./contentImageKinds.cjs');
const { collectRulePageChapterIds } = require('./rulePageTables.cjs');
const {
  APPENDIX_SPEC_CONTENT_MODES,
  buildOutlineInput,
  collectActiveBidTemplateChapterIds,
  collectOutlineLeaves,
  isEffectiveHtmlBodyLeaf,
  numberOutline,
} = require('./technicalPlanOutline.cjs');
const { MARKDOWN_STRUCTURE_FILE, extractAppendixSpecs } = require('./outlineFormatExtraction.cjs');
const { collectCompletedBodyDigest } = require('./contentTools/bodyDigestAndProseConverterTool.cjs');
const {
  buildOriginalRestorationFiles,
  createOriginalSource,
  originalImageReferences,
  splitNumberedView,
} = require('./contentTools/originalRangeRestorerTool.cjs');
const {
  RULE_BASIS_KEYS,
  RULE_PAGE_TABLES_VERSION,
  SCORING_REFERENCES: BUSINESS_SCORING_REFERENCES,
  describeRuleBasis,
  summarizeBusinessChapterArtifacts,
} = require('./contentTools/openxmlBusinessTemplateTool.cjs');
const {
  BUSINESS_SUMMARY_INPUT_FILE,
  CHAPTER_CANDIDATES_INPUT_FILE,
  CHAPTER_TEXT_INPUT_FILE,
} = require('./contentTools/businessAndRuleValidatorTool.cjs');
const {
  sliceCandidates,
  sliceTemplateText,
  splitTemplateText,
} = require('./templateExtractionTask.cjs');

const RESOURCE_DIR = path.join(__dirname, '../resources/content-generation');
const PROJECT_TYPE_LABELS = { service: '服务', goods: '货物', construction: '工程' };

const BUSINESS_ANALYSIS_REFERENCES = [
  { id: 'responseFileRequirements', label: '响应文件要求' },
  { id: 'businessScoring', label: '商务评分要求' },
  { id: 'qualificationReview', label: '资格性审查' },
  { id: 'complianceCheck', label: '符合性检查' },
  { id: 'keyInfo', label: '投标关键节点' },
  { id: 'agentInfo', label: '代理机构信息' },
  { id: 'signingProcess', label: '合同授予与签订' },
  { id: 'discardedBids', label: '无效标与废标项' },
];

const SCORING_REFERENCES = {
  technical: { taskId: 'techRequirements', file: '技术评分要求.md', label: '技术评分要求' },
  business: { taskId: 'businessScoring', file: '商务评分要求.md', label: '商务评分要求' },
};

// 去首尾空白转字符串。
function textOf(value) {
  return String(value ?? '').trim();
}

// 过滤非空键值对。
function pickFilled(entries) {
  return Object.fromEntries(entries.map(([key, value]) => [key, textOf(value)]).filter(([, value]) => value));
}

// 格式化证件有效期描述。
function formatValidity(mode, from, to) {
  if (mode === 'long-term') return '长期';
  if (mode === 'range') return `${textOf(from) || '未填写'} 至 ${textOf(to) || '未填写'}`;
  return '';
}

// 提取指定归属对象的资信库图片清单。
function imagesOf(snapshot, ownerType, ownerId) {
  return (snapshot.images || [])
    .filter(image => image.ownerType === ownerType && image.ownerId === ownerId)
    .map(image => ({
      id: image.imageId,
      栏目: CREDENTIAL_IMAGE_FIELD_LABELS[image.fieldKey] || image.fieldKey,
      名称: image.customName || image.originalName,
    }));
}

// 为资信库条目附加图片列表。
function withImages(record, images) {
  return images.length ? { ...record, 图片: images } : record;
}

// 将企业资信库快照组装为全量标准化 JSON 输入（不做任何关键词预筛截断）。
function buildCredentialLibraryInput(snapshot = {}) {
  const profile = snapshot.profile || {};
  const profileImages = (snapshot.images || []).filter(image => image.ownerType === 'profile');
  return {
    ...(profileImages.length ? { 企业图片: imagesOf(snapshot, 'profile', profileImages[0].ownerId) } : {}),
    基本信息: pickFilled([
      ['公司名称', profile.companyName],
      ['统一社会信用代码', profile.unifiedSocialCreditCode],
      ['电话', profile.phone],
      ['传真', profile.fax],
      ['邮政编码', profile.postalCode],
      ['邮箱', profile.email],
      ['法定代表人', profile.legalRepresentative],
      ['法定代表人身份证号', profile.legalRepresentativeIdNumber],
      ['注册资本', profile.registeredCapital],
      ['经营期限开始', profile.operatingPeriodStart],
      ['经营期限结束', profile.operatingPeriodEnd],
      ['所在行业', profile.industry],
      ['公司性质', profile.companyType],
      ['参保人数', profile.insuredEmployeeCount],
      ['上年度从业人员（人）', profile.lastYearEmployeeCount],
      ['上年度营业收入（万元）', profile.lastYearRevenue],
      ['上年度资产总额（万元）', profile.lastYearTotalAssets],
      ['地址', profile.address],
      ['经营范围', profile.businessScope],
      ['公司介绍', profile.companyIntro],
    ]),
    资质: (snapshot.certificates || []).map(item => withImages(pickFilled([
      ['名称', item.name],
      ['编号', item.number],
      ['有效期', formatValidity(item.validityMode, item.validFrom, item.validTo)],
    ]), imagesOf(snapshot, 'certificate', item.certificateId))),
    员工: (snapshot.employees || []).map(item => withImages(pickFilled([
      ['姓名', item.name],
      ['身份证号', item.idNumber],
      ['职务', item.position],
      ['职称', item.professionalTitle],
      ['性别', item.gender],
      ['联系电话', item.phone],
      ['身份证有效期', formatValidity(item.idValidityMode, item.idValidFrom, item.idValidTo)],
      ['学历', item.education],
      ['学校', item.school],
      ['专业', item.major],
      ['人员简介', item.introduction],
    ]), imagesOf(snapshot, 'employee', item.employeeId))),
    业绩: (snapshot.projects || []).map(item => withImages(pickFilled([
      ['项目名称', item.projectName],
      ['项目编号', item.projectNumber],
      ['客户名称', item.customerName],
      ['项目类型', PROJECT_TYPE_LABELS[item.projectType] || item.projectType],
      ['项目负责人', item.projectManager],
      ['合同金额', item.contractAmount],
      ['开始日期', item.startDate],
      ['结束日期', item.endDate],
      ['项目状态', item.projectStatus],
      ['项目介绍', item.introduction],
    ]), imagesOf(snapshot, 'project', item.projectId))),
    财务信息: pickFilled([
      ['开户名称', profile.bankAccountName],
      ['银行账号', profile.bankAccountNumber],
      ['开户银行', profile.bankName],
      ['银行行号', profile.bankRoutingNumber],
      ['纳税证明信息时间', profile.taxCertificateDate],
      ['纳税证明备注', profile.taxCertificateNote],
      ['财务审计报告信息时间', profile.auditReportDate],
      ['财务审计报告备注', profile.auditReportNote],
      ['社保缴纳证明信息时间', profile.socialSecurityCertificateDate],
      ['社保缴纳证明备注', profile.socialSecurityCertificateNote],
    ]),
    其他: (snapshot.otherMaterials || []).map(item => withImages(pickFilled([
      ['资料名称', item.name],
      ['备注', item.note],
    ]), imagesOf(snapshot, 'other', item.materialId))),
  };
}

// 检查资信库员工或企业资质中是否登记有自有注册造价工程师。
function detectHasOwnCostEngineer(source) {
  const snapshot = typeof source?.load === 'function' ? (source.load() || {}) : (source || {});
  for (const emp of snapshot.employees || []) {
    const joined = [emp?.position, emp?.professionalTitle, emp?.major, emp?.introduction]
      .map(v => String(v || ''))
      .join(' ');
    if (joined.includes('造价工程师') || joined.includes('注册造价')) return true;
  }
  for (const cert of snapshot.certificates || []) {
    const name = String(cert?.name || '');
    if (name.includes('造价工程师') || name.includes('注册造价')) return true;
  }
  return false;
}

// 格式化全局事实分组为统一 Markdown 文本。
function formatGlobalFactsForPrompt(globalFacts) {
  return (Array.isArray(globalFacts) ? globalFacts : [])
    .map((group, index) => {
      const title = textOf(group?.title || `全局事实${index + 1}`).replace(/\s+/g, ' ');
      const content = textOf(group?.content);
      return title && content ? `## ${title}\n${content}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

// 汇总标书分析基础信息。
function formatBidAnalysisFactsForPrompt(storedPlan) {
  const tasks = storedPlan?.bidAnalysisTasks || {};
  return [
    ['projectInfo', '项目信息'],
    ['partAInfo', '甲方信息'],
    ['deliveryAndServiceRequirements', '交货和服务要求'],
  ].map(([id, label]) => {
    const item = tasks[id];
    const content = item?.status === 'success' ? textOf(item.content) : '';
    return content && content !== MARKDOWN_MISSING_RESULT ? `## ${label}\n${content}` : '';
  }).filter(Boolean).join('\n\n');
}

// 组装项目概述与招标关键信息文本。
function formatBidKeyInfoForPrompt(projectOverview, bidAnalysisFactsText) {
  return [
    textOf(projectOverview) ? `## 项目概述\n${textOf(projectOverview)}` : '',
    textOf(bidAnalysisFactsText),
  ].filter(Boolean).join('\n\n') || '未提供';
}

// 汇总标书分析中已解析成功的商务相关项。
function formatBusinessAnalysisReferences(bidAnalysisTasks = {}) {
  return BUSINESS_ANALYSIS_REFERENCES.map(({ id, label }) => {
    const task = bidAnalysisTasks?.[id];
    const content = task?.status === 'success' ? textOf(task.content) : '';
    return content && content !== MARKDOWN_MISSING_RESULT ? `## ${label}\n${content}` : '';
  }).filter(Boolean).join('\n\n');
}

// 汇总标书分析中的响应要求、技术要求、符合性与废标项文本。
function buildBidRequirementsText(storedPlan = {}) {
  const tasks = storedPlan.bidAnalysisTasks || {};
  const blocks = [
    ['响应文件要求', tasks.responseFileRequirements],
    ['技术要求', tasks.techRequirements],
    ['交货和服务要求', tasks.deliveryAndServiceRequirements],
    ['符合性检查', tasks.complianceCheck],
    ['无效标与废标项', tasks.discardedBids],
  ].flatMap(([label, task]) => {
    const content = task?.status === 'success' ? textOf(task.content) : '';
    return content && content !== MARKDOWN_MISSING_RESULT ? [`## ${label}\n${content}`] : [];
  });
  if (!blocks.length && textOf(storedPlan.techRequirements)) {
    blocks.push(`## 技术要求\n${textOf(storedPlan.techRequirements)}`);
  }
  return blocks.join('\n\n');
}

// 读取标书分析中的技术/商务评分要求原文。
function readScoringReferences(bidAnalysisTasks = {}) {
  return Object.fromEntries(Object.entries(SCORING_REFERENCES).map(([key, ref]) => {
    const task = bidAnalysisTasks?.[ref.taskId];
    const content = task?.status === 'success' ? textOf(task.content) : '';
    return [key, content === MARKDOWN_MISSING_RESULT ? '' : content];
  }));
}

// 原子写入 UTF-8 文本文件。
function writeUtf8Atomic(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, content, 'utf8');
  fs.renameSync(tempPath, targetPath);
}

// 生成原方案导入图片的确定性原图相对引用。
function toRestoredImageAssetRef(sourceRef) {
  const ext = path.posix.extname(decodeURIComponent(new URL(sourceRef).pathname));
  return `原图/${crypto.createHash('sha256').update(sourceRef).digest('hex')}${ext}`;
}

// 创建材料供给层实例：单点登记输入配置材料与正文期动态产物。
function createMaterialCatalog({
  app,
  workspaceStore,
  templateStore,
  knowledgeBaseStore,
  knowledgeBaseService,
  credentialLibraryService,
  openXmlHelperService,
}) {
  const kbReader = knowledgeBaseService || knowledgeBaseStore;
  const getContentBodyDir = () => (workspaceStore.getContentBodyDir
    ? workspaceStore.getContentBodyDir()
    : getTechnicalPlanContentBodyDir(app));

  // 读取所选导出模板记录（含内置模板与用户模板）。
  function resolveExportTemplate(plan) {
    const templateId = textOf(plan?.exportTemplateId);
    if (!templateId || !templateStore) return null;
    if (typeof templateStore.getTemplate === 'function') return templateStore.getTemplate(templateId) || null;
    if (typeof templateStore.get === 'function') return templateStore.get(templateId) || null;
    if (typeof templateStore.listTemplates === 'function') {
      return (templateStore.listTemplates() || []).find(item => (item.template_id || item.id) === templateId) || null;
    }
    return null;
  }

  // 提取当前项目的单/多标段模式与已选标段/包号确定性快照。
  function extractBidSectionSnapshot(plan) {
    const bidSectionMode = plan?.bidSectionMode === 'multiple' ? 'multiple' : 'single';
    const selectedId = textOf(plan?.tenderFile?.selectedSectionId);
    const matched = bidSectionMode === 'multiple' && selectedId && Array.isArray(plan?.bidSections)
      ? plan.bidSections.find(sec => sec && sec.id === selectedId)
      : null;
    const selectedBidSection = matched
      ? {
          id: String(matched.id || ''),
          index: Number(matched.index) > 0 ? Number(matched.index) : 1,
          unit: textOf(matched.unit) || '标段',
          title: textOf(matched.title),
          headLine: textOf(matched.headLine || matched.head_line),
          description: textOf(matched.description),
        }
      : null;
    return { bidSectionMode, selectedBidSection };
  }

  // 读取或按 format_sources 现场无损补提招标附表/报价原表二维结构。
  function loadOrExtractAppendixSpecs(plan) {
    const storedSpecs = workspaceStore.readAppendixSpecs ? workspaceStore.readAppendixSpecs() : {};
    const outline = plan?.outlineData?.outline || [];
    const appendixLeaves = collectOutlineLeaves(outline)
      .map(({ item }) => item)
      .filter(item => APPENDIX_SPEC_CONTENT_MODES.has(item.content_mode));
    if (!appendixLeaves.length) return storedSpecs;

    const outlineRuntime = workspaceStore.readOriginalOutlineRuntime?.() || {};
    const formatSources = outlineRuntime.format_sources || {};
    const missingLeaves = appendixLeaves.filter(leaf => !storedSpecs[leaf.id] && formatSources[leaf.id]);
    if (!missingLeaves.length) return storedSpecs;

    const docxRelPaths = workspaceStore.listTenderSourceDocxRelativePaths?.() || [];
    const units = new Map();
    for (const rel of docxRelPaths) {
      units.set(rel.replace(/\\/g, '/'), { kind: 'blocks', min: 0, end: Number.MAX_SAFE_INTEGER, entries: [] });
    }
    const mdWithoutDocx = docxRelPaths.length
      ? (workspaceStore.listTenderSourceMarkdownsWithoutDocx?.() || [])
          .map(file => `【文件：${file.fileName}】\n${file.markdown.trim()}`)
          .join('\n\n')
      : textOf(workspaceStore.readTenderMarkdown?.());
    const structureFiles = [];
    if (mdWithoutDocx) {
      structureFiles.push({ path: MARKDOWN_STRUCTURE_FILE, content: numberMarkdownLines(mdWithoutDocx) });
      units.set(MARKDOWN_STRUCTURE_FILE, { kind: 'lines', min: 1, end: Number.MAX_SAFE_INTEGER, entries: [] });
    }
    if (!units.size) return storedSpecs;

    const annotatedOutline = missingLeaves.map(leaf => ({ ...leaf, source: formatSources[leaf.id] }));
    const extracted = extractAppendixSpecs(
      annotatedOutline,
      { files: structureFiles, units },
      workspaceStore,
    );
    if (!Object.keys(extracted).length) return storedSpecs;
    const merged = { ...storedSpecs, ...extracted };
    workspaceStore.writeAppendixSpecs?.(merged);
    return merged;
  }

  // 读取与当前已上传原方案哈希匹配的已还原底稿索引及各节点还原文本。
  function readRestoredDraftsMap() {
    const plan = workspaceStore.loadTechnicalPlan();
    if (!plan?.originalPlanFile?.markdownPath) return { sourceHash: '', drafts: {} };
    const markdown = textOf(workspaceStore.readOriginalPlanMarkdown?.());
    if (!markdown) return { sourceHash: '', drafts: {} };
    const indexFile = path.join(getContentBodyDir(), '已还原底稿', 'index.json');
    if (!fs.existsSync(indexFile)) return { sourceHash: '', drafts: {} };
    const currentHash = crypto.createHash('sha256').update(markdown, 'utf8').digest('hex');
    const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    const sourceHash = String(parsed.source_hash || '');
    if (!sourceHash || sourceHash !== currentHash) return { sourceHash: '', drafts: {} };
    return {
      sourceHash,
      drafts: parsed.drafts && typeof parsed.drafts === 'object' ? parsed.drafts : {},
    };
  }

  // 按配图开关与当前是否存在已还原底稿渲染内置受限 HTML 生成规范、正文样张与配图类型对照表。
  function buildRestrictedHtmlSpecs(plan, options = {}) {
    const imageKinds = Array.isArray(options.imageKinds)
      ? options.imageKinds
      : resolveImageKinds(plan?.contentGenerationOptions || {});
    const hasRestored = typeof options.hasRestoredDrafts === 'boolean'
      ? options.hasRestoredDrafts
      : Boolean(readRestoredDraftsMap().sourceHash);
    const ruleFlags = hasRestored ? [...imageKinds, 'original'] : imageKinds;
    const imageTypeTable = buildImageTypeTable(
      fs.readFileSync(path.join(RESOURCE_DIR, '配图类型对照表.md'), 'utf8'),
      imageKinds,
    );
    const rules = renderImageKindText(
      fs.readFileSync(path.join(RESOURCE_DIR, '受限HTML生成规范.md'), 'utf8'),
      ruleFlags,
    );
    const template = filterTemplateSample(
      fs.readFileSync(path.join(RESOURCE_DIR, '正文模板.html'), 'utf8')
        .replace(/<img\b[^>]*>/gi, tag => tag.replace(/\s+(?:src|data-yb-asset-ref)="[^"]*"/gi, '')),
      imageKinds,
    );
    return { imageKinds, rules, imageTypes: imageTypeTable.content, demotedFromAi: imageTypeTable.demotedFromAi, template };
  }

  const definitions = {
    'tender.markdown': {
      has: () => Boolean(textOf(workspaceStore.readTenderMarkdown())),
      getPath: () => getTechnicalPlanTenderMarkdownPath(app),
      read: () => workspaceStore.readTenderMarkdown(),
      collectFiles: () => [
        { path: '材料/招标文件原文.md', content: `${textOf(workspaceStore.readTenderMarkdown()) || '未提供'}\n` },
      ],
    },
    'tender.originals': {
      has: () => (workspaceStore.listTenderSourceDocxRelativePaths?.() || []).length > 0,
      getPath: () => getTechnicalPlanTenderOriginalsDir(app),
      read: () => {
        const plan = workspaceStore.loadTechnicalPlan();
        return {
          docxPaths: (workspaceStore.listTenderSourceDocxRelativePaths?.() || [])
            .map(rel => workspaceStore.resolveWorkspaceFilePath(rel)),
          appendixSpecs: loadOrExtractAppendixSpecs(plan),
        };
      },
      collectFiles: (options = {}) => {
        const plan = workspaceStore.loadTechnicalPlan();
        const specs = loadOrExtractAppendixSpecs(plan);
        const targetIds = Array.isArray(options.targetNodeIds) && options.targetNodeIds.length
          ? options.targetNodeIds
          : null;
        const scopedSpecs = targetIds
          ? Object.fromEntries(
              targetIds
                .filter(id => specs && Object.prototype.hasOwnProperty.call(specs, id))
                .map(id => [id, specs[id]]),
            )
          : specs;
        return [
          { path: '材料/招标附表原表二维结构.json', content: `${JSON.stringify(scopedSpecs, null, 2)}\n` },
        ];
      },
    },
    'tender.analysis': {
      has: () => {
        const plan = workspaceStore.loadTechnicalPlan();
        if (textOf(plan.outlineData?.project_overview || plan.projectOverview)) return true;
        return Object.values(plan.bidAnalysisTasks || {}).some(task => task?.status === 'success' && textOf(task.content));
      },
      getPath: () => '',
      read: () => {
        const plan = workspaceStore.loadTechnicalPlan();
        const projectOverview = textOf(plan.outlineData?.project_overview || plan.projectOverview);
        const bidAnalysisFactsText = formatBidAnalysisFactsForPrompt(plan);
        const bidKeyInfoText = formatBidKeyInfoForPrompt(projectOverview, bidAnalysisFactsText);
        const bidRequirementsText = buildBidRequirementsText(plan);
        const businessRequirementsText = formatBusinessAnalysisReferences(plan.bidAnalysisTasks);
        const scoringReferences = readScoringReferences(plan.bidAnalysisTasks);
        return {
          projectOverview,
          bidAnalysisFactsText,
          bidKeyInfoText,
          bidRequirementsText,
          businessRequirementsText,
          scoringReferences,
        };
      },
      collectFiles: () => {
        const data = definitions['tender.analysis'].read();
        const combined = [
          data.bidKeyInfoText,
          data.bidRequirementsText,
          data.businessRequirementsText,
        ].filter(Boolean).join('\n\n') || '未提供';
        const files = [
          { path: '材料/招标关键信息与评分要求.md', content: `${combined}\n` },
        ];
        if (data.scoringReferences.technical) {
          files.push({ path: '材料/技术评分要求.md', content: `${data.scoringReferences.technical}\n` });
        }
        if (data.scoringReferences.business) {
          files.push({ path: '材料/商务评分要求.md', content: `${data.scoringReferences.business}\n` });
        }
        return files;
      },
    },
    'project.settings': {
      has: () => Boolean(resolveExportTemplate(workspaceStore.loadTechnicalPlan())),
      getPath: () => path.join(getContentBodyDir(), '所选模板配置.json'),
      read: () => {
        const plan = workspaceStore.loadTechnicalPlan();
        const exportTemplate = resolveExportTemplate(plan);
        const wordControl = plan.outlineWordControlSnapshot || plan.outlineWordControlOptions || { minimumWords: 0, maximumWords: 0, sectionWords: 0 };
        const { bidSectionMode, selectedBidSection } = extractBidSectionSnapshot(plan);
        return {
          bidSectionMode,
          selectedBidSection,
          darkBidMode: plan.darkBidMode || null,
          isDarkBid: plan.darkBidMode === 'dark',
          globalFactsMode: plan.globalFactsMode || 'fabricate',
          outlineMode: plan.outlineMode || 'standalone-technical',
          outlineExpansionMode: plan.outlineExpansionMode || 'ai-complement',
          wordControl,
          contentGenerationOptions: plan.contentGenerationOptions || {},
          exportTemplateId: plan.exportTemplateId || '',
          exportTemplate,
          referenceKnowledgeDocumentIds: plan.referenceKnowledgeDocumentIds || [],
        };
      },
      collectFiles: () => {
        const settings = definitions['project.settings'].read();
        const files = [
          {
            path: '材料/项目属性与生成配置.json',
            content: `${JSON.stringify({
              bidSectionMode: settings.bidSectionMode,
              selectedBidSection: settings.selectedBidSection,
              darkBidMode: settings.darkBidMode,
              isDarkBid: settings.isDarkBid,
              globalFactsMode: settings.globalFactsMode,
              outlineMode: settings.outlineMode,
              wordControl: settings.wordControl,
              contentGenerationOptions: settings.contentGenerationOptions,
              exportTemplateId: settings.exportTemplateId,
            }, null, 2)}\n`,
          },
        ];
        if (settings.exportTemplate) {
          const tplJson = `${JSON.stringify(settings.exportTemplate, null, 2)}\n`;
          writeUtf8Atomic(path.join(getContentBodyDir(), '所选模板配置.json'), tplJson);
          files.push({ path: '所选模板配置.json', content: tplJson });
        }
        return files;
      },
    },
    'outline.tree': {
      has: () => Boolean(workspaceStore.loadTechnicalPlan()?.outlineData?.outline?.length),
      getPath: () => '',
      read: () => {
        const raw = workspaceStore.loadTechnicalPlan()?.outlineData?.outline || [];
        const outline = numberOutline(raw);
        return {
          outline,
          leaves: collectOutlineLeaves(outline),
          markdown: buildOutlineInput(outline),
        };
      },
      collectFiles: () => {
        const data = definitions['outline.tree'].read();
        return [
          { path: '材料/投标文件目录.json', content: `${JSON.stringify({ outline: data.outline }, null, 2)}\n` },
          { path: '材料/投标文件目录.md', content: `${data.markdown}\n` },
        ];
      },
    },
    'facts.global': {
      has: () => {
        const plan = workspaceStore.loadTechnicalPlan();
        return plan?.globalFactsTask?.status === 'success' && Boolean(formatGlobalFactsForPrompt(plan?.globalFacts).trim());
      },
      getPath: () => path.join(getContentBodyDir(), '全局事实设定.md'),
      read: () => {
        const plan = workspaceStore.loadTechnicalPlan();
        const markdown = formatGlobalFactsForPrompt(plan?.globalFacts || []);
        return {
          groups: plan?.globalFacts || [],
          globalFactsMode: plan?.globalFactsMode || 'fabricate',
          markdown,
        };
      },
      collectFiles: () => {
        const { markdown } = definitions['facts.global'].read();
        if (!markdown) return [];
        const text = `${markdown}\n`;
        writeUtf8Atomic(path.join(getContentBodyDir(), '全局事实设定.md'), text);
        return [{ path: '材料/全局事实设定.md', content: text }];
      },
    },
    'credentials.library': {
      has: () => Boolean(credentialLibraryService),
      getPath: () => '',
      read: () => {
        const snapshot = credentialLibraryService?.load?.() || {};
        const hasOwnCostEngineer = detectHasOwnCostEngineer(snapshot);
        return {
          raw: snapshot,
          formatted: buildCredentialLibraryInput(snapshot),
          hasOwnCostEngineer,
          imageIds: new Set((snapshot.images || []).map(img => img.imageId)),
        };
      },
      collectFiles: () => {
        const { formatted, hasOwnCostEngineer } = definitions['credentials.library'].read();
        return [
          {
            path: '材料/企业资信库.json',
            content: `${JSON.stringify({ has_own_cost_engineer: hasOwnCostEngineer, ...formatted }, null, 2)}\n`,
          },
        ];
      },
    },
    'knowledge.selected': {
      has: () => {
        const ids = workspaceStore.loadTechnicalPlan()?.referenceKnowledgeDocumentIds || [];
        return ids.length > 0 && Boolean(kbReader?.readReferences);
      },
      getPath: () => '',
      read: (options = {}) => {
        const ids = workspaceStore.loadTechnicalPlan()?.referenceKnowledgeDocumentIds || [];
        if (!ids.length || !kbReader?.readReferences) return { documentIds: [], references: [] };
        const includeMarkdown = options.includeMarkdown !== false;
        const references = kbReader.readReferences(ids, { includeMarkdown, includeItems: true });
        return { documentIds: ids, references };
      },
      collectFiles: () => {
        const { documentIds, references } = definitions['knowledge.selected'].read({ includeMarkdown: true });
        if (!documentIds.length) return [];
        const files = [];
        const index = [];
        for (const id of documentIds) {
          const ref = references.find(entry => entry.document.id === id);
          if (!ref?.markdown?.trim()) {
            throw new Error(`选中的知识库缺少完整正文：${ref?.document?.file_name || id}`);
          }
          const relFile = `知识库/${encodeURIComponent(id)}.md`;
          files.push({ path: relFile, content: ref.markdown });
          index.push({
            document_id: id,
            file: relFile,
            document: ref.document,
            items: (ref.items || []).map(item => ({
              id: `${id}::${item.id}`,
              title: item.title,
              resume: item.resume,
            })),
          });
        }
        files.push({ path: '知识库/索引.json', content: `${JSON.stringify(index, null, 2)}\n` });
        return files;
      },
    },
    'uploads.original_plan': {
      has: () => {
        const plan = workspaceStore.loadTechnicalPlan();
        return Boolean(plan?.originalPlanFile?.markdownPath && textOf(workspaceStore.readOriginalPlanMarkdown?.()));
      },
      getPath: () => getTechnicalPlanOriginalPlanMarkdownPath(app),
      read: () => {
        const plan = workspaceStore.loadTechnicalPlan();
        const markdown = workspaceStore.readOriginalPlanMarkdown?.() || '';
        const sourceHash = textOf(markdown)
          ? crypto.createHash('sha256').update(textOf(markdown), 'utf8').digest('hex')
          : '';
        return {
          file: plan?.originalPlanFile || null,
          markdown,
          sourceHash,
          source: textOf(markdown) ? createOriginalSource(markdown) : null,
        };
      },
      collectFiles: (options = {}) => {
        const { markdown, source } = definitions['uploads.original_plan'].read();
        if (!source) return [];
        const contentBodyDir = getContentBodyDir();
        const copied = new Set();
        for (const ref of originalImageReferences(markdown)) {
          const assetRef = toRestoredImageAssetRef(ref);
          if (copied.has(assetRef)) continue;
          const dest = path.join(contentBodyDir, assetRef);
          if (!fs.existsSync(dest)) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(workspaceStore.resolveOriginalImagePath(ref), dest);
          }
          copied.add(assetRef);
        }
        const { outline, leaves } = definitions['outline.tree'].read();
        const activeBusinessChapterIds = workspaceStore.hasBidTemplate?.()
          ? new Set(collectActiveBidTemplateChapterIds(workspaceStore.readBidTemplateChapterMetadata(), outline))
          : new Set();
        const targetIdSet = Array.isArray(options.targetNodeIds) && options.targetNodeIds.length
          ? new Set(options.targetNodeIds)
          : new Set(leaves.filter(({ item }) => isEffectiveHtmlBodyLeaf(item, activeBusinessChapterIds)).map(({ item }) => item.id));
        const targetContexts = leaves.filter(({ item }) => targetIdSet.has(item.id));
        const targetsText = targetContexts.map(({ item, parentChapters, siblingChapters }) => {
          const parentPath = (parentChapters || []).map(p => `${p.number} ${p.title || '未命名章节'}`).join(' > ') || '无';
          const siblings = (siblingChapters || []).filter(s => s.id !== item.id).map(s => `${s.number} ${s.title || '未命名章节'}`).join('；') || '无';
          return `- node_id: ${item.id}\n  显示编号: ${item.number}\n  标题: ${item.title || '未命名章节'}\n  描述: ${item.description || ''}\n  上级章节: ${parentPath}\n  同级章节: ${siblings}`;
        }).join('\n');
        const analysis = definitions['tender.analysis'].read();
        const facts = definitions['facts.global'].read();
        const factTitles = JSON.stringify([...new Set((facts.groups || []).map(g => String(g.title || '').trim()).filter(Boolean))]);
        return buildOriginalRestorationFiles({
          source,
          targetsText,
          contextText: `${analysis.bidKeyInfoText}\n\n全局事实变量标题：\n${factTitles}`,
          coveredRanges: [],
        }).files;
      },
    },
    'uploads.priced_boq': {
      has: () => Boolean(workspaceStore.getPricedBoqSourceInfo?.()),
      getPath: () => workspaceStore.getPricedBoqSourceInfo?.()?.absoluteSourcePath || '',
      read: () => workspaceStore.getPricedBoqSourceInfo?.() || null,
      collectFiles: () => {
        const info = workspaceStore.getPricedBoqSourceInfo?.();
        if (!info) return [];
        return [
          { path: '材料/已上传已标价工程量清单.md', content: `${textOf(info.markdown) || '未提取到文本'}\n` },
          {
            path: '材料/已上传已标价工程量清单信息.json',
            content: `${JSON.stringify({
              fileName: info.fileName,
              sourceKind: info.sourceKind,
              absoluteSourcePath: info.absoluteSourcePath,
            }, null, 2)}\n`,
          },
        ];
      },
    },
    'bid_template.base_docx': {
      has: () => Boolean(workspaceStore.hasBidTemplate?.()),
      getPath: () => (workspaceStore.hasBidTemplate?.()
        ? workspaceStore.resolveWorkspaceFilePath(workspaceStore.getBidTemplateBaseRelativePath())
        : ''),
      read: () => ({
        exists: Boolean(workspaceStore.hasBidTemplate?.()),
        baseRelativePath: workspaceStore.getBidTemplateBaseRelativePath(),
        blankRelativePath: workspaceStore.getBidTemplateBlankRelativePath(),
        generatedBaseRelativePath: workspaceStore.getBidTemplateGeneratedBaseRelativePath(),
        outputRelativePath: workspaceStore.getBidTemplateRelativePath(),
        outputPath: workspaceStore.getBidTemplatePath(),
      }),
      collectFiles: () => [],
    },
    'bid_template.fields': {
      has: () => Boolean(workspaceStore.hasBidTemplate?.()),
      getPath: () => workspaceStore.getBidTemplateScanPath?.() || workspaceStore.getBidTemplateFieldsPath(),
      read: () => (workspaceStore.hasBidTemplate?.() ? workspaceStore.readBidTemplateChapterMetadata() : { chapters: [], fields: [] }),
      collectFiles: async (options = {}) => {
        if (!workspaceStore.hasBidTemplate?.()) return [];
        const scan = workspaceStore.readBidTemplateScan();
        const fullText = workspaceStore.readBidTemplateText();
        const { outline, leaves } = definitions['outline.tree'].read();
        const leafById = new Map(leaves.map(({ item }) => [item.id, item]));
        const nonRuleChapterIdSet = new Set(
          (scan.chapters || [])
            .filter(ch => !ch.rule_page && leafById.get(ch.id)?.content_mode !== 'rule-page')
            .map(ch => ch.id),
        );
        const activeIds = collectActiveBidTemplateChapterIds(scan, outline);
        const requestedIds = Array.isArray(options.targetNodeIds) && options.targetNodeIds.length
          ? options.targetNodeIds
          : activeIds;
        const targetIds = requestedIds.filter(id => nonRuleChapterIdSet.has(id));
        const parts = splitTemplateText(fullText);
        const slicedText = sliceTemplateText(parts, targetIds);
        const slicedScan = sliceCandidates(scan, targetIds);
        const chaptersInfo = (slicedScan.chapters || []).map((ch) => {
          const leaf = leafById.get(ch.id);
          const autoFill = ch.auto_fill !== false;
          return {
            chapter_id: ch.id,
            number: leaf?.number || '',
            title: ch.title,
            content_mode: leaf?.content_mode || '',
            auto_fill: autoFill,
            ...(autoFill && !ch.has_body_content ? { title_only: true } : {}),
            has_table: Boolean(ch.has_table),
            candidate_count: Number(ch.candidate_count || 0),
            default_heading_locator: ch.default_heading_locator || null,
          };
        });
        return [
          {
            path: CHAPTER_TEXT_INPUT_FILE,
            content: `${slicedText}\n`,
          },
          {
            path: CHAPTER_CANDIDATES_INPUT_FILE,
            content: `${JSON.stringify({
              chapters: chaptersInfo,
              contexts: slicedScan.contexts || [],
              candidates: slicedScan.candidates || [],
            }, null, 2)}\n`,
          },
        ];
      },
    },
    'bid_template.rule_tables': {
      has: () => Boolean(workspaceStore.hasBidTemplate?.()),
      getPath: () => '',
      read: () => workspaceStore.readRulePageTables?.() || null,
      collectFiles: async (options = {}) => {
        if (!workspaceStore.hasBidTemplate?.()) return [];
        const scan = workspaceStore.readBidTemplateScan();
        const fullText = workspaceStore.readBidTemplateText();
        const { outline, leaves } = definitions['outline.tree'].read();
        const analysis = definitions['tender.analysis'].read();
        const leafById = new Map(leaves.map(({ item }) => [item.id, item]));
        const allRuleIds = collectRulePageChapterIds(outline, scan);
        const requestedIds = Array.isArray(options.targetNodeIds) && options.targetNodeIds.length
          ? options.targetNodeIds.filter(id => allRuleIds.includes(id))
          : allRuleIds;
        const parts = splitTemplateText(fullText);
        const slicedText = sliceTemplateText(parts, requestedIds);
        const slicedScan = sliceCandidates(scan, requestedIds);
        const refKeys = new Set();
        const chaptersInfo = (slicedScan.chapters || []).map((ch) => {
          const leaf = leafById.get(ch.id);
          const ruleBasis = leaf?.rule_basis || null;
          for (const key of RULE_BASIS_KEYS[ruleBasis] || []) refKeys.add(key);
          return {
            chapter_id: ch.id,
            number: leaf?.number || '',
            title: ch.title,
            rule_page: true,
            rule_basis: ruleBasis,
            basis_note: describeRuleBasis(ruleBasis, analysis.scoringReferences),
            has_table: Boolean(ch.has_table),
            candidate_count: Number(ch.candidate_count || 0),
            default_heading_locator: ch.default_heading_locator || null,
          };
        });
        const files = [
          {
            path: CHAPTER_TEXT_INPUT_FILE,
            content: `${slicedText}\n`,
          },
          {
            path: CHAPTER_CANDIDATES_INPUT_FILE,
            content: `${JSON.stringify({
              chapters: chaptersInfo,
              contexts: slicedScan.contexts || [],
              candidates: slicedScan.candidates || [],
            }, null, 2)}\n`,
          },
        ];
        for (const [key, reference] of Object.entries(BUSINESS_SCORING_REFERENCES)) {
          if (refKeys.has(key) && analysis.scoringReferences[key]) {
            files.push({ path: reference.file, content: `${analysis.scoringReferences[key]}\n` });
          }
        }
        return files;
      },
      persist: async (payload = {}) => {
        workspaceStore.saveRulePageTables({
          version: RULE_PAGE_TABLES_VERSION,
          updated_at: payload.updated_at || new Date().toISOString(),
          tables: payload.tables || [],
        });
      },
    },
    'specs.restricted_html': {
      has: () => true,
      getPath: (subPath = '') => (subPath ? path.join(RESOURCE_DIR, subPath) : RESOURCE_DIR),
      read: (options = {}) => buildRestrictedHtmlSpecs(workspaceStore.loadTechnicalPlan(), options),
      collectFiles: (options = {}) => {
        const specs = buildRestrictedHtmlSpecs(workspaceStore.loadTechnicalPlan(), options);
        const contentBodyDir = getContentBodyDir();
        writeUtf8Atomic(path.join(contentBodyDir, '受限HTML生成规范.md'), specs.rules);
        writeUtf8Atomic(path.join(contentBodyDir, '配图类型对照表.md'), specs.imageTypes);
        writeUtf8Atomic(path.join(contentBodyDir, '正文模板.html'), specs.template);
        return [
          { path: '规范/受限HTML生成规范.md', content: specs.rules },
          { path: '规范/配图类型对照表.md', content: specs.imageTypes },
          { path: '规范/正文模板.html', content: specs.template },
        ];
      },
    },
    'runtime.restored_drafts': {
      has: () => Boolean(readRestoredDraftsMap().sourceHash),
      getPath: (subPath = '') => path.join(getContentBodyDir(), '已还原底稿', subPath),
      read: () => readRestoredDraftsMap(),
      collectFiles: (options = {}) => {
        const { sourceHash, drafts } = readRestoredDraftsMap();
        const wantedSet = Array.isArray(options.targetNodeIds) && options.targetNodeIds.length
          ? new Set(options.targetNodeIds)
          : null;
        const entries = Object.entries(drafts).filter(([nodeId]) => !wantedSet || wantedSet.has(nodeId));
        if (!entries.length) return [];
        const files = [];
        const indexOut = {};
        for (const [nodeId, entry] of entries) {
          const relFile = `已还原底稿/${encodeURIComponent(nodeId)}.md`;
          const content = String(entry.content || '');
          files.push({ path: relFile, content });
          indexOut[nodeId] = {
            file: relFile,
            words: entry.words ?? countReadableWords(content),
            images: entry.images || [...new Set(originalImageReferences(content))].map(source_ref => ({
              source_ref,
              asset_ref: toRestoredImageAssetRef(source_ref),
            })),
          };
        }
        files.push({
          path: '已还原底稿/index.json',
          content: `${JSON.stringify({ source_hash: sourceHash, drafts: indexOut }, null, 2)}\n`,
        });
        return files;
      },
    },
    'runtime.section_artifacts': {
      has: () => fs.existsSync(path.join(getContentBodyDir(), '正文')),
      getPath: (subPath = '') => (subPath ? path.join(getContentBodyDir(), subPath) : getContentBodyDir()),
      read: () => {
        const contentBodyDir = getContentBodyDir();
        const outline = workspaceStore.loadTechnicalPlan()?.outlineData?.outline || [];
        return {
          contentBodyDir,
          completedBodyDigest: collectCompletedBodyDigest(contentBodyDir, outline),
        };
      },
      collectFiles: (options = {}) => {
        const contentBodyDir = getContentBodyDir();
        const { outline, leaves } = definitions['outline.tree'].read();
        const completedBodyDigest = collectCompletedBodyDigest(contentBodyDir, outline);
        const files = [
          { path: '材料/已生成通用正文摘要.json', content: `${JSON.stringify(completedBodyDigest, null, 2)}\n` },
        ];
        if (Array.isArray(options.targetNodeIds) && options.targetNodeIds.length > 0) {
          const wantedIds = new Set(options.targetNodeIds);
          const hasUploadedBoq = Boolean(workspaceStore.getPricedBoqSourceInfo?.());
          const activeBusinessChapterIds = workspaceStore.hasBidTemplate?.()
            ? new Set(collectActiveBidTemplateChapterIds(workspaceStore.readBidTemplateChapterMetadata(), outline))
            : new Set();
          const auditTargets = leaves
            .filter(({ item }) => wantedIds.has(item.id) && isEffectiveHtmlBodyLeaf(item, activeBusinessChapterIds))
            .map(({ item, parentChapters }) => {
              const isExternalBoq = Boolean(hasUploadedBoq && item.content_mode === 'priced-boq');
              return {
                id: item.id,
                number: item.number,
                title: item.title,
                content_mode: item.content_mode,
                chapter_path: [...(parentChapters || []).map(p => p.title), item.title].join(' > '),
                file: `正文/${encodeURIComponent(item.id)}.html`,
                uploaded_external: isExternalBoq,
                readonly: isExternalBoq,
              };
            })
            .filter(sec => fs.existsSync(path.join(contentBodyDir, sec.file)));
          files.push({
            path: '审计范围.json',
            content: `${JSON.stringify({ targets: auditTargets }, null, 2)}\n`,
          });
        }
        return files;
      },
    },
    'runtime.facts': {
      has: () => Object.keys(workspaceStore.readContentGenerationRuntime?.()?.runtimeFacts || {}).length > 0,
      getPath: () => '',
      read: () => workspaceStore.readContentGenerationRuntime?.()?.runtimeFacts || {},
      collectFiles: () => {
        const facts = definitions['runtime.facts'].read();
        const files = [
          { path: '材料/运行时动态事实.json', content: `${JSON.stringify(facts, null, 2)}\n` },
        ];
        const bodyDir = getContentBodyDir();
        const computedItemizedPath = path.join(bodyDir, '专项数据', 'itemized-pricing-computed.json');
        const placeholderItemizedPath = path.join(bodyDir, '专项数据', 'itemized-pricing-placeholder.json');
        if (fs.existsSync(computedItemizedPath)) {
          files.push({
            path: '材料/已核定分项报价台账.json',
            content: fs.readFileSync(computedItemizedPath, 'utf8'),
          });
        } else if (fs.existsSync(placeholderItemizedPath)) {
          files.push({
            path: '材料/已核定分项报价台账.json',
            content: fs.readFileSync(placeholderItemizedPath, 'utf8'),
          });
        }
        return files;
      },
    },
    'runtime.business_summary': {
      has: () => Boolean(workspaceStore.readBusinessChapterArtifacts?.()?.length),
      getPath: () => workspaceStore.getBusinessChaptersDir?.() || '',
      read: () => {
        const { outline } = definitions['outline.tree'].read();
        return summarizeBusinessChapterArtifacts({ workspaceStore, outline });
      },
      collectFiles: () => {
        const summary = definitions['runtime.business_summary'].read();
        return [
          {
            path: BUSINESS_SUMMARY_INPUT_FILE,
            content: `${JSON.stringify(summary, null, 2)}\n`,
          },
        ];
      },
    },
    'runtime.business_outputs': {
      has: () => Boolean(workspaceStore.hasBidTemplate?.()),
      getPath: () => workspaceStore.getBidTemplatePath(),
      read: () => ({
        bidTemplatePath: workspaceStore.getBidTemplatePath(),
        fields: workspaceStore.hasAssembledBidTemplate?.() ? workspaceStore.readBidTemplateFields() : null,
        rulePageTables: workspaceStore.readRulePageTables?.() || null,
      }),
      collectFiles: () => [],
    },
  };

  // 校验 materialId 已注册并返回对应定义。
  function requireDefinition(materialId) {
    const def = definitions[materialId];
    if (!def) throw new Error(`未注册的材料 ID：${materialId}`);
    return def;
  }

  return {
    MATERIAL_IDS: Object.keys(definitions),
    getContentBodyDir,

    // 判断指定材料当前是否已就绪且有效。
    has(materialId) {
      return Boolean(requireDefinition(materialId).has());
    },

    // 按材料 ID 读取最新结构化数据或 UTF-8 文本。
    read(materialId, options = {}) {
      return requireDefinition(materialId).read(options);
    },

    // 按材料 ID 对称持久化结构化业务产物。
    async persist(materialId, payload, options = {}) {
      const def = requireDefinition(materialId);
      if (typeof def.persist !== 'function') {
        throw new Error(`材料 ${materialId} 为只读输入材料，不支持 persist 写入`);
      }
      return await def.persist(payload, options);
    },

    // 获取文件型材料的绝对路径。
    getPath(materialId, subPath = '') {
      return requireDefinition(materialId).getPath(subPath);
    },

    // 按规则声明的 materialIds 数组收集会话工作区文件列表（供 piRuntimeService 在工作区创建后统一写入并纳入输入只读基线）。
    async collectWorkspaceFiles(materialIds = [], options = {}) {
      fs.mkdirSync(getContentBodyDir(), { recursive: true });
      const fileMap = new Map();
      for (const id of materialIds) {
        const produced = await requireDefinition(id).collectFiles(options);
        for (const entry of produced || []) {
          fileMap.set(entry.path.replace(/\\/g, '/'), entry.content);
        }
      }
      return [...fileMap.entries()].map(([relPath, content]) => ({ path: relPath, content }));
    },

    // 按规则声明的 materialIds 数组将材料挂载写入目标会话工作区。
    async mountToWorkspace(materialIds = [], targetWorkspaceDir, options = {}) {
      fs.mkdirSync(targetWorkspaceDir, { recursive: true });
      const files = await this.collectWorkspaceFiles(materialIds, options);
      for (const file of files) {
        writeUtf8Atomic(path.join(targetWorkspaceDir, file.path), file.content);
      }
      return files;
    },

    // 构造传递给内置规则层和专项指南的确定性 ProjectContext 快照。
    buildProjectContext({ mode = 'normal', targetNodes = [], userRequirement = '' } = {}) {
      const plan = workspaceStore.loadTechnicalPlan();
      const options = plan.contentGenerationOptions || {};
      const wordControl = plan.outlineWordControlSnapshot || plan.outlineWordControlOptions || { minimumWords: 0, maximumWords: 0, sectionWords: 0 };
      const outline = numberOutline(plan.outlineData?.outline || []);
      const hasBidTemplate = Boolean(workspaceStore.hasBidTemplate?.());
      const templatePayload = hasBidTemplate ? workspaceStore.readBidTemplateChapterMetadata() : null;
      const activeBusinessChapterSet = hasBidTemplate
        ? new Set(collectActiveBidTemplateChapterIds(templatePayload, outline))
        : new Set();
      const hasRulePageChapters = hasBidTemplate
        && collectRulePageChapterIds(outline, templatePayload).length > 0;
      const boqInfo = workspaceStore.getPricedBoqSourceInfo?.() || null;
      const { drafts } = readRestoredDraftsMap();
      const hasRestoredDrafts = definitions['runtime.restored_drafts'].has();

      const leafContextMap = new Map(
        collectOutlineLeaves(outline).map(entry => [
          entry.item.id,
          {
            item: entry.item,
            chapterPath: [...(entry.parentChapters || []).map(p => p.title), entry.item.title].join(' > '),
          },
        ]),
      );

      const normalizedTargetNodes = targetNodes.map((raw) => {
        const nodeId = typeof raw === 'string' ? raw : raw.id;
        const found = leafContextMap.get(nodeId);
        const item = found?.item || raw;
        return {
          id: nodeId,
          number: item.number || raw.number || '',
          title: item.title || raw.title || '',
          description: item.description || raw.description || '',
          chapterPath: found?.chapterPath || raw.chapterPath || item.title || '',
          file: `正文/${encodeURIComponent(nodeId)}.html`,
          ...(item.rule_basis ? { ruleBasis: item.rule_basis } : {}),
          hasRestoredDraft: Boolean(hasRestoredDrafts && drafts[nodeId]),
          hasTemplateForm: activeBusinessChapterSet.has(nodeId),
        };
      });

      const hasOriginalPlan = definitions['uploads.original_plan'].has();
      const originalPlanPartPaths = hasOriginalPlan
        ? splitNumberedView(numberMarkdownLines(definitions['uploads.original_plan'].read().source.content)).map(p => p.path)
        : [];

      const { bidSectionMode, selectedBidSection } = extractBidSectionSnapshot(plan);

      return {
        mode,
        bidSectionMode,
        ...(selectedBidSection ? { selectedBidSection } : {}),
        isDarkBid: plan.darkBidMode === 'dark',
        globalFactsMode: plan.globalFactsMode === 'omit' || plan.globalFactsMode === 'placeholder' ? plan.globalFactsMode : 'fabricate',
        useAiImages: Boolean(options.useAiImages),
        useHtmlImages: Boolean(options.useHtmlImages),
        imageQuantity: Number(options.imageQuantity ?? 0),
        codingImageOptimization: Boolean(options.codingImageOptimization),
        tableRequirement: options.tableRequirement || 'heavy',
        wordCountRepair: Boolean(options.wordCountRepair),
        layoutCheck: Boolean(options.layoutCheck),
        minimumWords: Number(wordControl.minimumWords || 0),
        maximumWords: Number(wordControl.maximumWords || 0),
        sectionWords: Number(wordControl.sectionWords || 0),
        hasOriginalPlan,
        originalPlanPartPaths,
        hasRestoredDrafts,
        hasSelectedKnowledge: definitions['knowledge.selected'].has(),
        hasBidTemplate,
        hasRulePageChapters,
        hasUploadedPricedBoq: Boolean(boqInfo),
        uploadedPricedBoqKind: boqInfo ? boqInfo.sourceKind : null,
        hasOwnCostEngineer: detectHasOwnCostEngineer(credentialLibraryService),
        targetNodes: normalizedTargetNodes,
        ...(userRequirement ? { userRequirement: String(userRequirement) } : {}),
      };
    },
  };
}

module.exports = {
  createMaterialCatalog,
  buildCredentialLibraryInput,
  detectHasOwnCostEngineer,
  formatGlobalFactsForPrompt,
  formatBidAnalysisFactsForPrompt,
  formatBidKeyInfoForPrompt,
  formatBusinessAnalysisReferences,
  buildBidRequirementsText,
  readScoringReferences,
  toRestoredImageAssetRef,
};
