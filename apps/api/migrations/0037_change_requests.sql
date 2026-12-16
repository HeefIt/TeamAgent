CREATE TABLE change_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), applicant_id uuid NOT NULL REFERENCES users(id),
  title text NOT NULL, state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','effective','rejected','withdrawn','ended_baseline_changed')),
  current_revision_id uuid NOT NULL, effective_at timestamptz, ended_at timestamptz,
  version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE change_request_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), change_request_id uuid NOT NULL REFERENCES change_requests(id), revision_no integer NOT NULL,
  reason text NOT NULL, impact text NOT NULL, payload jsonb NOT NULL, payload_hash text NOT NULL,
  touches_external_commitment boolean NOT NULL, external_triggers text[] NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(change_request_id, revision_no), UNIQUE(change_request_id, id)
);
ALTER TABLE change_requests ADD CONSTRAINT change_requests_current_fk FOREIGN KEY (id, current_revision_id)
  REFERENCES change_request_revisions(change_request_id, id) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE change_targets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), revision_id uuid NOT NULL REFERENCES change_request_revisions(id),
  scope_id uuid NOT NULL REFERENCES scopes(id), base_version_id uuid REFERENCES baseline_versions(id), new_content jsonb,
  UNIQUE(revision_id, scope_id)
);
CREATE INDEX change_targets_scope_idx ON change_targets(scope_id,revision_id);
CREATE TABLE change_downstream (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), revision_id uuid NOT NULL REFERENCES change_request_revisions(id),
  scope_id uuid NOT NULL REFERENCES scopes(id), affected_items jsonb NOT NULL, requires_confirmation boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(revision_id, scope_id)
);
CREATE INDEX change_downstream_scope_idx ON change_downstream(scope_id,revision_id);
ALTER TABLE baseline_versions ADD FOREIGN KEY (change_request_id) REFERENCES change_requests(id);
SELECT public.protect_append_only('public.change_request_revisions');
SELECT public.protect_append_only('public.change_targets');
SELECT public.protect_append_only('public.change_downstream');
