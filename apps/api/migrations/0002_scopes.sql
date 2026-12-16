CREATE TABLE "products" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_item_refs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_release_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"project_id" uuid NOT NULL,
	"release_id" uuid NOT NULL,
	CONSTRAINT "project_release_links_distinct_check" CHECK ("project_release_links"."project_id" <> "project_release_links"."release_id")
);
--> statement-breakpoint
CREATE TABLE "scope_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"scope_id" uuid NOT NULL,
	"user_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scopes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"goal" text DEFAULT '' NOT NULL,
	"scope_text" text DEFAULT '' NOT NULL,
	"root_owner_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"planned_start" date,
	"planned_end" date,
	"is_external" boolean DEFAULT false NOT NULL,
	"customer_text" text,
	"acceptance_requirements" text DEFAULT '' NOT NULL,
	"current_baseline_version_id" uuid,
	"product_id" uuid,
	"external_ai_allowed" boolean DEFAULT true NOT NULL,
	CONSTRAINT "scopes_kind_check" CHECK ("scopes"."kind" in ('project', 'release')),
	CONSTRAINT "scopes_status_check" CHECK (
      ("scopes"."kind" = 'project' and "scopes"."status" in ('draft', 'active', 'delivered', 'closed', 'cancelled'))
      or ("scopes"."kind" = 'release' and "scopes"."status" in ('draft', 'active', 'published', 'closed', 'cancelled'))
    ),
	CONSTRAINT "scopes_product_check" CHECK (
      ("scopes"."kind" = 'project' and "scopes"."product_id" is null)
      or ("scopes"."kind" = 'release' and "scopes"."product_id" is not null)
    ),
	CONSTRAINT "scopes_date_range_check" CHECK ("scopes"."planned_start" <= "scopes"."planned_end")
);
--> statement-breakpoint
ALTER TABLE "project_item_refs" ADD CONSTRAINT "project_item_refs_project_id_scopes_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."scopes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_release_links" ADD CONSTRAINT "project_release_links_project_id_scopes_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."scopes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_release_links" ADD CONSTRAINT "project_release_links_release_id_scopes_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."scopes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scope_members" ADD CONSTRAINT "scope_members_scope_id_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."scopes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scope_members" ADD CONSTRAINT "scope_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scopes" ADD CONSTRAINT "scopes_root_owner_id_users_id_fk" FOREIGN KEY ("root_owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scopes" ADD CONSTRAINT "scopes_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_item_refs_project_work_item_unique" ON "project_item_refs" USING btree ("project_id","work_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_release_links_project_release_unique" ON "project_release_links" USING btree ("project_id","release_id");--> statement-breakpoint
CREATE UNIQUE INDEX "scope_members_scope_user_unique" ON "scope_members" USING btree ("scope_id","user_id");--> statement-breakpoint
CREATE INDEX "scope_members_user_idx" ON "scope_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "scopes_root_owner_idx" ON "scopes" USING btree ("root_owner_id");