REVOKE ALL ON quadrant_suggestions FROM teamhub_app;
GRANT SELECT, UPDATE (response, responded_at) ON quadrant_suggestions TO teamhub_app;
REVOKE UPDATE ON quadrant_suggestions FROM teamhub_agent;
--> statement-breakpoint
CREATE FUNCTION check_new_quadrant_suggestion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.response IS NOT NULL OR NEW.responded_at IS NOT NULL THEN
    RAISE EXCEPTION '新建议不能包含人工回应';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER check_new_quadrant_suggestion
  BEFORE INSERT ON quadrant_suggestions
  FOR EACH ROW EXECUTE FUNCTION check_new_quadrant_suggestion();
--> statement-breakpoint
REVOKE SELECT ON users, sessions FROM teamhub_agent;
GRANT SELECT (id, status, display_name, group_id) ON users TO teamhub_agent;
