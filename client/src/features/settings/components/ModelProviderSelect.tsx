import * as Popover from '@radix-ui/react-popover';
import { CheckIcon, ChevronDownIcon } from '@radix-ui/react-icons';
import { useRef, useState, type KeyboardEvent, type Ref } from 'react';

export type ModelProviderTier = 'gold' | 'silver';

export interface ModelProviderOption<T extends string> {
  value: T;
  label: string;
  tier?: ModelProviderTier;
  badge?: string;
}

export interface ModelProviderSelectProps<T extends string> {
  value: T;
  options: ReadonlyArray<ModelProviderOption<T>>;
  onChange: (value: T) => void;
  triggerRef?: Ref<HTMLButtonElement>;
  ariaLabel?: string;
}

/** 易标官方（冠军金）盾牌认证图标。 */
function OfficialShieldIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6l7-4z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

/** 次级推荐（亚军银）星标图标。 */
function RecommendedStarIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  );
}

/** 模型服务提供商自定义下拉选择器，支持金银推荐梯队与分组展示。 */
export default function ModelProviderSelect<T extends string>({
  value,
  options,
  onChange,
  triggerRef,
  ariaLabel = '服务提供商',
}: ModelProviderSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const selectedOption = options.find((item) => item.value === value) ?? options[0];
  const recommendedOptions = options.filter((item) => item.tier);
  const regularOptions = options.filter((item) => !item.tier);
  const orderedOptions = [...recommendedOptions, ...regularOptions];

  /** 选择目标服务商并收起下拉弹层。 */
  const handleSelect = (nextValue: T) => {
    setOpen(false);
    if (nextValue !== value) {
      onChange(nextValue);
    }
  };

  /** 下拉列表内的方向键与 Home/End 键盘导航。 */
  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const count = orderedOptions.length;
    if (count === 0) return;

    const currentIndex = optionRefs.current.findIndex((node) => node === document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % count;
      optionRefs.current[nextIndex]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prevIndex = currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
      optionRefs.current[prevIndex]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      optionRefs.current[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      optionRefs.current[count - 1]?.focus();
    }
  };

  /** 渲染单个服务商选项按钮。 */
  const renderOption = (option: ModelProviderOption<T>, orderIndex: number) => {
    const isSelected = option.value === value;
    const tierClass = option.tier ? ` is-${option.tier}` : '';

    return (
      <button
        key={option.value}
        ref={(node) => { optionRefs.current[orderIndex] = node; }}
        type="button"
        role="option"
        aria-selected={isSelected}
        className={`provider-select-option${tierClass}${isSelected ? ' is-selected' : ''}`}
        onClick={() => handleSelect(option.value)}
      >
        <span className="provider-select-option-main">
          {option.tier === 'gold' && (
            <span className="provider-select-rank is-gold"><OfficialShieldIcon /></span>
          )}
          {option.tier === 'silver' && (
            <span className="provider-select-rank is-silver"><RecommendedStarIcon /></span>
          )}
          <span className="provider-select-label">{option.label}</span>
          {option.badge && (
            <span className={`provider-select-badge${tierClass}`}>{option.badge}</span>
          )}
        </span>
        {isSelected && <CheckIcon className="provider-select-check" aria-hidden="true" />}
      </button>
    );
  };

  const triggerTierClass = selectedOption?.tier ? ` is-${selectedOption.tier}` : '';

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          ref={triggerRef}
          type="button"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-haspopup="listbox"
          className={`provider-select-trigger${triggerTierClass}${open ? ' is-open' : ''}`}
          onKeyDown={(event) => {
            if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              setOpen(true);
            }
          }}
        >
          <span className="provider-select-trigger-main">
            {selectedOption?.tier === 'gold' && (
              <span className="provider-select-trigger-icon is-gold"><OfficialShieldIcon /></span>
            )}
            {selectedOption?.tier === 'silver' && (
              <span className="provider-select-trigger-icon is-silver"><RecommendedStarIcon /></span>
            )}
            <span className="provider-select-label">{selectedOption?.label}</span>
            {selectedOption?.badge && (
              <span className={`provider-select-badge${triggerTierClass}`}>{selectedOption.badge}</span>
            )}
          </span>
          <ChevronDownIcon className="provider-select-chevron" aria-hidden="true" />
        </button>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Content
          className="provider-select-menu"
          role="listbox"
          aria-label={ariaLabel}
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          onKeyDown={handleListKeyDown}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const selectedIdx = orderedOptions.findIndex((item) => item.value === value);
            optionRefs.current[selectedIdx >= 0 ? selectedIdx : 0]?.focus();
          }}
        >
          {recommendedOptions.length > 0 && (
            <>
              <div className="provider-select-group-head">推荐服务商</div>
              {recommendedOptions.map((option, idx) => renderOption(option, idx))}
            </>
          )}
          {recommendedOptions.length > 0 && regularOptions.length > 0 && (
            <div className="provider-select-divider" role="separator" />
          )}
          {regularOptions.length > 0 && (
            <>
              {recommendedOptions.length > 0 && (
                <div className="provider-select-group-head">其他服务商</div>
              )}
              {regularOptions.map((option, idx) => renderOption(option, recommendedOptions.length + idx))}
            </>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
