ALTER TABLE agent_summaries ADD COLUMN plan_checks jsonb NOT NULL DEFAULT '[]'::jsonb;
