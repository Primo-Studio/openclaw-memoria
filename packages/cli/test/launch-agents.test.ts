/**
 * scripts/install-launch-agents.sh : remplit les modèles des fichiers de
 * lancement (import automatique, surveillance) avec les chemins de CETTE
 * machine et les charge dans launchd. Ici, launchctl et uname sont simulés et
 * les fichiers vont dans un dossier jetable : le test ne touche jamais le vrai
 * ~/Library/LaunchAgents ni launchd (les étiquettes sont celles du service en
 * production sur un poste de développement).
 *
 * Le faux launchctl garde un état par étiquette (un fichier = chargé), parce
 * que le script ne croit plus le code de sortie de bootstrap et demande à
 * `launchctl print` (docs/v3/PASSATION-2026-08-04.md, #18). Il rejoue aussi
 * les deux pannes réelles : un nom pas encore libéré juste après bootout
 * (`<étiquette>.lent` = nombre de `print` qui le voient encore chargé, et un
 * bootstrap refusé pendant ce temps), et un bootstrap qui échoue
 * (`<étiquette>.echecs` = nombre d'échecs à rendre).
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
let launchdState: string
let bin: string

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'memoria-agents-')))
  fakeHome = join(tmp, 'maison')
  agentsDir = join(tmp, 'LaunchAgents')
  launchctlLog = join(tmp, 'launchctl.log')
  launchdState = join(tmp, 'launchd')
  bin = join(tmp, 'bin')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(bin, { recursive: true })
  mkdirSync(launchdState, { recursive: true })
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function tool(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}

/** Corps du faux launchctl : print, bootout et bootstrap comme launchd, sans lui. */
function fakeLaunchctl(): string {
  return [
    `echo "$*" >> "${launchctlLog}"`,
    `S="${launchdState}"`,
    'case "$1" in',
    '  print)',
    '    l="${2##*/}"',
    '    if [ -f "$S/$l.liberation" ]; then',
    '      n="$(cat "$S/$l.liberation")"',
    '      if [ "$n" -gt 0 ]; then echo $((n - 1)) >"$S/$l.liberation"; exit 0; fi',
    '      rm -f "$S/$l.liberation" "$S/$l"',
    '    fi',
    '    [ -f "$S/$l" ] && exit 0',
    '    echo "Could not find service in domain" >&2; exit 113 ;;',
    '  bootout)',
    '    l="${2##*/}"',
    '    [ -f "$S/$l" ] || exit 3',
    '    if [ -f "$S/$l.lent" ]; then cp "$S/$l.lent" "$S/$l.liberation"; else rm -f "$S/$l"; fi',
    '    exit 0 ;;',
    '  bootstrap)',
    '    l="$(basename "$3" .plist)"',
    '    if [ -f "$S/$l" ]; then echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi',
    '    if [ -f "$S/$l.echecs" ]; then',
    '      n="$(cat "$S/$l.echecs")"',
    '      if [ "$n" -gt 0 ]; then echo $((n - 1)) >"$S/$l.echecs"; echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; fi',
    '    fi',
    '    : >"$S/$l"; exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n')
}

/** Rend une étiquette « chargée » dans le faux launchd, avec ses pannes éventuelles. */
function launchd(label: string, opts: { loaded?: boolean; slowRelease?: number; failures?: number } = {}): void {
  if (opts.loaded) writeFileSync(join(launchdState, label), '')
  if (opts.slowRelease !== undefined) writeFileSync(join(launchdState, `${label}.lent`), String(opts.slowRelease))
  if (opts.failures !== undefined) writeFileSync(join(launchdState, `${label}.echecs`), String(opts.failures))
}

function isLoadedInFake(label: string): boolean {
  return existsSync(join(launchdState, label))
}

function run(args: string[] = [], env: Record<string, string> = {}, os = 'Darwin') {
  tool('uname', `echo ${os}`)
  tool('launchctl', fakeLaunchctl())
  // Journal propre à chaque lancement : un test qui relance compare les appels de CE lancement.
  rmSync(launchctlLog, { force: true })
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

const UID = String(process.getuid?.() ?? '')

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
    // Rien de chargé avant : pas de bootout, un bootstrap, puis la vérification par print.
    expect(r.calls).toEqual(
      LABELS.flatMap(label => [`print gui/${UID}/${label}`, `bootstrap gui/${UID} ${join(agentsDir, `${label}.plist`)}`, `print gui/${UID}/${label}`]),
    )
    expect(LABELS.every(isLoadedInFake)).toBe(true)
    expect(r.stdout).toContain(`Loaded into launchd: ${LABELS[1]}`)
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

  it('le commentaire « MODÈLE » des modèles n’est pas recopié (il citerait les vrais chemins à la place des repères)', () => {
    expect(run(['--no-load']).status).toBe(0)
    for (const label of LABELS) {
      const text = installed(label)
      expect(text).not.toContain('MODÈLE')
      expect(text).not.toContain('install-launch-agents.sh')
      // Les commentaires d'une ligne, utiles à qui règle le fichier, restent.
      expect(text).toContain('<!-- ')
      // Le dépôt n'apparaît que dans les valeurs, jamais dans un commentaire.
      for (const comment of text.match(/<!--[\s\S]*?-->/g) ?? []) expect(comment).not.toContain(REPO)
    }
    expect(installed(LABELS[0]!)).toContain('Toutes les 6 heures')
  })
})

/**
 * Chargement dans launchd : le code de sortie de launchctl ne prouve rien, et
 * launchd ne libère pas le nom d'un service tout de suite après bootout (vu en
 * vrai, docs/v3/PASSATION-2026-08-04.md, #18). Chaque cas peut attendre
 * quelques secondes (pas de 0,1 s, 3 s au plus par attente).
 */
const LAUNCHD_MS = 30_000

describe('install-launch-agents.sh : chargement vérifié dans launchd (faux launchctl)', () => {
  it('relance --force avec les deux tâches chargées et un nom lent à se libérer : attend, recharge, vérifie', () => {
    for (const label of LABELS) launchd(label, { loaded: true, slowRelease: 3 })
    const r = run(['--force'], { MEMORIA_AUTO_VALIDATE: '1' })
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
    for (const label of LABELS) {
      const mine = r.calls.filter(c => c.includes(label))
      // bootout, puis des print jusqu'à la libération du nom (3 « encore chargé »
      // puis 1 « libre »), puis UN seul bootstrap : un bootstrap lancé trop tôt
      // aurait été refusé par le faux launchd, et retenté.
      expect(mine[0]).toBe(`print gui/${UID}/${label}`)
      expect(mine[1]).toBe(`bootout gui/${UID}/${label}`)
      const firstBootstrap = mine.findIndex(c => c.startsWith('bootstrap'))
      const waits = mine.slice(2, firstBootstrap)
      expect(waits.length).toBeGreaterThanOrEqual(4)
      expect(waits.every(c => c === `print gui/${UID}/${label}`)).toBe(true)
      expect(mine.filter(c => c.startsWith('bootstrap'))).toEqual([`bootstrap gui/${UID} ${join(agentsDir, `${label}.plist`)}`])
      expect(isLoadedInFake(label)).toBe(true)
      expect(r.stdout).toContain(`Loaded into launchd: ${label}`)
    }
  }, LAUNCHD_MS)

  it('nom pas libéré au bout de 3 s : jamais « Chargé » sur la foi de l’ancienne tâche, l’autre tâche traitée, et une relance la charge', () => {
    // 40 « print » encore chargés après bootout : plus que l'attente du script (31).
    launchd(LABELS[0]!, { loaded: true, slowRelease: 40 })
    const r = run(['--force'])
    expect(r.status).toBe(1)
    expect(r.stdout).not.toContain(`Loaded into launchd: ${LABELS[0]}`)
    expect(r.stdout).toContain(`Loaded into launchd: ${LABELS[1]}`)
    expect(r.stderr).toContain('still loaded 3 s after bootout')
    expect(r.calls.some(c => c.startsWith('bootstrap') && c.includes(LABELS[0]!))).toBe(false)
    // Une fois l'ancienne tâche partie, la relance (fichier identique, tâche absente) la charge.
    rmSync(join(launchdState, `${LABELS[0]}.lent`))
    while (existsSync(join(launchdState, `${LABELS[0]}.liberation`))) spawnSync(join(bin, 'launchctl'), ['print', `gui/${UID}/${LABELS[0]}`])
    expect(isLoadedInFake(LABELS[0]!)).toBe(false)
    const again = run()
    expect(again.status).toBe(0)
    expect(again.stdout).toContain(`Loaded into launchd: ${LABELS[0]}`)
    expect(isLoadedInFake(LABELS[0]!)).toBe(true)
  }, LAUNCHD_MS)

  it('bootstrap refusé une fois : deuxième tentative, chargé', () => {
    launchd(LABELS[0]!, { failures: 1 })
    const r = run()
    expect(r.status).toBe(0)
    expect(r.calls.filter(c => c.startsWith('bootstrap') && c.includes(LABELS[0]!))).toHaveLength(2)
    expect(LABELS.every(isLoadedInFake)).toBe(true)
  }, LAUNCHD_MS)

  it('bootstrap toujours refusé : la surveillance est quand même chargée, sortie en erreur avec la commande de secours', () => {
    launchd(LABELS[0]!, { failures: 99 })
    const r = run([], { LANG: 'fr_FR.UTF-8' })
    expect(r.status).toBe(1)
    expect(isLoadedInFake(LABELS[0]!)).toBe(false)
    expect(isLoadedInFake(LABELS[1]!)).toBe(true)
    expect(r.stdout).not.toContain(`Chargé dans launchd : ${LABELS[0]}`)
    expect(r.stdout).toContain(`Chargé dans launchd : ${LABELS[1]}`)
    expect(r.stderr).toContain(LABELS[0])
    expect(r.stderr).toContain(`launchctl bootstrap gui/$(id -u) ${join(agentsDir, `${LABELS[0]}.plist`)}`)
    // Le message de launchd reste visible, mais derrière une phrase qui dit quoi faire.
    expect(r.stderr).toContain('Input/output error')
  }, LAUNCHD_MS)

  it('relancé avec des fichiers identiques et les tâches chargées : rien n’est déchargé ni rechargé', () => {
    expect(run().status).toBe(0)
    const again = run()
    expect(again.status).toBe(0)
    expect(again.calls).toEqual(LABELS.map(label => `print gui/${UID}/${label}`))
    expect(again.stdout).toContain('Already up to date and loaded')
  }, LAUNCHD_MS)

  it('fichier identique mais tâche pas chargée (après --no-load) : chargée sans réécrire le fichier', () => {
    expect(run(['--no-load']).status).toBe(0)
    const r = run()
    expect(r.status).toBe(0)
    expect(r.stdout).not.toContain('Written')
    expect(LABELS.every(isLoadedInFake)).toBe(true)
  }, LAUNCHD_MS)
})

describe('install-launch-agents.sh --force : réglages faits à la main', () => {
  it('une variable ajoutée à la main et perdue par --force est nommée, avec sa valeur', () => {
    expect(run(['--no-load']).status).toBe(0)
    const file = join(agentsDir, `${LABELS[0]}.plist`)
    const tuned = installed(LABELS[0]!).replace(
      '<key>MEMORIA_AUTO_VALIDATE</key>',
      '<key>MEMORIA_AUTO_VALIDATE_MAX</key>\n    <string>1000</string>\n    <key>MEMORIA_AUTO_VALIDATE</key>',
    )
    writeFileSync(file, tuned)
    const r = run(['--force', '--no-load'], { MEMORIA_AUTO_VALIDATE: '1' })
    expect(r.status).toBe(0)
    expect(installed(LABELS[0]!)).not.toContain('MEMORIA_AUTO_VALIDATE_MAX')
    if (process.platform === 'darwin') expect(r.stdout).toContain('MEMORIA_AUTO_VALIDATE_MAX=1000')
    else expect(r.stdout).toContain('MEMORIA_AUTO_VALIDATE_MAX')
    // La variable du modèle n'est pas signalée : elle est toujours là.
    expect(r.stdout).not.toMatch(/MEMORIA_AUTO_VALIDATE=/)
  })
})
