/**
 * Couche TOPICS (thèmes, couche 14, bucket B async) — ENTITÉ-first.
 *
 * Produit : chaque fait est rangé dans un ou plusieurs SUJETS lisibles
 * (« Déploiement Vercel », « Client Transports Ondine ») → l'utilisateur voit OÙ
 * un souvenir va, et filtre par thème. 0 LLM par défaut : le label dérive des
 * ENTITÉS déjà extraites par la couche graph (`fact_entities`/`entities`) et,
 * à défaut, des mots-clés saillants du fait.
 *
 * Réutilise les tables `topics` + `fact_topics` (content-schema). Une migration
 * additive (versions 20-29, sans collision avec cognition ≥10) ajoute les
 * colonnes de gestion (slug, fact_count, updated_at) + une jointure
 * topic_entities pour un matching robuste.
 */
import type { Database } from 'better-sqlite3'
import type { ContentStore, FactRow } from '../storage/content.js'
import { runMigrations, type Migration } from '../storage/migrations.js'
import { fromJsonArray, newId, nowISO, toJson } from '../util.js'
import { normalizeText, isContentWord } from '../storage/content.js'
import { isSensitiveContentError, type LlmProvider } from '../llm/provider.js'
import { FUNCTION_WORDS, isFunctionWord, isFunctionWordName, isPathSegmentOnly } from './topic-words.js'
import { NOT_SUIVI_FACT } from '../triage/suivi.js'

export interface TopicSummary {
  id: string
  name: string
  fact_count: number
  importance_score: number
  keywords: string[]
}

export interface AssignResult {
  topic_ids: string[]
  topic_names: string[]
  created: boolean
}

/** Une arête du graphe des thèmes : deux thèmes liés + ce qui les relie. */
export interface TopicRelation {
  a: string
  b: string
  /** Poids = 2×faits partagés + entités partagées (fortes comptées double). */
  weight: number
  shared_facts: number
  shared_entities: number
  /** Quelques entités communes lisibles (« liés par : Rémi, CarNote »). */
  via: string[]
}

export interface TopicGraph {
  nodes: TopicSummary[]
  edges: TopicRelation[]
}

/** Pourquoi un nom de thème est jugé FAIBLE (voir `relabelTopics`). */
export type WeakLabelReason =
  | 'function-word' // un mot-outil en tête ou dans le nom (« Avant », « Si Vega », « Tests doivent »)
  | 'sentence-head' // mot courant capitalisé seulement en tête de phrase (« Utiliser Vega »)
  | 'path' // morceau de chemin (« Users »)
  | 'repeated-word' // un mot répété (« Vega Studio Clean Vega »)
  | 'rare-qualifier' // un qualificatif présent dans un seul souvenir du thème
  | 'unrelated' // aucun mot du nom n'est fréquent dans les souvenirs du thème

export interface RelabelOptions {
  /** Seuls les thèmes d'au moins ce nombre de souvenirs VIVANTS (défaut 2). */
  minFacts?: number
  /** Nombre maximal de thèmes examinés, les plus gros d'abord (défaut 10 000 : tous, en pratique). */
  limit?: number
  /** Calcule tout, n'écrit rien : ni nom, ni ancre, ni mots-clés (défaut false). */
  dryRun?: boolean
  /** Recalcule aussi les mots-clés de chaque thème examiné (défaut true). */
  keywords?: boolean
}

export interface RelabelResult {
  /** Thèmes lus (au moins `minFacts` souvenirs vivants). */
  examined: number
  /** `coverage` : part des souvenirs vivants du thème où revient le nouveau nom (0 à 1). */
  renamed: Array<{ id: string; from: string; to: string; reason: WeakLabelReason; coverage: number }>
  /**
   * Nom faible, mais aucun nom ni mot-clé ne revient dans au moins un tiers
   * des souvenirs (ou le seul candidat serait lui-même un nom faible) : le
   * thème n'a pas de sujet commun. Le renommer d'après une minorité serait
   * mentir ; il est à scinder, pas à renommer.
   */
  incoherent: Array<{ id: string; name: string; facts: number; reason: WeakLabelReason }>
  /** Nom faible, meilleur nom trouvé, mais déjà porté par un autre thème. */
  collisions: Array<{ id: string; name: string; wanted: string }>
  /** Noms laissés tels quels parce qu'ils viennent sans doute de l'IA ou de l'utilisateur. */
  protected: number
  /** Thèmes dont la liste de mots-clés a changé (ou changerait, en `dryRun`). */
  keywordsUpdated: number
  /** Plus long passage sans rendre la main, en ms. */
  maxBlockMs: number
  /** Durée totale, en ms. */
  ms: number
}

export const topicMigrations: Migration[] = [
  {
    version: 20,
    name: 'topics-management-columns',
    up(db) {
      // Colonnes ajoutées de façon défensive (la table topics vient du tronc).
      const cols = (db.pragma('table_info(topics)') as Array<{ name: string }>).map(c => c.name)
      if (!cols.includes('slug')) db.exec("ALTER TABLE topics ADD COLUMN slug TEXT DEFAULT ''")
      if (!cols.includes('fact_count')) db.exec('ALTER TABLE topics ADD COLUMN fact_count INTEGER NOT NULL DEFAULT 0')
      if (!cols.includes('updated_at')) db.exec("ALTER TABLE topics ADD COLUMN updated_at TEXT DEFAULT ''")
      db.exec(`
        CREATE TABLE IF NOT EXISTS topic_entities (
          topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
          entity_id TEXT NOT NULL,
          PRIMARY KEY (topic_id, entity_id)
        );
        CREATE INDEX IF NOT EXISTS idx_topic_entities_entity ON topic_entities(entity_id);
      `)
    },
  },
  {
    version: 21,
    name: 'topics-anchor-entity',
    up(db) {
      // L'entité « ancre » = celle qui NOMME le thème. Un fait qui la porte
      // rejoint le thème même s'il ne partage rien d'autre — sans ça, chaque
      // fait « devis CIDOR » créait son propre thème « CIDOR » (89 % de thèmes
      // à 1 fait sur la mémoire réelle). Rétro-remplissage des thèmes existants :
      // le libellé heuristique commence toujours par le nom de l'entité dominante.
      const cols = (db.pragma('table_info(topics)') as Array<{ name: string }>).map(c => c.name)
      if (!cols.includes('anchor_entity_id')) db.exec("ALTER TABLE topics ADD COLUMN anchor_entity_id TEXT DEFAULT ''")
      const hasEntities = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entities'").get()
      if (hasEntities) {
        db.exec(`
          UPDATE topics SET anchor_entity_id = COALESCE((
            SELECT te.entity_id FROM topic_entities te JOIN entities e ON e.id = te.entity_id
            WHERE te.topic_id = topics.id AND instr(lower(topics.name), lower(e.name)) = 1
            ORDER BY length(e.name) DESC LIMIT 1
          ), '') WHERE anchor_entity_id = ''
        `)
      }
    },
  },
  {
    version: 22,
    name: 'topics-fact-topics-topic-index',
    up(db) {
      // La garde du thème au rappel lit, pour chaque thème candidat, TOUS ses
      // faits (`fact_topics WHERE topic_id = ...`). Seule la clé primaire
      // (fact_id, topic_id) existait : la table entière était parcourue pour
      // chaque souvenir rendu (88 ms par rappel à 60 000 lignes, 0,3 ms indexé).
      db.exec('CREATE INDEX IF NOT EXISTS idx_fact_topics_topic ON fact_topics(topic_id)')
    },
  },
  {
    version: 23,
    name: 'facts-expires-at-iso',
    up(db) {
      // Rangée dans la série des thèmes : celle du tronc (1-9) est pleine et 10
      // appartient à la cognition. C'est la garde du thème qui comparait cette
      // colonne comme du texte.
      //
      // Les dates écrites avant la normalisation de setExpiry sont réécrites en
      // ISO Z. SQLite ne sait pas lire « Jan 1 2020 » (julianday rend NULL),
      // donc la conversion se fait en JS, avec le Date.parse du rappel. Une date
      // illisible reste telle quelle : au rappel elle n'expire pas, et on
      // n'invente pas une échéance. `updated_at` n'est pas touché : le sens du
      // souvenir ne change pas, la synchro n'a rien à propager.
      const cols = (db.pragma('table_info(facts)') as Array<{ name: string }>).map(c => c.name)
      if (!cols.includes('expires_at')) return
      const rows = db.prepare('SELECT id, expires_at FROM facts WHERE expires_at IS NOT NULL').all() as Array<{
        id: string
        expires_at: string
      }>
      const set = db.prepare('UPDATE facts SET expires_at = ? WHERE id = ?')
      for (const row of rows) {
        const at = Date.parse(row.expires_at)
        if (Number.isNaN(at)) continue
        const iso = new Date(at).toISOString()
        if (iso !== row.expires_at) set.run(iso, row.id)
      }
    },
  },
  {
    version: 24,
    name: 'cognition-llm-failures',
    up(db) {
      // Même raison de créneau. Nombre d'extractions LLM ratées pour un fait :
      // sans lui, un fait dont l'extraction échoue toujours repartait au LLM à
      // chaque redémarrage du daemon, sans fin (voir pendingFactIds).
      const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fact_cognition'").get()
      if (!table) return
      const cols = (db.pragma('table_info(fact_cognition)') as Array<{ name: string }>).map(c => c.name)
      if (!cols.includes('llm_failures')) db.exec('ALTER TABLE fact_cognition ADD COLUMN llm_failures INTEGER NOT NULL DEFAULT 0')
    },
  },
]

/**
 * Sigles-unités et bruit d'ALLCAPS qui ne nomment rien (« Environ GB »,
 * « Token OK », « Memoria AM » sur la mémoire réelle) : jamais un libellé, jamais
 * une ancre de thème. Comparaison en majuscules.
 */
const LABEL_NOISE = new Set([
  'GB', 'MB', 'KB', 'TB', 'GO', 'MO', 'KO', 'TO', 'RAM', 'CPU', 'GPU', 'SSD', 'HDD',
  'API', 'URL', 'URI', 'HTTP', 'HTTPS', 'ID', 'UI', 'UX', 'OK', 'KO', 'AM', 'PM',
  'JSON', 'CSV', 'PDF', 'PNG', 'JPG', 'JPEG', 'MP4', 'MP3', 'HTML', 'CSS', 'SQL',
  'USD', 'EUR', 'BRL', 'TTC', 'HT', 'TVA', 'KM', 'CM', 'MM', 'MS', 'FPS', 'MHZ', 'GHZ',
])

/**
 * Mots vides FR/EN à exclure des keywords de thème : la liste d'origine, plus
 * tous les mots-outils de `topic-words.ts`.
 *
 * Les mots-clés stockés servent aussi au rangement (Jaccard > 0.4). Retirer
 * « avant », « toujours », « deux »… change donc le rangement des PROCHAINS
 * faits : deux faits qui ne partageaient que des mots-outils ne se
 * rapprochent plus. Les faits déjà rangés ne bougent pas.
 */
const STOPWORDS = new Set([
  'avec', 'pour', 'dans', 'sur', 'les', 'des', 'une', 'que', 'qui', 'est', 'son', 'sa', 'ses', 'par',
  'plus', 'fait', 'avoir', 'etre', 'cette', 'cet', 'aux', 'leur', 'the', 'and', 'for', 'with', 'that',
  'this', 'from', 'are', 'was', 'has', 'have', 'not', 'utilisateur', 'preference', 'doit', 'peut',
  ...FUNCTION_WORDS,
])

/** Priorité de typage pour choisir l'entité « dominante » d'un fait. */
const TYPE_RANK: Record<string, number> = { person: 5, company: 4, project: 4, client: 4, place: 3, tool: 2, concept: 1 }

export function ensureTopicSchema(db: Database): void {
  runMigrations(db, topicMigrations)
}

export function topicKeywords(text: string): string[] {
  return normalizeText(text)
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter(w => w.length > 3 && !STOPWORDS.has(w) && isContentWord(w))
}

/**
 * Mêmes mots-clés, mais TELS QU'ÉCRITS dans le fait (accents, majuscules).
 *
 * POURQUOI : `topicKeywords` passe par `normalizeText`, qui met en minuscules
 * ET retire les accents — c'est ce qu'il faut pour comparer deux faits, jamais
 * pour NOMMER un thème. C'est de là que venaient « Prefere », « Remi » et
 * « Boitier » : le libellé était fabriqué avec des mots déjà mutilés, et aucun
 * rafistolage de casse ne pouvait rendre l'accent perdu.
 *
 * Les mots-outils de libellé sont écartés ici (voir LABEL_STOPWORDS) : ils font
 * des noms de sujet qui commencent par une préposition.
 */
export function topicKeywordSurfaces(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const token of text.split(/[^\p{L}\p{N}_-]+/u)) {
    if (token === '') continue
    const norm = fold(token)
    if (norm.length <= 3 || STOPWORDS.has(norm) || LABEL_STOPWORDS.has(norm) || !isContentWord(norm)) continue
    if (seen.has(norm)) continue
    seen.add(norm)
    out.push(token)
  }
  return out
}

/**
 * Mots de tête retirés d'un libellé de thème, dans les 5 langues de l'interface :
 * articles, puis prépositions courantes. « Le Memoria CLI » et « Sur Hello-Azur
 * Vercel » sont des débuts de phrase ; « Memoria CLI » et « Hello-Azur Vercel »
 * sont des noms de sujet. Comparaison sans accent ni casse.
 */
const LEADING_FILLERS = new Set([
  // articles — français
  'le', 'la', 'les', 'l', 'un', 'une', 'des', 'du', 'de', 'd',
  // articles — anglais
  'the', 'a', 'an',
  // articles — espagnol
  'el', 'los', 'las', 'unos', 'unas',
  // articles — portugais
  'o', 'os', 'as', 'um', 'uma', 'uns', 'umas',
  // articles — allemand
  'der', 'die', 'das', 'ein', 'eine', 'einen', 'dem', 'den',
  // prépositions de tête (français)
  'sur', 'dans', 'avec', 'pour', 'chez', 'par', 'sous', 'vers', 'au', 'aux', 'en', 'a',
  // prépositions de tête (autres langues)
  'on', 'in', 'at', 'with', 'for', 'about', 'con', 'para', 'por', 'sobre', 'em', 'com',
  'auf', 'mit', 'fur', 'uber',
])

/**
 * Mots-outils EXCLUS DES LIBELLÉS seulement (jamais du matching : STOPWORDS
 * sert au Jaccard et aux mots-clés stockés, y toucher déplacerait des faits).
 *
 * POURQUOI : sans eux, le libellé heuristique attrape le premier mot « plein »
 * venu et le thème s'appelle « Part Tarif Horaire » ou « Nouveau Boitier Chez ».
 * Un nom de sujet ne commence pas par une préposition.
 */
const LABEL_STOPWORDS = new Set([
  'chez', 'sans', 'sous', 'vers', 'dont', 'quand', 'aussi', 'donc', 'alors', 'ainsi', 'encore',
  'toujours', 'jamais', 'tres', 'bien', 'faut', 'part', 'plutot', 'depuis', 'entre', 'apres',
  'avant', 'pendant', 'comme', 'meme', 'tout', 'tous', 'toute', 'toutes', 'celui', 'celle',
  'ceux', 'elles', 'nous', 'vous', 'leurs', 'notre', 'votre', 'chaque', 'autre', 'autres',
  'then', 'than', 'when', 'also', 'still', 'always', 'never', 'very', 'well', 'must', 'should',
  'would', 'could', 'into', 'over', 'under', 'about', 'after', 'before', 'because', 'their',
])

/**
 * Particules qui peuvent appartenir à un NOM plutôt qu'introduire une phrase :
 * « De Souza », « Du Bellay », « D'Artagnan ». Les retirer rendrait le nom
 * indistinct — le défaut même qu'on corrige.
 */
const NAME_PARTICLES = new Set(['de', 'd', 'du'])

/**
 * Faut-il GARDER ce mot de tête ? Oui si c'est une particule de nom suivie
 * d'une majuscule (« De Souza contrat »). « De la mairie… », suivi d'une
 * minuscule, reste un début de phrase et se retire.
 */
function keepsParticle(head: string, rest: string): boolean {
  return NAME_PARTICLES.has(fold(head)) && /^\p{Lu}/u.test(rest)
}

/** Minuscule sans accent — pour comparer un mot à une liste, jamais pour l'afficher. */
function fold(word: string): string {
  return normalizeText(word)
}

/** Un sigle garde sa casse : CLI, API, MCP, FENOR, CIDOR. */
function isAcronym(word: string): boolean {
  return word.length >= 2 && word === word.toUpperCase() && /\p{Lu}/u.test(word)
}

/** Casse interne (SketchBox, PhotoPact, macOS) : jamais retouchée. */
function hasInnerCase(word: string): boolean {
  return /\p{Ll}\p{Lu}/u.test(word) || /^\p{Ll}+\p{Lu}/u.test(word)
}

/** Majuscule initiale, frontière Unicode (« remi » → « Rémi », pas « RÉMi »). */
function upperFirst(word: string): string {
  return word.replace(/^\p{L}/u, c => c.toUpperCase())
}

/**
 * NETTOIE un libellé de thème : article de tête retiré, casse de PHRASE (et
 * non Title Case), accents et noms propres intacts, longueur bornée.
 *
 * POURQUOI cette fonction existe (et est exportée) : sur la mémoire réelle les
 * thèmes s'appelaient « Le Memoria CLI », « Part Tarif Horaire »,
 * « Prefere Appelle Remi » — article de tête gardé, chaque mot re-capitalisé
 * (un prénom devient indistinct d'un mot commun), et le Title Case n'existe pas
 * en français. Elle est le SEUL endroit qui décide de la forme d'un libellé :
 * heuristique et LLM y passent tous les deux, et un futur
 * `memoria retitle-topics` pourra la réutiliser sur les thèmes déjà en base.
 *
 * `source` = le texte du fait d'origine, quand on l'a. Il sert d'arbitre pour
 * la casse : un mot n'est démajusculé QUE s'il apparaît aussi en minuscules
 * dans le fait. « Hélène Vidal » (jamais écrit en minuscules) reste intact,
 * « Tarif Horaire » (écrit « tarif horaire » dans le fait) redevient minuscule.
 */
export function cleanTopicLabel(raw: string, opts: { source?: string; maxWords?: number } = {}): string {
  const maxWords = opts.maxWords ?? 4
  const source = opts.source ?? ''
  const lowerSource = source.toLowerCase()

  let text = raw.normalize('NFC').replace(/\s+/g, ' ').trim()
  // Ponctuation et guillemets de bord (le LLM rend parfois « "Titre." »).
  text = text.replace(/^[\s"'“”«»*#\-–—:.]+/u, '').replace(/[\s"'“”«»*#\-–—:;,.!?]+$/u, '')
  if (text === '') return raw.trim()

  // Article de tête, y compris élidé (« L'application » → « application »).
  // Deux passes au plus : « De la mairie » → « mairie ».
  for (let pass = 0; pass < 2; pass++) {
    const elided = text.match(/^(\p{L}+)['’]\s*(?=\p{L})/u)
    if (elided && LEADING_FILLERS.has(fold(elided[1] ?? ''))) {
      const rest = text.slice(elided[0].length)
      if (!keepsParticle(elided[1] ?? '', rest)) {
        text = rest
        continue
      }
    }
    const parts = text.split(' ')
    if (parts.length > 1 && LEADING_FILLERS.has(fold(parts[0] ?? ''))) {
      const rest = parts.slice(1).join(' ')
      if (!keepsParticle(parts[0] ?? '', rest)) {
        text = rest
        continue
      }
    }
    break
  }

  const words = text.split(' ').filter(w => w !== '')
  if (words.length === 0) return raw.trim()

  const kept = words.slice(0, maxWords).map((word, i) => {
    if (i === 0) {
      // Un sigle ou une casse interne (iPhone, macOS) ne se « corrige » pas.
      return isAcronym(word) || hasInnerCase(word) ? word : upperFirst(word)
    }
    if (isAcronym(word) || hasInnerCase(word)) return word
    if (!/^\p{Lu}/u.test(word)) return word
    // Démajusculer SEULEMENT si le fait l'écrit aussi en minuscules : c'est la
    // preuve que ce n'est pas un nom propre.
    return lowerSource.includes(word.toLowerCase()) && !source.includes(word) ? word.toLowerCase() : word
  })

  return kept.join(' ').slice(0, 60).trim()
}

interface EntityInfo {
  id: string
  name: string
  type: string
  mention_count: number
}

/** Entité qui ne peut ni nommer un thème ni servir d'ancre (sigle-unité, bruit). */
function isLabelNoise(name: string): boolean {
  const upper = name.toUpperCase()
  if (LABEL_NOISE.has(upper)) return true
  return name === upper && name.length <= 2 // « OK », « AM », « X »
}

/**
 * Compteur des écritures de la table topics faites par UNE connexion, partagé
 * par tous les moteurs de thèmes de cette connexion. Des déclencheurs TEMP
 * (propres à la connexion, rien n'est écrit dans la base) appellent une
 * fonction qui l'incrémente à chaque ligne insérée, supprimée, ou dont les
 * mots-clés sont réécrits, quel que soit le code qui écrit. Un compteur en
 * mémoire plutôt qu'une table TEMP : il ne recule pas quand une transaction
 * est annulée, une empreinte déjà vue ne peut donc pas revenir.
 */
const topicWriteCounters = new WeakMap<Database, { written: number }>()

function topicWriteCounter(db: Database): { written: number } {
  const known = topicWriteCounters.get(db)
  if (known) return known
  const counter = { written: 0 }
  db.function('memoria_topics_written', { deterministic: false }, () => {
    counter.written++
    return null
  })
  db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS memoria_topics_written_insert AFTER INSERT ON main.topics
      BEGIN SELECT memoria_topics_written(); END;
    CREATE TEMP TRIGGER IF NOT EXISTS memoria_topics_written_delete AFTER DELETE ON main.topics
      BEGIN SELECT memoria_topics_written(); END;
    CREATE TEMP TRIGGER IF NOT EXISTS memoria_topics_written_keywords AFTER UPDATE OF keywords ON main.topics
      BEGIN SELECT memoria_topics_written(); END;
  `)
  topicWriteCounters.set(db, counter)
  return counter
}

/**
 * Vrai si le nom n'apparaît dans le fait QU'EN TÊTE DE PHRASE : un mot courant
 * capitalisé par la ponctuation (« Environ 12 GB… », « Token expiré… ») que
 * l'heuristique d'entités prend pour un nom propre. On ne le retire pas — on le
 * DÉCLASSE : il ne nomme le thème que faute de mieux, ou s'il est déjà connu
 * ailleurs (mention_count ≥ 2 → c'est un vrai nom, « Rémi prend son café… »).
 */
function isSentenceInitialOnly(name: string, text: string): boolean {
  if (name.includes(' ')) return false
  if (name === name.toUpperCase()) return false // sigle
  if (/\p{Ll}\p{Lu}/u.test(name)) return false // CamelCase (SketchBox)
  let idx = text.indexOf(name)
  if (idx === -1) return false
  while (idx !== -1) {
    const before = text.slice(0, idx).trimEnd()
    const atStart = before === '' || /[.!?:;]$/.test(before)
    if (!atStart) return false
    idx = text.indexOf(name, idx + name.length)
  }
  return true
}

export interface TopicEngineOptions {
  store: ContentStore
  llm?: LlmProvider | null
}

export class TopicEngine {
  private readonly store: ContentStore
  private llm: LlmProvider | null
  /**
   * Mots-clés de tous les thèmes, analysés une fois pour tous les faits d'une
   * passe (voir topicKeywordSets). Pourquoi : assignFact relisait la table
   * topics et analysait le JSON de chaque thème POUR CHAQUE FAIT ; 16 ms par
   * fait sur une base de 13 178 thèmes, environ 25 ms avec la comparaison.
   * Une rafale de 200 store_fact faisait des blocs de 0,5 à 0,7 s.
   */
  private keywordCache: { signature: string; byTopic: Map<string, Set<string>> } | null = null

  constructor(opts: TopicEngineOptions) {
    this.store = opts.store
    this.llm = opts.llm ?? null
    ensureTopicSchema(this.store.db)
  }

  /** Un LLM de libellé est-il branché ? */
  get hasLlm(): boolean {
    return this.llm !== null
  }

  /** Branche le LLM après coup (cache par store côté Memoria — voir CognitionEngine.setLlm). */
  setLlm(llm: LlmProvider | null): void {
    this.llm = llm
  }

  private get db(): Database {
    return this.store.db
  }

  /**
   * Empreinte de la table topics : data_version (change quand une AUTRE
   * connexion a écrit) et le compteur d'écritures de CETTE connexion (voir
   * topicWriteCounter), quelques microsecondes. Pourquoi pas COUNT(*) et
   * MAX(updated_at) (0,7 ms) : une écriture de la même connexion hors de ce
   * moteur (refreshTopicKeywords, recalcul des libellés, autre moteur de
   * thèmes sur la même base) faite dans la même milliseconde que la
   * précédente, ou après un recul d'horloge, ne les change pas ; le cache
   * gardait alors d'anciens mots-clés (reproduit ; sur la plus grosse base
   * mesurée, 569 valeurs de updated_at sont partagées par plusieurs thèmes).
   * Le recalcul de l'empreinte à chaque fait coûtait aussi : passe de
   * cognition de 200 faits 1 020 à 1 086 ms avant, 521 à 536 ms après.
   */
  private topicsSignature(): string {
    return `${String(this.db.pragma('data_version', { simple: true }))}|${topicWriteCounter(this.db).written}`
  }

  /**
   * Mots-clés analysés de tous les thèmes, dans l'ordre de la table. Relus
   * seulement si l'empreinte a changé depuis la dernière lecture : un autre
   * moteur de thèmes, une fusion, un oubli ou un autre processus a écrit. Les
   * écritures de CE moteur sont reportées dans le cache (keepKeywordCache).
   */
  private topicKeywordSets(): Map<string, Set<string>> {
    const signature = this.topicsSignature()
    if (this.keywordCache?.signature === signature) return this.keywordCache.byTopic
    const byTopic = new Map<string, Set<string>>()
    for (const t of this.db.prepare('SELECT id, keywords FROM topics').all() as Array<{ id: string; keywords: string }>) {
      byTopic.set(t.id, new Set(fromJsonArray(t.keywords)))
    }
    this.keywordCache = { signature, byTopic }
    return byTopic
  }

  /**
   * Écriture de CE moteur sur un thème (création, mots-clés recalculés,
   * suppression) : `keywords` = ses mots-clés après l'écriture, null s'il
   * disparaît. Le cache suit si personne d'autre n'a écrit depuis sa lecture
   * (empreinte vérifiée AVANT l'écriture) ; sinon il est jeté et sera relu.
   */
  private keepKeywordCache(topicId: string, keywords: string[] | null, write: () => void): void {
    const cache = this.keywordCache
    const fresh = cache !== null && cache.signature === this.topicsSignature()
    write()
    // Dans une transaction, l'écriture peut encore être annulée, et le
    // compteur ne recule pas : le cache est jeté plutôt que suivi.
    if (!cache || !fresh || this.db.inTransaction) {
      this.keywordCache = null
      return
    }
    if (keywords === null) cache.byTopic.delete(topicId)
    else cache.byTopic.set(topicId, new Set(keywords))
    cache.signature = this.topicsSignature()
  }

  /** Entités d'un fait (via la jointure du graphe), bruit « fichier/chemin » exclu. */
  private entitiesOf(factId: string): EntityInfo[] {
    const rows = this.db
      .prepare(
        `SELECT e.id, e.name, e.type, e.mention_count FROM fact_entities fe
         JOIN entities e ON e.id = fe.entity_id WHERE fe.fact_id = ? ORDER BY e.rowid`,
      )
      .all(factId) as EntityInfo[]
    return rows.filter(e => !isFileLike(e.name))
  }

  /**
   * Entité qui ne peut ni nommer, ni ancrer, ni rapprocher un thème, pour CE
   * fait : bruit d'unité (GB, OK), mot-outil seul (« Avant », « Chaque »),
   * morceau de chemin (« Users » d'un chemin de dossier), ou mot courant capitalisé
   * seulement parce qu'il ouvre la phrase (« Utiliser… », « Garder… ») alors
   * que la base l'écrit ailleurs en minuscules.
   *
   * POURQUOI pas seulement le déclassement par `mention_count < 2` : un mot de
   * tête de phrase revient dans des centaines de faits, son compteur grimpe, et
   * il passait pour un vrai nom. Le thème qu'il nommait aspirait alors, par
   * l'ancre, tout fait commençant par le même mot.
   */
  private isNoiseEntity(e: EntityInfo, text: string): boolean {
    if (isLabelNoise(e.name) || isFunctionWordName(e.name)) return true
    if (isPathSegmentOnly(e.name, [text])) return true
    return isSentenceInitialOnly(e.name, text) && this.isCommonWord(e.name)
  }

  /** Mots déjà jugés par `isCommonWord` (mot tel qu'écrit → verdict). Borné. */
  private readonly commonWords = new Map<string, boolean>()

  /**
   * Ce mot capitalisé est-il un mot COURANT (« Utiliser », « Garder ») plutôt
   * qu'un nom ? Preuve : dans la base, il s'écrit aussi en minuscules, au moins
   * aussi souvent qu'il apparaît capitalisé en milieu de phrase. Un vrai nom
   * (« Orion », un prénom) ne s'écrit jamais en minuscules.
   *
   * Lecture bornée : 40 faits trouvés par l'index plein texte (`facts_fts`,
   * insensible à la casse et aux accents), puis la casse est vérifiée ici.
   * Sans index lisible, pas de preuve : le mot n'est pas déclaré courant.
   */
  private isCommonWord(word: string): boolean {
    // Le verdict dépend de la graphie (« PLAN » sigle, « Plan » mot) : la
    // clé du cache est le mot tel qu'écrit, la recherche se fait sur sa forme pliée.
    const key = fold(word)
    const cached = this.commonWords.get(word)
    if (cached !== undefined) return cached
    let lower = 0
    let named = 0
    if (/^[\p{L}\p{N}_-]+$/u.test(key)) {
      try {
        const rows = this.db
          .prepare('SELECT f.fact FROM facts_fts JOIN facts f ON f.rowid = facts_fts.rowid WHERE facts_fts MATCH ? LIMIT 40')
          .all(`"${key}"`) as Array<{ fact: string }>
        for (const { fact } of rows) {
          if (fact.split(/[^\p{L}\p{N}_-]+/u).some(t => t !== '' && t === t.toLowerCase() && fold(t) === key)) lower++
          else if (fact.includes(word) && !isSentenceInitialOnly(word, fact)) named++
        }
      } catch {
        // Index plein texte absent ou requête refusée : pas de preuve, pas de verdict.
      }
    }
    const common = lower > 0 && lower >= named
    if (this.commonWords.size > 5000) this.commonWords.clear()
    this.commonWords.set(word, common)
    return common
  }

  /**
   * Entités candidates à NOMMER le thème (et donc à l'ancrer), les meilleures
   * d'abord : bruit exclu, puis rang de type, puis récurrence (une entité vue
   * souvent consolide mieux qu'une entité d'un jour), les mots de tête de phrase
   * en dernier. Retourne [] si tout est bruit.
   */
  private labelCandidates(entities: EntityInfo[], text: string): EntityInfo[] {
    const demoted = (e: EntityInfo): number => (e.mention_count < 2 && isSentenceInitialOnly(e.name, text) ? 1 : 0)
    return entities
      .filter(e => !this.isNoiseEntity(e, text))
      .map((e, i) => ({ e, i }))
      .sort((a, b) =>
        demoted(a.e) - demoted(b.e) ||
        (TYPE_RANK[b.e.type] ?? 0) - (TYPE_RANK[a.e.type] ?? 0) ||
        b.e.mention_count - a.e.mention_count ||
        a.i - b.i,
      )
      .map(x => x.e)
  }

  /** Rang de typage d'une entité (pour préférer person/company/project au matching). */
  private highRank(e: EntityInfo): boolean {
    return (TYPE_RANK[e.type] ?? 0) >= 4
  }

  /**
   * Range UN fait dans un (ou plusieurs) topic(s). Idempotent, 0 LLM par défaut.
   * Match si le fait porte l'entité ANCRE d'un thème (celle qui le nomme), OU
   * ≥2 entités partagées, OU 1 entité forte, OU Jaccard de keywords > 0.4.
   *
   * `labelLlm: false` : libellé heuristique même si un LLM est branché. Le
   * passage ordinaire range aussi des faits qu'il n'a pas traités (validés,
   * partagés, hérités) : leur demander un libellé au LLM contournait la règle
   * « l'existant ne part au LLM que par le rattrapage plafonné ».
   *
   * Un fait `critical` n'est jamais rangé : le thème qu'il créerait porterait
   * son contenu dans son nom (et le nom part au LLM de libellé).
   */
  async assignFact(factId: string, opts: { labelLlm?: boolean } = {}): Promise<AssignResult> {
    const fact = this.store.getFact(factId)
    if (!fact || fact.superseded || fact.sensitivity === 'critical') return { topic_ids: [], topic_names: [], created: false }

    const entities = this.entitiesOf(factId)
    const keywords = topicKeywords(fact.fact).slice(0, 12)

    // 1) Candidat par entités partagées. Le bruit (GB, API, OK…) ne compte pas :
    //    deux faits qui ne partagent qu'une unité ne parlent pas du même sujet.
    //    Ancre partagée d'abord (c'est LE signal de consolidation), puis le
    //    nombre d'entités communes.
    //    Un mot-outil (« Avant », « Chaque ») ne compte ni comme ancre ni comme
    //    entité partagée : sinon un ancien thème ancré sur lui continue
    //    d'aspirer tout fait qui commence par le même mot.
    let topicId: string | null = null
    const matchable = entities.filter(e => !this.isNoiseEntity(e, fact.fact))
    if (matchable.length > 0) {
      const placeholders = matchable.map(() => '?').join(',')
      const rows = this.db
        .prepare(
          `SELECT te.topic_id, COUNT(*) AS shared,
                  MAX(CASE WHEN e.type IN ('person','company','project','client') THEN 1 ELSE 0 END) AS strong,
                  MAX(CASE WHEN t.anchor_entity_id = te.entity_id THEN 1 ELSE 0 END) AS anchor
           FROM topic_entities te
           JOIN entities e ON e.id = te.entity_id
           JOIN topics t ON t.id = te.topic_id
           WHERE te.entity_id IN (${placeholders})
           GROUP BY te.topic_id ORDER BY anchor DESC, shared DESC`,
        )
        .all(...matchable.map(e => e.id)) as Array<{ topic_id: string; shared: number; strong: number; anchor: number }>
      const hit = rows.find(r => r.anchor === 1 || r.shared >= 2 || r.strong === 1)
      if (hit) topicId = hit.topic_id
    }

    // 2) Sinon, candidat par recouvrement de keywords (Jaccard > 0.4).
    if (!topicId && keywords.length > 0) {
      topicId = this.bestKeywordTopic(new Set(keywords))
      // Thème supprimé entre deux faits sans que l'empreinte le voie : relu.
      if (topicId && !this.db.prepare('SELECT 1 FROM topics WHERE id = ?').get(topicId)) {
        this.keywordCache = null
        topicId = this.bestKeywordTopic(new Set(keywords))
      }
    }

    let created = false
    if (!topicId) {
      topicId = await this.createTopic(fact, entities, keywords, opts.labelLlm !== false)
      created = true
    }

    // Lien fact↔topic + entités du topic + recompte.
    this.db.prepare('INSERT OR IGNORE INTO fact_topics (fact_id, topic_id) VALUES (?, ?)').run(factId, topicId)
    const linkEnt = this.db.prepare('INSERT OR IGNORE INTO topic_entities (topic_id, entity_id) VALUES (?, ?)')
    for (const e of entities) linkEnt.run(topicId, e.id)
    this.recompute(topicId, keywords)

    const name = (this.db.prepare('SELECT name FROM topics WHERE id = ?').get(topicId) as { name: string }).name
    return { topic_ids: [topicId], topic_names: [name], created }
  }

  /**
   * Thème dont les mots-clés recouvrent le plus ceux du fait (Jaccard > 0,4),
   * le premier dans l'ordre de la table à score égal ; null sinon.
   */
  private bestKeywordTopic(set: Set<string>): string | null {
    let best: { id: string; score: number } | null = null
    for (const [id, tk] of this.topicKeywordSets()) {
      if (tk.size === 0) continue
      let inter = 0
      for (const k of set) if (tk.has(k)) inter++
      // |A ∪ B| = |A| + |B| − |A ∩ B| : même valeur que l'union construite avant.
      const union = set.size + tk.size - inter
      const score = union > 0 ? inter / union : 0
      if (score > 0.4 && (!best || score > best.score)) best = { id, score }
    }
    return best?.id ?? null
  }

  private async createTopic(
    fact: { id: string; fact: string; scope_id: string },
    entities: EntityInfo[],
    keywords: string[],
    labelLlm: boolean,
  ): Promise<string> {
    const candidates = this.labelCandidates(entities, fact.fact)
    let label = cleanTopicLabel(this.heuristicLabel(candidates, fact.fact), { source: fact.fact })
    // LLM SEULEMENT si le label heuristique est faible (1 mot générique), provider fourni et appelant d'accord.
    if (this.llm && labelLlm && label.split(' ').length < 2) {
      try {
        if (await this.llm.isAvailable()) {
          const raw = await this.llm.complete({
            // Le prompt imposait « Title Case » : ça n'existe pas en français,
            // et ça transformait « tarif horaire » en « Tarif Horaire ». On
            // demande un NOM DE SUJET, en casse de phrase, sans article, et on
            // interdit explicitement de retoucher l'orthographe des noms.
            system:
              'Name the SUBJECT of this memory as a short noun phrase of 2 to 4 words, in the same language as the memory. ' +
              'No leading article. Sentence case: capitalise only the first word, proper nouns and acronyms. ' +
              'Keep the exact spelling, accents and capitalisation of names and acronyms (Hélène, MacBook, CLI). ' +
              'A subject name, not a sentence fragment. Reply with the title ONLY.',
            prompt: fact.fact,
            maxTokens: 16,
            temperature: 0.2,
            task: 'themes',
          })
          const cleaned = raw.trim().replace(/^["'#\s]+|["'.\s]+$/g, '').slice(0, 60)
          // Même nettoyage que l'heuristique : un LLM qui ignore la consigne
          // (Title Case, article de tête) ne salit pas la base pour autant.
          if (isUsableLlmLabel(cleaned)) label = cleanTopicLabel(cleaned, { source: fact.fact })
          else if (cleaned !== '') {
            // Pas de mort silencieuse : on DIT qu'on a jeté la réponse du modèle.
            console.warn(`[memoria:topics] libellé LLM inutilisable (fait ${fact.id}) — heuristique : ${cleaned.slice(0, 40)}`)
          }
        }
      } catch (err) {
        // Fait sensible refusé par la garde : libellé heuristique, sans bruit (ce n'est pas une panne).
        if (!isSensitiveContentError(err)) {
          console.warn(`[memoria:topics] libellé LLM en échec (fait ${fact.id}) — heuristique :`, (err as Error).message)
        }
      }
    }
    // Jamais deux thèmes du même nom : un libellé déjà pris désigne le thème
    // existant (c'est le filet de sécurité de la consolidation par ancre).
    const slug = topicSlug(label)
    const same = this.db.prepare('SELECT id FROM topics WHERE slug = ?').get(slug) as { id: string } | undefined
    if (same) return same.id

    const id = newId()
    const ts = nowISO()
    this.keepKeywordCache(id, keywords.slice(0, 8), () => {
      this.db
        .prepare(
          `INSERT INTO topics (id, name, scope_id, sensitivity, importance_score, keywords, slug, fact_count, created_at, updated_at, anchor_entity_id)
           VALUES (?, ?, ?, 'normal', 0, ?, ?, 0, ?, ?, ?)`,
        )
        .run(id, label, fact.scope_id, toJson(keywords.slice(0, 8)), slug, ts, ts, candidates[0]?.id ?? '')
    })
    return id
  }

  /**
   * Label lisible sans LLM. Trois sources, dans cet ordre :
   *  1. l'entité dominante (déjà triée par labelCandidates) + un qualificatif ;
   *  2. faute d'entité extraite, les NOMS PROPRES et sigles du fait — c'est le
   *     rattrapage de ce que la couche graph n'a pas vu, et ça donne un vrai
   *     nom de sujet (« Rémi ») au lieu d'un bout de phrase
   *     (« Prefere Appelle Remi ») ;
   *  3. à défaut, deux mots-clés saillants (« Tarif horaire »). DEUX et pas
   *     trois : au-delà, le libellé redevient un extrait de phrase.
   *
   * Dans tous les cas les mots viennent du texte D'ORIGINE : accents et casse
   * des noms propres intacts. La mise en forme finale est faite une seule fois,
   * par `cleanTopicLabel`.
   */
  private heuristicLabel(candidates: EntityInfo[], source: string): string {
    // Une entité qui n'apparaît qu'EN TÊTE DE PHRASE est le plus souvent un mot
    // commun capitalisé par la ponctuation, que l'extracteur a pris pour une
    // entité (« Préfère qu'on l'appelle Rémi » donnait « Rémi Préfère »). Elle
    // ne sert donc de libellé QUE si rien de mieux n'existe — sinon un fait qui
    // commence par un vrai nom (« Rémi prend son café… ») perdrait son sujet.
    const strong = candidates.filter(e => !(e.mention_count < 2 && isSentenceInitialOnly(e.name, source)))
    const usable = strong.length > 0 ? strong : candidates
    const dominant = usable[0]
    if (dominant) {
      const second = usable[1]
      // « Pour Venelle » (entité qui avale le mot-outil de tête) → « Venelle ».
      return stripLeadingFunctionWords(second ? `${dominant.name} ${second.name}` : dominant.name)
    }
    const surfaces = topicKeywordSurfaces(source)
    // Le premier mot d'une phrase (« Utiliser le cache… ») ne mène pas le
    // libellé si la base l'écrit aussi en minuscules : c'est un mot courant
    // capitalisé par la ponctuation, et « Cache local » nomme mieux le sujet.
    if (surfaces.length > 1 && isSentenceInitialOnly(surfaces[0] ?? '', source) && this.isCommonWord(surfaces[0] ?? '')) {
      surfaces.shift()
    }
    const names = surfaces.filter(w => looksLikeName(w, source))
    if (names.length > 0) return names.slice(0, 2).join(' ')
    if (surfaces.length > 0) return surfaces.slice(0, 2).join(' ')
    return 'Divers'
  }

  /** Recompte fact_count + importance + fusionne les keywords. */
  private recompute(topicId: string, extraKeywords: string[]): void {
    const count = (this.db.prepare('SELECT COUNT(*) AS c FROM fact_topics WHERE topic_id = ?').get(topicId) as { c: number }).c
    if (count === 0) {
      this.keepKeywordCache(topicId, null, () => this.db.prepare('DELETE FROM topics WHERE id = ?').run(topicId))
      return
    }
    // récence : dernier fait du topic
    const last = this.db
      .prepare(
        `SELECT MAX(f.created_at) AS m FROM fact_topics ft JOIN facts f ON f.id = ft.fact_id WHERE ft.topic_id = ?`,
      )
      .get(topicId) as { m: string | null }
    const ageDays = last.m ? Math.max(0, (Date.now() - Date.parse(last.m)) / 86_400_000) : 999
    const recency = Math.exp((-Math.LN2 * ageDays) / 120)
    const importance = count * (0.5 + 0.5 * recency)

    const existing = new Set(fromJsonArray((this.db.prepare('SELECT keywords FROM topics WHERE id = ?').get(topicId) as { keywords: string }).keywords))
    for (const k of extraKeywords) existing.add(k)
    const kept = [...existing].slice(0, 12)
    this.keepKeywordCache(topicId, kept, () =>
      this.db
        .prepare('UPDATE topics SET fact_count = ?, importance_score = ?, keywords = ?, updated_at = ? WHERE id = ?')
        .run(count, importance, toJson(kept), nowISO(), topicId),
    )
  }

  /** Range tous les faits actifs sans topic (post-capture async + rattrapage boot). */
  async assignPending(limit = 200): Promise<number> {
    // Même raison que dans `relabelTopics` : les verdicts « mot courant » d'une
    // base qui grandit se refont à chaque passage.
    this.commonWords.clear()
    // Un souvenir de suivi de dossier n'est jamais rangé : à son expiration,
    // il retirerait le nom du thème à tout le sujet (voir NOT_SUIVI_FACT).
    const pending = this.db
      .prepare(
        `SELECT f.id FROM facts f
         WHERE f.superseded = 0 AND f.sensitivity IN ('normal','sensitive')
           AND NOT EXISTS (SELECT 1 FROM fact_topics ft WHERE ft.fact_id = f.id)
           AND ${NOT_SUIVI_FACT}
         ORDER BY f.created_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{ id: string }>
    let done = 0
    for (const row of pending) {
      // assignFact n'attend aucune entrée-sortie : sans cette pause, 200 faits
      // (~25 ms chacun sur une grosse base) figeaient le daemon 5 s d'un bloc
      // (mesuré le 21/12/2026). Règle n°27 : la main est rendue entre deux faits.
      await new Promise<void>(resolve => setImmediate(resolve))
      const r = await this.assignFact(row.id)
      if (r.topic_ids.length > 0) done++
    }
    return done
  }

  listTopics(opts: { minFacts?: number } = {}): TopicSummary[] {
    const min = opts.minFacts ?? 1
    const rows = this.db
      .prepare('SELECT id, name, fact_count, importance_score, keywords FROM topics WHERE fact_count >= ? ORDER BY importance_score DESC')
      .all(min) as Array<{ id: string; name: string; fact_count: number; importance_score: number; keywords: string }>
    return rows.map(r => ({ ...r, keywords: fromJsonArray(r.keywords) }))
  }

  /**
   * Graphe des thèmes : deux thèmes sont LIÉS s'ils partagent des faits (signal
   * fort : un même souvenir range dans deux thèmes) ou des entités (une personne, un
   * client, un projet apparaissent dans les deux). C'est le « où voir les
   * relations entre thèmes » du panneau Réglages/Thèmes — purement lecture, 0 LLM.
   */
  relations(opts: { minFacts?: number; minWeight?: number; topNodes?: number; maxEdges?: number } = {}): TopicGraph {
    // On borne le graphe pour qu'il reste LISIBLE : seuls les thèmes les plus
    // importants (déjà triés par importance) entrent dans la carte, et on plafonne
    // le nombre d'arêtes (les plus fortes d'abord). Sans ça, une grosse mémoire
    // produit des centaines d'arêtes illisibles.
    const topNodes = opts.topNodes ?? 28
    const maxEdges = opts.maxEdges ?? 70
    const nodes = this.listTopics({ minFacts: opts.minFacts ?? 2 }).slice(0, topNodes)
    const keep = new Set(nodes.map(n => n.id))
    const minWeight = opts.minWeight ?? 1

    // 1) faits partagés (a < b pour ne compter chaque paire qu'une fois)
    const sharedFacts = this.db
      .prepare(
        `SELECT ft1.topic_id AS a, ft2.topic_id AS b, COUNT(*) AS n
         FROM fact_topics ft1 JOIN fact_topics ft2
           ON ft1.fact_id = ft2.fact_id AND ft1.topic_id < ft2.topic_id
         GROUP BY ft1.topic_id, ft2.topic_id`,
      )
      .all() as Array<{ a: string; b: string; n: number }>

    // 2) entités partagées (+ noms lisibles, fortes comptées double, fortes d'abord
    //    pour que « via » montre une personne/un client/un projet avant les entités faibles)
    const sharedEnt = this.db
      .prepare(
        `SELECT te1.topic_id AS a, te2.topic_id AS b, e.name AS name,
                CASE WHEN e.type IN ('person','company','project','client') THEN 2 ELSE 1 END AS strength
         FROM topic_entities te1
         JOIN topic_entities te2 ON te1.entity_id = te2.entity_id AND te1.topic_id < te2.topic_id
         JOIN entities e ON e.id = te1.entity_id
         ORDER BY strength DESC`,
      )
      .all() as Array<{ a: string; b: string; name: string; strength: number }>

    const edges = new Map<string, TopicRelation>()
    const key = (a: string, b: string): string => `${a}|${b}`
    const ensure = (a: string, b: string): TopicRelation | null => {
      if (!keep.has(a) || !keep.has(b)) return null
      const k = key(a, b)
      let e = edges.get(k)
      if (!e) {
        e = { a, b, weight: 0, shared_facts: 0, shared_entities: 0, via: [] }
        edges.set(k, e)
      }
      return e
    }

    for (const r of sharedFacts) {
      const e = ensure(r.a, r.b)
      if (e) { e.shared_facts = r.n; e.weight += 2 * r.n }
    }
    const viaNoise = (name: string): boolean => name.length <= 2 || STOPWORDS.has(name.toLowerCase())
    for (const r of sharedEnt) {
      const e = ensure(r.a, r.b)
      if (!e) continue
      e.shared_entities += 1
      e.weight += r.strength
      if (e.via.length < 5 && !viaNoise(r.name) && !e.via.includes(r.name)) e.via.push(r.name)
    }

    const out = [...edges.values()]
      .filter(e => e.weight >= minWeight)
      .sort((x, y) => y.weight - x.weight)
      .slice(0, maxEdges)
    // ne garder que les nœuds réellement reliés (sinon des points isolés flottent)
    const linked = new Set<string>()
    for (const e of out) { linked.add(e.a); linked.add(e.b) }
    return { nodes: nodes.filter(n => linked.has(n.id)), edges: out }
  }

  topicsForFact(factId: string): TopicSummary[] {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.name, t.fact_count, t.importance_score, t.keywords
         FROM fact_topics ft JOIN topics t ON t.id = ft.topic_id WHERE ft.fact_id = ?`,
      )
      .all(factId) as Array<{ id: string; name: string; fact_count: number; importance_score: number; keywords: string }>
    return rows.map(r => ({ ...r, keywords: fromJsonArray(r.keywords) }))
  }

  factsForTopic(topicId: string, opts: { limit?: number } = {}): FactRow[] {
    return this.db
      .prepare(
        `SELECT f.* FROM fact_topics ft JOIN facts f ON f.id = ft.fact_id
         WHERE ft.topic_id = ? AND f.superseded = 0 ORDER BY f.created_at DESC LIMIT ?`,
      )
      .all(topicId, opts.limit ?? 50) as FactRow[]
  }

  /**
   * Oubli (ou fait qui n'aurait jamais dû être rangé) : SUPPRIME chaque thème
   * qui contenait l'un de ces faits, avec tous ses liens. Retourne le nombre de
   * thèmes supprimés.
   *
   * Retirer le seul lien ne suffisait pas : le nom d'un thème est tiré de ses
   * faits (libellé heuristique, ou LLM sur le fait qui l'a créé). Le thème
   * gardait donc ce qui avait été oublié, et la garde du rappel, qui ne voit
   * plus le fait effacé, l'envoyait avec les faits restants. Ceux-ci n'ont plus
   * de thème : le passage de cognition suivant les range de nouveau, avec un
   * nom tiré d'eux seuls.
   *
   * Règle à tenir : on ne retire jamais le lien d'un fait caché sans supprimer
   * le thème entier, sinon la garde du rappel cesse de masquer son nom.
   */
  onForget(factIds: string[]): number {
    if (factIds.length === 0) return 0
    const tx = this.db.transaction((): number => {
      const touched = (
        this.db
          .prepare('SELECT DISTINCT topic_id FROM fact_topics WHERE fact_id IN (SELECT value FROM json_each(?))')
          .all(JSON.stringify(factIds)) as Array<{ topic_id: string }>
      ).map(r => r.topic_id)
      if (touched.length === 0) return 0
      const ids = JSON.stringify(touched)
      // Explicite plutôt que par cascade : une connexion sans clés étrangères ne laisse pas d'orphelins.
      this.db.prepare('DELETE FROM fact_topics WHERE topic_id IN (SELECT value FROM json_each(?))').run(ids)
      this.db.prepare('DELETE FROM topic_entities WHERE topic_id IN (SELECT value FROM json_each(?))').run(ids)
      return this.db.prepare('DELETE FROM topics WHERE id IN (SELECT value FROM json_each(?))').run(ids).changes
    })
    return tx()
  }

  /**
   * DISSOUT des thèmes entiers (fourre-tout sans sujet commun, repérés par
   * `relabelTopics` dans `incoherent`) : liens, entités et thème supprimés,
   * en une transaction. Les souvenirs ne bougent pas ; ils redeviennent « sans
   * thème » et `assignPending` les range de nouveau, avec la création
   * corrigée. Rend le nombre de souvenirs libérés.
   */
  /**
   * FUSIONNE les « collisions » de `relabelTopics` : un thème au nom faible
   * (« HJK Livr », « Azur Studio Clean Azur ») dont le bon nom (« HJK »)
   * est déjà porté par un autre thème. Seulement si ce nom est un vrai nom
   * propre (entité personne, entreprise, projet, outil ou lieu) et qu'un seul
   * thème le porte : « Propose ajouter » → « Ajouter » serait aussi creux. Le
   * plus gros des deux est gardé, sous le bon nom ; les souvenirs de l'autre
   * y passent ; l'autre est supprimé. Aucun souvenir touché. Rend le nombre de
   * fusions.
   */
  async mergeCollisions(collisions: Array<{ id: string; wanted: string }>): Promise<number> {
    const STRONG = new Set(['person', 'company', 'project', 'tool', 'place'])
    let merged = 0
    for (const c of collisions) {
      await new Promise<void>(resolve => setImmediate(resolve))
      const targets = this.db.prepare('SELECT id, fact_count FROM topics WHERE name = ? COLLATE NOCASE AND id <> ?').all(c.wanted, c.id) as Array<{
        id: string
        fact_count: number
      }>
      if (targets.length !== 1) continue
      const entity = this.db.prepare('SELECT id, type FROM entities WHERE name = ? COLLATE NOCASE ORDER BY mention_count DESC LIMIT 1').get(c.wanted) as
        | { id: string; type: string }
        | undefined
      // Vrai nom propre : entité d'un type fort, OU nom en majuscule initiale dont le
      // premier mot n'est ni un mot-outil ni un mot courant de la base. L'extraction
      // range souvent « HJK » ou « Azur Studio » en simple concept.
      const head = c.wanted.split(/\s+/)[0] ?? ''
      const properName = /^\p{Lu}/u.test(c.wanted) && !isFunctionWord(head) && !this.isCommonWord(head)
      if (!(entity && STRONG.has(entity.type)) && !properName) continue
      const source = this.db.prepare('SELECT id, fact_count FROM topics WHERE id = ?').get(c.id) as { id: string; fact_count: number } | undefined
      if (!source) continue
      const keep = source.fact_count >= targets[0]!.fact_count ? source.id : targets[0]!.id
      const drop = keep === source.id ? targets[0]!.id : source.id
      this.db.transaction(() => {
        this.db.prepare('INSERT OR IGNORE INTO fact_topics (fact_id, topic_id) SELECT fact_id, ? FROM fact_topics WHERE topic_id = ?').run(keep, drop)
        this.db.prepare('INSERT OR IGNORE INTO topic_entities (topic_id, entity_id) SELECT ?, entity_id FROM topic_entities WHERE topic_id = ?').run(keep, drop)
        this.db.prepare('DELETE FROM fact_topics WHERE topic_id = ?').run(drop)
        this.db.prepare('DELETE FROM topic_entities WHERE topic_id = ?').run(drop)
        this.db.prepare('DELETE FROM topics WHERE id = ?').run(drop)
        this.db
          .prepare('UPDATE topics SET name = ?, slug = ?, anchor_entity_id = ?, fact_count = (SELECT COUNT(*) FROM fact_topics WHERE topic_id = ?), updated_at = ? WHERE id = ?')
          .run(c.wanted, topicSlug(c.wanted), entity?.id ?? null, keep, nowISO(), keep)
      })()
      await this.refreshTopicKeywords(keep)
      merged++
    }
    return merged
  }

  /** Thèmes dont le nom est un mot-outil seul (« Avant », « PENDANT ») : toujours à défaire. */
  functionWordTopics(): string[] {
    return (this.db.prepare('SELECT id, name FROM topics').all() as Array<{ id: string; name: string }>)
      .filter(t => isFunctionWordName(t.name))
      .map(t => t.id)
  }

  /**
   * Deux thèmes ou plus au MÊME nom (« Directus » deux fois) : fusionnés dans
   * le plus gros. Rend le nombre de thèmes supprimés.
   */
  async mergeSameNames(): Promise<number> {
    const groups = this.db
      .prepare('SELECT lower(name) AS k FROM topics GROUP BY lower(name) HAVING COUNT(*) > 1')
      .all() as Array<{ k: string }>
    let merged = 0
    for (const g of groups) {
      await new Promise<void>(resolve => setImmediate(resolve))
      const same = this.db.prepare('SELECT id FROM topics WHERE lower(name) = ? ORDER BY fact_count DESC, created_at').all(g.k) as Array<{ id: string }>
      const keep = same[0]!.id
      for (const { id: drop } of same.slice(1)) {
        this.db.transaction(() => {
          this.db.prepare('INSERT OR IGNORE INTO fact_topics (fact_id, topic_id) SELECT fact_id, ? FROM fact_topics WHERE topic_id = ?').run(keep, drop)
          this.db.prepare('INSERT OR IGNORE INTO topic_entities (topic_id, entity_id) SELECT ?, entity_id FROM topic_entities WHERE topic_id = ?').run(keep, drop)
          this.db.prepare('DELETE FROM fact_topics WHERE topic_id = ?').run(drop)
          this.db.prepare('DELETE FROM topic_entities WHERE topic_id = ?').run(drop)
          this.db.prepare('DELETE FROM topics WHERE id = ?').run(drop)
        })()
        merged++
      }
      this.db.prepare('UPDATE topics SET fact_count = (SELECT COUNT(*) FROM fact_topics WHERE topic_id = ?), updated_at = ? WHERE id = ?').run(keep, nowISO(), keep)
      await this.refreshTopicKeywords(keep)
    }
    return merged
  }

  dissolveTopics(topicIds: string[]): { topics: number; facts: number } {
    if (topicIds.length === 0) return { topics: 0, facts: 0 }
    const ids = JSON.stringify(topicIds)
    const tx = this.db.transaction((): { topics: number; facts: number } => {
      const facts = (
        this.db.prepare('SELECT COUNT(DISTINCT fact_id) AS n FROM fact_topics WHERE topic_id IN (SELECT value FROM json_each(?))').get(ids) as { n: number }
      ).n
      this.db.prepare('DELETE FROM fact_topics WHERE topic_id IN (SELECT value FROM json_each(?))').run(ids)
      this.db.prepare('DELETE FROM topic_entities WHERE topic_id IN (SELECT value FROM json_each(?))').run(ids)
      const topics = this.db.prepare('DELETE FROM topics WHERE id IN (SELECT value FROM json_each(?))').run(ids).changes
      return { topics, facts }
    })
    return tx()
  }

  /**
   * Recalcule les mots-clés d'un thème d'après TOUS ses souvenirs vivants : les
   * mots qui reviennent dans le plus de souvenirs, mots-outils exclus.
   *
   * POURQUOI : `recompute` fusionne en gardant les anciens mots d'abord, puis
   * coupe à 12. Les mots du premier fait restaient donc figés pour toujours,
   * mots-outils compris. Ici la liste est REMPLACÉE. Rend la nouvelle liste ;
   * `dryRun` n'écrit rien.
   */
  async refreshTopicKeywords(topicId: string, opts: { dryRun?: boolean } = {}): Promise<string[]> {
    let slice = Date.now()
    const pause = async (): Promise<void> => {
      if (Date.now() - slice < RELABEL_SLICE_MS) return
      await new Promise<void>(resolve => setImmediate(resolve))
      slice = Date.now()
    }
    const texts = (await this.liveFacts(topicId, pause)).map(r => r.fact)
    if (texts.length === 0) return []
    const keywords = keywordsFromProfile(buildTopicProfile(texts), texts.length)
    if (opts.dryRun !== true) {
      this.db.prepare('UPDATE topics SET keywords = ?, updated_at = ? WHERE id = ?').run(toJson(keywords), nowISO(), topicId)
    }
    return keywords
  }

  /**
   * Souvenirs VIVANTS d'un thème (id, texte), les plus récents d'abord, bornés.
   *
   * Lus PAR PAGES, avec `pause` entre deux : à froid, lire d'un coup les mille
   * souvenirs d'un gros thème bloquait le daemon ~270 ms (lectures disque
   * dispersées), au-delà de la règle des ~100 ms.
   */
  private async liveFacts(topicId: string, pause: () => Promise<void>): Promise<Array<{ id: string; fact: string }>> {
    const ids = (this.db.prepare('SELECT fact_id FROM fact_topics WHERE topic_id = ?').all(topicId) as Array<{ fact_id: string }>).map(
      r => r.fact_id,
    )
    const page = this.db.prepare(
      `SELECT id, fact, created_at FROM facts
       WHERE id IN (SELECT value FROM json_each(?))
         AND superseded = 0 AND deleted_at IS NULL AND sensitivity != 'critical'`,
    )
    const rows: Array<{ id: string; fact: string; created_at: string }> = []
    for (let i = 0; i < ids.length; i += RELABEL_PAGE_ROWS) {
      await pause()
      rows.push(...(page.all(JSON.stringify(ids.slice(i, i + RELABEL_PAGE_ROWS))) as typeof rows))
    }
    rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
    return rows.slice(0, RELABEL_MAX_FACTS)
  }

  /**
   * Entités des souvenirs d'un thème, les plus reliées d'abord (40 au plus),
   * comptées par pages comme `liveFacts`.
   */
  private async topicEntities(factIds: string[], pause: () => Promise<void>): Promise<TopicEntityRow[]> {
    const countPage = this.db.prepare(
      'SELECT entity_id AS id, COUNT(*) AS c FROM fact_entities WHERE fact_id IN (SELECT value FROM json_each(?)) GROUP BY entity_id',
    )
    const linked = new Map<string, number>()
    for (let i = 0; i < factIds.length; i += RELABEL_PAGE_ROWS) {
      await pause()
      for (const r of countPage.all(JSON.stringify(factIds.slice(i, i + RELABEL_PAGE_ROWS))) as Array<{ id: string; c: number }>) {
        linked.set(r.id, (linked.get(r.id) ?? 0) + r.c)
      }
    }
    await pause()
    const top = [...linked.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40)
    if (top.length === 0) return []
    const rows = this.db
      .prepare('SELECT id, name, type, mention_count FROM entities WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(top.map(([id]) => id))) as Array<Omit<TopicEntityRow, 'linked'>>
    return rows
      .map(r => ({ ...r, linked: linked.get(r.id) ?? 0 }))
      .sort((a, b) => b.linked - a.linked || b.mention_count - a.mention_count)
  }

  /**
   * RENOMME, sans IA, les thèmes dont le nom est faible, d'après l'ensemble de
   * leurs souvenirs. 0 appel au modèle.
   *
   * POURQUOI : un thème reçoit son nom UNE fois, d'après son premier souvenir,
   * puis grossit sans jamais être renommé. Un mot de tête de phrase pris pour
   * une entité (« Avant », « Chaque », « Si… ») donnait le nom, et ce nom
   * restait.
   *
   * Pour chaque thème (les plus gros d'abord, au plus `limit`) :
   *  1. nom laissé tel quel s'il vient sans doute de l'IA ou de l'utilisateur :
   *     il ne commence pas par son entité d'ancrage, ou il contient un petit
   *     mot de liaison écrit (« Tarif de la solution »). Le schéma ne garde pas
   *     l'origine d'un nom : ce test est le garde-fou ;
   *  2. nom jugé faible ou non (voir `WeakLabelReason`). Un nom correct n'est
   *     jamais touché ;
   *  3. nouveau nom = le sujet DOMINANT : l'entité présente dans le plus de
   *     souvenirs (types forts préférés, entité omniprésente dans toute la base
   *     un peu déclassée), sinon la paire ou le mot-clé le plus fréquent. Il
   *     doit revenir dans au moins 25 % des souvenirs vivants (et 2 au moins) :
   *     sinon le thème est rangé dans `incoherent`, pas renommé ;
   *  4. un nom déjà porté par un autre thème prend un qualificatif, sinon il va
   *     dans `collisions` ;
   *  5. l'ancre suit le nouveau nom : l'entité retenue (si aucun autre thème ne
   *     l'a déjà pour ancre), ou rien si le nom vient des mots-clés.
   *
   * Les mots-clés de chaque thème examiné sont aussi recalculés (option
   * `keywords`). Rend la main toutes les ~40 ms. `dryRun` : tout est calculé,
   * rien n'est écrit, et le résultat est le même qu'en vrai.
   */
  async relabelTopics(opts: RelabelOptions = {}): Promise<RelabelResult> {
    const started = Date.now()
    const minFacts = Math.max(1, Math.floor(opts.minFacts ?? 2))
    const limit = Math.max(0, Math.floor(opts.limit ?? 10_000))
    // Verdicts « mot courant » repris de zéro : sur une petite base qui grandit,
    // un « non » d'hier (pas encore de preuve en minuscules) peut être faux aujourd'hui.
    this.commonWords.clear()
    const dryRun = opts.dryRun === true
    const withKeywords = opts.keywords !== false
    const result: RelabelResult = {
      examined: 0,
      renamed: [],
      incoherent: [],
      collisions: [],
      protected: 0,
      keywordsUpdated: 0,
      maxBlockMs: 0,
      ms: 0,
    }

    // Écritures groupées par tranche : une transaction avant chaque pause.
    const writes: Array<() => void> = []
    const flush = (): void => {
      if (writes.length === 0) return
      const batch = writes.splice(0)
      this.db.transaction(() => {
        for (const w of batch) w()
      })()
    }

    // Rend la main dès qu'un passage dépasse ~40 ms, écritures en attente
    // validées juste avant : appelé entre deux thèmes, entre deux pages de
    // lecture, et entre deux lectures de l'index plein texte.
    let slice = Date.now()
    const pause = async (): Promise<void> => {
      if (Date.now() - slice < RELABEL_SLICE_MS) return
      flush()
      result.maxBlockMs = Math.max(result.maxBlockMs, Date.now() - slice)
      await new Promise<void>(resolve => setImmediate(resolve))
      slice = Date.now()
    }

    const topics = this.db
      .prepare(
        `SELECT t.id, t.name, COALESCE(t.slug, '') AS slug, t.keywords, COALESCE(t.anchor_entity_id, '') AS anchor,
                COALESCE(e.name, '') AS anchor_name
         FROM topics t LEFT JOIN entities e ON e.id = t.anchor_entity_id
         WHERE t.fact_count >= ? ORDER BY t.fact_count DESC, t.id LIMIT ?`,
      )
      .all(minFacts, limit) as Array<{ id: string; name: string; slug: string; keywords: string; anchor: string; anchor_name: string }>
    await pause()

    // Tenus en mémoire pendant tout le passage : `dryRun` et le passage réel
    // voient les mêmes noms déjà pris, donc rendent le même résultat.
    const slugOwner = new Map<string, string>()
    for (const r of this.db.prepare("SELECT id, COALESCE(slug, '') AS slug FROM topics").all() as Array<{ id: string; slug: string }>) {
      if (r.slug !== '' && !slugOwner.has(r.slug)) slugOwner.set(r.slug, r.id)
    }
    const anchorOwners = new Map<string, Set<string>>()
    for (const r of this.db
      .prepare("SELECT id, anchor_entity_id AS anchor FROM topics WHERE anchor_entity_id IS NOT NULL AND anchor_entity_id <> ''")
      .all() as Array<{ id: string; anchor: string }>) {
      const set = anchorOwners.get(r.anchor) ?? new Set<string>()
      set.add(r.id)
      anchorOwners.set(r.anchor, set)
    }
    await pause()

    const entityStmt = this.db.prepare('SELECT id, name, type, mention_count, 0 AS linked FROM entities WHERE id = ?')
    const renameStmt = this.db.prepare('UPDATE topics SET name = ?, slug = ?, anchor_entity_id = ?, updated_at = ? WHERE id = ?')
    const linkStmt = this.db.prepare('INSERT OR IGNORE INTO topic_entities (topic_id, entity_id) VALUES (?, ?)')
    const keywordsStmt = this.db.prepare('UPDATE topics SET keywords = ?, updated_at = ? WHERE id = ?')

    for (const t of topics) {
      await pause()
      const live = await this.liveFacts(t.id, pause)
      if (live.length < minFacts) continue
      const texts = live.map(r => r.fact)
      await pause()
      result.examined++
      const n = texts.length
      const profile = buildTopicProfile(texts)
      const ts = nowISO()

      if (withKeywords) {
        const next = keywordsFromProfile(profile, n)
        if (JSON.stringify(next) !== JSON.stringify(fromJsonArray(t.keywords))) {
          result.keywordsUpdated++
          if (!dryRun) writes.push(() => keywordsStmt.run(toJson(next), ts, t.id))
        }
      }

      await pause()
      const verdict = this.judgeLabel(t.name, t.anchor_name, profile, n)
      if (verdict === 'protected') {
        result.protected++
        continue
      }
      if (verdict === null) continue

      const entities = await this.topicEntities(live.map(r => r.id), pause)
      if (t.anchor !== '' && !entities.some(e => e.id === t.anchor)) {
        const anchor = entityStmt.get(t.anchor) as TopicEntityRow | undefined
        if (anchor) entities.push(anchor)
      }
      // Verdicts « mot courant » des entités qui pourraient nommer le thème,
      // pris ici une à une (une lecture de l'index plein texte, jusqu'à ~25 ms
      // à froid) : `planLabel`, synchrone, les retrouve en cache.
      const min = Math.max(2, Math.ceil(RELABEL_COHERENCE * n))
      for (const e of entities) {
        if (Math.max(e.linked, textualSupport(profile, e.name)) < min || !sentenceInitialOnlyIn(e.name, texts)) continue
        this.isCommonWord(e.name)
        await pause()
      }

      // Le mot qui rendait le nom faible ne revient pas dans le nouveau.
      const head = t.name.split(/\s+/)[0] ?? ''
      // Un mot-outil ou un morceau de chemin ne revient nulle part ; un mot de
      // tête de phrase peut ouvrir une paire (« Actualisation mensuelle »),
      // jamais nommer seul ni servir de qualificatif.
      const banned = new Set(headIsFunctionWord(head, t.anchor_name, texts) || verdict === 'path' ? [fold(head)] : [])
      const bannedAlone = new Set(verdict === 'sentence-head' ? [fold(head)] : [])
      const plan = this.planLabel(t.name, t.anchor_name, profile, n, entities, banned, bannedAlone)
      if (!plan) {
        result.incoherent.push({ id: t.id, name: t.name, facts: n, reason: verdict })
        continue
      }

      const source = profile.texts.slice(0, 60).join(' \n ')
      let chosen: { label: string; slug: string; raw: string } | null = null
      let wanted: string | null = null
      let unchanged = false
      const planAnchor = plan.entityName === '' ? '' : cleanTopicLabel(stripLeadingFunctionWords(plan.entityName))
      for (const raw of plan.labels) {
        const label = cleanTopicLabel(stripLeadingFunctionWords(raw), { source })
        if (label.length < 2) continue
        if (fold(label) === fold(t.name)) {
          unchanged = true
          break
        }
        // Le nouveau nom doit tenir lui-même : sinon le passage suivant le
        // renommerait encore (un nom faible remplacé par un autre nom faible
        // faisait des allers-retours d'un passage à l'autre).
        const leads = planAnchor !== '' && fold(label).startsWith(fold(planAnchor))
        const again = this.judgeLabel(label, leads ? planAnchor : '', profile, n)
        if (again !== null && again !== 'protected') continue
        const slug = topicSlug(label)
        const owner = slugOwner.get(slug)
        if (owner === undefined || owner === t.id) {
          chosen = { label, slug, raw }
          break
        }
        wanted ??= label
      }
      if (unchanged) continue
      if (!chosen) {
        // Pris par un autre thème : collision. Sinon aucun candidat ne tenait
        // seul : pas de nom fiable, même traitement qu'un thème sans sujet.
        if (wanted) result.collisions.push({ id: t.id, name: t.name, wanted })
        else result.incoherent.push({ id: t.id, name: t.name, facts: n, reason: verdict })
        continue
      }

      // L'ancre suit le nom, si le nom commence bien par l'entité retenue et si
      // aucun autre thème ne l'a déjà pour ancre (deux thèmes ancrés sur la
      // même entité se disputeraient chaque nouveau souvenir).
      let anchorId = ''
      if (plan.entityId !== '' && plan.entityName !== '') {
        const owners = anchorOwners.get(plan.entityId)
        const free = !owners || [...owners].every(id => id === t.id)
        const leads = fold(chosen.label).startsWith(fold(cleanTopicLabel(stripLeadingFunctionWords(plan.entityName))))
        if (free && leads) anchorId = plan.entityId
      }

      result.renamed.push({ id: t.id, from: t.name, to: chosen.label, reason: verdict, coverage: plan.coverage })
      if (slugOwner.get(t.slug) === t.id) slugOwner.delete(t.slug)
      slugOwner.set(chosen.slug, t.id)
      if (t.anchor !== '') anchorOwners.get(t.anchor)?.delete(t.id)
      if (anchorId !== '') {
        const set = anchorOwners.get(anchorId) ?? new Set<string>()
        set.add(t.id)
        anchorOwners.set(anchorId, set)
      }
      if (!dryRun) {
        const { label, slug } = chosen
        writes.push(() => {
          renameStmt.run(label, slug, anchorId, ts, t.id)
          if (anchorId !== '') linkStmt.run(t.id, anchorId)
        })
      }
    }
    flush()
    result.maxBlockMs = Math.max(result.maxBlockMs, Date.now() - slice)
    result.ms = Date.now() - started
    return result
  }

  /**
   * Le nom d'un thème est-il FAIBLE ? Rend la raison, `null` s'il est correct,
   * ou `'protected'` s'il vient sans doute de l'IA ou de l'utilisateur.
   */
  private judgeLabel(name: string, anchorName: string, p: TopicProfile, n: number): WeakLabelReason | 'protected' | null {
    const words = name.split(/\s+/).filter(w => w !== '')
    if (words.length === 0) return 'unrelated'

    // Origine. Un libellé heuristique commence toujours par son ancre (après
    // nettoyage : « L'atelier » → « Atelier ») et n'a jamais de petit mot de
    // liaison au milieu ; un libellé de l'IA, oui (« Revue de sécurité »).
    if (words.slice(1).some(isWrittenLinkWord)) return 'protected'
    if (anchorName !== '' && !fold(name).startsWith(fold(cleanTopicLabel(anchorName)))) return 'protected'

    const head = words[0] ?? ''
    if (headIsFunctionWord(head, anchorName, p.texts)) return 'function-word'
    if (isPathSegmentOnly(head, p.texts)) return 'path'
    // Tête de phrase : seulement si la tête n'appartient pas à un nom en
    // plusieurs mots (« Correspondance Atelier Nord » est un nom).
    const anchorIsCompound = /\s/.test(cleanTopicLabel(anchorName))
    if (!anchorIsCompound && sentenceInitialOnlyIn(head, p.texts) && this.isCommonWord(head)) {
      // En français le SUJET ouvre la phrase : « Écran de chargement… »,
      // « Vérifications effectuées… ». Si chaque mot plein du nom revient dans
      // au moins un tiers des souvenirs, le nom décrit le thème : on le garde.
      const min = Math.max(2, Math.ceil(RELABEL_COHERENCE * n))
      const full = words.filter(w => !isFunctionWord(w))
      if (full.length === 0 || full.some(w => textualSupport(p, w) < min)) return 'sentence-head'
    }
    // Mot-outil au milieu du nom (« Tests doivent »). Un mot écrit avec une
    // majuscule en milieu de phrase dans les souvenirs est un morceau de nom
    // (une police « Mona Sans »), pas un mot-outil.
    if (words.slice(1).some(w => fold(w).length > 3 && isFunctionWord(w) && !writtenAsName(w, p.texts))) return 'function-word'

    const content = words.filter(w => !isFunctionWord(w)).map(fold)
    if (new Set(content).size < content.length) return 'repeated-word'

    if (n >= 4) {
      // Qualificatif = ce qui suit l'entité d'ancrage (« Vega Build » : « Build »).
      const anchorWords = anchorName === '' ? 1 : Math.max(1, cleanTopicLabel(anchorName).split(/\s+/).length)
      const qualifiers = words.slice(anchorWords)
      // Réparer « Vega Zorblax » en « Vega » n'a de sens que si la tête est un
      // NOM (« Vega », un sigle, une entité en plusieurs mots). « Pointage
      // maladie » perdrait son sens en « Pointage ».
      const headIsName = anchorWords > 1 || !this.isCommonWord(head)
      if (headIsName && qualifiers.some(w => textualSupport(p, w) <= 1)) return 'rare-qualifier'
      // Casse abîmée (« CrÉEr ») : cette graphie n'existe dans aucun souvenir.
      if (qualifiers.some(w => hasInnerCase(w) && !isAcronym(w) && !p.texts.some(t => t.includes(w)))) return 'rare-qualifier'
      const frequent = Math.max(2, Math.ceil(0.1 * n))
      if (!words.some(w => !isFunctionWord(w) && textualSupport(p, w) >= frequent)) return 'unrelated'
    }
    return null
  }

  /**
   * Noms candidats pour un thème, le meilleur d'abord (le suivant sert si le
   * premier est déjà pris). `null` si rien ne revient dans au moins 25 % des
   * souvenirs vivants : le thème n'a pas de sujet commun.
   */
  private planLabel(
    name: string,
    anchorName: string,
    p: TopicProfile,
    n: number,
    entities: TopicEntityRow[],
    banned: ReadonlySet<string>,
    bannedAlone: ReadonlySet<string>,
  ): { labels: string[]; entityId: string; entityName: string; coverage: number } | null {
    const min = Math.max(2, Math.ceil(RELABEL_COHERENCE * n))
    // Un mot-clé SEUL doit couvrir davantage : à 25 %, un verbe ou un adjectif
    // passait (« Grande », « Vérifie ») ; une paire ou un nom, rarement.
    const uniMin = Math.max(min, Math.ceil(RELABEL_KEYWORD_COHERENCE * n))
    interface Candidate {
      raw: string
      keys: Set<string>
      score: number
      support: number
      entity: TopicEntityRow | null
      /** Part des mentions de l'entité qui tombent dans ce thème (1 pour un mot-clé). */
      specificity: number
    }
    const allowed = (keys: Set<string>): boolean => ![...keys].some(k => banned.has(k) || bannedAlone.has(k))

    const fromEntities: Candidate[] = []
    for (const e of entities) {
      const support = Math.max(e.linked, textualSupport(p, e.name))
      if (support < min) continue
      const keys = wordKeys(e.name)
      if (!allowed(keys) || !this.isUsableTopicEntity(e, p)) continue
      // Une entité omniprésente dans toute la base (le prénom de l'utilisateur,
      // son entreprise) nomme mal un thème : jusqu'à moitié moins de poids.
      const specificity = Math.min(1, support / Math.max(1, e.mention_count))
      const score = support * (RELABEL_TYPE_WEIGHT[e.type] ?? 1) * (0.5 + 0.5 * Math.sqrt(specificity))
      fromEntities.push({ raw: entitySurface(p, e.name), keys, score, support, entity: e, specificity })
    }
    fromEntities.sort((a, b) => b.score - a.score || b.raw.length - a.raw.length)
    // Réparation plutôt que remplacement : si le nom commence par son ancre et
    // que l'ancre tient encore le thème, on la garde en tête (« Vega Build »
    // dont « Build » est rare devient « Vega », pas un autre sujet).
    if (anchorName !== '' && fold(name).startsWith(fold(cleanTopicLabel(anchorName)))) {
      const i = fromEntities.findIndex(c => c.entity?.name === anchorName)
      if (i > 0) fromEntities.unshift(...fromEntities.splice(i, 1))
    }

    // Mot-clé écarté : un morceau de chemin (« /dossier/nom/ ») n'est pas un
    // sujet ; un mot qui OUVRE la plupart des souvenirs où il figure est un
    // verbe de consigne (« Propose… », « Vérifier… »), pas un sujet non plus.
    const keywordCandidates = (df: Map<string, number>, floor: number, pairs: boolean): Candidate[] =>
      [...df.entries()]
        .filter(([key, count]) => {
          if (count < floor) return false
          const keys = key.split(' ')
          if (keys.some(k => banned.has(k)) || (!pairs && keys.some(k => bannedAlone.has(k)))) return false
          if (!pairs && (p.initialDf.get(key) ?? 0) * 2 > count) return false
          return !keys.some(k => isPathSegmentOnly(surfaceOf(p, k), p.texts))
        })
        .sort((a, b) => b[1] - a[1])
        .map(([key, count]) => ({
          raw: surfaceOf(p, key),
          keys: wordKeys(key),
          score: count,
          support: count,
          entity: null,
          specificity: 1,
        }))
    const unigrams = keywordCandidates(p.keywordDf, min, false)
    const bigrams = keywordCandidates(p.bigramDf, min, true)

    // Le NOM : une entité qui tient le thème, sinon une paire de mots voisins
    // (« revue sécurité »), sinon un mot seul très fréquent.
    const headEntity = fromEntities[0]
    const headBigram = bigrams[0]
    const headUnigram = unigrams.find(c => c.support >= uniMin)
    const first =
      headEntity ??
      (headBigram && headBigram.support >= 0.7 * (headUnigram?.support ?? 0) ? headBigram : (headUnigram ?? headBigram))
    if (!first) return null

    // Qualificatifs, seulement pour départager un nom déjà pris : ils tiennent
    // eux aussi le thème, ne répètent aucun mot du nom, et ne sont pas une
    // entité omniprésente (« Vega Alix », où Alix est partout, ne dit rien de plus que « Vega »).
    const labels = [first.raw]
    const qualifiers = [...bigrams, ...fromEntities, ...unigrams]
      .filter(c => c !== first && c.specificity >= 0.05 && ![...c.keys].some(k => first.keys.has(k) || bannedAlone.has(k)))
      .sort((a, b) => b.support - a.support)
    for (const q of qualifiers.slice(0, 3)) labels.push(`${first.raw} ${q.raw}`)
    return {
      labels,
      entityId: first.entity?.id ?? '',
      entityName: first.entity?.name ?? '',
      coverage: Math.round((100 * first.support) / n) / 100,
    }
  }

  /** Cette entité peut-elle nommer ce thème ? (bruit, fichier, mot-outil, chemin, mot de tête de phrase exclus) */
  private isUsableTopicEntity(e: TopicEntityRow, p: TopicProfile): boolean {
    if (isLabelNoise(e.name) || isFileLike(e.name) || isFunctionWordName(e.name)) return false
    if (!/\p{L}/u.test(e.name) || e.name.split(/\s+/).length > 5) return false
    if (isPathSegmentOnly(e.name, p.texts)) return false
    return !(sentenceInitialOnlyIn(e.name, p.texts) && this.isCommonWord(e.name))
  }
}

/**
 * Part minimale des souvenirs vivants d'un thème qu'un nom doit couvrir pour le
 * nommer. Mesuré sur une vraie base : sous un tiers, le « sujet » d'un thème
 * fourre-tout n'en décrivait qu'une minorité (un outil cité dans 29 % des
 * souvenirs d'un thème « Tout »).
 */
const RELABEL_COHERENCE = 1 / 3
/** Même seuil pour un mot-clé SEUL, plus exigeant (voir `planLabel`). */
const RELABEL_KEYWORD_COHERENCE = 0.4
/** Passage maximal sans rendre la main (règle du projet : aucune boucle synchrone de plus de ~100 ms). */
const RELABEL_SLICE_MS = 40
/** Souvenirs lus au plus par thème : un thème fourre-tout peut en compter des milliers. */
const RELABEL_MAX_FACTS = 3000
/** Souvenirs lus par page (à froid, ~20 ms par page de 100 sur une base de 700 Mo). */
const RELABEL_PAGE_ROWS = 100
/** Préférence de type pour le sujet dominant (comme TYPE_RANK, en multiplicateur doux). */
const RELABEL_TYPE_WEIGHT: Record<string, number> = {
  person: 1.3,
  company: 1.3,
  project: 1.3,
  client: 1.3,
  place: 1.15,
  tool: 1.15,
}

interface TopicEntityRow {
  id: string
  name: string
  type: string
  mention_count: number
  /** Souvenirs vivants du thème reliés à cette entité dans le graphe. */
  linked: number
}

/** Ce qu'on sait des souvenirs d'un thème pour le nommer, calculé une fois. */
interface TopicProfile {
  texts: string[]
  /** Mots pliés de chaque souvenir. */
  tokenSets: Array<Set<string>>
  /** Chaque souvenir réduit à ses mots pliés, bordé d'espaces (recherche de nom composé). */
  tokenLines: string[]
  /** Mot-clé plié → nombre de souvenirs qui le contiennent. */
  keywordDf: Map<string, number>
  /** Deux mots-clés voisins (sans ponctuation entre eux), pliés → nombre de souvenirs. */
  bigramDf: Map<string, number>
  /** Forme pliée → formes écrites rencontrées et leur nombre. */
  surfaces: Map<string, Map<string, number>>
  /** Mot plié → nombre de souvenirs où il OUVRE une phrase. */
  initialDf: Map<string, number>
}

/** Mot-clé de thème (forme pliée) : ni mot-outil, ni trop court, ni nombre. */
function isTopicKeyword(norm: string): boolean {
  return norm.length > 3 && !STOPWORDS.has(norm) && !LABEL_STOPWORDS.has(norm) && isContentWord(norm)
}

function buildTopicProfile(texts: string[]): TopicProfile {
  const p: TopicProfile = {
    texts,
    tokenSets: [],
    tokenLines: [],
    keywordDf: new Map(),
    bigramDf: new Map(),
    surfaces: new Map(),
    initialDf: new Map(),
  }
  const note = (key: string, surface: string): void => {
    let forms = p.surfaces.get(key)
    if (!forms) {
      forms = new Map()
      p.surfaces.set(key, forms)
    }
    forms.set(surface, (forms.get(surface) ?? 0) + 1)
  }
  for (const text of texts) {
    const folded = text.split(/[^\p{L}\p{N}_-]+/u).filter(t => t !== '').map(fold)
    p.tokenSets.push(new Set(folded))
    p.tokenLines.push(` ${folded.join(' ')} `)
    const seenWord = new Set<string>()
    const seenPair = new Set<string>()
    const seenInitial = new Set<string>()
    for (const m of text.matchAll(/(?:^|[.!?]\s+)[^\p{L}\p{N}]*([\p{L}\p{N}_-]+)/gu)) {
      const key = fold(m[1] ?? '')
      if (key === '' || seenInitial.has(key)) continue
      seenInitial.add(key)
      p.initialDf.set(key, (p.initialDf.get(key) ?? 0) + 1)
    }
    // Une paire ne franchit pas une ponctuation : « test. Vega » n'est pas une paire.
    for (const segment of text.split(/[.,;:!?()[\]{}«»"“”\n]+/u)) {
      let prev: { key: string; surface: string } | null = null
      for (const word of segment.split(/[^\p{L}\p{N}_-]+/u)) {
        if (word === '') continue
        const key = fold(word)
        if (!isTopicKeyword(key)) {
          prev = null
          continue
        }
        if (!seenWord.has(key)) {
          seenWord.add(key)
          p.keywordDf.set(key, (p.keywordDf.get(key) ?? 0) + 1)
        }
        note(key, word)
        if (prev && prev.key !== key) {
          const pair = `${prev.key} ${key}`
          if (!seenPair.has(pair)) {
            seenPair.add(pair)
            p.bigramDf.set(pair, (p.bigramDf.get(pair) ?? 0) + 1)
          }
          note(pair, `${prev.surface} ${word}`)
        }
        prev = { key, surface: word }
      }
    }
  }
  return p
}

/**
 * Les 12 mots-clés d'un thème : ceux qui reviennent dans le plus de souvenirs.
 * À partir de 3 souvenirs, un mot vu une seule fois ne passe que s'il manque
 * de quoi remplir 4 places.
 */
function keywordsFromProfile(p: TopicProfile, n: number, max = 12): string[] {
  const ranked = [...p.keywordDf.entries()].sort((a, b) => b[1] - a[1])
  const frequent = ranked.filter(([, df]) => df >= 2)
  const list = n >= 3 && frequent.length >= 4 ? frequent : ranked
  return list.slice(0, max).map(([key]) => key)
}

/**
 * Mots-clés d'un thème recalculés à partir des textes de ses souvenirs (formes
 * pliées, les plus fréquents d'abord, mots-outils exclus).
 */
export function topicKeywordsFromFacts(texts: string[], max = 12): string[] {
  return keywordsFromProfile(buildTopicProfile(texts), texts.length, max)
}

/**
 * Forme écrite à afficher : une forme en minuscules si elle existe (la casse de
 * phrase vient après), sinon la plus fréquente, une forme TOUT EN CAPITALES
 * comptant pour moitié (« TESTS » écrit pour insister ne l'emporte pas sur
 * « Tests » ; un sigle, seule forme écrite, reste un sigle).
 */
function surfaceOf(p: TopicProfile, key: string): string {
  const forms = p.surfaces.get(key)
  if (!forms || forms.size === 0) return key
  const lower = [...forms.keys()].find(s => s === s.toLowerCase())
  if (lower) return lower
  const weight = (form: string, count: number): number => (isAcronym(form.replace(/\s+/g, '')) ? count / 2 : count)
  const sorted = [...forms.entries()].sort((a, b) => weight(b[0], b[1]) - weight(a[0], a[1]))
  return sorted[0]?.[0] ?? key
}

/** Dans combien de souvenirs du thème ce mot ou ce nom composé apparaît (sans casse ni accent). */
function textualSupport(p: TopicProfile, name: string): number {
  const words = name.split(/[^\p{L}\p{N}_-]+/u).filter(w => w !== '').map(fold)
  if (words.length === 0) return 0
  let count = 0
  if (words.length === 1) {
    const w = words[0] ?? ''
    for (const set of p.tokenSets) if (set.has(w)) count++
    return count
  }
  const needle = ` ${words.join(' ')} `
  for (const line of p.tokenLines) if (line.includes(needle)) count++
  return count
}

/** Mots pliés d'un nom, traits d'union compris (« Vega-Studio » recouvre « Vega »). */
function wordKeys(name: string): Set<string> {
  return new Set(name.split(/[^\p{L}\p{N}]+/u).filter(w => w !== '').map(fold))
}

/**
 * Graphie d'une entité pour un libellé : son nom, sauf un mot TOUT EN
 * CAPITALES que les souvenirs écrivent surtout autrement (« TESTS » écrit pour
 * insister, « tests » partout ailleurs) : c'est un mot, pas un sigle.
 */
function entitySurface(p: TopicProfile, name: string): string {
  if (/\s/.test(name) || !isAcronym(name)) return name
  const forms = p.surfaces.get(fold(name))
  if (!forms) return name
  const caps = forms.get(name) ?? 0
  const other = [...forms.entries()].filter(([f]) => f !== name).reduce((sum, [, c]) => sum + c, 0)
  return other > caps ? surfaceOf(p, fold(name)) : name
}

/**
 * La tête du nom est-elle un mot-outil ? Pas si elle ouvre un nom en plusieurs
 * mots que les souvenirs écrivent tel quel (« After Effects », « Sans Souci ») :
 * l'ancre du thème est ce nom composé, et il figure dans les textes.
 */
function headIsFunctionWord(head: string, anchorName: string, texts: readonly string[]): boolean {
  if (!isFunctionWord(head)) return false
  const anchor = anchorName === '' ? '' : cleanTopicLabel(anchorName)
  const inName = /\s/.test(anchor) && fold(anchor).startsWith(fold(head)) && texts.some(t => t.includes(anchor))
  return !inName
}

/**
 * Ce mot capitalisé est-il écrit comme un NOM dans ces textes : avec sa
 * majuscule, au moins une fois ailleurs qu'en tête de phrase ?
 */
function writtenAsName(word: string, texts: readonly string[]): boolean {
  if (!/^\p{Lu}/u.test(word)) return false
  return texts.some(t => t.includes(word) && !isSentenceInitialOnly(word, t))
}

/**
 * Le nom n'apparaît-il, dans TOUS ces textes, qu'en tête de phrase ? Faux s'il
 * n'apparaît nulle part, ou si c'est un sigle, une casse interne ou un nom
 * composé (voir `isSentenceInitialOnly`).
 */
function sentenceInitialOnlyIn(name: string, texts: readonly string[]): boolean {
  let seen = false
  for (const text of texts) {
    if (!text.includes(name)) continue
    if (!isSentenceInitialOnly(name, text)) return false
    seen = true
  }
  return seen
}

/**
 * Petit mot de liaison écrit en minuscules au milieu d'un nom (« de », « la »,
 * « of », « d’ »…) : signe d'une phrase écrite par l'IA ou par l'utilisateur.
 * Un libellé heuristique est un assemblage de noms et de mots-clés, il n'en a
 * jamais.
 */
const LINK_WORDS = new Set([
  'de', 'du', 'des', 'd', 'la', 'le', 'les', 'l', 'a', 'au', 'aux', 'en', 'et', 'ou', 'pour', 'par',
  'sur', 'avec', 'dans', 'sans', 'of', 'the', 'and', 'for', 'in', 'on', 'to', 'with', 'by', 'y',
  'e', 'o', 'do', 'da', 'del', 'und', 'von', 'zu', 'mit',
])
function isWrittenLinkWord(word: string): boolean {
  if (word !== word.toLowerCase()) return false
  return LINK_WORDS.has(fold(word)) || /^[dl]['’]\p{L}/u.test(word)
}

/**
 * Clé de dédoublonnage d'un thème : le nom, sans accent ni casse. C'est elle
 * qui garantit « jamais deux thèmes du même nom » — un renommage doit donc la
 * mettre à jour, sinon le prochain thème homonyme repart sur l'ancien slug.
 */
export function topicSlug(s: string): string {
  return normalizeText(s).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60)
}

/**
 * La réponse du modèle peut-elle NOMMER un thème ? Un modèle qui répond à côté
 * rend du JSON (« {"facts":[]} »), une balise ou une phrase entière — et ça
 * devenait un nom de thème affiché à l'utilisateur. On retombe alors sur
 * l'heuristique, qui produit toujours quelque chose de lisible.
 */
function isUsableLlmLabel(s: string): boolean {
  if (s.length < 3) return false
  if (!/\p{L}/u.test(s)) return false
  if (/[{}[\]<>]/u.test(s)) return false
  return s.split(/\s+/).length <= 8
}

/**
 * Ce mot du fait ressemble-t-il à un NOM (personne, produit, sigle) plutôt qu'à
 * un mot commun ? Sert quand la couche graph n'a extrait aucune entité : c'est
 * le mot qui a le plus de chances de nommer le sujet.
 *
 * Une majuscule ne suffit pas : le premier mot d'une phrase en porte une
 * (« Nouveau boîtier… »). On exige donc une occurrence AILLEURS qu'en tête de
 * phrase — sauf casse interne (SketchBox) ou sigle (CLI, FENOR), qui parlent
 * d'eux-mêmes.
 */
function looksLikeName(word: string, source: string): boolean {
  if (isLabelNoise(word)) return false
  if (hasInnerCase(word)) return true
  if (isAcronym(word)) return true
  if (!/^\p{Lu}/u.test(word)) return false
  return !isSentenceInitialOnly(word, source)
}

/** Une entité « fichier/chemin » (AppsPage.tsx, config.env, /Users/…) pollue les thèmes. */
function isFileLike(name: string): boolean {
  return /\.[a-z0-9]{1,5}\b/i.test(name) || name.includes('/') || name.includes('\\')
}

/**
 * Retire les mots-outils de TÊTE d'un libellé fabriqué (« Si Vega Build » →
 * « Vega Build »), tant qu'il reste au moins un mot. `cleanTopicLabel` ne
 * retire que les articles et les prépositions : il sert aussi aux libellés de
 * l'IA, qu'on ne veut pas rogner davantage.
 */
function stripLeadingFunctionWords(label: string): string {
  const words = label.split(/\s+/).filter(w => w !== '')
  let i = 0
  while (i < words.length - 1 && isFunctionWord(words[i] ?? '')) i++
  return words.slice(i).join(' ')
}
