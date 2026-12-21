/**
 * Mesure des blocages du daemon (ticket #27) : un daemon qui « tourne » mais ne
 * répond plus doit se voir dans /v1/health et dans le doctor.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LOOP_BLOCK_WARN_MS,
  LOOP_STALL_CHECK_MS,
  LOOP_STALL_LOG_MS,
  responsivenessWarning,
  startLoopMonitor,
  startStallDetector,
  type LoopMonitor,
} from '../src/loop-monitor.js'
import { DaemonClient, startDaemon, type RunningDaemon } from '../src/index.js'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Le vrai moniteur, avec un compteur de ceux qui tournent encore : c'est le
// seul moyen de voir une fuite (la minuterie est `unref`, rien d'autre ne la trahit).
const running = vi.hoisted(() => ({ count: 0 }))
vi.mock('../src/loop-monitor.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/loop-monitor.js')>()
  return {
    ...real,
    startLoopMonitor: (slotMs?: number) => {
      const m = real.startLoopMonitor(slotMs)
      let stopped = false
      running.count++
      return {
        snapshot: m.snapshot,
        stop: () => {
          if (!stopped) running.count--
          stopped = true
          m.stop()
        },
      }
    },
  }
})

let monitor: LoopMonitor | undefined
let daemon: RunningDaemon | undefined
let root: string | undefined

afterEach(async () => {
  monitor?.stop()
  monitor = undefined
  await daemon?.close()
  daemon = undefined
  if (root) rmSync(root, { recursive: true, force: true })
  root = undefined
})

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

describe('loop-monitor', () => {
  it('un travail synchrone long est mesuré', async () => {
    monitor = startLoopMonitor()
    await sleep(60)
    const end = Date.now() + 300
    while (Date.now() < end) {
      /* blocage volontaire de la boucle d'événements */
    }
    await sleep(60)
    const snap = monitor.snapshot()
    expect(snap.max_block_ms_1m).toBeGreaterThanOrEqual(200)
    expect(snap.max_block_ms_15m).toBeGreaterThanOrEqual(snap.max_block_ms_1m)
  })

  it('le blocage d’une minute écoulée reste visible sur 15 min', async () => {
    monitor = startLoopMonitor(150) // tranches de 150 ms au lieu d'une minute
    await sleep(40)
    const end = Date.now() + 250
    while (Date.now() < end) {
      /* blocage */
    }
    await sleep(500) // plusieurs tranches calmes passent
    const snap = monitor.snapshot()
    expect(snap.max_block_ms_15m).toBeGreaterThanOrEqual(150)
    expect(snap.max_block_ms_1m).toBeLessThan(150)
  })

  it('avertissement seulement au-delà du seuil', () => {
    expect(responsivenessWarning({ max_block_ms_1m: 40, max_block_ms_15m: LOOP_BLOCK_WARN_MS - 1 })).toBeNull()
    expect(responsivenessWarning({ max_block_ms_1m: 40, max_block_ms_15m: 23_400 })).toContain('23,4 s')
  })

  it('/v1/health et le doctor exposent la réactivité', async () => {
    root = mkdtempSync(join(tmpdir(), 'memoria-loop-'))
    daemon = await startDaemon({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null } })
    const client = new DaemonClient(daemon.state)
    const health = await client.health()
    expect(health?.responsiveness?.max_block_ms_15m).toBeGreaterThanOrEqual(0)
    const admin = new DaemonClient(daemon.state, daemon.state.admin_token)
    const report = (await admin.doctor()) as { responsiveness?: { max_block_ms_1m: number } }
    expect(report.responsiveness?.max_block_ms_1m).toBeGreaterThanOrEqual(0)
  })

  it('port déjà pris : le démarrage échoue sans laisser de moniteur ni de verrou', async () => {
    root = mkdtempSync(join(tmpdir(), 'memoria-loop-'))
    const blocker: Server = createServer()
    const port = await new Promise<number>(r => blocker.listen(0, '127.0.0.1', () => r((blocker.address() as { port: number }).port)))
    const before = running.count
    try {
      await expect(
        startDaemon({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null }, port }),
      ).rejects.toThrow(/EADDRINUSE/)
    } finally {
      await new Promise<void>(r => blocker.close(() => r()))
    }
    expect(running.count).toBe(before)
    expect(existsSync(join(root, 'daemon.lock'))).toBe(false)
  })

  it('daemon.json impossible à écrire : tout est défait (moniteur, verrou, écoute)', async () => {
    root = mkdtempSync(join(tmpdir(), 'memoria-loop-'))
    // Un dossier non vide à la place de daemon.json : le renommage final échoue.
    mkdirSync(join(root, 'daemon.json'))
    writeFileSync(join(root, 'daemon.json', 'occupe'), '', 'utf8')
    const before = running.count
    await expect(
      startDaemon({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null } }),
    ).rejects.toThrow()
    expect(running.count).toBe(before)
    expect(existsSync(join(root, 'daemon.lock'))).toBe(false)
    // Le verrou rendu, un démarrage normal repart une fois l'obstacle levé.
    rmSync(join(root, 'daemon.json'), { recursive: true })
    daemon = await startDaemon({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null } })
    expect(daemon.state.port).toBeGreaterThan(0)
  })
})

/**
 * Détecteur de blocage : au-delà de 2 s de retard, une ligne sur la sortie
 * d'erreur avec la durée, le processeur consommé et les changements de
 * contexte volontaires, pour distinguer un calcul d'une attente (disque,
 * verrou, bridage). Ici le seuil est réduit pour que le test reste court.
 */
describe('détecteur de blocage', () => {
  let detector: { stop(): void } | undefined
  afterEach(() => {
    detector?.stop()
    detector = undefined
  })

  const parse = (line: string): Record<string, number> =>
    Object.fromEntries([...line.matchAll(/(\w+)=(\d+)/g)].map(m => [m[1]!, Number(m[2])]))

  it('réglages par défaut : toutes les 500 ms, au-delà de 2 s de retard', () => {
    expect(LOOP_STALL_CHECK_MS).toBe(500)
    expect(LOOP_STALL_LOG_MS).toBe(2_000)
  })

  it('un calcul qui bloque est écrit avec son processeur (calcul)', async () => {
    const lines: string[] = []
    detector = startStallDetector({ intervalMs: 50, thresholdMs: 200, write: l => lines.push(l) })
    await sleep(80)
    const end = Date.now() + 400
    while (Date.now() < end) {
      /* blocage volontaire par le calcul */
    }
    await sleep(120)
    expect(lines).toHaveLength(1)
    const v = parse(lines[0]!)
    expect(v['retard']).toBeGreaterThanOrEqual(300)
    expect(v['ms']).toBeGreaterThanOrEqual(v['retard']!)
    // Le processeur reçu dépend de la charge de la machine (190 ms pour 400 ms
    // de calcul sous la suite lancée en parallèle) : on vérifie qu'il est noté,
    // la règle « calcul / attente » est prouvée plus bas avec un relevé simulé.
    expect(v['cpu']).toBeGreaterThan(0)
    expect(v['vcsw']).toBeGreaterThanOrEqual(0)
  })

  it('règle : processeur au moins la moitié du temps écoulé → « calcul », sinon « attente »', async () => {
    const lines: string[] = []
    let cpu = 0
    let mode: 'calcul' | 'attente' = 'calcul'
    const t0 = performance.now()
    let lastT = t0
    // Relevé simulé : en « calcul », le processeur avance comme l'horloge ; en « attente », il reste figé.
    const usage = () => {
      const t = performance.now()
      if (mode === 'calcul') cpu += (t - lastT) * 1000
      lastT = t
      return { cpuMicros: cpu, vcsw: 0 }
    }
    detector = startStallDetector({ intervalMs: 50, thresholdMs: 200, write: l => lines.push(l), usage })
    await sleep(80)
    let end = Date.now() + 350
    while (Date.now() < end) {
      /* blocage, compté comme du calcul par le relevé simulé */
    }
    await sleep(120)
    mode = 'attente'
    await sleep(60)
    end = Date.now() + 350
    while (Date.now() < end) {
      /* blocage, compté comme une attente par le relevé simulé */
    }
    await sleep(120)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('(calcul)')
    expect(lines[1]).toContain('(attente)')
  })

  it('une attente qui bloque est écrite avec peu de processeur (attente)', async () => {
    const lines: string[] = []
    detector = startStallDetector({ intervalMs: 50, thresholdMs: 200, write: l => lines.push(l) })
    await sleep(80)
    // Le thread dort 400 ms sans rendre la main à la boucle : comme une
    // lecture disque ou un verrou SQLite attendus en synchrone.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400)
    await sleep(120)
    expect(lines).toHaveLength(1)
    const v = parse(lines[0]!)
    expect(v['retard']).toBeGreaterThanOrEqual(300)
    expect(v['cpu']).toBeLessThan(150)
    // Un sommeil n'est pas compté sous macOS (vcsw 0, mesuré), qui ne compte
    // que les attentes de lecture disque ; Linux compte toutes les attentes
    // volontaires. Le champ est là dans les deux cas.
    expect(v['vcsw']).toBeGreaterThanOrEqual(0)
    expect(lines[0]).toContain('(attente)')
  })

  it('rien sous le seuil, rien après stop()', async () => {
    const lines: string[] = []
    detector = startStallDetector({ intervalMs: 50, thresholdMs: 200, write: l => lines.push(l) })
    await sleep(80)
    let end = Date.now() + 100
    while (Date.now() < end) {
      /* blocage court, sous le seuil */
    }
    await sleep(80)
    expect(lines).toHaveLength(0)
    detector.stop()
    end = Date.now() + 400
    while (Date.now() < end) {
      /* blocage après l'arrêt */
    }
    await sleep(120)
    expect(lines).toHaveLength(0)
  })
})
