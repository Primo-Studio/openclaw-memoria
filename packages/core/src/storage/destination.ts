/**
 * Un dossier peut-il recevoir les données de Memoria ?
 *
 * SQLite a besoin de verrous et d'écritures ordonnées, que ni un partage réseau
 * ni un dossier synchronisé (iCloud Drive, Dropbox…) ne garantissent : la base
 * peut y être corrompue. `isOnNetworkVolume` ne suffit pas ici : prudente, elle
 * range TOUT ce qui vit sous /Volumes avec le réseau, donc aussi la clé USB que
 * l'écran Réglages propose. On lit donc le vrai type du point de montage.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { isOnNetworkVolume } from './network-guard.js'

export type DestinationRisk = 'network' | 'cloud' | 'missing-volume'

/** Sondes injectables : les tests ne dépendent ni du Mac ni de ses volumes. */
export interface DestinationProbe {
  platform: string
  home: string
  /** Sortie de `mount` (macOS) ; null si illisible. */
  mounts(): string | null
}

const REAL_PROBE: DestinationProbe = {
  platform: platform(),
  home: homedir(),
  mounts: () => {
    try {
      return execFileSync('/sbin/mount', [], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      return null
    }
  },
}

const NETWORK_FS = /^(smbfs|nfs|afpfs|webdav|cifs|ftp|macfuse|osxfuse|fusefs.*)$/i

/** `a` est-il `b`, ou un dossier à l'intérieur de `b` ? */
export function isInside(a: string, b: string): boolean {
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
}

/**
 * Chemin réel d'un dossier qui n'existe peut-être pas encore : liens résolus sur
 * la partie existante. Sans cela, un lien vers iCloud ou vers l'ancien dossier
 * passerait les contrôles.
 */
export function realDestination(path: string): string {
  let dir = resolve(path)
  const rest: string[] = []
  while (!existsSync(dir) && dirname(dir) !== dir) {
    rest.unshift(basename(dir))
    dir = dirname(dir)
  }
  try {
    return join(realpathSync(dir), ...rest)
  } catch {
    return resolve(path)
  }
}

/** Type du système de fichiers du point de montage le plus proche, d'après `mount` (macOS). */
function mountType(path: string, mounts: string): string | null {
  let best: { point: string; type: string } | null = null
  for (const line of mounts.split('\n')) {
    const m = /^.* on (\/.*) \(([^,)]+)/.exec(line)
    if (m && isInside(path, m[1]!) && (best === null || m[1]!.length > best.point.length)) best = { point: m[1]!, type: m[2]! }
  }
  return best?.type ?? null
}

/** Danger d'une destination pour les bases, null si elle convient. */
export function destinationRisk(path: string, probe: DestinationProbe = REAL_PROBE): DestinationRisk | null {
  const p = realDestination(path)
  if (isInside(p, join(probe.home, 'Library', 'Mobile Documents'))) return 'cloud'
  if (isInside(p, join(probe.home, 'Library', 'CloudStorage'))) return 'cloud'
  if (p.split(sep).includes('Dropbox')) return 'cloud'
  if (probe.platform !== 'darwin') return isOnNetworkVolume(p) ? 'network' : null
  const type = mountType(p, probe.mounts() ?? '')
  if (type !== null && NETWORK_FS.test(type)) return 'network'
  // /Volumes/<nom> sans rien de monté : disque débranché, ou nom mal tapé.
  if (/^\/Volumes\/[^/]+/.test(p) && !existsSync(p.split(sep).slice(0, 3).join(sep))) return 'missing-volume'
  return null
}

/** Phrase pour l'utilisateur : ce qui ne va pas, et quoi faire. */
export function destinationRiskMessage(risk: DestinationRisk, path: string): string {
  if (risk === 'cloud') {
    return `${path} est dans un dossier synchronisé (iCloud Drive, Dropbox…) : la synchronisation peut abîmer les bases. Choisis un dossier local.`
  }
  if (risk === 'network') {
    return `${path} est sur un volume réseau : les bases peuvent y être abîmées. Choisis un disque de cette machine ou un disque branché en USB.`
  }
  return `le disque de ${path} n’est pas branché, ou son nom est différent (voir le dossier /Volumes).`
}
