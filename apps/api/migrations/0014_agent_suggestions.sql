CREATE TABLE agent_suggestions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version integer NOT NULL DEFAULT 1,
  kind text NOT NULL CHECK (kind IN ('capability_candidate', 'asset_candidate', 'intake_adjustment')),
  subject_type text NOT NULL,
  subject_id uuid NOT NULL,
  content jsonb NOT NULL,
  evidence_ids jsonb NOT NULL,
  run_id uuid REFERENCES agent_runs(id),
  proposed_by uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'accepted_adjusted', 'rejected', 'deferred', 'stale')),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  reason text,
  adjusted_content jsonb,
  member_note text,
  member_note_kind text CHECK (member_note_kind IN ('confirm', 'correct')),
  defer_until date,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_suggestions_defer_check CHECK ((status = 'deferred') = (defer_until IS NOT NULL))
);
CREATE INDEX agent_suggestions_pending_idx ON agent_suggestions(status, defer_until, id);
--> statement-breakpoint
REVOKE ALL ON agent_suggestions FROM teamhub_agent;
GRANT SELECT, INSERT ON agent_suggestions TO teamhub_agent;
GRANT SELECT, INSERT, UPDATE, DELETE ON agent_suggestions TO teamhub_app;
--> statement-breakpoint
-- INSERT 权限也不能用来伪造人工决定或本人意见；所有新建议都从待处理开始。
CREATE FUNCTION public.check_new_suggestion()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'pending' OR NEW.version <> 1
     OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL
     OR NEW.reason IS NOT NULL OR NEW.adjusted_content IS NOT NULL
     OR NEW.member_note IS NOT NULL OR NEW.member_note_kind IS NOT NULL
     OR NEW.defer_until IS NOT NULL THEN
    RAISE EXCEPTION 'suggestions must start pending without human decisions or notes';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER check_new_suggestion BEFORE INSERT ON agent_suggestions
FOR EACH ROW EXECUTE FUNCTION public.check_new_suggestion();
