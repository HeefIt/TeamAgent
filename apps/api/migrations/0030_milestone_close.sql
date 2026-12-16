ALTER TABLE risk_items ADD COLUMN closure_basis text;
--> statement-breakpoint
CREATE TABLE milestone_close_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  milestone_id uuid NOT NULL REFERENCES work_items(id),
  requester_id uuid NOT NULL REFERENCES users(id),
  state text NOT NULL CHECK (state IN ('pending','returned','closed','withdrawn')),
  snapshot jsonb NOT NULL,
  snapshot_hash text NOT NULL,
  snapshot_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX milestone_pending_unique ON milestone_close_requests(milestone_id) WHERE state = 'pending';
CREATE INDEX milestone_requests_history ON milestone_close_requests(milestone_id, created_at);
--> statement-breakpoint
CREATE TABLE milestone_close_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES milestone_close_requests(id),
  snapshot_hash text NOT NULL,
  snapshot_version integer NOT NULL,
  role text NOT NULL CHECK (role IN ('acceptance_owner','root_owner')),
  decision text NOT NULL CHECK (decision IN ('confirm','return','reject')),
  is_exception boolean NOT NULL DEFAULT false,
  reason text,
  condition_results jsonb,
  actor_id uuid NOT NULL REFERENCES users(id),
  acting_as text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX milestone_decisions_latest ON milestone_close_decisions(request_id, snapshot_version, role, created_at);
SELECT public.protect_append_only('public.milestone_close_decisions');
--> statement-breakpoint
CREATE TABLE milestone_closures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  milestone_id uuid NOT NULL REFERENCES work_items(id),
  request_id uuid NOT NULL UNIQUE REFERENCES milestone_close_requests(id),
  basis jsonb NOT NULL,
  leftover_risk_ids uuid[] NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reopened_at timestamptz,
  reopen_reason text,
  risk_item_id uuid REFERENCES risk_items(id)
);
CREATE UNIQUE INDEX milestone_closed_unique ON milestone_closures(milestone_id) WHERE reopened_at IS NULL;
CREATE INDEX milestone_active_leftovers_idx ON milestone_closures USING gin(leftover_risk_ids) WHERE reopened_at IS NULL;
