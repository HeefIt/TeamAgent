CREATE TABLE "memo_mentions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"memo_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"source" text,
	"source_id" text,
	CONSTRAINT "memo_mentions_state_check" CHECK ("memo_mentions"."state" in ('pending', 'done', 'dismissed'))
);
--> statement-breakpoint
CREATE TABLE "memos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"week_start" date,
	"text" text NOT NULL,
	"color" text DEFAULT '#fff3cd' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"mention_all" boolean DEFAULT false NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"completed_by" uuid,
	"completed_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"source" text,
	"source_id" text,
	CONSTRAINT "memos_kind_check" CHECK (("memos"."kind" = 'weekly' and "memos"."week_start" is not null and extract(dow from "memos"."week_start") = 0) or ("memos"."kind" = 'long_term' and "memos"."week_start" is null)),
	CONSTRAINT "memos_text_check" CHECK (length(trim("memos"."text")) > 0),
	CONSTRAINT "memos_priority_check" CHECK ("memos"."priority" in ('low', 'normal', 'high')),
	CONSTRAINT "memos_color_check" CHECK ("memos"."color" ~ '^#[0-9a-fA-F]{6}$'),
	CONSTRAINT "memos_completed_check" CHECK (("memos"."completed" and "memos"."completed_by" is not null and "memos"."completed_at" is not null) or (not "memos"."completed" and "memos"."completed_by" is null and "memos"."completed_at" is null))
);
--> statement-breakpoint
ALTER TABLE "comments" DROP CONSTRAINT "comments_exactly_one_target_check";--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN "memo_id" uuid;--> statement-breakpoint
ALTER TABLE "memo_mentions" ADD CONSTRAINT "memo_mentions_memo_id_memos_id_fk" FOREIGN KEY ("memo_id") REFERENCES "public"."memos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memo_mentions" ADD CONSTRAINT "memo_mentions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memos" ADD CONSTRAINT "memos_completed_by_users_id_fk" FOREIGN KEY ("completed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memos" ADD CONSTRAINT "memos_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "memo_mentions_memo_user_unique" ON "memo_mentions" USING btree ("memo_id","user_id");--> statement-breakpoint
CREATE INDEX "memo_mentions_user_state_idx" ON "memo_mentions" USING btree ("user_id","state","memo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memo_mentions_source_unique" ON "memo_mentions" USING btree ("source","source_id") WHERE "memo_mentions"."source" is not null and "memo_mentions"."source_id" is not null;--> statement-breakpoint
CREATE INDEX "memos_week_idx" ON "memos" USING btree ("kind","week_start","id");--> statement-breakpoint
CREATE UNIQUE INDEX "memos_source_unique" ON "memos" USING btree ("source","source_id") WHERE "memos"."source" is not null and "memos"."source_id" is not null;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_memo_id_memos_id_fk" FOREIGN KEY ("memo_id") REFERENCES "public"."memos"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "comments_memo_idx" ON "comments" USING btree ("memo_id");--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_exactly_one_target_check" CHECK (num_nonnulls("comments"."risk_item_id", "comments"."work_record_id", "comments"."day_thread_id", "comments"."memo_id") = 1);