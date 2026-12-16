ALTER TABLE "dependencies" DROP CONSTRAINT "dependencies_kind_check";
--> statement-breakpoint
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_condition_check"
  CHECK (kind <> 'condition' OR (condition_text IS NOT NULL AND condition_text ~ '[^[:space:]]' AND confirmer_id IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_met_revision_id_revisions_id_fk"
  FOREIGN KEY ("met_revision_id") REFERENCES "revisions" ("id");
