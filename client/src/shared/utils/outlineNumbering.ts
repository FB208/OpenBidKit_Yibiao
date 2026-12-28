/**
 * 目录编号格式化工具
 * 每个标题级别独立选择编号格式：Word 多级编号或自定义模板
 */

import type { TechnicalPlanOutlineItem } from '../types/outline';
import type { HeadingStyleConfig } from '../types/exportFormat';

/**
 * 阿拉伯数字转中文数字（1~9999）
 * 1→一  10→十  11→十一  21→二十一  101→一百零一
 */
export function numberToChinese(num: number): string {
  const n = Math.max(1, Math.min(9999, Math.floor(num)));
  const digits = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const tens = ['', '十', '二十', '三十', '四十', '五十', '六十', '七十', '八十', '九十'];
  if (n <= 9) return digits[n];
  if (n <= 19) return `十${n === 10 ? '' : digits[n - 10]}`;
  if (n <= 99) {
    const t = Math.floor(n / 10);
    const o = n % 10;
    return `${tens[t]}${o ? digits[o] : ''}`;
  }
  if (n <= 999) {
    const h = Math.floor(n / 100);
    const r = n % 100;
    if (r === 0) return `${digits[h]}百`;
    if (r <= 9) return `${digits[h]}百零${digits[r]}`;
    return `${digits[h]}百${numberToChinese(r)}`;
  }
  const th = Math.floor(n / 1000);
  const r = n % 1000;
  if (r === 0) return `${digits[th]}千`;
  if (r < 100) return `${digits[th]}千零${numberToChinese(r)}`;
  return `${digits[th]}千${numberToChinese(r)}`;
}

function numberToCircled(num: number): string {
  const circled = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '⑪', '⑫', '⑬', '⑭', '⑮', '⑯', '⑰', '⑱', '⑲', '⑳'];
  return circled[num - 1] || String(num);
}

function numberToAlpha(num: number, upper = false): string {
  let n = Math.max(1, Math.floor(num));
  let value = '';
  while (n > 0) {
    n -= 1;
    value = String.fromCharCode(97 + (n % 26)) + value;
    n = Math.floor(n / 26);
  }
  return upper ? value.toUpperCase() : value;
}

function numberToRoman(num: number, upper = false): string {
  let n = Math.max(1, Math.min(3999, Math.floor(num)));
  const pairs: Array<[number, string]> = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'],
    [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'],
    [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
  ];
  let value = '';
  pairs.forEach(([amount, symbol]) => {
    while (n >= amount) {
      value += symbol;
      n -= amount;
    }
  });
  return upper ? value.toUpperCase() : value;
}

/**
 * 将 目录显示编号 拆成有效数字层级。
 */
export function outlineNumberParts(number: string): number[] {
  return String(number || '')
    .split('.')
    .map((part) => parseInt(part, 10))
    .filter((part) => Number.isFinite(part) && part > 0);
}

type HeadingNumberingConfig = Pick<HeadingStyleConfig, 'numbering_format' | 'numbering_template'>;

/**
 * 根据 目录显示编号 和标题编号配置生成编号前缀。
 */
export function formatOutlineNumber(number: string, heading: HeadingNumberingConfig | null | undefined): string {
  const parts = outlineNumberParts(number);
  if (!parts.length) return '';

  if (heading?.numbering_format === 'outline-decimal') {
    return parts.join('.');
  }

  if (heading?.numbering_format !== 'custom') return '';

  const lastPart = parts[parts.length - 1];
  const cn = numberToChinese(lastPart);
  const tail = (parts.length >= 3 ? parts.slice(2) : [lastPart]).join('.');
  return String(heading.numbering_template || '')
    .replace(/\{tail(\d+)\}/g, (_, level: string) => {
      const startLevel = Number(level);
      if (!Number.isFinite(startLevel) || startLevel < 1 || startLevel > 6 || startLevel > parts.length) return '';
      return parts.slice(startLevel - 1).join('.');
    })
    .replace(/\{zh\}/g, cn)
    .replace(/\{num\}/g, String(lastPart))
    .replace(/\{tail\}/g, tail)
    .replace(/\{full\}/g, parts.join('.'))
    .replace(/\{circled\}/g, numberToCircled(lastPart))
    .replace(/\{alpha\}/g, numberToAlpha(lastPart))
    .replace(/\{ALPHA\}/g, numberToAlpha(lastPart, true))
    .replace(/\{roman\}/g, numberToRoman(lastPart))
    .replace(/\{ROMAN\}/g, numberToRoman(lastPart, true))
    .trim();
}

function shouldInsertSpaceAfterNumber(prefix: string): boolean {
  return !/[、，。；：）)】\]》〉]$/.test(prefix);
}

/**
 * 将目录项 number + title 按指定编号格式拼接为完整标题文本。
 */
export function formatOutlineTitle(number: string, title: string, heading: HeadingNumberingConfig | null | undefined): string {
  const prefix = formatOutlineNumber(number, heading);
  if (!prefix) return String(title || '');
  return `${prefix}${shouldInsertSpaceAfterNumber(prefix) ? ' ' : ''}${title || ''}`;
}

function isDirectoryGenerateLeaf(item: TechnicalPlanOutlineItem): boolean {
  return !item.children?.length && item.content_mode === 'directory-generate';
}

/**
 * 排序或编辑草稿即时更新显示编号，节点 ID 和选择状态保持不变。
 * 与主进程 numberOutline() 保持一致：一级目录生成节点及其之前的一级节点（含子树）作为前置页不编号，后续正文从 1 起编；目录生成叶子自身始终不编号。
 */
export function numberTechnicalPlanOutline(items: TechnicalPlanOutlineItem[], prefix = ''): TechnicalPlanOutlineItem[] {
  const tocTopIndex = prefix ? -1 : items.findIndex((item) => isDirectoryGenerateLeaf(item));

  function assign(nodes: TechnicalPlanOutlineItem[], parentPrefix: string, isFrontSubtree: boolean): TechnicalPlanOutlineItem[] {
    let seq = 0;
    return nodes.map((item, index) => {
      const isFront = isFrontSubtree || (!parentPrefix && tocTopIndex >= 0 && index <= tocTopIndex);
      const skipNumber = isFront || isDirectoryGenerateLeaf(item);
      let number = '';
      if (!skipNumber) {
        seq += 1;
        number = parentPrefix ? `${parentPrefix}.${seq}` : String(seq);
      }
      return {
        ...item,
        number,
        ...(item.children?.length ? { children: assign(item.children, number, isFront) } : {}),
      };
    });
  }

  return assign(items, prefix, false);
}
