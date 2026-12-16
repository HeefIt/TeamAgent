CREATE TABLE baseline_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_id uuid NOT NULL REFERENCES scopes(id),
  version_no integer NOT NULL,
  parent_version_id uuid REFERENCES baseline_versions(id),
  content jsonb NOT NULL,
  content_hash text NOT NULL,
  kind text NOT NULL CONSTRAINT baseline_versions_kind_check CHECK (kind IN ('initial', 'change', 'text_correction')),
  change_request_id uuid,
  reason text,
  created_by uuid NOT NULL REFERENCES users(id),
  effective_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT baseline_versions_scope_number_unique UNIQUE(scope_id, version_no)
);
ALTER TABLE scopes ADD CONSTRAINT scopes_current_baseline_version_id_baseline_versions_id_fk
  FOREIGN KEY (current_baseline_version_id) REFERENCES baseline_versions(id);
SELECT public.protect_append_only('public.baseline_versions');
