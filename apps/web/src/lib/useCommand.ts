import { type UseMutationOptions, useMutation } from '@tanstack/react-query';
import { getUntypedClient, TRPCClientError } from '@trpc/client';
import { useRef, useState } from 'react';
import type { AppRouter } from '../../../api/src/router.js';
import { useTRPCClient } from '../trpc.js';

export function commandMessage(error: unknown): string {
  if (error instanceof TRPCClientError) {
    const code = error.data?.appCode;
    if (code === 'BASELINE_CONTROLLED') return error.message;
    if (code === 'STALE_VERSION') return '内容已被其他人修改，请刷新后重试';
    if (code === 'INACCESSIBLE') return '无权访问或内容不存在';
    if (code === 'OPERATION_CONFLICT') return '操作冲突，请重试';
    if (error.data) return error.message;
  }
  return '请求失败，请重试';
}

export function canRetryCommandError(error: unknown): boolean {
  return (
    Boolean(error) &&
    (!(error instanceof TRPCClientError) ||
      !error.data ||
      error.data.code === 'INTERNAL_SERVER_ERROR')
  );
}

type Attempt<TInput, TData> = {
  key: string;
  input: TInput;
  promise?: Promise<TData | undefined>;
};

export function useCommand<TData, TInput, TContext = unknown>(
  mutationOptions: UseMutationOptions<
    TData,
    TRPCClientError<AppRouter>,
    TInput,
    TContext
  > & {
    trpc: { path: string };
  },
) {
  const client = getUntypedClient(useTRPCClient());
  const attempt = useRef<Attempt<TInput, TData> | null>(null);
  const [error, setError] = useState<unknown>(null);
  const onMutate = mutationOptions.onMutate;
  const mutation = useMutation<
    TData,
    TRPCClientError<AppRouter>,
    { input: TInput; key: string },
    TContext
  >({
    ...mutationOptions,
    // 每次调用显式传 context，不在全局客户端或 options 对象上暂存幂等键。
    mutationFn: ({ input, key }: { input: TInput; key: string }) =>
      client.mutation(mutationOptions.trpc.path, input, {
        context: { idempotencyKey: key },
      }) as Promise<TData>,
    // options 的生命周期回调仍接收业务 input，而不是内部的幂等键封装。
    onMutate: onMutate
      ? (variables, context) => onMutate(variables.input, context)
      : undefined,
    onSuccess: (data, variables, result, context) =>
      mutationOptions.onSuccess?.(data, variables.input, result, context),
    onError: (failure, variables, result, context) =>
      mutationOptions.onError?.(failure, variables.input, result, context),
    onSettled: (data, failure, variables, result, context) =>
      mutationOptions.onSettled?.(
        data,
        failure,
        variables.input,
        result,
        context,
      ),
    retry: false,
  });
  const run = (current: Attempt<TInput, TData>) => {
    if (current.promise) return current.promise;
    setError(null);
    current.promise = mutation
      .mutateAsync({ input: current.input, key: current.key })
      .then((data) => {
        attempt.current = null;
        return data;
      })
      .catch((failure: unknown) => {
        if (
          failure instanceof TRPCClientError &&
          failure.data?.appCode === 'OPERATION_CONFLICT'
        ) {
          // 事务已回滚；下一次由用户发起的动作使用新的幂等键。
          attempt.current = null;
        }
        setError(failure);
        return undefined;
      })
      .finally(() => {
        current.promise = undefined;
      });
    return current.promise;
  };
  const isAttemptFor = (input: TInput) =>
    attempt.current !== null &&
    JSON.stringify(attempt.current.input) === JSON.stringify(input);
  const execute = (input: TInput) => {
    // 同一事件循环内的两次提交也合并，不能只依赖下一次渲染的 isPending。
    if (attempt.current?.promise) return attempt.current.promise;
    if (!attempt.current || !isAttemptFor(input)) {
      attempt.current = { key: crypto.randomUUID(), input };
    }
    return run(attempt.current);
  };
  return {
    execute,
    isAttemptFor,
    discardAttempt: () => {
      if (attempt.current?.promise) return;
      attempt.current = null;
      setError(null);
    },
    retry: () =>
      attempt.current ? run(attempt.current) : Promise.resolve(undefined),
    isPending: mutation.isPending,
    error: error ? commandMessage(error) : null,
    canRetry: canRetryCommandError(error),
  };
}
