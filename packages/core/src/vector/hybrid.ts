/**
 * Recherche hybride FTS + vectoriel (spec §10) — fusion RRF.
 *
 * RÈGLE ABSOLUE : le vectoriel ne contourne JAMAIS les permissions. Les ids
 * remontés par le KNN repassent par les MÊMES pré-filtres SQL que le FTS
 * (superseded / lifecycle / sensibilité / scopes autorisés) via une jointure
 * sur facts. Sans extension vec ou sans vecteur de requête → résultat = FTS
 * seul, identique à searchFacts.
 */
import type { ContentStore, FtsHit, FtsSearchOptions, FactRow } from '../storage/content.js'
import { isVecAvailable, knn } from './vec-table.js'

export interface HybridSearchOptions extends FtsSearchOptions {
  /** Vecteur de la requête (même modèle que l'index !) ; absent = FTS seul. */
  queryVector?: Float32Array
  /** Modèle qui a produit `queryVector` — OBLIGATOIRE avec lui : l'index est par (modèle, dimensions). */
  model?: string
  dimensions?: number
  /**
   * Distance au-delà de laquelle un voisin du KNN ne compte plus « trouvé par
   * le sens ». Absent : la borne du modèle (`maxMeaningDistanceFor`), ou
   * aucune borne pour un modèle non calibré.
   */
  maxMeaningDistance?: number
}

const RRF_K = 60

/**
 * Borne de distance du sens, par modèle d'embeddings. Le KNN rend toujours ses
 * `limit × 2` plus proches voisins : dans une petite base (base partagée de
 * quelques faits), le plus proche est au rang vectoriel 1 même s'il n'a aucun
 * rapport, et la fusion RRF lui donne autant qu'au vrai fait d'une grosse
 * base. Un fait qui ne partageait qu'un mot courant passait ainsi devant le
 * bon souvenir.
 *
 * Distance L2 de sqlite-vec entre vecteurs normés : d = √(2 − 2·cos), donc
 * 1,0 correspond à un cosinus de 0,5. Pour bge-m3, mesuré sur un jeu de 25
 * requêtes jugées : les bons souvenirs sont vers 0,9, les intrus vers 1,1 ;
 * avec 1,0, 21/25 requêtes ont le bon souvenir en 1re place contre 18/25 sans
 * borne, et le taux de hors-sujet du top 3 passe de 40 % à environ 20 %. Un
 * autre modèle n'a pas la même échelle de distances : sans calibrage, pas de
 * borne (comportement d'avant).
 */
const MAX_MEANING_DISTANCE_BY_MODEL: Readonly<Record<string, number>> = { 'bge-m3': 1.0 }

/** Borne du modèle, suffixe d'étiquette retiré (`bge-m3:latest` → `bge-m3`) ; undefined si le modèle n'est pas calibré. */
export function maxMeaningDistanceFor(model: string | undefined): number | undefined {
  if (!model) return undefined
  return MAX_MEANING_DISTANCE_BY_MODEL[model.split(':')[0]!]
}

/**
 * Le KNN renvoie toujours ses `limit × 2` plus proches voisins, même lointains :
 * dans une petite base, TOUT fait serait « trouvé par le sens ». Pour un fait
 * déjà trouvé par les mots, on ne compte le sens comme raison que s'il est dans
 * les premiers rangs vectoriels.
 */
const MEANING_TOP_RANK = 10

/**
 * Requête de re-filtrage des candidats du KNN : les faits de `ids` que le rappel
 * a le droit de rendre (mêmes clauses que searchFacts).
 *
 * Le « + » devant superseded, lifecycle_state et scope_id interdit à SQLite de
 * passer par leurs index : sans statistiques (ANALYZE jamais lancé), il
 * préférait idx_facts_lifecycle et parcourait TOUS les faits actifs pour une
 * centaine d'ids. Mesuré sur une base d'environ 22 000 faits actifs : 17,7 ms en
 * médiane et jusqu'à 23,5 s sous bridage disque, contre 0,27 ms par la clé
 * primaire (id=?). Les conditions sont les mêmes, les lignes rendues aussi.
 */
export function allowedFactsQuery(
  ids: string[],
  opts: Pick<FtsSearchOptions, 'includeDormant' | 'maxSensitivity' | 'scopeIds'>,
): { sql: string; params: unknown[] } {
  const lifecycleStates = opts.includeDormant ? ['active', 'dormant'] : ['active']
  const maxSens = opts.maxSensitivity ?? 'normal'
  const sensRank = maxSens === 'critical' ? 2 : maxSens === 'sensitive' ? 1 : 0

  const conditions = [
    `f.id IN (${ids.map(() => '?').join(',')})`,
    `+f.superseded = 0`,
    `+f.lifecycle_state IN (${lifecycleStates.map(() => '?').join(',')})`,
    `(CASE f.sensitivity WHEN 'normal' THEN 0 WHEN 'sensitive' THEN 1 ELSE 2 END) <= ?`,
  ]
  const params: unknown[] = [...ids, ...lifecycleStates, sensRank]
  if (opts.scopeIds && opts.scopeIds.length > 0) {
    conditions.push(`+f.scope_id IN (${opts.scopeIds.map(() => '?').join(',')})`)
    params.push(...opts.scopeIds)
  }
  return { sql: `SELECT f.* FROM facts f WHERE ${conditions.join(' AND ')}`, params }
}

export function hybridSearchFacts(store: ContentStore, query: string, opts: HybridSearchOptions = {}): FtsHit[] {
  const ftsHits = store.searchFacts(query, opts)

  const vector = opts.queryVector
  if (!vector) return ftsHits
  // Un KNN sans modèle nommé irait chercher dans un index anonyme — c'est
  // exactement le mélange d'espaces que le nommage par modèle interdit.
  if (!opts.model) throw new Error('hybridSearchFacts : queryVector fourni sans modèle — index vectoriel par (modèle, dimensions)')
  if (!isVecAvailable(store.db)) return ftsHits
  const dimensions = opts.dimensions ?? vector.length

  const limit = opts.limit ?? 50
  const knnHits = knn(store.db, { model: opts.model, dimensions }, vector, limit * 2)
  // Test sur les voisins BRUTS, avant la borne : une base dont tous les voisins
  // sont lointains passe quand même par la fusion ci-dessous (pertinence
  // texte ≤ 0,5), au lieu de rendre la pertinence plein texte brute (jusqu'à
  // 1), qui la ferait passer devant les bases où le sens a vraiment répondu.
  if (knnHits.length === 0) return ftsHits

  // Re-filtrage permissions des candidats vectoriels (mêmes clauses que searchFacts)
  const allowed = allowedFactsQuery(knnHits.map(h => h.fact_id), opts)
  const allowedRows = store.db.prepare(allowed.sql).all(...allowed.params) as FactRow[]
  const allowedById = new Map(allowedRows.map(r => [r.id, r]))

  // Fusion RRF : score(d) = Σ 1/(k + rang) par branche, ramené ~0..1 par ×k/2
  const scores = new Map<string, { row: FactRow; score: number }>()
  // On GARDE la pertinence lexicale par couverture (searchFacts, content.ts) :
  // le RRF pur ne classe que par RANG et écrase la magnitude lexicale, ce qui
  // enterre les faits qui couvrent BEAUCOUP de termes de la requête derrière des
  // faits génériques ne partageant qu'un mot fréquent. On la ré-injecte plus bas.
  const lexRelById = new Map<string, number>()
  ftsHits.forEach((hit, rank) => {
    lexRelById.set(hit.row.id, hit.relevance)
    scores.set(hit.row.id, { row: hit.row, score: (RRF_K / 2) * (1 / (RRF_K + rank + 1)) })
  })
  const vecRankById = new Map<string, number>()
  let vecRank = 0
  const maxDistance = opts.maxMeaningDistance ?? maxMeaningDistanceFor(opts.model)
  for (const hit of knnHits) {
    // Voisins triés par distance croissante (knn, ORDER BY distance) : le
    // premier trop loin clôt la branche du sens pour cette base.
    if (maxDistance !== undefined && hit.distance > maxDistance) break
    const row = allowedById.get(hit.fact_id)
    if (!row) continue // bloqué par permissions — le vectoriel ne les contourne pas
    const inc = (RRF_K / 2) * (1 / (RRF_K + vecRank + 1))
    vecRankById.set(row.id, vecRank)
    vecRank++
    const existing = scores.get(row.id)
    if (existing) existing.score += inc
    else scores.set(row.id, { row, score: inc })
  }

  // Pertinence finale = fusion RRF (rang) MODULÉE par la couverture lexicale
  // (magnitude). Un fait qui couvre tous les termes de la requête garde ~100 %
  // de son RRF ; un hit purement vectoriel (aucun terme lexical) tombe à 40 %,
  // sans disparaître. Corrige l'enfouissement des règles très spécifiques.
  return [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(s => {
      const rrf = Math.min(1, s.score)
      const lex = lexRelById.get(s.row.id) ?? 0
      const byText = lexRelById.has(s.row.id)
      const rank = vecRankById.get(s.row.id)
      const byMeaning = rank !== undefined && (!byText || rank < MEANING_TOP_RANK)
      const via: FtsHit['via'] = byText ? (byMeaning ? 'both' : 'text') : 'meaning'
      return { row: s.row, relevance: rrf * (0.4 + 0.6 * lex), via }
    })
}
