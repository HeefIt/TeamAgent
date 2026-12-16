import { type ReactNode, useEffect, useRef } from 'react';
export function PageHeader({
  title,
  subtitle,
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="page-heading">
      <div>
        <h1>{title}</h1>
        {subtitle && <div className="muted">{subtitle}</div>}
      </div>
      {children && <div className="actions">{children}</div>}
    </div>
  );
}
export function Sheet({
  title,
  side = 'right',
  children,
  onClose,
}: {
  title: string;
  side?: 'left' | 'right';
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`sheet ${side}`}
      aria-label={title}
      onCancel={onClose}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) {
          const box = e.currentTarget.getBoundingClientRect();
          if (e.clientX < box.left || e.clientX > box.right) onClose();
        }
      }}
    >
      <div className="sheet-title">
        <h2>{title}</h2>
        <button
          type="button"
          className="quiet"
          onClick={onClose}
          aria-label="关闭"
        >
          ×
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function Status({
  children,
  tone = 'neutral',
}: {
  children: ReactNode;
  tone?: 'success' | 'warning' | 'danger' | 'neutral';
}) {
  return (
    <span className="status" data-tone={tone}>
      {children}
    </span>
  );
}
export function TableFrame({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="data-frame">
      <table aria-label={label}>{children}</table>
    </div>
  );
}
