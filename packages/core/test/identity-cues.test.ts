/**
 * Indices d'identité de l'écran Partage : ce que l'utilisateur déclare fait
 * monter les faits qui parlent de lui, et RIEN d'autre. Les mots génériques
 * d'un nom d'entreprise (« Studio », « Atelier ») et les majuscules de début
 * de phrase ne doivent pas faire passer des faits techniques pour des faits
 * sur l'utilisateur. Noms et faits inventés.
 */
import { describe, expect, it } from 'vitest'
import { identityCues, identityScore } from '../src/engine/identity-cues.js'

const SEUIL = 2
const proposé = (fait: string, cues: ReturnType<typeof identityCues>, category = 'general'): boolean =>
  identityScore(fait, category, cues) >= SEUIL

describe('identityCues : noms déclarés', () => {
  it('rien de déclaré : aucun indice de nom, seulement les mots génériques', () => {
    const cues = identityCues({ names: [null, undefined, ''], context: null })
    expect(cues.declared).toEqual([])
    expect(cues.generic).toContain('utilisateur')
    expect(cues.generic).toContain('prefere')
  })

  it('les mots génériques d’un nom d’entreprise ne sont pas des indices', () => {
    const cues = identityCues({ names: ['Hélène Exemple', 'Brume Studio SARL'] })
    expect(cues.declared.sort()).toEqual(['brume', 'exemple', 'helene'])
  })

  it('« Brume Studio » déclaré ne fait pas remonter LM Studio ni le Mac Studio', () => {
    const cues = identityCues({ names: ['Brume Studio'], context: 'Je dirige Brume Studio, un studio de design.' })
    expect(proposé('LM Studio sert de secours local', cues)).toBe(false)
    expect(proposé('Le modèle tourne sur le Mac Studio du bureau', cues)).toBe(false)
    expect(proposé('Brume Studio livre les maquettes le jeudi', cues)).toBe(true)
  })

  it('un nom fait SEULEMENT de mots génériques compte en entier, jamais mot à mot', () => {
    const cues = identityCues({ names: ['Studio Conseil'] })
    expect(cues.declared).toEqual(['studio conseil'])
    expect(proposé('Studio Conseil a signé le contrat de maintenance', cues)).toBe(true)
    expect(proposé('Le studio de répétition ferme à minuit', cues)).toBe(false)
  })

  it('compare sur mots entiers : un prénom court ne réveille pas le milieu d’un autre mot', () => {
    const cues = identityCues({ names: ['Remi Exemple'] })
    expect(proposé('La remise de 5 % est appliquée sur la facture', cues)).toBe(false)
    expect(proposé('Remi relit les devis le lundi', cues, 'preference')).toBe(true) // 1 (nom court) + 1 (catégorie)
  })

  it('un nom composé reste un seul indice, retrouvé avec ou sans trait d’union', () => {
    const cues = identityCues({ names: ['Jean-Baptiste Exemple'] })
    expect(cues.declared).toContain('jean baptiste')
    // Aucun mot générique dans ces faits : seul le nom peut les faire monter.
    expect(proposé('Jean Baptiste relit les devis', cues)).toBe(true)
    expect(proposé('Jean-Baptiste relit les devis', cues)).toBe(true)
    expect(proposé('Baptiste relit les devis', cues)).toBe(false)
  })

  it('les accents ne comptent pas : un nom déclaré avec accent retrouve un fait écrit sans', () => {
    const cues = identityCues({ names: ['Hélène Exemple'] })
    expect(proposé('Helene relit les devis le lundi', cues, 'process')).toBe(true)
  })
})

describe('identityCues : contexte déclaré', () => {
  const contexte =
    "Hélène dirige l'Atelier Brume, un studio de design. Travaille surtout pour des mairies. Mon associé gère le terrain. SketchBox est notre app."

  it('les majuscules de début de phrase ne sont pas des noms propres', () => {
    const cues = identityCues({ context: contexte })
    expect(cues.declared).not.toContain('travaille')
    expect(cues.declared).not.toContain('mon')
    expect(cues.declared).not.toContain('helene') // en tête de phrase : le nom vient de owner.display_name
    expect(proposé('Le serveur travaille la nuit', cues)).toBe(false)
  })

  it('garde les noms propres du milieu de phrase et, en tête, les sigles ou mots à casse interne', () => {
    const cues = identityCues({ context: contexte })
    expect(cues.declared).toContain('brume') // « l'Atelier Brume » : « atelier » est générique
    expect(cues.declared).not.toContain('atelier')
    expect(cues.declared).toContain('sketchbox')
  })

  it('une majuscule au milieu d’un mot (« iPhone ») ne crée pas d’indice', () => {
    const cues = identityCues({ context: 'Elle teste tout sur son iPhone et son MacBook.' })
    expect(cues.declared).not.toContain('phone')
    expect(cues.declared).toContain('macbook')
  })
})

describe('identityScore', () => {
  it('chaque indice compte une fois : le nom par défaut n’ajoute rien au mot générique', () => {
    // Sans nom déclaré, « utilisateur » compte une fois (+2). L'ancien calcul
    // ajoutait le nom par défaut « Utilisateur » aux indices et comptait ce
    // mot deux fois (+4) : le moteur écarte désormais ce nom par défaut.
    const sans = identityCues({ names: [] })
    const avec = identityCues({ names: ['Utilisateur'] })
    const fait = "L'utilisateur range ses notes par projet"
    expect(identityScore(fait, 'general', sans)).toBe(2)
    expect(identityScore(fait, 'general', avec)).toBe(4) // nom + mot générique : c'est pourquoi le moteur l'écarte
  })

  it('les mots génériques restent comparés en sous-chaîne, comme avant (« emails »)', () => {
    const cues = identityCues({ names: [] })
    expect(identityScore('Les emails partent le soir', 'general', cues)).toBe(2)
  })

  it('une catégorie identitaire ajoute un point', () => {
    const cues = identityCues({ names: ['Remi Exemple'] })
    expect(identityScore('Remi Exemple', 'general', cues)).toBe(3) // remi (4 lettres) 1, exemple 2
    expect(identityScore('Remi Exemple', 'preference', cues)).toBe(4)
  })
})
