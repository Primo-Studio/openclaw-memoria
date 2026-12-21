/**
 * scripts/auto-import.sh (lancé toutes les 6 h par launchd) : découvre les
 * instances claude-code / codex via l'API admin, attend qu'aucun import ne
 * tourne dans le daemon, puis lance `memoria import` pour chacune. Tout est
 * simulé : daemon = petit serveur node:http, CLI = script qui journalise ses
 * arguments, chemins via l'environnement — aucun ~/.memoria.
 *
 * Le cas « comme sous launchd » rejoue un fichier de lancement déjà installé
 * qui pointe sur scripts/auto-import.sh d'un clone, SANS aucune variable de
 * chemin : HOME inventé, PATH de launchd (sans node). Il prouve que le script
 * trouve seul node, le dépôt, les données et le journal.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const SCRIPT = join(REPO, 'scripts', 'auto-import.sh')
const PLIST = join(REPO, 'scripts', 'fr.primo-studio.memoria.autoimport.plist')
const WATCHDOG_PLIST = join(REPO, 'scripts', 'fr.primo-studio.memoria.watchdog.plist')
/** PATH que launchd donne à un agent sans EnvironmentVariables : jamais de node dedans. */
const LAUNCHD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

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
async function fakeDaemon(agents: unknown[], states: string[] = ['idle'], dataDir: string = data): Promise<{ statusCalls: () => number }> {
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
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'daemon.json'), JSON.stringify({ port, admin_token: 'tok-admin', pid: process.pid }))
  return { statusCalls: () => statusCalls }
}

const AGENTS = [
  { assistant_type: 'claude-code', instance: { id: 'inst-claude', revoked_at: null } },
  { assistant_type: 'codex', instance: { id: 'inst-codex-revoked', revoked_at: '2026-08-01T00:00:00Z' } },
  { assistant_type: 'openclaw', instance: { id: 'inst-openclaw', revoked_at: null } },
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


/**
 * Un clone inventé : copie de scripts/auto-import.sh dans <tmp>/clone/scripts
 * et fausse CLI construite dans <tmp>/clone/packages/cli/dist/bin.js.
 */
function fakeClone(): { root: string; script: string } {
  // Chemin physique : le script résout les liens (pwd -P), et le dossier
  // temporaire de macOS passe par un lien (/var → /private/var).
  const root = join(realpathSync(home), 'clone')
  mkdirSync(join(root, 'scripts'), { recursive: true })
  mkdirSync(join(root, 'packages', 'cli', 'dist'), { recursive: true })
  const script = join(root, 'scripts', 'auto-import.sh')
  copyFileSync(SCRIPT, script)
  chmodSync(script, 0o755)
  writeFileSync(join(root, 'packages', 'cli', 'dist', 'bin.js'), readFileSync(join(home, 'fake-cli.js')))
  return { root, script }
}

/**
 * HOME inventé avec le fichier launchd du service Memoria, tel que
 * `memoria autostart on` l'écrit : son premier argument est le node du
 * service. Ce node est ici un relais qui journalise puis lance le vrai.
 */
function fakeHomeWithService(): { fakeHome: string; nodeLog: string } {
  const fakeHome = join(home, 'maison')
  const nodeLog = join(home, 'node-relais.log')
  const relay = join(home, 'node-du-service')
  writeFileSync(relay, `#!/bin/sh\necho "$*" >> "${nodeLog}"\nexec "${process.execPath}" "$@"\n`)
  chmodSync(relay, 0o755)
  const agents = join(fakeHome, 'Library', 'LaunchAgents')
  mkdirSync(agents, { recursive: true })
  writeFileSync(
    join(agents, 'fr.primo-studio.memoria.plist'),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0">',
      '<dict>',
      '\t<key>Label</key>',
      '\t<string>fr.primo-studio.memoria</string>',
      '\t<key>ProgramArguments</key>',
      '\t<array>',
      `\t\t<string>${relay}</string>`,
      '\t\t<string>/ailleurs/packages/daemon/dist/bin.js</string>',
      '\t</array>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n'),
  )
  return { fakeHome, nodeLog }
}

/** Lance un script avec EXACTEMENT l'environnement donné (rien hérité du test). */
async function runBare(script: string, env: Record<string, string>, args: string[] = []): Promise<{ status: number | null; stdout: string }> {
  const child = spawn('/bin/bash', [script, ...args], { env, cwd: '/', stdio: ['ignore', 'pipe', 'ignore'] })
  let stdout = ''
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')))
  const status = await new Promise<number | null>(resolve => child.once('exit', code => resolve(code)))
  return { status, stdout }
}

describe('auto-import.sh lancé comme par un fichier launchd déjà installé', () => {
  it('aucun chemin de machine dans le script', () => {
    const text = readFileSync(SCRIPT, 'utf8')
    expect(text).not.toMatch(/\/Users\/|\/home\/|\.nvm\/versions\/node\/v\d/)
  })

  it('HOME inventé, PATH de launchd, aucune variable de chemin : node du service, dépôt du script, données et journal sous $HOME', async () => {
    const { root, script } = fakeClone()
    const { fakeHome, nodeLog } = fakeHomeWithService()
    await fakeDaemon(AGENTS, ['idle'], join(fakeHome, '.memoria', 'data'))
    // Les deux seules variables du fichier de lancement en service : la validation automatique.
    const r = await runBare(script, { HOME: fakeHome, PATH: LAUNCHD_PATH, MEMORIA_AUTO_VALIDATE: '1', MEMORIA_AUTO_VALIDATE_MAX: '1000' })
    expect(r.status).toBe(0)
    const cli = join(root, 'packages', 'cli', 'dist', 'bin.js')
    const runs = readFileSync(nodeLog, 'utf8').split('\n').filter(l => l.startsWith(cli))
    expect(runs.map(l => l.slice(cli.length + 1))).toEqual([
      'import --instance inst-claude --transcripts',
      'triage run --max-facts 2000 --max-cost 0.05',
      'triage run --suivi-depuis 45 --max-calls 30 --max-cost 0.05',
      expect.stringMatching(/^triage auto-validate --max 1000 --ids-log .*\/\.memoria\/validation-auto\/auto-\d{4}-\d{2}-\d{2}\.ids /),
    ])
    const journal = readFileSync(join(fakeHome, '.memoria', 'auto-import.log'), 'utf8')
    expect(journal).toContain('-- import inst-claude')
    expect(journal).toContain('=== fin')
    expect(readFileSync(calls, 'utf8')).toContain(join(fakeHome, '.memoria', 'validation-auto'))
  })

  it('--check affiche les chemins retenus et n’écrit rien', async () => {
    const { root, script } = fakeClone()
    const { fakeHome } = fakeHomeWithService()
    const r = await runBare(script, { HOME: fakeHome, PATH: LAUNCHD_PATH }, ['--check'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`node    : ${join(home, 'node-du-service')}`)
    expect(r.stdout).toContain(`CLI     : ${join(root, 'packages', 'cli', 'dist', 'bin.js')}`)
    expect(r.stdout).toContain(`données : ${join(fakeHome, '.memoria', 'data')}`)
    expect(existsSync(join(fakeHome, '.memoria'))).toBe(false)
  })

  it('CLI pas construite : le journal le dit, code 1, aucun import', async () => {
    const { root, script } = fakeClone()
    rmSync(join(root, 'packages', 'cli', 'dist', 'bin.js'))
    const { fakeHome } = fakeHomeWithService()
    await fakeDaemon(AGENTS, ['idle'], join(fakeHome, '.memoria', 'data'))
    const r = await runBare(script, { HOME: fakeHome, PATH: LAUNCHD_PATH })
    expect(r.status).toBe(1)
    expect(readFileSync(join(fakeHome, '.memoria', 'auto-import.log'), 'utf8')).toContain('CLI Memoria introuvable')
    expect(existsSync(calls)).toBe(false)
  })
})

describe('modèles des fichiers de lancement (import automatique, surveillance)', () => {
  for (const [name, file, script] of [
    ['autoimport', PLIST, 'auto-import.sh'],
    ['watchdog', WATCHDOG_PLIST, 'watchdog.sh'],
  ] as const) {
    it(`${name} : XML valide, aucun chemin de machine, repères à remplir, pointe sur scripts/${script}`, () => {
      const xml = readFileSync(file, 'utf8')
      if (process.platform === 'darwin') {
        const lint = spawnSync('plutil', ['-lint', file], { encoding: 'utf8' })
        expect(lint.status, lint.stdout + lint.stderr).toBe(0)
      }
      expect(xml).not.toMatch(/\/Users\/|\/home\//)
      const args = [...xml.matchAll(/<string>([^<]*)<\/string>/g)].map(m => m[1]!)
      expect(args).toContain(`__MEMORIA_REPO_DIR__/scripts/${script}`)
      expect(args.filter(a => a.endsWith('.log')).every(a => a.startsWith('__HOME__/.memoria/'))).toBe(true)
      expect(existsSync(join(REPO, 'scripts', script))).toBe(true)
      expect(xml).toContain('<key>StartInterval</key>')
    })
  }
})
