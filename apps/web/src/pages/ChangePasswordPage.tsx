import { useState } from 'react';
import { CommandError, Field } from '../components/ui/Form.js';
import { useCommand } from '../lib/useCommand.js';
import { queryClient, useTRPC } from '../trpc.js';

export function ChangePasswordPage() {
  const trpc = useTRPC();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const command = useCommand(
    trpc.auth.changePassword.mutationOptions({
      onSuccess: async () => {
        setCurrentPassword('');
        setNewPassword('');
        await queryClient.invalidateQueries();
      },
    }),
  );
  return (
    <section className="auth-card">
      <h1>修改密码</h1>
      <p>首次登录请先修改密码，密码至少需要 10 位。</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void command.execute({ currentPassword, newPassword });
        }}
      >
        <Field
          label="当前密码"
          type="password"
          autoComplete="current-password"
          required
          value={currentPassword}
          onChange={(event) => setCurrentPassword(event.target.value)}
        />
        <Field
          label="新密码"
          type="password"
          autoComplete="new-password"
          minLength={10}
          required
          value={newPassword}
          onChange={(event) => setNewPassword(event.target.value)}
        />
        <button disabled={command.isPending} type="submit">
          修改密码
        </button>
        <CommandError command={command} />
      </form>
    </section>
  );
}
