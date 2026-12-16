CREATE TABLE "resource_needs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"description" text
);
--> statement-breakpoint
CREATE TABLE "work_item_collaborators" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"work_item_id" uuid NOT NULL,
	"user_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"scope_id" uuid NOT NULL,
	"parent_id" uuid,
	"type" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"owner_id" uuid NOT NULL,
	"domain_id" uuid,
	"status" text DEFAULT 'todo' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"planned_start" date,
	"planned_due" date,
	"estimate_hours" double precision,
	"acceptance_owner_id" uuid,
	"is_external_commitment" boolean DEFAULT false NOT NULL,
	"closure_state" text,
	"needs_recheck" boolean DEFAULT false NOT NULL,
	"cancel_reason" text,
	"replaced_by_id" uuid,
	"done_at" timestamp with time zone,
	"source" text,
	"source_id" text,
	CONSTRAINT "work_items_type_check" CHECK ("work_items"."type" in ('work_package', 'task', 'milestone', 'deliverable')),
	CONSTRAINT "work_items_status_check" CHECK ("work_items"."status" in ('todo', 'in_progress', 'done', 'cancelled')),
	CONSTRAINT "work_items_acceptance_owner_check" CHECK (
    ("work_items"."type" = 'milestone' and "work_items"."acceptance_owner_id" is not null)
    or ("work_items"."type" <> 'milestone' and "work_items"."acceptance_owner_id" is null)),
	CONSTRAINT "work_items_closure_check" CHECK (
    ("work_items"."type" = 'milestone' and "work_items"."closure_state" is not null and "work_items"."closure_state" in ('open', 'pending', 'closed'))
    or ("work_items"."type" <> 'milestone' and "work_items"."closure_state" is null)),
	CONSTRAINT "work_items_date_range_check" CHECK ("work_items"."planned_start" <= "work_items"."planned_due"),
	CONSTRAINT "work_items_estimate_check" CHECK ("work_items"."estimate_hours" >= 0),
	CONSTRAINT "work_items_parent_check" CHECK ("work_items"."id" <> "work_items"."parent_id"),
	CONSTRAINT "work_items_replacement_check" CHECK ("work_items"."id" <> "work_items"."replaced_by_id"),
	CONSTRAINT "work_items_cancel_reason_check" CHECK ("work_items"."status" <> 'cancelled' or ("work_items"."cancel_reason" is not null and length(trim("work_items"."cancel_reason")) > 0))
);
--> statement-breakpoint
ALTER TABLE "resource_needs" ADD CONSTRAINT "resource_needs_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_collaborators" ADD CONSTRAINT "work_item_collaborators_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item_collaborators" ADD CONSTRAINT "work_item_collaborators_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_scope_id_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."scopes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_parent_id_work_items_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_acceptance_owner_id_users_id_fk" FOREIGN KEY ("acceptance_owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_replaced_by_id_work_items_id_fk" FOREIGN KEY ("replaced_by_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "resource_needs_item_idx" ON "resource_needs" USING btree ("work_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_collaborators_item_user_unique" ON "work_item_collaborators" USING btree ("work_item_id","user_id");--> statement-breakpoint
CREATE INDEX "work_item_collaborators_user_idx" ON "work_item_collaborators" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "work_items_scope_idx" ON "work_items" USING btree ("scope_id");--> statement-breakpoint
CREATE INDEX "work_items_parent_idx" ON "work_items" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "work_items_owner_idx" ON "work_items" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "work_items_acceptance_owner_idx" ON "work_items" USING btree ("acceptance_owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_items_source_source_id_unique" ON "work_items" USING btree ("source","source_id") WHERE "work_items"."source" is not null and "work_items"."source_id" is not null;--> statement-breakpoint
ALTER TABLE "project_item_refs" ADD CONSTRAINT "project_item_refs_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;