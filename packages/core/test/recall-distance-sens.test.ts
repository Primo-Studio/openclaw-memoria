/**
 * Non-régression du rappel du 21/12/2026, en données inventées.
 *
 * Le symptôme : dans une petite base partagée, le plus proche voisin
 * vectoriel est compté « trouvé par le sens » même quand il est loin, parce
 * que le KNN rend toujours ses voisins. Un fait qui ne partage avec la
 * requête qu'un mot courant, plus « est » et « les », y gagnait la même
 * fusion RRF que le vrai fait de la base privée, puis passait devant lui
 * grâce à son historique (rappels, dernier accès, poids des retours).
 *
 * Le modèle simulé s'appelle `bge-m3` : la borne de distance du sens est
 * choisie par modèle (hybrid.ts), et ce test doit passer par ce chemin réel.
 * Les vecteurs sont normés, la distance est la distance L2 de sqlite-vec :
 * d = √(2 − 2·cos).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria, isVecAvailable, knn, type EmbeddingProvider } from '../src/index.js'

const VEC_AVAILABLE = isVecAvailable(new Database(':memory:'))

const DIMS = 16
const QUERY = 'Quelle est la procédure de calibrage des capteurs thermiques dans les ateliers du nord'
/** Le vrai fait : trois mots rares de la requête (plus « des »). */
const VRAI = 'Le calibrage des capteurs thermiques se règle une fois par an'
/** L'intrus : un seul mot courant de la requête (« ateliers »), plus « est » et « les ». */
const INTRUS = "L'accès aux ateliers est réservé les jours ouvrés"
/** Distances visées, celles observées le 21/12 entre la requête et chacun des deux faits. */
const DIST_VRAI = 0.91
const DIST_INTRUS = 1.12

/** Vecteur normé à la distance L2 `d` de l'axe 0, penché vers l'axe `axis`. */
function atDistance(d: number, axis: number): Float32Array {
  const cos = 1 - (d * d) / 2
  const v = new Float32Array(DIMS)
  v[0] = cos
  v[axis] = Math.sqrt(1 - cos * cos)
  return v
}

/**
 * Fournisseur factice nommé comme le vrai modèle local. La requête est l'axe
 * 0 ; tout fait de remplissage est orthogonal (distance √2), donc loin.
 */
class NormedEmbedding implements EmbeddingProvider {
  readonly name = 'fake'
  readonly model = 'bge-m3'
  readonly dimensions = DIMS
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true)
  }
  embed(texts: string[]): Promise<Float32Array[]> {
    return Promise.resolve(texts.map(t => NormedEmbedding.vectorFor(t)))
  }
  static vectorFor(text: string): Float32Array {
    if (text === QUERY) return atDistance(0, 1)
    if (text === VRAI) return atDistance(DIST_VRAI, 1)
    if (text === INTRUS) return atDistance(DIST_INTRUS, 2)
    const v = new Float32Array(DIMS)
    v[3 + (text.length % (DIMS - 3))] = 1
    return v
  }
}

const DAY = 86_400_000

let root: string
let m: Memoria
let instance: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-distance-sens-'))
  m = Memoria.init({
    storageRoot: root,
    configPath: join(root, 'config.toml'),
    llm: { extraction: null, embeddings: new NormedEmbedding() },
    secretsVault: 'aes-vault',
  })
  instance = m.pairAssistant({ type: 'claude-code' }).assistant_instance_id
})

afterEach(() => {
  m.close()
  rmSync(root, { recursive: true, force: true })
})

describe('cas du 21/12 : un voisin lointain d’une petite base ne passe plus devant le vrai fait', () => {
  it.skipIf(!VEC_AVAILABLE)('le vrai fait sort 1er ; l’intrus n’est ni 1er ni étiqueté « meaning »', async () => {
    const now = Date.now()
    // Base privée : environ 200 faits de remplissage (certains partagent les
    // mots vides de la requête, comme dans une vraie base), plus le vrai fait,
    // froid et vieux d'un mois (récence ≈ 0,77).
    const vrai = m.storeFact({ instance, content: VRAI, confidence: 1 })
    const privee = m['openContent'](m.paths.assistantDb(instance))
    for (let i = 0; i < 200; i++) {
      const fact =
        i % 3 === 0
          ? `La salle ${i} est prise les mardis pour la réunion d'équipe`
          : i % 3 === 1
            ? `Le carnet ${i} range des notes sur la cuisine du dimanche`
            : `Rendez-vous ${i} avec le fournisseur de papier au bureau`
      privee.insertFact({ fact, scope_id: vrai.scope_id, assistant_instance_id: instance })
    }
    privee.db
      .prepare('UPDATE facts SET created_at = ?, last_accessed_at = NULL, recall_count = 0, used_count = 0, relevance_weight = 1 WHERE id = ?')
      .run(new Date(now - 34 * DAY).toISOString(), vrai.id)

    // Petite base partagée `user` : l'intrus, récent, « chaud », souvent
    // rappelé et bien noté par les retours ; deux autres faits sans rapport.
    const intrus = m.storeFact({ instance, scope: 'user', content: INTRUS, confidence: 0.8 })
    m.storeFact({ instance, scope: 'user', content: 'Le studio préfère les écrans mats' })
    m.storeFact({ instance, scope: 'user', content: 'Les factures partent le premier lundi du mois' })
    const user = m['openContent'](m.paths.sharedDb('user'))
    user.db
      .prepare(
        'UPDATE facts SET created_at = ?, last_accessed_at = ?, recall_count = 17, used_count = 3, relevance_weight = 1.525, confidence = 0.8 WHERE id = ?',
      )
      .run(new Date(now - 4 * DAY).toISOString(), new Date(now).toISOString(), intrus.id)

    await m.indexEmbeddings(instance)

    // Ce que le test simule : le vrai fait est le plus proche voisin de la
    // base privée à ≈ 0,91, l'intrus celui de la base `user` à ≈ 1,12.
    const key = { model: 'bge-m3', dimensions: DIMS }
    const q = NormedEmbedding.vectorFor(QUERY)
    const nearPrivate = knn(privee.db, key, q, 3)
    expect(nearPrivate[0]!.fact_id).toBe(vrai.id)
    expect(nearPrivate[0]!.distance).toBeCloseTo(DIST_VRAI, 3)
    const nearUser = knn(user.db, key, q, 3)
    expect(nearUser[0]!.fact_id).toBe(intrus.id)
    expect(nearUser[0]!.distance).toBeCloseTo(DIST_INTRUS, 3)

    const r = await m.recallSemantic({ instance, query: QUERY, preview: true, cutoff: 0, limit: 20 })
    const ids = r.items.map(i => i.id)
    expect(ids[0]).toBe(vrai.id)
    const rendu = r.items.find(i => i.id === intrus.id)
    // Toujours rendu (il partage des mots) : on vérifie son étiquette, pas seulement son absence.
    expect(rendu).toBeDefined()
    expect(ids.indexOf(intrus.id)).toBeGreaterThan(0)
    expect(rendu!.matched_by).not.toContain('meaning')
  })
})
