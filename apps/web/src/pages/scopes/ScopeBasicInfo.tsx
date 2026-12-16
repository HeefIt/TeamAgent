import { useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import type { Scope } from './shared.js';

export type ScopeBasicText = Pick<
  Scope,
  'goal' | 'scopeText' | 'acceptanceRequirements'
>;

export function ScopeBasicTextFields({
  values,
  onChange,
  readOnly = false,
}: {
  values: ScopeBasicText;
  onChange: (field: keyof ScopeBasicText, value: string) => void;
  readOnly?: boolean;
}) {
  return (
    <>
      <Field
        label="目标"
        maxLength={20000}
        value={values.goal}
        readOnly={readOnly}
        onChange={(e) => onChange('goal', e.target.value)}
      />
      {(
        [
          ['scopeText', '范围'],
          ['acceptanceRequirements', '主要验收要求'],
        ] as const
      ).map(([field, label]) => (
        <label key={field}>
          {label}
          <textarea
            rows={3}
            maxLength={20000}
            value={values[field]}
            readOnly={readOnly}
            onChange={(e) => onChange(field, e.target.value)}
          />
        </label>
      ))}
    </>
  );
}

function draftFrom(scope: Scope) {
  const { version, goal, scopeText, acceptanceRequirements } = scope;
  return {
    version,
    values: { goal, scopeText, acceptanceRequirements },
    stale: false,
    edited: false,
  };
}

export function ScopeBasicInfoEditor({
  scope,
  ready,
  refresh,
  openCorrection,
}: {
  scope: Scope;
  ready: boolean;
  refresh: () => Promise<void>;
  openCorrection: (() => void) | undefined;
}) {
  const trpc = useTRPC();
  const [draft, setDraft] = useState<ReturnType<typeof draftFrom> | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [reloading, setReloading] = useState(false);
  const command = useCommand(
    trpc.scope.update.mutationOptions({
      onSuccess: async () => {
        await refresh();
        setDraft(null);
      },
      onError: (error) => {
        if (
          error.data?.appCode === 'STALE_VERSION' ||
          error.data?.appCode === 'BASELINE_CONTROLLED'
        ) {
          setDraft((old) => old && { ...old, stale: true });
          void refresh();
        }
      },
    }),
  );
  if (!draft || collapsed)
    return ready ? (
      <button
        type="button"
        onClick={() => {
          if (!draft) setDraft(draftFrom(scope));
          setCollapsed(false);
        }}
      >
        编辑基本信息
      </button>
    ) : null;

  const controlled = Boolean(scope.currentBaselineVersionId);
  const retainedDraft = controlled && draft.edited;
  const stale = draft.stale || draft.version !== scope.version;
  const busy = command.isPending || reloading;
  const blocked = !ready || busy || stale || controlled;
  async function restart() {
    setReloading(true);
    try {
      await refresh();
      const state = queryClient.getQueryState<Scope>(
        trpc.scope.get.queryKey({ id: scope.id }),
      );
      if (
        state?.status === 'success' &&
        state.data &&
        !state.data.currentBaselineVersionId
      ) {
        setDraft(draftFrom(state.data));
        command.discardAttempt();
      }
    } finally {
      setReloading(false);
    }
  }
  return (
    <form
      className="card"
      aria-label="编辑基本信息"
      onSubmit={(e) => {
        e.preventDefault();
        if (!blocked)
          void command.execute({
            id: scope.id,
            expectedVersion: draft.version,
            ...draft.values,
          });
      }}
    >
      <h2>编辑基本信息</h2>
      <fieldset disabled={!ready || busy}>
        <legend>基本信息</legend>
        <ScopeBasicTextFields
          values={controlled && !retainedDraft ? scope : draft.values}
          readOnly={controlled}
          onChange={(field, value) => {
            setDraft(
              (old) =>
                old && {
                  ...old,
                  edited: true,
                  values: { ...old.values, [field]: value },
                },
            );
            command.discardAttempt();
          }}
        />
        {controlled ? (
          <>
            <p>已纳入基线，请用文字修正或发起变更申请</p>
            {retainedDraft && <p>已保留未保存的草稿，可选中文字复制。</p>}
            <div className="actions">
              <button
                type="button"
                disabled={!openCorrection}
                onClick={openCorrection}
              >
                文字修正
              </button>
              {ready && (
                <a
                  href={`#/scopes/${scope.id}/change-requests/new`}
                  target={retainedDraft ? '_blank' : undefined}
                  rel="noopener"
                >
                  发起变更申请
                </a>
              )}
            </div>
          </>
        ) : (
          <>
            {stale && (
              <div role="alert">
                <p>项目或版本已被修改，草稿已保留。</p>
                <button type="button" onClick={() => void restart()}>
                  按最新内容重新填写
                </button>
              </div>
            )}
            <button type="submit" disabled={blocked}>
              保存基本信息
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => {
            if (retainedDraft) {
              setCollapsed(true);
              return;
            }
            setDraft(null);
            command.discardAttempt();
          }}
        >
          {controlled ? '收起' : '取消'}
        </button>
        {retainedDraft && (
          <button
            type="button"
            onClick={() => {
              setDraft(draftFrom(scope));
              command.discardAttempt();
            }}
          >
            放弃草稿
          </button>
        )}
      </fieldset>
      {!blocked && <CommandError command={command} />}
    </form>
  );
}
