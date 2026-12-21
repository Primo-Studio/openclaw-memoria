/**
 * Les scripts shell trouvent le dossier des données comme Memoria : config.toml,
 * puis MEMORIA_HOME, puis le défaut. Ils l'avaient en dur, et restaient sur
 * l'ancien dossier après un `memoria move`.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { moveStorage, resolveStorageRoot, saveConfigFile } from '@memoria/core'

const script = (name: string): string => fileURLToPath(new URL(`../../../scripts/${name}`, import.meta.url))
const functionOf = (name: string): string => /^memoria_data_dir\(\) \{\n[\s\S]*?^\}\n/m.exec(readFileSync(script(name), 'utf8'))![0]

let home: string
let cfg: string
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'memoria-datadir-')))
  mkdirSync(join(home, '.memoria'))
  cfg = join(home, '.memoria', 'config.toml')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function dataDir(env: Record<string, string> = {}): string {
  const res = spawnSync('sh', ['-eu', '-c', `${functionOf('install-memoria.sh')}\nmemoria_data_dir`], {
    env: { HOME: home, PATH: '/usr/bin:/bin', ...env },
    encoding: 'utf8',
  })
  expect(res.stderr).toBe('')
  return res.stdout
}

describe('dossier des données dans les scripts', () => {
  it('même fonction dans les trois scripts', () => {
    expect(functionOf('auto-import.sh')).toBe(functionOf('install-memoria.sh'))
    expect(functionOf('watchdog.sh')).toBe(functionOf('install-memoria.sh'))
  })

  it('même réponse que Memoria : défaut, MEMORIA_HOME, config.toml, chemins difficiles', () => {
    expect(dataDir()).toBe(join(home, '.memoria', 'data'))
    expect(dataDir({ MEMORIA_HOME: '/choisi' })).toBe('/choisi')
    for (const path of ['/Volumes/Mon Disque/mémoire', '/a "b"/c', '/a\\b', "/l'été/$HOME & co"]) {
      saveConfigFile({ llm: { profile: 'x' }, storage_path: path, enabled: true }, cfg)
      expect(dataDir({ MEMORIA_HOME: '/choisi' })).toBe(path)
      expect(resolveStorageRoot({ configPath: cfg }).storageRoot).toBe(path)
    }
    writeFileSync(cfg, "enabled = true\n  storage_path = '/entre apostrophes'\n")
    expect(dataDir()).toBe('/entre apostrophes')
    writeFileSync(cfg, 'storage_path = "/x/y" # note\n')
    expect(dataDir()).toBe('/x/y')
    writeFileSync(cfg, 'storage_path = "~/Memoire"\n')
    expect(dataDir()).toBe(join(home, 'Memoire'))
    // Clé d'une section : ce n'est pas la nôtre.
    writeFileSync(cfg, '[autre]\nstorage_path = "/piege"\n')
    expect(dataDir()).toBe(join(home, '.memoria', 'data'))
  })

  it('après un déplacement, l’import automatique vise le nouveau dossier', () => {
    const from = join(home, '.memoria', 'data')
    const to = join(home, 'ailleurs', 'memoria')
    mkdirSync(from)
    const check = (): string =>
      spawnSync('/bin/bash', [script('auto-import.sh'), '--check'], {
        env: { HOME: home, PATH: '/usr/bin:/bin', MEMORIA_NODE: process.execPath },
        encoding: 'utf8',
      }).stdout
    expect(check()).toContain(`données : ${from}`)
    moveStorage({ from, to, configPath: cfg })
    expect(check()).toContain(`données : ${to}`)
  })
})
