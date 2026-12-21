/**
 * Tests du contrat core (spec §15 P1 DoD) :
 * init / pairing / storeFact / recall / forget / isolation.
 * Chaque chemin « actif » doit prouver qu'il S'EXÉCUTE (règle anti-mort-silencieuse).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria } from '../src/index.js'

let root: string
let m: Memoria

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-test-'))
  m = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml') })
})

afterEach(() => {
  m.close()
  rmSync(root, { recursive: true, force: true })
})

describe('init & bootstrap', () => {
  it('crée l’arborescence et le registry', () => {
    const report = m.doctor()
    expect(report.storage_root).toBe(root)
    expect(report.databases.some(d => d.kind === 'registry' && d.exists)).toBe(true)
  })

  it('bootstrap idempotent : 1 user, 1 own_company', () => {
    const m2 = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml') })
    m2.close()
    const users = m.registry.db.prepare('SELECT COUNT(*) AS c FROM human_users').get() as { c: number }
    const orgs = m.registry.db
      .prepare("SELECT COUNT(*) AS c FROM organizations WHERE org_type = 'own_company'")
      .get() as { c: number }
    expect(users.c).toBe(1)
    expect(orgs.c).toBe(1)
  })
})

describe('pairing', () => {
  it('pairAssistant → code → completePairing → token valide', () => {
    const paired = m.pairAssistant({ type: 'claude-code' })
    expect(paired.pairing_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    expect(paired.command).toContain(paired.pairing_code)

    const done = m.completePairing(paired.pairing_code)
    expect(done).not.toBeNull()
    expect(done!.assistant_instance_id).toBe(paired.assistant_instance_id)

    const inst = m.authenticate(done!.instance_token)
    expect(inst?.id).toBe(paired.assistant_instance_id)
  })

  it('un code ne marche qu’une fois', () => {
    const paired = m.pairAssistant({ type: 'codex' })
    expect(m.completePairing(paired.pairing_code)).not.toBeNull()
    expect(m.completePairing(paired.pairing_code)).toBeNull()
  })

  it('revoke coupe l’authentification', () => {
    const paired = m.pairAssistant({ type: 'codex' })
    const done = m.completePairing(paired.pairing_code)!
    m.revokeInstance(paired.assistant_instance_id)
    expect(m.authenticate(done.instance_token)).toBeNull()
    expect(() => m.storeFact({ instance: paired.assistant_instance_id, content: 'x' })).toThrow(/révoquée/)
  })
})

describe('storeFact & recall', () => {
  it('round-trip : capturer puis retrouver', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    m.storeFact({
      instance: a.assistant_instance_id,
      content: 'La commande de build du projet Memoria est npm run build',
      category: 'procedure',
      tags: ['build', 'memoria'],
    })
    const result = m.recall({ instance: a.assistant_instance_id, query: 'commande build memoria' })
    expect(result.items.length).toBeGreaterThan(0)
    expect(result.items[0]!.content).toContain('npm run build')
    expect(result.tokens).toBeGreaterThan(0)
  })

  it('le recall incrémente recall_count (compteurs vivants, pas morts)', async () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    const fact = m.storeFact({ instance: a.assistant_instance_id, content: 'Rémi préfère le café sans sucre' })
    m.recall({ instance: a.assistant_instance_id, query: 'café sucre' })
    const store = m['openContent'](m.paths.assistantDb(a.assistant_instance_id))
    // Écrits après la réponse, au tour suivant de la boucle d'événements.
    expect(store.getFact(fact.id)!.recall_count).toBe(0)
    await new Promise(r => setImmediate(r))
    const updated = store.getFact(fact.id)!
    expect(updated.recall_count).toBe(1)
    expect(updated.last_accessed_at).not.toBeNull()
  })

  it('budget tokens : cap dur respecté', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    for (let i = 0; i < 30; i++) {
      m.storeFact({
        instance: a.assistant_instance_id,
        content: `Note longue numéro ${i} à propos du déploiement vercel : ${'détail '.repeat(40)}`,
      })
    }
    const result = m.recall({ instance: a.assistant_instance_id, query: 'déploiement vercel', token_budget: 200 })
    expect(result.tokens).toBeLessThanOrEqual(200)
    expect(result.items.length).toBeGreaterThan(0)
    expect(result.totalFound).toBeGreaterThan(result.items.length)
  })
})

describe('storeFact — hygiène (audit 27/08)', () => {
  it('deux storeFact quasi identiques → une seule ligne, le second renvoie l’existant', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    const first = m.storeFact({ instance: a.assistant_instance_id, content: 'Rémi préfère les réponses courtes', category: 'Preference' })
    const second = m.storeFact({ instance: a.assistant_instance_id, content: 'Rémi préfère les réponses courtes.', category: 'preference' })
    expect(second.id).toBe(first.id)
    const store = m['openContent'](m.paths.assistantDb(a.assistant_instance_id))
    expect(store.countFacts()).toBe(1)
    // Catégorie normalisée : « Preference » et « preference » = un seul domaine.
    expect(first.category).toBe('preference')
  })

  it('une variante à un mot près (date, négation) n’est PAS avalée par le dédoublonnage', () => {
    // Relecture audit 27/08 : le near-dup (Jaccard > 0,85) appliqué aux
    // déclarations EXPLICITES jetait le fait corrigé/contradictoire sans bruit
    // et renvoyait l'ancien à l'agent comme si c'était le sien. Sur une phrase
    // ≥ 13 tokens, tout changement d'UN mot (date, montant, négation) était perdu.
    const a = m.pairAssistant({ type: 'claude-code' })
    const inst = a.assistant_instance_id
    const base = 'La plénière annuelle du CIDOR est fixée au 4 novembre 2026 à Rennes avec option vidéo pour Hélène Vidal'
    const first = m.storeFact({ instance: inst, content: base })
    const date = m.storeFact({ instance: inst, content: base.replace('4 novembre', '5 novembre') })
    const negation = m.storeFact({ instance: inst, content: base.replace('avec option', 'sans option') })
    expect(date.id).not.toBe(first.id)
    expect(negation.id).not.toBe(first.id)
    expect(negation.id).not.toBe(date.id)
    const store = m['openContent'](m.paths.assistantDb(inst))
    expect(store.countFacts()).toBe(3)
    // Le dédoublonnage EXACT reste : même phrase à la ponctuation près → 3 lignes toujours.
    expect(m.storeFact({ instance: inst, content: `${base}.` }).id).toBe(first.id)
    expect(store.countFacts()).toBe(3)
  })

  it('un dormant proche (un mot près) n’est pas activé par une déclaration différente', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    const inst = a.assistant_instance_id
    const store = m['openContent'](m.paths.assistantDb(inst))
    const scope = m.registry.getScopeByName(`private:${inst}`)!
    const base = 'Le devis du salon des métiers de la mairie est envoyé à Gaëlle Ferrand le 12 septembre 2026 sans acompte'
    const dormant = store.insertFact({ fact: base, scope_id: scope.id, lifecycle_state: 'dormant' })
    const declared = m.storeFact({ instance: inst, content: base.replace('sans acompte', 'avec acompte') })
    expect(declared.id).not.toBe(dormant.id)
    expect(declared.lifecycle_state).toBe('active')
    expect(store.getFact(dormant.id)?.lifecycle_state).toBe('dormant')
    expect(store.countFacts()).toBe(2)
  })

  it('la capture garde le near-dup : une redite à un point près ne crée pas de doublon en revue', () => {
    m.setCaptureMode('review-first')
    const a = m.pairAssistant({ type: 'claude-code' })
    const inst = a.assistant_instance_id
    const store = m['openContent'](m.paths.assistantDb(inst))
    const scope = m.registry.getScopeByName(`private:${inst}`)!
    const base = 'Rémi préfère les messages courts avec le détail dans un fichier du dépôt pour chaque projet'
    const dormant = store.insertFact({ fact: base, scope_id: scope.id, lifecycle_state: 'dormant' })
    // Redite quasi identique (un token de plus) : near-dup → l'existant, PAS activé
    // (une capture ne valide pas une revue en attente : seul l'humain ou une
    // déclaration explicite EXACTE le fait).
    const captured = m['storeCaptured']({ instance: inst, content: `${base} ok` })
    expect(captured.id).toBe(dormant.id)
    expect(store.getFact(dormant.id)?.lifecycle_state).toBe('dormant')
    expect(store.countFacts()).toBe(1)
  })

  it('contenu vide ou blanc → refus explicite', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    expect(() => m.storeFact({ instance: a.assistant_instance_id, content: '   ' })).toThrow(/vide/)
    expect(() => m.storeFact({ instance: a.assistant_instance_id, content: '' })).toThrow(/vide/)
  })

  it('redéclarer un fait encore en revue (dormant) le valide au lieu de le dupliquer', async () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    const store = m['openContent'](m.paths.assistantDb(a.assistant_instance_id))
    const scope = m.registry.getScopeByName(`private:${a.assistant_instance_id}`)!
    const dormant = store.insertFact({ fact: 'Rémi travaille sur Memoria', scope_id: scope.id, lifecycle_state: 'dormant' })
    const declared = m.storeFact({ instance: a.assistant_instance_id, content: 'Rémi travaille sur Memoria.' })
    expect(declared.id).toBe(dormant.id)
    expect(store.countFacts()).toBe(1)
    expect(m.recall({ instance: a.assistant_instance_id, query: 'Memoria travaille' }).items).toHaveLength(1)
  })
})

describe('isolation', () => {
  it('2 agents : mémoires privées isolées par défaut', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    const b = m.pairAssistant({ type: 'codex' })
    m.storeFact({ instance: a.assistant_instance_id, content: 'secret de fabrication du moteur alpha' })
    const result = m.recall({ instance: b.assistant_instance_id, query: 'secret fabrication moteur alpha' })
    expect(result.items).toHaveLength(0)
  })

  it('ANTI-FUITE inter-clients : fait client A invisible en contexte client B (taux = 0)', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    const inst = a.assistant_instance_id
    // organisations clientes réelles + scope client A partagé, lisible par l'assistant
    const orgA = m.registry.createOrganization('Client A', 'client')
    const orgB = m.registry.createOrganization('Client B', 'client')
    const clientA = m.registry.ensureScope('client', 'client:A', { client_org_id: orgA.id })
    m.registry.setPolicy({
      assistant_id: a.assistant_id,
      scope_id: clientA.id,
      can_read: true,
      can_write: true,
      can_share: false,
      secret_access: 'none',
    })
    m.storeFact({
      instance: inst,
      scope: clientA.id,
      content: 'Le tarif négocié avec le client A est de 900€/jour',
      client_org_id: orgA.id,
    })

    // contexte client B → la donnée client A DOIT être invisible
    const inB = m.recall({
      instance: inst,
      query: 'tarif négocié client',
      active_context: { client_org_id: orgB.id },
    })
    expect(inB.items).toHaveLength(0)

    // sans contexte client déclaré → invisible aussi (défaut sûr)
    const noCtx = m.recall({ instance: inst, query: 'tarif négocié client' })
    expect(noCtx.items).toHaveLength(0)

    // contexte client A → visible
    const inA = m.recall({
      instance: inst,
      query: 'tarif négocié client',
      active_context: { client_org_id: orgA.id },
    })
    expect(inA.items.length).toBeGreaterThan(0)
  })
})

describe('forget (hard-delete)', () => {
  it('efface le fait + FTS + traces, et l’audit ne contient pas le contenu', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    const fact = m.storeFact({ instance: a.assistant_instance_id, content: 'souvenir compromettant à effacer' })
    const before = m.recall({ instance: a.assistant_instance_id, query: 'souvenir compromettant' })
    expect(before.items.length).toBe(1)

    const { deleted } = m.forget({ ids: [fact.id] })
    expect(deleted).toBe(1)

    const after = m.recall({ instance: a.assistant_instance_id, query: 'souvenir compromettant' })
    expect(after.items).toHaveLength(0)

    // FTS vraiment nettoyé (pas de fantôme : requête directe sur l'index)
    const store = m['openContent'](m.paths.assistantDb(a.assistant_instance_id))
    const ghosts = store.db.prepare("SELECT COUNT(*) AS c FROM facts_fts WHERE facts_fts MATCH 'compromettant'").get() as { c: number }
    expect(ghosts.c).toBe(0)

    // audit neutre : jamais le contenu
    const audit = m.registry.auditTail(50)
    expect(audit.some(e => e.action === 'forget')).toBe(true)
    for (const entry of audit) {
      expect(entry.reason ?? '').not.toContain('compromettant')
    }
  })

  it('refuse un filtre vide et exige confirm_bulk pour le massif', () => {
    expect(() => m.forget({})).toThrow(/filtre vide/)
    expect(() => m.forget({ scope_id: 'x' })).toThrow(/confirm_bulk/)
  })
})

/**
 * forget par requête (audit 27/08) : la requête FTS du recall est un OR
 * (scoring par couverture ensuite) — pour une SUPPRESSION irréversible il faut
 * une sémantique ET, et la garde confirm_bulk dès qu'aucun id n'est donné.
 */
describe('forget par requête', () => {
  it('exige confirm_bulk, ne supprime que les faits contenant TOUS les mots, et dry_run ne touche rien', () => {
    const a = m.pairAssistant({ type: 'claude-code' })
    const inst = a.assistant_instance_id
    const stripe = m.storeFact({ instance: inst, content: 'La clé API Stripe de test a expiré en mars' })
    const bureau = m.storeFact({ instance: inst, content: 'La clé du bureau est chez Claire' })
    const courtes = m.storeFact({ instance: inst, content: 'Rémi préfère les réponses courtes' })
    const store = m['openContent'](m.paths.assistantDb(inst))

    // sans confirm_bulk : refus (la CLI l'exigeait déjà, pas le moteur)
    expect(() => m.forget({ query: 'clé API Stripe' })).toThrow(/confirm_bulk/)
    expect(store.countFacts()).toBe(3)

    // dry_run : on voit ce qui partirait, rien ne part
    const dry = m.forget({ query: 'clé API Stripe', confirm_bulk: true, dry_run: true })
    expect(dry).toEqual({ deleted: 0, matched: 1 })
    expect(store.countFacts()).toBe(3)

    // sémantique ET : « clé du bureau » ne contient pas « api » ni « stripe »
    const { deleted } = m.forget({ query: 'clé API Stripe', confirm_bulk: true })
    expect(deleted).toBe(1)
    expect(store.getFact(stripe.id)).toBeNull()
    expect(store.getFact(bureau.id)).not.toBeNull()
    expect(store.getFact(courtes.id)).not.toBeNull()
  })
})
