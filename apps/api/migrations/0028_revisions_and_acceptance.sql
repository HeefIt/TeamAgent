CREATE TABLE revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deliverable_id uuid NOT NULL REFERENCES work_items(id),
  label text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('git','nas','physical','other')),
  location text,
  git_commit text,
  git_tag text,
  fingerprint text,
  size_bytes bigint,
  verify_state text NOT NULL,
  source_revision_id uuid REFERENCES revisions(id),
  note text,
  submitted_by uuid NOT NULL REFERENCES users(id),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT revisions_verify_check CHECK (
    (kind = 'git' AND verify_state = 'fixed' AND git_commit IS NOT NULL AND git_commit ~ '^[0-9a-f]{7,40}$')
    OR (kind <> 'git' AND verify_state = 'unverified' AND git_commit IS NULL AND git_tag IS NULL)
  ),
  CONSTRAINT revisions_location_check CHECK (kind NOT IN ('nas','other') OR nullif(trim(location),'') IS NOT NULL)
);
CREATE UNIQUE INDEX revisions_label_unique ON revisions(deliverable_id, label);
CREATE INDEX revisions_latest_idx ON revisions(deliverable_id, submitted_at, id);
--> statement-breakpoint
CREATE TABLE revision_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id uuid NOT NULL UNIQUE REFERENCES revisions(id),
  started_by uuid NOT NULL REFERENCES users(id),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE acceptance_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_id uuid NOT NULL REFERENCES revisions(id),
  conclusion text NOT NULL CHECK (conclusion IN ('pass','fail','need_more')),
  condition_results jsonb NOT NULL,
  findings text,
  actor_id uuid NOT NULL REFERENCES users(id),
  acting_as text NOT NULL,
  corrects_record_id uuid REFERENCES acceptance_records(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX acceptance_records_latest_idx ON acceptance_records(revision_id, created_at, id);
--> statement-breakpoint
SELECT public.protect_append_only('public.revisions');
SELECT public.protect_append_only('public.revision_reviews');
SELECT public.protect_append_only('public.acceptance_records');
