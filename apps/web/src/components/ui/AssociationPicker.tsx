import {
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
export type Choice = {
  id: string;
  label: string;
  group: string;
  detail?: string;
};
export function AssociationPicker({
  label,
  value,
  choices,
  search,
  onSearch,
  onSelect,
  loading,
  error,
  retry,
  children,
  clearable = true,
}: {
  label: string;
  value?: Choice;
  choices: Choice[];
  search: string;
  onSearch: (s: string) => void;
  onSelect: (choice?: Choice) => void;
  loading: boolean;
  error?: boolean;
  retry: () => void;
  children?: ReactNode;
  clearable?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const uid = useId();
  const options = error || loading ? [] : choices;
  const active = Math.min(index, options.length - 1);
  useLayoutEffect(() => {
    const popup = panel.current;
    const button = trigger.current;
    if (!open || !popup || !button) return;
    function place() {
      if (!popup || !button) return;
      const r = button.getBoundingClientRect();
      const viewport = window.visualViewport;
      const top = viewport?.offsetTop ?? 0;
      const height = viewport?.height ?? innerHeight;
      const width = viewport?.width ?? innerWidth;
      const left = viewport?.offsetLeft ?? 0;
      const w = Math.min(width - 24, Math.max(376, r.width));
      const below = top + height - r.bottom - 16;
      const above = r.top - top - 16;
      const up = below < 300 && above > below;
      const centered =
        Math.max(above, below) < 225 || r.bottom < top || r.top > top + height;
      Object.assign(popup.style, {
        width: `${w}px`,
        maxHeight: `${Math.min(
          416,
          centered ? height - 24 : Math.max(225, up ? above : below),
        )}px`,
        left: `${Math.max(left + 12, Math.min(left + width - w - 12, r.left))}px`,
        top: centered ? `${top + 12}px` : up ? 'auto' : `${r.bottom + 4}px`,
        bottom: !centered && up ? `${innerHeight - r.top + 4}px` : 'auto',
      });
    }
    popup.showPopover();
    place();
    input.current?.focus({ preventScroll: true });
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      popup.hidePopover();
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (open)
      document
        .getElementById(`${uid}-${active}`)
        ?.scrollIntoView({ block: 'nearest' });
  }, [active, open, uid]);
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  function pick(c?: Choice) {
    onSelect(c);
    onSearch('');
    close();
  }
  return (
    <div className="picker">
      <div className="pick-field">
        <button
          className="quiet"
          type="button"
          ref={trigger}
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={open}
          onClick={() => {
            setIndex(0);
            setOpen(!open);
          }}
        >
          {value?.label || label}
        </button>
        {clearable && value && (
          <button
            type="button"
            aria-label="清除关联"
            className="quiet"
            onClick={() => pick()}
          >
            ×
          </button>
        )}
      </div>
      <div
        popover="auto"
        role="dialog"
        aria-label={label}
        className="pick-panel"
        ref={panel}
        onToggle={(e) => {
          if (e.newState === 'closed') setOpen(false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            e.preventDefault();
            close();
          }
        }}
      >
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-label={`搜索${label}`}
          aria-controls={uid}
          aria-expanded={open}
          aria-activedescendant={active >= 0 ? `${uid}-${active}` : undefined}
          placeholder="搜索名称"
          value={search}
          onChange={(e) => {
            setIndex(0);
            onSearch(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              if (options[active]) pick(options[active]);
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              if (options.length)
                setIndex(
                  (active + (e.key === 'ArrowDown' ? 1 : -1) + options.length) %
                    options.length,
                );
            }
          }}
        />
        {error ? (
          <p role="alert">
            读取失败{' '}
            <button type="button" onClick={retry}>
              重试
            </button>
          </p>
        ) : loading ? (
          <p role="status">正在检索关联项…</p>
        ) : !options.length ? (
          <p>没有匹配项，请更换关键词或翻页</p>
        ) : null}
        <div role="listbox" aria-label={label} id={uid} className="pick-list">
          {options.map((item, i) => (
            <div key={item.group + item.id}>
              {options[i - 1]?.group !== item.group && (
                <strong>{item.group}</strong>
              )}
              <button
                type="button"
                tabIndex={-1}
                role="option"
                aria-selected={value?.id === item.id}
                id={`${uid}-${i}`}
                data-current={active === i}
                onClick={() => pick(item)}
              >
                {item.label}
                {item.detail && <small>{item.detail}</small>}
              </button>
            </div>
          ))}
        </div>
        {children}
        <small>↑↓ 选择　Enter 确认　Esc 关闭</small>
      </div>
    </div>
  );
}
