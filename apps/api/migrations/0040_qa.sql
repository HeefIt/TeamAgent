CREATE TABLE qa_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  title varchar(40) NOT NULL,
  channel text NOT NULL DEFAULT 'web' CHECK (channel IN ('web', 'feishu')),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_asked_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE qa_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES qa_conversations(id),
  user_id uuid NOT NULL REFERENCES users(id),
  text text NOT NULL,
  hint_scope_id uuid REFERENCES scopes(id),
  job_id uuid REFERENCES agent_jobs(id),
  asked_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE qa_answers (
  question_id uuid PRIMARY KEY REFERENCES qa_questions(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  kind text NOT NULL CHECK (kind IN ('answer', 'refusal', 'cannot_determine', 'context_limit', 'quota_exhausted', 'failed')),
  segments jsonb NOT NULL,
  unknowns jsonb NOT NULL,
  notices jsonb NOT NULL,
  source_ids jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE qa_shares (
  question_id uuid PRIMARY KEY REFERENCES qa_questions(id) ON DELETE CASCADE,
  note varchar(500),
  shared_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  reviewed_by uuid REFERENCES users(id)
);
--> statement-breakpoint
CREATE TABLE qa_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  step_no integer NOT NULL,
  tool text NOT NULL,
  arg_ids jsonb NOT NULL,
  result_ids jsonb NOT NULL,
  result_count integer NOT NULL,
  input_tokens integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT qa_steps_run_step_unique UNIQUE (run_id, step_no)
);
--> statement-breakpoint
REVOKE ALL ON qa_conversations, qa_questions, qa_answers, qa_shares, qa_steps FROM teamhub_app, teamhub_agent;
GRANT SELECT, INSERT, UPDATE, DELETE ON qa_conversations, qa_questions, qa_shares TO teamhub_app;
GRANT SELECT, DELETE ON qa_answers TO teamhub_app;
GRANT SELECT ON qa_steps TO teamhub_app;
GRANT SELECT ON qa_conversations, qa_questions, qa_shares TO teamhub_agent;
GRANT SELECT, INSERT ON qa_answers, qa_steps TO teamhub_agent;
--> statement-breakpoint
INSERT INTO app_settings (key, value) VALUES
  ('ai_feature_qa', 'false'),
  ('qa_daily_token_quota', '15000000'),
  ('ai_price_input_per_m', ''),
  ('ai_price_output_per_m', '');
