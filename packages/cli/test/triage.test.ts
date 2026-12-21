/**
 * `memoria triage run|status|cancel` : client mince du daemon (routes admin
 * /v1/admin/triage/run), repli local annoncé quand le daemon est arrêté.
 * Le daemon est simulé par un serveur HTTP local (ses routes de tri sont
 * écrites ailleurs). Stockage en tmpdir, aucun LLM, données fictives.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria, storagePaths } from '@memoria/core'
import { buildCli, TriageRunCommand } from '../src/index.js'

let root: string
let cfg: string
let server: Server | null = null

function makeIo() {
  const outChunks: Buffer[] = []
  const errChunks: Buffer[] = []
  const stdout = new PassThrough()
  stdout.on('data', (c: Buffer) => outChunks.push(c))
  const stderr = new PassThrough()
  stderr.on('data', (c: Buffer) => errChunks.push(c))
  return {
    context: { stdin: new PassThrough(), stdout, stderr },
    out: () => Buffer.concat(outChunks).toString('utf8'),
    err: () => Buffer.concat(errChunks).toString('utf8'),
  }
}

const run = (args: string[], io: ReturnType<typeof makeIo>): Promise<number> =>
  buildCli().run(['triage', ...args, '--storage-root', root, '--config', cfg], io.context)

const status = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  run_id: 'r1',
  state: 'running',
  dry_run: false,
  instance: null,
  started_at: '2026-01-01T00:00:00.000Z',
  updated_at: null,
  finished_at: null,
  budget_usd: 5,
  spent_usd: 0,
  total_spent_usd: 0,
  dbs_total: 1,
  dbs_done: 0,
  facts_done: 0,
  classified: 0,
  inherited: 0,
  sensible: 0,
  failed: 0,
  llm_calls: 0,
  embed_calls: 0,
  tokens_in: 0,
  tokens_out: 0,
  embed_tokens: 0,
  max_block_ms: null,
  error: null,
  estimate: null,
  ...over,
})

/** Faux daemon : /v1/health + routes de tri ; enregistre les requêtes. */
async function fakeDaemon(
  handler: (method: string, body: unknown) => { code: number; json: unknown },
  route = '/v1/admin/triage/run',
): Promise<Array<{ method: string; body: unknown; auth: string | undefined }>> {
  const seen: Array<{ method: string; body: unknown; auth: string | undefined }> = []
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      if (req.url === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url !== route) {
        res.writeHead(404).end('{}')
        return
      }
      const body = raw ? JSON.parse(raw) : null
      seen.push({ method: req.method ?? '', body, auth: req.headers.authorization })
      const r = handler(req.method ?? '', body)
      res.writeHead(r.code, { 'content-type': 'application/json' }).end(JSON.stringify(r.json))
    })
  })
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  writeFileSync(
    storagePaths(root).daemonState,
    JSON.stringify({ daemon_id: 'fictif', port, admin_token: 'jeton-fictif', pid: process.pid, started_at: new Date().toISOString() }),
  )
  return seen
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-cli-tri-'))
  cfg = join(root, 'config.toml')
  // Moteurs injoignables (port fermé) : jamais un LLM réel de la machine, même en local.
  writeFileSync(
    cfg,
    '[llm.extraction]\nprovider = "ollama"\nbase_url = "http://127.0.0.1:9"\n[llm.embeddings]\nprovider = "ollama"\nbase_url = "http://127.0.0.1:9"\n',
  )
  Memoria.init({ storageRoot: root, configPath: cfg, llm: { extraction: null } }).close()
})

afterEach(async () => {
  if (server) await new Promise<void>(r => server!.close(() => r()))
  server = null
  rmSync(root, { recursive: true, force: true })
})

describe('memoria triage', () => {
  it('auto-validate : règles dans l’ordre, autonomes seulement, sans partage, plafond --max respecté', async () => {
    const answers = [12, 0, 5]
    const seen = await fakeDaemon(() => {
      const promoted = answers.shift() ?? 0
      return { code: 200, json: { promoted, merged_members: 1, merged_into_active: 0, skipped_sensitive: 0 } }
    }, '/v1/admin/triage/promote')
    const io = makeIo()
    expect(await run(['auto-validate', '--max', '17'], io)).toBe(0)
    const bodies = seen.map(s => s.body as { filter: Record<string, unknown>; max: number; share?: unknown })
    // Trois appels des règles, puis le suivi des dossiers à part, avec son propre plafond (défaut 200).
    expect(bodies).toHaveLength(4)
    expect(bodies[3]).toEqual({ suivi: true, max: 200 })
    expect(bodies[0]!.filter).toMatchObject({ importance_min: 3, autonome: true, sensible: false })
    expect(bodies[0]!.filter.genre).toContain('decision')
    expect(bodies[0]!.max).toBe(17)
    // Règle 1 épuisée (0 validé) : règle 2, sans les décisions, avec le reste du plafond.
    expect(bodies[2]!.filter).toMatchObject({ importance_min: 2, autonome: true, rubriques_exclues: ['rh'] })
    expect(bodies[0]!.filter.rubriques_exclues).toBeUndefined()
    expect(bodies[2]!.filter.genre).not.toContain('decision')
    expect(bodies[2]!.max).toBe(5)
    expect(bodies.every(b => b.share === undefined)).toBe(true)
    expect(io.out()).toContain('17 souvenir(s) validé(s)')
    expect(io.out()).toContain('plafond de 17 atteint')
  })

  it('auto-validate, suivi des dossiers : boucle à part, plafond --max-suivi, trace --suivi-ids-log, jamais de partage', async () => {
    const suivi = [['s1', 's2'], ['s3']]
    const seen = await fakeDaemon((_m, body) => {
      const b = body as { suivi?: boolean }
      if (!b.suivi) return { code: 200, json: { promoted: 0, merged_members: 0, merged_into_active: 0, skipped_sensitive: 0 } }
      const ids = suivi.shift() ?? []
      return { code: 200, json: { promoted: ids.length, promoted_ids: ids, merged_members: 0, merged_into_active: 0, skipped_sensitive: 0, suivi_expired: 4, suivi_replaced: 1 } }
    }, '/v1/admin/triage/promote')
    const log = join(root, 'trace', 'suivi.ids')
    const io = makeIo()
    expect(await run(['auto-validate', '--max-suivi', '3', '--suivi-ids-log', log], io)).toBe(0)
    const suiviBodies = seen.map(s => s.body as Record<string, unknown>).filter(b => b['suivi'] === true)
    expect(suiviBodies).toEqual([
      { suivi: true, max: 3, return_ids: true },
      { suivi: true, max: 1, return_ids: true },
    ])
    expect(readFileSync(log, 'utf8')).toBe('s1\ns2\ns3\n')
    expect(io.out()).toContain('Suivi des dossiers : 3 souvenir(s) validé(s) avec une date d’expiration')
    expect(io.out()).toContain('4 trop ancien(s) laissé(s) en attente')
    expect(io.out()).toContain('plafond de 3 atteint')
  })

  it('auto-validate : un daemon antérieur (400 sur le suivi) → « daemon trop ancien », code 0 ; suivi éteint → dit, code 0 ; --max-suivi 0 → sauté', async () => {
    await fakeDaemon((_m, body) =>
      (body as { suivi?: boolean }).suivi
        ? { code: 400, json: { error: 'fact_ids ou filter requis' } }
        : { code: 200, json: { promoted: 0, merged_members: 0, merged_into_active: 0, skipped_sensitive: 0 } },
    '/v1/admin/triage/promote')
    const old = makeIo()
    expect(await run(['auto-validate'], old)).toBe(0)
    expect(old.out()).toContain('daemon trop ancien, suivi sauté')
    await new Promise<void>(r => server!.close(() => r()))
    const seen = await fakeDaemon((_m, body) =>
      (body as { suivi?: boolean }).suivi
        ? { code: 200, json: { promoted: 0, merged_members: 0, merged_into_active: 0, skipped_sensitive: 0, suivi_disabled: true } }
        : { code: 200, json: { promoted: 0, merged_members: 0, merged_into_active: 0, skipped_sensitive: 0 } },
    '/v1/admin/triage/promote')
    const off = makeIo()
    expect(await run(['auto-validate'], off)).toBe(0)
    expect(off.out()).toContain('éteint ([triage] suivi_jours absent ou 0)')
    const before = seen.length
    const skip = makeIo()
    expect(await run(['auto-validate', '--max-suivi', '0'], skip)).toBe(0)
    expect(seen.slice(before).some(s => (s.body as { suivi?: boolean }).suivi)).toBe(false)
    expect(skip.out()).not.toContain('Suivi des dossiers')
  })

  it('run --suivi-depuis : options du suivi envoyées au daemon (ids lus dans le fichier), bilan du suivi', async () => {
    const ids = join(root, 'ids.txt')
    writeFileSync(ids, 'id-a\n\nid-b\nid-a\n')
    const seen = await fakeDaemon(method =>
      method === 'POST'
        ? { code: 202, json: status({ suivi: { dbs_read: 1, dbs_skipped: 2, candidates: 0, sensibles: 0, sent: 0, dossiers: 0, clos: 0, non: 0, echecs: 0, llm_calls: 0, calls_estimate: 0, stopped: null, note: null } }) }
        : {
            code: 200,
            json: status({
              state: 'budget',
              suivi: { dbs_read: 1, dbs_skipped: 2, candidates: 250, sensibles: 3, sent: 100, dossiers: 12, clos: 2, non: 86, echecs: 0, llm_calls: 1, calls_estimate: 0, stopped: 'reserve', note: 'réserve de l’abonnement atteinte : fenêtre entamée ; la suite au prochain passage' },
            }),
          },
    )
    const io = makeIo()
    const cli = buildCli()
    const cmd = cli.process(['triage', 'run', '--suivi-depuis', '45', '--max-calls', '7', '--suivi-ids', ids, '--storage-root', root, '--config', cfg])
    ;(cmd as TriageRunCommand).pollIntervalMs = 5
    cmd.context = { ...cli.defaultContext, ...io.context } as typeof cmd.context
    expect(await cmd.validateAndExecute()).toBe(0)
    expect(seen[0]!.body).toEqual({ dry_run: false, max_facts: 1, suivi_depuis_jours: 45, max_calls: 7, suivi_ids: ['id-a', 'id-b'] })
    expect(io.out()).toContain('Suivi des dossiers lancé (au plus 7 appels)')
    expect(io.out()).toContain('dossiers 12, clos 2, sans suivi 86')
    expect(io.out()).toContain('Arrêt : réserve de l’abonnement atteinte')
  })

  it('run --suivi-depuis : daemon antérieur au suivi (tri ordinaire lancé à la place) → borné à 1 souvenir, annulé aussitôt, code 0', async () => {
    const seen = await fakeDaemon(method =>
      method === 'POST' ? { code: 202, json: status() } : method === 'DELETE' ? { code: 200, json: { cancelled: true } } : { code: 200, json: status() },
    )
    const io = makeIo()
    expect(await run(['run', '--suivi-depuis', '45', '--max-calls', '30', '--max-cost', '0.05'], io)).toBe(0)
    expect(seen.map(s => s.method)).toEqual(['POST', 'DELETE'])
    expect(seen[0]!.body).toMatchObject({ max_facts: 1, suivi_depuis_jours: 45, max_calls: 30 })
    expect(io.out()).toContain('daemon trop ancien, suivi sauté')
    expect(io.out()).not.toContain('Suivi des dossiers lancé')
  })

  it('run --suivi-depuis : suivi éteint chez le daemon → dit, code 0, sans suivi de passage', async () => {
    const seen = await fakeDaemon(() => ({ code: 202, json: status({ state: 'done', suivi_disabled: true, suivi: null }) }))
    const io = makeIo()
    expect(await run(['run', '--suivi-depuis', '30'], io)).toBe(0)
    expect(seen).toHaveLength(1)
    expect(io.out()).toContain('Suivi des dossiers éteint')
  })

  it('auto-validate --ids-log : demande les ids et les ajoute au fichier, un par ligne', async () => {
    const answers = [['a1', 'a2'], [], ['b1'], []]
    const seen = await fakeDaemon(() => {
      const ids = answers.shift() ?? []
      return { code: 200, json: { promoted: ids.length, promoted_ids: ids, merged_members: 0, merged_into_active: 0, skipped_sensitive: 0 } }
    }, '/v1/admin/triage/promote')
    const log = join(root, 'trace', 'auto.ids')
    const io = makeIo()
    expect(await run(['auto-validate', '--ids-log', log], io)).toBe(0)
    expect((seen[0]!.body as { return_ids?: boolean }).return_ids).toBe(true)
    expect(readFileSync(log, 'utf8')).toBe('a1\na2\nb1\n')
  })

  it('daemon vivant : lance par la route admin avec le plafond, suit jusqu’à la fin', async () => {
    let polls = 0
    const seen = await fakeDaemon(method => {
      if (method === 'POST') return { code: 202, json: status() }
      polls++
      return { code: 200, json: polls < 2 ? status({ facts_done: 10 }) : status({ state: 'done', facts_done: 42, classified: 30, inherited: 12, spent_usd: 0.0123 }) }
    })
    const io = makeIo()
    const cli = buildCli()
    const cmd = cli.process(['triage', 'run', '--max-cost', '1.5', '--max-facts', '100', '--storage-root', root, '--config', cfg])
    ;(cmd as TriageRunCommand).pollIntervalMs = 5
    cmd.context = { ...cli.defaultContext, ...io.context } as typeof cmd.context
    expect(await cmd.validateAndExecute()).toBe(0)
    expect(seen[0]).toEqual({ method: 'POST', body: { dry_run: false, budget_usd: 1.5, max_facts: 100 }, auth: 'Bearer jeton-fictif' })
    expect(io.out()).toContain('Tri lancé (plafond 5 $)')
    expect(io.out()).toContain('Souvenirs triés : 42')
    expect(io.out()).toContain('0.0123 $')
  })

  it('daemon vivant : un refus (pause) est affiché tel quel, code 1', async () => {
    await fakeDaemon(() => ({ code: 423, json: { error: 'Memoria est en pause : aucun tri ne part au LLM.' } }))
    const io = makeIo()
    expect(await run(['run'], io)).toBe(1)
    expect(io.err()).toContain('Memoria est en pause')
  })

  it('status et cancel passent par le daemon', async () => {
    const seen = await fakeDaemon(method =>
      method === 'DELETE' ? { code: 200, json: { cancelled: true } } : { code: 200, json: status({ state: 'budget', facts_done: 7, spent_usd: 5 }) },
    )
    const s = makeIo()
    expect(await run(['status'], s)).toBe(0)
    expect(s.out()).toContain('arrêté au plafond de dépense')
    expect(s.out()).toContain('reprend où il s’est arrêté')
    const c = makeIo()
    expect(await run(['cancel'], c)).toBe(0)
    expect(c.out()).toContain('Annulation demandée')
    expect(seen.map(r => r.method)).toEqual(['GET', 'DELETE'])
  })

  it('daemon arrêté : dry-run local annoncé, sans appel ; tri réel sans LLM refusé', async () => {
    const dry = makeIo()
    expect(await run(['run', '--dry-run'], dry)).toBe(0)
    expect(dry.out()).toContain('daemon arrêté')
    expect(dry.out()).toContain('Souvenirs à trier : 0')
    const real = makeIo()
    expect(await run(['run'], real)).toBe(1)
    expect(real.err()).toContain('aucun LLM')
  })

  it('options invalides : erreurs propres', async () => {
    const a = makeIo()
    expect(await run(['run', '--max-cost', 'beaucoup'], a)).toBe(1)
    expect(a.err()).toContain('--max-cost')
    const b = makeIo()
    expect(await run(['run', '--max-facts', '0'], b)).toBe(1)
    expect(b.err()).toContain('--max-facts')
    const c = makeIo()
    expect(await run(['run', '--max-calls', '5'], c)).toBe(1)
    expect(c.err()).toContain('--suivi-depuis')
    const d = makeIo()
    expect(await run(['run', '--suivi-depuis', '400'], d)).toBe(1)
    expect(d.err()).toContain('entre 1 et 365')
    const e = makeIo()
    expect(await run(['run', '--suivi-depuis', '30', '--suivi-ids', join(root, 'absent.txt')], e)).toBe(1)
    expect(e.err()).toContain('--suivi-ids illisible')
  })
})
