CREATE TABLE "dependencies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"upstream_id" uuid NOT NULL,
	"downstream_id" uuid NOT NULL,
	"kind" text DEFAULT 'completion' NOT NULL,
	"condition_text" text,
	"confirmer_id" uuid,
	"state" text DEFAULT 'unmet' NOT NULL,
	"met_revision_id" uuid,
	"met_basis" text,
	"review_pending" boolean DEFAULT false NOT NULL,
	"cancel_reason" text,
	CONSTRAINT "dependencies_kind_check" CHECK ("dependencies"."kind" = 'completion'),
	CONSTRAINT "dependencies_state_check" CHECK ("dependencies"."state" in ('unmet', 'met', 'cancelled')),
	CONSTRAINT "dependencies_self_check" CHECK ("dependencies"."upstream_id" <> "dependencies"."downstream_id"),
	CONSTRAINT "dependencies_cancel_reason_check" CHECK ("dependencies"."state" <> 'cancelled' or ("dependencies"."cancel_reason" is not null and length(trim("dependencies"."cancel_reason")) > 0))
);
--> statement-breakpoint
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_upstream_id_work_items_id_fk" FOREIGN KEY ("upstream_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_downstream_id_work_items_id_fk" FOREIGN KEY ("downstream_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "dependencies" ADD CONSTRAINT "dependencies_confirmer_id_users_id_fk" FOREIGN KEY ("confirmer_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "dependencies_upstream_idx" ON "dependencies" USING btree ("upstream_id");
--> statement-breakpoint
CREATE INDEX "dependencies_downstream_idx" ON "dependencies" USING btree ("downstream_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "dependencies_active_pair_unique" ON "dependencies" USING btree ("upstream_id","downstream_id") WHERE "dependencies"."state" <> 'cancelled';
