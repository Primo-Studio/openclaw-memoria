/**
 * Consommation lisible d'un coup d'œil (21/12/2026) : avant, un tableau seul,
 * sans courbe ni réserve. Trois blocs :
 *  - ReserveMeters : ce que l'abonnement a déjà utilisé, face au plafond où
 *    Memoria s'arrête (Codex sur 5 h et sur la semaine, Grok par jour) ;
 *  - DailyBars : jetons envoyés par jour (une seule série, une seule teinte) ;
 *  - TaskBars : la même consommation par fonction de Memoria (import, liens,
 *    tri…), en barres horizontales étiquetées.
 * Règles du skill dataviz : une teinte validée (chart-1, clair et sombre),
 * marques fines, grille discrète, infobulle au survol, chiffres en texte.
 */
import { useEffect, useMemo, useState } from 'react'
import { getLlmReserve, type LlmReserve, type LlmUsageReport } from '../api'
import { useT } from '../i18n'
import { cn } from '../lib/utils'

function compact(n: number, lang: string): string {
  return new Intl.NumberFormat(lang, { notation: 'compact', maximumFractionDigits: 1 }).format(n)
}

function timeOf(iso: string | null, lang: string): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  const sameDay = d.toDateString() === new Date().toDateString()
  return new Intl.DateTimeFormat(lang, sameDay ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(d)
}

/** Une jauge : part utilisée, et le trait où Memoria s'arrête. */
function Meter({ label, used, cap, capLabel, detail }: { label: string; used: number | null; cap: number; capLabel: string; detail?: string | null }) {
  const pct = used === null ? 0 : Math.max(0, Math.min(100, used))
  const over = used !== null && used >= cap
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
        <span>{label}</span>
        <span className="text-muted-foreground tabular-nums">{used === null ? '—' : `${Math.round(pct)} %`}</span>
      </div>
      {/* Rôle « meter » seulement avec une valeur : sans elle, aria-valuenow manquait. */}
      <div
        {...(used === null
          ? { 'aria-hidden': true }
          : { role: 'meter', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(pct), 'aria-valuetext': `${Math.round(pct)} % — ${capLabel}` })}
        className="relative h-2 rounded-full bg-muted"
      >
        <div className={cn('h-2 rounded-full', over ? 'bg-warning' : 'bg-chart-1')} style={{ width: `${pct}%` }} />
        {/* Le plafond : un trait net, pas une couleur de plus. */}
        <div className="absolute -top-1 h-4 w-0.5 rounded-full bg-foreground" style={{ left: `calc(${cap}% - 1px)` }} aria-hidden="true" />
      </div>
      <p className="text-xs text-muted-foreground">
        {capLabel}
        {detail ? ` · ${detail}` : ''}
      </p>
    </div>
  )
}

export function ReserveMeters() {
  const { t, lang } = useT()
  const [reserve, setReserve] = useState<LlmReserve | null>(null)
  useEffect(() => {
    let alive = true
    getLlmReserve()
      .then(r => alive && setReserve(r))
      .catch(() => alive && setReserve(null))
    return () => {
      alive = false
    }
  }, [])
  if (!reserve || (!reserve.codex && !reserve.grok)) return null
  const c = reserve.codex
  return (
    <section className="flex flex-col gap-3" aria-labelledby="usage-reserve-title">
      <h3 id="usage-reserve-title" className="text-base font-semibold">
        {t('settings.usage.reserve.title')}
      </h3>
      <div className="flex flex-col divide-y rounded-lg border">
        {c && (
          <div className="flex flex-col gap-3 p-3">
            <div className="font-medium">{t('settings.usage.reserve.codex')}</div>
            {c.error ? (
              <p className="text-sm text-muted-foreground">{t('settings.usage.reserve.unreadable')}</p>
            ) : (
              <>
                <Meter
                  label={t('settings.usage.reserve.window')}
                  used={c.window_used}
                  cap={c.window_cap}
                  capLabel={t('settings.usage.reserve.stopsAt', { pct: String(c.window_cap) })}
                  detail={timeOf(c.window_resets_at, lang) ? t('settings.usage.reserve.resets', { time: timeOf(c.window_resets_at, lang)! }) : null}
                />
                <Meter
                  label={t('settings.usage.reserve.weekly')}
                  used={c.weekly_used}
                  cap={c.weekly_cap}
                  capLabel={t('settings.usage.reserve.stopsAt', { pct: String(c.weekly_cap) })}
                  detail={timeOf(c.weekly_resets_at, lang) ? t('settings.usage.reserve.resets', { time: timeOf(c.weekly_resets_at, lang)! }) : null}
                />
              </>
            )}
          </div>
        )}
        {reserve.grok && (
          <div className="flex flex-col gap-3 p-3">
            <div className="font-medium">{t('settings.usage.reserve.grok')}</div>
            <Meter
              label={t('settings.usage.reserve.today', { count: String(reserve.grok.calls_today), max: String(reserve.grok.max_per_day) })}
              used={reserve.grok.max_per_day > 0 ? (reserve.grok.calls_today / reserve.grok.max_per_day) * 100 : null}
              cap={100}
              capLabel={t('settings.usage.reserve.grokCap', { max: String(reserve.grok.max_per_day) })}
            />
          </div>
        )}
      </div>
    </section>
  )
}

/** Jetons envoyés par jour : barres d'une seule teinte, survol pour le détail, tableau pour les lecteurs d'écran. */
export function DailyBars({ daily: days }: { daily: NonNullable<LlmUsageReport['daily']> }) {
  const { t, lang } = useT()
  const [hover, setHover] = useState<number | null>(null)
  // Au-delà de 90 jours (« Depuis le début »), une barre par SEMAINE : une barre par
  // jour sortait du cadre au-delà de 150 jours (relecture, 21/12/2026).
  const daily = useMemo(() => (days.length > 90 ? byWeek(days) : days), [days])
  const max = useMemo(() => Math.max(1, ...daily.map(d => d.tokens)), [daily])
  if (daily.length < 2) return null
  const W = 600
  const H = 120
  const gap = 2
  const bw = Math.max(2, (W - gap * (daily.length - 1)) / daily.length)
  const day = (iso: string, opts: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(lang, opts).format(new Date(`${iso}T12:00:00`))
  const shown = hover !== null ? daily[hover]! : null
  const ticks = [...new Set([0, Math.floor((daily.length - 1) / 2), daily.length - 1])]
  return (
    <section className="flex flex-col gap-2" aria-labelledby="usage-daily-title">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 id="usage-daily-title" className="text-base font-semibold">
          {t('settings.usage.daily.title')}
        </h3>
        {/* Infobulle fixe au-dessus du graphique : pas de bulle qui masque les barres. */}
        <p className="text-sm text-muted-foreground tabular-nums" role="status">
          {shown
            ? t(shown.calls === 1 ? 'settings.usage.daily.point_one' : 'settings.usage.daily.point', { day: day(shown.day, { weekday: 'short', day: 'numeric', month: 'short' }), tokens: compact(shown.tokens, lang), calls: String(shown.calls) })
            : t('settings.usage.daily.max', { tokens: compact(max, lang) })}
        </p>
      </div>
      <svg viewBox={`0 0 ${W} ${H + 18}`} className="w-full" role="img" aria-label={t('settings.usage.daily.title')} onMouseLeave={() => setHover(null)}>
        <line x1={0} x2={W} y1={0.5} y2={0.5} className="stroke-border" strokeWidth={1} />
        <line x1={0} x2={W} y1={H} y2={H} className="stroke-border" strokeWidth={1} />
        {daily.map((d, i) => {
          const h = Math.max(d.tokens > 0 ? 2 : 0, (d.tokens / max) * (H - 4))
          const x = i * (bw + gap)
          return (
            // Survol à la souris ; au clavier et au lecteur d'écran, le tableau ci-dessous.
            <g key={d.day} onMouseEnter={() => setHover(i)}>
              {/* Cible de survol : toute la hauteur, plus large que la barre. */}
              <rect x={x} y={0} width={bw + gap} height={H} className="fill-transparent" />
              <rect x={x} y={H - h} width={bw} height={h} rx={Math.min(4, bw / 2)} className={cn('fill-chart-1', hover !== null && hover !== i && 'opacity-40')} />
            </g>
          )
        })}
        {ticks.map(i => (
          <text key={i} x={i * (bw + gap) + bw / 2} y={H + 14} textAnchor={i === 0 ? 'start' : i === daily.length - 1 ? 'end' : 'middle'} className="fill-muted-foreground text-[11px]">
            {day(daily[i]!.day, { day: 'numeric', month: 'short' })}
          </text>
        ))}
      </svg>
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">{t('settings.usage.daily.table')}</summary>
        <table className="mt-2 w-full text-left tabular-nums">
          <thead className="text-muted-foreground">
            <tr>
              <th className="py-1 font-normal">{t('settings.usage.daily.colDay')}</th>
              <th className="py-1 text-right font-normal">{t('settings.usage.daily.colTokens')}</th>
              <th className="py-1 text-right font-normal">{t('settings.usage.col.calls')}</th>
            </tr>
          </thead>
          <tbody>
            {daily.map(d => (
              <tr key={d.day} className="border-t">
                <td className="py-1">{day(d.day, { weekday: 'short', day: 'numeric', month: 'short' })}</td>
                <td className="py-1 text-right">{compact(d.tokens, lang)}</td>
                <td className="py-1 text-right">{d.calls}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  )
}

/** Regroupe des jours en semaines (lundi), pour les longues périodes. */
function byWeek(days: NonNullable<LlmUsageReport['daily']>): NonNullable<LlmUsageReport['daily']> {
  const weeks = new Map<string, { day: string; calls: number; tokens: number }>()
  for (const d of days) {
    const date = new Date(`${d.day}T12:00:00`)
    date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
    const key = date.toISOString().slice(0, 10)
    const w = weeks.get(key) ?? { day: key, calls: 0, tokens: 0 }
    w.calls += d.calls
    w.tokens += d.tokens
    weeks.set(key, w)
  }
  return [...weeks.values()].sort((a, b) => a.day.localeCompare(b.day))
}

const KNOWN_TASKS = new Set(['import', 'import-temoin', 'capture', 'graphe', 'themes', 'contradiction', 'dialectique', 'tri', 'essai'])

/** Consommation par fonction de Memoria : barres horizontales étiquetées, la plus grosse en premier. */
export function TaskBars({ rows }: { rows: NonNullable<LlmUsageReport['by_task']> }) {
  const { t, lang } = useT()
  const items = rows
    .map(r => ({ ...r, tokens: (r.input_tokens ?? 0) + (r.output_tokens ?? 0) }))
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls)
  const max = Math.max(1, ...items.map(i => i.tokens))
  if (items.length === 0) return null
  return (
    <section className="flex flex-col gap-2" aria-labelledby="usage-task-title">
      <h3 id="usage-task-title" className="text-base font-semibold">
        {t('settings.usage.task.title')}
      </h3>
      <ul className="flex flex-col gap-3">
        {items.map(r => (
          <li key={r.task ?? '—'} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
              <span>{r.task && KNOWN_TASKS.has(r.task) ? t(`settings.usage.task.${r.task}`) : t('settings.usage.task.unknown')}</span>
              <span className="text-muted-foreground tabular-nums">
                {t(r.calls === 1 ? 'settings.usage.task.value_one' : 'settings.usage.task.value', { tokens: compact(r.tokens, lang), calls: String(r.calls) })}
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-muted" aria-hidden="true">
              <div className="h-1.5 rounded-full bg-chart-1" style={{ width: `${Math.max(1, (r.tokens / max) * 100)}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
