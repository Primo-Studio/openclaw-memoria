/**
 * scripts/watchdog.sh (lancé chaque minute par launchd, ticket #27) : sonde
 * /v1/health et alerte après 3 contrôles ratés de suite. Il notifie aussi les
 * pannes de moteur que /v1/health signale (`alert_key` / `alert_text`), au plus
 * une fois par panne et par 12 h. Tout est simulé : daemon = petit serveur
 * node:http, alerte = script qui journalise son message, horloge injectée.
 */
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const SCRIPT = join(REPO, 'scripts', 'watchdog.sh')

// Chaque test lance bash et curl plusieurs fois : 5 s ne suffisent pas sur une machine chargée.
vi.setConfig({ testTimeout: 20_000 })

let home: string
let data: string
let alerts: string
let server: Server | null = null
/** Port du faux daemon : il répond 200 à tout, il sert aussi de faux Ollama « vivant » par défaut. */
let daemonPort: number | null = null
let ollamaStarts: string
/** Réponse du faux /v1/health, relue à chaque requête (modifiable entre deux passages). */
let healthBody = '{"ok":true}'

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'memoria-watchdog-'))
  data = join(home, 'data')
  alerts = join(home, 'alerts.log')
  mkdirSync(data, { recursive: true })
  const notify = join(home, 'notify.sh')
  writeFileSync(notify, `#!/bin/bash\necho "$1" >> ${JSON.stringify(alerts)}\n`)
  chmodSync(notify, 0o755)
  // Fausse relance d'Ollama : jamais la vraie app pendant les tests.
  ollamaStarts = join(home, 'ollama-starts.log')
  const start = join(home, 'ollama-start.sh')
  writeFileSync(start, `#!/bin/bash\necho start >> ${JSON.stringify(ollamaStarts)}\n`)
  chmodSync(start, 0o755)
})

afterEach(async () => {
  if (server) await new Promise<void>(r => server!.close(() => r()))
  server = null
  daemonPort = null
  healthBody = '{"ok":true}'
  rmSync(home, { recursive: true, force: true })
})

/** Faux daemon : répond 200 au health, ou ne répond jamais (`hang`). */
async function fakeDaemon(mode: 'ok' | 'hang'): Promise<void> {
  server = createServer((_req, res) => {
    if (mode === 'ok') res.writeHead(200, { 'content-type': 'application/json' }).end(healthBody)
    // hang : on garde la connexion ouverte sans répondre (daemon bloqué)
  })
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  daemonPort = port
  writeFileSync(join(data, 'daemon.json'), JSON.stringify({ daemon_id: 'x', port, admin_token: 't', pid: 1, started_at: '' }, null, 2))
}

/** Asynchrone : un spawnSync figerait ce process, donc le faux daemon qu'il héberge. */
function runWatchdog(extraEnv: Record<string, string> = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', [SCRIPT], {
      env: {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        HOME: home,
        MEMORIA_HOME: data,
        MEMORIA_WATCHDOG_STATE: join(home, 'watchdog.state'),
        MEMORIA_WATCHDOG_LOG: join(home, 'watchdog.log'),
        MEMORIA_WATCHDOG_TIMEOUT_S: '1',
        MEMORIA_WATCHDOG_NOTIFY: join(home, 'notify.sh'),
        MEMORIA_WATCHDOG_ENGINES_STATE: join(home, 'watchdog-engines.state'),
        // Ollama « vivant » par défaut (le faux daemon répond à /api/version) ; relance factice.
        MEMORIA_WATCHDOG_OLLAMA_URL: daemonPort ? `http://127.0.0.1:${daemonPort}` : 'http://127.0.0.1:9',
        MEMORIA_WATCHDOG_OLLAMA_START: join(home, 'ollama-start.sh'),
        MEMORIA_WATCHDOG_OLLAMA_STATE: join(home, 'watchdog-ollama.state'),
        ...extraEnv,
      },
      stdio: 'ignore',
    })
    child.on('error', reject)
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`watchdog.sh code ${code}`))))
  })
}

const alertLines = (): string[] => (existsSync(alerts) ? readFileSync(alerts, 'utf8').trim().split('\n') : [])

describe('watchdog.sh', () => {
  it('daemon qui répond : aucune alerte, compteur à zéro', async () => {
    await fakeDaemon('ok')
    await runWatchdog()
    await runWatchdog()
    expect(alertLines()).toHaveLength(0)
    expect(readFileSync(join(home, 'watchdog.state'), 'utf8').trim()).toBe('0')
  })

  it('daemon arrêté (daemon.json absent) : UNE alerte au 3e contrôle raté, pas avant, pas à chaque minute', async () => {
    await runWatchdog()
    await runWatchdog()
    expect(alertLines()).toHaveLength(0)
    await runWatchdog()
    expect(alertLines()).toHaveLength(1)
    expect(alertLines()[0]).toContain('ne répond plus')
    await runWatchdog()
    await runWatchdog()
    expect(alertLines()).toHaveLength(1)
  })

  it('daemon vivant mais bloqué (aucune réponse) : alerte au 3e contrôle', async () => {
    await fakeDaemon('hang')
    await runWatchdog()
    await runWatchdog()
    await runWatchdog()
    expect(alertLines()).toHaveLength(1)
    expect(alertLines()[0]).toContain('aucune réponse')
  }, 20_000)

  it('retour à la normale : une notification de rétablissement, compteur remis à zéro', async () => {
    await runWatchdog()
    await runWatchdog()
    await runWatchdog()
    await fakeDaemon('ok')
    await runWatchdog()
    expect(alertLines()).toHaveLength(2)
    expect(alertLines()[1]).toContain('répond de nouveau')
    expect(readFileSync(join(home, 'watchdog.state'), 'utf8').trim()).toBe('0')
  })
})

/** Corps de /v1/health tel que le daemon le sérialise (champs dans cet ordre). */
function healthWith(engines: Record<string, Record<string, unknown>>): string {
  return JSON.stringify({ ok: true, version: 'x', responsiveness: { max_ms: 1 }, engines })
}
const ok = { provider: 'ollama', model: 'm', state: 'ok', since: null, failures: 0 }
const creditDown = {
  provider: 'openai',
  model: 'm',
  state: 'down',
  since: '2026-11-24T13:12:00.000Z',
  cause: 'credit_exhausted',
  failures: 4,
  alert_key: 'extraction:credit_exhausted',
  alert_text: 'Memoria : extraction des souvenirs coupée, crédit du fournisseur épuisé depuis le 24/11 à 10 h 12.',
}
const HOUR = 3600

describe('watchdog.sh : pannes de moteur', () => {
  it('aucune panne signalée : aucune notification', async () => {
    healthBody = healthWith({ embeddings: ok, extraction: ok })
    await fakeDaemon('ok')
    await runWatchdog()
    expect(alertLines()).toHaveLength(0)
  })

  it('une panne : notifiée une fois, puis silence pendant 12 h, rappel ensuite', async () => {
    healthBody = healthWith({ embeddings: ok, extraction: creditDown })
    await fakeDaemon('ok')
    const t0 = 1_800_000_000
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: String(t0) })
    expect(alertLines()).toEqual([creditDown.alert_text])
    // Chaque minute pendant la panne : rien de plus (échantillon jusqu'à 12 h moins 1 s).
    for (const dt of [60, 120, HOUR, 6 * HOUR, 12 * HOUR - 1]) await runWatchdog({ MEMORIA_WATCHDOG_NOW: String(t0 + dt) })
    expect(alertLines()).toHaveLength(1)
    // 12 h plus tard, la panne dure toujours : un rappel, un seul.
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: String(t0 + 12 * HOUR) })
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: String(t0 + 12 * HOUR + 60) })
    expect(alertLines()).toHaveLength(2)
    expect(readFileSync(join(home, 'watchdog.log'), 'utf8')).toContain('panne de moteur notifiée (extraction:credit_exhausted)')
  })

  it('deux pannes (vecteurs et extraction) : une notification chacune, indépendantes', async () => {
    const embDown = {
      ...creditDown,
      alert_key: 'embeddings:credit_exhausted',
      alert_text: 'Memoria : recherche par le sens coupée, crédit du fournisseur épuisé depuis le 24/11 à 10 h 12.',
    }
    healthBody = healthWith({ embeddings: embDown, extraction: creditDown })
    await fakeDaemon('ok')
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: '1800000000' })
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: '1800000060' })
    expect(alertLines().sort()).toEqual([creditDown.alert_text, embDown.alert_text].sort())
  })

  it('redémarrage du daemon (nouvelle date de début, même panne) : pas de nouvelle notification', async () => {
    healthBody = healthWith({ embeddings: ok, extraction: creditDown })
    await fakeDaemon('ok')
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: '1800000000' })
    healthBody = healthWith({
      embeddings: ok,
      extraction: { ...creditDown, since: '2026-11-25T08:00:00.000Z', alert_text: creditDown.alert_text.replace('le 24/11 à 10 h 12', 'le 25/11 à 5 h 00') },
    })
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: '1800000600' })
    expect(alertLines()).toHaveLength(1)
  })

  it('autre cause pour le même moteur : c’est une autre panne, notifiée', async () => {
    healthBody = healthWith({ embeddings: ok, extraction: creditDown })
    await fakeDaemon('ok')
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: '1800000000' })
    healthBody = healthWith({
      embeddings: ok,
      extraction: {
        ...creditDown,
        cause: 'key_refused',
        alert_key: 'extraction:key_refused',
        alert_text: 'Memoria : extraction des souvenirs coupée, clé du fournisseur refusée ou absente depuis le 24/11 à 10 h 12.',
      },
    })
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: '1800000060' })
    expect(alertLines()).toHaveLength(2)
    expect(alertLines()[1]).toContain('clé du fournisseur refusée')
  })
})

describe('watchdog.sh : relance d’Ollama', () => {
  const startCount = (): number => (existsSync(ollamaStarts) ? readFileSync(ollamaStarts, 'utf8').trim().split('\n').length : 0)
  /** Port fermé : Ollama ne répond pas. */
  const DEAD = { MEMORIA_WATCHDOG_OLLAMA_URL: 'http://127.0.0.1:9' }

  it('vecteurs par Ollama, Ollama muet : relancé une fois, dit, puis pas avant une heure', async () => {
    healthBody = healthWith({ embeddings: ok, extraction: ok })
    await fakeDaemon('ok')
    const t0 = 1_800_000_000
    await runWatchdog({ ...DEAD, MEMORIA_WATCHDOG_NOW: String(t0) })
    expect(startCount()).toBe(1)
    expect(alertLines()).toEqual(['Ollama était fermé : relancé pour la recherche par le sens de la mémoire.'])
    for (const dt of [60, 600, HOUR - 1]) await runWatchdog({ ...DEAD, MEMORIA_WATCHDOG_NOW: String(t0 + dt) })
    expect(startCount()).toBe(1)
    await runWatchdog({ ...DEAD, MEMORIA_WATCHDOG_NOW: String(t0 + HOUR) })
    expect(startCount()).toBe(2)
  })

  it('Ollama qui répond : rien n’est relancé', async () => {
    healthBody = healthWith({ embeddings: ok, extraction: ok })
    await fakeDaemon('ok')
    await runWatchdog({ MEMORIA_WATCHDOG_NOW: '1800000000' })
    expect(startCount()).toBe(0)
    expect(alertLines()).toEqual([])
  })

  it('vecteurs par un autre moteur (openai) : Ollama n’est jamais relancé', async () => {
    healthBody = healthWith({ embeddings: { ...ok, provider: 'openai' }, extraction: ok })
    await fakeDaemon('ok')
    await runWatchdog({ ...DEAD, MEMORIA_WATCHDOG_NOW: '1800000000' })
    expect(startCount()).toBe(0)
  })

  it('daemon qui ne répond pas : le veilleur ne touche pas à Ollama', async () => {
    healthBody = healthWith({ embeddings: ok, extraction: ok })
    await fakeDaemon('hang')
    await runWatchdog({ ...DEAD, MEMORIA_WATCHDOG_NOW: '1800000000' })
    expect(startCount()).toBe(0)
  })
})
