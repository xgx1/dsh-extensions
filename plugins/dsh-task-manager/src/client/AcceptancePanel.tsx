/**
 * Dedicated Acceptance Panel for TaskPanel: full gate acceptance workbench
 * (for the 「等待验收」 filter view) and inline gate acceptance section inside
 * Task Detail so users can review delivery reports/evidence and accept or reject
 * gates directly from 任务清单 without switching to 项目编排图.
 */
import { useState } from 'react'
import type { ReactNode } from 'react'
import {
  apiJson,
  formatRelativeTime,
  gateReviewWindowLabel,
  isGateGoalAutoAccepted,
  lookupTranslation,
  nextEscalatedModel,
  shortModelName,
  shortPath,
  statusLabel,
  type AcceptanceState,
  type GateGoalState,
  type GuideLaunchResult,
  type LocaleId,
  type ManualAcceptanceGuide,
  type ModelRoutingConfig,
  type PendingAcceptanceGate,
  type TaskGateLink,
  type TaskRecord,
  type Translate,
} from './model.ts'
import { PSTOOL_DOC_START_CMD, extractDocPaths } from './doc-links.ts'

function openDocLabel(t: Translate): string {
  return t('manualGuideTitle') === '人工测试文档' ? '打开文档' : 'Open doc'
}

function openDocHint(t: Translate): string {
  return t('manualGuideTitle') === '人工测试文档'
    ? `文档链接由本机 pstool doc 服务提供；打不开请运行：${PSTOOL_DOC_START_CMD}`
    : `Doc links open in the local pstool doc service; if they fail run: ${PSTOOL_DOC_START_CMD}`
}

function gateStateLabel(t: Translate, state: GateGoalState): string {
  if (state === 'accepted') return t('gateAcceptedLabel')
  if (state === 'ready') return t('gateReadyLabel')
  if (state === 'rejected') return t('gateRejectedLabel')
  return t('gatePendingLabel')
}

function gateStatePillClass(state: GateGoalState): string {
  if (state === 'ready' || state === 'accepted') return 'dsh-taskm-pill is-await-accept'
  if (state === 'rejected') return 'dsh-taskm-pill is-warn'
  return 'dsh-taskm-pill'
}

function acceptanceStateLabel(t: Translate, state: AcceptanceState | undefined): string {
  if (state === 'running') return t('accStateRunning')
  if (state === 'ready-for-human') return t('accStateReadyForHuman')
  if (state === 'rejected') return t('accStateRejected')
  if (state === 'blocked') return t('accStateBlocked')
  return t('accStateIdle')
}

function acceptanceStatePillClass(state: AcceptanceState | undefined): string {
  if (state === 'ready-for-human') return 'dsh-taskm-pill is-await-accept'
  if (state === 'blocked' || state === 'rejected') return 'dsh-taskm-pill is-warn'
  return 'dsh-taskm-pill'
}

export interface ManualGuideViewProps {
  readonly guide: ManualAcceptanceGuide
  readonly project: string
  /** 验收圈文档用 gateId，批量验收通过的任务卡文档用 taskId。 */
  readonly gateId?: string
  readonly taskId?: string
  readonly t: Translate
  readonly renderMarkdown: (text: string) => ReactNode
}

/** 人工测试文档：先读什么/怎样算通过 → 一键启动 → 设备说明 → 功能点清单（怎么测 / 应该看到）。 */
export function ManualGuideView({ guide, project, gateId, taskId, t, renderMarkdown }: ManualGuideViewProps) {
  const [launching, setLaunching] = useState(false)
  const [launchResult, setLaunchResult] = useState<GuideLaunchResult | null>(null)
  const [launchError, setLaunchError] = useState<string | null>(null)

  const runLaunch = async (): Promise<void> => {
    setLaunching(true); setLaunchError(null); setLaunchResult(null)
    try {
      setLaunchResult(await apiJson<GuideLaunchResult>('/guide/launch', { method: 'POST', body: JSON.stringify({ project, gateId, taskId }) }))
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : String(err))
    } finally {
      setLaunching(false)
    }
  }

  const features = guide.features ?? []
  const launch = guide.launch ?? []
  const readingList = guide.readingList ?? []
  const passCriteria = guide.passCriteria ?? []
  const isLegacy = features.length === 0 && readingList.length === 0 && passCriteria.length === 0
  const showLaunchCard = isLegacy || launch.length > 0
  const hasChangedFiles = (guide.changedFiles ?? '').trim().length > 0
  const hasNotDone = (guide.notDone ?? '').trim().length > 0
  const showExtras = isLegacy || hasChangedFiles || hasNotDone

  return (
    <div className="dsh-taskm-guide-list">
      {(readingList.length > 0 || passCriteria.length > 0) ? (
        <div className="dsh-taskm-guide-card" data-guide-field="reviewBrief">
          {readingList.length > 0 ? (
            <div data-guide-field="readingList">
              <h4 className="dsh-taskm-section-title">{t('guideReadingList')}</h4>
              <div className="dsh-taskm-hint-inline" data-guide-doc-hint="">{openDocHint(t)}</div>
              <ol className="dsh-taskm-guide-reading">
                {readingList.map((item, i) => {
                  const docs = extractDocPaths(item.location, project)
                  return (
                    <li key={i} data-guide-reading-item={i}>
                      <strong>{item.title}</strong>
                      <code className="dsh-taskm-guide-location" data-guide-reading-location="">{item.location}</code>
                      {docs.length > 0 ? (
                        <div className="dsh-taskm-guide-docs" data-guide-doc-links="" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                          {docs.map((doc) => (
                            <a
                              key={doc.abs}
                              data-guide-doc-link={doc.abs}
                              href={doc.href}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="pstool doc 文档预览（127.0.0.1:10011）"
                              style={{ color: 'var(--dsw-alias-link, var(--tm-accent))', textDecoration: 'underline' }}
                            >{openDocLabel(t) + ': ' + doc.name}</a>
                          ))}
                        </div>
                      ) : null}
                      <div className="dsh-taskm-guide-focus" data-guide-reading-focus="">{renderMarkdown(item.focus)}</div>
                    </li>
                  )
                })}
              </ol>
            </div>
          ) : null}
          {passCriteria.length > 0 ? (
            <div data-guide-field="passCriteria">
              <h4 className="dsh-taskm-section-title">{t('guidePassCriteria')}</h4>
              <div className="dsh-taskm-hint-inline">{t('guidePassHint')}</div>
              <ol className="dsh-taskm-guide-criteria">
                {passCriteria.map((criterion, i) => (
                  <li key={i} data-guide-pass-criterion={i}>{renderMarkdown(criterion)}</li>
                ))}
              </ol>
            </div>
          ) : null}
        </div>
      ) : null}
      {showLaunchCard ? (
        <div className="dsh-taskm-guide-card" data-guide-field="launch">
          <div className="dsh-taskm-actions">
            <button
              type="button"
              data-guide-launch=""
              className="dsh-taskm-btn dsh-taskm-btn-primary"
              disabled={launching || launch.length === 0}
              onClick={() => { void runLaunch() }}
            >
              {launching ? t('guideLaunching') : t('guideLaunch')}
            </button>
            {launch.length === 0 ? (
              <span className="dsh-taskm-hint-inline" data-guide-legacy={isLegacy ? '' : undefined}>
                {isLegacy ? t('guideLegacyHint') : t('guideLaunchNone')}
              </span>
            ) : null}
          </div>
          {launch.length > 0 ? (
            <ol className="dsh-taskm-guide-cmds">
              {launch.map((cmd, i) => <li key={i}><code>{cmd}</code></li>)}
            </ol>
          ) : null}
          {launchError ? <div className="dsh-taskm-banner is-error" role="alert">{launchError}</div> : null}
          {launchResult ? <pre className="dsh-taskm-guide-output" data-guide-launch-output={launchResult.ok ? 'ok' : 'failed'}>{launchResult.output}</pre> : null}
        </div>
      ) : null}
      {guide.deviceNotes ? (
        <div className="dsh-taskm-guide-card" data-guide-field="deviceNotes">
          <h4 className="dsh-taskm-section-title">{t('guideDeviceNotes')}</h4>
          {renderMarkdown(guide.deviceNotes)}
        </div>
      ) : null}
      {features.map((f, i) => (
        <div key={i} className="dsh-taskm-guide-card" data-guide-feature={i}>
          <strong>{f.name}</strong>
          <div data-guide-field="howToTest"><span className="dsh-taskm-guide-label">{t('guideHowToTest')}</span>{renderMarkdown(f.howToTest)}</div>
          <div data-guide-field="expected"><span className="dsh-taskm-guide-label">{t('guideExpected')}</span>{renderMarkdown(f.expected)}</div>
        </div>
      ))}
      {isLegacy && guide.userSteps ? (
        <div className="dsh-taskm-guide-card" data-guide-field="userSteps">
          <h4 className="dsh-taskm-section-title">{t('guideFeatures')}</h4>
          {renderMarkdown(guide.userSteps)}
        </div>
      ) : null}
      {showExtras ? (
        <details className="dsh-taskm-report-history" data-guide-extra="">
          <summary>{t('guideExtraToggle')}</summary>
          {isLegacy && guide.startup ? <div className="dsh-taskm-guide-card" data-guide-field="startup"><h4 className="dsh-taskm-section-title">{t('guideStartup')}</h4>{renderMarkdown(guide.startup)}</div> : null}
          {isLegacy && guide.runningServices ? <div className="dsh-taskm-guide-card" data-guide-field="runningServices"><h4 className="dsh-taskm-section-title">{t('guideRunningServices')}</h4>{renderMarkdown(guide.runningServices)}</div> : null}
          {isLegacy && guide.restartGuide ? <div className="dsh-taskm-guide-card" data-guide-field="restartGuide"><h4 className="dsh-taskm-section-title">{t('guideRestartGuide')}</h4>{renderMarkdown(guide.restartGuide)}</div> : null}
          {hasChangedFiles ? <div className="dsh-taskm-guide-card" data-guide-field="changedFiles"><h4 className="dsh-taskm-section-title">{t('guideChangedFiles')}</h4>{renderMarkdown(guide.changedFiles)}</div> : null}
          {hasNotDone ? <div className="dsh-taskm-guide-card" data-guide-field="notDone"><h4 className="dsh-taskm-section-title">{t('guideNotDone')}</h4>{renderMarkdown(guide.notDone)}</div> : null}
        </details>
      ) : null}
    </div>
  )
}

export interface GateAcceptanceDetailProps {
  readonly item: PendingAcceptanceGate
  readonly routing: ModelRoutingConfig
  readonly localeId: LocaleId
  readonly busy: string | null
  readonly error: string | null
  readonly notice: string | null
  readonly onDismissNotice: () => void
  readonly onAcceptGate: (project: string, gateId: string, goalId?: string) => Promise<boolean>
  readonly onRejectGoal: (project: string, gateId: string, goalId: string, note: string) => Promise<boolean>
  readonly onRerunAcceptance?: (project: string, gateId: string) => Promise<boolean>
  readonly onSkipAcceptance?: (project: string, gateId: string) => Promise<boolean>
  readonly onSelectTask: (taskId: string) => void
  readonly onOpenSession: (sessionId: string) => void
  readonly onOpenGraph: (project: string) => void
  readonly renderMarkdown: (text: string) => ReactNode
}

export function GateAcceptanceDetail(props: GateAcceptanceDetailProps) {
  const {
    item, routing, localeId, busy, error, notice, onDismissNotice,
    onAcceptGate, onRejectGoal, onRerunAcceptance, onSkipAcceptance, onSelectTask, onOpenSession, onOpenGraph, renderMarkdown,
  } = props
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const [rejectGoalId, setRejectGoalId] = useState<string | null>(null)
  const [rejectDrafts, setRejectDrafts] = useState<Record<string, string>>({})
  const ladder = routing.escalationLadder

  return (
    <div className="dsh-taskm-acceptance-panel" data-acceptance-panel={item.gate.id}>
      <div className="dsh-taskm-detail-head">
        <div className="dsh-taskm-meta-row">
          <span className="dsh-taskm-badge" data-status="done">{t('acceptancePanelTitle')}</span>
          <span className={item.gate.blocking ? 'dsh-taskm-pill is-warn' : 'dsh-taskm-pill'}>
            {item.gate.blocking ? t('gateHard') : t('gateSoft')}
          </span>
          <span className="dsh-taskm-pill is-await-accept" data-acceptance-ready-count={item.readyGoalIds.length}>
            {`${t('gateReadyPrefix')} ${item.readyGoalIds.length}/${item.gate.goalIds.length}`}
          </span>
          {item.gate.acceptanceState && item.gate.acceptanceState !== 'idle' ? (
            <span className={acceptanceStatePillClass(item.gate.acceptanceState)} data-acceptance-phase={item.gate.acceptanceState}>
              {acceptanceStateLabel(t, item.gate.acceptanceState)}
            </span>
          ) : null}
          {item.gate.safetySensitive ? (
            <span className="dsh-taskm-pill is-warn" data-gate-safety-sensitive="true">{t('gateSafetySensitive')}</span>
          ) : null}
          {item.gate.autoAccept === false ? (
            <span className="dsh-taskm-pill" data-gate-auto-accept="off">{t('gateManualAccept')}</span>
          ) : null}
          {gateReviewWindowLabel(t, item.gate) !== undefined ? (
            <span className="dsh-taskm-pill is-await-accept" data-gate-review-window="">{gateReviewWindowLabel(t, item.gate)}</span>
          ) : null}
          {item.gate.acceptanceModel ? (
            <span className="dsh-taskm-pill" title={item.gate.acceptanceModel}>{shortModelName(item.gate.acceptanceModel)}</span>
          ) : null}
          <span className="dsh-taskm-pill">{shortPath(item.project)}</span>
        </div>
        <h2 className="dsh-taskm-detail-title">{item.gate.title}</h2>
        {item.gate.acceptanceLastNote ? (
          <div className="dsh-taskm-hint-inline" data-acceptance-note="">{item.gate.acceptanceLastNote}</div>
        ) : null}
        <div className="dsh-taskm-actions">
          {item.readyGoalIds.length > 0 ? (
            <button
              type="button"
              data-acceptance-accept-all=""
              className="dsh-taskm-btn dsh-taskm-btn-success"
              disabled={busy !== null}
              onClick={() => { void onAcceptGate(item.project, item.gate.id) }}
            >
              {`${t('acceptAllReady')} (${item.readyGoalIds.length})`}
            </button>
          ) : null}
          {item.gate.acceptanceSessionId ? (
            <button
              type="button"
              data-acceptance-open-session={item.gate.acceptanceSessionId}
              className="dsh-taskm-btn"
              onClick={() => onOpenSession(item.gate.acceptanceSessionId!)}
            >
              {t('openAcceptance')}
            </button>
          ) : null}
          {onRerunAcceptance ? (
            <button
              type="button"
              data-acceptance-rerun=""
              className="dsh-taskm-btn"
              disabled={busy !== null}
              onClick={() => { void onRerunAcceptance(item.project, item.gate.id) }}
            >
              {t('rerunAcceptance')}
            </button>
          ) : null}
          {onSkipAcceptance && (item.gate.acceptanceState === 'running' || item.gate.acceptanceState === 'blocked') ? (
            <button
              type="button"
              data-acceptance-skip=""
              className="dsh-taskm-btn"
              disabled={busy !== null}
              onClick={() => { void onSkipAcceptance(item.project, item.gate.id) }}
            >
              {t('skipAcceptance')}
            </button>
          ) : null}
          <button
            type="button"
            data-acceptance-open-graph=""
            className="dsh-taskm-btn"
            onClick={() => onOpenGraph(item.project)}
          >
            {t('openInGraph')}
          </button>
        </div>
      </div>

      {error ? <div className="dsh-taskm-banner is-error" role="alert">{error}</div> : null}
      {notice ? (
        <div className="dsh-taskm-banner is-notice" role="status">
          <span className="dsh-taskm-banner-text">{notice}</span>
          <button type="button" className="dsh-taskm-btn" onClick={onDismissNotice}>{t('close')}</button>
        </div>
      ) : null}

      {item.gate.manualGuide ? (
        <section className="dsh-taskm-section dsh-taskm-guide" data-manual-guide="true">
          <div className="dsh-taskm-meta-row">
            <h3 className="dsh-taskm-section-title">{t('manualGuideTitle')}</h3>
            <span className="dsh-taskm-meta">{formatRelativeTime(item.gate.manualGuide.updatedAt, localeId)}</span>
          </div>
          <ManualGuideView guide={item.gate.manualGuide} project={item.project} gateId={item.gate.id} t={t} renderMarkdown={renderMarkdown} />
        </section>
      ) : null}

      {(item.gate.riskNotes?.length ?? 0) > 0 ? (
        <section className="dsh-taskm-section" data-gate-risk-notes="">
          <h3 className="dsh-taskm-section-title">{`${t('gateRiskNotesTitle')} (${item.gate.riskNotes!.length})`}</h3>
          <ul className="dsh-taskm-evidence">
            {item.gate.riskNotes!.map((note, idx) => <li key={idx}>{note}</li>)}
          </ul>
        </section>
      ) : null}

      <div className="dsh-taskm-acceptance-goals">
        <h3 className="dsh-taskm-section-title">{t('gateGoalsTitle')}</h3>
        {item.goals.length === 0 ? (
          <div className="dsh-taskm-hint-inline">{t('gateNoGoals')}</div>
        ) : (
          item.goals.map((g) => {
            const firstTask = g.tasks[0]
            const nextModel = firstTask ? nextEscalatedModel(firstTask, ladder) : ladder[1] ?? ladder[0]
            const isReady = g.state === 'ready'
            const isAccepted = g.state === 'accepted'
            return (
              <div key={g.goalId} className="dsh-taskm-section" data-acceptance-goal={g.goalId} data-acceptance-state={g.state}>
                <div className="dsh-taskm-meta-row">
                  <strong>{g.goalTitle}</strong>
                  <span className={gateStatePillClass(g.state)}>{gateStateLabel(t, g.state)}</span>
                  {isGateGoalAutoAccepted(item.gate, g.goalId) ? (
                    <span className="dsh-taskm-pill is-await-accept" data-gate-auto-accepted={g.goalId}>{t('gateAutoAcceptedTag')}</span>
                  ) : null}
                  {g.batch ? <span className="dsh-taskm-pill">{g.batch}</span> : null}
                  {g.primaryModel ? <span className="dsh-taskm-pill" title={g.primaryModel}>{shortModelName(g.primaryModel)}</span> : null}
                </div>
                {g.decisionNote ? <div className="dsh-taskm-hint-inline">{g.decisionNote}</div> : null}
                <div className="dsh-taskm-actions">
                  {isReady ? (
                    <button
                      type="button"
                      data-acceptance-accept-goal={g.goalId}
                      className="dsh-taskm-btn dsh-taskm-btn-primary"
                      disabled={busy !== null}
                      onClick={() => { void onAcceptGate(item.project, item.gate.id, g.goalId) }}
                    >
                      {t('acceptGoal')}
                    </button>
                  ) : null}
                  {(isReady || isAccepted) ? (
                    <button
                      type="button"
                      data-acceptance-reject-toggle={g.goalId}
                      className="dsh-taskm-btn dsh-taskm-btn-danger"
                      disabled={busy !== null}
                      onClick={() => setRejectGoalId((cur) => (cur === g.goalId ? null : g.goalId))}
                    >
                      {t('rejectGoal')}
                    </button>
                  ) : null}
                  {g.primaryExecSessionId ? (
                    <button type="button" className="dsh-taskm-btn" onClick={() => onOpenSession(g.primaryExecSessionId!)}>
                      {t('openExec')}
                    </button>
                  ) : null}
                </div>

                {rejectGoalId === g.goalId ? (
                  <div className="dsh-taskm-field" data-acceptance-reject-box={g.goalId}>
                    {nextModel ? <span className="dsh-taskm-hint-inline">{`${t('nextModelHint')}：${nextModel}`}</span> : null}
                    <textarea
                      className="dsh-taskm-textarea"
                      rows={3}
                      data-acceptance-reject-input={g.goalId}
                      value={rejectDrafts[g.goalId] ?? ''}
                      placeholder={t('rejectPlaceholder')}
                      onChange={(e) => setRejectDrafts((prev) => ({ ...prev, [g.goalId]: e.target.value }))}
                    />
                    <div className="dsh-taskm-actions">
                      <button
                        type="button"
                        data-acceptance-reject-submit={g.goalId}
                        className="dsh-taskm-btn dsh-taskm-btn-danger"
                        disabled={busy !== null || !(rejectDrafts[g.goalId] ?? '').trim()}
                        onClick={async () => {
                          const note = (rejectDrafts[g.goalId] ?? '').trim()
                          if (!note) return
                          const ok = await onRejectGoal(item.project, item.gate.id, g.goalId, note)
                          if (ok) {
                            setRejectDrafts((prev) => ({ ...prev, [g.goalId]: '' }))
                            setRejectGoalId(null)
                          }
                        }}
                      >
                        {t('submitReject')}
                      </button>
                      <button type="button" className="dsh-taskm-btn" onClick={() => setRejectGoalId(null)}>{t('cancel')}</button>
                    </div>
                  </div>
                ) : null}

                {g.tasks.length > 0 ? (
                  <div className="dsh-taskm-acceptance-tasks">
                    {g.tasks.map((tk) => {
                      const reports = tk.reports && tk.reports.length > 0 ? tk.reports : (tk.report ? [tk.report] : [])
                      const latest = reports.length > 0 ? reports[reports.length - 1]! : undefined
                      return (
                        <div key={tk.id} className="dsh-taskm-q-card" data-acceptance-task={tk.id}>
                          <div className="dsh-taskm-meta-row">
                            <span className="dsh-taskm-badge" data-status={tk.status}>{statusLabel(t, tk.status)}</span>
                            <strong>{tk.title}</strong>
                            {tk.model ? <span className="dsh-taskm-pill" title={tk.model}>{shortModelName(tk.model)}</span> : null}
                            {latest ? <span className="dsh-taskm-meta">{formatRelativeTime(latest.at, localeId)}</span> : null}
                          </div>
                          <div className="dsh-taskm-actions">
                            <button type="button" data-acceptance-open-task={tk.id} className="dsh-taskm-btn" onClick={() => onSelectTask(tk.id)}>
                              {t('viewTaskDetail')}
                            </button>
                            {tk.execSessionId ? (
                              <button type="button" className="dsh-taskm-btn" onClick={() => onOpenSession(tk.execSessionId!)}>
                                {t('openExec')}
                              </button>
                            ) : null}
                            {tk.testSessionId ? (
                              <button type="button" className="dsh-taskm-btn" onClick={() => onOpenSession(tk.testSessionId!)}>
                                {t('openTest')}
                              </button>
                            ) : null}
                          </div>
                          {latest ? (
                            isReady && !item.gate.manualGuide ? (
                              <div className="dsh-taskm-acceptance-report" data-acceptance-report={tk.id}>
                                {renderMarkdown(latest.text)}
                                {latest.evidence && latest.evidence.length > 0 ? (
                                  <ul className="dsh-taskm-evidence">
                                    {latest.evidence.map((ev, idx) => <li key={idx}>{ev}</li>)}
                                  </ul>
                                ) : null}
                              </div>
                            ) : (
                              <details className="dsh-taskm-report-history" data-acceptance-dev-reports="">
                                <summary>{item.gate.manualGuide ? t('devTestReportsToggle') : t('reportTitle')}</summary>
                                <div className="dsh-taskm-acceptance-report" data-acceptance-report={tk.id}>{renderMarkdown(latest.text)}</div>
                              </details>
                            )
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="dsh-taskm-hint-inline">{t('goalNoTasks')}</div>
                )}
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

export interface TaskGateAcceptanceSectionProps {
  readonly task: TaskRecord
  readonly linkedGates: readonly TaskGateLink[]
  readonly routing: ModelRoutingConfig
  readonly localeId: LocaleId
  readonly busy: string | null
  readonly onAcceptGate: (project: string, gateId: string, goalId: string) => Promise<boolean>
  readonly onRejectGoal: (project: string, gateId: string, goalId: string, note: string) => Promise<boolean>
  readonly onOpenGatePanel: (gateKey: string) => void
}

export function TaskGateAcceptanceSection(props: TaskGateAcceptanceSectionProps) {
  const { task, linkedGates, routing, localeId, busy, onAcceptGate, onRejectGoal, onOpenGatePanel } = props
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const [rejectGateId, setRejectGateId] = useState<string | null>(null)
  const [rejectDrafts, setRejectDrafts] = useState<Record<string, string>>({})
  if (linkedGates.length === 0) return null

  const nextModel = nextEscalatedModel(task, routing.escalationLadder)
  const goalTitle = linkedGates[0]!.goalTitle

  return (
    <div className="dsh-taskm-section" data-task-acceptance-panel="true">
      <div className="dsh-taskm-meta-row">
        <h3 className="dsh-taskm-section-title">{t('taskGatesSectionTitle')}</h3>
        <span className="dsh-taskm-pill">{goalTitle}</span>
      </div>
      {linkedGates.map((link) => {
        const isReady = link.state === 'ready'
        const isAccepted = link.state === 'accepted'
        return (
          <div key={link.key} className="dsh-taskm-q-card" data-task-gate-row={link.gate.id} data-task-gate-state={link.state}>
            <div className="dsh-taskm-meta-row">
              <strong>{link.gate.title}</strong>
              <span className={link.gate.blocking ? 'dsh-taskm-pill is-warn' : 'dsh-taskm-pill'}>
                {link.gate.blocking ? t('gateHard') : t('gateSoft')}
              </span>
              <span className={gateStatePillClass(link.state)}>{gateStateLabel(t, link.state)}</span>
              {link.gate.acceptanceState && link.gate.acceptanceState !== 'idle' ? (
                <span className={acceptanceStatePillClass(link.gate.acceptanceState)} data-task-gate-acc-state={link.gate.acceptanceState}>
                  {acceptanceStateLabel(t, link.gate.acceptanceState)}
                </span>
              ) : null}
              {link.gate.safetySensitive ? (
                <span className="dsh-taskm-pill is-warn" data-task-gate-safety-sensitive="true">{t('gateSafetySensitive')}</span>
              ) : null}
              {isGateGoalAutoAccepted(link.gate, link.goalId) ? (
                <span className="dsh-taskm-pill is-await-accept" data-task-gate-auto-accepted={link.goalId}>{t('gateAutoAcceptedTag')}</span>
              ) : null}
              {gateReviewWindowLabel(t, link.gate) !== undefined ? (
                <span className="dsh-taskm-pill" data-task-gate-review-window="">{gateReviewWindowLabel(t, link.gate)}</span>
              ) : null}
            </div>
            {link.decisionNote ? <div className="dsh-taskm-hint-inline">{link.decisionNote}</div> : null}
            {(link.gate.riskNotes?.length ?? 0) > 0 ? (
              <ul className="dsh-taskm-evidence" data-task-gate-risk-notes="">
                {link.gate.riskNotes!.map((note, idx) => <li key={idx}>{note}</li>)}
              </ul>
            ) : null}
            <div className="dsh-taskm-actions">
              {isReady ? (
                <button
                  type="button"
                  data-task-gate-accept={link.gate.id}
                  className="dsh-taskm-btn dsh-taskm-btn-success"
                  disabled={busy !== null}
                  onClick={() => { void onAcceptGate(link.project, link.gate.id, link.goalId) }}
                >
                  {t('acceptGoal')}
                </button>
              ) : null}
              {(isReady || isAccepted) ? (
                <button
                  type="button"
                  data-task-gate-reject-toggle={link.gate.id}
                  className="dsh-taskm-btn dsh-taskm-btn-danger"
                  disabled={busy !== null}
                  onClick={() => setRejectGateId((cur) => (cur === link.gate.id ? null : link.gate.id))}
                >
                  {t('rejectGoal')}
                </button>
              ) : null}
              {isReady ? (
                <button
                  type="button"
                  data-task-gate-open-panel={link.gate.id}
                  className="dsh-taskm-btn"
                  onClick={() => onOpenGatePanel(link.key)}
                >
                  {t('acceptancePanelTitle')}
                </button>
              ) : null}
            </div>
            {rejectGateId === link.gate.id ? (
              <div className="dsh-taskm-field" data-task-gate-reject-box={link.gate.id}>
                {nextModel ? <span className="dsh-taskm-hint-inline">{`${t('nextModelHint')}：${nextModel}`}</span> : null}
                <textarea
                  className="dsh-taskm-textarea"
                  rows={3}
                  data-task-gate-reject-input={link.gate.id}
                  value={rejectDrafts[link.gate.id] ?? ''}
                  placeholder={t('rejectPlaceholder')}
                  onChange={(e) => setRejectDrafts((prev) => ({ ...prev, [link.gate.id]: e.target.value }))}
                />
                <div className="dsh-taskm-actions">
                  <button
                    type="button"
                    data-task-gate-reject-submit={link.gate.id}
                    className="dsh-taskm-btn dsh-taskm-btn-danger"
                    disabled={busy !== null || !(rejectDrafts[link.gate.id] ?? '').trim()}
                    onClick={async () => {
                      const note = (rejectDrafts[link.gate.id] ?? '').trim()
                      if (!note) return
                      const ok = await onRejectGoal(link.project, link.gate.id, link.goalId, note)
                      if (ok) {
                        setRejectDrafts((prev) => ({ ...prev, [link.gate.id]: '' }))
                        setRejectGateId(null)
                      }
                    }}
                  >
                    {t('submitReject')}
                  </button>
                  <button type="button" className="dsh-taskm-btn" onClick={() => setRejectGateId(null)}>{t('cancel')}</button>
                </div>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
