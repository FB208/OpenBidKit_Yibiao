import * as Popover from '@radix-ui/react-popover';
import { useEffect, useMemo, useRef, useState } from 'react';

let cachedSystemFonts: string[] | null = null;
let pendingSystemFonts: Promise<string[]> | null = null;

/** 合并并去重多组字体名称，保留靠前分组的优先顺序。 */
export function mergeFontOptions(...groups: Array<readonly string[]>): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];

  groups.forEach((group) => {
    group.forEach((font) => {
      const name = String(font || '').trim();
      if (!name || seen.has(name)) return;
      seen.add(name);
      merged.push(name);
    });
  });

  return merged;
}

/** 读取并缓存当前系统已安装的字体名称列表。 */
export function useSystemFonts(): string[] {
  const [fonts, setFonts] = useState<string[]>(() => cachedSystemFonts ?? []);

  useEffect(() => {
    if (cachedSystemFonts) return undefined;
    let cancelled = false;
    if (!pendingSystemFonts) {
      pendingSystemFonts = (window.yibiao?.systemFonts?.list?.() ?? Promise.resolve([]))
        .then((list) => {
          const next = Array.isArray(list) ? list : [];
          cachedSystemFonts = next;
          return next;
        })
        .catch((error) => {
          console.warn('[FontPicker] 系统字体读取失败', error);
          pendingSystemFonts = null;
          return [];
        });
    }
    void pendingSystemFonts.then((list) => {
      if (!cancelled && list.length > 0) setFonts(list);
    });
    return () => { cancelled = true; };
  }, []);

  return fonts;
}

export interface FontPickerProps {
  value: string;
  options: readonly string[];
  onChange: (value: string) => void;
  /** 为 true 时仅在选择下拉项、回车或失焦时提交，避免每次输入触发持久化保存。 */
  commitOnBlur?: boolean;
  /** 允许置空时的选项与占位文案（如「不检查」「同正文」），选中后提交空字符串。 */
  emptyLabel?: string;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
}

/** 支持输入搜索的字体下拉选择器，弹层经 Popover Portal 脱离卡片与滚动容器裁剪。 */
export default function FontPicker({
  value,
  options,
  onChange,
  commitOnBlur = false,
  emptyLabel,
  disabled = false,
  placeholder,
  ariaLabel,
}: FontPickerProps) {
  const [open, setOpen] = useState(false);
  const [searchDirty, setSearchDirty] = useState(false);
  const [draft, setDraft] = useState(value);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | undefined>(undefined);
  const pickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  useEffect(() => {
    // 位于弹窗内时挂载到当前 dialog 容器，避免外层 Dialog 滚动锁拦截下拉菜单滚轮。
    const dialog = pickerRef.current?.closest('[role="dialog"]');
    setPortalContainer(dialog instanceof HTMLElement ? dialog : undefined);
  }, []);

  const displayValue = commitOnBlur ? draft : value;

  const filteredOptions = useMemo(() => {
    const query = displayValue.trim().toLowerCase();
    if (!searchDirty || !query) return options;
    return options.filter((font) => font.toLowerCase().includes(query));
  }, [displayValue, options, searchDirty]);

  const commitDraft = () => {
    if (!commitOnBlur) return;
    const trimmed = draft.trim();
    setDraft(trimmed);
    if (trimmed !== value) {
      onChange(trimmed);
    }
  };

  const pickFont = (font: string) => {
    setDraft(font);
    setSearchDirty(false);
    setOpen(false);
    if (!commitOnBlur || font !== value) {
      onChange(font);
    }
  };

  const showEmptyOption = Boolean(emptyLabel)
    && (!searchDirty || !displayValue.trim() || emptyLabel!.toLowerCase().includes(displayValue.trim().toLowerCase()));

  return (
    <Popover.Root
      open={!disabled && open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          commitDraft();
          setSearchDirty(false);
        }
        setOpen(nextOpen);
      }}
    >
      <Popover.Anchor asChild>
        <div className="font-picker" ref={pickerRef}>
          <input
            className="font-picker-input"
            type="text"
            value={displayValue}
            disabled={disabled}
            aria-label={ariaLabel}
            onFocus={() => setOpen(true)}
            onClick={() => setOpen(true)}
            onChange={(event) => {
              const nextValue = event.target.value;
              if (commitOnBlur) {
                setDraft(nextValue);
              } else {
                onChange(nextValue);
              }
              setOpen(true);
              setSearchDirty(true);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && commitOnBlur) {
                commitDraft();
                setSearchDirty(false);
                setOpen(false);
              }
            }}
            placeholder={placeholder ?? emptyLabel ?? '输入或选择字体'}
            spellCheck={false}
            role="combobox"
            aria-expanded={!disabled && open}
          />
        </div>
      </Popover.Anchor>
      <Popover.Portal container={portalContainer}>
        <Popover.Content
          className="font-picker-menu"
          role="listbox"
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          hideWhenDetached
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            if (commitOnBlur) setDraft(value);
            setSearchDirty(false);
            setOpen(false);
          }}
          onInteractOutside={(event) => {
            const target = event.target;
            const anchorZone = pickerRef.current?.closest('label') ?? pickerRef.current;
            if (target instanceof Node && anchorZone?.contains(target)) {
              event.preventDefault();
            }
          }}
        >
          <div className="font-picker-summary">
            {searchDirty ? `匹配 ${filteredOptions.length} 个字体` : `共 ${options.length} 个字体，输入可搜索`}
          </div>
          {showEmptyOption && emptyLabel && (
            <button
              type="button"
              className={`font-picker-option is-empty${value === '' ? ' is-selected' : ''}`}
              onMouseDown={(event) => {
                event.preventDefault();
                pickFont('');
              }}
              role="option"
              aria-selected={value === ''}
            >
              {emptyLabel}
            </button>
          )}
          {filteredOptions.length > 0 ? filteredOptions.map((font) => (
            <button
              key={font}
              type="button"
              className={`font-picker-option${font === value ? ' is-selected' : ''}`}
              onMouseDown={(event) => {
                event.preventDefault();
                pickFont(font);
              }}
              role="option"
              aria-selected={font === value}
            >
              {font}
            </button>
          )) : !showEmptyOption ? <div className="font-picker-empty">没有匹配字体</div> : null}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
