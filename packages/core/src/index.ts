/**
 * @memoria/core — moteur Memoria, aucune dépendance d'hôte.
 */
export { MEMORIA_VERSION } from './version.js'
export { Memoria } from './engine/memoria.js'
export type {
  CognitionPassOptions,
  CognitionPassResult,
  CognitionProgress,
  DeclareFactResult,
  LlmEngineHealth,
  LlmHealthReport,
  MemoriaInitOptions,
  PairAssistantInput,
  PairAssistantResult,
} from './engine/memoria.js'
export { OWNER_CONTEXT_MAX, OWNER_NAME_MAX } from './engine/identity-cues.js'
export type { OwnerProfile } from './engine/identity-cues.js'
export { scoreFact, passesClientIsolation } from './engine/scoring.js'
export {
  applyRecallCutoff,
  buildRecallBlocks,
  clampRecallQuery,
  compactRecall,
  formatRecallBlocks,
  rankEntities,
  MAX_RECALL_QUERY_CHARS,
  RECALL_CUTOFF_FLOOR,
} from './engine/recall-format.js'
export type { EntityCandidate, FormatRecallBlocksOptions } from './engine/recall-format.js'
export { formatRecallOpenClaw, OPENCLAW_RECALL_DEFAULTS } from './engine/recall-format-openclaw.js'
export type { FormatRecallOpenClawOptions, OpenClawRecallItem } from './engine/recall-format-openclaw.js'
export type { MemoryMap, MemoryMapAgent, MemoryMapLinks, MemoryMapPoint } from './cognition/memory-map.js'
export {
  resolveStorageRoot,
  storagePaths,
  ensureStorageTree,
  loadConfigFile,
  saveConfigFile,
  defaultStorageRoot,
  moveStorage,
  checkMove,
  MoveStuckError,
  resolveAbs,
  isEnabled,
  setEnabled,
  DEFAULT_CONFIG_PATH,
} from './config.js'
export type { MemoriaConfig, MoveOps, ResolvedConfig, ResolveOptions } from './config.js'
export { AUTOSTART_LABEL, autostartStatus, buildPlist, reloadService, enableAutostart, disableAutostart, servicePath, autostartStorageRoot, kickstartService, storageRootFromPlist, plistWithStorageRoot, unloadAutostart, retargetAutostart } from './control/autostart.js'
export type { AutostartSpec, AutostartStatus, LaunchctlOps } from './control/autostart.js'
export { RegistryStore } from './storage/registry.js'
export { factOrigin, originLabel, needsCaution } from './engine/origin.js'
export type { FactOrigin } from './engine/origin.js'
export { ContentStore, toFtsQuery, queryTokens, normalizeText, isContentWord, rowToFact } from './storage/content.js'
export type { ContentStoreOptions, FactRow, InsertFactInput, FtsHit, FtsSearchOptions } from './storage/content.js'
export { runMigrations, schemaVersion } from './storage/migrations.js'
export type { Migration } from './storage/migrations.js'
export { isOnNetworkVolume } from './storage/network-guard.js'
export { destinationRisk, destinationRiskMessage } from './storage/destination.js'
export type { DestinationProbe, DestinationRisk } from './storage/destination.js'
export { openDatabase } from './storage/sqlite.js'
export * from './types.js'
export * from './secrets/types.js'
export * from './secrets/index.js'
export * from './llm/provider.js'
export * from './llm/index.js'
export * from './llm/openai.js'
export * from './engine/selective.js'
export * from './engine/wal.js'
export * from './engine/capture.js'
export * from './migration/index.js'
export * from './agents/index.js'
export * from './vector/index.js'
export * from './cognition/index.js'
export * from './triage/index.js'
export { localMachineId, nextRev, currentRev } from './sync/clock.js'
export { winner, contentHash, applyDelta } from './sync/merge.js'
export type { MergeFields, SyncFact, Tombstone, SyncStore, ApplyReport } from './sync/merge.js'
export { signRequest, verifyRequest, newNonce, SYNC_TS_SKEW_MS, SYNC_NONCE_TTL_MS } from './sync/peer-auth.js'
export type { SigParts, VerifyResult } from './sync/peer-auth.js'
export { sealValue, openEnvelope, sealGvk, openGvk } from './sync/secrets-sync.js'
export type { Envelope } from './sync/secrets-sync.js'
export { groupVaultKey, clusterPairingKey, setGroupVaultKey, setClusterPairingKey, freshGroupKeys, keyFingerprint } from './secrets/index.js'
export { SyncEngine, SyncAuthError, SyncForbiddenError } from './sync/engine.js'
export type {
  SyncConfig,
  SyncDeps,
  SyncDelta,
  FetchLike,
  SyncHttpRequest,
  SyncHttpResponse,
  SyncRunReport,
  SyncRunStatus,
  SyncPeerView,
  RefusedCounts,
  IncomingReport,
} from './sync/engine.js'
export { SYNC_ALLOWED_TYPES, SYNC_DEFAULT_TYPES, SYNC_FORBIDDEN_TYPES, SyncScopeError, normalizeSyncTypes, effectiveSyncTypes } from './sync/scopes.js'
export {
  DEFAULT_LISTEN_LAN,
  DEFAULT_SYNC_PORT,
  LAN_AUTO_HOST,
  hubAddressesFor,
  isPrivateIPv4,
  lanIPv4,
  localHostName,
  resolveListenHost,
  splitHostPort,
} from './sync/lan.js'
export { importLegacyCognition } from './migration/import-cognition.js'
export {
  estimateTokens,
  newId,
  newPairingCode,
  newToken,
  nowISO,
  sha256Hex,
  vectorToBuffer,
  bufferToVector,
} from './util.js'
