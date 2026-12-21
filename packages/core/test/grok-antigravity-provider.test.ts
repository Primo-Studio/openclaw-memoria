/**
 * Moteurs de secours « grok » et « antigravity » (abonnements, par leurs CLI).
 * Tout passe par de FAUX binaires : jamais les vraies CLI ni les vrais comptes.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  AntigravityProvider,
  classifyEngineFailure,
  FallbackLlmProvider,
  GrokProvider,
  isCloudProvider,
  isPersistentEngineFailure,
  isSubscriptionReserveError,
  LlmTimeoutError,
  parseAntigravityEvents,
  parseAntigravityUsage,
  parseGrokOutput,
  parseResetsIn,
  priceFor,
  resolveLlmProfile,
  SubscriptionReserveError,
  unavailableEngineFailure,
  type LlmProvider,
} from '../src/llm/index.js'

const CONVERSATION = '11111111-2222-3333-4444-555555555555'
let dir: string
let bin: string

/**
 * Délai laissé à la fausse CLI « bloquée » : elle doit d'abord démarrer et créer sa conversation.
 * 600 ms ne suffisaient pas sous forte charge (démarrage de Node plus lent) : la conversation
 * n'existait pas encore au moment de la coupure, rien à effacer, test rouge à tort.
 */
const HANG_MS = 3000

/** Faux `grok` : garde une trace de conversation comme la vraie CLI, `sessions delete` laisse prompt_history.jsonl. */
const FAKE_GROK = String.raw`#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
const note = o => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\n')
const mode = process.env.FAKE_MODE || 'ok'
if (args[0] === 'models') { console.log(mode === 'loggedout' ? 'You are not authenticated.' : 'You are logged in with grok.com.'); process.exit(0) }
const sessions = path.join(process.env.GROK_HOME, 'sessions')
if (args[0] === 'sessions') { note({ deleted: args[2] }); process.exit(0) }
const at = f => args[args.indexOf(f) + 1]
const prompt = fs.readFileSync(at('--prompt-file'), 'utf8')
note({ args, prompt, system: fs.readFileSync(at('--system-prompt-file'), 'utf8'), home: process.env.HOME, homeFiles: fs.readdirSync(process.env.HOME), cwdFiles: fs.readdirSync(process.cwd()), grokHome: process.env.GROK_HOME })
const own = path.join(sessions, encodeURIComponent(at('--cwd')))
fs.mkdirSync(path.join(own, 'session-1'), { recursive: true })
fs.writeFileSync(path.join(own, 'prompt_history.jsonl'), prompt)
if (mode === 'hang') return setInterval(() => {}, 1000)
if (mode === 'empty402') { process.stderr.write('API error (status 402 Payment Required): Grok Build usage balance exhausted\n'); process.exit(1) }
if (mode === 'auth') { console.log(JSON.stringify({ type: 'error', message: 'Not signed in. run grok login' })); process.exit(1) }
if (mode === 'crash') { process.stderr.write('boom\n'); process.exit(3) }
const turns = mode === 'tool'
console.log(JSON.stringify({ text: process.env.FAKE_TEXT || '{"facts":[]}', stopReason: turns ? 'max_turn_requests' : 'end_turn', is_error: turns, usage: { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 7, reasoning_tokens: 3 } }))
`

/** Faux `agy` : `usage --json`, `conversations clean`, et l'appel en stream-json. */
const FAKE_AGY = String.raw`#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
const note = o => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\n')
const mode = process.env.FAKE_MODE || 'ok'
const id = '${CONVERSATION}'
const brain = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', id)
if (args[0] === 'usage') {
  note({ usage: true })
  if (mode === 'loggedout') { console.error('Error: Please sign in to view account usage.'); process.exit(1) }
  if (mode === 'unreadable') { console.log('{}'); process.exit(0) }
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: Number(process.env.FAKE_LEFT || '1'), reset_time: '2030-01-01T00:00:00Z' }] }] } } }))
  process.exit(0)
}
if (args[0] === 'conversations') { note({ cleaned: args.at(-1) }); process.exit(0) }
let input = ''
process.stdin.on('data', c => (input += c))
process.stdin.on('end', () => {
  const agents = path.join(process.cwd(), '.agents', 'agents')
  note({ args, input, agent: fs.readFileSync(path.join(agents, fs.readdirSync(agents)[0]), 'utf8') })
  fs.mkdirSync(brain, { recursive: true })
  fs.writeFileSync(path.join(brain, 'transcript.jsonl'), input)
  const out = o => console.log(JSON.stringify(o))
  out({ event: 'init', conversation_id: id, init: { tools: ['run_command'] } })
  out({ event: 'step_update', step_update: { conversation_id: id, step_type: 'user_input', state: 'DONE' } })
  if (mode === 'hang') return setInterval(() => {}, 1000)
  if (mode === 'quota') { out({ event: 'result', result: { conversation_id: id, status: 'ERROR', response: '', error: 'Individual quota reached. Resets in 1h2m3s.' } }); process.exit(3) }
  if (mode === 'tool') out({ event: 'step_update', step_update: { conversation_id: id, step_type: 'view_file', state: 'DONE' } })
  out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: process.env.FAKE_TEXT || '{"facts":[]}', usage: { input_tokens: 50, output_tokens: 5, thinking_tokens: 2 } } })
})
`

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memoria-secours-test-'))
  bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const [name, source] of [['grok', FAKE_GROK], ['agy', FAKE_AGY]] as const) {
    writeFileSync(join(bin, name), source)
    chmodSync(join(bin, name), 0o755)
  }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: dir, FAKE_LOG: join(dir, 'calls.log'), ...extra })
const calls = (): Array<Record<string, unknown>> =>
  existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>) : []
const sent = () => calls().filter(c => 'args' in c)
const grok = (extra: Record<string, string> = {}, opts: Record<string, unknown> = {}) => new GrokProvider({ command: join(bin, 'grok'), env: env(extra), ...opts })
const agy = (extra: Record<string, string> = {}, opts: Record<string, unknown> = {}) => new AntigravityProvider({ command: join(bin, 'agy'), env: env(extra), ...opts })
const failureOf = async (p: LlmProvider): Promise<unknown> => p.complete({ prompt: 'x' }).catch((e: unknown) => e)

describe('GrokProvider', () => {
  it('appel isolé : HOME vide, GROK_HOME réel, outils coupés, permissions explicites, texte et jetons rendus', async () => {
    const out = await grok({ FAKE_TEXT: '```json\n{"facts":["a"]}\n```' }).completeDetailed({ system: 'SYSTEME', prompt: 'TEXTE', json: true })
    expect(out).toEqual({ text: '{"facts":["a"]}', usage: { input_tokens: 140, output_tokens: 7, reasoning_tokens: 3 } })
    const [call] = sent()
    const args = call!['args'] as string[]
    const value = (flag: string) => args[args.indexOf(flag) + 1]
    expect(call!['home']).not.toBe(dir)
    expect(call!['homeFiles']).toEqual([])
    expect(call!['cwdFiles']).toEqual([])
    expect(call!['grokHome']).toBe(join(dir, '.grok'))
    expect(value('--tools')).toBe(value('--disallowed-tools'))
    expect(value('--permission-mode')).toBe('dontAsk')
    expect(value('--max-turns')).toBe('1')
    for (const flag of ['--no-memory', '--no-subagents', '--disable-web-search', '--verbatim']) expect(args).toContain(flag)
    for (const rule of ['Bash', 'Read', 'Write', 'Edit', 'MCPTool', 'WebFetch']) expect(args).toContain(rule)
    expect(args).not.toContain('TEXTE')
    expect(args).not.toContain('--always-approve')
    // Consignes dans le texte aussi : certains modèles de Grok ignorent la consigne système.
    expect(call!['prompt']).toMatch(/^SYSTEME[\s\S]*<input>\nTEXTE\n<\/input>$/)
    expect(call!['system']).toContain('SYSTEME')
    expect(call!['system']).toContain('valid JSON object')
  })

  it.each(['ok', 'tool', 'empty402', 'hang'])('aucune trace après l’appel (%s), les autres conversations restent', async mode => {
    const other = join(dir, '.grok', 'sessions', 'autre-projet')
    mkdirSync(other, { recursive: true })
    await failureOf(grok({ FAKE_MODE: mode }, { timeoutMs: mode === 'hang' ? HANG_MS : 10_000 }))
    expect(readdirSync(join(dir, '.grok', 'sessions'))).toEqual(['autre-projet'])
    expect(calls().filter(c => 'deleted' in c)).toEqual([{ deleted: 'session-1' }])
  }, 20_000)

  it('plafond du jour : refus sans envoi, gardé après un redémarrage, levé le lendemain', async () => {
    let now = new Date(2026, 11, 19, 12).getTime()
    const make = () => grok({}, { maxCallsPerDay: 2, now: () => now })
    const first = make()
    await first.complete({ prompt: 'a' })
    await first.complete({ prompt: 'b' })
    const err = await failureOf(make())
    expect(isSubscriptionReserveError(err)).toBe(true)
    expect((err as SubscriptionReserveError).resetsAt).toEqual(new Date(2026, 11, 20))
    expect(isPersistentEngineFailure(classifyEngineFailure(err))).toBe(true)
    expect(sent()).toHaveLength(2)
    now = new Date(2026, 11, 20, 0, 1).getTime()
    await expect(make().complete({ prompt: 'c' })).resolves.toBe('{"facts":[]}')
  })

  it('chaque panne est rangée dans une cause qui fait basculer la liste de secours', async () => {
    expect(classifyEngineFailure(await failureOf(grok({ FAKE_MODE: 'empty402' })))?.cause).toBe('reserve_reached')
    expect(classifyEngineFailure(await failureOf(grok({ FAKE_MODE: 'auth' })))?.cause).toBe('key_refused')
    expect(classifyEngineFailure(await failureOf(grok({ FAKE_MODE: 'crash' })))?.cause).toBe('unreachable')
    expect(await failureOf(grok({ FAKE_MODE: 'hang' }, { timeoutMs: 500 }))).toBeInstanceOf(LlmTimeoutError)
  })

  it('texte rendu avec un arrêt anormal (outil demandé) : réponse refusée, ce n’est pas une panne', async () => {
    const err = await failureOf(grok({ FAKE_MODE: 'tool' }))
    expect((err as Error).message).toContain('réponse invalide')
    expect(classifyEngineFailure(err)).toBeNull()
  })

  it('disponible : binaire et session ; la CLI déconnectée rend pourtant 0', async () => {
    expect(await grok().isAvailable()).toBe(true)
    expect(await grok({ FAKE_MODE: 'loggedout' }).isAvailable()).toBe(false)
    expect(await new GrokProvider({ command: join(dir, 'absent'), env: env() }).isAvailable()).toBe(false)
    expect(parseGrokOutput('bruit')).toBeNull()
  })
})

describe('AntigravityProvider', () => {
  it('texte sur l’entrée standard, agent sans outil, refus explicites, réponse et jetons rendus', async () => {
    const out = await agy({ FAKE_TEXT: '{"facts":["b"]}' }).completeDetailed({ system: 'SYSTEME', prompt: 'TEXTE\nligne 2', json: true })
    expect(out).toEqual({ text: '{"facts":["b"]}', usage: { input_tokens: 50, output_tokens: 5, reasoning_tokens: 2 } })
    const [call] = sent()
    const args = call!['args'] as string[]
    expect(args.join(' ')).not.toContain('TEXTE')
    expect(args).not.toContain('--dangerously-skip-permissions')
    for (const flag of ['--sandbox', '--disable-slash-commands']) expect(args).toContain(flag)
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]!) as { permissions: { deny: string[] } }
    expect(settings.permissions.deny).toEqual(['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'])
    expect(JSON.parse(call!['input'] as string)).toMatchObject({ event: 'user', message: { content: expect.stringMatching(/^SYSTEME[\s\S]*<input>\nTEXTE\nligne 2\n<\/input>$/) } })
    expect(call!['agent']).toContain('tools: []')
    expect(call!['agent']).toContain('excludeDefaultComponents: true')
    expect(call!['agent']).toContain('SYSTEME')
  })

  it.each(['ok', 'tool', 'quota', 'hang'])('conversation effacée après l’appel (%s), les autres restent', async mode => {
    const brain = join(dir, '.gemini', 'antigravity-cli', 'brain')
    mkdirSync(join(brain, 'autre'), { recursive: true })
    await failureOf(agy({ FAKE_MODE: mode }, { timeoutMs: mode === 'hang' ? HANG_MS : 10_000 }))
    expect(calls().filter(c => 'cleaned' in c)).toEqual([{ cleaned: CONVERSATION }])
    expect(readdirSync(brain)).toEqual(['autre'])
  }, 20_000)

  it('quota au-delà du plafond ou illisible : rien n’est envoyé', async () => {
    const over = await failureOf(agy({ FAKE_LEFT: '0.3' }))
    expect((over as SubscriptionReserveError).reason).toBe('weekly')
    expect((over as SubscriptionReserveError).resetsAt?.toISOString()).toBe('2030-01-01T00:00:00.000Z')
    expect(isPersistentEngineFailure(classifyEngineFailure(over))).toBe(true)
    // Plafond à 0 : le moteur reste dans la liste, éteint.
    expect(isSubscriptionReserveError(await failureOf(agy({}, { reserveWeeklyPercent: 0 })))).toBe(true)
    const unreadable = await failureOf(agy({ FAKE_MODE: 'unreadable' }))
    expect(classifyEngineFailure(unreadable)).toEqual({ cause: 'unreachable', error_class: 'reserve_unknown' })
    expect(sent()).toHaveLength(0)
    await expect(agy({ FAKE_LEFT: '0.31' }).complete({ prompt: 'x' })).resolves.toBe('{"facts":[]}')
  })

  it('quota atteint pendant l’appel : refus de réserve avec la date annoncée ; outil demandé : réponse jetée', async () => {
    const err = await failureOf(agy({ FAKE_MODE: 'quota' }, { now: () => 0 }))
    expect((err as SubscriptionReserveError).reason).toBe('limit')
    expect((err as SubscriptionReserveError).resetsAt?.getTime()).toBe(3_723_000)
    const tool = await failureOf(agy({ FAKE_MODE: 'tool' }))
    expect((tool as Error).message).toContain('outil demandé')
    expect(classifyEngineFailure(tool)).toBeNull()
  })

  it('plafond réglé à 0 (moteur éteint par choix) : indisponible tout de suite, sans lancer la CLI', async () => {
    const before = calls().length
    expect(await agy({}, { reserveWeeklyPercent: 0 }).isAvailable()).toBe(false)
    expect(calls().length).toBe(before)
  })

  it('quota épuisé : toujours DISPONIBLE (il reviendra) ; déconnecté : indisponible', async () => {
    expect(await agy({ FAKE_LEFT: '0' }).isAvailable()).toBe(true)
    expect(await agy({ FAKE_MODE: 'loggedout' }).isAvailable()).toBe(false)
    expect(classifyEngineFailure(await failureOf(agy({ FAKE_MODE: 'loggedout' })))?.cause).toBe('key_refused')
  })

  it('lectures : quota, événements, délai de remise à zéro', () => {
    expect(() => parseAntigravityUsage('{"command":{"data":{}}}')).toThrow('groups')
    expect(parseAntigravityEvents('bruit\n{"event":"result","result":{"status":"ERROR","error":"oups"}}')).toMatchObject({ status: 'ERROR', error: 'oups', usedTool: false })
    expect(parseResetsIn('Resets in 45m.', 0)?.getTime()).toBe(2_700_000)
    expect(parseResetsIn('rien', 0)).toBeNull()
  })
})

describe('branchement', () => {
  it('codex au plafond → grok ; grok au plafond → antigravity', async () => {
    const codex: LlmProvider = {
      name: 'codex',
      model: 'm',
      isAvailable: async () => true,
      complete: async () => {
        throw new SubscriptionReserveError({ provider: 'codex', model: 'm', reason: 'weekly', detail: 'semaine à 80 %' })
      },
    }
    const logs: string[] = []
    const chain = new FallbackLlmProvider([codex, grok({ FAKE_TEXT: 'G' }, { maxCallsPerDay: 1 }), agy({ FAKE_TEXT: 'A' })], { log: m => logs.push(m) })
    expect(await chain.complete({ prompt: 'x' })).toBe('G')
    expect(await chain.complete({ prompt: 'x' })).toBe('A')
    expect(logs.join('\n')).toMatch(/bascule sur grok[\s\S]*bascule sur antigravity/)
  })

  it('config.toml : les deux secours sont construits dans l’ordre, avec leurs réglages', async () => {
    const profile = await resolveLlmProfile(
      {
        llm: {
          extraction: {
            provider: 'grok',
            command: join(bin, 'grok'),
            max_calls_per_day: 0,
            fallback: [{ provider: 'antigravity', command: join(bin, 'agy'), model: 'gemini-x' }],
          },
        },
      },
      { env: env(), openaiKeyFile: join(dir, 'none'), anthropicKeyFile: join(dir, 'none'), ollamaBaseUrl: 'http://127.0.0.1:9' },
    )
    expect((profile.extraction as FallbackLlmProvider).members.map(m => `${m.name}/${m.model}`)).toEqual(['grok/grok-4.7-build-fast', 'antigravity/gemini-x'])
    await expect(profile.extraction!.complete({ prompt: 'x' })).resolves.toBe('{"facts":[]}')
    expect(calls().filter(c => 'prompt' in c)).toHaveLength(0)
  })

  it('classés cloud (journal, garde sensible), sans prix à l’appel', () => {
    for (const name of ['grok', 'antigravity']) {
      expect(isCloudProvider(name)).toBe(true)
      expect(priceFor(name, 'm')).toEqual({ input: 0, output: 0 })
      expect(unavailableEngineFailure(name).cause).toBe('key_refused')
    }
  })
})
