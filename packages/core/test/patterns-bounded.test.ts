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
 *  - les membres anciens ne relient deux groupes que par similarité : une
 *    récurrence dont le fait « pont » est sorti des faits actifs se scinde
 *    comme dans l'ancien calcul, au lieu d'agréger deux sujets ;
 *  - une récurrence écartée dont les membres sont hors de la fenêtre n'est
 *    jamais reproposée quand son sujet revient ;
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

  /** Membres de tous les patterns, ensembles triés, eux-mêmes triés. */
  const allMemberSets = (): string[] =>
    (store.db.prepare('SELECT member_fact_ids AS m FROM patterns').all() as Array<{ m: string }>)
      .map(r => JSON.stringify([...(JSON.parse(r.m) as string[])].sort()))
      .sort()
  const sorted = (ids: string[]): string => JSON.stringify([...ids].sort())

  /**
   * Deux sujets reliés par un seul fait « pont » : a, b, c parlent de l'un,
   * d, e de l'autre, x des deux. Une seule récurrence P = {a, b, c, d, e, x}.
   */
  function twoSubjectsWithBridge(): { abc: string[]; de: string[]; x: string; engine: PatternEngine; p: string } {
    const abc = [fact('alpha bravo charlie delta'), fact('alpha bravo charlie echo'), fact('alpha bravo charlie foxtrot')]
    const de = [fact('golf hotel india juliet'), fact('golf hotel india kilo')]
    const x = fact('alpha bravo charlie delta golf hotel india juliet')
    const engine = new PatternEngine({ store })
    const first = engine.detect({ minOccurrences: 3 })
    expect(first.created).toBe(1)
    expect(first.proposed[0]!.member_fact_ids).toHaveLength(6)
    return { abc, de, x, engine, p: first.proposed[0]!.id }
  }

  it('pont supersédé puis oublié : la récurrence se scinde comme sur toute la base, fenêtre complète ou bornée', () => {
    for (const cap of [1_000, 1]) {
      store.db.exec('DELETE FROM patterns; DELETE FROM facts;')
      const { abc, de, x, engine, p } = twoSubjectsWithBridge()
      store.db.prepare('UPDATE facts SET superseded = 1 WHERE id = ?').run(x)
      engine.onForget([x])
      const f = fact('golf hotel india lima')
      // Ancien calcul (tout à tout) : {a, b, c} met P à jour (recouvrement 3/5),
      // {d, e, f} devient une nouvelle proposition. Avant cette correction, les
      // deux groupes étaient réunis parce qu'ils touchaient tous deux P : une
      // seule récurrence {a…f}, dont « Consolider » aurait supersédé a, b et c
      // au profit de f, un fait sur un autre sujet.
      const res = engine.detect({ minOccurrences: 3, maxCandidates: cap })
      expect({ cap, created: res.created, updated: res.updated }).toEqual({ cap, created: 1, updated: 1 })
      expect(allMemberSets()).toEqual([sorted(abc), sorted([...de, f])].sort())
      expect([...engine.getPattern(p)!.member_fact_ids].sort()).toEqual([...abc].sort())
    }
  })

  it('pont devenu dormant (sans oubli) : groupes de l’ancien calcul, aucun mélange des deux sujets', () => {
    const { abc, de, x, engine, p } = twoSubjectsWithBridge()
    store.db.prepare("UPDATE facts SET lifecycle_state = 'dormant' WHERE id = ?").run(x)
    const f = fact('golf hotel india lima')
    // Ancien calcul : {a, b, c} recouvre P à 3/6 (pas plus de 0,5) et
    // {d, e, f} à 2/7 : deux nouvelles propositions, P reste tel quel.
    const res = engine.detect({ minOccurrences: 3 })
    expect(res.created).toBe(2)
    expect(res.updated).toBe(0)
    expect(allMemberSets()).toEqual([sorted(abc), sorted([...de, f]), sorted([...abc, ...de, x])].sort())
    expect(engine.getPattern(p)!.member_fact_ids).toHaveLength(6)
  })

  it('récurrence écartée hors de la fenêtre : jamais reproposée quand le sujet revient', () => {
    for (const w of ['delta', 'echo', 'foxtrot', 'golf', 'hotel']) fact(`alpha bravo charlie ${w}`)
    const engine = new PatternEngine({ store })
    const d = engine.detect({ minOccurrences: 3 })
    expect(d.created).toBe(1)
    engine.dismiss(d.proposed[0]!.id)
    // 20 faits sans rapport entre eux (2 mots communs sur 8 : Jaccard 0,25).
    const word = (n: number): string => `mot${String.fromCharCode(97 + (n % 26), 97 + (Math.floor(n / 26) % 26))}`
    for (let i = 0; i < 20; i++) fact(`note numero ${word(i)} ${word(i + 100)} ${word(i + 200)}`)
    for (const w of ['india', 'juliet', 'kilo']) fact(`alpha bravo charlie ${w}`)
    // Fenêtre de 20 : les 3 retours du sujet et 17 notes. Les 5 membres de la
    // récurrence écartée sont hors fenêtre mais candidats : le groupe les
    // reprend par similarité, la récurrence écartée est reconnue et sautée.
    // Avant : created = 1, « alpha bravo charlie » reproposé à l'écran.
    const res = engine.detect({ minOccurrences: 3, maxCandidates: 20 })
    expect(res.created).toBe(0)
    expect(res.skippedDismissed).toBe(1)
    expect(res.proposed).toHaveLength(0)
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
