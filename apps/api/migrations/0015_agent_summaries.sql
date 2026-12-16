CREATE TABLE agent_summaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('daily', 'weekly')),
  audience_type text NOT NULL,
  audience_id uuid NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  version integer NOT NULL,
  content jsonb NOT NULL,
  source_ids jsonb NOT NULL,
  source_max_updated_at timestamptz,
  missing jsonb NOT NULL,
  late_record_ids jsonb NOT NULL,
  excluded_scope_count integer NOT NULL,
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_summaries_audience_check CHECK (
    audience_type IN ('scope', 'group', 'team')
    AND ((audience_type = 'team') = (audience_id = '00000000-0000-0000-0000-000000000000'::uuid))
  ),
  CONSTRAINT agent_summaries_period_check CHECK (period_end >= period_start AND version > 0)
);
CREATE UNIQUE INDEX agent_summaries_version_unique ON agent_summaries(kind, audience_type, audience_id, period_start, version);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON agent_summaries TO teamhub_agent;
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_summaries TO teamhub_app;
