/**
 * Commandes de contrôle (spec §2.1, panneau Réglages) :
 *  - `memoria enable` / `memoria disable` : kill-switch global (pause Memoria).
 *  - `memoria autostart [on|off]`         : lancement auto au login (launchd).
 *  - `memoria move --to <chemin>`         : déplace TOUTE la mémoire (clé USB).
 *
 * Toutes passent par le daemon vivant quand il existe ; `move` exige au
 * contraire un daemon ARRÊTÉ (les DB ne peuvent être déplacées ouvertes) et
 * l'arrête lui-même proprement avant de bouger les fichiers.
 */
import { Command, Option } from 'clipanion/lib/advanced/index.js'
import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import {
  autostartStatus,
  autostartStorageRoot,
  checkMove,
  disableAutostart,
  enableAutostart,
  MoveStuckError,
  moveStorage,
  resolveAbs,
  retargetAutostart,
  setEnabled,
  storagePaths,
  unloadAutostart,
} from '@memoria/core'
import {
  acquireLock,
  currentVersion,
  daemonLooksAlive,
  daemonProgramArguments,
  ensureDaemon,
  lockHolderPid,
  pullAndBuild,
  scheduleRestart,
  waitForDaemon,
  waitForExit,
} from '@memoria/daemon'
import { fail, findAliveDaemon, resolveCommon } from '../index.js'

export class EnableCommand extends Command {
  static override paths = [['enable']]
  static override usage = Command.Usage({ description: 'Réactive Memoria (lève la pause : capture et recall reprennent).' })
  storageRoot = Option.String('--storage-root', { description: 'Racine du stockage' })
  config = Option.String('--config', { description: 'Fichier de découverte' })

  override async execute(): Promise<number> {
    const opts = { storageRoot: this.storageRoot, configPath: this.config }
    try {
      const daemon = await findAliveDaemon(opts)
      if (daemon) await daemon.client.setEnabled(true)
      else setEnabled(true, resolveCommon(opts).configPath)
      this.context.stdout.write('✓ Memoria activé.\n')
      return 0
    } catch (err) {
      return fail(this.context.stderr, `enable : ${(err as Error).message}`)
    }
  }
}

export class DisableCommand extends Command {
  static override paths = [['disable']]
  static override usage = Command.Usage({
    description: 'Met Memoria en pause : le daemon reste joignable mais ne lit ni n’écrit plus de mémoire.',
  })
  storageRoot = Option.String('--storage-root', { description: 'Racine du stockage' })
  config = Option.String('--config', { description: 'Fichier de découverte' })

  override async execute(): Promise<number> {
    const opts = { storageRoot: this.storageRoot, configPath: this.config }
    try {
      const daemon = await findAliveDaemon(opts)
      if (daemon) await daemon.client.setEnabled(false)
      else setEnabled(false, resolveCommon(opts).configPath)
      this.context.stdout.write('✓ Memoria en pause (capture et recall suspendus). « memoria enable » pour reprendre.\n')
      return 0
    } catch (err) {
      return fail(this.context.stderr, `disable : ${(err as Error).message}`)
    }
  }
}

/** Arrêt propre d'un daemon par pid : SIGTERM puis attente de la mort (≤ 5 s). */
async function stopDaemonPid(pid: number, timeoutMs = 5_000): Promise<boolean> {
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return true // déjà mort
  }
  return waitForExit(pid, timeoutMs)
}

/**
 * `memoria autostart on|off` orchestre la PASSATION entre un daemon direct
 * (`memoria start`) et le service launchd. Le bug d'origine (27/08) :
 * « autostart on » faisait bootstrap pendant qu'un daemon direct tenait
 * daemon.lock → l'instance launchd mourait sur le verrou et KeepAlive la
 * relançait toutes les ~10 s, indéfiniment (memoria.err.log rempli, mémoire
 * indisponible), pendant que la CLI affichait ✓. Et « autostart off » tuait
 * le daemon launchd (bootout) en annonçant seulement « retiré » : plus aucun
 * daemon, sans le dire.
 */
export class AutostartCommand extends Command {
  static override paths = [['autostart']]
  static override usage = Command.Usage({
    description: 'Lancement automatique au login (launchd). « on » installe, « off » retire, sans argument affiche l’état.',
  })
  mode = Option.String({ required: false })
  storageRoot = Option.String('--storage-root', { description: 'Racine du stockage' })
  config = Option.String('--config', { description: 'Fichier de découverte' })

  /** Injectables pour les tests : launchd, daemon et attentes simulés — jamais le vrai launchctl. */
  autostartStatusFn: typeof autostartStatus = () => autostartStatus()
  enableAutostartFn: typeof enableAutostart = enableAutostart
  disableAutostartFn: () => ReturnType<typeof disableAutostart> = () => disableAutostart()
  findAliveDaemonFn: typeof findAliveDaemon = findAliveDaemon
  ensureDaemonFn: typeof ensureDaemon = ensureDaemon
  stopDaemonFn: (pid: number) => Promise<boolean> = stopDaemonPid
  waitForDaemonFn: typeof waitForDaemon = waitForDaemon
  waitForExitFn: typeof waitForExit = waitForExit
  /** Délai d'attente du daemon launchd après bootstrap. */
  startTimeoutMs = 15_000

  override async execute(): Promise<number> {
    const out = this.context.stdout
    const opts = { storageRoot: this.storageRoot, configPath: this.config }
    try {
      if (this.mode === undefined) return this.showStatus()
      if (this.mode === 'on') return await this.turnOn(opts)
      if (this.mode === 'off') return await this.turnOff(opts)
      return fail(this.context.stderr, `autostart : argument « ${this.mode} » inconnu (attendu : on | off | rien).`)
    } catch (err) {
      return fail(this.context.stderr, `autostart : ${(err as Error).message}`)
    }
  }

  private showStatus(): number {
    const out = this.context.stdout
    const s = this.autostartStatusFn()
    if (!s.supported) {
      out.write('Lancement auto : non pris en charge sur cette plateforme (macOS uniquement).\n')
      return 0
    }
    // « chargé » ≠ « en marche » : on dit ce que launchd sait vraiment (pid,
    // relances) — un service chargé dont le process est mort ou qui boucle
    // n'est PAS une bonne nouvelle.
    let state = s.installed ? 'installé' : 'absent'
    if (s.loaded) state += s.running ? ` (en marche, pid ${s.pid ?? '?'})` : ' (chargé mais ARRÊTÉ — « memoria start » le relance)'
    out.write(`Lancement auto : ${state}\n  plist : ${s.plistPath}\n`)
    if (s.loaded && (s.runs ?? 0) > 3 && s.last_exit_code !== null && s.last_exit_code !== 0) {
      out.write(`⚠ ${s.runs} relances par launchd, dernier code de sortie ${s.last_exit_code} — le service boucle. Voir ~/Library/Logs/memoria.err.log\n`)
    }
    return 0
  }

  private async turnOn(opts: { storageRoot?: string; configPath?: string }): Promise<number> {
    const out = this.context.stdout
    const { storageRoot, configPath } = resolveCommon(opts)
    const alive = await this.findAliveDaemonFn(opts)
    if (alive) {
      const health = await alive.client.health()
      if (health?.supervisor === 'launchd') {
        // Déjà sous launchd : recharger le service tuerait le daemon pour rien.
        out.write(`✓ Lancement auto déjà actif — daemon sous launchd (pid ${alive.state.pid}, 127.0.0.1:${alive.state.port}).\n`)
        return 0
      }
      // Un daemon DIRECT tient le verrou : launchd ne pourrait pas démarrer le
      // sien. On l'arrête d'abord, proprement, et on attend sa mort.
      out.write(`Arrêt du daemon direct (pid ${alive.state.pid}) — launchd va le reprendre…\n`)
      if (!(await this.stopDaemonFn(alive.state.pid))) {
        return fail(this.context.stderr, `autostart : le daemon (pid ${alive.state.pid}) ne s’est pas arrêté — réessaie après « memoria stop ».`)
      }
    }
    const s = this.enableAutostartFn({
      programArguments: daemonProgramArguments(storageRoot, configPath),
      // Pas le dossier des données : sur un disque externe pas encore monté,
      // launchd ne pourrait pas lancer le service (voir plistWithStorageRoot).
      workingDirectory: homedir(),
    })
    // `enableAutostart` lève si le chargement n'a pas pris, mais on ne
    // réaffirme un succès que sur l'état RÉEL : un ✓ affiché pendant que le
    // daemon est à terre est pire qu'une erreur.
    if (!s.loaded) {
      return fail(
        this.context.stderr,
        `autostart : plist écrit (${s.plistPath}) mais le service n’est pas chargé — le daemon ne tourne pas. ` +
          'Réessaie, ou : launchctl bootstrap gui/$(id -u) ' + s.plistPath,
      )
    }
    // Chargé ≠ en marche : le ✓ attend que le daemon launchd RÉPONDE.
    const state = await this.waitForDaemonFn(storageRoot, this.startTimeoutMs)
    if (!state) {
      return fail(
        this.context.stderr,
        `autostart : service chargé mais le daemon ne répond pas après ${Math.round(this.startTimeoutMs / 1000)} s — voir ~/Library/Logs/memoria.err.log (et « memoria doctor »).`,
      )
    }
    out.write(`✓ Lancement auto installé et chargé — daemon sous launchd (pid ${state.pid}, 127.0.0.1:${state.port}), relancé à chaque login.\n  plist : ${s.plistPath}\n`)
    return 0
  }

  private async turnOff(opts: { storageRoot?: string; configPath?: string }): Promise<number> {
    const out = this.context.stdout
    const { storageRoot, configPath } = resolveCommon(opts)
    const alive = await this.findAliveDaemonFn(opts)
    const health = alive ? await alive.client.health() : null
    const wasLaunchd = alive !== null && health?.supervisor === 'launchd'
    // bootout arrête le daemon du service (SIGTERM → sortie propre) : l'utilisateur
    // garde sa mémoire parce qu'on le relance en direct juste après.
    this.disableAutostartFn()
    if (!wasLaunchd) {
      out.write('✓ Lancement auto retiré.\n')
      return 0
    }
    await this.waitForExitFn(alive.state.pid, 5_000)
    const state = await this.ensureDaemonFn({ storageRoot, configPath })
    out.write(`✓ Lancement auto retiré — daemon relancé en direct (pid ${state.pid}, 127.0.0.1:${state.port}) ; il ne survivra pas à la fermeture de session.\n`)
    return 0
  }
}

export class UpdateCommand extends Command {
  static override paths = [['update']]
  static override usage = Command.Usage({
    description: 'Met Memoria à jour (git pull + build) et redémarre le daemon.',
  })
  storageRoot = Option.String('--storage-root', { description: 'Racine du stockage' })
  config = Option.String('--config', { description: 'Fichier de découverte' })

  /** Injectables pour les tests : ni git, ni npm, ni redémarrage réels. */
  currentVersionFn: typeof currentVersion = currentVersion
  pullAndBuildFn: typeof pullAndBuild = pullAndBuild
  scheduleRestartFn: typeof scheduleRestart = scheduleRestart

  override async execute(): Promise<number> {
    const out = this.context.stdout
    try {
      const v = await this.currentVersionFn()
      out.write(`Version actuelle : ${v.version}${v.sha ? ` (${v.sha})` : ''}\n`)
      if (!v.is_git) return fail(this.context.stderr, 'update : installation non-git — mets à jour via ton gestionnaire de paquets.')
      out.write('Téléchargement + reconstruction…\n')
      const r = await this.pullAndBuildFn()
      if (!r.ok) return fail(this.context.stderr, `update : ${r.message}`)
      out.write(`${r.message}\n`)
      if (r.rebuilt) {
        const { storageRoot } = resolveCommon({ storageRoot: this.storageRoot, configPath: this.config })
        this.scheduleRestartFn(storageRoot)
        out.write('Le daemon redémarre dans quelques secondes (memoria stop && start).\n')
      }
      return 0
    } catch (err) {
      return fail(this.context.stderr, `update : ${(err as Error).message}`)
    }
  }
}

/**
 * `memoria move` : arrêt, déplacement, redémarrage au nouvel endroit.
 *
 * Le bug d'origine : seul config.toml changeait. Le fichier launchd portait
 * toujours l'ancien dossier, et l'ouverture de session suivante relançait
 * Memoria dessus, vide.
 */
export class MoveCommand extends Command {
  static override paths = [['move']]
  static override usage = Command.Usage({
    description: 'Déplace TOUTE la mémoire vers un autre dossier ou disque, puis relance Memoria au nouvel endroit.',
    details:
      'Le service s’arrête pendant le déplacement et repart tout seul au nouvel emplacement, y compris au prochain démarrage. ' +
      'Vers un autre disque, l’ancien dossier n’est retiré qu’une fois la copie vérifiée. ' +
      'Refusés : un dossier synchronisé (iCloud Drive, Dropbox) ou un volume réseau, qui peuvent abîmer les bases.',
    examples: [['Vers un disque externe', 'memoria move --to /Volumes/MonDisque/memoria']],
  })
  to = Option.String('--to', { required: true, description: 'Dossier de destination (vide ou inexistant)' })
  storageRoot = Option.String('--storage-root', { description: 'Racine du stockage source' })
  config = Option.String('--config', { description: 'Fichier de découverte' })

  /** Injectables pour les tests : jamais le vrai launchctl (son étiquette est la même pour tous les dossiers). */
  autostartRootFn: () => string | null = () => autostartStorageRoot()
  unloadAutostartFn: () => boolean = () => unloadAutostart()
  retargetAutostartFn: (storageRoot: string) => void = root => retargetAutostart(root)
  stopDaemonFn: (pid: number) => Promise<boolean> = pid => stopDaemonPid(pid, 20_000)
  ensureDaemonFn: typeof ensureDaemon = ensureDaemon
  waitForDaemonFn: typeof waitForDaemon = waitForDaemon
  moveStorageFn: typeof moveStorage = moveStorage
  startTimeoutMs = 30_000

  override async execute(): Promise<number> {
    const out = this.context.stdout
    let restore: (() => Promise<void>) | null = null
    let release: (() => void) | null = null
    // Ctrl-C ou Terminal fermé au milieu : Memoria resterait arrêté et la copie à
    // moitié faite. On va au bout (ou au retour en arrière), quoi qu'il arrive.
    const ignore = (): void => {}
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
    try {
      const { storageRoot: from, configPath } = resolveCommon({ storageRoot: this.storageRoot, configPath: this.config })
      const to = resolveAbs(this.to)
      // Tout ce qui peut être refusé l'est AVANT d'arrêter le service.
      checkMove(from, to)

      const serviceRoot = this.autostartRootFn()
      const underLaunchd = serviceRoot !== null && resolve(serviceRoot) === from
      const running = daemonLooksAlive(from)
      const start = async (root: string): Promise<void> => {
        if (underLaunchd) {
          this.retargetAutostartFn(root)
          if (!(await this.waitForDaemonFn(root, this.startTimeoutMs))) {
            throw new Error('le service est rechargé mais ne répond pas encore (voir « memoria doctor » et ~/Library/Logs/memoria.err.log)')
          }
        } else if (running) {
          await this.ensureDaemonFn({ storageRoot: root, configPath })
        }
      }

      for (const s of signals) process.on(s, ignore)
      out.on('error', ignore) // Terminal fermé : écrire ne doit pas tout arrêter
      if (running || underLaunchd) out.write('Arrêt de Memoria le temps du déplacement…\n')
      restore = () => start(from)
      if (running && !(await this.stopDaemonFn(running.pid))) {
        restore = null // il tourne toujours : rien à relancer
        throw new Error(`Memoria (pid ${running.pid}) ne s’est pas arrêté, rien n’a bougé. Réessaie après « memoria stop »`)
      }
      if (underLaunchd && !this.unloadAutostartFn()) throw new Error('launchd n’a pas arrêté le service, rien n’a bougé. Réessaie dans une minute')
      // Le verrou du daemon, tenu pendant toute la copie : un agent ouvert qui
      // cherche sa mémoire à cet instant ne peut pas en relancer un ici.
      release = acquireLock(from)
      if (!release) throw new Error('un autre Memoria vient de démarrer sur ces données, rien n’a bougé. Ferme tes agents, puis réessaie')

      out.write('Déplacement des données… (laisse finir : Ctrl-C est ignoré jusqu’au bout)\n')
      let releaseNew: (() => void) | null = null
      const moved = this.moveStorageFn({
        from,
        to,
        configPath,
        // Verrou du NOUVEAU dossier pris avant que config.toml le désigne, et gardé
        // jusqu'à la relance : sinon un agent y démarrait un daemon pendant le
        // retrait de l'ancien dossier, et le nôtre venait en second sur les mêmes bases.
        beforeSwitch: root => {
          const lock = storagePaths(root).daemonLock
          // Après un renommage, notre verrou a suivi les données.
          releaseNew = lockHolderPid(root) === process.pid ? () => rmSync(lock, { force: true }) : acquireLock(root)
          if (!releaseNew) throw new Error('un autre Memoria utilise déjà ce dossier')
          // Verrou en main, aucun daemon ne vit ici : daemon.json est un reste.
          rmSync(storagePaths(root).daemonState, { force: true })
        },
      })
      restore = null
      out.write(`✓ Mémoire déplacée :\n  de : ${from}\n  à  : ${to}\n`)
      if (moved.leftover) out.write(`⚠ L’ancien dossier n’a pas pu être retiré en entier : ${moved.leftover}. Il ne sert plus, tu peux le supprimer.\n`)
      if (serviceRoot !== null && !underLaunchd) {
        out.write(`⚠ Le lancement automatique vise un autre dossier (${serviceRoot}) et n’a pas été changé. Pour qu’il suive celui-ci : memoria autostart on\n`)
      }

      try {
        ;(releaseNew as (() => void) | null)?.()
        await start(to)
      } catch (err) {
        return fail(this.context.stderr, `move : les données sont bien dans ${to}, mais Memoria n’a pas redémarré : ${(err as Error).message}. Lance « memoria start ».`)
      }
      out.write(
        running || underLaunchd
          ? '✓ Memoria tourne au nouvel emplacement. Tes agents connectés le suivent tout seuls.\n'
          : 'Memoria était arrêté : lance « memoria start » quand tu veux.\n',
      )
      return 0
    } catch (err) {
      release?.()
      let after = ''
      // Données égarées en route : relancer ici créerait une mémoire vide.
      if (restore && !(err instanceof MoveStuckError)) {
        try {
          await restore()
        } catch (again) {
          after = ` Memoria n’a pas pu être relancé à l’ancien emplacement (${(again as Error).message}) : lance « memoria start ».`
        }
      }
      return fail(this.context.stderr, `move : ${(err as Error).message.replace(/\.$/, '')}.${after}`)
    } finally {
      for (const s of signals) process.off(s, ignore)
    }
  }
}
