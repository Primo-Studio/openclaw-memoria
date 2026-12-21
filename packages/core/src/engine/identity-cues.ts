/**
 * Indices d'identité de l'écran Partage : repérer, dans la mémoire d'un
 * agent, les faits qui parlent du propriétaire (son nom, son entreprise, ses
 * préférences) pour les proposer au scope `user`.
 *
 * Les NOMS viennent uniquement de ce que l'utilisateur déclare : son nom
 * (human_users s'il l'a changé, ou le réglage `owner.display_name`), le nom
 * de son organisation s'il l'a changé, et le réglage `owner.context` déjà lu
 * par les passes de tri. Le dépôt est public et sert à n'importe qui : aucun
 * nom de personne ou d'entreprise n'est écrit ici.
 *
 * Deux familles d'indices, comparées différemment :
 * - les mots GÉNÉRIQUES (« préfère », « email »…) en sous-chaîne, comme
 *   depuis toujours : « emails » ou « adresses » doivent compter ;
 * - les noms DÉCLARÉS sur mots entiers : « Studio » ne doit pas réveiller
 *   « LM Studio », ni un prénom court le milieu d'un autre mot.
 */

/** Mots génériques qui signalent un fait sur l'utilisateur, quelle que soit la personne. */
export const GENERIC_IDENTITY_CUES: readonly string[] = [
  'utilisateur', 'préfère', 'prefere', 'aime', 'déteste', 'deteste', 'veut', 'identité', 'identity',
  'son nom', 'mon nom', 'email', 'courriel', 'téléphone', 'adresse', 'anniversaire', 'langue',
]

/** Catégories qui, à elles seules, rendent un fait un peu plus « identitaire ». */
const IDENTITY_CATEGORIES = new Set(['identity', 'preference', 'profil', 'profile', 'user', 'savoir'])

/**
 * Mots d'un nom d'entreprise qui, seuls, désignent n'importe quoi : déclarer
 * « Atelier Brume » ne doit pas faire de « l'atelier du coin », de « Mac
 * Studio » ou de « LM Studio » des faits sur l'utilisateur. Repliés (sans
 * accents, minuscules). Un nom fait UNIQUEMENT de ces mots reste un indice,
 * mais en entier (« Studio Conseil »).
 */
export const GENERIC_NAME_WORDS: ReadonlySet<string> = new Set([
  // formes juridiques
  'sarl', 'sas', 'sasu', 'eurl', 'sci', 'scop', 'scic', 'selarl', 'gie', 'inc', 'ltd', 'llc', 'llp', 'gmbh', 'corp', 'plc',
  // métiers et structures
  'studio', 'studios', 'atelier', 'ateliers', 'agence', 'agences', 'agency', 'groupe', 'group', 'conseil', 'conseils',
  'consulting', 'consultants', 'service', 'services', 'solution', 'solutions', 'societe', 'company', 'compagnie', 'cie',
  'entreprise', 'entreprises', 'cabinet', 'bureau', 'maison', 'lab', 'labs', 'digital', 'media', 'medias', 'production',
  'productions', 'design', 'tech', 'technologies', 'international', 'global', 'associes', 'partners', 'holding',
  'association', 'collectif', 'organisation', 'organization', 'team', 'equipe', 'club', 'france',
  // déterminants qu'un nom peut porter (« Mon Studio », « The Lab »)
  'mon', 'mes', 'notre', 'nos', 'les', 'des', 'the', 'my', 'our',
])

/**
 * Mots outils qu'une phrase de contexte met en majuscule hors début de
 * phrase (titres, listes) : ce ne sont pas des noms propres, et chacun
 * gonflerait le score de presque tous les faits.
 */
const CONTEXT_STOPWORDS = new Set([
  'les', 'une', 'des', 'elle', 'ils', 'elles', 'son', 'ses', 'pour', 'dans', 'avec', 'sur', 'par',
  'chez', 'cet', 'cette', 'ces', 'nous', 'vous', 'mais', 'depuis', 'aussi', 'leur', 'leurs', 'notre',
  'votre', 'tout', 'tous', 'toute', 'toutes', 'est', 'sont', 'qui', 'que', 'quand', 'comme',
  'the', 'she', 'his', 'her', 'they', 'this', 'that', 'with', 'for', 'from', 'and', 'our', 'their',
])

/** Minuscules sans accents : « Rémi » et « remi » doivent se retrouver. */
export function foldIdentityText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase()
}

/**
 * Texte replié réduit à ses mots, séparés par une espace et bordés d'une
 * espace : « Atelier-Brume.example » devient « atelier brume example ». Chercher
 * ` ${indice} ` dedans compare alors sur mots entiers, sans regex par indice.
 */
function wordText(text: string): string {
  return ` ${foldIdentityText(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
}

/** Mots d'un fragment (repliés), sans les lettres isolées d'une élision (« l'Atelier »). */
function wordsOf(fragment: string): string[] {
  return wordText(fragment).trim().split(' ').filter(w => w.length > 1)
}

/** Ajoute un indice déclaré s'il est assez long pour ne pas tout attraper. */
function addDeclared(cues: Set<string>, words: string[]): void {
  const cue = words.join(' ')
  if (cue.replace(/ /g, '').length > 2) cues.add(cue)
}

/** Indices prêts à comparer : les noms déclarés à part, ils se comparent sur mots entiers. */
export interface IdentityCues {
  /** Noms déclarés (mots ou noms entiers), repliés. Vide : l'utilisateur n'a rien déclaré. */
  declared: string[]
  /** Mots génériques, repliés, comparés en sous-chaîne. */
  generic: string[]
}

/**
 * Indices à chercher, repliés et sans doublon.
 * - `names` : noms déclarés (utilisateur, organisation). Chaque mot (un mot
 *   composé « Jean-Baptiste » reste un seul indice) compte, sauf les mots
 *   génériques d'entreprise ; un nom fait seulement de ces mots compte en
 *   entier.
 * - `context` : texte libre du propriétaire. Seuls ses mots à MAJUSCULE hors
 *   début de phrase comptent (noms propres) : la majuscule de « Travaille »
 *   ou de « Mon » en tête de phrase ne dit rien. En tête de phrase, seul un
 *   sigle ou un mot à casse interne (« CLI », « SketchBox ») est gardé.
 */
export function identityCues(input: { names?: ReadonlyArray<string | null | undefined>; context?: string | null }): IdentityCues {
  const declared = new Set<string>()
  for (const name of input.names ?? []) {
    const units = (name ?? '').split(/\s+/).map(wordsOf).filter(u => u.length > 0)
    const specific = units.filter(u => !u.every(w => GENERIC_NAME_WORDS.has(w)))
    if (specific.length > 0) for (const u of specific) addDeclared(declared, u.filter(w => !GENERIC_NAME_WORDS.has(w)))
    else if (units.length > 0) addDeclared(declared, units.flat())
  }
  const context = input.context ?? ''
  // Pas de majuscule au milieu d'un mot : « iPhone » ne fait pas de « phone » un nom.
  for (const m of context.matchAll(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}'’-]*/gu)) {
    const token = m[0]
    const atSentenceStart = /(^|[.!?…:;\n])[\s«"“'‘(*•-]*$/u.test(context.slice(0, m.index))
    const marked = /\p{N}/u.test(token) || /\p{Lu}/u.test(token.slice(1))
    if (atSentenceStart && !marked) continue
    const words = wordsOf(token).filter(w => !GENERIC_NAME_WORDS.has(w) && !CONTEXT_STOPWORDS.has(w))
    if (words.length > 0) addDeclared(declared, words)
  }
  return {
    declared: [...declared],
    generic: [...new Set(GENERIC_IDENTITY_CUES.map(foldIdentityText))],
  }
}

/**
 * Score d'un fait : 2 points par indice long (plus de 4 lettres), 1 par indice
 * court, +1 si sa catégorie est identitaire. Le seuil (2) reste à l'appelant.
 * Chaque indice compte une fois : avec le nom par défaut « Utilisateur »,
 * l'ancien calcul comptait ce mot deux fois (nom + mot générique) ; ce nom
 * n'est plus un indice déclaré, le mot générique suffit.
 */
export function identityScore(text: string, category: string, cues: IdentityCues): number {
  const folded = foldIdentityText(text)
  const words = wordText(text)
  let score = 0
  for (const cue of cues.generic) if (folded.includes(cue)) score += cue.length > 4 ? 2 : 1
  for (const cue of cues.declared) if (words.includes(` ${cue} `)) score += cue.replace(/ /g, '').length > 4 ? 2 : 1
  if (IDENTITY_CATEGORIES.has(category.toLowerCase())) score += 1
  return score
}

/** Réglages où l'utilisateur déclare qui il est (lus aussi par les passes de tri). */
export const OWNER_NAME_SETTING = 'owner.display_name'
export const OWNER_CONTEXT_SETTING = 'owner.context'
/** Bornes : un nom tient sur une ligne, un contexte sur quelques phrases (il part aussi dans les consignes de tri). */
export const OWNER_NAME_MAX = 200
export const OWNER_CONTEXT_MAX = 2000

/** Ce que l'utilisateur a déclaré sur lui-même, et s'il en sort au moins un nom à chercher. */
export interface OwnerProfile {
  display_name: string | null
  context: string | null
  declared: boolean
}
