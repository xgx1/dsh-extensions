/**
 * Alert Center — persistent in-page layer of the stuck-task alerting mechanism.
 * Shows urgent/attention/info alerts derived by the Rust core (stable keys), with
 * per-alert ack ("知道了") and snooze. OS popups / notify-send are separate channels;
 * this component is the durable one and works with no DND / desktop dependency.
 */
import type { LocaleId, Translate, Alert, AlertCounts, AlertSeverity } from './model.ts'
import { isAlertSnoozed, lookupTranslation } from './model.ts'

export interface AlertCenterProps {
  localeId?: LocaleId
  alerts: readonly Alert[]
  counts: AlertCounts
  busy?: boolean
  onAck: (key: string) => void
  onAckAll: () => void
  onSnooze: (key: string, minutes: number) => void
}

const SEVERITY_ORDER: Record<AlertSeverity, number> = { urgent: 3, attention: 2, info: 1 }

function severityLabel(t: Translate, sev: AlertSeverity): string {
  if (sev === 'urgent') return t('alertUrgent')
  if (sev === 'attention') return t('alertAttention')
  return t('alertInfo')
}

function projectShort(project: string): string {
  const parts = project.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? project
}

export function AlertCenter({
  localeId = 'zh',
  alerts,
  counts,
  busy = false,
  onAck,
  onAckAll,
  onSnooze,
}: AlertCenterProps) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const active = alerts.filter((a) => a.active)
  if (active.length === 0) return null
  const now = Date.now()
  const sorted = [...active].sort((a, b) => {
    const d = (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0)
    if (d !== 0) return d
    if (a.firstSeenAt !== b.firstSeenAt) return a.firstSeenAt - b.firstSeenAt
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  })
  return (
    <section
      className="dsh-taskm-alert-center"
      data-alert-center=""
      data-alert-counts={`${counts.urgent}/${counts.attention}/${counts.info}`}
      aria-label={t('alertCenterTitle')}
    >
      <div className="dsh-taskm-alert-head">
        <strong className="dsh-taskm-alert-summary" data-alert-summary="">
          {`${t('alertCenterTitle')} · ${counts.unread} ${t('alertUnreadUnit')}`}
        </strong>
        <span className="dsh-taskm-alert-counts" data-alert-urgent-count={counts.urgent} data-alert-attention-count={counts.attention} data-alert-info-count={counts.info}>
          {`${t('alertUrgent')} ${counts.urgent} · ${t('alertAttention')} ${counts.attention}${counts.info > 0 ? ` · ${t('alertInfo')} ${counts.info}` : ''}`}
        </span>
        <button
          type="button"
          className="dsh-taskm-btn"
          data-alert-ack-all=""
          disabled={busy}
          onClick={onAckAll}
        >
          {t('alertAckAll')}
        </button>
      </div>
      <ul className="dsh-taskm-alert-list">
        {sorted.map((a) => {
          const snoozed = isAlertSnoozed(a, now)
          const minsLeft = snoozed && a.snoozedUntil !== undefined
            ? Math.max(1, Math.ceil((a.snoozedUntil - now) / 60_000))
            : 0
          return (
            <li
              key={a.key}
              className={`dsh-taskm-alert-item is-${a.severity}${snoozed ? ' is-snoozed' : ''}`}
              data-alert-key={a.key}
              data-alert-severity={a.severity}
              data-alert-kind={a.kind}
              data-alert-snoozed={snoozed ? '1' : undefined}
              data-alert-snoozed-until={snoozed ? a.snoozedUntil : undefined}
            >
              <span className={`dsh-taskm-pill dsh-taskm-alert-pill is-${a.severity}`}>{severityLabel(t, a.severity)}</span>
              <span className="dsh-taskm-alert-title">{a.title}</span>
              <span className="dsh-taskm-alert-project">{projectShort(a.project)}</span>
              <span className="dsh-taskm-alert-detail">{a.detail}</span>
              {snoozed ? (
                <span className="dsh-taskm-pill dsh-taskm-alert-snoozed" data-alert-snoozed-badge="">
                  {t('alertSnoozedRemain').replace('{n}', String(minsLeft))}
                </span>
              ) : null}
              <button
                type="button"
                className="dsh-taskm-btn dsh-taskm-alert-ack"
                data-alert-ack={a.key}
                disabled={busy}
                onClick={() => onAck(a.key)}
              >
                {t('alertAck')}
              </button>
              <button
                type="button"
                className="dsh-taskm-btn dsh-taskm-alert-snooze"
                data-alert-snooze={a.key}
                disabled={busy || snoozed}
                onClick={() => onSnooze(a.key, 30)}
              >
                {snoozed ? t('alertSnoozed') : t('alertSnooze')}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
