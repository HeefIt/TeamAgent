import { AsyncLocalStorage } from 'node:async_hooks';
import type { LlmClient } from '../llm.js';

const transactionContext = new AsyncLocalStorage<boolean>();

export function inTransaction(): boolean {
  return transactionContext.getStore() === true;
}

export function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  return transactionContext.run(true, fn);
}

export function guardLlm(client: LlmClient): LlmClient {
  function checkTransaction() {
    if (inTransaction()) throw new Error('事务内禁止调用模型');
  }
  return {
    async complete(messages, options) {
      checkTransaction();
      return client.complete(messages, options);
    },
    async chat(messages, options) {
      checkTransaction();
      return client.chat(messages, options);
    },
  };
}
