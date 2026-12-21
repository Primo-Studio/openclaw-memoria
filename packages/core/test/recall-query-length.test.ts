/**
 * Requête de rappel coupée à 2 000 caractères (MAX_RECALL_QUERY_CHARS).
 *
 * Tous les mots de la requête partent en OU dans la recherche plein texte : sur
 * une base de 22 000 faits actifs, 20 000 caractères bloquaient la boucle 5,7 s
 * (2 000 : 0,46 s). Garanties : un mot placé après le 2 000e caractère n'est
 * plus cherché, le même mot placé avant l'est ; le moteur de vecteurs ne reçoit
 * que la requête coupée ; la coupe ne casse pas un caractère en deux.
 *
 * Les 2 000 caractères laissent encore environ 250 mots, soit 234 à 298 ms de
 * rappel plein texte à chaud (faits réels mis bout à bout) : seuls les 64
 * premiers mots partent à la recherche plein texte (MAX_FTS_QUERY_TOKENS),
 * 73 à 83 ms mesurés. Garanties : le 65e mot n'est pas cherché, le 64e l'est,
 * doublons compris ; l'oubli par requête exige toujours TOUS les mots.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria, MAX_RECALL_QUERY_CHARS, clampRecallQuery, toFtsQuery, type EmbeddingProvider } from '../src/index.js'
import { MAX_FTS_QUERY_TOKENS } from '../src/storage/content.js'

let root: string
let m: Memoria
let instance: string
const embedded: string[] = []

/** Embeddings déterministes (aucun réseau) : on ne regarde que le texte reçu. */
const fake: EmbeddingProvider = {
  name: 'fake',
  model: 'fake-2d',
  dimensions: 2,
  isAvailable: () => Promise.resolve(true),
  embed: texts => {
    embedded.push(...texts)
    return Promise.resolve(texts.map(t => Float32Array.from([t.includes('Brumehost') ? 1 : 0, 0.1])))
  },
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-recall-query-length-'))
  m = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null, embeddings: fake }, secretsVault: 'aes-vault' })
  instance = m.pairAssistant({ type: 'claude-code' }).assistant_instance_id
  m.storeFact({ instance, content: 'Le portail Lumen est hébergé chez Brumehost' })
  embedded.length = 0
})

afterEach(() => {
  m.close()
  rmSync(root, { recursive: true, force: true })
})

/** Remplissage inventé qui ne correspond à aucun fait, d'exactement `n` caractères. */
const filler = (n: number): string => 'zorglub '.repeat(Math.ceil(n / 8)).slice(0, n)

describe('requête de rappel bornée à 2 000 caractères', () => {
  it('appel direct au moteur : un mot après le 2 000e caractère n’est pas cherché, avant il l’est', () => {
    expect(MAX_RECALL_QUERY_CHARS).toBe(2000)
    const after = `${filler(MAX_RECALL_QUERY_CHARS)} Brumehost`
    const before = `Brumehost ${filler(MAX_RECALL_QUERY_CHARS)}`
    expect(m.recall({ instance, query: after }).items).toHaveLength(0)
    expect(m.recall({ instance, query: before }).items).toHaveLength(1)
  })

  it('rappel hybride : le moteur de vecteurs ne reçoit que la requête coupée', async () => {
    await m.indexEmbeddings(instance)
    embedded.length = 0
    await m.recallSemantic({ instance, query: `${filler(MAX_RECALL_QUERY_CHARS)} Brumehost` })
    expect(embedded).toHaveLength(1)
    expect(embedded[0]!.length).toBe(MAX_RECALL_QUERY_CHARS)
    expect(embedded[0]).not.toContain('Brumehost')
  })

  it('la coupe ne laisse pas une moitié d’emoji au bout', () => {
    const q = `${'a'.repeat(MAX_RECALL_QUERY_CHARS - 1)}😀 suite`
    const cut = clampRecallQuery(q)
    expect(cut).toBe('a'.repeat(MAX_RECALL_QUERY_CHARS - 1))
    expect(clampRecallQuery('court')).toBe('court')
  })

  it('seuls les 64 premiers mots partent à la recherche plein texte, doublons compris', () => {
    expect(MAX_FTS_QUERY_TOKENS).toBe(64)
    const words = Array.from({ length: 70 }, (_, i) => `mot${String.fromCharCode(97 + (i % 26), 97 + Math.floor(i / 26))}`)
    const fts = toFtsQuery(words.join(' '))!
    expect(fts.split(' OR ')).toHaveLength(64)
    expect(fts).toContain(`"${words[63]}"`)
    expect(fts).not.toContain(`"${words[64]}"`)
    // 64 mots de remplissage (le même, répété) : « Brumehost » est le 65e.
    const pad = (n: number): string => 'zorglub '.repeat(n)
    expect(m.recall({ instance, query: `${pad(64)}Brumehost` }).items).toHaveLength(0)
    expect(m.recall({ instance, query: `${pad(63)}Brumehost` }).items).toHaveLength(1)
  })

  it('l’oubli par requête exige toujours TOUS les mots, même au-delà du 64e', () => {
    const pad = 'portail '.repeat(64)
    // Le 65e mot n'est pas cherché, mais le filtre « tous les mots » le lit :
    // un fait qui ne le contient pas n'est pas visé.
    expect(m.forget({ query: `${pad}inexistant`, confirm_bulk: true, dry_run: true }).matched).toBe(0)
    expect(m.forget({ query: `${pad}Brumehost`, confirm_bulk: true, dry_run: true }).matched).toBe(1)
  })
})
