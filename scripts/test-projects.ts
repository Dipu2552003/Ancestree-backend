// End-to-end check of public "project" trees against a running LOCAL backend.
//
//   npx ts-node scripts/test-projects.ts            (backend on http://localhost:4000)
//
// Owner:       dark@ancestree.test  (created by scripts/seed-dark.ts)
// Contributor: contrib@ancestree.test / contrib-local-1234 — a PRIVATE personal
//              tree, signed up here on first run (local test account).
// Creates a fresh "Gandhi family" project each run and walks the whole
// owner-approved flow, plus checks that the owner's and contributor's own
// trees are unaffected.
const API = process.env.API_URL ?? 'http://localhost:4000/api'
if (!/localhost|127\.0\.0\.1/.test(API)) throw new Error(`Refusing to run against ${API}`)

const OWNER = { email: 'dark@ancestree.test', password: 'winden-1953-1986-2019' }
const CONTRIB = { email: 'contrib@ancestree.test', password: 'contrib-local-1234', display_name: 'Test Contributor' }

type Json = Record<string, any>
async function call(method: string, path: string, token?: string, body?: Json, actFamily?: string) {
  const res = await fetch(API + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(actFamily ? { 'X-Act-Family': actFamily } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => null)
  return { status: res.status, json: json as Json }
}

let passed = 0
function check(cond: unknown, label: string, detail?: unknown) {
  if (!cond) { console.error(`✗ ${label}`, detail ?? ''); process.exit(1) }
  passed++; console.log(`✓ ${label}`)
}

async function main() {
  const owner = (await call('POST', '/auth/login', undefined, OWNER)).json.token as string
  check(owner, 'owner signs in')

  let contrib = (await call('POST', '/auth/login', undefined, CONTRIB)).json?.token as string | undefined
  if (!contrib) contrib = (await call('POST', '/auth/signup', undefined, { ...CONTRIB, tree_type: 'private' })).json.token
  check(contrib, 'contributor signs in (own private tree)')

  // ── Create ────────────────────────────────────────────────────────────────
  const created = await call('POST', '/projects', owner, {
    name: 'Gandhi family',
    description: 'The family of Mohandas Karamchand Gandhi.',
    root: { full_name: 'Mohandas Karamchand Gandhi', gender: 'male', birth_year: 1869, death_year: 1948 },
  })
  check(created.status === 201 && created.json.id, 'owner creates a public tree with no node of their own', created)
  const pid = created.json.id as string
  const rootId = created.json.rootPersonId as string

  const mine = await call('GET', '/projects/mine', owner)
  const mineRow = mine.json.trees.find((t: Json) => t.id === pid)
  check(mineRow?.role === 'owner' && mineRow.kind === 'project', 'it appears in My trees as owner', mineRow)
  check(mine.json.trees.some((t: Json) => t.kind === 'personal'), 'owner still has their personal tree')

  // ── Outsider can't write ──────────────────────────────────────────────────
  const sneak = await call('POST', '/persons', contrib, { full_name: 'Uninvited Edit' }, pid)
  check(sneak.status === 403, 'a non-contributor is refused (and nothing lands in their own tree)', sneak)

  // ── Request → approve ─────────────────────────────────────────────────────
  const reqd = await call('POST', `/projects/${pid}/requests`, contrib, { message: 'I research the Gandhi family.' })
  check(reqd.status === 201, 'contributor requests access', reqd)
  const dup = await call('POST', `/projects/${pid}/requests`, contrib, {})
  check(dup.status === 409, 'a second pending request is refused')
  const notOwner = await call('GET', `/projects/${pid}/requests`, contrib)
  check(notOwner.status === 403, 'only maintainers can see requests')
  const pending = await call('GET', `/projects/${pid}/requests`, owner)
  check(pending.json.requests.length === 1, 'owner sees the pending request')
  const approved = await call('POST', `/projects/${pid}/requests/${reqd.json.id}/approve`, owner)
  check(approved.json.status === 'approved', 'owner approves it')
  const access = await call('GET', `/projects/${pid}/access`, contrib)
  check(access.json.role === 'contributor', 'contributor now has the contributor role', access.json)

  // ── Contributor writes via X-Act-Family ───────────────────────────────────
  const child = await call('POST', '/persons', contrib, { full_name: 'Harilal Gandhi', gender: 'male', birth_year: 1888 }, pid)
  check(child.status === 201 && child.json.primary_family_id === pid, 'contributor adds a person to the tree', child.json)
  const rel = await call('POST', '/relationships', contrib, {
    from_person_id: rootId, to_person_id: child.json.id, rel_type: 'PARENT_OF',
  }, pid)
  check(rel.status === 201, 'contributor links them as a child of the root', rel.json)

  const g = await call('GET', `/graph?family=${pid}`, contrib)
  check(g.json.meta.familyKind === 'project' && g.json.meta.canContribute === true, 'graph by family marks the contributor as editor', g.json.meta)
  check(g.json.nodes.every((n: Json) => n.data.canEdit), 'every node in the project is editable for them')
  check(g.json.meta.perspectivePersonId === rootId, 'the tree opens at its root person')

  // ── Public views ──────────────────────────────────────────────────────────
  const pub = await call('GET', `/graph/public?family=${pid}`)
  check(pub.status === 200 && pub.json.nodes.length === 2, 'guests can view the whole tree by family', pub.status)
  check(pub.json.nodes.every((n: Json) => !n.data.canEdit), 'guests get it read-only')
  const found = await call('GET', '/search/families?q=gandhi')
  check(found.json.results[0]?.kind === 'project', 'family search finds it, projects first', found.json.results[0])
  const card = await call('GET', `/projects/${pid}`)
  check(card.json.name === 'Gandhi family' && card.json.contributors.length === 2, 'public card keeps its name and lists 2 contributors', card.json)

  // ── Remove → writes stop ──────────────────────────────────────────────────
  const contribUser = (await call('GET', '/auth/me', contrib)).json
  const contribId = contribUser.id ?? contribUser.user?.id
  const removed = await call('DELETE', `/projects/${pid}/contributors/${contribId}`, owner)
  check(removed.json?.removed, 'owner removes the contributor', removed)
  const after = await call('POST', '/persons', contrib, { full_name: 'After Removal' }, pid)
  check(after.status === 403, 'removed contributor can no longer write', after)
  const ownerKick = await call('DELETE', `/projects/${pid}/contributors/${(await call('GET', '/auth/me', owner)).json.id ?? ''}`, owner)
  check(ownerKick.status === 400, 'the owner cannot be removed')

  // ── Untouched flows ───────────────────────────────────────────────────────
  const ownGraph = await call('GET', '/graph', owner)
  check(ownGraph.json.meta.familyKind === 'personal' && ownGraph.json.nodes.some((n: Json) => n.data.isSelf), "owner's own tree still opens on their own node")
  const contribOwn = await call('GET', '/graph', contrib)
  check(contribOwn.json.meta.familyKind === 'personal', "contributor's private tree is unaffected")
  const contribPublic = await call('GET', `/graph/public?family=${contribOwn.json.meta.familyId}`)
  check(contribPublic.status === 404, 'a private tree is still not publicly viewable')

  console.log(`\nAll ${passed} checks passed. Project: ${pid}`)
}

main().catch(err => { console.error(err); process.exit(1) })
