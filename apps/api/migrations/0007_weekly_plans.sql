CREATE TABLE "weekly_plan_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" uuid NOT NULL,
	"week_start" date NOT NULL,
	"work_item_id" uuid,
	"detail" text NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"completed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"confirmed" boolean DEFAULT false NOT NULL,
	"review_comment" text DEFAULT '' NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"source" text,
	"source_id" text,
	CONSTRAINT "weekly_plan_detail_check" CHECK (length(trim("weekly_plan_items"."detail")) > 0),
	CONSTRAINT "weekly_plan_sunday_check" CHECK (extract(dow from "weekly_plan_items"."week_start") = 0),
	CONSTRAINT "weekly_plan_state_check" CHECK ("weekly_plan_items"."completed" = ("weekly_plan_items"."completed_at" is not null) and not ("weekly_plan_items"."completed" and "weekly_plan_items"."cancelled_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "weekly_plan_items" ADD CONSTRAINT "weekly_plan_items_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_plan_items" ADD CONSTRAINT "weekly_plan_items_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_plan_items" ADD CONSTRAINT "weekly_plan_items_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "weekly_plan_owner_week_idx" ON "weekly_plan_items" USING btree ("owner_id","week_start","id");--> statement-breakpoint
CREATE INDEX "weekly_plan_item_idx" ON "weekly_plan_items" USING btree ("work_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "weekly_plan_source_unique" ON "weekly_plan_items" USING btree ("source","source_id") WHERE "weekly_plan_items"."source" is not null and "weekly_plan_items"."source_id" is not null;