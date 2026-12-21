/**
 * Provider « antigravity » : l'extraction passe par la CLI Antigravity de Google
 * (`agy`, modèles Gemini) connectée au compte de l'utilisateur. Pas de clé API :
 * chaque appel puise dans son abonnement. Prévu comme moteur de SECOURS.
 *
 * Précautions (agy 1.5.32, 19/12/2026) :
 *
 *  1. RÉSERVE lue avant chaque appel (`agy usage --json`, sans appel au modèle,
 *     en cache 5 min) : au-delà du plafond, rien n'est envoyé.
 *  2. Aucun OUTIL. `agy` est un agent et le texte à trier n'est pas de confiance.
 *     Agent dédié sans outil ni consigne par défaut, règles de refus pour chaque
 *     famille d'actions, bac à sable, jamais d'approbation automatique. Une
 *     réponse passée par un outil est jetée. ⚠ PAS ENCORE PROUVÉ sur un vrai
 *     appel : la CLI annonce toujours sa liste complète d'outils au démarrage.
 *  3. Texte sur l'ENTRÉE standard : en argument, il serait visible dans `ps`.
 *  4. Conversation effacée après l'appel (la CLI les garde toutes), y compris son
 *     dossier `brain/<id>`, que `conversations clean` laisse avec le texte.
 *
 * `HOME` reste celui de l'utilisateur : la session ouverte y est attachée.
 * Les données partent chez Google : `antigravity` est classé cloud.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { CallQueue, cliEnv, framedPrompt, JSON_DIRECTIVE, NO_TOOLS_DIRECTIVE, resolveCliCommand, runProcess, stripJsonFence } from './cli-process.js'
import {
  LlmTimeoutError,
  SubscriptionReserveError,
  type CompleteOptions,
  type CompletionResult,
  type LlmProvider,
  type LlmUsage,
} from './provider.js'

export const DEFAULT_ANTIGRAVITY_MODEL = 'gemini-4-hydrogen-low'
/** Plafonds d'usage par défaut, comme Codex : le reste est pour l'utilisateur. */
export const DEFAULT_ANTIGRAVITY_RESERVE_WINDOW_PERCENT = 50
export const DEFAULT_ANTIGRAVITY_RESERVE_WEEKLY_PERCENT = 70
export const DEFAULT_ANTIGRAVITY_TIMEOUT_MS = 180_000
const RESERVE_CACHE_MS = 5 * 60_000
const USAGE_TIMEOUT_MS = 20_000
const AGENT = 'memoria-extract'

export interface AntigravityBucket {
  window: 'weekly' | 'short'
  usedPercent: number
  resetsAt: Date | null
}

export interface AntigravityProviderOptions {
  model?: string
  /** Chemin du binaire `agy` ; défaut : `$MEMORIA_AGY_BIN`, puis PATH, Homebrew. */
  command?: string
  reserveWindowPercent?: number
  reserveWeeklyPercent?: number
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  home?: string
  now?: () => number
}

/** Refus explicite de chaque famille d'actions ; un refus l'emporte sur toute autorisation de l'utilisateur. */
export const ANTIGRAVITY_SETTINGS = {
  permissions: { allow: [], deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] },
} as const

export function antigravityArgs(model: string): string[] {
  return [
    '--agent',
    AGENT,
    '--model',
    model,
    '--sandbox',
    '--disable-slash-commands',
    '--settings',
    JSON.stringify(ANTIGRAVITY_SETTINGS),
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ]
}

/** Définition de l'agent : seules les consignes de Memoria, aucun outil. */
export function antigravityAgentFile(instructions: string): string {
  return ['---', `name: ${AGENT}`, 'description: Extraction de texte, sans outil.', 'excludeDefaultComponents: true', 'tools: []', 'subagent: false', 'mainAgent: true', '---', instructions, ''].join('\n')
}

/** Réponse de `agy usage --json` → plafonds des modèles Gemini. Lève si la forme est inconnue (format changé = réserve illisible). */
export function parseAntigravityUsage(stdout: string): AntigravityBucket[] {
  const root = JSON.parse(stdout.slice(Math.max(0, stdout.indexOf('{')))) as { command?: { data?: { groups?: unknown } } }
  const groups = root.command?.data?.groups
  if (!Array.isArray(groups)) throw new Error('agy usage : champ groups absent (format changé ?)')
  const all = groups as Array<{ name?: string; description?: string; buckets?: Array<Record<string, unknown>> }>
  const gemini = all.filter(g => /gemini/i.test(`${g.name ?? ''} ${g.description ?? ''}`))
  const out: AntigravityBucket[] = []
  for (const group of gemini.length > 0 ? gemini : all) {
    for (const b of group.buckets ?? []) {
      if (typeof b['remaining_fraction'] !== 'number') continue
      const reset = typeof b['reset_time'] === 'string' ? new Date(b['reset_time']) : null
      out.push({
        window: b['window'] === 'weekly' ? 'weekly' : 'short',
        usedPercent: Math.round((1 - b['remaining_fraction']) * 100),
        resetsAt: reset && !Number.isNaN(reset.getTime()) ? reset : null,
      })
    }
  }
  if (out.length === 0) throw new Error('agy usage : aucun plafond lisible')
  return out
}

/**
 * Étapes d'une réponse sans outil. Toute AUTRE étape compte comme un outil : le
 * nom d'un outil peut servir de type d'étape, une liste noire en laisserait passer.
 */
const PLAIN_STEPS = new Set(['user_input', 'agent_response', 'checkpoint', 'error_message'])

export interface AntigravityEvents {
  conversationId: string | null
  status: string | null
  text: string
  error?: string
  /** Un outil a été demandé : la réponse n'est pas celle d'une simple extraction. */
  usedTool: boolean
  usage?: LlmUsage
}

/** Lit la sortie `stream-json` (une ligne = un événement). Les lignes illisibles sont ignorées. */
export function parseAntigravityEvents(stdout: string): AntigravityEvents {
  const out: AntigravityEvents = { conversationId: null, status: null, text: '', usedTool: false }
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue
    let o: Record<string, unknown>
    try {
      o = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const step = o['step_update'] as Record<string, unknown> | undefined
    const result = o['result'] as Record<string, unknown> | undefined
    const id = o['conversation_id'] ?? step?.['conversation_id'] ?? result?.['conversation_id']
    if (typeof id === 'string' && id !== '') out.conversationId = id
    if (step && !PLAIN_STEPS.has(String(step['step_type']))) out.usedTool = true
    if (result) {
      if (typeof result['status'] === 'string') out.status = result['status']
      if (typeof result['response'] === 'string') out.text = result['response']
      if (typeof result['error'] === 'string' && result['error'] !== '') out.error = result['error']
      const u = result['usage'] as Record<string, unknown> | undefined
      const usage: LlmUsage = {}
      if (typeof u?.['input_tokens'] === 'number') usage.input_tokens = u['input_tokens']
      if (typeof u?.['output_tokens'] === 'number') usage.output_tokens = u['output_tokens']
      if (typeof u?.['thinking_tokens'] === 'number') usage.reasoning_tokens = u['thinking_tokens']
      if (Object.keys(usage).length > 0) out.usage = usage
    }
  }
  return out
}

/** « Resets in 129h52m51s » → date, ou null. */
export function parseResetsIn(text: string, now: number): Date | null {
  const m = /resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i.exec(text)
  if (!m || (m[1] ?? m[2] ?? m[3]) === undefined) return null
  return new Date(now + ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000)
}

const USAGE_LIMIT = /RESOURCE_EXHAUSTED|quota|usage limit|rate[ _-]?limit|limit reached|out of .*credits|\b429\b/i
const AUTH_FAILED = /sign in|not logged in|not signed in|agy login|UNAUTHENTICATED|unauthori[sz]ed|\b401\b/i

/**
 * Lectures de la réserve PARTAGÉES par toutes les instances du moteur (clé :
 * binaire). Le bilan des moteurs recrée ses moteurs à chaque appel : avec un
 * cache par instance, `agy usage` (9 s mesurées le 21/12/2026) repartait à
 * chaque bilan et le tableau de bord attendait 5 s. Un échec est gardé 1 min.
 */
const USAGE_FAILURE_CACHE_MS = 60_000
type UsageEntry = { at: number; ttl: number; buckets: Promise<AntigravityBucket[]> }
/** Par environnement (le daemon n'en a qu'un : process.env), puis par binaire. */
const sharedUsage = new WeakMap<NodeJS.ProcessEnv, Map<string, UsageEntry>>()
function usageCacheFor(env: NodeJS.ProcessEnv): Map<string, UsageEntry> {
  let map = sharedUsage.get(env)
  if (!map) sharedUsage.set(env, (map = new Map()))
  return map
}

const percent = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : fallback

export class AntigravityProvider implements LlmProvider {
  readonly name = 'antigravity'
  readonly model: string
  private readonly command: string | null
  private readonly env: NodeJS.ProcessEnv
  private readonly dataDir: string
  private readonly caps: { short: number; weekly: number }
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly queue = new CallQueue()

  constructor(opts: AntigravityProviderOptions = {}) {
    this.model = opts.model?.trim() || DEFAULT_ANTIGRAVITY_MODEL
    this.env = opts.env ?? process.env
    this.command = resolveCliCommand('agy', 'MEMORIA_AGY_BIN', {
      ...(opts.command ? { command: opts.command } : {}),
      env: this.env,
      ...(opts.home ? { home: opts.home } : {}),
    })
    this.dataDir = join(opts.home ?? this.env['HOME'] ?? homedir(), '.gemini', 'antigravity-cli')
    this.caps = {
      short: percent(opts.reserveWindowPercent, DEFAULT_ANTIGRAVITY_RESERVE_WINDOW_PERCENT),
      weekly: percent(opts.reserveWeeklyPercent, DEFAULT_ANTIGRAVITY_RESERVE_WEEKLY_PERCENT),
    }
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_ANTIGRAVITY_TIMEOUT_MS
    this.now = opts.now ?? Date.now
  }

  /**
   * Binaire trouvé ET session ouverte. Jamais le quota : un secours écarté au
   * démarrage l'est pour toute la vie du service, alors qu'un quota revient.
   */
  async isAvailable(): Promise<boolean> {
    if (this.command === null) return false
    // Plafond réglé à 0 : moteur éteint par choix (config), rien à vérifier ni à lancer.
    if (this.caps.short === 0 || this.caps.weekly === 0) return false
    try {
      await this.readUsage()
      return true
    } catch (err) {
      return !AUTH_FAILED.test((err as Error).message)
    }
  }

  async complete(opts: CompleteOptions): Promise<string> {
    return (await this.completeDetailed(opts)).text
  }

  async completeDetailed(opts: CompleteOptions): Promise<CompletionResult> {
    const command = this.command
    if (command === null) throw new Error('antigravity injoignable : binaire introuvable (installer la CLI Antigravity, ou régler « command »)')
    return this.queue.run(async () => {
      await this.checkReserve()
      return this.exec(command, opts)
    })
  }

  private readUsage(): Promise<AntigravityBucket[]> {
    const at = this.now()
    const command = this.command!
    const shared = usageCacheFor(this.env)
    const known = shared.get(command)
    if (known && at - known.at >= 0 && at - known.at < known.ttl) return known.buckets
    const buckets = runProcess(command, ['usage', '--json'], '', cliEnv(command, this.env), USAGE_TIMEOUT_MS, tmpdir()).then(r => {
      if (r.timedOut) throw new Error(`agy usage : délai dépassé après ${USAGE_TIMEOUT_MS} ms`)
      if (r.spawnError) throw new Error(`agy usage injoignable : ${r.spawnError.message}`)
      const detail = `${r.stdout}\n${r.stderr}`
      if (r.code !== 0 || !r.stdout.includes('{')) throw new Error(`agy usage : ${detail.trim().replace(/\s+/g, ' ').slice(0, 300)}`)
      return parseAntigravityUsage(r.stdout)
    })
    const cache = { at, ttl: RESERVE_CACHE_MS, buckets }
    shared.set(command, cache)
    // Échec : gardé 1 min seulement (assez pour ne pas relancer à chaque bilan).
    buckets.catch(() => {
      if (shared.get(command) === cache) cache.ttl = USAGE_FAILURE_CACHE_MS
    })
    return buckets
  }

  private async checkReserve(): Promise<void> {
    const who = { provider: this.name, model: this.model }
    let buckets: AntigravityBucket[]
    try {
      buckets = await this.readUsage()
    } catch (err) {
      const message = (err as Error).message
      if (AUTH_FAILED.test(message)) throw new Error(`antigravity : session refusée (HTTP 401), relancer « agy login » : ${message}`)
      throw new SubscriptionReserveError({ ...who, reason: 'unknown', detail: `réserve illisible, dans le doute rien n’est envoyé (${message})` })
    }
    for (const b of buckets) {
      const cap = this.caps[b.window]
      if (b.usedPercent < cap) continue
      const label = b.window === 'weekly' ? 'semaine utilisée' : 'fenêtre courte utilisée'
      throw new SubscriptionReserveError({
        ...who,
        reason: b.window === 'weekly' ? 'weekly' : 'window',
        detail: `${label} à ${b.usedPercent} % (plafond ${cap} %)`,
        resetsAt: b.resetsAt,
      })
    }
  }

  private async exec(command: string, opts: CompleteOptions): Promise<CompletionResult> {
    const workDir = mkdtempSync(join(tmpdir(), 'memoria-agy-'))
    const env = cliEnv(command, this.env)
    try {
      const agents = join(workDir, '.agents', 'agents')
      mkdirSync(agents, { recursive: true })
      const instructions = [opts.system ?? '', opts.json ? JSON_DIRECTIVE : '', NO_TOOLS_DIRECTIVE].filter(s => s.trim() !== '').join('\n\n')
      writeFileSync(join(agents, `${AGENT}.md`), antigravityAgentFile(instructions), 'utf8')
      const timeoutMs = opts.timeoutMs ?? this.timeoutMs
      const input = `${JSON.stringify({ event: 'user', message: { content: framedPrompt(instructions, opts.prompt) } })}\n`
      const run = await runProcess(command, antigravityArgs(this.model), input, env, timeoutMs, workDir)
      const events = parseAntigravityEvents(run.stdout)
      await this.eraseTraces(command, events.conversationId, env, workDir)
      if (run.timedOut) throw new LlmTimeoutError({ provider: this.name, model: this.model, timeoutMs, what: 'exec' })
      if (run.spawnError) throw new Error(`antigravity injoignable : ${run.spawnError.message} (${command})`)
      if (events.error !== undefined || events.status !== 'SUCCESS') throw this.failure(events.error ?? '', run.stderr, run.code)
      if (events.usedTool) throw new Error(`antigravity : réponse invalide (modèle ${this.model}, outil demandé)`)
      if (events.text.trim() === '') throw new Error(`antigravity : réponse invalide (modèle ${this.model}, vide)`)
      return { text: opts.json ? stripJsonFence(events.text) : events.text, ...(events.usage ? { usage: events.usage } : {}) }
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  }

  /** Efface la conversation de CET appel. L'identifiant vient d'une sortie externe : rien qu'un UUID n'entre dans un chemin. */
  private async eraseTraces(command: string, id: string | null, env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
    if (id === null || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return
    await runProcess(command, ['conversations', 'clean', '-y', id], '', env, USAGE_TIMEOUT_MS, cwd)
    rmSync(join(this.dataDir, 'brain', id), { recursive: true, force: true })
  }

  /** Erreur parlante, rangée par `classifyEngineFailure` dans la bonne cause (sinon la liste de secours ne bascule pas). */
  private failure(message: string, stderr: string, code: number | null): Error {
    const detail = [message, stderr.trim()].filter(s => s !== '').join(' | ').replace(/\s+/g, ' ').slice(0, 400) || `code de sortie ${code}`
    if (USAGE_LIMIT.test(detail)) {
      if (this.command) usageCacheFor(this.env).delete(this.command)
      return new SubscriptionReserveError({ provider: this.name, model: this.model, reason: 'limit', detail, resetsAt: parseResetsIn(detail, this.now()) })
    }
    if (AUTH_FAILED.test(detail)) return new Error(`antigravity : session refusée (HTTP 401), relancer « agy login » : ${detail}`)
    return new Error(`antigravity injoignable (modèle ${this.model}, code ${code}) : ${detail}`)
  }
}
