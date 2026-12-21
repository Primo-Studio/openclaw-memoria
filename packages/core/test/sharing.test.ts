/**
 * Partage gouverné (spec §11) : promouvoir des faits privés vers un scope
 * partagé les rend recallables par les agents autorisés — et SEULEMENT eux.
 * suggestIdentityFacts propose, ne décide pas.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Memoria, type PairAssistantResult } from '../src/index.js'

let root: string
let m: Memoria
let merlin: PairAssistantResult
let claude: PairAssistantResult

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'memoria-share-'))
  m = Memoria.init({ storageRoot: root, configPath: join(root, 'config.toml'), llm: { extraction: null } })
  merlin = m.pairAssistant({ type: 'openclaw', display_name: 'Merlin' })
  claude = m.pairAssistant({ type: 'claude-code', display_name: 'Claude Code' })
})

afterEach(() => {
  m.close()
  rmSync(root, { recursive: true, force: true })
})

describe('shareFacts', () => {
  it('promeut un fait privé Merlin vers user → Claude Code le retrouve', () => {
    const f = m.storeFact({ instance: merlin.assistant_instance_id, content: 'Le nom d’utilisateur de Remi Exemple est azur_compte' })

    // avant partage : Claude ne voit rien (mémoires privées isolées)
    expect(m.recall({ instance: claude.assistant_instance_id, query: 'nom utilisateur Remi azur_compte' }).items).toHaveLength(0)

    const res = m.shareFacts([f.id], 'user')
    expect(res.shared).toBe(1)
    expect(res.scope).toBe('user')

    // après : les deux agents le retrouvent via le scope user partagé
    expect(m.recall({ instance: claude.assistant_instance_id, query: 'nom utilisateur Remi azur_compte' }).items.length).toBeGreaterThan(0)
    expect(m.recall({ instance: merlin.assistant_instance_id, query: 'nom utilisateur Remi azur_compte' }).items.length).toBeGreaterThan(0)

    // déplacement, pas duplication : le fait n'est plus dans la DB privée Merlin
    const merlinDb = m['openContent'](m.paths.assistantDb(merlin.assistant_instance_id))
    expect(merlinDb.getFact(f.id)).toBeNull()
  })

  it('refuse le partage vers un scope privé ou la quarantaine', () => {
    const f = m.storeFact({ instance: merlin.assistant_instance_id, content: 'secret interne' })
    expect(() => m.shareFacts([f.id], `private:${merlin.assistant_instance_id}`)).toThrow(/interdit/)
    expect(() => m.shareFacts([f.id], 'legacy_to_review')).toThrow(/interdit/)
  })

  it('un agent SANS can_read sur user ne voit pas le fait partagé', () => {
    const f = m.storeFact({ instance: merlin.assistant_instance_id, content: 'préférence partagée de Rémi' })
    // retirer l'accès de Claude au scope user
    const userScope = m.registry.getScopeByName('user')!
    m.setScopeAccess(claude.assistant_id, userScope.id, { can_read: false })
    m.shareFacts([f.id], 'user')
    expect(m.recall({ instance: claude.assistant_instance_id, query: 'préférence partagée Rémi' }).items).toHaveLength(0)
    // ré-accorder → il voit
    m.setScopeAccess(claude.assistant_id, userScope.id, { can_read: true })
    expect(m.recall({ instance: claude.assistant_instance_id, query: 'préférence partagée Rémi' }).items.length).toBeGreaterThan(0)
  })
})

describe('suggestIdentityFacts', () => {
  it('propose les faits sur l’utilisateur, ignore le reste', () => {
    m.storeFact({ instance: merlin.assistant_instance_id, content: 'Remi Exemple préfère les réponses en français', category: 'preference' })
    m.storeFact({ instance: merlin.assistant_instance_id, content: 'Le build du projet X utilise make release-x', category: 'procedure' })
    m.storeFact({ instance: merlin.assistant_instance_id, content: 'L’email de Rémi est contact arobase azur' })

    const candidates = m.suggestIdentityFacts(merlin.assistant_instance_id)
    const texts = candidates.map(c => c.content)
    expect(texts.some(t => t.includes('français'))).toBe(true)
    expect(texts.some(t => t.includes('email'))).toBe(true)
    expect(texts.some(t => t.includes('make release-x'))).toBe(false)
  })

  it('tire les noms de ce que l’utilisateur déclare, jamais du code', () => {
    // Aucun mot générique ici : seul le nom de l'entreprise peut faire monter ce fait.
    const f = m.storeFact({ instance: claude.assistant_instance_id, content: 'Atelier Brume livre les maquettes le jeudi', category: 'process' })
    const ids = () => m.suggestIdentityFacts(claude.assistant_instance_id).map(c => c.id)
    expect(ids()).not.toContain(f.id)

    // Le contexte déclaré du propriétaire apporte le nom de l'entreprise (mots à majuscule seulement).
    m.registry.setSetting('owner.display_name', 'Hélène Exemple')
    m.registry.setSetting('owner.context', "Hélène dirige l'Atelier Brume, une petite agence.")
    expect(ids()).toContain(f.id)

    // Sans accent dans le fait, le nom déclaré avec accent le retrouve quand même.
    const g = m.storeFact({ instance: claude.assistant_instance_id, content: 'Helene relit les devis le lundi', category: 'process' })
    expect(ids()).toContain(g.id)
  })
})

describe('listScopesWithAccess', () => {
  it('liste les scopes avec leurs lecteurs et le nb de faits', () => {
    const f = m.storeFact({ instance: merlin.assistant_instance_id, content: 'fait à partager vers user' })
    m.shareFacts([f.id], 'user')
    const scopes = m.listScopesWithAccess()
    const user = scopes.find(s => s.name === 'user')!
    expect(user.facts).toBe(1)
    expect(user.readers).toContain(merlin.assistant_id)
    expect(user.readers).toContain(claude.assistant_id)
  })
})
