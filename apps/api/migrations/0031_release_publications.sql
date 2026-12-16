CREATE TABLE release_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  release_id uuid NOT NULL REFERENCES scopes(id),
  condition_results jsonb NOT NULL,
  note text,
  actor_id uuid NOT NULL REFERENCES users(id),
  acting_as text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX release_publications_release_idx ON release_publications(release_id, created_at);
SELECT public.protect_append_only('public.release_publications');
