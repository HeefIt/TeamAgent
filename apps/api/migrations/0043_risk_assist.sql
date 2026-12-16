ALTER TABLE agent_suggestions DROP CONSTRAINT agent_suggestions_kind_check,
  ADD CONSTRAINT agent_suggestions_kind_check
  CHECK (kind IN ('capability_candidate', 'asset_candidate', 'intake_adjustment', 'risk_candidate'));
--> statement-breakpoint
CREATE TABLE risk_analyses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  risk_item_id uuid NOT NULL REFERENCES risk_items(id),
  initiator_id uuid NOT NULL REFERENCES users(id),
  run_id uuid NOT NULL UNIQUE REFERENCES agent_runs(id),
  content jsonb NOT NULL,
  evidence_ids jsonb NOT NULL,
  excluded_scope_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX risk_analyses_item_initiator_created_idx
  ON risk_analyses (risk_item_id, initiator_id, created_at DESC);
--> statement-breakpoint
CREATE TABLE risk_scan_states (
  scope_id uuid PRIMARY KEY REFERENCES scopes(id),
  scanned_at timestamptz NOT NULL,
  due_keys jsonb NOT NULL,
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
REVOKE ALL ON risk_analyses, risk_scan_states FROM teamhub_app, teamhub_agent;
GRANT SELECT, DELETE ON risk_analyses TO teamhub_app;
GRANT SELECT ON risk_scan_states TO teamhub_app;
GRANT SELECT, INSERT ON risk_analyses TO teamhub_agent;
GRANT SELECT, INSERT, UPDATE ON risk_scan_states TO teamhub_agent;
--> statement-breakpoint
INSERT INTO app_settings (key, value) VALUES
  ('ai_feature_risk_assist', 'false'),
  ('risk_analysis_daily_limit', '20'),
  ('risk_assist_daily_token_quota', '5000000'),
  ('risk_scan_time', (
    SELECT to_char(least(value::interval + interval '15 minutes', interval '23:59'), 'HH24:MI')
    FROM app_settings WHERE key = 'summary_time'
  ));
