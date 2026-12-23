const { AI_IMAGE_STYLES } = require('../../aiImageStyles.cjs');
const {
  resolveImageKinds,
  imageKindNames,
  imageGenerationList,
  imageKindList,
} = require('../../contentImageKinds.cjs');
const {
  TASK_DIR,
  SECTION_MODIFICATION_SUBDIR,
  TASK_FILE_WRITING,
  taskFilePath,
} = require('../../contentGenerationTaskFiles.cjs');
const { writingInstructions } = require('../../contentTools/aiBatchRequesterTool.cjs');
const { SUBMISSION_FIX_TOOL, SUBMISSION_FIX_PARALLEL_THRESHOLD } = require('../../contentTools/subagentSectionEditorTool.cjs');

const CONTENT_MODE = 'ai-generate';
const PLANNING_OUTPUT_FILE = '任务/基础编排.json';
const RESULT_OUTPUT_FILE = '正文生成结果.json';
const ADDED_SECTION_TARGET_WORDS = 3000;
const TABLE_REQUIREMENT_LABELS = {
  none: '不要',
  light: '少量',
  moderate: '适中',
  heavy: '大量',
};

const CONTENT_PLAN_ITEM_SCHEMA = {
  type: 'object',
  required: ['writing_focus', 'knowledge', 'table', 'image_suitability_score', 'target_words'],
  additionalProperties: false,
  properties: {
    writing_focus: { type: 'string', minLength: 1 },
    target_words: { type: 'integer', minimum: 0 },
    image_suitability_score: { type: 'integer', minimum: 0, maximum: 10 },
    knowledge: {
      type: 'object',
      required: ['item_ids'],
      additionalProperties: false,
      properties: {
        item_ids: { type: 'array', uniqueItems: true, items: { type: 'string', minLength: 1 } },
      },
    },
    table: {
      type: 'object',
      required: ['needed', 'purpose'],
      additionalProperties: false,
      properties: {
        needed: { type: 'boolean' },
        purpose: { type: 'string' },
      },
    },
  },
};

const CONTENT_PLANNING_JSON_SCHEMA = {
  type: 'object',
  required: ['plans'],
  additionalProperties: false,
  properties: {
    plans: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['id', 'content_plan'],
        additionalProperties: false,
        properties: {
          id: { type: 'string', minLength: 1 },
          content_plan: CONTENT_PLAN_ITEM_SCHEMA,
        },
      },
    },
  },
};

const RESULT_MANIFEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['sections'],
  properties: {
    sections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['section_id', 'file', 'words'],
        properties: {
          section_id: { type: 'string', minLength: 1 },
          file: { type: 'string', minLength: 1 },
          words: { type: 'integer', minimum: 1 },
        },
      },
    },
  },
};

// 计算全文目标字数基准。
function getContentWordTarget({ minimumWords = 0, maximumWords = 0 }) {
  if (minimumWords > 0 && maximumWords > 0) return Math.round((minimumWords + maximumWords) / 2);
  return Math.round(minimumWords > 0 ? minimumWords * 1.2 : maximumWords * 0.8);
}

// 计算表格数量上限。
function maxTablesForRequirement(requirement, leafCount) {
  if (requirement === 'none') return 0;
  if (requirement === 'light') return Math.floor(Math.max(0, leafCount) * 0.2);
  if (requirement === 'moderate') return Math.floor(Math.max(0, leafCount) * 0.4);
  return null;
}

// 构造事实缺失处理中文规则说明。
function globalFactsInstructions(mode) {
  const requirement = mode === 'placeholder'
    ? '事实缺失处理方式：保留正文中需要说明的事项；核对相关参考材料后仍无法确定的具体事实，以“【待填写】”标记。已有占位符保持原样，不自行补入具体值。'
    : mode === 'omit'
      ? '事实缺失处理方式：保留必要事项，并采用不依赖未知具体值的概括性表述。未经参考材料提供，不得补入具体人员、时间、地点、业绩、证书或规格型号。'
      : '事实缺失处理方式：核对相关参考材料后仍缺少必要信息时，允许结合项目背景补充设定。新增设定应符合项目语境，并在各小节中保持一致。';
  return `${requirement} 补充事实前，应先核对相关参考材料和全局事实设定。只有未找到明确依据时，才适用当前事实缺失处理方式；材料与全局事实冲突时，以全局事实为准。允许补充设定只适用于缺失信息，不得覆盖或改变全局事实。禁止生成没有实际依据的引用。`;
}

// 构造配图统筹分配说明（含暗标纯黑白灰阶附加要求）。
function buildImageInstructions(projectContext) {
  const kinds = resolveImageKinds({
    imageQuantity: projectContext.imageQuantity,
    useAiImages: projectContext.useAiImages,
    useHtmlImages: projectContext.useHtmlImages,
  });
  if (!kinds.length) {
    return `无图：不安排配图、不留图片占位、不调用配图工具。${projectContext.hasRestoredDrafts ? '已有原图按提供的对应关系复用，不受无图限制。' : ''}`;
  }
  const hasAi = kinds.includes('ai');
  const darkClause = projectContext.isDarkBid
    ? '\n【暗标配图强制要求】：本项目为暗标，所有新增配图必须为 100% 纯黑白灰阶（HTML/SVG 源码仅允许 #ffffff 白底与中性黑白灰色值 R=G=B，AI 生图须在提示词明确指定纯黑白单色线条工程示意图，全图禁止出现任何彩色或企业名称徽标）。'
    : '';
  const aiDiversity = hasAi
    ? `\nAI 图片画面差异化：每张新增 AI 图片确定画面类型、主体、视角景别和画面形式（可选：${Object.values(AI_IMAGE_STYLES).map(({ label, usage }) => `${label}（${usage}）`).join('、')}），全文分散避免重复。`
    : '';
  return `配图：按 正文编排决策.json 中的 image_layout_quota 安排新增图片（可使用的生成方式：${imageKindNames(kinds)}）。image_needed=true 的小节可承接布局，名额为 0 的布局不使用。查阅 规范/配图类型对照表.md 确定生成方式。${aiDiversity}${darkClause}`;
}

// 构造阶段 1（基础编排）提示词。
function buildPlanningStagePrompt(projectContext) {
  const totalWordTarget = getContentWordTarget(projectContext);
  const targetCount = projectContext.targetNodes.length;
  const maxTables = maxTablesForRequirement(projectContext.tableRequirement, targetCount);
  const tableLabel = TABLE_REQUIREMENT_LABELS[projectContext.tableRequirement] || '大量';
  const wordInstruction = totalWordTarget > 0
    ? `本次目标小节合计目标字数为 ${totalWordTarget} 字（共 ${targetCount} 节），结合各节重要程度与内容量分配正整数 target_words（程序会按比例精确取整校正）。`
    : `未设置全文字数目标，每节 target_words 填 ${projectContext.sectionWords || 0}（0 表示不限制）。`;
  const tableInstruction = projectContext.tableRequirement === 'none'
    ? '表格需求为“不要”，所有小节 table.needed 必须填 false，table.purpose 填空字符串。'
    : projectContext.tableRequirement === 'heavy'
      ? '表格需求为“大量”，适合用表格表达职责、参数、步骤或风险的小节将 table.needed 设为 true 并写明 purpose。'
      : `表格需求为“${tableLabel}”，上限约 ${maxTables} 节，仅最适合的小节将 table.needed 设为 true。`;

  return `你负责本次投标技术方案通用 AI 正文生成，现在先执行【阶段 1：基础编排】（不要提前生成正文 HTML 或配图）。
工作区已挂载材料（直接按下方路径用 \`read\` 读取，无需运行目录扫描命令）：
- 材料/投标文件目录.json：完整目录结构。
- 材料/招标关键信息与评分要求.md（及 材料/招标文件原文.md）：项目背景与评分重点。
- 知识库/索引.json（若存在）：已选参考知识库轻量条目列表（含 id、标题、简介）。
- 本次待编排目标节点共 ${targetCount} 个：
${projectContext.targetNodes.map(n => `  - id: "${n.id}" | ${n.number} ${n.title}`).join('\n')}

要求：
1. 为上述全部 ${targetCount} 个目标节点逐一制定编排方案，写入 \`${PLANNING_OUTPUT_FILE}\`，格式为 \`{"plans":[{"id":"稳定UUID","content_plan":{"writing_focus":"1-2句核心重点","target_words":0,"image_suitability_score":6,"knowledge":{"item_ids":[]},"table":{"needed":false,"purpose":""}}}]}\`。
2. id 必须原样使用目标节点稳定 UUID，每个目标恰好一项，不漏不重。
3. 字数要求：${wordInstruction}
4. 表格要求：${tableInstruction}
5. image_suitability_score 填 0~10 的整数（0=不适合配图，10=非常适合可视化示意）。
6. knowledge.item_ids 只能从 知识库/索引.json 条目 id 中选择（无知识库或无匹配填 []）。
7. 写入后直接设置 \`task_complete=true\` 调用 \`json-schema-validator\`（\`{"file_path":"${PLANNING_OUTPUT_FILE}"}\`）一次完成校验与提交进入阶段 2（若校验未通过程序会自动退回供你修复，无需先传 \`task_complete=false\` 试探或自写脚本重复核对）。`;
}

// 构造阶段 2（并发正文生成、配图与可选字数校正）提示词。
function buildGenerateStagePrompt(projectContext) {
  const kinds = resolveImageKinds({
    imageQuantity: projectContext.imageQuantity,
    useAiImages: projectContext.useAiImages,
    useHtmlImages: projectContext.useHtmlImages,
  });
  const hasImages = kinds.length > 0;
  const sourceKinds = ['html', 'svg'].filter(k => kinds.includes(k));
  const sourceLabel = sourceKinds.map(k => k.toUpperCase()).join('/');
  const hasRestored = Boolean(projectContext.hasRestoredDrafts);
  const darkWritingClause = projectContext.isDarkBid
    ? '\n- **暗标匿名红线**：本项目已识别为暗标，正文与图注中严禁出现投标人企业名称、简称、过往合同编号、真实人名或任何身份暗示标记！'
    : '';
  const restorationClause = hasRestored
    ? '\n- **原方案底稿任务已由程序逐节定死**：程序已在 `正文编排决策.json` 的 `targets[*].writing_mode` 中按各节底稿与字数阈值确定任务类型（`organize_restored` 只整理不扩写、`expand_restored` 保留底稿并扩写、`generate` 全新撰写），调用 `generate-sections` 时会自动向每节注入底稿、原图路径映射与对应唯一执行指令；你无需判断各节扩写或整理策略，仅按 `image_layout_quota` 为新增配图分配 `instructions`（按需查阅 `已还原底稿/` 了解章节内容），原表格与 `reused_original=true` 的原图不占新增名额。'
    : '';
  const wordAdjustClause = projectContext.wordCountRepair
    ? '调用 `check-word-count` 后，若返回总字数未落在目标区间（程序已自动启用字数微调规划），继续调用 `adjust-word-count` 完成字数微调；'
    : '调用 `check-word-count` 统计实际字数并激活图片块保护（保持正文不变，不手写脚本增删字数）；';

  const imageStep = hasImages
    ? `3. **提取清单与批量配图**：
   - 调用 \`list-section-images\` 生成 \`程序清单/正文图片清单.json\` 并查看布局统计 summary；
   - 阅读 \`规范/配图类型对照表.md\`，将待生成的新增图片写入 \`${taskFilePath('images')}\`（格式：\`{"images":[{"image_id":"清单标识","kind":"${imageKindList(kinds)}","prompt":"..."}]}\`；${kinds.includes('ai') ? 'AI 项必填匹配画框比例的具体像素 size（square 用 `"1024x1024"`、wide 用 `"1024x683"`、tall 用 `"768x1024"`、panorama 用 `"1024x576"`）与 style；' : ''}${sourceKinds.length ? `${sourceLabel} 项必填 frame_size${kinds.includes('svg') ? '，SVG 另必填 svg_mode（infographic/diagram/anatomy）' : ''}，prompt 写清完整准确数据与结构` : ''}${hasRestored ? '；清单中 `reused_original=true` 的原方案图片已就绪，直接跳过不写入配图任务' : ''}）；
   - 调用 \`generate-section-images\` 提交（图片较多时前几批可传 \`{"wait":false}\` 后台并发投递，末批传 \`{"wait":true}\` 统一汇合；若某图返回 \`stage="exhausted"\` 则更换为更简洁构图重绘最多 1 次）；
   - 全部配图汇合完成后再次调用 \`list-section-images\` 确认 \`missing_asset_count === 0\`。`
    : (hasRestored
        ? '3. **无图模式**：本次不安排新增配图，不调用配图生成工具（底稿原有图片已由写作阶段直接复用保留）。'
        : '3. **无图模式**：本次不安排配图，不调用配图生成工具。');

  return `基础编排已生效并写入工作区 \`正文编排决策.json\`，现在进入【阶段 2：通用技术正文并发生成与配图】。${darkWritingClause}${restorationClause}

请严格按以下顺序在同一持久会话中完成：
1. **阅读编排决策与规范**：直接用 \`read\` 完整阅读 \`规范/受限HTML生成规范.md\` 与根目录下的 \`正文编排决策.json\`（查看 \`targets\`、\`image_layout_quota\` 与各项要求，无需运行目录扫描命令；阶段 1 已读取过的全局事实与招标材料在同一会话上下文中直接复用，按需查阅 \`知识库/索引.json\` 摘录参考资料）。
2. **并发生成全部目标小节受限 HTML**：
   - 程序已将本轮全部目标小节 \`section_id\` 按顺序预填入可编辑的 \`${taskFilePath('sections')}\`（格式：\`{"sections":[{"section_id":"小节UUID","instructions":"","references":""}]}\`）；
   - 统筹分配好本轮新增配图布局名额（\`${imageGenerationList(kinds) || '无图'}\`）后，仅对需要安排新增配图布局或附带参考资料摘录的小节编辑更新 \`${taskFilePath('sections')}\`（无新增配图的小节保持 \`instructions: ""\` 即可，程序会自动向并发写作请求注入每节编排重点与完整全局事实；无需手抄全部 UUID，切勿遗漏任一目标小节），${TASK_FILE_WRITING}
   - 调用 \`generate-sections\` 并发生成受限 HTML 落盘至共享正式目录 \`正文/<ID>.html\`；若返回失败小节，修正要求后重新调用直至全部成功。
${imageStep}
4. **字数统计${projectContext.wordCountRepair ? '与校正' : ''}及结果清单提交**：
   - ${wordAdjustClause}
   - 将全部目标小节如实写入 \`${RESULT_OUTPUT_FILE}\`（格式：\`{"sections":[{"section_id":"小节UUID","file":"正文/<编码ID>.html","words":实际字数}]}\`），在最后一次写入上设置 \`task_complete=true\` 提交验收（若验收退回问题涉及超过 ${SUBMISSION_FIX_PARALLEL_THRESHOLD} 节，可调用 \`${SUBMISSION_FIX_TOOL}\` 并发修复）。

写作规范摘要：
${writingInstructions(true)}`;
}

// 构造单节重新生成提示词。
function buildSingleSectionModifyPrompt(projectContext) {
  const target = projectContext.targetNodes[0];
  const kinds = resolveImageKinds({
    imageQuantity: projectContext.imageQuantity,
    useAiImages: projectContext.useAiImages,
    useHtmlImages: projectContext.useHtmlImages,
  });
  const taskSubdir = `${TASK_DIR}/${SECTION_MODIFICATION_SUBDIR}`;
  const imageNote = kinds.length
    ? `如需新增或替换配图，先保存 \`<figure>\` 结构，调用 \`list-section-images\`（传 \`{"section_ids":["${target.id}"]}\`）获取 \`image_id\`，写入 \`${taskFilePath('images', taskSubdir)}\` 调用 \`generate-section-images\`（替换已有图加 \`"regenerate": true\`${target.hasRestoredDraft ? '，原方案图片始终保留不重生' : ''}）。`
    : '当前为无图模式，保留原有图片不变，不新增图片。';
  const darkNote = projectContext.isDarkBid
    ? '\n暗标约束：本项目为暗标，严禁写入任何投标人企业名称、徽标或彩色配图。'
    : '';

  return `当前为【通用技术正文 · 单节修改】模式。
目标小节：\`${target.number} ${target.title}\`（稳定 ID：\`${target.id}\`，正式文件：\`${target.file}\`）
注意：除本目标小节外，其余小节受只读基线保护，严禁修改其他小节。${darkNote}

执行步骤：
1. 先读取正式正文目录中的 \`${target.file}\` 及 \`材料/全局事实设定.md\`、\`规范/受限HTML生成规范.md\`。
2. 严格按下方【用户修改要求】使用 \`edit\` 修改 \`${target.file}\`，保持受限 HTML 标签完整闭合、不使用 LaTeX 语法。
3. ${imageNote}
4. 完成后在最后一次成功操作上标记 \`task_complete=true\` 提交验收，程序将自动转换更新本节 Word。

【用户修改要求】：
${projectContext.userRequirement || '保留本节实质信息、技术参数、承诺及现有图片，优化段落组织、合并重复表述并提升工程可执行性。'}`;
}

// 基础分类声明：通用 AI 正文。
const declaration = {
  contentMode: CONTENT_MODE,
  label: '通用AI生成',
  ruleSource: 'builtin',
  executorType: 'agent',
  afterModes: [],
  beforeModes: [],
  requiredFacts: [],
  producedFacts: [],
  outputKind: 'section-html',
  flowFlags: {
    needsRestoredDraft: true,
    joinAudit: true,
    joinTableCleanup: true,
    joinLayoutCheck: true,
  },
};

// 返回通用 AI 正文执行规则（适配正常两阶段模式与单节修改模式）。
function getExecutionRules(projectContext) {
  const requiredMaterials = [
    'tender.markdown',
    'tender.analysis',
    'project.settings',
    'outline.tree',
    'facts.global',
    'knowledge.selected',
    'specs.restricted_html',
    'runtime.restored_drafts',
  ];
  const requiredTools = [
    'ai-batch-requester',
    'section-image-lister',
    'section-image-generator',
    'local-coding-rerenderer',
    'html-word-adjuster',
    'subagent-section-editor',
    'json-schema-validator',
  ];

  if (projectContext.mode === 'single-section') {
    return {
      ruleId: CONTENT_MODE,
      executorType: 'agent',
      requiredMaterials,
      requiredTools,
      stages: [{
        stage: 'modify',
        label: '修改通用技术正文小节',
        prompt: buildSingleSectionModifyPrompt(projectContext),
        validationConfig: {
          enabled: true,
          hardRuleKeys: ['ai_single_artifact_contract'],
          agentReviewKeys: [],
          maxRepairRounds: 2,
        },
      }],
    };
  }

  return {
    ruleId: CONTENT_MODE,
    executorType: 'agent',
    requiredMaterials,
    requiredTools,
    prepareOutputFiles: [PLANNING_OUTPUT_FILE, RESULT_OUTPUT_FILE],
    stages: [
      {
        stage: 'plan',
        label: '通用技术正文基础编排',
        prompt: buildPlanningStagePrompt(projectContext),
        activeTools: ['json-schema-validator'],
        beforeStageTool: {
          toolId: 'ai-batch-requester',
          options: { action: 'check-reusable-plans' },
        },
        afterStageTool: {
          toolId: 'ai-batch-requester',
          options: { action: 'commit-planning-stage' },
        },
        validationConfig: {
          enabled: true,
          hardRuleKeys: ['ai_planning_schema', 'ai_planning_contract'],
          agentReviewKeys: [],
          maxRepairRounds: 2,
        },
      },
      {
        stage: 'generate',
        label: '通用技术正文并发生成与配图',
        prompt: buildGenerateStagePrompt(projectContext),
        beforeStageTool: {
          toolId: 'ai-batch-requester',
          options: { action: 'ensure-decisions-mounted' },
        },
        followUpSubstageTool: 'html-word-adjuster',
        validationConfig: {
          enabled: true,
          hardRuleKeys: ['ai_result_schema', 'ai_generate_artifact_contract'],
          agentReviewKeys: [],
          maxRepairRounds: 2,
        },
      },
    ],
  };
}

// 返回通用 AI 正文验收规则。
function getValidationRules(req) {
  const jsonSchemas = {};
  if (req.hardRuleKeys.includes('ai_planning_schema')) {
    jsonSchemas.ai_planning_schema = {
      targetFile: PLANNING_OUTPUT_FILE,
      schema: CONTENT_PLANNING_JSON_SCHEMA,
    };
  }
  if (req.hardRuleKeys.includes('ai_result_schema')) {
    jsonSchemas.ai_result_schema = {
      targetFile: RESULT_OUTPUT_FILE,
      schema: RESULT_MANIFEST_SCHEMA,
    };
  }

  let artifactContract;
  if (req.hardRuleKeys.includes('ai_planning_contract')) {
    artifactContract = {
      businessValidationKind: 'ai-planning',
    };
  } else if (req.hardRuleKeys.includes('ai_generate_artifact_contract') || req.hardRuleKeys.includes('ai_single_artifact_contract')) {
    artifactContract = {
      requireSectionHtml: true,
      protectBaselineImages: true,
      darkBidMonochromeCheck: Boolean(req.projectContext?.isDarkBid),
    };
  }

  return {
    hardRules: {
      ...(Object.keys(jsonSchemas).length ? { jsonSchemas } : {}),
      ...(artifactContract ? { artifactContract } : {}),
    },
    agentReviews: [],
  };
}

module.exports = {
  CONTENT_MODE,
  PLANNING_OUTPUT_FILE,
  RESULT_OUTPUT_FILE,
  ADDED_SECTION_TARGET_WORDS,
  CONTENT_PLANNING_JSON_SCHEMA,
  RESULT_MANIFEST_SCHEMA,
  getContentWordTarget,
  maxTablesForRequirement,
  globalFactsInstructions,
  buildImageInstructions,
  declaration,
  getExecutionRules,
  getValidationRules,
};
