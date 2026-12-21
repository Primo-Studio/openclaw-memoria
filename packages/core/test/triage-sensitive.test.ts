/**
 * Filtre sensible local du tri (règle du propriétaire : rien de la paie, des
 * impôts, de la santé, des accès… ne part vers une IA). Données fictives.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { isSensitive, parseSensitiveAllow, sensitiveCategories, sensitiveMatch } from '../src/index.js'
import { releaseAllowedSensitive } from '../src/triage/engine.js'
import { teamTextRefusal } from '../src/sync/team-text.js'
import { seedPending, setupTriage, triageRow, type TriageEnv } from './triage-fixtures.js'

describe('motifs', () => {
  it.each([
    'Le bulletin de paie de novembre est prêt',
    'Le salaire de Zorba passe à 2 100 euros',
    'Elle touche 1 800 € net par mois',
    'Le montant brut mensuel est de 2 400 euros',
    'La déclaration URSSAF du trimestre est en retard',
    'Les charges sociales ont augmenté',
    "L'IBAN du compte est enregistré",
    'Son numéro de sécurité sociale commence par 1',
    'Numéro : 1 85 05 78 006 084 36',
    'Le mot de passe du NAS est dans le carnet',
    'Arrêt maladie du 3 au 7 mars',
    'La mutuelle rembourse les lunettes',
    "L'avis d'impôt 2026 est arrivé",
    'Le taux horaire retenu est de 57 €/h',
    'Le coût employeur dépasse le budget',
    'Il a fait 6 heures sup cette semaine',
    "Joindre une pièce d'identité au dossier",
    'Un virement personnel de 300 euros',
    'Une optimisation fiscale est possible',
    'Rendez-vous chez le médecin jeudi',
    'Son état de santé s’améliore',
    // Trous trouvés par la contre-vérification (14/11) : données fictives.
    'Zorba a été payé 1 450 € le 3 mars pour son mois',
    'Il faut payer 820 € à Lila pour sa prime de fin d’année',
    'La fiche de paye de Zorba est fausse',
    'Le net à payer de Lila passe à 1 900',
    'Zorba touche le SMIC plus une prime',
    'Lila est malade depuis lundi, elle revient jeudi',
    'Zorba est à l’hôpital pour une opération du genou',
    'Lila est enceinte, congé maternité en mai',
    'Zorba est en arrêt de travail jusqu’au 12',
    'Le mot-de-passe du NAS fictif est rangé dans le tiroir',
    'motdepasse : tournesol42',
    'login zorba / pass tournesol42',
    'password=tournesol42',
    'La déclaration de revenus de Lila est à faire avant juin',
    'Lila touche les allocations de la CAF',
    'Zorba a une dette de 3 000 € envers Lila',
    'Le diagnostic du médecin : dépression',
    'Lila suit un traitement contre l’asthme',
    'Le crédit immobilier de Zorba coûte 900 € par mois',
    'acompte versé à Zorba : 300 €',
    'Le code secret de la carte bleue de Zorba',
    'Zorba a pris deux jours de récup la semaine dernière',
    'Lila a encore 12 jours de congés payés',
    'Zorba a fait 3 heures en plus samedi',
    'Sa date de naissance est dans le dossier',
  ])('« %s » est sensible', text => {
    expect(isSensitive(text)).toBe(true)
  })

  it.each([
    'Exporter les données en texte brut',
    'Le projet est écrit en ASP.NET',
    'Le bilan de santé du daemon est vert',
    'La santé du serveur est surveillée par une sonde',
    'Le site internet est en ligne',
    'Le logo doit rester net et lisible',
    'Le client règle ses factures à 60 jours',
    'Une app de suivi des colis pour les commerçants',
    // Mots de l'informatique et du studio qui ressemblent à des motifs sensibles.
    'Rembourser la dette technique du module d’import',
    'Le traitement des données se fait en local',
    'Les enceintes du studio sont branchées sur la console',
    'Voici ce qui se passe : le daemon redémarre',
    'Récupérer la liste des fichiers avant le tri',
    'Le login passe par Google',
    'L’acompte est versé à la commande',
  ])('« %s » n’est pas sensible', text => {
    expect(sensitiveMatch(text)).toBeNull()
  })
})

describe('un fait de paie n’est jamais envoyé', () => {
  let env: TriageEnv
  afterEach(() => env?.close())

  it('ni au LLM, ni aux vecteurs, même par le chemin des redites ; il reste visible, marqué sensible', async () => {
    env = setupTriage()
    const payroll = 'Le salaire net de Zorba est de 1 800 euros par mois'
    env.m.storeFact({ instance: env.instance, content: 'Le portail Lumen est hébergé chez Brumehost' })
    await env.m.indexEmbeddings()
    const id = seedPending(env, payroll, { path: '/fictif/session-paie.jsonl' })
    // Redite exacte d'un autre import : regroupée à l'identique, jamais par le sens.
    const twin = seedPending(env, `${payroll}.`, { path: '/fictif/session-paie-2.jsonl' })
    seedPending(env, 'On pourrait proposer une app de suivi des colis', { path: '/fictif/session-paie.jsonl' })

    const s = await env.m.triage.run()

    expect(s.state).toBe('done')
    const sent = [...env.llm.prompts, ...env.embedder.texts].join('\n')
    expect(sent).not.toContain('1 800')
    expect(sent).not.toMatch(/salaire/i)
    expect(sent).toContain('suivi des colis')
    expect(triageRow(env.db(), id)).toMatchObject({ sensible: 1, genre: null, raison: 'filtre sensible local' })
    expect(env.db().prepare('SELECT COUNT(*) AS n FROM fact_triage_vectors WHERE fact_id = ?').get(id)).toEqual({ n: 0 })
    void twin
  })
})

describe('catégories du filtre et administratif autorisé (21/12/2026)', () => {
  let env: TriageEnv
  afterEach(() => env?.close())

  const admin = 'La réponse des impôts annule les amendes de juillet et août'
  const mixed = 'Les impôts ont augmenté et le salaire de Zorba aussi'

  it('range chaque motif dans sa catégorie ; le métier de la paie va avec l’administratif', () => {
    expect(sensitiveCategories(admin)).toEqual(['admin'])
    expect(sensitiveCategories('La gestionnaire de paie a déposé la DSN de septembre')).toEqual(['admin'])
    expect(sensitiveCategories('Le cabinet de paie et la DSN : même prestataire')).toEqual(['admin'])
    expect(sensitiveCategories('Le bulletin de paie de novembre est prêt')).toEqual(['pay'])
    expect(sensitiveCategories(mixed)).toEqual(['pay', 'admin'])
    expect(sensitiveCategories('Le portail Lumen est hébergé chez Brumehost')).toEqual([])
  })

  it('règle stricte par défaut ; une catégorie autorisée ne libère que ce qui ne touche qu’elle', () => {
    expect(isSensitive(admin)).toBe(true)
    expect(isSensitive(admin, ['admin'])).toBe(false)
    expect(isSensitive(mixed, ['admin'])).toBe(true)
    expect(sensitiveMatch(mixed, ['admin'])).toBe('salaire')
    // L'espace d'équipe reste strict, quel que soit le réglage.
    expect(teamTextRefusal(admin)).toBe('sensitive')
  })

  it('lit la liste de config.toml sans confiance', () => {
    expect(parseSensitiveAllow(['admin', 'inconnu', 3, 'admin'])).toEqual(['admin'])
    expect(parseSensitiveAllow('admin')).toEqual([])
    expect(parseSensitiveAllow(undefined)).toEqual([])
  })

  it('avec `sensitive_allow = ["admin"]`, la base privée trie l’administratif ; le mélange reste bloqué', async () => {
    env = setupTriage({ config: 'sensitive_allow = ["admin"]' })
    const freed = seedPending(env, admin, { path: '/fictif/session-impots.jsonl' })
    const kept = seedPending(env, mixed, { path: '/fictif/session-impots.jsonl' })

    const s = await env.m.triage.run()

    expect(s.state).toBe('done')
    const sent = [...env.llm.prompts, ...env.embedder.texts].join('\n')
    expect(sent).toContain('amendes de juillet')
    expect(sent).not.toContain('Zorba')
    expect(triageRow(env.db(), freed)).toMatchObject({ sensible: 0 })
    expect(triageRow(env.db(), freed)?.genre).not.toBeNull()
    expect(triageRow(env.db(), kept)).toMatchObject({ sensible: 1, genre: null })
  })

  it('sans réglage, rien ne change : l’administratif reste bloqué', async () => {
    env = setupTriage()
    const id = seedPending(env, admin, { path: '/fictif/session-impots.jsonl' })
    await env.m.triage.run()
    expect(triageRow(env.db(), id)).toMatchObject({ sensible: 1, genre: null })
    expect([...env.llm.prompts, ...env.embedder.texts].join('\n')).not.toContain('amendes')
  })

  it('libère les anciennes marques du filtre que la règle autorise, et seulement elles', async () => {
    env = setupTriage()
    const freed = seedPending(env, admin, { path: '/fictif/session-impots.jsonl' })
    const kept = seedPending(env, mixed, { path: '/fictif/session-impots.jsonl' })
    const corrected = seedPending(env, 'Le taux de l’impôt sur les sociétés baisse', { path: '/fictif/session-impots.jsonl' })
    await env.m.triage.run()
    // Une marque posée À LA MAIN ne se lève jamais seule.
    env.db().prepare("UPDATE fact_triage SET corrected_at = '2026-12-21T10:00:00.000Z' WHERE fact_id = ?").run(corrected)

    const dry = await releaseAllowedSensitive(env.db(), ['admin'], { dryRun: true })
    expect(dry).toMatchObject({ checked: 2, released: 1 }) // la marque corrigée à la main n'est même pas relue
    expect(triageRow(env.db(), freed)).toBeDefined()

    const done = await releaseAllowedSensitive(env.db(), ['admin'])
    expect(done).toMatchObject({ released: 1 })
    expect(triageRow(env.db(), freed)).toBeUndefined()
    expect(triageRow(env.db(), kept)).toMatchObject({ sensible: 1 })
    expect(triageRow(env.db(), corrected)).toMatchObject({ sensible: 1 })
    expect(await releaseAllowedSensitive(env.db(), [])).toMatchObject({ checked: 0, released: 0 })
  })
})
