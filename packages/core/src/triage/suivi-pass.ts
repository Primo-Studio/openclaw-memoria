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
 *    sensible n'est jamais envoyé, il est marqué lu ;
 *  - secrets masqués (valeur au coffre) avant l'envoi, texte coupé à 300 caractères ;
 *  - le moteur PRINCIPAL seul (l'appelant passe `primaryEngine`) : une réserve
 *    d'abonnement atteinte arrête la passe (`reserve`), sans rien marquer et
 *    sans partir chez un moteur de secours ;
 *  - plafond d'appels par passage (`maxCalls`), plafond de dépense vérifié
 *    avant chaque appel, coupe-circuit après 3 échecs d'appel d'affilée ;
 *  - repérage par fenêtres de rowid, main rendue entre deux fenêtres (règle
 *    n°27), une transaction courte par lot ; une ligne corrigée à la main
 *    n'est jamais réécrite.
 * Reprise : une ligne lue porte `suivi_version = 'suivi-v1'` ; un second
 * passage ne fait donc aucun appel. Une sortie illisible deux fois marque le
 * lot `echec` (repris une fois au passage suivant, puis laissé).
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
import type { TriageBudget } from './budget.js'
import { CIRCUIT_BREAKER_FAILURES, describeError, isNetworkDown, isTransient, SCAN_WINDOW, slicer, TRIAGE_LLM_TIMEOUT_MS, type EngineDb } from './engine.js'
import { isSensitive } from './sensitive.js'
import { cleanDossier, dayLabel, validDay } from './suivi.js'
import { SUIVI_PROMPT_VERSION, TriageBudgetError, type SuiviRunReport, type TriageRunStatus, type TriageStopReason } from './types.js'

/** Souvenirs par appel : les consignes font la moitié de l'entrée, de gros lots les amortissent (environ 145 appels pour 13 600 éphémères). */
export const SUIVI_BATCH = 100
/** Texte envoyé par souvenir, au plus (médiane mesurée : 118 caractères ; p90 : 212). */
export const SUIVI_TEXT_MAX = 300
/** Libellés de dossiers déjà connus rappelés au modèle (un même dossier garde le même nom, clé du remplacement). */
export const SUIVI_KNOWN_LABELS = 30
/** Plafond d'appels d'un passage quand l'appelant n'en donne pas (un cycle de l'import automatique). */
export const SUIVI_DEFAULT_MAX_CALLS = 30
/** Sorties illisibles d'un même fait au-delà desquelles il n'est plus relu. */
export const SUIVI_MAX_TENTATIVES = 2

export const SUIVI_SYSTEM_V1 = `Tu relis des souvenirs passagers extraits de conversations de travail entre le propriétaire de cette mémoire et ses assistants IA. Presque tous sont du bruit de chantier. Repère SEULEMENT ceux qui disent où en est un dossier du propriétaire : tâche à faire, échéance, réponse attendue, emplacement d'un document, décision en attente.

Chaque entrée porte : n (numéro dans le lot), date (jour de la conversation, quand il est connu), texte.

Pour chaque souvenir retenu :
- suivi : "dossier" ; "clos" si la phrase dit ce dossier fini, payé, envoyé, abandonné ou classé ;
- dossier : le dossier en 2 à 6 mots précis (« DSN de la société X », pas « administratif ») ; reprends le libellé d'un dossier déjà connu quand c'est le même ;
- echeance : date limite AAAA-MM-JJ calculée depuis la date de l'entrée (« jeudi », « demain ») ; sinon omise.

Jamais retenus : l'avancement technique (tests, build, commit, code, fichier modifié, chemin de travail, scratchpad), une consigne à un agent, un détail d'écran, un réglage, un chiffre de l'instant.

Exemples (inventés) :
- « Le cabinet X doit déposer les DSN avant jeudi. » (date 2026-03-09 lun.) → suivi "dossier", dossier "DSN du cabinet X", echeance "2026-03-12".
- « Le devis signé du client Y est rangé dans Documents/Clients/Y. » → suivi "dossier", dossier "devis du client Y".
- « La facture de mars du client Y est payée. » → suivi "clos", dossier "facture de mars du client Y".
- « Les 42 tests passent, le build est poussé. » → non retenu.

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

/** Passe complète. Rend la raison d'arrêt, ou null si elle est allée au bout. */
export async function runSuiviPass(ctx: SuiviPassContext): Promise<TriageStopReason | null> {
  const failures = { consecutive: 0 }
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
      await new SuiviDbPass(ctx, target, failures).run()
      ctx.status.dbs_done++
      ctx.onProgress()
    }
    return null
  } catch (err) {
    if (err instanceof StopPass) {
      report.stopped = err.reason
      if (err.reason === 'reserve') report.note = `réserve de l’abonnement atteinte : ${ctx.status.error ?? 'moteur à sec'} ; la suite au prochain passage`
      if (err.reason === 'max_calls') report.note = `plafond de ${ctx.maxCalls} appels atteint ; la suite au prochain passage`
      return err.reason
    }
    throw err
  }
}

class SuiviDbPass {
  private readonly db: Database
  private labels: string[] = []
  private readonly mark: Statement

  constructor(
    private readonly ctx: SuiviPassContext,
    private readonly target: EngineDb,
    private readonly failures: { consecutive: number },
  ) {
    this.db = target.store.db
    this.mark = this.db.prepare(MARK_SQL)
  }

  private checkStop(): void {
    const reason = this.ctx.shouldStop()
    if (reason) throw new StopPass(reason)
  }

  async run(): Promise<void> {
    const candidates = await this.scan()
    const report = this.ctx.report
    report.candidates += candidates.length
    // Filtre sensible de CETTE base (catégories autorisées comprises) : relu sur
    // le texte, comme le tri. Jamais envoyé ; marqué lu (aucun nouvel essai).
    // Des milliers de textes au premier passage : la main est rendue toutes les
    // ~10 ms (règle n°27), le filtre n'est pas gratuit.
    const sendable: Candidate[] = []
    const sensitive: string[] = []
    const slice = slicer()
    for (const c of candidates) {
      await slice()
      if (isSensitive(c.text, this.target.sensitiveAllow)) sensitive.push(c.id)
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
    this.labels = this.knownLabels()
    for (let i = 0; i < sendable.length; i += size) {
      this.checkStop()
      await this.batch(sendable.slice(i, i + size))
      this.ctx.onProgress()
      await yieldToEventLoop()
    }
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

  /** Derniers libellés de dossiers de la base (une lecture par passage, tenue à jour en mémoire ensuite). */
  private knownLabels(): string[] {
    const rows = this.db
      .prepare(
        `SELECT dossier, MAX(COALESCE(conversation_at, triaged_at)) AS last FROM fact_triage
         WHERE dossier IS NOT NULL GROUP BY dossier ORDER BY last DESC LIMIT ?`,
      )
      .all(SUIVI_KNOWN_LABELS) as Array<{ dossier: string }>
    return rows.map(r => r.dossier)
  }

  private rememberLabels(found: Iterable<string>): void {
    const next = [...found, ...this.labels]
    this.labels = [...new Set(next)].slice(0, SUIVI_KNOWN_LABELS)
  }

  private async batch(chunk: Candidate[]): Promise<void> {
    const outcome = await this.classify(chunk, 0)
    const report = this.ctx.report
    const results = outcome.results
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
        rows.push(['echec', null, null, c.tries + 1, c.id])
        report.echecs++
        continue
      }
      if (!outcome.answered.has(c.id)) continue
      const item = results.get(c.id)
      report.sent++
      if (!item) {
        rows.push(['non', null, null, c.tries, c.id])
        report.non++
        continue
      }
      rows.push([item.suivi, item.dossier, item.echeance, c.tries, c.id])
      if (item.suivi === 'dossier') report.dossiers++
      else report.clos++
      if (item.dossier) found.push(item.dossier)
    }
    if (rows.length === 0) return
    // Une transaction par lot.
    this.db.transaction(() => {
      for (const r of rows) this.mark.run(...r)
    })()
    this.ctx.status.facts_done += rows.length
    this.rememberLabels(found)
  }

  /**
   * Un appel (et ses renvois). Rend, par fait : la réponse lue (`answered`,
   * `results`), une sortie illisible deux fois (`unreadable`) ou un refus de la
   * garde sensible isolé (`refused`). Un appel en échec ne rend rien : le lot
   * n'est pas marqué, il repartira au passage suivant.
   */
  private async classify(
    chunk: Candidate[],
    attempt: number,
    retried = false,
  ): Promise<{ results: Map<string, ParsedSuiviItem>; answered: Set<string>; unreadable: Set<string>; refused: Set<string> }> {
    const empty = () => ({ results: new Map<string, ParsedSuiviItem>(), answered: new Set<string>(), unreadable: new Set<string>(), refused: new Set<string>() })
    const llm = this.ctx.llm
    if (!llm) throw new StopPass('circuit')
    const report = this.ctx.report
    if (report.llm_calls >= this.ctx.maxCalls) throw new StopPass('max_calls')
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
      this.failures.consecutive = 0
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
        // Garde sensible du moteur (`llm.sensitive_gate`) : le lot est coupé en
        // deux jusqu'à isoler le souvenir refusé, comme au tri.
        if (chunk.length === 1) return { ...empty(), refused: new Set([chunk[0]!.id]) }
        const half = Math.ceil(chunk.length / 2)
        return merge(await this.classify(chunk.slice(0, half), attempt), await this.classify(chunk.slice(half), attempt))
      }
      // Sortie coupée : traitée comme une sortie illisible (renvoi, puis échec).
      if (err instanceof LlmTruncatedError) return this.unreadable(chunk, attempt)
      if (!retried && isTransient(err) && !this.ctx.shouldStop()) {
        await new Promise(resolve => setTimeout(resolve, this.ctx.retryDelayMs))
        return this.classify(chunk, attempt, true)
      }
      this.failures.consecutive++
      this.ctx.status.error = describeError(err)
      if (this.failures.consecutive >= CIRCUIT_BREAKER_FAILURES) throw new StopPass('circuit')
      return empty()
    }
    let parsed: Map<number, ParsedSuiviItem>
    try {
      parsed = parseSuiviBatch(text, chunk.length)
    } catch {
      return this.unreadable(chunk, attempt)
    }
    const out = empty()
    chunk.forEach((c, i) => {
      out.answered.add(c.id)
      const item = parsed.get(i + 1)
      if (item) out.results.set(c.id, item)
    })
    return out
  }

  /** Sortie illisible : un renvoi du même lot, puis le lot est marqué `echec`. */
  private async unreadable(chunk: Candidate[], attempt: number) {
    if (attempt === 0) return this.classify(chunk, 1)
    return { results: new Map<string, ParsedSuiviItem>(), answered: new Set<string>(), unreadable: new Set(chunk.map(c => c.id)), refused: new Set<string>() }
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

function merge(
  a: { results: Map<string, ParsedSuiviItem>; answered: Set<string>; unreadable: Set<string>; refused: Set<string> },
  b: { results: Map<string, ParsedSuiviItem>; answered: Set<string>; unreadable: Set<string>; refused: Set<string> },
) {
  return {
    results: new Map([...a.results, ...b.results]),
    answered: new Set([...a.answered, ...b.answered]),
    unreadable: new Set([...a.unreadable, ...b.unreadable]),
    refused: new Set([...a.refused, ...b.refused]),
  }
}
