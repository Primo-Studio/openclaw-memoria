/**
 * Santé des moteurs (vecteurs, extraction) et annonce des pannes.
 *
 * Panne réelle à l'origine : un compte cloud sans crédit (HTTP 429 « no
 * credits remaining ») a coupé la recherche par le sens et l'extraction
 * pendant des jours, sans qu'aucune réponse ne le dise. On vérifie ici que :
 *  - la panne est classée (crédit épuisé, clé refusée, injoignable, autre) ;
 *  - un rappel retombé sur les mots seuls porte `degraded`, avec une consigne
 *    à l'agent dans le JSON compact et dans le rendu en blocs ;
 *  - le premier succès lève la panne ;
 *  - la garde sensible n'est jamais prise pour une panne ;
 *  - un moteur épinglé mais indisponible (Ollama arrêté) est une panne ;
 *  - capture et suivi de capture annoncent une extraction en panne ;
 *  - l'import s'arrête au premier « crédit épuisé » et le dit.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  compactRecall,
  formatRecallBlocks,
  LlmTimeoutError,
  LlmTruncatedError,
  Memoria,
  SensitiveContentError,
  type CompleteOptions,
  type EmbeddingProvider,
  type LlmProvider,
} from '../src/index.js'
import { ENGINE_ALERT_MIN_FAILURES, EngineHealth, classifyEngineFailure } from '../src/llm/engine-health.js'
import { importTranscripts } from '../src/migration/import-transcripts.js'

/** Forme EXACTE des erreurs des fournisseurs (openai.ts, anthropic.ts). */
const NO_CREDITS = `openai /embeddings HTTP 429 (modèle text-embedding-3-small) : {"error":{"message":"no credits remaining","type":"insufficient_quota"}}`
const NO_CREDITS_CHAT = `openai /chat/completions HTTP 429 (modèle gpt-4o-mini) : {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota"}}`

/** Moteur de vecteurs qu'on met en panne et qu'on répare à volonté. */
class SwitchEmbedding implements EmbeddingProvider {
  readonly name = 'fake'
  readonly model = 'fake-8d'
  readonly dimensions = 8
  failure: string | null = null
  calls = 0
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true)
  }
  embed(texts: string[]): Promise<Float32Array[]> {
    this.calls++
    if (this.failure) return Promise.reject(new Error(this.failure))
    return Promise.resolve(
      texts.map(t => {
        const v = new Float32Array(8)
        v[/vercel|déploiement/i.test(t) ? 0 : 6] = 1
        return v
      }),
    )
  }
}

/** Extraction qu'on met en panne et qu'on répare à volonté. */
class SwitchExtraction implements LlmProvider {
  readonly name = 'fake'
  readonly model = 'fake'
  failure: string | null = null
  calls = 0
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true)
  }
  complete(opts: CompleteOptions): Promise<string> {
    this.calls++
    if (this.failure) return Promise.reject(new Error(this.failure))
    const m = opts.prompt.match(/\b(vercel|postgres|stripe|scaleway)\b/i)
    const topic = m ? m[1]!.toLowerCase() : `sujet${this.calls}`
    return Promise.resolve(JSON.stringify({ facts: [{ fact: `Le projet utilise ${topic} comme brique de référence`, category: 'config', confidence: 0.9 }] }))
  }
}

let root: string
let m: Memoria | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-engine-health-'))
  m = undefined
})

afterEach(() => {
  m?.close()
  m = undefined
  rmSync(root, { recursive: true, force: true })
})

function newMemoria(llm: { extraction: LlmProvider | null; embeddings?: EmbeddingProvider | null }, config = ''): Memoria {
  const configPath = join(root, 'config.toml')
  if (config) writeFileSync(configPath, config)
  m = Memoria.init({ storageRoot: join(root, 'data'), configPath, llm, secretsVault: 'aes-vault' })
  m.cognitionDebounceMs = 60_000
  return m
}

describe('classifyEngineFailure', () => {
  it('crédit épuisé repéré sur le texte de la réponse, quel que soit le code', () => {
    expect(classifyEngineFailure(new Error(NO_CREDITS))).toEqual({ cause: 'credit_exhausted', error_class: 'http_429' })
    expect(classifyEngineFailure(new Error(NO_CREDITS_CHAT))?.cause).toBe('credit_exhausted')
    // Anthropic signale le solde épuisé par un 400.
    const anthropic = 'anthropic /v1/messages HTTP 400 (modèle x) : {"error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the API."}}'
    expect(classifyEngineFailure(new Error(anthropic))?.cause).toBe('credit_exhausted')
    expect(classifyEngineFailure(new Error('openrouter /chat/completions HTTP 402 (modèle x) : {}'))?.cause).toBe('credit_exhausted')
  })

  it('un 429 de simple limite de débit n’est PAS un crédit épuisé', () => {
    expect(classifyEngineFailure(new Error('openai /chat/completions : HTTP 429 rate limit exceeded'))).toEqual({ cause: 'other', error_class: 'http_429' })
  })

  it('clé refusée ou absente, fournisseur injoignable', () => {
    expect(classifyEngineFailure(new Error('openai /embeddings HTTP 401 (modèle x) : {"error":{"code":"invalid_api_key"}}'))?.cause).toBe('key_refused')
    expect(classifyEngineFailure(new Error('embeddings openai : aucune clé API disponible'))?.cause).toBe('key_refused')
    expect(classifyEngineFailure(new TypeError('fetch failed'))).toEqual({ cause: 'unreachable', error_class: 'network' })
    expect(classifyEngineFailure(new LlmTimeoutError({ provider: 'ollama', model: 'm', timeoutMs: 10, what: '/api/embed' }))?.cause).toBe('unreachable')
    expect(classifyEngineFailure(new Error('ollama /api/embed HTTP 503 (modèle m) : busy'))?.cause).toBe('unreachable')
  })

  it('pas une panne : refus de la garde sensible, réponse tronquée ou mal formée (le fournisseur a répondu)', () => {
    expect(classifyEngineFailure(new SensitiveContentError({ purpose: 'embeddings', provider: 'openai', model: 'x' }))).toBeNull()
    expect(classifyEngineFailure(new LlmTruncatedError({ provider: 'openai', model: 'x', budget: 10, empty: true, finishField: 'finish_reason=length' }))).toBeNull()
    expect(classifyEngineFailure(new Error('réponse openai /embeddings invalide : 0 vecteur(s) pour 1 texte(s)'))).toBeNull()
  })
})

describe('EngineHealth', () => {
  it('panne : début gardé, échecs comptés, levée au premier succès', () => {
    let now = Date.parse('2026-11-24T12:00:00Z')
    const h = new EngineHealth(() => now)
    expect(h.role('embeddings').state).toBe('unknown')

    h.recordFailure('embeddings', 'openai', 'm', { cause: 'credit_exhausted', error_class: 'http_429' })
    now += 3_600_000
    h.recordFailure('embeddings', 'openai', 'm', { cause: 'credit_exhausted', error_class: 'http_429' })
    const down = h.role('embeddings')
    expect(down).toMatchObject({ state: 'down', cause: 'credit_exhausted', reason: 'crédit du fournisseur épuisé', failures: 2 })
    expect(down.since).toBe('2026-11-24T12:00:00.000Z')
    expect(down.last_failure_at).toBe('2026-11-24T13:00:00.000Z')
    expect(h.role('extraction').state).toBe('unknown') // rôles indépendants

    now += 60_000
    h.recordSuccess('embeddings', 'openai', 'm')
    const ok = h.role('embeddings')
    expect(ok).toMatchObject({ state: 'ok', since: null, cause: null, failures: 0, last_failure_at: '2026-11-24T13:00:00.000Z' })
    expect(ok.alert_key).toBeUndefined()
    expect(h.outage('embeddings')).toBeNull()
  })

  it('alerte : tout de suite pour un crédit épuisé, au 2e échec pour une cause passagère', () => {
    const h = new EngineHealth()
    h.recordFailure('extraction', 'openai', 'm', { cause: 'credit_exhausted', error_class: 'http_429' })
    const credit = h.role('extraction')
    expect(credit.alert_key).toBe('extraction:credit_exhausted')
    expect(credit.alert_text).toMatch(/^Memoria : extraction des souvenirs coupée, crédit du fournisseur épuisé depuis le \d\d\/\d\d à \d+ h \d\d\.$/)

    h.recordFailure('embeddings', 'ollama', 'm', { cause: 'unreachable', error_class: 'network' })
    expect(h.role('embeddings').alert_key).toBeUndefined()
    for (let i = 1; i < ENGINE_ALERT_MIN_FAILURES; i++) h.recordFailure('embeddings', 'ollama', 'm', { cause: 'unreachable', error_class: 'network' })
    expect(h.role('embeddings').alert_key).toBe('embeddings:unreachable')
    expect(h.role('embeddings').alert_text).toContain('recherche par le sens coupée, fournisseur injoignable')
  })

  it('texte d’alerte lisible par le veilleur : ni guillemet, ni barre oblique inverse, ni retour à la ligne', () => {
    const h = new EngineHealth()
    for (const cause of ['credit_exhausted', 'key_refused', 'unreachable', 'other'] as const) {
      h.recordFailure('embeddings', 'p', cause, { cause, error_class: 'x' })
      h.recordFailure('embeddings', 'p', cause, { cause, error_class: 'x' })
      expect(h.role('embeddings').alert_text).toMatch(/^[^"\\\r\n]+$/)
    }
  })

  it('changement de moteur : l’état de l’ancien est oublié', () => {
    const h = new EngineHealth()
    h.recordFailure('embeddings', 'openai', 'text-embedding-3-small', { cause: 'credit_exhausted', error_class: 'http_429' })
    h.adopt('embeddings', 'openai', 'text-embedding-3-small')
    expect(h.role('embeddings').state).toBe('down') // même moteur : la panne reste
    h.adopt('embeddings', 'ollama', 'bge-m3')
    expect(h.role('embeddings')).toMatchObject({ provider: 'ollama', model: 'bge-m3', state: 'unknown', since: null })
  })
})

describe('rappel : panne du moteur de vecteurs', () => {
  it('429 sans crédit → `degraded` + consigne à l’agent ; premier succès → disparu', async () => {
    const emb = new SwitchEmbedding()
    const mem = newMemoria({ extraction: new SwitchExtraction(), embeddings: emb })
    const instance = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    mem.storeFact({ instance, content: 'Le site est déployé sur Vercel chaque vendredi', category: 'process' })
    await mem.indexEmbeddings(instance)

    emb.failure = NO_CREDITS
    const down = await mem.recallSemantic({ instance, query: 'déployé Vercel' })
    expect(down.items.length).toBeGreaterThan(0) // les mots seuls répondent encore
    expect(down.degraded).toMatchObject({ mode: 'text-only', cause: 'credit_exhausted', reason: 'crédit du fournisseur épuisé' })
    expect(Number.isNaN(Date.parse(down.degraded!.since))).toBe(false)

    // JSON compact (memoria_recall) : l'état ET la consigne.
    const compact = compactRecall(down)
    expect(compact['degraded']).toEqual(down.degraded)
    expect(compact['notice']).toMatch(/^Recherche par le sens en panne depuis le .+ \(crédit du fournisseur épuisé\).*Préviens l'utilisateur en une ligne\.$/)

    // Rendu en blocs (memoria_brief, format blocks) : consigne en tête, plafond tenu.
    const blocks = formatRecallBlocks(down, { maxChars: 600 })
    expect(blocks.split('\n')[0]).toBe(`! ${compact['notice'] as string}`)
    expect(blocks.split('\n')[1]).toMatch(/^Memory: /)
    expect(blocks.length).toBeLessThanOrEqual(600)
    expect(formatRecallBlocks(down, { maxChars: 50 }).length).toBeLessThanOrEqual(50)

    // Santé lisible (pour /v1/health) : panne, cause, alerte.
    expect(mem.engineHealth().embeddings).toMatchObject({ state: 'down', cause: 'credit_exhausted', alert_key: 'embeddings:credit_exhausted' })

    // Le crédit revient : le premier appel réussi lève la panne.
    emb.failure = null
    const back = await mem.recallSemantic({ instance, query: 'déployé Vercel' })
    expect(back.degraded).toBeUndefined()
    expect(compactRecall(back)['notice']).toBeUndefined()
    expect(formatRecallBlocks(back).startsWith('Memory: ')).toBe(true)
    expect(mem.engineHealth().embeddings).toMatchObject({ state: 'ok', since: null })
    expect(mem.engineHealth().embeddings.alert_key).toBeUndefined()
  })

  it('l’indexation différée en échec compte aussi : la panne est connue avant tout rappel', async () => {
    const emb = new SwitchEmbedding()
    emb.failure = NO_CREDITS
    const mem = newMemoria({ extraction: new SwitchExtraction(), embeddings: emb })
    const instance = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    mem.storeFact({ instance, content: 'Le site est déployé sur Vercel chaque vendredi', category: 'process' })
    await mem.indexEmbeddings(instance).catch(() => undefined)
    expect(emb.calls).toBeGreaterThan(0)
    expect(mem.engineHealth().embeddings.state).toBe('down')
  })

  it('aucun moteur de vecteurs configuré : pas une panne, pas de `degraded`', async () => {
    const mem = newMemoria({ extraction: new SwitchExtraction() })
    const instance = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    mem.storeFact({ instance, content: 'Le site est déployé sur Vercel chaque vendredi', category: 'process' })
    const r = await mem.recallSemantic({ instance, query: 'Vercel' })
    expect(r.items.length).toBeGreaterThan(0)
    expect(r.degraded).toBeUndefined()
  })
})

describe('garde sensible : jamais une panne', () => {
  it('requête et fait sensibles écartés par la garde : ni `degraded`, ni moteur en panne', async () => {
    const emb = new SwitchEmbedding()
    const mem = newMemoria({ extraction: new SwitchExtraction(), embeddings: emb }, '[llm]\nsensitive_gate = true\n')
    const instance = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    mem.storeFact({ instance, content: 'Le bulletin de paie de Camille est rangé dans le dossier partagé', category: 'general' })
    // L'indexation saute le fait sensible (refus de la garde, rien ne part).
    await mem.indexEmbeddings(instance).catch(() => undefined)

    const r = await mem.recallSemantic({ instance, query: 'bulletin de paie Camille' })
    expect(r.items.some(i => i.content.includes('Camille'))).toBe(true)
    expect(r.degraded).toBeUndefined()
    expect(mem.engineHealth().embeddings.state).not.toBe('down')
    expect(mem.engineHealth().embeddings.failures).toBe(0)
  })

  it('refus levé par la garde elle-même (SensitiveContentError) : le suivi ne le voit pas', async () => {
    const emb = new SwitchEmbedding()
    const mem = newMemoria({ extraction: new SwitchExtraction(), embeddings: emb }, '[llm]\nsensitive_gate = true\n')
    const provider = (await (mem as unknown as { ensureEmbeddings(): Promise<EmbeddingProvider | null> }).ensureEmbeddings())!
    await expect(provider.embed(['Le bulletin de paie de Camille est rangé dans le dossier partagé'])).rejects.toBeInstanceOf(SensitiveContentError)
    expect(emb.calls).toBe(0)
    expect(mem.engineHealth().embeddings).toMatchObject({ state: 'unknown', failures: 0 })
    // Texte banal : il passe, et c'est un succès.
    await provider.embed(['déploiement vercel'])
    expect(mem.engineHealth().embeddings.state).toBe('ok')
  })
})

describe('moteur épinglé mais indisponible (Ollama arrêté)', () => {
  it('rappel en mots seuls annoncé, cause « fournisseur injoignable »', async () => {
    // Aucun override : le profil est résolu depuis la config, sur un port fermé.
    const configPath = join(root, 'config.toml')
    writeFileSync(
      configPath,
      [
        '[llm.extraction]',
        'provider = "ollama"',
        'base_url = "http://127.0.0.1:9"',
        '[llm.embeddings]',
        'provider = "ollama"',
        'model = "bge-m3"',
        'dimensions = 1024',
        'base_url = "http://127.0.0.1:9"',
        '',
      ].join('\n'),
    )
    m = Memoria.init({ storageRoot: join(root, 'data'), configPath, secretsVault: 'aes-vault' })
    m.cognitionDebounceMs = 60_000
    const instance = m.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    m.storeFact({ instance, content: 'Le site est déployé sur Vercel chaque vendredi', category: 'process' })

    const r = await m.recallSemantic({ instance, query: 'Vercel' })
    expect(r.items.length).toBeGreaterThan(0)
    expect(r.degraded).toMatchObject({ mode: 'text-only', cause: 'unreachable', reason: 'fournisseur injoignable' })
    expect(m.engineHealth().embeddings).toMatchObject({ provider: 'ollama', model: 'bge-m3', state: 'down', error_class: 'unavailable' })
    expect(m.engineHealth().extraction).toMatchObject({ provider: 'ollama', state: 'down', cause: 'unreachable' })
  })
})

describe('capture : extraction en panne', () => {
  it('capture_turn et capture_status annoncent la panne ; le succès suivant la lève', async () => {
    const ext = new SwitchExtraction()
    ext.failure = NO_CREDITS_CHAT
    const mem = newMemoria({ extraction: ext, embeddings: null })
    const instance = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id

    const turn = await mem.captureTurn({
      instance,
      messages: [
        { role: 'user', content: 'Nous avons décidé de déployer le site sur Vercel chaque vendredi, avec une revue de code avant.' },
        { role: 'assistant', content: 'Noté : déploiement sur Vercel le vendredi, après une revue de code.' },
      ],
    })
    expect(ext.calls).toBeGreaterThan(0)
    expect(turn.facts_created).toBe(0)
    expect(turn.degraded).toMatchObject({ mode: 'journal-only', cause: 'credit_exhausted' })

    const status = mem.captureStatus(instance, turn.wal_ids)
    expect(status.pending + status.retrying).toBeGreaterThan(0)
    expect(status.degraded).toMatchObject({ mode: 'journal-only', cause: 'credit_exhausted' })
    expect(mem.engineHealth().extraction).toMatchObject({ state: 'down', alert_key: 'extraction:credit_exhausted' })

    ext.failure = null
    const next = await mem.captureTurn({ instance, messages: [{ role: 'user', content: 'Nous utilisons aussi Postgres pour la base principale du projet, décision prise ce matin.' }] })
    expect(next.degraded).toBeUndefined()
    expect(mem.engineHealth().extraction.state).toBe('ok')
  })
})

describe('import : arrêt au premier « crédit épuisé »', () => {
  function writeClaudeFile(path: string, topics: string[]): void {
    const lines: string[] = []
    let t = Date.parse('2026-06-05T10:00:00.000Z')
    for (const topic of topics) {
      lines.push(JSON.stringify({ type: 'user', timestamp: new Date(t).toISOString(), message: { role: 'user', content: `On parle de ${topic} maintenant.` } }))
      t += 60_000
      lines.push(JSON.stringify({ type: 'assistant', timestamp: new Date(t).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: `D'accord, ${topic} est en place.` }] } }))
      t += 60_000
    }
    writeFileSync(path, lines.join('\n'))
  }

  for (const [label, failure, cause] of [
    ['crédit épuisé', NO_CREDITS_CHAT, 'credit_exhausted'],
    ['clé refusée', 'openai /chat/completions HTTP 401 (modèle gpt-4o-mini) : {"error":{"code":"invalid_api_key"}}', 'key_refused'],
  ] as const) {
    it(`${label} : un seul appel, puis plus rien ; c'est dit ; tout repart au prochain import`, async () => {
      const ext = new SwitchExtraction()
      ext.failure = failure
      const mem = newMemoria({ extraction: ext })
      const instance = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
      const files: string[] = []
      for (let i = 0; i < 4; i++) {
        const file = join(root, `conv-${i}.jsonl`)
        writeClaudeFile(file, Array.from({ length: 6 }, (_, k) => `fichier ${i} point ${k}`))
        files.push(file)
      }

      const report = await importTranscripts({ files, memoria: mem, instanceId: instance, extraction: ext })
      expect(ext.calls).toBe(1) // ni appel témoin, ni 5 essais
      expect(report.stopped).toMatchObject({ cause })
      expect(report.stopped!.message).toMatch(/^extraction arrêtée dès la première erreur : /)
      expect(report.notes).toContain(report.stopped!.message)
      expect(report.facts_quarantined).toBe(0)

      // Le fournisseur est réparé : rien n'a été usé ni abandonné, tout repart.
      ext.failure = null
      const back = await importTranscripts({ files, memoria: mem, instanceId: instance, extraction: ext })
      expect(back.stopped).toBeUndefined()
      expect(back.windows).toBe(8)
      expect(back.files_incomplete).toBe(0)
    })
  }

  it('limite de débit passagère : l’ancien coupe-circuit, pas d’arrêt « crédit épuisé »', async () => {
    const ext = new SwitchExtraction()
    ext.failure = 'openai /chat/completions : HTTP 429 rate limit exceeded'
    const mem = newMemoria({ extraction: ext })
    const instance = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    const file = join(root, 'conv.jsonl')
    writeClaudeFile(file, Array.from({ length: 18 }, (_, k) => `point ${k}`))
    const report = await importTranscripts({ files: [file], memoria: mem, instanceId: instance, extraction: ext })
    expect(report.stopped).toBeUndefined()
    expect(ext.calls).toBeGreaterThan(1)
  })
})
