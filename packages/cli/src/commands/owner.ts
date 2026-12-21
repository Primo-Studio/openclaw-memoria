/**
 * `memoria owner` : qui est le propriétaire de cette mémoire.
 *  - `memoria owner`                                  : affiche ce qui est déclaré ;
 *  - `memoria owner set --name … --context …`         : le déclare (une option
 *    absente ne change rien, une chaîne vide efface).
 *
 * Le nom et le contexte servent d'indices à l'écran Partage (« Souvenirs sur
 * toi ») et aux passes de tri. Rien n'est écrit dans le code : sans
 * déclaration, Memoria ne repère que les mots génériques (« préfère »,
 * « email »…) et le dit.
 */
import type { Writable } from 'node:stream'
import { Command, Option } from 'clipanion/lib/advanced/index.js'
import type { OwnerProfile } from '@memoria/core'
import { fail, findAliveDaemon, withLocalMemoria } from '../index.js'

function printProfile(out: Writable, p: OwnerProfile): void {
  out.write(`Nom      : ${p.display_name ?? '(non déclaré)'}\n`)
  out.write(`Contexte : ${p.context ?? '(non déclaré)'}\n`)
  if (!p.declared) {
    out.write('⚠ Aucun nom à chercher : l’écran Partage ne repère que les mots génériques.\n')
    out.write('  Déclarez-vous : memoria owner set --name "Prénom Nom" --context "Entreprise, métier…"\n')
  }
}

export class OwnerShowCommand extends Command {
  static override paths = [['owner']]
  static override usage = Command.Usage({
    description: 'Affiche le nom et le contexte déclarés du propriétaire (indices de l’écran Partage et du tri).',
  })
  storageRoot = Option.String('--storage-root', { description: 'Racine du stockage' })
  config = Option.String('--config', { description: 'Fichier de découverte' })

  override async execute(): Promise<number> {
    const opts = { storageRoot: this.storageRoot, configPath: this.config }
    try {
      const daemon = await findAliveDaemon(opts)
      const profile = daemon ? await daemon.client.ownerProfile() : withLocalMemoria(opts, m => m.ownerProfile())
      printProfile(this.context.stdout, profile)
      return 0
    } catch (err) {
      return fail(this.context.stderr, `owner : ${(err as Error).message}`)
    }
  }
}

export class OwnerSetCommand extends Command {
  static override paths = [['owner', 'set']]
  static override usage = Command.Usage({
    description: 'Déclare le nom et le contexte du propriétaire. Une option absente ne change rien, une chaîne vide efface.',
    examples: [
      ['Déclarer son nom et son entreprise', '$0 owner set --name "Hélène Exemple" --context "Je dirige l’Atelier Brume, une agence de design."'],
      ['Effacer le contexte', '$0 owner set --context ""'],
    ],
  })
  ownerName = Option.String('--name', { description: 'Votre nom, tel que vos agents l’écrivent' })
  contextText = Option.String('--context', { description: 'Quelques phrases : entreprise, métier, noms propres utiles' })
  storageRoot = Option.String('--storage-root', { description: 'Racine du stockage' })
  config = Option.String('--config', { description: 'Fichier de découverte' })

  override async execute(): Promise<number> {
    if (this.ownerName === undefined && this.contextText === undefined) {
      return fail(this.context.stderr, 'owner set : --name ou --context requis')
    }
    const patch: { display_name?: string; context?: string } = {}
    if (this.ownerName !== undefined) patch.display_name = this.ownerName
    if (this.contextText !== undefined) patch.context = this.contextText
    const opts = { storageRoot: this.storageRoot, configPath: this.config }
    try {
      const daemon = await findAliveDaemon(opts)
      const profile = daemon ? await daemon.client.setOwnerProfile(patch) : withLocalMemoria(opts, m => m.setOwnerProfile(patch))
      this.context.stdout.write('✓ Profil enregistré.\n')
      printProfile(this.context.stdout, profile)
      return 0
    } catch (err) {
      return fail(this.context.stderr, `owner set : ${(err as Error).message}`)
    }
  }
}
