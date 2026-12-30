const { LEDGER_FILE, LEDGER_VOLUMES_DIR } = require('../../contentTools/consistencyLedgerTools.cjs');
const { taskFilePath, TASK_FILE_WRITING } = require('../../contentGenerationTaskFiles.cjs');

const FLOW_ID = 'flow:audit';

// 构造一致性审计阶段提示词（含结构化小节联动重算规则）。
function buildAuditStagePrompt(projectContext) {
  const structuredSectionClause = projectContext.hasUploadedPricedBoq
    ? `【结构化小节协同规则（已上传外部已标价清单原件）】：
- 用户已上传外部《已标价工程量清单》真实原件，该清单小节在台账中标记为只读权威定论，**严禁修改该已上传清单小节**；若其他技术正文或工程附表在工程名称、数量或金额上与之矛盾，一律修改其他小节向该权威清单与全局事实对齐。
- 对于工程附表（劳动力计划表、主要施工机械表、检测设备表、临时用地表等）与通用正文之间的工期、人数、机械台数或面积矛盾：**必须连同结构化数据一起修改**！修改工程附表数值时，严禁手算或只改 HTML 文字，必须先调用 \`appendix-table-calculator\` 重新精确核算并刷新 \`专项数据/engineering-appendix.json\`，再调用 \`restricted-html-builder\` 重建对应附表受限 HTML。`
    : `【结构化小节协同与联动重算规则（极其重要）】：
- 一致性审计覆盖全部成功生成的通用 AI 正文、工程附表、未上传自动拟价生成的已标价工程量清单，以及开标分项一览表和开标一览表。发现通用正文与结构化小节存在工期、施工段、人员峰值、机械台数、临时用地面积、设备采购数量或报价口径矛盾时，**允许且应当按统一结论连同 \`专项数据/\` 下的结构化数据一起联动修改**（不得将结构化小节跳过或擅自终止任务）：
  1. 若需修改工程附表数值：必须调用 \`appendix-table-calculator\` 重新精确计算行列合计并刷新 \`专项数据/engineering-appendix.json\`，再调用 \`restricted-html-builder\` 重建对应附表 HTML（若涉及图纸同步调用 \`local-coding-rerenderer\`）；
  2. 若需修改未上传自动生成的《已标价工程量清单》单价或子目：必须先修改 \`专项数据/priced-boq-input.json\`，调用 \`boq-price-calculator\`（\`mode="calculate_boq"\`）重新执行整数分核算产出新的 \`专项数据/priced-boq-computed.json\` 与 \`bid_total_amount\` 动态事实，再调用 \`restricted-html-builder\` 重建清单 HTML；
  3. 若需修改《开标分项一览表》或《开标一览表》的品目、品牌型号或单价：必须先修改 \`专项数据/itemized-pricing-input.json\` 并调用 \`boq-price-calculator\`（\`mode="calculate_price_schedule"\`，纯汇总一口价且无分项表时调用 \`mode="normalize_uploaded_total"\`）重新核算产出新的 \`专项数据/itemized-pricing-computed.json\` 与 \`bid_total_amount\` 动态事实，再调用 \`restricted-html-builder\` 同步重建《开标分项一览表》与《开标一览表》HTML（保持《开标一览表》原有的大类汇总/整包汇总或明细层级与分项表分类小计 \`category_subtotals\`、总价 100% 一致；规划调度器在审计完成后会自动将新 \`bid_total_amount\` 重代入刷新商务模版 Word 报价字段）。`;

  return `现在执行全文一致性审计，一次完成跨节核查与修复。程序已并发核对本轮各成功小节，结果写入《${LEDGER_FILE}》；内容较多时拆分在 \`${LEDGER_VOLUMES_DIR}/\` 下，《${LEDGER_FILE}》开头列有分册清单。

${structuredSectionClause}

文件位置（无需列目录查找）：
- 当前工作区：\`材料/\`（全局事实、招标关键信息、报价台账、商务摘要等）、《${LEDGER_FILE}》、\`${LEDGER_VOLUMES_DIR}/\`、\`任务/\`、\`程序清单/\`；
- 共享正式产物目录（完整路径见台账开头）：\`正文/<小节ID>.html\`、\`专项数据/*.json\`。

执行步骤：
1. 用 \`read\` 直接读取当前工作区已挂载的 \`材料/全局事实设定.md\`、《${LEDGER_FILE}》、\`材料/已编制商务章节与附件摘要.json\`（只读核对商务部分已填人员姓名、签署代表职务与已挂接附件），无需先列目录。若台账中有“核对失败的小节”，先调用 \`recheck-sections\` 重核，仍失败则从共享正式产物目录读取该小节 HTML 自行核对并在提交时列入 \`manually_checked_section_ids\`。
2. 台账列有分册时，按清单逐册完整读完全部分册，不跳读。复核台账已列出的单节问题；再比对各节事实，找出同一事实取值不同或说法互相排斥之处，包括名称不同但指向同一指标、周期、对象或职责的事实，以及同一事项分散在不同类别中的情况。剔除因适用对象、施工阶段或条件不同产生的合理差异；聚焦真正的前后矛盾（数量、工期期限、频次时限、地点范围、金额、核心技术参数、责任归属不一致）以及与全局事实设定的冲突。
3. 核实原文时，优先用 \`search-sections\` 按关键词批量检索（工具已自动绑定共享正式产物目录）；需要看上下文时，在同一轮并行 \`read\` 多个小节正文（共享正式产物目录下的 \`正文/<小节ID>.html\`，完整路径见台账开头），不要逐节分轮读取，也不必编写脚本把正文导出成临时文件再读。确定统一结论：与全局事实冲突的以全局事实为准；全局事实未规定的结合 \`材料/招标关键信息与评分要求.md\` 选定合理统一取值。
4. 执行修复：
   - 普通文字小节矛盾超过 5 节时，写入 \`${taskFilePath('repair')}\`（\`{"rules":"统一修复规则","sections":[{"section_id":"小节ID","instructions":"具体修改要求"}]}\`）${TASK_FILE_WRITING}调用 \`repair-sections\` 并发修复；5 节及以下可直接精准编辑共享正式产物目录下的 \`正文/<ID>.html\`（\`search-sections\`、\`recheck-sections\`、\`repair-sections\` 已自动绑定共享正式产物目录，无需在当前会话工作区相对路径下查找 \`正文/\`）；
   - 涉及工程附表或已标价清单数值调整时，严格按上方【结构化小节协同与联动重算规则】调用计算工具与 \`restricted-html-builder\` 联动重算，保持表内与表间每分钱/每个合计 100% 闭合；
   - 严禁删除、篡改或调序已插入的 \`<figure>\` 图片块、图注、提示词与图片引用。
5. \`repair-sections\` 返回后，读取当前工作区的 \`程序清单/一致性修复结果.json\`（及本次重建的结构化小节 HTML）核对改动到位、无失败项，**必须随即调用 \`complete-consistency-round\` 工具提交审计结论并在该调用上设置 \`task_complete=true\`**（本阶段只能通过 \`complete-consistency-round\` 结束）。提交时程序会自动校验受限 HTML 结构、二维表格与图片基线，不必另写脚本全量复查正文。`;
}

// 固定流程声明：一致性审计。
const declaration = {
  flowId: FLOW_ID,
  label: '一致性审计',
  ruleSource: 'builtin',
  executorType: 'agent',
  resolveSchedule({ projectContext, categoryTasks }) {
    const auditCats = categoryTasks.filter(task => task.flowFlags?.joinAudit === true);
    const enabled = projectContext.mode === 'normal' && auditCats.length > 0;
    return {
      enabled,
      targetNodeIds: enabled ? [...new Set(auditCats.flatMap(task => task.targetNodeIds))] : [],
      dependsOnTaskIds: enabled ? auditCats.map(task => task.taskId) : [],
    };
  },
};

// 返回一致性审计执行规则。
function getExecutionRules(projectContext) {
  return {
    ruleId: FLOW_ID,
    executorType: 'agent',
    contentBodyProtection: 'audit-editable-only',
    protectImageBlocksOnStart: true,
    protectLedgerFiles: true,
    enforceConsistencyTurnGate: true,
    retryReminderToolId: 'consistency-ledger-tools',
    requiredMaterials: [
      'facts.global',
      'outline.tree',
      'tender.analysis',
      'specs.restricted_html',
      'uploads.priced_boq',
      'runtime.facts',
      'runtime.business_summary',
      'runtime.section_artifacts',
    ],
    requiredTools: [
      'consistency-ledger-tools',
      'subagent-section-editor',
      'boq-price-calculator',
      'appendix-table-calculator',
      'restricted-html-builder',
      'local-coding-rerenderer',
    ],
    stages: [{
      stage: 'audit',
      label: '跨节事实与数值一致性审计',
      finalToolName: 'complete-consistency-round',
      prompt: buildAuditStagePrompt(projectContext),
      beforeStageTool: {
        toolId: 'consistency-ledger-tools',
        options: { action: 'prepare-audit-ledger' },
      },
      afterStageTool: {
        toolId: 'consistency-ledger-tools',
        options: { action: 'finalize-audit' },
      },
      validationConfig: {
        enabled: true,
        hardRuleKeys: ['audit_artifact_contract'],
        agentReviewKeys: [],
        maxRepairRounds: 2,
      },
    }],
  };
}

// 返回一致性审计验收规则（受限 HTML 结构、图片基线、二维表格网格与审计提交完整性均由硬校验一次核验通过后直接收尾）。
function getValidationRules(req) {
  const hardRules = {};
  if (req.hardRuleKeys.includes('audit_artifact_contract')) {
    hardRules.artifactContract = {
      businessValidationKind: 'consistency-audit',
      requireSectionHtml: true,
      protectBaselineImages: true,
      checkTable2DGrid: true,
      darkBidMonochromeCheck: Boolean(req.projectContext?.isDarkBid),
    };
  }
  return {
    hardRules,
    agentReviews: [],
  };
}

module.exports = {
  FLOW_ID,
  declaration,
  buildAuditStagePrompt,
  getExecutionRules,
  getValidationRules,
};
