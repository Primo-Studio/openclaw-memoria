/**
 * Raison d'un moteur indisponible, dans la langue de l'utilisateur. Le service
 * donne un code (`reason_code`) ; sans code connu (service plus ancien), on
 * montre son texte tel quel, en français.
 */
const KNOWN = new Set([
  'ollama_down',
  'model_present_unavailable',
  'model_missing',
  'lmstudio_down',
  'lmstudio_no_model',
  'lmstudio_model_not_loaded',
  'api_key_missing',
  'cli_unavailable',
  'unknown_provider',
  'embeddings_key_missing',
  'embeddings_off_openai_ready',
  'embeddings_off_ollama_detected',
  'embeddings_off_none',
])

export function engineReason(
  state: { reason?: string; reason_code?: string; reason_params?: Record<string, string> },
  t: (key: string, vars?: Record<string, string>) => string,
): string | undefined {
  if (state.reason_code && KNOWN.has(state.reason_code)) return t(`engine.reason.${state.reason_code}`, state.reason_params ?? {})
  return state.reason
}
