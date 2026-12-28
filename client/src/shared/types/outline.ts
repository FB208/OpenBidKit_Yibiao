export type OutlineContentMode =
  | 'ai-generate'
  | 'template-fill'
  | 'bid-letter'
  | 'policy-declaration'
  | 'product-config-list'
  | 'priced-boq'
  | 'bid-opening-summary'
  | 'itemized-pricing'
  | 'energy-eco-list'
  | 'engineering-appendix'
  | 'rule-page'
  | 'directory-generate'
  | 'manual-fill'
  | 'unclassified';

export const OUTLINE_CONTENT_MODE_LABELS: Record<OutlineContentMode, string> = {
  'ai-generate': '通用AI生成',
  'template-fill': '通用模板填写',
  'bid-letter': '投标书/投标函',
  'policy-declaration': '政策类声明函',
  'product-config-list': '投标产品配置清单',
  'priced-boq': '已标价工程量清单',
  'bid-opening-summary': '开标一览表',
  'itemized-pricing': '开标分项一览表',
  'energy-eco-list': '节能环保清单',
  'engineering-appendix': '工程附表',
  'rule-page': '规则和页码',
  'directory-generate': '目录生成',
  'manual-fill': '人工填写',
  unclassified: '待分类',
};

export type HtmlBodyOutlineContentMode =
  | 'ai-generate'
  | 'engineering-appendix'
  | 'priced-boq'
  | 'bid-opening-summary'
  | 'itemized-pricing';

export const HTML_BODY_CONTENT_MODES: ReadonlySet<OutlineContentMode> = new Set<HtmlBodyOutlineContentMode>([
  'ai-generate',
  'engineering-appendix',
  'priced-boq',
  'bid-opening-summary',
  'itemized-pricing',
]);

export type AdaptiveBusinessOutlineContentMode =
  | 'bid-letter'
  | 'policy-declaration'
  | 'product-config-list'
  | 'energy-eco-list';

export const ADAPTIVE_BUSINESS_CONTENT_MODES: ReadonlySet<OutlineContentMode> = new Set<AdaptiveBusinessOutlineContentMode>([
  'bid-letter',
  'policy-declaration',
  'product-config-list',
  'energy-eco-list',
]);

// 判断目录叶子分类是否始终由纯 HTML 正文流程生成并转换为小节 Word。
export function isHtmlBodyContentMode(mode?: OutlineContentMode | null): mode is HtmlBodyOutlineContentMode {
  return Boolean(mode && HTML_BODY_CONTENT_MODES.has(mode));
}

// 判断目录叶子分类是否为模板优先·双模态商务专项分类。
export function isAdaptiveBusinessContentMode(mode?: OutlineContentMode | null): mode is AdaptiveBusinessOutlineContentMode {
  return Boolean(mode && ADAPTIVE_BUSINESS_CONTENT_MODES.has(mode));
}

// 判断目录叶子在当前项目中实际是否走受限 HTML 正文与单节 Word 管线（双模态分类仅在无有效商务原表章节时返回 true）。
export function isEffectiveHtmlBodyContentLeaf(
  item?: Pick<OutlineItem, 'id' | 'content_mode' | 'children'> | null,
  activeBusinessChapterIds?: ReadonlySet<string> | readonly string[] | null,
): boolean {
  if (!item || item.children?.length) return false;
  if (isHtmlBodyContentMode(item.content_mode)) return true;
  if (isAdaptiveBusinessContentMode(item.content_mode)) {
    const hasActiveTemplate = activeBusinessChapterIds instanceof Set
      ? activeBusinessChapterIds.has(item.id)
      : Array.isArray(activeBusinessChapterIds)
        ? activeBusinessChapterIds.includes(item.id)
        : false;
    return !hasActiveTemplate;
  }
  return false;
}

/** 规则和页码叶子的应答依据：程序据此给规则和页码 Agent 对应的评分要求。 */
export type OutlineRuleBasis = 'technical' | 'business' | 'both';

export const OUTLINE_RULE_BASIS_LABELS: Record<OutlineRuleBasis, string> = {
  technical: '技术',
  business: '商务',
  both: '技术和商务',
};

export interface OutlineItem {
  id: string;
  title: string;
  description: string;
  content_mode?: OutlineContentMode;
  rule_basis?: OutlineRuleBasis;
  source_requirement_id?: string;
  source_requirement_title?: string;
  knowledge_item_ids?: string[];
  children?: OutlineItem[];
  content?: string;
}

export type OutlineMode = 'response-file' | 'standalone-technical' | 'standalone-business';
export type OutlineExpansionMode = 'original-only' | 'ai-complement';

export interface OutlineWordControlOptions {
  minimumWords: number;
  maximumWords: number;
  sectionWords: number;
}

export const DEFAULT_OUTLINE_WORD_CONTROL_OPTIONS: OutlineWordControlOptions = {
  minimumWords: 0,
  maximumWords: 0,
  sectionWords: 0,
};

export interface OutlineData {
  outline: OutlineItem[];
  project_name?: string;
  project_overview?: string;
}

/** 技术方案节点：身份固定，编号由当前树顺序计算。 */
export interface TechnicalPlanOutlineItem extends OutlineItem {
  number: string;
  children?: TechnicalPlanOutlineItem[];
}

export interface TechnicalPlanOutlineData extends OutlineData {
  outline: TechnicalPlanOutlineItem[];
}
