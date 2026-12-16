CREATE TABLE intake_assessments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL, requirements_text text NOT NULL, deadline date, customer_text text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  decision text CONSTRAINT intake_decision_check CHECK (decision IN ('accept','conditional','decline')),
  decision_note text, decided_by uuid REFERENCES users(id), decided_at timestamptz,
  version integer NOT NULL DEFAULT 1
);
--> statement-breakpoint
CREATE TABLE intake_drafts (
  assessment_id uuid NOT NULL REFERENCES intake_assessments(id), version integer NOT NULL,
  run_id uuid NOT NULL UNIQUE REFERENCES agent_runs(id),
  content jsonb NOT NULL, corrections jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assessment_id, version)
);
--> statement-breakpoint
GRANT SELECT ON intake_assessments TO teamhub_agent;
GRANT SELECT, INSERT, UPDATE ON intake_drafts TO teamhub_agent;
GRANT SELECT, INSERT, UPDATE ON intake_assessments, intake_drafts TO teamhub_app;
