CREATE TABLE record_assists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  record_id uuid NOT NULL REFERENCES work_records(id),
  record_version integer NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id),
  run_id uuid NOT NULL REFERENCES agent_runs(id),
  suggestions jsonb NOT NULL,
  link_status text CHECK (link_status IN ('pending', 'accepted', 'dismissed', 'superseded')),
  new_task_status text CHECK (new_task_status IN ('pending', 'accepted', 'dismissed', 'superseded')),
  blocker_status text CHECK (blocker_status IN ('pending', 'accepted', 'dismissed', 'superseded')),
  dependency_status text CHECK (dependency_status IN ('pending', 'accepted', 'dismissed', 'superseded')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz
);
CREATE UNIQUE INDEX record_assists_record_version_idx ON record_assists(record_id, record_version);
--> statement-breakpoint
REVOKE ALL ON record_assists FROM teamhub_app;
GRANT SELECT, UPDATE (link_status, new_task_status, blocker_status, dependency_status, version, responded_at)
  ON record_assists TO teamhub_app;
GRANT SELECT, INSERT, UPDATE (suggestions, link_status, new_task_status, blocker_status, dependency_status)
  ON record_assists TO teamhub_agent;
--> statement-breakpoint
CREATE FUNCTION check_agent_record_assist() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- worker 先插入空行，再将实际生成的建议设为 pending。
  IF NEW.responded_at IS DISTINCT FROM OLD.responded_at OR EXISTS (
    SELECT 1 FROM (VALUES
      (OLD.link_status, NEW.link_status),
      (OLD.new_task_status, NEW.new_task_status),
      (OLD.blocker_status, NEW.blocker_status),
      (OLD.dependency_status, NEW.dependency_status)
    ) AS status(previous, next)
    WHERE previous IS DISTINCT FROM next
      AND (previous IS NOT NULL OR next IS DISTINCT FROM 'pending')
  ) THEN
    RAISE EXCEPTION '提醒员只能将空状态初始化为 pending' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER check_agent_record_assist
  BEFORE INSERT OR UPDATE ON record_assists
  FOR EACH ROW WHEN (current_user = 'teamhub_agent')
  EXECUTE FUNCTION check_agent_record_assist();
--> statement-breakpoint
INSERT INTO app_settings (key, value) VALUES ('ai_feature_record_assist', 'true');
