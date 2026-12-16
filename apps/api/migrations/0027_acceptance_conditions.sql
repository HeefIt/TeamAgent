CREATE UNIQUE INDEX work_items_id_scope_unique ON work_items(id, scope_id);
CREATE TABLE acceptance_conditions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_id uuid NOT NULL REFERENCES scopes(id),
  work_item_id uuid,
  kind text NOT NULL,
  "order" integer NOT NULL,
  active boolean NOT NULL DEFAULT true,
  current_version_id uuid NOT NULL,
  deactivate_reason text,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conditions_target_check CHECK (
    (kind = 'release' AND work_item_id IS NULL) OR
    (kind IN ('milestone_required', 'deliverable') AND work_item_id IS NOT NULL)
  ),
  CONSTRAINT conditions_item_scope_fk FOREIGN KEY (work_item_id, scope_id)
    REFERENCES work_items(id, scope_id) ON UPDATE CASCADE
);
CREATE INDEX conditions_item_order_idx ON acceptance_conditions(work_item_id, "order");
CREATE INDEX conditions_release_order_idx ON acceptance_conditions(scope_id, "order") WHERE work_item_id IS NULL;
--> statement-breakpoint
CREATE TABLE acceptance_condition_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  condition_id uuid NOT NULL REFERENCES acceptance_conditions(id),
  version_no integer NOT NULL,
  text text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT condition_versions_number_unique UNIQUE (condition_id, version_no),
  CONSTRAINT condition_versions_condition_id_unique UNIQUE (condition_id, id)
);
-- 首版和条件在同一事务内创建；提交时指针必须指向本条件的版本。
ALTER TABLE acceptance_conditions ADD CONSTRAINT conditions_current_version_fk
  FOREIGN KEY (id, current_version_id) REFERENCES acceptance_condition_versions(condition_id, id)
  DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
SELECT public.protect_append_only('public.acceptance_condition_versions');
