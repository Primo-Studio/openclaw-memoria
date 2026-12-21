/**
 * PASSE DE RATTRAPAGE DU SUIVI DES DOSSIERS.
 *
 * Le tri principal (`tri-v4`) marque lui-même le suivi des nouveaux
 * éphémères. Cette passe relit, une seule fois, les éphémères EN ATTENTE triés
 * avant lui (aucune `suivi_version`), et repère ceux qui disent où en est un
 * dossier du propriétaire. Elle n'active rien : la validation passe par la
 * promotion du suivi (`promote({ suivi: true })`), avec une date d'expiration.
 *
 * Garde-fous :
 *  - bases PRIVÉES d'un agent seulement (`EngineDb.privateAgent`) : jamais
 *    l'espace `user`, l'espace d'équipe, ni un agent OpenClaw ;
 *  - filtre sensible de la base (catégories autorisées comprises) : un texte
 *    sensible n'est jamais envoyé, il est marqué lu. Garde du moteur active
 *    (`[llm] sensitive_gate`) : ce qu'elle refuserait (filtre strict, sans
 *    catégorie autorisée) est écarté AVANT l'envoi, sans appel ni découpe ;
 *  - dossiers déjà connus rappelés au modèle (consignes, que la garde ne lit
 *    pas) : jamais un libellé sensible, ni celui d'un souvenir supprimé, faux,
 *    marqué sensible ou au texte sensible ; un libellé sensible rendu par le
 *    modèle n'est pas gardé ;
 *  - secrets masqués (valeur au coffre) avant l'envoi, texte coupé à 300 caractères ;
 *  - le moteur PRINCIPAL seul (l'appelant passe `primaryEngine`) : une réserve
 *    d'abonnement atteinte arrête la passe (`reserve`), sans rien marquer et
 *    sans partir chez un moteur de secours ;
 *  - plafond d'appels par passage (`maxCalls`, vérifié entre deux lots : un
 *    lot commencé va au bout), plafond de dépense vérifié avant chaque appel,
 *    coupe-circuit après 3 échecs d'affilée (appel en échec ou sortie
 *    illisible après renvoi) ; un arrêt au milieu d'un lot écrit les réponses
 *    déjà reçues ;
 *  - repérage par fenêtres de rowid, main rendue entre deux fenêtres (règle
 *    n°27), une transaction courte par lot ; une ligne corrigée à la main
 *    n'est jamais réécrite.
 * Reprise : une ligne lue porte `suivi_version = 'suivi-v1'` ; un second
 * passage ne fait donc aucun appel. Une sortie illisible deux fois marque le
 * lot `echec` (repris une fois au passage suivant, puis laissé), mais
 * seulement si le format a marché ailleurs : un format cassé (moteur mis à
 * jour, réponse en prose) arrête la passe sans rien marquer, au lieu
 * d'exclure pour toujours tout le stock de rattrapage.
 */
import type { Database, Statement } from 'better-sqlite3'
import {
  completeDetailed,
  isEnginesBenchedError,
  isSensitiveContentError,
  isSubscriptionReserveError,
  LlmTimeoutError,
  LlmTruncatedError,
  type LlmProvider,
} from '../llm/provider.js'
import { containsSensitive, isSensitiveGated } from '../llm/sensitive-gate.js'
import type { TriageBudget } from './budget.js'
import { CIRCUIT_BREAKER_FAILURES, describeError, isNetworkDown, isTransient, SCAN_WINDOW, slicer, TRIAGE_LLM_TIMEOUT_MS, type EngineDb } from './engine.js'
import { isSensitive } from './sensitive.js'
import { cleanDossier, dayLabel, suiviKey, validDay } from './suivi.js'
import { SUIVI_PROMPT_VERSION, TriageBudgetError, type SuiviRunReport, type TriageRunStatus, type TriageStopReason } from './types.js'

/** Souvenirs par appel : les consignes font la moitié de l'entrée, de gros lots les amortissent (environ 145 appels pour 13 600 éphémères). */
export const SUIVI_BATCH = 100
/** Texte envoyé par souvenir, au plus (médiane mesurée : 118 caractères ; p90 : 212). */
export const SUIVI_TEXT_MAX = 300
/** Libellés de dossiers déjà connus rappelés au modèle (un même dossier garde le même nom, clé du remplacement). */
export const SUIVI_KNOWN_LABELS = 30
/** Lignes relues pour trouver ces libellés (les plus récentes) : lecture bornée, filtre sensible sur chacune. */
const SUIVI_KNOWN_LABELS_SCAN = 500
/** Plafond d'appels d'un passage quand l'appelant n'en donne pas (un cycle de l'import automatique). */
export const SUIVI_DEFAULT_MAX_CALLS = 30
/** Sorties illisibles d'un même fait au-delà desquelles il n'est plus relu. */
export const SUIVI_MAX_TENTATIVES = 2

export const SUIVI_SYSTEM_V1 = `Tu relis des souvenirs passagers extraits de conversations de travail entre le propriétaire de cette mémoire et ses assistants IA. La plupart sont du bruit de chantier ; environ un sur six dit où en est un dossier du propriétaire : ce sont eux qu'il faut repérer, sans en oublier.

Chaque entrée porte : n (numéro dans le lot), date (jour de la conversation, quand il est connu), texte.

À retenir (suivi "dossier") :
- une tâche, une échéance, un rendez-vous, une réponse ou une décision attendue sur un sujet du propriétaire : démarche (impôts, banque, administration), client, devis, facture, commande, publicité, publication, livraison, app à soumettre ou à installer pour un essai, tournage, spectacle, formation, personne à relancer. Toute phrase qui annonce une date ou un délai à venir (« demain », « d'ici », « avant le », « le 20/11 à 18 h ») pour un de ces sujets est retenue, même quand le projet est une app ou un logiciel : seul le travail sur le code lui-même est exclu ;
- l'emplacement d'un DOCUMENT du propriétaire rangé dans ses dossiers (Documents, Téléchargements, disque externe, dossier d'un projet ou d'une étude) : livrable, rapport ou étude rendue, plan, maquette, notes de recherche, photos ou rushes, pièce d'un client, fichier de décisions, point de reprise. Le dossier est alors le nom de ce document ou de son projet.
"clos" si la phrase dit ce dossier fini, payé, envoyé, abandonné ou classé.

Jamais retenus :
- l'avancement d'un chantier de code ou de calcul : tests, build, commit, branche, fusion ou comparaison de versions de travail, corrections en cours, outil construit, banc d'essai, version numérotée d'un essai ;
- un chemin de travail technique : scratchpad, dossier temporaire, code source, scripts, journaux, copie de travail, dossier de chantier ou de fusion d'un agent ;
- une consigne à un agent, ce qu'un agent dit qu'il va faire, le rapport interne qu'un agent doit rendre, un bilan de session ;
- un détail d'écran, un réglage, un chiffre de l'instant.

Pour chaque souvenir retenu :
- suivi : "dossier" ou "clos" ;
- dossier : le dossier en 2 à 6 mots précis (« DSN de la société X », pas « administratif ») ; reprends le libellé d'un dossier déjà connu quand c'est le même ;
- echeance : date limite AAAA-MM-JJ calculée depuis la date de l'entrée (« jeudi », « demain ») ; sinon omise.

Exemples (inventés) :
- « Le cabinet X doit déposer les DSN avant jeudi. » (date 2026-03-09 lun.) → suivi "dossier", dossier "DSN du cabinet X", echeance "2026-03-12".
- « Le devis signé du client Y est rangé dans Documents/Clients/Y. » → suivi "dossier", dossier "devis du client Y".
- « Le rapport de l'étude Z est enregistré dans Etude-Z/reports/rapport.md. » → suivi "dossier", dossier "rapport de l'étude Z".
- « La facture de mars du client Y est payée. » → suivi "clos", dossier "facture de mars du client Y".
- « La campagne de publicité s'arrête demain à 18 h. » (date 2026-03-09 lun.) → suivi "dossier", dossier "campagne de publicité", echeance "2026-03-10".
- « La version d'essai de l'app doit être installée sur le téléphone avant vendredi. » (date 2026-03-09 lun.) → suivi "dossier", dossier "essai de l'app sur téléphone", echeance "2026-03-13".
- « Les 42 tests passent, le build est poussé. » → non retenu.
- « La version f12 fusionnée attend le banc complet dans fusion/f12. » → non retenu.
- « L'agent doit rendre son rapport dans le scratchpad. » → non retenu.

Réponds UNIQUEMENT avec un objet JSON : {"items":[{"n":7,"suivi":"dossier","dossier":"...","echeance":"AAAA-MM-JJ"}]}. N'écris que les souvenirs retenus ; {"items":[]} si aucun.`

/** Consignes complètes : la grille neutre, le contexte local du propriétaire (réglages du registre, jamais le dépôt). */
export function buildSuiviSystem(owner: { display_name: string | null; context: string | null } = { display_name: null, context: null }): string {
  const bits: string[] = []
  const name = owner.display_name?.trim()
  const context = owner.context?.trim()
  if (name) bits.push(`Le propriétaire s'appelle ${name.slice(0, 80)}.`)
  if (context) bits.push(context.slice(0, 600))
  return bits.length > 0 ? `${SUIVI_SYSTEM_V1}\n\nContexte du propriétaire : ${bits.join(' ')}` : SUIVI_SYSTEM_V1
}

/** Consignes d'un lot : les dossiers déjà connus de la base, pour garder un même nom. */
function systemWithLabels(system: string, labels: readonly string[]): string {
  return labels.length === 0 ? system : `${system}\n\nDossiers déjà connus : ${labels.join(' ; ')}`
}

/** Message d'un lot : une ligne JSON par souvenir, numérotées à partir de 1. */
export function renderSuiviBatch(items: ReadonlyArray<{ date: string | null; texte: string }>): string {
  return (
    'Souvenirs à relire :\n' +
    items.map((it, i) => JSON.stringify({ n: i + 1, ...(it.date ? { date: it.date } : {}), texte: it.texte })).join('\n')
  )
}

export interface ParsedSuiviItem {
  suivi: 'dossier' | 'clos'
  dossier: string | null
  echeance: string | null
}

/**
 * Lit la réponse : seuls les souvenirs retenus y figurent (les autres valent
 * `non`). Sans JSON lisible ou sans liste `items` : lève (le lot est renvoyé
 * une fois). Un numéro hors du lot, en double ou un `suivi` hors grille est ignoré.
 */
export function parseSuiviBatch(raw: string, size: number): Map<number, ParsedSuiviItem> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start === -1 || end <= start) throw new Error('suivi : réponse du modèle sans JSON')
    try {
      parsed = JSON.parse(raw.slice(start, end + 1))
    } catch {
      throw new Error('suivi : réponse du modèle illisible')
    }
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).items)
      ? ((parsed as Record<string, unknown>).items as unknown[])
      : null
  if (!list) throw new Error('suivi : la réponse du modèle ne contient pas de liste « items »')
  const out = new Map<number, ParsedSuiviItem>()
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const r = entry as Record<string, unknown>
    const n = typeof r.n === 'number' ? r.n : Number(r.n)
    if (!Number.isInteger(n) || n < 1 || n > size || out.has(n)) continue
    const suivi = typeof r.suivi === 'string' ? r.suivi.trim().toLowerCase() : ''
    if (suivi !== 'dossier' && suivi !== 'clos') continue
    out.set(n, { suivi, dossier: cleanDossier(r.dossier), echeance: validDay(r.echeance) })
  }
  return out
}

export interface SuiviPassContext {
  dbs: EngineDb[]
  /** Moteur PRINCIPAL seul (`primaryEngine`) ; null : aucun appel possible. */
  llm: LlmProvider | null
  budget: TriageBudget
  /** Consignes (avec le contexte du propriétaire) ; les dossiers connus s'y ajoutent par base. */
  system: string
  /** Borne basse (ISO) de la date de conversation. */
  since: string
  maxCalls: number
  ids: readonly string[] | null
  dryRun: boolean
  redact(text: string): { text: string; secrets: number }
  shouldStop(): TriageStopReason | null
  onProgress(): void
  status: TriageRunStatus
  report: SuiviRunReport
  now(): string
  retryDelayMs: number
  batchSize?: number
  window?: number
  yieldFn?: () => Promise<void>
}

class StopPass extends Error {
  constructor(readonly reason: TriageStopReason) {
    super(reason)
  }
}

export function emptySuiviReport(): SuiviRunReport {
  return {
    dbs_read: 0,
    dbs_skipped: 0,
    candidates: 0,
    sensibles: 0,
    sent: 0,
    dossiers: 0,
    clos: 0,
    non: 0,
    echecs: 0,
    llm_calls: 0,
    calls_estimate: 0,
    stopped: null,
    note: null,
    provider: null,
    model: null,
  }
}

/**
 * Éphémères à relire d'une fenêtre de rowid (alias f = facts, t =
 * fact_triage) : en attente, représentants d'amas, ni redite d'un actif, ni
 * faux, ni corrigés à la main, ni marqués sensibles, jamais lus par le suivi
 * (ou une seule sortie illisible), dans la fenêtre de dates.
 */
const SCAN_SQL = `SELECT f.id AS id, f.fact AS fact, COALESCE(t.conversation_at, f.created_at) AS at, t.suivi_tentatives AS tries
  FROM facts f JOIN fact_triage t ON t.fact_id = f.id
  WHERE f.rowid > ? AND f.rowid <= ?
    AND f.lifecycle_state = 'dormant' AND f.superseded = 0 AND f.deleted_at IS NULL
    AND t.genre = 'ephemere' AND t.verdict IS NULL AND t.corrected_at IS NULL AND t.sensible = 0
    AND (t.amas_id IS NULL OR t.amas_id = t.fact_id) AND t.same_as_active IS NULL
    AND (t.suivi_version IS NULL OR (t.suivi = 'echec' AND t.suivi_tentatives < ${SUIVI_MAX_TENTATIVES}))
    AND COALESCE(t.conversation_at, f.created_at) >= ?`

/** Une ligne lue par le suivi ; jamais une ligne corrigée à la main. */
const MARK_SQL = `UPDATE fact_triage SET suivi = ?, dossier = ?, echeance = ?, suivi_version = '${SUIVI_PROMPT_VERSION}', suivi_tentatives = ?
  WHERE fact_id = ? AND corrected_at IS NULL`

interface Candidate {
  id: string
  text: string
  at: string
  /** `at` lu une fois (tri du plus récent au plus ancien) ; 0 si illisible. */
  atMs: number
  tries: number
}

const yieldToEventLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

function maxFactRowid(db: Database): number {
  return (db.prepare('SELECT MAX(rowid) AS m FROM facts').get() as { m: number | null }).m ?? 0
}

/**
 * État partagé par toutes les bases d'un passage. `consecutive` : échecs
 * d'affilée (appel en échec, ou sortie encore illisible après son renvoi),
 * remis à 0 seulement par une réponse LUE. `readable` : au moins une réponse
 * lue dans ce passage (le format du moteur marche).
 */
interface PassHealth {
  consecutive: number
  readable: boolean
}

/** Ce qu'un lot a donné, fait par fait (rempli au fil des appels : un arrêt au milieu garde ce qui est déjà reçu). */
interface BatchOutcome {
  results: Map<string, ParsedSuiviItem>
  answered: Set<string>
  unreadable: Set<string>
  refused: Set<string>
}

function emptyOutcome(): BatchOutcome {
  return { results: new Map(), answered: new Set(), unreadable: new Set(), refused: new Set() }
}

/** Passe complète. Rend la raison d'arrêt, ou null si elle est allée au bout. */
export async function runSuiviPass(ctx: SuiviPassContext): Promise<TriageStopReason | null> {
  const health: PassHealth = { consecutive: 0, readable: false }
  const report = ctx.report
  try {
    for (const target of ctx.dbs) {
      // Même test que les catégories sensibles autorisées : la base privée d'un
      // agent du propriétaire, jamais un espace partagé ni un agent OpenClaw.
      if (!target.privateAgent) {
        report.dbs_skipped++
        ctx.status.dbs_done++
        continue
      }
      report.dbs_read++
      await new SuiviDbPass(ctx, target, health).run()
      ctx.status.dbs_done++
      ctx.onProgress()
    }
    return null
  } catch (err) {
    if (err instanceof StopPass) {
      report.stopped = err.reason
      if (err.reason === 'reserve') report.note = `réserve de l’abonnement atteinte : ${ctx.status.error ?? 'moteur à sec'} ; la suite au prochain passage`
      if (err.reason === 'max_calls') report.note = `plafond de ${ctx.maxCalls} appels atteint ; la suite au prochain passage`
      if (err.reason === 'circuit') {
        report.note = `coupe-circuit après ${CIRCUIT_BREAKER_FAILURES} échecs d’affilée (${ctx.status.error ?? 'moteur en échec'}) : rien n’est marqué pour ces lots, la suite au prochain passage`
      }
      return err.reason
    }
    throw err
  }
}

class SuiviDbPass {
  private readonly db: Database
  private labels: string[] = []
  private readonly mark: Statement
  /** Garde sensible du moteur active : ce qu'elle refuserait n'est jamais envoyé, consignes comprises. */
  private readonly gated: boolean
  /**
   * Souvenirs d'un lot illisible après son renvoi, pas encore marqués `echec` :
   * marqués dès qu'une réponse est lue dans le passage (le format marche, le
   * raté est propre au lot), jetés au coupe-circuit (format cassé : ils
   * repartiront tels quels quand il reviendra).
   */
  private pending: Candidate[] = []

  constructor(
    private readonly ctx: SuiviPassContext,
    private readonly target: EngineDb,
    private readonly health: PassHealth,
  ) {
    this.db = target.store.db
    this.mark = this.db.prepare(MARK_SQL)
    this.gated = isSensitiveGated(ctx.llm)
  }

  private checkStop(): void {
    const reason = this.ctx.shouldStop()
    if (reason) throw new StopPass(reason)
  }

  /** Libellé gardé en base : jamais sensible pour CETTE base (catégories autorisées comprises), comme les textes. */
  private storableLabel(label: string): boolean {
    return !isSensitive(label, this.target.sensitiveAllow)
  }

  /**
   * Libellé rappelé dans les consignes. Celles-ci ne passent pas par la garde
   * du moteur (elle ne lit que le contenu) : garde active, le filtre strict
   * s'y applique aussi, comme aux textes envoyés.
   */
  private sendableLabel(label: string): boolean {
    return this.storableLabel(label) && !(this.gated && isSensitive(label))
  }

  async run(): Promise<void> {
    const candidates = await this.scan()
    const report = this.ctx.report
    report.candidates += candidates.length
    // Filtre sensible de CETTE base (catégories autorisées comprises) : relu sur
    // le texte, comme le tri. Jamais envoyé ; marqué lu (aucun nouvel essai).
    // Garde du moteur active : son test (strict, sans catégorie autorisée) est
    // fait ICI, sur le texte brut. Sinon un texte autorisé dans la base partait
    // dans le lot, la garde refusait le lot entier, et la découpe coûtait 10 à
    // 40 appels par lot (jamais de progrès quand le plafond tombait au milieu).
    // Le texte brut est jugé au moins aussi sévèrement que le texte masqué, et
    // rien n'est mis au coffre pour un texte qui ne partira pas.
    // Des milliers de textes au premier passage : la main est rendue toutes les
    // ~10 ms (règle n°27), le filtre n'est pas gratuit.
    const sendable: Candidate[] = []
    const sensitive: string[] = []
    const slice = slicer()
    for (const c of candidates) {
      await slice()
      if (isSensitive(c.text, this.target.sensitiveAllow) || (this.gated && (await containsSensitive(c.text)))) sensitive.push(c.id)
      else sendable.push(c)
    }
    report.sensibles += sensitive.length
    const size = Math.max(1, Math.min(200, Math.floor(this.ctx.batchSize ?? SUIVI_BATCH)))
    report.calls_estimate += Math.ceil(sendable.length / size)
    if (this.ctx.dryRun) return
    for (let i = 0; i < sensitive.length; i += 500) {
      const ids = sensitive.slice(i, i + 500)
      this.db.transaction(() => {
        for (const id of ids) this.mark.run(null, null, null, 0, id)
      })()
      this.ctx.status.facts_done += ids.length
      await yieldToEventLoop()
    }
    // Du plus récent au plus ancien : avec un plafond d'appels, les états les plus utiles d'abord.
    sendable.sort((a, b) => b.atMs - a.atMs || b.id.localeCompare(a.id))
    this.labels = await this.knownLabels()
    try {
      for (let i = 0; i < sendable.length; i += size) {
        this.checkStop()
        // Plafond vérifié entre deux lots seulement : un lot commencé va au bout
        // (renvoi, découpe), sinon ses réponses déjà payées étaient perdues.
        if (report.llm_calls >= this.ctx.maxCalls) throw new StopPass('max_calls')
        await this.batch(sendable.slice(i, i + size))
        this.ctx.onProgress()
        await yieldToEventLoop()
      }
    } catch (err) {
      if (err instanceof StopPass) this.settlePending(true, err.reason)
      throw err
    }
    this.settlePending(true, null)
  }

  /** Candidats de la base, par fenêtres de rowid ; chaque fenêtre s'arrête au max relu après la cession. */
  private async scan(): Promise<Candidate[]> {
    const ids = this.ctx.ids
    const stmt = this.db.prepare(ids ? `${SCAN_SQL} AND f.id IN (SELECT value FROM json_each(?))` : SCAN_SQL)
    const idsJson = ids ? JSON.stringify(ids) : null
    const size = Math.max(1, Math.floor(this.ctx.window ?? SCAN_WINDOW))
    const pause = this.ctx.yieldFn ?? yieldToEventLoop
    const out: Candidate[] = []
    for (let last = 0, top = maxFactRowid(this.db); last < top; top = maxFactRowid(this.db)) {
      const hi = Math.min(last + size, top)
      const params: unknown[] = [last, hi, this.ctx.since]
      if (idsJson) params.push(idsJson)
      for (const r of stmt.all(...params) as Array<{ id: string; fact: string; at: string; tries: number | null }>) {
        out.push({ id: r.id, text: r.fact, at: r.at, atMs: Date.parse(r.at) || 0, tries: r.tries ?? 0 })
      }
      last = hi
      await pause()
      // Pause, annulation ou fermeture : arrêt propre, pas une requête sur une base fermée.
      this.checkStop()
    }
    return out
  }

  /**
   * Derniers libellés de dossiers de la base (une lecture bornée par passage,
   * tenue à jour en mémoire ensuite). Ils partent dans les CONSIGNES, que la
   * garde du moteur ne lit pas : seuls les libellés de souvenirs vivants (ni
   * supprimés, ni supersédés, ni faux, ni marqués sensibles), dont ni le
   * libellé ni le texte ne sont sensibles aujourd'hui pour cette base. Un
   * libellé écrit quand une catégorie était autorisée, puis retirée, ne repart
   * donc plus. Un libellé dont UN souvenir est sensible est écarté en entier.
   */
  private async knownLabels(): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT t.dossier AS dossier, f.fact AS fact FROM fact_triage t JOIN facts f ON f.id = t.fact_id
         WHERE t.dossier IS NOT NULL AND t.sensible = 0 AND t.verdict IS NULL AND f.deleted_at IS NULL AND f.superseded = 0
         ORDER BY COALESCE(t.conversation_at, t.triaged_at) DESC LIMIT ?`,
      )
      .all(SUIVI_KNOWN_LABELS_SCAN) as Array<{ dossier: string; fact: string }>
    const blocked = new Set<string>()
    const slice = slicer()
    for (const r of rows) {
      await slice()
      const key = suiviKey(r.dossier)
      if (!key || blocked.has(key)) continue
      if (!this.sendableLabel(r.dossier) || isSensitive(r.fact, this.target.sensitiveAllow) || (this.gated && isSensitive(r.fact))) blocked.add(key)
    }
    const seen = new Set<string>()
    const out: string[] = []
    for (const r of rows) {
      const key = suiviKey(r.dossier)
      if (!key || blocked.has(key) || seen.has(key)) continue
      seen.add(key)
      out.push(r.dossier)
      if (out.length >= SUIVI_KNOWN_LABELS) break
    }
    return out
  }

  /** Libellés rendus par le modèle, rappelés aux lots suivants : les sensibles n'y entrent pas. */
  private rememberLabels(found: Iterable<string>): void {
    const next = [...[...found].filter(l => this.sendableLabel(l)), ...this.labels]
    this.labels = [...new Set(next)].slice(0, SUIVI_KNOWN_LABELS)
  }

  /**
   * Un lot : un appel (renvoi et découpe compris), puis une transaction qui
   * écrit ce qui a été reçu. Un arrêt au milieu (réserve, coupe-circuit) écrit
   * d'abord les réponses déjà obtenues, puis remonte.
   */
  private async batch(chunk: Candidate[]): Promise<void> {
    const outcome = emptyOutcome()
    let stop: StopPass | null = null
    try {
      await this.classify(chunk, 0, outcome)
    } catch (err) {
      if (!(err instanceof StopPass)) throw err
      stop = err
    }
    const report = this.ctx.report
    const rows: Array<[string | null, string | null, string | null, number, string]> = []
    const found: string[] = []
    for (const c of chunk) {
      if (outcome.refused.has(c.id)) {
        // Refusé seul par la garde sensible du moteur : rien n'est parti ; marqué lu comme un sensible.
        rows.push([null, null, null, c.tries, c.id])
        report.sensibles++
        continue
      }
      if (outcome.unreadable.has(c.id)) {
        this.pending.push(c)
        continue
      }
      if (!outcome.answered.has(c.id)) continue
      const item = outcome.results.get(c.id)
      report.sent++
      if (!item) {
        rows.push(['non', null, null, c.tries, c.id])
        report.non++
        continue
      }
      // Libellé sensible pour cette base (le texte ne l'était pas) : le suivi est
      // gardé sans lui. Il n'entrerait ni dans le préfixe validé, ni dans les
      // consignes des lots suivants (que la garde du moteur ne lit pas).
      const dossier = item.dossier && this.storableLabel(item.dossier) ? item.dossier : null
      rows.push([item.suivi, dossier, item.echeance, c.tries, c.id])
      if (item.suivi === 'dossier') report.dossiers++
      else report.clos++
      if (dossier) found.push(dossier)
    }
    if (rows.length > 0) {
      // Une transaction par lot.
      this.db.transaction(() => {
        for (const r of rows) this.mark.run(...r)
      })()
      this.ctx.status.facts_done += rows.length
      this.rememberLabels(found)
    }
    if (stop) throw stop
    this.settlePending(false, null)
  }

  /**
   * Sorties illisibles en attente. Une réponse lue dans le passage : marquées
   * `echec` (le raté est propre au lot). Sinon, en fin de base ou à l'arrêt :
   * au coupe-circuit, rien (format cassé) ; ailleurs, seulement les souvenirs
   * déjà ratés une fois quand le format marchait (un lot seul et toujours
   * illisible n'est pas relu à chaque passage) ; les autres repartiront.
   */
  private settlePending(final: boolean, reason: TriageStopReason | null): void {
    if (this.pending.length === 0) return
    if (!this.health.readable && !final) return
    const keep = this.health.readable ? this.pending : reason === 'circuit' ? [] : this.pending.filter(c => c.tries >= 1)
    const dropped = this.pending.length - keep.length
    this.pending = []
    if (dropped > 0 && reason !== 'circuit' && !this.ctx.report.note) {
      this.ctx.report.note = `${dropped} souvenir(s) aux sorties illisibles, sans aucune réponse lue dans ce passage : rien de marqué, repris au prochain passage`
    }
    if (keep.length === 0) return
    this.db.transaction(() => {
      for (const c of keep) this.mark.run('echec', null, null, c.tries + 1, c.id)
    })()
    this.ctx.report.echecs += keep.length
    this.ctx.status.facts_done += keep.length
  }

  /**
   * Un appel (et ses renvois), résultats ajoutés à `out` au fil de l'eau : la
   * réponse lue (`answered`, `results`), une sortie illisible deux fois
   * (`unreadable`) ou un refus de la garde sensible isolé (`refused`). Un appel
   * en échec n'ajoute rien : le lot n'est pas marqué, il repartira au passage suivant.
   */
  private async classify(chunk: Candidate[], attempt: number, out: BatchOutcome, retried = false): Promise<void> {
    const llm = this.ctx.llm
    if (!llm) throw new StopPass('circuit')
    const report = this.ctx.report
    // Masquage au moment d'envoyer (pas au repérage) : un plafond d'appels
    // atteint ne met au coffre aucun secret d'un texte jamais envoyé.
    const items = chunk.map(c => ({ date: dayLabel(c.at), texte: this.ctx.redact(c.text).text.slice(0, SUIVI_TEXT_MAX) }))
    const prompt = renderSuiviBatch(items)
    const system = systemWithLabels(this.ctx.system, this.labels)
    const maxTokens = Math.min(4096, 200 + 40 * chunk.length)
    let reservation
    try {
      reservation = this.ctx.budget.reserveCompletion(system.length + prompt.length, maxTokens)
    } catch (err) {
      if (err instanceof TriageBudgetError) throw new StopPass('budget')
      throw err
    }
    let text: string
    try {
      const res = await completeDetailed(llm, { system, prompt, json: true, temperature: 0, maxTokens, timeoutMs: TRIAGE_LLM_TIMEOUT_MS, task: 'tri' })
      this.ctx.budget.settleCompletion(reservation, res.usage, res.text.length)
      text = res.text
      report.llm_calls++
      this.syncCounters()
    } catch (err) {
      // Réserve d'abonnement atteinte, ou tous les moteurs mis de côté : rien
      // n'est parti. Arrêt net, rien n'est marqué, aucune bascule.
      if (isSubscriptionReserveError(err) || isEnginesBenchedError(err)) {
        this.ctx.budget.fail(reservation, { notSent: true })
        this.syncCounters()
        this.ctx.status.error = describeError(err)
        throw new StopPass('reserve')
      }
      const refused = isSensitiveContentError(err)
      this.ctx.budget.fail(reservation, { outputBilled: err instanceof LlmTimeoutError, notSent: refused || isNetworkDown(err) })
      if (!refused) report.llm_calls++
      this.syncCounters()
      if (refused) {
        // Garde sensible du moteur malgré le tri fait avant (motif à cheval sur
        // deux souvenirs) : le lot est coupé en deux jusqu'à isoler le souvenir refusé.
        if (chunk.length === 1) {
          out.refused.add(chunk[0]!.id)
          return
        }
        const half = Math.ceil(chunk.length / 2)
        await this.classify(chunk.slice(0, half), attempt, out)
        await this.classify(chunk.slice(half), attempt, out)
        return
      }
      // Sortie coupée : traitée comme une sortie illisible (renvoi, puis échec).
      if (err instanceof LlmTruncatedError) return this.unreadable(chunk, attempt, out)
      if (!retried && isTransient(err) && !this.ctx.shouldStop()) {
        await new Promise(resolve => setTimeout(resolve, this.ctx.retryDelayMs))
        return this.classify(chunk, attempt, out, true)
      }
      this.failure(describeError(err))
      return
    }
    let parsed: Map<number, ParsedSuiviItem>
    try {
      parsed = parseSuiviBatch(text, chunk.length)
    } catch {
      return this.unreadable(chunk, attempt, out)
    }
    // Réponse LUE : le format du moteur marche, le coupe-circuit repart de zéro.
    this.health.consecutive = 0
    this.health.readable = true
    chunk.forEach((c, i) => {
      out.answered.add(c.id)
      const item = parsed.get(i + 1)
      if (item) out.results.set(c.id, item)
    })
  }

  /**
   * Sortie illisible : un renvoi du même lot. Encore illisible : un échec
   * d'affilée de plus (une réponse qui revient mais ne se lit pas n'est pas un
   * succès), et le lot attend son marquage `echec` (settlePending).
   */
  private async unreadable(chunk: Candidate[], attempt: number, out: BatchOutcome): Promise<void> {
    if (attempt === 0) return this.classify(chunk, 1, out)
    this.failure('sortie du modèle illisible deux fois de suite (format de réponse changé ?)')
    for (const c of chunk) out.unreadable.add(c.id)
  }

  /** Un échec d'affilée de plus ; au 3e, coupe-circuit (le lot en cours n'est pas marqué). */
  private failure(error: string): void {
    this.health.consecutive++
    this.ctx.status.error = error
    if (this.health.consecutive >= CIRCUIT_BREAKER_FAILURES) throw new StopPass('circuit')
  }

  private syncCounters(): void {
    const c = this.ctx.budget.counters
    const s = this.ctx.status
    s.spent_usd = c.spent_usd
    s.tokens_in = c.tokens_in
    s.tokens_out = c.tokens_out
    s.llm_calls = c.llm_calls
  }
}
