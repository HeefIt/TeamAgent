import { afterEach, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
  runDueJobs: vi.fn<() => Promise<void>>(),
  processAgentQueue: vi.fn<() => Promise<number>>(),
  processQaSlot: vi.fn<() => Promise<number>>(),
  dbEnd: vi.fn(async () => {}),
  agentEnd: vi.fn(async () => {}),
  openAgent: vi.fn(),
}));
vi.mock('../../src/core/db.js', () => ({
  createDb: () => ({ $client: { end: state.dbEnd } }),
}));
vi.mock('../../src/core/agent/db.js', () => ({
  agentDb: () => {
    state.openAgent();
    return { $client: { end: state.agentEnd } };
  },
}));
vi.mock('../../src/modules/jobs/runner.js', () => ({
  runDueJobs: state.runDueJobs,
}));
vi.mock('../../src/core/agent/queue.js', () => ({
  processAgentQueue: state.processAgentQueue,
}));
vi.mock('../../src/modules/qa/lane.js', () => ({
  processQaSlot: state.processQaSlot,
  QA_LIMITS: { concurrency: 3 },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
  vi.unstubAllEnvs();
});

test('without DATABASE_URL_AGENT the M1 loop continues and the AI loop is not started', async () => {
  vi.useFakeTimers();
  vi.stubEnv('DATABASE_URL_AGENT', undefined);
  vi.stubEnv('AI_API_KEY', 'fixture-secret-not-for-logs');
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  state.runDueJobs.mockResolvedValue(undefined);
  state.processAgentQueue.mockResolvedValue(0);
  const signals = new Map<string, () => void>();
  const once = process.once.bind(process);
  vi.spyOn(process, 'once').mockImplementation((event, listener) => {
    if (event === 'SIGINT' || event === 'SIGTERM') {
      signals.set(event, listener);
      return process;
    }
    return once(event, listener);
  });
  await import('../../src/worker.js');
  try {
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state.runDueJobs).toHaveBeenCalledTimes(3);
    expect(state.openAgent).not.toHaveBeenCalled();
    expect(state.processAgentQueue).not.toHaveBeenCalled();
    expect(state.processQaSlot).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    expect(warning).toHaveBeenCalledTimes(1);
    const message = warning.mock.calls.flat().join(' ');
    expect(message).toMatch(/AI/);
    expect(message).not.toMatch(/fixture-secret-not-for-logs|postgres:\/\//);
  } finally {
    signals.get('SIGTERM')?.();
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(state.dbEnd).toHaveBeenCalledTimes(1);
  expect(state.agentEnd).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test.each(['SIGINT', 'SIGTERM'] as const)(
  'worker refills free QA slots independently and %s drains all three loops before closing pools',
  async (signal) => {
    vi.useFakeTimers();
    vi.stubEnv(
      'DATABASE_URL_AGENT',
      'postgres://fixture:fixture@db.invalid/fixture',
    );
    let resolveDue = () => {};
    let resolveQueued = (_value: number) => {};
    const due = {
      promise: new Promise<void>((resolve) => {
        resolveDue = resolve;
      }),
      resolve: () => resolveDue(),
    };
    const queued = {
      promise: new Promise<number>((resolve) => {
        resolveQueued = resolve;
      }),
      resolve: (value: number) => resolveQueued(value),
    };
    state.runDueJobs.mockReturnValue(due.promise);
    state.processAgentQueue.mockResolvedValue(0);
    let finishQuestion = () => {};
    state.processQaSlot.mockResolvedValue(0).mockReturnValueOnce(
      new Promise<number>((resolve) => {
        finishQuestion = () => resolve(1);
      }),
    );
    const signals = new Map<string, () => void>();
    const once = process.once.bind(process);
    vi.spyOn(process, 'once').mockImplementation((event, listener) => {
      if (event === 'SIGINT' || event === 'SIGTERM') {
        signals.set(event, listener);
        return process;
      }
      return once(event, listener);
    });
    await import('../../src/worker.js');
    await vi.advanceTimersByTimeAsync(0);
    expect(state.runDueJobs).toHaveBeenCalledTimes(1);
    expect(state.processAgentQueue).toHaveBeenCalledTimes(1);
    expect(state.processQaSlot).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.processAgentQueue).toHaveBeenCalledTimes(3);
    expect(state.processQaSlot).toHaveBeenCalledTimes(7);
    expect(state.runDueJobs).toHaveBeenCalledTimes(1);
    state.processAgentQueue.mockReturnValue(queued.promise);
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.processAgentQueue).toHaveBeenCalledTimes(4);
    expect(state.processQaSlot).toHaveBeenCalledTimes(33);
    expect(state.runDueJobs).toHaveBeenCalledTimes(1);
    signals.get(signal)?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.processAgentQueue).toHaveBeenCalledTimes(4);
    expect(state.processQaSlot).toHaveBeenCalledTimes(33);
    expect(state.dbEnd).not.toHaveBeenCalled();
    due.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.dbEnd).not.toHaveBeenCalled();
    expect(state.agentEnd).not.toHaveBeenCalled();
    queued.resolve(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.dbEnd).not.toHaveBeenCalled();
    expect(state.agentEnd).not.toHaveBeenCalled();
    finishQuestion();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.dbEnd).toHaveBeenCalledTimes(1);
    expect(state.agentEnd).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);
