import { encodeQR } from 'qr';
import { useState } from 'react';
import { CommandError, Field } from '../components/ui/Form.js';
import { useCommand } from '../lib/useCommand.js';
import { queryClient, useTRPC } from '../trpc.js';

export function TotpPage() {
  const trpc = useTRPC();
  const [setup, setSetup] = useState<{ secret: string; qrImage?: string }>();
  const [code, setCode] = useState('');
  const begin = useCommand(
    trpc.auth.totpBegin.mutationOptions({
      onSuccess: (result) => {
        let qrImage: string | undefined;
        try {
          qrImage = encodeQR(result.uri, 'data-url', { scale: 5 });
        } catch {
          // 保留手动输入密钥的绑定方式。
        }
        setSetup({ secret: result.secret, qrImage });
      },
    }),
  );
  const enable = useCommand(
    trpc.auth.totpEnable.mutationOptions({
      onSuccess: async () => {
        setSetup(undefined);
        setCode('');
        await queryClient.invalidateQueries();
      },
    }),
  );
  return (
    <section className="auth-card">
      <h1>启用两步验证</h1>
      {!setup ? (
        <button
          type="button"
          disabled={begin.isPending}
          onClick={() => void begin.execute(undefined)}
        >
          生成验证密钥
        </button>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void enable.execute({ secret: setup.secret, code });
          }}
        >
          <p>
            {setup.qrImage
              ? '用验证器扫描二维码，或手动输入下方密钥，然后输入六位验证码。'
              : '请在验证器中手动添加账号，使用下方密钥，然后输入六位验证码。'}
          </p>
          {setup.qrImage && (
            <img
              src={setup.qrImage}
              alt="两步验证二维码"
              style={{ display: 'block', maxWidth: '100%', height: 'auto' }}
            />
          )}
          <Field label="验证密钥" value={setup.secret} readOnly />
          <Field
            label="验证码"
            autoComplete="one-time-code"
            inputMode="numeric"
            pattern="[0-9]{6}"
            required
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
          <button disabled={enable.isPending} type="submit">
            确认启用
          </button>
        </form>
      )}
      <CommandError command={begin} />
      <CommandError command={enable} />
    </section>
  );
}
