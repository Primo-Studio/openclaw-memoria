/**
 * Graphe : plusieurs souvenirs par appel au LLM (20/12/2026). Avec un moteur
 * par abonnement, chaque appel paie ~5 000 jetons fixes pour une réponse
 * minuscule ; le graphe faisait un tiers des appels. On vérifie : moins
 * d'appels, chaque souvenir garde SES entités (aucun mélange), et tout ce
 * que l'appel groupé ne rend pas proprement est refait souvenir par souvenir.
 * Données fictives.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria, type CompleteOptions, type LlmProvider } from '../src/index.js'

const COMPANIES = ['Orion', 'Vega', 'Lyra', 'Altair', 'Rigel', 'Deneb', 'Sirius', 'Antares', 'Pollux', 'Castor', 'Mizar', 'Alcor']

class FakeGraphLlm implements LlmProvider {
  readonly model = 'fake'
  single = 0
  grouped = 0
  /** Réponse du lot : 'ok', 'drop-first' (le n°1 manque), 'throw'. */
  mode: 'ok' | 'drop-first' | 'throw' = 'ok'
  constructor(readonly name: string) {}
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true)
  }
  async complete(opts: CompleteOptions): Promise<string> {
    const system = opts.system ?? ''
    if (!system.includes('knowledge graph')) return ''
    const names = (text: string): string[] => COMPANIES.filter(c => text.includes(c))
    if (system.includes('SEVERAL')) {
      this.grouped++
      if (this.mode === 'throw') throw new Error('délai dépassé (simulé)')
      const facts = [...opts.prompt.matchAll(/Fact (\d+): "([^"]*)"/g)].map(x => ({ n: Number(x[1]), text: x[2]! }))
      const items = facts
        .filter(f => !(this.mode === 'drop-first' && f.n === 1))
        .map(f => ({ n: f.n, entities: names(f.text).map(name => ({ name, type: 'company' })), relations: [] }))
      return JSON.stringify({ items })
    }
    this.single++
    const text = (opts.prompt.match(/Fact: "([\s\S]*)"\n/) ?? [])[1] ?? ''
    return JSON.stringify({ entities: names(text).map(name => ({ name, type: 'company' })), relations: [] })
  }
}

let root: string
let m: Memoria | null = null

function open(llm: LlmProvider, config = ''): { mem: Memoria; instance: string } {
  writeFileSync(join(root, 'config.toml'), config)
  m = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: llm }, secretsVault: 'aes-vault' })
  m.cognitionDebounceMs = 60_000
  const instance = m.pairAssistant({ type: 'claude-code' }).assistant_instance_id
  return { mem: m, instance }
}

function storeAll(mem: Memoria, instance: string): string[] {
  return COMPANIES.map((c, i) => mem.storeFact({ instance, content: `Le client fictif ${c} a validé la maquette numéro ${i + 1} du portail.` }).id)
}

function entityNames(mem: Memoria, instance: string, factId: string): string[] {
  const db = mem['openContent'](mem.paths.assistantDb(instance)).db as unknown as Database
  return (
    db
      .prepare('SELECT e.name FROM fact_entities fe JOIN entities e ON e.id = fe.entity_id WHERE fe.fact_id = ? ORDER BY e.name')
      .all(factId) as Array<{ name: string }>
  ).map(r => r.name)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-graphe-lot-'))
})
afterEach(() => {
  m?.close()
  m = null
  rmSync(root, { recursive: true, force: true })
})

describe('graphe : plusieurs souvenirs par appel', () => {
  it('moteur par abonnement : 12 souvenirs en 2 appels, chacun avec ses seules entités', async () => {
    const llm = new FakeGraphLlm('codex')
    const { mem, instance } = open(llm)
    const ids = storeAll(mem, instance)
    await mem.processCognition(instance)
    expect(llm.grouped).toBe(2)
    expect(llm.single).toBe(0)
    ids.forEach((id, i) => expect(entityNames(mem, instance, id)).toEqual([COMPANIES[i]]))
  })

  it('un souvenir absent de la réponse groupée est refait seul', async () => {
    const llm = new FakeGraphLlm('codex')
    llm.mode = 'drop-first'
    const { mem, instance } = open(llm)
    const ids = storeAll(mem, instance)
    await mem.processCognition(instance)
    // Deux lots (10 + 2), chacun sans son n°1 : ces deux souvenirs sont refaits seuls.
    expect(llm.grouped).toBe(2)
    expect(llm.single).toBe(2)
    ids.forEach((id, i) => expect(entityNames(mem, instance, id)).toEqual([COMPANIES[i]]))
  })

  it('appel groupé en échec : tout est refait souvenir par souvenir, comme avant', async () => {
    const llm = new FakeGraphLlm('codex')
    llm.mode = 'throw'
    const { mem, instance } = open(llm)
    const ids = storeAll(mem, instance)
    await mem.processCognition(instance)
    expect(llm.single).toBe(12)
    ids.forEach((id, i) => expect(entityNames(mem, instance, id)).toEqual([COMPANIES[i]]))
  })

  it('moteur à la clé (openai) ou réglage à 1 : un appel par souvenir', async () => {
    const api = new FakeGraphLlm('openai')
    const first = open(api)
    storeAll(first.mem, first.instance)
    await first.mem.processCognition(first.instance)
    expect(api.grouped).toBe(0)
    expect(api.single).toBe(12)
    first.mem.close()
    m = null
    rmSync(root, { recursive: true, force: true })
    root = mkdtempSync(join(tmpdir(), 'memoria-graphe-lot-'))
    const one = new FakeGraphLlm('codex')
    const second = open(one, '[llm.extraction]\nprovider = "codex"\nfacts_per_call = 1\n')
    storeAll(second.mem, second.instance)
    await second.mem.processCognition(second.instance)
    expect(one.grouped).toBe(0)
    expect(one.single).toBe(12)
  })
})

describe('graphe : article de tête des concepts', () => {
  it('« l’application » et « application » sont la même entité ; un nom propre garde son article', async () => {
    const { parseExtraction } = await import('../src/cognition/entities.js')
    const out = parseExtraction(
      JSON.stringify({
        entities: [
          { name: 'l’application', type: 'concept' },
          { name: "l'IA", type: 'concept' },
          { name: 'la planification sportive', type: 'concept' },
          { name: 'the app', type: 'concept' },
          { name: 'La Poste', type: 'company' },
        ],
        relations: [],
      }),
    )
    expect(out.entities.map(e => e.name)).toEqual(['application', 'IA', 'planification sportive', 'app', 'La Poste'])
  })
})
