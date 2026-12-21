/**
 * Partage (spec §11) : deux outils.
 *  1. Matrice « qui peut lire quoi » : pour chaque mémoire partagée, un
 *     interrupteur par agent (lecture). Accorder ET retirer passent par une
 *     boîte de confirmation : accorder expose des souvenirs à un agent,
 *     retirer le coupe d'une mémoire qu'il utilisait peut-être — les deux
 *     méritent d'être nommés avant d'agir.
 *  2. Faits sur toi à partager : pour chaque agent, Memoria propose les faits
 *     qui parlent de l'utilisateur (identité/préférences) ; tu choisis ceux à
 *     remonter vers la mémoire partagée « user » (tous les agents y accèdent).
 * Rien n'est partagé sans ton clic — Memoria propose, tu décides.
 *
 * Écriture (can_write) : l'API POST /v1/admin/policy l'accepte, mais
 * GET /v1/admin/scopes ne renvoie que `readers` — sans l'état courant, une
 * colonne « écriture » mentirait. Elle attend une évolution du daemon.
 */
import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Loader2, Save, Share2, TriangleAlert, Users, X } from 'lucide-react'
import { toast } from 'sonner'
import {
  ApiError,
  getAgents,
  getIdentityCandidates,
  getOwnerProfile,
  getScopeFacts,
  getScopes,
  setOwnerProfile,
  setPolicy,
  shareFacts,
  type AdminFact,
  type AgentEntry,
  type AssistantInfo,
  type IdentityCandidate,
  type OwnerProfile,
  type ScopeAccess,
} from '../api'
import {
  DataTable,
  EmptyState,
  ErrorBanner,
  PageHeader,
  SectionCard,
  Spinner,
  formatNumber,
  humanError,
  listPhase,
  type DataColumn,
} from '../components/ui'
import { MemRefreshButton } from '../components/MemRefreshButton'
import { agentFullName } from '../lib/agent-name'
import { scopeLabel } from '../components/memory-names'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../components/ui/alert-dialog'
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Checkbox } from '../components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { Input } from '../components/ui/input'
import { Label } from '../components/ui/label'
import { Skeleton } from '../components/ui/skeleton'
import { Switch } from '../components/ui/switch'
import { Textarea } from '../components/ui/textarea'
import { useT } from '../i18n'
import { cn } from '../lib/utils'

/** Bornes du daemon (OWNER_NAME_MAX, OWNER_CONTEXT_MAX dans @memoria/core) : le champ arrête la saisie au lieu d'un refus à l'envoi. */
const OWNER_NAME_MAX = 200
const OWNER_CONTEXT_MAX = 2000

/** Bascule en attente de confirmation (accorder ou retirer la lecture). */
interface PendingToggle {
  assistant: AssistantInfo
  scope: ScopeAccess
  next: boolean
}

export function Sharing() {
  const { t } = useT()
  const [scopes, setScopes] = useState<ScopeAccess[] | null>(null)
  const [assistants, setAssistants] = useState<AssistantInfo[]>([])
  const [agents, setAgents] = useState<AgentEntry[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [exploring, setExploring] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingToggle | null>(null)
  // Change quand le profil déclaré change : les panneaux se rechargent (leurs propositions en dépendent).
  const [profileVersion, setProfileVersion] = useState(0)

  const refresh = useCallback(async () => {
    try {
      const [s, a] = await Promise.all([getScopes(), getAgents()])
      setScopes(s.scopes.filter(sc => sc.type !== 'private' && sc.type !== 'legacy_to_review'))
      setAssistants(s.assistants)
      setAgents(a)
      setError(null)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : humanError(err))
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const phase = listPhase(scopes, error)

  // Appliqué seulement après confirmation dans la boîte de dialogue.
  const applyToggle = useCallback(async () => {
    if (!pending) return
    const { assistant, scope, next } = pending
    setPending(null)
    setBusy(true)
    const vars = { agent: agentFullName(assistant.display_name, assistant.type), scope: scopeLabel(t, scope) }
    try {
      await setPolicy(assistant.id, scope.id, { can_read: next })
      await refresh()
      toast.success(t(next ? 'sharing.toast_granted' : 'sharing.toast_revoked', vars))
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t('sharing.error_toggle'))
    } finally {
      setBusy(false)
    }
  }, [pending, refresh, t])

  const columns: DataColumn<ScopeAccess>[] = [
    {
      id: 'scope',
      header: t('sharing.col_scope'),
      cell: scope => {
        const open = exploring === scope.id
        return (
          <button
            type="button"
            className="relative inline-flex items-center gap-1 rounded-sm font-medium outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/60 after:absolute after:-inset-x-1 after:-inset-y-2"
            aria-expanded={open}
            onClick={() => setExploring(open ? null : scope.id)}
          >
            {open ? <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" /> : <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />}
            {scopeLabel(t, scope)}
          </button>
        )
      },
    },
    { id: 'facts', header: t('sharing.col_facts'), align: 'right', cell: scope => formatNumber(scope.facts) },
    ...assistants.map<DataColumn<ScopeAccess>>(a => ({
      id: `assistant:${a.id}`,
      align: 'center',
      // UNE seule chaîne d'identité, la même que partout ailleurs dans l'app :
      // « Merlin (OpenClaw) ». Sur deux lignes, « Merlin » se lisait comme un
      // quatrième agent que l'utilisateur ne retrouvait sur aucun autre écran.
      header: <span className="leading-tight">{agentFullName(a.display_name, a.type)}</span>,
      cell: scope => (
        <Switch
          checked={scope.readers.includes(a.id)}
          disabled={busy}
          aria-label={t('sharing.reader_aria', { agent: agentFullName(a.display_name, a.type), scope: scopeLabel(t, scope) })}
          onCheckedChange={next => setPending({ assistant: a, scope, next })}
        />
      ),
    })),
  ]

  const exploringScope = exploring ? (scopes?.find(s => s.id === exploring) ?? null) : null
  const identityAgents = agents.filter(a => a.assistant_type !== 'generic')

  return (
    <>
      <PageHeader
        title={t('sharing.title')}
        description={t('sharing.lead')}
        actions={
          <MemRefreshButton label={t('common.refresh')} onClick={() => void refresh()} disabled={busy} spinning={phase === 'loading'} />
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void refresh()} />}

      <SectionCard title={t('sharing.matrix_title')} description={t('sharing.matrix_lead')}>
        {phase === 'loading' && <Skeleton className="h-28 w-full rounded-lg" />}
        {phase === 'empty' && <EmptyState icon={<Share2 className="size-5" />} title={t('sharing.matrix_empty')} body={t('sharing.matrix_empty_body')} />}
        {phase === 'ready' && scopes && (
          <>
            {/* Sous 640 px, le tableau serait rogné au bord de la carte et les
                derniers agents deviendraient invisibles : une fiche par mémoire
                partagée, un interrupteur par ligne, tout en pleine largeur. */}
            {/* `gap-6` (21/12/2026) : à 12 px, deux fiches voisines étaient plus
                proches que deux lignes d'une même fiche (44 contre 33 px). */}
            <ul className="flex flex-col gap-6 sm:hidden">
              {scopes.map(scope => (
                <li key={scope.id} className="overflow-hidden rounded-lg border">
                  <div className="flex items-center justify-between gap-2 border-b bg-muted/40 px-3 py-2">
                    <button
                      type="button"
                      className="relative inline-flex min-w-0 items-center gap-1 rounded-sm text-sm font-medium outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/60 after:absolute after:-inset-x-1 after:-inset-y-2"
                      aria-expanded={exploring === scope.id}
                      onClick={() => setExploring(exploring === scope.id ? null : scope.id)}
                    >
                      {exploring === scope.id ? (
                        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      ) : (
                        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      )}
                      <span className="truncate">{scopeLabel(t, scope)}</span>
                    </button>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {t('sharing.facts_short', { count: formatNumber(scope.facts) })}
                    </span>
                  </div>
                  <ul className="divide-y">
                    {assistants.map(a => (
                      /* POURQUOI toute la ligne bascule et pas seulement
                         l'interrupteur : au pouce, la zone réelle de
                         l'interrupteur plafonne à ~34 px de haut, sous les 44 px
                         visés — on rate la cible et on rappuie. La ligne fait
                         41 px et porte déjà le nom de l'agent. Le clavier et les
                         lecteurs d'écran continuent de passer par
                         l'interrupteur, qui garde son libellé ; d'où le
                         `stopPropagation`, sinon le clic serait compté deux
                         fois. Rien n'est appliqué directement : comme avant, on
                         ouvre la demande de confirmation. */
                      <li
                        key={a.id}
                        className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2.5"
                        onClick={() => {
                          if (!busy) setPending({ assistant: a, scope, next: !scope.readers.includes(a.id) })
                        }}
                      >
                        <span className="min-w-0 truncate text-sm font-medium">{agentFullName(a.display_name, a.type)}</span>
                        <Switch
                          checked={scope.readers.includes(a.id)}
                          disabled={busy}
                          aria-label={t('sharing.reader_aria', { agent: agentFullName(a.display_name, a.type), scope: scopeLabel(t, scope) })}
                          onClick={e => e.stopPropagation()}
                          onCheckedChange={next => setPending({ assistant: a, scope, next })}
                        />
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
            <div className="hidden sm:block">
              <DataTable columns={columns} rows={scopes} rowKey={s => s.id} />
            </div>
            {/* Rendu UNE fois, hors des deux arbres : sinon deux chargements du contenu. */}
            {exploringScope && <ScopeContent scope={exploringScope} onClose={() => setExploring(null)} />}
          </>
        )}
      </SectionCard>

      <SectionCard title={t('sharing.identity_title')} description={t('sharing.identity_lead')}>
        <OwnerProfileForm onSaved={() => setProfileVersion(v => v + 1)} />
        {phase === 'loading' && <Skeleton className="h-16 w-full rounded-lg" />}
        {phase !== 'loading' && phase !== 'failed' && identityAgents.length === 0 && (
          <EmptyState icon={<Users className="size-5" />} title={t('sharing.identity_no_agents')} />
        )}
        {phase !== 'loading' && identityAgents.length > 0 && (
          <div className="flex flex-col gap-2">
            {identityAgents.map(a => (
              <IdentityPanel
                key={`${a.instance.id}:${profileVersion}`}
                agent={a}
                name={agentFullName(assistants.find(x => x.id === a.instance.assistant_id)?.display_name, a.assistant_type)}
                onShared={() => void refresh()}
              />
            ))}
          </div>
        )}
      </SectionCard>

      {/* Boîte de confirmation : accorder (action principale) ou retirer (destructif). */}
      <AlertDialog
        open={pending !== null}
        onOpenChange={open => {
          if (!open) setPending(null)
        }}
      >
        {pending && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t(pending.next ? 'sharing.grant_confirm' : 'sharing.revoke_confirm', {
                  agent: agentFullName(pending.assistant.display_name, pending.assistant.type),
                  scope: scopeLabel(t, pending.scope),
                })}
              </AlertDialogTitle>
              <AlertDialogDescription>{t(pending.next ? 'sharing.grant_body' : 'sharing.revoke_body')}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction variant={pending.next ? 'default' : 'destructive'} onClick={() => void applyToggle()}>
                {t(pending.next ? 'sharing.grant_action' : 'sharing.revoke_action')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </>
  )
}

/** Contenu d'une mémoire partagée (les souvenirs dans « Sur l'utilisateur », « Entreprise »…). */
function ScopeContent({ scope, onClose }: { scope: ScopeAccess; onClose: () => void }) {
  const { t } = useT()
  const [facts, setFacts] = useState<AdminFact[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    let cancelled = false
    setFacts(null)
    setError(null)
    getScopeFacts(scope.id).then(
      f => {
        if (!cancelled) setFacts(f)
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : t('sharing.error_load'))
      },
    )
    return () => {
      cancelled = true
    }
  }, [scope.id, tick, t])

  const phase = listPhase(facts, error)
  return (
    <div className="mt-3 rounded-lg border bg-muted/30 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="text-sm font-medium">{t('sharing.scope_content_title', { scope: scopeLabel(t, scope) })}</div>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label={t('common.close')}>
          <X />
        </Button>
      </div>
      {phase === 'loading' && <Spinner />}
      {phase === 'failed' && error && <ErrorBanner message={error} onRetry={() => setTick(n => n + 1)} className="my-0" />}
      {phase === 'empty' && <p className="text-sm text-muted-foreground">{t('sharing.scope_empty')}</p>}
      {phase === 'ready' && facts && (
        <ul className="flex flex-col gap-2">
          {facts.map(f => (
            <li key={f.id} className="rounded-md border bg-background px-3 py-2 text-sm">
              {f.fact}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * Qui est l'utilisateur : son nom et son contexte servent d'indices pour
 * repérer les souvenirs sur lui (et aux passes de tri). Aucun nom n'est
 * écrit dans le code : sans déclaration, seuls des mots génériques comptent.
 * L'écran le DIT, au lieu de proposer moins sans explication, et met de quoi
 * corriger juste sous l'avis. Espace dessous (20 px) plus grand qu'entre les
 * panneaux d'agents (8 px) : le formulaire n'est pas une ligne de cette liste.
 */
function OwnerProfileForm({ onSaved }: { onSaved: () => void }) {
  const { t } = useT()
  const [profile, setProfile] = useState<OwnerProfile | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [context, setContext] = useState('')
  const [saving, setSaving] = useState(false)

  const apply = useCallback((p: OwnerProfile) => {
    setProfile(p)
    setName(p.display_name ?? '')
    setContext(p.context ?? '')
  }, [])

  const load = useCallback(async () => {
    setError(null)
    try {
      apply(await getOwnerProfile())
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('sharing.error_load'))
    }
  }, [apply, t])

  useEffect(() => {
    void load()
  }, [load])

  const save = useCallback(async () => {
    setSaving(true)
    try {
      apply(await setOwnerProfile({ display_name: name.trim(), context: context.trim() }))
      toast.success(t('sharing.owner_saved_toast'))
      onSaved()
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t('sharing.owner_error_save'))
    } finally {
      setSaving(false)
    }
  }, [apply, context, name, onSaved, t])

  if (error) return <ErrorBanner message={error} onRetry={() => void load()} className="mt-0 mb-5" />
  if (!profile) return <Skeleton className="mb-5 h-24 w-full rounded-lg" />

  const dirty = name.trim() !== (profile.display_name ?? '') || context.trim() !== (profile.context ?? '')
  return (
    <div className="mb-5 flex flex-col gap-3">
      {!profile.declared && (
        <Alert className="text-warning">
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>{t('sharing.owner_notice_title')}</AlertTitle>
          <AlertDescription>{t('sharing.owner_notice_body')}</AlertDescription>
        </Alert>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="owner-name">{t('sharing.owner_name_label')}</Label>
          <Input
            id="owner-name"
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder={t('sharing.owner_name_placeholder')}
            autoComplete="name"
            maxLength={OWNER_NAME_MAX}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="owner-context">{t('sharing.owner_context_label')}</Label>
          <Textarea
            id="owner-context"
            value={context}
            onChange={e => setContext(e.target.value)}
            placeholder={t('sharing.owner_context_placeholder')}
            rows={2}
            className="min-h-8"
            maxLength={OWNER_CONTEXT_MAX}
          />
        </div>
      </div>
      {dirty && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={saving} onClick={() => void save()}>
            {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Save aria-hidden="true" />}
            {t('sharing.owner_save')}
          </Button>
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => apply(profile)}>
            {t('common.cancel')}
          </Button>
        </div>
      )}
    </div>
  )
}

/**
 * Faits d'identité proposés pour UN agent.
 * Le compteur est chargé DÈS L'AFFICHAGE : trois lignes rigoureusement
 * identiques n'annonçaient rien, il fallait les ouvrir une par une pour
 * découvrir que la plupart n'avaient rien à proposer. Le coût est nul côté
 * daemon (suggestIdentityFacts = lecture SQLite + score de mots-clés, aucun
 * appel au moteur d'IA) ; une ligne sans candidat ne s'ouvre plus.
 */
function IdentityPanel({ agent, name, onShared }: { agent: AgentEntry; name: string; onShared: () => void }) {
  const { t } = useT()
  const [candidates, setCandidates] = useState<IdentityCandidate[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setError(null)
    try {
      setCandidates(await getIdentityCandidates(agent.instance.id))
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('sharing.error_load'))
    }
  }, [agent.instance.id, t])

  const share = useCallback(async () => {
    if (selected.size === 0) return
    setBusy(true)
    const count = selected.size
    try {
      await shareFacts([...selected], 'user')
      setSelected(new Set())
      await load()
      onShared()
      toast.success(t(count > 1 ? 'sharing.toast_shared_plural' : 'sharing.toast_shared', { count }))
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t('sharing.error_share'))
    } finally {
      setBusy(false)
    }
  }, [selected, load, onShared, t])

  // Compteur connu d'emblée : l'œil va droit à l'agent qui a quelque chose.
  useEffect(() => {
    void load()
  }, [load])

  const phase = listPhase(candidates, error)
  const label = t('sharing.identity_panel_label', { agent: name })
  const count = candidates?.length ?? null
  const counter =
    error !== null ? null : count === null ? (
      <Skeleton className="h-5 w-10 rounded-full" />
    ) : count === 0 ? (
      <span className="text-xs text-muted-foreground">{t('sharing.identity_nothing')}</span>
    ) : (
      <Badge variant="secondary" className="tabular-nums" title={t('sharing.identity_count', { count })}>
        {formatNumber(count)}
      </Badge>
    )

  // Rien à proposer : la ligne reste lisible mais n'invite plus au clic.
  if (count === 0) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-sm">
        <span className="min-w-0 truncate text-muted-foreground">{label}</span>
        {counter}
      </div>
    )
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={next => {
        setOpen(next)
        if (next && candidates === null && !error) void load()
      }}
      className="rounded-lg border"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60"
          aria-expanded={open}
        >
          <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90')} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{label}</span>
          {counter}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="border-t px-3 py-3">
          {phase === 'loading' && <Spinner label={t('sharing.analyzing')} />}
          {phase === 'failed' && error && <ErrorBanner message={error} onRetry={() => void load()} className="my-0" />}
          {phase === 'empty' && <p className="text-sm text-muted-foreground">{t('sharing.identity_empty')}</p>}
          {phase === 'ready' && candidates && (
            <div className="flex flex-col gap-3">
              <ul className="flex flex-col gap-2">
                {candidates.map(c => {
                  const id = `identity-${agent.instance.id}-${c.id}`
                  return (
                    <li key={c.id}>
                      <Label htmlFor={id} className="items-start gap-3 rounded-md border bg-background px-3 py-2 font-normal leading-snug">
                        <Checkbox
                          id={id}
                          className="mt-0.5"
                          checked={selected.has(c.id)}
                          onCheckedChange={checked => {
                            const next = new Set(selected)
                            if (checked === true) next.add(c.id)
                            else next.delete(c.id)
                            setSelected(next)
                          }}
                        />
                        <span>{c.content}</span>
                      </Label>
                    </li>
                  )
                })}
              </ul>
              <div>
                <Button size="sm" disabled={busy || selected.size === 0} onClick={() => void share()}>
                  <Share2 aria-hidden="true" />
                  {selected.size > 0 ? t('sharing.share_button_count', { count: selected.size }) : t('sharing.share_button')}
                </Button>
              </div>
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

