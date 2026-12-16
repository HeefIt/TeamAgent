import { readdirSync, readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { ownerDb, testDb } from '../helpers/db.js';

test('迁移日志的编号连续、时间严格递增，每条记录都有对应的 SQL 文件', () => {
  const migrations = new URL('../../migrations/', import.meta.url);
  const files = readdirSync(migrations, { withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => f.name);
  const journal = JSON.parse(
    readFileSync(new URL('meta/_journal.json', migrations), 'utf8'),
  ) as {
    entries: { idx: number; when: number; tag: string }[];
  };
  expect(journal.entries.length).toBeGreaterThan(0);
  let previous = -Infinity;
  for (const [index, entry] of journal.entries.entries()) {
    expect(entry.idx, entry.tag).toBe(index);
    expect(entry.when, entry.tag).toBeGreaterThan(previous);
    expect(files).toContain(`${entry.tag}.sql`);
    previous = entry.when;
  }
});

test('all base tables exist and the app connects with its own role', async () => {
  const result = await testDb().execute(sql`
    select current_user, session_user, tablename from pg_tables
    where schemaname = 'public' order by tablename
  `);
  expect(result.rows.map((row) => row.tablename)).toEqual([
    'acceptance_condition_versions',
    'acceptance_conditions',
    'acceptance_recheck_items',
    'acceptance_records',
    'agent_jobs',
    'agent_runs',
    'agent_suggestions',
    'agent_summaries',
    'alert_receipts',
    'alerts',
    'app_settings',
    'asset_reviews',
    'assets',
    'attachments',
    'audit_events',
    'baseline_versions',
    'calendar_exceptions',
    'capabilities',
    'capability_corrections',
    'capability_evidence',
    'change_decisions',
    'change_downstream',
    'change_request_revisions',
    'change_requests',
    'change_targets',
    'command_receipts',
    'comments',
    'day_threads',
    'delegations',
    'delivery_outstanding_items',
    'dependencies',
    'domains',
    'event_occurrence_states',
    'event_participants',
    'events',
    'external_confirmations',
    'groups',
    'import_batches',
    'intake_assessments',
    'intake_drafts',
    'job_runs',
    'memo_mentions',
    'memos',
    'milestone_close_decisions',
    'milestone_close_requests',
    'milestone_closures',
    'notifications',
    'products',
    'project_deliveries',
    'project_item_refs',
    'project_release_links',
    'qa_answers',
    'qa_conversations',
    'qa_questions',
    'qa_shares',
    'qa_steps',
    'quadrant_placements',
    'quadrant_suggestions',
    'reactions',
    'record_assists',
    'release_publications',
    'reminder_states',
    'resource_needs',
    'revision_reviews',
    'revisions',
    'risk_analyses',
    'risk_escalations',
    'risk_item_links',
    'risk_items',
    'risk_scan_states',
    'scope_members',
    'scopes',
    'sessions',
    'user_domains',
    'user_roles',
    'user_unavailability',
    'users',
    'weekly_plan_items',
    'work_calendar',
    'work_item_collaborators',
    'work_items',
    'work_records',
  ]);
  expect(result.rows[0]).toMatchObject({
    current_user: 'teamhub_app',
    session_user: 'teamhub_app',
  });
});

test('app settings contain the migration defaults and the explicit test template marker', async () => {
  const result = await testDb().execute(
    sql`select key, value from app_settings order by key`,
  );
  expect(result.rows).toEqual([
    { key: 'ai_enabled', value: 'false' },
    { key: 'ai_feature_alerts', value: 'false' },
    { key: 'ai_feature_capability_mining', value: 'true' },
    { key: 'ai_feature_daily_summary', value: 'true' },
    { key: 'ai_feature_intake', value: 'true' },
    { key: 'ai_feature_next_day', value: 'true' },
    { key: 'ai_feature_qa', value: 'false' },
    { key: 'ai_feature_record_assist', value: 'true' },
    { key: 'ai_feature_record_auto_link', value: 'true' },
    { key: 'ai_feature_risk_assist', value: 'false' },
    { key: 'ai_feature_weekly_summary', value: 'true' },
    { key: 'ai_price_input_per_m', value: '' },
    { key: 'ai_price_output_per_m', value: '' },
    { key: 'ai_test_database', value: 'true' },
    { key: 'alert_daily_limit_per_user', value: '5' },
    { key: 'alert_delivery', value: 'trial' },
    { key: 'alert_dependency_workdays', value: '3' },
    { key: 'alert_due_workdays', value: '3' },
    { key: 'alert_escalation_l1_workdays', value: '3' },
    { key: 'alert_escalation_l2_workdays', value: '2' },
    { key: 'alerts_enabled_since', value: '' },
    { key: 'daily_highlight_limit', value: '5' },
    { key: 'inventory_deadline', value: '' },
    { key: 'inventory_owner_id', value: '' },
    { key: 'mining_time', value: '09:00' },
    { key: 'next_day_time', value: '08:00' },
    { key: 'qa_daily_token_quota', value: '15000000' },
    { key: 'record_auto_link_time', value: '08:15' },
    { key: 'reminder_interval_hours', value: '24' },
    { key: 'review_cycle_days', value: '180' },
    { key: 'risk_analysis_daily_limit', value: '20' },
    { key: 'risk_assist_daily_token_quota', value: '5000000' },
    { key: 'risk_scan_time', value: '08:45' },
    { key: 'summary_time', value: '08:30' },
    { key: 'weekly_highlight_limit', value: '8' },
    { key: 'weekly_summary_time', value: '17:00' },
    { key: 'work_hours_end', value: '18:00' },
    { key: 'work_hours_start', value: '09:00' },
  ]);
});

test('command receipts remain mutable by the app', async () => {
  const db = testDb();
  await db.execute(sql`
    insert into command_receipts (scope, key, request_hash, status_code, response)
    values ('test', 'receipt-1', 'synthetic-hash', 200, '{}')
  `);
  await db.execute(sql`
    update command_receipts set status_code = 201 where key = 'receipt-1'
  `);
  const result = await db.execute(
    sql`select status_code from command_receipts where key = 'receipt-1'`,
  );
  expect(result.rows).toEqual([{ status_code: 201 }]);
  await db.execute(sql`delete from command_receipts where key = 'receipt-1'`);
  const deleted = await db.execute(
    sql`select * from command_receipts where key = 'receipt-1'`,
  );
  expect(deleted.rows).toEqual([]);
});

test('notification deduplication is scoped to the recipient', async () => {
  const db = testDb();
  const first = '00000000-0000-4000-8000-000000000011';
  const second = '00000000-0000-4000-8000-000000000012';
  await db.execute(sql`
    insert into users (id, login_name, display_name)
    values (${first}, 'fixture-one', '虚构成员甲'), (${second}, 'fixture-two', '虚构成员乙')
  `);
  await db.execute(sql`
    insert into notifications (recipient_id, kind, title, dedupe_key)
    values (${first}, 'test', '虚构通知', 'same-key')
  `);
  await expect(
    db.execute(sql`
      insert into notifications (recipient_id, kind, title, dedupe_key)
      values (${first}, 'test', '重复通知', 'same-key')
    `),
  ).rejects.toThrow(/unique constraint/);
  await db.execute(sql`
    insert into notifications (recipient_id, kind, title, dedupe_key)
    values (${second}, 'test', '另一成员通知', 'same-key')
  `);
});

test('job run keys are unique within each job', async () => {
  const db = testDb();
  await db.execute(sql`
    insert into job_runs (job, run_key, status)
    values ('test-job', 'run-1', 'running')
  `);
  await expect(
    db.execute(sql`
      insert into job_runs (job, run_key, status)
      values ('test-job', 'run-1', 'running')
    `),
  ).rejects.toThrow(/unique constraint/);
  await db.execute(sql`
    insert into job_runs (job, run_key, status)
    values ('other-job', 'run-1', 'running')
  `);
});

test('protect_append_only protects future tables and default app grants apply', async () => {
  const owner = ownerDb();
  const app = testDb();
  await owner.execute(sql`
    create table future_history (id uuid primary key, value text)
  `);
  await app.execute(sql`
    insert into future_history values ('00000000-0000-4000-8000-000000000021', 'initial')
  `);
  await app.execute(sql`update future_history set value = 'updated'`);
  await app.execute(sql`delete from future_history`);
  await owner.execute(sql`select protect_append_only('public.future_history')`);
  await owner.execute(sql`select protect_append_only('public.future_history')`);
  await app.execute(sql`
    insert into future_history values ('00000000-0000-4000-8000-000000000022', 'kept')
  `);
  await expect(
    app.execute(sql`update future_history set value = 'lost'`),
  ).rejects.toThrow(/permission denied/);
  await expect(app.execute(sql`delete from future_history`)).rejects.toThrow(
    /permission denied/,
  );
  await expect(
    owner.execute(sql`update future_history set value = 'lost'`),
  ).rejects.toThrow(/append-only/);
  await expect(owner.execute(sql`delete from future_history`)).rejects.toThrow(
    /append-only/,
  );
  const result = await app.execute(sql`select value from future_history`);
  expect(result.rows).toEqual([{ value: 'kept' }]);
});
