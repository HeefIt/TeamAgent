CREATE TABLE "event_occurrence_states" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text,
	"source_id" text,
	"event_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"date" date NOT NULL,
	"state" text NOT NULL,
	CONSTRAINT "event_occurrence_states_state_check" CHECK ("event_occurrence_states"."state" in ('done', 'dismissed'))
);
--> statement-breakpoint
CREATE TABLE "event_participants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text,
	"source_id" text,
	"event_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"active" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text,
	"source_id" text,
	"title" text NOT NULL,
	"start_date" date NOT NULL,
	"start_time" time NOT NULL,
	"end_time" time NOT NULL,
	"location" text DEFAULT '' NOT NULL,
	"meeting_url" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"recurrence" text DEFAULT 'none' NOT NULL,
	"recurrence_end" date,
	"cancelled" boolean DEFAULT false NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "events_title_check" CHECK (length(trim("events"."title")) > 0),
	CONSTRAINT "events_time_check" CHECK ("events"."end_time" > "events"."start_time"),
	CONSTRAINT "events_recurrence_check" CHECK (("events"."recurrence" = 'none' and "events"."recurrence_end" is null) or ("events"."recurrence" = 'weekly' and ("events"."recurrence_end" is null or "events"."recurrence_end" >= "events"."start_date")))
);
--> statement-breakpoint
ALTER TABLE "event_occurrence_states" ADD CONSTRAINT "event_occurrence_states_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_occurrence_states" ADD CONSTRAINT "event_occurrence_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_participants" ADD CONSTRAINT "event_participants_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_participants" ADD CONSTRAINT "event_participants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "event_occurrence_states_event_user_date_unique" ON "event_occurrence_states" USING btree ("event_id","user_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "event_occurrence_states_source_unique" ON "event_occurrence_states" USING btree ("source","source_id") WHERE "event_occurrence_states"."source" is not null and "event_occurrence_states"."source_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "event_participants_event_user_unique" ON "event_participants" USING btree ("event_id","user_id");--> statement-breakpoint
CREATE INDEX "event_participants_user_idx" ON "event_participants" USING btree ("user_id","active","event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "event_participants_source_unique" ON "event_participants" USING btree ("source","source_id") WHERE "event_participants"."source" is not null and "event_participants"."source_id" is not null;--> statement-breakpoint
CREATE INDEX "events_range_idx" ON "events" USING btree ("cancelled","start_date","id");--> statement-breakpoint
CREATE UNIQUE INDEX "events_source_unique" ON "events" USING btree ("source","source_id") WHERE "events"."source" is not null and "events"."source_id" is not null;