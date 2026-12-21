/**
 * Tests scripts/install-memoria.sh : syntaxe (`sh -n`), garde anti-écrasement
 * (modifications locales → refus du reset --hard), avertissement Node non-LTS,
 * canal suivi (stable par défaut, branche du clone gardée), npm ci, marqueur
 * de build. Le script lit MEMORIA_REPO_DIR / MEMORIA_HOME / HOME depuis
 * l'environnement (défauts inchangés pour l'utilisateur) : c'est ce qui le rend
 * testable ici sans toucher au vrai $HOME ni au réseau. Les cas de canal
 * tournent avec le VRAI git sur des dépôts locaux (file://) : c'est le
 * comportement de git (clone partiel, branche suivie, pull) qu'il faut prouver.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = fileURLToPath(new URL('../../../scripts/install-memoria.sh', import.meta.url))

let home: string

/** Lance le script dans un HOME jetable, avec PATH/env surchargés. */
function runScript(env: Record<string, string> = {}, pathPrefix?: string) {
  const path = pathPrefix ? `${pathPrefix}:${process.env['PATH'] ?? ''}` : (process.env['PATH'] ?? '')
  const res = spawnSync('sh', [SCRIPT], {
    env: { HOME: home, PATH: path, ...env },
    encoding: 'utf8',
    timeout: 30_000,
  })
  return { status: res.status, stdout: res.stdout, stderr: res.stderr }
}

/** Dépôt git avec une modification locale stagée (status --porcelain non vide). */
function makeDirtyRepo(): string {
  const repo = join(home, 'openclaw-memoria')
  mkdirSync(repo, { recursive: true })
  const git = (...a: string[]) =>
    spawnSync('git', ['-C', repo, ...a], { env: { ...process.env, HOME: home }, encoding: 'utf8' })
  expect(git('init', '-q').status).toBe(0)
  writeFileSync(join(repo, 'modif-locale.txt'), 'travail en cours\n', 'utf8')
  expect(git('add', 'modif-locale.txt').status).toBe(0)
  return repo
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'memoria-install-'))
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

/**
 * Parcours COMPLET (étapes 3-8) avec tous les outils simulés dans un PATH
 * jetable : git (clone = init), npm (no-op), node (version + exécution du
 * CLI journalisée), uname (OS choisi), xcode-select, open. Aucun réseau, aucun
 * vrai daemon, aucun launchctl. Ce que l'on vérifie : QUELLES commandes
 * `memoria` le script enchaîne — le bug était là.
 */
interface FakeToolsOptions {
  /** `real` : le vrai git (dépôts locaux) ; défaut : un faux qui journalise ses appels. */
  git?: 'fake' | 'real'
  /** Code de sortie du faux `git ls-remote` (0 = branche trouvée, 2 = absente, 128 = réseau). */
  lsRemoteRc?: number
}

function fakeTools(
  os: 'Darwin' | 'Linux',
  opts: FakeToolsOptions = {},
): { bin: string; calls: string; data: string; gitCalls: string; npmCalls: string } {
  const bin = join(home, 'fake-bin')
  const data = join(home, 'data')
  const calls = join(home, 'memoria-calls.log')
  const gitCalls = join(home, 'git-calls.log')
  const npmCalls = join(home, 'npm-calls.log')
  mkdirSync(bin, { recursive: true })
  const tool = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, 'utf8')
    chmodSync(join(bin, name), 0o755)
  }
  tool('uname', `echo ${os}`)
  tool('xcode-select', 'exit 0')
  tool('open', 'exit 0')
  tool('xdg-open', 'exit 0')
  tool('npm', `echo "$*" >> "${npmCalls}"; exit 0`)
  if (opts.git !== 'real') {
    // `git clone … DEST` → dossier avec .git ; `ls-remote` → code choisi ;
    // `rev-parse --short HEAD` → un SHA court inventé ; le reste réussit.
    tool(
      'git',
      [
        `echo "$*" >> "${gitCalls}"`,
        'if [ "$1" = clone ]; then for a in "$@"; do d="$a"; done; mkdir -p "$d/.git"; exit 0; fi',
        `if [ "$1" = ls-remote ]; then exit ${opts.lsRemoteRc ?? 0}; fi`,
        'case "$*" in *"rev-parse --short HEAD") echo abc1234 ;; esac',
        'exit 0',
      ].join('\n'),
    )
  }
  // node : -v / -p pour les vérifications ; sinon c'est le CLI (bin.js <cmd…>) → journal + daemon.json simulé.
  tool(
    'node',
    [
      'case "$1" in',
      '  -v) echo v22.22.2; exit 0 ;;',
      '  -p) case "$2" in *split*) echo 22 ;; *port*) echo 4242 ;; *admin_token*) echo tok ;; *) echo undefined ;; esac; exit 0 ;;',
      'esac',
      `shift; echo "$*" >> "${calls}"`,
      `case "$1 $2" in "autostart on"|"start "*) mkdir -p "${data}"; echo '{"port":4242,"admin_token":"tok","pid":1}' > "${data}/daemon.json" ;; esac`,
      'exit 0',
    ].join('\n'),
  )
  return { bin, calls, data, gitCalls, npmCalls }
}

function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []
}

/**
 * Un parcours complet lance le script et plusieurs vrais processus (node, sh) :
 * 2 à 3 s sur une machine libre, plus de 5 s (le délai par défaut) sous charge.
 */
const PARCOURS_MS = 20_000

describe('install-memoria.sh — parcours complet (outils simulés)', () => {
  it('macOS : init puis « autostart on » (qui démarre le daemon sous launchd) — JAMAIS « start » avant', () => {
    const { bin, calls, data } = fakeTools('Darwin')
    const { status, stdout, stderr } = runScript({ MEMORIA_REPO_DIR: join(home, 'repo'), MEMORIA_HOME: data, MEMORIA_BIN_DIR: join(home, 'lbin'), MEMORIA_ZSHRC: join(home, '.zshrc') }, bin)
    expect(stderr).toBe('')
    expect(status).toBe(0)
    const seq = readFileSync(calls, 'utf8').trim().split('\n')
    expect(seq).toEqual(['init', 'autostart on'])
    // Sans LANG : messages en anglais (dépôt public, utilisateurs du monde entier).
    expect(stdout).toContain('Memoria is installed and running')
    expect(stdout).toContain('starts on its own the next time the Mac starts')
  }, PARCOURS_MS)

  it('système en français (LANG=fr_FR.UTF-8) : messages en français', () => {
    const { bin, data } = fakeTools('Darwin')
    const { status, stdout } = runScript(
      { LANG: 'fr_FR.UTF-8', MEMORIA_REPO_DIR: join(home, 'repo'), MEMORIA_HOME: data, MEMORIA_BIN_DIR: join(home, 'lbin'), MEMORIA_ZSHRC: join(home, '.zshrc') },
      bin,
    )
    expect(status).toBe(0)
    expect(stdout).toContain('Memoria est installé et lancé')
    expect(stdout).toContain('démarre tout seul au prochain allumage')
    expect(stdout).toContain('Relier au hub')
  }, PARCOURS_MS)

  it('installation existante avec un autre dossier : MEMORIA_HOME n’est pas pris en compte, et c’est dit', () => {
    const { bin, data } = fakeTools('Darwin')
    const current = join(home, 'donnees actuelles')
    mkdirSync(join(home, '.memoria'))
    mkdirSync(current)
    writeFileSync(join(home, '.memoria', 'config.toml'), `storage_path = "${current}"\n`)
    const env = { MEMORIA_REPO_DIR: join(home, 'repo'), MEMORIA_BIN_DIR: join(home, 'lbin'), MEMORIA_ZSHRC: join(home, '.zshrc') }
    const { status, stdout } = runScript({ ...env, MEMORIA_HOME: data }, bin)
    expect(status).toBe(0)
    expect(stdout).toContain(`Your data is in: ${current}`)
    expect(stdout).toContain(`memoria move --to "${data}"`)
  }, PARCOURS_MS)

  it('Linux : init puis « start », pas de launchd', () => {
    const { bin, calls, data } = fakeTools('Linux')
    const { status, stdout } = runScript({ MEMORIA_REPO_DIR: join(home, 'repo'), MEMORIA_HOME: data, MEMORIA_BIN_DIR: join(home, 'lbin'), MEMORIA_ZSHRC: join(home, '.zshrc') }, bin)
    expect(status).toBe(0)
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(['init', 'start'])
    expect(stdout).toContain('macOS only')
  }, PARCOURS_MS)
})

describe('install-memoria.sh', () => {
  it('syntaxe valide (sh -n)', () => {
    const res = spawnSync('sh', ['-n', SCRIPT], { encoding: 'utf8' })
    expect(res.stderr).toBe('')
    expect(res.status).toBe(0)
  })

  it('garde anti-écrasement : modifications locales → refus + conseil memoria update, exit 1', () => {
    const repo = makeDirtyRepo()
    const { status, stderr } = runScript({ MEMORIA_REPO_DIR: repo })
    expect(status).toBe(1)
    expect(stderr).toContain('has local changes')
    expect(stderr).toContain('memoria update')
  })

  it('Node impair (non-LTS) : avertit sans bloquer, recommande Node 22 LTS', () => {
    // Faux `node` v21 en tête de PATH ; le dépôt sale fait sortir le script
    // juste après (garde) — aucun npm install, aucun réseau.
    const fakeBin = join(home, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    const fakeNode = join(fakeBin, 'node')
    writeFileSync(
      fakeNode,
      '#!/bin/sh\ncase "$1" in\n  -v) echo "v21.7.0" ;;\n  -p) case "$2" in *split*) echo 21 ;; *) echo undefined ;; esac ;;\nesac\n',
      'utf8',
    )
    chmodSync(fakeNode, 0o755)
    const repo = makeDirtyRepo()
    const { status, stdout, stderr } = runScript({ MEMORIA_REPO_DIR: repo }, fakeBin)
    expect(stdout).toContain('non-LTS')
    expect(stdout).toContain('Node 22 LTS')
    expect(stdout).toContain('Node v21.7.0 OK') // a continué malgré l'avertissement
    expect(status).toBe(1) // sortie par la garde anti-écrasement, pas par le check Node
    expect(stderr).toContain('has local changes')
  })

  it('Node trop vieux (< 20) : erreur bloquante', () => {
    const fakeBin = join(home, 'fake-bin')
    mkdirSync(fakeBin, { recursive: true })
    const fakeNode = join(fakeBin, 'node')
    writeFileSync(
      fakeNode,
      '#!/bin/sh\ncase "$1" in\n  -v) echo "v18.20.0" ;;\n  -p) case "$2" in *split*) echo 18 ;; *) echo undefined ;; esac ;;\nesac\n',
      'utf8',
    )
    chmodSync(fakeNode, 0o755)
    const { status, stderr } = runScript({}, fakeBin)
    expect(status).toBe(1)
    expect(stderr).toContain('requires Node 20+')
  })
})

// --------------------------------------------------------------- canal suivi

/**
 * Un cas au vrai git prépare des dépôts puis lance le script, parfois deux fois :
 * 3 s sur une machine libre, bien plus quand la suite complète tourne à côté.
 */
const CANAL_MS = 60_000

/** Identité inventée pour les commits des dépôts de test. */
const GIT_ID = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
}

function git(cwd: string | null, ...args: string[]): string {
  const res = spawnSync('git', cwd ? ['-C', cwd, ...args] : args, {
    env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', ...GIT_ID },
    encoding: 'utf8',
  })
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} : ${res.stderr}`)
  return res.stdout.trim()
}

/**
 * Dépôt « GitHub » local : branche memoria-v1 et, au choix, stable posée au
 * même commit. `commit(branche, fichier)` y publie un nouveau commit (comme un
 * push de développement, ou l'avancée de stable à une nouvelle version).
 */
function makeOrigin(withStable = true): { url: string; commit: (branch: string, file: string) => string } {
  const work = join(home, 'origin-work')
  git(null, 'init', '-q', '-b', 'memoria-v1', work)
  // Comme le vrai dépôt : le marqueur de build est ignoré, sinon le clone
  // paraîtrait modifié et la relance suivante serait refusée.
  writeFileSync(join(work, '.gitignore'), '.memoria-built-sha\n', 'utf8')
  git(work, 'add', '.gitignore')
  git(work, 'commit', '-qm', 'A')
  if (withStable) git(work, 'branch', 'stable')
  const bare = join(home, 'origin.git')
  git(null, 'clone', '-q', '--bare', work, bare)
  git(work, 'remote', 'add', 'origin', bare)
  const commit = (branch: string, file: string): string => {
    git(work, 'checkout', '-q', branch)
    writeFileSync(join(work, file), `${file}\n`, 'utf8')
    git(work, 'add', file)
    git(work, 'commit', '-qm', file)
    git(work, 'push', '-q', 'origin', branch)
    return git(work, 'rev-parse', 'HEAD')
  }
  // file:// et non un chemin : git ignore --depth sur un clone local par chemin.
  return { url: `file://${bare}`, commit }
}

function envFor(dest: string, data: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    MEMORIA_REPO_DIR: dest,
    MEMORIA_HOME: data,
    MEMORIA_BIN_DIR: join(home, 'lbin'),
    MEMORIA_ZSHRC: join(home, '.zshrc'),
    ...extra,
  }
}

describe('install-memoria.sh : canal suivi, npm ci, marqueur de build', () => {
  it('installation neuve : vérifie puis clone la branche stable, npm ci, marqueur au SHA court', () => {
    const { bin, data, gitCalls, npmCalls } = fakeTools('Darwin')
    const dest = join(home, 'repo')
    const { status, stderr } = runScript(envFor(dest, data), bin)
    expect(stderr).toBe('')
    expect(status).toBe(0)
    const g = lines(gitCalls)
    expect(g[0]).toMatch(/^ls-remote --exit-code --heads \S+ refs\/heads\/stable$/)
    expect(g[1]).toMatch(/^clone --branch stable --depth 1 /)
    expect(lines(npmCalls)).toEqual([`--prefix ${dest} ci --no-audit --no-fund`, `--prefix ${dest} run build`])
    expect(readFileSync(join(dest, '.memoria-built-sha'), 'utf8')).toBe('abc1234\n')
  }, CANAL_MS)

  it('MEMORIA_BRANCH=memoria-v1 : le canal de développement reste possible', () => {
    const { bin, data, gitCalls } = fakeTools('Darwin')
    const { status } = runScript(envFor(join(home, 'repo'), data, { MEMORIA_BRANCH: 'memoria-v1' }), bin)
    expect(status).toBe(0)
    expect(lines(gitCalls).find(l => l.startsWith('clone'))).toMatch(/^clone --branch memoria-v1 --depth 1 /)
  }, CANAL_MS)

  it('branche stable pas encore publiée (vrai git) : message clair avec la commande du canal de développement, rien de cloné', () => {
    const { bin, data, npmCalls } = fakeTools('Darwin', { git: 'real' })
    const origin = makeOrigin(false)
    const dest = join(home, 'repo')
    const { status, stderr } = runScript(envFor(dest, data, { MEMORIA_REPO_URL: origin.url }), bin)
    expect(status).toBe(1)
    expect(stderr).toContain('does not exist on the repository yet')
    expect(stderr).toContain('| MEMORIA_BRANCH=memoria-v1 sh')
    expect(existsSync(dest)).toBe(false)
    expect(lines(npmCalls)).toEqual([])
  }, CANAL_MS)

  it('message en français, et branche inconnue demandée à la main : canaux possibles', () => {
    const { bin, data } = fakeTools('Darwin', { lsRemoteRc: 2 })
    const fr = runScript(envFor(join(home, 'repo'), data, { LANG: 'fr_FR.UTF-8' }), bin)
    expect(fr.status).toBe(1)
    expect(fr.stderr).toContain('n’existe pas encore sur le dépôt')
    const other = runScript(envFor(join(home, 'repo'), data, { MEMORIA_BRANCH: 'inconnue' }), bin)
    expect(other.status).toBe(1)
    expect(other.stderr).toContain('Possible channels: stable (released versions) or memoria-v1 (development)')
  }, CANAL_MS)

  it('dépôt injoignable (vrai git) : le dit, sans parler de branche', () => {
    const { bin, data } = fakeTools('Darwin', { git: 'real' })
    const { status, stderr } = runScript(envFor(join(home, 'repo'), data, { MEMORIA_REPO_URL: `file://${join(home, 'absent.git')}` }), bin)
    expect(status).toBe(1)
    expect(stderr).toContain('Could not reach the Memoria repository')
  }, CANAL_MS)

  it('installation neuve (vrai git) : clone stable, clone propre, et `git pull --ff-only` (memoria update) suit stable', () => {
    const { bin, data } = fakeTools('Darwin', { git: 'real' })
    const origin = makeOrigin()
    origin.commit('memoria-v1', 'dev-1') // du développement pas encore publié : ne doit pas arriver
    const dest = join(home, 'repo')
    const { status, stderr } = runScript(envFor(dest, data, { MEMORIA_REPO_URL: origin.url }), bin)
    expect(stderr).not.toContain('✗') // git écrit sa progression sur stderr : seule une erreur du script compte
    expect(status).toBe(0)
    expect(git(dest, 'symbolic-ref', '--short', 'HEAD')).toBe('stable')
    expect(existsSync(join(dest, 'dev-1'))).toBe(false)
    expect(readFileSync(join(dest, '.memoria-built-sha'), 'utf8').trim()).toBe(git(dest, 'rev-parse', '--short', 'HEAD'))
    expect(git(dest, 'status', '--porcelain')).toBe('')
    const release = origin.commit('stable', 'version-suivante')
    git(dest, 'pull', '-q', '--ff-only')
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(release)
  }, CANAL_MS)

  it('installation existante sur memoria-v1, relancée SANS MEMORIA_BRANCH (vrai git) : reste sur memoria-v1, jamais stable', () => {
    const { bin, data } = fakeTools('Darwin', { git: 'real' })
    const origin = makeOrigin()
    const dest = join(home, 'repo')
    git(null, 'clone', '-q', '--depth', '1', '--branch', 'memoria-v1', origin.url, dest)
    const tip = origin.commit('memoria-v1', 'dev-2')
    origin.commit('stable', 'version-publiee')
    const { status, stderr } = runScript(envFor(dest, data, { MEMORIA_REPO_URL: origin.url }), bin)
    expect(stderr).not.toContain('✗') // git écrit sa progression sur stderr : seule une erreur du script compte
    expect(status).toBe(0)
    expect(git(dest, 'symbolic-ref', '--short', 'HEAD')).toBe('memoria-v1')
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(tip)
    expect(existsSync(join(dest, 'version-publiee'))).toBe(false)
    // `memoria update` continue de suivre la branche du clone.
    const next = origin.commit('memoria-v1', 'dev-3')
    git(dest, 'pull', '-q', '--ff-only')
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(next)
  }, CANAL_MS)

  it('installation existante sur memoria-v1 + MEMORIA_BRANCH=stable (vrai git) : bascule, puis `git pull --ff-only` suit stable', () => {
    const { bin, data } = fakeTools('Darwin', { git: 'real' })
    const origin = makeOrigin()
    const dest = join(home, 'repo')
    git(null, 'clone', '-q', '--depth', '1', '--branch', 'memoria-v1', origin.url, dest)
    origin.commit('memoria-v1', 'dev-4')
    const published = origin.commit('stable', 'version-publiee')
    const { status, stderr } = runScript(envFor(dest, data, { MEMORIA_REPO_URL: origin.url, MEMORIA_BRANCH: 'stable' }), bin)
    expect(stderr).not.toContain('✗') // git écrit sa progression sur stderr : seule une erreur du script compte
    expect(status).toBe(0)
    expect(git(dest, 'symbolic-ref', '--short', 'HEAD')).toBe('stable')
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(published)
    const next = origin.commit('stable', 'version-d-apres')
    git(dest, 'pull', '-q', '--ff-only')
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(next)
  }, CANAL_MS)

  it('clone complet (poste de développement, vrai git) : reste complet, et des commits non publiés font refuser la relance', () => {
    const { bin, data, npmCalls } = fakeTools('Darwin', { git: 'real' })
    const origin = makeOrigin()
    const dest = join(home, 'repo')
    git(null, 'clone', '-q', '--branch', 'memoria-v1', origin.url, dest)
    const tip = origin.commit('memoria-v1', 'dev-5')
    expect(runScript(envFor(dest, data, { MEMORIA_REPO_URL: origin.url }), bin).status).toBe(0)
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(tip)
    expect(git(dest, 'rev-parse', '--is-shallow-repository')).toBe('false')
    // Un commit local pas encore poussé : le reset --hard l'effacerait.
    writeFileSync(join(dest, 'travail.txt'), 'en cours\n', 'utf8')
    git(dest, 'add', 'travail.txt')
    git(dest, 'commit', '-qm', 'travail local')
    const local = git(dest, 'rev-parse', 'HEAD')
    const before = lines(npmCalls).length
    const { status, stderr } = runScript(envFor(dest, data, { MEMORIA_REPO_URL: origin.url }), bin)
    expect(status).toBe(1)
    expect(stderr).toContain('has commits that are not on the repository')
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(local)
    expect(lines(npmCalls).length).toBe(before)
  }, CANAL_MS)

  it('clone partiel (installation par défaut, vrai git) : relances propres acceptées, un commit local fait refuser la relance', () => {
    const { bin, data, npmCalls } = fakeTools('Darwin', { git: 'real' })
    const origin = makeOrigin()
    const dest = join(home, 'repo')
    // Comme l'installateur : clone partiel de stable.
    git(null, 'clone', '-q', '--depth', '1', '--branch', 'stable', origin.url, dest)
    const env = envFor(dest, data, { MEMORIA_REPO_URL: origin.url })
    // Deux relances propres pendant que stable avance : aucune ne doit être
    // prise pour du travail local (l'historique coupé ne doit pas tromper le calcul).
    const v2 = origin.commit('stable', 'version-2')
    expect(runScript(env, bin).status).toBe(0)
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(v2)
    const v3 = origin.commit('stable', 'version-3')
    expect(runScript(env, bin).status).toBe(0)
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(v3)
    expect(git(dest, 'rev-parse', '--is-shallow-repository')).toBe('true')
    // Un commit local sur le clone partiel : le reset --hard l'effacerait.
    writeFileSync(join(dest, 'travail.txt'), 'en cours\n', 'utf8')
    git(dest, 'add', 'travail.txt')
    git(dest, 'commit', '-qm', 'travail local')
    const local = git(dest, 'rev-parse', 'HEAD')
    origin.commit('stable', 'version-4')
    const before = lines(npmCalls).length
    const { status, stderr } = runScript(env, bin)
    expect(status).toBe(1)
    expect(stderr).toContain('has commits that are not on the repository')
    expect(git(dest, 'rev-parse', 'HEAD')).toBe(local)
    expect(lines(npmCalls).length).toBe(before)
  }, CANAL_MS)

  it('le dépôt ignore le marqueur de build (sinon une relance se croirait devant des modifications locales)', () => {
    const gitignore = readFileSync(fileURLToPath(new URL('../../../.gitignore', import.meta.url)), 'utf8')
    expect(gitignore.split('\n').map(l => l.trim())).toContain('.memoria-built-sha')
  })
})
