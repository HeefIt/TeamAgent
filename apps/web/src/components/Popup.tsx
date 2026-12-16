import { type ReactNode, useEffect, useId, useRef, useState } from 'react';

export function Popup({
  label,
  trigger,
  children,
}: {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && host.current?.contains(event.target))
        return;
      setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', dismiss);
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('hashchange', dismiss);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', dismiss);
      document.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('hashchange', dismiss);
    };
  }, [open]);
  return (
    <div className="popup" ref={host}>
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-label={label}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        {trigger}
      </button>
      {open && (
        <div
          id={id}
          className="popup-panel"
          onClickCapture={(event) => {
            if (event.target instanceof Element && event.target.closest('a'))
              setOpen(false);
          }}
        >
          {children}
        </div>
      )}
    </div>
  );
}
