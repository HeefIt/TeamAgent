ALTER TABLE scopes ADD COLUMN cancel_reason text;

CREATE TABLE project_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES scopes(id),
  kind text NOT NULL CHECK (kind IN ('partial', 'complete')),
  delivered_items jsonb NOT NULL,
  customer_conclusion text NOT NULL CHECK (btrim(customer_conclusion) <> ''),
  warnings jsonb NOT NULL,
  warning_item_ids uuid[] NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id),
  acting_as text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (jsonb_array_length(warnings) = cardinality(warning_item_ids))
);
CREATE INDEX project_deliveries_project_idx ON project_deliveries(project_id, created_at);
SELECT public.protect_append_only('public.project_deliveries');

CREATE TABLE delivery_outstanding_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES scopes(id),
  text text NOT NULL CHECK (btrim(text) <> ''),
  owner_id uuid NOT NULL REFERENCES users(id),
  plan text NOT NULL CHECK (btrim(plan) <> ''),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'fulfilled')),
  created_by_delivery_id uuid NOT NULL REFERENCES project_deliveries(id),
  fulfilled_by_delivery_id uuid REFERENCES project_deliveries(id),
  metadata jsonb NOT NULL DEFAULT '{}',
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((state = 'fulfilled') = (fulfilled_by_delivery_id IS NOT NULL))
);
CREATE INDEX delivery_outstanding_project_idx ON delivery_outstanding_items(project_id, state);
