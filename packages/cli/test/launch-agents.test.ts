/**
 * scripts/install-launch-agents.sh : remplit les modèles des fichiers de
 * lancement (import automatique, surveillance) avec les chemins de CETTE
 * machine et les charge dans launchd. Ici, launchctl et uname sont simulés et
 * les fichiers vont dans un dossier jetable : le test ne touche jamais le vrai
 * ~/Library/LaunchAgents ni launchd (les étiquettes sont celles du service en
 * production sur un poste de développement).
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const REPO = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)))
const SCRIPT = join(REPO, 'scripts', 'install-launch-agents.sh')
const LABELS = ['fr.primo-studio.memoria.autoimport', 'fr.primo-studio.memoria.watchdog']

let tmp: string
let fakeHome: string
let agentsDir: string
let launchctlLog: string
let bin: string

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'memoria-agents-')))
  fakeHome = join(tmp, 'maison')
  agentsDir = join(tmp, 'LaunchAgents')
  launchctlLog = join(tmp, 'launchctl.log')
  bin = join(tmp, 'bin')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(bin, { recursive: true })
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function tool(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}

function run(args: string[] = [], env: Record<string, string> = {}, os = 'Darwin') {
  tool('uname', `echo ${os}`)
  tool('launchctl', `echo "$*" >> "${launchctlLog}"`)
  const res = spawnSync('sh', [SCRIPT, ...args], {
    env: {
      HOME: env['HOME'] ?? fakeHome,
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      MEMORIA_LAUNCH_AGENTS_DIR: agentsDir,
      MEMORIA_LAUNCHCTL: join(bin, 'launchctl'),
      ...env,
    },
    encoding: 'utf8',
  })
  const calls = existsSync(launchctlLog) ? readFileSync(launchctlLog, 'utf8').trim().split('\n').filter(Boolean) : []
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, calls }
}

function installed(label: string): string {
  return readFileSync(join(agentsDir, `${label}.plist`), 'utf8')
}

/** Valeur d'une clé lue par le vrai lecteur de plist de macOS (null ailleurs). */
function plistValue(file: string, keyPath: string): string | null {
  if (process.platform !== 'darwin') return null
  const res = spawnSync('plutil', ['-extract', keyPath, 'raw', '-o', '-', file], { encoding: 'utf8' })
  expect(res.status, res.stderr).toBe(0)
  return res.stdout.trim()
}

describe('install-launch-agents.sh', () => {
  it('syntaxe valide (sh -n)', () => {
    const res = spawnSync('sh', ['-n', SCRIPT], { encoding: 'utf8' })
    expect(res.stderr).toBe('')
    expect(res.status).toBe(0)
  })

  it('remplit les deux modèles avec le dépôt et le HOME de la machine, puis les charge', () => {
    const r = run()
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    const auto = installed(LABELS[0]!)
    expect(auto).not.toMatch(/__[A-Z_]+__/)
    expect(auto).toContain(`<string>${REPO}/scripts/auto-import.sh</string>`)
    expect(auto).toContain(`<string>${fakeHome}/.memoria/auto-import.out.log</string>`)
    expect(auto).toMatch(/<key>MEMORIA_AUTO_VALIDATE<\/key>\s*<string>0<\/string>/)
    const watchdog = installed(LABELS[1]!)
    expect(watchdog).toContain(`<string>${REPO}/scripts/watchdog.sh</string>`)
    expect(watchdog).toContain(`<string>${fakeHome}/.memoria/watchdog.err.log</string>`)
    if (process.platform === 'darwin') {
      for (const label of LABELS) {
        const lint = spawnSync('plutil', ['-lint', join(agentsDir, `${label}.plist`)], { encoding: 'utf8' })
        expect(lint.status, lint.stdout).toBe(0)
      }
    }
    const uid = String(process.getuid?.() ?? '')
    expect(r.calls).toEqual(
      LABELS.flatMap(label => [`bootout gui/${uid}/${label}`, `bootstrap gui/${uid} ${join(agentsDir, `${label}.plist`)}`]),
    )
    expect(existsSync(join(fakeHome, '.memoria'))).toBe(true)
  })

  it('MEMORIA_AUTO_VALIDATE=1 : recopié dans le fichier de l’import automatique', () => {
    expect(run([], { MEMORIA_AUTO_VALIDATE: '1' }).status).toBe(0)
    expect(installed(LABELS[0]!)).toMatch(/<key>MEMORIA_AUTO_VALIDATE<\/key>\s*<string>1<\/string>/)
    expect(run([], { MEMORIA_AUTO_VALIDATE: 'oui' }).status).toBe(1)
  })

  it('un fichier installé qui diffère est GARDÉ sans --force (réglage fait à la main), remplacé avec', () => {
    mkdirSync(agentsDir, { recursive: true })
    const custom = '<?xml version="1.0"?>\n<plist version="1.0"><dict><key>Label</key><string>reglage-maison</string></dict></plist>\n'
    writeFileSync(join(agentsDir, `${LABELS[0]}.plist`), custom)
    const kept = run()
    expect(kept.status).toBe(0)
    expect(kept.stdout).toContain('already exists and differs')
    expect(installed(LABELS[0]!)).toBe(custom)
    expect(kept.calls.some(c => c.includes(LABELS[0]!))).toBe(false)
    const forced = run(['--force'])
    expect(forced.status).toBe(0)
    expect(installed(LABELS[0]!)).toContain('/scripts/auto-import.sh</string>')
  })

  it('--no-load : écrit sans toucher à launchd ; relancé à l’identique, rien ne change', () => {
    expect(run(['--no-load']).calls).toEqual([])
    const first = installed(LABELS[0]!)
    const again = run(['--no-load'])
    expect(again.status).toBe(0)
    expect(again.stdout).not.toContain('differs')
    expect(installed(LABELS[0]!)).toBe(first)
  })

  it('HOME avec & et | : échappé pour sed et pour le XML, relu à l’identique', () => {
    const odd = join(tmp, 'a&b|c')
    mkdirSync(odd, { recursive: true })
    expect(run(['--no-load'], { HOME: odd }).status).toBe(0)
    const file = join(agentsDir, `${LABELS[0]}.plist`)
    expect(readFileSync(file, 'utf8')).toContain(`<string>${join(tmp, 'a&amp;b|c')}/.memoria/auto-import.err.log</string>`)
    const value = plistValue(file, 'StandardErrorPath')
    if (value !== null) expect(value).toBe(`${odd}/.memoria/auto-import.err.log`)
  })

  it('hors macOS : refuse en le disant, rien écrit', () => {
    const r = run([], {}, 'Linux')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('macOS only')
    expect(existsSync(agentsDir)).toBe(false)
  })
})
