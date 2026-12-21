#!/usr/bin/env node
/**
 * Pose le marqueur de build (.memoria-built-sha) à la fin de `npm run build`.
 *
 * Le marqueur dit quelle révision est réellement construite : le daemon le lit
 * au démarrage pour annoncer la révision du code qu'il a chargé
 * (`/v1/admin/version`, `built_sha` de `/v1/health`), et la mise à jour le
 * compare à HEAD pour savoir s'il faut reconstruire. L'installateur et la mise
 * à jour par le bouton le posaient eux-mêmes, mais pas un build lancé à la
 * main, par exemple la commande de secours `git pull --ff-only && npm ci &&
 * npm run build` : le service annonçait alors la révision du build précédent
 * alors qu'il faisait tourner le nouveau code.
 *
 * Appelé APRÈS les étapes du build (`&&`) : un build raté ne marque rien.
 * Format COURT, celui que compare `memoria update` (packages/daemon/src/update.ts).
 * Hors dépôt git (paquet figé) : rien à marquer, et le build ne doit pas
 * échouer pour autant.
 *
 *   node scripts/mark-build.mjs [dossier du dépôt]   (défaut : celui de ce script)
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url))
let sha = ''
try {
  sha = execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
} catch {
  // Pas un dépôt git, ou git absent : on laisse le marqueur tel quel.
}
if (sha) writeFileSync(join(root, '.memoria-built-sha'), `${sha}\n`, 'utf8')
