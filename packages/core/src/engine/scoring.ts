/**
 * Scoring GLOBAL du recall (spec §6.1, étape 3) :
 *   score = pertinence^1,8 × récence × confiance × historique × lifecycle
 *           × BOOST(active_context) × procédure × épingle
 *   historique = √(usage × poids des retours)
 * Le boost de contexte est une PERTINENCE, jamais une permission — le filtre
 * dur d'exclusion s'applique AVANT (pré-filtre SQL + filtre client).
 */
import type { ActiveContext } from '../types.js'
import type { FactRow } from '../storage/content.js'

export interface ScoreParts {
  relevance: number
  recency: number
  confidence: number
  /** Usage réel brut (retours « useful »), avant compression. */
  usage: number
  /** Historique compressé : √(usage × poids des retours), entre √0,3 et √(1,3 × 1,6). */
  history: number
  lifecycle: number
  /**
   * Ancien bonus « chaud » (dernier accès), retiré : toujours 1 (0 si
   * expiré). Gardé pour les lecteurs de ScoreParts.
   */
  hot: number
  /** Contexte × procédure (le poids des retours est dans `history`). */
  boost: number
  total: number
}

const RECENCY_HALF_LIFE_DAYS = 90
const RECENCY_FLOOR = 0.15
const RELEVANCE_EXPONENT = 1.8 // la pertinence doit dominer les modulateurs
const USAGE_COEF = 0.12 // pente du bonus d'usage (log)
const USAGE_MAX = 1.3 // plafond du bonus d'usage (anti auto-renforcement)
const PROCEDURE_BOOST = 1.25 // sur une requête impérative, une procédure/how-to prime

/**
 * Requête « impérative / how-to » : l'utilisateur cherche QUOI FAIRE, pas un
 * simple fait. On booste alors les souvenirs de type procédure. Heuristique
 * légère multilingue (FR/EN) — mots d'action et interrogatifs de procédure.
 */
const PROCEDURAL_MARKERS =
  /\b(comment|commen|faut|dois|fermer|ferme|cliqu|ouvrir|ouvre|remplir|saisir|étape|etape|procédure|procedure|comment faire|how|close|click|open|fill|step|should i|proc[eé]der)\b/i

export function isProceduralQuery(query: string): boolean {
  return PROCEDURAL_MARKERS.test(query)
}

/** Bonus d'épinglage : franc, mais toujours borné (pas de score infini). */
const PINNED_BOOST = 1.8

export function scoreFact(
  row: FactRow,
  relevance: number,
  context: ActiveContext | undefined,
  now: number,
  proceduralQuery = false,
): ScoreParts {
  // EXPIRATION : un souvenir périmé disparaît du recall aussi sûrement qu'un
  // supersédé. On ne le supprime pas — l'utilisateur a demandé qu'il cesse
  // d'être RAPPELÉ, pas qu'il soit détruit.
  if (row.expires_at && Date.parse(row.expires_at) <= now) {
    return { relevance, recency: 0, confidence: 0, usage: 0, history: 0, lifecycle: 0, hot: 0, boost: 0, total: 0 }
  }
  const ageDays = Math.max(0, (now - Date.parse(row.created_at)) / 86_400_000)
  const recency = Math.max(RECENCY_FLOOR, Math.exp((-Math.LN2 * ageDays) / RECENCY_HALF_LIFE_DAYS))
  const confidence = clamp(row.confidence, 0.05, 1)
  // USAGE RÉEL SEULEMENT, PLAFONNÉ : used_count vient des retours « useful »
  // (memoria_feedback). recall_count n'en fait plus partie : touchFacts
  // l'incrémente pour TOUT fait rendu, si bien qu'un fait rappelé souvent
  // (à tort ou à raison) montait encore, et le riche s'enrichissait.
  const usage = Math.min(USAGE_MAX, 1 + Math.log1p(row.used_count) * USAGE_COEF)
  const lifecycle = row.lifecycle_state === 'active' ? 1 : row.lifecycle_state === 'dormant' ? 0.3 : 0

  // Plus de bonus « chaud » : last_accessed_at est écrit par chaque rappel,
  // pour tout fait rendu. Le bonus récompensait donc le simple fait d'avoir
  // été rendu, y compris par erreur (même boucle que recall_count).
  const hot = 1

  // BOOST de contexte PLAFONNÉ (audit QW4) : il ne doit jamais faire passer un
  // fait peu pertinent devant un fait très pertinent. Borne dure à ×2, et le
  // relevance_weight (feedback) reste un facteur SÉPARÉ et borné, pas un
  // multiplicateur du boost qui le ferait exploser.
  let boost = 1
  if (context) {
    if (context.project_id && row.project_id === context.project_id) boost *= 1.6
    if (context.client_org_id && row.client_org_id === context.client_org_id) boost *= 1.4
    if (context.org_id && row.org_id === context.org_id) boost *= 1.2
  }
  boost = Math.min(boost, 2)
  const weight = clamp(row.relevance_weight, 0.3, 1.6)
  // HISTORIQUE COMPRESSÉ : le poids des retours vaut pour TOUTES les requêtes,
  // pas seulement celle où le fait a servi. Sans compression, usage × poids
  // allait jusqu'à ×2,08 (×2,6 avec l'ancien « chaud ») et faisait passer un
  // fait bien noté mais peu pertinent devant le bon (cas du 21/12/2026 :
  // pertinence 0,431 contre 0,618). La racine le borne entre ×0,55 et ×1,44 :
  // il départage, il ne domine plus.
  const history = Math.sqrt(usage * weight)

  // BOOST PROCÉDURE : sur une requête impérative (« comment fermer… »), une
  // règle de type procédure/how-to est ce que l'agent doit appliquer → petit
  // avantage. Neutre (×1) sur les requêtes factuelles ou les faits non-procédure.
  const isProcedure = row.category === 'procedure' || row.fact_type === 'howto' || row.fact_type === 'procedure'
  const procedure = proceduralQuery && isProcedure ? PROCEDURE_BOOST : 1

  // La PERTINENCE domine (exposant) ; les autres facteurs modulent.
  // ÉPINGLÉ : l'utilisateur a explicitement dit « garde ça sous la main ».
  // Appliqué HORS du plafond de contexte (borné à ×2), sinon un épinglage
  // pourrait être annulé par un boost projet déjà au maximum.
  const pin = row.pinned ? PINNED_BOOST : 1
  const total =
    Math.pow(Math.max(relevance, 1e-6), RELEVANCE_EXPONENT) * recency * confidence * history * lifecycle * boost * procedure * pin
  return { relevance, recency, confidence, usage, history, lifecycle, hot, boost: boost * procedure, total }
}

/**
 * FILTRE DUR anti-fuite inter-clients (décision v2.1 #3) :
 * un fait rattaché à un client n'est visible QUE si l'active_context déclare
 * CE client. Pas de contexte client déclaré → données client masquées.
 * (Les scopes globaux user/org/privé restent accessibles si policy OK.)
 */
export function passesClientIsolation(row: Pick<FactRow, 'client_org_id'>, context: ActiveContext | undefined): boolean {
  if (!row.client_org_id) return true
  return context?.client_org_id === row.client_org_id
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}
