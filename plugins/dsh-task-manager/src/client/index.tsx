/**
 * dsh-task-manager — browser half.
 *
 * Two contributions, both additive over the official GUI:
 *  1. A sidebar panel entry ("task-manager"), seated in the sidebar icon row at
 *     the same level as the other plugin pages.
 *  2. A `main` panel behind that entry, rendering the full Dracula Operate-mode
 *     task workbench: List / 6-column Kanban Board / By Project views, quick
 *     dispatch, dialogs, and task detail.
 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement, RefObject } from 'react'
import {
  AlertIcon,
  BackIcon,
  BoardIcon,
  CheckIcon,
  ChevronIcon,
  ClipboardCheckIcon,
  CloseIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileTextIcon,
  FolderIcon,
  ListIcon,
  ManagedStatusIcon,
  PlayIcon,
  PlusIcon,
  QuestionIcon,
  RefreshIcon,
  SendIcon,
  SettingsIcon,
  SidebarIcon,
  StatusIcon,
  TerminalIcon,
  TrashIcon,
} from './icons'
import {
  ApiError,
  DICTS,
  SITUATIONS,
  SITUATION_CLASS,
  STATUSES,
  STATUS_CLASS,
  UNASSIGNED_PROJECT,
  UNCATEGORIZED,
  autoTitle,
  buildContextUrl,
  buildCreatePayload,
  buildProjectGroups,
  createPollGuard,
  filterTasks,
  formatRelativeTime as formatRelativeTimeBase,
  formatTimestamp,
  hasOpenQuestions,
  isAbortError,
  lookupTranslation,
  parseApiError,
  readActiveSessionId,
  resolveCategoryFilter,
  resolveLocaleId,
  runModeLabel,
  shortPath,
  shortSessionId,
  shouldShowReplyBox,
  statusLabel,
  validateNewTaskForm,
  wrapMarkdownTables,
  type BuildCreatePayloadInput,
  type ClientContext,
  type ContextInfo,
  type ConversationSummary,
  type LocaleSnapshot,
  type ManagedCard,
  type ManagedStatus,
  type ManagedView,
  type NewTaskFormInput,
  type NewTaskValidationErrorKey,
  type PollGuard,
  type ProjectGroup,
  type ProjectSummary,
  type RunMode,
  type Status,
  type Task,
  type TaskFilterOptions,
  type TaskFilterResult,
  type TaskFilterTab,
  type TaskNextStep,
  type TaskQuestion,
  type TaskReport,
  type TaskSituation,
  type TaskTestDoc,
  type Translate,
  type ViewMode,
  type WorktreeRow,
} from './model'
import { CLIENT_CSS, installStyles } from './styles'

export {
  ApiError,
  CLIENT_CSS,
  DICTS,
  SITUATIONS,
  SITUATION_CLASS,
  STATUSES,
  STATUS_CLASS,
  UNASSIGNED_PROJECT,
  UNCATEGORIZED,
  autoTitle,
  buildContextUrl,
  buildCreatePayload,
  buildProjectGroups,
  createPollGuard,
  filterTasks,
  hasOpenQuestions,
  installStyles,
  parseApiError,
  readActiveSessionId,
  resolveCategoryFilter,
  resolveLocaleId,
  shortPath,
  shouldShowReplyBox,
  validateNewTaskForm,
  wrapMarkdownTables,
  type BuildCreatePayloadInput,
  type ClientContext,
  type ContextInfo,
  type ConversationSummary,
  type LocaleSnapshot,
  type NewTaskFormInput,
  type NewTaskValidationErrorKey,
  type PollGuard,
  type ProjectGroup,
  type ProjectSummary,
  type RunMode,
  type Status,
  type Task,
  type TaskFilterOptions,
  type TaskFilterResult,
  type TaskFilterTab,
  type TaskNextStep,
  type TaskQuestion,
  type TaskReport,
  type TaskSituation,
  type TaskTestDoc,
  type Translate,
  type ViewMode,
  type WorktreeRow,
}

/** Required services: the slot registry and the locale dictionaries. */
export const inject = ['slots', 'locale'] as const

/** Namespace for the locale dictionaries registered into the official locale service. */
const NS = 'dshTaskManager'

// Module-level bridges populated by apply() and reset on plugin dispose.
let clientCtx: unknown
let currentLocaleId = 'zh'
let localeRevision = 0
const localeListeners = new Set<() => void>()
let currentActiveSessionId: string | undefined
let activeSessionRevision = 0
const activeSessionListeners = new Set<() => void>()
const dialogStack: symbol[] = []
let translate: Translate = (key) => lookupTranslation(currentLocaleId, key)

/** Format epoch seconds/ms as localized relative time using the active plugin locale by default. */
export function formatRelativeTime(value: number, locale = currentLocaleId, now = Date.now()): string {
  return formatRelativeTimeBase(value, locale, now)
}

function notifyLocaleListeners(): void {
  localeRevision += 1
  for (const listener of localeListeners) listener()
}

function subscribeLocale(listener: () => void): () => void {
  localeListeners.add(listener)
  return () => { localeListeners.delete(listener) }
}

function getLocaleVersion(): string {
  return `${currentLocaleId}#${localeRevision}`
}

function useLocaleId(): string {
  useSyncExternalStore(subscribeLocale, getLocaleVersion, getLocaleVersion)
  return currentLocaleId
}

function notifyActiveSessionListeners(): void {
  activeSessionRevision += 1
  for (const listener of activeSessionListeners) listener()
}

function subscribeActiveSession(listener: () => void): () => void {
  activeSessionListeners.add(listener)
  return () => { activeSessionListeners.delete(listener) }
}

function getActiveSessionVersion(): string {
  return `${currentActiveSessionId ?? ''}#${activeSessionRevision}`
}

function useActiveSessionId(): string | undefined {
  useSyncExternalStore(subscribeActiveSession, getActiveSessionVersion, getActiveSessionVersion)
  return currentActiveSessionId ?? readActiveSessionId(clientCtx)
}

/** Reset all module-level plugin state on dispose (or between tests). */
export function resetClientModuleState(): void {
  clientCtx = undefined
  currentLocaleId = 'zh'
  localeRevision = 0
  localeListeners.clear()
  currentActiveSessionId = undefined
  activeSessionRevision = 0
  activeSessionListeners.clear()
  dialogStack.length = 0
  translate = (key) => lookupTranslation(currentLocaleId, key)
}

async function getJSON<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', signal })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw parseApiError(response.status, body)
  return body as T
}

async function postJSON<T>(path: string, payload: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
  const body: unknown = await response.json().catch(() => null)
  if (!response.ok) throw parseApiError(response.status, body)
  return body as T
}

/** Jump to a conversation: switch the shell to it (no full page reload). */
function openConversation(sessionId: string): void {
  try {
    const get = (clientCtx as { get?: (name: string) => unknown } | undefined)?.get
    if (typeof get !== 'function') return
    const nav = get.call(clientCtx, 'uiWorkspace') as { openSession?: (id: string) => void } | undefined
    nav?.openSession?.(sessionId)
  } catch {
    // The shell owns navigation; a missing service must never break the panel.
  }
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

/**
 * Unified modal accessibility hook: initial focus, Tab focus trap, focus restoration
 * on close, and stacked Escape handling (only the topmost dialog handles ESC).
 */
function useDialogA11y(dialogRef: RefObject<HTMLDivElement | null>, onClose: () => void, disabled = false): void {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    const token = Symbol('dsh-taskm-dialog')
    dialogStack.push(token)
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialogEl = dialogRef.current
    if (dialogEl !== null) {
      const focusables = dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      const target = focusables[0] ?? dialogEl
      target.focus()
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (dialogStack[dialogStack.length - 1] !== token) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (!disabledRef.current) onCloseRef.current()
        return
      }
      if (event.key === 'Tab') {
        const rootEl = dialogRef.current
        if (rootEl === null) return
        const focusables = Array.from(rootEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
        if (focusables.length === 0) {
          event.preventDefault()
          rootEl.focus()
          return
        }
        const first = focusables[0] as HTMLElement
        const last = focusables[focusables.length - 1] as HTMLElement
        const active = document.activeElement
        if (event.shiftKey) {
          if (active === first || !rootEl.contains(active)) {
            event.preventDefault()
            last.focus()
          }
        } else if (active === last || !rootEl.contains(active)) {
          event.preventDefault()
          first.focus()
        }
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      const idx = dialogStack.lastIndexOf(token)
      if (idx !== -1) dialogStack.splice(idx, 1)
      if (previous !== null && previous.isConnected) previous.focus()
    }
  }, [dialogRef])
}

function onCmdEnter(
  event: ReactKeyboardEvent<HTMLTextAreaElement>,
  canSubmit: boolean,
  submit: () => void,
): void {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit) {
    event.preventDefault()
    submit()
  }
}

/** Unified 6-state semantic status badge with inline SVG icon and in-progress pulse dot. */
export function StatusBadge(props: { status: Status; label?: string }): ReactElement {
  const text = props.label ?? statusLabel(translate, props.status)
  return (
    <span className={`dsh-taskm-badge ${STATUS_CLASS[props.status]}`} data-status={props.status}>
      {props.status === 'in-progress' ? <span className="dsh-taskm-pulse-dot" aria-hidden="true" /> : null}
      <StatusIcon status={props.status} size={13} />
      <span>{text}</span>
    </span>
  )
}

function ManagedStatusBadge(props: { status: ManagedStatus }): ReactElement {
  const label = props.status === 'paused'
    ? translate('statusPaused')
    : statusLabel(translate, props.status)
  const cls = props.status === 'paused'
    ? 'dsh-taskm-badge-not-started'
    : STATUS_CLASS[props.status]
  return (
    <span className={`dsh-taskm-badge ${cls}`} data-status={props.status}>
      {props.status === 'in-progress' ? <span className="dsh-taskm-pulse-dot" aria-hidden="true" /> : null}
      <ManagedStatusIcon status={props.status} size={13} />
      <span>{label}</span>
    </span>
  )
}

/** Skeleton shimmer placeholder shown while initial tasks load. */
export function SkeletonList(props: { count?: number }): ReactElement {
  const count = props.count ?? 3
  return (
    <div className="dsh-taskm-skeleton-list" role="status" aria-live="polite" aria-label={translate('loadingTasks')}>
      {Array.from({ length: count }, (_, idx) => (
        <div key={idx} className="dsh-taskm-skeleton-card" aria-hidden="true">
          <div className="dsh-taskm-skeleton-line w-title" />
          <div className="dsh-taskm-skeleton-line w-meta" />
          <div className="dsh-taskm-skeleton-line w-foot" />
        </div>
      ))}
    </div>
  )
}

/** New-task dialog. Fetches context on open; supports cwd, new-worktree, and existing-worktree. */
export function NewTaskDialog(props: {
  sessionId?: string
  context: ContextInfo | null
  contextLoading?: boolean
  contextError?: string | null
  defaultRunMode?: RunMode
  onRetryContext?: () => void
  onClose: () => void
  onCreated: (task: Task) => void
}): ReactElement {
  const [title, setTitle] = useState('')
  const [titleEdited, setTitleEdited] = useState(false)
  const [content, setContent] = useState('')
  const [runMode, setRunMode] = useState<RunMode>(props.defaultRunMode ?? 'cwd')
  const [branch, setBranch] = useState('')
  const [worktreePath, setWorktreePath] = useState(() => props.context?.worktrees[0]?.path ?? '')
  const [directory, setDirectory] = useState(() => props.context?.currentDir ?? '')
  const [repoDirectory, setRepoDirectory] = useState(() => props.context?.repoRoot ?? props.context?.currentDir ?? '')
  const [dirEdited, setDirEdited] = useState(false)
  const [repoDirEdited, setRepoDirEdited] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [needsFinalReview, setNeedsFinalReview] = useState(false)
  const [situation, setSituation] = useState<'' | TaskSituation>('')

  const dialogRef = useRef<HTMLDivElement | null>(null)
  const idPrefix = useId()
  const titleHeadingId = `${idPrefix}-heading`
  const titleInputId = `${idPrefix}-title`
  const contentInputId = `${idPrefix}-content`
  const situationInputId = `${idPrefix}-situation`
  const directoryInputId = `${idPrefix}-directory`
  const repoDirectoryInputId = `${idPrefix}-repo-directory`
  const branchInputId = `${idPrefix}-branch`
  const worktreeInputId = `${idPrefix}-worktree`
  const datalistId = `${idPrefix}-workspace-paths`

  useDialogA11y(dialogRef, props.onClose, saving)

  useEffect(() => {
    if (props.context === null) return
    if (!dirEdited && directory === '') setDirectory(props.context.currentDir)
    if (!repoDirEdited && repoDirectory === '') {
      setRepoDirectory(props.context.repoRoot ?? props.context.currentDir)
    }
    if (worktreePath === '' && props.context.worktrees.length > 0) {
      setWorktreePath(props.context.worktrees[0]?.path ?? '')
    }
  }, [props.context, dirEdited, directory, repoDirEdited, repoDirectory, worktreePath])

  const handleContent = (value: string): void => {
    setContent(value)
    if (!titleEdited) setTitle(autoTitle(value))
  }

  const handleTitle = (value: string): void => {
    setTitleEdited(value.trim() !== '')
    setTitle(value)
  }

  const handleAutoTitle = (): void => {
    setTitle(autoTitle(content))
    setTitleEdited(false)
  }

  const submit = async (): Promise<void> => {
    const effectiveDir = runMode === 'new-worktree' ? repoDirectory : directory
    const validationKey = validateNewTaskForm({
      content,
      runMode,
      directory: effectiveDir,
      worktreeBranch: branch,
      worktreePath,
    })
    if (validationKey !== null) {
      setError(translate(validationKey))
      return
    }
    setSaving(true)
    setError(null)
    try {
      const payload = buildCreatePayload({
        title,
        content,
        runMode,
        directory: effectiveDir,
        worktreeBranch: branch,
        worktreePath,
        needsFinalReview,
        situation,
        sessionId: props.sessionId,
        context: props.context ?? undefined,
      })
      const created = await postJSON<Task>('/plugins/dsh-task-manager/create', payload)
      props.onCreated(created)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('createError'))
    } finally {
      setSaving(false)
    }
  }

  const workspaces = props.context?.workspaces ?? []
  const worktrees = props.context?.worktrees ?? []
  const hasContext = props.context !== null

  return (
    <div
      className="dsh-taskm-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleHeadingId}
      onClick={() => { if (!saving) props.onClose() }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="dsh-taskm-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dsh-taskm-dialog-head">
          <h2 id={titleHeadingId} className="dsh-taskm-dialog-title">{translate('newTask')}</h2>
          <button
            type="button"
            className="dsh-taskm-icon-btn"
            disabled={saving}
            aria-label={translate('close')}
            onClick={props.onClose}
          >
            <CloseIcon size={14} />
          </button>
        </div>

        <form
          className="dsh-taskm-dialog-form"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <div className="dsh-taskm-dialog-body">
            {props.contextLoading === true && !hasContext ? (
              <div className="dsh-taskm-hint" role="status" aria-live="polite">{translate('loading')}</div>
            ) : null}
            {props.contextError !== undefined && props.contextError !== null ? (
              <div className="dsh-taskm-error dsh-taskm-banner" role="alert">
                <span className="dsh-taskm-banner-text">{props.contextError}</span>
                {props.onRetryContext !== undefined ? (
                  <button type="button" className="dsh-taskm-secondary dsh-taskm-btn-sm" onClick={props.onRetryContext}>
                    {translate('retry')}
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="dsh-taskm-field">
              <label className="dsh-taskm-field-label" htmlFor={titleInputId}>{translate('title')}</label>
              <div className="dsh-taskm-title-row">
                <input
                  id={titleInputId}
                  className="dsh-taskm-input"
                  value={title}
                  disabled={saving}
                  placeholder={translate('title')}
                  onChange={(event) => handleTitle(event.target.value)}
                />
                <button type="button" className="dsh-taskm-ghost" disabled={saving} onClick={handleAutoTitle}>
                  {translate('autoTitle')}
                </button>
              </div>
            </div>

            <div className="dsh-taskm-field">
              <label className="dsh-taskm-field-label" htmlFor={contentInputId}>{translate('content')}</label>
              <textarea
                id={contentInputId}
                className="dsh-taskm-textarea"
                value={content}
                disabled={saving}
                placeholder={translate('content')}
                onChange={(event) => handleContent(event.target.value)}
                onKeyDown={(event) => onCmdEnter(event, !saving, () => { void submit() })}
              />
              <span className="dsh-taskm-hint">{translate('submitShortcutHint')}</span>
            </div>

            <div className="dsh-taskm-field">
              <span className="dsh-taskm-field-label">{translate('runLocation')}</span>
              <div className="dsh-taskm-radios">
                <label className="dsh-taskm-radio">
                  <input
                    type="radio"
                    name={`${idPrefix}-runmode`}
                    checked={runMode === 'cwd'}
                    disabled={saving}
                    onChange={() => setRunMode('cwd')}
                  />
                  <span>{translate('runCwd')}</span>
                </label>
                <label className="dsh-taskm-radio">
                  <input
                    type="radio"
                    name={`${idPrefix}-runmode`}
                    checked={runMode === 'new-worktree'}
                    disabled={saving}
                    onChange={() => setRunMode('new-worktree')}
                  />
                  <span>{translate('runNewWorktree')}</span>
                </label>
                <label className="dsh-taskm-radio">
                  <input
                    type="radio"
                    name={`${idPrefix}-runmode`}
                    checked={runMode === 'existing-worktree'}
                    disabled={saving || worktrees.length === 0}
                    onChange={() => setRunMode('existing-worktree')}
                  />
                  <span>{translate('runExistingWorktree')}</span>
                </label>
              </div>
            </div>

            <div className="dsh-taskm-field">
              <label className="dsh-taskm-field-label" htmlFor={situationInputId}>{translate('situationLabel')}</label>
              <select
                id={situationInputId}
                className="dsh-taskm-input"
                value={situation}
                disabled={saving}
                onChange={(event) => setSituation(event.target.value as '' | TaskSituation)}
              >
                <option value="">{translate('situationDefaultOption')}</option>
                {SITUATIONS.map((item) => (
                  <option key={item} value={item}>{translate(`situation_${item}`)}</option>
                ))}
              </select>
              <span className="dsh-taskm-hint">{translate('situationHint')}</span>
            </div>

            <datalist id={datalistId}>
              {workspaces.map((workspace) => (
                <option key={workspace.path} value={workspace.path}>{workspace.title}</option>
              ))}
            </datalist>

            {runMode === 'cwd' ? (
              <div className="dsh-taskm-field">
                <label className="dsh-taskm-field-label" htmlFor={directoryInputId}>{translate('directory')}</label>
                <input
                  id={directoryInputId}
                  className="dsh-taskm-input"
                  value={directory}
                  disabled={saving}
                  list={datalistId}
                  onChange={(event) => {
                    setDirEdited(true)
                    setDirectory(event.target.value)
                  }}
                />
                <span className="dsh-taskm-hint">{translate('directoryHint')}</span>
              </div>
            ) : null}

            {runMode === 'new-worktree' ? (
              <>
                <div className="dsh-taskm-field">
                  <label className="dsh-taskm-field-label" htmlFor={repoDirectoryInputId}>{translate('repoDirectory')}</label>
                  <input
                    id={repoDirectoryInputId}
                    className="dsh-taskm-input"
                    value={repoDirectory}
                    disabled={saving}
                    list={datalistId}
                    onChange={(event) => {
                      setRepoDirEdited(true)
                      setRepoDirectory(event.target.value)
                    }}
                  />
                  <span className="dsh-taskm-hint">
                    {props.context !== null && props.context.repoRoot === null
                      ? translate('noRepo')
                      : translate('repoDirectoryHint')}
                  </span>
                </div>
                <div className="dsh-taskm-field">
                  <label className="dsh-taskm-field-label" htmlFor={branchInputId}>{translate('branch')}</label>
                  <input
                    id={branchInputId}
                    className="dsh-taskm-input"
                    value={branch}
                    disabled={saving}
                    placeholder={translate('branchPlaceholder')}
                    onChange={(event) => setBranch(event.target.value)}
                  />
                </div>
              </>
            ) : null}

            {runMode === 'existing-worktree' ? (
              <div className="dsh-taskm-field">
                <label className="dsh-taskm-field-label" htmlFor={worktreeInputId}>{translate('worktree')}</label>
                <select
                  id={worktreeInputId}
                  className="dsh-taskm-input"
                  value={worktreePath}
                  disabled={saving}
                  onChange={(event) => setWorktreePath(event.target.value)}
                >
                  {worktrees.map((row) => (
                    <option key={row.path} value={row.path}>
                      {row.branch !== undefined ? `${row.branch} — ` : ''}{shortPath(row.path)}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <div className="dsh-taskm-field">
              <label className="dsh-taskm-checkbox">
                <input
                  type="checkbox"
                  checked={needsFinalReview}
                  disabled={saving}
                  onChange={(event) => setNeedsFinalReview(event.target.checked)}
                />
                <span>{translate('needsFinalReview')}</span>
              </label>
              <span className="dsh-taskm-hint">{translate('needsFinalReviewHint')}</span>
            </div>

            {error !== null ? (
              <div className="dsh-taskm-error" role="alert">
                <AlertIcon size={14} />
                <span className="dsh-taskm-banner-text">{error}</span>
              </div>
            ) : null}
          </div>

          <div className="dsh-taskm-dialog-foot">
            <button type="button" className="dsh-taskm-secondary" disabled={saving} onClick={props.onClose}>
              {translate('close')}
            </button>
            <button type="submit" className="dsh-taskm-primary" disabled={saving}>
              <PlusIcon size={14} />
              <span>{translate('create')}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

/** Settings dialog: allowed models + per-situation model mapping. */
export function SettingsDialog(props: { onClose: () => void }): ReactElement {
  const [models, setModels] = useState<Array<{ route: string; name: string }>>([])
  const [allowed, setAllowed] = useState<string[]>([])
  const [situationModels, setSituationModels] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const idPrefix = useId()
  const titleHeadingId = `${idPrefix}-heading`

  useDialogA11y(dialogRef, props.onClose, saving)

  useEffect(() => {
    const controller = new AbortController()
    getJSON<{ settings: { allowedModels: string[]; situationModels: Record<string, string> }; models: Array<{ route: string; name: string }> }>('/plugins/dsh-task-manager/settings', controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        setModels(data.models)
        setAllowed(data.settings.allowedModels)
        setSituationModels(data.settings.situationModels)
        setLoaded(true)
      })
      .catch((reason) => {
        if (controller.signal.aborted || isAbortError(reason)) return
        if (reason instanceof ApiError && reason.status === 401) {
          setError(translate('authExpired'))
          return
        }
        setError(reason instanceof Error && reason.message !== '' ? reason.message : translate('settingsLoadError'))
      })
    return () => { controller.abort() }
  }, [])

  const toggle = (route: string): void => {
    const removing = allowed.includes(route)
    setAllowed((current) => removing ? current.filter((item) => item !== route) : [...current, route])
    if (removing) {
      setSituationModels((current) => {
        const next: Record<string, string> = {}
        for (const [key, value] of Object.entries(current)) {
          if (value !== route) next[key] = value
        }
        return next
      })
    }
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      const allowedSet = new Set(allowed)
      const cleanedSituationModels: Record<string, string> = {}
      for (const [key, value] of Object.entries(situationModels)) {
        if (value !== '' && allowedSet.has(value)) cleanedSituationModels[key] = value
      }
      await postJSON('/plugins/dsh-task-manager/settings', {
        allowedModels: allowed,
        situationModels: cleanedSituationModels,
      })
      props.onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('settingsSaveError'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="dsh-taskm-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleHeadingId}
      onClick={() => { if (!saving) props.onClose() }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="dsh-taskm-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dsh-taskm-dialog-head">
          <h2 id={titleHeadingId} className="dsh-taskm-dialog-title">{translate('settingsTitle')}</h2>
          <button
            type="button"
            className="dsh-taskm-icon-btn"
            disabled={saving}
            aria-label={translate('close')}
            onClick={props.onClose}
          >
            <CloseIcon size={14} />
          </button>
        </div>
        <form
          className="dsh-taskm-dialog-form"
          onSubmit={(event) => {
            event.preventDefault()
            if (loaded && !saving) void save()
          }}
        >
          <div className="dsh-taskm-dialog-body">
            {!loaded && error === null ? (
              <div className="dsh-taskm-hint" role="status" aria-live="polite">{translate('loading')}</div>
            ) : (
              <>
                <div className="dsh-taskm-field">
                  <span className="dsh-taskm-field-label">{translate('allowedModels')}</span>
                  <span className="dsh-taskm-hint">{translate('allowedModelsHint')}</span>
                  <div className="dsh-taskm-model-list">
                    {models.map((model) => (
                      <label key={model.route} className="dsh-taskm-radio">
                        <input
                          type="checkbox"
                          checked={allowed.includes(model.route)}
                          disabled={saving}
                          onChange={() => toggle(model.route)}
                        />
                        <span>{model.name}</span>
                        <span className="dsh-taskm-hint">{model.route}</span>
                      </label>
                    ))}
                    {models.length === 0 && loaded ? (
                      <span className="dsh-taskm-hint">{translate('noModels')}</span>
                    ) : null}
                  </div>
                </div>
                {SITUATIONS.map((situation) => {
                  const selectId = `${idPrefix}-sit-${situation}`
                  return (
                    <div key={situation} className="dsh-taskm-field">
                      <label className="dsh-taskm-field-label" htmlFor={selectId}>
                        {translate(`situation_${situation}`)}
                      </label>
                      <select
                        id={selectId}
                        className="dsh-taskm-input"
                        value={situationModels[situation] ?? ''}
                        disabled={saving || !loaded}
                        onChange={(event) => setSituationModels((current) => ({ ...current, [situation]: event.target.value }))}
                      >
                        <option value="">{translate('situationDefault')}</option>
                        {allowed.map((route) => <option key={route} value={route}>{route}</option>)}
                      </select>
                    </div>
                  )
                })}
              </>
            )}
            {error !== null ? (
              <div className="dsh-taskm-error" role="alert">
                <AlertIcon size={14} />
                <span className="dsh-taskm-banner-text">{error}</span>
              </div>
            ) : null}
          </div>
          <div className="dsh-taskm-dialog-foot">
            <button type="button" className="dsh-taskm-secondary" disabled={saving} onClick={props.onClose}>
              {translate('close')}
            </button>
            <button type="submit" className="dsh-taskm-primary" disabled={saving || !loaded}>
              {translate('save')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

/** Inline reply box under a waiting task card (hidden when AnswerBox handles open questions). */
function ReplyBox(props: { task: Task; localeId: string; managerSessionId?: string; onSent: () => void }): ReactElement {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const replyInputId = useId()

  const send = async (): Promise<void> => {
    if (text.trim() === '') return
    setSending(true)
    setError(null)
    try {
      await postJSON<{ taskId: string }>('/plugins/dsh-task-manager/reply', {
        taskId: props.task.id,
        text,
        ...(props.managerSessionId !== undefined && props.managerSessionId !== ''
          ? { managerSessionId: props.managerSessionId }
          : {}),
      })
      setText('')
      props.onSent()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('replyError'))
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="dsh-taskm-reply" data-reply-box="true">
      {props.task.report !== undefined ? (
        <div className="dsh-taskm-reply-question">
          <span className="dsh-taskm-detail-label">{translate('pendingQuestion')}</span>
          <div className="dsh-taskm-report-text">{props.task.report.text}</div>
        </div>
      ) : null}
      {props.task.lastReply !== undefined ? (
        <div className="dsh-taskm-hint dsh-taskm-num">
          {translate('lastReply')} · {formatRelativeTime(props.task.lastReply.at, props.localeId)} · {props.task.lastReply.text}
        </div>
      ) : null}
      <textarea
        id={replyInputId}
        className="dsh-taskm-textarea dsh-taskm-textarea-sm"
        value={text}
        disabled={sending}
        aria-label={translate('pendingQuestion')}
        placeholder={translate('replyPlaceholder')}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => onCmdEnter(event, !sending && text.trim() !== '', () => { void send() })}
      />
      {error !== null ? <div className="dsh-taskm-error" role="alert">{error}</div> : null}
      <div className="dsh-taskm-footer">
        <span className="dsh-taskm-hint">{translate('submitShortcutHint')}</span>
        <button
          type="button"
          className="dsh-taskm-primary"
          disabled={sending || text.trim() === ''}
          onClick={() => { void send() }}
        >
          <SendIcon size={14} />
          <span>{translate('sendReply')}</span>
        </button>
      </div>
    </div>
  )
}

/** Unanswered questions panel: adopt a suggestion or answer a specific question. */
function AnswerBox(props: {
  task: Task
  onAnswered: (delivered: 'live' | 'resumed' | 'none') => void
}): ReactElement | null {
  const questions = (props.task.questions ?? []).filter((item) => item.answer === undefined)
  const [selectedId, setSelectedId] = useState<string>(() => questions[0]?.id ?? '')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const idPrefix = useId()
  const answerInputId = `${idPrefix}-answer`
  const radioGroupName = `${idPrefix}-question`

  if (questions.length === 0) return null

  const activeQuestion = questions.find((item) => item.id === selectedId) ?? (questions[0] as TaskQuestion)

  const answer = async (question: TaskQuestion, value: string): Promise<void> => {
    if (value.trim() === '') return
    setSending(true)
    setError(null)
    try {
      const result = await postJSON<{ task: Task; delivered: 'live' | 'resumed' | 'none' }>('/plugins/dsh-task-manager/answer', {
        taskId: props.task.id,
        questionId: question.id,
        text: value,
      })
      setText('')
      props.onAnswered(result.delivered)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('replyError'))
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="dsh-taskm-reply" data-answer-box="true">
      <span className="dsh-taskm-detail-label">{translate('questions')}</span>
      {questions.length > 1 ? (
        <span className="dsh-taskm-hint">{translate('selectQuestion')}</span>
      ) : null}
      {questions.map((question) => {
        const isSelected = question.id === activeQuestion.id
        return (
          <div
            key={question.id}
            className={questions.length > 1 && isSelected ? 'dsh-taskm-question-card is-selected' : 'dsh-taskm-question-card'}
          >
            {questions.length > 1 ? (
              <label className="dsh-taskm-question-select">
                <input
                  type="radio"
                  name={radioGroupName}
                  checked={isSelected}
                  disabled={sending}
                  onChange={() => setSelectedId(question.id)}
                />
                <div className="dsh-taskm-report-text">{question.text}</div>
              </label>
            ) : (
              <div className="dsh-taskm-report-text">{question.text}</div>
            )}
            {question.recommendation !== undefined ? (
              <div className="dsh-taskm-hint">{translate('recommendation')} · {question.recommendation}</div>
            ) : null}
            {question.recommendation !== undefined ? (
              <div className="dsh-taskm-footer">
                <button
                  type="button"
                  className="dsh-taskm-primary"
                  disabled={sending}
                  onClick={() => { void answer(question, question.recommendation ?? '') }}
                >
                  <CheckIcon size={14} />
                  <span>{translate('adoptRecommendation')}</span>
                </button>
              </div>
            ) : null}
          </div>
        )
      })}
      {error !== null ? <div className="dsh-taskm-error" role="alert">{error}</div> : null}
      {questions.length > 1 ? (
        <label className="dsh-taskm-hint" htmlFor={answerInputId}>
          {translate('answeringQuestion')}: {activeQuestion.text}
        </label>
      ) : null}
      <textarea
        id={answerInputId}
        className="dsh-taskm-textarea dsh-taskm-textarea-sm"
        value={text}
        disabled={sending}
        aria-label={translate('answerPlaceholder')}
        placeholder={translate('answerPlaceholder')}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => onCmdEnter(event, !sending && text.trim() !== '', () => { void answer(activeQuestion, text) })}
      />
      <div className="dsh-taskm-footer">
        <span className="dsh-taskm-hint">{translate('submitShortcutHint')}</span>
        <button
          type="button"
          className="dsh-taskm-primary"
          disabled={sending || text.trim() === ''}
          onClick={() => { void answer(activeQuestion, text) }}
        >
          <SendIcon size={14} />
          <span>{translate('answerButton')}</span>
        </button>
      </div>
    </div>
  )
}

/** Structured execution report dialog. */
export function ReportDialog(props: { task: Task; localeId: string; onClose: () => void }): ReactElement {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const titleHeadingId = useId()
  const rawUrl = `/plugins/dsh-task-manager/report?taskId=${encodeURIComponent(props.task.id)}`

  useDialogA11y(dialogRef, props.onClose)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const copy = (): void => {
    void (async () => {
      setCopyError(null)
      setCopied(false)
      if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
        setCopyError(translate('clipboardUnavailable'))
        return
      }
      try {
        const response = await fetch(rawUrl, {
          credentials: 'same-origin',
          headers: { accept: 'text/markdown' },
        })
        if (!response.ok) {
          const body: unknown = await response.json().catch(() => null)
          throw parseApiError(response.status, body)
        }
        const markdown = await response.text()
        await navigator.clipboard.writeText(markdown)
        if (!mountedRef.current) return
        setCopied(true)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setCopied(false)
          copyTimerRef.current = null
        }, 1500)
      } catch (reason) {
        if (!mountedRef.current) return
        const detail = reason instanceof Error && reason.message !== '' ? reason.message : translate('copyFailed')
        setCopyError(`${translate('reportFailed')}: ${detail}`)
      }
    })()
  }

  return (
    <div
      className="dsh-taskm-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleHeadingId}
      onClick={props.onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="dsh-taskm-dialog dsh-taskm-report-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dsh-taskm-dialog-head">
          <h2 id={titleHeadingId} className="dsh-taskm-dialog-title">{props.task.title}</h2>
          <div className="dsh-taskm-report-actions">
            <button type="button" className="dsh-taskm-secondary dsh-taskm-btn-sm" onClick={copy}>
              {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
              <span>{translate(copied ? 'reportCopied' : 'reportCopy')}</span>
            </button>
            <a className="dsh-taskm-secondary dsh-taskm-btn-sm" href={rawUrl} target="_blank" rel="noreferrer">
              <ExternalLinkIcon size={13} />
              <span>{translate('reportOpenTab')}</span>
            </a>
            <button
              type="button"
              className="dsh-taskm-icon-btn"
              aria-label={translate('close')}
              onClick={props.onClose}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        </div>
        <div className="dsh-taskm-dialog-body">
          {copyError !== null ? <div className="dsh-taskm-error" role="alert">{copyError}</div> : null}
          <dl className="dsh-taskm-report-meta">
            <dt>{translate('taskId')}</dt><dd><code>{props.task.id}</code></dd>
            <dt>{translate('status')}</dt><dd><StatusBadge status={props.task.status} /></dd>
            <dt>{translate('directory')}</dt><dd><code>{props.task.directory}</code></dd>
            {props.task.worktreeBranch === undefined ? null : (
              <><dt>{translate('branch')}</dt><dd><code>{props.task.worktreeBranch}</code></dd></>
            )}
          </dl>
          <h3 className="dsh-taskm-report-section">{translate('reportSectionContent')}</h3>
          <p className="dsh-taskm-report-text">{props.task.content}</p>
          <h3 className="dsh-taskm-report-section">{translate('reportSectionReport')}</h3>
          {props.task.report === undefined ? (
            <p className="dsh-taskm-hint">{translate('reportEmpty')}</p>
          ) : (
            <>
              <p className="dsh-taskm-report-time">{formatTimestamp(props.task.report.at, props.localeId)}</p>
              <p className="dsh-taskm-report-text">{props.task.report.text}</p>
              {props.task.report.evidence !== undefined && props.task.report.evidence.length > 0 ? (
                <ul className="dsh-taskm-report-evidence-list">
                  {props.task.report.evidence.map((item, index) => (
                    <li key={`${index}-${item}`}><code>{item}</code></li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
          {props.task.lastReply === undefined ? null : (
            <>
              <h3 className="dsh-taskm-report-section">{translate('reportSectionReply')}</h3>
              <p className="dsh-taskm-report-time">{formatTimestamp(props.task.lastReply.at, props.localeId)}</p>
              <p className="dsh-taskm-report-text">{props.task.lastReply.text}</p>
            </>
          )}
        </div>
        <div className="dsh-taskm-dialog-foot">
          <button type="button" className="dsh-taskm-secondary" onClick={props.onClose}>
            {translate('close')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Test document dialog: consumes backend-sanitized HTML (with wrapped tables) when present. */
export function TestDocDialog(props: { task: Task; localeId: string; onClose: () => void }): ReactElement {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const titleHeadingId = useId()
  const doc = props.task.testDoc

  useDialogA11y(dialogRef, props.onClose)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const copy = (): void => {
    if (doc === undefined) return
    setCopyError(null)
    setCopied(false)
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
      setCopyError(translate('clipboardUnavailable'))
      return
    }
    void navigator.clipboard.writeText(doc.text)
      .then(() => {
        if (!mountedRef.current) return
        setCopied(true)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setCopied(false)
          copyTimerRef.current = null
        }, 1500)
      })
      .catch((reason) => {
        if (!mountedRef.current) return
        setCopyError(reason instanceof Error && reason.message !== '' ? reason.message : translate('copyFailed'))
      })
  }

  return (
    <div
      className="dsh-taskm-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleHeadingId}
      onClick={props.onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="dsh-taskm-dialog dsh-taskm-report-dialog"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dsh-taskm-dialog-head">
          <h2 id={titleHeadingId} className="dsh-taskm-dialog-title">{props.task.title} · {translate('testDoc')}</h2>
          <div className="dsh-taskm-report-actions">
            {doc === undefined ? null : (
              <button type="button" className="dsh-taskm-secondary dsh-taskm-btn-sm" onClick={copy}>
                {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                <span>{translate(copied ? 'testDocCopied' : 'testDocCopy')}</span>
              </button>
            )}
            <button
              type="button"
              className="dsh-taskm-icon-btn"
              aria-label={translate('close')}
              onClick={props.onClose}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        </div>
        <div className="dsh-taskm-dialog-body">
          {copyError !== null ? <div className="dsh-taskm-error" role="alert">{copyError}</div> : null}
          {doc === undefined ? (
            <p className="dsh-taskm-hint">{translate('testDocEmpty')}</p>
          ) : (
            <>
              <p className="dsh-taskm-report-time">{formatTimestamp(doc.at, props.localeId)}</p>
              {typeof doc.html === 'string' && doc.html !== '' ? (
                <div
                  className="dsh-taskm-markdown"
                  dangerouslySetInnerHTML={{ __html: wrapMarkdownTables(doc.html) }}
                />
              ) : (
                <pre className="dsh-taskm-pre">{doc.text}</pre>
              )}
              <p className="dsh-taskm-hint">
                {translate(doc.origin === 'session' ? 'testDocFormalHint' : 'testDocHint')}
              </p>
            </>
          )}
        </div>
        <div className="dsh-taskm-dialog-foot">
          <button type="button" className="dsh-taskm-secondary" onClick={props.onClose}>
            {translate('close')}
          </button>
        </div>
      </div>
    </div>
  )
}

function TaskLinks(props: { task: Task; localeId: string }): ReactElement {
  const conversationId = props.task.captainSessionId ?? props.task.conversations?.[0]?.id
  const [reportOpen, setReportOpen] = useState(false)
  const [testDocOpen, setTestDocOpen] = useState(false)
  return (
    <div className="dsh-taskm-item-foot">
      <StatusBadge status={props.task.status} />
      {conversationId !== undefined && conversationId !== '' ? (
        <button type="button" className="dsh-taskm-link" onClick={() => openConversation(conversationId)}>
          <TerminalIcon size={13} />
          <span>{translate('openConversation')} · {shortSessionId(conversationId)}</span>
        </button>
      ) : null}
      <button type="button" className="dsh-taskm-link" onClick={() => setReportOpen(true)}>
        <FileTextIcon size={13} />
        <span>{translate('executionReport')}</span>
      </button>
      <button type="button" className="dsh-taskm-link" onClick={() => setTestDocOpen(true)}>
        <ClipboardCheckIcon size={13} />
        <span>{translate('testDoc')}</span>
      </button>
      {reportOpen ? <ReportDialog task={props.task} localeId={props.localeId} onClose={() => setReportOpen(false)} /> : null}
      {testDocOpen ? <TestDocDialog task={props.task} localeId={props.localeId} onClose={() => setTestDocOpen(false)} /> : null}
    </div>
  )
}

/** Managed conversation reply box: forwards reply to the manager session. */
function ManagedReplyBox(props: { card: ManagedCard; onSent: () => void }): ReactElement {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const send = async (): Promise<void> => {
    if (text.trim() === '') return
    setSending(true)
    setError(null)
    try {
      await postJSON<{ managerSessionId: string }>('/plugins/dsh-task-manager/managed-reply', {
        managerSessionId: props.card.managerId,
        text,
      })
      setText('')
      props.onSent()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('replyError'))
    } finally {
      setSending(false)
    }
  }

  const question = props.card.question
  return (
    <div className="dsh-taskm-reply">
      <span className="dsh-taskm-detail-label">{translate('managedQuestion')}</span>
      {question === undefined ? (
        <span className="dsh-taskm-hint">{translate('managedNoQuestions')}</span>
      ) : (
        question.items.map((item) => (
          <div key={item.id} className="dsh-taskm-reply-question">
            {item.header !== undefined ? <span className="dsh-taskm-hint">{item.header}</span> : null}
            <div className="dsh-taskm-report-text">{item.question}</div>
            {item.options !== undefined && item.options.length > 0 ? (
              <div className="dsh-taskm-hint">{item.options.join(' / ')}</div>
            ) : null}
          </div>
        ))
      )}
      <textarea
        className="dsh-taskm-textarea dsh-taskm-textarea-sm"
        value={text}
        disabled={sending}
        aria-label={translate('managedQuestion')}
        placeholder={translate('replyPlaceholder')}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => onCmdEnter(event, !sending && text.trim() !== '', () => { void send() })}
      />
      <div className="dsh-taskm-hint">{translate('managedReplyHint')}</div>
      {error !== null ? <div className="dsh-taskm-error" role="alert">{error}</div> : null}
      <div className="dsh-taskm-footer">
        <button
          type="button"
          className="dsh-taskm-primary"
          disabled={sending || text.trim() === ''}
          onClick={() => { void send() }}
        >
          <SendIcon size={14} />
          <span>{translate('sendReply')}</span>
        </button>
      </div>
    </div>
  )
}

/** Managed conversations list rendered in its own collapsible section (never hides TaskList). */
function ManagedList(props: { cards: ManagedCard[]; onReplied: () => void }): ReactElement {
  return (
    <div className="dsh-taskm-list">
      {props.cards.map((card) => (
        <article key={card.workerId} className="dsh-taskm-item">
          <div className="dsh-taskm-row">
            <div className="dsh-taskm-row-head">
              <span className="dsh-taskm-row-title" title={card.title}>{card.title}</span>
              {card.pendingQuestions !== undefined && card.pendingQuestions > 0 ? (
                <span className="dsh-taskm-badge dsh-taskm-badge-waiting-reply dsh-taskm-num">
                  <QuestionIcon size={13} />
                  <span>{translate('managedQuestion')} · {card.pendingQuestions}</span>
                </span>
              ) : null}
              <ManagedStatusBadge status={card.status} />
            </div>
            {card.question !== undefined && card.question.items[0] !== undefined ? (
              <div className="dsh-taskm-row-question">{card.question.items[0].question}</div>
            ) : null}
            {card.lastTurnOutcome !== undefined && card.status === 'in-progress' ? (
              <div className="dsh-taskm-hint">
                {translate('managedTurnEnded')} · {card.lastTurnOutcome}
              </div>
            ) : null}
          </div>
          <div className="dsh-taskm-item-foot">
            {card.preset !== '' ? <span className="dsh-taskm-chip">{card.preset}</span> : null}
            <button type="button" className="dsh-taskm-link" onClick={() => openConversation(card.workerId)}>
              <TerminalIcon size={13} />
              <span>{translate('openConversation')} · {shortSessionId(card.workerId)}</span>
            </button>
            <a
              className="dsh-taskm-link"
              href={`/plugins/dsh-task-manager/managed-report?workerSessionId=${encodeURIComponent(card.workerId)}&managerSessionId=${encodeURIComponent(card.managerId)}`}
              target="_blank"
              rel="noreferrer"
            >
              <ExternalLinkIcon size={13} />
              <span>{translate('executionReport')}</span>
            </a>
          </div>
          {card.pendingQuestions !== undefined && card.pendingQuestions > 0
            ? <ManagedReplyBox card={card} onSent={props.onReplied} />
            : null}
        </article>
      ))}
    </div>
  )
}

/** Task detail: structured panels, semantic badges, clickable session chips, zero duplicate reply forms. */
export function TaskDetail(props: {
  task: Task
  localeId: string
  onStatusChange: (next: Task) => void
  onReplied: () => void
  onAnswered: (delivered: 'live' | 'resumed' | 'none') => void
  onDeleted: () => void
  onMutateStart?: () => void
  sessionId?: string
}): ReactElement {
  const { task } = props
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const statusSelectId = useId()

  useEffect(() => {
    setConfirmingDelete(false)
  }, [task.id, task.status])

  const changeStatus = async (status: Status): Promise<void> => {
    setSaving(true)
    setError(null)
    props.onMutateStart?.()
    try {
      const updated = await postJSON<Task>('/plugins/dsh-task-manager/set-status', { id: task.id, status })
      props.onStatusChange(updated)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('statusChangeError'))
    } finally {
      setSaving(false)
    }
  }

  const startExecution = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    setNotice(null)
    props.onMutateStart?.()
    try {
      const started = await postJSON<{ sessionId?: string }>('/plugins/dsh-task-manager/start-execution', { taskId: task.id })
      const short = typeof started.sessionId === 'string' ? shortSessionId(started.sessionId) : ''
      setNotice(short === '' ? translate('executionStarted') : `${translate('executionStarted')} · ${short}`)
      props.onReplied()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('startExecutionError'))
    } finally {
      setSaving(false)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    props.onMutateStart?.()
    try {
      await postJSON<{ taskId: string }>('/plugins/dsh-task-manager/delete', { id: task.id })
      setConfirmingDelete(false)
      props.onDeleted()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('deleteError'))
    } finally {
      setSaving(false)
    }
  }

  const questions = task.questions ?? []
  const conversations = task.conversations ?? []
  const deleteBlocked = task.status === 'in-progress'
  const showReplyBox = shouldShowReplyBox(task)

  return (
    <div className="dsh-taskm-detail">
      <div className="dsh-taskm-detail-panel">
        <h2 className="dsh-taskm-detail-title">{task.title}</h2>
        <div className="dsh-taskm-detail-meta">
          <StatusBadge status={task.status} />
          {task.situation !== undefined ? (
            <span className={`dsh-taskm-badge ${SITUATION_CLASS[task.situation]}`}>
              {translate(`situation_${task.situation}`)}
            </span>
          ) : null}
          {task.category !== undefined && task.category !== '' ? (
            <span className="dsh-taskm-badge dsh-taskm-badge-muted">{task.category}</span>
          ) : null}
          {task.needsFinalReview === true ? (
            <span className="dsh-taskm-badge dsh-taskm-badge-waiting-check">
              <ClipboardCheckIcon size={13} />
              <span>{translate('needsFinalReview')}</span>
            </span>
          ) : null}
          <label htmlFor={statusSelectId}>{translate('status')}:</label>
          <select
            id={statusSelectId}
            className="dsh-taskm-status-select"
            value={task.status}
            disabled={saving}
            onChange={(event) => { void changeStatus(event.target.value as Status) }}
          >
            {STATUSES.map((status) => (
              <option key={status} value={status}>{statusLabel(translate, status)}</option>
            ))}
          </select>
        </div>
        <div className="dsh-taskm-detail-meta dsh-taskm-num">
          <span>{translate('createdAt')}: {formatTimestamp(task.createdAt, props.localeId)}</span>
          <span>{translate('updatedAt')}: {formatTimestamp(task.updatedAt, props.localeId)}</span>
          {task.testStartedAt !== undefined && task.testStartedAt > 0 ? (
            <span>{translate('testStartedAt')}: {formatTimestamp(task.testStartedAt, props.localeId)}</span>
          ) : null}
        </div>
      </div>

      {task.mergeError !== undefined && task.mergeError.trim() !== '' ? (
        <div className="dsh-taskm-merge-error" role="alert">
          <AlertIcon size={15} />
          <span><strong>{translate('mergeErrorBanner')}</strong>: {task.mergeError}</span>
        </div>
      ) : null}

      <div className="dsh-taskm-detail-section">
        <span className="dsh-taskm-detail-label">{translate('projectLabel')} · {translate('managerSession')}</span>
        <div className="dsh-taskm-kv">
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('projectLabel')}</span>
            <span className="dsh-taskm-kv-value">
              {task.project !== undefined && task.project !== '' ? shortPath(task.project) : translate('notDispatched')}
            </span>
          </div>
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('sources')}</span>
            <span className="dsh-taskm-kv-value">
              {(task.sources ?? []).length === 0 ? '—' : (task.sources ?? []).join(' / ')}
            </span>
          </div>
          {task.mergeCommit === undefined ? null : (
            <div className="dsh-taskm-kv-row">
              <span className="dsh-taskm-kv-key">{translate('mergedCommit')}</span>
              <span className="dsh-taskm-kv-value"><code>{task.mergeCommit}</code></span>
            </div>
          )}
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('managerSession')}</span>
            <span className="dsh-taskm-kv-value">
              {task.consoleSessionId !== undefined && task.consoleSessionId !== '' ? (
                <button
                  type="button"
                  className="dsh-taskm-session-btn"
                  data-session-id={task.consoleSessionId}
                  title={`${translate('openSession')}: ${task.consoleSessionId}`}
                  onClick={() => openConversation(task.consoleSessionId as string)}
                >
                  <TerminalIcon size={12} />
                  <span>{shortSessionId(task.consoleSessionId)}</span>
                </button>
              ) : (
                translate('notDispatched')
              )}
            </span>
          </div>
        </div>
        <div className="dsh-taskm-footer">
          <button type="button" className="dsh-taskm-primary" disabled={saving} onClick={() => { void startExecution() }}>
            <PlayIcon size={13} />
            <span>
              {task.captainSessionId !== undefined && task.captainSessionId !== ''
                ? translate('resumeExecution')
                : translate('startExecution')}
            </span>
          </button>
          <button
            type="button"
            className="dsh-taskm-danger"
            disabled={saving || deleteBlocked}
            title={deleteBlocked ? translate('deleteDisabledInProgress') : undefined}
            onClick={() => setConfirmingDelete(true)}
          >
            <TrashIcon size={13} />
            <span>{translate('delete')}</span>
          </button>
          {notice !== null ? <span className="dsh-taskm-hint" role="status" aria-live="polite">{notice}</span> : null}
        </div>
        {deleteBlocked ? (
          <span className="dsh-taskm-hint">{translate('deleteDisabledInProgress')}</span>
        ) : null}
        {confirmingDelete && !deleteBlocked ? (
          <div className="dsh-taskm-confirm-box" role="alert">
            <span>{translate('deleteConfirm')}</span>
            <div className="dsh-taskm-footer">
              <button
                type="button"
                className="dsh-taskm-secondary"
                disabled={saving}
                onClick={() => setConfirmingDelete(false)}
              >
                {translate('cancel')}
              </button>
              <button
                type="button"
                className="dsh-taskm-danger"
                disabled={saving}
                onClick={() => { void confirmDelete() }}
              >
                <TrashIcon size={13} />
                <span>{translate('deleteConfirmButton')}</span>
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {questions.length > 0 ? (
        <div className="dsh-taskm-detail-section">
          <span className="dsh-taskm-detail-label">{translate('questionsSection')}</span>
          {questions.map((question) => (
            <div key={question.id} className="dsh-taskm-question-row">
              <span className={question.answer === undefined ? 'dsh-taskm-question-icon' : 'dsh-taskm-question-icon is-answered'}>
                {question.answer === undefined ? <QuestionIcon size={14} /> : <CheckIcon size={14} />}
              </span>
              <span className="dsh-taskm-kv-value">
                {question.text}
                {question.answer === undefined
                  ? (question.recommendation === undefined ? '' : ` · ${translate('recommendation')}: ${question.recommendation}`)
                  : ` · ${question.answer.text}`}
              </span>
            </div>
          ))}
          <AnswerBox task={task} onAnswered={props.onAnswered} />
        </div>
      ) : null}

      <div className="dsh-taskm-detail-section">
        <span className="dsh-taskm-detail-label">{translate('orchestration')}</span>
        <div className="dsh-taskm-kv">
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('category')}</span>
            <span className="dsh-taskm-kv-value">{task.category ?? translate('notDispatched')}</span>
          </div>
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('captainSession')}</span>
            <span className="dsh-taskm-kv-value">
              {task.captainSessionId !== undefined && task.captainSessionId !== '' ? (
                <button
                  type="button"
                  className="dsh-taskm-session-btn"
                  data-session-id={task.captainSessionId}
                  title={`${translate('openSession')}: ${task.captainSessionId}`}
                  onClick={() => openConversation(task.captainSessionId as string)}
                >
                  <TerminalIcon size={12} />
                  <span>{shortSessionId(task.captainSessionId)}</span>
                </button>
              ) : (
                translate('notDispatched')
              )}
            </span>
          </div>
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('dispatchRound')}</span>
            <span className="dsh-taskm-kv-value dsh-taskm-num">
              {(task.dispatchRound ?? 0) > 0 ? task.dispatchRound : translate('notDispatched')}
            </span>
          </div>
          {task.autoRetries !== undefined && task.autoRetries > 0 ? (
            <div className="dsh-taskm-kv-row">
              <span className="dsh-taskm-kv-key">{translate('autoRetries')}</span>
              <span className="dsh-taskm-kv-value dsh-taskm-num">{task.autoRetries}</span>
            </div>
          ) : null}
        </div>
      </div>

      <div className="dsh-taskm-detail-section">
        <span className="dsh-taskm-detail-label">{translate('runLocation')}</span>
        <div className="dsh-taskm-kv">
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('runLocation')}</span>
            <span className="dsh-taskm-kv-value">{runModeLabel(translate, task.runMode)}</span>
          </div>
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('directory')}</span>
            <span className="dsh-taskm-kv-value">{shortPath(task.directory)}</span>
          </div>
          {task.worktreeBranch !== undefined && task.worktreeBranch !== '' ? (
            <div className="dsh-taskm-kv-row">
              <span className="dsh-taskm-kv-key">{translate('branch')}</span>
              <span className="dsh-taskm-kv-value"><code>{task.worktreeBranch}</code></span>
            </div>
          ) : null}
        </div>
      </div>

      <div className="dsh-taskm-detail-section">
        <span className="dsh-taskm-detail-label">{translate('content')}</span>
        <div className="dsh-taskm-detail-content">{task.content}</div>
      </div>

      <div className="dsh-taskm-detail-section">
        <span className="dsh-taskm-detail-label">{translate('conversations')}</span>
        {conversations.length === 0 ? (
          <span className="dsh-taskm-hint">{translate('noConversations')}</span>
        ) : (
          conversations.map((conversation) => (
            <button
              key={conversation.id}
              type="button"
              className="dsh-taskm-conversation"
              data-session-id={conversation.id}
              title={`${translate('openSession')}: ${conversation.id}`}
              onClick={() => openConversation(conversation.id)}
            >
              <span className="dsh-taskm-conv-id">
                <TerminalIcon size={12} />
                <span>{conversation.shortId}</span>
              </span>
              <span className="dsh-taskm-conv-meta dsh-taskm-num">
                {formatRelativeTime(conversation.createdAt ?? 0, props.localeId)}
                {conversation.origin === 'subagent' ? ` · ${translate('originSubagent')}` : ''}
                {conversation.cwd !== undefined ? ` · ${shortPath(conversation.cwd)}` : ''}
              </span>
              <ExternalLinkIcon size={13} />
            </button>
          ))
        )}
      </div>

      <div className="dsh-taskm-detail-section">
        <span className="dsh-taskm-detail-label">{translate('latestReport')}</span>
        {task.report === undefined ? (
          <span className="dsh-taskm-hint">{translate('noReport')}</span>
        ) : (
          <div className="dsh-taskm-report">
            <div className="dsh-taskm-report-head">
              <StatusBadge status={task.status} />
              <span className="dsh-taskm-num">{formatTimestamp(task.report.at, props.localeId)}</span>
            </div>
            <div className="dsh-taskm-report-text">{task.report.text}</div>
            {task.report.evidence !== undefined && task.report.evidence.length > 0 ? (
              <div className="dsh-taskm-evidence">
                <span className="dsh-taskm-detail-label">{translate('evidence')}</span>
                {task.report.evidence.map((item, index) => (
                  <span key={`${index}-${item}`} className="dsh-taskm-evidence-item">{shortPath(item)}</span>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>

      {task.nextSteps !== undefined && task.nextSteps.length > 0 ? (
        <div className="dsh-taskm-detail-section">
          <span className="dsh-taskm-detail-label">{translate('nextSteps')}</span>
          {task.nextSteps.map((step) => (
            <div key={step.id} className="dsh-taskm-next-step">
              <div className="dsh-taskm-report-text">{step.text}</div>
              <div className="dsh-taskm-next-step-meta">
                {translate(step.decidedBy === 'human' ? 'decidedByHuman' : 'decidedByProjectManager')} · {formatRelativeTime(step.at, props.localeId)}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="dsh-taskm-detail-panel">
        <TaskLinks task={task} localeId={props.localeId} />
      </div>

      {showReplyBox ? (
        <ReplyBox task={task} localeId={props.localeId} managerSessionId={props.sessionId} onSent={props.onReplied} />
      ) : null}

      {error !== null ? <div className="dsh-taskm-error" role="alert">{error}</div> : null}
    </div>
  )
}

/** Task list: one card per task with title, semantic status badge, merge alert, links, questions, reply. */
export function TaskList(props: {
  tasks: Task[]
  localeId: string
  emptyKey?: string
  onOpen: (id: string) => void
  onReplied: () => void
  onAnswered: (delivered: 'live' | 'resumed' | 'none') => void
  onNewTask?: () => void
  onResetFilters?: () => void
  sessionId?: string
}): ReactElement {
  if (props.tasks.length === 0) {
    const isFiltered = props.emptyKey === 'emptyFiltered'
    return (
      <div className="dsh-taskm-empty">
        <span className="dsh-taskm-empty-mark"><SidebarIcon size={18} /></span>
        <span>{translate(props.emptyKey ?? 'empty')}</span>
        {isFiltered && props.onResetFilters !== undefined ? (
          <button type="button" className="dsh-taskm-secondary" onClick={props.onResetFilters}>
            {translate('clearFilters')}
          </button>
        ) : !isFiltered && props.onNewTask !== undefined ? (
          <button type="button" className="dsh-taskm-primary" onClick={props.onNewTask}>
            <PlusIcon size={14} />
            <span>{translate('newTask')}</span>
          </button>
        ) : null}
      </div>
    )
  }
  return (
    <div className="dsh-taskm-list">
      {props.tasks.map((task) => (
        <article key={task.id} className="dsh-taskm-item">
          <button
            type="button"
            className="dsh-taskm-row"
            onClick={() => props.onOpen(task.id)}
          >
            <div className="dsh-taskm-row-head">
              <span className="dsh-taskm-row-title" title={task.title}>{task.title}</span>
              {task.category !== undefined && task.category !== '' ? (
                <span className="dsh-taskm-chip">{task.category}</span>
              ) : null}
              {task.situation !== undefined ? (
                <span className={`dsh-taskm-badge ${SITUATION_CLASS[task.situation]}`}>
                  {translate(`situation_${task.situation}`)}
                </span>
              ) : null}
            </div>
            <div className="dsh-taskm-row-meta dsh-taskm-num">
              <span>{shortPath(task.project ?? task.directory)}</span>
              <span>·</span>
              <span>{formatRelativeTime(task.updatedAt, props.localeId)}</span>
            </div>
          </button>
          {task.mergeError !== undefined && task.mergeError.trim() !== '' ? (
            <div className="dsh-taskm-merge-error dsh-taskm-merge-error-card" role="alert">
              <AlertIcon size={14} />
              <span><strong>{translate('mergeErrorBanner')}</strong>: {task.mergeError}</span>
            </div>
          ) : null}
          <TaskLinks task={task} localeId={props.localeId} />
          <AnswerBox task={task} onAnswered={props.onAnswered} />
          {shouldShowReplyBox(task)
            ? <ReplyBox task={task} localeId={props.localeId} managerSessionId={props.sessionId} onSent={props.onReplied} />
            : null}
        </article>
      ))}
    </div>
  )
}

/** 6-column horizontal Dracula Kanban board across all canonical statuses. */
export function TaskBoard(props: {
  tasks: Task[]
  localeId: string
  onOpen: (id: string) => void
}): ReactElement {
  return (
    <div className="dsh-taskm-board" data-view="board">
      {STATUSES.map((status) => {
        const colTasks = props.tasks.filter((task) => task.status === status)
        return (
          <section key={status} className="dsh-taskm-board-col" data-board-status={status}>
            <div className="dsh-taskm-board-col-head">
              <StatusBadge status={status} />
              <span className="dsh-taskm-col-count dsh-taskm-num">{colTasks.length}</span>
            </div>
            <div className="dsh-taskm-board-list">
              {colTasks.length === 0 ? (
                <div className="dsh-taskm-board-empty">{translate('boardEmptyColumn')}</div>
              ) : (
                colTasks.map((task) => {
                  const openCount = (task.questions ?? []).filter((q) => q.answer === undefined).length
                  const hasMergeError = task.mergeError !== undefined && task.mergeError.trim() !== ''
                  return (
                    <button
                      key={task.id}
                      type="button"
                      className="dsh-taskm-board-card"
                      onClick={() => props.onOpen(task.id)}
                    >
                      <span className="dsh-taskm-board-card-title" title={task.title}>{task.title}</span>
                      <div className="dsh-taskm-board-card-meta dsh-taskm-num">
                        <span>{shortPath(task.project ?? task.directory)}</span>
                        <span>·</span>
                        <span>{formatRelativeTime(task.updatedAt, props.localeId)}</span>
                      </div>
                      <div className="dsh-taskm-board-card-meta">
                        {task.category !== undefined && task.category !== '' ? (
                          <span className="dsh-taskm-chip">{task.category}</span>
                        ) : null}
                        {task.situation !== undefined ? (
                          <span className={`dsh-taskm-badge ${SITUATION_CLASS[task.situation]}`}>
                            {translate(`situation_${task.situation}`)}
                          </span>
                        ) : null}
                        {openCount > 0 ? (
                          <span className="dsh-taskm-badge dsh-taskm-badge-waiting-reply dsh-taskm-num">
                            <QuestionIcon size={12} />
                            <span>{openCount}</span>
                          </span>
                        ) : null}
                        {hasMergeError ? (
                          <span className="dsh-taskm-badge dsh-taskm-badge-problem">
                            <AlertIcon size={12} />
                            <span>{translate('mergeErrorBanner')}</span>
                          </span>
                        ) : null}
                      </div>
                    </button>
                  )
                })
              )}
            </div>
          </section>
        )
      })}
    </div>
  )
}

/** By-project overview: includes server-computed projects AND unassigned GUI-created tasks. */
export function ProjectList(props: {
  tasks: Task[]
  projects?: ProjectSummary[]
  localeId: string
  onPick: (project: string) => void
  onNewTask?: () => void
}): ReactElement {
  const groups = buildProjectGroups(props.tasks, props.projects)
  if (groups.length === 0) {
    return (
      <div className="dsh-taskm-empty">
        <span className="dsh-taskm-empty-mark"><FolderIcon size={18} /></span>
        <span>{translate('noProjects')}</span>
        {props.onNewTask !== undefined ? (
          <button type="button" className="dsh-taskm-primary" onClick={props.onNewTask}>
            <PlusIcon size={14} />
            <span>{translate('newTask')}</span>
          </button>
        ) : null}
      </div>
    )
  }
  return (
    <div className="dsh-taskm-project-grid">
      {groups.map((group) => {
        const title = group.isUnassigned
          ? translate('unassignedProject')
          : (group.key.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? group.key)
        const subtitle = group.isUnassigned
          ? translate('unassignedProjectHint')
          : shortPath(group.key)
        return (
          <button
            key={group.key}
            type="button"
            className="dsh-taskm-card"
            data-project-key={group.key}
            onClick={() => props.onPick(group.key)}
          >
            <div className="dsh-taskm-card-head">
              <FolderIcon size={15} />
              <span className="dsh-taskm-card-title" title={title}>{title}</span>
              <span className="dsh-taskm-col-count dsh-taskm-num">{group.total}</span>
            </div>
            <div className="dsh-taskm-card-sub">{subtitle}</div>
            <div className="dsh-taskm-card-stats dsh-taskm-num">
              {group.inProgress > 0 ? (
                <StatusBadge status="in-progress" label={`${translate('statusInProgress')} ${group.inProgress}`} />
              ) : null}
              {group.waitingCheck > 0 ? (
                <StatusBadge status="waiting-check" label={`${translate('statusWaitingCheck')} ${group.waitingCheck}`} />
              ) : null}
              {group.problem > 0 ? (
                <StatusBadge status="problem" label={`${translate('statusProblem')} ${group.problem}`} />
              ) : null}
              {group.openQuestions > 0 ? (
                <StatusBadge status="waiting-reply" label={`${group.openQuestions} ${translate('openQuestionsCount')}`} />
              ) : null}
              {group.done > 0 ? (
                <StatusBadge status="done" label={`${translate('statusDone')} ${group.done}`} />
              ) : null}
              {group.inProgress === 0 && group.waitingCheck === 0 && group.problem === 0 && group.openQuestions === 0 && group.done === 0 ? (
                <StatusBadge status="not-started" label={`${translate('projectTasks')} ${group.total}`} />
              ) : null}
            </div>
            {group.newestTask !== undefined ? (
              <div className="dsh-taskm-card-sub dsh-taskm-num">
                {group.newestTask.title.slice(0, 44)} · {formatRelativeTime(group.newestTask.updatedAt, props.localeId)}
              </div>
            ) : group.latestUpdatedAt > 0 ? (
              <div className="dsh-taskm-card-sub dsh-taskm-num">
                {formatRelativeTime(group.latestUpdatedAt, props.localeId)}
              </div>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

/** Collapsible quick-dispatch strip: compact 1-line recessed bar by default, expands on demand. */
export function QuickDispatchBar(props: {
  projectPath: string
  assignText: string
  assigning: boolean
  assignNotice: string | null
  assignError: string | null
  workspaces: Array<{ title: string; path: string }>
  onProjectPathChange: (value: string) => void
  onAssignTextChange: (value: string) => void
  onAssign: () => void
}): ReactElement {
  const [expanded, setExpanded] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const datalistId = useId()
  const isOpen = expanded || props.assignText !== '' || props.assignError !== null

  useEffect(() => {
    if (expanded) textareaRef.current?.focus()
  }, [expanded])

  if (!isOpen) {
    return (
      <div className="dsh-taskm-field">
        <button
          type="button"
          className="dsh-taskm-quick-bar"
          aria-expanded={false}
          aria-label={translate('quickDispatchExpand')}
          onClick={() => setExpanded(true)}
        >
          <SendIcon size={14} />
          <span className="dsh-taskm-quick-bar-text">{translate('quickDispatchPlaceholder')}</span>
          <span className="dsh-taskm-quick-bar-cta">{translate('assignButton')}</span>
        </button>
        {props.assignNotice !== null ? (
          <span className="dsh-taskm-hint" role="status" aria-live="polite">{props.assignNotice}</span>
        ) : null}
      </div>
    )
  }

  return (
    <div className="dsh-taskm-assign-box">
      <div className="dsh-taskm-assign-head">
        <span className="dsh-taskm-detail-label">{translate('assignTitle')}</span>
        <button
          type="button"
          className="dsh-taskm-link"
          disabled={props.assigning}
          aria-expanded={true}
          onClick={() => setExpanded(false)}
        >
          <ChevronIcon size={13} open={true} />
          <span>{translate('quickDispatchCollapse')}</span>
        </button>
      </div>
      <input
        className="dsh-taskm-input"
        value={props.projectPath}
        disabled={props.assigning}
        list={datalistId}
        aria-label={translate('projectPath')}
        placeholder={translate('projectPathPlaceholder')}
        onChange={(event) => props.onProjectPathChange(event.target.value)}
      />
      <datalist id={datalistId}>
        {props.workspaces.map((ws) => (
          <option key={ws.path} value={ws.path}>{ws.title}</option>
        ))}
      </datalist>
      <textarea
        ref={textareaRef}
        className="dsh-taskm-textarea dsh-taskm-textarea-sm"
        value={props.assignText}
        disabled={props.assigning}
        aria-label={translate('assignTitle')}
        placeholder={translate('assignPlaceholder')}
        onChange={(event) => props.onAssignTextChange(event.target.value)}
        onKeyDown={(event) => onCmdEnter(event, !props.assigning && props.assignText.trim() !== '', props.onAssign)}
      />
      {props.assignError !== null ? (
        <div className="dsh-taskm-error" role="alert">
          <AlertIcon size={14} />
          <span className="dsh-taskm-banner-text">{props.assignError}</span>
        </div>
      ) : null}
      <div className="dsh-taskm-footer">
        <span className="dsh-taskm-hint">{translate('submitShortcutHint')}</span>
        {props.assignNotice !== null ? (
          <span className="dsh-taskm-hint" role="status" aria-live="polite">{props.assignNotice}</span>
        ) : null}
        <button
          type="button"
          className="dsh-taskm-primary"
          disabled={props.assigning || props.assignText.trim() === ''}
          onClick={props.onAssign}
        >
          <SendIcon size={14} />
          <span>{translate('assignButton')}</span>
        </button>
      </div>
    </div>
  )
}

/** Task panel view: the center area when the task-manager panel is active. */
export function TaskView(props: { sessionId?: string; initialLoading?: boolean }): ReactElement {
  const localeId = useLocaleId()
  const subscribedSessionId = useActiveSessionId()
  const activeSessionId = props.sessionId !== undefined && props.sessionId !== '' ? props.sessionId : subscribedSessionId

  const [view, setView] = useState<'list' | 'detail'>('list')
  const [viewMode, setViewMode] = useState<ViewMode>('list')
  const [tasks, setTasks] = useState<Task[]>([])
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [managed, setManaged] = useState<ManagedCard[]>([])
  const [managedLoaded, setManagedLoaded] = useState(false)
  const [managedUnavailable, setManagedUnavailable] = useState(false)
  const [managedOpen, setManagedOpen] = useState(false)
  const [selectedTask, setSelectedTask] = useState<Task | null>(null)
  const [context, setContext] = useState<ContextInfo | null>(null)
  const [contextLoading, setContextLoading] = useState(false)
  const [contextError, setContextError] = useState<string | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [categoryFilter, setCategoryFilter] = useState('')
  const [filter, setFilter] = useState<TaskFilterTab>('all')
  const [projectFilter, setProjectFilter] = useState('')
  const [assignText, setAssignText] = useState('')
  const [projectPath, setProjectPath] = useState('')
  const [assignNotice, setAssignNotice] = useState<string | null>(null)
  const [assignError, setAssignError] = useState<string | null>(null)
  const [assigning, setAssigning] = useState(false)
  const [deliveryWarning, setDeliveryWarning] = useState<string | null>(null)
  const [listNotice, setListNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(props.initialLoading ?? true)
  const [error, setError] = useState<string | null>(null)

  const sessionIdRef = useRef(activeSessionId)
  sessionIdRef.current = activeSessionId
  const viewRef = useRef(view)
  viewRef.current = view
  const dialogOpenRef = useRef(dialogOpen)
  dialogOpenRef.current = dialogOpen
  const managedOpenRef = useRef(managedOpen)
  managedOpenRef.current = managedOpen
  const selectedTaskIdRef = useRef<string | null>(selectedTask?.id ?? null)
  selectedTaskIdRef.current = selectedTask?.id ?? null
  const pollGuardRef = useRef<PollGuard>(createPollGuard())
  const contextAbortRef = useRef<AbortController | null>(null)
  const managedAbortRef = useRef<AbortController | null>(null)
  const authPausedRef = useRef(false)

  const loadContext = useCallback(async (): Promise<void> => {
    contextAbortRef.current?.abort()
    const controller = new AbortController()
    contextAbortRef.current = controller
    setContextLoading(true)
    setContextError(null)
    try {
      const info = await getJSON<ContextInfo>(buildContextUrl(sessionIdRef.current), controller.signal)
      if (controller.signal.aborted) return
      setContext(info)
    } catch (reason) {
      if (controller.signal.aborted || isAbortError(reason)) return
      if (reason instanceof ApiError && reason.status === 401) {
        authPausedRef.current = true
        setContextError(translate('authExpired'))
        return
      }
      setContextError(reason instanceof Error && reason.message !== '' ? reason.message : translate('contextLoadError'))
    } finally {
      if (!controller.signal.aborted) setContextLoading(false)
    }
  }, [])

  const loadManaged = useCallback(async (): Promise<void> => {
    managedAbortRef.current?.abort()
    const controller = new AbortController()
    managedAbortRef.current = controller
    try {
      const data = await getJSON<ManagedView>('/plugins/dsh-task-manager/managed', controller.signal)
      if (controller.signal.aborted) return
      setManaged(data.cards)
      setManagedUnavailable(data.unavailable === true)
      setManagedLoaded(true)
    } catch (reason) {
      if (controller.signal.aborted || isAbortError(reason)) return
      if (reason instanceof ApiError && reason.status === 401) {
        authPausedRef.current = true
        setError(translate('authExpired'))
      }
    }
  }, [])

  const refresh = useCallback(async (opts?: { includeContext?: boolean; includeManaged?: boolean }): Promise<void> => {
    const { seq, controller } = pollGuardRef.current.begin()
    const wantContext = opts?.includeContext ?? dialogOpenRef.current
    const wantManaged = opts?.includeManaged ?? managedOpenRef.current
    try {
      const statePromise = getJSON<{ tasks: Task[]; projects?: ProjectSummary[] }>('/plugins/dsh-task-manager/state', controller.signal)
      const ctxPromise = wantContext
        ? getJSON<ContextInfo>(buildContextUrl(sessionIdRef.current), controller.signal)
        : null
      const managedPromise = wantManaged
        ? getJSON<ManagedView>('/plugins/dsh-task-manager/managed', controller.signal)
        : null

      const [stateRes, ctxRes, managedRes] = await Promise.allSettled([
        statePromise,
        ctxPromise ?? Promise.resolve(null),
        managedPromise ?? Promise.resolve(null),
      ])
      if (!pollGuardRef.current.isCurrent(seq, controller.signal)) return

      const rejections = [stateRes, ctxRes, managedRes]
        .filter((res): res is PromiseRejectedResult => res.status === 'rejected')
        .map((res) => res.reason)
        .filter((reason) => !isAbortError(reason))

      const unauthorized = rejections.find((reason) => reason instanceof ApiError && reason.status === 401)
      if (unauthorized !== undefined) {
        authPausedRef.current = true
        setError(translate('authExpired'))
        return
      }

      if (stateRes.status === 'fulfilled') {
        const nextTasks = stateRes.value.tasks
        setTasks(nextTasks)
        setProjects(stateRes.value.projects ?? [])
        const activeId = selectedTaskIdRef.current
        if (activeId !== null) {
          const found = nextTasks.find((task) => task.id === activeId) ?? null
          if (found !== null) {
            setSelectedTask(found)
          } else {
            setSelectedTask(null)
            if (viewRef.current === 'detail') {
              setView('list')
              setListNotice(translate('taskDisappeared'))
            }
          }
        }
      }
      if (ctxRes.status === 'fulfilled' && ctxRes.value !== null) {
        setContext(ctxRes.value)
      }
      if (managedRes.status === 'fulfilled' && managedRes.value !== null) {
        setManaged(managedRes.value.cards)
        setManagedUnavailable(managedRes.value.unavailable === true)
        setManagedLoaded(true)
      }

      if (rejections.length > 0) {
        const first = rejections[0]
        setError(first instanceof Error && first.message !== '' ? first.message : translate('loadError'))
      } else {
        setError(null)
      }
    } finally {
      if (pollGuardRef.current.isCurrent(seq, controller.signal)) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!authPausedRef.current) void refresh()
    const timer = setInterval(() => {
      if (authPausedRef.current) return
      if (typeof document !== 'undefined' && document.hidden) return
      void refresh()
    }, 5000)
    const onVisibilityChange = (): void => {
      if (typeof document !== 'undefined' && !document.hidden && !authPausedRef.current) {
        void refresh()
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    return () => {
      clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      pollGuardRef.current.invalidate()
      contextAbortRef.current?.abort()
      managedAbortRef.current?.abort()
    }
  }, [refresh])

  const prevSessionIdRef = useRef<string | undefined>(activeSessionId)
  useEffect(() => {
    if (prevSessionIdRef.current === activeSessionId) return
    prevSessionIdRef.current = activeSessionId
    if (!authPausedRef.current && dialogOpenRef.current) void loadContext()
  }, [activeSessionId, loadContext])

  // Auto-reset categoryFilter when the selected category no longer exists in tasks.
  const effectiveCategoryFilter = resolveCategoryFilter(categoryFilter, tasks)
  useEffect(() => {
    if (effectiveCategoryFilter !== categoryFilter) setCategoryFilter(effectiveCategoryFilter)
  }, [categoryFilter, effectiveCategoryFilter])

  const retry = (): void => {
    authPausedRef.current = false
    void refresh({ includeManaged: managedOpenRef.current, includeContext: dialogOpenRef.current })
  }

  const explicitRefresh = (): void => {
    authPausedRef.current = false
    void refresh({ includeManaged: true, includeContext: dialogOpenRef.current })
  }

  const openNewTaskDialog = (): void => {
    setDialogOpen(true)
    void loadContext()
  }

  const toggleManagedDrawer = (): void => {
    setManagedOpen((open) => {
      const next = !open
      if (next) void loadManaged()
      else managedAbortRef.current?.abort()
      return next
    })
  }

  const handleAnswered = (delivered: 'live' | 'resumed' | 'none'): void => {
    pollGuardRef.current.invalidate()
    if (delivered === 'none') {
      setDeliveryWarning(translate('answerNotDelivered'))
    } else {
      setDeliveryWarning(null)
    }
    void refresh()
  }

  const onCreated = (created: Task): void => {
    pollGuardRef.current.invalidate()
    setDialogOpen(false)
    setTasks((previous) => [created, ...previous.filter((item) => item.id !== created.id)])
    setView('list')
    void refresh()
  }

  const onStatusChange = (next: Task): void => {
    pollGuardRef.current.invalidate()
    setSelectedTask(next)
    setTasks((previous) => previous.map((task) => (task.id === next.id ? next : task)))
  }

  const onReplied = (): void => {
    pollGuardRef.current.invalidate()
    void refresh()
  }

  const categories = Array.from(
    new Set(
      tasks
        .map((task) => task.category)
        .filter((value): value is string => typeof value === 'string' && value !== ''),
    ),
  ).sort((a, b) => a.localeCompare(b))

  const { filtered: filteredTasks, counts, todoCount, isFilteredEmpty } = filterTasks(tasks, {
    categoryFilter: effectiveCategoryFilter,
    projectFilter,
    filter,
  })

  const assign = async (): Promise<void> => {
    if (assignText.trim() === '') return
    setAssigning(true)
    setAssignNotice(null)
    setAssignError(null)
    pollGuardRef.current.invalidate()
    try {
      const hint = projectPath.trim()
      await postJSON<{ managerSessionId: string }>('/plugins/dsh-task-manager/dispatch', {
        text: assignText,
        ...(hint === '' ? {} : { cwd: hint }),
      })
      setAssignText('')
      setAssignNotice(translate('assignSent'))
      void refresh()
    } catch (reason) {
      setAssignError(reason instanceof Error && reason.message !== '' ? reason.message : translate('assignError'))
    } finally {
      setAssigning(false)
    }
  }

  const resetFilters = (): void => {
    setCategoryFilter('')
    setProjectFilter('')
    setFilter('all')
  }

  const openTask = (id: string): void => {
    const task = tasks.find((item) => item.id === id) ?? null
    if (task === null) return
    setListNotice(null)
    setSelectedTask(task)
    setView('detail')
  }

  if (loading) {
    return (
      <div className="dsh-taskm-main" data-dsh-taskm-main="true">
        <div className="dsh-taskm-main-head">
          <h1 className="dsh-taskm-main-title">{translate('panelTitle')}</h1>
        </div>
        <div className="dsh-taskm-main-body">
          <div className="dsh-taskm-content-wrap">
            <SkeletonList count={3} />
          </div>
        </div>
      </div>
    )
  }

  const effectiveView = view === 'detail' && selectedTask !== null ? 'detail' : 'list'
  const isBoard = effectiveView === 'list' && viewMode === 'board'

  return (
    <div className="dsh-taskm-main" data-dsh-taskm-main="true">
      <div className="dsh-taskm-main-head">
        {effectiveView === 'detail' ? (
          <button type="button" className="dsh-taskm-back" onClick={() => setView('list')}>
            <BackIcon size={15} />
            <span>{translate('back')}</span>
          </button>
        ) : null}
        <h1 className="dsh-taskm-main-title">
          {effectiveView === 'detail' ? (selectedTask?.title ?? '') : translate('panelTitle')}
        </h1>
        <div className="dsh-taskm-head-controls">
          {effectiveView === 'list' ? (
            <>
              <select
                className="dsh-taskm-filter"
                value={effectiveCategoryFilter}
                aria-label={translate('category')}
                onChange={(event) => setCategoryFilter(event.target.value)}
              >
                <option value="">{translate('allCategories')}</option>
                <option value={UNCATEGORIZED}>{translate('uncategorized')}</option>
                {categories.map((category) => (
                  <option key={category} value={category}>{category}</option>
                ))}
              </select>
              <div className="dsh-taskm-seg" role="group" aria-label={translate('viewModeLabel')}>
                <button
                  type="button"
                  className={viewMode === 'list' ? 'dsh-taskm-seg-btn is-active' : 'dsh-taskm-seg-btn'}
                  aria-pressed={viewMode === 'list'}
                  onClick={() => setViewMode('list')}
                >
                  <ListIcon size={13} />
                  <span>{translate('viewList')}</span>
                </button>
                <button
                  type="button"
                  className={viewMode === 'board' ? 'dsh-taskm-seg-btn is-active' : 'dsh-taskm-seg-btn'}
                  aria-pressed={viewMode === 'board'}
                  onClick={() => setViewMode('board')}
                >
                  <BoardIcon size={13} />
                  <span>{translate('viewBoard')}</span>
                </button>
                <button
                  type="button"
                  className={viewMode === 'projects' ? 'dsh-taskm-seg-btn is-active' : 'dsh-taskm-seg-btn'}
                  aria-pressed={viewMode === 'projects'}
                  onClick={() => setViewMode('projects')}
                >
                  <FolderIcon size={13} />
                  <span>{translate('viewProjects')}</span>
                </button>
              </div>
            </>
          ) : null}
          <button
            type="button"
            className="dsh-taskm-icon-btn"
            aria-label={translate('refresh')}
            title={translate('refresh')}
            onClick={explicitRefresh}
          >
            <RefreshIcon size={14} />
          </button>
          <button type="button" className="dsh-taskm-secondary" onClick={() => setSettingsOpen(true)}>
            <SettingsIcon size={14} />
            <span>{translate('settings')}</span>
          </button>
          <button
            type="button"
            className="dsh-taskm-main-create"
            onClick={openNewTaskDialog}
          >
            <PlusIcon size={14} />
            <span>{translate('newTask')}</span>
          </button>
        </div>
      </div>

      <div className="dsh-taskm-main-body">
        <div className={isBoard ? 'dsh-taskm-content-wrap is-board' : 'dsh-taskm-content-wrap'}>
          {error !== null ? (
            <div className="dsh-taskm-error dsh-taskm-banner" role="alert">
              <AlertIcon size={15} />
              <span className="dsh-taskm-banner-text">{error}</span>
              <button type="button" className="dsh-taskm-secondary dsh-taskm-btn-sm" onClick={retry}>
                {translate('retry')}
              </button>
            </div>
          ) : null}

          {deliveryWarning !== null ? (
            <div className="dsh-taskm-warn dsh-taskm-banner" role="status" aria-live="polite">
              <AlertIcon size={15} />
              <span className="dsh-taskm-banner-text">{deliveryWarning}</span>
              <button type="button" className="dsh-taskm-link" onClick={() => setDeliveryWarning(null)}>
                {translate('dismiss')}
              </button>
            </div>
          ) : null}

          {listNotice !== null && effectiveView === 'list' ? (
            <div className="dsh-taskm-notice dsh-taskm-banner" role="status" aria-live="polite">
              <span className="dsh-taskm-banner-text">{listNotice}</span>
              <button type="button" className="dsh-taskm-link" onClick={() => setListNotice(null)}>
                {translate('dismiss')}
              </button>
            </div>
          ) : null}

          {effectiveView === 'list' ? (
            <QuickDispatchBar
              projectPath={projectPath}
              assignText={assignText}
              assigning={assigning}
              assignNotice={assignNotice}
              assignError={assignError}
              workspaces={context?.workspaces ?? []}
              onProjectPathChange={setProjectPath}
              onAssignTextChange={setAssignText}
              onAssign={() => { void assign() }}
            />
          ) : null}

          {effectiveView === 'list' && viewMode !== 'projects' ? (
            <div className="dsh-taskm-toolbar">
              <div className="dsh-taskm-tabs" role="tablist" aria-label={translate('filterTabsLabel')}>
                {([['all', 'filterAll'], ['assigned', 'filterAssigned'], ['questions', 'filterQuestions'], ['next', 'filterNext'], ['running', 'filterRunning']] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={filter === key}
                    className={filter === key ? 'dsh-taskm-tab is-on' : 'dsh-taskm-tab'}
                    onClick={() => setFilter(key)}
                  >
                    <span>{translate(label)}</span>
                    {counts[key] > 0 ? <span className="dsh-taskm-tab-count">{counts[key]}</span> : null}
                  </button>
                ))}
              </div>
              {todoCount > 0 ? (
                <span className="dsh-taskm-todo-pill">
                  <QuestionIcon size={13} />
                  <span>{translate('todoOnly')} · {todoCount}</span>
                </span>
              ) : null}
            </div>
          ) : null}

          {effectiveView === 'list' && projectFilter !== '' ? (
            <div className="dsh-taskm-active-filter">
              <FolderIcon size={13} />
              <span>
                {translate('projectLabel')}: {projectFilter === UNASSIGNED_PROJECT ? translate('unassignedProject') : shortPath(projectFilter)}
              </span>
              <button
                type="button"
                className="dsh-taskm-active-filter-clear"
                aria-label={translate('clearProjectFilter')}
                onClick={() => setProjectFilter('')}
              >
                <CloseIcon size={12} />
              </button>
            </div>
          ) : null}

          {effectiveView === 'list' ? (
            <>
              {viewMode === 'projects' ? (
                <ProjectList
                  tasks={tasks}
                  projects={projects}
                  localeId={localeId}
                  onNewTask={openNewTaskDialog}
                  onPick={(project) => {
                    setProjectFilter(project)
                    setViewMode('list')
                  }}
                />
              ) : viewMode === 'board' ? (
                <TaskBoard
                  tasks={filteredTasks}
                  localeId={localeId}
                  onOpen={openTask}
                />
              ) : (
                <TaskList
                  tasks={filteredTasks}
                  localeId={localeId}
                  emptyKey={isFilteredEmpty ? 'emptyFiltered' : 'empty'}
                  onReplied={onReplied}
                  onAnswered={handleAnswered}
                  onNewTask={openNewTaskDialog}
                  onResetFilters={resetFilters}
                  sessionId={activeSessionId}
                  onOpen={openTask}
                />
              )}
              {!managedUnavailable ? (
                <section className="dsh-taskm-managed">
                  <button
                    type="button"
                    className="dsh-taskm-managed-toggle"
                    aria-expanded={managedOpen}
                    onClick={toggleManagedDrawer}
                  >
                    <span className="dsh-taskm-num">
                      {translate('managedSection')}{managedLoaded ? ` · ${managed.length}` : ''}
                    </span>
                    <span className="dsh-taskm-managed-toggle-right">
                      <span>{translate(managedOpen ? 'managedToggleHide' : 'managedToggleShow')}</span>
                      <ChevronIcon size={14} open={managedOpen} />
                    </span>
                  </button>
                  {managedOpen ? (
                    managed.length > 0 ? (
                      <ManagedList cards={managed} onReplied={onReplied} />
                    ) : managedLoaded ? (
                      <div className="dsh-taskm-hint">{translate('managedEmpty')}</div>
                    ) : (
                      <div className="dsh-taskm-hint" role="status" aria-live="polite">{translate('loading')}</div>
                    )
                  ) : null}
                </section>
              ) : (
                <div className="dsh-taskm-hint">{translate('managedUnavailable')}</div>
              )}
            </>
          ) : (
            selectedTask !== null ? (
              <TaskDetail
                task={selectedTask}
                localeId={localeId}
                onStatusChange={onStatusChange}
                onReplied={onReplied}
                onAnswered={handleAnswered}
                onMutateStart={() => { pollGuardRef.current.invalidate() }}
                sessionId={activeSessionId}
                onDeleted={() => {
                  pollGuardRef.current.invalidate()
                  setTasks((previous) => previous.filter((item) => item.id !== selectedTask.id))
                  setSelectedTask(null)
                  setView('list')
                }}
              />
            ) : null
          )}
        </div>
      </div>

      {dialogOpen ? (
        <NewTaskDialog
          sessionId={activeSessionId}
          context={context}
          contextLoading={contextLoading}
          contextError={contextError}
          onRetryContext={() => { void loadContext() }}
          onClose={() => { contextAbortRef.current?.abort(); setDialogOpen(false) }}
          onCreated={onCreated}
        />
      ) : null}

      {settingsOpen ? <SettingsDialog onClose={() => setSettingsOpen(false)} /> : null}
    </div>
  )
}

/**
 * Mount the browser half: styles, locale sync, active-session subscription,
 * the sidebar Task Commander entry, and the main task-manager panel.
 */
export function apply(ctx: ClientContext): void {
  clientCtx = ctx
  ctx.effect(() => () => { resetClientModuleState() }, 'dsh-task-manager: module state reset')
  ctx.effect(() => installStyles(), 'dsh-task-manager: styles')
  ctx.effect(() => ctx.locale.register(NS, { zh: DICTS.zh, en: DICTS.en }), 'dsh-task-manager: locale')

  const pick = (key: string): string => lookupTranslation(currentLocaleId, key)
  translate = pick

  const syncLocale = (): void => {
    let snapshot: LocaleSnapshot | undefined
    try {
      snapshot = ctx.locale.getLocale?.() ?? ctx.locale.getSnapshot?.()
    } catch {
      snapshot = undefined
    }
    currentLocaleId = resolveLocaleId(snapshot)
    notifyLocaleListeners()
  }
  syncLocale()
  ctx.effect(() => ctx.locale.subscribe(() => { syncLocale() }), 'dsh-task-manager: locale subscription')

  const syncActiveSession = (): void => {
    const next = readActiveSessionId(ctx)
    if (next === currentActiveSessionId) return
    currentActiveSessionId = next
    notifyActiveSessionListeners()
  }
  syncActiveSession()
  ctx.effect(() => {
    const disposers: Array<() => void> = []
    try {
      const uiSession = ctx.get?.('uiSession') as {
        adapter?: { current?: { subscribe?: (fn: () => void) => () => void } }
      } | undefined
      const unsubCurrent = uiSession?.adapter?.current?.subscribe?.(() => { syncActiveSession() })
      if (typeof unsubCurrent === 'function') disposers.push(unsubCurrent)
      const sessions = ctx.get?.('sessions') as {
        list?: { subscribe?: (fn: () => void) => () => void }
      } | undefined
      const unsubList = sessions?.list?.subscribe?.(() => { syncActiveSession() })
      if (typeof unsubList === 'function') disposers.push(unsubList)
    } catch {
      // Optional services; panel still works cleanly with undefined sessionId.
    }
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'dsh-task-manager: active session subscription')

  const PANEL_ID = 'task-manager'
  const PANEL_ORDER = 12

  const seated = (slot: string, field: string, value: string): boolean => {
    try {
      const lines = (ctx.slots as unknown as {
        entries?: (s: string) => Array<{ options?: Record<string, unknown> }>
      }).entries?.(slot)
      return Array.isArray(lines)
        && lines.some((line) => line?.options !== undefined && line.options[field] === value)
    } catch {
      return false
    }
  }

  if (!seated('main', 'key', PANEL_ID)) {
    ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
    }, (slotProps?: { sessionId?: string }) => (
      <TaskView sessionId={typeof slotProps?.sessionId === 'string' && slotProps.sessionId.trim() !== '' ? slotProps.sessionId.trim() : undefined} />
    )))
  }

  if (!seated('sidebar.panellist', 'id', PANEL_ID)) {
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: PANEL_ORDER,
      label: () => pick('sideLabel'),
      locale: NS,
    }, (props: { size?: number }) => <SidebarIcon size={props.size} />))
  }
}
