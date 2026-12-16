import { QueryClient } from '@tanstack/react-query';
import { createTRPCClient, httpLink, splitLink } from '@trpc/client';
import { createTRPCContext } from '@trpc/tanstack-react-query';
import type { AppRouter } from '../../api/src/router.js';

export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
});
const postQueries = new Set([
  'record.completions',
  'record.relatedIssues',
  'record.hints',
  'recordAssist.get',
  'delivery.previewDelivery',
]);
export const trpcClient = createTRPCClient<AppRouter>({
  links: [
    splitLink({
      condition: (op) => postQueries.has(op.path),
      // 填写辅助正文和大批次交付清单都放在请求体中。
      true: httpLink({
        url: '/api/trpc',
        methodOverride: 'POST',
        headers: { 'x-teamhub-csrf': '1' },
      }),
      false: httpLink({
        url: '/api/trpc',
        headers({ op }) {
          if (op.type !== 'mutation') return {};
          const key = op.context.idempotencyKey;
          if (typeof key !== 'string') throw new Error('写操作缺少幂等键');
          return { 'x-teamhub-csrf': '1', 'Idempotency-Key': key };
        },
      }),
    }),
  ],
});
export const { TRPCProvider, useTRPC, useTRPCClient } =
  createTRPCContext<AppRouter>();
