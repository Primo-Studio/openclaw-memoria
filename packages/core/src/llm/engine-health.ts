/**
 * État de santé des moteurs d'IA (vecteurs et extraction), tenu EN MÉMOIRE.
 *
 * Pourquoi : un compte cloud sans crédit a fait échouer chaque appel pendant
 * huit jours sans que personne le sache. Le rappel retombait sur le plein texte
 * avec un simple avertissement dans le journal du service, l'indexation
 * différée échouait en silence et l'import produisait 0 fait. Les réponses
 * avaient l'air normales : aucun agent n'a prévenu l'utilisateur.
 *
 * Ce module observe chaque appel réel au fournisseur (enveloppe posée dans
 * `Memoria.ensureProfile`, SOUS la garde sensible : un refus de la garde n'est
 * pas une panne et ne passe jamais ici) et retient, par rôle :
 *  - le dernier succès et le dernier échec ;
 *  - la panne en cours : cause lisible, depuis quand, nombre d'échecs d'affilée.
 * Une panne se lève au premier succès suivant.
 *
 * Jamais de message brut d'erreur ici : une réponse 401 peut recopier un
 * fragment de clé, une réponse 400 un extrait du texte envoyé. Seuls sortent
 * un code de cause, la classe courte de `classifyLlmError` et des dates.
 */
import type { EngineDegraded, EngineFailureCause, EngineRole } from '../types.js'
import { classifyLlmError, isCloudProvider } from './cloud-audit.js'
import {
  completeDetailed,
  embedDetailed,
  isEnginesBenchedError,
  isSensitiveContentError,
  isSubscriptionReserveError,
  type CompleteOptions,
  type CompletionResult,
  type EmbeddingProvider,
  type EmbeddingResult,
  type LlmProvider,
} from './provider.js'

/**
 * Tous les textes montrés (agents, notification, interface) : une seule table.
 * Contrainte du veilleur (`scripts/watchdog.sh`, bash sans jq) : aucun
 * guillemet droit, aucune barre oblique inverse, aucun retour à la ligne.
 */
export const ENGINE_TEXTS = {
  cause: {
    credit_exhausted: 'crédit du fournisseur épuisé',
    key_refused: 'clé du fournisseur refusée ou absente',
    reserve_reached: 'plafond de l’abonnement atteint',
    unreachable: 'fournisseur injoignable',
    other: 'erreur du fournisseur',
  },
  /** Ce qui est coupé, du point de vue de l'utilisateur. */
  service: {
    embeddings: 'recherche par le sens',
    extraction: 'extraction des souvenirs',
  },
  /** Notification à l'utilisateur (veilleur). */
  alert: (service: string, reason: string, since: string): string => `Memoria : ${service} coupée, ${reason} depuis ${since}.`,
  /** Consigne à l'agent, dans la réponse de memoria_recall et memoria_brief. */
  recallNotice: (reason: string, since: string): string =>
    `Recherche par le sens en panne depuis ${since} (${reason}) : ce rappel vient des mots seuls et peut manquer des souvenirs. Préviens l'utilisateur en une ligne.`,
  /** Consigne à l'agent, dans la réponse de memoria_capture_turn et memoria_capture_status. */
  captureNotice: (reason: string, since: string): string =>
    `Extraction des souvenirs en panne depuis ${since} (${reason}) : aucun souvenir n'est tiré des messages capturés, et un message qui échoue trois fois est abandonné. Préviens l'utilisateur en une ligne.`,
  /** Idem pour une panne DURABLE (crédit, clé, plafond) : les messages attendent, sans essai compté (capture.ts). */
  captureWaitNotice: (reason: string, since: string): string =>
    `Extraction des souvenirs en panne depuis ${since} (${reason}) : aucun souvenir n'est tiré des messages capturés pour l'instant, ils attendent et repartiront quand le moteur reviendra. Préviens l'utilisateur en une ligne.`,
} as const

/** Date lisible, heure locale de la machine : « le 24/11 à 10 h 05 ». */
export function formatEngineDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const two = (n: number): string => String(n).padStart(2, '0')
  return `le ${two(d.getDate())}/${two(d.getMonth() + 1)} à ${d.getHours()} h ${two(d.getMinutes())}`
}

/** Phrase à l'agent pour un service rendu en mode dégradé. */
export function engineNotice(degraded: EngineDegraded): string {
  const since = formatEngineDate(degraded.since)
  if (degraded.mode === 'text-only') return ENGINE_TEXTS.recallNotice(degraded.reason, since)
  return isPersistentEngineFailure({ cause: degraded.cause, error_class: '' })
    ? ENGINE_TEXTS.captureWaitNotice(degraded.reason, since)
    : ENGINE_TEXTS.captureNotice(degraded.reason, since)
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export interface EngineFailure {
  cause: EngineFailureCause
  /** Classe courte (`http_429`, `network`, `timeout`…), jamais le message brut. */
  error_class: string
}

/**
 * Crédit épuisé, repéré sur le TEXTE de la réponse et pas sur le seul code :
 * un 429 peut n'être qu'une limite de débit passagère, et certains
 * fournisseurs signalent le solde épuisé par un 400 ou un 402.
 */
const CREDIT_EXHAUSTED =
  /no credits|out of credits|insufficient[_ ]quota|exceeded your current quota|quota exceeded|credit balance|insufficient (?:credits?|funds|balance)|billing|payment required/i
/** Clé absente ou refusée, quand le code HTTP ne le dit pas. */
const KEY_REFUSED = /aucune clé|no api key|invalid[_ ]api[_ ]key|incorrect api key|invalid x-api-key|authentication/i

/**
 * Panne ou non ? `null` : l'appel n'a rien d'une panne du moteur.
 *  - refus de la garde sensible : rien n'est parti ;
 *  - réponse tronquée ou mal formée : le fournisseur a RÉPONDU (joignable,
 *    clé acceptée, crédit présent), c'est la réponse qui pose problème.
 */
export function classifyEngineFailure(err: unknown): EngineFailure | null {
  if (isSensitiveContentError(err)) return null
  // Tous les moteurs mis de côté : la panne est celle qui les a mis de côté.
  if (isEnginesBenchedError(err)) return classifyEngineFailure(err.cause)
  // Réserve d'abonnement : refusé AVANT l'envoi, par choix. Testé en premier :
  // le détail peut citer « limit » ou « 429 », ce n'est ni un crédit ni une clé.
  // Réserve ILLISIBLE (lecture ratée) : rien n'est parti non plus, mais c'est
  // un raté passager, pas un plafond : « injoignable », alerte après 2 échecs.
  if (isSubscriptionReserveError(err)) {
    return err.reason === 'unknown' ? { cause: 'unreachable', error_class: 'reserve_unknown' } : { cause: 'reserve_reached', error_class: 'reserve' }
  }
  const errorClass = classifyLlmError(err)
  if (errorClass === 'truncated' || errorClass === 'invalid_response') return null
  const msg = err instanceof Error ? err.message : String(err)
  if (errorClass === 'http_402' || CREDIT_EXHAUSTED.test(msg)) return { cause: 'credit_exhausted', error_class: errorClass }
  if (errorClass === 'http_401' || errorClass === 'http_403' || KEY_REFUSED.test(msg)) return { cause: 'key_refused', error_class: errorClass }
  if (errorClass === 'network' || errorClass === 'timeout' || /^http_5\d\d$/.test(errorClass)) {
    return { cause: 'unreachable', error_class: errorClass }
  }
  return { cause: 'other', error_class: errorClass }
}

/**
 * Le fournisseur ne guérira pas pendant un même travail (import, lot) :
 * inutile de retenter, chaque nouvel appel échouerait pareil.
 */
export function isPersistentEngineFailure(failure: EngineFailure | null): boolean {
  return (
    failure !== null &&
    (failure.cause === 'credit_exhausted' || failure.cause === 'key_refused' || failure.cause === 'reserve_reached')
  )
}

/**
 * L'échec ne vient pas de CE texte : rien n'est parti (réserve illisible, tous
 * les moteurs mis de côté), la connexion n'a pas pu s'établir, ou le moteur est
 * à sec (panne durable). Retenter le même texte plus tard, sans compter d'essai :
 * le compter ferait abandonner un souvenir pour une panne qui n'est pas la sienne.
 * Un délai dépassé ou une erreur 5xx peuvent venir du texte (trop long) : ceux-là
 * restent comptés.
 */
export function engineWaitFailure(err: unknown): EngineFailure | null {
  const failure = classifyEngineFailure(err)
  if (failure === null) return null
  if (isPersistentEngineFailure(failure)) return failure
  if (isEnginesBenchedError(err)) return failure
  if (failure.error_class === 'reserve_unknown' || failure.error_class === 'network') return failure
  return null
}

// ---------------------------------------------------------------------------
// Suivi
// ---------------------------------------------------------------------------

export interface EngineRoleHealth {
  provider: string | null
  model: string | null
  /** `ok` : dernier appel réussi ; `down` : panne en cours ; `unknown` : aucun appel observé depuis le démarrage. */
  state: 'ok' | 'down' | 'unknown'
  last_success_at: string | null
  last_failure_at: string | null
  /** Début de la panne en cours (premier échec de la série). */
  since: string | null
  cause: EngineFailureCause | null
  /** Libellé lisible de la cause. */
  reason: string | null
  error_class: string | null
  /** Échecs d'affilée dans la panne en cours. */
  failures: number
  /**
   * Présents seulement quand la panne mérite d'être signalée à l'utilisateur
   * (lus par le veilleur, voir `scripts/watchdog.sh`). La clé (rôle + cause,
   * sans date) sert à ne pas renotifier la même panne.
   */
  alert_key?: string
  alert_text?: string
}

export type EngineHealthSnapshot = Record<EngineRole, EngineRoleHealth>

/**
 * Échecs d'affilée avant d'alerter l'utilisateur pour une cause passagère par
 * nature (réseau, délai, erreur 5xx…). Crédit épuisé et clé refusée alertent
 * dès le premier échec : ils ne passent pas tout seuls.
 */
export const ENGINE_ALERT_MIN_FAILURES = 2

interface RoleEntry {
  provider: string | null
  model: string | null
  lastSuccess: number | null
  lastFailure: number | null
  since: number | null
  failure: EngineFailure | null
  failures: number
}

function emptyEntry(provider: string | null = null, model: string | null = null): RoleEntry {
  return { provider, model, lastSuccess: null, lastFailure: null, since: null, failure: null, failures: 0 }
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())

/** Ce que l'interface textuelle n'accepte pas (voir ENGINE_TEXTS). */
const shellSafe = (text: string): string => text.replace(/["\\\r\n]+/g, ' ')

export class EngineHealth {
  private readonly roles: Record<EngineRole, RoleEntry> = { embeddings: emptyEntry(), extraction: emptyEntry() }

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Moteur retenu pour un rôle. S'il change (autre fournisseur ou autre
   * modèle), l'état de l'ancien n'a plus de sens : on repart de zéro.
   */
  adopt(role: EngineRole, provider: string, model: string | null): void {
    const e = this.roles[role]
    if (e.provider !== provider || e.model !== model) this.roles[role] = emptyEntry(provider, model)
  }

  recordSuccess(role: EngineRole, provider: string, model: string | null): void {
    this.adopt(role, provider, model)
    const e = this.roles[role]
    e.lastSuccess = this.now()
    e.since = null
    e.failure = null
    e.failures = 0
  }

  recordFailure(role: EngineRole, provider: string, model: string | null, failure: EngineFailure): void {
    this.adopt(role, provider, model)
    const e = this.roles[role]
    const at = this.now()
    e.lastFailure = at
    e.since ??= at
    e.failure = failure
    e.failures++
  }

  /** Panne en cours pour ce rôle, ou null. */
  outage(role: EngineRole): { cause: EngineFailureCause; reason: string; since: string } | null {
    const e = this.roles[role]
    if (e.failure === null || e.since === null) return null
    return { cause: e.failure.cause, reason: ENGINE_TEXTS.cause[e.failure.cause], since: new Date(e.since).toISOString() }
  }

  /** Mode dégradé à annoncer pour ce rôle, ou null si le moteur n'est pas en panne. */
  degraded(role: EngineRole, mode: EngineDegraded['mode']): EngineDegraded | null {
    const o = this.outage(role)
    return o ? { mode, ...o } : null
  }

  role(role: EngineRole): EngineRoleHealth {
    const e = this.roles[role]
    const down = e.failure !== null
    const out: EngineRoleHealth = {
      provider: e.provider,
      model: e.model,
      state: down ? 'down' : e.lastSuccess !== null ? 'ok' : 'unknown',
      last_success_at: iso(e.lastSuccess),
      last_failure_at: iso(e.lastFailure),
      since: down ? iso(e.since) : null,
      cause: e.failure?.cause ?? null,
      reason: e.failure ? ENGINE_TEXTS.cause[e.failure.cause] : null,
      error_class: e.failure?.error_class ?? null,
      failures: e.failures,
    }
    if (e.failure && e.since !== null && (isPersistentEngineFailure(e.failure) || e.failures >= ENGINE_ALERT_MIN_FAILURES)) {
      // Clé puis texte, côte à côte : le veilleur les lit d'un seul motif.
      out.alert_key = `${role}:${e.failure.cause}`
      out.alert_text = shellSafe(
        ENGINE_TEXTS.alert(ENGINE_TEXTS.service[role], ENGINE_TEXTS.cause[e.failure.cause], formatEngineDate(new Date(e.since).toISOString())),
      )
    }
    return out
  }

  snapshot(): EngineHealthSnapshot {
    return { embeddings: this.role('embeddings'), extraction: this.role('extraction') }
  }
}

// ---------------------------------------------------------------------------
// Enveloppes
// ---------------------------------------------------------------------------

/**
 * Observe un échec : panne si `classifyEngineFailure` le dit, sinon le
 * fournisseur a répondu (succès du point de vue de la santé). Un refus de la
 * garde sensible ne compte ni dans un sens ni dans l'autre.
 */
function observeFailure(health: EngineHealth, role: EngineRole, provider: { name: string; model: string }, err: unknown): void {
  if (isSensitiveContentError(err)) return
  const failure = classifyEngineFailure(err)
  if (failure) health.recordFailure(role, provider.name, provider.model, failure)
  else health.recordSuccess(role, provider.name, provider.model)
}

/** Enveloppe d'extraction : chaque appel réel met à jour la santé du rôle `extraction`. */
export function trackExtraction(provider: LlmProvider, health: EngineHealth): LlmProvider {
  const run = async (opts: CompleteOptions): Promise<CompletionResult> => {
    try {
      const out = await completeDetailed(provider, opts)
      health.recordSuccess('extraction', provider.name, provider.model)
      return out
    } catch (err) {
      observeFailure(health, 'extraction', provider, err)
      throw err
    }
  }
  return {
    name: provider.name,
    model: provider.model,
    isAvailable: () => provider.isAvailable(),
    completeDetailed: run,
    complete: async opts => (await run(opts)).text,
    // Le principal seul d'une liste de secours reste suivi par la santé.
    ...(provider.primaryOnly ? { primaryOnly: () => trackExtraction(provider.primaryOnly!(), health) } : {}),
  }
}

/** Idem pour le rôle `embeddings`. */
export function trackEmbeddings(provider: EmbeddingProvider, health: EngineHealth): EmbeddingProvider {
  const run = async (texts: string[]): Promise<EmbeddingResult> => {
    try {
      const out = await embedDetailed(provider, texts)
      health.recordSuccess('embeddings', provider.name, provider.model)
      return out
    } catch (err) {
      observeFailure(health, 'embeddings', provider, err)
      throw err
    }
  }
  return {
    name: provider.name,
    model: provider.model,
    dimensions: provider.dimensions,
    isAvailable: () => provider.isAvailable(),
    embedDetailed: run,
    embed: async texts => (await run(texts)).vectors,
  }
}

/**
 * Moteur épinglé dans la config mais indisponible à la résolution (Ollama
 * arrêté, modèle absent, clé manquante) : c'est une panne aussi, le rappel
 * retombe sur les mots seuls sans un seul appel.
 */
export function unavailableEngineFailure(provider: string): EngineFailure {
  // Moteurs par abonnement : binaire absent ou session à refaire (« codex login »…), l'équivalent d'une clé absente.
  const cloud = isCloudProvider(provider)
  return { cause: cloud ? 'key_refused' : 'unreachable', error_class: 'unavailable' }
}
