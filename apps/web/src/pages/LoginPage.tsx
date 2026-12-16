import { useState } from 'react';
import { CommandError, Field } from '../components/ui/Form.js';
import { useCommand } from '../lib/useCommand.js';
import { queryClient, useTRPC } from '../trpc.js';

export function LoginPage() {
  const trpc = useTRPC();
  const [loginName, setLoginName] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const command = useCommand(
    trpc.auth.login.mutationOptions({
      onSuccess: async () => {
        setPassword('');
        setCode('');
        await queryClient.invalidateQueries();
      },
    }),
  );
  return (
    <section className="auth-card">
      <h1>登录</h1>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void command.execute({
            loginName,
            password,
            code: code || undefined,
          });
        }}
      >
        <Field
          label="登录名"
          autoComplete="username"
          required
          value={loginName}
          onChange={(event) => setLoginName(event.target.value)}
        />
        <Field
          label="密码"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <Field
          label="两步验证码"
          autoComplete="one-time-code"
          inputMode="numeric"
          maxLength={6}
          value={code}
          onChange={(event) => setCode(event.target.value)}
        />
        <p className="muted">已启用两步验证的账号需要填写验证码。</p>
        <button disabled={command.isPending} type="submit">
          登录
        </button>
        <CommandError command={command} />
      </form>
    </section>
  );
}
