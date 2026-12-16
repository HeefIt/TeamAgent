import type { inferRouterOutputs } from '@trpc/server';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';

export type Skill =
  inferRouterOutputs<AppRouter>['qa']['skills']['items'][number];

export function Drawer({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      className="qa-drawer"
      data-side={title === '历史' ? 'left' : 'right'}
      aria-label={title}
      ref={dialog}
      onClose={onClose}
    >
      <div className="qa-heading">
        <h2>{title}</h2>
        <button type="button" onClick={() => dialog.current?.close()}>
          关闭
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function SkillPicker({
  items,
  selected,
  disabled,
  onSelect,
}: {
  items: Skill[];
  selected?: string;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="skill-list">
      {items.map((item) => (
        <button
          type="button"
          key={item.id}
          aria-label={item.label}
          data-command={item.command}
          disabled={disabled}
          aria-pressed={item.id === selected}
          onClick={() => onSelect(item.id)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

// 仅编辑输入框前缀。是否合法、是否与按钮冲突都交给 qa.ask 判定。
function completion(text: string, items: Skill[]) {
  if (!text.startsWith('/')) return;
  const [first = ''] = text.split(/\s/u, 1);
  if ('/skill'.startsWith(text)) return { options: items, body: '' };
  if (first === '/' || first === '/skill') {
    const rest = text.slice(first.length).trimStart();
    const [fragment = ''] = rest.split(/\s/u, 1);
    const matches = items.filter((item) =>
      item.command.startsWith(`/skill ${fragment}`),
    );
    if (first === '/' || !matches.length) return { options: items, body: rest };
    if (
      rest.length > fragment.length &&
      matches.some((item) => item.command === `/skill ${fragment}`)
    )
      return;
    return { options: matches, body: rest.slice(fragment.length).trimStart() };
  }
  return { options: items, body: text.slice(1) };
}

export function QuestionInput({
  text,
  items,
  disabled,
  onChange,
}: {
  text: string;
  items: Skill[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const [highlight, setHighlight] = useState(0);
  const [open, setOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const suggestion =
    open && !disabled && !composing && items.length
      ? completion(text, items)
      : undefined;
  const options = suggestion?.options ?? [];
  const active = highlight < options.length ? highlight : 0;
  function choose(item: Skill) {
    const prefix = `${item.command} `;
    onChange(prefix + (suggestion?.body ?? ''));
    setOpen(false);
    field.current?.focus();
  }
  return (
    <div className="qa-input">
      <textarea
        ref={field}
        aria-label="输入问题"
        placeholder="输入问题，或键入 / 选择技能"
        value={text}
        disabled={disabled}
        rows={3}
        aria-autocomplete="list"
        aria-controls={suggestion ? listId : undefined}
        aria-activedescendant={suggestion ? `${listId}-${active}` : undefined}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onBlur={() => setOpen(false)}
        onChange={(event) => {
          onChange(event.currentTarget.value);
          setHighlight(0);
          setOpen(true);
        }}
        onKeyDown={(event) => {
          if (
            !options.length ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229
          )
            return;
          if (event.key === 'Escape') {
            event.preventDefault();
            setOpen(false);
          }
          if (event.key === 'Enter' && options[active]) {
            event.preventDefault();
            choose(options[active]);
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const index =
              (active + (event.key === 'ArrowDown' ? 1 : -1) + options.length) %
              options.length;
            setHighlight(index);
            document
              .getElementById(`${listId}-${index}`)
              ?.scrollIntoView({ block: 'nearest' });
          }
        }}
      />
      {suggestion && (
        <div
          className="qa-options"
          id={listId}
          role="listbox"
          aria-label="快捷命令"
        >
          {options.map((item, i) => (
            <button
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={active === i}
              id={`${listId}-${i}`}
              key={item.id}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(item)}
            >
              <span>{item.label}</span>
              <small>{item.command}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
