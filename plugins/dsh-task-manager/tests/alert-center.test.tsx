import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AlertCenter } from '../src/client/index.tsx'
import {
  countActiveAlerts,
  getSharedAlertCounts,
  isAlertSnoozed,
  publishAlerts,
  resetSharedAlerts,
  type Alert,
  type AlertCounts,
} from '../src/client/model.ts'

const DEFAULTS: Alert = {
  key: 'k',
  kind: 'waiting_question',
  severity: 'urgent',
  project: '/mnt/Storage/projects/MyAI',
  title: '卡住任务',
  detail: '有阻塞问题等你回复',
  firstSeenAt: 1,
  updatedAt: 2,
  active: true,
}

function makeAlert(over: Partial<Alert> & { key: string }): Alert {
  return { ...DEFAULTS, ...over }
}

const EMPTY_COUNTS: AlertCounts = { urgent: 0, attention: 0, info: 0, unread: 0, total: 0 }

describe('AlertCenter', () => {
  it('renders nothing when there are no active alerts', () => {
    const html = renderToStaticMarkup(
      <AlertCenter alerts={[makeAlert({ key: 'old', active: false, ackedAt: 5 })]} counts={EMPTY_COUNTS} onAck={() => {}} onAckAll={() => {}} onSnooze={() => {}} />,
    )
    expect(html).toBe('')
  })

  it('shows severity, counts, stable key attributes and ack/snooze/ack-all buttons', () => {
    const alerts = [
      makeAlert({ key: 'question:t1:q1', severity: 'attention', kind: 'waiting_question', title: '非阻塞问题', detail: '确认颜色' }),
      makeAlert({ key: 'gate-ready:/p:g1:r0:g10', severity: 'urgent', kind: 'acceptance_ready', title: '人工验收', detail: '等待人工验收 需要设备：PICO 头显' }),
    ]
    const counts: AlertCounts = { urgent: 1, attention: 1, info: 0, unread: 2, total: 2 }
    const html = renderToStaticMarkup(
      <AlertCenter alerts={alerts} counts={counts} onAck={() => {}} onAckAll={() => {}} onSnooze={() => {}} />,
    )
    expect(html).toContain('data-alert-center=""')
    expect(html).toContain('data-alert-counts="1/1/0"')
    expect(html).toContain('2 项待处理')
    expect(html).toContain('data-alert-key="gate-ready:/p:g1:r0:g10"')
    expect(html).toContain('data-alert-key="question:t1:q1"')
    expect(html).toContain('data-alert-severity="urgent"')
    expect(html).toContain('data-alert-ack-all=""')
    expect(html).toContain('data-alert-ack="gate-ready:/p:g1:r0:g10"')
    expect(html).toContain('data-alert-snooze="question:t1:q1"')
    expect(html).toContain('PICO')
    // urgent item sorted before attention item
    expect(html.indexOf('data-alert-key="gate-ready')).toBeLessThan(html.indexOf('data-alert-key="question:t1:q1"'))
    expect(html).toContain('紧急')
  })

  it('counts only active alerts by severity for the sidebar badge', () => {
    const counts = countActiveAlerts([
      makeAlert({ key: 'a', severity: 'urgent' }),
      makeAlert({ key: 'b', severity: 'attention' }),
      makeAlert({ key: 'c', severity: 'info', kind: 'done_digest' }),
      makeAlert({ key: 'd', active: false, ackedAt: 3 }),
    ])
    expect(counts).toEqual({ urgent: 1, attention: 1, info: 1, unread: 3, total: 4 })

    resetSharedAlerts()
    expect(getSharedAlertCounts().unread).toBe(0)
    publishAlerts([makeAlert({ key: 'x', severity: 'urgent' })])
    expect(getSharedAlertCounts()).toEqual({ urgent: 1, attention: 0, info: 0, unread: 1, total: 1 })
  })

  it('snoozed alert shows a badge, disables its snooze button and leaves the unread counts', () => {
    const now = Date.now()
    const snoozed = makeAlert({ key: 'question:t9:q9', severity: 'attention', title: '非阻塞问题', detail: '稍后再提醒', snoozedUntil: now + 29 * 60_000 })
    const fresh = makeAlert({ key: 'question:t1:q1', severity: 'urgent', title: '紧急问题', detail: '立刻处理' })
    const counts = countActiveAlerts([snoozed, fresh], now)
    expect(counts).toEqual({ urgent: 1, attention: 0, info: 0, unread: 1, total: 2 })
    const html = renderToStaticMarkup(
      <AlertCenter alerts={[snoozed, fresh]} counts={counts} onAck={() => {}} onAckAll={() => {}} onSnooze={() => {}} />,
    )
    expect(html).toContain('data-alert-snoozed="1"')
    expect(html).toContain('data-alert-snoozed-badge=""')
    expect(html).toMatch(/已稍后，\d+ 分钟后提醒/)
    expect(html).toContain('data-alert-counts="1/0/0"')
    expect(html).toContain('1 项待处理')
    // snoozed row's button becomes the snoozed label and is blocked
    const snoozeBtn = html.slice(html.indexOf('data-alert-snooze="question:t9:q9"'), html.indexOf('data-alert-snooze="question:t9:q9"') + 160)
    expect(snoozeBtn).toContain('disabled')
    expect(html).toContain('已推迟提醒')
    // effect expires: counts include it again
    expect(countActiveAlerts([snoozed, fresh], now + 31 * 60_000)).toEqual({ urgent: 1, attention: 1, info: 0, unread: 2, total: 2 })
  })
})
