ALTER TABLE record_assists
  DROP CONSTRAINT record_assists_link_status_check,
  ADD CONSTRAINT record_assists_link_status_check
    CHECK (link_status IN ('pending', 'accepted', 'dismissed', 'superseded', 'auto'));
--> statement-breakpoint
DO $$
DECLARE
  summary_at time;
  link_at time := '08:15';
BEGIN
  SELECT value::time INTO STRICT summary_at FROM app_settings WHERE key = 'summary_time';
  IF summary_at <= link_at THEN
    link_at := time '00:00' + greatest(summary_at - time '00:15', interval '0');
  END IF;
  IF summary_at = time '00:00' THEN
    RAISE WARNING '日汇总与默认绑定均在 00:00，请在管理设置中将日汇总时间调晚。';
  END IF;
  INSERT INTO app_settings (key, value) VALUES
    ('ai_feature_record_auto_link', 'true'),
    ('record_auto_link_time', to_char(link_at, 'HH24:MI'));
END;
$$;
