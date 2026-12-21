/**
 * Configuration & résolution du stockage (spec §8, décision D1).
 *
 * - Fichier de découverte FIXE : `~/.memoria/config.toml` (pointe vers le storage_root).
 * - `resolveStorageRoot()` UNIQUE : param explicite > config.toml > $MEMORIA_HOME > ~/.memoria/data.
 *   (Corrige le legacy : 8 chemins divergents, `cfg.workspacePath` ignoré par la DB.)
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import { destinationRisk, destinationRiskMessage, isInside, realDestination } from './storage/destination.js'

export interface MemoriaConfig {
  /** Racine du stockage (registry + DB + secrets + backups). */
  storage_path?: string
  /**
   * Anciens dossiers des données, notés par `memoria move`. Les agents connectés
   * gardent dans leurs identifiants le dossier du jour de leur connexion : cette
   * liste les mène au nouveau (voir `resolveStorageRoot`).
   */
  previous_storage_paths?: string[]
  /**
   * Kill-switch global (défaut true). À false : le daemon reste joignable pour
   * l'admin/UI mais REFUSE capture et recall (les agents n'écrivent ni ne
   * lisent de mémoire). Permet de « mettre Memoria en pause » sans tout fermer.
   */
  enabled?: boolean
  daemon?: {
    /** 0 = port auto (choisi au premier démarrage puis persisté). */
    port?: number
  }
  /**
   * Synchro inter-machines (SYNC-INTER-MACHINES.md). hub = détenteur canonique
   * des scopes partagés ; spoke = réplique locale qui tire/pousse vers le hub.
   * GVK/CPK/peer_token NE SONT JAMAIS ici (fichier clair) → Keychain.
   */
  sync?: {
    enabled?: boolean
    role?: 'hub' | 'spoke'
    machine_id?: string
    /** (spoke) adresse du hub « ip:port ». */
    hub?: string
    /** (hub) listener LAN dédié /v1/sync/* « ip:port » (≠ port loopback admin/memory). */
    listen_lan?: string
    interval_sec?: number
    tls?: boolean
    /** Types de scopes synchronisés (private exclu par construction). */
    scopes?: string[]
    relay_path?: string
    discovery_file?: string
  }
  /**
   * Rôle de CETTE machine dans le partage d'équipe. `owner` (défaut) : le Mac
   * du propriétaire, ses agents gardent leurs droits et ses faits n'entrent
   * dans l'espace d'équipe (`org`) que par sa validation (tri, partage).
   * `team` : un Mac de l'équipe, où l'appairage d'un agent Claude Code ou
   * Codex donne lecture ET écriture sur `org` (OpenClaw jamais l'écriture).
   */
  sharing?: {
    machine?: 'owner' | 'team'
  }
  llm?: {
    /** Profil raccourci : '100-local' | 'local-plus-cloud' | 'cloud' | 'custom'. */
    profile?: string
    /**
     * Choix EXPLICITE du provider/modèle d'extraction (prioritaire sur le
     * profil si présent). provider ∈
     * ollama|lmstudio|anthropic|openai|openrouter|codex|grok|antigravity.
     * base_url : serveurs locaux OpenAI-compatibles (LM Studio — défaut
     * http://127.0.0.1:1234/v1) ou Ollama hors port standard.
     *
     * codex : la CLI Codex connectée au compte ChatGPT (abonnement, pas de clé
     * API). `reasoning_effort` (défaut low), `command` (chemin du binaire si la
     * détection échoue), `reserve_window_percent` / `reserve_weekly_percent` :
     * plafonds d'usage de l'abonnement au-delà desquels Memoria n'envoie plus
     * rien (défauts 50 % sur 5 h, 70 % sur la semaine), le reste est pour
     * l'utilisateur.
     *
     * grok, antigravity : mêmes principes avec la CLI Grok (compte grok.com) et la
     * CLI Antigravity de Google (modèles Gemini), pensés comme moteurs de secours.
     * grok : `max_calls_per_day` (défaut 200), sa réserve n'étant pas lisible ;
     * antigravity : mêmes plafonds de réserve que codex.
     *
     * fallback : moteurs de SECOURS, dans l'ordre, essayés quand le précédent
     * est à sec (réserve atteinte, crédit épuisé, clé refusée, injoignable).
     * Mêmes champs qu'un moteur. Ex. :
     *   fallback = [{ provider = "grok" }, { provider = "antigravity" }]
     */
    extraction?: ExtractionEngineConfig & { fallback?: ExtractionEngineConfig[] }
    /**
     * Choix EXPLICITE du provider d'embeddings (prioritaire sur la détection
     * automatique, qui préfère Ollama dès qu'il répond). provider ∈ ollama|openai.
     *
     * Sans ce réglage, un Ollama démarré pour un autre projet capte les
     * embeddings et la base se retrouve avec des vecteurs de deux modèles
     * différents — non comparables, donc recherche sémantique fausse. L'épingler
     * est le seul moyen de garantir un modèle unique dans la durée.
     *
     * `dimensions` n'est nécessaire que pour un modèle inconnu de
     * `EMBEDDING_DIMENSIONS` : les dimensions sont gravées avec chaque vecteur,
     * une valeur fausse corrompt la base.
     */
    embeddings?: { provider?: string; model?: string; dimensions?: number; base_url?: string }
    /**
     * Garde sensible (défaut : désactivée). À `true`, aucun texte sensible
     * (paie, salaire, impôts, URSSAF, charges sociales, IBAN, santé, pièces
     * d'identité…, filtre `triage/sensitive.ts`) ne part à un modèle, LLM ou
     * vecteurs, quel que soit le chemin : capture, import, cognition,
     * indexation, rappel. À poser sur chaque poste d'équipe AVANT d'y mettre
     * une clé cloud. Seule la valeur booléenne `true` l'active, et seulement
     * sous l'en-tête `[llm]` (ailleurs, la clé est signalée par le doctor et
     * llm_health, sans rien activer). Réglée à la main dans le fichier : prise
     * en compte au démarrage du daemon, ou dès qu'il réécrit config.toml
     * (réglage du moteur, pause et reprise, synchro), qui la conserve.
     */
    sensitive_gate?: boolean
  }
  /**
   * Tri des souvenirs. `budget_usd` : plafond de dépense par passage (défaut
   * 5). Racines des transcriptions lues pour la date des conversations et
   * l'auteur des idées (défauts : ~/.claude/projects, ~/.codex/sessions,
   * ~/.codex/history.jsonl, <dossier de config.toml>/archive/claude-code-sessions).
   */
  triage?: {
    budget_usd?: number
    /**
     * Catégories du filtre sensible AUTORISÉES pour les agents du propriétaire
     * (défaut : aucune, règle stricte). Exemple : `["admin"]` (impôts, URSSAF,
     * DSN, cotisations). Un souvenir libéré est trié et validé comme les autres
     * dans les bases privées des agents et dans l'espace `user` ; il n'entre
     * jamais dans l'espace d'équipe (la synchro reste stricte). Un souvenir qui
     * touche aussi une catégorie non autorisée (le salaire d'une personne) reste
     * bloqué. Noms : pay, admin, benefits, bank, identity, health, access
     * (triage/sensitive.ts).
     */
    sensitive_allow?: string[]
    /**
     * Suivi des dossiers (défaut : éteint). Nombre de jours pendant lesquels un
     * souvenir passager qui dit où en est un dossier du propriétaire (tâche,
     * échéance, réponse attendue, document rangé) reste visible une fois
     * validé, à compter de la date de sa conversation (raccourci par une
     * échéance proche ou un état plus récent du même dossier). Absent ou 0 :
     * ni passe de rattrapage, ni validation du suivi. Exemple : `60`. Relu
     * dans le fichier à chaque passe et chaque validation du suivi (l'arrêt
     * prend effet sans redémarrer le daemon).
     */
    suivi_jours?: number
    claude_projects_dir?: string
    codex_sessions_dir?: string
    codex_history_file?: string
    archive_dir?: string
  }
}

export interface ResolvedConfig {
  configPath: string
  storageRoot: string
  config: MemoriaConfig
}

/** Un moteur d'extraction (principal ou de secours). */
export interface ExtractionEngineConfig {
  provider?: string
  model?: string
  base_url?: string
  /** codex, grok : effort de raisonnement (low par défaut). */
  reasoning_effort?: string
  /** codex, grok, antigravity : chemin du binaire, si la détection automatique échoue. */
  command?: string
  /** codex, antigravity : plafond d'usage de la fenêtre de 5 h, en % (défaut 50). */
  reserve_window_percent?: number
  /** codex, antigravity : plafond d'usage de la semaine, en % (défaut 70). */
  reserve_weekly_percent?: number
  /** grok : appels par jour au plus (défaut 200). */
  max_calls_per_day?: number
  /**
   * Import des conversations : fenêtres voisines envoyées en UN appel (1 à
   * 10). Défaut : 5 pour un moteur par abonnement (codex, grok, antigravity),
   * dont chaque appel paie ~5 000 jetons de part fixe ; 1 pour les autres.
   * Lu sur le moteur principal.
   */
  windows_per_call?: number
  /**
   * Graphe (entités et relations de chaque souvenir) : faits envoyés en UN
   * appel (1 à 20). Défaut : 10 pour un moteur par abonnement, 1 sinon.
   */
  facts_per_call?: number
}

export const DEFAULT_CONFIG_PATH: string = join(homedir(), '.memoria', 'config.toml')

export function defaultStorageRoot(): string {
  return join(homedir(), '.memoria', 'data')
}

export function loadConfigFile(configPath: string = DEFAULT_CONFIG_PATH): MemoriaConfig {
  if (!existsSync(configPath)) return {}
  const raw = readFileSync(configPath, 'utf8')
  try {
    return parseToml(raw) as MemoriaConfig
  } catch (err) {
    throw new Error(`config.toml illisible (${configPath}) : ${(err as Error).message}`)
  }
}

export function saveConfigFile(config: MemoriaConfig, configPath: string = DEFAULT_CONFIG_PATH): void {
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, stringifyToml(config as Record<string, unknown>), 'utf8')
}

/** Memoria actif ? (kill-switch). Absent = true par défaut. */
export function isEnabled(configPath: string = DEFAULT_CONFIG_PATH): boolean {
  return loadConfigFile(configPath).enabled !== false
}

/** Bascule le kill-switch et persiste. Retourne l'état effectif. */
export function setEnabled(enabled: boolean, configPath: string = DEFAULT_CONFIG_PATH): boolean {
  const config = loadConfigFile(configPath)
  config.enabled = enabled
  saveConfigFile(config, configPath)
  return enabled
}

export interface ResolveOptions {
  /** Priorité 1 : chemin explicite (tests, daemon piloté). */
  storageRoot?: string
  /** Chemin du fichier de découverte (défaut ~/.memoria/config.toml). */
  configPath?: string
  /** Environnement injectable pour les tests. */
  env?: NodeJS.ProcessEnv
}

/** LE résolveur unique d'emplacement. Toute ouverture de DB passe par ici. */
export function resolveStorageRoot(opts: ResolveOptions = {}): ResolvedConfig {
  const configPath = opts.configPath ?? DEFAULT_CONFIG_PATH
  const env = opts.env ?? process.env
  const config = loadConfigFile(configPath)

  const root = opts.storageRoot ?? config.storage_path ?? env['MEMORIA_HOME'] ?? defaultStorageRoot()

  const storageRoot = followMove(resolve(root), config)
  return { configPath, storageRoot, config }
}

/**
 * Un ancien dossier, quitté par `memoria move`, mène au nouveau.
 *
 * L'ancien chemin survit hors de config.toml : identifiants des agents
 * (`credentials/<id>.json`), service launchd installé avant le déplacement,
 * agent déjà ouvert. Sans ce renvoi, le premier d'entre eux qui cherchait le
 * daemon en relançait un second sur l'ancien dossier, recréé VIDE.
 *
 * Seulement si l'ancien dossier n'a plus de registre : des données remises là à
 * la main restent joignables par un chemin explicite.
 */
function followMove(storageRoot: string, config: MemoriaConfig): string {
  if (!config.storage_path || !Array.isArray(config.previous_storage_paths)) return storageRoot
  if (!config.previous_storage_paths.some(p => resolve(p) === storageRoot)) return storageRoot
  if (existsSync(storagePaths(storageRoot).registry)) return storageRoot
  return resolve(config.storage_path)
}

/** Arborescence canonique sous storage_root (spec §8). */
export function storagePaths(storageRoot: string) {
  return {
    root: storageRoot,
    registry: join(storageRoot, 'registry.sqlite'),
    assistantsDir: join(storageRoot, 'assistants'),
    assistantDb: (instanceId: string) => join(storageRoot, 'assistants', instanceId, 'memory.sqlite'),
    sharedDir: join(storageRoot, 'shared'),
    sharedDb: (scopeFile: string) => join(storageRoot, 'shared', `${scopeFile}.sqlite`),
    secretsDir: join(storageRoot, 'secrets'),
    backupsDir: join(storageRoot, 'backups'),
    cacheDir: join(storageRoot, 'cache'),
    daemonState: join(storageRoot, 'daemon.json'),
    daemonLock: join(storageRoot, 'daemon.lock'),
  } as const
}

/** Fichiers du daemon en marche : propres à un lancement, jamais déplacés. */
function isRuntimeFile(path: string): boolean {
  const name = basename(path)
  return name === 'daemon.json' || name.startsWith('daemon.json.') || name.startsWith('daemon.lock')
}

/** Nombre de fichiers et octets d'un dossier, hors fichiers du daemon en marche. */
function treeSize(dir: string): { files: number; bytes: number } {
  const total = { files: 0, bytes: 0 }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (isRuntimeFile(path)) continue
    if (entry.isDirectory()) {
      const sub = treeSize(path)
      total.files += sub.files
      total.bytes += sub.bytes
    } else {
      total.files += 1
      if (entry.isFile()) total.bytes += lstatSync(path).size
    }
  }
  return total
}

/**
 * Vérifie qu'un déplacement est possible, SANS rien changer (lève sinon) : la
 * CLI l'appelle avant d'arrêter le service, pour ne pas couper la mémoire à
 * cause d'un chemin refusé.
 */
export function checkMove(from: string, to: string): void {
  if (!existsSync(from)) throw new Error(`emplacement source introuvable : ${from}`)
  const realFrom = realpathSync(from)
  const realTo = realDestination(to)
  if (realTo === realFrom) throw new Error(`les données sont déjà dans ${to}`)
  if (isInside(realTo, realFrom)) throw new Error(`${to} est à l’intérieur du dossier actuel (${from}) : choisis un dossier en dehors`)
  const risk = destinationRisk(to)
  if (risk) throw new Error(destinationRiskMessage(risk, to))
  if (existsSync(to)) {
    if (!lstatSync(realTo).isDirectory()) throw new Error(`${to} n’est pas un dossier`)
    if (readdirSync(to).length > 0) throw new Error(`destination déjà occupée : ${to} (choisis un dossier vide)`)
  }
}

export interface MoveOps {
  rename(from: string, to: string): void
  copy(from: string, to: string): void
  remove(path: string): void
}

const REAL_MOVE_OPS: MoveOps = {
  rename: renameSync,
  copy: (from, to) =>
    cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, filter: src => !isRuntimeFile(src) }),
  remove: path => rmSync(path, { recursive: true, force: true }),
}

/**
 * Déplace TOUTE la mémoire vers un nouvel emplacement (ex. clé USB) et met à
 * jour `config.toml` pour qu'il pointe dessus. Le daemon DOIT être arrêté.
 *
 * Même disque : un renommage. Autre disque : copie, vérification (nombre de
 * fichiers et octets), config.toml, et SEULEMENT ensuite retrait de l'ancien
 * dossier. Un échec avant ce dernier pas laisse la source intacte et retire la
 * copie ; un échec du retrait laisse des restes (`leftover`), sans danger.
 *
 * db_registry stocke des chemins ABSOLUS : ils sont réalignés sur la nouvelle
 * racine au prochain boot par `Memoria` (rebaseDbRegistry).
 */
export function moveStorage(opts: {
  from?: string
  to: string
  configPath?: string
  ops?: Partial<MoveOps>
}): { from: string; to: string; leftover?: string } {
  const ops: MoveOps = { ...REAL_MOVE_OPS, ...opts.ops }
  const configPath = opts.configPath ?? DEFAULT_CONFIG_PATH
  const resolved = resolveStorageRoot({ configPath })
  const from = resolveAbs(opts.from ?? resolved.storageRoot)
  const to = resolveAbs(opts.to)
  if (from === to) return { from, to }
  checkMove(from, to)
  // Lu AVANT de bouger quoi que ce soit : un config.toml illisible doit arrêter ici.
  const config = loadConfigFile(configPath)
  const next: MemoriaConfig = {
    ...config,
    storage_path: to,
    previous_storage_paths: [...new Set([...(config.previous_storage_paths ?? []), from])].filter(p => p !== to),
  }
  // Dossier de données qui est un LIEN : on déplace les données, pas le lien.
  const source = realpathSync(from)
  const existed = existsSync(to)
  mkdirSync(dirname(to), { recursive: true })

  let renamed = true
  try {
    ops.rename(source, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    renamed = false
  }

  const undo = (): void => {
    if (renamed) {
      ops.rename(to, source)
      return
    }
    // Copie partielle : on ne retire que ce que ce déplacement a posé (la
    // destination était vide ou absente), et le dossier lui-même s'il est à nous.
    if (!existsSync(to)) return
    for (const name of readdirSync(to)) rmSync(join(to, name), { recursive: true, force: true })
    if (!existed) rmSync(to, { recursive: true, force: true })
  }
  try {
    if (!renamed) {
      ops.copy(source, to)
      const want = treeSize(source)
      const got = treeSize(to)
      if (want.files !== got.files || want.bytes !== got.bytes) {
        throw new Error(`copie incomplète (${got.files} fichiers sur ${want.files})`)
      }
    }
    saveConfigFile(next, configPath)
  } catch (err) {
    try {
      undo()
    } catch (undoErr) {
      throw new Error(
        `${(err as Error).message}, et le retour en arrière a échoué (${(undoErr as Error).message}). ` +
          `Les données sont dans ${renamed ? to : from} : ne supprime rien, et remets-les dans ${from} à la main`,
      )
    }
    throw new Error(`${(err as Error).message}. Rien n’a changé : les données sont toujours dans ${from}`)
  }

  try {
    if (!renamed) {
      // Le registre d'abord : lui seul fait passer un dossier pour une mémoire.
      ops.remove(storagePaths(source).registry)
      ops.remove(source)
    }
    if (source !== from && lstatSync(from, { throwIfNoEntry: false })?.isSymbolicLink()) ops.remove(from)
  } catch {
    return { from, to, leftover: source }
  }
  return { from, to }
}

/** Chemin absolu, `~` compris. */
export function resolveAbs(p: string): string {
  return resolve(p.replace(/^~(?=$|\/)/, homedir()))
}

export function ensureStorageTree(storageRoot: string): void {
  const p = storagePaths(storageRoot)
  for (const dir of [p.root, p.assistantsDir, p.sharedDir, p.secretsDir, p.backupsDir, p.cacheDir]) {
    mkdirSync(dir, { recursive: true })
  }
}
