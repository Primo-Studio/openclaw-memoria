/**
 * Carte des souvenirs (T28) : lecture/écriture des positions 2D en cache et
 * calcul des fils d'un souvenir. Le calcul lui-même est dans projection.ts.
 *
 * Les positions vivent dans chaque base de contenu (table `fact_projection`),
 * mais elles sortent d'UN SEUL calcul sur toutes les bases : tous les agents
 * partagent le même espace, on peut donc les superposer sur une carte.
 */
import type { ContentStore } from '../storage/content.js'
import { bufferToVector, nowISO } from '../util.js'
import { knn, type VecIndexKey } from '../vector/vec-table.js'

/** Longueur maximale du texte renvoyé avec chaque point (le détail vient au clic). */
const LABEL_MAX = 160

export interface MemoryMapSource {
  store: ContentStore
  /** assistant_instance_id, ou `shared:<id du scope>` pour une base partagée (unique par base). */
  agent: string
}

export interface MemoryMapPoint {
  id: string
  x: number
  y: number
  label: string
  category: string
  agent: string
  created_at: string
  recall_count: number
  pinned: boolean
  /** Thème principal du souvenir (le plus fourni s'il en a plusieurs) : sert à nommer les zones de la carte. */
  topic?: string
}

export interface MemoryMapAgent {
  id: string
  /** Type d'assistant (`claude-code`, `codex`…) ou `shared`. */
  type: string
  /** Nom d'affichage : nom de l'agent, ou nom du scope partagé. */
  name: string
  /** Base partagée : type de l'espace (`user`, `org`, `client`, `project`…), pour un libellé lisible. */
  scope_type?: string
  /** Souvenirs placés. Peut valoir 0 : la liste contient TOUTES les sources, pour des couleurs stables. */
  points: number
  /** Souvenirs actifs absents de la carte (pas encore calculés, ou sans vecteur). */
  unplaced: number
}

export interface MemoryMap {
  /**
   * `no-embeddings` : aucun moteur de vecteurs configuré, la carte est impossible.
   * `error` : le dernier calcul a échoué (message dans `error`). Les points du
   * calcul précédent, s'il y en a, sont quand même renvoyés. L'écran ne doit
   * pas redemander en boucle : un nouveau calcul part d'un clic, ou tout seul
   * quand les données ont changé ET qu'un délai minimal est passé depuis l'échec.
   */
  status: 'ready' | 'computing' | 'empty' | 'no-embeddings' | 'error'
  /** Message du dernier calcul en échec (seulement avec `status: 'error'`). */
  error?: string
  model: string | null
  computed_at: string | null
  points: MemoryMapPoint[]
  agents: MemoryMapAgent[]
  unplaced: number
}

export interface MemoryMapLinks {
  id: string
  content: string
  category: string
  agent: string
  created_at: string
  recall_count: number
  entities: string[]
  /** Voisins par le SENS (vecteurs), du plus proche au plus lointain. */
  neighbours: Array<{ id: string; similarity: number }>
  /** Souvenirs qui partagent une entité (personne, outil, projet…) avec celui-ci. */
  related: Array<{ id: string; via: string }>
}

const ACTIVE = "f.superseded = 0 AND f.lifecycle_state = 'active'"

/** Voisins par le sens renvoyés pour un souvenir. */
const NEIGHBOURS = 6
/** Voisins demandés à l'index de chaque base AVANT le filtre des faits actifs (premier essai). */
const NEIGHBOUR_CANDIDATES = 40
/** Plafond de la demande élargie (40, 160, 640, 2 560) : sous la limite de l'index (4 096). */
const NEIGHBOUR_CANDIDATES_MAX = 2560

/**
 * Points placés d'une base, lus par pages de MAP_POINT_PAGE_ROWS avec la main
 * rendue entre deux : la plus grosse base (22 000 points) bloquait le daemon
 * jusqu'à 570 ms d'un seul tenant quand elle n'était pas en mémoire.
 */
export async function readMapPoints(source: MemoryMapSource, model: string, opts: { pageRows?: number } = {}): Promise<MemoryMapPoint[]> {
  const pageRows = Math.max(1, opts.pageRows ?? MAP_POINT_PAGE_ROWS)
  const page = source.store.db.prepare(
    `SELECT p.rowid AS rid, f.id, p.x, p.y, f.fact, f.category, f.created_at, f.recall_count, f.pinned,
            (SELECT ft.topic_id FROM fact_topics ft WHERE ft.fact_id = f.id LIMIT 1) AS topic_id
     FROM fact_projection p CROSS JOIN facts f ON f.id = p.fact_id
     WHERE p.model = ? AND p.rowid > ? AND ${ACTIVE}
     ORDER BY p.rowid LIMIT ?`,
  )
  // Noms des thèmes lus UNE fois (quelques milliers de lignes) : une jointure
  // par point multipliait le temps de lecture par 13 (mesuré le 21/12/2026).
  const topicNames = new Map(
    (source.store.db.prepare('SELECT id, name FROM topics').all() as Array<{ id: string; name: string }>).map(t => [t.id, t.name]),
  )
  // CROSS JOIN : force la lecture dans l'ordre des positions. Avec un JOIN
  // simple, SQLite partait des faits actifs et triait les 22 000 à chaque page.
  const out: MemoryMapPoint[] = []
  let after = -1
  for (let first = true; ; first = false) {
    if (!first) await yieldToLoop()
    const rows = page.all(model, after, pageRows) as Array<{
      rid: number
      id: string
      x: number
      y: number
      fact: string
      category: string
      created_at: string
      recall_count: number
      pinned: number
      topic_id: string | null
    }>
    for (const r of rows) {
      out.push({
        id: r.id,
        x: r.x,
        y: r.y,
        label: r.fact.length > LABEL_MAX ? `${r.fact.slice(0, LABEL_MAX - 1)}…` : r.fact,
        category: r.category,
        agent: source.agent,
        created_at: r.created_at,
        recall_count: r.recall_count,
        pinned: r.pinned === 1,
        ...(r.topic_id && topicNames.has(r.topic_id) ? { topic: topicNames.get(r.topic_id)! } : {}),
      })
    }
    if (rows.length < pageRows) break
    after = rows[rows.length - 1]!.rid
  }
  return out
}

/** Souvenirs actifs sans position pour ce modèle. */
export function countUnplaced(source: MemoryMapSource, model: string): number {
  const r = source.store.db
    .prepare(
      `SELECT COUNT(*) AS c FROM facts f
       WHERE ${ACTIVE} AND NOT EXISTS (SELECT 1 FROM fact_projection p WHERE p.fact_id = f.id AND p.model = ?)`,
    )
    .get(model) as { c: number }
  return r.c
}

/** Parmi les non placés, ceux qui ONT un vecteur : un recalcul les placerait. */
export function countPlaceable(source: MemoryMapSource, key: VecIndexKey): number {
  const r = source.store.db
    .prepare(
      `SELECT COUNT(*) AS c FROM facts f
       JOIN embeddings e ON e.owner_type = 'fact' AND e.owner_id = f.id AND e.model = ? AND e.dimensions = ?
       WHERE ${ACTIVE} AND NOT EXISTS (SELECT 1 FROM fact_projection p WHERE p.fact_id = f.id AND p.model = ?)`,
    )
    .get(key.model, key.dimensions, key.model) as { c: number }
  return r.c
}

export function lastComputedAt(source: MemoryMapSource, model: string): string | null {
  const r = source.store.db.prepare('SELECT MAX(computed_at) AS t FROM fact_projection WHERE model = ?').get(model) as {
    t: string | null
  }
  return r.t
}

/** Souvenirs actifs qui ont un vecteur pour ce modèle, placés ou non. */
export function countVectors(source: MemoryMapSource, key: VecIndexKey): number {
  const r = source.store.db
    .prepare(
      `SELECT COUNT(*) AS c FROM facts f
       JOIN embeddings e ON e.owner_type = 'fact' AND e.owner_id = f.id AND e.model = ? AND e.dimensions = ?
       WHERE ${ACTIVE}`,
    )
    .get(key.model, key.dimensions) as { c: number }
  return r.c
}

export interface CollectedVectors {
  /** Pour chaque ligne de `flat` : la source (index) et l'id du fait. */
  owners: Array<{ source: number; id: string }>
  flat: Float32Array
  n: number
  /**
   * Vecteurs lus, y compris ceux écartés (valeur non finie, mauvaise taille).
   * Même grandeur que la somme des `countVectors` : sert à savoir si les
   * données ont changé depuis ce calcul.
   */
  candidates: number
}

/**
 * Lignes lues (ou écrites) d'un seul tenant, sans rendre la main. Mesuré le
 * 20/12/2026 sur une copie de la plus grosse base (22 000 vecteurs de 1 024
 * dimensions) : lue d'un bloc, elle figeait le daemon 260 à 390 ms sur un Mac
 * peu chargé, et bien plus quand le Mac est saturé.
 */
export const MAP_PAGE_ROWS = 2000
/**
 * Vecteurs lus d'un seul tenant (4 Ko chacun en 1 024 dimensions, donc 2 Mo
 * par page). Base froide (pas en mémoire), 2 000 vecteurs d'un coup
 * bloquaient le daemon plus d'une seconde le 20/12/2026.
 */
export const MAP_VECTOR_PAGE_ROWS = 500
/**
 * Points de la carte lus d'un seul tenant (texte court, ~200 octets chacun).
 * 1 000 et non 2 000 : base froide, la première page bloquait près de 0,8 s.
 */
export const MAP_POINT_PAGE_ROWS = 1000

const yieldToLoop = (): Promise<void> => new Promise<void>(resolve => setImmediate(resolve))

function isFiniteVector(vec: Float32Array): boolean {
  for (let i = 0; i < vec.length; i++) if (!Number.isFinite(vec[i]!)) return false
  return true
}

/**
 * Vecteurs de tous les souvenirs actifs de toutes les sources, à plat.
 * Lus par pages de MAP_VECTOR_PAGE_ROWS (ordre des lignes de l'index, stable d'un
 * calcul à l'autre), avec la main rendue entre deux pages : le daemon
 * continue de répondre pendant la collecte (ticket #27). Les vecteurs vont
 * directement dans un seul tableau, dimensionné d'après un premier compte :
 * pas de copie intermédiaire qui doublerait la mémoire.
 */
export async function collectVectors(
  sources: MemoryMapSource[],
  key: VecIndexKey,
  opts: { pageRows?: number; onPage?: () => void } = {},
): Promise<CollectedVectors> {
  const pageRows = Math.max(1, opts.pageRows ?? MAP_VECTOR_PAGE_ROWS)
  const owners: CollectedVectors['owners'] = []
  let expected = 0
  for (const source of sources) expected += countVectors(source, key)
  let flat = new Float32Array(Math.max(1, expected) * key.dimensions)
  let n = 0
  let candidates = 0
  for (const [index, source] of sources.entries()) {
    const page = source.store.db.prepare(
      `SELECT e.rowid AS rid, e.owner_id AS id, e.vector AS vector FROM embeddings e JOIN facts f ON f.id = e.owner_id
       WHERE e.owner_type = 'fact' AND e.model = ? AND e.dimensions = ? AND e.rowid > ? AND ${ACTIVE}
       ORDER BY e.rowid LIMIT ?`,
    )
    let after = -1
    for (;;) {
      await yieldToLoop()
      const rows = page.all(key.model, key.dimensions, after, pageRows) as Array<{ rid: number; id: string; vector: Buffer }>
      opts.onPage?.()
      if (rows.length === 0) break
      after = rows[rows.length - 1]!.rid
      candidates += rows.length
      for (const row of rows) {
        const vec = bufferToVector(row.vector)
        // Une seule valeur NaN ou infinie fait échouer tout le calcul (débordement
        // de pile dans la projection) : ce souvenir reste « pas encore placé ».
        if (vec.length !== key.dimensions || !isFiniteVector(vec)) continue
        if ((n + 1) * key.dimensions > flat.length) {
          // Des souvenirs sont arrivés depuis le premier compte : on agrandit.
          const bigger = new Float32Array(Math.max(flat.length * 2, (n + 1) * key.dimensions))
          bigger.set(flat)
          flat = bigger
        }
        flat.set(vec, n * key.dimensions)
        owners.push({ source: index, id: row.id })
        n++
      }
      if (rows.length < pageRows) break
    }
  }
  // Tableau exact (le worker ou le processus de calcul vérifie n × dim) ; une
  // vue suffit quand rien n'a été écarté, sinon une copie à la bonne taille.
  const exact = flat.length === n * key.dimensions ? flat : flat.slice(0, n * key.dimensions)
  return { owners, flat: exact, n, candidates }
}

/**
 * Remplace TOUTES les positions d'une base par celles de ce calcul. Écrit par
 * paquets de MAP_PAGE_ROWS (une transaction chacun, la main rendue entre
 * deux) : 22 000 lignes d'un seul tenant figeaient le daemon, et plus encore
 * quand il fallait attendre le verrou d'écriture d'un import. Toutes les
 * lignes portent la même date ; les anciennes (autre date, ancien modèle)
 * partent à la fin. Un arrêt en cours de route laisse des dates mélangées :
 * memoryMap() le voit et relance un calcul complet.
 */
export async function writeProjection(
  source: MemoryMapSource,
  model: string,
  rows: Array<{ id: string; x: number; y: number }>,
  computedAt: string = nowISO(),
  opts: { pageRows?: number; onPage?: () => void; closed?: () => boolean } = {},
): Promise<void> {
  const pageRows = Math.max(1, opts.pageRows ?? MAP_PAGE_ROWS)
  const db = source.store.db
  const insert = db.prepare('INSERT OR REPLACE INTO fact_projection (fact_id, model, x, y, computed_at) VALUES (?, ?, ?, ?, ?)')
  const writePage = db.transaction((page: Array<{ id: string; x: number; y: number }>) => {
    for (const r of page) insert.run(r.id, model, r.x, r.y, computedAt)
  })
  for (let start = 0; start < rows.length; start += pageRows) {
    if (start > 0) await yieldToLoop()
    if (opts.closed?.()) return
    writePage(rows.slice(start, start + pageRows))
    opts.onPage?.()
  }
  // Les positions d'un ancien modèle ou d'un ancien calcul ne servent plus à
  // rien, et rien d'autre ne les supprimerait.
  db.prepare('DELETE FROM fact_projection WHERE model <> ? OR computed_at <> ?').run(model, computedAt)
}

/** Les fils d'un souvenir : voisins par le sens (toutes sources) + entités partagées (sa base). */
export function mapLinks(sources: MemoryMapSource[], key: VecIndexKey, factId: string): MemoryMapLinks | null {
  for (const source of sources) {
    const db = source.store.db
    const fact = db
      // Un fait remplacé ou dormant n'est pas sur la carte : son texte ne sort pas non plus ici.
      .prepare(`SELECT f.id, f.fact, f.category, f.created_at, f.recall_count FROM facts f WHERE f.id = ? AND ${ACTIVE}`)
      .get(factId) as { id: string; fact: string; category: string; created_at: string; recall_count: number } | undefined
    if (!fact) continue

    const entities = (
      db
        .prepare(
          `SELECT e.name FROM fact_entities fe JOIN entities e ON e.id = fe.entity_id
           WHERE fe.fact_id = ? ORDER BY e.mention_count ASC LIMIT 8`,
        )
        .all(factId) as Array<{ name: string }>
    ).map(r => r.name)

    // Entités RARES d'abord : une entité citée partout (« README », une date)
    // relie tout à tout et n'apprend rien.
    const related = db
      .prepare(
        `SELECT fe2.fact_id AS id, e.name AS via FROM fact_entities fe1
         JOIN fact_entities fe2 ON fe2.entity_id = fe1.entity_id AND fe2.fact_id != fe1.fact_id
         JOIN entities e ON e.id = fe1.entity_id
         JOIN facts f ON f.id = fe2.fact_id
         WHERE fe1.fact_id = ? AND ${ACTIVE}
         ORDER BY e.mention_count ASC LIMIT 8`,
      )
      .all(factId) as Array<{ id: string; via: string }>

    const neighbours: MemoryMapLinks['neighbours'] = []
    const own = db
      .prepare("SELECT vector FROM embeddings WHERE owner_type = 'fact' AND owner_id = ? AND model = ? AND dimensions = ?")
      .get(factId, key.model, key.dimensions) as { vector: Buffer } | undefined
    if (own) {
      const query = new Float32Array(bufferToVector(own.vector))
      const hits: Array<{ id: string; distance: number }> = []
      for (const other of sources) {
        // L'index de vecteurs garde les faits remplacés ou dormants (ils n'en
        // sortent qu'à l'effacement définitif) : on demande large, puis on ne
        // garde que les faits actifs, les seuls présents sur la carte. Un
        // souvenir entouré d'un gros lot de dormants (import de quasi-doublons)
        // n'aurait sinon aucun voisin : on redemande plus large, avec un plafond.
        let kept: Array<{ id: string; distance: number }> = []
        for (let k = NEIGHBOUR_CANDIDATES; ; k *= 4) {
          const raw = knn(other.store.db, key, query, k)
          const found = raw.filter(hit => hit.fact_id !== factId)
          const active = new Set(
            found.length === 0
              ? []
              : (
                  other.store.db
                    .prepare(`SELECT f.id FROM facts f WHERE f.id IN (${found.map(() => '?').join(',')}) AND ${ACTIVE}`)
                    .all(...found.map(hit => hit.fact_id)) as Array<{ id: string }>
                ).map(r => r.id),
          )
          kept = found.filter(hit => active.has(hit.fact_id)).map(hit => ({ id: hit.fact_id, distance: hit.distance }))
          // Assez de voisins, index épuisé (moins de k lignes), ou plafond atteint.
          if (kept.length >= NEIGHBOURS || raw.length < k || k >= NEIGHBOUR_CANDIDATES_MAX) break
        }
        hits.push(...kept)
      }
      hits.sort((a, b) => a.distance - b.distance)
      for (const hit of hits.slice(0, NEIGHBOURS)) {
        // Vecteurs unitaires, distance L2 : similarité cosinus = 1 - d²/2.
        const similarity = Math.max(0, Math.min(1, 1 - (hit.distance * hit.distance) / 2))
        neighbours.push({ id: hit.id, similarity: Math.round(similarity * 1000) / 1000 })
      }
    }

    return {
      id: fact.id,
      content: fact.fact,
      category: fact.category,
      agent: source.agent,
      created_at: fact.created_at,
      recall_count: fact.recall_count,
      entities,
      neighbours,
      related,
    }
  }
  return null
}
