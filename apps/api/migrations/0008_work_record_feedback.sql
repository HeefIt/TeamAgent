CREATE TABLE "day_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"owner_id" uuid NOT NULL,
	"work_date" date NOT NULL,
	"owner_seen_at" timestamp with time zone,
	"source_id" text
);
--> statement-breakpoint
CREATE TABLE "reactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"day_thread_id" uuid NOT NULL,
	"emoji" text NOT NULL,
	"user_id" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "comments" DROP CONSTRAINT "comments_exactly_one_target_check";--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN "day_thread_id" uuid;--> statement-breakpoint
ALTER TABLE "day_threads" ADD CONSTRAINT "day_threads_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reactions" ADD CONSTRAINT "reactions_day_thread_id_day_threads_id_fk" FOREIGN KEY ("day_thread_id") REFERENCES "public"."day_threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reactions" ADD CONSTRAINT "reactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "day_threads_owner_date_unique" ON "day_threads" USING btree ("owner_id","work_date");--> statement-breakpoint
CREATE UNIQUE INDEX "reactions_thread_emoji_user_unique" ON "reactions" USING btree ("day_thread_id","emoji","user_id");--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_day_thread_id_day_threads_id_fk" FOREIGN KEY ("day_thread_id") REFERENCES "public"."day_threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "comments_day_idx" ON "comments" USING btree ("day_thread_id");--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_exactly_one_target_check" CHECK (num_nonnulls("comments"."risk_item_id", "comments"."work_record_id", "comments"."day_thread_id") = 1);