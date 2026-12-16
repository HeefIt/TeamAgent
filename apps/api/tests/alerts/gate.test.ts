import { expect, test } from 'vitest';
import {
  corroborated,
  type GateContext,
  routeSuggestion,
} from '../../src/modules/alerts/gate.js';
import type { RiskCandidateContent } from '../../src/modules/riskAssist/scan.js';

const authors = new Map([
  ['a', { ownerId: '甲', workDate: '2026-12-06' }],
  ['b', { ownerId: '乙', workDate: '2026-12-06' }],
  ['c', { ownerId: '甲', workDate: '2026-12-06' }],
  ['d', { ownerId: '甲', workDate: '2026-12-07' }],
]);
const ctx: GateContext = {
  ownItemIds: new Set(['task']),
  recordAuthors: authors,
  activeAlerts: new Map(),
  suppressed: new Map(),
};
const suggestion: RiskCandidateContent = {
  kind: 'risk',
  title: '虚构风险',
  facts: [{ text: '资源短缺', citations: ['a', 'b'] }],
  scenario: 'resource_unavailable',
  primaryTargetId: 'task',
  suggestedLevel: 'L3',
  respondBy: '验收前',
  impact: '',
  affectedIds: [],
  targetIds: [],
  levelReason: '',
  suggestedResponse: '',
  unknowns: '',
};
const rule = {
  id: 'alert',
  origin: 'rule',
  baseLevel: 'L2',
  level: 'L2',
} as const;
const hard = { ...suggestion, scenario: 'dependency_stalled' } as const;
const hardKey = 'dependency_stalled:task';
const softKey = 'resource_unavailable:task';

test('two records by different authors corroborate; two by one author on one day do not; one author on two workdays does', () => {
  expect(corroborated(['a', 'b'], authors)).toBe(true);
  expect(corroborated(['a', 'c', 'a', 'task'], authors)).toBe(false);
  expect(corroborated(['a', 'd'], authors)).toBe(true);
});

test('a suggestion matching an open rule alert explains it with its level clamped between the base level and L3', () => {
  const active = { ...ctx, activeAlerts: new Map([[hardKey, rule]]) };
  expect(routeSuggestion({ ...hard, suggestedLevel: 'L1' }, active)).toEqual({
    route: 'explain',
    alertId: 'alert',
    level: 'L2',
  });
  expect(routeSuggestion(hard, active)).toEqual({
    route: 'explain',
    alertId: 'alert',
    level: 'L3',
  });
});

test('an active rule alert takes precedence over its closed registration', () => {
  const rows = {
    ...ctx,
    activeAlerts: new Map([[hardKey, rule]]),
    suppressed: new Map([
      [
        hardKey,
        {
          ...rule,
          id: 'closed',
          baseLevel: 'L1' as const,
          level: 'L1' as const,
          closedRegistration: true,
        },
      ],
    ]),
  };
  expect(routeSuggestion({ ...hard, suggestedLevel: 'L1' }, rows)).toEqual({
    route: 'explain',
    alertId: rule.id,
    level: 'L2',
  });
});

test('an explanation never lowers the current level', () => {
  expect(
    routeSuggestion(
      { ...hard, suggestedLevel: 'L1' },
      {
        ...ctx,
        activeAlerts: new Map([[hardKey, { ...rule, level: 'L3' }]]),
      },
    ),
  ).toEqual({ route: 'explain', alertId: 'alert', level: 'L3' });
  expect(
    routeSuggestion(
      { ...suggestion, suggestedLevel: 'L1' },
      {
        ...ctx,
        activeAlerts: new Map([[softKey, { ...rule, origin: 'model' }]]),
      },
    ),
  ).toEqual({ route: 'update_model', alertId: 'alert', level: 'L2' });
});

test('a corroborated resource_unavailable on an own task opens a model alert capped at L2', () => {
  expect(routeSuggestion(suggestion, ctx)).toEqual({
    route: 'new_model',
    level: 'L2',
  });
});

test('a single record, other, a missing target, or a rule scenario without its rule alert become candidates', () => {
  for (const patch of [
    {
      facts: [{ text: '事实', citations: ['a', 'task'] }],
      affectedIds: ['b'],
      targetIds: ['d'],
    },
    { scenario: 'other' },
    { primaryTargetId: null },
    { scenario: 'acceptance_failed' },
  ] satisfies Partial<RiskCandidateContent>[]) {
    expect(routeSuggestion({ ...suggestion, ...patch }, ctx)).toEqual({
      route: 'candidate',
    });
  }
});

test('a primaryTargetId outside the scope is treated as missing', () => {
  expect(
    routeSuggestion(
      { ...hard, primaryTargetId: 'peer' },
      {
        ...ctx,
        activeAlerts: new Map([['dependency_stalled:peer', rule]]),
      },
    ),
  ).toEqual({ route: 'candidate' });
});

test('a suppressed key is dropped unless the new level exceeds the marked level, then reopened', () => {
  const suppressed = { ...ctx, suppressed: new Map([[hardKey, rule]]) };
  expect(
    routeSuggestion({ ...hard, suggestedLevel: 'L2' }, suppressed),
  ).toEqual({ route: 'suppressed' });
  expect(routeSuggestion(hard, suppressed)).toEqual({
    route: 'reopen',
    alertId: 'alert',
    level: 'L3',
  });
  expect(
    routeSuggestion(suggestion, {
      ...ctx,
      suppressed: new Map([[softKey, { ...rule, origin: 'model' }]]),
    }),
  ).toEqual({ route: 'suppressed' });
});
