import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useEffect, useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { RiskLinkPicker, riskKinds, riskLevels } from '../risks/RiskDialog.js';
import { UserSelect, useUserNames } from '../scopes/shared.js';
import type { Alert } from './AlertCard.js';

type Draft = inferRouterOutputs<AppRouter>['alert']['registrationDraft'];
type Link = Draft['links'][number] & { label: string };

function RegisterForm({
  alert,
  version,
  draft,
  onBusy,
  onClose,
}: {
  alert: Alert;
  version: number;
  draft: Draft;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const [kind, setKind] = useState(draft.kind);
  const [title, setTitle] = useState(draft.title);
  const [impact, setImpact] = useState(draft.impact);
  const [level, setLevel] = useState(draft.level);
  const [handlerId, setHandlerId] = useState(draft.handlerId);
  const [response, setResponse] = useState(draft.response);
  const [links, setLinks] = useState<Link[]>(() =>
    draft.links.map((link) => ({
      ...link,
      label:
        link.workItemId === alert.object?.id
          ? alert.object.title
          : '关联工作项',
    })),
  );
  const names = useUserNames([handlerId]);
  const register = useCommand(
    trpc.alert.register.mutationOptions({
      onSuccess: async ({ riskItemId }) => {
        await Promise.all([
          queryClient.invalidateQueries(trpc.alert.pathFilter()),
          queryClient.invalidateQueries(trpc.risk.pathFilter()),
        ]);
        onClose();
        window.location.hash = `/risks/${riskItemId}`;
      },
    }),
  );
  useEffect(() => {
    onBusy(register.isPending);
  }, [onBusy, register.isPending]);

  const input = {
    id: alert.id,
    expectedVersion: version,
    risk: {
      kind,
      title: title.trim(),
      impact,
      level,
      handlerId,
      response,
      links: links.map(({ workItemId, scopeId }) => ({ workItemId, scopeId })),
    },
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (input.risk.title && handlerId) void register.execute(input);
      }}
    >
      <fieldset disabled={register.isPending}>
        <legend>事项内容</legend>
        <label>
          类型
          <select
            value={kind}
            onChange={(event) => setKind(event.target.value as Draft['kind'])}
          >
            {Object.entries(riskKinds).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <Field
          label="标题"
          required
          maxLength={200}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <label>
          影响描述
          <textarea
            maxLength={20000}
            value={impact}
            onChange={(event) => setImpact(event.target.value)}
          />
        </label>
        <label>
          等级
          <select
            value={level}
            onChange={(event) => setLevel(event.target.value as Draft['level'])}
          >
            {Object.entries(riskLevels).map(([value, label]) => (
              <option key={value} value={value}>
                {value} · {label}
              </option>
            ))}
          </select>
        </label>
        <UserSelect
          label="处理人"
          value={handlerId}
          selected={names.byId.get(handlerId)}
          onChange={setHandlerId}
        />
        <label>
          应对措施
          <textarea
            maxLength={20000}
            value={response}
            onChange={(event) => setResponse(event.target.value)}
          />
        </label>
        <RiskLinkPicker
          requireWorkItem
          disabled={links.length >= 100}
          onAdd={({ scopeId, workItemId, label }) => {
            if (!workItemId) return;
            setLinks((current) =>
              current.some((link) => link.workItemId === workItemId)
                ? current
                : [...current, { scopeId, workItemId, label }],
            );
          }}
        />
        {links.length > 0 && (
          <ul>
            {links.map(({ workItemId, label }) => (
              <li key={workItemId}>
                <span>{label}</span>{' '}
                <button
                  type="button"
                  onClick={() =>
                    setLinks((current) =>
                      current.filter((link) => link.workItemId !== workItemId),
                    )
                  }
                >
                  移除待登记关联
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="actions">
          <button type="submit" disabled={!input.risk.title || !handlerId}>
            登记为事项
          </button>
          <button type="button" onClick={onClose}>
            取消
          </button>
        </div>
      </fieldset>
      <CommandError
        command={{
          ...register,
          canRetry: register.canRetry && register.isAttemptFor(input),
        }}
      />
    </form>
  );
}

export function AlertRegisterDialog({
  alert,
  onClose,
}: {
  alert: Alert;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const dialog = useRef<HTMLDialogElement>(null);
  const [version] = useState(alert.version);
  const [busy, setBusy] = useState(false);
  const draft = useQuery(
    trpc.alert.registrationDraft.queryOptions(
      { id: alert.id },
      {
        gcTime: 0,
        refetchOnMount: 'always',
        trpc: { abortOnUnmount: true },
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    ),
  );
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label="登记为事项"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <h2>登记为事项</h2>
      {draft.isPending || draft.fetchStatus !== 'idle' ? (
        <p role="status">正在读取登记草稿</p>
      ) : draft.error ? (
        <p role="alert">{commandMessage(draft.error)}</p>
      ) : (
        draft.data && (
          <RegisterForm
            alert={alert}
            version={version}
            draft={draft.data}
            onBusy={setBusy}
            onClose={onClose}
          />
        )
      )}
      {(!draft.data || draft.error) && (
        <button type="button" onClick={onClose}>
          取消
        </button>
      )}
    </dialog>
  );
}
