/**
 * Le serveur MCP annonce à l'agent, à la poignée de main, la version de
 * Memoria (@memoria/core, version.ts), et non une constante à lui.
 */
import { describe, expect, it } from 'vitest'
import { MEMORIA_VERSION } from '@memoria/core'
import { MCP_SERVER_VERSION, MCP_VERSION } from '../src/index.js'

describe('version du serveur MCP', () => {
  it('suit la version de Memoria', () => {
    expect(MCP_SERVER_VERSION).toBe(MEMORIA_VERSION)
    expect(MCP_VERSION).toBe(MEMORIA_VERSION)
  })
})
