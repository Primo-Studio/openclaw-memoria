/**
 * Données des écrans revus le 21/12/2026 (point 4 : tableau de bord,
 * consommation, santé des moteurs). Données fictives.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria } from '../src/index.js'

let root: string
let m: Memoria | null = null
const HOME = process.env['HOME']

function open(config = ''): Memoria {
  writeFileSync(join(root, 'config.toml'), config)
  m = Memoria.init({ storageRoot: join(root, 'data'), configPath: join(root, 'config.toml'), llm: { extraction: null, embeddings: null }, secretsVault: 'aes-vault' })
  return m
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-ecrans-'))
})
afterEach(() => {
  m?.close()
  m = null
  process.env['HOME'] = HOME
  rmSync(root, { recursive: true, force: true })
})

describe('tableau de bord', () => {
  it('avertissements : un code traduisible par texte, dans le même ordre', () => {
    const mem = open()
    const report = mem.doctor()
    expect(report.notices).toBeDefined()
    expect(report.notices!.length).toBe(report.warnings.length)
    expect(report.notices!.map(n => n.code)).toContain('no_engine')
  })

  it('souvenirs actifs et en attente comptés à part du total', () => {
    const mem = open()
    const a = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    mem.storeFact({ instance: a, content: 'Le projet fictif Orion livre le portail en mars.' })
    const kept = mem.storeFact({ instance: a, content: 'Le projet fictif Vega garde la maquette numéro deux.' })
    mem['openContent'](mem.paths.assistantDb(a)).db.prepare("UPDATE facts SET lifecycle_state = 'dormant' WHERE id = ?").run(kept.id)
    const stats = mem.stats()
    expect(stats.active).toBe(1)
    expect(stats.waiting).toBe(1)
    expect(stats.facts).toBeGreaterThanOrEqual(2)
    const overview = mem.agentOverview().find(o => o.instance === a)!
    expect(overview.active).toBe(1)
    expect(overview.waiting).toBe(1)
    expect(Array.isArray(overview.top_themes)).toBe(true)
  })
})

describe('consommation', () => {
  it('par fonction et par jour : seulement ce qui est sorti de la machine', () => {
    const mem = open()
    const base = { model: 'm', purpose: 'extraction' as const, items: 1, chars: 10, ms: 5, ok: true, reasoning_tokens: null }
    mem.registry.recordLlmUsage({ ...base, provider: 'codex', task: 'import', local: false, input_tokens: 5000, output_tokens: 100 })
    mem.registry.recordLlmUsage({ ...base, provider: 'codex', task: 'import', local: false, input_tokens: 5200, output_tokens: 50 })
    mem.registry.recordLlmUsage({ ...base, provider: 'codex', task: 'graphe', local: false, input_tokens: 5100, output_tokens: 300 })
    mem.registry.recordLlmUsage({ ...base, provider: 'ollama', task: 'import', local: true, input_tokens: 999, output_tokens: 1 })
    const report = mem.llmUsage('7d')
    expect(report.by_task).toEqual([
      { task: 'import', calls: 2, input_tokens: 10200, output_tokens: 150 },
      { task: 'graphe', calls: 1, input_tokens: 5100, output_tokens: 300 },
    ])
    expect(report.daily).toHaveLength(1)
    expect(report.daily![0]).toMatchObject({ calls: 3, tokens: 10200 + 150 + 5100 + 300 })
  })

  it('réserve : appels Grok du jour face au plafond ; aucun abonnement branché = rien', async () => {
    const home = join(root, 'home')
    mkdirSync(join(home, '.memoria'), { recursive: true })
    process.env['HOME'] = home
    const d = new Date()
    const two = (n: number): string => String(n).padStart(2, '0')
    writeFileSync(join(home, '.memoria', 'grok-calls.json'), JSON.stringify({ day: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, calls: 12 }))
    const mem = open('[llm.extraction]\nprovider = "openai"\nfallback = [ { provider = "grok", max_calls_per_day = 50 } ]\n')
    expect(await mem.subscriptionReserve()).toEqual({ codex: null, grok: { calls_today: 12, max_per_day: 50 } })
    m!.close()
    m = null
    const none = open('[llm.extraction]\nprovider = "openai"\n')
    expect(await none.subscriptionReserve()).toEqual({ codex: null, grok: null })
  })
})

describe('santé des moteurs', () => {
  it('abonnement ChatGPT choisi mais CLI absente : raison codée, plus « provider inconnu »', async () => {
    const mem = open('[llm.extraction]\nprovider = "codex"\ncommand = "/fictif/codex-absent"\n')
    const health = await mem.llmHealth({ ollamaBaseUrl: 'http://127.0.0.1:9' })
    expect(health.extraction.available).toBe(false)
    expect(health.extraction.reason_code).toBe('cli_unavailable')
    expect(health.extraction.reason_params).toEqual({ provider: 'codex' })
    expect(health.extraction.reason).not.toMatch(/inconnu/)
  })
})

describe('thèmes : ranger sans IA', () => {
  it('un fourre-tout sans sujet commun est défait, ses souvenirs rangés ailleurs, aucun souvenir touché', async () => {
    const mem = open()
    const a = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    mem.cognitionDebounceMs = 60_000
    const phrases = [
      'Avant midi, la boulangerie Orion livre trois baguettes.',
      'Avant chaque match, le club Vega révise sa défense.',
      'Avant le vol, la compagnie Lyra vérifie les pneus.',
      'Avant la récolte, la ferme Altair taille ses pommiers.',
      'Avant le concert, la chorale Rigel accorde le piano.',
      'Avant la rentrée, l’école Deneb repeint le préau.',
    ]
    const ids = phrases.map(content => mem.storeFact({ instance: a, content }).id)
    const db = mem['openContent'](mem.paths.assistantDb(a)).db
    // Fourre-tout fabriqué à la main (noms fictifs) : « Avant », six souvenirs sans rien en commun.
    db.prepare("INSERT INTO topics (id, name, slug, fact_count, importance_score, keywords, created_at, updated_at) VALUES ('t-avant', 'Avant', 'avant', 6, 6, '[]', '2026-01-01', '2026-01-01')").run()
    db.prepare('DELETE FROM fact_topics').run()
    for (const id of ids) db.prepare("INSERT INTO fact_topics (fact_id, topic_id) VALUES (?, 't-avant')").run(id)
    const before = (db.prepare('SELECT COUNT(*) AS n FROM facts').get() as { n: number }).n

    const dry = await mem.tidyTopics({ dryRun: true })
    expect(dry.dissolved).toBe(1)
    expect(db.prepare("SELECT COUNT(*) AS n FROM topics WHERE id = 't-avant'").get()).toEqual({ n: 1 })

    const r = await mem.tidyTopics()
    expect(r.dissolved).toBe(1)
    expect(r.facts_freed).toBe(6)
    expect(db.prepare("SELECT COUNT(*) AS n FROM topics WHERE name = 'Avant'").get()).toEqual({ n: 0 })
    // Rangés de nouveau, et aucun souvenir supprimé ni modifié.
    const sansTheme = db.prepare('SELECT COUNT(*) AS n FROM facts f WHERE NOT EXISTS (SELECT 1 FROM fact_topics ft WHERE ft.fact_id = f.id)').get() as { n: number }
    expect(sansTheme.n).toBe(0)
    expect((db.prepare('SELECT COUNT(*) AS n FROM facts').get() as { n: number }).n).toBe(before)
  })
})

describe('thèmes : filets du rangement', () => {
  it('deux thèmes au même nom fusionnés ; un nom réduit à un mot-outil défait', async () => {
    const mem = open()
    const a = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    mem.cognitionDebounceMs = 60_000
    const f = (content: string): string => mem.storeFact({ instance: a, content }).id
    const ids = [
      f('Le site Orion tourne sur le serveur Lyra depuis mars.'),
      f('Le site Orion affiche la carte des boulangeries.'),
      f('Pendant le salon, la chorale Rigel chante deux fois.'),
      f('Pendant la nuit, la ferme Altair arrose ses serres.'),
    ]
    const db = mem['openContent'](mem.paths.assistantDb(a)).db
    db.prepare('DELETE FROM fact_topics').run()
    db.prepare('DELETE FROM topics').run()
    const topic = (id: string, name: string, facts: string[]): void => {
      db.prepare("INSERT INTO topics (id, name, slug, fact_count, importance_score, keywords, created_at, updated_at) VALUES (?, ?, '', ?, 1, '[]', '2026-01-01', '2026-01-01')").run(id, name, facts.length)
      for (const fact of facts) db.prepare('INSERT INTO fact_topics (fact_id, topic_id) VALUES (?, ?)').run(fact, id)
    }
    topic('t-orion-1', 'Orion', [ids[0]!])
    topic('t-orion-2', 'Orion', [ids[1]!])
    topic('t-pendant', 'PENDANT', [ids[2]!, ids[3]!])
    const r = await mem.tidyTopics()
    expect(r.merged).toBeGreaterThanOrEqual(1)
    expect(db.prepare("SELECT COUNT(*) AS n FROM topics WHERE name = 'Orion'").get()).toEqual({ n: 1 })
    expect(db.prepare("SELECT COUNT(*) AS n FROM topics WHERE lower(name) = 'pendant'").get()).toEqual({ n: 0 })
    expect((db.prepare('SELECT COUNT(*) AS n FROM facts').get() as { n: number }).n).toBe(4)
  })
})
