/**
 * Pannes de moteur vues par HTTP, de bout en bout :
 *  - POST /v1/memory/recall porte `degraded` quand la recherche par le sens est
 *    coupée (crédit épuisé), et plus rien une fois le moteur réparé ;
 *  - GET /v1/health (sans jeton) expose l'état des moteurs, sans jamais le
 *    message brut du fournisseur, avec `alert_key` / `alert_text` dans la forme
 *    exacte que lit le veilleur (scripts/watchdog.sh) ;
 *  - l'import s'arrête au premier « crédit épuisé » et import_status le dit.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CompleteOptions, EmbeddingProvider, LlmProvider } from '@memoria/core'
import { DaemonClient, startDaemon, type ImportJobStatus, type RunningDaemon } from '../src/index.js'

const NO_CREDITS = `openai /embeddings HTTP 429 (modèle text-embedding-3-small) : {"error":{"message":"no credits remaining","type":"insufficient_quota"}}`
const NO_CREDITS_CHAT = `openai /chat/completions HTTP 429 (modèle gpt-4o-mini) : {"error":{"message":"no credits remaining","type":"insufficient_quota"}}`
/** Motif du veilleur (scripts/watchdog.sh, check_engines) : à garder identique. */
const WATCHDOG_PATTERN = /"alert_key":"[^"]*","alert_text":"[^"]*"/g

class SwitchEmbedding implements EmbeddingProvider {
  readonly name = 'fake'
  readonly model = 'fake-4d'
  readonly dimensions = 4
  failure: string | null = null
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true)
  }
  embed(texts: string[]): Promise<Float32Array[]> {
    if (this.failure) return Promise.reject(new Error(this.failure))
    return Promise.resolve(texts.map(t => Float32Array.from([t.toLowerCase().includes('vendredi') ? 1 : 0, 0, 0, 0.1])))
  }
}

class SwitchExtraction implements LlmProvider {
  readonly name = 'fake'
  readonly model = 'fake'
  failure: string | null = null
  calls = 0
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true)
  }
  complete(_opts: CompleteOptions): Promise<string> {
    this.calls++
    if (this.failure) return Promise.reject(new Error(this.failure))
    return Promise.resolve(JSON.stringify({ facts: [] }))
  }
}

let root: string
let home: string
let daemon: RunningDaemon | null = null

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-engine-http-'))
  home = join(root, 'home')
  mkdirSync(home, { recursive: true })
})

afterEach(async () => {
  await daemon?.close()
  daemon = null
  rmSync(root, { recursive: true, force: true })
})

async function boot(llm: { extraction: LlmProvider | null; embeddings?: EmbeddingProvider | null }): Promise<RunningDaemon> {
  daemon = await startDaemon({
    storageRoot: join(root, 'storage'),
    configPath: join(root, 'config.toml'),
    agentsHome: home,
    checkCli: () => false,
    registrar: (host, id) => ({ host: 'generic', registered: true, detail: `stub ${host}/${id}` }),
    credentialsDir: join(root, 'credentials'),
    llm,
  })
  return daemon
}

async function health(): Promise<{ text: string; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${daemon!.state.port}/v1/health`)
  expect(res.status).toBe(200)
  const text = await res.text()
  return { text, json: JSON.parse(text) as Record<string, unknown> }
}

describe('recall + /v1/health : panne du moteur de vecteurs', () => {
  it('crédit épuisé : rappel `degraded`, santé en panne avec alerte, rien du message brut ; réparé : tout disparaît', async () => {
    const emb = new SwitchEmbedding()
    await boot({ extraction: null, embeddings: emb })
    const admin = new DaemonClient(daemon!.state, daemon!.state.admin_token)
    const paired = await admin.pair('claude-code')
    const done = await new DaemonClient(daemon!.state).completePairing(paired.pairing_code)
    const agent = new DaemonClient(daemon!.state, done.instance_token)
    await agent.storeFact({ content: 'Le studio ferme le vendredi après-midi' })

    // Avant tout appel : moteur inconnu, aucune alerte.
    const before = await health()
    expect((before.json['engines'] as Record<string, { state: string }>)['embeddings']!.state).toBe('unknown')
    expect(before.text.match(WATCHDOG_PATTERN)).toBeNull()

    emb.failure = NO_CREDITS
    const down = (await agent.recall({ query: 'vendredi' })) as unknown as Record<string, unknown>
    expect((down['items'] as unknown[]).length).toBeGreaterThan(0)
    expect(down['degraded']).toMatchObject({ mode: 'text-only', cause: 'credit_exhausted' })

    const sick = await health()
    const engines = sick.json['engines'] as Record<string, Record<string, unknown>>
    expect(engines['embeddings']).toMatchObject({
      state: 'down',
      cause: 'credit_exhausted',
      reason: 'crédit du fournisseur épuisé',
      error_class: 'http_429',
      alert_key: 'embeddings:credit_exhausted',
    })
    expect(engines['extraction']!['state']).toBe('unknown')
    // Jamais le message brut du fournisseur (il peut recopier un extrait, une clé).
    expect(sick.text).not.toContain('no credits remaining')
    expect(sick.text).not.toContain('insufficient_quota')
    // Forme lue par le veilleur : une seule alerte, clé puis texte côte à côte.
    const matches = sick.text.match(WATCHDOG_PATTERN)
    expect(matches).toHaveLength(1)
    expect(matches![0]).toMatch(/^"alert_key":"embeddings:credit_exhausted","alert_text":"Memoria : recherche par le sens coupée, crédit du fournisseur épuisé depuis le /)

    emb.failure = null
    const back = (await agent.recall({ query: 'vendredi' })) as unknown as Record<string, unknown>
    expect(back['degraded']).toBeUndefined()
    const healed = await health()
    expect((healed.json['engines'] as Record<string, { state: string }>)['embeddings']!.state).toBe('ok')
    expect(healed.text.match(WATCHDOG_PATTERN)).toBeNull()
  })
})

describe('import : arrêt au premier « crédit épuisé »', () => {
  it('un seul appel, job `done` avec `stopped`, extraction en panne dans /v1/health', async () => {
    const ext = new SwitchExtraction()
    ext.failure = NO_CREDITS_CHAT
    await boot({ extraction: ext })
    const headers = { authorization: `Bearer ${daemon!.state.admin_token}`, 'content-type': 'application/json' }
    const base = `http://127.0.0.1:${daemon!.state.port}`
    const connected = (await (await fetch(`${base}/v1/admin/agents_connect`, { method: 'POST', headers, body: JSON.stringify({ kind: 'claude-code' }) })).json()) as {
      instance_id: string
    }
    const dir = join(home, '.claude', 'projects', 'proj')
    mkdirSync(dir, { recursive: true })
    for (const [name, topic] of [['a.jsonl', 'scaleway'], ['b.jsonl', 'convex'], ['c.jsonl', 'postgres']]) {
      writeFileSync(
        join(dir, name!),
        [
          JSON.stringify({ type: 'user', timestamp: '2026-06-05T10:00:00.000Z', message: { role: 'user', content: `On part sur ${topic} pour ce projet.` } }),
          JSON.stringify({ type: 'assistant', timestamp: '2026-06-05T10:01:00.000Z', message: { role: 'assistant', content: [{ type: 'text', text: `Très bien, ${topic} est configuré.` }] } }),
        ].join('\n'),
      )
    }

    const started = await fetch(`${base}/v1/admin/import_start`, { method: 'POST', headers, body: JSON.stringify({ instance_id: connected.instance_id, kind: 'transcripts' }) })
    expect(started.status).toBe(200)
    const deadline = Date.now() + 15_000
    let status: ImportJobStatus
    for (;;) {
      status = (await (await fetch(`${base}/v1/admin/import_status`, { headers })).json()) as ImportJobStatus
      if (status.state === 'done' || status.state === 'error') break
      if (Date.now() > deadline) throw new Error(`job d'import jamais terminé : ${JSON.stringify(status)}`)
      await new Promise(r => setTimeout(r, 25))
    }
    expect(status.state).toBe('done')
    expect(ext.calls).toBe(1)
    expect(status.stopped).toMatch(/^extraction arrêtée dès la première erreur : crédit du fournisseur épuisé ; /)

    const sick = await health()
    const engines = sick.json['engines'] as Record<string, Record<string, unknown>>
    expect(engines['extraction']).toMatchObject({ state: 'down', cause: 'credit_exhausted', alert_key: 'extraction:credit_exhausted' })
    expect(sick.text.match(WATCHDOG_PATTERN)).toHaveLength(1)
  })
})
