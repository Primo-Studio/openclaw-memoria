/**
 * GET /v1/admin/patterns (écran Récurrences) : la liste part tout de suite, la
 * détection tourne APRÈS la réponse et au plus une fois toutes les 6 heures
 * par instance. Avant, chaque ouverture lançait la détection d'un bloc avant de
 * répondre : 2 min 15 s de daemon figé le 20/12/2026 sur une grosse base.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DaemonClient, startDaemon, type RunningDaemon } from '../src/index.js'

let root: string
let daemon: RunningDaemon
let instance: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'memoria-patterns-route-'))
  daemon = await startDaemon({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null } })
  const admin = new DaemonClient(daemon.state, daemon.state.admin_token)
  const paired = await admin.pair('claude-code')
  instance = (await new DaemonClient(daemon.state).completePairing(paired.pairing_code)).assistant_instance_id
})

afterEach(async () => {
  vi.restoreAllMocks()
  await daemon.close()
  rmSync(root, { recursive: true, force: true })
})

async function patterns(): Promise<Array<{ occurrences: number }>> {
  const res = await fetch(`http://127.0.0.1:${daemon.state.port}/v1/admin/patterns?instance=${encodeURIComponent(instance)}`, {
    headers: { authorization: `Bearer ${daemon.state.admin_token}` },
  })
  expect(res.status).toBe(200)
  return ((await res.json()) as { patterns: Array<{ occurrences: number }> }).patterns
}

const tick = (): Promise<void> => new Promise(r => setImmediate(r))

describe('GET /v1/admin/patterns', () => {
  it('rend la liste sans attendre la détection, qui tourne après, une seule fois', async () => {
    const detect = vi.spyOn(daemon.memoria, 'detectPatterns')
    for (const content of ['Le studio préfère les commits signés en français', 'Le studio préfère des commits français bien signés', 'Préférence du studio : commits signés français toujours']) {
      daemon.memoria.storeFact({ instance, content, category: 'preference' })
    }
    // Première ouverture : la liste d'avant la détection (vide).
    expect(await patterns()).toEqual([])
    await tick()
    expect(detect).toHaveBeenCalledTimes(1)
    // Ouverture suivante : le résultat de la détection faite après la première.
    const after = await patterns()
    expect(after).toHaveLength(1)
    expect(after[0]!.occurrences).toBe(3)
    // Moins de 6 h plus tard : pas de nouvelle détection, même avec un fait de plus.
    daemon.memoria.storeFact({ instance, content: 'Pour le studio, préférence claire : commits français signés', category: 'preference' })
    expect((await patterns())[0]!.occurrences).toBe(3)
    await tick()
    expect(detect).toHaveBeenCalledTimes(1)
  })
})
