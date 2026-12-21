/**
 * Abstraction LLM (spec §14) — le core ne connaît AUCUN fournisseur en dur.
 * Implémentations : OllamaProvider (local, défaut), AnthropicProvider (cloud
 * opt-in, Haiku 4.5), NullProvider (aucun LLM : capture = WAL seul).
 * ⚠ Le défaut legacy `gpt-5.4-nano` (modèle INEXISTANT) est banni — aucun
 * nom de modèle en dur hors des profils de config.
 */

export interface CompleteOptions {
  system?: string
  prompt: string
  maxTokens?: number
  /** Si vrai, demande une sortie JSON (le provider fait au mieux). */
  json?: boolean
  temperature?: number
  /** Délai de CET appel (ms) ; défaut : celui du fournisseur. Un gros lot (tri) peut demander plus. */
  timeoutMs?: number
  /**
   * Ce qui appelle (import, capture, graphe, thèmes, tri…) : noté dans le
   * compteur de consommation, jamais envoyé au modèle. Sert à savoir quelle
   * fonction consomme l'abonnement.
   */
  task?: LlmTask
}

/** Fonctions de Memoria qui appellent le modèle d'extraction (compteur de consommation). */
export type LlmTask =
  | 'import'
  | 'import-temoin'
  | 'capture'
  | 'graphe'
  | 'themes'
  | 'contradiction'
  | 'dialectique'
  | 'tri'
  | 'essai'


/**
 * Tokens consommés par UN appel, tels que rapportés par le fournisseur.
 * Champ absent = non rapporté (≠ 0) : on ne fabrique jamais une mesure.
 */
export interface LlmUsage {
  input_tokens?: number
  output_tokens?: number
  /** Sous-ensemble de `output_tokens` sur les modèles à raisonnement (gpt-5*, o*). */
  reasoning_tokens?: number
}

export interface CompletionResult {
  text: string
  usage?: LlmUsage
}

export interface EmbeddingResult {
  vectors: Float32Array[]
  usage?: LlmUsage
}

export interface LlmProvider {
  readonly name: string
  /** Modèle effectif (ex. `qwen2.5:3b`, `claude-haiku-4-5-20251001`). */
  readonly model: string
  isAvailable(): Promise<boolean>
  complete(opts: CompleteOptions): Promise<string>
  /**
   * Variante détaillée : texte + consommation. Optionnelle pour rester
   * compatible avec les providers tiers/tests qui n'implémentent que `complete`.
   */
  completeDetailed?(opts: CompleteOptions): Promise<CompletionResult>
  /**
   * Liste de secours (ou enveloppe d'une liste) : le moteur PRINCIPAL seul,
   * avec les mêmes enveloppes (garde sensible, santé, compteur, journal), sans
   * bascule. Pour un travail qui doit s'arrêter quand le principal est à sec
   * (réserve d'abonnement) au lieu de partir chez le secours. Absent : le
   * provider n'a pas de secours.
   */
  primaryOnly?(): LlmProvider
}

/** Moteur principal seul (sans liste de secours) d'un provider d'extraction, ou le provider lui-même. */
export function primaryEngine(provider: LlmProvider): LlmProvider {
  return typeof provider.primaryOnly === 'function' ? provider.primaryOnly() : provider
}

export interface EmbeddingProvider {
  readonly name: string
  readonly model: string
  /** Dimensions FIXES du modèle — gravées avec chaque vecteur (anti-768/1536). */
  readonly dimensions: number
  isAvailable(): Promise<boolean>
  embed(texts: string[]): Promise<Float32Array[]>
  /** Variante détaillée : vecteurs + consommation (optionnelle, cf. `completeDetailed`). */
  embedDetailed?(texts: string[]): Promise<EmbeddingResult>
}

/**
 * Le modèle a été COUPÉ par le budget de tokens (`finish_reason: length`,
 * `stop_reason: max_tokens`, `done_reason: length`). Un JSON coupé rendu tel
 * quel échouait plus loin en « JSON invalide » sans jamais dire pourquoi : des
 * souvenirs perdus déguisés en erreur de format. Erreur typée pour que
 * l'appelant puisse retenter avec un budget plus large.
 */
export class LlmTruncatedError extends Error {
  readonly provider: string
  readonly model: string
  /** Budget de sortie demandé (tokens). */
  readonly budget: number
  constructor(opts: {
    provider: string
    model: string
    budget: number
    /** Contenu vide (tout le budget parti en raisonnement) ou coupé en route. */
    empty: boolean
    outputTokens?: number | undefined
    reasoningTokens?: number | undefined
    /** Champ d'arrêt tel que nommé par l'API (pour recouper avec ses logs). */
    finishField: string
  }) {
    const details = [`modèle ${opts.model}`, `${opts.finishField}`, `max=${opts.budget}`]
    if (opts.outputTokens !== undefined) details.push(`completion_tokens=${opts.outputTokens}`)
    if (opts.reasoningTokens !== undefined) details.push(`raisonnement=${opts.reasoningTokens}`)
    const remedy = opts.reasoningTokens !== undefined ? 'augmenter maxTokens ou baisser reasoning_effort' : 'augmenter maxTokens'
    super(
      `${opts.provider} : réponse ${opts.empty ? 'VIDE' : 'tronquée'} — budget de tokens épuisé (${details.join(', ')}) : ${remedy}`,
    )
    this.name = 'LlmTruncatedError'
    this.provider = opts.provider
    this.model = opts.model
    this.budget = opts.budget
  }
}

/**
 * Délai dépassé sur un appel provider. `AbortSignal.timeout` lève un
 * DOMException anonyme (« The operation was aborted due to timeout ») : sans
 * provider, modèle ni durée, ni la signature WAL ni les logs ne disent QUI a
 * expiré. On relance donc une erreur nommée (voir `fetchWithTimeout`).
 */
export class LlmTimeoutError extends Error {
  readonly provider: string
  readonly model: string
  readonly timeoutMs: number
  constructor(opts: { provider: string; model: string; timeoutMs: number; what: string }) {
    super(`${opts.provider} ${opts.what} (modèle ${opts.model}) : délai dépassé après ${opts.timeoutMs} ms — modèle trop lent pour ce tour, ou serveur saturé`)
    this.name = 'LlmTimeoutError'
    this.provider = opts.provider
    this.model = opts.model
    this.timeoutMs = opts.timeoutMs
  }
}

/**
 * Envoi refusé par la garde sensible (`sensitive-gate.ts`) : le texte parle de
 * paie, d'impôts, de santé, d'identité ou de banque, il ne part à aucun
 * modèle. Le message ne cite jamais le contenu : il peut aller tel quel dans un
 * journal ou un rapport. Rien n'a quitté la machine, ce n'est donc ni une
 * panne ni un échec d'envoi : l'appelant saute l'élément, sans nouvel essai.
 */
export class SensitiveContentError extends Error {
  readonly purpose: 'extraction' | 'embeddings'
  readonly provider: string
  readonly model: string
  constructor(opts: { purpose: 'extraction' | 'embeddings'; provider: string; model: string }) {
    const what = opts.purpose === 'extraction' ? 'au modèle' : 'au moteur de vecteurs'
    super(`texte sensible (paie, impôts, santé, identité, banque…) : envoi ${what} ${opts.provider}/${opts.model} refusé par le filtre local`)
    this.name = 'SensitiveContentError'
    this.purpose = opts.purpose
    this.provider = opts.provider
    this.model = opts.model
  }
}

/**
 * Moteur par ABONNEMENT (Codex connecté au compte ChatGPT) : l'appel est
 * refusé AVANT de partir parce que la réserve de l'utilisateur est entamée
 * au-delà du plafond réglé (fenêtre de 5 h ou semaine), parce que
 * l'abonnement lui-même a atteint sa limite, ou parce que la réserve est
 * illisible (dans le doute, on ne puise pas). Ce n'est pas une panne de
 * réseau : le moteur repassera seul quand la réserve redescendra. L'import
 * s'arrête au premier refus, la liste de secours passe au moteur suivant.
 */
export class SubscriptionReserveError extends Error {
  readonly provider: string
  readonly model: string
  /** `window` (5 h), `weekly` (semaine), `limit` (limite de l'abonnement atteinte), `unknown` (réserve illisible). */
  readonly reason: 'window' | 'weekly' | 'limit' | 'unknown'
  /** Date de remise à zéro annoncée par le fournisseur, si connue. */
  readonly resetsAt: Date | null
  constructor(opts: {
    provider: string
    model: string
    reason: 'window' | 'weekly' | 'limit' | 'unknown'
    detail: string
    resetsAt?: Date | null
  }) {
    super(`${opts.provider} (modèle ${opts.model}) : réserve de l'abonnement gardée pour l'utilisateur, appel non envoyé : ${opts.detail}`)
    this.name = 'SubscriptionReserveError'
    this.provider = opts.provider
    this.model = opts.model
    this.reason = opts.reason
    this.resetsAt = opts.resetsAt ?? null
  }
}

/**
 * Liste de secours : TOUS les moteurs sont mis de côté, aucun n'a été appelé.
 * Rien n'est parti pour ce texte, l'échec ne dit donc rien de lui. `cause` est
 * l'erreur qui a fait mettre de côté le premier moteur : c'est elle qui classe
 * la panne (santé, alerte, arrêt de l'import), voir classifyEngineFailure.
 */
export class EnginesBenchedError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(`aucun moteur d’extraction appelé, tous mis de côté après une panne : ${detail}`, { cause })
    this.name = 'EnginesBenchedError'
  }
}

/** Vrai quand aucun moteur de la liste de secours n'a été appelé (y compris d'une autre copie du module). */
export function isEnginesBenchedError(err: unknown): err is EnginesBenchedError {
  return err instanceof EnginesBenchedError || (err instanceof Error && err.name === 'EnginesBenchedError')
}

/** Vrai pour un refus de réserve d'abonnement (y compris d'une autre copie du module). */
export function isSubscriptionReserveError(err: unknown): err is SubscriptionReserveError {
  return err instanceof SubscriptionReserveError || (err instanceof Error && err.name === 'SubscriptionReserveError')
}

/** Vrai pour un refus de la garde sensible (y compris d'une autre copie du module). */
export function isSensitiveContentError(err: unknown): err is SensitiveContentError {
  return err instanceof SensitiveContentError || (err instanceof Error && err.name === 'SensitiveContentError')
}

/** Appel détaillé si le provider le sait, sinon repli sur `complete` (usage absent). */
export async function completeDetailed(provider: LlmProvider, opts: CompleteOptions): Promise<CompletionResult> {
  if (provider.completeDetailed) return provider.completeDetailed(opts)
  return { text: await provider.complete(opts) }
}

/** Idem pour les embeddings. */
export async function embedDetailed(provider: EmbeddingProvider, texts: string[]): Promise<EmbeddingResult> {
  if (provider.embedDetailed) return provider.embedDetailed(texts)
  return { vectors: await provider.embed(texts) }
}

/** Profil de modèles par couche (spec §14) — résolu depuis config.toml. */
export interface LlmProfile {
  extraction: LlmProvider | null
  embeddings: EmbeddingProvider | null
}

/** NullProvider : pas de LLM disponible → les couches LLM se désactivent PROPREMENT (pas de mort silencieuse : l'appelant teste isAvailable). */
export class NullLlmProvider implements LlmProvider {
  readonly name = 'null'
  readonly model = 'none'
  isAvailable(): Promise<boolean> {
    return Promise.resolve(false)
  }
  complete(): Promise<string> {
    return Promise.reject(new Error('aucun LLM configuré (NullLlmProvider)'))
  }
}
