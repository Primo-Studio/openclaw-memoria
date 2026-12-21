/**
 * scripts/auto-import.sh (lancé toutes les 6 h par launchd) : découvre les
 * instances claude-code / codex via l'API admin, attend qu'aucun import ne
 * tourne dans le daemon, puis lance `memoria import` pour chacune. Tout est
 * simulé : daemon = petit serveur node:http, CLI = script qui journalise ses
 * arguments, chemins via l'environnement — aucun ~/.memoria.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const SCRIPT = join(REPO, 'scripts', 'auto-import.sh')
const PLIST = join(REPO, 'scripts', 'fr.primo-studio.memoria.autoimport.plist')

let home: string
let data: string
let calls: string
let log: string
let server: Server | null = null

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'memoria-autoimport-'))
  data = join(home, 'data')
  calls = join(home, 'cli-calls.log')
  log = join(home, 'auto-import.log')
  mkdirSync(data, { recursive: true })
  // Fausse CLI : journalise ses arguments, réussit.
  writeFileSync(join(home, 'fake-cli.js'), `require('fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n')\n`)
})

afterEach(async () => {
  if (server) await new Promise<void>(r => server!.close(() => r()))
  server = null
  rmSync(home, { recursive: true, force: true })
})

/**
 * Lancement ASYNCHRONE obligatoire : le faux daemon vit dans ce process ; un
 * spawnSync bloquerait la boucle d'événements et le script attendrait sa
 * réponse pour toujours.
 */
async function run(arg?: string, env: Record<string, string> = {}): Promise<{ status: number | null; log: string; calls: string[] }> {
  const child = spawn('bash', arg ? [SCRIPT, arg] : [SCRIPT], {
    env: {
      ...process.env,
      HOME: home,
      MEMORIA_NODE: process.execPath,
      MEMORIA_CLI: join(home, 'fake-cli.js'),
      MEMORIA_HOME: data,
      MEMORIA_AUTO_IMPORT_LOG: log,
      // Sondes « import en cours ? » rapides : 1 s au lieu de 10, plafond bas.
      MEMORIA_AUTO_IMPORT_POLL_S: '1',
      MEMORIA_AUTO_IMPORT_MAX_WAIT_S: '5',
      ...env,
    },
    stdio: 'ignore',
  })
  const status = await new Promise<number | null>(resolve => child.once('exit', code => resolve(code)))
  return { status, log: existsSync(log) ? readFileSync(log, 'utf8') : '', calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : [] }
}

/**
 * Faux daemon : /v1/admin/agents et /v1/admin/import_status protégés par le
 * token de daemon.json. `states` = réponses successives de import_status (la
 * dernière se répète) ; vide = route absente (401), comme un daemon antérieur.
 */
async function fakeDaemon(agents: unknown[], states: string[] = ['idle']): Promise<{ statusCalls: () => number }> {
  let statusCalls = 0
  server = createServer((req, res) => {
    const authed = req.headers.authorization === 'Bearer tok-admin'
    if (req.url === '/v1/admin/agents' && authed) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ agents }))
      return
    }
    if (req.url === '/v1/admin/import_status' && authed && states.length > 0) {
      const state = states[Math.min(statusCalls, states.length - 1)]
      statusCalls++
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ state, kind: 'transcripts', instance_id: 'inst-autre' }))
      return
    }
    res.writeHead(401).end('{}')
  })
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  writeFileSync(join(data, 'daemon.json'), JSON.stringify({ port, admin_token: 'tok-admin', pid: process.pid }))
  return { statusCalls: () => statusCalls }
}

const AGENTS = [
  { assistant_type: 'claude-code', instance: { id: 'inst-claude', revoked_at: null } },
  { assistant_type: 'codex', instance: { id: 'inst-codex-revoked', revoked_at: '2026-08-01T00:00:00Z' } },
  { assistant_type: 'openclaw', instance: { id: 'inst-merlin', revoked_at: null } },
]

describe('auto-import.sh', () => {
  it('syntaxe valide (bash -n)', () => {
    const res = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' })
    expect(res.stderr).toBe('')
    expect(res.status).toBe(0)
  })

  it('daemon.json absent → « on saute », exit 0, CLI jamais appelée', async () => {
    const r = await run()
    expect(r.status).toBe(0)
    expect(r.log).toContain('on saute')
    expect(r.calls).toEqual([])
  })

  it('un import par instance claude-code/codex NON révoquée — ni l’instance révoquée, ni OpenClaw', async () => {
    await fakeDaemon(AGENTS)
    const r = await run()
    expect(r.status).toBe(0)
    expect(r.calls).toEqual(['import --instance inst-claude --transcripts'])
    expect(r.log).toContain('import inst-claude')
    expect(r.log).toContain('fin')
  })

  it('--max-windows N transmis à la CLI', async () => {
    await fakeDaemon(AGENTS)
    const r = await run('3')
    expect(r.calls).toEqual(['import --instance inst-claude --transcripts --max-windows 3'])
  })

  it('un import déjà en cours dans le daemon : on attend sa fin (sondes) PUIS on lance la CLI — pas de 409', async () => {
    const daemon = await fakeDaemon(AGENTS, ['running', 'running', 'done'])
    const r = await run()
    expect(r.status).toBe(0)
    expect(daemon.statusCalls()).toBe(3)
    expect(r.calls).toEqual(['import --instance inst-claude --transcripts'])
    expect(r.log).toContain('un import est déjà en cours dans le daemon — on attend sa fin')
    expect(r.log).toContain('import précédent terminé (done)')
    expect(r.log.indexOf('on attend sa fin')).toBeLessThan(r.log.indexOf('-- import inst-claude'))
  })

  it('toujours en cours au plafond → instance sautée et journalisée, CLI jamais appelée, exit 0', async () => {
    await fakeDaemon(AGENTS, ['running'])
    const r = await run(undefined, { MEMORIA_AUTO_IMPORT_MAX_WAIT_S: '0' })
    expect(r.status).toBe(0)
    expect(r.calls).toEqual([])
    expect(r.log).toContain("toujours en cours après 0 s — on n'insiste pas")
    expect(r.log).toContain('import inst-claude sauté (daemon occupé)')
    expect(r.log).toContain('fin')
  })

  it('daemon antérieur sans route import_status (401) → statut inconnu, on n’attend pas, on importe', async () => {
    await fakeDaemon(AGENTS, [])
    const r = await run()
    expect(r.status).toBe(0)
    expect(r.calls).toEqual(['import --instance inst-claude --transcripts'])
    expect(r.log).not.toContain('on attend sa fin')
  })

  it('MEMORIA_AUTO_VALIDATE=1 : après les imports, tri plafonné, suivi des dossiers, puis validation automatique', async () => {
    await fakeDaemon(AGENTS)
    const r = await run(undefined, {
      MEMORIA_AUTO_VALIDATE: '1',
      MEMORIA_AUTO_TRIAGE_MAX: '40',
      MEMORIA_AUTO_VALIDATE_MAX: '7',
      MEMORIA_AUTO_SUIVI_MAX_CALLS: '12',
      MEMORIA_AUTO_SUIVI_MAX: '9',
    })
    expect(r.status).toBe(0)
    // Ordre : le tri marque les nouveaux éphémères, le suivi rattrape les anciens, la validation vient en dernier.
    expect(r.calls).toEqual([
      'import --instance inst-claude --transcripts',
      'triage run --max-facts 40 --max-cost 0.05',
      'triage run --suivi-depuis 45 --max-calls 12 --max-cost 0.05',
      expect.stringMatching(
        /^triage auto-validate --max 7 --ids-log .*\/validation-auto\/auto-\d{4}-\d{2}-\d{2}\.ids --max-suivi 9 --suivi-ids-log .*\/validation-auto\/suivi-\d{4}-\d{2}-\d{2}\.ids$/,
      ),
    ])
    expect(r.log).toContain('-- suivi des dossiers (éphémères de 45 jours, au plus 12 appels) --')
    expect(r.log).toContain('-- validation automatique (au plus 7 souvenirs, suivi 9) --')
  })

  it('sans MEMORIA_AUTO_VALIDATE : ni tri ni validation (défaut)', async () => {
    await fakeDaemon(AGENTS)
    const r = await run()
    expect(r.calls.some(c => c.startsWith('triage'))).toBe(false)
  })

  it('aucune instance éligible → le dit, exit 0', async () => {
    await fakeDaemon([AGENTS[2]!])
    const r = await run()
    expect(r.status).toBe(0)
    expect(r.log).toContain('aucune instance claude-code/codex')
    expect(r.calls).toEqual([])
  })
})

describe('fr.primo-studio.memoria.autoimport.plist', () => {
  it('XML valide (plutil sur macOS) et pointe sur scripts/auto-import.sh du dépôt', () => {
    const xml = readFileSync(PLIST, 'utf8')
    if (process.platform === 'darwin') {
      const lint = spawnSync('plutil', ['-lint', PLIST], { encoding: 'utf8' })
      expect(lint.status, lint.stdout + lint.stderr).toBe(0)
    }
    const args = [...xml.matchAll(/<string>([^<]*)<\/string>/g)].map(m => m[1]!)
    const script = args.find(a => a.endsWith('auto-import.sh'))
    expect(script).toBeDefined()
    expect(script!.endsWith('/scripts/auto-import.sh')).toBe(true)
    expect(existsSync(join(REPO, 'scripts', 'auto-import.sh'))).toBe(true)
    expect(xml).toContain('<key>StartInterval</key>')
  })
})
