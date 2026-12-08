/**
 * Provider « codex » : l'extraction passe par la CLI Codex d'OpenAI connectée
 * au compte ChatGPT de l'utilisateur. Pas de clé API ni de crédit : chaque
 * appel puise dans la réserve de l'ABONNEMENT, la même que celle de
 * l'utilisateur quand il travaille avec Codex.
 *
 * D'où quatre précautions, mesurées le 07/12/2026 (codex-cli 0.166.0) :
 *
 *  1. Appel ALLÉGÉ. Un `codex exec` brut embarque les consignes d'agent, les
 *     outils, la liste des skills et les sous-agents : ~18 600 jetons pour
 *     trois lignes de texte. Consignes remplacées par celles de Memoria
 *     (`model_instructions_file`), outils et extras coupés : ~5 000 jetons,
 *     dont une bonne part en cache.
 *  2. Aucune trace. `--ephemeral` : pas de fichier de session dans
 *     ~/.codex/sessions, sinon l'import automatique de Memoria (qui lit les
 *     conversations Codex) réimporterait ses propres extractions en boucle.
 *     `--ignore-user-config` : ni les MCP, ni le « notify » de l'utilisateur.
 *  3. Garde de RÉSERVE. Avant chaque appel, la réserve du compte est lue
 *     (`codex app-server`, méthode `account/rateLimits/read`, en cache
 *     quelques minutes) : au-delà du plafond réglé sur la fenêtre de 5 h ou
 *     sur la semaine, l'appel n'est pas envoyé (`SubscriptionReserveError`).
 *     Réserve illisible : refus aussi, c'est la réserve de l'utilisateur.
 *  4. Un appel à la fois par défaut (file d'attente) : un tri de masse ne
 *     lance pas dix Codex en parallèle sur la machine.
 *
 * Les données partent chez OpenAI : `codex` est classé cloud (journal des
 * envois, garde sensible), avec un prix nul à l'appel (pricing.ts).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import {
  LlmTimeoutError,
  SubscriptionReserveError,
  type CompleteOptions,
  type CompletionResult,
  type LlmProvider,
  type LlmUsage,
} from './provider.js'

/** Petit modèle rapide de Codex, suffisant pour trier des conversations (essai du 07/12/2026). */
export const DEFAULT_CODEX_MODEL = 'gpt-6-luna'
export const DEFAULT_CODEX_REASONING_EFFORT = 'low'
/** Plafond par défaut sur la fenêtre de 5 h : au-delà, la moitié restante est pour l'utilisateur. */
export const DEFAULT_CODEX_RESERVE_WINDOW_PERCENT = 50
/** Plafond par défaut sur la semaine. */
export const DEFAULT_CODEX_RESERVE_WEEKLY_PERCENT = 70
export const DEFAULT_CODEX_TIMEOUT_MS = 180_000
const RESERVE_CACHE_MS = 5 * 60_000
const RESERVE_READ_TIMEOUT_MS = 20_000
const LOGIN_CACHE_MS = 10 * 60_000

/**
 * Fonctions de Codex inutiles pour extraire du texte, coupées à chaque appel.
 * Un nom inconnu d'une version future est ignoré par Codex (hors
 * `--strict-config`, jamais passé ici).
 */
export const CODEX_DISABLED_FEATURES = [
  'apps',
  'plugins',
  'remote_plugin',
  'plugin_discovery_prefetch',
  'skill_search',
  'skill_mcp_dependency_install',
  'multi_agent',
  'multi_agent_v2',
  'code_mode_host',
  'shell_tool',
  // Sans elle, chaque appel lançait plusieurs `zsh -lc` (photo de l'environnement) pour rien.
  'shell_snapshot',
  'unified_exec',
  'image_generation',
  'view_image',
  'goals',
  'sleep_tool',
  'tool_suggest',
  'memories',
  'hooks',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'incremental_tools',
] as const

/** Fonctions à ALLUMER pour alléger : descriptions de skills omises, pas de découverte des skills de la machine. */
export const CODEX_ENABLED_FEATURES = ['omit_skill_descriptions', 'skip_host_skill_discovery'] as const

/** Consigne ajoutée aux consignes de Memoria : Codex est un agent, il doit répondre sans explorer. */
const NO_TOOLS_DIRECTIVE = 'You have no tools and nothing to explore: answer directly from the text you are given.'
const JSON_DIRECTIVE = 'Answer with a single valid JSON object only, with no text around it.'

export interface CodexRateWindow {
  usedPercent: number
  windowDurationMins?: number
  /** Secondes depuis l'époque Unix. */
  resetsAt?: number
}

export interface CodexRateLimits {
  /** Fenêtre courte (5 h). */
  primary: CodexRateWindow | null
  /** Fenêtre longue (semaine). */
  secondary: CodexRateWindow | null
  /** L'abonnement a déjà atteint sa limite (`rateLimitReachedType` ou `ordinaryUsageAllowed: false`). */
  limitReached: boolean
  planType?: string
}

export interface CodexProviderOptions {
  model?: string
  reasoningEffort?: string
  /** Chemin du binaire `codex` ; défaut : `$MEMORIA_CODEX_BIN`, puis PATH, nvm, Homebrew. */
  command?: string
  /** Plafond d'usage de la fenêtre de 5 h, en % (défaut 50). */
  reserveWindowPercent?: number
  /** Plafond d'usage de la semaine, en % (défaut 70). */
  reserveWeeklyPercent?: number
  /** Appels simultanés au plus (défaut 1). */
  maxConcurrent?: number
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  /** Dossier personnel, injectable pour les tests (recherche du binaire). */
  home?: string
  /** Lecture de la réserve, injectable pour les tests (défaut : `codex app-server`). */
  readRateLimits?: () => Promise<CodexRateLimits>
  /** Horloge, injectable pour les tests. */
  now?: () => number
}

/** Trouve le binaire `codex`, ou null. */
export function resolveCodexCommand(opts: { command?: string; env?: NodeJS.ProcessEnv; home?: string } = {}): string | null {
  const env = opts.env ?? process.env
  const explicit = opts.command?.trim() || env['MEMORIA_CODEX_BIN']?.trim()
  if (explicit) return existsSync(explicit) ? explicit : null
  const names = process.platform === 'win32' ? ['codex.cmd', 'codex.exe'] : ['codex']
  const dirs: string[] = (env['PATH'] ?? '').split(delimiter).filter(d => d !== '')
  // Un démon lancé par launchd n'a souvent qu'un PATH réduit : on regarde
  // aussi là où npm (nvm) et Homebrew installent la CLI.
  const home = opts.home ?? homedir()
  const nvm = join(home, '.nvm', 'versions', 'node')
  try {
    for (const version of readdirSync(nvm).sort().reverse()) dirs.push(join(nvm, version, 'bin'))
  } catch {
    /* pas de nvm */
  }
  dirs.push('/opt/homebrew/bin', '/usr/local/bin', join(home, '.local', 'bin'))
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

/**
 * Environnement du processus fils : la CLI npm commence par
 * `#!/usr/bin/env node`, il faut donc que `node` soit dans le PATH, même sous
 * launchd. On met devant le node qui fait tourner Memoria et le dossier du binaire.
 */
function childEnv(command: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const path = [dirname(process.execPath), dirname(command), env['PATH'] ?? ''].filter(p => p !== '').join(delimiter)
  return { ...env, PATH: path, NO_COLOR: '1' }
}

/** Arguments d'un appel allégé (voir l'en-tête). `-` : le prompt arrive sur l'entrée standard. */
export function codexExecArgs(opts: { model: string; reasoningEffort: string; instructionsFile: string; workDir: string }): string[] {
  const toml = (value: string): string => JSON.stringify(value)
  const args = [
    'exec',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    '-C',
    opts.workDir,
    '-m',
    opts.model,
    '-c',
    `model_reasoning_effort=${toml(opts.reasoningEffort)}`,
    '-c',
    `model_instructions_file=${toml(opts.instructionsFile)}`,
    '-c',
    'web_search="disabled"',
  ]
  for (const feature of CODEX_DISABLED_FEATURES) args.push('-c', `features.${feature}=false`)
  for (const feature of CODEX_ENABLED_FEATURES) args.push('-c', `features.${feature}=true`)
  args.push('--json', '-')
  return args
}

export interface CodexEvents {
  /** Dernier message de l'agent, ou null. */
  text: string | null
  usage?: LlmUsage
  /** Erreur annoncée par Codex (`turn.failed`, `error`). */
  error?: string
}

/** Lit la sortie JSONL de `codex exec --json`. Les lignes illisibles sont ignorées. */
export function parseCodexEvents(stdout: string): CodexEvents {
  const out: CodexEvents = { text: null }
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event: Record<string, unknown>
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    const type = event['type']
    if (type === 'item.completed') {
      const item = event['item'] as Record<string, unknown> | undefined
      if (item && item['type'] === 'agent_message' && typeof item['text'] === 'string') out.text = item['text']
    } else if (type === 'turn.completed') {
      const u = event['usage'] as Record<string, unknown> | undefined
      if (u) {
        const usage: LlmUsage = {}
        if (typeof u['input_tokens'] === 'number') usage.input_tokens = u['input_tokens']
        if (typeof u['output_tokens'] === 'number') usage.output_tokens = u['output_tokens']
        if (typeof u['reasoning_output_tokens'] === 'number') usage.reasoning_tokens = u['reasoning_output_tokens']
        if (Object.keys(usage).length > 0) out.usage = usage
      }
    } else if (type === 'turn.failed') {
      const err = event['error'] as Record<string, unknown> | undefined
      out.error = typeof err?.['message'] === 'string' ? err['message'] : 'tour en échec'
    } else if (type === 'error' && typeof event['message'] === 'string') {
      out.error = event['message']
    }
  }
  return out
}

/** Ce que stderr dit d'utile : sans le bruit connu (rafraîchissement du catalogue de modèles). */
function stderrDetail(stderr: string): string {
  return stderr
    .split('\n')
    .filter(l => l.trim() !== '' && !/models_manager|failed to refresh available models/.test(l))
    .join(' ')
    .trim()
    .slice(-300)
}

const USAGE_LIMIT = /usage limit|rate[ _-]?limit|limit reached|hit your .*limit|too many requests|\b429\b/i
const AUTH_FAILED = /not logged in|please log ?in|codex login|unauthori[sz]ed|\b401\b|token (?:has )?expired|sign in again|refresh token/i
const NETWORK = /stream disconnected|error sending request|connection (?:refused|reset|closed)|network|dns|timed out|could not connect/i

interface RunResult {
  stdout: string
  stderr: string
  code: number | null
  timedOut: boolean
  spawnError?: Error
}

function runProcess(command: string, args: string[], input: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<RunResult> {
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const finish = (r: RunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], shell: process.platform === 'win32' })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 2_000).unref()
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c: string) => (stdout += c))
    child.stderr.on('data', (c: string) => (stderr += c))
    child.on('error', err => finish({ stdout, stderr, code: null, timedOut, spawnError: err }))
    child.on('close', code => finish({ stdout, stderr, code, timedOut }))
    // Entrée FERMÉE après le prompt : un stdin laissé ouvert bloque `codex exec` pour toujours.
    child.stdin.on('error', () => {
      /* le processus est déjà parti : l'erreur sort par close/error */
    })
    child.stdin.end(input)
  })
}

/**
 * Lit la réserve du compte par `codex app-server` (JSON-RPC sur stdin/stdout) :
 * initialize, initialized, puis `account/rateLimits/read`. Lève en cas d'échec.
 */
export function readCodexRateLimits(command: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = RESERVE_READ_TIMEOUT_MS): Promise<CodexRateLimits> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const child = spawn(command, ['app-server'], { env: childEnv(command, env), stdio: ['pipe', 'pipe', 'pipe'], shell: process.platform === 'win32' })
    const done = (err: Error | null, value?: CodexRateLimits): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdin.end()
      child.kill('SIGTERM')
      if (err) reject(err)
      else resolve(value!)
    }
    const timer = setTimeout(() => done(new Error(`codex app-server : réserve illisible, délai dépassé après ${timeoutMs} ms`)), timeoutMs)
    child.on('error', err => done(new Error(`codex app-server injoignable : ${err.message}`)))
    child.on('close', code => done(new Error(`codex app-server arrêté (code ${code}) avant de donner la réserve`)))
    child.stdin.on('error', () => {
      /* idem runProcess */
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let nl: number
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line.startsWith('{')) continue
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (msg['id'] !== 2) continue
        if (msg['error']) {
          done(new Error(`codex app-server : réserve refusée : ${JSON.stringify(msg['error']).slice(0, 200)}`))
          return
        }
        try {
          done(null, toRateLimits(msg['result']))
        } catch (err) {
          done(err as Error)
        }
      }
    })
    const send = (obj: unknown): void => {
      child.stdin.write(`${JSON.stringify(obj)}\n`)
    }
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'memoria', version: '0.1.0' } } })
    send({ method: 'initialized', params: {} })
    send({ id: 2, method: 'account/rateLimits/read', params: {} })
  })
}

function toWindow(raw: unknown): CodexRateWindow | null {
  if (!raw || typeof raw !== 'object') return null
  const w = raw as Record<string, unknown>
  if (typeof w['usedPercent'] !== 'number') return null
  const out: CodexRateWindow = { usedPercent: w['usedPercent'] }
  if (typeof w['windowDurationMins'] === 'number') out.windowDurationMins = w['windowDurationMins']
  if (typeof w['resetsAt'] === 'number') out.resetsAt = w['resetsAt']
  return out
}

/** Réponse de `account/rateLimits/read` → réserve. Lève si la forme est inconnue (format changé = réserve illisible). */
export function toRateLimits(result: unknown): CodexRateLimits {
  if (!result || typeof result !== 'object') throw new Error('codex app-server : réponse de réserve vide')
  const r = result as Record<string, unknown>
  const limits = r['rateLimits'] as Record<string, unknown> | undefined
  if (!limits || typeof limits !== 'object') throw new Error('codex app-server : champ rateLimits absent (format changé ?)')
  const primary = toWindow(limits['primary'])
  const secondary = toWindow(limits['secondary'])
  if (primary === null && secondary === null) throw new Error('codex app-server : ni fenêtre de 5 h ni semaine dans la réserve')
  const out: CodexRateLimits = {
    primary,
    secondary,
    limitReached: (limits['rateLimitReachedType'] ?? null) !== null || r['ordinaryUsageAllowed'] === false,
  }
  if (typeof limits['planType'] === 'string') out.planType = limits['planType']
  return out
}

const resetDate = (w: CodexRateWindow | null): Date | null => (w?.resetsAt ? new Date(w.resetsAt * 1000) : null)

/** Refus de réserve à lever, ou null si l'appel peut partir. */
export function reserveVerdict(
  limits: CodexRateLimits,
  caps: { window: number; weekly: number },
  who: { provider: string; model: string },
): SubscriptionReserveError | null {
  if (limits.limitReached) {
    return new SubscriptionReserveError({ ...who, reason: 'limit', detail: 'limite de l’abonnement atteinte', resetsAt: resetDate(limits.primary) })
  }
  if (limits.primary && limits.primary.usedPercent >= caps.window) {
    return new SubscriptionReserveError({
      ...who,
      reason: 'window',
      detail: `fenêtre de 5 h utilisée à ${limits.primary.usedPercent} % (plafond ${caps.window} %)`,
      resetsAt: resetDate(limits.primary),
    })
  }
  if (limits.secondary && limits.secondary.usedPercent >= caps.weekly) {
    return new SubscriptionReserveError({
      ...who,
      reason: 'weekly',
      detail: `semaine utilisée à ${limits.secondary.usedPercent} % (plafond ${caps.weekly} %)`,
      resetsAt: resetDate(limits.secondary),
    })
  }
  return null
}

function clampPercent(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : fallback
}

export class CodexProvider implements LlmProvider {
  readonly name = 'codex'
  readonly model: string
  private readonly reasoningEffort: string
  private readonly command: string | null
  private readonly env: NodeJS.ProcessEnv
  private readonly timeoutMs: number
  private readonly caps: { window: number; weekly: number }
  private readonly maxConcurrent: number
  private readonly readRateLimits: () => Promise<CodexRateLimits>
  private readonly now: () => number
  private active = 0
  private readonly waiters: Array<() => void> = []
  private reserveCache: { at: number; limits: Promise<CodexRateLimits> } | null = null
  private loginCache: { at: number; ok: Promise<boolean> } | null = null

  constructor(opts: CodexProviderOptions = {}) {
    this.model = opts.model?.trim() || DEFAULT_CODEX_MODEL
    this.reasoningEffort = opts.reasoningEffort?.trim() || DEFAULT_CODEX_REASONING_EFFORT
    this.env = opts.env ?? process.env
    this.command = resolveCodexCommand({
      ...(opts.command ? { command: opts.command } : {}),
      env: this.env,
      ...(opts.home ? { home: opts.home } : {}),
    })
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CODEX_TIMEOUT_MS
    this.caps = {
      window: clampPercent(opts.reserveWindowPercent, DEFAULT_CODEX_RESERVE_WINDOW_PERCENT),
      weekly: clampPercent(opts.reserveWeeklyPercent, DEFAULT_CODEX_RESERVE_WEEKLY_PERCENT),
    }
    this.maxConcurrent = Math.max(1, Math.floor(opts.maxConcurrent ?? 1))
    this.now = opts.now ?? Date.now
    const command = this.command
    this.readRateLimits =
      opts.readRateLimits ??
      (() => (command ? readCodexRateLimits(command, this.env) : Promise.reject(new Error('codex introuvable'))))
  }

  /** Binaire trouvé ET session ChatGPT ouverte (`codex login status`, en cache 10 min). */
  isAvailable(): Promise<boolean> {
    const command = this.command
    if (command === null) return Promise.resolve(false)
    const at = this.now()
    if (this.loginCache && at - this.loginCache.at < LOGIN_CACHE_MS) return this.loginCache.ok
    const ok = runProcess(command, ['login', 'status'], '', childEnv(command, this.env), 20_000).then(
      r => r.code === 0 && !r.timedOut,
      () => false,
    )
    this.loginCache = { at, ok }
    return ok
  }

  async complete(opts: CompleteOptions): Promise<string> {
    return (await this.completeDetailed(opts)).text
  }

  async completeDetailed(opts: CompleteOptions): Promise<CompletionResult> {
    const command = this.command
    if (command === null) {
      throw new Error('codex injoignable : binaire introuvable (installer la CLI Codex, ou régler llm.extraction.command)')
    }
    await this.acquire()
    try {
      await this.checkReserve()
      return await this.exec(command, opts)
    } finally {
      this.release()
    }
  }

  /** Réserve du compte, lue au plus toutes les 5 min (les appels simultanés partagent la même lecture). */
  private async checkReserve(): Promise<void> {
    const at = this.now()
    let cache = this.reserveCache
    if (!cache || at - cache.at >= RESERVE_CACHE_MS) {
      const pending = this.readRateLimits()
      cache = { at, limits: pending }
      this.reserveCache = cache
      // Échec de lecture : ne pas le garder 5 min en cache, on réessaiera au prochain appel.
      pending.catch(() => {
        if (this.reserveCache?.limits === pending) this.reserveCache = null
      })
    }
    let limits: CodexRateLimits
    try {
      limits = await cache.limits
    } catch {
      // Un raté de lecture passager ne doit pas couper l'extraction : une
      // seconde lecture, et seulement ensuite le refus.
      try {
        const retry = this.readRateLimits()
        limits = await retry
        this.reserveCache = { at: this.now(), limits: retry }
      } catch (err) {
        throw this.unreadableReserve(err)
      }
    }
    const refusal = reserveVerdict(limits, this.caps, { provider: this.name, model: this.model })
    if (refusal) throw refusal
  }

  private unreadableReserve(err: unknown): SubscriptionReserveError {
    return new SubscriptionReserveError({
      provider: this.name,
      model: this.model,
      reason: 'unknown',
      detail: `réserve illisible, dans le doute rien n’est envoyé (${(err as Error).message})`,
    })
  }

  private async exec(command: string, opts: CompleteOptions): Promise<CompletionResult> {
    const workDir = mkdtempSync(join(tmpdir(), 'memoria-codex-'))
    try {
      const instructionsFile = join(workDir, 'instructions.md')
      const instructions = [opts.system ?? '', opts.json ? JSON_DIRECTIVE : '', NO_TOOLS_DIRECTIVE].filter(s => s.trim() !== '').join('\n\n')
      writeFileSync(instructionsFile, instructions, 'utf8')
      const timeoutMs = opts.timeoutMs ?? this.timeoutMs
      const args = codexExecArgs({ model: this.model, reasoningEffort: this.reasoningEffort, instructionsFile, workDir })
      const run = await runProcess(command, args, opts.prompt, childEnv(command, this.env), timeoutMs)
      if (run.timedOut) throw new LlmTimeoutError({ provider: this.name, model: this.model, timeoutMs, what: 'exec' })
      if (run.spawnError) throw new Error(`codex injoignable : ${run.spawnError.message} (${command})`)
      const events = parseCodexEvents(run.stdout)
      if (events.text !== null && events.error === undefined && run.code === 0) {
        return { text: events.text, ...(events.usage ? { usage: events.usage } : {}) }
      }
      throw this.failure(events.error ?? '', stderrDetail(run.stderr), run.code)
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  }

  /** Erreur parlante, rangée par `classifyEngineFailure` dans la bonne cause. */
  private failure(eventError: string, stderr: string, code: number | null): Error {
    const detail = [eventError, stderr].filter(s => s !== '').join(' | ').slice(0, 400) || `code de sortie ${code}`
    if (USAGE_LIMIT.test(detail)) {
      // La limite de l'abonnement est atteinte côté OpenAI : on oublie la réserve en cache pour la relire.
      this.reserveCache = null
      return new SubscriptionReserveError({ provider: this.name, model: this.model, reason: 'limit', detail })
    }
    if (AUTH_FAILED.test(detail)) {
      this.loginCache = null
      return new Error(`codex : session ChatGPT refusée (HTTP 401), relancer « codex login » : ${detail}`)
    }
    if (NETWORK.test(detail)) return new Error(`codex injoignable (réseau) : ${detail}`)
    return new Error(`codex exec en échec (modèle ${this.model}, code ${code}) : ${detail}`)
  }

  private async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active++
      return
    }
    // Place passée de main à main par release() : `active` ne bouge pas.
    await new Promise<void>(resolve => this.waiters.push(resolve))
  }

  private release(): void {
    const next = this.waiters.shift()
    if (next) next()
    else this.active--
  }
}
