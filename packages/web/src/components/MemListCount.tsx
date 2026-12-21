/**
 * Compteur d'une liste pleine largeur — UNE seule forme pour Mémoire, Revue,
 * Maintenance et Révisions.
 *
 * POURQUOI : le même renseignement — combien d'éléments dans la liste —
 * était formulé et placé autrement sur chaque écran : « 35 souvenirs trouvés »
 * avec un sous-titre redondant, « 35 souvenirs affichés », « 6 souvenirs en
 * attente » précédé d'une icône presse-papier, « 1 proposition » précédée
 * d'une autre icône. L'œil devait rechercher le compteur à un endroit
 * différent à chaque onglet.
 *
 * Deux formes seulement dans l'application : cette ligne au-dessus des listes
 * pleine largeur, et la pastille chiffrée dans l'en-tête d'une SectionCard
 * quand la liste vit dans une carte (Thèmes, Personnes, Journal).
 */
import type { ReactNode } from 'react'

export function MemListCount({ label, hint, children }: { label: string; hint?: string; children?: ReactNode }) {
  return (
    // POURQUOI `text-lg font-semibold`, `mt-8` et `mb-1` (21/12/2026) : c'est le titre de
    // la liste. En 14 px moyen, il perdait contre le texte des souvenirs (14 px)
    // et collait à la recherche du dessus autant qu'aux cartes du dessous. Le
    // texte de la 1re carte est déjà 16 px plus bas (marge intérieure) : `mb-1`.
    <div className="mt-8 mb-1 flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <h2 className="text-lg font-semibold">{label}</h2>
        {/* Sous-titre SEULEMENT quand il ajoute quelque chose (la recherche en
            cours) — jamais une paraphrase du compteur. */}
        {hint && <p className="truncate text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </div>
  )
}
