/**
 * Mots-outils des THÈMES : ce qui ne nomme jamais un sujet.
 *
 * POURQUOI ce fichier : l'extraction heuristique d'entités prend tout mot
 * capitalisé pour un nom propre. En tête de phrase, « Avant de publier… »,
 * « Chaque semaine… », « Si le build… » donnaient les entités « Avant »,
 * « Chaque », « Si ». Le thème créé par le premier de ces faits prenait ce mot
 * pour nom ET pour ancre, puis aspirait tout fait commençant par le même mot :
 * des centaines de souvenirs sans rapport sous « Avant ». Le seul garde-fou
 * (mention_count < 2) tombait dès la deuxième phrase.
 *
 * Ici, une liste fermée, indépendante du compteur de mentions. Comparaison
 * sans accent ni casse (`normalizeText`).
 */
import { normalizeText } from '../storage/content.js'

/**
 * Mots-outils FR/EN (et quelques ES/PT/DE) : articles, prépositions,
 * conjonctions, pronoms, adverbes de liaison, auxiliaires et verbes de
 * modalité, nombres en lettres. Jamais un libellé, jamais une ancre, jamais un
 * mot-clé de thème.
 *
 * On n'y met PAS de mots qui peuvent nommer un sujet (« nouveau », « code »,
 * « test ») : un mot courant capitalisé en tête de phrase est repéré autrement,
 * par la preuve qu'il s'écrit aussi en minuscules ailleurs (voir topics.ts).
 */
const FUNCTION_WORDS_LIST = [
  // français : articles, déterminants
  'le', 'la', 'les', 'l', 'un', 'une', 'des', 'du', 'de', 'd', 'au', 'aux',
  'ce', 'cet', 'cette', 'ces', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa', 'ses',
  'notre', 'votre', 'nos', 'vos', 'leur', 'leurs', 'chaque', 'aucun', 'aucune', 'tout',
  'tous', 'toute', 'toutes', 'certains', 'certaines', 'plusieurs', 'quelques', 'quelque',
  'autre', 'autres', 'meme', 'memes', 'tel', 'telle', 'tels', 'telles',
  // français : prépositions
  'a', 'en', 'dans', 'sur', 'sous', 'avec', 'sans', 'pour', 'par', 'chez', 'vers', 'entre',
  'avant', 'apres', 'depuis', 'pendant', 'durant', 'des', 'jusqu', 'jusque', 'contre',
  'parmi', 'selon', 'malgre', 'sauf', 'hors', 'aupres', 'envers', 'via', 'afin', 'grace',
  'lors', 'outre',
  // français : conjonctions et liaisons
  'et', 'ou', 'ni', 'mais', 'or', 'donc', 'car', 'si', 'sinon', 'que', 'qu', 'quand',
  'lorsque', 'puisque', 'parce', 'comme', 'alors', 'ainsi', 'puis', 'ensuite', 'enfin',
  'aussi', 'cependant', 'pourtant', 'toutefois', 'neanmoins', 'egalement', 'notamment',
  'surtout', 'tandis', 'soit', 'voire', 'bref', 'sachant',
  // français : pronoms
  'je', 'tu', 'il', 'elle', 'on', 'nous', 'vous', 'ils', 'elles', 'lui', 'eux', 'se', 'y',
  'qui', 'quoi', 'dont', 'ou', 'quel', 'quelle', 'quels', 'quelles', 'lequel', 'laquelle',
  'lesquels', 'lesquelles', 'celui', 'celle', 'ceux', 'celles', 'ceci', 'cela', 'ca',
  'chacun', 'chacune', 'rien', 'personne',
  // français : adverbes
  'ne', 'pas', 'plus', 'moins', 'tres', 'trop', 'peu', 'beaucoup', 'assez', 'autant',
  'presque', 'bien', 'mieux', 'mal', 'deja', 'encore', 'toujours', 'jamais', 'souvent',
  'parfois', 'desormais', 'dorenavant', 'ici', 'la', 'oui', 'non', 'seul', 'seule',
  'seuls', 'seules', 'seulement', 'uniquement', 'vraiment', 'plutot', 'tant', 'comment',
  'pourquoi', 'combien', 'environ', 'ensemble', 'aujourd', 'hui', 'maintenant', 'actuellement',
  // français : auxiliaires, modalité, verbes vides
  'est', 'sont', 'etre', 'etait', 'etaient', 'ete', 'sera', 'seront', 'serait', 'seraient',
  'sois', 'soient', 'ont', 'avoir', 'avait', 'avaient', 'aura', 'auront', 'aurait', 'fait',
  'faits', 'faite', 'faites', 'faire', 'font', 'faut', 'fallait', 'faudra', 'faudrait',
  'peut', 'peuvent', 'pouvoir', 'pourra', 'pourrait', 'doit', 'doivent', 'devoir', 'devra',
  'devrait', 'veut', 'veulent', 'vouloir', 'voudrait', 'va', 'vont', 'aller', 'ira', 'reste',
  // français : nombres et mots de quantité
  'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'dix',
  'deuxieme', 'troisieme', 'point', 'fois',
  'chose', 'choses', 'cas', 'etc',
  // anglais
  'the', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'where', 'while', 'before',
  'after', 'each', 'every', 'all', 'any', 'both', 'either', 'neither', 'some', 'such', 'no',
  'not', 'nor', 'only', 'just', 'also', 'still', 'always', 'never', 'ever', 'often',
  'sometimes', 'here', 'there', 'this', 'that', 'these', 'those', 'it', 'its', 'they', 'them',
  'their', 'theirs', 'we', 'us', 'our', 'you', 'your', 'he', 'she', 'his', 'her', 'him', 'i',
  'me', 'my', 'what', 'which', 'who', 'whom', 'whose', 'why', 'how', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did', 'done', 'doing', 'has', 'have',
  'had', 'having', 'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must',
  'more', 'most', 'less', 'least', 'very', 'too', 'so', 'than', 'as', 'at', 'by', 'for',
  'from', 'in', 'into', 'of', 'on', 'onto', 'out', 'over', 'under', 'to', 'up', 'down',
  'with', 'without', 'within', 'about', 'above', 'below', 'between', 'through', 'during',
  'until', 'since', 'because', 'though', 'although', 'unless', 'once', 'twice', 'one', 'two',
  'three', 'four', 'five', 'first', 'second', 'third', 'last', 'other', 'others',
  'another', 'same', 'own', 'many', 'much', 'few', 'several', 'like', 'even', 'well', 'yet',
  'already', 'now', 'again', 'instead', 'otherwise', 'however', 'therefore', 'thus', 'please',
  // espagnol, portugais, allemand (les plus courants en tête de phrase)
  'el', 'los', 'las', 'del', 'con', 'para', 'por', 'sobre', 'cada', 'antes', 'despues',
  'siempre', 'nunca', 'tambien', 'muy', 'pero', 'porque', 'os', 'um', 'uma', 'em', 'com',
  'depois', 'sempre', 'tambem', 'mas', 'der', 'die', 'das', 'ein', 'eine', 'und', 'oder',
  'mit', 'fur', 'vor', 'nach', 'jeder', 'jede', 'immer', 'nie', 'auch', 'aber', 'wenn',
  // RÔLES de la conversation (21/12/2026) : presque chaque souvenir commence par
  // « L'utilisateur… » ou « L'assistant a indiqué… ». Ces mots ne disent pas de
  // quoi parle un souvenir ; pris comme ancre, « Assistant » réunissait des
  // centaines de souvenirs sans rapport sous « Assistant indiqué ».
  'assistant', 'assistante', 'assistants', 'utilisateur', 'utilisatrice', 'utilisateurs',
  'user', 'users', 'usuario', 'usuaria', 'benutzer', 'nutzer',
  // VERBES DE RAPPORT des souvenirs extraits (« l'assistant a proposé… »,
  // « l'utilisateur souhaite… ») : ils reviennent partout, jamais un sujet.
  // Mesuré le 21/12/2026 : un thème « Assistant proposé » devenait « Proposé ».
  'indique', 'propose', 'recommande', 'precise', 'demande', 'souhaite', 'decide', 'signale',
  'explique', 'confirme', 'note', 'rappele', 'rappelle', 'estime', 'affirme', 'mentionne', 'constate',
  'remarque', 'ajoute', 'repond', 'repondu', 'veut', 'voulu', 'prefere',
  'said', 'says', 'suggested', 'proposed', 'recommended', 'noted', 'asked', 'wants', 'decided',
  'confirmed', 'mentioned', 'indicated', 'explained',
  // Verbes d'action génériques à l'infinitif ou conjugués (« Utiliser », « Propose
  // ajouter ») : ils disent ce qu'on fait, jamais de quoi parle le souvenir.
  'utiliser', 'utilise', 'ajouter', 'ajoute', 'creer', 'cree', 'garder', 'garde', 'faire', 'mettre',
  'inclure', 'integrer', 'integre', 'eviter', 'evite', 'verifier', 'verifie', 'lancer', 'lance',
]

export const FUNCTION_WORDS: ReadonlySet<string> = new Set(FUNCTION_WORDS_LIST)

/** Ce mot SEUL est-il un mot-outil (« Avant », « Chaque », « Si ») ? */
export function isFunctionWord(word: string): boolean {
  return FUNCTION_WORDS.has(normalizeText(word.trim()))
}

/**
 * Le nom tient-il en UN mot-outil ? « Avant » oui ; « Avant-garde » ou
 * « Chaque Jour Studio » (nom d'entité à plusieurs mots) non : seul un mot
 * isolé est jugé, un nom composé peut être un vrai nom.
 */
export function isFunctionWordName(name: string): boolean {
  const trimmed = name.trim()
  if (trimmed === '' || /\s/.test(trimmed)) return false
  // Élision de tête (« L'utilisateur », « D'abord ») : on juge le mot qui suit
  // seulement s'il est lui-même un mot-outil (« D'ailleurs » n'est pas listé).
  return isFunctionWord(trimmed)
}

/**
 * Le nom n'apparaît-il QUE comme morceau de chemin (« /dossier/nom/… »,
 * « C:\Program Files ») dans ces textes ? Alors ce n'est pas un sujet : c'est
 * un dossier. Faux si le nom n'apparaît nulle part.
 */
export function isPathSegmentOnly(name: string, texts: readonly string[]): boolean {
  if (name === '' || /[\s/\\]/.test(name)) return false
  let seen = false
  for (const text of texts) {
    let idx = text.indexOf(name)
    while (idx !== -1) {
      seen = true
      const before = text[idx - 1] ?? ''
      const after = text[idx + name.length] ?? ''
      if (before !== '/' && before !== '\\' && after !== '/' && after !== '\\') return false
      idx = text.indexOf(name, idx + name.length)
    }
  }
  return seen
}
