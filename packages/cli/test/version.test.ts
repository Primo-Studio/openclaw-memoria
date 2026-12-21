/**
 * Ce que l'utilisateur voit : `memoria --version`, la version renvoyée par le
 * daemon et celle de la mise à jour viennent toutes du même endroit
 * (@memoria/core, version.ts). Avant, chacune avait sa constante recopiée et
 * toutes affichaient 0.1.0, sans rapport avec la version publiée.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { MEMORIA_VERSION } from '@memoria/core'
import { DAEMON_VERSION, currentVersion } from '@memoria/daemon'
import { CLI_VERSION, buildCli } from '../src/index.js'

describe('version affichée', () => {
  it('memoria --version imprime la version de Memoria', async () => {
    const chunks: Buffer[] = []
    const stdout = new PassThrough()
    stdout.on('data', (c: Buffer) => chunks.push(c))
    const code = await buildCli().run(['--version'], { stdin: new PassThrough(), stdout, stderr: new PassThrough() })
    expect(code).toBe(0)
    expect(Buffer.concat(chunks).toString('utf8').trim()).toBe(MEMORIA_VERSION)
  })

  it('CLI, daemon et mise à jour annoncent le même numéro', async () => {
    expect(CLI_VERSION).toBe(MEMORIA_VERSION)
    expect(DAEMON_VERSION).toBe(MEMORIA_VERSION)
    expect((await currentVersion()).version).toBe(MEMORIA_VERSION)
  })
})
