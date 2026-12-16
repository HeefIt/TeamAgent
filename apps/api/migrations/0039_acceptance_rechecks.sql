CREATE TABLE acceptance_recheck_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deliverable_id uuid NOT NULL REFERENCES work_items(id),
  revision_id uuid NOT NULL REFERENCES revisions(id),
  change_request_id uuid NOT NULL REFERENCES change_requests(id),
  baseline_version_id uuid NOT NULL REFERENCES baseline_versions(id),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','kept','rechecked')),
  reason text,
  acceptance_record_id uuid REFERENCES acceptance_records(id),
  decided_by uuid REFERENCES users(id),
  acting_as text,
  decided_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (deliverable_id, change_request_id),
  CHECK ((state <> 'pending') = (decided_by IS NOT NULL)
     AND (state <> 'pending') = (acting_as IS NOT NULL)
     AND (state <> 'pending') = (decided_at IS NOT NULL)
     AND (state = 'kept') = (reason IS NOT NULL)
     AND (reason IS NULL OR btrim(reason) <> '')
     AND (state = 'rechecked') = (acceptance_record_id IS NOT NULL))
);
