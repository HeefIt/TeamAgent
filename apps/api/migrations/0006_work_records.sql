CREATE TABLE "work_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" uuid NOT NULL,
	"work_date" date NOT NULL,
	"work_item_id" uuid,
	"scope_id" uuid,
	"done_text" text NOT NULL,
	"progress_text" text DEFAULT '' NOT NULL,
	"output_text" text DEFAULT '' NOT NULL,
	"problem_text" text DEFAULT '' NOT NULL,
	"help_text" text DEFAULT '' NOT NULL,
	"next_text" text DEFAULT '' NOT NULL,
	"unplanned" boolean DEFAULT false NOT NULL,
	"hours" double precision,
	"risk_item_id" uuid,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_by" uuid NOT NULL,
	"source" text,
	"source_id" text,
	CONSTRAINT "work_records_target_check" CHECK (num_nonnulls("work_records"."work_item_id", "work_records"."scope_id") <= 1),
	CONSTRAINT "work_records_done_check" CHECK (length(trim("work_records"."done_text")) > 0),
	CONSTRAINT "work_records_hours_check" CHECK ("work_records"."hours" >= 0 and "work_records"."hours" < 'Infinity'::float8)
);
--> statement-breakpoint
ALTER TABLE "comments" DROP CONSTRAINT "comments_exactly_one_target_check";--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN "work_record_id" uuid;--> statement-breakpoint
ALTER TABLE "work_records" ADD CONSTRAINT "work_records_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_records" ADD CONSTRAINT "work_records_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_records" ADD CONSTRAINT "work_records_scope_id_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."scopes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_records" ADD CONSTRAINT "work_records_risk_item_id_risk_items_id_fk" FOREIGN KEY ("risk_item_id") REFERENCES "public"."risk_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_records" ADD CONSTRAINT "work_records_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_records" ADD CONSTRAINT "work_records_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_records_owner_date_idx" ON "work_records" USING btree ("owner_id","work_date");--> statement-breakpoint
CREATE INDEX "work_records_item_idx" ON "work_records" USING btree ("work_item_id");--> statement-breakpoint
CREATE INDEX "work_records_scope_idx" ON "work_records" USING btree ("scope_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_records_risk_unique" ON "work_records" USING btree ("risk_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_records_source_unique" ON "work_records" USING btree ("source","source_id") WHERE "work_records"."source" is not null and "work_records"."source_id" is not null;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_work_record_id_work_records_id_fk" FOREIGN KEY ("work_record_id") REFERENCES "public"."work_records"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "comments_record_idx" ON "comments" USING btree ("work_record_id");--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_exactly_one_target_check" CHECK (num_nonnulls("comments"."risk_item_id", "comments"."work_record_id") = 1);