/**
 * Processus de calcul de la projection 2D (voir projection.ts, runProjection).
 * Lit les vecteurs à plat dans le fichier donné en argument, renvoie les
 * coordonnées par le canal IPC. Aucun accès aux bases : uniquement du calcul.
 *
 * Un PROCESSUS à part plutôt qu'un worker thread : sa priorité est abaissée
 * (le daemon garde la main quand le Mac est saturé) et sa mémoire est bornée
 * (un manque de mémoire tue ce calcul, jamais le daemon). Mesuré le 20/12/2026
 * sur 27 000 souvenirs : 69 s de calcul et près de 2 Go au plus haut.
 */
import { readFileSync } from 'node:fs'
import { projectVectors } from './projection.js'

const [file, nArg, dimArg] = process.argv.slice(2)
try {
  const n = Number(nArg)
  const dim = Number(dimArg)
  const raw = readFileSync(file!)
  // Un Float32Array exige un décalage multiple de 4 : on copie sinon.
  const flat =
    raw.byteOffset % 4 === 0 ? new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4) : new Float32Array(new Uint8Array(raw).buffer)
  const coords = projectVectors(flat, n, dim)
  process.send!({ coords }, () => process.exit(0))
} catch (err) {
  process.send!({ error: (err as Error).message }, () => process.exit(1))
}
