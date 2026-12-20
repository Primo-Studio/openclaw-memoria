/**
 * Provider « grok » : l'extraction passe par la CLI Grok connectée au compte
 * grok.com de l'utilisateur. Pas de clé API : chaque appel puise dans son
 * abonnement. Prévu comme moteur de SECOURS (`llm.extraction.fallback`).
 *
 * Précautions, mesurées le 19/12/2026 (grok 1.0.112) :
 *
 *  1. Appel ISOLÉ. Grok charge tout seul la configuration de Claude Code (hooks,
 *     serveurs MCP dont Memoria, skills) : Memoria se serait capturée elle-même.
 *     `HOME` vide, `GROK_HOME` réel (il ne sert qu'à la session ouverte).
 *  2. Aucun OUTIL. Grok est un agent et le texte à trier n'est pas de confiance :
 *     liste d'outils vidée, règles de refus, un seul tour. `--permission-mode`
 *     explicite, car la configuration de l'utilisateur peut tout approuver.
 *  3. Aucune TRACE. La CLI garde chaque conversation, et `sessions delete` laisse
 *     le texte dans `prompt_history.jsonl` : le dossier de sessions propre à
 *     l'appel (un par dossier de travail, unique) est effacé en entier.
 *  4. PLAFOND par jour. La réserve du compte n'est pas lisible sans fenêtre, donc
 *     Memoria compte ses appels et s'arrête à `max_calls_per_day` : un import
 *     entier ne vide pas l'abonnement de l'utilisateur.
 *
 * Les données partent chez xAI : `grok` est classé cloud.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CallQueue, cliEnv, framedPrompt, JSON_DIRECTIVE, NO_TOOLS_DIRECTIVE, resolveCliCommand, runProcess, stripJsonFence } from './cli-process.js'
import {
  LlmTimeoutError,
  SubscriptionReserveError,
  type CompleteOptions,
  type CompletionResult,
  type LlmProvider,
  type LlmUsage,
} from './provider.js'

export const DEFAULT_GROK_MODEL = 'grok-4.7-build-fast'
export const DEFAULT_GROK_REASONING_EFFORT = 'low'
/** Appels par jour au plus : le reste de l'abonnement est pour l'utilisateur. */
export const DEFAULT_GROK_MAX_CALLS_PER_DAY = 200
export const DEFAULT_GROK_TIMEOUT_MS = 180_000
const LOGIN_CACHE_MS = 10 * 60_000

export interface GrokProviderOptions {
  model?: string
  reasoningEffort?: string
  /** Chemin du binaire `grok` ; défaut : `$MEMORIA_GROK_BIN`, puis PATH, nvm, Homebrew. */
  command?: string
  maxCallsPerDay?: number
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  /** Dossier personnel réel, injectable pour les tests. */
  home?: string
  /** Compteur du jour ; défaut : `~/.memoria/grok-calls.json` (survit à un redémarrage). */
  counterFile?: string
  now?: () => number
}

/** Arguments d'un appel isolé (voir l'en-tête). */
export function grokArgs(opts: { model: string; reasoningEffort: string; promptFile: string; systemFile: string; workDir: string }): string[] {
  const args = [
    '--prompt-file',
    opts.promptFile,
    '--verbatim',
    '--system-prompt-file',
    opts.systemFile,
    '--output-format',
    'json',
    '-m',
    opts.model,
    '--reasoning-effort',
    opts.reasoningEffort,
    // Une liste vide laisserait TOUS les outils : on n'en garde qu'un, anodin, puis on le retire.
    '--tools',
    'todo_write',
    '--disallowed-tools',
    'todo_write',
    '--permission-mode',
    'dontAsk',
    '--disable-web-search',
    '--no-memory',
    '--no-subagents',
    '--no-plan',
    '--max-turns',
    '1',
    '--cwd',
    opts.workDir,
  ]
  for (const rule of ['Bash', 'Edit', 'Write', 'Read', 'Grep', 'WebFetch', 'MCPTool']) args.push('--deny', rule)
  return args
}

export interface GrokOutput {
  text: string | null
  stopReason?: string
  isError: boolean
  usage?: LlmUsage
  /** Message d'une sortie `{"type":"error"}`. */
  error?: string
}

/** Lit la sortie `--output-format json` (un seul objet). `null` : rien d'exploitable. */
export function parseGrokOutput(stdout: string): GrokOutput | null {
  const start = stdout.indexOf('{')
  const end = stdout.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let o: Record<string, unknown>
  try {
    o = JSON.parse(stdout.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
  if (o['type'] === 'error') return { text: null, isError: true, error: typeof o['message'] === 'string' ? o['message'] : 'erreur' }
  const out: GrokOutput = { text: typeof o['text'] === 'string' ? o['text'] : null, isError: o['is_error'] === true }
  if (typeof o['stopReason'] === 'string') out.stopReason = o['stopReason']
  const u = o['usage'] as Record<string, unknown> | undefined
  if (u) {
    const usage: LlmUsage = {}
    if (typeof u['input_tokens'] === 'number') {
      // `input_tokens` ne compte pas ce qui vient du cache : on additionne, comme les autres moteurs.
      usage.input_tokens = u['input_tokens'] + (typeof u['cache_read_input_tokens'] === 'number' ? u['cache_read_input_tokens'] : 0)
    }
    if (typeof u['output_tokens'] === 'number') usage.output_tokens = u['output_tokens']
    if (typeof u['reasoning_tokens'] === 'number') usage.reasoning_tokens = u['reasoning_tokens']
    if (Object.keys(usage).length > 0) out.usage = usage
  }
  return out
}

/** Fin de tour normale : `end_turn` ou `EndTurn` selon les versions. */
const isEndTurn = (reason: string | undefined): boolean => reason === undefined || /^end_?turn$/i.test(reason)

const USAGE_LIMIT = /\b402\b|payment required|balance exhausted|usage limit|rate[ _-]?limit|limit reached|quota|too many requests|\b429\b/i
const AUTH_FAILED = /not signed in|not authenticated|not logged in|grok login|unauthori[sz]ed|\b401\b|(?:token|session) (?:has )?expired/i

export class GrokProvider implements LlmProvider {
  readonly name = 'grok'
  readonly model: string
  private readonly reasoningEffort: string
  private readonly command: string | null
  private readonly env: NodeJS.ProcessEnv
  private readonly grokHome: string
  private readonly counterFile: string
  private readonly maxCallsPerDay: number
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly queue = new CallQueue()
  private loginCache: { at: number; ok: Promise<boolean> } | null = null

  constructor(opts: GrokProviderOptions = {}) {
    this.model = opts.model?.trim() || DEFAULT_GROK_MODEL
    this.reasoningEffort = opts.reasoningEffort?.trim() || DEFAULT_GROK_REASONING_EFFORT
    this.env = opts.env ?? process.env
    const home = opts.home ?? this.env['HOME'] ?? homedir()
    this.command = resolveCliCommand('grok', 'MEMORIA_GROK_BIN', { ...(opts.command ? { command: opts.command } : {}), env: this.env, home })
    this.grokHome = this.env['GROK_HOME']?.trim() || join(home, '.grok')
    this.counterFile = opts.counterFile ?? join(home, '.memoria', 'grok-calls.json')
    const max = opts.maxCallsPerDay
    this.maxCallsPerDay = typeof max === 'number' && Number.isFinite(max) ? Math.max(0, Math.floor(max)) : DEFAULT_GROK_MAX_CALLS_PER_DAY
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_GROK_TIMEOUT_MS
    this.now = opts.now ?? Date.now
  }

  /** Binaire trouvé ET session ouverte (`grok models`, en cache 10 min). Jamais le plafond : il se lève tout seul. */
  isAvailable(): Promise<boolean> {
    const command = this.command
    if (command === null) return Promise.resolve(false)
    const at = this.now()
    if (this.loginCache && at - this.loginCache.at < LOGIN_CACHE_MS) return this.loginCache.ok
    const home = mkdtempSync(join(tmpdir(), 'memoria-grok-'))
    const ok = runProcess(command, ['models'], '', this.isolatedEnv(command, home), 20_000, home).then(r => {
      rmSync(home, { recursive: true, force: true })
      // La CLI rend 0 même déconnectée : seul le texte le dit.
      return r.code === 0 && !r.timedOut && !AUTH_FAILED.test(`${r.stdout}\n${r.stderr}`)
    })
    this.loginCache = { at, ok }
    return ok
  }

  async complete(opts: CompleteOptions): Promise<string> {
    return (await this.completeDetailed(opts)).text
  }

  async completeDetailed(opts: CompleteOptions): Promise<CompletionResult> {
    const command = this.command
    if (command === null) throw new Error('grok injoignable : binaire introuvable (installer la CLI Grok, ou régler « command »)')
    return this.queue.run(async () => {
      this.countCall()
      return this.exec(command, opts)
    })
  }

  private isolatedEnv(command: string, home: string): NodeJS.ProcessEnv {
    return { ...cliEnv(command, this.env), HOME: home, GROK_HOME: this.grokHome, GROK_MEMORY: '0', GROK_SUBAGENTS: '0', GROK_TELEMETRY_ENABLED: '0' }
  }

  /** Compte l'appel AVANT l'envoi ; au-delà du plafond du jour, refus sans rien envoyer. */
  private countCall(): void {
    const d = new Date(this.now())
    const two = (n: number): string => String(n).padStart(2, '0')
    const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
    let calls = 0
    try {
      const saved = JSON.parse(readFileSync(this.counterFile, 'utf8')) as { day?: unknown; calls?: unknown }
      if (saved.day === day && typeof saved.calls === 'number') calls = saved.calls
    } catch {
      /* premier appel, ou compteur illisible : on repart de zéro */
    }
    if (calls >= this.maxCallsPerDay) {
      throw new SubscriptionReserveError({
        provider: this.name,
        model: this.model,
        reason: 'window',
        detail: `${calls} appels aujourd’hui (plafond ${this.maxCallsPerDay} par jour)`,
        resetsAt: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1),
      })
    }
    mkdirSync(dirname(this.counterFile), { recursive: true })
    writeFileSync(this.counterFile, JSON.stringify({ day, calls: calls + 1 }), 'utf8')
  }

  private async exec(command: string, opts: CompleteOptions): Promise<CompletionResult> {
    // Chemin réel : c'est lui que Grok encode pour nommer le dossier de sessions.
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'memoria-grok-')))
    try {
      const home = join(workDir, 'home')
      const cwd = join(workDir, 'vide')
      mkdirSync(home)
      mkdirSync(cwd)
      const promptFile = join(workDir, 'prompt.txt')
      const systemFile = join(workDir, 'system.txt')
      const instructions = [opts.system ?? '', opts.json ? JSON_DIRECTIVE : '', NO_TOOLS_DIRECTIVE].filter(s => s.trim() !== '').join('\n\n')
      writeFileSync(systemFile, instructions, 'utf8')
      writeFileSync(promptFile, framedPrompt(instructions, opts.prompt), 'utf8')
      const timeoutMs = opts.timeoutMs ?? this.timeoutMs
      const args = grokArgs({ model: this.model, reasoningEffort: this.reasoningEffort, promptFile, systemFile, workDir: cwd })
      let run
      try {
        run = await runProcess(command, args, '', this.isolatedEnv(command, home), timeoutMs, cwd)
      } finally {
        await this.eraseTraces(command, home, cwd)
      }
      if (run.timedOut) throw new LlmTimeoutError({ provider: this.name, model: this.model, timeoutMs, what: 'exec' })
      if (run.spawnError) throw new Error(`grok injoignable : ${run.spawnError.message} (${command})`)
      const out = parseGrokOutput(run.stdout)
      if (out === null || out.error !== undefined) throw this.failure(out?.error ?? '', run.stderr, run.code)
      // Du texte peut accompagner un arrêt anormal (outil demandé, budget) : ce n'est pas une réponse.
      if (out.isError || !isEndTurn(out.stopReason) || out.text === null || out.text.trim() === '') {
        if (USAGE_LIMIT.test(run.stderr) || AUTH_FAILED.test(run.stderr)) throw this.failure('', run.stderr, run.code)
        throw new Error(`grok : réponse invalide (modèle ${this.model}, arrêt ${out.stopReason ?? 'inconnu'})`)
      }
      return { text: opts.json ? stripJsonFence(out.text) : out.text, ...(out.usage ? { usage: out.usage } : {}) }
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  }

  /** Efface la conversation : index de recherche de la CLI, puis tout le dossier de sessions de CE dossier de travail. */
  private async eraseTraces(command: string, home: string, cwd: string): Promise<void> {
    const dir = join(this.grokHome, 'sessions', encodeURIComponent(cwd))
    try {
      const { readdir } = await import('node:fs/promises')
      const ids = (await readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
      for (const id of ids) await runProcess(command, ['sessions', 'delete', id], '', this.isolatedEnv(command, home), 20_000, cwd)
    } catch {
      /* aucune session écrite (échec avant l'envoi) */
    }
    rmSync(dir, { recursive: true, force: true })
  }

  /** Erreur parlante, rangée par `classifyEngineFailure` dans la bonne cause (sinon la liste de secours ne bascule pas). */
  private failure(message: string, stderr: string, code: number | null): Error {
    const detail = [message, stderr.trim()].filter(s => s !== '').join(' | ').replace(/\s+/g, ' ').slice(0, 400) || `code de sortie ${code}`
    if (USAGE_LIMIT.test(detail)) return new SubscriptionReserveError({ provider: this.name, model: this.model, reason: 'limit', detail })
    if (AUTH_FAILED.test(detail)) {
      this.loginCache = null
      return new Error(`grok : session refusée (HTTP 401), relancer « grok login » : ${detail}`)
    }
    return new Error(`grok injoignable (modèle ${this.model}, code ${code}) : ${detail}`)
  }
}
