/**
 * Tableau de bord — l'état de la mémoire en un coup d'œil :
 * santé (doctor), compteurs (stats), souvenirs en attente de traitement (WAL),
 * et ALERTE moteur d'extraction (anti-mort-silencieuse : si aucun moteur n'est
 * disponible, on le dit en rouge, on ne laisse pas la file gonfler en silence).
 *
 * Écran de RÉFÉRENCE de la migration shadcn : PageHeader (titre + actions
 * dans la barre supérieure), StatCard, SectionCard, DataTable, états
 * chargement / erreur / vide — voir UI-GUIDE.md.
 */
import { useState } from 'react'
import { Bot, Brain, ChevronDown, CircleAlert, CircleCheck, Database, Inbox, Lightbulb, TriangleAlert } from 'lucide-react'
import {
  getDoctor,
  getLlmHealth,
  getOverview,
  getStats,
  getTriageStats,
  type AgentOverview,
  type DoctorDatabase,
  type DoctorReport,
  type LlmHealth,
  type Stats,
  type TriageStats,
} from '../api'
import { MemRefreshButton } from '../components/MemRefreshButton'
import { MemScreenButton, MemScreenLink } from '../components/MemScreenLink'
import { pendingToValidate } from '../lib/triage'
import { useDirectory } from '../components/memory-names'
import {
  DataTable,
  EmptyState,
  ErrorBanner,
  PageHeader,
  SectionCard,
  StatCard,
  agentTypeLabel,
  formatBytes,
  formatNumber,
  useLoad,
  type DataColumn,
} from '../components/ui'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Card, CardContent } from '../components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { Skeleton } from '../components/ui/skeleton'
import { engineReason } from '../lib/engine-reason'
import { useT } from '../i18n'
import type { ScreenId } from '../app/nav'
import { cn } from '../lib/utils'

// Types de base de données connus → clé i18n dashboard.dbKind.<kind> (repli : le kind brut).
const KNOWN_DB_KINDS = new Set(['registry', 'assistant', 'shared'])

/**
 * Avertissement du doctor → écran qui permet d'AGIR dessus. Le service rend
 * des phrases (packages/core, engine/memoria.ts) qui nomment déjà la
 * destination — « (écran Révisions) », « vérifier le provider LLM » — mais en
 * texte mort. On ne mappe que ce dont la destination est certaine : un renvoi
 * qui se trompe d'onglet est pire que pas de renvoi.
 */
const WARNING_TARGETS: Array<{ match: RegExp; screen: ScreenId }> = [
  { match: /révision/i, screen: 'revisions' },
  { match: /extraction|provider/i, screen: 'settings' },
]

function warningTarget(warning: string): ScreenId | null {
  return WARNING_TARGETS.find(w => w.match.test(warning))?.screen ?? null
}

/** Avertissement codé → écran où agir (même prudence : destination certaine seulement). */
const NOTICE_TARGETS: Partial<Record<string, ScreenId>> = {
  revisions_pending: 'revisions',
  wal_stuck: 'settings',
  no_engine: 'settings',
  no_embeddings: 'settings',
}

/** Codes que l'interface sait dire en clair, dans les 5 langues. */
const KNOWN_NOTICES = new Set(['db_network', 'db_missing', 'paused', 'wal_stuck', 'revisions_pending', 'recall_slow', 'gate_misplaced', 'no_engine', 'no_embeddings', 'loop_blocked'])

/** Suffixe de la forme au singulier d'une clé comptée (« 1 thème », pas « 1 thèmes »). */
const one = (n: number): string => (n === 1 ? '_one' : '')

/** Avertissements comptés qui ont une forme au singulier. */
const SINGULAR_NOTICES = new Set(['revisions_pending', 'wal_stuck'])

interface WarningItem {
  key: string
  text: string
  target: ScreenId | null
}

/**
 * Avertissements à montrer, dans la langue de l'utilisateur : par leur code
 * quand le service les donne (même ordre que les textes), sinon le texte du
 * service tel quel (service plus ancien, ou code inconnu).
 */
export function warningItems(doctor: DoctorReport, t: (key: string, vars?: Record<string, string>) => string): WarningItem[] {
  return doctor.warnings.map((raw, i) => {
    const notice = doctor.notices?.length === doctor.warnings.length ? doctor.notices[i] : undefined
    if (!notice || !KNOWN_NOTICES.has(notice.code)) return { key: `${i}-${raw}`, text: raw, target: warningTarget(raw) }
    const vars: Record<string, string> = {}
    for (const [k, v] of Object.entries(notice.params)) vars[k] = typeof v === 'number' ? formatNumber(v) : v
    if (notice.code === 'recall_slow' && typeof notice.params['ms'] === 'number') vars['seconds'] = formatNumber(Math.round(notice.params['ms'] / 100) / 10)
    // Singulier pour un seul élément (« 1 révision attend », pas « 1 révisions attendent »).
    const one = notice.params['count'] === 1 && SINGULAR_NOTICES.has(notice.code)
    return { key: `${i}-${notice.code}`, text: t(`dashboard.notice.${notice.code}${one ? '_one' : ''}`, vars), target: NOTICE_TARGETS[notice.code] ?? null }
  })
}

export function Dashboard({ onConnect, onConfigure }: { onConnect: () => void; onConfigure?: () => void }) {
  const { t } = useT()
  const { state, reload } = useLoad(async () => {
    const [stats, doctor, overview, llmHealth, triage] = await Promise.all([
      getStats(),
      getDoctor(),
      getOverview().catch(() => []),
      // route « contrat » : absente sur un vieux service → pas de bannière
      getLlmHealth().catch(() => null),
      // Tri des souvenirs : absent d'un service plus ancien → pas de carte, jamais une erreur d'accueil.
      getTriageStats().catch(() => null),
    ])
    return { stats, doctor, overview, llmHealth, triage }
  })

  return (
    <>
      {/* PageHeader rend la phrase d'intro AVANT le corps de l'écran, donc avant
          les bannières : l'écran sur lequel s'ouvre l'application était le seul à
          ne pas se présenter, et le premier contact avec Memoria était une liste
          de problèmes. */}
      <PageHeader
        title={t('dashboard.title')}
        description={t('dashboard.lead')}
        actions={
          <MemRefreshButton label={t('common.refresh')} onClick={reload} disabled={state.status === 'loading'} spinning={state.status === 'loading'} />
        }
      />

      {state.status === 'loading' && <DashboardSkeleton />}
      {state.status === 'error' && <ErrorBanner message={state.message} onRetry={reload} />}
      {state.status === 'ready' && (
        <DashboardBody
          stats={state.data.stats}
          doctor={state.data.doctor}
          overview={state.data.overview}
          llmHealth={state.data.llmHealth}
          triage={state.data.triage}
          onConnect={onConnect}
          onConfigure={onConfigure}
        />
      )}
    </>
  )
}

/** Squelette de la mise en page finale : pas de saut visuel au chargement. */
function DashboardSkeleton() {
  const { t } = useT()
  return (
    <div className="flex flex-col gap-4" role="status" aria-label={t('common.loading')}>
      <Skeleton className="h-16 w-full rounded-xl" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map(i => (
          <Skeleton key={i} className="h-24 rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-40 w-full rounded-xl" />
    </div>
  )
}

function DashboardBody({
  stats,
  doctor,
  overview,
  llmHealth,
  triage,
  onConnect,
  onConfigure,
}: {
  stats: Stats
  doctor: DoctorReport
  overview: AgentOverview[]
  llmHealth: LlmHealth | null
  triage: TriageStats | null
  onConnect: () => void
  onConfigure?: () => void
}) {
  const { t } = useT()
  // Même nom d'agent que les sélecteurs, Agents, Partage et le Journal
  // (« Merlin (OpenClaw) ») : le tableau de bord ne doit pas inventer un
  // quatrième agent en n'affichant que le type.
  const directory = useDirectory(t)
  const walPending = doctor.databases.reduce((sum, db) => sum + (db.wal_pending ?? 0), 0)

  return (
    <div className="flex flex-col gap-4">
      <LlmBanner health={llmHealth} onConfigure={onConfigure} />

      <HealthCard doctor={doctor} />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {/* Souvenirs ACTIFS (rappelables) : le total brut comptait aussi les remplacés et
            ceux qui attendent une validation (108 000 affichés pour 27 000 utilisables). */}
        <StatCard
          value={stats.active ?? stats.facts}
          label={t(stats.active !== undefined ? 'dashboard.stat.activeLabel' : 'dashboard.stat.factsLabel')}
          hint={
            stats.waiting !== undefined && stats.waiting > 0
              ? triage && triage.facts_total > 0
                ? // Même chiffre que la carte « Tri des souvenirs » : à valider, et le reste mis de
                  // côté (passagers, sensibles, en double), qui ne deviendra pas actif. Avant,
                  // « 79 767 pas encore actifs » contredisait « 27 384 attendent une validation ».
                  t('dashboard.stat.activeHintSplit', {
                    pending: formatNumber(pendingToValidate(triage)),
                    aside: formatNumber(Math.max(0, stats.waiting - pendingToValidate(triage))),
                  })
                : t('dashboard.stat.activeHintWaiting', { count: formatNumber(stats.waiting) })
              : t('dashboard.stat.factsHint')
          }
          icon={<Brain className="size-4" />}
        />
        <StatCard value={stats.instances} label={t('dashboard.stat.agentsLabel')} hint={t('dashboard.stat.agentsHint')} icon={<Bot className="size-4" />} />
        <StatCard value={stats.databases} label={t('dashboard.stat.spacesLabel')} hint={t('dashboard.stat.spacesHint')} icon={<Database className="size-4" />} />
        <StatCard
          value={walPending}
          label={t('dashboard.stat.pendingLabel')}
          hint={walPending === 0 ? t('dashboard.stat.pendingHintEmpty') : t('dashboard.stat.pendingHintSome')}
          tone={walPending > 0 ? 'warn' : 'default'}
          icon={<Inbox className="size-4" />}
        />
      </div>

      <TriageSummary stats={triage} />

      {stats.instances === 0 && (
        <EmptyState
          icon={<Bot className="size-5" />}
          title={t('dashboard.empty.title')}
          body={t('dashboard.empty.body')}
          action={
            <Button size="lg" onClick={onConnect}>
              {t('dashboard.empty.connect')}
            </Button>
          }
        />
      )}

      {overview.length > 0 && (
        <SectionCard title={t('dashboard.overview.title')}>
          {/* UN groupe, une ligne par agent (skill designer-interface, règle 6) : avant,
              une carte par agent dans la carte de la section. */}
          <ul className="flex flex-col divide-y overflow-hidden rounded-lg border">
            {overview.map(a => (
              <li key={a.instance} className="flex flex-col gap-2 p-3">
                  <div className="flex items-center gap-2 font-medium">
                    <Bot className="size-4 text-muted-foreground" aria-hidden="true" />
                    {directory.agentName(a.instance) ?? agentTypeLabel(a.type)}
                  </div>
                  <dl className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                    <div className="flex gap-1">
                      <dt className="font-semibold tabular-nums">{formatNumber(a.active ?? a.facts)}</dt>
                      <dd className="text-muted-foreground">{t(`${a.active !== undefined ? 'dashboard.overview.activeFacts' : 'dashboard.overview.facts'}${one(a.active ?? a.facts)}`)}</dd>
                    </div>
                    <div className="flex gap-1">
                      <dt className="font-semibold tabular-nums">{formatNumber(a.themes)}</dt>
                      <dd className="text-muted-foreground">{t(`dashboard.overview.themes${one(a.themes)}`)}</dd>
                    </div>
                    {a.procedures > 0 && (
                      <div className="flex gap-1">
                        <dt className="font-semibold tabular-nums">{formatNumber(a.procedures)}</dt>
                        <dd className="text-muted-foreground">{t(`dashboard.overview.procedures${one(a.procedures)}`)}</dd>
                      </div>
                    )}
                  </dl>
                  {/* Ses plus gros thèmes : les mêmes noms que l'écran Thèmes. La « maîtrise »
                      d'avant affichait des fragments (« DE ES ») tirés des retours d'usage. */}
                  {(a.top_themes ?? a.expertise).length > 0 && (
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="mr-1 text-xs text-muted-foreground">
                        {t(a.top_themes ? 'dashboard.overview.topThemes' : 'dashboard.overview.expertise')}
                      </span>
                      {(a.top_themes ?? a.expertise).map(d => (
                        <Badge key={d} variant="secondary">
                          {d}
                        </Badge>
                      ))}
                    </div>
                  )}
              </li>
            ))}
          </ul>
        </SectionCard>
      )}

      <StorageDetails doctor={doctor} />
    </div>
  )
}

/**
 * Lien vers le Tri des souvenirs : ce qui attend une validation (dont les
 * idées) et ce qui n'est pas encore trié. Rien quand la mémoire est vide.
 */
function TriageSummary({ stats }: { stats: TriageStats | null }) {
  const { t } = useT()
  if (!stats || stats.facts_total === 0) return null
  const pending = pendingToValidate(stats)
  const ideas = stats.by_genre['idee']?.pending ?? 0
  return (
    <Card size="sm">
      <CardContent className="flex flex-wrap items-center gap-3">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-primary" aria-hidden="true">
          <Lightbulb className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-medium">{t('dashboard.triage.title')}</div>
          <p className="text-sm text-muted-foreground">
            {t(`dashboard.triage.body${one(pending)}`, { pending: formatNumber(pending), ideas: formatNumber(ideas) })}
            {stats.untriaged > 0 && ` ${t(`dashboard.triage.untriaged${one(stats.untriaged)}`, { count: formatNumber(stats.untriaged) })}`}
          </p>
        </div>
        <MemScreenButton screen="triage" label={t('dashboard.triage.open')} />
      </CardContent>
    </Card>
  )
}

/**
 * Bannière moteur d'extraction : visible UNIQUEMENT quand l'extraction est
 * indisponible (avec le nombre de souvenirs en attente s'il y en a). Rien
 * d'affiché quand tout va bien.
 */
function LlmBanner({ health, onConfigure }: { health: LlmHealth | null; onConfigure?: () => void }) {
  const { t } = useT()
  if (!health || health.extraction.available) return null
  const pending = health.wal_pending
  const critical = pending > 0
  return (
    // Le bouton « Configurer » est à droite sur bureau, sous le texte sur mobile
    // (en absolu, il recouvrait le titre sous 640 px).
    <Alert variant={critical ? 'destructive' : 'default'} className={cn(!critical && 'text-warning', onConfigure && 'sm:pr-36')}>
      {critical ? <CircleAlert /> : <TriangleAlert />}
      <AlertTitle>
        {critical
          ? t(pending > 1 ? 'dashboard.banner.pendingCritical.plural' : 'dashboard.banner.pendingCritical.one', { count: formatNumber(pending) })
          : t('dashboard.banner.noEngine')}
      </AlertTitle>
      {health.extraction.reason && <AlertDescription>{engineReason(health.extraction, t)}</AlertDescription>}
      {onConfigure && (
        <AlertAction className="static mt-2 col-start-2 sm:absolute sm:top-2 sm:right-2 sm:mt-0">
          <Button size="sm" onClick={onConfigure}>
            {t('dashboard.banner.configure')}
          </Button>
        </AlertAction>
      )}
    </Alert>
  )
}

function HealthCard({ doctor }: { doctor: DoctorReport }) {
  const { t } = useT()
  if (doctor.ok) {
    return (
      <Card size="sm">
        <CardContent className="flex items-center gap-3">
          <CircleCheck className="size-5 shrink-0 text-success" aria-hidden="true" />
          <div>
            <div className="font-medium">{t('dashboard.health.okTitle')}</div>
            <p className="text-sm text-muted-foreground">{t('dashboard.health.okBody')}</p>
          </div>
        </CardContent>
      </Card>
    )
  }
  return <HealthWarnings items={warningItems(doctor, t)} />
}

/**
 * Avertissements du doctor — MÊME composant Alert que la bannière moteur juste
 * au-dessus (avant, une Card « presque pareille » : deux pavés ambre jumeaux
 * mais aux bordures et paddings différents), et REPLIABLE : sur mobile les
 * deux blocs mangeaient la moitié de l'écran d'accueil et le premier chiffre
 * de l'application passait sous la ligne de flottaison.
 *
 * Ouvert d'emblée sur bureau (la place ne manque pas). Au téléphone, replié
 * seulement quand la liste est longue : à une ou deux lignes, ce qu'on cachait
 * était justement la phrase qui dit quoi faire et son renvoi cliquable, alors
 * que le compteur est déjà dans le titre — on économisait 40 px en masquant la
 * seule chose actionnable de l'écran. La gravité reste lisible : l'alerte
 * moteur, elle, est toujours dépliée et porte un bouton.
 */
function HealthWarnings({ items }: { items: WarningItem[] }) {
  const { t } = useT()
  // Décidé une seule fois au montage : c'est un état par défaut, pas une
  // mise en page — l'utilisateur peut toujours l'ouvrir ou le fermer.
  const [open, setOpen] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
    if (window.matchMedia('(min-width: 640px)').matches) return true
    return items.length <= 2
  })
  return (
    <Alert className="text-warning">
      <TriangleAlert />
      <Collapsible open={open} onOpenChange={setOpen} className="col-start-2 min-w-0">
        <CollapsibleTrigger asChild>
          <button type="button" className="flex w-full items-center gap-1.5 text-left font-medium max-sm:min-h-11" aria-label={t('dashboard.health.warnToggle')}>
            {t('dashboard.health.warnCountTitle', { count: items.length })}
            <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} aria-hidden="true" />
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-sm text-muted-foreground">
            {items.map(w => (
              <li key={w.key}>
                {w.text}{' '}
                {/* Au téléphone, le lien a sa propre ligne : à 44 px dans la phrase, il cassait l'interligne. */}
                {w.target && (
                  <MemScreenLink
                    screen={w.target}
                    label={t('common.open_screen', { screen: t(`nav.${w.target}`) })}
                    className="max-sm:flex max-sm:w-fit"
                  />
                )}
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </Alert>
  )
}

/** Détails du stockage, repliés par défaut (info technique, utile en cas de doute). */
function StorageDetails({ doctor }: { doctor: DoctorReport }) {
  const { t } = useT()
  const [open, setOpen] = useState(false)
  const columns: DataColumn<DoctorDatabase>[] = [
    {
      id: 'kind',
      header: t('dashboard.storage.colType'),
      cell: db => (KNOWN_DB_KINDS.has(db.kind) ? t(`dashboard.dbKind.${db.kind}`) : db.kind),
    },
    {
      id: 'path',
      header: t('dashboard.storage.colLocation'),
      // Chemins longs : on les laisse se couper plutôt que d'envoyer Taille et
      // En attente hors de la carte.
      className: 'whitespace-normal break-all',
      cell: db => (
        <span className="inline-flex flex-wrap items-center gap-2">
          <code className="text-xs">{db.path}</code>
          {!db.exists && <Badge variant="destructive">{t('dashboard.storage.missing')}</Badge>}
        </span>
      ),
    },
    { id: 'size', header: t('dashboard.storage.colSize'), align: 'right', cell: db => (db.exists ? formatBytes(db.size_bytes) : '—') },
    { id: 'pending', header: t('dashboard.storage.colPending'), align: 'right', cell: db => db.wal_pending ?? '—' },
  ]
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <Card>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex w-full items-center justify-between px-4 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/60 max-sm:min-h-11"
            aria-expanded={open}
          >
            {t('dashboard.storage.summary')}
            <ChevronDown className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-180')} aria-hidden="true" />
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <CardContent className="flex flex-col gap-3 pt-3">
            <p className="text-sm text-muted-foreground">
              {t('dashboard.storage.locationBefore')}
              <code className="text-xs">{doctor.storage_root}</code>
              {t('dashboard.storage.locationAfter')}
            </p>
            <DataTable columns={columns} rows={doctor.databases} rowKey={db => db.path} dense />
          </CardContent>
        </CollapsibleContent>
      </Card>
    </Collapsible>
  )
}
