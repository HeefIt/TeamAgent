import { type ComponentProps, useId } from 'react';

export function Field({
  label,
  ...props
}: ComponentProps<'input'> & { label: string }) {
  const id = useId();
  return (
    <label htmlFor={id}>
      {label}
      <input id={id} {...props} />
    </label>
  );
}

export function CommandError({
  command,
}: {
  command: {
    error: string | null;
    canRetry: boolean;
    retry: () => Promise<unknown>;
    isPending: boolean;
  };
}) {
  if (!command.error) return null;
  return (
    <div role="alert">
      <p>{command.error}</p>
      {command.canRetry && (
        <button
          type="button"
          disabled={command.isPending}
          onClick={() => void command.retry()}
        >
          重试
        </button>
      )}
    </div>
  );
}
