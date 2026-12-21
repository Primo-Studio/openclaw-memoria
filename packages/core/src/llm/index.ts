/**
 * Sous-système LLM (spec §14) — factory de profils + exports.
 * resolveLlmProfile() ne retourne QUE des providers vérifiés disponibles :
 * jamais un nom de modèle inexistant (anti-exemple legacy : `gpt-5.4-nano`).
 * Ce qui n'est pas disponible vaut null — les couches LLM se désactivent
 * PROPREMENT, l'appelant teste isAvailable().
 */
import type { ExtractionEngineConfig, MemoriaConfig } from '../config.js'
import type { EmbeddingProvider, LlmProfile, LlmProvider } from './provider.js'
import { AnthropicProvider } from './anthropic.js'
import { AntigravityProvider } from './antigravity.js'
import { CodexProvider } from './codex.js'
import { GrokProvider } from './grok.js'
import { FallbackLlmProvider } from './fallback.js'
import { DEFAULT_LOCAL_EXTRACTION_MODEL, OllamaEmbeddingProvider, OllamaProvider } from './ollama.js'
import { LmStudioProvider } from './lmstudio.js'
import {
  DEFAULT_OPENAI_MODEL,
  DEFAULT_OPENROUTER_MODEL,
  OpenAiProvider,
  OpenAiEmbeddingProvider,
  resolveOpenAiApiKey,
} from './openai.js'

export type {
  CompleteOptions,
  EmbeddingProvider,
  LlmProfile,
  LlmProvider,
} from './provider.js'
export {
  isSubscriptionReserveError,
  isEnginesBenchedError,
  LlmTimeoutError,
  LlmTruncatedError,
  NullLlmProvider,
  primaryEngine,
  SubscriptionReserveError,
  EnginesBenchedError,
} from './provider.js'
export {
  CODEX_DISABLED_FEATURES,
  CODEX_ENABLED_FEATURES,
  CodexProvider,
  codexExecArgs,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CODEX_REASONING_EFFORT,
  DEFAULT_CODEX_RESERVE_WEEKLY_PERCENT,
  DEFAULT_CODEX_RESERVE_WINDOW_PERCENT,
  parseCodexEvents,
  readCodexRateLimits,
  reserveVerdict,
  resolveCodexCommand,
  toRateLimits,
} from './codex.js'
export type { CodexEvents, CodexProviderOptions, CodexRateLimits, CodexRateWindow } from './codex.js'
export { DEFAULT_GROK_MAX_CALLS_PER_DAY, DEFAULT_GROK_MODEL, GrokProvider, grokArgs, parseGrokOutput } from './grok.js'
export type { GrokOutput, GrokProviderOptions } from './grok.js'
export {
  ANTIGRAVITY_SETTINGS,
  AntigravityProvider,
  antigravityAgentFile,
  antigravityArgs,
  DEFAULT_ANTIGRAVITY_MODEL,
  parseAntigravityEvents,
  parseAntigravityUsage,
  parseResetsIn,
} from './antigravity.js'
export type { AntigravityBucket, AntigravityEvents, AntigravityProviderOptions } from './antigravity.js'
export { DEFAULT_FALLBACK_BENCH_MS, FallbackLlmProvider, isFallbackProvider } from './fallback.js'
export type { FallbackOptions } from './fallback.js'
export {
  applySensitiveGate,
  containsSensitive,
  gateEmbeddings,
  gateExtraction,
  isSensitiveContentError,
  isSensitiveGated,
  rawConfigHasSensitiveGate,
  SensitiveContentError,
  sensitiveGateEnabled,
  sensitiveGateState,
  sensitiveIndexes,
  type SensitiveGateState,
} from './sensitive-gate.js'
export { fetchWithTimeout } from './http.js'
export {
  DEFAULT_LOCAL_EXTRACTION_MODEL,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OLLAMA_EMBEDDING_DIMENSIONS,
  DEFAULT_OLLAMA_EMBEDDING_MODEL,
  OllamaEmbeddingProvider,
  OllamaProvider,
  modelMatches,
} from './ollama.js'
export type { OllamaEmbeddingProviderOptions, OllamaProviderOptions } from './ollama.js'
export {
  DEFAULT_LMSTUDIO_BASE_URL,
  LMSTUDIO_AUTO_MODEL,
  LmStudioProvider,
  lmstudioListModels,
} from './lmstudio.js'
export type { LmStudioModelsResult, LmStudioProviderOptions } from './lmstudio.js'
export {
  copyOpenClawKey,
  writeProviderKey,
  defaultHasCommand,
  detectLlmOptions,
  scanOpenClawCredentials,
  verifyProviderKey,
} from './detect.js'
export type {
  ApiKeyOption,
  CopyOpenClawKeyResult,
  DetectLlmOptionsInput,
  LlmOptions,
  LmStudioOption,
  OllamaOption,
  OpenClawKeyCandidate,
  OpenClawOption,
  OpenClawScan,
  ProviderKeyCheck,
  ReusableProvider,
} from './detect.js'
export {
  ANTHROPIC_API_VERSION,
  AnthropicProvider,
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_ANTHROPIC_MODEL,
  defaultAnthropicKeyFile,
  resolveAnthropicApiKey,
} from './anthropic.js'
export type { AnthropicKeyOptions, AnthropicProviderOptions } from './anthropic.js'
export {
  DEFAULT_OPENAI_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  DEFAULT_OPENROUTER_MODEL,
  DEFAULT_OPENROUTER_BASE_URL,
  OpenAiProvider,
  OpenAiEmbeddingProvider,
  DEFAULT_OPENAI_EMBEDDING_MODEL,
  DEFAULT_OPENAI_EMBEDDING_DIMENSIONS,
  resolveOpenAiApiKey,
  defaultOpenAiKeyFile,
  defaultOpenRouterKeyFile,
} from './openai.js'
export type { OpenAiKeyOptions, OpenAiProviderOptions, OpenAiFlavor, OpenAiEmbeddingProviderOptions } from './openai.js'
export { assertVectorDimensions, cosineSimilarity } from './embeddings-guard.js'
export { auditExtraction, auditEmbeddings, classifyLlmError, isCloudProvider, formatCloudSend } from './cloud-audit.js'
export * from './usage-meter.js'
export * from './pricing.js'
export type { CloudSend, CloudAuditSink } from './cloud-audit.js'
export {
  ENGINE_ALERT_MIN_FAILURES,
  ENGINE_TEXTS,
  EngineHealth,
  classifyEngineFailure,
  engineNotice,
  engineWaitFailure,
  formatEngineDate,
  isPersistentEngineFailure,
  trackEmbeddings,
  trackExtraction,
  unavailableEngineFailure,
} from './engine-health.js'
export type { EngineFailure, EngineHealthSnapshot, EngineRoleHealth } from './engine-health.js'

export type LlmProfileName = '100-local' | 'local-plus-cloud' | 'cloud'

export interface ResolveLlmProfileOptions {
  /** URL du serveur Ollama (défaut http://127.0.0.1:11434). */
  ollamaBaseUrl?: string
  /** URL du serveur LM Studio (défaut http://127.0.0.1:1234/v1). */
  lmstudioBaseUrl?: string
  /** Environnement injectable pour les tests. */
  env?: NodeJS.ProcessEnv
  /** Chemin du fichier de clé Anthropic, injectable pour les tests. */
  anthropicKeyFile?: string
  /**
   * Chemin du fichier de clé OpenAI, injectable pour les tests.
   *
   * Sans lui, `resolveOpenAiApiKey` retombe sur le fichier de HOME : un test
   * lancé sur une machine réellement configurée lisait la VRAIE clé et passait
   * (ou échouait) pour de mauvaises raisons. Même exigence que pour Anthropic.
   */
  openaiKeyFile?: string
  /**
   * Modèles déjà présents en base (`SELECT DISTINCT model FROM embeddings`).
   * Si fourni, l'avertissement de non-comparabilité n'est émis QUE s'il existe
   * au moins un modèle différent de celui retenu — plus de cri au loup à chaque
   * boot OpenAI quand la base est déjà homogène.
   */
  knownEmbeddingModels?: readonly string[]
}

function normalizeProfileName(raw: string | undefined): LlmProfileName {
  if (raw === undefined || raw === '100-local' || raw === 'custom') return raw === 'custom' ? '100-local' : '100-local'
  if (raw === 'local-plus-cloud' || raw === 'cloud') return raw
  console.warn(`[memoria:llm] profil LLM inconnu « ${raw} » — repli sur 100-local`)
  return '100-local'
}

/** Construit un provider d'extraction nommé explicitement, ou null si indispo. */
async function buildExplicitProvider(
  provider: string,
  model: string | undefined,
  opts: ResolveLlmProfileOptions,
  baseUrl?: string,
  entry: ExtractionEngineConfig = {},
): Promise<LlmProvider | null> {
  let p: LlmProvider | null = null
  switch (provider) {
    case 'codex':
      p = new CodexProvider({
        ...(model ? { model } : {}),
        ...(entry.reasoning_effort ? { reasoningEffort: entry.reasoning_effort } : {}),
        ...(entry.command ? { command: entry.command } : {}),
        ...(typeof entry.reserve_window_percent === 'number' ? { reserveWindowPercent: entry.reserve_window_percent } : {}),
        ...(typeof entry.reserve_weekly_percent === 'number' ? { reserveWeeklyPercent: entry.reserve_weekly_percent } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      })
      break
    case 'grok':
      p = new GrokProvider({
        ...(model ? { model } : {}),
        ...(entry.reasoning_effort ? { reasoningEffort: entry.reasoning_effort } : {}),
        ...(entry.command ? { command: entry.command } : {}),
        ...(typeof entry.max_calls_per_day === 'number' ? { maxCallsPerDay: entry.max_calls_per_day } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      })
      break
    case 'antigravity':
      p = new AntigravityProvider({
        ...(model ? { model } : {}),
        ...(entry.command ? { command: entry.command } : {}),
        ...(typeof entry.reserve_window_percent === 'number' ? { reserveWindowPercent: entry.reserve_window_percent } : {}),
        ...(typeof entry.reserve_weekly_percent === 'number' ? { reserveWeeklyPercent: entry.reserve_weekly_percent } : {}),
        ...(opts.env ? { env: opts.env } : {}),
      })
      break
    case 'ollama':
      p = new OllamaProvider({ model: model ?? DEFAULT_LOCAL_EXTRACTION_MODEL, baseUrl: baseUrl ?? opts.ollamaBaseUrl })
      break
    case 'lmstudio':
      p = new LmStudioProvider({ ...(model ? { model } : {}), baseUrl: baseUrl ?? opts.lmstudioBaseUrl })
      break
    case 'anthropic':
      p = new AnthropicProvider({ env: opts.env, keyFilePath: opts.anthropicKeyFile, ...(model ? { model } : {}) })
      break
    case 'openai':
      p = new OpenAiProvider({
        flavor: 'openai',
        env: opts.env,
        ...(opts.openaiKeyFile ? { keyFilePath: opts.openaiKeyFile } : {}),
        model: model ?? DEFAULT_OPENAI_MODEL,
        // base_url d'extraction : indispensable pour viser un endpoint compatible
        // OpenAI (LM Studio, ou le pont abonnement Claude/ChatGPT). Sans ça la
        // requête partait vers api.openai.com et échouait en 401 (bug 03/09).
        ...(baseUrl ? { baseUrl } : {}),
      })
      break
    case 'openrouter':
      p = new OpenAiProvider({
        flavor: 'openrouter',
        env: opts.env,
        ...(opts.openaiKeyFile ? { keyFilePath: opts.openaiKeyFile } : {}),
        model: model ?? DEFAULT_OPENROUTER_MODEL,
        ...(baseUrl ? { baseUrl } : {}),
      })
      break
    default:
      console.warn(`[memoria:llm] provider inconnu « ${provider} »`)
      return null
  }
  return (await p.isAvailable()) ? p : null
}

/**
 * Dimensions connues par modèle d'embedding.
 *
 * Les dimensions sont GRAVÉES avec chaque vecteur (cf. `assertVectorDimensions`) :
 * en déduire une fausse corrompt la base silencieusement. Épingler
 * `text-embedding-3-large` (3072d) en héritant du défaut 1536 produirait
 * exactement ce dégât — d'où cette table, et un avertissement franc quand le
 * modèle demandé n'y figure pas.
 */
export const EMBEDDING_DIMENSIONS: Record<string, number> = {
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
  'text-embedding-ada-002': 1536,
  'nomic-embed-text': 768,
  'mxbai-embed-large': 1024,
  'all-minilm': 384,
}

/** Choix explicite du provider d'embeddings, ou null si indisponible/inconnu. */
async function buildExplicitEmbeddings(
  provider: string,
  model: string | undefined,
  dimensions: number | undefined,
  opts: ResolveLlmProfileOptions,
  baseUrl?: string,
): Promise<EmbeddingProvider | null> {
  // Config lue du disque (TOML édité à la main, ancienne version) : une valeur
  // qui n'est pas un entier plausible est IGNORÉE avec avertissement — jamais
  // gravée avec les vecteurs.
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions < 64 || dimensions > 8192)) {
    console.warn(
      `[memoria:llm] llm.embeddings.dimensions = ${JSON.stringify(dimensions)} ignoré : entier entre 64 et 8192 attendu ` +
        `(les dimensions sont gravées avec chaque vecteur, une valeur fausse corrompt la base)`,
    )
    dimensions = undefined
  }
  // Dimensions : config > table connue > défaut du provider. On n'avertit que
  // si le modèle est nommé ET inconnu ET sans dimensions déclarées : c'est le
  // seul cas où le défaut a des chances d'être faux.
  const known = model ? EMBEDDING_DIMENSIONS[model] : undefined
  if (model && known === undefined && dimensions === undefined) {
    console.warn(
      `[memoria:llm] dimensions inconnues pour le modèle d'embeddings « ${model} » — ` +
        `le défaut du provider sera utilisé. Si elles diffèrent, déclare llm.embeddings.dimensions : ` +
        `les dimensions sont gravées avec chaque vecteur et une valeur fausse corrompt la base.`,
    )
  }
  const dims = dimensions ?? known

  let p: EmbeddingProvider | null = null
  switch (provider) {
    case 'ollama':
      p = new OllamaEmbeddingProvider({
        ...(model ? { model } : {}),
        ...(dims ? { dimensions: dims } : {}),
        baseUrl: baseUrl ?? opts.ollamaBaseUrl,
      })
      break
    case 'openai':
      p = new OpenAiEmbeddingProvider({
        ...(opts.env ? { env: opts.env } : {}),
        ...(opts.openaiKeyFile ? { keyFilePath: opts.openaiKeyFile } : {}),
        ...(model ? { model } : {}),
        ...(dims ? { dimensions: dims } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      })
      break
    default:
      console.warn(`[memoria:llm] provider d'embeddings inconnu « ${provider} » — recherche sémantique désactivée (attendu : ollama|openai)`)
      return null
  }
  return (await p.isAvailable()) ? p : null
}

/**
 * Résout le profil LLM depuis la config :
 * - '100-local'       : extraction Ollama qwen2.5:3b · embeddings Ollama nomic-embed-text.
 * - 'local-plus-cloud': extraction Anthropic Haiku si clé, sinon Ollama · embeddings Ollama.
 * - 'cloud'           : extraction Anthropic si clé · embeddings Ollama.
 *
 * `llm.extraction` et `llm.embeddings` priment chacun sur le profil pour leur
 * couche : le profil est un raccourci, pas une contrainte.
 * Chaque slot indisponible vaut null (et c'est dit dans les logs).
 *
 * Les providers rendus ici sont BRUTS. La garde sensible (`llm.sensitive_gate`,
 * voir `applySensitiveGate`) est posée par le moteur (`Memoria.ensureProfile`),
 * seul endroit d'où capture, import, cognition, tri, indexation et rappel
 * tirent leurs providers, et en DERNIER, par-dessus le compteur et le journal
 * cloud : posée ici, sous eux, un refus serait journalisé comme un envoi raté
 * alors que rien n'est parti. Tout nouvel appelant qui enverrait du texte avec
 * le résultat de cette fonction doit passer par `applySensitiveGate`.
 */
export async function resolveLlmProfile(
  config: MemoriaConfig,
  opts: ResolveLlmProfileOptions = {},
): Promise<LlmProfile> {
  const ollamaExtraction = new OllamaProvider({
    model: DEFAULT_LOCAL_EXTRACTION_MODEL,
    baseUrl: opts.ollamaBaseUrl,
  })
  const ollamaEmbeddings = new OllamaEmbeddingProvider({ baseUrl: opts.ollamaBaseUrl })
  const anthropic = new AnthropicProvider({ env: opts.env, keyFilePath: opts.anthropicKeyFile })

  let extraction: LlmProvider | null = null

  // 1) Choix EXPLICITE du provider/modèle (prioritaire) — le « l'utilisateur décide ».
  //    Indisponible (clé absente, modèle non téléchargé) → AUCUN repli : replier
  //    en silence sur le profil faisait tourner un autre modèle que celui
  //    affiché dans Réglages, et llm_health annonçait « disponible » sans un
  //    mot sur le choix ignoré. Le slot reste null, la raison est dite ici et
  //    dans llm_health ; la capture attend en WAL (visible au doctor).
  const explicit = config.llm?.extraction
  if (explicit?.provider) {
    extraction = await buildExplicitProvider(explicit.provider, explicit.model, opts, explicit.base_url, explicit)
    // Liste de SECOURS (`fallback`) : le SEUL repli admis, parce qu'il est
    // écrit par l'utilisateur. Un moteur de secours indisponible au démarrage
    // est sauté (et dit) ; le principal indisponible laisse la place au premier
    // secours disponible.
    const backups: LlmProvider[] = []
    for (const entry of Array.isArray(explicit.fallback) ? explicit.fallback : []) {
      if (!entry || typeof entry.provider !== 'string' || entry.provider === '') continue
      const backup = await buildExplicitProvider(entry.provider, entry.model, opts, entry.base_url, entry)
      if (backup) backups.push(backup)
      else console.warn(`[memoria:llm] moteur de secours « ${entry.provider} » indisponible (clé/modèle ?) : sauté`)
    }
    if (extraction === null) {
      console.warn(
        `[memoria:llm] provider d'extraction « ${explicit.provider} » indisponible (clé/modèle ?) — ` +
          (backups.length > 0
            ? `liste de secours : ${backups.map(b => `${b.name}/${b.model}`).join(', ')}`
            : `aucun repli : corrige le choix dans Réglages, ou la clé/le modèle`),
      )
    }
    const members = [...(extraction ? [extraction] : []), ...backups]
    if (members.length > 1) extraction = new FallbackLlmProvider(members)
    else extraction = members[0] ?? null
  }

  // 2) Sinon (aucun choix explicite), profil raccourci.
  if (extraction === null && !explicit?.provider) {
    const profile = normalizeProfileName(config.llm?.profile)
    switch (profile) {
      case '100-local':
        extraction = (await ollamaExtraction.isAvailable()) ? ollamaExtraction : null
        break
      case 'local-plus-cloud':
        if (await anthropic.isAvailable()) extraction = anthropic
        else extraction = (await ollamaExtraction.isAvailable()) ? ollamaExtraction : null
        break
      case 'cloud':
        extraction = (await anthropic.isAvailable()) ? anthropic : null
        break
    }
  }

  // Embeddings — (0) choix EXPLICITE, (1) Ollama, (2) repli cloud.
  //
  // Le choix explicite prime sur tout : la détection automatique préfère Ollama
  // dès qu'il RÉPOND, ce qui suffisait à faire rebasculer les embeddings en local
  // le jour où un Ollama tournait pour un autre projet — et à remplir la base de
  // vecteurs de deux modèles différents, non comparables entre eux. Un parc qui a
  // choisi le cloud (machines trop justes pour du local) doit pouvoir l'épingler.
  //
  // Il prime AUSSI sur la garde `cloudAllowed` ci-dessous : elle protège d'un
  // départ vers le cloud SUBI, pas d'un départ DEMANDÉ. Nommer openai dans sa
  // config est une action explicite — c'est précisément ce que le principe
  // local-first réserve à l'utilisateur. L'audit cloud (`auditEmbeddings`)
  // continue de journaliser chaque envoi dans tous les cas.
  let embeddings: EmbeddingProvider | null = null
  const explicitEmbeddings = config.llm?.embeddings
  if (explicitEmbeddings?.provider) {
    embeddings = await buildExplicitEmbeddings(
      explicitEmbeddings.provider,
      explicitEmbeddings.model,
      explicitEmbeddings.dimensions,
      opts,
      explicitEmbeddings.base_url,
    )
    if (embeddings === null) {
      // Pas de repli : Ollama à la place d'OpenAI épinglé, c'est exactement le
      // mélange de vecteurs (deux modèles non comparables) que l'épinglage
      // doit empêcher. Recherche sémantique désactivée, et c'est dit.
      console.warn(
        `[memoria:llm] provider d'embeddings « ${explicitEmbeddings.provider} » indisponible ` +
          `(clé/modèle ?) — aucun repli : recherche sémantique désactivée (FTS seul) jusqu'à correction`,
      )
    }
  }

  // (1) LOCAL-FIRST : Ollama garde la priorité dès qu'il est disponible, quel que
  // soit le profil. Une installation tout-local conserve exactement le
  // comportement d'avant.
  //
  // (2) Repli CLOUD (OpenAI) seulement si Ollama n'a pas le modèle : sans lui, une
  // machine sans modèle local n'avait AUCUNE recherche sémantique, et le seul
  // remède était d'installer Ollama. Anthropic n'expose pas d'embeddings, d'où
  // le choix d'OpenAI ici.
  // Le repli cloud n'est autorisé QUE si l'extraction passe déjà par OpenAI :
  // même fournisseur, donc aucun nouveau destinataire des données. Un profil
  // 100-local, ou une extraction Anthropic/LM Studio, ne doit JAMAIS voir ses
  // souvenirs partir vers un tiers pour cause d'embeddings manquants.
  const openaiEmbeddings = new OpenAiEmbeddingProvider({
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.openaiKeyFile ? { keyFilePath: opts.openaiKeyFile } : {}),
  })
  const cloudAllowed = extraction?.name === 'openai'
  if (embeddings !== null || explicitEmbeddings?.provider) {
    /* choix explicite : honoré, ou indisponible SANS repli — ni détection, ni cloud subi */
  } else if (await ollamaEmbeddings.isAvailable()) {
    embeddings = ollamaEmbeddings
  } else if (cloudAllowed && (await openaiEmbeddings.isAvailable())) {
    embeddings = openaiEmbeddings
  }

  if (extraction === null) {
    console.warn(`[memoria:llm] aucun provider d'extraction disponible — couches LLM d'extraction désactivées`)
  }
  if (embeddings === null) {
    console.warn(`[memoria:llm] embeddings indisponibles — recherche sémantique désactivée (FTS seul)`)
  } else {
    // Avertissement cross-modèle : uniquement si la base est connue ET hétérogène.
    // Sans knownEmbeddingModels, silence (évite le faux positif à chaque boot).
    maybeWarnEmbeddingMismatch(embeddings.model, opts.knownEmbeddingModels)
  }

  return { extraction, embeddings }
}

/**
 * Émet l'avertissement cross-modèle uniquement si la base expose déjà des
 * vecteurs d'un autre modèle que celui retenu.
 */
export function maybeWarnEmbeddingMismatch(
  activeModel: string,
  knownModels: readonly string[] | undefined,
): void {
  if (!knownModels || knownModels.length === 0) return
  const foreign = knownModels.filter(m => m !== activeModel)
  if (foreign.length === 0) return
  console.warn(
    `[memoria:llm] embeddings actifs « ${activeModel} » alors que la base contient ` +
      `déjà [${foreign.join(', ')}] — vecteurs non comparables entre modèles : ` +
      `le rattrapage d'indexation (boot daemon) comble les faits manquants pour le modèle actif ; ` +
      `les anciens vecteurs restent sous leur propre model.`,
  )
}
