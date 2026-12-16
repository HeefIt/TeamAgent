import { expect, test } from 'vitest';
import { buildExecutionReport } from '../../src/modules/restructure/report.js';

const scope = { id: 'scope-a', label: '虚构项目' };
const memberStep = {
  kind: 'addMember',
  key: 'project-a',
  scope,
  member: { id: 'user-a', name: '虚构成员' },
} as const;
const nextMemberStep = {
  ...memberStep,
  member: { id: 'user-b', name: '另一位虚构成员' },
};
const cancellation = {
  kind: 'cancelItem',
  key: 'task-a',
  item: { id: 'item-a' },
  previousStatus: 'todo',
  status: 'cancelled',
  position: { scope, parent: null },
} as const;
const reason = '虚构任务已撤销';
const preview = [memberStep, nextMemberStep, { ...cancellation, reason }];

test('跳过后失败的报告保留失败位置，后续取消步骤待执行且隐藏原因', () => {
  const failedAt = {
    stepNumber: 2,
    kind: 'addMember',
    step: 'addMember:project-a → 另一位虚构成员',
    error: '虚构成员已离职',
  } as const;
  const report = buildExecutionReport(preview, {
    done: 0,
    skipped: 3,
    stepResults: ['skipped', 'failed'],
    failedAt,
  });

  expect(report).toStrictEqual({
    dryRun: false,
    steps: [
      { ...memberStep, result: 'skipped' },
      { ...nextMemberStep, result: 'failed' },
      { ...cancellation, result: 'pending' },
    ],
    errors: [failedAt.error],
    done: 0,
    skipped: 3,
    failedAt,
  });
});

test('跳过后其余步骤成功的报告保留取消原因，错误列表为空', () => {
  const report = buildExecutionReport(preview, {
    done: 2,
    skipped: 3,
    stepResults: ['skipped', 'done', 'done'],
  });

  expect(report).toStrictEqual({
    dryRun: false,
    steps: [
      { ...memberStep, result: 'skipped' },
      { ...nextMemberStep, result: 'done' },
      { ...cancellation, reason, result: 'done' },
    ],
    errors: [],
    done: 2,
    skipped: 3,
  });
});
