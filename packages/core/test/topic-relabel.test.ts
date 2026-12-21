/**
 * NOMS DE THÈMES FAIBLES : renommage sans IA d'après l'ensemble du thème.
 *
 * Défaut corrigé : un thème recevait son nom une fois, d'après son premier
 * souvenir. Un mot de tête de phrase pris pour une entité (« Avant… »,
 * « Chaque… ») donnait le nom ET l'ancre, puis le thème aspirait tout souvenir
 * commençant par le même mot, sans jamais être renommé.
 *
 * Données 100 % fictives. Aucun réseau, aucun modèle : DB en dossier temporaire.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ContentStore } from '../src/storage/content.js'
import { CognitionEngine } from '../src/cognition/index.js'
import { TopicEngine, topicKeywords, topicKeywordsFromFacts, topicSlug } from '../src/cognition/topics.js'
import { isFunctionWord } from '../src/cognition/topic-words.js'
import { newId, nowISO } from '../src/util.js'

let dir: string
let store: ContentStore
let cognition: CognitionEngine
let topics: TopicEngine

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'memoria-topic-relabel-'))
  store = new ContentStore(join(dir, 'c.sqlite'))
  cognition = new CognitionEngine({ store })
  topics = new TopicEngine({ store })
})

afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true, force: true })
})

/** Mots-outils qui ne doivent jamais servir de mots-clés. */
const NOISE = ['avant', 'apres', 'chaque', 'sont', 'soit', 'toujours', 'deux', 'trois', 'point', 'fois', 'faut', 'aussi', 'tres', 'encore', 'deja', 'comme', 'quand', 'alors', 'donc', 'tout', 'tous', 'before', 'after', 'each', 'always', 'every', 'still']

/** Insère des souvenirs et peuple leurs entités (graphe heuristique), SANS les ranger. */
async function facts(texts: string[]): Promise<string[]> {
  const ids: string[] = []
  for (const text of texts) {
    const f = store.insertFact({ fact: text, scope_id: 's1' })
    await cognition.processFact(f.id)
    ids.push(f.id)
  }
  return ids
}

function entityId(name: string): string {
  const row = store.db.prepare('SELECT id FROM entities WHERE name = ? COLLATE NOCASE').get(name) as { id: string } | undefined
  if (!row) throw new Error(`entité absente : ${name}`)
  return row.id
}

/**
 * Fabrique un thème « à l'ancienne », tel qu'il existe dans une base créée
 * avant le correctif : nom, slug, ancre et liens posés à la main (la création
 * corrigée ne sait plus produire un thème « Avant »).
 */
function legacyTopic(name: string, factIds: string[], anchorName = '', keywords: string[] = []): string {
  const id = newId()
  const ts = nowISO()
  const anchor = anchorName === '' ? '' : entityId(anchorName)
  store.db
    .prepare(
      `INSERT INTO topics (id, name, scope_id, sensitivity, importance_score, keywords, slug, fact_count, created_at, updated_at, anchor_entity_id)
       VALUES (?, ?, 's1', 'normal', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, name, factIds.length, JSON.stringify(keywords), topicSlug(name), factIds.length, ts, ts, anchor)
  for (const f of factIds) store.db.prepare('INSERT INTO fact_topics (fact_id, topic_id) VALUES (?, ?)').run(f, id)
  if (anchor !== '') store.db.prepare('INSERT INTO topic_entities (topic_id, entity_id) VALUES (?, ?)').run(id, anchor)
  return id
}

function topicRow(id: string): { name: string; slug: string; keywords: string; anchor_entity_id: string; updated_at: string } {
  return store.db
    .prepare('SELECT name, slug, keywords, anchor_entity_id, updated_at FROM topics WHERE id = ?')
    .get(id) as { name: string; slug: string; keywords: string; anchor_entity_id: string; updated_at: string }
}

const ORION = [
  'Avant le lancement, Orion doit passer la revue de sécurité.',
  "Avant chaque démo, l'équipe relit les journaux d'Orion.",
  "Avant la mise en ligne, le module de paiement d'Orion est testé.",
  "Avant vendredi, le tableau de bord d'Orion sera livré.",
]

describe('mots-clés de thème sans mots-outils', () => {
  it('topicKeywords écarte avant, chaque, toujours, deux, point, faut…', () => {
    const kw = topicKeywords('Avant de publier, il faut toujours relire deux fois chaque point : le build Orion doit être signé, comme avant.')
    for (const w of NOISE) expect(kw).not.toContain(w)
    expect(kw).toContain('orion')
    expect(kw).toContain('publier')
  })

  it('le lexique reconnaît les mots-outils FR et EN, pas les noms', () => {
    for (const w of ['Avant', 'Chaque', 'Si', 'Ne', 'Pour', 'Dans', 'Aucune', 'Tout', 'Après', 'Sinon', 'Each', 'Before']) {
      expect(isFunctionWord(w)).toBe(true)
    }
    for (const w of ['Orion', 'Vega', 'Nouveau', 'Code', 'Studio']) expect(isFunctionWord(w)).toBe(false)
  })

  it('topicKeywordsFromFacts garde les mots qui REVIENNENT, pas ceux du premier souvenir', () => {
    const kw = topicKeywordsFromFacts([
      'Avant tout, le budget du festival Orion reste ouvert.',
      'Le budget du festival Orion est validé par la régie.',
      'La régie du festival Orion demande deux techniciens.',
    ])
    // Les plus fréquents d'abord ; « techniciens », « ouvert »… (une seule fois)
    // ne passent pas quand quatre mots reviennent ; « avant », « tout »,
    // « reste », « deux » sont des mots-outils.
    expect(kw).toEqual(['festival', 'orion', 'budget', 'regie'])
  })

  it('refreshTopicKeywords REMPLACE la liste figée du premier souvenir ; dryRun n’écrit rien', async () => {
    const id = legacyTopic('Orion', await facts(ORION), 'Orion', ['avant', 'lancement', 'doit', 'passer'])
    const dry = await topics.refreshTopicKeywords(id, { dryRun: true })
    expect(dry[0]).toBe('orion')
    for (const w of NOISE) expect(dry).not.toContain(w)
    expect(JSON.parse(topicRow(id).keywords)).toEqual(['avant', 'lancement', 'doit', 'passer'])

    const real = await topics.refreshTopicKeywords(id)
    expect(real).toEqual(dry)
    expect(JSON.parse(topicRow(id).keywords)).toEqual(dry)
  })
})

describe('création : un mot de tête de phrase ne nomme plus un thème', () => {
  it('« Chaque semaine, … » seul ne crée pas un thème « Chaque »', async () => {
    const [id] = await facts(['Chaque semaine, on fait le point sur le budget.'])
    await topics.assignFact(id!)
    const name = topics.topicsForFact(id!)[0]?.name ?? ''
    expect(name).not.toBe('')
    expect(name.split(' ')[0]).not.toBe('Chaque')
  })

  it('même vu souvent, « Chaque » ne nomme ni n’ancre un thème', async () => {
    const ids = await facts([
      'Chaque lundi, la chaudière Calorix est purgée.',
      'Chaque soir, le portail Brumehost se ferme seul.',
      'Chaque mois, le relevé Ventolux arrive par courrier.',
    ])
    for (const id of ids) await topics.assignFact(id)
    const names = topics.listTopics().map(t => t.name)
    expect(names.some(n => /^Chaque\b/.test(n))).toBe(false)
    // Trois sujets sans rapport : pas un seul thème fourre-tout.
    const topicOf = new Set(ids.map(id => topics.topicsForFact(id)[0]?.id))
    expect(topicOf.size).toBe(3)
  })

  it('un ancien thème ancré sur « Chaque » n’aspire plus les nouveaux souvenirs', async () => {
    const old = await facts([
      'Chaque lundi, la chaudière est purgée.',
      'Chaque soir, le portail se ferme seul.',
      'Chaque mois, le relevé arrive par courrier.',
    ])
    const legacy = legacyTopic('Chaque', old, 'Chaque')
    const mention = (store.db.prepare("SELECT mention_count AS m FROM entities WHERE name = 'Chaque'").get() as { m: number }).m
    expect(mention).toBeGreaterThanOrEqual(3)

    const [fresh] = await facts(['Chaque trimestre, la facture Ventolux arrive en retard.'])
    await topics.assignFact(fresh!)
    const joined = topics.topicsForFact(fresh!)[0]
    expect(joined?.id).not.toBe(legacy)
    expect(joined?.name).not.toBe('Chaque')
  })

  it('un verbe en tête de phrase (« Utiliser… ») ne nomme pas le thème si la base l’écrit en minuscules', async () => {
    await facts(['Il faut utiliser le proxy Brumehost pour les essais.', "L'équipe préfère utiliser le cache local."])
    const [id] = await facts(['Utiliser le cache local accélère les builds.'])
    await topics.assignFact(id!)
    const name = topics.topicsForFact(id!)[0]?.name ?? ''
    expect(name.split(' ')[0]).not.toBe('Utiliser')
  })

  it('un vrai nom en tête de phrase garde son thème (« Orion… »)', async () => {
    const [a, b] = await facts(['Orion passe en version 2 lundi.', 'Le tableau de bord d’Orion est prêt.'])
    await topics.assignFact(a!)
    await topics.assignFact(b!)
    expect(topics.topicsForFact(a!)[0]?.name).toMatch(/^Orion\b/)
    expect(topics.topicsForFact(b!)[0]?.id).toBe(topics.topicsForFact(a!)[0]?.id)
  })
})

describe('relabelTopics : renommage d’après TOUS les souvenirs du thème', () => {
  it('« Avant » dont tous les souvenirs parlent d’Orion devient « Orion », ancre et mots-clés suivent', async () => {
    const ids = await facts(ORION)
    const id = legacyTopic('Avant', ids, 'Avant', ['avant', 'lancement', 'orion', 'doit'])

    const res = await topics.relabelTopics()
    expect(res.renamed).toEqual([{ id, from: 'Avant', to: 'Orion', reason: 'function-word', coverage: 1 }])

    const row = topicRow(id)
    expect(row.name).toBe('Orion')
    expect(row.slug).toBe('orion')
    expect(row.anchor_entity_id).toBe(entityId('Orion'))
    const kw = JSON.parse(row.keywords) as string[]
    expect(kw[0]).toBe('orion')
    for (const w of NOISE) expect(kw).not.toContain(w)
    const linked = store.db.prepare('SELECT 1 FROM topic_entities WHERE topic_id = ? AND entity_id = ?').get(id, entityId('Orion'))
    expect(linked).toBeTruthy()

    // Un nouveau souvenir sur Orion rejoint le thème renommé, par son ancre.
    const [fresh] = await facts(['Le budget d’Orion est revu à la hausse.'])
    await topics.assignFact(fresh!)
    expect(topics.topicsForFact(fresh!)[0]?.id).toBe(id)
  })

  it('un thème bien nommé n’est pas touché, ni un nom écrit par l’IA', async () => {
    const vega = await facts([
      'Le projet Vega utilise une base Postgres.',
      'Le serveur de Vega redémarre chaque nuit.',
      'La facture de Vega part le premier du mois.',
      'Le client de Vega veut une démo jeudi.',
    ])
    const good = legacyTopic('Vega', vega, 'Vega')
    const orion = await facts(ORION)
    // Nom posé par l'IA : ne commence pas par son ancre, petit mot de liaison.
    const ai = legacyTopic('Revue de sécurité', orion, 'Orion')

    const before = [topicRow(good).name, topicRow(ai).name]
    const res = await topics.relabelTopics()
    expect(res.renamed).toEqual([])
    expect(res.protected).toBe(1)
    expect([topicRow(good).name, topicRow(ai).name]).toEqual(before)
  })

  it('dryRun calcule le même résultat sans RIEN écrire', async () => {
    const ids = await facts(ORION)
    const id = legacyTopic('Avant', ids, 'Avant', ['avant', 'doit'])
    const snapshot = (): unknown => ({
      topics: store.db.prepare('SELECT id, name, slug, keywords, anchor_entity_id, updated_at FROM topics ORDER BY id').all(),
      links: store.db.prepare('SELECT topic_id, entity_id FROM topic_entities ORDER BY topic_id, entity_id').all(),
    })
    const before = snapshot()

    const dry = await topics.relabelTopics({ dryRun: true })
    expect(dry.renamed).toEqual([{ id, from: 'Avant', to: 'Orion', reason: 'function-word', coverage: 1 }])
    expect(dry.keywordsUpdated).toBe(1)
    expect(snapshot()).toEqual(before)

    const real = await topics.relabelTopics()
    expect(real.renamed).toEqual(dry.renamed)
    expect(topicRow(id).name).toBe('Orion')
  })

  it('un thème sans sujet commun n’est PAS renommé : il est signalé à scinder', async () => {
    const ids = await facts([
      'Chaque lundi, la chaudière est purgée.',
      'Chaque soir, le chat dort dans le garage.',
      "Chaque mois, la facture d'eau arrive.",
      'Chaque été, le jardin est arrosé.',
    ])
    const id = legacyTopic('Chaque', ids, 'Chaque')
    const res = await topics.relabelTopics()
    expect(res.renamed).toEqual([])
    expect(res.incoherent).toEqual([{ id, name: 'Chaque', facts: 4, reason: 'function-word' }])
    expect(topicRow(id).name).toBe('Chaque')
  })

  it('un nom déjà pris par un autre thème ne crée pas de doublon', async () => {
    const first = await facts([
      'Orion a un nouveau logo.',
      'Le logo d’Orion passe en violet.',
    ])
    const existing = legacyTopic('Orion', first, 'Orion')
    const ids = await facts(ORION)
    const weak = legacyTopic('Avant', ids, 'Avant')

    const res = await topics.relabelTopics()
    const slugs = (store.db.prepare('SELECT slug FROM topics').all() as Array<{ slug: string }>).map(r => r.slug)
    expect(new Set(slugs).size).toBe(slugs.length)
    expect(topicRow(existing).name).toBe('Orion')
    const renamed = res.renamed.find(r => r.id === weak)
    if (renamed) {
      // Qualificatif ajouté, et l'ancre reste au thème qui l'avait déjà.
      expect(renamed.to).toMatch(/^Orion \S/)
      expect(topicRow(weak).anchor_entity_id).toBe('')
    } else {
      expect(res.collisions.map(c => c.id)).toContain(weak)
    }
  })

  it('qualificatif présent dans un seul souvenir : le nom est réparé, pas remplacé', async () => {
    const ids = await facts([
      'Le projet Vega change de serveur Zorblax.',
      'Le serveur de Vega redémarre chaque nuit.',
      'La facture de Vega part le premier du mois.',
      'Le client de Vega veut une démo jeudi.',
    ])
    const id = legacyTopic('Vega Zorblax', ids, 'Vega')
    const res = await topics.relabelTopics()
    expect(res.renamed).toEqual([{ id, from: 'Vega Zorblax', to: 'Vega', reason: 'rare-qualifier', coverage: 1 }])
    expect(topicRow(id).anchor_entity_id).toBe(entityId('Vega'))
  })

  it('un nom qui ouvre la phrase mais décrit le thème (le sujet) est gardé', async () => {
    // « inventaire » écrit aussi en minuscules : c'est bien un mot courant en tête de phrase.
    const ids = await facts([
      "Inventaire du stock fait lundi par l'équipe Vega.",
      'Inventaire du stock : trois cartons manquent.',
      'Inventaire du stock reporté à jeudi.',
      "Il faut refaire l'inventaire du stock avant la clôture.",
    ])
    const id = legacyTopic('Inventaire stock', ids, 'Inventaire')
    const res = await topics.relabelTopics()
    expect(res.renamed).toEqual([])
    expect(topicRow(id).name).toBe('Inventaire stock')
  })

  it('« Sans » dans un nom de police n’est pas un mot-outil', async () => {
    // La police ne revient que dans 2 souvenirs sur 7, « Vega » dans tous :
    // si « Sans » était pris pour un mot-outil, le thème deviendrait « Vega ».
    const ids = await facts([
      'Le site Vega utilise la police Lirio Sans pour les titres.',
      'Les boutons de Vega passent en Lirio Sans gras.',
      'Le menu de Vega garde ses icônes.',
      'La page contact de Vega change de couleur.',
      'Le pied de page de Vega affiche les mentions légales.',
      'Les images de Vega sont compressées.',
      'Le formulaire de Vega valide les champs.',
    ])
    const id = legacyTopic('Lirio Sans', ids, 'Lirio Sans')
    const res = await topics.relabelTopics()
    expect(res.renamed).toEqual([])
    expect(topicRow(id).name).toBe('Lirio Sans')
  })

  it('un nom composé qui commence par un mot-outil (« After Glow ») n’est pas faible', async () => {
    const ids = await facts([
      'Le titre de Vega est animé dans After Glow puis exporté.',
      'Les calques de After Glow sont rangés par scène.',
      'Le rendu After Glow de la bande-annonce prend une heure.',
      'Une licence After Glow est prévue pour Vega.',
    ])
    const id = legacyTopic('After Glow', ids, 'After Glow')
    const res = await topics.relabelTopics()
    expect(res.renamed).toEqual([])
    expect(topicRow(id).name).toBe('After Glow')
  })

  it('un deuxième passage ne renomme rien (pas d’aller-retour)', async () => {
    legacyTopic('Avant', await facts(ORION), 'Avant')
    legacyTopic('Vega Zorblax', await facts([
      'Le projet Vega change de serveur Zorblax.',
      'Le serveur de Vega redémarre chaque nuit.',
      'La facture de Vega part le premier du mois.',
      'Le client de Vega veut une démo jeudi.',
    ]), 'Vega')
    const first = await topics.relabelTopics()
    expect(first.renamed.length).toBe(2)
    const second = await topics.relabelTopics()
    expect(second.renamed).toEqual([])
    expect(second.keywordsUpdated).toBe(0)
  })

  it('limit borne le nombre de thèmes examinés, les plus gros d’abord', async () => {
    const big = legacyTopic('Avant', await facts(ORION), 'Avant')
    legacyTopic('Vega', await facts(['Le projet Vega démarre.', 'Le serveur de Vega tourne.']), 'Vega')
    const res = await topics.relabelTopics({ limit: 1, dryRun: true })
    expect(res.examined).toBe(1)
    expect(res.renamed.map(r => r.id)).toEqual([big])
  })
})
