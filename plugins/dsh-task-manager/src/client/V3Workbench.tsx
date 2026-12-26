/**
 * Schema v3 Unified Workbench components:
 * - ProjectMasterControlBar (owner session + rollover, 3-state mode capsule, pending decisions badge, scoped reader font size)
 * - PendingDecisionsSection (4-column table + confirm all / submit & wake owner main session)
 * - AcceptanceWorkbenchView (4-slot batch AI acceptance, ☑ OK human checklist, Worktree git merge-tree preview & human one-click merge)
 * - StuckAlertBanner & PauseSourceBanner
 */
import { useState } from 'react'
import { ManualGuideView } from './AcceptancePanel.tsx'
import {
  apiJson, formatRelativeTime, lookupTranslation, shortPath,
  type AcceptanceBatchRecord, type AutoDecision, type LocaleId, type MergeExecuteResult, type MergePreviewResult,
  type OwnerSessionRecord, type PendingDecision, type StructureReviewReport,
  type SystemModeView, type TaskRecord, type Translate,
} from './model.ts'

export const READER_FONT_SIZES = [14, 16, 18, 20] as const
export type ReaderFontSize = (typeof READER_FONT_SIZES)[number]

export function ProjectMasterControlBar({
  localeId, project, ownerSession, systemMode, pendingDecisionCount,
  readerFontSize, busy, onCycleMode, onToggleAutoTs, onRolloverOwner,
  onOpenSession, onJumpDecisions, onReaderFontChange, onStructureReview,
}: {
  localeId: LocaleId
  project: string
  ownerSession?: OwnerSessionRecord
  systemMode?: SystemModeView
  pendingDecisionCount: number
  readerFontSize: ReaderFontSize
  busy: string | null
  onCycleMode: () => void
  onToggleAutoTs: () => void
  onRolloverOwner: (project: string) => void
  onOpenSession: (sessionId: string) => void
  onJumpDecisions: () => void
  onReaderFontChange: (size: ReaderFontSize) => void
  onStructureReview: (project: string) => void
}) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const mode = systemMode?.mode ?? 'auto_by_time'
  const eff = systemMode?.effectiveMode ?? 'manual'
  const modeIcon = mode === 'locked_manual' ? '✋' : mode === 'locked_auto' ? '⚡' : '🤖'
  const modeLabel = systemMode?.label ?? (eff === 'manual' ? '自动时段(人工)' : '自动时段(自动)')

  return (
    <div className="dsh-taskm-masterbar" data-master-bar="">
      <div className="dsh-taskm-master-left">
        <button
          type="button"
          data-mode-capsule={mode}
          data-effective-mode={eff}
          className={`dsh-taskm-mode-capsule is-${mode} eff-${eff}`}
          disabled={busy !== null}
          title={t('modeCycleHint')}
          onClick={onCycleMode}
        >
          <span aria-hidden="true">{modeIcon}</span>
          <span>{modeLabel}</span>
        </button>

        {pendingDecisionCount > 0 ? (
          <button
            type="button"
            data-pending-decisions-badge={pendingDecisionCount}
            className="dsh-taskm-btn dsh-taskm-decision-badge"
            onClick={onJumpDecisions}
          >
            <span className="dsh-taskm-red-dot" aria-hidden="true" />
            <span>{`${t('pendingDecisionsTitle')} (${pendingDecisionCount})`}</span>
          </button>
        ) : null}

        {ownerSession ? (
          <span className="dsh-taskm-owner-chip" data-owner-session={ownerSession.sessionId}>
            <button type="button" className="dsh-taskm-btn" onClick={() => onOpenSession(ownerSession.sessionId)}>
              {`${t('masterOwner')}: ${shortPath(ownerSession.project)} (R${ownerSession.rolloverCount})`}
            </button>
            <button
              type="button"
              data-owner-rollover=""
              className="dsh-taskm-btn"
              disabled={busy !== null}
              onClick={() => onRolloverOwner(ownerSession.project)}
            >
              {t('masterRollover')}
            </button>
          </span>
        ) : null}

        {project ? (
          <button
            type="button"
            data-structure-review-btn=""
            className="dsh-taskm-btn"
            disabled={busy !== null}
            onClick={() => onStructureReview(project)}
          >
            {t('masterStructureReview')}
          </button>
        ) : null}
      </div>

      <div className="dsh-taskm-master-right">
        <button
          type="button"
          data-auto-ts-toggle={systemMode?.autoTsEnabled ? 'on' : 'off'}
          className={systemMode?.autoTsEnabled ? 'dsh-taskm-btn dsh-taskm-btn-primary' : 'dsh-taskm-btn'}
          disabled={busy !== null}
          onClick={onToggleAutoTs}
        >
          {`auto-ts: ${systemMode?.autoTsEnabled ? 'ON' : 'OFF'}`}
        </button>
        <div className="dsh-taskm-font-switch" role="group" aria-label={t('readerFontLabel')} data-reader-font-control="">
          <span className="dsh-taskm-font-label">{t('readerFontLabel')}</span>
          {READER_FONT_SIZES.map((sz) => (
            <button
              key={sz}
              type="button"
              data-reader-font-size={sz}
              aria-pressed={readerFontSize === sz}
              className={readerFontSize === sz ? 'dsh-taskm-font-btn is-on' : 'dsh-taskm-font-btn'}
              onClick={() => onReaderFontChange(sz)}
            >
              {sz}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

export function PendingDecisionsSection({
  localeId, decisions, busy, onResolved,
}: {
  localeId: LocaleId
  decisions: readonly PendingDecision[]
  busy: string | null
  onResolved: (msg: string) => void
}) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const unresolved = decisions.filter((d) => d.status === 'pending' || d.status === 'auto_applied')
  if (unresolved.length === 0) return null

  const submitItems = async (items: Array<{ id: string; userAnswer?: string; confirmDefault?: boolean }>) => {
    setSubmitting(true)
    setErr(null)
    try {
      const res = await apiJson<{ ok: boolean; wokenProjects?: string[] }>('/decisions', {
        method: 'POST',
        body: JSON.stringify({ items }),
      })
      onResolved(`已回推 ${items.length} 条决策（唤醒主会话: ${(res.wokenProjects ?? []).length} 个项目）`)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="dsh-taskm-decisions" data-pending-decisions-table="" aria-label={t('pendingDecisionsTitle')}>
      <div className="dsh-taskm-decisions-head">
        <strong>{`${t('pendingDecisionsTitle')} (${unresolved.length})`}</strong>
        <div className="dsh-taskm-decisions-actions">
          <button
            type="button"
            data-decisions-confirm-all=""
            className="dsh-taskm-btn"
            disabled={submitting || busy !== null}
            onClick={() => {
              void submitItems(unresolved.map((d) => ({ id: d.id, confirmDefault: true })))
            }}
          >
            {t('decConfirmAll')}
          </button>
          <button
            type="button"
            data-decisions-submit=""
            className="dsh-taskm-btn dsh-taskm-btn-primary"
            disabled={submitting || busy !== null}
            onClick={() => {
              void submitItems(unresolved.map((d) => {
                const custom = (drafts[d.id] ?? '').trim()
                return custom ? { id: d.id, userAnswer: custom } : { id: d.id, confirmDefault: true }
              }))
            }}
          >
            {t('decSubmitWake')}
          </button>
        </div>
      </div>
      {err ? <div className="dsh-taskm-banner is-error" role="alert">{err}</div> : null}
      <div className="dsh-taskm-table-wrap">
        <table className="dsh-taskm-table">
          <thead>
            <tr>
              <th>{t('decColQuestion')}</th>
              <th>{t('decColPurpose')}</th>
              <th>{t('decColDefault')}</th>
              <th>{t('decColAnswer')}</th>
            </tr>
          </thead>
          <tbody>
            {unresolved.map((d) => (
              <tr key={d.id} data-decision-row={d.id}>
                <td>
                  <div>{d.question}</div>
                  <div className="dsh-taskm-row-meta">
                    <span className={`dsh-taskm-pill ${d.riskLevel === 'high' || d.riskLevel === 'destructive' ? 'is-warn' : ''}`}>{d.riskLevel}</span>
                    <span className="dsh-taskm-pill">{d.autoApplied ? t('autoDecisionReviewable') : t('pendingHumanTag')}</span>
                  </div>
                </td>
                <td>{d.purpose}</td>
                <td><code>{d.recommendedDefault}</code></td>
                <td>
                  <input
                    className="dsh-taskm-input"
                    data-decision-input={d.id}
                    placeholder={d.recommendedDefault}
                    value={drafts[d.id] ?? ''}
                    onChange={(e) => setDrafts((prev) => ({ ...prev, [d.id]: e.target.value }))}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

export function DecisionsAuditSection({
  localeId, decisions,
}: {
  localeId: LocaleId
  decisions: readonly AutoDecision[]
}) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  if (decisions.length === 0) return null
  const sorted = [...decisions].sort((a, b) => b.at - a.at)
  return (
    <section className="dsh-taskm-section" data-decisions-audit="" aria-label={t('decisionAuditTitle')}>
      <h3 className="dsh-taskm-section-title">{`${t('decisionAuditTitle')} (${sorted.length})`}</h3>
      <div className="dsh-taskm-audit-list">
        {sorted.map((d) => (
          <div key={d.id} className="dsh-taskm-q-card" data-audit-row={d.id} data-audit-action={d.action}>
            <div className="dsh-taskm-meta-row">
              <span className="dsh-taskm-pill" data-audit-source={d.source}>{d.source}</span>
              <span className="dsh-taskm-pill" data-audit-action-pill="">{d.action}</span>
              {d.safetyLevel ? (
                <span className={`dsh-taskm-pill ${d.safetyLevel === 'l2_restricted' || d.safetyLevel === 'l3_destructive' ? 'is-warn' : ''}`} data-audit-safety={d.safetyLevel}>{d.safetyLevel}</span>
              ) : null}
              {d.actor ? <span className="dsh-taskm-pill">{`${t('auditActorLabel')}: ${d.actor}`}</span> : null}
              <span className="dsh-taskm-meta">{formatRelativeTime(d.at, localeId)}</span>
            </div>
            <div className="dsh-taskm-content">{d.detail}</div>
          </div>
        ))}
      </div>
    </section>
  )
}

export function AcceptanceWorkbenchView({
  localeId, tasks, batches, systemMode, projectFilter, structureReview,
  onRefresh, onOpenSession, onSelectTask, onNotice,
}: {
  localeId: LocaleId
  tasks: readonly TaskRecord[]
  batches: readonly AcceptanceBatchRecord[]
  systemMode?: SystemModeView
  projectFilter: string
  structureReview?: StructureReviewReport | null
  onRefresh: () => void
  onOpenSession: (id: string) => void
  onSelectTask: (id: string) => void
  onNotice: (text: string, isError?: boolean) => void
}) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [rejectDrafts, setRejectDrafts] = useState<Record<string, string>>({})
  const [previews, setPreviews] = useState<Record<string, MergePreviewResult>>({})

  const scopedTasks = projectFilter ? tasks.filter((x) => x.project === projectFilter) : tasks
  const waitingAi = scopedTasks.filter((x) => !x.lockedDone && x.workflowStage === 'waiting_ai_acceptance')
  const unmerged = scopedTasks.filter((x) => !x.lockedDone && (x.verifiedUnmerged || x.workflowStage === 'verified_unmerged') && Boolean(x.worktreeBranch))
  const checklist = scopedTasks.filter((x) => !x.lockedDone && (x.workflowStage === 'waiting_human_acceptance' || x.workflowStage === 'verified_unmerged' || (x.status === 'done' && !x.acknowledged)))
  const lockedTasks = scopedTasks.filter((x) => Boolean(x.lockedDone)).slice(0, 12)
  const slots = systemMode?.acceptanceSlots ?? [7, 11, 14, 19]

  const triggerBatch = async () => {
    setBusyId('trigger-batch')
    try {
      const res = await apiJson<{ batches?: AcceptanceBatchRecord[] }>('/acceptance/batch', {
        method: 'POST',
        body: JSON.stringify({ action: 'trigger', ...(projectFilter ? { project: projectFilter } : {}) }),
      })
      onNotice(`已触发批量 AI 验收：启动 ${(res.batches ?? []).length} 个项目批次`)
      onRefresh()
    } catch (e) {
      onNotice(e instanceof Error ? e.message : String(e), true)
    } finally {
      setBusyId(null)
    }
  }

  const checkoff = async (taskId: string) => {
    setBusyId(`checkoff:${taskId}`)
    try {
      await apiJson('/acceptance/batch', {
        method: 'POST',
        body: JSON.stringify({ action: 'human_checkoff', taskId }),
      })
      onNotice('已人工勾选确认完成，任务终态已物理锁死 (locked_done)')
      onRefresh()
    } catch (e) {
      onNotice(e instanceof Error ? e.message : String(e), true)
    } finally {
      setBusyId(null)
    }
  }

  const rejectTask = async (taskId: string) => {
    const reason = (rejectDrafts[taskId] ?? '').trim() || '人工验收打回请修复'
    setBusyId(`reject:${taskId}`)
    try {
      await apiJson('/acceptance/batch', {
        method: 'POST',
        body: JSON.stringify({ action: 'human_reject', taskId, reason }),
      })
      onNotice('已打回对应 dev-tk 子代理原地续修，并级联暂停未完成下游')
      onRefresh()
    } catch (e) {
      onNotice(e instanceof Error ? e.message : String(e), true)
    } finally {
      setBusyId(null)
    }
  }

  const createRework = async (taskId: string) => {
    const reason = (rejectDrafts[taskId] ?? '').trim() || '基于已锁死终态任务的后续迭代/返工'
    setBusyId(`rework:${taskId}`)
    try {
      await apiJson('/acceptance/batch', {
        method: 'POST',
        body: JSON.stringify({ action: 'create_rework', taskId, reason }),
      })
      onNotice('已创建关联 rework_of 返工任务卡')
      onRefresh()
    } catch (e) {
      onNotice(e instanceof Error ? e.message : String(e), true)
    } finally {
      setBusyId(null)
    }
  }

  const previewMerge = async (taskId: string) => {
    setBusyId(`preview:${taskId}`)
    try {
      const prev = await apiJson<MergePreviewResult>('/worktree/merge-preview', {
        method: 'POST',
        body: JSON.stringify({ taskId }),
      })
      setPreviews((p) => ({ ...p, [taskId]: prev }))
    } catch (e) {
      onNotice(e instanceof Error ? e.message : String(e), true)
    } finally {
      setBusyId(null)
    }
  }

  const executeHumanMerge = async (taskId: string) => {
    setBusyId(`merge:${taskId}`)
    try {
      const res = await apiJson<MergeExecuteResult>('/worktree/merge', {
        method: 'POST',
        body: JSON.stringify({ taskId }),
      })
      onNotice(res.message)
      setPreviews((p) => { const next = { ...p }; delete next[taskId]; return next })
      onRefresh()
    } catch (e) {
      onNotice(e instanceof Error ? e.message : String(e), true)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="dsh-taskm-workbench dsh-taskm-reader" data-acceptance-workbench="">
      <section className="dsh-taskm-wb-card">
        <div className="dsh-taskm-wb-head">
          <strong>{t('batchSlotsTitle')}</strong>
          <div className="dsh-taskm-slots">
            {slots.map((h) => (
              <span key={h} className={systemMode?.nextAcceptanceSlot === h ? 'dsh-taskm-pill is-await-accept' : 'dsh-taskm-pill'}>
                {`${String(h).padStart(2, '0')}:00`}
              </span>
            ))}
            <button
              type="button"
              data-trigger-batch-acceptance=""
              className="dsh-taskm-btn dsh-taskm-btn-primary"
              disabled={busyId !== null}
              onClick={() => { void triggerBatch() }}
            >
              {`${t('batchTriggerBtn')} (${waitingAi.length})`}
            </button>
          </div>
        </div>
        {batches.length > 0 ? (
          <div className="dsh-taskm-batch-list">
            {batches.slice(0, 6).map((b) => (
              <div key={b.id} className="dsh-taskm-batch-row">
                <span>{`${String(b.slotHour).padStart(2, '0')}:00 · ${shortPath(b.project)}`}</span>
                <span className="dsh-taskm-pill">{`${b.status} · 通过 ${b.passedIds.length}/${b.taskIds.length}`}</span>
                {b.acceptanceSessionId ? (
                  <button type="button" className="dsh-taskm-btn" onClick={() => onOpenSession(b.acceptanceSessionId!)}>会话</button>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {structureReview ? (
        <section className="dsh-taskm-wb-card" data-structure-review-card="">
          <strong>{`结构审视 · ${shortPath(structureReview.project)}`}</strong>
          <div className="dsh-taskm-row-meta">
            <span className="dsh-taskm-pill">{`总任务 ${structureReview.totalTasks}`}</span>
            <span className="dsh-taskm-pill">{`最长依赖链 ${structureReview.maxChainDepth}`}</span>
            <span className="dsh-taskm-pill">{`未归组 ${structureReview.ungroupedTasks}`}</span>
            <span className="dsh-taskm-pill">{`未合入 ${structureReview.verifiedUnmergedTasks}`}</span>
          </div>
          <ul>
            {structureReview.recommendations.map((r, i) => <li key={i}>{r}</li>)}
          </ul>
        </section>
      ) : null}

      {unmerged.length > 0 ? (
        <section className="dsh-taskm-wb-card" data-worktree-merge-section="">
          <strong>{`${t('wtUnmergedTitle')} (${unmerged.length})`}</strong>
          {unmerged.map((task) => {
            const prev = previews[task.id]
            return (
              <div key={task.id} className="dsh-taskm-merge-box" data-unmerged-task={task.id}>
                <div className="dsh-taskm-wb-head">
                  <span>
                    <strong>{task.displayCode ?? task.id}</strong>{' '}{task.title}{' '}
                    <code>{task.worktreeBranch}</code>
                  </span>
                  <div className="dsh-taskm-decisions-actions">
                    <button type="button" data-wt-preview={task.id} className="dsh-taskm-btn" disabled={busyId !== null} onClick={() => { void previewMerge(task.id) }}>
                      {t('wtPreviewBtn')}
                    </button>
                    <button type="button" data-wt-merge={task.id} className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busyId !== null} onClick={() => { void executeHumanMerge(task.id) }}>
                      {t('wtMergeBtn')}
                    </button>
                  </div>
                </div>
                {prev ? (
                  <div className="dsh-taskm-merge-preview" data-wt-preview-result={task.id}>
                    <span className={prev.canMergeCleanly ? 'dsh-taskm-pill is-await-accept' : 'dsh-taskm-pill is-warn'}>
                      {prev.canMergeCleanly ? t('wtCleanBadge') : `${t('wtConflictBadge')}: ${prev.conflicts.join(', ')}`}
                    </span>
                    {prev.diffStat ? <pre className="dsh-taskm-guide-output">{prev.diffStat}</pre> : null}
                  </div>
                ) : null}
              </div>
            )
          })}
        </section>
      ) : null}

      <section className="dsh-taskm-wb-card" data-human-checklist="">
        <strong>{`${t('humanChecklistTitle')} (${checklist.length})`}</strong>
        {checklist.length === 0 ? (
          <div className="dsh-taskm-empty">暂无待人工勾选的任务</div>
        ) : checklist.map((task) => (
          <div key={task.id} className="dsh-taskm-check-row" data-checklist-task={task.id}>
            <div className="dsh-taskm-wb-head">
              <button type="button" className="dsh-taskm-link-btn" onClick={() => onSelectTask(task.id)}>
                <strong>{task.displayCode ?? task.id}</strong>{' '}{task.title}
              </button>
              <span className="dsh-taskm-pill">{shortPath(task.project)}</span>
            </div>
            <div className="dsh-taskm-check-actions">
              <button
                type="button"
                data-human-checkoff={task.id}
                className="dsh-taskm-btn dsh-taskm-btn-primary"
                disabled={busyId !== null || Boolean(task.verifiedUnmerged)}
                onClick={() => { void checkoff(task.id) }}
              >
                {t('humanCheckoffBtn')}
              </button>
              <input
                className="dsh-taskm-input"
                placeholder="若需打回请写原因…"
                value={rejectDrafts[task.id] ?? ''}
                onChange={(e) => setRejectDrafts((p) => ({ ...p, [task.id]: e.target.value }))}
              />
              <button type="button" data-human-reject={task.id} className="dsh-taskm-btn" disabled={busyId !== null} onClick={() => { void rejectTask(task.id) }}>
                {t('humanRejectBtn')}
              </button>
            </div>
            {task.manualGuide ? (
              <div data-task-manual-guide={task.id}>
                <ManualGuideView
                  guide={task.manualGuide}
                  project={task.project}
                  taskId={task.id}
                  t={t}
                  renderMarkdown={(md) => <div className="dsh-taskm-content">{md}</div>}
                />
              </div>
            ) : null}
          </div>
        ))}
      </section>

      {lockedTasks.length > 0 ? (
        <section className="dsh-taskm-wb-card">
          <strong>{`${t('lockedDoneBadge')} (${lockedTasks.length})`}</strong>
          {lockedTasks.map((task) => (
            <div key={task.id} className="dsh-taskm-batch-row">
              <span><strong>{task.displayCode ?? task.id}</strong>{' '}{task.title}</span>
              <button type="button" data-create-rework={task.id} className="dsh-taskm-btn" disabled={busyId !== null} onClick={() => { void createRework(task.id) }}>
                {t('createReworkBtn')}
              </button>
            </div>
          ))}
        </section>
      ) : null}
    </div>
  )
}

export function StuckAndPauseBanners({ task, localeId }: { task: TaskRecord; localeId: LocaleId }) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const pauseLabel = task.pauseSource === 'user'
    ? t('pauseSourceUser')
    : task.pauseSource === 'manager'
      ? t('pauseSourceManager')
      : task.pauseSource === 'engine'
        ? t('pauseSourceEngine')
        : null
  return (
    <>
      {task.needsAttention ? (
        <div className="dsh-taskm-banner is-warn" data-needs-attention-banner="" role="status">
          <span className="dsh-taskm-banner-text">
            {`${t('attentionBannerPrefix')}${task.attentionReason ?? t('attentionDefaultReason')}`}
          </span>
        </div>
      ) : null}
      {task.status === 'paused' && (task.pauseReason || pauseLabel) ? (
        <div className="dsh-taskm-banner is-warn" data-pause-audit-banner="" role="status">
          <span className="dsh-taskm-banner-text">
            {pauseLabel ? `[${pauseLabel}] ` : ''}{task.pauseReason ?? '已暂停'}
          </span>
        </div>
      ) : null}
      {task.stuckAlert && !task.stuckAlert.resolved ? (
        <div className="dsh-taskm-stuck-card" data-stuck-alert="" role="alert">
          <strong>{`⚠ ${t('stuckTitle')}`}</strong>
          <ol>
            <li><strong>为什么严重卡死：</strong>{task.stuckAlert.whyStuck}</li>
            <li><strong>这个问题是干什么的：</strong>{task.stuckAlert.problemPurpose}</li>
            <li><strong>可选方案：</strong>{task.stuckAlert.decisionOptions.join(' / ')}</li>
            <li><strong>首推选择：</strong><code>{task.stuckAlert.recommendedChoice}</code></li>
          </ol>
        </div>
      ) : null}
      {(task.riskNotes?.length ?? 0) > 0 ? (
        <div className="dsh-taskm-section" data-risk-notes="">
          <h4 className="dsh-taskm-section-title">{`${t('riskNotesTitle')} (${task.riskNotes!.length})`}</h4>
          <ul className="dsh-taskm-evidence">
            {task.riskNotes!.map((note, idx) => <li key={idx}>{note}</li>)}
          </ul>
        </div>
      ) : null}
      {(task.assumptions?.length ?? 0) > 0 ? (
        <div className="dsh-taskm-section" data-assumptions="">
          <h4 className="dsh-taskm-section-title">{`${t('assumptionsTitle')} (${task.assumptions!.length})`}</h4>
          <ul className="dsh-taskm-evidence">
            {task.assumptions!.map((note, idx) => <li key={idx}>{note}</li>)}
          </ul>
        </div>
      ) : null}
    </>
  )
}
