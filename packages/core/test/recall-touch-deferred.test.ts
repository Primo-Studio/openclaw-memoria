/**
 * Compteurs d'usage du rappel (recall_count, dernier accès) écrits APRÈS la
 * réponse. C'était la seule écriture du rappel, faite pendant la réponse :
 * derrière un verrou SQLite tenu 3 s, 2 963 ms d'un rappel de 3 066 ms.
 * Garanties : rien d'écrit pendant l'appel, tout au tour suivant de la boucle,
 * par lot (un fait rappelé deux fois compte deux fois), rien en aperçu, une
 * base qui refuse l'écriture est journalisée sans casser, et la fermeture écrit
 * ce qui attend encore. Derrière le verrou d'un autre processus, l'écriture
 * n'attend plus que 50 ms (elle figeait la boucle 5,5 s) : les compteurs sont
 * réessayés plus tard, puis abandonnés après le dernier essai.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Memoria } from '../src/index.js'
import { ContentStore } from '../src/storage/content.js'

let root: string
let m: Memoria
let instance: string
let factId: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-touch-deferred-'))
  m = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null }, secretsVault: 'aes-vault' })
  instance = m.pairAssistant({ type: 'claude-code' }).assistant_instance_id
  factId = m.storeFact({ instance, content: 'Le portail Lumen est hébergé chez Brumehost' }).id
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  m.close()
  rmSync(root, { recursive: true, force: true })
})

const tick = (): Promise<void> => new Promise(r => setImmediate(r))
/** Relu par une connexion à part : ce qui est vraiment écrit dans la base. */
function counters(): { recall_count: number; last_accessed_at: string | null } {
  const store = new ContentStore(m.paths.assistantDb(instance))
  try {
    const f = store.getFact(factId)!
    return { recall_count: f.recall_count, last_accessed_at: f.last_accessed_at }
  } finally {
    store.close()
  }
}

describe('compteurs du rappel écrits après la réponse', () => {
  it('rien pendant l’appel, tout au tour suivant, par lot', async () => {
    const touch = vi.spyOn(ContentStore.prototype, 'touchFacts')
    m.recall({ instance, query: 'portail Lumen' })
    m.recall({ instance, query: 'Lumen Brumehost' })
    expect(touch).not.toHaveBeenCalled()
    expect(counters().recall_count).toBe(0)
    await tick()
    // Une seule écriture pour les deux rappels ; le fait compte deux fois.
    expect(touch).toHaveBeenCalledTimes(1)
    expect(touch.mock.calls[0]![0]).toEqual([factId, factId])
    expect(counters().recall_count).toBe(2)
    expect(counters().last_accessed_at).not.toBeNull()
  })

  it('aperçu : rien n’est écrit, même après le tour suivant', async () => {
    m.recall({ instance, query: 'portail Lumen', preview: true })
    await tick()
    expect(counters()).toMatchObject({ recall_count: 0, last_accessed_at: null })
  })

  it('une base qui refuse l’écriture est journalisée, le rappel a déjà répondu', async () => {
    vi.spyOn(ContentStore.prototype, 'touchFacts').mockImplementation(() => {
      throw new Error('database is locked')
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = m.recall({ instance, query: 'portail Lumen' })
    expect(res.items.map(i => i.id)).toEqual([factId])
    await tick()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('compteurs du rappel non écrits'), 'database is locked')
    // L'écriture suivante repart normalement.
    vi.mocked(ContentStore.prototype.touchFacts).mockRestore()
    m.recall({ instance, query: 'portail Lumen' })
    await tick()
    expect(counters().recall_count).toBe(1)
  })

  it('la fermeture écrit les compteurs encore en attente', () => {
    m.recall({ instance, query: 'portail Lumen' })
    m.close()
    expect(counters().recall_count).toBe(1)
  })

  describe('base verrouillée par une autre connexion', () => {
    /** Lecture seule à part : ne demande aucun verrou d'écriture. */
    const readCount = (): number => {
      const ro = new Database(m.paths.assistantDb(instance), { readonly: true })
      try {
        return (ro.prepare('SELECT recall_count AS c FROM facts WHERE id = ?').get(factId) as { c: number }).c
      } finally {
        ro.close()
      }
    }
    let holder: Database.Database
    beforeEach(() => {
      holder = new Database(m.paths.assistantDb(instance))
      holder.exec('BEGIN IMMEDIATE')
    })
    afterEach(() => {
      if (holder.inTransaction) holder.exec('COMMIT')
      holder.close()
    })

    it('l’écriture n’attend pas le verrou ; réessai après 1 s, une demande entre-temps ne consomme pas d’essai', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const touch = vi.spyOn(ContentStore.prototype, 'touchFacts')
      m.recall({ instance, query: 'portail Lumen' })
      const t0 = performance.now()
      await tick()
      // Avant : 5 000 ms d'attente (busy_timeout), boucle figée.
      expect(performance.now() - t0).toBeLessThan(1_000)
      expect(touch).toHaveBeenCalledTimes(1)
      expect(readCount()).toBe(0)

      // Un rappel pendant l'attente du réessai : mis de côté, pas d'essai de plus.
      m.recall({ instance, query: 'Lumen Brumehost' })
      await tick()
      expect(touch).toHaveBeenCalledTimes(1)

      holder.exec('COMMIT')
      vi.advanceTimersByTime(999)
      expect(touch).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1)
      expect(touch).toHaveBeenCalledTimes(2)
      // Les deux rappels comptent, rien n'est perdu.
      expect(readCount()).toBe(2)
    })

    it('verrou tenu au-delà du dernier essai (31 s) : compteurs abandonnés et journalisés', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const touch = vi.spyOn(ContentStore.prototype, 'touchFacts')
      m.recall({ instance, query: 'portail Lumen' })
      await tick()
      for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) vi.advanceTimersByTime(delay)
      // 1 essai après la réponse, puis 5 réessais.
      expect(touch).toHaveBeenCalledTimes(6)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('compteurs du rappel abandonnés (1 faits)'))
      expect(vi.getTimerCount()).toBe(0)
      holder.exec('COMMIT')
      m.flushRecallTouches()
      expect(readCount()).toBe(0)
    })
  })
})
