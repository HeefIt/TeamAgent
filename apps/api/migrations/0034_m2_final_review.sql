ALTER TABLE dependencies ADD CONSTRAINT dependencies_kind_check
  CHECK (kind IN ('completion', 'acceptance', 'condition'));
--> statement-breakpoint
CREATE INDEX risk_item_links_milestone_closure_idx ON risk_item_links(milestone_closure_id);
--> statement-breakpoint
CREATE INDEX risk_item_links_release_publication_idx ON risk_item_links(release_publication_id);
--> statement-breakpoint
CREATE INDEX risk_item_links_project_delivery_idx ON risk_item_links(project_delivery_id);
--> statement-breakpoint
REVOKE DELETE ON milestone_closures, milestone_close_requests, delivery_outstanding_items FROM teamhub_app;
