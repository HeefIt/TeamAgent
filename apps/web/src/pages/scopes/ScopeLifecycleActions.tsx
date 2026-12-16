import { useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { useCommand } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import type { Scope } from './shared.js';

export function ScopeLifecycleActions({
  scope,
  refresh,
}: {
  scope: Scope;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const close = useCommand(
    trpc.scope.close.mutationOptions({ onSuccess: refresh }),
  );
  const cancel = useCommand(
    trpc.scope.cancel.mutationOptions({ onSuccess: refresh }),
  );
  const target = { id: scope.id, expectedVersion: scope.version };
  if (scope.status === 'published' || scope.status === 'delivered')
    return (
      <>
        <button
          type="button"
          disabled={close.isPending}
          onClick={() => void close.execute(target)}
        >
          结项
        </button>
        <CommandError command={close} />
      </>
    );
  if (scope.status !== 'draft' && scope.status !== 'active') return null;
  if (!cancelling)
    return (
      <button type="button" onClick={() => setCancelling(true)}>
        取消{scope.kind === 'project' ? '项目' : '版本'}
      </button>
    );
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void cancel.execute({ ...target, reason });
      }}
    >
      <fieldset disabled={cancel.isPending}>
        <legend>取消{scope.kind === 'project' ? '项目' : '版本'}</legend>
        <Field
          label="取消原因"
          value={reason}
          required
          maxLength={20000}
          onChange={(e) => {
            cancel.discardAttempt();
            setReason(e.target.value);
          }}
        />
        <button type="submit" disabled={!reason.trim()}>
          确认取消
        </button>
        <button
          type="button"
          onClick={() => {
            cancel.discardAttempt();
            setReason('');
            setCancelling(false);
          }}
        >
          返回
        </button>
      </fieldset>
      <CommandError command={cancel} />
    </form>
  );
}
