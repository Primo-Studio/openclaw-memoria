/**
 * Moteur « codex » (abonnement ChatGPT par la CLI Codex) et liste de secours.
 * Tout passe par un FAUX binaire `codex` (script node) : jamais la vraie CLI,
 * jamais la réserve réelle de l'utilisateur.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  classifyEngineFailure,
  engineWaitFailure,
  isEnginesBenchedError,
  CodexProvider,
  FallbackLlmProvider,
  isPersistentEngineFailure,
  isSubscriptionReserveError,
  LlmTimeoutError,
  parseCodexEvents,
  readCodexRateLimits,
  resolveLlmProfile,
  reserveVerdict,
  SubscriptionReserveError,
  type CodexRateLimits,
  type LlmProvider,
} from '../src/llm/index.js'

let dir: string
let bin: string
let log: string

/**
 * Faux `codex` : `login status`, `app-server` (réserve lue dans FAKE_LIMITS) et
 * `exec` (consigne les arguments, l'entrée et les consignes dans FAKE_LOG, puis
 * répond selon FAKE_MODE).
 */
const FAKE = String.raw`#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
const logFile = process.env.FAKE_LOG
const note = obj => fs.appendFileSync(logFile, JSON.stringify(obj) + '\n')
if (args[0] === 'login') process.exit(process.env.FAKE_LOGGED_OUT ? 1 : 0)
if (args[0] === 'app-server') {
  let buf = ''
  process.stdin.on('data', c => {
    buf += c
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      const msg = JSON.parse(line)
      if (msg.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\n')
      if (msg.id === 2) { note({ reserve: true }); process.stdout.write(JSON.stringify({ id: 2, result: JSON.parse(process.env.FAKE_LIMITS) }) + '\n') }
    }
  })
  return
}
let input = ''
process.stdin.on('data', c => (input += c))
process.stdin.on('end', async () => {
  const at = args.indexOf('-c')
  const instr = args.find(a => a.startsWith('model_instructions_file='))
  const file = instr ? JSON.parse(instr.slice('model_instructions_file='.length)) : null
  note({ start: Date.now(), args, input, instructions: file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null })
  const mode = process.env.FAKE_MODE || 'ok'
  if (mode === 'hang') return setInterval(() => {}, 1000)
  if (mode === 'slow') await new Promise(r => setTimeout(r, 300))
  note({ end: Date.now() })
  if (mode === 'limit') {
    process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again later." } }) + '\n')
    process.exit(1)
  }
  if (mode === 'auth') { process.stderr.write('Error: Not logged in. Run codex login.\n'); process.exit(1) }
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 't' }) + '\n')
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text: process.env.FAKE_TEXT || '{"facts":[]}' } }) + '\n')
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 42, reasoning_output_tokens: 0 } }) + '\n')
})
`

const FREE: CodexRateLimits = { primary: { usedPercent: 10 }, secondary: { usedPercent: 20 }, limitReached: false }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memoria-codex-test-'))
  bin = join(dir, 'codex')
  log = join(dir, 'calls.log')
  writeFileSync(bin, FAKE)
  chmodSync(bin, 0o755)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: dir,
  FAKE_LOG: join(dir, 'calls.log'),
  FAKE_LIMITS: JSON.stringify({ ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 20 }, rateLimitReachedType: null, planType: 'team' } }),
  ...extra,
})

const calls = (): Array<Record<string, unknown>> =>
  existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>) : []
const execCalls = () => calls().filter(c => 'args' in c)

describe('CodexProvider', () => {
  it('appel allégé : prompt sur l’entrée, consignes de Memoria, outils coupés, aucune trace, texte et jetons rendus', async () => {
    const p = new CodexProvider({ command: bin, env: env({ FAKE_TEXT: '{"facts":["a"]}' }), readRateLimits: async () => FREE })
    const out = await p.completeDetailed({ system: 'SYSTEME', prompt: 'TEXTE', json: true })
    expect(out.text).toBe('{"facts":["a"]}')
    expect(out.usage).toEqual({ input_tokens: 5000, output_tokens: 42, reasoning_tokens: 0 })
    const [call] = execCalls()
    const args = call!['args'] as string[]
    expect(args[0]).toBe('exec')
    for (const flag of ['--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '--json']) expect(args).toContain(flag)
    expect(args[args.indexOf('-m') + 1]).toBe('gpt-6-luna')
    expect(args).toContain('model_reasoning_effort="low"')
    expect(args).toContain('features.shell_tool=false')
    expect(args).toContain('features.multi_agent=false')
    expect(args).toContain('features.shell_snapshot=false')
    expect(args.at(-1)).toBe('-')
    expect(call!['input']).toBe('TEXTE')
    expect(call!['instructions']).toContain('SYSTEME')
    expect(call!['instructions']).toContain('valid JSON object')
  })

  it('réserve au-delà du plafond de 5 h : rien n’est envoyé, refus rangé « plafond atteint » et persistant', async () => {
    const p = new CodexProvider({
      command: bin,
      env: env(),
      reserveWindowPercent: 50,
      readRateLimits: async () => ({ primary: { usedPercent: 55, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 10 }, limitReached: false }),
    })
    const err = await p.complete({ prompt: 'x' }).catch((e: unknown) => e)
    expect(isSubscriptionReserveError(err)).toBe(true)
    expect((err as SubscriptionReserveError).reason).toBe('window')
    expect((err as SubscriptionReserveError).resetsAt?.getTime()).toBe(1_800_000_000_000)
    expect(execCalls()).toHaveLength(0)
    const failure = classifyEngineFailure(err)
    expect(failure?.cause).toBe('reserve_reached')
    expect(isPersistentEngineFailure(failure)).toBe(true)
  })

  it('plafond de la semaine, et limite de l’abonnement déjà atteinte', () => {
    const who = { provider: 'codex', model: 'm' }
    expect(reserveVerdict({ primary: { usedPercent: 0 }, secondary: { usedPercent: 70 }, limitReached: false }, { window: 50, weekly: 70 }, who)?.reason).toBe('weekly')
    expect(reserveVerdict({ primary: { usedPercent: 0 }, secondary: { usedPercent: 69 }, limitReached: false }, { window: 50, weekly: 70 }, who)).toBeNull()
    expect(reserveVerdict({ primary: null, secondary: null, limitReached: true }, { window: 50, weekly: 70 }, who)?.reason).toBe('limit')
  })

  it('réserve illisible une fois : relue aussitôt, l’appel part', async () => {
    let reads = 0
    const p = new CodexProvider({
      command: bin,
      env: env(),
      readRateLimits: async () => {
        reads++
        if (reads === 1) throw new Error('app-server muet')
        return FREE
      },
    })
    await expect(p.complete({ prompt: 'x' })).resolves.toBe('{"facts":[]}')
    expect(reads).toBe(2)
  })

  it('réserve illisible deux fois : rien n’est envoyé, rangé « injoignable » (passager), relue au prochain appel', async () => {
    let reads = 0
    const p = new CodexProvider({
      command: bin,
      env: env(),
      readRateLimits: async () => {
        reads++
        if (reads <= 2) throw new Error('app-server muet')
        return FREE
      },
    })
    const err = await p.complete({ prompt: 'x' }).catch((e: unknown) => e)
    expect((err as SubscriptionReserveError).reason).toBe('unknown')
    expect(execCalls()).toHaveLength(0)
    const failure = classifyEngineFailure(err)
    expect(failure).toEqual({ cause: 'unreachable', error_class: 'reserve_unknown' })
    expect(isPersistentEngineFailure(failure)).toBe(false)
    await expect(p.complete({ prompt: 'x' })).resolves.toBe('{"facts":[]}')
    expect(reads).toBe(3)
  })

  it('réserve lue une fois pour plusieurs appels (cache)', async () => {
    let reads = 0
    const p = new CodexProvider({ command: bin, env: env(), readRateLimits: async () => (reads++, FREE) })
    await p.complete({ prompt: 'a' })
    await p.complete({ prompt: 'b' })
    expect(reads).toBe(1)
  })

  it('limite atteinte côté OpenAI pendant l’appel : refus de réserve', async () => {
    const p = new CodexProvider({ command: bin, env: env({ FAKE_MODE: 'limit' }), readRateLimits: async () => FREE })
    const err = await p.complete({ prompt: 'x' }).catch((e: unknown) => e)
    expect((err as SubscriptionReserveError).reason).toBe('limit')
    expect(classifyEngineFailure(err)?.cause).toBe('reserve_reached')
  })

  it('session ChatGPT absente : rangée « clé refusée » (il faut refaire codex login)', async () => {
    const p = new CodexProvider({ command: bin, env: env({ FAKE_MODE: 'auth' }), readRateLimits: async () => FREE })
    const err = await p.complete({ prompt: 'x' }).catch((e: unknown) => e)
    expect((err as Error).message).toContain('codex login')
    expect(classifyEngineFailure(err)?.cause).toBe('key_refused')
  })

  it('délai dépassé : le processus est arrêté, LlmTimeoutError', async () => {
    const p = new CodexProvider({ command: bin, env: env({ FAKE_MODE: 'hang' }), readRateLimits: async () => FREE, timeoutMs: 500 })
    await expect(p.complete({ prompt: 'x' })).rejects.toBeInstanceOf(LlmTimeoutError)
  })

  it('un appel à la fois : deux appels simultanés passent l’un après l’autre', async () => {
    const p = new CodexProvider({ command: bin, env: env({ FAKE_MODE: 'slow' }), readRateLimits: async () => FREE })
    await Promise.all([p.complete({ prompt: 'a' }), p.complete({ prompt: 'b' })])
    const marks = calls().filter(c => 'start' in c || 'end' in c).map(c => ('start' in c ? 'start' : 'end'))
    expect(marks).toEqual(['start', 'end', 'start', 'end'])
  })

  it('disponible : binaire trouvé et session ouverte ; sinon indisponible', async () => {
    expect(await new CodexProvider({ command: bin, env: env() }).isAvailable()).toBe(true)
    expect(await new CodexProvider({ command: bin, env: env({ FAKE_LOGGED_OUT: '1' }) }).isAvailable()).toBe(false)
    expect(await new CodexProvider({ command: join(dir, 'absent'), env: env() }).isAvailable()).toBe(false)
  })

  it('lit la réserve par codex app-server', async () => {
    const limits = await readCodexRateLimits(bin, env())
    expect(limits).toEqual({ primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 20 }, limitReached: false, planType: 'team' })
  })

  it('lit les événements JSONL de codex exec', () => {
    const out = parseCodexEvents(
      ['bruit', '{"type":"item.completed","item":{"type":"agent_message","text":"A"}}', '{"type":"turn.failed","error":{"message":"oups"}}'].join('\n'),
    )
    expect(out).toEqual({ text: 'A', error: 'oups' })
  })
})

/** Faux moteur : répond, ou lève l'erreur donnée. */
function fakeEngine(name: string, behaviour: () => string): LlmProvider & { calls: number } {
  const engine = {
    name,
    model: `${name}-m`,
    calls: 0,
    isAvailable: async () => true,
    complete: async () => {
      engine.calls++
      return behaviour()
    },
  }
  return engine
}

const reserveError = () => new SubscriptionReserveError({ provider: 'codex', model: 'm', reason: 'weekly', detail: 'semaine à 80 %' })

describe('FallbackLlmProvider (liste de secours)', () => {
  it('le principal à sec : le secours répond, le principal est mis de côté puis retenté', async () => {
    let now = 0
    let primaryDry = true
    const primary = fakeEngine('codex', () => {
      if (primaryDry) throw reserveError()
      return 'P'
    })
    const backup = fakeEngine('openai', () => 'S')
    const logs: string[] = []
    const chain = new FallbackLlmProvider([primary, backup], { benchMs: 1000, now: () => now, log: m => logs.push(m) })
    expect(chain.name).toBe('codex')
    expect(await chain.complete({ prompt: 'x' })).toBe('S')
    expect(await chain.complete({ prompt: 'x' })).toBe('S')
    expect(primary.calls).toBe(1)
    expect(logs[0]).toContain('bascule sur openai')
    now = 1000
    primaryDry = false
    expect(await chain.complete({ prompt: 'x' })).toBe('P')
    expect(logs.at(-1)).toContain('répond de nouveau')
  })

  it('erreur qui n’est pas une panne du moteur : remonte telle quelle, pas de bascule', async () => {
    const primary = fakeEngine('codex', () => {
      throw new Error('réponse invalide : JSON absent')
    })
    const backup = fakeEngine('openai', () => 'S')
    const chain = new FallbackLlmProvider([primary, backup], { log: () => {} })
    await expect(chain.complete({ prompt: 'x' })).rejects.toThrow('JSON absent')
    expect(backup.calls).toBe(0)
  })

  it('tous à sec : l’erreur du PREMIER remonte (cause montrée à l’utilisateur)', async () => {
    const primary = fakeEngine('codex', () => {
      throw reserveError()
    })
    const backup = fakeEngine('openai', () => {
      throw new Error('openai /chat/completions HTTP 429 : You have no credits remaining')
    })
    const chain = new FallbackLlmProvider([primary, backup], { log: () => {} })
    const err = await chain.complete({ prompt: 'x' }).catch((e: unknown) => e)
    expect(classifyEngineFailure(err)?.cause).toBe('reserve_reached')
    // Pendant la mise de côté, aucun nouvel appel.
    await chain.complete({ prompt: 'x' }).catch(() => {})
    expect(primary.calls + backup.calls).toBe(2)
  })

  it('panne passagère (réseau) : mise de côté courte ; panne durable (plafond) : longue', async () => {
    let now = 0
    let primaryError: () => Error = () => new Error('fetch failed')
    let primaryDown = true
    const primary = fakeEngine('codex', () => {
      if (primaryDown) throw primaryError()
      return 'P'
    })
    const backup = fakeEngine('openai', () => 'S')
    const logs: string[] = []
    const chain = new FallbackLlmProvider([primary, backup], { benchMs: 30_000, transientBenchMs: 5_000, now: () => now, log: m => logs.push(m) })
    expect(await chain.complete({ prompt: 'x' })).toBe('S')
    now = 5_000
    primaryDown = false
    expect(await chain.complete({ prompt: 'x' })).toBe('P')
    expect(primary.calls).toBe(2)
    // Plafond atteint : 5 s ne suffisent plus, il faut les 30 s.
    primaryDown = true
    primaryError = reserveError
    expect(await chain.complete({ prompt: 'x' })).toBe('S')
    now += 5_000
    expect(await chain.complete({ prompt: 'x' })).toBe('S')
    expect(primary.calls).toBe(3)
    now += 25_000
    primaryDown = false
    expect(await chain.complete({ prompt: 'x' })).toBe('P')
  })

  it('tous mis de côté, aucun appelé : EnginesBenchedError, classée comme la panne d’origine, le message attend', async () => {
    const primary = fakeEngine('codex', () => {
      throw new SubscriptionReserveError({ provider: 'codex', model: 'm', reason: 'unknown', detail: 'réserve illisible' })
    })
    const backup = fakeEngine('openai', () => {
      throw new Error('openai /chat/completions HTTP 429 : You have no credits remaining')
    })
    const chain = new FallbackLlmProvider([primary, backup], { log: () => {} })
    const first = await chain.complete({ prompt: 'x' }).catch((e: unknown) => e)
    expect(isEnginesBenchedError(first)).toBe(false)
    const second = await chain.complete({ prompt: 'x' }).catch((e: unknown) => e)
    expect(isEnginesBenchedError(second)).toBe(true)
    expect(classifyEngineFailure(second)).toEqual({ cause: 'unreachable', error_class: 'reserve_unknown' })
    expect(engineWaitFailure(second)?.cause).toBe('unreachable')
    expect(primary.calls + backup.calls).toBe(2)
  })

  it('mapMembers enveloppe chaque moteur', async () => {
    const seen: string[] = []
    const chain = new FallbackLlmProvider([fakeEngine('a', () => 'A'), fakeEngine('b', () => 'B')]).mapMembers(m => ({
      ...m,
      name: m.name,
      model: m.model,
      isAvailable: () => m.isAvailable(),
      complete: async o => (seen.push(m.name), m.complete(o)),
    }))
    expect(await chain.complete({ prompt: 'x' })).toBe('A')
    expect(seen).toEqual(['a'])
  })
})

describe('resolveLlmProfile : codex et liste de secours', () => {
  it('codex principal + openai de secours → liste de secours dans cet ordre', async () => {
    const keyFile = join(dir, 'openai_key')
    writeFileSync(keyFile, 'sk-test')
    const profile = await resolveLlmProfile(
      {
        llm: {
          extraction: { provider: 'codex', model: 'gpt-6-luna', command: bin, fallback: [{ provider: 'openai', model: 'gpt-4o-mini' }] },
          embeddings: { provider: 'ollama', model: 'bge-m3', dimensions: 1024 },
        },
      },
      { env: env(), openaiKeyFile: keyFile, anthropicKeyFile: join(dir, 'none'), ollamaBaseUrl: 'http://127.0.0.1:9' },
    )
    expect(profile.extraction).toBeInstanceOf(FallbackLlmProvider)
    const members = (profile.extraction as FallbackLlmProvider).members
    expect(members.map(m => `${m.name}/${m.model}`)).toEqual(['codex/gpt-6-luna', 'openai/gpt-4o-mini'])
  })

  it('codex seul, session absente : aucun moteur (pas de repli caché)', async () => {
    const profile = await resolveLlmProfile(
      { llm: { extraction: { provider: 'codex', command: bin } } },
      { env: env({ FAKE_LOGGED_OUT: '1' }), openaiKeyFile: join(dir, 'none'), anthropicKeyFile: join(dir, 'none'), ollamaBaseUrl: 'http://127.0.0.1:9' },
    )
    expect(profile.extraction).toBeNull()
  })
})
