DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'teamhub_app') THEN
    CREATE ROLE teamhub_app LOGIN;
  END IF;
END;
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO teamhub_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO teamhub_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO teamhub_app;
--> statement-breakpoint
CREATE FUNCTION public.reject_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'append-only table % cannot be updated or deleted', TG_TABLE_NAME;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.protect_append_only(table_name text)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  target regclass := table_name::regclass;
BEGIN
  EXECUTE format(
    'CREATE OR REPLACE TRIGGER protect_append_only
     BEFORE UPDATE OR DELETE ON %s
     FOR EACH STATEMENT EXECUTE FUNCTION public.reject_append_only_mutation()',
    target
  );
  EXECUTE format('REVOKE UPDATE, DELETE ON TABLE %s FROM teamhub_app', target);
END;
$$;
--> statement-breakpoint
SELECT public.protect_append_only('public.audit_events');
--> statement-breakpoint
INSERT INTO work_calendar (weekday) VALUES (0), (1), (2), (3), (4);
--> statement-breakpoint
INSERT INTO app_settings (key, value) VALUES
  ('summary_time', '08:30'),
  ('reminder_interval_hours', '24'),
  ('work_hours_start', '09:00'),
  ('work_hours_end', '18:00');
