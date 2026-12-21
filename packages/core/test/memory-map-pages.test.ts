/**
 * Carte des souvenirs : le daemon ne se fige plus (20/12/2026). Ouvrir la
 * carte sur 27 000 souvenirs avait bloqué le daemon environ deux minutes sur
 * un Mac saturé. Lectures et écritures se font désormais par pages, la main
 * rendue entre deux, et la projection tourne dans un processus à part, en
 * priorité basse, dont la mort ne laisse plus la carte « en calcul » à vie.
 *
 * On vérifie le DÉCOUPAGE (nombre de pages, résultat identique), pas des
 * millisecondes : un chrono fixe échoue sur une machine chargée.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { getPriority, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria } from '../src/engine/memoria.js'
import { collectVectors, readMapPoints, writeProjection, type MemoryMapSource } from '../src/cognition/memory-map.js'
import { PROJECTION_NICE, projectVectors, runProjection } from '../src/cognition/projection.js'
import type { EmbeddingProvider } from '../src/llm/provider.js'

const DIM = 8
const TOPICS = ['cuisine', 'voiture', 'facture']

function vectorFor(text: string): Float32Array {
  const v = new Float32Array(DIM)
  const topic = TOPICS.findIndex(t => text.includes(t))
  if (topic >= 0) v[topic] = 1
  let h = 0
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  for (let i = 3; i < DIM; i++) {
    h = (h * 1103515245 + 12345) >>> 0
    v[i] = ((h % 1000) / 1000 - 0.5) * 0.15
  }
  const norm = Math.hypot(...v) || 1
  return v.map(x => x / norm)
}

class TopicEmbedding implements EmbeddingProvider {
  readonly name = 'fake'
  readonly model = 'fake-pages'
  readonly dimensions = DIM
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true)
  }
  embed(texts: string[]): Promise<Float32Array[]> {
    return Promise.resolve(texts.map(vectorFor))
  }
}

const key = { model: 'fake-pages', dimensions: DIM }

describe('carte : lectures et écritures par pages', () => {
  let root: string
  let mem: Memoria
  let source: MemoryMapSource

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'memoria-map-pages-'))
    mem = Memoria.init({
      storageRoot: root,
      configPath: join(root, 'config.toml'),
      llm: { extraction: null, embeddings: new TopicEmbedding() },
      secretsVault: 'aes-vault',
    })
    const a = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    for (let i = 0; i < 23; i++) mem.storeFact({ instance: a, content: `Note ${i} sur la ${TOPICS[i % 3]} du chantier ${i * 11}.` })
    await mem.indexEmbeddings()
    source = { store: mem['openContent'](mem.paths.assistantDb(a)), agent: a }
  })

  afterEach(() => {
    mem.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('collecte des vecteurs : par pages, même résultat qu’en une seule lecture', async () => {
    let pages = 0
    const paged = await collectVectors([source], key, { pageRows: 5, onPage: () => pages++ })
    const whole = await collectVectors([source], key, { pageRows: 10_000 })
    expect(paged.n).toBe(23)
    expect(paged.candidates).toBe(23)
    // 23 vecteurs par 5 : 5 pages pleines ou partielles, la dernière dit « fini ».
    expect(pages).toBeGreaterThanOrEqual(5)
    expect(paged.owners).toEqual(whole.owners)
    expect(Array.from(paged.flat)).toEqual(Array.from(whole.flat))
    expect(paged.flat.length).toBe(23 * DIM)
  })

  it('écriture des positions : par paquets, une seule date, les anciennes positions effacées', async () => {
    const collected = await collectVectors([source], key)
    const rows = collected.owners.map((o, i) => ({ id: o.id, x: i / 100, y: -i / 100 }))
    source.store.db
      .prepare("INSERT INTO fact_projection (fact_id, model, x, y, computed_at) VALUES ('ancien', 'fake-pages', 0, 0, '2020-01-01T00:00:00.000Z')")
      .run()
    let pages = 0
    await writeProjection(source, key.model, rows, '2026-12-20T10:00:00.000Z', { pageRows: 4, onPage: () => pages++ })
    expect(pages).toBe(6)
    const dates = source.store.db.prepare('SELECT computed_at AS d, COUNT(*) AS n FROM fact_projection GROUP BY computed_at').all()
    expect(dates).toEqual([{ d: '2026-12-20T10:00:00.000Z', n: 23 }])
  })

  it('lecture des points : par pages, tous les points actifs', async () => {
    const collected = await collectVectors([source], key)
    await writeProjection(
      source,
      key.model,
      collected.owners.map((o, i) => ({ id: o.id, x: i, y: i })),
    )
    const paged = await readMapPoints(source, key.model, { pageRows: 4 })
    const whole = await readMapPoints(source, key.model, { pageRows: 10_000 })
    expect(paged).toHaveLength(23)
    expect(paged).toEqual(whole)
  })
})

const CHILD = fileURLToPath(new URL('../dist/cognition/projection-child.js', import.meta.url))

describe('projection dans un processus à part', () => {
  const texts = TOPICS.flatMap(t => Array.from({ length: 12 }, (_, i) => `note ${i} sur la ${t} numéro ${i * 3}`))
  const flat = (): Float32Array => {
    const f = new Float32Array(texts.length * DIM)
    texts.forEach((t, i) => f.set(vectorFor(t), i * DIM))
    return f
  }

  it('même résultat qu’en ligne, processus en priorité basse', async () => {
    expect(existsSync(CHILD), 'dist/cognition/projection-child.js absent : lance « npm run typecheck »').toBe(true)
    let priority: number | null = null
    const coords = await runProjection(flat(), texts.length, DIM, {
      childScript: CHILD,
      onChild: pid => {
        try {
          priority = getPriority(pid)
        } catch {
          priority = null
        }
      },
    })
    expect(Array.from(coords)).toEqual(Array.from(projectVectors(flat(), texts.length, DIM)))
    expect(priority).toBe(PROJECTION_NICE)
  }, 60_000)

  it('processus qui meurt sans répondre : le calcul échoue avec un message, il ne reste pas « en cours »', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memoria-child-mort-'))
    try {
      const script = join(dir, 'meurt.mjs')
      writeFileSync(script, "console.error('plus de mémoire, simulé'); process.exit(3)\n")
      await expect(runProjection(flat(), texts.length, DIM, { childScript: script })).rejects.toThrow(/arrêtée sans résultat \(code 3/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
