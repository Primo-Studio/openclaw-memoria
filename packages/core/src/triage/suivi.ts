/**
 * SUIVI DES DOSSIERS : règles communes (sans accès aux bases).
 *
 * Un éphémère qui dit où en est un dossier du propriétaire (tâche à faire,
 * échéance, réponse attendue, emplacement d'un document, décision en
 * attente) porte `suivi = 'dossier'` (ou `'clos'` quand le dossier est fini).
 * Validé par la promotion du suivi, il devient actif pour un temps borné :
 * sa date de conversation plus `[triage] suivi_jours`, raccourci par une
 * échéance proche ou par un état plus récent du même dossier. Rien n'est
 * jamais supersédé (règle de la couche 18 : aucune supersession automatique) :
 * l'ancien état expire, il reste lisible en base.
 *
 * Ici : la date montrée au modèle, le préfixe posé sur le texte validé, la clé
 * d'un dossier et le calcul des expirations. Une seule fonction de date pour
 * le lot et pour le préfixe : les deux ne peuvent pas se contredire.
 */

const DAY_MS = 86_400_000

/** Vie d'un état `clos` après sa date de conversation (il dit que c'est fini : utile quelques jours). */
export const SUIVI_CLOS_DAYS = 7
/** Marge après l'échéance d'un dossier : on parle encore d'une échéance manquée ou tout juste passée. */
export const SUIVI_ECHEANCE_GRACE_DAYS = 14
/** Un état plus récent du même dossier ramène l'ancien à sa date plus ce délai. */
export const SUIVI_REPLACE_DAYS = 14
/** Idem quand l'état plus récent dit le dossier clos. */
export const SUIVI_REPLACE_CLOS_DAYS = 3

/**
 * Condition SQL (alias `f` = facts) : le fait n'est pas un souvenir validé
 * par la promotion du suivi (texte préfixé ET date d'expiration). Un tel
 * souvenir n'entre dans aucun thème : un thème perd son nom dès qu'un de ses
 * faits expire (règle du rappel), un état de dossier arrivé à échéance
 * l'aurait retiré à tout le sujet, décisions durables comprises.
 * Le test ne lit que le fait, jamais la ligne de tri : une ligne réécrite plus
 * tard (reclassement, correction) ne le rend pas rangeable. Un fait actif
 * marqué `suivi` par le tri mais validé autrement (déclaré par un agent,
 * validé à la main) n'a ni préfixe ni expiration : il garde son thème ; un
 * souvenir de suivi rendu durable (expiration retirée) n'expire plus : il
 * peut en recevoir un.
 */
export const NOT_SUIVI_FACT = "NOT (substr(f.fact, 1, 7) = '[suivi ' AND f.expires_at IS NOT NULL)"

const JOURS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.']

const pad = (n: number): string => String(n).padStart(2, '0')

/**
 * Jour (AAAA-MM-JJ) d'un horodatage, à l'heure de la machine : c'est celle du
 * propriétaire, qui dit « demain » ou « jeudi » à son heure. null si illisible.
 */
export function localDay(at: string | null | undefined): string | null {
  if (!at) return null
  const ms = Date.parse(at)
  if (!Number.isFinite(ms)) return null
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Date montrée au modèle : « 2026-11-14 sam. » (le jour de la semaine sert à calculer « jeudi »). null si illisible. */
export function dayLabel(at: string | null | undefined): string | null {
  const day = localDay(at)
  if (!day) return null
  return `${day} ${JOURS[new Date(Date.parse(at!)).getDay()]}`
}

/** Une date AAAA-MM-JJ qui existe au calendrier (pas de 2026-02-30), sinon null. */
export function validDay(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const t = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return null
  const ms = Date.parse(`${t}T00:00:00.000Z`)
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== t) return null
  return t
}

/**
 * Libellé de dossier propre : espaces repliés, crochets, séparateur « · » et
 * retours à la ligne retirés (le préfixe doit rester lisible et se relire),
 * 60 caractères au plus. null si vide.
 */
export function cleanDossier(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const t = value
    .replace(/[[\]·]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim()
  return t.length === 0 ? null : t
}

/**
 * Clé d'un dossier : son libellé normalisé (casse, accents, espaces), comme la
 * clé d'un thème au rappel. Deux libellés qui ne diffèrent que par la casse ou
 * un accent désignent le même dossier. null : pas de dossier, pas de remplacement.
 */
export function suiviKey(dossier: string | null | undefined): string | null {
  if (!dossier) return null
  const k = dossier
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
  return k.length === 0 ? null : k
}

/** Le texte porte déjà un préfixe de suivi (validation refaite, copie) : il n'en reçoit pas un second. */
export function hasSuiviPrefix(text: string): boolean {
  return text.startsWith('[suivi ')
}

/**
 * Préfixe posé sur le texte validé : « [suivi 2026-11-14 · DSN de la société
 * X · échéance 2026-11-20] ». La date rend l'état compréhensible seul (« jeudi »
 * ne veut plus rien dire trois semaines après), et une redite brute du même
 * texte n'est plus un doublon exact (qui réveillerait le fait sans date).
 */
export function suiviPrefix(at: string, dossier: string | null, echeance: string | null): string {
  const parts = [`suivi ${localDay(at) ?? at.slice(0, 10)}`]
  if (dossier) parts.push(dossier)
  if (echeance) parts.push(`échéance ${echeance}`)
  return `[${parts.join(' · ')}] `
}

/**
 * Échéance retenue : valide au calendrier et tombant le jour de la
 * conversation ou après. Une échéance antérieure est une erreur de calcul du
 * modèle : ni l'expiration ni le préfixe ne s'en servent. null sinon.
 */
export function usableEcheance(at: string, echeance: string | null | undefined): string | null {
  const e = validDay(echeance)
  const day = localDay(at)
  return e && day && e >= day ? e : null
}

/**
 * Expiration d'un souvenir de suivi, en millisecondes, avant tout remplacement :
 *  - `clos` : date de conversation + SUIVI_CLOS_DAYS ;
 *  - `dossier` : date de conversation + `suiviJours`, ramenée à l'échéance +
 *    SUIVI_ECHEANCE_GRACE_DAYS si l'échéance est valide et tombe le jour de la
 *    conversation ou après (une échéance antérieure est une erreur de calcul
 *    du modèle : ignorée).
 * null : date de conversation illisible (le souvenir n'est pas validé).
 */
export function suiviBaseExpiry(
  row: { at: string; suivi: 'dossier' | 'clos'; echeance: string | null },
  suiviJours: number,
): number | null {
  const at = Date.parse(row.at)
  if (!Number.isFinite(at)) return null
  if (row.suivi === 'clos') return at + SUIVI_CLOS_DAYS * DAY_MS
  let exp = at + suiviJours * DAY_MS
  const echeance = usableEcheance(row.at, row.echeance)
  if (echeance) exp = Math.min(exp, Date.parse(`${echeance}T00:00:00.000Z`) + SUIVI_ECHEANCE_GRACE_DAYS * DAY_MS)
  return exp
}

/** Date limite d'un état remplacé par un état plus récent du même dossier (`clos` : plus court). */
export function replacedExpiry(newer: { at: number; suivi: 'dossier' | 'clos' }): number {
  return newer.at + (newer.suivi === 'clos' ? SUIVI_REPLACE_CLOS_DAYS : SUIVI_REPLACE_DAYS) * DAY_MS
}

/** Lecture du réglage `[triage] suivi_jours` : un entier de 1 à 3 650, sinon 0 (éteint). */
export function suiviDays(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(n) || n < 1) return 0
  return Math.min(3650, Math.floor(n))
}
