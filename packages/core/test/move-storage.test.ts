/**
 * Déplacer les données sans jamais les perdre : destinations refusées, copie
 * entre deux disques (EXDEV simulé), échec à chaque étape, et renvoi de
 * l'ancien dossier vers le nouveau pour les agents qui l'ont gardé en mémoire.
 */
import { homedir } from 'node:os'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildPlist, plistWithStorageRoot, storageRootFromPlist } from '../src/control/autostart.js'
import { loadConfigFile, MoveStuckError, moveStorage, resolveStorageRoot, saveConfigFile } from '../src/index.js'
import { destinationRisk, type DestinationProbe } from '../src/storage/destination.js'

let dir: string
let from: string
let to: string
let configPath: string

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'memoria-move-storage-')))
  from = join(dir, 'data')
  to = join(dir, 'disque', 'memoria')
  configPath = join(dir, 'config.toml')
  mkdirSync(join(from, 'secrets'), { recursive: true })
  writeFileSync(join(from, 'registry.sqlite'), 'registre')
  writeFileSync(join(from, 'secrets', 'coffre'), 'secret', { mode: 0o600 })
  writeFileSync(join(from, 'daemon.lock'), '1')
  saveConfigFile({ storage_path: from, enabled: true, triage: { suivi_jours: 60 } }, configPath)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const otherDisk = {
  rename: (): void => {
    throw Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' })
  },
}
const intact = (): void => {
  expect(readFileSync(join(from, 'registry.sqlite'), 'utf8')).toBe('registre')
  expect(readFileSync(join(from, 'secrets', 'coffre'), 'utf8')).toBe('secret')
  expect(loadConfigFile(configPath).storage_path).toBe(from)
  expect(loadConfigFile(configPath).previous_storage_paths).toBeUndefined()
}

describe('moveStorage', () => {
  it('autre disque : copie vérifiée, droits gardés, fichiers du daemon laissés, ancien dossier retiré', () => {
    expect(moveStorage({ from, to, configPath, ops: otherDisk })).toEqual({ from, to })
    expect(existsSync(from)).toBe(false)
    expect(readFileSync(join(to, 'registry.sqlite'), 'utf8')).toBe('registre')
    expect(statSync(join(to, 'secrets', 'coffre')).mode & 0o777).toBe(0o600)
    expect(existsSync(join(to, 'daemon.lock'))).toBe(false)
    expect(loadConfigFile(configPath)).toMatchObject({ storage_path: to, previous_storage_paths: [from], triage: { suivi_jours: 60 } })
  })

  it('copie qui échoue en route : source intacte, copie partielle retirée', () => {
    const copy = (_: string, dest: string): void => {
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, 'registry.sqlite'), 'reg')
      throw new Error('ENOSPC: plus de place')
    }
    expect(() => moveStorage({ from, to, configPath, ops: { ...otherDisk, copy } })).toThrow(/plus de place.*Rien n’a changé/)
    intact()
    expect(existsSync(to)).toBe(false)
  })

  it('copie incomplète sans erreur : vue par la vérification, rien n’est retiré', () => {
    const copy = (_: string, dest: string): void => {
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, 'registry.sqlite'), 'registre')
    }
    expect(() => moveStorage({ from, to, configPath, ops: { ...otherDisk, copy } })).toThrow(/copie incomplète/)
    intact()
  })

  it('config.toml impossible à écrire : le renommage est annulé', () => {
    // Un dossier à la place du fichier : lecture et écriture échouent.
    const bad = join(dir, 'config-dossier')
    mkdirSync(bad)
    expect(() => moveStorage({ from, to, configPath: bad })).toThrow()
    intact()
    expect(existsSync(to)).toBe(false)
  })

  it('erreur autre que « autre disque » : remontée telle quelle, sans copie', () => {
    const rename = (): void => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    }
    expect(() => moveStorage({ from, to, configPath, ops: { rename } })).toThrow('EACCES')
    intact()
  })

  it('ancien dossier impossible à retirer : déplacement réussi, restes signalés, et le nouveau dossier fait foi', () => {
    let calls = 0
    const remove = (path: string): void => {
      calls++ // 1 : le registre ; 2 : le dossier
      if (calls > 1) throw new Error('EPERM')
      rmSync(path, { force: true })
    }
    expect(moveStorage({ from, to, configPath, ops: { ...otherDisk, remove } }).leftover).toBe(from)
    expect(existsSync(from)).toBe(true)
    expect(resolveStorageRoot({ storageRoot: from, configPath }).storageRoot).toBe(to)
  })

  it('ancien registre impossible à retirer : tout est annulé (sinon d’anciens agents y écriraient encore)', () => {
    const remove = (): void => {
      throw new Error('EPERM')
    }
    expect(() => moveStorage({ from, to, configPath, ops: { ...otherDisk, remove } })).toThrow(/EPERM.*Rien n’a changé/)
    intact()
    expect(existsSync(to)).toBe(false)
  })

  it('disque exFAT (« ._nom » en plus) et journal qui grossit pendant la copie : ce ne sont pas des erreurs', () => {
    writeFileSync(join(from, 'daemon.log'), 'a')
    const copy = (src: string, dest: string): void => {
      cpSync(src, dest, { recursive: true, filter: s => !s.endsWith('daemon.lock') })
      writeFileSync(join(dest, '._registry.sqlite'), 'attributs')
      appendFileSync(join(src, 'daemon.log'), 'un agent a cherché sa mémoire')
    }
    expect(moveStorage({ from, to, configPath, ops: { ...otherDisk, copy } })).toEqual({ from, to })
  })

  it('copie abandonnée par un essai précédent : reprise de zéro', () => {
    mkdirSync(`${to}.memoria-partiel`, { recursive: true })
    writeFileSync(join(`${to}.memoria-partiel`, 'reste'), 'x')
    moveStorage({ from, to, configPath, ops: otherDisk })
    expect(existsSync(join(to, 'reste'))).toBe(false)
    expect(existsSync(`${to}.memoria-partiel`)).toBe(false)
  })

  it('refus juste avant la bascule : config.toml et données intacts, renommage comme copie', () => {
    const beforeSwitch = (): void => {
      expect(loadConfigFile(configPath).storage_path).toBe(from)
      throw new Error('verrou pris')
    }
    for (const ops of [{}, otherDisk]) {
      expect(() => moveStorage({ from, to, configPath, beforeSwitch, ops })).toThrow('verrou pris')
      intact()
      expect(existsSync(to)).toBe(false)
    }
  })

  it('retour en arrière impossible : dit où sont les données, avec une erreur à part (ne rien relancer)', () => {
    let calls = 0
    const rename = (a: string, b: string): void => {
      if (++calls > 1) throw new Error('EIO')
      renameSync(a, b)
    }
    const beforeSwitch = (): void => {
      throw new Error('panne')
    }
    let err: unknown
    try {
      moveStorage({ from, to, configPath, beforeSwitch, ops: { rename } })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(MoveStuckError)
    expect((err as Error).message).toContain(`Tes données sont dans ${to}`)
  })

  it('« ~ » entre guillemets est développé, une destination qui est un lien est refusée', () => {
    expect(resolveStorageRoot({ configPath: join(dir, 'absent.toml'), env: { MEMORIA_HOME: '~/Memoire' } }).storageRoot).toBe(join(homedir(), 'Memoire'))
    mkdirSync(join(dir, 'vide'))
    symlinkSync(join(dir, 'vide'), join(dir, 'lien-vide'))
    expect(() => moveStorage({ from, to: join(dir, 'lien-vide'), configPath })).toThrow(/est un lien/)
    intact()
  })

  it('dossier de données qui est un lien : les données bougent, pas le lien', () => {
    const link = join(dir, 'lien')
    symlinkSync(from, link)
    saveConfigFile({ storage_path: link }, configPath)
    moveStorage({ to, configPath })
    expect(statSync(to).isDirectory()).toBe(true)
    expect(readFileSync(join(to, 'registry.sqlite'), 'utf8')).toBe('registre')
    expect(existsSync(link)).toBe(false)
    expect(existsSync(from)).toBe(false)
  })

  it('refuse un dossier à l’intérieur du dossier actuel, même par un lien, sans rien créer', () => {
    expect(() => moveStorage({ from, to: join(from, 'ici', 'memoria'), configPath })).toThrow(/à l’intérieur/)
    symlinkSync(from, join(dir, 'detour'))
    expect(() => moveStorage({ from, to: join(dir, 'detour', 'x'), configPath })).toThrow(/à l’intérieur/)
    expect(existsSync(join(from, 'ici'))).toBe(false)
    intact()
  })

  it('refuse un dossier synchronisé', () => {
    expect(() => moveStorage({ from, to: join(dir, 'Dropbox', 'memoria'), configPath })).toThrow(/synchronisé/)
    intact()
  })
})

describe('ancien dossier → nouveau dossier', () => {
  it('un agent qui a gardé l’ancien chemin est mené au nouveau, après un ou deux déplacements', () => {
    const third = join(dir, 'troisieme')
    moveStorage({ from, to, configPath })
    expect(resolveStorageRoot({ storageRoot: from, configPath }).storageRoot).toBe(to)
    moveStorage({ to: third, configPath })
    expect(resolveStorageRoot({ storageRoot: from, configPath }).storageRoot).toBe(third)
    expect(resolveStorageRoot({ storageRoot: to, configPath }).storageRoot).toBe(third)
  })

  it('retour au premier dossier : il redevient le bon', () => {
    moveStorage({ from, to, configPath })
    moveStorage({ to: from, configPath })
    expect(loadConfigFile(configPath).previous_storage_paths).toEqual([to])
    expect(resolveStorageRoot({ storageRoot: to, configPath }).storageRoot).toBe(from)
  })

  it('des données remises à la main dans l’ancien dossier restent joignables, et un dossier inconnu n’est pas renvoyé', () => {
    moveStorage({ from, to, configPath })
    mkdirSync(from)
    writeFileSync(join(from, 'registry.sqlite'), 'copie')
    expect(resolveStorageRoot({ storageRoot: from, configPath }).storageRoot).toBe(from)
    expect(resolveStorageRoot({ storageRoot: join(dir, 'autre'), configPath }).storageRoot).toBe(join(dir, 'autre'))
  })
})

describe('destinationRisk (macOS)', () => {
  const probe: DestinationProbe = {
    platform: 'darwin',
    home: '/Users/alice',
    mounts: () =>
      [
        '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
        '//alice@serveur/Partage on /Volumes/Partage (smbfs, nodev, nosuid)',
        '/dev/disk9s1 on /Users/alice/cle (exfat, local, nodev)',
        'serveur:/export on /Users/alice/nfs (nfs, nodev)',
      ].join('\n'),
  }
  it('réseau et nuage refusés, disque local et disque externe acceptés, disque absent signalé', () => {
    expect(destinationRisk('/Users/alice/nfs/memoria', probe)).toBe('network')
    expect(destinationRisk('/Volumes/Partage/memoria', probe)).toBe('network')
    expect(destinationRisk('/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/m', probe)).toBe('cloud')
    expect(destinationRisk('/Users/alice/Library/CloudStorage/Fournisseur/m', probe)).toBe('cloud')
    expect(destinationRisk('/Users/alice/cle/memoria', probe)).toBeNull()
    expect(destinationRisk('/Users/alice/memoria', probe)).toBeNull()
    expect(destinationRisk('/Volumes/disque-inexistant-xyz/memoria', probe)).toBe('missing-volume')
  })
})

describe('plistWithStorageRoot', () => {
  it('change le dossier et le dossier de travail, garde tout le reste', () => {
    const args = (root: string): string[] => ['/opt/node', '/repo/bin.js', '--storage-root', root, '--config', '/autre.toml']
    const spec = { label: 'l', path: '/chemin/a/moi', logDir: '/logs' }
    const target = '/Volumes/R&D $1/mémoire'
    const next = plistWithStorageRoot(buildPlist({ ...spec, programArguments: args('/a'), workingDirectory: '/a' }), target)
    expect(storageRootFromPlist(next)).toBe(target)
    expect(next).toBe(buildPlist({ ...spec, programArguments: args(target), workingDirectory: homedir() }))
  })
})
