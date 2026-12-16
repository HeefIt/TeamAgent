ALTER TABLE risk_item_links
  ADD COLUMN milestone_closure_id uuid REFERENCES milestone_closures(id),
  ADD COLUMN release_publication_id uuid REFERENCES release_publications(id),
  ADD COLUMN project_delivery_id uuid REFERENCES project_deliveries(id),
  ADD CONSTRAINT risk_item_links_at_most_one_origin_check
    CHECK (num_nonnulls(milestone_closure_id, release_publication_id, project_delivery_id) <= 1);
