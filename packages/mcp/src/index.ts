/**
 * @memoria/mcp — serveur MCP par agent, client du daemon (spec §5).
 * memoria_recall / memoria_store_fact / memoria_capture_turn / memoria_set_context /
 * memoria_get_context. Ne touche JAMAIS les fichiers SQLite en direct.
 */
import { MEMORIA_VERSION } from '@memoria/core'

/** Alias gardé pour les importeurs existants : la version vit dans @memoria/core (version.ts). */
export const MCP_VERSION = MEMORIA_VERSION

export { connect } from './connect.js'
export type { ConnectOptions, ConnectResult, PairingCompleter } from './connect.js'
export { disconnect } from './disconnect.js'
export type { DisconnectOptions, DisconnectResult } from './disconnect.js'
export {
  autoRegister,
  autoUnregister,
  serveInvocation,
  registerClaudeCode,
  registerCodex,
  registerOpenClaw,
} from './register.js'
export type { HostKind, RegisterResult } from './register.js'
export { ActiveContextTracker, normalizeContextId } from './context.js'
export type { DetectedRepo, SetContextInput } from './context.js'
export {
  credentialsPath,
  defaultCredentialsDir,
  deleteCredentials,
  listCredentials,
  loadCredentials,
  saveCredentials,
} from './credentials.js'
export type { InstanceCredentials } from './credentials.js'
export {
  buildServer,
  serve,
  HttpDaemonGateway,
  DaemonHttpError,
  DaemonTimeoutError,
  DAEMON_TIMEOUT_MS,
  CAPTURE_TIMEOUT_MS,
  MCP_SERVER_VERSION,
  SERVER_INSTRUCTIONS,
  compactStoredFact,
  compactRecall,
  compactInterlocutor,
  compactIdeas,
  ideasAuthorFilter,
  GET_CONTEXT_STYLES_LIMIT,
} from './serve.js'
export type {
  BuildServerOptions,
  BuiltServer,
  CaptureMessage,
  DaemonGateway,
  IdeasArgs,
  ServeOptions,
  StoreScope,
  ToolHandlers,
} from './serve.js'
