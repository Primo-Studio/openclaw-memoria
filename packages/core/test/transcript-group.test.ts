/**
 * Import de transcriptions : fenêtres VOISINES envoyées en un seul appel
 * (20/12/2026). Avec la CLI Codex, chaque appel paie ~5 000 jetons fixes :
 * 88 % de la consommation mesurée venait de cette part fixe. On vérifie :
 *  - moins d'appels, et les fenêtres gardent leur identité (mêmes hash qu'en
 *    un par un) : un import suivant ne renvoie rien au LLM ;
 *  - un lot en échec (réponse illisible) est rejoué fenêtre par fenêtre, sans
 *    essai compté ni erreur pour les fenêtres saines ;
 *  - une panne durable (crédit) n'est pas rejouée : coupe-circuit, fenêtres
 *    gardées pour le prochain import ;
 *  - réglage : 5 par défaut pour un moteur par abonnement, 1 sinon.
 * Données 100 % fictives.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria } from '../src/engine/memoria.js'
import { ContentStore } from '../src/storage/content.js'
import { importTranscripts } from '../src/migration/import-transcripts.js'
import type { CompleteOptions, LlmProvider } from '../src/llm/provider.js'

class FakeExtraction implements LlmProvider {
  readonly model = 'fake'
  calls = 0
  prompts: string[] = []
  tasks: Array<string | undefined> = []
  constructor(
    readonly name = 'fake',
    private readonly answer: (prompt: string) => string = prompt => {
      // Un fait par marqueur de sujet trouvé dans l'extrait : on sait ainsi ce qui a été lu.
      const topics = [...prompt.matchAll(/SUJET-(\d+)/g)].map(m => Number(m[1]))
      return JSON.stringify({ facts: [...new Set(topics)].map(n => ({ fact: `Le projet fictif Orion a choisi l'option ${n} pour son tableau de bord.`, category: 'decision', confidence: 0.9 })) })
    },
  ) {}
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true)
  }
  complete(opts: CompleteOptions): Promise<string> {
    this.calls++
    this.prompts.push(opts.prompt)
    this.tasks.push(opts.task)
    return Promise.resolve(this.answer(opts.prompt))
  }
}

let root: string
let m: Memoria | null = null
let clock = 0

const base = { sessionId: 'sess-groupe', cwd: '/fictif/orion', version: '2.0.0', userType: 'external', isSidechain: false }
const ts = (): string => new Date(Date.UTC(2026, 5, 1, 10, 0, clock++)).toISOString()
const human = (text: string): string =>
  JSON.stringify({ ...base, type: 'user', timestamp: ts(), origin: { kind: 'human' }, promptSource: 'typed', turnOrigin: 'human', message: { role: 'user', content: text } })
const assistant = (text: string): string =>
  JSON.stringify({ ...base, type: 'assistant', timestamp: ts(), message: { role: 'assistant', content: [{ type: 'text', text }] } })

/** 30 échanges = 60 tours = 10 fenêtres pleines de 6 tours (~1 200 caractères chacune). */
function session(): string {
  clock = 0
  const lines: string[] = []
  for (let i = 0; i < 30; i++) {
    lines.push(human(`Question ${i} : pour le tableau de bord du projet fictif Orion, SUJET-${i}, on garde quelle option ? ${'détail '.repeat(12)}`))
    lines.push(assistant(`Réponse ${i} : je propose l'option ${i}, plus simple à maintenir. ${'contexte '.repeat(12)}`))
  }
  return lines.join('\n')
}

function newMemoria(extraction: LlmProvider | null, config = ''): Memoria {
  writeFileSync(join(root, 'config.toml'), config)
  m = Memoria.init({ storageRoot: join(root, 'storage'), configPath: join(root, 'config.toml'), llm: { extraction }, secretsVault: 'aes-vault' })
  return m
}

function writeTranscript(name: string, content: string): string {
  const file = join(root, '.claude', 'projects', '-fictif', name)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

function windowHashes(mem: Memoria, instance: string): string[] {
  const store = new ContentStore(mem.paths.assistantDb(instance))
  try {
    return (store.db.prepare('SELECT window_hash FROM transcript_window_state').all() as Array<{ window_hash: string }>).map(r => r.window_hash).sort()
  } finally {
    store.close()
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-import-groupe-'))
})

afterEach(() => {
  m?.close()
  m = null
  rmSync(root, { recursive: true, force: true })
})

describe('import : fenêtres voisines en un seul appel', () => {
  it('5 fenêtres par appel : 2 appels au lieu de 10, mêmes fenêtres notées, mêmes faits, rien à refaire ensuite', async () => {
    const file = writeTranscript('groupe.jsonl', session())

    const single = new FakeExtraction()
    const memA = newMemoria(single)
    const a = memA.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    const one = await importTranscripts({ files: [file], memoria: memA, instanceId: a, extraction: single, tailQuietMs: 0 })
    const hashesOne = windowHashes(memA, a)
    memA.close()
    m = null
    rmSync(join(root, 'storage'), { recursive: true, force: true })

    const grouped = new FakeExtraction()
    const memB = newMemoria(grouped)
    const b = memB.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    const report = await importTranscripts({ files: [file], memoria: memB, instanceId: b, extraction: grouped, tailQuietMs: 0, windowsPerCall: 5 })

    expect(single.calls).toBe(10)
    expect(grouped.calls).toBe(2)
    expect(grouped.tasks).toEqual(['import', 'import'])
    expect(report.windows).toBe(10)
    expect(report.windows_grouped).toBe(10)
    expect(report.grouped_calls).toBe(2)
    expect(report.errors).toEqual([])
    // Identité des fenêtres inchangée : mêmes hash qu'en un par un.
    expect(windowHashes(memB, b)).toEqual(hashesOne)
    // Mêmes faits retenus qu'en un par un (la déduplication en écarte des quasi-doublons).
    expect(report.facts_extracted).toBe(one.facts_extracted)
    expect(report.facts_extracted).toBe(30)
    expect(report.facts_quarantined).toBe(one.facts_quarantined)
    // Le lot contient bien les tours de ses 5 fenêtres, le contexte une seule fois.
    expect(grouped.prompts[0]!.match(/Extrait de conversation/g)).toHaveLength(1)
    expect(grouped.prompts[0]).toContain('SUJET-0')
    expect(grouped.prompts[0]).toContain('SUJET-14')
    expect(grouped.prompts[0]).not.toContain('SUJET-15')

    const again = await importTranscripts({ files: [file], memoria: memB, instanceId: b, extraction: grouped, tailQuietMs: 0, windowsPerCall: 5 })
    expect(grouped.calls).toBe(2)
    expect(again.files_skipped_already_imported).toBe(1)
  })

  it('lot illisible : ses fenêtres sont rejouées une à une, sans erreur ni essai compté', async () => {
    const file = writeTranscript('illisible.jsonl', session())
    const fake = new FakeExtraction('fake', prompt => {
      if ((prompt.match(/SUJET-/g) ?? []).length > 3) return 'pas du JSON du tout'
      const topics = [...prompt.matchAll(/SUJET-(\d+)/g)].map(x => Number(x[1]))
      return JSON.stringify({ facts: topics.map(n => ({ fact: `Le projet fictif Orion garde l'option ${n}.`, category: 'decision', confidence: 0.9 })) })
    })
    const mem = newMemoria(fake)
    const a = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    const report = await importTranscripts({ files: [file], memoria: mem, instanceId: a, extraction: fake, tailQuietMs: 0, windowsPerCall: 5 })

    expect(fake.calls).toBe(2 + 10)
    expect(report.windows).toBe(10)
    expect(report.windows_grouped ?? 0).toBe(0)
    expect(report.errors).toEqual([])
    expect(report.files_incomplete).toBe(0)
    expect(windowHashes(mem, a)).toHaveLength(10)
    expect(report.facts_extracted).toBe(30)
  })

  it('panne durable (crédit épuisé) sur un lot : pas de rejeu, fenêtres gardées pour le prochain import', async () => {
    const file = writeTranscript('credit.jsonl', session())
    let broke = true
    const fake = new FakeExtraction('fake', () => {
      if (broke) throw new Error('HTTP 402 : insufficient credits on this account')
      return JSON.stringify({ facts: [] })
    })
    const mem = newMemoria(fake)
    const a = mem.pairAssistant({ type: 'claude-code' }).assistant_instance_id
    const first = await importTranscripts({ files: [file], memoria: mem, instanceId: a, extraction: fake, tailQuietMs: 0, windowsPerCall: 5 })
    expect(fake.calls).toBe(1)
    expect(first.files_incomplete).toBe(1)
    expect(windowHashes(mem, a)).toHaveLength(0)

    broke = false
    const second = await importTranscripts({ files: [file], memoria: mem, instanceId: a, extraction: fake, tailQuietMs: 0, windowsPerCall: 5 })
    expect(fake.calls).toBe(1 + 2)
    expect(second.files_incomplete).toBe(0)
    expect(windowHashes(mem, a)).toHaveLength(10)
  })

  it('réglage : 5 par défaut pour un moteur par abonnement, 1 sinon, windows_per_call prioritaire', () => {
    const mem = newMemoria(null)
    expect(mem.importWindowsPerCall(new FakeExtraction('codex'))).toBe(5)
    expect(mem.importWindowsPerCall(new FakeExtraction('grok'))).toBe(5)
    expect(mem.importWindowsPerCall(new FakeExtraction('openai'))).toBe(1)
    expect(mem.importWindowsPerCall(null)).toBe(1)
    mem.close()
    const set = newMemoria(null, '[llm.extraction]\nprovider = "codex"\nwindows_per_call = 3\n')
    expect(set.importWindowsPerCall(new FakeExtraction('codex'))).toBe(3)
  })
})
