// Experiment: the family tree of the TV series "Dark" (Adam & Eva worlds) as a
// public Ancestree family, for exploring time-loop lineages.
//
// Dark's tree contains three real parent loops (Jonas → the Unknown → Tronte →
// Ulrich → Mikkel → Jonas; Martha → the Unknown → … → Martha; Charlotte ↔
// Elisabeth). Ancestree forbids PARENT_OF cycles (rule R-D1), so two people are
// stored as two records each — the Unknown and Charlotte — with the extra
// record's same_as_id pointing at the canonical one. The 2D tree shows a clean
// (loop-free) tree; the 3D view fuses each pair, which closes the real loops.
//
// Creates a local test account that owns the family, with Jonas as its own node:
//   email:    dark@ancestree.test
//   password: winden-1953-1986-2019
//
// Usage (LOCAL database only — refuses to run against a remote host):
//   npx ts-node scripts/seed-dark.ts           # create (no-op if it already exists)
//   npx ts-node scripts/seed-dark.ts --reset   # delete and recreate
import dotenv from 'dotenv'
import bcrypt from 'bcrypt'
import pool from '../src/utils/db'
import { recomputeFamilyHeads, recomputeFamilyHead } from '../src/services/familyHead.service'

dotenv.config()

const EMAIL = 'dark@ancestree.test'
const PASSWORD = 'winden-1953-1986-2019'
const PREFIX = 'DARK'

type G = 'male' | 'female'
interface P { name: string; gender: G; born?: number; died?: number; nickname?: string; bio?: string; sameAs?: string }

const PEOPLE: Record<string, P> = {
  egon:      { name: 'Egon Tiedemann', gender: 'male', died: 1987, bio: 'Winden police officer in 1953 and 1986.' },
  doris:     { name: 'Doris Tiedemann', gender: 'female' },
  claudia:   { name: 'Claudia Tiedemann', gender: 'female', born: 1941, bio: 'Director of the Winden nuclear plant — the White Devil.' },
  bernd:     { name: 'Bernd Doppler', gender: 'male', died: 1986, bio: 'Founder of the Winden nuclear plant.' },
  greta:     { name: 'Greta Doppler', gender: 'female' },
  helge:     { name: 'Helge Doppler', gender: 'male', born: 1943 },
  peter:     { name: 'Peter Doppler', gender: 'male', born: 1972, bio: 'Therapist.' },
  charlotte: { name: 'Charlotte Doppler', gender: 'female', bio: 'Winden police chief, raised by H.G. Tannhaus. Mother of Elisabeth — and her daughter (see the second Charlotte record).' },
  charlotteAsChild: { name: 'Charlotte Doppler', gender: 'female', sameAs: 'charlotte', bio: 'Time-loop split: this is Charlotte as the daughter of Noah and Elisabeth. Same person as Charlotte Doppler, Peter\'s wife.' },
  elisabeth: { name: 'Elisabeth Doppler', gender: 'female', born: 2011 },
  franziska: { name: 'Franziska Doppler', gender: 'female', born: 2003 },
  regina:    { name: 'Regina Tiedemann', gender: 'female', born: 1971, bio: 'Runs the Waldhotel.' },
  aleksander:{ name: 'Aleksander Tiedemann', gender: 'male', bio: 'Born Boris Niewald.' },
  bartosz:   { name: 'Bartosz Tiedemann', gender: 'male', born: 2002 },
  hannah:    { name: 'Hannah Kahnwald', gender: 'female', born: 1972, bio: 'Née Krüger. Travels to 1954, where Silja is born.' },
  silja:     { name: 'Silja Tiedemann', gender: 'female', born: 1954 },
  noah:      { name: 'Noah Tiedemann', gender: 'male', nickname: 'Hanno Tauber', bio: 'Born Hanno; becomes the priest Noah.' },
  agnes:     { name: 'Agnes Nielsen', gender: 'female' },
  unknown:   { name: 'The Unknown', gender: 'male', bio: 'Son of Jonas and Martha, father of Tronte — the knot itself. Young, adult and old are the same man.' },
  unknownAsChild: { name: 'The Unknown', gender: 'male', sameAs: 'unknown', bio: 'Time-loop split: this is the Unknown as the son of Jonas and Martha. Same person as the Unknown, father of Tronte.' },
  tronte:    { name: 'Tronte Nielsen', gender: 'male' },
  jana:      { name: 'Jana Nielsen', gender: 'female' },
  ulrich:    { name: 'Ulrich Nielsen', gender: 'male', born: 1971, bio: 'Winden police officer.' },
  mads:      { name: 'Mads Nielsen', gender: 'male', born: 1973, died: 1986, bio: 'Disappeared in 1986.' },
  helene:    { name: 'Helene Albers', gender: 'female' },
  katharina: { name: 'Katharina Nielsen', gender: 'female', born: 1972, bio: 'Née Albers. School principal.' },
  magnus:    { name: 'Magnus Nielsen', gender: 'male', born: 2001 },
  martha:    { name: 'Martha Nielsen', gender: 'female', born: 2002, bio: 'Grows up to become Eva.' },
  mikkel:    { name: 'Michael Kahnwald', gender: 'male', born: 2009, died: 2019, nickname: 'Mikkel Nielsen', bio: 'Born Mikkel Nielsen in 2009, lost to 1986 and raised there by Ines Kahnwald as Michael.' },
  jonas:     { name: 'Jonas Kahnwald', gender: 'male', born: 2002, bio: 'Grows up to become Adam.' },
}

// [parent1, parent2 | null, ...children]
const FAMILIES: [string, string | null, ...string[]][] = [
  ['egon', 'doris', 'claudia'],
  ['egon', 'hannah', 'silja'],
  ['bernd', 'claudia', 'regina'],
  ['bernd', 'greta', 'helge'],
  ['helge', null, 'peter'],
  ['peter', 'charlotte', 'elisabeth', 'franziska'],
  ['noah', 'elisabeth', 'charlotteAsChild'],
  ['aleksander', 'regina', 'bartosz'],
  ['bartosz', 'silja', 'noah', 'agnes'],
  ['unknown', 'agnes', 'tronte'],
  ['tronte', 'jana', 'ulrich', 'mads'],
  ['helene', null, 'katharina'],
  ['ulrich', 'katharina', 'magnus', 'martha', 'mikkel'],
  ['mikkel', 'hannah', 'jonas'],
  ['jonas', 'martha', 'unknownAsChild'],
]

// Refuse to touch anything but a local database.
function assertLocalDb() {
  const url = process.env.DATABASE_URL ?? ''
  const host = url.match(/@([^/:?]+)/)?.[1] ?? ''
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    throw new Error(`Refusing to seed: DATABASE_URL host is "${host || 'unset'}", not localhost.`)
  }
}

// The whole point of the split: what's stored must be loop-free.
function assertNoCycles() {
  const kids = new Map<string, string[]>()
  for (const [a, b, ...cs] of FAMILIES) for (const p of [a, b]) if (p) kids.set(p, [...(kids.get(p) ?? []), ...cs])
  const state = new Map<string, 1 | 2>()
  const visit = (n: string, path: string[]) => {
    if (state.get(n) === 2) return
    if (state.get(n) === 1) throw new Error(`Cycle: ${[...path, n].join(' → ')}`)
    state.set(n, 1)
    for (const k of kids.get(n) ?? []) visit(k, [...path, n])
    state.set(n, 2)
  }
  for (const n of Object.keys(PEOPLE)) visit(n, [])
}

async function main() {
  assertLocalDb()
  assertNoCycles()
  const reset = process.argv.includes('--reset')
  const client = await pool.connect()
  let familyId = ''
  try {
    await client.query('BEGIN')

    const { rows: [existing] } = await client.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [EMAIL])
    if (existing) {
      if (!reset) { console.log('Dark tree already seeded (use --reset to recreate).'); await client.query('ROLLBACK'); return }
      const { rows: fams } = await client.query<{ id: string }>(`SELECT id FROM families WHERE created_by = $1`, [existing.id])
      const famIds = fams.map(f => f.id)
      await client.query(`UPDATE users SET person_id = NULL WHERE id = $1`, [existing.id])
      await client.query(`DELETE FROM audit_log WHERE family_id = ANY($1) OR actor_id = $2`, [famIds, existing.id])
      await client.query(`DELETE FROM notifications WHERE user_id = $1`, [existing.id]).catch(() => {})
      await client.query(`DELETE FROM relationships WHERE primary_family_id = ANY($1)`, [famIds])
      await client.query(`UPDATE families SET head_person_id = NULL WHERE id = ANY($1)`, [famIds])
      await client.query(`UPDATE persons SET same_as_id = NULL, family_head_id = NULL WHERE primary_family_id = ANY($1)`, [famIds])
      await client.query(`DELETE FROM persons WHERE primary_family_id = ANY($1)`, [famIds])
      await client.query(`DELETE FROM family_members WHERE family_id = ANY($1)`, [famIds])
      await client.query(`DELETE FROM families WHERE id = ANY($1)`, [famIds])
      await client.query(`DELETE FROM users WHERE id = $1`, [existing.id])
    }

    const hash = await bcrypt.hash(PASSWORD, 10)
    const { rows: [user] } = await client.query<{ id: string }>(
      `INSERT INTO users (email, display_name, password_hash) VALUES ($1, 'Jonas Kahnwald', $2) RETURNING id`,
      [EMAIL, hash],
    )
    const { rows: [family] } = await client.query<{ id: string }>(
      `INSERT INTO families (name, name_prefix, description, created_by, visibility)
       VALUES ('Dark — the Winden families', $1, 'Experiment: the time-looping family tree of the series Dark.', $2, 'public')
       RETURNING id`,
      [PREFIX, user.id],
    )
    familyId = family.id
    await client.query(`INSERT INTO family_members (family_id, user_id, role) VALUES ($1, $2, 'admin')`, [familyId, user.id])

    const ids = new Map<string, string>()
    let seq = 1
    for (const [key, p] of Object.entries(PEOPLE)) {
      const isSelf = key === 'jonas'
      const { rows: [row] } = await client.query<{ id: string }>(
        `INSERT INTO persons
           (person_code, primary_family_id, full_name, nickname, gender, birth_year, death_year, is_alive,
            bio, node_state, claimed_by, created_by, visibility, religion, current_country, native_country, native_village)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'public', NULL, 'Germany', 'Germany', 'Winden')
         RETURNING id`,
        [`${PREFIX}-${String(seq++).padStart(3, '0')}`, familyId, p.name, p.nickname ?? null, p.gender,
         p.born ?? null, p.died ?? null, p.died === undefined, p.bio ?? null,
         isSelf ? 'claimed' : 'proxy', isSelf ? user.id : null, user.id],
      )
      ids.set(key, row.id)
    }
    for (const [key, p] of Object.entries(PEOPLE)) {
      if (p.sameAs) await client.query(`UPDATE persons SET same_as_id = $1 WHERE id = $2`, [ids.get(p.sameAs), ids.get(key)])
    }
    await client.query(`UPDATE users SET person_id = $1 WHERE id = $2`, [ids.get('jonas'), user.id])
    await client.query(`UPDATE families SET person_code_seq = $1 WHERE id = $2`, [seq, familyId])

    const rel = (from: string, to: string, type: 'PARENT_OF' | 'SPOUSE_OF', order?: number) =>
      client.query(
        `INSERT INTO relationships (primary_family_id, from_person_id, to_person_id, rel_type, sub_type, child_order, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [familyId, ids.get(from), ids.get(to), type, type === 'PARENT_OF' ? 'biological' : null, order ?? null, user.id],
      )
    for (const [a, b, ...children] of FAMILIES) {
      if (b) await rel(a, b, 'SPOUSE_OF')
      for (const [i, c] of children.entries()) {
        await rel(a, c, 'PARENT_OF', i + 1)
        if (b) await rel(b, c, 'PARENT_OF', i + 1)
      }
    }

    await client.query('COMMIT')
    console.log(`Seeded the Dark tree: ${ids.size} people, family ${familyId}.`)
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }

  if (familyId) {
    await recomputeFamilyHeads(familyId)
    await recomputeFamilyHead(familyId)
  }
  console.log(`Sign in as ${EMAIL} / ${PASSWORD}`)
}

main()
  .then(() => pool.end())
  .catch(err => { console.error(err); process.exit(1) })
