/**
 * Unified master-detail task workbench: quick dispatch, status/project filters,
 * left task list, right detail pane (actions, session jumps, non-blocking
 * questions with one-click accept recommendation, XSS-safe React Markdown report),
 * accessible Create Task modal (ESC focus restore), and 5s PollGuard.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  ApiError,
  answerSourceLabel,
  apiJson,
  collectPendingAcceptanceGates,
  createPollGuard,
  filterTasks,
  formatRelativeTime,
  isAutoAnsweredQuestion,
  isAwaitingAcceptance,
  isAutoPausedTask,
  isNeedsAttention,
  isUnreadDone,
  linkedGatesForTask,
  lookupTranslation,
  nextEscalatedModel,
  notifySidebarAck,
  openQuestions,
  parseMarkdown,
  publishAlerts,
  questionAnswerSource,
  questionDefaultAnswer,
  publishTasks,
  countActiveAlerts,
  EMPTY_ALERT_COUNTS,
  shortModelName,
  shortPath,
  statusLabel,
  type Alert,
  type AlertCounts,
  type ConsoleState,
  type ContextInfo,
  type FilterTab,
  type LocaleId,
  type MdInline,
  type ModelCatalogEntry,
  type ModelRoutingConfig,
  type PendingAcceptanceGate,
  type ProjectGraph,
  type ReaderFontSize,
  type RunMode,
  type StateSnapshot,
  type Status,
  type TaskAttachment,
  type TaskRecord,
  type TimelineSessionSummary,
  type AcceptanceBatchRecord, type AutoDecision, type OwnerSessionRecord, type PendingDecision,
  type StructureReviewReport, type SystemModeView, type Translate,
} from './model.ts'
import { ModelRoutingModal, ProjectGraphView } from './ProjectGraphView.tsx'
import { GateAcceptanceDetail, TaskGateAcceptanceSection } from './AcceptancePanel.tsx'
import { TaskAttachmentPicker, TaskAttachments } from './attachments.tsx'
import { AlertCenter } from './AlertCenter.tsx'
import {
  AcceptanceWorkbenchView, DecisionsAuditSection, PendingDecisionsSection, ProjectMasterControlBar,
  StuckAndPauseBanners,
} from './V3Workbench.tsx'

const POLL_MS = 5000
const FILTER_TABS: readonly FilterTab[] = ['all', 'queued', 'running', 'waiting', 'awaitingAcceptance', 'needsAttention', 'paused', 'done', 'failed']

// --- Crisp Inline SVG Helpers & Safe React Markdown Viewer ---
export function StatusBadge({ status, localeId = 'zh' }: { status: Status; localeId?: LocaleId }) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  return (
    <span className="dsh-taskm-badge" data-status={status}>
      {status === 'running' ? <span className="dsh-taskm-pulse" aria-hidden="true" /> : null}
      <span>{statusLabel(t, status)}</span>
    </span>
  )
}


/** Opens the shell URL context menu for one Markdown link; false keeps the browser menu. */
type LinkMenuOpener = (href: string, point: { x: number; y: number }) => boolean

function renderInlines(nodes: MdInline[], keyPrefix: string, onLinkContextMenu?: LinkMenuOpener): ReactNode[] {
  return nodes.map((n, idx) => {
    const k = `${keyPrefix}-${idx}`
    if (n.type === 'code') return <code key={k}>{n.text}</code>
    if (n.type === 'bold') return <strong key={k}>{n.text}</strong>
    if (n.type === 'link') {
      return (
        <a
          key={k}
          href={n.href}
          target="_blank"
          rel="noopener noreferrer"
          onContextMenu={onLinkContextMenu === undefined ? undefined : (event) => {
            if (onLinkContextMenu(n.href, { x: event.clientX, y: event.clientY })) event.preventDefault()
          }}
        >
          {n.text}
        </a>
      )
    }
    return <span key={k}>{n.text}</span>
  })
}

/** XSS-safe Markdown renderer built strictly from React elements (ZERO dangerouslySetInnerHTML). */
export function MarkdownView({ text, onLinkContextMenu }: { text: string; onLinkContextMenu?: LinkMenuOpener }) {
  const blocks = parseMarkdown(text)
  return (
    <div className="dsh-taskm-md">
      {blocks.map((b, i) => {
        const k = `b-${i}`
        if (b.type === 'heading') {
          const children = renderInlines(b.inlines, k, onLinkContextMenu)
          if (b.level === 1) return <h1 key={k}>{children}</h1>
          if (b.level === 2) return <h2 key={k}>{children}</h2>
          if (b.level === 3) return <h3 key={k}>{children}</h3>
          return <h4 key={k}>{children}</h4>
        }
        if (b.type === 'code') return <pre key={k}><code data-lang={b.lang}>{b.code}</code></pre>
        if (b.type === 'ul') return <ul key={k}>{b.items.map((it, j) => <li key={`${k}-${j}`}>{renderInlines(it, `${k}-${j}`, onLinkContextMenu)}</li>)}</ul>
        if (b.type === 'ol') return <ol key={k}>{b.items.map((it, j) => <li key={`${k}-${j}`}>{renderInlines(it, `${k}-${j}`, onLinkContextMenu)}</li>)}</ol>
        if (b.type === 'table') {
          return (
            <div key={k} className="dsh-taskm-table-wrap">
              <table className="dsh-taskm-table">
                <thead>
                  <tr>{b.headers.map((cell, ci) => <th key={`${k}-h-${ci}`}>{renderInlines(cell, `${k}-h-${ci}`, onLinkContextMenu)}</th>)}</tr>
                </thead>
                <tbody>
                  {b.rows.map((row, ri) => (
                    <tr key={`${k}-r-${ri}`}>
                      {row.map((cell, ci) => <td key={`${k}-r-${ri}-c-${ci}`}>{renderInlines(cell, `${k}-r-${ri}-c-${ci}`, onLinkContextMenu)}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
        return <p key={k}>{renderInlines(b.inlines, k, onLinkContextMenu)}</p>
      })}
    </div>
  )
}

// --- Full Multi-line Dispatch Modal ---
export interface DispatchModalProps {
  localeId: LocaleId
  text: string
  project: string
  workspaces: ReadonlyArray<{ title: string; path: string }>
  extraProjects: readonly string[]
  submitting: boolean
  error: string | null
  onTextChange: (value: string) => void
  onProjectChange: (value: string) => void
  onClose: () => void
  onSubmit: (attachments: TaskAttachment[]) => Promise<boolean>
}

export function DispatchModal({
  localeId, text, project, workspaces, extraProjects, submitting, error,
  onTextChange, onProjectChange, onClose, onSubmit,
}: DispatchModalProps) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const headingId = useId()
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [attachments, setAttachments] = useState<TaskAttachment[]>([])
  const [attachmentsUploading, setAttachmentsUploading] = useState(false)

  useEffect(() => {
    textareaRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') { ev.preventDefault(); onClose() } }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [onClose])

  const wsPaths = new Set(workspaces.map((w) => w.path))
  const otherPaths = extraProjects.filter((p) => !wsPaths.has(p))

  const handleSubmit = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault()
    if (text.trim() === '' || submitting || attachmentsUploading) return
    const ok = await onSubmit(attachments)
    if (ok) onClose()
  }

  return (
    <div className="dsh-taskm-scrim" data-dispatch-scrim="" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="dsh-taskm-dialog dsh-taskm-dialog-wide" role="dialog" aria-modal="true" aria-labelledby={headingId} data-dispatch-dialog="">
        <div className="dsh-taskm-dialog-head">
          <h2 id={headingId} className="dsh-taskm-detail-title">{t('dispatchModalTitle')}</h2>
          <button type="button" className="dsh-taskm-btn" onClick={onClose} aria-label={t('close')}>
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" /></svg>
          </button>
        </div>
        <form data-dispatch-modal-form="" onSubmit={(e) => { void handleSubmit(e) }}>
          <div className="dsh-taskm-dialog-body">
            {error ? <div className="dsh-taskm-banner is-error" role="alert">{error}</div> : null}
            <div className="dsh-taskm-field">
              <label htmlFor="tm-dispatch-ws">{t('fieldWorkspace')}</label>
              <select id="tm-dispatch-ws" data-dispatch-modal-project="" className="dsh-taskm-select" value={project} onChange={(e) => onProjectChange(e.target.value)}>
                <option value="">{t('autoProject')}</option>
                {workspaces.map((ws) => <option key={ws.path} value={ws.path}>{ws.title ? `${ws.title} (${shortPath(ws.path)})` : ws.path}</option>)}
                {otherPaths.map((p) => <option key={p} value={p}>{shortPath(p)}</option>)}
              </select>
            </div>
            <div className="dsh-taskm-field">
              <label htmlFor="tm-dispatch-text">{t('fieldContent')}</label>
              <textarea
                ref={textareaRef}
                id="tm-dispatch-text"
                data-dispatch-modal-textarea=""
                className="dsh-taskm-textarea dsh-taskm-textarea-lg"
                rows={12}
                value={text}
                placeholder={t('fieldContentPh')}
                onChange={(e) => onTextChange(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && text.trim() !== '' && !submitting && !attachmentsUploading) {
                    e.preventDefault()
                    void onSubmit(attachments).then((ok) => { if (ok) onClose() })
                  }
                }}
                required
              />
            </div>
            <TaskAttachmentPicker
              localeId={localeId}
              onChange={(state) => { setAttachments(state.attachments); setAttachmentsUploading(state.uploading) }}
            />
          </div>
          <div className="dsh-taskm-dialog-foot dsh-taskm-dialog-foot-split">
            <span className="dsh-taskm-hint-inline">{t('dispatchHint')}</span>
            <div className="dsh-taskm-top-actions">
              <button type="button" className="dsh-taskm-btn" onClick={onClose}>{t('cancel')}</button>
              <button type="submit" data-dispatch-modal-submit="" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={submitting || text.trim() === '' || attachmentsUploading}>
                {submitting ? t('dispatching') : t('dispatch')}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  )
}

// --- Accessible Create Task Modal ---
export interface CreateTaskModalProps {
  localeId: LocaleId
  context: ContextInfo | null
  onClose: () => void
  onCreated: (task: TaskRecord) => void
}

export function CreateTaskModal({ localeId, context, onClose, onCreated }: CreateTaskModalProps) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const headingId = useId()
  const workspaces = context?.workspaces ?? []
  const defaultDir = context?.defaultDirectory || workspaces[0]?.path || ''

  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [selectedWs, setSelectedWs] = useState(workspaces.some((w) => w.path === defaultDir) ? defaultDir : '')
  const [customDir, setCustomDir] = useState(workspaces.some((w) => w.path === defaultDir) ? '' : defaultDir)
  const [runMode, setRunMode] = useState<RunMode>('cwd')
  const [needsReview, setNeedsReview] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [formErr, setFormErr] = useState<string | null>(null)
  const [attachments, setAttachments] = useState<TaskAttachment[]>([])
  const [attachmentsUploading, setAttachmentsUploading] = useState(false)

  useEffect(() => {
    if (selectedWs === '' && customDir === '' && defaultDir !== '') {
      if (workspaces.some((w) => w.path === defaultDir)) setSelectedWs(defaultDir)
      else setCustomDir(defaultDir)
    }
  }, [defaultDir])

  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => { if (ev.key === 'Escape') { ev.preventDefault(); onClose() } }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [onClose])

  const projectDir = customDir.trim() !== '' ? customDir.trim() : selectedWs.trim()

  const handleSubmit = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault()
    if (content.trim() === '') { setFormErr(t('errContentRequired')); return }
    if (projectDir === '') { setFormErr(t('errProjectRequired')); return }
    if (attachmentsUploading) { setFormErr(t('attachUploadingBlocked')); return }
    setSubmitting(true); setFormErr(null)
    try {
      const created = await apiJson<TaskRecord>('/tasks', {
        method: 'POST',
        body: JSON.stringify({
          ...(title.trim() !== '' ? { title: title.trim() } : {}),
          content: content.trim(),
          project: projectDir,
          ...(attachments.length > 0 ? { attachments } : {}),
          runMode,
          needsReview,
        }),
      })
      onCreated(created)
    } catch (err) {
      setFormErr(err instanceof ApiError && err.status === 401 ? t('errUnauthorized') : (err instanceof Error ? err.message : String(err)))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="dsh-taskm-scrim" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="dsh-taskm-dialog" role="dialog" aria-modal="true" aria-labelledby={headingId}>
        <div className="dsh-taskm-dialog-head">
          <h2 id={headingId} className="dsh-taskm-detail-title">{t('modalTitle')}</h2>
          <button type="button" className="dsh-taskm-btn" onClick={onClose} aria-label={t('close')}>
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" /></svg>
          </button>
        </div>
        <form data-create-form="" onSubmit={(e) => { void handleSubmit(e) }}>
          <div className="dsh-taskm-dialog-body">
            {formErr ? <div className="dsh-taskm-banner is-error" role="alert">{formErr}</div> : null}
            <div className="dsh-taskm-field">
              <label htmlFor="tm-new-title">{t('fieldTitle')}</label>
              <input id="tm-new-title" className="dsh-taskm-input" value={title} placeholder={t('fieldTitlePh')} onChange={(e) => setTitle(e.target.value)} />
            </div>
            <div className="dsh-taskm-field">
              <label htmlFor="tm-new-content">{t('fieldContent')}</label>
              <textarea id="tm-new-content" data-create-content="" className="dsh-taskm-textarea" value={content} placeholder={t('fieldContentPh')} onChange={(e) => setContent(e.target.value)} required />
            </div>
            <TaskAttachmentPicker
              localeId={localeId}
              onChange={(state) => { setAttachments(state.attachments); setAttachmentsUploading(state.uploading) }}
            />
            <div className="dsh-taskm-field">
              <label htmlFor="tm-new-project">{t('fieldProject')}</label>
              {workspaces.length > 0 ? (
                <select id="tm-new-project" className="dsh-taskm-select" value={selectedWs} onChange={(e) => { setSelectedWs(e.target.value); if (e.target.value) setCustomDir('') }}>
                  <option value="">{t('fieldCustomDir')}</option>
                  {workspaces.map((ws) => <option key={ws.path} value={ws.path}>{ws.title ? `${ws.title} (${shortPath(ws.path)})` : ws.path}</option>)}
                </select>
              ) : null}
              <input className="dsh-taskm-input" data-create-project="" value={customDir} placeholder={t('fieldCustomDir')} onChange={(e) => setCustomDir(e.target.value)} />
            </div>
            <div className="dsh-taskm-field">
              <label htmlFor="tm-new-mode">{t('fieldRunMode')}</label>
              <select id="tm-new-mode" className="dsh-taskm-select" value={runMode} onChange={(e) => setRunMode(e.target.value as RunMode)}>
                <option value="cwd">{t('runCwd')}</option>
                <option value="worktree">{t('runWorktree')}</option>
              </select>
            </div>
            <label className="dsh-taskm-check">
              <input type="checkbox" checked={needsReview} onChange={(e) => setNeedsReview(e.target.checked)} />
              <span>{t('fieldNeedsReview')}</span>
            </label>
          </div>
          <div className="dsh-taskm-dialog-foot">
            <button type="button" className="dsh-taskm-btn" onClick={onClose}>{t('cancel')}</button>
            <button type="submit" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={submitting || attachmentsUploading}>
              {submitting ? t('creating') : t('create')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// --- Main Master-Detail TaskPanel ---
export interface TaskPanelProps {
  localeId?: LocaleId
  onOpenSession?: (sessionId: string) => void
  /** Opens the shell URL context menu for a report link; omitted keeps the browser menu. */
  openUrlMenu?: (href: string, point: { x: number; y: number }, sessionId: string | undefined) => boolean
}

export function TaskPanel({ localeId = 'zh', onOpenSession, openUrlMenu }: TaskPanelProps) {
  const t: Translate = (k) => lookupTranslation(localeId, k)
  const [tasks, setTasks] = useState<TaskRecord[]>([])
  const [consoleState, setConsoleState] = useState<ConsoleState>({ projects: {} })
  const [context, setContext] = useState<ContextInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'list' | 'graph' | 'acceptance'>('list')
  const [systemMode, setSystemMode] = useState<SystemModeView | undefined>(undefined)
  const [pendingDecisions, setPendingDecisions] = useState<PendingDecision[]>([])
  const [decisionsAudit, setDecisionsAudit] = useState<AutoDecision[]>([])
  const [acceptanceBatches, setAcceptanceBatches] = useState<AcceptanceBatchRecord[]>([])
  const [ownerSessions, setOwnerSessions] = useState<OwnerSessionRecord[]>([])
  const [alerts, setAlerts] = useState<Alert[]>([])
  const [alertCounts, setAlertCounts] = useState<AlertCounts>(EMPTY_ALERT_COUNTS)
  const [structureReview, setStructureReview] = useState<StructureReviewReport | null>(null)
  const [readerFontSize, setReaderFontSize] = useState<ReaderFontSize>(20)
  const [showDecisionsPanel, setShowDecisionsPanel] = useState(true)
  const [statusTab, setStatusTab] = useState<FilterTab>('all')
  const [projectFilter, setProjectFilter] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedGateKey, setSelectedGateKey] = useState<string | null>(null)
  const [acceptanceNotice, setAcceptanceNotice] = useState<string | null>(null)
  const [bulkNotice, setBulkNotice] = useState<{ text: string; isError: boolean } | null>(null)
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false)
  const [graphs, setGraphs] = useState<ProjectGraph[]>([])
  const [timeline, setTimeline] = useState<Record<string, TimelineSessionSummary>>({})
  const [routing, setRouting] = useState<ModelRoutingConfig>({ aiAutoSelect: true, escalationLadder: [] })
  const [availableModels, setAvailableModels] = useState<ModelCatalogEntry[]>([])
  const [routingWarnings, setRoutingWarnings] = useState<string[]>([])
  const [routingModalOpen, setRoutingModalOpen] = useState(false)
  const [reworkOpen, setReworkOpen] = useState(false)
  const [reworkReason, setReworkReason] = useState('')

  // Quick dispatch state
  const [dispatchText, setDispatchText] = useState('')
  const [dispatchProject, setDispatchProject] = useState('')
  const [dispatching, setDispatching] = useState(false)
  const [dispatchErr, setDispatchErr] = useState<string | null>(null)
  const [dispatchNotice, setDispatchNotice] = useState<{ managerSessionId: string; delivered: boolean } | null>(null)
  const [dispatchModalOpen, setDispatchModalOpen] = useState(false)

  // Modal & mutations state
  const [modalOpen, setModalOpen] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [overrideOpen, setOverrideOpen] = useState<Record<string, boolean>>({})
  const createTriggerRef = useRef<HTMLButtonElement | null>(null)
  const dispatchTriggerRef = useRef<HTMLInputElement | null>(null)
  const pollGuardRef = useRef(createPollGuard())
  const unauthorizedRef = useRef(false)

  const openSession = useCallback((id: string) => { onOpenSession?.(id) }, [onOpenSession])

  const formatError = useCallback((err: unknown): string => {
    if (err instanceof ApiError) {
      if (err.status === 401) return t('errUnauthorized')
      if (err.status === 409 || err.code === 'TASK_RUNNING') return t('errTaskRunning')
      return err.message
    }
    return err instanceof Error ? err.message : String(err)
  }, [localeId])

  const fetchState = useCallback(async (isInitial = false): Promise<void> => {
    const { seq, controller } = pollGuardRef.current.begin()
    if (isInitial) setLoading(true)
    try {
      const snap = await apiJson<StateSnapshot>('/state', { signal: controller.signal })
      if (!pollGuardRef.current.isCurrent(seq, controller.signal)) return
      unauthorizedRef.current = false
      const list = Array.isArray(snap.tasks) ? snap.tasks : []
      setTasks(list)
      setConsoleState(snap.console ?? { projects: {} })
      setGraphs(Array.isArray(snap.graphs) ? snap.graphs : [])
      setTimeline(snap.timeline ?? {})
      if (snap.routing) setRouting(snap.routing)
      if (Array.isArray(snap.availableModels)) setAvailableModels(snap.availableModels)
      setRoutingWarnings(Array.isArray(snap.routingWarnings) ? snap.routingWarnings : [])
      if (snap.systemMode) setSystemMode(snap.systemMode)
      let nextPending = Array.isArray(snap.pendingDecisions) ? snap.pendingDecisions : []
      let nextAudit = Array.isArray(snap.decisionsAudit) ? snap.decisionsAudit : []
      try {
        const decisionsRes = await apiJson<{ decisions?: AutoDecision[]; pendingDecisions?: PendingDecision[] }>('/decisions', { signal: controller.signal })
        if (!pollGuardRef.current.isCurrent(seq, controller.signal)) return
        if (Array.isArray(decisionsRes.decisions)) nextAudit = decisionsRes.decisions
        if (Array.isArray(decisionsRes.pendingDecisions)) nextPending = decisionsRes.pendingDecisions
      } catch {
        // Older core only exposes snapshot audit; keep the /state fallback.
      }
      setPendingDecisions(nextPending)
      setDecisionsAudit(nextAudit)
      setAcceptanceBatches(Array.isArray(snap.acceptanceBatches) ? snap.acceptanceBatches : [])
      setOwnerSessions(Array.isArray(snap.ownerSessions) ? snap.ownerSessions : [])
      const alertList = Array.isArray(snap.alerts) ? snap.alerts : []
      setAlerts(alertList)
      setAlertCounts(snap.alertCounts ?? countActiveAlerts(alertList))
      publishAlerts(alertList)
      setError(null)
      publishTasks(list)
      setSelectedId((prev) => {
        if (prev && list.some((x) => x.id === prev)) return prev
        return list[0]?.id ?? null
      })
    } catch (err) {
      if (controller.signal.aborted || !pollGuardRef.current.isCurrent(seq, controller.signal)) return
      if (err instanceof ApiError && err.status === 401) unauthorizedRef.current = true
      setError(formatError(err))
    } finally {
      if (pollGuardRef.current.isCurrent(seq, controller.signal)) setLoading(false)
    }
  }, [formatError])

  const fetchContext = useCallback(async (): Promise<void> => {
    try { setContext(await apiJson<ContextInfo>('/context')) } catch { /* optional workspaces */ }
  }, [])

  useEffect(() => {
    void fetchState(true)
    void fetchContext()
    const timer = setInterval(() => {
      if (unauthorizedRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void fetchState(false)
    }, POLL_MS)
    const onVis = (): void => {
      if (!unauthorizedRef.current && typeof document !== 'undefined' && document.visibilityState === 'visible') void fetchState(false)
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis)
    return () => {
      clearInterval(timer)
      pollGuardRef.current.invalidate()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis)
    }
  }, [fetchState, fetchContext])

  const applyTaskUpdate = useCallback((updated: TaskRecord): void => {
    setTasks((prev) => {
      const exists = prev.some((x) => x.id === updated.id)
      const next = exists ? prev.map((x) => (x.id === updated.id ? updated : x)) : [updated, ...prev]
      publishTasks(next)
      return next
    })
  }, [])

  const submitDispatch = async (attachments: TaskAttachment[] = []): Promise<boolean> => {
    if (dispatchText.trim() === '' || dispatching) return false
    setDispatching(true); setError(null); setDispatchErr(null)
    pollGuardRef.current.invalidate()
    try {
      const res = await apiJson<{ managerSessionId: string; delivered: boolean }>('/dispatch', {
        method: 'POST',
        body: JSON.stringify({
          text: dispatchText.trim(),
          ...(dispatchProject ? { project: dispatchProject } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        }),
      })
      setDispatchText('')
      setDispatchNotice(res)
      void fetchState(false)
      return true
    } catch (err) {
      const msg = formatError(err)
      setError(msg); setDispatchErr(msg)
      return false
    } finally {
      setDispatching(false)
    }
  }

  const handleDispatch = async (ev: FormEvent): Promise<void> => {
    ev.preventDefault()
    await submitDispatch()
  }

  const handleStart = async (task: TaskRecord): Promise<void> => {
    setBusyAction('start'); setDetailError(null)
    pollGuardRef.current.invalidate()
    try {
      const res = await apiJson<{ task: TaskRecord }>('/start', { method: 'POST', body: JSON.stringify({ taskId: task.id }) })
      applyTaskUpdate(res.task)
    } catch (err) { setDetailError(formatError(err)) }
    finally { setBusyAction(null) }
  }

  const handleStatusAction = async (task: TaskRecord, action: 'acknowledge' | 'fail' | 'retry' | 'pause' | 'resume' | 'rework' | 'delete' | 'continue_test' | 'skip_test', reason?: string): Promise<void> => {
    setBusyAction(action); setDetailError(null)
    pollGuardRef.current.invalidate()
    try {
      const res = await apiJson<{ ok: boolean; task?: TaskRecord; deletedId?: string }>('/status', {
        method: 'POST', body: JSON.stringify({ taskId: task.id, action, ...(reason ? { reason } : {}) }),
      })
      if (action === 'delete') {
        const next = tasks.filter((x) => x.id !== task.id)
        setTasks(next)
        publishTasks(next)
        setSelectedId((cur) => (cur === task.id ? (next[0]?.id ?? null) : cur))
        setMobileDetailOpen(false)
      } else if (res.task) {
        applyTaskUpdate(res.task)
        if (action === 'acknowledge' && res.task.execSessionId) {
          notifySidebarAck(res.task.execSessionId as never)
        }
      }
    } catch (err) { setDetailError(formatError(err)) }
    finally { setBusyAction(null) }
  }

  const handleResumeAllPaused = async (): Promise<void> => {
    setBusyAction('resume_all'); setDetailError(null); setAcceptanceNotice(null); setBulkNotice(null)
    pollGuardRef.current.invalidate()
    try {
      const res = await apiJson<{ ok: boolean; resumed: string[]; failed: Array<{ taskId: string; message: string }> }>('/resume-paused', {
        method: 'POST',
        body: JSON.stringify(projectFilter ? { project: projectFilter } : {}),
      })
      await fetchState(false)
      if (res.failed.length > 0) {
        setBulkNotice({
          isError: true,
          text: `${t('resumeAllPartial').replace('{resumed}', String(res.resumed.length)).replace('{failed}', String(res.failed.length))}：${res.failed[0]!.message}`,
        })
      } else {
        setBulkNotice({ isError: false, text: t('resumeAllDone').replace('{count}', String(res.resumed.length)) })
      }
    } catch (err) { setBulkNotice({ isError: true, text: formatError(err) }) }
    finally { setBusyAction(null) }
  }

  const handleRetryAllFailed = async (): Promise<void> => {
    setBusyAction('retry_all'); setDetailError(null); setAcceptanceNotice(null); setBulkNotice(null)
    pollGuardRef.current.invalidate()
    try {
      const res = await apiJson<{ ok: boolean; retried: string[]; failed: Array<{ taskId: string; message: string }> }>('/retry-failed', {
        method: 'POST',
        body: JSON.stringify(projectFilter ? { project: projectFilter } : {}),
      })
      await fetchState(false)
      if (res.failed.length > 0) {
        setBulkNotice({
          isError: true,
          text: `${t('retryAllPartial').replace('{retried}', String(res.retried.length)).replace('{failed}', String(res.failed.length))}：${res.failed[0]!.message}`,
        })
      } else {
        setBulkNotice({ isError: false, text: t('retryAllDone').replace('{count}', String(res.retried.length)) })
      }
    } catch (err) { setBulkNotice({ isError: true, text: formatError(err) }) }
    finally { setBusyAction(null) }
  }

  const handleAnswer = async (taskId: string, questionId: string, text: string): Promise<void> => {
    const trimmed = text.trim()
    if (trimmed === '') return
    setBusyAction(`answer:${questionId}`); setDetailError(null)
    pollGuardRef.current.invalidate()
    try {
      const res = await apiJson<{ task: TaskRecord }>('/answer', {
        method: 'POST', body: JSON.stringify({ taskId, questionId, text: trimmed }),
      })
      applyTaskUpdate(res.task)
      setReplyDrafts((prev) => { const next = { ...prev }; delete next[questionId]; return next })
      setOverrideOpen((prev) => { const next = { ...prev }; delete next[questionId]; return next })
    } catch (err) { setDetailError(formatError(err)) }
    finally { setBusyAction(null) }
  }

  const closeModal = useCallback(() => {
    setModalOpen(false)
    createTriggerRef.current?.focus()
  }, [])

  const openDispatchModal = useCallback(() => {
    setDispatchErr(null)
    setDispatchModalOpen(true)
    if (!context) void fetchContext()
  }, [context, fetchContext])

  const closeDispatchModal = useCallback(() => {
    setDispatchModalOpen(false)
    dispatchTriggerRef.current?.focus()
  }, [])

  const projectOptions = Array.from(new Set([
    ...(context?.workspaces.map((w) => w.path) ?? []),
    ...tasks.map((x) => x.project || x.directory).filter(Boolean),
  ]))
  const pendingGates = collectPendingAcceptanceGates(tasks, graphs, projectFilter)
  const { filtered, counts, readyGoalKeys, gatedGoalKeys } = filterTasks(tasks, { status: statusTab, project: projectFilter, graphs })
  const activeGate: PendingAcceptanceGate | null =
    statusTab === 'awaitingAcceptance' && selectedGateKey !== null
      ? (pendingGates.find((g) => g.key === selectedGateKey) ?? pendingGates[0] ?? null)
      : null
  const selectedTask = filtered.find((x) => x.id === selectedId) ?? tasks.find((x) => x.id === selectedId) ?? null
  const autoPausedTasks = tasks.filter(isAutoPausedTask)
  const pauseSourceText = (task: TaskRecord): string => {
    if (task.pauseSource === 'manager') return t('pauseSourceManager')
    if (task.pauseSource === 'engine') return t('pauseSourceEngine')
    if (task.pauseSource === 'user') return t('pauseSourceUser')
    return isAutoPausedTask(task) ? t('pauseSourceUnknown') : t('pauseSourceUser')
  }
  const selectedTaskGates = selectedTask ? linkedGatesForTask(selectedTask, tasks, graphs) : []
  const selectedNextRetry = selectedTask ? (selectedTask.nextRetryAt ?? selectedTask.retryAfter) : undefined
  const selectedEscalation = selectedTask ? Math.max(selectedTask.escalationIndex ?? 0, Math.max(0, (selectedTask.modelHistory?.length ?? 1) - 1)) : 0
  const selectedAudit = selectedTask === null ? [] : decisionsAudit.filter((d) => d.taskId === selectedTask.id || (d.taskId === undefined && Boolean(selectedTask.project) && d.project === selectedTask.project))
  const linkMenuProp = openUrlMenu === undefined || selectedTask === null ? {} : {
    onLinkContextMenu: (href: string, point: { x: number; y: number }): boolean => (
      openUrlMenu(href, point, selectedTask.execSessionId ?? selectedTask.projectSessionId ?? selectedTask.globalSessionId)
    ),
  }
  const globalSid = selectedTask?.globalSessionId ?? consoleState.global?.sessionId
  const projectSid = selectedTask ? (selectedTask.projectSessionId ?? consoleState.projects[selectedTask.project]?.sessionId) : undefined
  const execSid = selectedTask?.execSessionId
  const testSid = selectedTask?.testSessionId

  const handleSelectTab = (tab: FilterTab): void => {
    setStatusTab(tab)
    setDetailError(null)
    setAcceptanceNotice(null)
    if (tab === 'awaitingAcceptance') {
      setSelectedGateKey(pendingGates[0]?.key ?? null)
    } else {
      setSelectedGateKey(null)
    }
  }

  const handleAcceptGate = async (project: string, gateId: string, goalId?: string): Promise<boolean> => {
    setBusyAction(`gate-accept:${gateId}:${goalId ?? 'all'}`)
    setDetailError(null)
    setAcceptanceNotice(null)
    pollGuardRef.current.invalidate()
    try {
      await apiJson('/graph/action', {
        method: 'POST',
        body: JSON.stringify({ project, action: 'accept', gateId, ...(goalId ? { goalId } : {}) }),
      })
      setAcceptanceNotice(t('acceptanceDoneNotice'))
      await fetchState(false)
      return true
    } catch (err) {
      setDetailError(formatError(err))
      return false
    } finally {
      setBusyAction(null)
    }
  }

  const handleRejectGoal = async (project: string, gateId: string, goalId: string, note: string): Promise<boolean> => {
    setBusyAction(`gate-reject:${gateId}:${goalId}`)
    setDetailError(null)
    setAcceptanceNotice(null)
    pollGuardRef.current.invalidate()
    try {
      await apiJson('/graph/action', {
        method: 'POST',
        body: JSON.stringify({ project, action: 'reject', gateId, goalId, note }),
      })
      setAcceptanceNotice(t('rejectionSentNotice'))
      await fetchState(false)
      return true
    } catch (err) {
      setDetailError(formatError(err))
      return false
    } finally {
      setBusyAction(null)
    }
  }

  const handleGateEscape = async (project: string, gateId: string, action: 'rerun_acceptance' | 'skip_acceptance'): Promise<boolean> => {
    setBusyAction(`${action}:${gateId}`)
    setDetailError(null)
    setAcceptanceNotice(null)
    pollGuardRef.current.invalidate()
    try {
      await apiJson('/graph/action', {
        method: 'POST',
        body: JSON.stringify({ project, action, gateId }),
      })
      setAcceptanceNotice(t(action === 'rerun_acceptance' ? 'rerunAcceptanceNotice' : 'skipAcceptanceNotice'))
      await fetchState(false)
      return true
    } catch (err) {
      setDetailError(formatError(err))
      return false
    } finally {
      setBusyAction(null)
    }
  }

  const activeProject = projectFilter || selectedTask?.project || projectOptions[0] || ''
  const activeOwnerSession = ownerSessions.find((o) => o.project === activeProject)
    ?? (activeProject && consoleState.projects[activeProject]
      ? {
          project: activeProject,
          sessionId: consoleState.projects[activeProject]!.sessionId,
          cwd: consoleState.projects[activeProject]!.cwd,
          rolloverCount: 0,
          contextTokens: 0,
          inFlightSubagents: 0,
          updatedAt: consoleState.projects[activeProject]!.updatedAt,
        }
      : undefined)
  const unresolvedDecisionCount = pendingDecisions.filter((d) => d.status === 'pending' || d.status === 'auto_applied').length

  const handleCycleMode = async (): Promise<void> => {
    setBusyAction('mode-cycle')
    try {
      const next = await apiJson<SystemModeView>('/mode', {
        method: 'POST',
        body: JSON.stringify({ action: 'cycle', updatedBy: 'ui' }),
      })
      setSystemMode(next)
      setBulkNotice({ text: `模式已切换：${next.label}（当前生效：${next.effectiveMode === 'manual' ? '人工模式' : '自动模式'}）`, isError: false })
    } catch (err) {
      setBulkNotice({ text: formatError(err), isError: true })
    } finally {
      setBusyAction(null)
    }
  }

  const handleToggleAutoTs = async (): Promise<void> => {
    setBusyAction('mode-auto-ts')
    try {
      const next = await apiJson<SystemModeView>('/mode', {
        method: 'POST',
        body: JSON.stringify({ action: 'set', autoTsEnabled: !(systemMode?.autoTsEnabled ?? false), updatedBy: 'ui' }),
      })
      setSystemMode(next)
      setBulkNotice({ text: `auto-ts 开关已置为 ${next.autoTsEnabled ? 'ON' : 'OFF'}`, isError: false })
    } catch (err) {
      setBulkNotice({ text: formatError(err), isError: true })
    } finally {
      setBusyAction(null)
    }
  }

  const handleRolloverOwner = async (proj: string): Promise<void> => {
    setBusyAction('owner-rollover')
    try {
      const res = await apiJson<{ rolloverCount: number; newSessionId: string }>('/owner/rollover', {
        method: 'POST',
        body: JSON.stringify({ project: proj }),
      })
      setBulkNotice({ text: `项目主会话已静默换代至 R${res.rolloverCount} (${res.newSessionId})`, isError: false })
      await fetchState(false)
    } catch (err) {
      setBulkNotice({ text: formatError(err), isError: true })
    } finally {
      setBusyAction(null)
    }
  }

  const handleStructureReview = async (proj: string): Promise<void> => {
    setBusyAction('structure-review')
    try {
      const rep = await apiJson<StructureReviewReport>('/structure-review', {
        method: 'POST',
        body: JSON.stringify({ project: proj }),
      })
      setStructureReview(rep)
      setViewMode('acceptance')
      setBulkNotice({ text: `已完成 ${shortPath(proj)} 结构审视（${rep.recommendations.length} 条建议）`, isError: false })
    } catch (err) {
      setBulkNotice({ text: formatError(err), isError: true })
    } finally {
      setBusyAction(null)
    }
  }

  const handleAlertAck = useCallback(async (key: string): Promise<void> => {
    try {
      await apiJson('/alerts/ack', { method: 'POST', body: JSON.stringify({ key, by: 'user' }) })
      void fetchState(false)
    } catch (err) {
      setError(formatError(err))
    }
  }, [fetchState, formatError])

  const handleAlertAckAll = useCallback(async (): Promise<void> => {
    try {
      await apiJson('/alerts/ack-all', { method: 'POST', body: JSON.stringify({ by: 'user' }) })
      void fetchState(false)
    } catch (err) {
      setError(formatError(err))
    }
  }, [fetchState, formatError])

  const handleAlertSnooze = useCallback(async (key: string, minutes: number): Promise<void> => {
    try {
      await apiJson('/alerts/snooze', { method: 'POST', body: JSON.stringify({ key, minutes }) })
      // Optimistic local update so the row/counts/summary react immediately (no 5s wait).
      const until = Date.now() + Math.max(1, minutes) * 60_000
      const next = alerts.map((a) => (a.key === key ? { ...a, snoozedUntil: until } : a))
      setAlerts(next)
      setAlertCounts(countActiveAlerts(next))
      publishAlerts(next)
      void fetchState(false)
    } catch (err) {
      setError(formatError(err))
    }
  }, [alerts, fetchState, formatError])

  return (
    <div
      className="dsh-taskm-root"
      data-reader-font={readerFontSize}
      data-detail-open={mobileDetailOpen && (activeGate !== null || selectedTask !== null) ? 'true' : 'false'}
    >
      <header className="dsh-taskm-topbar">
        <form className="dsh-taskm-dispatch" data-dispatch-form="" onSubmit={(e) => { void handleDispatch(e) }}>
          <input ref={dispatchTriggerRef} className="dsh-taskm-input" data-dispatch-input="" value={dispatchText} placeholder={t('dispatchPlaceholder')} onClick={openDispatchModal} onChange={(e) => setDispatchText(e.target.value)} aria-label={t('dispatchPlaceholder')} />
          <select className="dsh-taskm-select" value={dispatchProject} onChange={(e) => setDispatchProject(e.target.value)} aria-label={t('fieldProject')}>
            <option value="">{t('autoProject')}</option>
            {projectOptions.map((p) => <option key={p} value={p}>{shortPath(p)}</option>)}
          </select>
          <button type="submit" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={dispatching || dispatchText.trim() === ''}>
            {dispatching ? t('dispatching') : t('dispatch')}
          </button>
        </form>
        <div className="dsh-taskm-top-actions">
          <span className="dsh-taskm-pill" data-autonomy-badge="" title={t('routingAutonomyHint')}>{t('autonomyBadgePrefix') + ' ' + (routing.autonomy?.level ?? 'l2').toUpperCase()}</span>
          <button type="button" data-routing-trigger="" className="dsh-taskm-btn" onClick={() => setRoutingModalOpen(true)}>{t('routingBtn')}</button>
          <button ref={createTriggerRef} type="button" data-new-task-trigger="" className="dsh-taskm-btn" onClick={() => { setModalOpen(true); if (!context) void fetchContext() }}>{t('newTask')}</button>
          <button type="button" data-refresh-btn="" className="dsh-taskm-btn" onClick={() => { void fetchState(false) }}>{t('refresh')}</button>
        </div>
      </header>

      <ProjectMasterControlBar
        localeId={localeId}
        project={activeProject}
        ownerSession={activeOwnerSession}
        systemMode={systemMode}
        pendingDecisionCount={unresolvedDecisionCount}
        busy={busyAction}
        onCycleMode={() => { void handleCycleMode() }}
        onToggleAutoTs={() => { void handleToggleAutoTs() }}
        onRolloverOwner={(proj) => { void handleRolloverOwner(proj) }}
        onOpenSession={openSession}
        onJumpDecisions={() => { setViewMode('list'); setShowDecisionsPanel(true) }}
        onStructureReview={(proj) => { void handleStructureReview(proj) }}
      />

      <AlertCenter
        localeId={localeId}
        alerts={alerts}
        counts={alertCounts}
        busy={busyAction !== null}
        onAck={(key) => { void handleAlertAck(key) }}
        onAckAll={() => { void handleAlertAckAll() }}
        onSnooze={(key, minutes) => { void handleAlertSnooze(key, minutes) }}
      />

      {error ? (
        <div className="dsh-taskm-banner is-error" role="alert">
          <span className="dsh-taskm-banner-text">{error}</span>
          <button type="button" className="dsh-taskm-btn" onClick={() => { unauthorizedRef.current = false; void fetchState(false) }}>{t('retryLoad')}</button>
        </div>
      ) : null}

      {dispatchNotice ? (
        <div className="dsh-taskm-banner is-notice" role="status" aria-live="polite">
          <span className="dsh-taskm-banner-text">{dispatchNotice.delivered ? t('dispatchDone') : t('dispatchQueued')}</span>
          {dispatchNotice.managerSessionId ? (
            <button type="button" className="dsh-taskm-btn" data-open-manager="" data-session-id={dispatchNotice.managerSessionId} onClick={() => openSession(dispatchNotice.managerSessionId)}>{t('openManager')}</button>
          ) : null}
          <button type="button" className="dsh-taskm-btn" onClick={() => setDispatchNotice(null)}>{t('close')}</button>
        </div>
      ) : null}

      {routingWarnings.length > 0 ? (
        <div className="dsh-taskm-banner is-warn" role="status" data-routing-warnings="banner">
          <span className="dsh-taskm-banner-text">{routingWarnings.join('；')}</span>
          <button type="button" className="dsh-taskm-btn" onClick={() => setRoutingModalOpen(true)}>{t('routingBtn')}</button>
        </div>
      ) : null}

      {autoPausedTasks.length > 0 ? (
        <div className="dsh-taskm-banner is-warn" role="status" aria-live="polite" data-auto-paused-banner="true">
          <span className="dsh-taskm-banner-text">
            {`${t('autoPausedBanner').replace('{n}', String(autoPausedTasks.length))} — ${autoPausedTasks.slice(0, 2).map((x) => x.title).join('、')}${autoPausedTasks.length > 2 ? '…' : ''}`}
          </span>
          <button type="button" className="dsh-taskm-btn" data-view-auto-paused="true" onClick={() => { const first = autoPausedTasks[0]; setViewMode('list'); setStatusTab('paused'); setProjectFilter(''); setSelectedGateKey(null); if (first) setSelectedId(first.id); setMobileDetailOpen(true) }}>{t('autoPausedView')}</button>
        </div>
      ) : null}

      <div className="dsh-taskm-filters">
        <div className="dsh-taskm-view-switch" role="group" aria-label={t('viewGraph')}>
          <button type="button" data-view-switch="list" aria-pressed={viewMode === 'list'} className={viewMode === 'list' ? 'dsh-taskm-tab is-on' : 'dsh-taskm-tab'} onClick={() => setViewMode('list')}>{t('viewList')}</button>
          <button type="button" data-view-switch="graph" aria-pressed={viewMode === 'graph'} className={viewMode === 'graph' ? 'dsh-taskm-tab is-on' : 'dsh-taskm-tab'} onClick={() => { setViewMode('graph'); if (!projectFilter && projectOptions[0]) setProjectFilter(projectOptions[0]) }}>{t('viewGraph')}</button>
          <button type="button" data-view-switch="acceptance" aria-pressed={viewMode === 'acceptance'} className={viewMode === 'acceptance' ? 'dsh-taskm-tab is-on' : 'dsh-taskm-tab'} onClick={() => setViewMode('acceptance')}>{t('viewAcceptance')}</button>
        </div>
        {viewMode === 'list' ? (
          <div className="dsh-taskm-tabs" role="tablist" aria-label={t('sideLabel')}>
            {FILTER_TABS.map((tab) => (
              <button key={tab} type="button" role="tab" data-filter-tab={tab} aria-selected={statusTab === tab} className={statusTab === tab ? 'dsh-taskm-tab is-on' : 'dsh-taskm-tab'} onClick={() => handleSelectTab(tab)}>
                <span>{t(`filter${tab.charAt(0).toUpperCase()}${tab.slice(1)}`)}</span>
                <span className="dsh-taskm-count">{counts[tab]}</span>
              </button>
            ))}
          </div>
        ) : <div className="dsh-taskm-tabs-spacer" />}
        <select data-project-filter="" className="dsh-taskm-select" value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)} aria-label={t('allProjects')}>
          <option value="">{t('allProjects')}</option>
          {projectOptions.map((p) => <option key={p} value={p}>{shortPath(p)}</option>)}
        </select>
        {viewMode === 'list' && counts.paused > 0 ? (
          <button type="button" data-action="resume-all-paused" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busyAction !== null} onClick={() => { void handleResumeAllPaused() }}>
            {`${t('resumeAllPaused')} (${counts.paused})`}
          </button>
        ) : null}
        {viewMode === 'list' && counts.failed > 0 ? (
          <button type="button" data-action="retry-all-failed" className="dsh-taskm-btn" disabled={busyAction !== null} onClick={() => { void handleRetryAllFailed() }}>
            {`${t('retryAllFailed')} (${counts.failed})`}
          </button>
        ) : null}
      </div>

      {bulkNotice ? (
        <div className={`dsh-taskm-banner ${bulkNotice.isError ? 'is-error' : 'is-notice'}`} role={bulkNotice.isError ? 'alert' : 'status'} data-bulk-notice="">
          <span className="dsh-taskm-banner-text">{bulkNotice.text}</span>
          <button type="button" className="dsh-taskm-btn" onClick={() => setBulkNotice(null)}>{t('close')}</button>
        </div>
      ) : null}

      {viewMode === 'list' && showDecisionsPanel && unresolvedDecisionCount > 0 ? (
        <PendingDecisionsSection
          localeId={localeId}
          decisions={projectFilter ? pendingDecisions.filter((d) => d.project === projectFilter) : pendingDecisions}
          busy={busyAction}
          onResolved={(msg) => { setBulkNotice({ text: msg, isError: false }); void fetchState(false) }}
        />
      ) : null}

      {viewMode === 'acceptance' ? (
        <AcceptanceWorkbenchView
          localeId={localeId}
          tasks={tasks}
          batches={acceptanceBatches}
          systemMode={systemMode}
          projectFilter={projectFilter}
          structureReview={structureReview}
          onRefresh={() => { void fetchState(false) }}
          onOpenSession={openSession}
          onSelectTask={(tid) => { setSelectedId(tid); setViewMode('list'); setMobileDetailOpen(true) }}
          onNotice={(text, isError = false) => setBulkNotice({ text, isError })}
        />
      ) : viewMode === 'graph' ? (
        <ProjectGraphView
          project={projectFilter || projectOptions[0] || ''}
          graph={graphs.find((g) => g.project === (projectFilter || projectOptions[0]))}
          tasks={tasks}
          timeline={timeline}
          routing={routing}
          localeId={localeId}
          onOpenSession={openSession}
          onSelectTask={(tid) => { setSelectedId(tid); setViewMode('list'); setMobileDetailOpen(true) }}
          onRefresh={() => { void fetchState(false) }}
          renderMarkdown={(md) => <MarkdownView text={md} />}
          readerFontSize={readerFontSize}
          onReaderFontChange={setReaderFontSize}
        />
      ) : (<div className="dsh-taskm-split">
        <section className="dsh-taskm-list-pane" aria-label={t('sideLabel')}>
          {loading && tasks.length === 0 ? (
            <div className="dsh-taskm-empty" role="status" aria-live="polite">{t('loading')}</div>
          ) : filtered.length === 0 && !(statusTab === 'awaitingAcceptance' && pendingGates.length > 0) ? (
            <div className="dsh-taskm-empty">
              {tasks.length === 0 ? t('emptyTasks') : statusTab === 'awaitingAcceptance' ? t('acceptanceEmpty') : t('emptyFiltered')}
            </div>
          ) : (
            <>
              {statusTab === 'awaitingAcceptance' && pendingGates.length > 0 ? (
                <>
                  <div className="dsh-taskm-list-group-head" data-acceptance-gates-group="">
                    <span>{t('acceptanceGatesGroup')}</span>
                    <span className="dsh-taskm-count">{pendingGates.length}</span>
                  </div>
                  {pendingGates.map((item) => {
                    const isSel = activeGate?.key === item.key
                    const readyPreview = item.goals.filter((g) => g.state === 'ready').map((g) => g.goalTitle).join(' / ')
                    return (
                      <button
                        key={item.key}
                        type="button"
                        data-acceptance-gate={item.gate.id}
                        aria-current={isSel ? 'true' : undefined}
                        className={isSel ? 'dsh-taskm-card is-gate is-selected' : 'dsh-taskm-card is-gate'}
                        onClick={() => { setSelectedGateKey(item.key); setDetailError(null); setAcceptanceNotice(null); setMobileDetailOpen(true) }}
                      >
                        <div className="dsh-taskm-card-head">
                          <span className="dsh-taskm-badge" data-status="done">{`${t('gateReadyPrefix')} ${item.readyGoalIds.length}`}</span>
                          <span className="dsh-taskm-card-title" title={item.gate.title}>{item.gate.title}</span>
                        </div>
                        <div className="dsh-taskm-card-meta">
                          <span>{shortPath(item.project)}</span>
                          <span className={item.gate.blocking ? 'dsh-taskm-pill is-warn' : 'dsh-taskm-pill'}>
                            {item.gate.blocking ? t('gateHard') : t('gateSoft')}
                          </span>
                          <span className="dsh-taskm-pill is-await-accept">{`${item.readyGoalIds.length}/${item.gate.goalIds.length}`}</span>
                        </div>
                        {readyPreview ? <div className="dsh-taskm-card-sub" title={readyPreview}>{readyPreview}</div> : null}
                      </button>
                    )
                  })}
                  {filtered.length > 0 ? (
                    <div className="dsh-taskm-list-group-head" data-acceptance-tasks-group="">
                      <span>{t('acceptanceTasksGroup')}</span>
                      <span className="dsh-taskm-count">{filtered.length}</span>
                    </div>
                  ) : null}
                </>
              ) : null}
              {filtered.map((task) => {
                const openQ = openQuestions(task)
                const unread = isUnreadDone(task)
                const awaitingAcceptance = isAwaitingAcceptance(task, readyGoalKeys, gatedGoalKeys)
                const readyGateCount = linkedGatesForTask(task, tasks, graphs).filter((l) => l.state === 'ready').length
                const isSel = activeGate === null && selectedTask?.id === task.id
                return (
                  <button key={task.id} type="button" data-task-id={task.id} aria-current={isSel ? 'true' : undefined} className={isSel ? 'dsh-taskm-card is-selected' : 'dsh-taskm-card'} onClick={() => { setSelectedGateKey(null); setSelectedId(task.id); setDetailError(null); setMobileDetailOpen(true) }}>
                    <div className="dsh-taskm-card-head">
                      <StatusBadge status={task.status} localeId={localeId} />
                      <span className="dsh-taskm-card-title" title={task.title}>{task.title}</span>
                      {unread ? <span className="dsh-taskm-unread-dot" data-unread-dot="true" title={t('filterAwaitingAcceptance')} aria-label={t('filterAwaitingAcceptance')} /> : null}
                    </div>
                    <div className="dsh-taskm-card-meta">
                      <span>{shortPath(task.project || task.directory)}</span>
                      {task.status === 'running' && task.phase === 'testing' ? (
                        <span className="dsh-taskm-pill is-await-accept" data-task-phase="testing">
                          {task.testRound && task.testRound > 0 ? `${t('phaseTesting')} #${task.testRound}` : t('phaseTesting')}
                        </span>
                      ) : task.status === 'running' ? (
                        <span className="dsh-taskm-pill" data-task-phase="dev">{t('phaseDev')}</span>
                      ) : null}
                      {task.batch ? <span className="dsh-taskm-pill">{task.batch}</span> : null}
                      {task.model ? <span className="dsh-taskm-pill" title={task.model}>{shortModelName(task.model)}</span> : null}
                      {task.testModel ? <span className="dsh-taskm-pill" title={task.testModel}>{`${t('openTest')}: ${shortModelName(task.testModel)}`}</span> : null}
                      {(task.attachments?.length ?? 0) > 0 ? (
                        <span className="dsh-taskm-pill" data-task-attachments-count={task.attachments!.length}>{`${t('attachCountLabel')} ${task.attachments!.length}`}</span>
                      ) : null}
                      {task.needsAttention ? <span className="dsh-taskm-pill is-warn" data-needs-attention="true">{t('needsAttentionLabel')}</span> : null}
                      {openQ.length > 0 ? <span className="dsh-taskm-pill is-warn" data-open-questions={openQ.length}>{`${t('statusWaiting')} ${openQ.length}`}</span> : null}
                      {task.structureReview?.pending ? <span className="dsh-taskm-pill is-warn" data-structure-review-pending="true">{t('structureReviewPending')}</span> : null}
                      {awaitingAcceptance ? (
                        <span className={task.needsReview && readyGateCount === 0 ? 'dsh-taskm-pill is-warn' : 'dsh-taskm-pill is-await-accept'} data-awaiting-acceptance="true">
                          {readyGateCount > 0 ? `${t('gateReadyCountLabel')} ${readyGateCount}` : task.needsReview ? t('needsReview') : t('filterAwaitingAcceptance')}
                        </span>
                      ) : null}
                    </div>
                    {task.status === 'paused' ? (
                      <div className="dsh-taskm-card-sub" data-pause-reason={task.pauseReason ?? ''} title={task.pauseReason ?? ''}>
                        {`${pauseSourceText(task)}${task.pauseReason ? `：${task.pauseReason}` : ''}`}
                      </div>
                    ) : null}
                  </button>
                )
              })}
            </>
          )}
        </section>

        <section className="dsh-taskm-detail-pane dsh-taskm-reader">
          {activeGate !== null ? (
            <>
              <button type="button" className="dsh-taskm-btn dsh-taskm-back" onClick={() => setMobileDetailOpen(false)}>{t('backToList')}</button>
              <GateAcceptanceDetail
                item={activeGate}
                routing={routing}
                localeId={localeId}
                busy={busyAction}
                error={detailError}
                notice={acceptanceNotice}
                onDismissNotice={() => setAcceptanceNotice(null)}
                onAcceptGate={handleAcceptGate}
                onRejectGoal={handleRejectGoal}
                onRerunAcceptance={(proj, gid) => handleGateEscape(proj, gid, 'rerun_acceptance')}
                onSkipAcceptance={(proj, gid) => handleGateEscape(proj, gid, 'skip_acceptance')}
                onSelectTask={(tid) => { setSelectedGateKey(null); setSelectedId(tid); setMobileDetailOpen(true) }}
                onOpenSession={openSession}
                onOpenGraph={(proj) => { setProjectFilter(proj); setViewMode('graph') }}
                renderMarkdown={(md) => <MarkdownView text={md} />}
              />
            </>
          ) : selectedTask === null ? (
            <div className="dsh-taskm-empty">{t('selectHint')}</div>
          ) : (
            <>
              <button type="button" className="dsh-taskm-btn dsh-taskm-back" onClick={() => setMobileDetailOpen(false)}>{t('backToList')}</button>
              <div className="dsh-taskm-detail-head">
                <StuckAndPauseBanners task={selectedTask} localeId={localeId} />
                {selectedTask.status === 'paused' ? (
                  <div className="dsh-taskm-section" data-pause-reason-section="true">
                    <h3 className="dsh-taskm-section-title">{t('pauseReasonLabel')}</h3>
                    <p className="dsh-taskm-content" data-pause-reason="">{selectedTask.pauseReason ?? '—'}</p>
                    <div className="dsh-taskm-q-rec">{`${t('pauseSourceLabel')}: ${pauseSourceText(selectedTask)}`}</div>
                  </div>
                ) : null}
                <div className="dsh-taskm-meta-row">
                  {selectedTask.displayCode ? <span className="dsh-taskm-pill" data-display-code={selectedTask.displayCode}>{selectedTask.displayCode}</span> : null}
                  {selectedTask.requirementId ? <span className="dsh-taskm-pill">{selectedTask.requirementId.toUpperCase()}</span> : null}
                  {selectedTask.lockedDone ? <span className="dsh-taskm-pill is-await-accept" data-locked-done="true">{t('lockedDoneBadge')}</span> : null}
                  {selectedTask.verifiedUnmerged ? <span className="dsh-taskm-pill is-warn" data-verified-unmerged="true">verified-unmerged</span> : null}
                  <StatusBadge status={selectedTask.status} localeId={localeId} />
                  {selectedTask.status === 'running' && selectedTask.phase === 'testing' ? (
                    <span className="dsh-taskm-pill is-await-accept" data-detail-phase="testing">
                      {selectedTask.testRound && selectedTask.testRound > 0 ? `${t('phaseTesting')} #${selectedTask.testRound}` : t('phaseTesting')}
                    </span>
                  ) : selectedTask.status === 'running' ? (
                    <span className="dsh-taskm-pill" data-detail-phase="dev">{t('phaseDev')}</span>
                  ) : null}
                  {selectedTask.testModel ? <span className="dsh-taskm-pill" title={selectedTask.testModel}>{`${t('openTest')}: ${shortModelName(selectedTask.testModel)}`}</span> : null}
                  {isAwaitingAcceptance(selectedTask, readyGoalKeys, gatedGoalKeys) ? (
                    <span className={selectedTask.needsReview ? 'dsh-taskm-pill is-warn' : 'dsh-taskm-pill is-await-accept'} data-awaiting-acceptance="true">
                      {selectedTask.needsReview ? t('needsReview') : t('filterAwaitingAcceptance')}
                    </span>
                  ) : null}
                  {selectedTask.source ? <span className="dsh-taskm-pill" data-task-source={selectedTask.source}>{`${t('sourceLabel')}: ${selectedTask.source}`}</span> : null}
                  <span className="dsh-taskm-pill">{selectedTask.runMode === 'worktree' ? t('runWorktree') : t('runCwd')}</span>
                  {selectedTask.worktreeBranch ? <span className="dsh-taskm-pill">{selectedTask.worktreeBranch}</span> : null}
                  {selectedTask.batch ? <span className="dsh-taskm-pill">{selectedTask.batch}</span> : null}
                  {selectedTask.model ? <span className="dsh-taskm-pill" data-task-model={selectedTask.model} title={selectedTask.modelHistory?.map((h) => h.model).join(' → ') || selectedTask.model}>{`${t('modelLabel')}: ${shortModelName(selectedTask.model)}`}</span> : null}
                  {selectedTask.autoRetries > 0 ? <span className="dsh-taskm-pill">{`${t('retriesLabel')} ${selectedTask.autoRetries}`}</span> : null}
                  {selectedTask.needsAttention ? <span className="dsh-taskm-pill is-warn" data-needs-attention="true">{t('needsAttentionLabel')}</span> : null}
                  {selectedTask.retryBudgetUsed ? <span className="dsh-taskm-pill" data-retry-budget={selectedTask.retryBudgetUsed}>{`${t('retryBudgetLabel')} ${selectedTask.retryBudgetUsed}`}</span> : null}
                  {selectedNextRetry !== undefined && selectedNextRetry > 0 ? <span className="dsh-taskm-pill" data-next-retry-at={selectedNextRetry}>{`${t('nextRetryLabel')} ${formatRelativeTime(selectedNextRetry, localeId)}`}</span> : null}
                  {selectedEscalation > 0 ? <span className="dsh-taskm-pill" data-escalation-index={selectedEscalation}>{`${t('escalationLabel')} ${selectedEscalation}`}</span> : null}
                  <span className="dsh-taskm-pill">{shortPath(selectedTask.project || selectedTask.directory)}</span>
                  <span className="dsh-taskm-pill">{formatRelativeTime(selectedTask.updatedAt, localeId)}</span>
                </div>
                <h2 className="dsh-taskm-detail-title">{selectedTask.title}</h2>
                <div className="dsh-taskm-actions">
                  {selectedTask.status === 'queued' ? (
                    <button type="button" data-action="start" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busyAction !== null} onClick={() => { void handleStart(selectedTask) }}>{t('startExec')}</button>
                  ) : null}
                  {isUnreadDone(selectedTask) && isAwaitingAcceptance(selectedTask, readyGoalKeys, gatedGoalKeys) ? (
                    <button type="button" data-action="acknowledge" className="dsh-taskm-btn dsh-taskm-btn-success" disabled={busyAction !== null} onClick={() => { void handleStatusAction(selectedTask, 'acknowledge') }}>{t('acknowledge')}</button>
                  ) : null}
                  {selectedTask.status === 'paused' ? (
                    <button type="button" data-action="resume" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busyAction !== null} onClick={() => { void handleStatusAction(selectedTask, 'resume') }}>{t('resumeTask')}</button>
                  ) : selectedTask.status === 'queued' || selectedTask.status === 'running' ? (
                    <button type="button" data-action="pause" className="dsh-taskm-btn" disabled={busyAction !== null} onClick={() => { void handleStatusAction(selectedTask, 'pause') }}>{t('pauseTask')}</button>
                  ) : null}
                  {(selectedTask.status === 'paused' && selectedTask.testSessionId) ? (
                    <button type="button" data-action="continue_test" className="dsh-taskm-btn" disabled={busyAction !== null} onClick={() => { void handleStatusAction(selectedTask, 'continue_test') }}>{t('continueTest')}</button>
                  ) : null}
                  {(selectedTask.phase === 'testing' && selectedTask.status !== 'done') ? (
                    <button type="button" data-action="skip_test" className="dsh-taskm-btn" disabled={busyAction !== null} onClick={() => { void handleStatusAction(selectedTask, 'skip_test') }}>{t('skipTest')}</button>
                  ) : null}
                  {selectedTask.status === 'done' || selectedTask.status === 'failed' ? (
                    <button type="button" data-action="rework-toggle" className="dsh-taskm-btn" disabled={busyAction !== null} onClick={() => setReworkOpen((v) => !v)}>{t('reworkEscalateBtn')}</button>
                  ) : null}
                  {selectedTask.status === 'failed' || selectedTask.status === 'done' || selectedTask.status === 'waiting' ? (
                    <button type="button" data-action="retry" className="dsh-taskm-btn" disabled={busyAction !== null} onClick={() => { void handleStatusAction(selectedTask, 'retry') }}>{t('retryExec')}</button>
                  ) : null}
                  {selectedTask.status !== 'failed' && selectedTask.status !== 'done' ? (
                    <button type="button" data-action="fail" className="dsh-taskm-btn" disabled={busyAction !== null} onClick={() => { void handleStatusAction(selectedTask, 'fail') }}>{t('markFailed')}</button>
                  ) : null}
                  <button type="button" data-action="delete" className="dsh-taskm-btn dsh-taskm-btn-danger" disabled={busyAction !== null} onClick={() => { void handleStatusAction(selectedTask, 'delete') }}>{t('deleteTask')}</button>
                </div>
                {(globalSid || projectSid || execSid || testSid) ? (
                  <div className="dsh-taskm-sessions">
                    {globalSid ? <button type="button" className="dsh-taskm-btn" data-session-id={globalSid} onClick={() => openSession(globalSid)}>{t('openGlobal')}</button> : null}
                    {projectSid ? <button type="button" className="dsh-taskm-btn" data-session-id={projectSid} onClick={() => openSession(projectSid)}>{t('openProject')}</button> : null}
                    {execSid ? <button type="button" className="dsh-taskm-btn" data-session-id={execSid} onClick={() => openSession(execSid)}>{t('openExec')}</button> : null}
                    {testSid ? <button type="button" className="dsh-taskm-btn" data-session-id={testSid} onClick={() => openSession(testSid)}>{t('openTest')}</button> : null}
                  </div>
                ) : null}
              </div>

              {detailError ? <div className="dsh-taskm-banner is-error" role="alert">{detailError}</div> : null}
              {acceptanceNotice ? (
                <div className="dsh-taskm-banner is-notice" role="status">
                  <span className="dsh-taskm-banner-text">{acceptanceNotice}</span>
                  <button type="button" className="dsh-taskm-btn" onClick={() => setAcceptanceNotice(null)}>{t('close')}</button>
                </div>
              ) : null}
              {selectedTaskGates.length > 0 ? (
                <TaskGateAcceptanceSection
                  task={selectedTask}
                  linkedGates={selectedTaskGates}
                  routing={routing}
                  localeId={localeId}
                  busy={busyAction}
                  onAcceptGate={handleAcceptGate}
                  onRejectGoal={handleRejectGoal}
                  onOpenGatePanel={(gateKey) => { setStatusTab('awaitingAcceptance'); setSelectedGateKey(gateKey); setMobileDetailOpen(true) }}
                />
              ) : null}
              {reworkOpen ? (
                <div className="dsh-taskm-section" data-rework-box="">
                  {(() => {
                    const nextM = nextEscalatedModel(selectedTask, routing.escalationLadder)
                    return nextM ? <span className="dsh-taskm-hint-inline">{`${t('nextModelHint')}：${nextM}`}</span> : null
                  })()}
                  <textarea className="dsh-taskm-textarea" rows={3} data-rework-input="" value={reworkReason} placeholder={t('reworkPlaceholder')} onChange={(e) => setReworkReason(e.target.value)} />
                  <div className="dsh-taskm-actions">
                    <button type="button" data-rework-submit="" className="dsh-taskm-btn dsh-taskm-btn-primary" disabled={busyAction !== null} onClick={async () => { await handleStatusAction(selectedTask, 'rework', reworkReason.trim() || undefined); setReworkReason(''); setReworkOpen(false) }}>{t('reworkEscalateBtn')}</button>
                    <button type="button" className="dsh-taskm-btn" onClick={() => setReworkOpen(false)}>{t('cancel')}</button>
                  </div>
                </div>
              ) : null}

              <div className="dsh-taskm-section">
                <p className="dsh-taskm-content">{selectedTask.content}</p>
              </div>

              <TaskAttachments task={selectedTask} localeId={localeId} />


              {selectedTask.questions.length > 0 ? (
                <div className="dsh-taskm-section" data-decision-log="">
                  <h3 className="dsh-taskm-section-title">{t('questionsTitle')}</h3>
                  {selectedTask.questions.map((q) => {
                    const source = questionAnswerSource(q)
                    const autoAnswered = isAutoAnsweredQuestion(q)
                    const defaultAns = questionDefaultAnswer(q)
                    return (
                      <div key={q.id} className="dsh-taskm-q-card" data-question-id={q.id} data-answer-source={source ?? 'open'}>
                        <div className="dsh-taskm-meta-row">
                          {q.safety ? <span className="dsh-taskm-pill is-warn" data-safety-gate={q.safety}>{`${t('safetyGateLabel')}: ${q.safety}`}</span> : null}
                          {q.answer ? (
                            <span className={autoAnswered ? 'dsh-taskm-pill is-await-accept' : 'dsh-taskm-pill'} data-answer-source-pill={source ?? 'user'}>
                              {answerSourceLabel(t, source)}
                            </span>
                          ) : q.blocking || q.safety ? (
                            <span className="dsh-taskm-pill is-warn" data-awaiting-human="true">{t('pendingHumanTag')}</span>
                          ) : null}
                          {q.answer?.overriddenFrom ? (
                            <span className="dsh-taskm-pill" data-overridden-from={q.answer.overriddenFrom}>{`${t('overrideFromLabel')} ${q.answer.overriddenFrom}`}</span>
                          ) : null}
                        </div>
                        <div className="dsh-taskm-q-text"><MarkdownView text={q.text} {...linkMenuProp} /></div>
                        {q.recommendation ? (
                          <div className="dsh-taskm-q-rec">
                            <span className="dsh-taskm-q-label">{`${t('recommendation')}: `}</span>
                            <MarkdownView text={q.recommendation} {...linkMenuProp} />
                          </div>
                        ) : null}
                        {q.defaultAnswer && q.defaultAnswer !== q.recommendation ? (
                          <div className="dsh-taskm-q-rec" data-default-answer="">
                            <span className="dsh-taskm-q-label">{`${t('defaultAnswerLabel')}: `}</span>
                            <MarkdownView text={q.defaultAnswer} {...linkMenuProp} />
                          </div>
                        ) : null}
                        {q.answer ? (
                          <>
                            <div className="dsh-taskm-q-rec">
                              <span className="dsh-taskm-q-label">{`${t('answeredLabel')}: `}</span>
                              <MarkdownView text={q.answer.text} {...linkMenuProp} />
                            </div>
                            {autoAnswered ? (
                              <div className="dsh-taskm-q-reply" data-override-window={q.id}>
                                <button type="button" className="dsh-taskm-btn" data-override-toggle={q.id} disabled={busyAction !== null} onClick={() => setOverrideOpen((prev) => ({ ...prev, [q.id]: !prev[q.id] }))}>{t('overrideAnswerBtn')}</button>
                                {overrideOpen[q.id] ? (
                                  <>
                                    <input className="dsh-taskm-input" data-override-input={q.id} value={replyDrafts[q.id] ?? ''} placeholder={t('replyPlaceholder')} onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [q.id]: e.target.value }))} />
                                    <button type="button" className="dsh-taskm-btn dsh-taskm-btn-primary" data-override-submit={q.id} disabled={busyAction !== null || (replyDrafts[q.id] ?? '').trim() === ''} onClick={() => { void handleAnswer(selectedTask.id, q.id, replyDrafts[q.id] ?? '') }}>{t('sendReply')}</button>
                                  </>
                                ) : null}
                              </div>
                            ) : null}
                          </>
                        ) : (
                          <div className="dsh-taskm-q-reply">
                            {q.options?.filter((o) => o.label.trim()).map(({ label }, i) => (
                              <button type="button" className="dsh-taskm-btn" key={i} data-reply-option={label} disabled={busyAction !== null}
                                onClick={() => setReplyDrafts((prev) => ({ ...prev, [q.id]: label }))}>{label}</button>
                            ))}
                            <input className="dsh-taskm-input" aria-label={q.text} data-reply-input={q.id} value={replyDrafts[q.id] ?? ''} placeholder={t('replyPlaceholder')} onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [q.id]: e.target.value }))} />
                            <button type="button" className="dsh-taskm-btn dsh-taskm-btn-primary" data-reply-submit={q.id} disabled={busyAction !== null || (replyDrafts[q.id] ?? '').trim() === ''} onClick={() => { void handleAnswer(selectedTask.id, q.id, replyDrafts[q.id] ?? '') }}>{t('sendReply')}</button>
                            {defaultAns ? (
                              <button type="button" className="dsh-taskm-btn" data-accept-recommendation={q.id} disabled={busyAction !== null} onClick={() => { void handleAnswer(selectedTask.id, q.id, defaultAns) }}>{t('acceptRec')}</button>
                            ) : null}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              ) : null}

              {(() => {
                const allReports = selectedTask.reports && selectedTask.reports.length > 0
                  ? selectedTask.reports
                  : (selectedTask.report ? [selectedTask.report] : [])
                if (allReports.length === 0) return null
                const latest = allReports[allReports.length - 1]!
                const older = allReports.slice(0, -1).reverse()
                return (
                  <div className="dsh-taskm-section" data-report-section="">
                    <div className="dsh-taskm-report-head">
                      <h3 className="dsh-taskm-section-title">{t('reportTitle')}</h3>
                      <span className="dsh-taskm-pill" data-report-tag="">
                        {latest.status === 'reply' ? t('reportReplyTag') : `${t('reportLatestTag')} #${allReports.length}`}
                      </span>
                      <span className="dsh-taskm-meta">{formatRelativeTime(latest.at, localeId)}</span>
                    </div>
                    <MarkdownView text={latest.text} {...linkMenuProp} />
                    {latest.evidence && latest.evidence.length > 0 ? (
                      <>
                        <h4 className="dsh-taskm-section-title">{t('evidenceTitle')}</h4>
                        <ul className="dsh-taskm-evidence">
                          {latest.evidence.map((ev, idx) => <li key={idx}>{ev}</li>)}
                        </ul>
                      </>
                    ) : null}
                    {older.length > 0 ? (
                      <details className="dsh-taskm-report-history" data-report-history="">
                        <summary>{`${t('reportHistoryTitle')} (${older.length})`}</summary>
                        <div className="dsh-taskm-report-history-list">
                          {older.map((rep, idx) => (
                            <div key={`${rep.at}-${idx}`} className="dsh-taskm-report-item">
                              <div className="dsh-taskm-report-head">
                                <span className="dsh-taskm-pill">{`#${older.length - idx}`}</span>
                                <span className="dsh-taskm-meta">{formatRelativeTime(rep.at, localeId)}</span>
                              </div>
                              <MarkdownView text={rep.text} {...linkMenuProp} />
                              {rep.evidence && rep.evidence.length > 0 ? (
                                <ul className="dsh-taskm-evidence">
                                  {rep.evidence.map((ev, eIdx) => <li key={eIdx}>{ev}</li>)}
                                </ul>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      </details>
                    ) : null}
                  </div>
                )
              })()}
              {selectedAudit.length > 0 ? <DecisionsAuditSection localeId={localeId} decisions={selectedAudit} /> : null}
            </>
          )}
        </section>
      </div>)}

      {routingModalOpen ? (
        <ModelRoutingModal
          localeId={localeId}
          initialRouting={routing}
          availableModels={availableModels}
          warnings={routingWarnings}
          onClose={() => setRoutingModalOpen(false)}
          onSaved={(saved, warnings) => { setRouting(saved); setRoutingWarnings([...warnings]) }}
          readerFontSize={readerFontSize}
          onReaderFontChange={setReaderFontSize}
        />
      ) : null}

      {dispatchModalOpen ? (
        <DispatchModal
          localeId={localeId}
          text={dispatchText}
          project={dispatchProject}
          workspaces={context?.workspaces ?? []}
          extraProjects={projectOptions}
          submitting={dispatching}
          error={dispatchErr}
          onTextChange={setDispatchText}
          onProjectChange={setDispatchProject}
          onClose={closeDispatchModal}
          onSubmit={submitDispatch}
        />
      ) : null}

      {modalOpen ? (
        <CreateTaskModal
          localeId={localeId}
          context={context}
          onClose={closeModal}
          onCreated={(created) => {
            pollGuardRef.current.invalidate()
            applyTaskUpdate(created)
            setSelectedId(created.id)
            setMobileDetailOpen(true)
            closeModal()
          }}
        />
      ) : null}
    </div>
  )
}
