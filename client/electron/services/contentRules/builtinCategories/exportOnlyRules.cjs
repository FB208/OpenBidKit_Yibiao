// 导出期处理的基础分类跳过声明（正文生成阶段不建任务，由整本导出阶段按物理页码或占位规则生成）。
const declarations = [
  {
    contentMode: 'directory-generate',
    label: '目录生成',
    ruleSource: 'builtin',
    executorType: 'export-only',
    afterModes: [],
    beforeModes: [],
    requiredFacts: [],
    producedFacts: [],
    outputKind: 'none',
    flowFlags: {
      needsRestoredDraft: false,
      joinAudit: false,
      joinTableCleanup: false,
      joinLayoutCheck: false,
    },
  },
  {
    contentMode: 'manual-fill',
    label: '人工填写',
    ruleSource: 'builtin',
    executorType: 'export-only',
    afterModes: [],
    beforeModes: [],
    requiredFacts: [],
    producedFacts: [],
    outputKind: 'none',
    flowFlags: {
      needsRestoredDraft: false,
      joinAudit: false,
      joinTableCleanup: false,
      joinLayoutCheck: false,
    },
  },
];

module.exports = {
  declarations,
};
