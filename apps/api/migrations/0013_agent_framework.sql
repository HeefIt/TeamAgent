DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'teamhub_agent') THEN
    CREATE ROLE teamhub_agent LOGIN;
  END IF;
END;
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO teamhub_agent;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO teamhub_agent;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO teamhub_agent;
REVOKE SELECT ON audit_events, notifications FROM teamhub_agent;
GRANT INSERT ON audit_events, notifications TO teamhub_agent;
--> statement-breakpoint
CREATE TABLE agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  feature text NOT NULL,
  task_name text NOT NULL,
  initiator_id uuid REFERENCES users(id),
  params jsonb NOT NULL,
  source_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  excluded_scope_count integer NOT NULL DEFAULT 0,
  model text,
  prompt_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('succeeded', 'partial', 'failed', 'skipped')),
  reason text,
  dropped_citations jsonb NOT NULL DEFAULT '[]'::jsonb,
  input_tokens integer,
  output_tokens integer,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX agent_runs_started_idx ON agent_runs(started_at, id);
--> statement-breakpoint
CREATE TABLE agent_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  feature text NOT NULL,
  kind text NOT NULL,
  params jsonb NOT NULL,
  initiator_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  run_id uuid REFERENCES agent_runs(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_jobs_queue_idx ON agent_jobs(status, created_at, id);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON agent_runs, agent_jobs TO teamhub_agent;
