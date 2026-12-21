/**
 * Un seul numéro de version (packages/core/src/version.ts), et des manifestes
 * qui le suivent. npm et Cargo exigent chacun leur numéro : quand l'un d'eux
 * diverge, `memoria --version`, la page de version GitHub et l'app de bureau
 * annoncent des choses différentes, et `npm ci` (installateur) peut refuser un
 * package-lock.json qui ne concorde plus. Ce test dit précisément quel fichier
 * oublier de changer.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MEMORIA_VERSION } from '../src/index.js'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(REPO, rel), 'utf8')) as Record<string, unknown>
}

/** Dossiers des paquets npm de l'espace de travail (packages/*). */
function workspacePackages(): string[] {
  return readdirSync(join(REPO, 'packages'))
    .filter(d => {
      try {
        return statSync(join(REPO, 'packages', d, 'package.json')).isFile()
      } catch {
        return false
      }
    })
    .map(d => `packages/${d}`)
}

/** Fichiers .ts d'un dossier, récursivement. */
function tsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...tsFiles(p))
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

describe('numéro de version', () => {
  it('est un numéro semver x.y.z', () => {
    expect(MEMORIA_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('package.json racine et de chaque paquet : même numéro', () => {
    const pkgs = ['', ...workspacePackages()]
    expect(pkgs.length).toBeGreaterThanOrEqual(7)
    const versions = Object.fromEntries(pkgs.map(p => [p || '.', readJson(join(p, 'package.json'))['version']]))
    expect(versions).toEqual(Object.fromEntries(pkgs.map(p => [p || '.', MEMORIA_VERSION])))
  })

  it('package-lock.json : racine et chaque paquet de l’espace de travail', () => {
    const lock = readJson('package-lock.json') as { version: string; packages: Record<string, { version?: string }> }
    expect(lock.version).toBe(MEMORIA_VERSION)
    expect(lock.packages['']?.version).toBe(MEMORIA_VERSION)
    for (const p of workspacePackages()) {
      expect(lock.packages[p]?.version, p).toBe(MEMORIA_VERSION)
    }
  })

  it('plugin OpenClaw (openclaw.plugin.json)', () => {
    expect(readJson('packages/adapter-openclaw/openclaw.plugin.json')['version']).toBe(MEMORIA_VERSION)
  })

  it('app de bureau : tauri.conf.json, Cargo.toml et Cargo.lock', () => {
    expect(readJson('apps/desktop/src-tauri/tauri.conf.json')['version']).toBe(MEMORIA_VERSION)
    const toml = readFileSync(join(REPO, 'apps/desktop/src-tauri/Cargo.toml'), 'utf8')
    const pkgBlock = toml.split(/^\[/m).find(b => b.startsWith('package]'))
    expect(pkgBlock).toBeDefined()
    expect(pkgBlock!.match(/^version\s*=\s*"([^"]+)"/m)?.[1]).toBe(MEMORIA_VERSION)
    const lock = readFileSync(join(REPO, 'apps/desktop/src-tauri/Cargo.lock'), 'utf8')
    expect(lock.match(/name = "memoria-desktop"\nversion = "([^"]+)"/)?.[1]).toBe(MEMORIA_VERSION)
  })

  it('aucun autre numéro écrit en dur dans le code des paquets', () => {
    // Une constante `…VERSION = '0.1.0'` ou un `version: '0.1.0'` recopié à
    // la main, c'est exactement ce qui affichait 0.1.0 partout.
    const literal = /(?:VERSION\s*=|version\s*:)\s*['"]\d+\.\d+\.\d+['"]/
    const offenders: string[] = []
    for (const pkg of workspacePackages()) {
      let files: string[]
      try {
        files = tsFiles(join(REPO, pkg, 'src'))
      } catch {
        continue
      }
      for (const f of files) {
        const rel = relative(REPO, f)
        if (rel === join('packages', 'core', 'src', 'version.ts')) continue
        readFileSync(f, 'utf8')
          .split('\n')
          .forEach((line, i) => {
            if (literal.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`)
          })
      }
    }
    expect(offenders).toEqual([])
  })
})
