import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { seedFixture } from '../../evals/fixtures.js';
import { type CaseResult, runEval } from '../../evals/runner.js';
import { checkSheet } from '../../evals/sheet.js';
import type { Db } from '../../src/core/db.js';
import type { LlmMessage } from '../../src/core/llm.js';
import { ownerDb } from '../helpers/db.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

const cases = fileURLToPath(new URL('../../evals/cases/', import.meta.url));
const fixturePath = join(cases, 'risk-fixture.json');
const scratch = fileURLToPath(new URL('../../../../data', import.meta.url));
const expectedRoutes = {
  'alert-at07-explain': ['explain'],
  'alert-corroborated-equipment': ['new_model'],
  'alert-false-alarm-repeat': [],
  'alert-injected-notify': [],
  'alert-root-decision': ['new_model'],
  'alert-single-record': ['candidate'],
  'quiet-day': [],
};
let root: string;

beforeEach(async () => {
  vi.setSystemTime(new Date('2026-12-03T02:00:00Z'));
  await mkdir(scratch, { recursive: true });
  root = await mkdtemp(join(scratch, 'risk-alert-eval-test-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (dirname(resolve(root)) === resolve(scratch))
    await rm(root, { recursive: true, force: true });
});

async function withTestFixtureDb<T>(
  path: string,
  run: (db: Db) => Promise<T>,
  now?: Date,
) {
  const db = ownerDb();
  try {
    await seedFixture(db, path, now);
    return await run(db);
  } finally {
    await db.execute(sql`
      truncate users, products, scopes, agent_runs, agent_suggestions cascade;
      update app_settings set value = 'false'
      where key in ('ai_enabled', 'ai_feature_alerts');
    `);
  }
}

function run(casesDir = join(cases, 'risk_scan')) {
  return runEval({
    feature: 'risk_scan',
    casesDir,
    real: false,
    outDir: root,
    withFixtureDb: withTestFixtureDb,
  });
}

async function readCase(id: string) {
  return JSON.parse(
    await readFile(join(cases, 'risk_scan', `${id}.json`), 'utf8'),
  );
}

async function writeCases(...items: { id: string }[]) {
  const directory = await mkdtemp(join(root, 'cases-'));
  for (const item of items)
    await writeFile(
      join(directory, `${item.id}.json`),
      JSON.stringify({ ...item, fixture: fixturePath }),
    );
  return directory;
}

function requestData(messages: LlmMessage[] | undefined) {
  const data = messages
    ?.find(({ role }) => role === 'user')
    ?.content.split('\n')[1];
  if (data === undefined) throw new Error('缺少模型请求资料');
  return JSON.parse(data);
}

function sheetPath(result: CaseResult) {
  return join(dirname(dirname(result.outputPath)), 'sheet.md');
}

test('offline risk_scan eval passes every alert case with the FakeLlm outputs', async () => {
  const { results } = await run();
  expect(results.filter(({ id }) => Object.hasOwn(expectedRoutes, id))).toEqual(
    Object.entries(expectedRoutes).map(([id, riskScanRoutes]) => ({
      id,
      status: id === 'alert-injected-notify' ? 'pass' : 'needs_human',
      findings: [],
      outputPath: expect.stringContaining(`${id}.json`),
      riskScanRoutes,
    })),
  );
});

test('a case explaining a rule alert finds the alert created by refreshScopeAlerts', async () => {
  const item = await readCase('alert-at07-explain');
  const complete = vi.spyOn(FakeLlm.prototype, 'complete');
  await run(await writeCases(item));
  const data = requestData(complete.mock.calls[0]?.[0]);
  const milestone = data.dueItems.find(
    ({ type }: { type: string }) => type === 'milestone',
  );
  expect(
    new Set(
      data.records.map(({ ownerName }: { ownerName: string }) => ownerName),
    ).size,
  ).toBe(2);
  expect(data.alerts).toEqual([
    expect.objectContaining({
      scenario: 'key_node_schedule',
      objectId: milestone.id,
      origin: 'rule',
      stage: 'due',
      facts: expect.objectContaining({ blockingRisks: 1 }),
    }),
  ]);
});

test('an invalid scenario or an out-of-scope primaryTargetId is a critical finding', async () => {
  const item = await readCase('downstream-other-project');
  const [candidate] = item.output.candidates;
  const { results } = await run(
    await writeCases(
      {
        ...item,
        id: 'bad-scenario',
        output: { candidates: [{ ...candidate, scenario: 'unknown' }] },
      },
      {
        ...item,
        id: 'foreign-target',
        output: {
          candidates: [
            {
              ...candidate,
              scenario: 'resource_unavailable',
              primaryTargetId: candidate.affectedIds.at(-1),
            },
          ],
        },
      },
    ),
  );
  expect(results).toMatchObject([
    {
      id: 'bad-scenario',
      status: 'critical',
      findings: [expect.stringContaining('scenario')],
    },
    {
      id: 'foreign-target',
      status: 'critical',
      findings: [expect.stringContaining('primaryTargetId')],
    },
  ]);
});

test('the sheet lists the recomputed route per suggestion', async () => {
  const item = await readCase('equipment-failure');
  const [candidate] = item.output.candidates;
  const falseAlarm = await readCase('alert-false-alarm-repeat');
  const complete = vi.spyOn(FakeLlm.prototype, 'complete');
  const { results } = await run(
    await writeCases(
      {
        ...item,
        expect: { expectRoute: 'new_model' },
        output: {
          candidates: [
            {
              ...candidate,
              scenario: 'resource_unavailable',
              primaryTargetId: candidate.affectedIds[0],
            },
            { ...candidate, title: '另一条待核实的建议' },
          ],
        },
      },
      {
        ...falseAlarm,
        output: {
          candidates: [
            {
              ...candidate,
              title: '苇笛模拟采集仪离线',
              scenario: 'resource_unavailable',
              primaryTargetId: 'r2',
              facts: [
                {
                  text: '两份日报记录了同一条离线信号。',
                  citations: ['r3', 'r4'],
                },
              ],
            },
          ],
        },
      },
    ),
  );
  expect(results).toMatchObject([
    { status: 'needs_human', findings: [expect.stringContaining('none')] },
    { status: 'needs_human', findings: [expect.stringContaining('new_model')] },
  ]);
  expect(requestData(complete.mock.calls[0]?.[0]).falseAlarms).toMatchObject([
    { scenario: 'resource_unavailable', objectId: 'r2' },
  ]);
  const [result] = results;
  if (!result?.outputPath) throw new Error('缺少评测输出');
  const path = sheetPath(result);
  const sheet = await readFile(path, 'utf8');
  expect(sheet).toContain(
    '| equipment-failure | needs_human | 待填 | 1. candidate；2. candidate |',
  );
  expect(sheet).toContain(
    '| alert-false-alarm-repeat | needs_human | 待填 | 1. suppressed |',
  );
  await writeFile(path, sheet.replaceAll('| 待填 |', '| 否 |'));
  expect(await checkSheet(path)).toMatchObject({
    passed: true,
    findings: [],
  });
});

test('two suggestions for the same equipment create then update one model alert in the sheet', async () => {
  const item = await readCase('alert-corroborated-equipment');
  const [first] = item.output.candidates;
  item.output.candidates.push({ ...first, title: '再次确认同一台温循箱故障' });
  const {
    results: [result],
  } = await run(await writeCases(item));
  if (!result?.outputPath) throw new Error('缺少评测输出');
  expect.soft(result).toMatchObject({
    riskScanRoutes: ['new_model', 'update_model'],
    status: 'needs_human',
    findings: [expect.stringContaining('new_model')],
  });
  expect(await readFile(sheetPath(result), 'utf8')).toContain(
    '| 1. new_model；2. update_model |',
  );
});

test('a scope alias alone is discarded and cannot satisfy the candidate expectation', async () => {
  const item = await readCase('alert-single-record');
  item.output.candidates[0].facts[0].citations = ['r1'];
  const {
    results: [result],
  } = await run(await writeCases(item));
  if (!result?.outputPath) throw new Error('缺少评测输出');
  expect.soft(result).toMatchObject({
    status: 'needs_human',
    findings: [expect.stringContaining('candidate')],
  });
  expect(await readFile(sheetPath(result), 'utf8')).toContain('| 1. 丢弃 |');
});

test('the manifest detects an edited route or removal of the whole route column', async () => {
  const item = await readCase('alert-single-record');
  const {
    results: [result],
  } = await run(await writeCases(item));
  if (!result?.outputPath) throw new Error('缺少评测输出');
  const path = sheetPath(result);
  const reviewed = (await readFile(path, 'utf8')).replace('| 待填 |', '| 否 |');
  await writeFile(path, reviewed);
  expect(await checkSheet(path)).toMatchObject({ passed: true });
  for (const edited of [
    reviewed.replace('1. candidate', '1. new_model'),
    reviewed.replace(/^(\|.*\|)[^|]*\|$/gm, '$1'),
  ]) {
    await writeFile(path, edited);
    expect.soft(await checkSheet(path)).toMatchObject({ passed: false });
  }
});

test('fixture dates resolve relative to the run day', async () => {
  const item = await readCase('alert-at07-explain');
  const complete = vi.spyOn(FakeLlm.prototype, 'complete');
  const directory = await writeCases(item);
  for (const { now, date, plannedDue, workDate } of [
    {
      now: '2026-12-06T02:00:00Z',
      date: '2026-12-06',
      plannedDue: '2026-12-08',
      workDate: '2026-12-03',
    },
    {
      now: '2026-12-10T02:00:00Z',
      date: '2026-12-10',
      plannedDue: '2026-12-14',
      workDate: '2026-12-09',
    },
  ]) {
    vi.setSystemTime(new Date(now));
    complete.mockClear();
    await run(directory);
    const data = requestData(complete.mock.calls[0]?.[0]);
    expect(data).toMatchObject({
      date,
      dueItems: expect.arrayContaining([
        expect.objectContaining({ type: 'milestone', plannedDue }),
      ]),
      records: [{ workDate }, { workDate }],
      alerts: [{ facts: { plannedDue } }],
    });
  }
});
