import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { GroupSelect } from '../../components/GroupSelect.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import {
  canRetryCommandError,
  commandMessage,
  useCommand,
} from '../../lib/useCommand.js';
import { queryClient, useTRPC, useTRPCClient } from '../../trpc.js';

type User = inferRouterOutputs<AppRouter>['org']['listUsers']['items'][number];
type AccountEdit = Pick<User, 'roles' | 'groupId' | 'requiresDailyRecord'>;
type AccountValue = AccountEdit & Pick<User, 'version' | 'status'>;
type SavePhase = 'idle' | 'saving' | 'retrying' | 'saved' | 'failed';
const roles = [
  ['admin', '管理员'],
  ['team_manager', '团队管理者'],
  ['business', '业务人员'],
] as const;

function AdminRoleConfirmation({
  user,
  grant,
  onClose,
  onConfirm,
}: {
  user: User;
  grant: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  function close() {
    dialog.current?.close();
    onClose();
  }
  return (
    <dialog
      ref={dialog}
      aria-label="确认管理员角色变更"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <p>
        {grant
          ? `确认授予 ${user.displayName}（${user.loginName}）管理员角色？管理员拥有系统管理权限。`
          : `确认取消管理员角色？${user.displayName}（${user.loginName}）将失去系统管理权限。`}
      </p>
      <div className="actions">
        <button type="button" onClick={close}>
          取消
        </button>
        <button
          type="button"
          onClick={() => {
            close();
            onConfirm();
          }}
        >
          确认
        </button>
      </div>
    </dialog>
  );
}

function AccountRow({
  user,
  visible,
  phase,
  setPhase,
}: {
  user: User;
  visible: boolean;
  phase: SavePhase;
  setPhase: (phase: SavePhase) => void;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queue = useRef<AccountEdit[]>([]);
  const draining = useRef(false);
  const [draft, setDraft] = useState<AccountEdit | null>(null);
  const [confirmed, setConfirmed] = useState<AccountValue | null>(null);
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState('');
  const current =
    confirmed && confirmed.version > user.version ? confirmed : user;
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: trpc.org.listUsers.queryKey() });

  async function readCurrent() {
    setReading(true);
    try {
      const { items } = await client.org.listUsers.query({
        id: user.id,
        limit: 1,
      });
      if (items[0]) {
        setConfirmed(items[0]);
        setReadError('');
        return true;
      }
      setReadError('无权访问或内容不存在');
    } catch (error) {
      setReadError(commandMessage(error));
    } finally {
      setReading(false);
    }
    return false;
  }

  const update = useCommand(
    trpc.org.updateRoles.mutationOptions({
      onError: async (error) => {
        if (canRetryCommandError(error)) return;
        // 服务器明确拒绝后撤下待保存修改，回读前禁止在旧版本上写入。
        setDraft(null);
        await readCurrent();
        queue.current.length = 0;
      },
    }),
  );

  function save(patch: Partial<AccountEdit>) {
    const { roles, groupId, requiresDailyRecord } =
      queue.current.at(-1) ?? current;
    const next = { roles, groupId, requiresDailyRecord, ...patch };
    queue.current.push(next);
    setDraft(next);
    if (queue.current.length > 1) return;
    void drain(current.version);
  }

  async function drain(version: number, retryFirst = false) {
    if (draining.current) return;
    draining.current = true;
    setPhase(phase === 'failed' ? 'retrying' : 'saving');
    try {
      for (let change = queue.current[0]; change; change = queue.current[0]) {
        const saved = await (retryFirst
          ? update.retry()
          : update.execute({ userId: user.id, version, ...change }));
        if (!saved) {
          setPhase('failed');
          if (!queue.current.length) void refresh();
          return;
        }
        // 重试复用 useCommand 的幂等键，之后的命令使用上一次成功返回的版本。
        retryFirst = false;
        version = saved.version;
        setConfirmed(saved);
        queue.current.shift();
      }
      setDraft(null);
      setPhase('saved');
      void refresh();
    } finally {
      draining.current = false;
    }
  }

  function saveRole(role: User['roles'][number], checked: boolean) {
    const { roles } = queue.current.at(-1) ?? current;
    if (roles.includes(role) === checked) return;
    save({
      roles: checked
        ? [...roles, role]
        : roles.filter((value) => value !== role),
    });
  }

  if (!visible) return null;
  const readBlocked = reading || Boolean(readError);
  return (
    <AccountRowView
      user={user}
      current={current}
      edit={draft ?? current}
      editingBlocked={readBlocked || (phase === 'failed' && draft !== null)}
      passwordBlocked={readBlocked || draft !== null}
      saveRole={saveRole}
      saveGroup={(groupId) => save({ groupId })}
      saveDailyRecord={(requiresDailyRecord) => save({ requiresDailyRecord })}
    >
      <span role="status">
        {(phase === 'saving' || phase === 'retrying') && '保存中…'}
        {phase === 'saved' && '已保存'}
      </span>
      {phase === 'failed' && (
        <CommandError
          command={{ ...update, retry: () => drain(current.version, true) }}
        />
      )}
      {readError && <p role="alert">读取账号失败：{readError}</p>}
      {phase === 'failed' && draft === null && (
        <button
          type="button"
          disabled={reading}
          onClick={async () => {
            if (await readCurrent()) {
              setPhase('idle');
              void refresh();
            }
          }}
        >
          重新读取账号
        </button>
      )}
    </AccountRowView>
  );
}

function AccountRowView({
  user,
  current,
  edit,
  editingBlocked,
  passwordBlocked,
  saveRole,
  saveGroup,
  saveDailyRecord,
  children,
}: {
  user: User;
  current: AccountValue;
  edit: AccountEdit;
  editingBlocked: boolean;
  passwordBlocked: boolean;
  saveRole: (role: User['roles'][number], checked: boolean) => void;
  saveGroup: (groupId: string | null) => void;
  saveDailyRecord: (requiresDailyRecord: boolean) => void;
  children: ReactNode;
}) {
  const trpc = useTRPC();
  const [password, setPassword] = useState<string | null>(null);
  const [alreadyShown, setAlreadyShown] = useState(false);
  const [adminConfirmation, setAdminConfirmation] = useState<boolean | null>(
    null,
  );
  const issue = useCommand(
    trpc.org.issueOneTimePassword.mutationOptions({
      onSuccess: async (result) => {
        setPassword(result.password);
        setAlreadyShown(result.passwordAlreadyShown);
        await queryClient.invalidateQueries({
          queryKey: trpc.org.listUsers.queryKey(),
        });
      },
    }),
  );
  const active = current.status === 'active';
  const editingDisabled = !active || issue.isPending || editingBlocked;
  const passwordDisabled = issue.isPending || passwordBlocked;

  return (
    <tr>
      <th scope="row">{user.displayName}</th>
      <td>{user.loginName}</td>
      <td>
        <fieldset aria-label="角色" disabled={editingDisabled}>
          {roles.map(([role, label]) => (
            <label key={role}>
              <input
                type="checkbox"
                checked={edit.roles.includes(role)}
                onChange={(event) => {
                  const { checked } = event.target;
                  if (role === 'admin') setAdminConfirmation(checked);
                  else saveRole(role, checked);
                }}
              />
              {label}
            </label>
          ))}
        </fieldset>
        {adminConfirmation !== null && (
          <AdminRoleConfirmation
            user={user}
            grant={adminConfirmation}
            onClose={() => setAdminConfirmation(null)}
            onConfirm={() => {
              if (!editingDisabled) saveRole('admin', adminConfirmation);
            }}
          />
        )}
      </td>
      <td>
        <GroupSelect
          label="所属小组"
          paginationLabel={`${user.loginName}的所属小组`}
          emptyLabel="未归组"
          value={edit.groupId}
          disabled={editingDisabled}
          onChange={(group) => saveGroup(group?.id ?? null)}
        />
      </td>
      <td>
        <input
          type="checkbox"
          aria-label="要写日报"
          checked={edit.requiresDailyRecord}
          disabled={editingDisabled}
          onChange={(event) => saveDailyRecord(event.target.checked)}
        />
      </td>
      <td>{active ? '在职' : '已离职'}</td>
      <td>
        {active && (
          <>
            <button
              type="button"
              disabled={passwordDisabled}
              onClick={() => {
                setPassword(null);
                setAlreadyShown(false);
                void issue.execute({
                  userId: user.id,
                  version: current.version,
                });
              }}
            >
              签发一次性密码
            </button>
            {password && (
              <div role="status">
                <p>请立即记下一次性密码，关闭后不再显示。</p>
                <Field
                  label="一次性密码"
                  value={password}
                  readOnly
                  autoComplete="off"
                />
                <button type="button" onClick={() => setPassword(null)}>
                  关闭密码
                </button>
              </div>
            )}
            {alreadyShown && (
              <p role="status">密码已显示过，如未记下请重新签发</p>
            )}
            <CommandError command={{ ...issue, isPending: passwordDisabled }} />
          </>
        )}
      </td>
      <td>{children}</td>
    </tr>
  );
}

export function AccountsPage() {
  const trpc = useTRPC();
  const [loginName, setLoginName] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [editedAccounts, setEditedAccounts] = useState(
    () => new Map<string, { user: User; phase: SavePhase }>(),
  );
  const list = useQuery(
    trpc.org.listUsers.queryOptions({ limit: 50, cursor, search }),
  );
  const visibleAccounts = list.data?.items ?? [];
  const visibleIds = new Set(visibleAccounts.map(({ id }) => id));
  // 过滤或翻页切走时保留编辑过的账号状态，行内控件及一次性密码随可见行卸载。
  const hidden = Array.from(editedAccounts.values()).filter(
    ({ user }) => !visibleIds.has(user.id),
  );
  const rows = [...visibleAccounts, ...hidden.map(({ user }) => user)];
  const hiddenFailures = hidden.filter(
    ({ phase }) => phase === 'failed' || phase === 'retrying',
  );
  function setPhase(user: User, phase: SavePhase) {
    setEditedAccounts((accounts) =>
      new Map(accounts).set(user.id, { user, phase }),
    );
  }
  const create = useCommand(
    trpc.org.createUser.mutationOptions({
      onSuccess: async (user) => {
        setLoginName('');
        setDisplayName('');
        setCursor(undefined);
        setSearch(user.loginName);
        await queryClient.invalidateQueries({
          queryKey: trpc.org.listUsers.queryKey(),
        });
      },
    }),
  );
  return (
    <>
      <PageHeader title="账号管理" />
      <div className="account-tools">
        <a href="#/departures">办理离职移交</a>
        <form
          className="card"
          onSubmit={(event) => {
            event.preventDefault();
            void create.execute({ loginName, displayName });
          }}
        >
          <Field
            label="账号登录名"
            required
            maxLength={200}
            value={loginName}
            onChange={(event) => setLoginName(event.target.value)}
          />
          <Field
            label="姓名"
            required
            maxLength={200}
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
          />
          <button disabled={create.isPending} type="submit">
            创建账号
          </button>
          <CommandError command={create} />
        </form>
      </div>
      <Field
        label="搜索账号"
        type="search"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setCursor(undefined);
        }}
      />
      {list.isPending && <p role="status">正在读取账号</p>}
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      {hiddenFailures.length > 0 && (
        <p role="alert">
          以下账号保存失败：
          {hiddenFailures
            .map(({ user }) => `${user.displayName}（${user.loginName}）`)
            .join('、')}
        </p>
      )}
      <div className="account-table-scroll">
        <table className="account-table" aria-label="账号列表">
          <thead>
            <tr>
              <th scope="col">姓名</th>
              <th scope="col">登录名</th>
              <th scope="col">角色</th>
              <th scope="col">所属小组</th>
              <th scope="col">要写日报</th>
              <th scope="col">状态</th>
              <th scope="col">一次性密码</th>
              <th scope="col">保存状态</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((user) => (
              <AccountRow
                key={user.id}
                user={user}
                visible={visibleIds.has(user.id)}
                phase={editedAccounts.get(user.id)?.phase ?? 'idle'}
                setPhase={(phase) => setPhase(user, phase)}
              />
            ))}
          </tbody>
        </table>
      </div>
      <div className="actions">
        {cursor && (
          <button
            aria-label="账号列表：回到第一页"
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {list.data?.nextCursor && (
          <button
            aria-label="账号列表：下一页"
            type="button"
            onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </>
  );
}
