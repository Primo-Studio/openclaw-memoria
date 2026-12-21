/**
 * `memoria move` : le service suit les données. launchd et daemon SIMULÉS
 * (fonctions injectées) : l'étiquette launchd est la même pour tous les
 * dossiers, un vrai appel arrêterait le service de la machine.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MoveStuckError, loadConfigFile, moveStorage, saveConfigFile } from '@memoria/core'
import { acquireLock, writeDaemonState, type DaemonState } from '@memoria/daemon'
import { MoveCommand, buildCli } from '../src/index.js'

let dir: string
let from: string
let to: string
let cfg: string
let calls: string[]

const state = (pid: number): DaemonState => ({ daemon_id: 'd', port: 4242, admin_token: 't', pid, started_at: '' })

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'memoria-move-cmd-')))
  from = join(dir, 'data')
  to = join(dir, 'nouveau')
  cfg = join(dir, 'config.toml')
  calls = []
  mkdirSync(from)
  writeFileSync(join(from, 'registry.sqlite'), 'registre')
  saveConfigFile({ storage_path: from }, cfg)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function move(setup: (cmd: MoveCommand) => void = () => {}, dest = to): Promise<{ code: number; out: string; err: string }> {
  const cmd = buildCli().process(['move', '--to', dest, '--config', cfg]) as MoveCommand
  cmd.autostartRootFn = () => null
  cmd.unloadAutostartFn = () => {
    calls.push('unload')
    return true
  }
  cmd.retargetAutostartFn = root => void calls.push(`retarget:${root}`)
  cmd.stopDaemonFn = async () => {
    calls.push('stop')
    return true
  }
  cmd.ensureDaemonFn = async opts => {
    calls.push(`start:${opts?.storageRoot}`)
    return state(1)
  }
  cmd.waitForDaemonFn = async root => {
    calls.push(`wait:${root}`)
    return state(1)
  }
  setup(cmd)
  let out = ''
  let err = ''
  const stdout = new PassThrough().on('data', c => (out += String(c)))
  const stderr = new PassThrough().on('data', c => (err += String(c)))
  const code = await buildCli().run(cmd, { stdin: new PassThrough(), stdout, stderr })
  return { code, out, err }
}

describe('memoria move', () => {
  it('service launchd : arrêté, déchargé, déplacé, puis rechargé sur le NOUVEAU dossier', async () => {
    writeDaemonState(from, state(process.pid))
    const r = await move(cmd => {
      cmd.autostartRootFn = () => from
      const real = cmd.moveStorageFn
      cmd.moveStorageFn = opts => {
        calls.push('move')
        // Verrou tenu pendant le déplacement : aucun agent ne peut relancer un daemon ici.
        expect(acquireLock(from)).toBeNull()
        return real(opts)
      }
    })
    expect(r).toMatchObject({ code: 0, err: '' })
    expect(calls).toEqual(['stop', 'unload', 'move', `retarget:${to}`, `wait:${to}`])
    expect(r.out).toContain('Memoria tourne au nouvel emplacement')
    expect(loadConfigFile(cfg).storage_path).toBe(to)
    expect(existsSync(from)).toBe(false)
    expect(existsSync(join(to, 'daemon.lock'))).toBe(false)
    expect(existsSync(join(to, 'daemon.json'))).toBe(false)
  })

  it('daemon lancé à la main : relancé au nouvel endroit ; launchd d’un autre dossier jamais touché, mais signalé', async () => {
    writeDaemonState(from, state(process.pid))
    const r = await move(cmd => (cmd.autostartRootFn = () => '/ailleurs'))
    expect(r.code).toBe(0)
    expect(calls).toEqual(['stop', `start:${to}`])
    expect(r.out).toContain('vise un autre dossier (/ailleurs)')
  })

  it('Memoria arrêté : déplacé, pas démarré', async () => {
    const r = await move()
    expect(r.code).toBe(0)
    expect(calls).toEqual([])
    expect(r.out).toContain('memoria start')
  })

  it('destination refusée : le service n’est même pas arrêté', async () => {
    writeDaemonState(from, state(process.pid))
    for (const dest of [join(from, 'dedans'), join(dir, 'Dropbox', 'm'), from]) {
      expect((await move(undefined, dest)).code).toBe(1)
    }
    expect(calls).toEqual([])
  })

  it('déplacement qui échoue : le service repart sur l’ANCIEN dossier, verrou rendu', async () => {
    writeDaemonState(from, state(process.pid))
    const r = await move(cmd => {
      cmd.autostartRootFn = () => from
      cmd.moveStorageFn = () => {
        throw new Error('plus de place')
      }
      cmd.retargetAutostartFn = root => {
        expect(existsSync(join(from, 'daemon.lock'))).toBe(false)
        calls.push(`retarget:${root}`)
      }
    })
    expect(r.code).toBe(1)
    expect(r.err).toContain('plus de place')
    expect(calls).toEqual(['stop', 'unload', `retarget:${from}`, `wait:${from}`])
    expect(readFileSync(join(from, 'registry.sqlite'), 'utf8')).toBe('registre')
  })

  it('daemon qui ne s’arrête pas, ou launchd qui ne lâche pas : rien ne bouge', async () => {
    writeDaemonState(from, state(process.pid))
    expect((await move(cmd => (cmd.stopDaemonFn = async () => false))).code).toBe(1)
    expect(calls).toEqual([])
    const r = await move(cmd => {
      cmd.autostartRootFn = () => from
      cmd.unloadAutostartFn = () => false
    })
    expect(r.code).toBe(1)
    expect(calls).toEqual(['stop', `retarget:${from}`, `wait:${from}`])
    expect(existsSync(to)).toBe(false)
  })

  it('autre disque : le verrou du NOUVEAU dossier est tenu dès que config.toml le désigne, jusqu’à la relance', async () => {
    let checked = false
    const r = await move(cmd => {
      cmd.autostartRootFn = () => from
      cmd.moveStorageFn = opts =>
        moveStorage({
          ...opts,
          ops: {
            rename: () => {
              throw Object.assign(new Error('autre disque'), { code: 'EXDEV' })
            },
            // Pendant le retrait de l'ancien dossier, un agent est déjà mené au nouveau.
            remove: path => {
              expect(loadConfigFile(cfg).storage_path).toBe(to)
              expect(acquireLock(to)).toBeNull()
              checked = true
              rmSync(path, { recursive: true, force: true })
            },
          },
        })
      cmd.retargetAutostartFn = root => {
        expect(existsSync(join(root, 'daemon.lock'))).toBe(false)
        calls.push(`retarget:${root}`)
      }
    })
    expect(r).toMatchObject({ code: 0, err: '' })
    expect(checked).toBe(true)
    expect(calls).toEqual(['unload', `retarget:${to}`, `wait:${to}`])
  })

  it('données égarées en route : rien n’est relancé (ce serait une mémoire vide)', async () => {
    const r = await move(cmd => {
      cmd.autostartRootFn = () => from
      cmd.moveStorageFn = () => {
        throw new MoveStuckError('retour impossible')
      }
    })
    expect(r.code).toBe(1)
    expect(calls).toEqual(['unload'])
  })

  it('un autre daemon a pris le verrou : rien ne bouge', async () => {
    const release = acquireLock(from)!
    const r = await move()
    release()
    expect(r.code).toBe(1)
    expect(r.err).toContain('vient de démarrer')
    expect(existsSync(to)).toBe(false)
  })

  it('données déplacées mais service qui ne répond pas : le dit, sans prétendre à un retour en arrière', async () => {
    const r = await move(cmd => {
      cmd.autostartRootFn = () => from
      cmd.waitForDaemonFn = async () => null
    })
    expect(r.code).toBe(1)
    expect(r.err).toContain(`les données sont bien dans ${to}`)
    expect(calls).toEqual(['unload', `retarget:${to}`])
  })
})
