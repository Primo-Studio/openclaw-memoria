/**
 * Liste de SECOURS pour l'extraction : plusieurs moteurs dans l'ordre. Quand
 * l'un est à sec (réserve d'abonnement atteinte, crédit épuisé, clé refusée,
 * fournisseur injoignable), l'appel passe au suivant, et le moteur à sec est
 * mis de côté un moment (30 min par défaut) avant d'être retenté en premier.
 *
 * Seulement pour l'EXTRACTION : deux modèles d'extraction donnent des faits
 * comparables. Jamais pour les vecteurs (recherche par le sens) : deux modèles
 * d'embeddings donnent des vecteurs NON comparables, basculer mélangerait la
 * base (voir resolveLlmProfile).
 *
 * Ce qui n'est pas une panne du moteur (garde sensible, réponse tronquée ou
 * illisible, erreur propre à ce texte) repart tel quel : un autre moteur n'y
 * changerait rien. Tous les moteurs à sec : l'erreur du PREMIER remonte, c'est
 * elle que l'utilisateur doit connaître (alerte du veilleur, arrêt de l'import).
 *
 * Journal, compteur et audit cloud s'appliquent à CHAQUE moteur de la liste
 * (`mapMembers`, voir Memoria.ensureProfile) : un appel servi par le secours
 * est compté chez le secours.
 */
import { classifyEngineFailure, ENGINE_TEXTS } from './engine-health.js'
import { completeDetailed, type CompleteOptions, type CompletionResult, type LlmProvider } from './provider.js'

export const DEFAULT_FALLBACK_BENCH_MS = 30 * 60_000

export interface FallbackOptions {
  /** Durée de mise de côté d'un moteur à sec (défaut 30 min). */
  benchMs?: number
  now?: () => number
  log?: (message: string) => void
}

interface Bench {
  until: number
  error: unknown
}

export class FallbackLlmProvider implements LlmProvider {
  readonly members: readonly LlmProvider[]
  private readonly benchMs: number
  private readonly now: () => number
  private readonly log: (message: string) => void
  private readonly benched = new Map<number, Bench>()

  constructor(members: readonly LlmProvider[], opts: FallbackOptions = {}) {
    if (members.length === 0) throw new Error('liste de secours vide')
    this.members = members
    this.benchMs = opts.benchMs ?? DEFAULT_FALLBACK_BENCH_MS
    this.now = opts.now ?? Date.now
    this.log = opts.log ?? (message => console.warn(`[memoria:llm] ${message}`))
  }

  /** Nom et modèle du moteur PRINCIPAL (Réglages, santé) ; chaque appel est compté chez le moteur qui l'a servi. */
  get name(): string {
    return this.members[0]!.name
  }

  get model(): string {
    return this.members[0]!.model
  }

  /** Même liste, chaque moteur passé par `wrap` (compteur, audit…). L'état « mis de côté » repart de zéro. */
  mapMembers(wrap: (member: LlmProvider) => LlmProvider): FallbackLlmProvider {
    return new FallbackLlmProvider(this.members.map(wrap), { benchMs: this.benchMs, now: this.now, log: this.log })
  }

  async isAvailable(): Promise<boolean> {
    for (const member of this.members) if (await member.isAvailable()) return true
    return false
  }

  async complete(opts: CompleteOptions): Promise<string> {
    return (await this.completeDetailed(opts)).text
  }

  async completeDetailed(opts: CompleteOptions): Promise<CompletionResult> {
    // Tous les moteurs mis de côté : aucun appel, l'erreur gardée remonte (pas
    // d'appel témoin payé à chaque fenêtre pendant la mise à l'écart).
    let firstError: unknown
    for (const [index, member] of this.members.entries()) {
      const bench = this.benched.get(index)
      if (bench && bench.until > this.now()) {
        firstError ??= bench.error
        continue
      }
      try {
        const out = await completeDetailed(member, opts)
        if (bench) {
          this.benched.delete(index)
          this.log(`extraction : ${member.name}/${member.model} répond de nouveau`)
        }
        return out
      } catch (err) {
        const failure = classifyEngineFailure(err)
        // Pas une panne du moteur (ou cause inconnue) : la bascule n'y changerait rien.
        if (failure === null || failure.cause === 'other') throw err
        firstError ??= err
        this.benched.set(index, { until: this.now() + this.benchMs, error: err })
        const next = this.members[index + 1]
        this.log(
          `extraction : ${member.name}/${member.model} à sec (${ENGINE_TEXTS.cause[failure.cause]}), ` +
            (next ? `bascule sur ${next.name}/${next.model}` : 'plus de moteur de secours') +
            `, nouvel essai dans ${Math.round(this.benchMs / 60_000)} min`,
        )
      }
    }
    throw firstError ?? new Error('aucun moteur d’extraction disponible')
  }
}

/** Vrai pour une liste de secours (y compris d'une autre copie du module). */
export function isFallbackProvider(provider: LlmProvider): provider is FallbackLlmProvider {
  return provider instanceof FallbackLlmProvider || typeof (provider as Partial<FallbackLlmProvider>).mapMembers === 'function'
}
