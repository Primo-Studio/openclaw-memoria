/**
 * Onboarding — premier lancement (spec §13), ton « tout est local ».
 * Étapes : bienvenue → stockage → MOTEUR D'INTELLIGENCE (obligatoire) →
 * connecter un 1er agent. L'étape moteur est LE rempart anti-mort-silencieuse :
 * on ne termine pas sans moteur d'extraction prêt, SAUF choix explicite du
 * mode dégradé (encart rouge qui dit ce que ça implique).
 *
 * Rendu HORS coquille (pas de barre latérale tant qu'aucun agent n'est
 * relié) : carte centrée + Wizard shadcn (stepper, une action principale par
 * étape). Le titre de l'étape est le <h1> de la page.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ChevronDown, CircleCheck, CircleX, ExternalLink, Download, Loader2, RefreshCw, TriangleAlert, Wand2 } from 'lucide-react'
import { toast } from 'sonner'
import { BrandMark } from '../app/BrandMark'
import { Wizard, type WizardStep } from '../components/Wizard'
import { EmbeddingsChooser } from '../components/EmbeddingsChooser'
import { Chip, CommandBlock, StatusBadge, type StatusTone } from '../components/SetupBits'
import { ErrorBanner, Spinner, humanError } from '../components/ui'
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert'
import { Button } from '../components/ui/button'
import { Card, CardContent } from '../components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { Progress } from '../components/ui/progress'
import { MachineAgents } from './Agents'
import { engineReason } from '../lib/engine-reason'
import { useT } from '../i18n'
import { hasLiveAgent } from '../lib/agents'
import { cn } from '../lib/utils'
import {
  getAgents,
  ApiError,
  copyOpenClawKey,
  getDoctor,
  getLlmHealth,
  getOllamaPullStatus,
  pairAgent,
  setExtractionProvider,
  startOllamaPull,
  type AgentType,
  type DoctorReport,
  type LlmHealth,
  type LlmProviderName,
  type OllamaPullStatus,
  type PairResult,
} from '../api'

const AGENT_TYPES: Array<{ id: AgentType; label: string }> = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'openclaw', label: 'OpenClaw' },
  { id: 'generic', label: '' }, // libellé traduit (onboarding.agent.typeGeneric)
]

type EngineChoice = LlmProviderName | 'openclaw'

/** Modèle conseillé par provider (lmstudio = premier modèle chargé). */
const DEFAULT_MODELS: Partial<Record<LlmProviderName, string>> = {
  ollama: 'qwen2.5:3b',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-haiku-4-5-20251001',
  openrouter: 'openai/gpt-4o-mini',
}

type EngineState = 'ready' | 'config' | 'off'

function EngineBadge({ state }: { state: EngineState }) {
  const { t } = useT()
  const tone: StatusTone = state === 'ready' ? 'ok' : state === 'config' ? 'warn' : 'muted'
  const label = state === 'ready' ? t('onboarding.badge.ready') : state === 'config' ? t('onboarding.badge.config') : t('onboarding.badge.off')
  return <StatusBadge tone={tone}>{label}</StatusBadge>
}

/** Étapes ouvrables par l'adresse (`?etape=moteur`) : aperçu, contrôle de chaque état, aide à distance. */
const STEP_PARAM = ['accueil', 'stockage', 'moteur', 'agent']

function initialStep(): number {
  try {
    const asked = new URLSearchParams(window.location.search).get('etape')
    const index = asked ? STEP_PARAM.indexOf(asked) : -1
    return index >= 0 ? index : 0
  } catch {
    return 0
  }
}

const ENGINE_PARAM: EngineChoice[] = ['codex', 'ollama', 'lmstudio', 'openai', 'openrouter', 'anthropic']

function initialEngine(): EngineChoice | null {
  try {
    const asked = new URLSearchParams(window.location.search).get('moteur')
    return ENGINE_PARAM.find(e => e === asked) ?? null
  } catch {
    return null
  }
}

export function Onboarding({ onDone }: { onDone: () => void }) {
  const { t } = useT()
  const [step, setStep] = useState(initialStep)
  const [doctor, setDoctor] = useState<DoctorReport | null>(null)
  const [type, setType] = useState<AgentType>('claude-code')
  const [pair, setPair] = useState<PairResult | null>(null)
  // échec de POST /v1/admin/pair : affiché, jamais seulement console.warn
  const [pairError, setPairError] = useState<string | null>(null)
  const [agentConnected, setAgentConnected] = useState(false)

  // --- état de l'étape moteur
  const [health, setHealth] = useState<LlmHealth | null>(null)
  const [healthUnavailable, setHealthUnavailable] = useState(false)
  const [checking, setChecking] = useState(false)
  // `?moteur=codex` : carte affichée comme choisie, SANS rien enregistrer (contrôle de l'état « guide »).
  const [selected, setSelected] = useState<EngineChoice | null>(initialEngine)
  const [chosenNote, setChosenNote] = useState<string | null>(null)
  const [engineError, setEngineError] = useState<string | null>(null)
  const [degraded, setDegraded] = useState(false)
  const [testResult, setTestResult] = useState<LlmHealth | null>(null)
  // téléchargement Ollama en cours (polling 1 s)
  const [pulling, setPulling] = useState<string | null>(null)
  const [pullStatus, setPullStatus] = useState<OllamaPullStatus | null>(null)

  useEffect(() => {
    let cancelled = false
    getDoctor()
      .then(d => {
        if (!cancelled) setDoctor(d)
      })
      .catch(() => {
        if (!cancelled) setDoctor(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const refreshHealth = useCallback(async (): Promise<LlmHealth | null> => {
    setChecking(true)
    try {
      const h = await getLlmHealth()
      setHealth(h)
      setHealthUnavailable(false)
      return h
    } catch {
      // route absente (vieux service) : on n'affiche pas l'étape en bloquant
      setHealthUnavailable(true)
      return null
    } finally {
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    if (step === 2 && health === null && !healthUnavailable) void refreshHealth()
  }, [step, health, healthUnavailable, refreshHealth])

  /**
   * Persiste le moteur choisi via POST /v1/admin/llm_extraction, PUIS relit la
   * santé : la porte « Continuer » dépend de health.extraction.available, qui
   * reflète l'ancienne config tant qu'on ne rafraîchit pas — sans ça, « Moteur
   * enregistré » s'affichait en vert avec un bouton Continuer toujours grisé.
   */
  const persistChoice = useCallback(
    async (engine: LlmProviderName, h: LlmHealth | null): Promise<void> => {
      const model = engine === 'lmstudio' ? h?.options.lmstudio.models[0] : DEFAULT_MODELS[engine]
      try {
        await setExtractionProvider(engine, model)
        setChosenNote(t('onboarding.engine.saved', { engine, suffix: model ? ` / ${model}` : '' }))
        setEngineError(null)
        toast.success(t('onboarding.engine.saved', { engine, suffix: model ? ` / ${model}` : '' }))
      } catch (err) {
        setEngineError(err instanceof ApiError ? err.message : t('onboarding.engine.saveError'))
        return
      }
      await refreshHealth()
    },
    [t, refreshHealth],
  )

  // polling du téléchargement Ollama (barres de progression)
  useEffect(() => {
    if (!pulling) return
    const timer = setInterval(() => {
      getOllamaPullStatus()
        .then(s => {
          setPullStatus(s)
          if (!s.running) {
            setPulling(null)
            if (s.error) setEngineError(t('onboarding.pull.failed', { model: s.model ?? t('onboarding.pull.modelFallback'), error: s.error }))
            void refreshHealth().then(h => {
              // une fois Ollama complet, on persiste le choix automatiquement
              if (h?.options.ollama.available) void persistChoice('ollama', h)
            })
          }
        })
        .catch(() => setPulling(null))
    }, 1000)
    return () => clearInterval(timer)
  }, [pulling, refreshHealth, persistChoice, t])

  const choose = useCallback(
    async (engine: EngineChoice) => {
      setSelected(engine)
      setTestResult(null)
      setChosenNote(null)
      if (!health) return
      const o = health.options
      if (engine === 'openclaw') {
        // copie la clé OpenClaw vers ~/.<provider>/api_key puis bascule dessus
        const provider = o.openclaw.provider
        if (!provider) return
        try {
          await copyOpenClawKey(provider)
          const h = await refreshHealth()
          await persistChoice(provider, h)
        } catch (err) {
          setEngineError(err instanceof ApiError ? err.message : t('onboarding.engine.copyError'))
        }
        return
      }
      const ready =
        engine === 'ollama' ? o.ollama.available
        : engine === 'lmstudio' ? o.lmstudio.available && o.lmstudio.models.length > 0
        : o[engine].available
      if (ready) await persistChoice(engine, health)
    },
    [health, persistChoice, refreshHealth, t],
  )

  const startPull = useCallback(
    (model: string) => {
      setEngineError(null)
      setPullStatus({ running: true, model, percent: null, status: t('onboarding.pull.starting'), error: null })
      startOllamaPull(model)
        .then(() => setPulling(model))
        .catch(err => {
          setPullStatus(null)
          setEngineError(err instanceof ApiError ? err.message : t('onboarding.pull.error'))
        })
    },
    [t],
  )

  const reverify = useCallback(async () => {
    setTestResult(null)
    const h = await refreshHealth()
    if (h && selected && selected !== 'openclaw') {
      const o = h.options
      const ready =
        selected === 'ollama' ? o.ollama.available
        : selected === 'lmstudio' ? o.lmstudio.available && o.lmstudio.models.length > 0
        : o[selected].available
      if (ready && !h.extraction.available) await persistChoice(selected, h)
      else if (ready) setChosenNote(t('onboarding.engine.ready', { provider: h.extraction.provider ?? '', model: h.extraction.model ?? '' }))
    }
  }, [refreshHealth, selected, persistChoice, t])

  const runTest = useCallback(async () => {
    const h = await refreshHealth()
    setTestResult(h)
  }, [refreshHealth])

  const startPairing = async () => {
    setPairError(null)
    try {
      setPair(await pairAgent(type))
    } catch (err) {
      setPair(null)
      console.warn('pairing onboarding échoué', err instanceof ApiError ? err.message : err)
      setPairError(humanError(err))
    }
  }

  const engineOk = health?.extraction.available === true
  const engineGateOpen = engineOk || degraded || healthUnavailable

  // P0 : vérifie si au moins un agent est RÉELLEMENT connecté (vu au moins une
  // fois). Générer un code de pairing crée déjà une instance côté service :
  // compter les instances dirait « connecté » avant que l'agent n'ait parlé.
  const refreshAgentConnected = useCallback(() => {
    getAgents().then(a => setAgentConnected(hasLiveAgent(a))).catch(() => {})
  }, [])

  // Sur l'étape « connecter un agent » (index 3), sonde la connexion en continu
  // → débloque « Terminer » et évite la boucle « onboarding relancé sans raison ».
  useEffect(() => {
    if (step !== 3) return
    refreshAgentConnected()
    const id = window.setInterval(refreshAgentConnected, 3000)
    return () => window.clearInterval(id)
  }, [step, refreshAgentConnected])

  const steps: WizardStep[] = [
    {
      id: 'welcome',
      title: t('onboarding.welcome.title'),
      short: t('onboarding.step.welcome'),
      render: () => (
        <>
          <p className="text-base font-medium">{t('onboarding.welcome.lead')}</p>
          <p className="text-muted-foreground">
            {t('onboarding.welcome.body')} <strong className="font-semibold text-foreground">{t('onboarding.welcome.bodyStrong')}</strong>
          </p>
          <p className="text-xs text-muted-foreground">{t('onboarding.welcome.duration')}</p>
        </>
      ),
    },
    {
      id: 'storage',
      title: t('onboarding.storage.title'),
      short: t('onboarding.step.storage'),
      render: () => (
        <>
          <p>{t('onboarding.storage.lead')}</p>
          <CommandBlock text={doctor?.storage_root ?? '~/.memoria/data'} />
          <p className="text-xs text-muted-foreground">{t('onboarding.storage.note')}</p>
        </>
      ),
    },
    {
      id: 'engine',
      title: t('onboarding.engine.title'),
      short: t('onboarding.step.engine'),
      render: () => (
        <EngineStep
          health={health}
          healthUnavailable={healthUnavailable}
          checking={checking}
          selected={selected}
          chosenNote={chosenNote}
          engineError={engineError}
          testResult={testResult}
          pullStatus={pullStatus}
          pulling={pulling}
          degraded={degraded}
          onChoose={engine => void choose(engine)}
          onPull={startPull}
          onReverify={() => void reverify()}
          onTest={() => void runTest()}
          onDegraded={() => {
            setDegraded(true)
            setStep(3)
          }}
        />
      ),
    },
    {
      id: 'agent',
      title: t('onboarding.agent.title'),
      short: t('onboarding.step.agent'),
      render: () => (
        <>
          {degraded && (
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertTitle>{t('onboarding.agent.degraded')}</AlertTitle>
            </Alert>
          )}
          <Alert className={cn(agentConnected && 'ring-1 ring-success/30')} role="status">
            {agentConnected ? <CircleCheck className="text-success" /> : <Loader2 className="animate-spin text-muted-foreground" />}
            <AlertTitle>{agentConnected ? t('onboarding.agent.connected') : t('onboarding.agent.waiting')}</AlertTitle>
          </Alert>
          {/* Chemin facile : détection sur cette machine + connexion en 1 clic. */}
          <MachineAgents onChanged={refreshAgentConnected} embedded />
          {/* Repli : connexion manuelle par commande (autre machine / cas avancé). */}
          <ManualPairing
            type={type}
            onType={setType}
            pair={pair}
            pairError={pairError}
            onGenerate={() => void startPairing()}
          />
        </>
      ),
    },
  ]

  return (
    <div className="flex min-h-screen items-start justify-center bg-background p-3 sm:items-center sm:p-6">
      <Card className="w-full max-w-2xl">
        <CardContent className="flex flex-col gap-5">
          <div className="flex items-center gap-2">
            <BrandMark className="size-7 text-primary" />
            <span className="text-lg font-semibold">Memoria</span>
          </div>
          <Wizard
            steps={steps}
            current={step}
            onBack={() => setStep(s => Math.max(0, s - 1))}
            onNext={() => setStep(s => Math.min(steps.length - 1, s + 1))}
            onFinish={onDone}
            nextLabel={step === steps.length - 1 ? t('onboarding.wizard.finish') : t('onboarding.wizard.continue')}
            nextDisabled={(step === 2 && !engineGateOpen) || (step === 3 && !agentConnected)}
            nextHint={step === 2 ? t('onboarding.engine.nextHint') : step === 3 ? t('onboarding.agent.nextHint') : undefined}
          />
        </CardContent>
      </Card>
    </div>
  )
}

// ------------------------------------------------------- connexion manuelle

function ManualPairing({
  type,
  onType,
  pair,
  pairError,
  onGenerate,
}: {
  type: AgentType
  onType: (t: AgentType) => void
  pair: PairResult | null
  pairError: string | null
  onGenerate: () => void
}) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-lg border">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          aria-expanded={open}
        >
          {t('onboarding.agent.manualToggle')}
          <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} aria-hidden="true" />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col gap-3 border-t px-3 py-3">
          {pairError && <ErrorBanner message={pairError} onRetry={onGenerate} className="my-0" />}
          {!pair ? (
            <>
              <p>{t('onboarding.agent.question')}</p>
              <div role="radiogroup" aria-label={t('onboarding.agent.typeLabel')} className="flex flex-wrap gap-1.5">
                {AGENT_TYPES.map(at => (
                  <Chip key={at.id} active={type === at.id} onClick={() => onType(at.id)}>
                    {at.id === 'generic' ? t('onboarding.agent.typeGeneric') : at.label}
                  </Chip>
                ))}
              </div>
              <Button variant="outline" size="sm" className="self-start" onClick={onGenerate}>
                <Wand2 aria-hidden="true" />
                {t('onboarding.agent.generate')}
              </Button>
            </>
          ) : (
            <>
              <p>{t('onboarding.agent.pasteCommand')}</p>
              {/* CopyButton : « Copié » seulement si la copie a réussi, « Échec » sinon, reset 2 s. */}
              <CommandBlock text={pair.command} copyLabel={t('onboarding.agent.copy')} />
              <p className="text-xs text-muted-foreground">
                {t('onboarding.agent.codeLabel')}
                <strong className="font-mono text-foreground">{pair.pairing_code}</strong>
                {t('onboarding.agent.codeValidity')}
              </p>
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

// ------------------------------------------------------- étape moteur (A4)

function EngineStep({
  health,
  healthUnavailable,
  checking,
  selected,
  chosenNote,
  engineError,
  testResult,
  pullStatus,
  pulling,
  degraded,
  onChoose,
  onPull,
  onReverify,
  onTest,
  onDegraded,
}: {
  health: LlmHealth | null
  healthUnavailable: boolean
  checking: boolean
  selected: EngineChoice | null
  chosenNote: string | null
  engineError: string | null
  testResult: LlmHealth | null
  pullStatus: OllamaPullStatus | null
  pulling: string | null
  degraded: boolean
  onChoose: (engine: EngineChoice) => void
  onPull: (model: string) => void
  onReverify: () => void
  onTest: () => void
  onDegraded: () => void
}) {
  const { t } = useT()
  if (healthUnavailable) {
    return <p className="text-muted-foreground">{t('onboarding.engine.unavailable')}</p>
  }
  if (!health) {
    return <Spinner label={t('onboarding.engine.detecting')} />
  }

  const o = health.options
  const cards: Array<{ id: EngineChoice; label: string; hint: string; state: EngineState }> = [
    // En premier : sans clé ni crédit, l'abonnement ChatGPT que beaucoup ont déjà.
    {
      id: 'codex',
      label: t('onboarding.engine.codexLabel'),
      hint: t('onboarding.engine.codexHint'),
      state: o.codex.available ? 'ready' : o.codex.installed ? 'config' : 'off',
    },
    {
      id: 'ollama',
      label: 'Ollama',
      hint: t('onboarding.engine.ollamaHint'),
      state: o.ollama.available ? 'ready' : o.ollama.serverUp || o.ollama.binaryInPath ? 'config' : 'off',
    },
    {
      id: 'lmstudio',
      label: 'LM Studio',
      hint: t('onboarding.engine.lmstudioHint'),
      state: o.lmstudio.available && o.lmstudio.models.length > 0 ? 'ready' : o.lmstudio.available ? 'config' : 'off',
    },
    { id: 'openai', label: 'OpenAI', hint: t('onboarding.engine.apiKeyHint'), state: o.openai.available ? 'ready' : 'config' },
    { id: 'openrouter', label: 'OpenRouter', hint: t('onboarding.engine.apiKeyHint'), state: o.openrouter.available ? 'ready' : 'config' },
    { id: 'anthropic', label: 'Anthropic', hint: t('onboarding.engine.apiKeyHint'), state: o.anthropic.available ? 'ready' : 'config' },
  ]
  if (o.openclaw.available && o.openclaw.reusable && o.openclaw.provider) {
    cards.push({
      id: 'openclaw',
      label: t('onboarding.engine.openclawLabel'),
      hint: t('onboarding.engine.openclawHint', { provider: o.openclaw.provider }),
      state: 'ready',
    })
  }

  return (
    <>
      {/* data-pret : la détection des moteurs a répondu (contrôle d'écran, --attendre-pret). */}
      <p className="text-muted-foreground" data-pret>
        {t('onboarding.engine.lead')} <strong className="font-semibold text-foreground">{t('onboarding.engine.leadStrong')}</strong>.
      </p>

      {/* UN groupe, des lignes dedans (skill designer-interface, règle 6) : avant, 7 cartes
          séparées. La ligne choisie a un rond plein en plus de son fond : jamais la couleur seule. */}
      <div role="radiogroup" aria-label={t('onboarding.engine.choicesLabel')} data-cle className="flex flex-col divide-y overflow-hidden rounded-lg border">
        {cards.map(c => {
          const active = selected === c.id
          return (
            <button
              key={c.id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onChoose(c.id)}
              className={cn(
                'flex items-start gap-3 px-3 py-2.5 text-left transition-colors outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60',
                active && 'bg-primary/5 hover:bg-primary/10',
              )}
            >
              <span
                aria-hidden="true"
                className={cn('mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border', active ? 'border-primary' : 'border-muted-foreground/60')}
              >
                {active && <span className="size-2 rounded-full bg-primary" />}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-center justify-between gap-2">
                  <span className="font-medium">{c.label}</span>
                  <EngineBadge state={c.state} />
                </span>
                <span className="text-xs text-muted-foreground">{c.hint}</span>
              </span>
            </button>
          )
        })}
      </div>

      {engineError && <ErrorBanner message={engineError} className="my-0" />}
      {chosenNote && (
        <p className="flex items-center gap-1.5 text-success" role="status">
          <CircleCheck className="size-4 shrink-0" aria-hidden="true" />
          {chosenNote}
        </p>
      )}

      {selected === 'codex' && <CodexGuide o={o.codex} onReverify={onReverify} checking={checking} />}
      {selected === 'ollama' && <OllamaGuide o={o.ollama} pulling={pulling} pullStatus={pullStatus} onPull={onPull} onReverify={onReverify} checking={checking} />}
      {selected === 'lmstudio' && <LmStudioGuide o={o.lmstudio} onReverify={onReverify} checking={checking} />}
      {(selected === 'openai' || selected === 'openrouter' || selected === 'anthropic') && (
        <ApiKeyGuide provider={selected} available={o[selected].available} onReverify={onReverify} checking={checking} />
      )}

      {/* Section à part entière, titrée, sans cadre de plus : plus de carte dans une carte. */}
      <EmbeddingsChooser
        health={health}
        current={health.embeddings.available ? health.embeddings.provider : undefined}
        currentModel={health.embeddings.available ? health.embeddings.model : undefined}
        onChanged={onReverify}
        variant="plain"
      />

      <div className="flex flex-col gap-2">
        <Button type="button" variant="outline" size="sm" className="self-start" disabled={checking} onClick={onTest}>
          {checking ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
          {checking ? t('onboarding.engine.checking') : t('onboarding.engine.test')}
        </Button>
        {testResult && (
          <ul className="flex flex-col gap-1" role="status">
            <li className={cn('flex items-start gap-1.5', testResult.extraction.available ? 'text-success' : 'text-destructive')}>
              {testResult.extraction.available ? <CircleCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" /> : <CircleX className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
              <span>
                {testResult.extraction.available
                  ? t('onboarding.engine.extractionReady', { provider: testResult.extraction.provider ?? '', model: testResult.extraction.model ?? '' })
                  : t('onboarding.engine.extractionFail', { reason: engineReason(testResult.extraction, t) ?? t('onboarding.engine.reasonUnknown') })}
              </span>
            </li>
            <li className={cn('flex items-start gap-1.5', testResult.embeddings.available ? 'text-success' : 'text-warning')}>
              {testResult.embeddings.available ? <CircleCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" /> : <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
              <span>
                {testResult.embeddings.available
                  ? t('onboarding.engine.embeddingsReady', { provider: testResult.embeddings.provider ?? '', model: testResult.embeddings.model ?? '' })
                  : t('onboarding.engine.embeddingsWarn', { reason: engineReason(testResult.embeddings, t) ?? t('onboarding.engine.embeddingsUnavailable') })}
              </span>
            </li>
          </ul>
        )}
      </div>

      {!health.extraction.available && !degraded && (
        <Alert variant="destructive">
          <TriangleAlert />
          <AlertTitle>{t('onboarding.engine.degradedWarnStrong')}</AlertTitle>
          <AlertDescription>{t('onboarding.engine.degradedWarnBody')}</AlertDescription>
          <div className="col-start-2 mt-2">
            <Button type="button" variant="destructive" size="sm" onClick={onDegraded}>
              {t('onboarding.engine.continueDegraded')}
            </Button>
          </div>
        </Alert>
      )}
    </>
  )
}

/** Boîte de guidage (installation, re-vérification) sous les cartes moteur. */
function Guide({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-2 rounded-lg bg-muted/60 p-3">{children}</div>
}

function RecheckButton({ label, checking, onClick }: { label: string; checking: boolean; onClick: () => void }) {
  return (
    <Button type="button" variant="outline" size="sm" className="self-start" disabled={checking} onClick={onClick}>
      {checking ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
      {label}
    </Button>
  )
}

function ExtLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline">
      {children}
      <ExternalLink className="size-3" aria-hidden="true" />
    </a>
  )
}

function OllamaGuide({
  o,
  pulling,
  pullStatus,
  onPull,
  onReverify,
  checking,
}: {
  o: LlmHealth['options']['ollama']
  pulling: string | null
  pullStatus: OllamaPullStatus | null
  onPull: (model: string) => void
  onReverify: () => void
  checking: boolean
}) {
  const { t } = useT()
  if (!o.serverUp) {
    return (
      <Guide>
        <p>
          {t('onboarding.ollama.step1')} <ExtLink href="https://ollama.com/download">ollama.com/download</ExtLink>
        </p>
        <p>{t('onboarding.ollama.step2')}</p>
        <RecheckButton label={t('onboarding.ollama.recheck')} checking={checking} onClick={onReverify} />
      </Guide>
    )
  }
  const missing: Array<{ model: string; label: string }> = []
  if (!o.hasExtractModel) missing.push({ model: 'qwen2.5:3b', label: t('onboarding.ollama.pullExtract') })
  if (!o.hasEmbedModel) missing.push({ model: 'nomic-embed-text', label: t('onboarding.ollama.pullEmbed') })
  if (missing.length === 0) {
    return (
      <Guide>
        <p className="flex items-center gap-1.5 text-success">
          <CircleCheck className="size-4 shrink-0" aria-hidden="true" />
          {t('onboarding.ollama.ready', { count: o.models.length })}
        </p>
      </Guide>
    )
  }
  return (
    <Guide>
      <p>{t('onboarding.ollama.missingIntro', { what: missing.length === 1 ? t('onboarding.ollama.missingOne') : t('onboarding.ollama.missingTwo') })}</p>
      {missing.map(m => {
        const isPullingThis = pullStatus?.model === m.model && (pullStatus.running || pulling === m.model)
        return (
          <div key={m.model} className="flex flex-col gap-1.5">
            <Button type="button" size="sm" className="self-start" disabled={pulling !== null || pullStatus?.running === true} onClick={() => onPull(m.model)}>
              {isPullingThis ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Download aria-hidden="true" />}
              {m.label}
            </Button>
            {isPullingThis && (
              <div className="flex items-center gap-2" role="status">
                <Progress value={pullStatus?.percent ?? 2} className="h-1.5" aria-label={m.label} />
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {pullStatus?.percent !== null && pullStatus?.percent !== undefined ? `${pullStatus.percent} %` : (pullStatus?.status ?? '…')}
                </span>
              </div>
            )}
          </div>
        )
      })}
    </Guide>
  )
}

/**
 * Abonnement ChatGPT : installer la CLI Codex, s'y connecter, re-vérifier. La
 * note dit franchement ce que l'abonnement ne couvre pas (la recherche par le
 * sens) : sans elle, l'accueil se finissait avec un rappel dégradé, en silence.
 */
function CodexGuide({ o, onReverify, checking }: { o: LlmHealth['options']['codex']; onReverify: () => void; checking: boolean }) {
  const { t } = useT()
  return (
    <Guide>
      {o.available ? (
        <p className="flex items-center gap-1.5 text-success">
          <CircleCheck className="size-4 shrink-0" aria-hidden="true" />
          {t('onboarding.codex.ready')}
        </p>
      ) : (
        <>
          {!o.installed && (
            <>
              <p>{t('onboarding.codex.step1')}</p>
              <CommandBlock text="npm install -g @openai/codex" copyLabel={t('common.copy')} />
            </>
          )}
          <p>{o.installed ? t('onboarding.codex.loginOnly') : t('onboarding.codex.step2')}</p>
          <CommandBlock text="codex login" copyLabel={t('common.copy')} />
        </>
      )}
      <p className="text-xs text-muted-foreground">{t('onboarding.codex.reserveNote')}</p>
      <p className="text-xs text-muted-foreground">{t('onboarding.codex.searchNote')}</p>
      <RecheckButton label={t('onboarding.codex.recheck')} checking={checking} onClick={onReverify} />
    </Guide>
  )
}

function LmStudioGuide({ o, onReverify, checking }: { o: LlmHealth['options']['lmstudio']; onReverify: () => void; checking: boolean }) {
  const { t } = useT()
  return (
    <Guide>
      {!o.available ? (
        <>
          <p>
            {t('onboarding.lmstudio.step1')} <ExtLink href="https://lmstudio.ai">lmstudio.ai</ExtLink>
          </p>
          <p>{t('onboarding.lmstudio.step2')}</p>
          <p>
            {t('onboarding.lmstudio.step3a')}
            <strong>Developer</strong>
            {t('onboarding.lmstudio.step3b')}
          </p>
        </>
      ) : o.models.length === 0 ? (
        <p>{t('onboarding.lmstudio.noModel')}</p>
      ) : (
        <p className="flex items-center gap-1.5 text-success">
          <CircleCheck className="size-4 shrink-0" aria-hidden="true" />
          {t('onboarding.lmstudio.ready', { model: o.models[0] ?? '' })}
        </p>
      )}
      <RecheckButton label={t('onboarding.lmstudio.recheck')} checking={checking} onClick={onReverify} />
    </Guide>
  )
}

function ApiKeyGuide({
  provider,
  available,
  onReverify,
  checking,
}: {
  provider: 'openai' | 'openrouter' | 'anthropic'
  available: boolean
  onReverify: () => void
  checking: boolean
}) {
  const { t } = useT()
  // Le mot à remplacer suit la langue (TA_CLÉ / YOUR_KEY…), comme la phrase qui l'annonce.
  const command = `mkdir -p ~/.${provider} && echo '${t('onboarding.apikey.placeholder')}' > ~/.${provider}/api_key && chmod 600 ~/.${provider}/api_key`
  const providerName = provider === 'openai' ? 'OpenAI' : provider === 'openrouter' ? 'OpenRouter' : 'Anthropic'
  return (
    <Guide>
      {available ? (
        <p className="flex items-center gap-1.5 text-success">
          <CircleCheck className="size-4 shrink-0" aria-hidden="true" />
          {t('onboarding.apikey.detected', { provider })}
        </p>
      ) : (
        <>
          <p>{t('onboarding.apikey.instructions', { provider: providerName })}</p>
          <CommandBlock text={command} copyLabel={t('common.copy')} />
          <p className="text-xs text-muted-foreground">{t('onboarding.apikey.note')}</p>
        </>
      )}
      <RecheckButton label={t('onboarding.apikey.recheck')} checking={checking} onClick={onReverify} />
    </Guide>
  )
}
