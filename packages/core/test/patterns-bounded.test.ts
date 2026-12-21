/**
 * Détection des récurrences BORNÉE (blocages du daemon, 21/12/2026).
 *
 * L'écran Récurrences lançait `detect()` à chaque ouverture : tout comparé à
 * tout, d'un bloc. Sur une base de 22 217 faits actifs, 125 s de processeur et
 * le daemon figé plus de 2 minutes. Garanties prouvées ici :
 *  - les groupes sont EXACTEMENT ceux de l'ancien regroupement glouton
 *    (référence naïve recopiée ci-dessous) sur quelques centaines de faits
 *    inventés au vocabulaire partagé, les deux règles de similarité comprises ;
 *  - seuls les N faits actifs enregistrés en dernier sont candidats ;
 *  - un groupe récent qui touche un pattern ancien le complète au lieu de
 *    proposer un quasi-doublon ;
 *  - la détection de fond tourne après l'appel, au plus une fois toutes les
 *    6 heures par instance, et ses erreurs ne remontent pas.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContentStore } from '../src/storage/content.js'
import { PatternEngine, significantTokens, jaccardSets } from '../src/cognition/patterns.js'
import { Memoria, PATTERN_DETECT_INTERVAL_MS } from '../src/engine/memoria.js'

let dir: string
let store: ContentStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memoria-patterns-bounded-'))
  store = new ContentStore(join(dir, 'content.sqlite'))
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

function fact(text: string, topicId: string | null = null): string {
  return store.insertFact({ fact: text, category: 'preference', topic_id: topicId, scope_id: 's1' }).id
}

function topic(id: string): string {
  store.db
    .prepare('INSERT INTO topics (id, name, sensitivity, importance_score, keywords, created_at) VALUES (?,?,?,?,?,?)')
    .run(id, id, 'normal', 0, '[]', new Date().toISOString())
  return id
}

const patternCount = (): number => (store.db.prepare('SELECT COUNT(*) AS c FROM patterns').get() as { c: number }).c

/** Référence : l'ancien regroupement glouton, recopié tel quel (avant le 21/12/2026). */
interface Ref {
  id: string
  topicId: string | null
  tokens: Set<string>
  subjectPredicate: string
}
function naiveGroups(candidates: Ref[], t: number): string[][] {
  const similar = (a: Ref, b: Ref): boolean =>
    jaccardSets(a.tokens, b.tokens) > t ||
    (a.topicId !== null && a.topicId === b.topicId && a.subjectPredicate.length > 0 && a.subjectPredicate === b.subjectPredicate)
  const assigned = new Set<string>()
  const groups: string[][] = []
  for (const seed of candidates) {
    if (assigned.has(seed.id)) continue
    const group: Ref[] = [seed]
    assigned.add(seed.id)
    let grew = true
    while (grew) {
      grew = false
      for (const cand of candidates) {
        if (assigned.has(cand.id)) continue
        if (group.some(m => similar(m, cand))) {
          group.push(cand)
          assigned.add(cand.id)
          grew = true
        }
      }
    }
    groups.push(group.map(g => g.id))
  }
  return groups
}

/** Générateur pseudo-aléatoire déterministe (mulberry32). */
function rng(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let x = Math.imul(a ^ (a >>> 15), 1 | a)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

describe('detect() : mêmes groupes que l’ancien regroupement', () => {
  it('300 faits inventés au vocabulaire partagé : groupes identiques à la référence naïve', () => {
    const rand = rng(42)
    const heads = ['atelier', 'tournage', 'montage', 'facture', 'livraison']
    const verbs = ['prevoit', 'demande', 'reporte', 'valide', 'refuse']
    const vocab = [
      'maquette', 'affiche', 'rendu', 'audit', 'devis', 'video', 'studio', 'client', 'salon', 'bureau',
      'janvier', 'fevrier', 'mars', 'avril', 'equipe', 'camera', 'lumiere', 'decor', 'micro', 'trepied',
      'banniere', 'logo', 'charte', 'palette', 'typographie', 'serveur', 'sauvegarde', 'archive',
    ]
    const topics = [topic('t-a'), topic('t-b'), topic('t-c')]
    const pick = <T,>(arr: T[]): T => arr[Math.floor(rand() * arr.length)]!
    for (let i = 0; i < 300; i++) {
      const words = [pick(heads), pick(verbs)]
      const extra = 2 + Math.floor(rand() * 5)
      for (let k = 0; k < extra; k++) words.push(pick(vocab))
      fact(words.join(' '), rand() < 0.3 ? pick(topics) : null)
    }
    const rows = store.db
      .prepare("SELECT id, fact, topic_id FROM facts WHERE superseded = 0 AND lifecycle_state = 'active' ORDER BY rowid")
      .all() as Array<{ id: string; fact: string; topic_id: string | null }>
    const refs: Ref[] = rows.map(r => {
      const tokens = significantTokens(r.fact)
      return { id: r.id, topicId: r.topic_id, tokens, subjectPredicate: [...tokens].slice(0, 2).join(' ') }
    })
    const expected = naiveGroups(refs, 0.45)
      .filter(g => g.length >= 2)
      .map(g => JSON.stringify([...g].sort()))
      .sort()
    // Le jeu doit vraiment tester quelque chose : beaucoup de groupes, de tailles variées.
    expect(expected.length).toBeGreaterThan(20)
    expect(new Set(expected.map(e => (JSON.parse(e) as string[]).length)).size).toBeGreaterThan(2)

    const res = new PatternEngine({ store }).detect({ minOccurrences: 2 })
    expect(res.created).toBe(expected.length)
    const got = (store.db.prepare('SELECT member_fact_ids AS m FROM patterns').all() as Array<{ m: string }>).map(r => r.m).sort()
    expect(got).toEqual(expected)
  })
})

describe('detect() bornée aux faits récents', () => {
  it('seuls les N faits actifs enregistrés en dernier sont candidats', () => {
    fact('Le studio préfère les commits signés en français')
    fact('Le studio préfère des commits français bien signés')
    fact('Préférence du studio : commits signés français toujours')
    for (const t of ['Le NAS héberge les sauvegardes vidéo', 'Réunion lundi prochain salle bleue', 'La caméra principale est réglée en 4K', 'Le serveur de rendu tourne la nuit', 'La palette de la charte reste inchangée']) {
      fact(t)
    }
    const engine = new PatternEngine({ store })
    // Fenêtre de 5 : les trois faits récurrents sont plus anciens, hors fenêtre.
    expect(engine.detect({ minOccurrences: 3, maxCandidates: 5 }).proposed).toHaveLength(0)
    // Fenêtre large : ils sont trouvés.
    expect(engine.detect({ minOccurrences: 3, maxCandidates: 100 }).proposed).toHaveLength(1)
  })

  it('un groupe récent qui touche un pattern ancien le complète, sans quasi-doublon', () => {
    const old = [
      fact('Le studio préfère les commits signés en français'),
      fact('Le studio préfère des commits français bien signés'),
    ]
    const bridge = fact('Préférence du studio : commits signés français toujours')
    const engine = new PatternEngine({ store })
    const first = engine.detect({ minOccurrences: 3 })
    expect(first.created).toBe(1)
    const id = first.proposed[0]!.id

    const recent = [
      fact('Le studio veut ses commits signés et en français de préférence'),
      fact('Pour le studio, préférence claire : commits français signés'),
    ]
    // Fenêtre de 3 : le pont et les deux récents. Les deux anciens membres sont
    // hors fenêtre ; sans eux, le groupe récent ({pont, récents}) recouvrait le
    // pattern à 1/5 et devenait une seconde proposition.
    const second = engine.detect({ minOccurrences: 3, maxCandidates: 3 })
    expect(second.created).toBe(0)
    expect(patternCount()).toBe(1)
    const p = engine.getPattern(id)!
    expect(p.occurrences).toBe(5)
    expect([...p.member_fact_ids].sort()).toEqual([...old, bridge, ...recent].sort())
  })

  it('un membre ancien devenu inactif n’est pas repris', () => {
    const gone = fact('Le studio préfère les commits signés en français')
    fact('Le studio préfère des commits français bien signés')
    fact('Préférence du studio : commits signés français toujours')
    fact('Pour le studio, préférence claire : commits français signés')
    const engine = new PatternEngine({ store })
    const id = engine.detect({ minOccurrences: 3 }).proposed[0]!.id
    store.db.prepare('UPDATE facts SET superseded = 1 WHERE id = ?').run(gone)
    fact('Le studio veut ses commits signés et en français de préférence')
    // Fenêtre de 2 : le dernier ancien membre et le nouveau fait. Les deux autres
    // membres actifs sont repris, le membre supersédé ne l'est pas.
    expect(engine.detect({ minOccurrences: 3, maxCandidates: 2 }).created).toBe(0)
    const p = engine.getPattern(id)!
    expect(p.member_fact_ids).not.toContain(gone)
    expect(p.occurrences).toBe(4)
  })
})

describe('détection de fond (écran Récurrences, option auto_patterns)', () => {
  let root: string
  let m: Memoria
  let instance: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'memoria-patterns-schedule-'))
    m = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null }, secretsVault: 'aes-vault' })
    instance = m.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    for (const t of ['Le studio préfère les commits signés en français', 'Le studio préfère des commits français bien signés', 'Préférence du studio : commits signés français toujours']) {
      m.storeFact({ instance, content: t, category: 'preference' })
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    m.close()
    rmSync(root, { recursive: true, force: true })
  })

  const tick = (): Promise<void> => new Promise(r => setImmediate(r))

  it('tourne APRÈS l’appel, une seule fois pour deux demandes rapprochées, puis pas avant 6 h', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const spy = vi.spyOn(m, 'detectPatterns')
    m.schedulePatternDetection(instance)
    m.schedulePatternDetection(instance)
    expect(spy).not.toHaveBeenCalled() // rien pendant l'appel
    expect(m.listPatterns(instance)).toHaveLength(0)
    await tick()
    await tick()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(m.listPatterns(instance)).toHaveLength(1)

    vi.setSystemTime(Date.now() + PATTERN_DETECT_INTERVAL_MS - 60_000)
    m.schedulePatternDetection(instance)
    await tick()
    expect(spy).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + 120_000)
    m.schedulePatternDetection(instance)
    await tick()
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('l’option de fond suit la même cadence que l’écran', async () => {
    const spy = vi.spyOn(m, 'detectPatterns')
    m.schedulePatternDetection(instance)
    await tick()
    await m.runOption('auto_patterns')
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('une erreur est journalisée, jamais levée', async () => {
    vi.spyOn(m, 'detectPatterns').mockImplementation(() => {
      throw new Error('base illisible')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    m.schedulePatternDetection(instance)
    await tick()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('détection des récurrences'), 'base illisible')
  })
})
