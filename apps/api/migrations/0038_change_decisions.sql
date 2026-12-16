CREATE TABLE change_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id uuid NOT NULL REFERENCES change_request_revisions(id),
  scope_id uuid NOT NULL REFERENCES scopes(id),
  kind text NOT NULL CHECK (kind IN ('approve','reject','no_impact','require_inclusion')),
  actor_id uuid NOT NULL REFERENCES users(id), acting_as text NOT NULL,
  is_self_approval boolean NOT NULL, marks_external boolean NOT NULL DEFAULT false,
  comment text, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (revision_id, scope_id),
  CHECK (kind NOT IN ('reject','require_inclusion') OR (comment IS NOT NULL AND btrim(comment) <> ''))
);
SELECT public.protect_append_only('public.change_decisions');
CREATE TABLE external_confirmations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), revision_id uuid NOT NULL REFERENCES change_request_revisions(id),
  form text NOT NULL CHECK (form IN ('email','screenshot','oral')), confirmer text NOT NULL CHECK (btrim(confirmer) <> ''),
  confirmed_on date NOT NULL, content text NOT NULL CHECK (btrim(content) <> ''),
  recorded_by uuid NOT NULL REFERENCES users(id), acting_as text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX external_confirmations_revision_idx ON external_confirmations(revision_id);
SELECT public.protect_append_only('public.external_confirmations');
-- 保留提交时的提示快照。新增依赖可追加同一范围的须确认记录。
ALTER TABLE change_downstream DROP CONSTRAINT change_downstream_revision_id_scope_id_key,
  ADD UNIQUE (revision_id, scope_id, requires_confirmation);
ALTER TABLE delivery_outstanding_items DROP CONSTRAINT delivery_outstanding_items_state_check,
  ADD CONSTRAINT delivery_outstanding_items_state_check CHECK (state IN ('open','fulfilled','removed')),
  ADD COLUMN removed_change_request_id uuid REFERENCES change_requests(id),
  ADD CONSTRAINT delivery_outstanding_items_removed_check CHECK ((state = 'removed') = (removed_change_request_id IS NOT NULL));
