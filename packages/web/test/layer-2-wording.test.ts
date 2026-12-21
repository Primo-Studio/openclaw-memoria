/**
 * Couche 2 (classement) : l'interface ne décrit plus le bonus « chaud »
 * (hot-tier). Pourquoi : depuis le 21/12/2026, scoreFact le fixe à 1
 * (packages/core/src/engine/scoring.ts), car chaque rappel le nourrissait
 * pour tout souvenir rendu, même à tort. Un écran Système ou une page Docs
 * qui l'annonce encore décrit, dans les 5 langues, un mécanisme qui n'existe
 * plus. Ce qui départage aujourd'hui, c'est l'historique des retours utiles.
 * Test node pur : lit les catalogues et les sources, pas de rendu React.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { de } from '../src/messages/de'
import { en } from '../src/messages/en'
import { es } from '../src/messages/es'
import { fr } from '../src/messages/fr'
import { pt } from '../src/messages/pt'

const CATALOGS = { fr, en, es, pt, de } as const
const SRC = join(__dirname, '..', 'src')
/** « hot-tier », « Hot-Tier », « hot tier », « hottier » : toutes les graphies vues. */
const HOT_TIER = /hot[- ]?tier/i

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name)
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') || p.endsWith('.tsx') ? [p] : []
  })
}

describe('couche 2 : plus de bonus « chaud » à l’écran', () => {
  it('aucune clé ni valeur des 5 catalogues ne parle de hot-tier', () => {
    const offenders: string[] = []
    for (const [lang, cat] of Object.entries(CATALOGS)) {
      for (const [key, value] of Object.entries(cat)) {
        if (HOT_TIER.test(key) || HOT_TIER.test(value)) offenders.push(`${lang}:${key}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('aucun écran n’écrit « Hot-tier » en dur (texte non traduit)', () => {
    const offenders = walk(SRC)
      .filter(p => !p.includes('/messages/'))
      .filter(p => HOT_TIER.test(readFileSync(p, 'utf8')))
      .map(p => relative(SRC, p))
    expect(offenders).toEqual([])
  })

  it('la puce de la page Docs nomme l’historique par le catalogue, dans les 5 langues', () => {
    const docs = readFileSync(join(SRC, 'screens', 'Docs.tsx'), 'utf8')
    expect(docs).toContain("t('docs.layers.recall.history.label')")
    expect(docs).toContain("t('docs.layers.recall.history.desc')")
    for (const cat of Object.values(CATALOGS)) {
      expect(cat['docs.layers.recall.history.label']?.trim()).toBeTruthy()
      expect(cat['docs.layers.recall.history.desc']?.trim()).toBeTruthy()
    }
  })
})
