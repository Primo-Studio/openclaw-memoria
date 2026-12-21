/**
 * Mesure des blocages de la boucle d'événements du daemon (ticket #27).
 *
 * Le daemon sert HTTP et fait tourner ses travaux de fond (import, cognition)
 * dans UN thread. Un travail synchrone long fige tout : les agents reçoivent
 * « did not answer within 30 s » alors que le process tourne, et rien ne le
 * signalait (`doctor` répondait que tout allait bien). On expose donc le plus
 * long blocage récent dans /v1/health et dans le doctor.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { DaemonResponsiveness } from '@memoria/core'

/** Seuil d'alerte : au-delà, un appel d'agent peut dépasser son délai. */
export const LOOP_BLOCK_WARN_MS = 5_000

const SLOT_MS = 60_000
const SLOTS = 15

/** Retard de la boucle au-delà duquel le détecteur de blocage écrit une ligne. */
export const LOOP_STALL_LOG_MS = 2_000
/** Période du détecteur de blocage. */
export const LOOP_STALL_CHECK_MS = 500

export interface LoopMonitor {
  snapshot(): DaemonResponsiveness
  stop(): void
}

export interface StallDetectorOptions {
  /** Période de la minuterie (défaut LOOP_STALL_CHECK_MS). */
  intervalMs?: number
  /** Retard au-delà duquel une ligne est écrite (défaut LOOP_STALL_LOG_MS). */
  thresholdMs?: number
  /** Sortie (défaut : sortie d'erreur du processus). */
  write?: (line: string) => void
  /**
   * Relevé du processus (défaut : process.cpuUsage et resourceUsage). Injectable
   * pour tester la règle « calcul » ou « attente » sans dépendre de la charge de
   * la machine : un vrai calcul de 400 ms n'obtient parfois que 190 ms de
   * processeur quand d'autres processus occupent les cœurs (mesuré le 21/12/2026).
   */
  usage?: () => { cpuMicros: number; vcsw: number }
}

function processUsage(): { cpuMicros: number; vcsw: number } {
  const cpu = process.cpuUsage()
  return { cpuMicros: cpu.user + cpu.system, vcsw: process.resourceUsage().voluntaryContextSwitches }
}

/**
 * Détecteur léger de blocage de la boucle d'événements. Pourquoi : les
 * blocages de 25 à 30 s du daemon ne se voyaient que par leur durée ; sans
 * savoir si le processus CALCULAIT ou ATTENDAIT (disque, verrou SQLite,
 * bridage du système), la cause restait supposée.
 *
 * Une minuterie de 500 ms relève l'heure, le processeur consommé
 * (process.cpuUsage, utilisateur + système) et les changements de contexte
 * volontaires (process.resourceUsage). Quand elle se réveille avec plus de
 * 2 s de retard, une ligne part sur la sortie d'erreur :
 *   [memoria-daemon] boucle bloquée retard=30367 ms=30867 cpu=812 vcsw=2950 (attente)
 * `ms` = temps écoulé depuis le relevé précédent (le blocage compris), sur
 * lequel `cpu` (ms) et `vcsw` sont comptés. Processeur au moins égal à la
 * moitié de `ms` : « calcul » ; sinon « attente ».
 *
 * Lecture de vcsw sous macOS, qui compte les attentes de LECTURE DISQUE mais
 * pas les sommeils ni les verrous : cpu bas et vcsw élevé, attente disque
 * (pages froides) ; cpu bas et vcsw proche de 0, verrou SQLite, sommeil ou
 * bridage du processus par l'ordonnanceur ; cpu proche de `ms`, calcul.
 * Mesuré le 21/12/2026 (Node 22) : 3 000 lectures de 4 Ko hors du cache =
 * 2 906 vcsw (371 à 382 ms, 44 à 53 ms de processeur) ; les mêmes en cache,
 * Atomics.wait ou setTimeout de 300 ms, et 2 s d'attente d'un verrou SQLite
 * tenu par un autre processus = 0. Linux compte TOUTES les attentes
 * volontaires (sommeil, verrou, disque) : vcsw n'y départage pas.
 * Pas d'étiquette « attente disque » écrite d'office : les compteurs couvrent
 * tout l'intervalle depuis le relevé précédent, y compris le travail juste
 * avant le blocage (un rappel à froid fait à lui seul environ 1 500 vcsw) ;
 * un verrou de 5 s qui le suit serait mal nommé. Les chiffres bruts restent
 * sur la ligne. Coût : trois lectures de compteurs toutes les 500 ms.
 */
export function startStallDetector(opts: StallDetectorOptions = {}): { stop(): void } {
  const intervalMs = opts.intervalMs ?? LOOP_STALL_CHECK_MS
  const thresholdMs = opts.thresholdMs ?? LOOP_STALL_LOG_MS
  const write = opts.write ?? ((line: string) => void process.stderr.write(`${line}\n`))
  const usage = opts.usage ?? processUsage
  let lastAt = performance.now()
  let last = usage()
  const timer = setInterval(() => {
    const now = performance.now()
    const cur = usage()
    const elapsed = now - lastAt
    const lag = elapsed - intervalMs
    if (lag > thresholdMs) {
      const cpuMs = Math.round((cur.cpuMicros - last.cpuMicros) / 1000)
      const kind = cpuMs * 2 >= elapsed ? 'calcul' : 'attente'
      write(
        `[memoria-daemon] boucle bloquée retard=${Math.round(lag)} ms=${Math.round(elapsed)} cpu=${cpuMs} vcsw=${cur.vcsw - last.vcsw} (${kind})`,
      )
    }
    lastAt = now
    last = cur
  }, intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}

export function startLoopMonitor(slotMs: number = SLOT_MS, stall: StallDetectorOptions = {}): LoopMonitor {
  const detector = startStallDetector(stall)
  const histogram = monitorEventLoopDelay({ resolution: 20 })
  histogram.enable()
  /** Maxima des minutes écoulées, la plus récente en dernier. */
  const closed: number[] = []
  const currentMax = (): number => {
    // max est en nanosecondes ; un histogramme vide rend 0 (ou une valeur non finie).
    const ms = histogram.max / 1e6
    return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0
  }
  const timer = setInterval(() => {
    closed.push(currentMax())
    if (closed.length > SLOTS) closed.shift()
    histogram.reset()
  }, slotMs)
  timer.unref()

  return {
    snapshot: () => {
      const now = currentMax()
      const lastMinute = Math.max(now, closed.at(-1) ?? 0)
      return { max_block_ms_1m: lastMinute, max_block_ms_15m: Math.max(now, ...closed) }
    },
    stop: () => {
      clearInterval(timer)
      detector.stop()
      histogram.disable()
    },
  }
}

/** Avertissement doctor, ou null si le daemon est réactif. */
export function responsivenessWarning(r: DaemonResponsiveness): string | null {
  if (r.max_block_ms_15m < LOOP_BLOCK_WARN_MS) return null
  const s = (r.max_block_ms_15m / 1000).toFixed(1).replace('.', ',')
  return `daemon bloqué jusqu'à ${s} s sur les 15 dernières minutes — les agents coupent à 30 s (« did not answer »). Cause habituelle : un import ou un traitement de fond.`
}
