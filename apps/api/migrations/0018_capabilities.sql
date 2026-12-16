CREATE TABLE capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL CHECK (length(trim(name)) > 0),
  domain_id uuid REFERENCES domains(id),
  scope_text text NOT NULL,
  experience_text text NOT NULL,
  independent_scope_text text NOT NULL,
  limits_text text NOT NULL,
  status text NOT NULL CHECK (status IN ('independent', 'collaborative', 'practicing', 'insufficient', 'needs_recheck')),
  last_verified_at timestamptz NOT NULL,
  confirmed_by uuid NOT NULL REFERENCES users(id),
  confirmed_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX capabilities_user_name_unique ON capabilities(user_id, lower(regexp_replace(name, '\s', '', 'g')));
CREATE INDEX capabilities_recheck_idx ON capabilities(last_verified_at);
--> statement-breakpoint
CREATE TABLE capability_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capability_id uuid NOT NULL REFERENCES capabilities(id),
  source_kind text NOT NULL CHECK (source_kind IN ('work_record', 'work_item')),
  source_id uuid NOT NULL
);
CREATE UNIQUE INDEX capability_evidence_source_unique ON capability_evidence(capability_id, source_kind, source_id);
--> statement-breakpoint
CREATE TABLE capability_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capability_id uuid NOT NULL REFERENCES capabilities(id),
  requester_id uuid NOT NULL REFERENCES users(id),
  text text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'handled')),
  handled_by uuid REFERENCES users(id),
  result text,
  CONSTRAINT capability_corrections_handled_check CHECK (
    (status = 'pending' AND handled_by IS NULL AND result IS NULL)
    OR (status = 'handled' AND handled_by IS NOT NULL AND result IS NOT NULL AND length(trim(result)) > 0)
  )
);
CREATE INDEX capability_corrections_capability_idx ON capability_corrections(capability_id);
