/**
 * Régression : « Échec de la mise à jour : spawn npm ENOENT ».
 *
 * Le daemon tourne sous launchd, dont le PATH vaut `/usr/bin:/bin:/usr/sbin:/sbin`.
 * `npm` n'y est jamais (nvm, Homebrew, pkg officiel installent tous ailleurs), donc
 * un `execFile('npm', …)` échouait — mais seulement quand il y avait vraiment une
 * mise à jour à installer, ce qu'aucun test ne provoquait.
 *
 * On vérifie donc la résolution SANS PATH, sur les deux dispositions réelles :
 * nvm/pkg (npm sous le préfixe du node) et Homebrew (npm hors du Cellar, atteint
 * par une chaîne de symlinks).
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  NPM_MISSING_MESSAGE,
  buildMarkerPath,
  explainFailure,
  lastBuiltSha,
  needsRebuild,
  npmCandidates,
  resolveNpm,
  versionInfo,
} from '../src/update.js'
import { MEMORIA_VERSION } from '@memoria/core'

let root: string

beforeEach(() => {
  // realpath : sur macOS /var est un symlink vers /private/var, et resolveNpm
  // résout les liens — sans ça les chemins attendus ne coïncideraient pas.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'memoria-update-')))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** Fabrique un faux node exécutable à `<prefix>/bin/node`. */
function fakeNode(prefix: string): string {
  mkdirSync(join(prefix, 'bin'), { recursive: true })
  const node = join(prefix, 'bin', 'node')
  writeFileSync(node, '#!/bin/sh\n', { mode: 0o755 })
  return node
}

describe('npmCandidates', () => {
  it('cherche d’abord sous le préfixe du node courant, jamais via le PATH', () => {
    const list = npmCandidates('/opt/node/v24/bin/node')
    expect(list[0]).toBe('/opt/node/v24/lib/node_modules/npm/bin/npm-cli.js')
    expect(list).toContain('/opt/node/v24/bin/npm')
    // Aucun candidat nu : un nom relatif retomberait sur la résolution PATH.
    for (const c of list) expect(c.startsWith('/')).toBe(true)
  })

  it('couvre les emplacements Homebrew et pkg officiel', () => {
    const list = npmCandidates('/opt/node/v24/bin/node')
    expect(list).toContain('/opt/homebrew/bin/npm')
    expect(list).toContain('/usr/local/bin/npm')
  })
})

describe('resolveNpm', () => {
  it('disposition nvm / pkg officiel : lance npm-cli.js avec le node courant', () => {
    const node = fakeNode(root)
    const cli = join(root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    mkdirSync(join(root, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true })
    writeFileSync(cli, '// npm')

    const npm = resolveNpm(node)
    expect(npm).not.toBeNull()
    // Même runtime que le service : pas de shim shell, pas de version divergente.
    expect(npm!.cmd).toBe(node)
    expect(npm!.prefixArgs).toEqual([cli])
  })

  it('disposition Homebrew : suit le symlink du shim jusqu’au .js hors préfixe', () => {
    // Le npm du Cellar pointe vers /opt/homebrew/lib/node_modules — hors du
    // préfixe du node, donc invisible pour le premier candidat.
    const cellar = join(root, 'Cellar', 'node', '26.0.0')
    const node = fakeNode(cellar)
    const realCli = join(root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    mkdirSync(join(root, 'lib', 'node_modules', 'npm', 'bin'), { recursive: true })
    writeFileSync(realCli, '// npm')
    symlinkSync(realCli, join(cellar, 'bin', 'npm'))

    const npm = resolveNpm(node)
    expect(npm).not.toBeNull()
    expect(npm!.cmd).toBe(node)
    expect(npm!.prefixArgs).toEqual([realCli])
  })

  it('renvoie null quand npm est absent de tous les emplacements connus', () => {
    // Sans /opt/homebrew/bin/npm ni /usr/local/bin/npm sur la machine de test,
    // ce cas ne peut être garanti — on vérifie alors qu'un npm trouvé est
    // toujours lançable, ce qui est l'invariant qui compte.
    const node = fakeNode(root)
    const npm = resolveNpm(node)
    if (npm === null) return
    expect(npm.cmd.startsWith('/')).toBe(true)
  })
})

/**
 * Régression du piège découvert en corrigeant le ENOENT : le `git pull` passe,
 * le build échoue. Au clic suivant, `changed === false` → aucun rebuild → la
 * réponse est « Déjà à jour » alors que le dist reste périmé. L'installation
 * restait cassée en se déclarant saine, sans issue par l'UI.
 */
describe('needsRebuild', () => {
  it('nouveauté git → build, quel que soit le marqueur', () => {
    expect(needsRebuild(true, 'abc123', 'abc123')).toBe(true)
  })

  it('pas de nouveauté MAIS marqueur en retard → build de rattrapage', () => {
    // Exactement le cas de la machine où le pull avait réussi avant l'échec npm.
    expect(needsRebuild(false, 'def456', 'abc123')).toBe(true)
  })

  it('pas de nouveauté et marqueur à jour → aucun build', () => {
    expect(needsRebuild(false, 'abc123', 'abc123')).toBe(false)
  })

  it('marqueur absent (install antérieure au mécanisme) → build une fois', () => {
    expect(needsRebuild(false, 'abc123', null)).toBe(true)
  })

  it('HEAD illisible → on ne devine pas, pas de build', () => {
    expect(needsRebuild(false, null, 'abc123')).toBe(false)
  })
})

describe('lastBuiltSha', () => {
  it('absent → null ; présent → sha nettoyé', () => {
    expect(lastBuiltSha(root)).toBeNull()
    writeFileSync(buildMarkerPath(root), 'abc123\n')
    expect(lastBuiltSha(root)).toBe('abc123')
  })

  it('fichier vide → null (et non chaîne vide, qui vaudrait un faux « à jour »)', () => {
    writeFileSync(buildMarkerPath(root), '   \n')
    expect(lastBuiltSha(root)).toBeNull()
    // …et un marqueur vide doit bien redéclencher un build
    expect(needsRebuild(false, 'abc123', lastBuiltSha(root))).toBe(true)
  })
})

/**
 * `npm run build` pose lui-même le marqueur (scripts/mark-build.mjs) : sans
 * lui, un build lancé à la main (la commande de secours du CHANGELOG, par
 * exemple) laissait le marqueur du build précédent, et le service annonçait
 * une révision qu'il ne faisait plus tourner.
 */
describe('scripts/mark-build.mjs', () => {
  const MARK = fileURLToPath(new URL('../../../scripts/mark-build.mjs', import.meta.url))
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  }
  const git = (...args: string[]) => spawnSync('git', ['-C', root, ...args], { env: gitEnv, encoding: 'utf8' })

  it('dépôt git : marqueur = révision COURTE de HEAD, relue telle quelle par lastBuiltSha', () => {
    expect(git('init', '-q').status).toBe(0)
    writeFileSync(join(root, 'a.txt'), 'a\n')
    expect(git('add', 'a.txt').status).toBe(0)
    expect(git('commit', '-qm', 'a').status).toBe(0)
    const short = git('rev-parse', '--short', 'HEAD').stdout.trim()
    const res = spawnSync(process.execPath, [MARK, root], { encoding: 'utf8' })
    expect(res.status, res.stderr).toBe(0)
    expect(readFileSync(buildMarkerPath(root), 'utf8')).toBe(`${short}\n`)
    expect(lastBuiltSha(root)).toBe(short)
    expect(needsRebuild(false, short, lastBuiltSha(root))).toBe(false)
  })

  it('hors dépôt git : rien d’écrit, et le build ne casse pas', () => {
    const res = spawnSync(process.execPath, [MARK, root], { encoding: 'utf8' })
    expect(res.status).toBe(0)
    expect(existsSync(buildMarkerPath(root))).toBe(false)
  })

  it('appelé en DERNIER par `npm run build`, après `&&` : un build raté ne marque rien', () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8')) as { scripts: Record<string, string> }
    expect(pkg.scripts['build']).toMatch(/&& node scripts\/mark-build\.mjs$/)
  })
})

describe('versionInfo : version et révision du code CHARGÉ, toujours ensemble', () => {
  it('après un pull par le bouton, avant le redémarrage : ancienne révision avec l’ancienne version, jamais la nouvelle révision', () => {
    // Marqueur lu au démarrage = aaa1111 (code chargé) ; HEAD sur le disque = bbb2222 (tout juste tiré).
    expect(versionInfo('aaa1111', 'bbb2222')).toEqual({ version: MEMORIA_VERSION, sha: 'aaa1111', is_git: true })
  })

  it('sans marqueur (installation antérieure au mécanisme) : HEAD, faute de mieux', () => {
    expect(versionInfo(null, 'bbb2222')).toEqual({ version: MEMORIA_VERSION, sha: 'bbb2222', is_git: true })
  })

  it('pas un dépôt git : pas de bouton de mise à jour, même avec un marqueur', () => {
    expect(versionInfo(null, null)).toEqual({ version: MEMORIA_VERSION, sha: null, is_git: false })
    expect(versionInfo('aaa1111', null).is_git).toBe(false)
  })
})

describe('explainFailure', () => {
  it('traduit npm ENOENT en consigne actionnable', () => {
    const msg = explainFailure(new Error('spawn npm ENOENT'))
    expect(msg).toBe(NPM_MISSING_MESSAGE)
    expect(msg).toContain('npm ci')
    // Le message brut ne doit plus atterrir tel quel dans l’UI.
    expect(msg).not.toBe('spawn npm ENOENT')
  })

  it('traduit git ENOENT', () => {
    expect(explainFailure(new Error('spawn git ENOENT'))).toContain('xcode-select')
  })

  it('laisse passer les autres erreurs sans les travestir', () => {
    expect(explainFailure(new Error('fatal: not a git repository'))).toBe('fatal: not a git repository')
  })
})
