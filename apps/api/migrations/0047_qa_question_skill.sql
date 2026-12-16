-- 不从历史原文推断版本。普通题和历史题三列全空，已受理 Skill 三列全有。
ALTER TABLE qa_questions
  ADD COLUMN skill_id text,
  ADD COLUMN skill_version text,
  ADD COLUMN skill_query text,
  ADD CONSTRAINT qa_questions_skill_snapshot_check CHECK (
    num_nonnulls(skill_id, skill_version, skill_query) IN (0, 3)
  );
