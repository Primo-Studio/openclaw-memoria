/**
 * Re-filtrage des candidats vectoriels du rappel hybride : par la clé primaire.
 *
 * Sans statistiques (ANALYZE jamais lancé), SQLite choisissait
 * idx_facts_lifecycle et parcourait tous les faits actifs pour une centaine
 * d'ids : 17,7 ms en médiane sur une base d'environ 22 000 faits actifs,
 * jusqu'à 23,5 s sous bridage disque, contre 0,27 ms par la clé primaire.
 * Garanties : le plan passe par (id=?), et les lignes rendues sont les mêmes
 * que celles de l'ancienne écriture.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ContentStore } from '../src/storage/content.js'
import { allowedFactsQuery } from '../src/vector/hybrid.js'

let dir: string
let store: ContentStore
const ids: string[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memoria-hybrid-plan-'))
  store = new ContentStore(join(dir, 'content.sqlite'))
  ids.length = 0
  // Faits variés : actifs, dormants, supersédés, sensibles, critiques, deux scopes.
  for (let i = 0; i < 60; i++) {
    const f = store.insertFact({
      fact: `Fait inventé numéro ${i} sur le tournage du studio`,
      category: 'fact',
      scope_id: i % 3 === 0 ? 'scope-b' : 'scope-a',
      sensitivity: i % 7 === 0 ? 'critical' : i % 5 === 0 ? 'sensitive' : 'normal',
      lifecycle_state: i % 4 === 0 ? 'dormant' : 'active',
    })
    ids.push(f.id)
  }
  const superseded = store.db.prepare('UPDATE facts SET superseded = 1 WHERE id = ?')
  for (const id of ids.filter((_, i) => i % 6 === 1)) superseded.run(id)
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

const plan = (sql: string, params: unknown[]): string =>
  (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map(r => r.detail).join(' | ')

/** L'écriture d'avant : les mêmes clauses sans « + ». */
const withoutPlus = (sql: string): string => sql.replace(/\+f\./g, 'f.')

const cases = [
  { name: 'rappel ordinaire', opts: { maxSensitivity: 'sensitive' as const, scopeIds: ['scope-a', 'scope-b'] } },
  { name: 'dormants compris, un scope', opts: { includeDormant: true, maxSensitivity: 'normal' as const, scopeIds: ['scope-a'] } },
  { name: 'sans scope, critiques compris', opts: { maxSensitivity: 'critical' as const } },
]

describe('allowedFactsQuery (re-filtrage du rappel hybride)', () => {
  for (const { name, opts } of cases) {
    it(`${name} : plan par la clé primaire (id=?), mêmes lignes qu'avant`, () => {
      const knn = ids.filter((_, i) => i % 2 === 0)
      const { sql, params } = allowedFactsQuery(knn, opts)
      expect(plan(sql, params)).toContain('(id=?)')
      expect(plan(sql, params)).not.toContain('idx_facts_lifecycle')

      const now = (store.db.prepare(sql).all(...params) as Array<{ id: string }>).map(r => r.id).sort()
      const before = (store.db.prepare(withoutPlus(sql)).all(...params) as Array<{ id: string }>).map(r => r.id).sort()
      expect(now).toEqual(before)
      expect(now.length).toBeGreaterThan(0)
      expect(now.length).toBeLessThan(knn.length) // les filtres écartent bien des faits
    })
  }

  it("sans le « + », SQLite part bien sur idx_facts_lifecycle (le test ci-dessus n'est pas vide)", () => {
    const { sql, params } = allowedFactsQuery(ids.slice(0, 30), cases[0]!.opts)
    expect(plan(withoutPlus(sql), params)).toContain('idx_facts_lifecycle')
  })
})
