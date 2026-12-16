CREATE TABLE quadrant_placements (
  user_id uuid NOT NULL REFERENCES users(id),
  work_item_id uuid NOT NULL REFERENCES work_items(id),
  quadrant text NOT NULL CONSTRAINT quadrant_placements_quadrant_check
    CHECK (quadrant IN ('important_urgent','important','urgent','neither')),
  due_at_placement date,
  placed_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, work_item_id)
);
--> statement-breakpoint
CREATE TABLE quadrant_suggestions (
  user_id uuid NOT NULL REFERENCES users(id),
  for_date date NOT NULL,
  run_id uuid PRIMARY KEY REFERENCES agent_runs(id),
  items jsonb NOT NULL,
  context_sources jsonb NOT NULL,
  response text CONSTRAINT quadrant_suggestions_response_check
    CHECK (response IN ('accepted','adjusted','rejected')),
  responded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quadrant_suggestions_user_date_idx
  ON quadrant_suggestions (user_id, for_date, created_at, run_id);
--> statement-breakpoint
GRANT SELECT ON quadrant_placements TO teamhub_agent;
GRANT SELECT, INSERT, UPDATE ON quadrant_suggestions TO teamhub_agent;
GRANT SELECT, INSERT, UPDATE ON quadrant_placements TO teamhub_app;
GRANT SELECT, UPDATE (response, responded_at) ON quadrant_suggestions TO teamhub_app;
