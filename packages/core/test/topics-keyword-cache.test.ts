/**
 * Rafales de store_fact (blocages du daemon, 21/12/2026).
 *
 * assignFact relisait la table topics et analysait le JSON des mots-clés de
 * TOUS les thèmes pour chaque fait (16 ms par fait sur 13 178 thèmes), et la
 * passe de cognition ne rendait la main que tous les 20 faits : une rafale de
 * 200 store_fact faisait 10 blocs de 0,4 à 0,5 s. Garanties prouvées ici :
 *  - les mots-clés sont lus une fois pour plusieurs faits, et les faits vont
 *    dans les mêmes thèmes qu'avec une relecture à chaque fait ;
 *  - un thème modifié ou supprimé ailleurs (autre moteur, autre code) est vu,
 *    même sur la même connexion et dans la même milliseconde ;
 *  - la passe de cognition rend la main entre deux faits.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContentStore } from '../src/storage/content.js'
import { TopicEngine } from '../src/cognition/topics.js'
import { Memoria } from '../src/index.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memoria-topic-cache-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** Faits inventés, en minuscules (aucune entité) : ils passent par les mots-clés. */
const TEXTS = [
  'la maquette du salon doit partir avant mars avec la palette validée',
  'la palette validée de la maquette reste celle du salon de mars',
  'le serveur de sauvegarde tourne chaque nuit sur le disque externe',
  'la sauvegarde du serveur sur disque externe échoue parfois la nuit',
  'le devis du tournage comprend deux jours de caméra et un micro',
  'le micro du tournage et la caméra sont réservés pour deux jours',
  'la maquette de la bannière suit la palette du salon',
  'le disque externe du serveur est plein depuis lundi',
]

function seed(path: string): ContentStore {
  const store = new ContentStore(path)
  for (const fact of TEXTS) store.insertFact({ fact, scope_id: 's1' })
  return store
}

/** Partition des faits par thème, indépendante des ids tirés au hasard. */
function partition(store: ContentStore): string[] {
  const rows = store.db
    .prepare('SELECT f.fact, t.name FROM facts f JOIN fact_topics ft ON ft.fact_id = f.id JOIN topics t ON t.id = ft.topic_id ORDER BY f.rowid')
    .all() as Array<{ fact: string; name: string }>
  return rows.map(r => `${r.name} <- ${r.fact}`)
}

const ids = (store: ContentStore): string[] =>
  (store.db.prepare('SELECT id FROM facts ORDER BY rowid').all() as Array<{ id: string }>).map(r => r.id)

describe('TopicEngine.assignFact : mots-clés des thèmes en cache', () => {
  it('lus une fois pour toute la série, mêmes thèmes qu’en relisant à chaque fait', async () => {
    const cached = seed(join(dir, 'a.sqlite'))
    const fresh = seed(join(dir, 'b.sqlite'))
    const engine = new TopicEngine({ store: cached })
    const prepare = vi.spyOn(cached.db, 'prepare')
    for (const id of ids(cached)) await engine.assignFact(id)
    const fullReads = prepare.mock.calls.filter(([sql]) => /SELECT id, keywords FROM topics/.test(String(sql))).length
    expect(fullReads).toBe(1)
    // Référence : un moteur neuf par fait, donc une relecture complète à chaque fait.
    for (const id of ids(fresh)) await new TopicEngine({ store: fresh }).assignFact(id)
    expect(partition(cached)).toEqual(partition(fresh))
    // Le jeu teste bien quelque chose : des faits réunis par leurs mots-clés.
    expect(new Set(partition(cached).map(l => l.split(' <- ')[0])).size).toBeLessThan(TEXTS.length)
    cached.close()
    fresh.close()
  })

  it('un thème dont les mots-clés changent ailleurs est vu au fait suivant', async () => {
    const store = new ContentStore(join(dir, 'c.sqlite'))
    const engine = new TopicEngine({ store })
    const first = store.insertFact({ fact: 'la maquette du salon doit partir avant mars', scope_id: 's1' })
    await engine.assignFact(first.id)
    const topicId = engine.topicsForFact(first.id)[0]!.id
    // Autre code, même connexion : les mots-clés du thème deviennent ceux du fait suivant.
    store.db
      .prepare('UPDATE topics SET keywords = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(['tournage', 'camera', 'micro', 'jours']), new Date(Date.now() + 1000).toISOString(), topicId)
    const next = store.insertFact({ fact: 'le tournage demande une camera et un micro pendant deux jours', scope_id: 's1' })
    await engine.assignFact(next.id)
    expect(engine.topicsForFact(next.id)[0]!.id).toBe(topicId)
    store.close()
  })

  it('mots-clés changés ailleurs sur la même connexion SANS faire avancer updated_at : vus quand même', async () => {
    const store = new ContentStore(join(dir, 'e.sqlite'))
    const engine = new TopicEngine({ store })
    const first = store.insertFact({ fact: 'la maquette du salon doit partir avant mars', scope_id: 's1' })
    await engine.assignFact(first.id)
    const topicId = engine.topicsForFact(first.id)[0]!.id
    // Écriture dans la même milliseconde que la précédente (ou après un recul
    // d'horloge) : nombre de lignes et MAX(updated_at) inchangés, la même
    // connexion ne change pas data_version. L'ancienne empreinte ne voyait
    // rien et gardait les anciens mots-clés.
    store.db
      .prepare('UPDATE topics SET keywords = ?, updated_at = (SELECT MAX(updated_at) FROM topics) WHERE id = ?')
      .run(JSON.stringify(['tournage', 'camera', 'micro', 'jours']), topicId)
    const next = store.insertFact({ fact: 'le tournage demande une camera et un micro pendant deux jours', scope_id: 's1' })
    await engine.assignFact(next.id)
    expect(engine.topicsForFact(next.id)[0]!.id).toBe(topicId)
    // Même choix qu'un moteur neuf, qui relit tout.
    const other = store.insertFact({ fact: 'le tournage prend une camera et un micro deux jours', scope_id: 's1' })
    await new TopicEngine({ store }).assignFact(other.id)
    expect(engine.topicsForFact(other.id)[0]!.id).toBe(topicId)
    store.close()
  })

  it('un thème supprimé ailleurs n’est jamais choisi', async () => {
    const store = new ContentStore(join(dir, 'd.sqlite'))
    const engine = new TopicEngine({ store })
    const first = store.insertFact({ fact: 'la maquette du salon doit partir avant mars', scope_id: 's1' })
    await engine.assignFact(first.id)
    const topicId = engine.topicsForFact(first.id)[0]!.id
    // Un autre moteur sur la même base supprime le thème (oubli, fusion).
    store.db.prepare('DELETE FROM fact_topics WHERE topic_id = ?').run(topicId)
    store.db.prepare('DELETE FROM topics WHERE id = ?').run(topicId)
    const next = store.insertFact({ fact: 'la maquette du salon partira avant mars', scope_id: 's1' })
    await engine.assignFact(next.id)
    const chosen = engine.topicsForFact(next.id)[0]!.id
    expect(chosen).not.toBe(topicId)
    expect(store.db.prepare('SELECT 1 FROM topics WHERE id = ?').get(chosen)).toBeTruthy()
    store.close()
  })
})

describe('passe de cognition : la main est rendue entre deux faits', () => {
  it('la boucle d’événements tourne entre chaque rangement par thème', async () => {
    const root = join(dir, 'memoria')
    const m = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null }, secretsVault: 'aes-vault' })
    try {
      const instance = m.pairAssistant({ type: 'claude-code' }).assistant_instance_id
      // Plus de 20 faits : l'ancienne tranche de 20 n'aurait rendu la main qu'une fois.
      for (let i = 0; i < 25; i++) m.storeFact({ instance, content: `${TEXTS[i % TEXTS.length]!} lot ${i}` })
      let ticks = 0
      let spinning = true
      const spin = (): void => {
        ticks++
        if (spinning) setImmediate(spin)
      }
      setImmediate(spin)
      const seen: number[] = []
      const real = TopicEngine.prototype.assignFact
      vi.spyOn(TopicEngine.prototype, 'assignFact').mockImplementation(function (this: TopicEngine, ...args) {
        seen.push(ticks)
        return real.apply(this, args)
      })
      await m.processCognition(instance)
      spinning = false
      expect(seen.length).toBeGreaterThanOrEqual(25)
      // Entre deux faits, au moins un tour de boucle (un setImmediate) a eu lieu.
      for (let i = 1; i < seen.length; i++) expect(seen[i]!, `fait ${i}`).toBeGreaterThan(seen[i - 1]!)
    } finally {
      m.close()
    }
  })
})
