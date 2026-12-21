/**
 * Indices d'identité de l'écran Partage : repérer, dans la mémoire d'un
 * agent, les faits qui parlent du propriétaire (son nom, son entreprise, ses
 * préférences) pour les proposer au scope `user`.
 *
 * Les NOMS viennent uniquement de ce que l'utilisateur déclare : son nom
 * (human_users), le nom de son organisation s'il l'a changé, et le réglage
 * `owner.context` déjà lu par les passes de tri. Le dépôt est public et sert
 * à n'importe qui : aucun nom de personne ou d'entreprise n'est écrit ici.
 */

/** Mots génériques qui signalent un fait sur l'utilisateur, quelle que soit la personne. */
export const GENERIC_IDENTITY_CUES: readonly string[] = [
  'utilisateur', 'préfère', 'prefere', 'aime', 'déteste', 'deteste', 'veut', 'identité', 'identity',
  'son nom', 'mon nom', 'email', 'courriel', 'téléphone', 'adresse', 'anniversaire', 'langue',
]

/** Catégories qui, à elles seules, rendent un fait un peu plus « identitaire ». */
const IDENTITY_CATEGORIES = new Set(['identity', 'preference', 'profil', 'profile', 'user', 'savoir'])

/**
 * Mots outils qu'une phrase de contexte met en majuscule en début de phrase :
 * ce ne sont pas des noms propres, et chacun gonflerait le score de presque
 * tous les faits.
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
 * Indices à chercher, repliés (minuscules, sans accents) et sans doublon.
 * - `names` : noms déclarés (utilisateur, organisation) ; chaque mot de plus
 *   de 2 lettres compte.
 * - `context` : texte libre du propriétaire ; seuls ses mots à MAJUSCULE
 *   (noms propres, sigles) comptent, une phrase entière ferait de chaque
 *   mot courant un indice.
 */
export function identityCues(input: { names?: ReadonlyArray<string | null | undefined>; context?: string | null }): string[] {
  const cues = new Set<string>()
  for (const name of input.names ?? []) {
    for (const token of (name ?? '').split(/[^\p{L}\p{N}'’-]+/u)) {
      const folded = foldIdentityText(token)
      if (folded.length > 2) cues.add(folded)
    }
  }
  for (const token of (input.context ?? '').match(/\p{Lu}[\p{L}\p{N}-]*/gu) ?? []) {
    const folded = foldIdentityText(token)
    if (folded.length > 2 && !CONTEXT_STOPWORDS.has(folded)) cues.add(folded)
  }
  for (const cue of GENERIC_IDENTITY_CUES) cues.add(foldIdentityText(cue))
  return [...cues]
}

/**
 * Score d'un fait : 2 points par indice long (plus de 4 lettres), 1 par indice
 * court, +1 si sa catégorie est identitaire. Le seuil (2) reste à l'appelant.
 */
export function identityScore(text: string, category: string, cues: readonly string[]): number {
  const folded = foldIdentityText(text)
  let score = 0
  for (const cue of cues) if (folded.includes(cue)) score += cue.length > 4 ? 2 : 1
  if (IDENTITY_CATEGORIES.has(category.toLowerCase())) score += 1
  return score
}
