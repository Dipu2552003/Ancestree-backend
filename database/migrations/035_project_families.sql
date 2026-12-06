-- Public "project" trees: a family that nobody has to be a node in, owned by its
-- creator and grown by approved contributors (think a git repository). E.g. a
-- user with their own personal tree can also create and own "Gandhi family".
--
--   kind = 'personal'  every existing family: a user's own tree (private or
--                       public) or a community cluster. Unchanged behaviour.
--   kind = 'project'   created via POST /api/projects. Always public, never in
--                       a community. Owner = created_by; maintainers =
--                       family_members.role 'admin'; contributors = 'member'.
ALTER TABLE families
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'personal'
  CHECK (kind IN ('personal', 'project'));

CREATE INDEX IF NOT EXISTS idx_families_public_kind
  ON families (kind) WHERE deleted_at IS NULL AND visibility = 'public';

-- Contribution is owner-approved: a signed-in user asks, a maintainer decides.
CREATE TABLE IF NOT EXISTS project_requests (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id   UUID        NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message     TEXT,
  status      TEXT        NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'approved', 'declined')),
  decided_by  UUID        REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at  TIMESTAMPTZ
);

-- At most one open request per user per project.
CREATE UNIQUE INDEX IF NOT EXISTS uq_project_requests_pending
  ON project_requests (family_id, user_id) WHERE status = 'pending';
