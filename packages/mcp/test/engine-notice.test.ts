/**
 * Panne de moteur annoncée à l'agent par le serveur MCP : quand le daemon
 * renvoie `degraded`, memoria_recall, memoria_brief, memoria_capture_turn et
 * memoria_capture_status portent une consigne courte en français (prévenir
 * l'utilisateur en une ligne). Sans panne, rien ne change.
 */
import { describe, expect, it } from 'vitest'
import type { EngineDegraded, RecallItem, RecallResult } from '@memoria/core'
import { ActiveContextTracker } from '../src/context.js'
import { SERVER_INSTRUCTIONS, buildServer, withEngineNotice, type DaemonGateway, type ToolHandlers } from '../src/serve.js'

const TEXT_ONLY: EngineDegraded = { mode: 'text-only', cause: 'credit_exhausted', reason: 'crédit du fournisseur épuisé', since: '2026-11-24T13:12:00.000Z' }
const JOURNAL_ONLY: EngineDegraded = { ...TEXT_ONLY, mode: 'journal-only' }

const item: RecallItem = {
  kind: 'fact',
  id: 'f1',
  content: 'Le portail se déploie le jeudi',
  category: 'process',
  scope_id: 'scope-1',
  source_db: 'assistants/agent-fictif/content.sqlite',
  score: 1,
  created_at: '2026-03-01T10:00:00.000Z',
}

function setup(recall: RecallResult, capture: Record<string, unknown> = {}): ToolHandlers {
  const gateway = {
    recall: async () => recall,
    captureTurn: async () => capture,
    captureStatus: async () => capture,
  } as unknown as DaemonGateway
  return buildServer({ instanceId: 'i', tracker: new ActiveContextTracker(), connect: async () => gateway }).handlers
}

const textOf = (res: { content: unknown[] }): string => (res.content[0] as { type: 'text'; text: string }).text
const base: RecallResult = { items: [item], totalFound: 1, tokens: 10, scopes_searched: ['private:agent-fictif'] }

describe('memoria_recall et memoria_brief : recherche par le sens en panne', () => {
  it('JSON compact : `degraded` et `notice` en français', async () => {
    const out = JSON.parse(textOf(await setup({ ...base, degraded: TEXT_ONLY }).recall({ query: 'portail' }))) as Record<string, unknown>
    expect(out['degraded']).toEqual(TEXT_ONLY)
    expect(out['notice']).toMatch(/^Recherche par le sens en panne depuis le \d\d\/\d\d à \d+ h \d\d \(crédit du fournisseur épuisé\) : .*Préviens l'utilisateur en une ligne\.$/)
  })

  it('format blocs et brief : la consigne passe en première ligne', async () => {
    const handlers = setup({ ...base, degraded: TEXT_ONLY })
    for (const text of [textOf(await handlers.recall({ query: 'portail', format: 'blocks' })), textOf(await handlers.brief({ subject: 'portail' }))]) {
      const [first, second] = text.split('\n')
      expect(first).toMatch(/^! Recherche par le sens en panne depuis le /)
      expect(second).toMatch(/^Memory: /)
    }
  })

  it('brief sans souvenir : le JSON de repli porte la même consigne', async () => {
    const out = JSON.parse(textOf(await setup({ ...base, items: [], totalFound: 0, degraded: TEXT_ONLY }).brief({ subject: 'rien' }))) as Record<string, unknown>
    expect(out['notice']).toMatch(/^Recherche par le sens en panne/)
  })

  it('sans panne : ni `degraded` ni `notice`, rendu inchangé', async () => {
    const handlers = setup(base)
    const out = JSON.parse(textOf(await handlers.recall({ query: 'portail' }))) as Record<string, unknown>
    expect(out['degraded']).toBeUndefined()
    expect(out['notice']).toBeUndefined()
    expect(textOf(await handlers.brief({ subject: 'portail' }))).toMatch(/^Memory: /)
  })
})

describe('memoria_capture_turn et memoria_capture_status : extraction en panne', () => {
  it('consigne ajoutée quand le daemon signale la panne, rien sinon', async () => {
    const sick = setup(base, { appended: 2, wal_ids: [1, 2], facts_created: 0, degraded: JOURNAL_ONLY })
    for (const res of [await sick.captureTurn({ messages: [{ role: 'user', content: 'x' }] }), await sick.captureStatus({ wal_ids: [1, 2] })]) {
      const out = JSON.parse(textOf(res)) as Record<string, unknown>
      expect(out['degraded']).toEqual(JOURNAL_ONLY)
      expect(out['notice']).toMatch(/^Extraction des souvenirs en panne depuis le .*\(crédit du fournisseur épuisé\) : .*Préviens l'utilisateur en une ligne\.$/)
    }
    const healthy = setup(base, { appended: 2, wal_ids: [1, 2], facts_created: 1 })
    const out = JSON.parse(textOf(await healthy.captureTurn({ messages: [{ role: 'user', content: 'x' }] }))) as Record<string, unknown>
    expect(out['notice']).toBeUndefined()
  })

  it('withEngineNotice ignore ce qui n’a pas la forme attendue', () => {
    expect(withEngineNotice(null)).toBeNull()
    expect(withEngineNotice({ degraded: 'oui' })).toEqual({ degraded: 'oui' })
    expect(withEngineNotice({ a: 1 })).toEqual({ a: 1 })
  })

  it('les instructions du serveur disent quoi faire d’un `notice`', () => {
    expect(SERVER_INSTRUCTIONS).toMatch(/`degraded` and a `notice`.*tell the user in one line/)
  })
})
