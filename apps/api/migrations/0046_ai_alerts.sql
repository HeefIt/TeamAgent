CREATE TABLE alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_id uuid NOT NULL REFERENCES scopes(id),
  scenario text NOT NULL CHECK (scenario IN ('key_node_schedule', 'dependency_stalled', 'acceptance_failed', 'resource_unavailable', 'root_decision')),
  object_id uuid NOT NULL REFERENCES work_items(id),
  origin text NOT NULL CHECK (origin IN ('rule', 'model')),
  stage text CHECK (stage IN ('due', 'overdue')),
  base_level text NOT NULL CHECK (base_level IN ('L1', 'L2', 'L3')),
  level text NOT NULL CHECK (level IN ('L1', 'L2', 'L3')),
  state text NOT NULL CHECK (state IN ('open', 'registered', 'resolved', 'false_alarm', 'stale')),
  rule_facts jsonb NOT NULL DEFAULT '{}',
  content jsonb,
  evidence_ids jsonb NOT NULL DEFAULT '[]',
  ai_source_ids jsonb NOT NULL DEFAULT '[]',
  run_id uuid REFERENCES agent_runs(id),
  risk_item_id uuid REFERENCES risk_items(id),
  raised_at timestamptz NOT NULL DEFAULT now(),
  escalated_at timestamptz,
  escalated_to text CHECK (escalated_to IN ('L2', 'L3')),
  false_alarm_by uuid REFERENCES users(id),
  false_alarm_reason text,
  false_alarm_level text CHECK (false_alarm_level IN ('L1', 'L2', 'L3')),
  false_alarm_at timestamptz,
  condition_cleared_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT alerts_scenario_stage_check CHECK ((scenario = 'key_node_schedule') = (stage IS NOT NULL)),
  CONSTRAINT alerts_level_floor_check CHECK (level >= base_level),
  CONSTRAINT alerts_registered_check CHECK (state <> 'registered' OR risk_item_id IS NOT NULL),
  CONSTRAINT alerts_false_alarm_check CHECK (
    num_nonnulls(false_alarm_by, false_alarm_reason, false_alarm_level, false_alarm_at)
      = CASE WHEN state = 'false_alarm' THEN 4 ELSE 0 END
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX alerts_active_key_unique ON alerts (scenario, object_id)
  WHERE state IN ('open', 'registered');
--> statement-breakpoint
CREATE INDEX alerts_scope_state_idx ON alerts (scope_id, state);
--> statement-breakpoint
CREATE TABLE alert_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id uuid NOT NULL REFERENCES alerts(id),
  user_id uuid NOT NULL REFERENCES users(id),
  level_sent text NOT NULL CHECK (level_sent IN ('L1', 'L2', 'L3')),
  notified_at timestamptz NOT NULL,
  capped boolean NOT NULL DEFAULT false,
  via_escalation boolean NOT NULL DEFAULT false,
  acknowledged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT alert_receipts_alert_user_unique UNIQUE (alert_id, user_id)
);
--> statement-breakpoint
CREATE TABLE risk_escalations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  risk_item_id uuid NOT NULL REFERENCES risk_items(id),
  level text NOT NULL CHECK (level IN ('L1', 'L2', 'L3')),
  reason text NOT NULL CHECK (reason IN ('unhandled', 'impact')),
  alert_id uuid REFERENCES alerts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT risk_escalations_risk_level_unique UNIQUE (risk_item_id, level)
);
--> statement-breakpoint
REVOKE ALL ON alerts, alert_receipts, risk_escalations FROM teamhub_app, teamhub_agent;
GRANT SELECT, INSERT, UPDATE ON alerts, alert_receipts, risk_escalations TO teamhub_app;
GRANT SELECT, INSERT, UPDATE ON alerts TO teamhub_agent;
--> statement-breakpoint
INSERT INTO app_settings (key, value) VALUES
  ('ai_feature_alerts', 'false'),
  ('alert_delivery', 'trial'),
  ('alert_due_workdays', '3'),
  ('alert_dependency_workdays', '3'),
  ('alert_escalation_l1_workdays', '3'),
  ('alert_escalation_l2_workdays', '2'),
  ('alert_daily_limit_per_user', '5'),
  ('alerts_enabled_since', '');
