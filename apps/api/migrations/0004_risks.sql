CREATE TABLE "risk_item_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"risk_item_id" uuid NOT NULL,
	"scope_id" uuid NOT NULL,
	"work_item_id" uuid
);
--> statement-breakpoint
CREATE TABLE "risk_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"impact" text DEFAULT '' NOT NULL,
	"level" text DEFAULT 'L1' NOT NULL,
	"handler_id" uuid NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"deferred_until" date,
	"deferred_from" text,
	"response" text DEFAULT '' NOT NULL,
	"occurred" boolean DEFAULT false NOT NULL,
	"close_result" text,
	"blocks_closure" boolean,
	"judged_by" uuid,
	"judged_at" timestamp with time zone,
	"due_date" date,
	"due_reason" text,
	"source" text,
	"source_id" text,
	CONSTRAINT "risk_items_kind_check" CHECK ("risk_items"."kind" in ('risk', 'issue', 'blocker')),
	CONSTRAINT "risk_items_level_check" CHECK ("risk_items"."level" in ('L1', 'L2', 'L3')),
	CONSTRAINT "risk_items_status_check" CHECK ("risk_items"."status" in ('open', 'in_progress', 'deferred', 'closed')),
	CONSTRAINT "risk_items_deferral_check" CHECK (("risk_items"."status" = 'deferred' and "risk_items"."deferred_until" is not null and "risk_items"."deferred_from" is not null and "risk_items"."deferred_from" in ('open', 'in_progress')) or ("risk_items"."status" <> 'deferred' and "risk_items"."deferred_until" is null and "risk_items"."deferred_from" is null)),
	CONSTRAINT "risk_items_close_result_check" CHECK ("risk_items"."status" <> 'closed' or ("risk_items"."close_result" is not null and length(trim("risk_items"."close_result")) > 0)),
	CONSTRAINT "risk_items_judgment_check" CHECK (("risk_items"."blocks_closure" is null and "risk_items"."judged_by" is null and "risk_items"."judged_at" is null) or ("risk_items"."blocks_closure" is not null and "risk_items"."judged_by" is not null and "risk_items"."judged_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"author_id" uuid NOT NULL,
	"text" text NOT NULL,
	"deleted_at" timestamp with time zone,
	"risk_item_id" uuid,
	CONSTRAINT "comments_exactly_one_target_check" CHECK (num_nonnulls("comments"."risk_item_id") = 1)
);
--> statement-breakpoint
ALTER TABLE "risk_item_links" ADD CONSTRAINT "risk_item_links_risk_item_id_risk_items_id_fk" FOREIGN KEY ("risk_item_id") REFERENCES "public"."risk_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_item_links" ADD CONSTRAINT "risk_item_links_scope_id_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."scopes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_item_links" ADD CONSTRAINT "risk_item_links_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_items" ADD CONSTRAINT "risk_items_handler_id_users_id_fk" FOREIGN KEY ("handler_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "risk_items" ADD CONSTRAINT "risk_items_judged_by_users_id_fk" FOREIGN KEY ("judged_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_risk_item_id_risk_items_id_fk" FOREIGN KEY ("risk_item_id") REFERENCES "public"."risk_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "risk_item_links_risk_idx" ON "risk_item_links" USING btree ("risk_item_id");--> statement-breakpoint
CREATE INDEX "risk_item_links_item_idx" ON "risk_item_links" USING btree ("work_item_id");--> statement-breakpoint
CREATE INDEX "risk_item_links_scope_idx" ON "risk_item_links" USING btree ("scope_id");--> statement-breakpoint
CREATE UNIQUE INDEX "risk_item_links_item_unique" ON "risk_item_links" USING btree ("risk_item_id","work_item_id") WHERE "risk_item_links"."work_item_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "risk_item_links_scope_unique" ON "risk_item_links" USING btree ("risk_item_id","scope_id") WHERE "risk_item_links"."work_item_id" is null;--> statement-breakpoint
CREATE INDEX "risk_items_handler_idx" ON "risk_items" USING btree ("handler_id");--> statement-breakpoint
CREATE INDEX "risk_items_deferral_idx" ON "risk_items" USING btree ("status","deferred_until");--> statement-breakpoint
CREATE UNIQUE INDEX "risk_items_source_unique" ON "risk_items" USING btree ("source","source_id") WHERE "risk_items"."source" is not null and "risk_items"."source_id" is not null;--> statement-breakpoint
CREATE INDEX "comments_risk_idx" ON "comments" USING btree ("risk_item_id");