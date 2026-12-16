CREATE TABLE delegations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_id uuid NOT NULL REFERENCES scopes(id),
  delegator_id uuid NOT NULL REFERENCES users(id),
  delegate_id uuid NOT NULL REFERENCES users(id),
  valid_from date NOT NULL,
  valid_to date NOT NULL,
  ended_at timestamptz,
  end_reason text,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT delegations_window_check CHECK (valid_from <= valid_to),
  CONSTRAINT delegations_distinct_users_check CHECK (delegator_id <> delegate_id)
);
CREATE INDEX delegations_scope_delegate_idx ON delegations(scope_id, delegate_id);
CREATE INDEX delegations_open_delegate_idx ON delegations(delegate_id) WHERE ended_at IS NULL;
