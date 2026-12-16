ALTER TABLE "risk_item_links" ALTER COLUMN "scope_id" DROP NOT NULL;--> statement-breakpoint
-- 旧工作项关联中的 scope_id 是可过期的冗余值，归属改由工作项实时提供。
UPDATE "risk_item_links" SET "scope_id" = NULL WHERE "work_item_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "risk_item_links" ADD CONSTRAINT "risk_item_links_exactly_one_target_check" CHECK (num_nonnulls("risk_item_links"."scope_id", "risk_item_links"."work_item_id") = 1);
