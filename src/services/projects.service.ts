// Public "project" trees (families.kind = 'project') — see migration 035.
//
// A project is owned by its creator, edited by approved contributors, and never
// requires anyone to be a node in it. Writes into a project reuse the normal
// person/relationship routes: the client sends X-Act-Family = the project id and
// actAsFamily swaps the scope once isProjectEditor() passes. Private and
// community families are never 'project', so none of this touches them.
import crypto from 'crypto'
import { query } from '../utils/db'
import { withOperation, auditCreate, type Snapshot } from '../utils/audit'
import { badRequest, conflict, forbidden, notFound } from '../utils/errors'
import { uniquePrefix } from './auth.service'
import { recomputeHeads } from './familyHead.service'
import { logger } from '../utils/logger'

export type ProjectRole = 'owner' | 'maintainer' | 'contributor'

/** Pure: role from the family_members row + ownership. null = not an editor. */
export function projectRole(memberRole: string | null | undefined, isOwner: boolean): ProjectRole | null {
  if (isOwner) return 'owner'
  if (memberRole === 'admin') return 'maintainer'
  if (memberRole === 'member') return 'contributor'
  return null
}

async function roleIn(familyId: string, userId: string): Promise<{ kind: string; role: ProjectRole | null } | null> {
  const { rows: [row] } = await query<{ kind: string; created_by: string; member_role: string | null }>(
    `SELECT f.kind, f.created_by, fm.role AS member_role
     FROM   families f
     LEFT JOIN family_members fm ON fm.family_id = f.id AND fm.user_id = $2
     WHERE  f.id = $1 AND f.deleted_at IS NULL`,
    [familyId, userId],
  )
  if (!row) return null
  return { kind: row.kind, role: projectRole(row.member_role, row.created_by === userId) }
}

/** Is `familyId` a project, and may `userId` edit it (owner, maintainer, contributor)? */
export async function projectAccess(familyId: string, userId: string): Promise<{ isProject: boolean; canEdit: boolean }> {
  const r = await roleIn(familyId, userId)
  const isProject = !!r && r.kind === 'project'
  return { isProject, canEdit: isProject && r!.role !== null }
}

async function requireMaintainer(familyId: string, userId: string): Promise<void> {
  const r = await roleIn(familyId, userId)
  if (!r || r.kind !== 'project') throw notFound('Public tree not found')
  if (r.role !== 'owner' && r.role !== 'maintainer') throw forbidden('Only the owner or a maintainer can do that')
}

// "Gandhi family" → GANDHI; falls back to TREE for names with no letters.
function projectPrefix(name: string): string {
  const word = name.trim().split(/\s+/)[0] ?? ''
  const letters = word.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6)
  return letters.length >= 3 ? letters : 'TREE'
}

export interface CreateProjectInput {
  name: string
  description?: string | null
  root: { full_name: string; gender?: 'male' | 'female' | 'other' | 'unknown' | null; birth_year?: number | null; death_year?: number | null }
}

/** Create a public tree owned by `userId`, seeded with its first (root) person. */
export async function createProject(userId: string, input: CreateProjectInput) {
  const prefix = await uniquePrefix(projectPrefix(input.name))

  const { family, root } = await withOperation({ action: 'project.create', actorId: userId }, async op => {
    const { rows: [family] } = await op.tx.query<Snapshot & { id: string }>(
      `INSERT INTO families (name, name_prefix, description, created_by, visibility, kind)
       VALUES ($1, $2, $3, $4, 'public', 'project')
       RETURNING *`,
      [input.name.trim(), prefix, input.description?.trim() || null, userId],
    )
    op.familyId = family.id
    await auditCreate(op, 'family', family)

    const { rows: [membership] } = await op.tx.query<Snapshot>(
      `INSERT INTO family_members (family_id, user_id, role) VALUES ($1, $2, 'admin') RETURNING *`,
      [family.id, userId],
    )
    await auditCreate(op, 'family_member', membership)

    const r = input.root
    const { rows: [root] } = await op.tx.query<Snapshot & { id: string }>(
      `INSERT INTO persons
         (id, person_code, primary_family_id, full_name, gender, birth_year, death_year, is_alive,
          node_state, created_by, visibility)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'proxy', $9, 'public')
       RETURNING *`,
      [crypto.randomUUID(), `${prefix}-001`, family.id, r.full_name.trim(), r.gender ?? null,
       r.birth_year ?? null, r.death_year ?? null, r.death_year == null, userId],
    )
    await auditCreate(op, 'person', root)
    return { family, root }
  })

  await recomputeHeads(family.id)
  logger.info({ familyId: family.id, userId }, 'project created')
  return { id: family.id, name: family.name as string, rootPersonId: root.id }
}

/** Every tree the user can open as an editor: their own family + projects. */
export async function listMyTrees(userId: string) {
  const { rows } = await query<{
    id: string; name: string; kind: string; visibility: string; created_by: string
    member_role: string; community_id: string | null; head_person_id: string | null; people: string
  }>(
    `SELECT f.id, f.name, f.kind, f.visibility, f.created_by, fm.role AS member_role,
            f.community_id, f.head_person_id,
            (SELECT count(*) FROM persons p WHERE p.primary_family_id = f.id AND p.deleted_at IS NULL) AS people
     FROM   family_members fm
     JOIN   families f ON f.id = fm.family_id AND f.deleted_at IS NULL
     WHERE  fm.user_id = $1
     ORDER  BY (f.kind = 'personal') DESC, f.name`,
    [userId],
  )
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    kind: r.kind as 'personal' | 'project',
    visibility: r.visibility,
    inCommunity: r.community_id !== null,
    role: r.kind === 'project' ? projectRole(r.member_role, r.created_by === userId) : null,
    rootPersonId: r.head_person_id,
    people: Number(r.people),
  }))
}

/** Public card for a project (or any public, non-community family). */
export async function getPublicTree(familyId: string) {
  const { rows: [f] } = await query<{
    id: string; name: string; description: string | null; kind: string; head_person_id: string | null
    owner_name: string | null; people: string; created_at: string
  }>(
    `SELECT f.id, f.name, f.description, f.kind, f.head_person_id, f.created_at,
            u.display_name AS owner_name,
            (SELECT count(*) FROM persons p WHERE p.primary_family_id = f.id AND p.deleted_at IS NULL) AS people
     FROM   families f
     JOIN   users u ON u.id = f.created_by
     WHERE  f.id = $1 AND f.deleted_at IS NULL AND f.visibility = 'public' AND f.community_id IS NULL`,
    [familyId],
  )
  if (!f) throw notFound('Public tree not found')

  const { rows: contributors } = await query<{ user_id: string; display_name: string | null; role: string; created_by: string }>(
    `SELECT fm.user_id, u.display_name, fm.role, f.created_by
     FROM   family_members fm
     JOIN   users u ON u.id = fm.user_id
     JOIN   families f ON f.id = fm.family_id
     WHERE  fm.family_id = $1 AND fm.role IN ('admin', 'member')
     ORDER  BY (fm.user_id = f.created_by) DESC, fm.role, u.display_name`,
    [familyId],
  )

  return {
    id: f.id,
    name: f.name,
    description: f.description,
    kind: f.kind as 'personal' | 'project',
    rootPersonId: f.head_person_id,
    ownerName: f.owner_name,
    people: Number(f.people),
    createdAt: f.created_at,
    // Personal trees don't take contributors, so only projects list them.
    contributors: f.kind === 'project'
      ? contributors.map(c => ({ userId: c.user_id, name: c.display_name, role: projectRole(c.role, c.user_id === c.created_by) }))
      : [],
  }
}

/**
 * Landing-page family search: PUBLIC, non-community trees by name/description.
 * Project trees rank first (they're meant to be found); personal public trees
 * follow, labelled so the UI can say they don't take contributors.
 */
export async function searchPublicFamilies(q: string) {
  const term = q.trim()
  if (term.length < 2) return { results: [] }
  const { rows } = await query<{
    id: string; name: string; description: string | null; kind: string
    head_person_id: string | null; people: string; contributors: string
  }>(
    `SELECT f.id, f.name, f.description, f.kind, f.head_person_id,
            (SELECT count(*) FROM persons p WHERE p.primary_family_id = f.id AND p.deleted_at IS NULL) AS people,
            (SELECT count(*) FROM family_members m WHERE m.family_id = f.id AND m.role IN ('admin', 'member')) AS contributors
     FROM   families f
     WHERE  f.deleted_at IS NULL AND f.visibility = 'public' AND f.community_id IS NULL
       AND  (f.name ILIKE $1 OR f.description ILIKE $1)
     ORDER  BY (f.kind = 'project') DESC, (f.name ILIKE $2) DESC, people DESC, f.name
     LIMIT  20`,
    [`%${term}%`, `${term}%`],
  )
  return {
    results: rows
      .filter(r => Number(r.people) > 0)          // an empty tree has nothing to open
      .map(r => ({
        id: r.id,
        name: r.name,
        description: r.description,
        kind: r.kind as 'personal' | 'project',
        rootPersonId: r.head_person_id,
        people: Number(r.people),
        contributors: r.kind === 'project' ? Number(r.contributors) : 0,
      })),
  }
}

/** The viewer's relationship to a project, for the tree page's call to action. */
export async function myAccess(familyId: string, userId: string) {
  const r = await roleIn(familyId, userId)
  if (!r || r.kind !== 'project') return { role: null, pendingRequest: false }
  const { rows } = await query(
    `SELECT 1 FROM project_requests WHERE family_id = $1 AND user_id = $2 AND status = 'pending'`,
    [familyId, userId],
  )
  return { role: r.role, pendingRequest: rows.length > 0 }
}

export async function requestToContribute(familyId: string, userId: string, message?: string | null) {
  const r = await roleIn(familyId, userId)
  if (!r || r.kind !== 'project') throw notFound('Public tree not found')
  if (r.role) throw conflict('You already contribute to this tree')
  try {
    const { rows: [req] } = await query<{ id: string }>(
      `INSERT INTO project_requests (family_id, user_id, message) VALUES ($1, $2, $3) RETURNING id`,
      [familyId, userId, message?.trim() || null],
    )
    return { id: req.id, status: 'pending' as const }
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw conflict('Your request is already waiting for approval')
    throw err
  }
}

export async function listRequests(familyId: string, userId: string) {
  await requireMaintainer(familyId, userId)
  const { rows } = await query<{ id: string; user_id: string; display_name: string | null; message: string | null; created_at: string }>(
    `SELECT r.id, r.user_id, u.display_name, r.message, r.created_at
     FROM   project_requests r
     JOIN   users u ON u.id = r.user_id
     WHERE  r.family_id = $1 AND r.status = 'pending'
     ORDER  BY r.created_at`,
    [familyId],
  )
  return rows.map(r => ({ id: r.id, userId: r.user_id, name: r.display_name, message: r.message, createdAt: r.created_at }))
}

export async function decideRequest(familyId: string, requestId: string, userId: string, approve: boolean) {
  await requireMaintainer(familyId, userId)
  return withOperation({ action: approve ? 'project.approve' : 'project.decline', actorId: userId, familyId }, async op => {
    const { rows: [req] } = await op.tx.query<{ user_id: string }>(
      `UPDATE project_requests
       SET    status = $3, decided_by = $4, decided_at = NOW()
       WHERE  id = $1 AND family_id = $2 AND status = 'pending'
       RETURNING user_id`,
      [requestId, familyId, approve ? 'approved' : 'declined', userId],
    )
    if (!req) throw notFound('Request not found or already decided')
    if (approve) {
      const { rows: [m] } = await op.tx.query<Snapshot>(
        `INSERT INTO family_members (family_id, user_id, role) VALUES ($1, $2, 'member')
         ON CONFLICT (family_id, user_id) DO NOTHING RETURNING *`,
        [familyId, req.user_id],
      )
      if (m) await auditCreate(op, 'family_member', m)
    }
    return { status: approve ? 'approved' as const : 'declined' as const }
  })
}

export async function removeContributor(familyId: string, targetUserId: string, userId: string) {
  await requireMaintainer(familyId, userId)
  const { rows: [f] } = await query<{ created_by: string }>(`SELECT created_by FROM families WHERE id = $1`, [familyId])
  if (f?.created_by === targetUserId) throw badRequest("The owner can't be removed")
  const { rowCount } = await query(
    `DELETE FROM family_members WHERE family_id = $1 AND user_id = $2 AND role IN ('admin', 'member')`,
    [familyId, targetUserId],
  )
  if (!rowCount) throw notFound('That person is not a contributor')
  return { removed: true }
}

// Runnable check: npx ts-node src/services/projects.service.ts
if (require.main === module) {
  const assert = (c: boolean, m: string) => { if (!c) throw new Error('FAIL: ' + m) }
  assert(projectRole(null, true) === 'owner', 'owner without a member row')
  assert(projectRole('admin', true) === 'owner', 'owner wins over admin')
  assert(projectRole('admin', false) === 'maintainer', 'admin → maintainer')
  assert(projectRole('member', false) === 'contributor', 'member → contributor')
  assert(projectRole('viewer', false) === null, 'viewer cannot edit')
  assert(projectRole(undefined, false) === null, 'stranger cannot edit')
  assert(projectPrefix('Gandhi family') === 'GANDHI', 'prefix from first word')
  assert(projectPrefix('Ây 12') === 'TREE', 'fallback prefix')
  console.log('projects role checks passed')
}
