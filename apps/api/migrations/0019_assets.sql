CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid REFERENCES products(id),
  name text NOT NULL CHECK (length(trim(name)) > 0),
  category text NOT NULL,
  purpose text NOT NULL,
  scenarios text NOT NULL,
  owner_id uuid NOT NULL REFERENCES users(id),
  source_scope_id uuid REFERENCES scopes(id),
  source_work_item_id uuid REFERENCES work_items(id),
  evidence_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  location_text text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'pending_verification', 'reusable', 'restricted', 'deprecated')),
  verification_text text NOT NULL DEFAULT '',
  maturity text NOT NULL DEFAULT '',
  restrictions_text text,
  reuse_text text NOT NULL DEFAULT '',
  replaced_by_id uuid REFERENCES assets(id),
  last_reviewed_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT assets_restrictions_check CHECK (status <> 'restricted' OR length(trim(coalesce(restrictions_text, ''))) > 0),
  CONSTRAINT assets_replacement_check CHECK (replaced_by_id IS NULL OR (replaced_by_id <> id AND status = 'deprecated'))
);
CREATE INDEX assets_product_idx ON assets(product_id);
CREATE INDEX assets_replacement_idx ON assets(replaced_by_id);
--> statement-breakpoint
CREATE TABLE asset_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id uuid NOT NULL REFERENCES assets(id),
  reviewer_id uuid NOT NULL REFERENCES users(id),
  from_status text CHECK (from_status IS NULL OR from_status IN ('recorded', 'pending_verification', 'reusable', 'restricted', 'deprecated')),
  to_status text NOT NULL CHECK (to_status IN ('recorded', 'pending_verification', 'reusable', 'restricted', 'deprecated')),
  note text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX asset_reviews_asset_idx ON asset_reviews(asset_id);
--> statement-breakpoint
SELECT public.protect_append_only('public.asset_reviews');
