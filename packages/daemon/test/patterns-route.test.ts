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

interface Card {
  id: string
  occurrences: number
  canonical_fact: string
  member_fact_ids: string[]
}

async function patterns(): Promise<Card[]> {
  const res = await fetch(`http://127.0.0.1:${daemon.state.port}/v1/admin/patterns?instance=${encodeURIComponent(instance)}`, {
    headers: { authorization: `Bearer ${daemon.state.admin_token}` },
  })
  expect(res.status).toBe(200)
  return ((await res.json()) as { patterns: Card[] }).patterns
}

/** Décision envoyée comme l'écran : la carte affichée part avec elle. */
async function decide(card: Card, decision: 'accept' | 'dismiss'): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${daemon.state.port}/v1/admin/pattern_decision`, {
    method: 'POST',
    headers: { authorization: `Bearer ${daemon.state.admin_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ instance, id: card.id, decision, member_fact_ids: card.member_fact_ids, canonical_fact: card.canonical_fact }),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const supersededCount = (): number =>
  (daemon.memoria['openContent'](daemon.memoria.paths.assistantDb(instance)).db.prepare('SELECT COUNT(*) AS c FROM facts WHERE superseded = 1').get() as { c: number }).c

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

  it('une récurrence changée par la détection après l’affichage n’est pas tranchée (409), la carte à jour l’est', async () => {
    for (const content of ['Le studio préfère les commits signés en français', 'Le studio préfère des commits français bien signés', 'Préférence du studio : commits signés français toujours']) {
      daemon.memoria.storeFact({ instance, content, category: 'preference' })
    }
    daemon.memoria.detectPatterns(instance)
    for (const content of ['Le studio veut ses commits signés et en français de préférence', 'Pour le studio, préférence claire : commits français signés']) {
      daemon.memoria.storeFact({ instance, content, category: 'preference' })
    }
    // La carte affichée : 3 faits, la liste part avant la détection.
    const [shown] = await patterns()
    expect(shown!.occurrences).toBe(3)
    // Tour de boucle : la détection différée passe et porte la récurrence à 5.
    await tick()
    // « Consolider » sur la carte affichée : refusé, aucun fait touché. Avant :
    // 4 faits supersédés, dont le fait canonique affiché, au profit d'un fait
    // que la carte ne montrait pas.
    const stale = await decide(shown!, 'accept')
    expect(stale.status).toBe(409)
    expect(String(stale.body['error'] ?? '')).toContain('a changé')
    expect(supersededCount()).toBe(0)
    // Écarter la carte périmée est refusé aussi.
    expect((await decide(shown!, 'dismiss')).status).toBe(409)
    // La carte rechargée est celle qui sera consolidée.
    const [fresh] = await patterns()
    expect(fresh!.occurrences).toBe(5)
    const ok = await decide(fresh!, 'accept')
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ ok: true, superseded: 4 })
    expect(supersededCount()).toBe(4)
  })
})
