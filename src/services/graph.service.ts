import { query } from '../utils/db'
import { logger } from '../utils/logger'
import { notFound } from '../utils/errors'
import { LEVEL } from '../utils/accessLevels'

// A syntactically valid UUID that matches no real user/family. Passed as the
// "viewer" identity for the public, unauthenticated tree view so every node is
// resolved as read-only (no membership, nothing claimed by the viewer) without
// breaking the uuid-typed family_members lookup inside fetchFamilyGraph().
const NIL_UUID = '00000000-0000-0000-0000-000000000000'

// Node-data fields stripped from every node before the graph is served to an
// unauthenticated visitor — contact details and precise dates/address are never
// exposed publicly. Names, photos, places, and relationships stay visible.
const PUBLIC_REDACTED_FIELDS = [
  'phone', 'whatsapp', 'email',
  'currentAddress', 'currentPincode',
  'birthDate', 'deathDate',
] as const

// An invite that is never claimed shouldn't pin a node in the 'invited' state
// forever. After this many days the node reverts to 'proxy' (its token cleared)
// so it can be re-invited cleanly. Expiry is applied lazily whenever the family
// graph is fetched — see expireStaleInvites().
const INVITE_EXPIRY_DAYS = 7

/**
 * Revert any of this family's invites that have gone stale: 'invited' nodes
 * whose invite is older than INVITE_EXPIRY_DAYS and were never claimed go back
 * to 'proxy' with their token cleared. This is a system maintenance transition
 * (not a user action), so it is intentionally NOT audited.
 */
async function expireStaleInvites(familyId: string): Promise<void> {
  const { rowCount } = await query(
    `UPDATE persons
     SET    node_state = 'proxy', invite_token = NULL, updated_at = NOW()
     WHERE  primary_family_id = $1
       AND  node_state        = 'invited'
       AND  invite_sent_at IS NOT NULL
       AND  invite_sent_at  < NOW() - make_interval(days => $2)`,
    [familyId, INVITE_EXPIRY_DAYS],
  )
  if (rowCount && rowCount > 0) {
    logger.info({ familyId, expired: rowCount }, 'reverted stale invites to proxy')
  }
}


interface DBPerson {
  id: string; full_name: string; first_name: string | null; middle_name: string | null; last_name: string | null
  nickname: string | null; gender: string | null
  gotra: string | null; religion: string | null
  birth_date: string | null; birth_year: number | null; birth_place: string | null
  death_date: string | null; death_year: number | null; death_place: string | null; is_alive: boolean
  phone: string | null; whatsapp: string | null; email: string | null
  current_address: string | null; current_city: string | null; current_district: string | null
  current_state: string | null; current_country: string | null; current_pincode: string | null
  native_village: string | null; native_tehsil: string | null; native_district: string | null
  native_state: string | null; native_country: string | null
  occupation: string | null; occupation_detail: string | null; education: string | null; bio: string | null
  photo_url: string | null; photo_thumbnail_url: string | null; node_state: string; claimed_by: string | null
  created_by: string; visibility: string; person_code: string; primary_family_id: string
  family_head_id: string | null
  same_as_id: string | null
}

interface DBRelationship {
  id: string; from_person_id: string; to_person_id: string
  rel_type: string; sub_type: string | null; is_active: boolean
  child_order: number | null
}


function deriveLabel(
  relation: 'parent' | 'child' | 'spouse' | 'sibling',
  fromLabel: string,
  gender: string | null
): string {
  const isFemale = gender === 'female'

  if (fromLabel === 'You') {
    if (relation === 'parent')  return isFemale ? 'Mother' : 'Father'
    if (relation === 'child')   return isFemale ? 'Daughter' : 'Son'
    if (relation === 'spouse')  return isFemale ? 'Wife' : 'Husband'
    if (relation === 'sibling') return isFemale ? 'Sister' : 'Brother'
  }
  if (fromLabel === 'Father' || fromLabel === 'Mother') {
    if (relation === 'parent')  return isFemale ? 'Grandmother' : 'Grandfather'
    if (relation === 'spouse')  return fromLabel === 'Father' ? 'Mother' : 'Father'
    if (relation === 'sibling') return isFemale ? 'Aunt' : 'Uncle'
    if (relation === 'child')   return isFemale ? 'Sister' : 'Brother'
  }
  if (fromLabel === 'Grandfather' || fromLabel === 'Grandmother') {
    if (relation === 'parent')  return isFemale ? 'Great-Grandmother' : 'Great-Grandfather'
    if (relation === 'spouse')  return fromLabel === 'Grandfather' ? 'Grandmother' : 'Grandfather'
    if (relation === 'child')   return isFemale ? 'Aunt' : 'Uncle'
  }
  if (fromLabel === 'Son' || fromLabel === 'Daughter') {
    if (relation === 'child')   return isFemale ? 'Granddaughter' : 'Grandson'
    if (relation === 'spouse')  return fromLabel === 'Son' ? 'Daughter-in-Law' : 'Son-in-Law'
  }
  return 'Relative'
}

function computeRelToSelf(
  selfId: string,
  persons: DBPerson[],
  rels: DBRelationship[]
): Map<string, string> {
  const labels = new Map<string, string>()
  const visited = new Set<string>()
  const personMap = new Map(persons.map(p => [p.id, p]))

  type QItem = { personId: string; label: string }
  const queue: QItem[] = [{ personId: selfId, label: 'You' }]
  visited.add(selfId)
  labels.set(selfId, 'You')

  while (queue.length > 0) {
    const { personId, label } = queue.shift()!

    const process = (id: string, relation: 'parent' | 'child' | 'spouse' | 'sibling') => {
      if (visited.has(id)) return
      visited.add(id)
      const p = personMap.get(id)
      const newLabel = deriveLabel(relation, label, p?.gender ?? null)
      labels.set(id, newLabel)
      queue.push({ personId: id, label: newLabel })
    }

    rels.filter(r => r.rel_type === 'PARENT_OF' && r.to_person_id === personId)
      .forEach(r => process(r.from_person_id, 'parent'))

    rels.filter(r => r.rel_type === 'PARENT_OF' && r.from_person_id === personId)
      .forEach(r => process(r.to_person_id, 'child'))

    rels.filter(r => r.rel_type === 'SPOUSE_OF' &&
      (r.from_person_id === personId || r.to_person_id === personId))
      .forEach(r => process(
        r.from_person_id === personId ? r.to_person_id : r.from_person_id, 'spouse'
      ))

    rels.filter(r => r.rel_type === 'SIBLING_OF' &&
      (r.from_person_id === personId || r.to_person_id === personId))
      .forEach(r => process(
        r.from_person_id === personId ? r.to_person_id : r.from_person_id, 'sibling'
      ))
  }

  return labels
}

/**
 * Compute generation offset from perspective for every reachable person, via
 * unbounded BFS over PARENT_OF / SPOUSE_OF / SIBLING_OF edges.
 *
 *   parent of N   → gen N-1
 *   child of N    → gen N+1
 *   spouse of N   → gen N
 *   sibling of N  → gen N
 *
 * Edges that hit unknown persons are skipped.  Disconnected components are
 * absent from the result (filtered out before reaching the client).
 */
function computeGenerations(
  perspectiveId: string,
  rels: DBRelationship[],
): Map<string, number> {
  const childrenOf = new Map<string, string[]>()
  const parentsOf  = new Map<string, string[]>()
  const spousesOf  = new Map<string, string[]>()
  const siblingsOf = new Map<string, string[]>()

  const push = (m: Map<string, string[]>, k: string, v: string) => {
    const a = m.get(k); if (a) a.push(v); else m.set(k, [v])
  }

  for (const r of rels) {
    if (r.rel_type === 'PARENT_OF') {
      push(childrenOf, r.from_person_id, r.to_person_id)
      push(parentsOf,  r.to_person_id,   r.from_person_id)
    } else if (r.rel_type === 'SPOUSE_OF') {
      push(spousesOf, r.from_person_id, r.to_person_id)
      push(spousesOf, r.to_person_id,   r.from_person_id)
    } else if (r.rel_type === 'SIBLING_OF') {
      push(siblingsOf, r.from_person_id, r.to_person_id)
      push(siblingsOf, r.to_person_id,   r.from_person_id)
    }
  }

  const gen = new Map<string, number>([[perspectiveId, 0]])
  const queue: string[] = [perspectiveId]

  while (queue.length > 0) {
    const id = queue.shift()!
    const g  = gen.get(id)!

    const visit = (next: string, nextGen: number) => {
      if (gen.has(next)) return
      gen.set(next, nextGen)
      queue.push(next)
    }

    for (const p of parentsOf.get(id)  ?? []) visit(p, g - 1)
    for (const c of childrenOf.get(id) ?? []) visit(c, g + 1)
    for (const s of spousesOf.get(id)  ?? []) visit(s, g)
    for (const s of siblingsOf.get(id) ?? []) visit(s, g)
  }

  return gen
}

export async function fetchFamilyGraph(
  familyId: string,
  userId: string,
  userFamilyId: string,
  perspectivePersonId?: string,
  ancestorDepth: number = 10,
  descendantDepth: number = 10,
) {
  // Lazily revert any of this family's expired invites before reading the graph,
  // so the returned node_state / canInvite reflect the reverted 'proxy' status.
  await expireStaleInvites(familyId)

  const [{ rows: persons }, { rows: rels }, { rows: [membership] }, { rows: [communityMember] }, { rows: [familyRow] }] = await Promise.all([
    query<DBPerson>(
      // Fetch this family's own persons PLUS any cross-family persons that are
      // directly referenced by this family's relationship rows.  This makes
      // merged canonical nodes (whose primary_family_id belongs to another
      // family) visible in the graph after a merge.
      `SELECT DISTINCT
              p.id, p.person_code, p.primary_family_id, p.family_head_id, p.node_state, p.claimed_by, p.created_by, p.visibility,
              p.full_name, p.first_name, p.middle_name, p.last_name, p.nickname,
              p.gender, p.gotra, p.religion,
              p.birth_date, p.birth_year, p.birth_place,
              p.is_alive, p.death_date, p.death_year, p.death_place,
              p.phone, p.whatsapp, p.email,
              p.current_address, p.current_city, p.current_district, p.current_state, p.current_country, p.current_pincode,
              p.native_village, p.native_tehsil, p.native_district, p.native_state, p.native_country,
              p.occupation, p.occupation_detail, p.education, p.bio,
              p.photo_url, p.photo_thumbnail_url, p.same_as_id
       FROM persons p
       WHERE p.deleted_at IS NULL
         AND (
           p.primary_family_id = $1
           OR p.id IN (
             SELECT from_person_id FROM relationships
             WHERE primary_family_id = $1 AND deleted_at IS NULL
             UNION
             SELECT to_person_id FROM relationships
             WHERE primary_family_id = $1 AND deleted_at IS NULL
           )
         )`,
      [familyId]
    ),
    query<DBRelationship>(
      `SELECT id, from_person_id, to_person_id, rel_type, sub_type, is_active, child_order
       FROM relationships
       WHERE primary_family_id = $1 AND deleted_at IS NULL`,
      [familyId]
    ),
    query<{ role: string }>(
      `SELECT role FROM family_members WHERE family_id = $1 AND user_id = $2`,
      [familyId, userId]
    ),
    // The viewer's role in THIS family's community (if any). Owner/admin gets
    // edit + add-relation rights on this cluster's nodes even when it isn't their
    // own family — the cross-cluster admin power. Writes are re-verified server-
    // side by the actAsFamily middleware, so this only drives what the UI offers.
    query<{ level: number }>(
      `SELECT cm.level
       FROM   families f
       JOIN   community_members cm ON cm.community_id = f.community_id AND cm.user_id = $2
       WHERE  f.id = $1`,
      [familyId, userId]
    ),
    query<{ kind: string; head_person_id: string | null }>(
      `SELECT kind, head_person_id FROM families WHERE id = $1`,
      [familyId]
    ),
  ])
  const familyKind = familyRow?.kind ?? 'personal'

  const isAdmin = membership?.role === 'admin'
  // ponytail: single bool for the graph's community; a stray merged node from
  // another community could show Edit, but the write is still 403'd server-side.
  const isCommunityAdmin = (communityMember?.level ?? -1) >= LEVEL.ADMIN
  // Public project tree: owner/maintainers/contributors edit its own nodes
  // (writes are authorised by actAsFamily via X-Act-Family = this family).
  const isProjectEditor = familyKind === 'project'
    && (membership?.role === 'admin' || membership?.role === 'member')
  // May the viewer write to a node whose primary family is `fid`?
  const writable = (fid: string) =>
    fid === userFamilyId || isCommunityAdmin || (isProjectEditor && fid === familyId)

  let selfId: string | undefined
  if (perspectivePersonId && persons.some(p => p.id === perspectivePersonId)) {
    selfId = perspectivePersonId
  } else {
    // A project tree has no "you" — open it at its root (head) person.
    const projectRoot = familyKind === 'project' && persons.some(p => p.id === familyRow?.head_person_id)
      ? familyRow?.head_person_id ?? undefined
      : undefined
    selfId = persons.find(p => p.claimed_by === userId)?.id ?? projectRoot ?? persons[0]?.id
  }

  if (!selfId) {
    logger.warn({ familyId, userId }, 'fetchFamilyGraph: no persons found')
    return { nodes: [], edges: [], meta: { totalNodes: 0 } }
  }

  // ── Depth-bounded reachability from perspective ─────────────────────────
  // Compute generation offset for every person reachable from the perspective
  // (unbounded), then keep only those within [-ancestorDepth, +descendantDepth].
  // Anything outside is held back for the "Load more" expand action; anything
  // unreachable is dropped entirely (orphans never reach the client).
  const generations    = computeGenerations(selfId, rels)
  const ancestorClamp  = Math.max(0, ancestorDepth)
  const descendantClamp = Math.max(0, descendantDepth)

  let hasMoreAncestors   = false
  let hasMoreDescendants = false
  const inRange = new Set<string>()
  for (const [id, g] of generations) {
    if (g < -ancestorClamp) { hasMoreAncestors   = true; continue }
    if (g >  descendantClamp) { hasMoreDescendants = true; continue }
    inRange.add(id)
  }

  const visiblePersons = persons.filter(p => inRange.has(p.id))
  const visibleRels    = rels.filter(r => inRange.has(r.from_person_id) && inRange.has(r.to_person_id))

  const relToSelf = computeRelToSelf(selfId, visiblePersons, visibleRels)

  const nodes = visiblePersons.map(p => ({
    id: p.id,
    type: 'personNode',
    position: { x: 0, y: 0 },  // frontend computes actual positions
    data: {
      personId:           p.id,
      personCode:         p.person_code,
      familyHeadId:       p.family_head_id,
      fullName:           p.full_name,
      birthYear:          p.birth_year,
      deathYear:          p.death_year,
      isAlive:            p.is_alive,
      photoUrl:           p.photo_url,
      nodeState:          p.node_state,
      isSelf:             p.id === selfId,
      isViewerNode:       p.claimed_by === userId,
      isDeceased:         !p.is_alive,
      relationshipToSelf: relToSelf.get(p.id) ?? '',
      // Any family member can open the panel and add connections to any node.
      // Only the node's creator or claimer can edit the profile fields.
      // Cross-family canonical nodes (primary_family_id differs) are fully read-only.
      // Community owner/admins get the same edit + add-relation rights on this
      // community's nodes as a member of the node's own family would. A node
      // another real user has CLAIMED stays private to them (canEditProfile
      // false) — only unclaimed/proxy nodes are admin-editable.
      canEdit:            writable(p.primary_family_id),
      canEditProfile:     writable(p.primary_family_id) && (p.node_state === 'claimed' ? p.claimed_by === userId : true),
      // Claimed nodes belong to a real user — no one can hard-delete them,
      // only disconnect (remove relationships). Proxy/invited nodes can be
      // deleted freely by any family member, except the viewer's own node.
      canDelete:          (p.primary_family_id === userFamilyId || (isProjectEditor && p.primary_family_id === familyId)) && p.node_state !== 'claimed',
      // Community owner/admins can invite proxy nodes in ANY cluster of their
      // community (actAsFamily authorises the backend write cross-cluster), same
      // as canEdit above — so the invite card shows on other clusters' nodes too.
      canInvite:          writable(p.primary_family_id) && (p.node_state === 'proxy' || p.node_state === 'invited') && p.is_alive,
      firstName:          p.first_name,
      middleName:         p.middle_name,
      lastName:           p.last_name,
      nickname:           p.nickname,
      gender:             p.gender,
      gotra:              p.gotra,
      religion:           p.religion,
      birthDate:          p.birth_date,
      birthPlace:         p.birth_place,
      deathDate:          p.death_date,
      deathPlace:         p.death_place,
      phone:              p.phone,
      whatsapp:           p.whatsapp,
      email:              p.email,
      currentAddress:     p.current_address,
      currentCity:        p.current_city,
      currentDistrict:    p.current_district,
      currentState:       p.current_state,
      currentCountry:     p.current_country,
      currentPincode:     p.current_pincode,
      nativeVillage:      p.native_village,
      nativeTehsil:       p.native_tehsil,
      nativeDistrict:     p.native_district,
      nativeState:        p.native_state,
      nativeCountry:      p.native_country,
      occupation:         p.occupation,
      occupationDetail:   p.occupation_detail,
      education:          p.education,
      bio:                p.bio,
      photoThumbnailUrl:  p.photo_thumbnail_url,
      // Time-loop split: this record is the same person as sameAsId (3D fuses them).
      sameAsId:           p.same_as_id,
    },
  }))

  const edges = visibleRels.map(r => ({
    id: r.id,
    source: r.from_person_id,
    target: r.to_person_id,
    type: 'familyEdge',
    data: {
      relType:    r.rel_type,
      subType:    r.sub_type,
      isActive:   r.is_active,
      childOrder: r.child_order,
    },
  }))

  // ── Family head (lineage) for the current perspective ───────────────────────
  // Resolved from the persisted persons.family_head_id, so the badge no longer
  // recomputes on every visit. The head is looked up in the full family person
  // set (not the depth-clamped view), so it's available even when the head sits
  // beyond the visible generations. Falls back to null → frontend uses
  // computeFamilyName() until the backfill/recompute has populated the column.
  const selfPerson = persons.find(p => p.id === selfId)
  const headPerson = selfPerson?.family_head_id
    ? persons.find(p => p.id === selfPerson.family_head_id)
    : undefined
  const headFirst = (headPerson?.first_name ?? headPerson?.full_name ?? '').trim().split(/\s+/)[0] ?? ''
  const familyHeadName = headFirst ? `${headFirst} Family` : null
  const lineageCount = new Set(
    persons
      .filter(p => p.primary_family_id === familyId && p.family_head_id)
      .map(p => p.family_head_id),
  ).size

  logger.debug({ familyId, userId, nodes: nodes.length, edges: edges.length, ancestorDepth: ancestorClamp, descendantDepth: descendantClamp, hasMoreAncestors, hasMoreDescendants }, 'graph fetched')
  return {
    nodes,
    edges,
    meta: {
      totalNodes:              nodes.length,
      // The family this graph belongs to — the client echoes it back as
      // X-Act-Family on writes so a community admin can edit another cluster.
      familyId,
      // 'project' = a public contributed tree (no "you"); 'personal' otherwise.
      familyKind,
      canContribute:           isProjectEditor,
      perspectivePersonId:     selfId,
      effectiveAncestorDepth:   ancestorClamp,
      effectiveDescendantDepth: descendantClamp,
      hasMoreAncestors,
      hasMoreDescendants,
      familyHeadId:            selfPerson?.family_head_id ?? null,
      familyHeadName,
      lineageCount,
    },
  }
}

/**
 * Read-only family graph for the public landing-page viewer (no auth).
 *
 * Only persons in a PUBLIC, non-community family are viewable — private and
 * community trees throw notFound. Relationship labels are computed relative to
 * the focal (searched) person, and sensitive fields are stripped from every
 * node. The viewer identity is a nil UUID, so fetchFamilyGraph() resolves every
 * node as read-only (canEdit/canDelete/canInvite false, nothing claimed by the
 * viewer). Large depths are requested so the whole public tree is returned with
 * no "Load more" paging on the public page.
 */
export async function fetchPublicFamilyGraph(perspectivePersonId: string) {
  const { rows: [person] } = await query<{ visibility: string; community_id: string | null; primary_family_id: string }>(
    `SELECT p.primary_family_id, f.visibility, f.community_id
     FROM   persons p
     JOIN   families f ON f.id = p.primary_family_id AND f.deleted_at IS NULL
     WHERE  p.id = $1 AND p.deleted_at IS NULL`,
    [perspectivePersonId],
  )
  if (!person) throw notFound('Person not found')
  if (person.community_id || person.visibility !== 'public') {
    // Don't leak whether a private/community person exists — same error as missing.
    throw notFound('This profile is not public')
  }

  const graph = await fetchFamilyGraph(
    person.primary_family_id, NIL_UUID, NIL_UUID, perspectivePersonId, 100, 100,
  )
  logger.debug({ perspectivePersonId, nodes: graph.nodes.length }, 'public graph fetched')
  return redactForPublic(graph)
}

/**
 * Public, read-only view of a whole PUBLIC tree by family — the landing page's
 * family search opens a tree here without picking a person first. Opens at the
 * tree's head (root) person.
 */
export async function fetchPublicFamilyGraphByFamily(familyId: string) {
  const { rows: [fam] } = await query<{ head_person_id: string | null }>(
    `SELECT head_person_id FROM families
     WHERE  id = $1 AND deleted_at IS NULL AND visibility = 'public' AND community_id IS NULL`,
    [familyId],
  )
  if (!fam) throw notFound('This family tree is not public')
  const graph = await fetchFamilyGraph(familyId, NIL_UUID, NIL_UUID, fam.head_person_id ?? undefined, 100, 100)
  return redactForPublic(graph)
}

// Contact details and precise dates never leave the server for guests.
function redactForPublic<G extends { nodes: { data: unknown }[] }>(graph: G): G {
  const nodes = graph.nodes.map(n => {
    const data = { ...(n.data as Record<string, unknown>) }
    for (const f of PUBLIC_REDACTED_FIELDS) data[f] = null
    return { ...n, data }
  })
  return { ...graph, nodes }
}
