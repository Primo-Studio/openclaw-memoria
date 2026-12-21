/**
 * Suivi des dossiers : tri `tri-v4` (date par souvenir, champs de suivi),
 * passe de rattrapage (`suivi-pass.ts`) et promotion du suivi (expiration
 * datée, préfixe, remplacement d'un état par un plus récent, aucun thème,
 * aucun partage). Données fictives uniquement (dépôt public).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import {
  dayLabel,
  FallbackLlmProvider,
  localDay,
  Memoria,
  parseSuiviBatch,
  parseTriageBatch,
  renderTriageBatch,
  runSuiviPass,
  SubscriptionReserveError,
  TriageBudget,
  TriageRefusedError,
  type CompleteOptions,
  type CompletionResult,
  type LlmProvider,
  type TriageRunStatus,
} from '../src/index.js'
import { RecordingLlm, seedPending, setupTriage, triageRow, type TriageEnv } from './triage-fixtures.js'

const DAY = 86_400_000
let env: TriageEnv | null = null
afterEach(() => {
  env?.close()
  env = null
})

const ago = (days: number): string => new Date(Date.now() - days * DAY).toISOString()

/**
 * Éphémère EN ATTENTE trié avant le suivi (aucune `suivi_version`), ou déjà
 * marqué (`suivi`), avec une date de conversation `days` jours en arrière.
 */
function seedEphemere(
  e: TriageEnv,
  text: string,
  opts: { days?: number; instance?: string; suivi?: string | null; dossier?: string | null; echeance?: string | null; version?: string | null } = {},
): string {
  const instance = opts.instance ?? e.instance
  const id = seedPending(e, text, undefined, instance)
  e.dbFor(instance)
    .prepare(
      `INSERT INTO fact_triage (fact_id, genre, rubriques, triaged_at, conversation_at, conversation_at_source, prompt_version,
                                suivi, dossier, echeance, suivi_version)
       VALUES (?, 'ephemere', '[]', ?, ?, 'fichier', 'tri-v3', ?, ?, ?, ?)`,
    )
    .run(id, ago(0), ago(opts.days ?? 3), opts.suivi ?? null, opts.dossier ?? null, opts.echeance ?? null, opts.version ?? (opts.suivi ? 'suivi-v1' : null))
  return id
}

/** Faux moteur du suivi : enregistre chaque appel, répond selon le texte (« doit » : dossier, « payée » : clos). */
class SuiviLlm implements LlmProvider {
  readonly prompts: string[] = []
  readonly systems: string[] = []
  calls = 0
  constructor(
    readonly name = 'ollama',
    readonly model = 'suivi-fictif',
    public reply: ((entries: Array<{ n: number; date?: string; texte: string }>, call: number) => string) | null = null,
    public fail: ((call: number) => Error | null) | null = null,
  ) {}
  isAvailable(): Promise<boolean> {
    return Promise.resolve(true)
  }
  async complete(opts: CompleteOptions): Promise<string> {
    return (await this.completeDetailed(opts)).text
  }
  async completeDetailed(opts: CompleteOptions): Promise<CompletionResult> {
    this.calls++
    this.prompts.push(opts.prompt)
    this.systems.push(opts.system ?? '')
    const failure = this.fail?.(this.calls)
    if (failure) throw failure
    const entries = opts.prompt
      .split('\n')
      .slice(1)
      .filter(Boolean)
      .map(l => JSON.parse(l) as { n: number; date?: string; texte: string })
    if (this.reply) return { text: this.reply(entries, this.calls) }
    const items = entries.flatMap(e => {
      const label = /dossier ([A-Z][a-z]+)/.exec(e.texte)?.[1]
      if (/payée/.test(e.texte)) return [{ n: e.n, suivi: 'clos', dossier: `Dossier ${label ?? 'fictif'}` }]
      if (/doit|rangé/.test(e.texte)) return [{ n: e.n, suivi: 'dossier', dossier: `Dossier ${label ?? 'fictif'}`, echeance: 'bientôt' }]
      return []
    })
    return { text: JSON.stringify({ items }) }
  }
}

function suiviEnv(opts: { llm?: LlmProvider; config?: string } = {}): TriageEnv {
  return setupTriage({ llm: (opts.llm ?? new SuiviLlm()) as unknown as RecordingLlm, config: opts.config ?? 'suivi_jours = 60\n' })
}

const llmOf = (e: TriageEnv): SuiviLlm => e.llm as unknown as SuiviLlm
const run = (e: TriageEnv, suivi: { depuisJours?: number; maxCalls?: number; ids?: string[] } = {}, dryRun = false): Promise<TriageRunStatus> =>
  e.m.triage.run({ dryRun, suivi: { depuisJours: suivi.depuisJours ?? 45, maxCalls: suivi.maxCalls ?? 30, ...(suivi.ids ? { ids: suivi.ids } : {}) } })
const factRow = (db: Database, id: string): Record<string, unknown> =>
  db.prepare('SELECT lifecycle_state, superseded, expires_at, fact, norm_hash, scope_id FROM facts WHERE id = ?').get(id) as Record<string, unknown>

// ---------------------------------------------------------------- tri-v4

describe('tri-v4 : date par souvenir et champs de suivi', () => {
  it('le lot porte la date de chaque souvenir ; sans date connue, aucun champ', () => {
    const prompt = renderTriageBatch([
      { origine: 'session', cat: 'fact', date: '2026-11-14 sam.', texte: 'A' },
      { origine: 'session', cat: 'fact', date: null, texte: 'B' },
    ])
    const [a, b] = prompt.split('\n').slice(1).map(l => JSON.parse(l) as Record<string, unknown>)
    expect(a).toMatchObject({ n: 1, date: '2026-11-14 sam.', texte: 'A' })
    expect(b).not.toHaveProperty('date')
    expect(dayLabel('2026-11-14T12:00:00.000Z')).toBe('2026-11-14 sam.')
  })

  it('champs de suivi gardés pour un éphémère seulement ; libellé nettoyé, échéance au calendrier', () => {
    const raw = JSON.stringify({
      items: [
        { n: 1, genre: 'ephemere', suivi: 'dossier', dossier: ' Bail [du] local\n· signé ', echeance: '2026-03-12' },
        { n: 2, genre: 'fait', suivi: 'dossier', dossier: 'Bail du local', echeance: '2026-03-12' },
        { n: 3, genre: 'ephemere', suivi: 'clos', dossier: 'Facture X', echeance: '2026-02-30' },
        { n: 4, genre: 'ephemere', suivi: 'peut-être', dossier: 'Rien' },
      ],
    })
    const items = parseTriageBatch(raw, 4).items
    expect(items.get(1)).toMatchObject({ suivi: 'dossier', dossier: 'Bail du local signé', echeance: '2026-03-12' })
    expect(items.get(2)).toMatchObject({ genre: 'fait', suivi: null, dossier: null, echeance: null })
    expect(items.get(3)).toMatchObject({ suivi: 'clos', dossier: 'Facture X', echeance: null })
    expect(items.get(4)).toMatchObject({ suivi: null, dossier: null })
  })

  it('le tri envoie la date et pose le suivi d’un éphémère (version tri-v4) ; jamais celui d’un genre durable', async () => {
    class TriV4 extends RecordingLlm {
      override async completeDetailed(opts: CompleteOptions): Promise<CompletionResult> {
        const r = await super.completeDetailed(opts)
        const j = JSON.parse(r.text) as { items: Array<Record<string, unknown>> }
        for (const it of j.items) Object.assign(it, { suivi: 'dossier', dossier: 'Dossier Orme', echeance: '2026-03-12' })
        return { text: JSON.stringify(j) }
      }
    }
    env = setupTriage({ llm: new TriV4() })
    const eph = seedPending(env, 'Le build du dossier Orme doit être relu avant jeudi')
    const durable = seedPending(env, 'Le dossier 3 est rangé chez Nimbus')
    await env.m.triage.run()
    const at = triageRow(env.db(), eph)!.conversation_at as string
    expect(at).toBeTruthy()
    expect(env.llm.prompts.join('\n')).toContain(`"date":"${dayLabel(at)}"`)
    expect(triageRow(env.db(), eph)).toMatchObject({ genre: 'ephemere', suivi: 'dossier', dossier: 'Dossier Orme', echeance: '2026-03-12', suivi_version: 'tri-v4' })
    expect(triageRow(env.db(), durable)).toMatchObject({ genre: 'fait', suivi: null, dossier: null, suivi_version: null })
  })

  it('la sortie du suivi : seuls les retenus, hors grille ignoré, sortie sans JSON → erreur', () => {
    const items = parseSuiviBatch('{"items":[{"n":2,"suivi":"dossier","dossier":"A","echeance":"2026-01-05"},{"n":3,"suivi":"non"},{"n":9,"suivi":"clos"}]}', 3)
    expect([...items.keys()]).toEqual([2])
    expect(() => parseSuiviBatch('rien à dire', 3)).toThrow()
  })
})

// ---------------------------------------------------------------- passe de rattrapage

describe('passe de rattrapage du suivi', () => {
  it('base privée seulement : ni agent OpenClaw, ni espace partagé `user` ; lit, marque, et un 2e passage ne fait aucun appel', async () => {
    env = suiviEnv()
    const keep = seedEphemere(env, 'Le cabinet du dossier Orme doit déposer la déclaration avant jeudi')
    const noise = seedEphemere(env, 'Les 42 tests passent et le commit est poussé')
    const claw = env.m.pairAssistant({ type: 'openclaw' }).assistant_instance_id
    const clawFact = seedEphemere(env, 'Le dossier Saule doit être signé avant lundi', { instance: claw })
    const shared = seedEphemere(env, 'Le dossier Tilleul doit partir chez le notaire demain')
    env.m.shareFacts([shared], 'user')
    const userDb = env.m.sharedContentStore(env.m.registry.getScopeByName('user')!.id)!.db

    const s = await run(env)
    expect(s.state).toBe('done')
    expect(s.suivi).toMatchObject({ dbs_read: 1, candidates: 2, sent: 2, dossiers: 1, non: 1, llm_calls: 1 })
    expect(s.suivi!.dbs_skipped).toBeGreaterThanOrEqual(2)
    const sent = llmOf(env).prompts.join('\n')
    expect(sent).toContain('Orme')
    expect(sent).not.toContain('Saule')
    expect(sent).not.toContain('Tilleul')
    expect(triageRow(env.db(), keep)).toMatchObject({ suivi: 'dossier', dossier: 'Dossier Orme', echeance: null, suivi_version: 'suivi-v1' })
    expect(triageRow(env.db(), noise)).toMatchObject({ suivi: 'non', suivi_version: 'suivi-v1' })
    expect(triageRow(env.dbFor(claw), clawFact)).toMatchObject({ suivi: null, suivi_version: null })
    expect(triageRow(userDb, shared)).toMatchObject({ suivi: null, suivi_version: null })

    const again = await run(env)
    expect(again.suivi).toMatchObject({ candidates: 0, llm_calls: 0 })
    expect(llmOf(env).calls).toBe(1)
  })

  it('sensible hors sensitive_allow jamais envoyé ; l’administratif autorisé part depuis la base privée', async () => {
    env = suiviEnv({ config: 'suivi_jours = 60\nsensitive_allow = ["admin"]\n' })
    const admin = seedEphemere(env, 'La déclaration URSSAF du dossier Orme doit partir avant jeudi')
    const pay = seedEphemere(env, 'Le salaire de Paul Exemple doit être versé avant vendredi')
    const s = await run(env)
    const sent = llmOf(env).prompts.join('\n')
    expect(sent).toContain('URSSAF')
    expect(sent).not.toContain('salaire')
    expect(s.suivi).toMatchObject({ sensibles: 1, dossiers: 1 })
    expect(triageRow(env.db(), pay)).toMatchObject({ suivi: null, suivi_version: 'suivi-v1' })
    expect(triageRow(env.db(), admin)).toMatchObject({ suivi: 'dossier' })
  })

  it('réserve d’abonnement : arrêt `reserve`, rien de marqué, aucune bascule sur le moteur de secours', async () => {
    const reserve = new SuiviLlm('ollama', 'principal', null, () =>
      new SubscriptionReserveError({ provider: 'ollama', model: 'principal', reason: 'window', detail: 'fenêtre de 5 h entamée' }),
    )
    const backup = new SuiviLlm('ollama', 'secours')
    env = suiviEnv({ llm: new FallbackLlmProvider([reserve, backup], { log: () => {} }) })
    const id = seedEphemere(env, 'Le dossier Orme doit être relancé demain')
    const s = await run(env)
    expect(s.state).toBe('budget')
    expect(s.suivi).toMatchObject({ stopped: 'reserve', llm_calls: 0 })
    expect(s.suivi!.note).toContain('réserve')
    expect(reserve.calls).toBe(1)
    expect(backup.calls).toBe(0)
    expect(triageRow(env.db(), id)).toMatchObject({ suivi: null, suivi_version: null })
  })

  it('plafond d’appels respecté (lots de 100), du plus récent au plus ancien ; le reste au passage suivant', async () => {
    env = suiviEnv()
    const ids: string[] = []
    for (let i = 0; i < 120; i++) ids.push(seedEphemere(env, `Note de chantier numéro ${i} sans suite`, { days: 1 + (i % 40) }))
    const s = await run(env, { maxCalls: 1 })
    expect(s.state).toBe('done')
    expect(s.suivi).toMatchObject({ candidates: 120, sent: 100, llm_calls: 1, stopped: 'max_calls' })
    expect(llmOf(env).calls).toBe(1)
    const unread = env.db().prepare("SELECT t.conversation_at AS at FROM fact_triage t WHERE t.genre = 'ephemere' AND t.suivi_version IS NULL").all() as Array<{ at: string }>
    expect(unread).toHaveLength(20)
    const read = env.db().prepare("SELECT MIN(conversation_at) AS m FROM fact_triage WHERE suivi_version = 'suivi-v1'").get() as { m: string }
    // Les plus anciens attendent : aucun non lu n'est plus récent que le plus ancien lu.
    expect(unread.every(u => u.at <= read.m)).toBe(true)
    const next = await run(env, { maxCalls: 5 })
    expect(next.suivi).toMatchObject({ candidates: 20, llm_calls: 1 })
  })

  it('sortie illisible : un renvoi puis `echec` ; repris une fois au passage suivant, puis laissé', async () => {
    env = suiviEnv({ llm: new SuiviLlm('ollama', 'suivi-fictif', () => 'pas de JSON ici') })
    const id = seedEphemere(env, 'Le dossier Orme doit être relancé demain')
    const first = await run(env)
    expect(first.suivi).toMatchObject({ llm_calls: 2, echecs: 1 })
    expect(triageRow(env.db(), id)).toMatchObject({ suivi: 'echec', suivi_tentatives: 1, suivi_version: 'suivi-v1' })
    await run(env)
    expect(triageRow(env.db(), id)).toMatchObject({ suivi: 'echec', suivi_tentatives: 2 })
    const third = await run(env)
    expect(third.suivi).toMatchObject({ candidates: 0, llm_calls: 0 })
    expect(llmOf(env).calls).toBe(4)
  })

  it('réglage éteint : aucun appel, rien d’écrit ; dry-run : compte sans appel ni écriture', async () => {
    env = suiviEnv({ config: '' })
    const id = seedEphemere(env, 'Le dossier Orme doit être relancé demain')
    const off = await run(env)
    expect(off).toMatchObject({ state: 'done', suivi_disabled: true })
    expect(llmOf(env).calls).toBe(0)
    env.close()
    env = suiviEnv()
    const id2 = seedEphemere(env, 'Le dossier Orme doit être relancé demain')
    const dry = await run(env, {}, true)
    expect(dry.suivi).toMatchObject({ candidates: 1, calls_estimate: 1, llm_calls: 0 })
    expect(llmOf(env).calls).toBe(0)
    expect(triageRow(env.db(), id2)).toMatchObject({ suivi_version: null })
    expect(id).toBeTruthy()
  })

  it('repérage par fenêtres de rowid : la main est rendue entre deux fenêtres', async () => {
    env = suiviEnv()
    for (let i = 0; i < 9; i++) seedEphemere(env, `Note ${i} du dossier Orme`)
    const path = env.m.registry.dbForInstance(env.instance)!.path
    const store = (env.m as unknown as { openContent(p: string): { db: Database } }).openContent(path)
    let yields = 0
    const status = { dbs_done: 0, facts_done: 0, error: null } as unknown as TriageRunStatus
    const report = { dbs_read: 0, dbs_skipped: 0, candidates: 0, sensibles: 0, sent: 0, dossiers: 0, clos: 0, non: 0, echecs: 0, llm_calls: 0, calls_estimate: 0, stopped: null, note: null }
    await runSuiviPass({
      dbs: [{ path, store: store as never, privateAgent: true }],
      llm: null,
      budget: new TriageBudget({ budgetUsd: 1, llmPrice: null, embeddingsPrice: null }),
      system: 's',
      since: ago(45),
      maxCalls: 1,
      ids: null,
      dryRun: true,
      redact: text => ({ text, secrets: 0 }),
      shouldStop: () => null,
      onProgress: () => {},
      status,
      report,
      now: () => new Date().toISOString(),
      retryDelayMs: 0,
      window: 2,
      yieldFn: async () => {
        yields++
      },
    })
    const top = (store.db.prepare('SELECT MAX(rowid) AS m FROM facts').get() as { m: number }).m
    expect(report.candidates).toBe(9)
    expect(yields).toBeGreaterThanOrEqual(Math.ceil(top / 2))
  })

  it('ids donnés : seulement ces souvenirs (mesure sur un échantillon)', async () => {
    env = suiviEnv()
    const a = seedEphemere(env, 'Le dossier Orme doit être relancé demain')
    seedEphemere(env, 'Le dossier Saule doit être signé avant lundi')
    const s = await run(env, { ids: [a] })
    expect(s.suivi).toMatchObject({ candidates: 1, dossiers: 1 })
    expect(llmOf(env).prompts.join('\n')).not.toContain('Saule')
  })
})

// ---------------------------------------------------------------- promotion du suivi

describe('promotion du suivi', () => {
  const promote = (max?: number) => env!.m.triage.promote({ suivi: true, ...(max ? { max } : {}), return_ids: true })

  it('réglage éteint : rien n’est validé ; ids, filtre, partage ou sensibles avec le suivi : refusés', () => {
    env = suiviEnv({ config: '' })
    const id = seedEphemere(env, 'Le dossier Orme doit être relancé demain', { suivi: 'dossier', dossier: 'Dossier Orme' })
    expect(promote()).toMatchObject({ promoted: 0, suivi_disabled: true })
    expect(factRow(env.db(), id).lifecycle_state).toBe('dormant')
    for (const bad of [{ fact_ids: [id] }, { filter: {} }, { share: true as const }, { allow_sensitive: true }]) {
      expect(() => env!.m.triage.promote({ suivi: true, ...bad })).toThrow(TriageRefusedError)
    }
  })

  it('expiration exacte (60 j, échéance + 14 j, clos + 7 j), préfixe daté, aucun appel de graphe prévu, jamais partagé', () => {
    env = suiviEnv()
    const at = ago(10)
    const plain = seedEphemere(env, 'Le dossier Orme doit être relancé', { days: 10, suivi: 'dossier', dossier: 'Dossier Orme' })
    const echeance = localDay(new Date(Date.parse(at) + 5 * DAY).toISOString())!
    const dated = seedEphemere(env, 'La déclaration du dossier Saule doit partir', { days: 10, suivi: 'dossier', dossier: 'Dossier Saule', echeance })
    const before = seedEphemere(env, 'Le dossier Tilleul attend sa réponse', { days: 10, suivi: 'dossier', dossier: 'Dossier Tilleul', echeance: '2020-01-01' })
    const closed = seedEphemere(env, 'La facture du dossier Frêne est payée', { days: 2, suivi: 'clos', dossier: 'Dossier Frêne' })
    const r = promote()
    expect(r).toMatchObject({ promoted: 4, cognition_calls_estimate: 0, shared: 0, suivi_expired: 0 })
    const exp = (id: string) => factRow(env!.db(), id).expires_at
    const atOf = (id: string) => (triageRow(env!.db(), id)!.conversation_at as string)
    expect(exp(plain)).toBe(new Date(Date.parse(atOf(plain)) + 60 * DAY).toISOString())
    expect(exp(dated)).toBe(new Date(Date.parse(`${echeance}T00:00:00.000Z`) + 14 * DAY).toISOString())
    // Échéance antérieure à la conversation : erreur du modèle, ignorée.
    expect(exp(before)).toBe(new Date(Date.parse(atOf(before)) + 60 * DAY).toISOString())
    expect(exp(closed)).toBe(new Date(Date.parse(atOf(closed)) + 7 * DAY).toISOString())
    const text = (id: string) => String(factRow(env!.db(), id).fact)
    expect(text(plain)).toBe(`[suivi ${localDay(atOf(plain))} · Dossier Orme] Le dossier Orme doit être relancé`)
    expect(text(dated)).toBe(`[suivi ${localDay(atOf(dated))} · Dossier Saule · échéance ${echeance}] La déclaration du dossier Saule doit partir`)
    // Échéance ignorée : absente du préfixe aussi.
    expect(text(before)).toBe(`[suivi ${localDay(atOf(before))} · Dossier Tilleul] Le dossier Tilleul attend sa réponse`)
    expect(factRow(env.db(), plain)).toMatchObject({ lifecycle_state: 'active', superseded: 0 })
    expect(factRow(env.db(), plain).norm_hash).toBeTruthy()
    // Toujours dans la base privée de l'agent.
    expect(env.db().prepare('SELECT COUNT(*) AS n FROM facts WHERE id IN (?, ?, ?, ?)').get(plain, dated, before, closed)).toEqual({ n: 4 })
    // Marqueur de cognition posé APRÈS la migration : ni passage ordinaire, ni rattrapage du graphe.
    const mark = env.db().prepare('SELECT via, processed_at FROM fact_cognition WHERE fact_id = ?').get(plain) as { via: string; processed_at: string }
    const migrated = (env.db().prepare("SELECT applied_at FROM schema_migrations WHERE name = 'cognition-processed'").get() as { applied_at: string }).applied_at
    expect(mark.via).toBe('backfill')
    expect(mark.processed_at > migrated).toBe(true)
    // Promotion refaite : rien de plus, pas de second préfixe.
    expect(promote().promoted).toBe(0)
    expect(text(plain).match(/\[suivi /g)).toHaveLength(1)
  })

  it('trop ancien : hors fenêtre, ou expiration déjà passée (laissé en attente, compté) ; ne bloque pas les suivants', () => {
    env = suiviEnv()
    const outside = seedEphemere(env, 'Le dossier Orme doit être relancé', { days: 70, suivi: 'dossier', dossier: 'Dossier Orme' })
    const closedOld: string[] = []
    for (let i = 0; i < 3; i++) closedOld.push(seedEphemere(env, `La facture ${i} du dossier Frêne est payée`, { days: 20, suivi: 'clos', dossier: 'Dossier Frêne' }))
    const pastDue = seedEphemere(env, 'Le dossier Saule doit partir', {
      days: 30,
      suivi: 'dossier',
      dossier: 'Dossier Saule',
      echeance: localDay(new Date(Date.now() - 28 * DAY).toISOString()),
    })
    const fresh = seedEphemere(env, 'Le dossier Tilleul doit partir', { days: 5, suivi: 'dossier', dossier: 'Dossier Tilleul' })
    const r = promote(2)
    expect(r).toMatchObject({ promoted: 1, suivi_expired: 4 })
    expect(r.promoted_ids).toEqual([fresh])
    for (const id of [outside, pastDue, ...closedOld]) expect(factRow(env.db(), id).lifecycle_state).toBe('dormant')
  })

  it('plafond séparé : `max` borne les validations du suivi', () => {
    env = suiviEnv()
    for (let i = 0; i < 3; i++) seedEphemere(env, `Le dossier N${i} doit partir`, { days: 3 + i, suivi: 'dossier', dossier: `Dossier N${i}` })
    expect(promote(1).promoted).toBe(1)
    expect(promote().promoted).toBe(2)
  })

  it('remplacement : un état plus récent ramène l’ancien à + 14 j (clos : + 3 j), dans les deux sens ; autre dossier intact ; rien de supersédé', () => {
    env = suiviEnv()
    const oldest = seedEphemere(env, 'Le bail du local Orme attend la signature', { days: 20 })
    const newer = seedEphemere(env, 'Le bail du local Orme est chez le notaire', { days: 10, suivi: 'dossier', dossier: 'Bail du local Orme' })
    const other = seedEphemere(env, 'Le devis Saule doit partir', { days: 15, suivi: 'dossier', dossier: 'Devis Saule' })
    expect(promote().promoted).toBe(2)
    const atOf = (id: string) => Date.parse(triageRow(env!.db(), id)!.conversation_at as string)
    const exp = (id: string) => factRow(env!.db(), id).expires_at
    // Symétrique : l'ancien, validé APRÈS le plus récent, est plafonné à sa validation.
    env.db().prepare("UPDATE fact_triage SET suivi = 'dossier', dossier = 'bail du local ORME', suivi_version = 'suivi-v1' WHERE fact_id = ?").run(oldest)
    expect(promote()).toMatchObject({ promoted: 1 })
    expect(exp(oldest)).toBe(new Date(atOf(newer) + 14 * DAY).toISOString())
    expect(exp(newer)).toBe(new Date(atOf(newer) + 60 * DAY).toISOString())
    // Un `clos` plus récent ramène les états ouverts à + 3 j.
    const closed = seedEphemere(env, 'Le bail du local Orme est signé et classé', { days: 1, suivi: 'clos', dossier: 'Bail du local Orme' })
    const r = promote()
    expect(r).toMatchObject({ promoted: 1, suivi_replaced: 2 })
    expect(exp(newer)).toBe(new Date(atOf(closed) + 3 * DAY).toISOString())
    expect(exp(oldest)).toBe(new Date(atOf(closed) + 3 * DAY).toISOString())
    expect(exp(closed)).toBe(new Date(atOf(closed) + 7 * DAY).toISOString())
    expect(exp(other)).toBe(new Date(atOf(other) + 60 * DAY).toISOString())
    for (const id of [oldest, newer, other, closed]) expect(factRow(env.db(), id)).toMatchObject({ lifecycle_state: 'active', superseded: 0 })
  })

  it('un fait actif déclaré par un agent, marqué `suivi` par le tri, n’est jamais raccourci par le remplacement', () => {
    env = suiviEnv()
    const declared = env.m.storeFact({ instance: env.instance, content: 'Le bail du local Orme est chez le notaire' })
    env.db()
      .prepare(
        `INSERT INTO fact_triage (fact_id, genre, rubriques, triaged_at, conversation_at, suivi, dossier, suivi_version)
         VALUES (?, 'ephemere', '[]', ?, ?, 'dossier', 'Bail du local Orme', 'tri-v4')`,
      )
      .run(declared.id, ago(0), ago(20))
    seedEphemere(env, 'Le bail du local Orme est signé et classé', { days: 1, suivi: 'clos', dossier: 'Bail du local Orme' })
    expect(promote()).toMatchObject({ promoted: 1, suivi_replaced: 0 })
    expect(factRow(env.db(), declared.id)).toMatchObject({ lifecycle_state: 'active', expires_at: null })
  })

  it('bases privées seulement, sensibles sautés, thème retiré et compté de nouveau', () => {
    env = suiviEnv()
    const claw = env.m.pairAssistant({ type: 'openclaw' }).assistant_instance_id
    const clawFact = seedEphemere(env, 'Le dossier Orme doit partir', { instance: claw, suivi: 'dossier', dossier: 'Dossier Orme' })
    const pay = seedEphemere(env, 'Le salaire de Paul Exemple doit être versé vendredi', { suivi: 'dossier', dossier: 'Paie' })
    const topical = seedEphemere(env, 'Le dossier Saule doit partir', { suivi: 'dossier', dossier: 'Dossier Saule' })
    const db = env.db()
    const now = new Date().toISOString()
    db.prepare(
      `INSERT INTO topics (id, name, scope_id, sensitivity, importance_score, keywords, slug, fact_count, created_at, updated_at)
       VALUES ('topic-fictif', 'Saule', (SELECT scope_id FROM facts WHERE id = ?), 'normal', 1, '[]', 'saule', 1, ?, ?)`,
    ).run(topical, now, now)
    db.prepare("INSERT INTO fact_topics (fact_id, topic_id) VALUES (?, 'topic-fictif')").run(topical)
    const r = promote()
    expect(r).toMatchObject({ promoted: 1, skipped_sensitive: 1 })
    expect(factRow(env.dbFor(claw), clawFact).lifecycle_state).toBe('dormant')
    expect(factRow(db, pay).lifecycle_state).toBe('dormant')
    expect(db.prepare('SELECT COUNT(*) AS n FROM fact_topics WHERE fact_id = ?').get(topical)).toEqual({ n: 0 })
    expect(db.prepare("SELECT fact_count FROM topics WHERE id = 'topic-fictif'").get()).toEqual({ fact_count: 0 })
  })
})

// ---------------------------------------------------------------- rappel et thèmes

describe('rappel : un suivi expiré ne retire pas le nom du thème', () => {
  let root = ''
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true })
    root = ''
  })

  it('le souvenir de suivi n’entre dans aucun thème ; expiré, le thème de ses voisins reste nommé', async () => {
    root = mkdtempSync(join(tmpdir(), 'memoria-suivi-theme-'))
    writeFileSync(join(root, 'config.toml'), '[triage]\nsuivi_jours = 60\n')
    const m = Memoria.init({ storageRoot: join(root, 'data'), configPath: join(root, 'config.toml'), llm: { extraction: null }, secretsVault: 'aes-vault' })
    // Aucune cognition en arrière-plan : seuls les passages lancés ici comptent.
    m.cognitionDebounceMs = 60_000
    try {
      const instance = m.pairAssistant({ type: 'claude-code' }).assistant_instance_id
      const db = (m as unknown as { openContent(p: string): { db: Database } }).openContent(m.registry.dbForInstance(instance)!.path).db
      const shown = m.storeFact({ instance, content: 'Le déploiement Brumehost utilise le compte Solstice' })
      m.storeFact({ instance, content: 'Brumehost échoue quand le cache Solstice est corrompu' })
      // Témoin : un fait ACTIF déclaré par un agent, marqué `suivi` par le tri
      // mais jamais validé par le suivi (ni préfixe, ni expiration), garde son thème.
      const declared = m.storeFact({ instance, content: 'Le compte Solstice du déploiement Brumehost est relancé chaque lundi' })
      db.prepare(
        `INSERT INTO fact_triage (fact_id, genre, rubriques, triaged_at, conversation_at, suivi, dossier, suivi_version)
         VALUES (?, 'ephemere', '[]', ?, ?, 'dossier', 'Déploiement Brumehost', 'tri-v4')`,
      ).run(declared.id, ago(0), ago(1))
      await m.processCognition(instance)
      expect((db.prepare('SELECT COUNT(*) AS n FROM fact_topics WHERE fact_id = ?').get(declared.id) as { n: number }).n).toBeGreaterThan(0)
      const q = { instance, query: 'déploiement compte', expand_graph: false, preview: true }
      expect(m.recall(q).items.find(i => i.id === shown.id)?.topic?.name).toBeTruthy()

      const state = m.storeFact({ instance, content: 'Le déploiement Brumehost du compte Solstice doit être relancé avant jeudi' })
      db.prepare("UPDATE facts SET lifecycle_state = 'dormant' WHERE id = ?").run(state.id)
      db.prepare(
        `INSERT INTO fact_triage (fact_id, genre, rubriques, triaged_at, conversation_at, suivi, dossier, suivi_version)
         VALUES (?, 'ephemere', '[]', ?, ?, 'dossier', 'Déploiement Brumehost', 'suivi-v1')`,
      ).run(state.id, ago(0), ago(3))
      expect(m.triage.promote({ suivi: true }).promoted).toBe(1)
      await m.processCognition(instance)
      expect(db.prepare('SELECT COUNT(*) AS n FROM fact_topics WHERE fact_id = ?').get(state.id)).toEqual({ n: 0 })

      db.prepare("UPDATE facts SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(state.id)
      const res = m.recall({ ...q, format: 'blocks' })
      expect(res.items.find(i => i.id === shown.id)?.topic?.name).toBeTruthy()
      expect(res.items.find(i => i.id === state.id)).toBeUndefined()
    } finally {
      m.close()
    }
  })
})
