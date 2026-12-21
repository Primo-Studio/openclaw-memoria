/**
 * Historique du score + couche 9 (context-tree).
 * - historique : seul un retour réel (memoria_feedback) compte, compressé
 *   par une racine ; être rappelé (recall_count, last_accessed_at) ne fait
 *   plus monter un fait. L'ancien bonus « chaud » (couche 2) est retiré :
 *   chaque rappel l'écrivait pour tout fait rendu, il s'auto-renforçait.
 * - context-tree : déclarer un projet remonte sa hiérarchie (client + org).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria, scoreFact, type FactRow } from '../src/index.js'

function rowOf(over: Partial<FactRow>): FactRow {
  const now = new Date().toISOString()
  return {
    id: 'f', fact: 'x', category: 'general', fact_type: 'statement', confidence: 0.8, source: 'manual',
    assistant_instance_id: null, user_id: null, org_id: null, client_org_id: null, project_id: null,
    topic_id: null, scope_id: 's', sensitivity: 'normal', visibility: 'private', tags: '[]', entity_ids: '[]',
    lifecycle_state: 'active', superseded: 0, superseded_by: null, usefulness: 0, recall_count: 0,
    used_count: 0, relevance_weight: 1, created_at: now, updated_at: now, last_accessed_at: null, ...over,
  }
}

describe('historique : pas d’auto-renforcement par le rappel', () => {
  it('last_accessed_at à maintenant ou vide : même total (plus de bonus « chaud »)', () => {
    const now = Date.now()
    const cold = scoreFact(rowOf({ last_accessed_at: null }), 0.6, undefined, now)
    const hot = scoreFact(rowOf({ last_accessed_at: new Date(now).toISOString() }), 0.6, undefined, now)
    expect(hot.total).toBe(cold.total)
    expect(hot.hot).toBe(1)
  })

  it('recall_count à 0 ou à 1 000 : même total', () => {
    const now = Date.now()
    const never = scoreFact(rowOf({ recall_count: 0 }), 0.6, undefined, now)
    const often = scoreFact(rowOf({ recall_count: 1000 }), 0.6, undefined, now)
    expect(often.total).toBe(never.total)
    expect(often.usage).toBe(1)
  })

  it('un fait jugé utile départage à pertinence égale', () => {
    const now = Date.now()
    const useful = scoreFact(rowOf({ used_count: 5, relevance_weight: 1.5 }), 0.6, undefined, now)
    expect(useful.total).toBeGreaterThan(scoreFact(rowOf({}), 0.6, undefined, now).total)
  })

  it('l’historique reste entre √0,3 et √(1,3 × 1,6)', () => {
    const now = Date.now()
    const base = scoreFact(rowOf({}), 0.6, undefined, now)
    const max = scoreFact(
      rowOf({ used_count: 10_000, relevance_weight: 2, recall_count: 10_000, last_accessed_at: new Date(now).toISOString() }),
      0.6,
      undefined,
      now,
    )
    const min = scoreFact(rowOf({ relevance_weight: 0.01 }), 0.6, undefined, now)
    expect(base.history).toBe(1)
    expect(max.history).toBeCloseTo(Math.sqrt(1.3 * 1.6), 12)
    expect(min.history).toBeCloseTo(Math.sqrt(0.3), 12)
    expect(max.total / base.total).toBeCloseTo(Math.sqrt(1.3 * 1.6), 6)
    expect(min.total / base.total).toBeCloseTo(Math.sqrt(0.3), 6)
  })

  it('QW4 : la pertinence domine le boost de contexte', () => {
    const now = Date.now()
    // fait TRÈS pertinent mais hors-contexte
    const relevant = scoreFact(rowOf({ project_id: null }), 1.0, { project_id: 'P' }, now)
    // fait PEU pertinent mais dans le contexte projet
    const inContext = scoreFact(rowOf({ project_id: 'P' }), 0.25, { project_id: 'P' }, now)
    expect(relevant.total).toBeGreaterThan(inContext.total)
  })
})

/**
 * Cas du 21/12/2026, nombres relevés sur le cas réel, faits inventés. Avec
 * l'ancienne formule, A faisait 0,422 et B 0,325 : l'historique de A
 * (usage × « chaud » × poids, ×2,47) l'emportait sur une pertinence bien plus
 * basse.
 */
describe('non-régression du 21/12 : la pertinence passe devant l’historique', () => {
  const DAY = 86_400_000

  it('B (pertinence 0,618, froid) passe devant A (0,431, chaud, bien noté)', () => {
    const now = Date.parse('2026-06-15T12:00:00Z')
    const a = scoreFact(
      rowOf({
        confidence: 0.8,
        created_at: new Date(now - 4 * DAY).toISOString(),
        used_count: 3,
        recall_count: 17,
        last_accessed_at: new Date(now).toISOString(),
        relevance_weight: 1.525,
      }),
      0.431,
      undefined,
      now,
    )
    // Récence 0,771 : créé il y a 90 × log2(1 / 0,771) ≈ 33,8 jours.
    const ageB = (90 * Math.log2(1 / 0.771)) * DAY
    const b = scoreFact(rowOf({ confidence: 1, created_at: new Date(now - ageB).toISOString() }), 0.618, undefined, now)
    expect(b.recency).toBeCloseTo(0.771, 3)
    expect(b.total).toBeGreaterThan(a.total)
  })

  it('pertinence 0,618 bat 0,431 quel que soit l’historique (au plafond)', () => {
    const now = Date.now()
    const vrai = scoreFact(rowOf({}), 0.618, undefined, now)
    const intrus = scoreFact(
      rowOf({ used_count: 10_000, relevance_weight: 1.6, recall_count: 500, last_accessed_at: new Date(now).toISOString() }),
      0.431,
      undefined,
      now,
    )
    expect(vrai.total).toBeGreaterThan(intrus.total)
  })
})

describe('rappel réel : rappeler ne promeut pas, un retour « useful » oui', () => {
  let root: string
  let m: Memoria
  let instance: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'memoria-historique-'))
    m = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null }, secretsVault: 'aes-vault' })
    instance = m.pairAssistant({ type: 'claude-code' }).assistant_instance_id
  })
  afterEach(() => {
    m.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('30 rappels de A ne le font pas passer devant B ; deux retours « useful » sur A, oui', () => {
    const a = m.storeFact({ instance, content: 'Le portail Lumen tourne chez Brumehost, contrat Orvane' }).id
    const b = m.storeFact({ instance, content: 'Le portail Lumen tourne chez Brumehost' }).id
    const order = () => m.recall({ instance, query: 'portail Lumen Brumehost', preview: true }).items.map(i => i.id)
    expect(order()[0]).toBe(b)
    // Rappels qui ne rendent que A : recall_count et last_accessed_at montent pour lui seul.
    for (let i = 0; i < 30; i++) m.recall({ instance, query: 'contrat Orvane', limit: 1 })
    m.flushRecallTouches()
    expect(order()[0]).toBe(b)
    m.reinforceFacts(instance, [a], true)
    m.reinforceFacts(instance, [a], true)
    expect(order()[0]).toBe(a)
  })
})

describe('context-tree (couche 9)', () => {
  let root: string
  let m: Memoria

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'memoria-ctxtree-'))
    m = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null } })
  })
  afterEach(() => {
    m.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('déclarer un projet rend visibles les faits de son client (hiérarchie)', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    const own = m.registry.ownCompany()!
    const clientOrg = m.registry.createOrganization('Client Z', 'client')
    const project = m.registry.createProject('Projet Z', own.id, clientOrg.id)
    const clientScope = m.registry.ensureScope('client', 'client:z', { client_org_id: clientOrg.id })
    m.registry.setPolicy({ assistant_id: a.assistant_id, scope_id: clientScope.id, can_read: true, can_write: true, can_share: false, secret_access: 'none' })
    m.storeFact({ instance: a.assistant_instance_id, scope: clientScope.id, client_org_id: clientOrg.id, content: 'Le tarif du client Z est de 1200 euros par jour' })

    // contexte = juste le projet → son client est résolu via l'arbre → visible
    const inProject = m.recall({ instance: a.assistant_instance_id, query: 'tarif client euros', active_context: { project_id: project.id } })
    expect(inProject.items.some(i => i.content.includes('1200'))).toBe(true)

    // sans contexte → masqué (anti-fuite)
    const noCtx = m.recall({ instance: a.assistant_instance_id, query: 'tarif client euros' })
    expect(noCtx.items).toHaveLength(0)
  })
})
