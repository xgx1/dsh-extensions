/**
 * dsh-task-manager — browser half.
 *
 * Two contributions, both additive over the official GUI:
 *  1. A sidebar panel entry ("task-manager"), seated in the sidebar icon row at
 *     the same level as the other plugin pages.
 *  2. A `main` panel behind that entry, rendering the full task console: a
 *     new-task dialog, the task list, and a task detail view.
 *
 * The panel talks to the host half over same-origin HTTP routes on
 * `/plugins/dsh-task-manager/*`. Nothing in this half touches the filesystem;
 * task state and worktree operations live entirely on the host.
 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { ComponentType, ReactElement } from 'react'

/** Required services: the slot registry and the locale dictionaries. */
export const inject = ['slots', 'locale'] as const

/** Namespace for the locale dictionaries registered into the official locale service. */
const NS = 'dshTaskManager'

export interface LocaleSnapshot {
  readonly active?: string
  readonly id?: string
  readonly revision?: number
}
export interface Translate {
  (key: string): string
}
interface Slots {
  inject(name: string, register: () => void | (() => void)): void
  /** Seat options: `id` for list slots, `key` for the keyed `main` slot. */
  register(
    options: {
      readonly name: string
      readonly id?: string
      readonly key?: string
      readonly order?: number
      readonly label?: string | (() => string)
      /** Locale namespace the seat re-renders on. */
      readonly locale?: string
    },
    component: ComponentType<any>,
  ): () => void
}
interface Locale {
  register(
    namespace: string,
    dictionaries: { readonly zh: Record<string, string>; readonly en: Record<string, string> },
  ): () => void
  bind(namespace: string): Translate
  getLocale?(): LocaleSnapshot
  getSnapshot?(): LocaleSnapshot
  subscribe(callback: () => void): () => void
}
export interface ClientContext {
  effect(factory: () => void | (() => void), label?: string): void
  get?(name: string): unknown
  slots: Slots
  locale: Locale
}

/** Task status vocabulary, aligned with the host half. */
export type Status = 'not-started' | 'in-progress' | 'waiting-reply' | 'problem' | 'waiting-check' | 'done'
export type RunMode = 'cwd' | 'new-worktree' | 'existing-worktree'
export type TaskSituation = 'simple' | 'complex' | 'long-running'
export type TaskFilterTab = 'all' | 'assigned' | 'questions' | 'next' | 'running'

export interface ConversationSummary {
  id: string
  shortId: string
  cwd?: string
  createdAt?: number
  origin?: string
}
/** Latest captain report (overwritten on each new report). */
export interface TaskReport {
  text: string
  at: number
  evidence?: string[]
}
/** Test document attached to a task; `html` is pre-sanitized by the Rust backend. */
export interface TaskTestDoc {
  text: string
  at: number
  origin: 'generated' | 'session'
  html?: string
}
export interface TaskQuestion {
  id: string
  text: string
  recommendation?: string
  at: number
  answer?: { text: string; at: number }
}
export interface TaskNextStep {
  id: string
  text: string
  decidedBy: 'project-manager' | 'human'
  at: number
}
export interface Task {
  id: string
  title: string
  content: string
  status: Status
  runMode: RunMode
  directory: string
  situation?: TaskSituation
  worktreeBranch?: string
  mergeCommit?: string
  mergeError?: string
  autoRetries?: number
  conversations?: ConversationSummary[]
  category?: string
  captainSessionId?: string
  dispatchRound: number
  report?: TaskReport
  testDoc?: TaskTestDoc
  testStartedAt?: number
  executionStartedAt?: number
  needsFinalReview: boolean
  lastNudgeAt?: number
  lastReply?: { text: string; at: number }
  consoleSessionId?: string
  project?: string
  sources?: string[]
  questions?: TaskQuestion[]
  nextSteps?: TaskNextStep[]
  createdAt: number
  updatedAt: number
}

type ManagedStatus = 'in-progress' | 'done' | 'problem' | 'paused'
interface ManagedQuestionItem {
  id: string
  question: string
  header?: string
  options?: string[]
}
interface ManagedCard {
  workerId: string
  managerId: string
  workspaceId: string
  preset: string
  title: string
  status: ManagedStatus
  question?: { id: string; items: ManagedQuestionItem[] }
  lastTurnOutcome?: string
  pendingQuestions?: number
}
interface ManagedView {
  cards: ManagedCard[]
  unavailable?: true
}

interface WorktreeRow {
  path: string
  branch?: string
  head?: string
  isCurrent: boolean
}
interface ContextInfo {
  currentDir: string
  repoRoot: string | null
  workspaces: Array<{ title: string; path: string }>
  worktrees: WorktreeRow[]
}

/** Locale dictionaries; fallback is English. Keys of `en` and `zh` must stay in 1:1 parity. */
export const DICTS: Readonly<Record<'en' | 'zh', Record<string, string>>> = {
  en: {
    sideLabel: 'Task Commander',
    panelTitle: 'Tasks',
    newTask: 'New task',
    close: 'Close',
    cancel: 'Cancel',
    create: 'Create',
    back: 'Back',
    retry: 'Retry',
    dismiss: 'Dismiss',
    delete: 'Delete',
    deleteConfirm: 'Delete this task? Only the task record is removed; linked sessions and worktrees are kept.',
    deleteConfirmButton: 'Confirm delete',
    deleteDisabledInProgress: 'Cannot delete a task while it is in progress.',
    deleteError: 'Failed to delete task.',
    answerNotDelivered: 'Answer recorded, but delivery to the execution session failed; use the reply box to reach it directly.',
    directoryHint: 'Type an absolute path, or pick one of the existing workspaces.',
    settings: 'Settings',
    settingsTitle: 'Model settings',
    allowedModels: 'Allowed models',
    allowedModelsHint: 'Only checked models can be assigned to task situations. None checked = host default everywhere.',
    situationLabel: 'Task situation',
    situationHint: 'When the settings panel maps this situation to a model, the execution session uses it; otherwise the host default.',
    situationDefaultOption: 'Default (host model)',
    situation_simple: 'Simple tasks',
    situation_complex: 'Complex tasks',
    'situation_long-running': 'Long-running tasks',
    situationDefault: 'Host default (no override)',
    save: 'Save',
    settingsLoadError: 'Could not load settings.',
    settingsSaveError: 'Could not save settings.',
    noModels: 'No models available from the host.',
    title: 'Title',
    content: 'Content',
    autoTitle: 'Generate title',
    runLocation: 'Run in',
    runCwd: 'Current directory',
    runNewWorktree: 'Create a worktree',
    runExistingWorktree: 'Use an existing worktree',
    branch: 'Branch name',
    branchPlaceholder: 'feature/my-task',
    worktree: 'Worktree',
    directory: 'Directory',
    status: 'Status',
    taskId: 'ID',
    conversations: 'Conversations that took over this task',
    empty: 'No tasks yet. Click “New task” to create one.',
    emptyFiltered: 'No tasks match the current filter.',
    loading: 'Loading…',
    loadError: 'Failed to load tasks.',
    authExpired: 'Session expired: reopen DSH Web with the current token link.',
    createError: 'Failed to create the task.',
    statusChangeError: 'Failed to update task status.',
    startExecutionError: 'Failed to start execution session.',
    taskDisappeared: 'The task you were viewing was removed; returned to the task list.',
    mergeErrorBanner: 'Merge failed',
    clipboardUnavailable: 'Clipboard is unavailable in this browser context.',
    copyFailed: 'Copy failed.',
    noConversations: 'No conversation has run in this task’s directory yet.',
    originSubagent: 'Subagent',
    statusNotStarted: 'Not started',
    statusInProgress: 'In progress',
    statusWaitingReply: 'Waiting for reply',
    statusProblem: 'Problem',
    statusWaitingCheck: 'Waiting for check',
    statusDone: 'Done',
    createdAt: 'Created',
    updatedAt: 'Updated',
    testStartedAt: 'Test started',
    noRepo: 'Current directory is not a git repository.',
    category: 'Category',
    allCategories: 'All categories',
    uncategorized: 'Uncategorized',
    orchestration: 'Orchestration',
    captainSession: 'Captain session',
    dispatchRound: 'Dispatch round',
    autoRetries: 'Auto retries',
    notDispatched: 'Not dispatched',
    latestReport: 'Latest report',
    noReport: 'No captain report yet.',
    evidence: 'Evidence',
    needsFinalReview: 'Final review required',
    needsFinalReviewHint: 'When enabled, a captain’s done report is clamped to “Waiting for check” until you close the task after your final review.',
    openConversation: 'Open conversation',
    statusPaused: 'Paused',
    managedTurnEnded: 'Turn ended',
    managedSection: 'Managed conversations',
    managedToggleShow: 'Show',
    managedToggleHide: 'Hide',
    managedUnavailable: 'This instance has no session_manager domain, so the managed-session view is off. The task list below still works.',
    managedQuestion: 'Waiting for your answer',
    managedReplyHint: 'Your answer goes to the manager conversation, not to this panel.',
    managedNoQuestions: 'No pending question.',
    executionReport: 'Execution report',
    reportSectionContent: 'Task',
    reportSectionReport: 'Execution report',
    reportSectionReply: 'My reply',
    reportEmpty: '(no report yet)',
    reportCopy: 'Copy Markdown',
    reportOpenTab: 'Open in tab',
    reportCopied: 'Copied',
    reportFailed: 'Failed to copy report',
    testDoc: 'Test document',
    testDocCopy: 'Copy',
    testDocCopied: 'Copied',
    testDocHint: 'Auto-generated manual test document when the card enters “Waiting for check”; replaced by the formal version after manual testing.',
    testDocFormalHint: 'Formal test document submitted by the execution session after verification.',
    testDocEmpty: 'No test document yet — it appears when the task enters “Waiting for check”.',
    pendingQuestion: 'Waiting for your reply',
    replyPlaceholder: 'Type your answer here…',
    sendReply: 'Send reply',
    assignTitle: 'Hand a task to the managers',
    assignPlaceholder: 'Paste the job here. The global manager picks the project and hands it to that project’s manager.',
    projectPath: 'Project path',
    projectPathPlaceholder: 'Project path (absolute; leave blank to infer from the task text)',
    assignButton: 'Assign',
    assignSent: 'Sent to the global manager.',
    assignError: 'Failed to hand the task over.',
    todoOnly: 'Needs me',
    filterAll: 'All',
    filterAssigned: 'Assigned',
    filterQuestions: 'Questions',
    filterNext: 'Next steps',
    filterRunning: 'Running',
    mergedCommit: 'Merged as',
    byProject: 'By project',
    clearProjectFilter: 'Clear project filter',
    projectTasks: 'tasks',
    noProjects: 'No project has a task yet.',
    questionsSection: 'Questions',
    projectLabel: 'Project',
    sources: 'Sources',
    managerSession: 'Project manager',
    startExecution: 'Start execution',
    resumeExecution: 'Resume execution',
    executionStarted: 'Execution session ready.',
    questions: 'Waiting for you',
    selectQuestion: 'Select question to answer',
    answeringQuestion: 'Answering',
    recommendation: 'Suggested',
    adoptRecommendation: 'Go with the suggestion',
    answerPlaceholder: 'Or answer it yourself…',
    answerButton: 'Answer',
    nextSteps: 'Decided next steps',
    decidedByHuman: 'Human',
    decidedByProjectManager: 'Project manager',
    replyError: 'Failed to send the reply.',
    lastReply: 'Your last reply',
    validationContentRequired: 'Task content cannot be empty.',
    validationDirectoryRequired: 'Directory path is required.',
    validationDirectoryAbsolute: 'Directory must be an absolute path.',
    validationBranchRequired: 'Branch name is required.',
    validationBranchInvalid: 'Invalid branch name: no whitespace, cannot start with “-”, and must be a valid git ref.',
    validationWorktreeRequired: 'Select an existing worktree.',
  },
  zh: {
    sideLabel: '任务管理',
    panelTitle: '任务列表',
    newTask: '新建任务',
    close: '关闭',
    cancel: '取消',
    create: '创建',
    back: '返回',
    retry: '重试',
    dismiss: '关闭提示',
    delete: '删除',
    deleteConfirm: '确定删除这个任务？只删任务记录，关联会话与 worktree 不受影响。',
    deleteConfirmButton: '确认删除',
    deleteDisabledInProgress: '进行中的任务不可删除。',
    deleteError: '删除任务失败。',
    answerNotDelivered: '答复已记录，但未能送达执行会话；可用回复框直接回复。',
    directoryHint: '可直接输入绝对路径，或从已有工作区中选择。',
    settings: '设置',
    settingsTitle: '模型设置',
    allowedModels: '允许使用的模型',
    allowedModelsHint: '只有勾选的模型能指派给任务情形；全不勾 = 一律用宿主默认模型。',
    situationLabel: '任务情形',
    situationHint: '设置面板给这种情形配了模型时，执行会话就用它；没配就用宿主默认。',
    situationDefaultOption: '默认（宿主模型）',
    situation_simple: '简单任务',
    situation_complex: '复杂任务',
    'situation_long-running': '长时运行任务',
    situationDefault: '宿主默认（不覆盖）',
    save: '保存',
    settingsLoadError: '设置加载失败。',
    settingsSaveError: '设置保存失败。',
    noModels: '宿主没有可用模型。',
    title: '标题',
    content: '任务内容',
    autoTitle: '生成标题',
    runLocation: '运行位置',
    runCwd: '当前目录运行',
    runNewWorktree: '创建 worktree 运行',
    runExistingWorktree: '选择已创建的 worktree 运行',
    branch: '分支名',
    branchPlaceholder: 'feature/my-task',
    worktree: 'Worktree',
    directory: '目录',
    status: '任务状态',
    taskId: '任务 ID',
    conversations: '接手过此任务的对话',
    empty: '还没有任务，点击「新建任务」创建一个。',
    emptyFiltered: '当前筛选条件下没有匹配的任务。',
    loading: '加载中…',
    loadError: '任务加载失败。',
    authExpired: '登录已失效：当前标签页使用了过期 token，请使用最新链接重新打开 DSH Web。',
    createError: '任务创建失败。',
    statusChangeError: '更新任务状态失败。',
    startExecutionError: '启动执行会话失败。',
    taskDisappeared: '当前查看的任务已不存在，已自动返回任务列表。',
    mergeErrorBanner: '分支合并失败',
    clipboardUnavailable: '当前浏览器环境不支持剪贴板写入。',
    copyFailed: '复制失败。',
    noConversations: '还没有对话在这个任务的目录里运行。',
    originSubagent: '子代理',
    statusNotStarted: '未开始',
    statusInProgress: '进行中',
    statusWaitingReply: '等待回复',
    statusProblem: '发生问题',
    statusWaitingCheck: '待测试',
    statusDone: '已完成',
    createdAt: '创建时间',
    updatedAt: '更新时间',
    testStartedAt: '开始测试时间',
    noRepo: '当前目录不在 git 仓库里。',
    category: '类别',
    allCategories: '全部类别',
    uncategorized: '未分类',
    orchestration: '编排信息',
    captainSession: '队长会话',
    dispatchRound: '派发轮次',
    autoRetries: '自动重试次数',
    notDispatched: '未派发',
    latestReport: '最近回报',
    noReport: '尚无队长回报。',
    evidence: '证据路径',
    needsFinalReview: '需终审',
    needsFinalReviewHint: '勾选后，完成回报会停在「待测试」，要你验收（关单时会自动把任务分支合回项目）。',
    openConversation: '打开对话',
    statusPaused: '已暂停',
    managedTurnEnded: '本轮已结束',
    managedSection: '纳管对话',
    managedToggleShow: '展开',
    managedToggleHide: '收起',
    managedUnavailable: '当前实例未启用 session_manager，纳管会话视图不可用；下方任务列表照常工作。',
    managedQuestion: '等待你的答复',
    managedReplyHint: '答复会送进管理对话，不留在本面板。',
    managedNoQuestions: '当前没有待答问题。',
    executionReport: '执行汇报',
    reportSectionContent: '任务内容',
    reportSectionReport: '执行汇报',
    reportSectionReply: '我的回复',
    reportEmpty: '（暂无汇报）',
    reportCopy: '复制 Markdown',
    reportOpenTab: '新标签打开',
    reportCopied: '已复制',
    reportFailed: '复制汇报失败',
    testDoc: '测试文档',
    testDocCopy: '复制',
    testDocCopied: '已复制',
    testDocHint: '进入待测试时自动生成人工测试文档（要测什么、怎么人工测）；人工测完会换成正式测试文档。',
    testDocFormalHint: '执行会话完成测试后提交的正式测试文档。',
    testDocEmpty: '还没有测试文档——卡片进入「待测试」时生成。',
    pendingQuestion: '等待你的回复',
    replyPlaceholder: '在这里回复…',
    sendReply: '发送回复',
    assignTitle: '把任务交给管理器',
    assignPlaceholder: '把要做的事贴在这里。大管理器判断属于哪个项目，再交给该项目的项目管理器。',
    projectPath: '项目路径',
    projectPathPlaceholder: '项目路径（绝对路径，留空则从任务正文里找）',
    assignButton: '派下去',
    assignSent: '已交给大管理器。',
    assignError: '派发失败。',
    todoOnly: '待我处理',
    filterAll: '全部',
    filterAssigned: '已指派',
    filterQuestions: '问题',
    filterNext: '下一步',
    filterRunning: '运行中',
    mergedCommit: '已合入提交',
    byProject: '按项目',
    clearProjectFilter: '清除项目筛选',
    projectTasks: '任务',
    noProjects: '还没有任何项目有任务。',
    questionsSection: '问题',
    projectLabel: '项目',
    sources: '触发源',
    managerSession: '项目管理器',
    startExecution: '起执行会话',
    resumeExecution: '继续执行会话',
    executionStarted: '执行会话已就绪。',
    questions: '等你拍板',
    selectQuestion: '选择要答复的问题',
    answeringQuestion: '正在答复',
    recommendation: '建议',
    adoptRecommendation: '按建议继续',
    answerPlaceholder: '或者自己答一句…',
    answerButton: '答复',
    nextSteps: '已定的下一步',
    decidedByHuman: '人工',
    decidedByProjectManager: '项目管理器',
    replyError: '回复发送失败。',
    lastReply: '你上次的回复',
    validationContentRequired: '任务内容不能为空。',
    validationDirectoryRequired: '请填写运行目录。',
    validationDirectoryAbsolute: '运行目录必须是绝对路径。',
    validationBranchRequired: '请填写分支名。',
    validationBranchInvalid: '分支名不合法：不能含空白、不能以「-」开头，须符合 git 分支命名规范。',
    validationWorktreeRequired: '请选择已有的 worktree。',
  },
}

const STATUSES: Status[] = ['not-started', 'in-progress', 'waiting-reply', 'problem', 'waiting-check', 'done']
const SITUATIONS: readonly TaskSituation[] = ['simple', 'complex', 'long-running']

/** Category-filter sentinel for tasks without a category. */
export const UNCATEGORIZED = '__uncategorized__'

const STATUS_CLASS: Record<Status, string> = {
  'not-started': 'dsh-taskm-badge-muted',
  'in-progress': 'dsh-taskm-badge-active',
  'waiting-reply': 'dsh-taskm-badge-wait',
  'problem': 'dsh-taskm-badge-danger',
  'waiting-check': 'dsh-taskm-badge-check',
  'done': 'dsh-taskm-badge-ok',
}

/** Structured HTTP error thrown by both `getJSON` and `postJSON`. */
export class ApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/** Build a typed ApiError from an HTTP status and decoded response body. */
export function parseApiError(status: number, body: unknown): ApiError {
  let message = `HTTP ${status}`
  let code: string | undefined
  if (typeof body === 'object' && body !== null) {
    const record = body as Record<string, unknown>
    if (typeof record['error'] === 'string' && record['error'].trim() !== '') {
      message = record['error']
    } else if (typeof record['message'] === 'string' && record['message'].trim() !== '') {
      message = record['message']
    }
    if (typeof record['code'] === 'string' && record['code'].trim() !== '') {
      code = record['code']
    }
  }
  return new ApiError(message, status, code)
}

function isAbortError(reason: unknown): boolean {
  return reason instanceof Error && reason.name === 'AbortError'
}

/** Resolve active locale id from host LocaleSnapshot (`active`, fallback `id`, default `zh`). */
export function resolveLocaleId(snapshot: LocaleSnapshot | undefined): string {
  if (snapshot !== undefined && typeof snapshot.active === 'string' && snapshot.active.trim() !== '') {
    return snapshot.active.trim()
  }
  if (snapshot !== undefined && typeof snapshot.id === 'string' && snapshot.id.trim() !== '') {
    return snapshot.id.trim()
  }
  return 'zh'
}

function lookupTranslation(localeId: string, key: string): string {
  const normalized = localeId.toLowerCase()
  const primary = normalized.split('-')[0] ?? normalized
  const dict = normalized === 'zh' || primary === 'zh' ? DICTS.zh : DICTS.en
  return dict[key] ?? DICTS.en[key] ?? key
}

// Module-level bridges populated by apply() and reset on plugin dispose (M-10).
let clientCtx: unknown
let currentLocaleId = 'zh'
let localeRevision = 0
const localeListeners = new Set<() => void>()
let currentActiveSessionId: string | undefined
let activeSessionRevision = 0
const activeSessionListeners = new Set<() => void>()
let translate: Translate = (key) => lookupTranslation(currentLocaleId, key)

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

/** Safely read the active host session id without throwing when host services are absent. */
export function readActiveSessionId(ctx: unknown): string | undefined {
  try {
    const get = (ctx as { get?: (name: string) => unknown } | undefined)?.get
    if (typeof get !== 'function') return undefined
    const uiSession = get.call(ctx, 'uiSession') as {
      adapter?: { current?: { getSnapshot?: () => { key?: unknown } } }
    } | undefined
    const currentKey = uiSession?.adapter?.current?.getSnapshot?.()?.key
    if (typeof currentKey === 'string' && currentKey.trim() !== '') return currentKey.trim()
    const sessions = get.call(ctx, 'sessions') as {
      list?: {
        getSnapshot?: () => {
          byId?: Record<string, { id?: unknown; retainedBy?: { mainView?: number } }>
        }
      }
    } | undefined
    const byId = sessions?.list?.getSnapshot?.()?.byId
    if (byId !== undefined && typeof byId === 'object') {
      for (const entry of Object.values(byId)) {
        if ((entry?.retainedBy?.mainView ?? 0) > 0 && typeof entry?.id === 'string' && entry.id.trim() !== '') {
          return entry.id.trim()
        }
      }
    }
  } catch {
    // Missing or disposed host services must never break the panel.
  }
  return undefined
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
  translate = (key) => lookupTranslation(currentLocaleId, key)
}

/** Build `/context` URL, omitting `?sessionId=` when no active session id exists. */
export function buildContextUrl(sessionId?: string): string {
  if (sessionId !== undefined && sessionId.trim() !== '') {
    return `/plugins/dsh-task-manager/context?sessionId=${encodeURIComponent(sessionId.trim())}`
  }
  return '/plugins/dsh-task-manager/context'
}

/** Shared fetch helpers against the host half same-origin routes. */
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

/** Derive a short title from task content: first meaningful line, prefixes stripped. */
export function autoTitle(content: string): string {
  const first = content.split(/\n+/).map((line) => line.trim()).find((line) => line !== '')
  if (first === undefined) return ''
  const cleaned = first.replace(/^[#>*\-\d.\s]+/, '').trim()
  const text = cleaned === '' ? first : cleaned
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

/** Collapse home directories (`/home/<user>`, `/root`, `/Users/<user>`, `C:\Users\<user>`) to `~`. */
export function shortPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const homeMatch = /^\/home\/[^/]+(?:\/(.*))?$/.exec(normalized)
  if (homeMatch !== null) {
    const rest = homeMatch[1] ?? ''
    return rest === '' ? '~' : `~/${rest}`
  }
  const rootMatch = /^\/root(?:\/(.*))?$/.exec(normalized)
  if (rootMatch !== null) {
    const rest = rootMatch[1] ?? ''
    return rest === '' ? '~' : `~/${rest}`
  }
  const usersMatch = /^(?:[A-Za-z]:)?\/Users\/[^/]+(?:\/(.*))?$/.exec(normalized)
  if (usersMatch !== null) {
    const rest = usersMatch[1] ?? ''
    return rest === '' ? '~' : `~/${rest}`
  }
  return normalized
}

/** Short display code for a session id (aligned with the host half). */
function shortSessionId(id: string): string {
  return id.replace(/^session-/, '').slice(0, 8) || id.slice(0, 8)
}

/** Format epoch seconds/ms as localized relative time; returns `—` for <= 0 or invalid values. */
export function formatRelativeTime(value: number, locale = currentLocaleId, now = Date.now()): string {
  if (!Number.isFinite(value) || value <= 0) return '—'
  const ms = value < 1e12 ? value * 1000 : value
  const diffSec = Math.round((ms - now) / 1000)
  let rtf: Intl.RelativeTimeFormat
  try {
    rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  } catch {
    rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  }
  const absSec = Math.abs(diffSec)
  if (absSec < 60) return rtf.format(0, 'second')
  if (absSec < 3_600) return rtf.format(Math.trunc(diffSec / 60), 'minute')
  if (absSec < 86_400) return rtf.format(Math.trunc(diffSec / 3_600), 'hour')
  return rtf.format(Math.trunc(diffSec / 86_400), 'day')
}

function formatTimestamp(value: number, locale: string): string {
  if (!Number.isFinite(value) || value <= 0) return '—'
  const ms = value < 1e12 ? value * 1000 : value
  try {
    return new Date(ms).toLocaleString(locale)
  } catch {
    return new Date(ms).toLocaleString()
  }
}

export interface TaskFilterOptions {
  categoryFilter?: string
  projectFilter?: string
  filter?: TaskFilterTab
}

export interface TaskFilterResult {
  filtered: Task[]
  counts: Record<TaskFilterTab, number>
  todoCount: number
  hasAnyTasks: boolean
  isFilteredEmpty: boolean
}

/** Pure task filtering and scoped facet counts used by TaskView. */
export function filterTasks(tasks: readonly Task[], options: TaskFilterOptions = {}): TaskFilterResult {
  const categoryFilter = options.categoryFilter ?? ''
  const projectFilter = options.projectFilter ?? ''
  const filter: TaskFilterTab = options.filter ?? 'all'

  const byCategory = categoryFilter === ''
    ? tasks
    : categoryFilter === UNCATEGORIZED
      ? tasks.filter((task) => task.category === undefined || task.category === '')
      : tasks.filter((task) => task.category === categoryFilter)

  const scoped = projectFilter === ''
    ? [...byCategory]
    : byCategory.filter((task) => task.project === projectFilter)

  const isAssigned = (task: Task): boolean => task.project !== undefined && task.project !== ''
  const hasQuestions = (task: Task): boolean => (task.questions ?? []).some((item) => item.answer === undefined)
  const hasNextSteps = (task: Task): boolean => (task.nextSteps ?? []).length > 0
  const isRunning = (task: Task): boolean => task.status === 'in-progress'
  const isPendingTodo = (task: Task): boolean => hasQuestions(task) || task.status === 'waiting-reply'

  const counts: Record<TaskFilterTab, number> = {
    all: scoped.length,
    assigned: scoped.filter(isAssigned).length,
    questions: scoped.filter(hasQuestions).length,
    next: scoped.filter(hasNextSteps).length,
    running: scoped.filter(isRunning).length,
  }
  const todoCount = scoped.filter(isPendingTodo).length

  const filtered = scoped.filter((task) => {
    if (filter === 'assigned') return isAssigned(task)
    if (filter === 'questions') return hasQuestions(task)
    if (filter === 'next') return hasNextSteps(task)
    if (filter === 'running') return isRunning(task)
    return true
  })

  const hasAnyTasks = tasks.length > 0
  return {
    filtered,
    counts,
    todoCount,
    hasAnyTasks,
    isFilteredEmpty: hasAnyTasks && filtered.length === 0,
  }
}

export interface NewTaskFormInput {
  content: string
  runMode: RunMode
  directory: string
  worktreeBranch: string
  worktreePath: string
}

export type NewTaskValidationErrorKey =
  | 'validationContentRequired'
  | 'validationDirectoryRequired'
  | 'validationDirectoryAbsolute'
  | 'validationBranchRequired'
  | 'validationBranchInvalid'
  | 'validationWorktreeRequired'

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

function isValidGitBranchName(value: string): boolean {
  if (value === '' || /\s/.test(value) || value.startsWith('-')) return false
  if (value.startsWith('/') || value.endsWith('/') || value.startsWith('.') || value.endsWith('.')) return false
  if (value.includes('..') || value.includes('//') || value.includes('@{') || value.endsWith('.lock')) return false
  if (/[\u0000-\u001f\u007f~^:?*[\\]/.test(value)) return false
  return true
}

/** Validate NewTaskDialog inputs before submitting to `/create`. */
export function validateNewTaskForm(input: NewTaskFormInput): NewTaskValidationErrorKey | null {
  if (input.content.trim() === '') return 'validationContentRequired'
  if (input.runMode === 'cwd') {
    const dir = input.directory.trim()
    if (dir === '') return 'validationDirectoryRequired'
    if (!isAbsolutePath(dir)) return 'validationDirectoryAbsolute'
  } else if (input.runMode === 'new-worktree') {
    const branch = input.worktreeBranch.trim()
    if (branch === '') return 'validationBranchRequired'
    if (!isValidGitBranchName(branch)) return 'validationBranchInvalid'
  } else if (input.runMode === 'existing-worktree') {
    if (input.worktreePath.trim() === '') return 'validationWorktreeRequired'
  }
  return null
}

function statusLabel(t: Translate, status: Status): string {
  const key = `status${status.split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('')}`
  return t(key)
}

function runModeLabel(t: Translate, mode: RunMode): string {
  if (mode === 'cwd') return t('runCwd')
  if (mode === 'new-worktree') return t('runNewWorktree')
  return t('runExistingWorktree')
}

/** Sidebar panel and empty-state icon (18px shell navigation glyph). */
function SidebarIcon(props: { size?: number }): ReactElement {
  const size = props.size ?? 18
  return (
    <svg
      viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    >
      <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
      <path d="M2 6.5h12M6.5 6.5v7" />
    </svg>
  )
}

function BackIcon(): ReactElement {
  return (
    <svg
      viewBox="0 0 16 16" width={16} height={16} fill="none" stroke="currentColor"
      strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    >
      <path d="M10 3 5 8l5 5" />
    </svg>
  )
}

function useDialogEscape(onClose: () => void, disabled = false): void {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    if (disabled) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [disabled])
}

/*
 * Component CSS. Colors come exclusively from the `--dsw-alias-*` semantic
 * tokens (all of which flip with the light/dark theme); this file writes no
 * theme-selector overrides. The one component-local custom property
 * (`--dsh-taskm-check-accent`) is a presentation-only derivation of theme
 * tokens for the waiting-check badge.
 */
const CSS = [
  '.dsh-taskm-main{--dsh-taskm-check-accent:color-mix(in srgb,var(--dsw-alias-brand-primary) 55%,var(--dsw-alias-state-error-primary));display:flex;min-height:100%;flex-direction:column;box-sizing:border-box;padding:20px 24px;color:var(--dsw-alias-label-primary)}',
  '.dsh-taskm-main-head{display:flex;align-items:center;gap:12px;padding-bottom:14px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}',
  '.dsh-taskm-main-create{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 14px;box-sizing:border-box;border:none;border-radius:8px;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);cursor:pointer;font:inherit;font-size:13px;font-weight:600;line-height:20px;white-space:nowrap;flex:none}',
  '.dsh-taskm-main-create:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}',
  '.dsh-taskm-main-create:active:not(:disabled){filter:brightness(.95)}',
  '.dsh-taskm-main-create:disabled{opacity:.55;cursor:not-allowed}',
  '.dsh-taskm-main-title{font-size:16px;font-weight:650;line-height:22px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}',
  '.dsh-taskm-main-body{flex:1;display:flex;flex-direction:column;gap:12px;padding-top:14px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;overflow:auto}',
  '.dsh-taskm-banner{display:flex;align-items:center;justify-content:space-between;gap:10px}',
  '.dsh-taskm-banner-text{flex:1;min-width:0;word-break:break-word}',
  '.dsh-taskm-btn-sm{height:28px;padding:0 10px;font-size:12px;flex:none}',
  '.dsh-taskm-warn{padding:10px 12px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 38%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-primary);font-size:13px}',
  '.dsh-taskm-notice{padding:10px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:13px}',
  '.dsh-taskm-merge-error{padding:10px 12px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary);font-size:12.5px;line-height:18px;word-break:break-word}',
  '.dsh-taskm-merge-error-card{margin:0 16px 10px}',
  '.dsh-taskm-card{display:flex;flex-direction:column;align-items:flex-start;gap:4px;width:100%;box-sizing:border-box;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);color:inherit;cursor:pointer;text-align:left;font:inherit;transition:border-color .16s ease}',
  '.dsh-taskm-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 38%,var(--dsw-alias-border-l1))}',
  '.dsh-taskm-card-title{font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary)}',
  '.dsh-taskm-card-sub{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-empty{display:flex;flex-direction:column;align-items:center;gap:12px;padding:72px 16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:13px}',
  '.dsh-taskm-empty-mark{display:grid;place-items:center;width:44px;height:44px;border:1px dashed var(--dsw-alias-border-l2);border-radius:14px;color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-list{display:flex;flex-direction:column;gap:10px;width:100%}',
  '.dsh-taskm-item{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);overflow:hidden;transition:border-color .16s ease}',
  '.dsh-taskm-item:hover{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 38%,var(--dsw-alias-border-l1))}',
  '.dsh-taskm-row{display:flex;flex-direction:column;gap:6px;width:100%;padding:14px 16px 12px;box-sizing:border-box;border:none;border-radius:0;background:transparent;color:inherit;cursor:pointer;text-align:left;font:inherit}',
  '.dsh-taskm-row:hover{background:transparent}',
  '.dsh-taskm-row-head{display:flex;align-items:center;gap:10px;width:100%;min-width:0}',
  '.dsh-taskm-row-title{flex:1;min-width:0;font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.dsh-taskm-row-question{font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
  '.dsh-taskm-item-foot{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 16px;padding:10px 0 12px;border-top:1px solid var(--dsw-alias-border-l1)}',
  '.dsh-taskm-chip{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,monospace;font-size:11px;letter-spacing:.02em;flex:none}',
  '.dsh-taskm-active-filter{display:inline-flex;align-items:center;gap:6px;align-self:flex-start;height:26px;padding:0 8px 0 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 42%,transparent);border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);color:var(--dsw-alias-brand-primary);font-size:12px}',
  '.dsh-taskm-active-filter-clear{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:none;border-radius:50%;background:transparent;color:inherit;cursor:pointer;font-size:14px;line-height:1}',
  '.dsh-taskm-active-filter-clear:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent)}',
  '.dsh-taskm-pill{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:999px;font-size:12px;font-weight:500;white-space:nowrap;flex:none}',
  '.dsh-taskm-pill::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}',
  '.dsh-taskm-link{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border:none;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:12px;text-decoration:none;transition:background-color .14s ease,color .14s ease}',
  '.dsh-taskm-link:hover{background:var(--dsw-alias-button-ghost-active-fill);color:var(--dsw-alias-label-primary)}',
  '.dsh-taskm-reply{display:flex;flex-direction:column;gap:10px;margin:0 16px 14px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}',
  '.dsh-taskm-assign-box{margin:0}',
  '.dsh-taskm-reply-question{display:flex;flex-direction:column;gap:4px}',
  '.dsh-taskm-question-card{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}',
  '.dsh-taskm-question-card.is-selected{border-color:var(--dsw-alias-brand-primary)}',
  '.dsh-taskm-question-select{display:flex;align-items:flex-start;gap:8px;cursor:pointer}',
  '.dsh-taskm-question-select input{margin:3px 0 0;accent-color:var(--dsw-alias-brand-primary);flex:none}',
  '.dsh-taskm-textarea-sm{min-height:76px}',
  '.dsh-taskm-managed{display:flex;flex-direction:column;gap:10px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l1)}',
  '.dsh-taskm-managed-toggle{display:flex;align-items:center;justify-content:space-between;width:100%;padding:8px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;font:inherit;font-size:13px;font-weight:600;text-align:left}',
  '.dsh-taskm-managed-toggle:hover{border-color:var(--dsw-alias-border-l2)}',
  '.dsh-taskm-badge{display:inline-flex;align-items:center;height:22px;padding:0 9px;border-radius:11px;font-size:12px;line-height:1;white-space:nowrap;flex:none}',
  '.dsh-taskm-model-list{display:flex;flex-direction:column;gap:6px;max-height:220px;overflow-y:auto;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px}',
  '.dsh-taskm-badge-muted{background:color-mix(in srgb,var(--dsw-alias-label-secondary) 16%,transparent);color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-badge-active{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 15%,transparent);color:var(--dsw-alias-brand-primary)}',
  '.dsh-taskm-badge-wait{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 16%,transparent);color:var(--dsw-alias-state-warn-primary)}',
  '.dsh-taskm-badge-danger{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 15%,transparent);color:var(--dsw-alias-state-error-primary)}',
  '.dsh-taskm-badge-check{background:color-mix(in srgb,var(--dsh-taskm-check-accent) 15%,transparent);color:var(--dsh-taskm-check-accent)}',
  '.dsh-taskm-badge-ok{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 15%,transparent);color:var(--dsw-alias-state-success-primary)}',
  '.dsh-taskm-detail{display:flex;flex-direction:column;gap:14px}',
  '.dsh-taskm-back{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font:inherit;font-size:12px}',
  '.dsh-taskm-back:hover{background:var(--dsw-alias-button-ghost-active-fill)}',
  '.dsh-taskm-detail-title{font-size:18px;font-weight:700;line-height:24px;color:var(--dsw-alias-label-primary)}',
  '.dsh-taskm-detail-meta{display:flex;flex-wrap:wrap;align-items:center;gap:10px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-detail-content{white-space:pre-wrap;word-break:break-word;padding:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;line-height:21px}',
  '.dsh-taskm-detail-section{display:flex;flex-direction:column;gap:6px}',
  '.dsh-taskm-detail-label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-status-select{height:30px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}',
  '.dsh-taskm-conversation{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-1);font-size:12px}',
  '.dsh-taskm-conv-id{padding:1px 6px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-family:ui-monospace,monospace}',
  '.dsh-taskm-conv-meta{flex:1;min-width:0;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.dsh-taskm-confirm-box{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 42%,transparent);border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsw-alias-label-primary);font-size:12.5px}',
  '.dsh-taskm-overlay{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,black 45%,transparent)}',
  '.dsh-taskm-dialog{width:min(560px,calc(100vw - 48px));max-height:calc(100vh - 64px);overflow:auto;display:flex;flex-direction:column;gap:14px;padding:18px;border-radius:12px;background:var(--dsw-alias-bg-overlay);box-shadow:0 16px 48px rgba(0,0,0,.18);color:var(--dsw-alias-label-primary)}',
  '.dsh-taskm-dialog-title{font-size:16px;font-weight:700;margin:0;color:var(--dsw-alias-label-primary)}',
  '.dsh-taskm-report-dialog{width:min(860px,calc(100vw - 64px));max-height:calc(100vh - 80px);overflow:hidden}',
  '.dsh-taskm-dialog-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
  '.dsh-taskm-dialog-head .dsh-taskm-dialog-title{flex:1 1 240px;min-width:0}',
  '.dsh-taskm-report-actions{display:flex;align-items:center;gap:10px}',
  '.dsh-taskm-report-body{overflow:auto;min-height:0;padding-right:4px;font-size:13px;line-height:1.6}',
  '.dsh-taskm-report-meta{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:0 0 14px;font-size:12px}',
  '.dsh-taskm-report-meta dt{color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-report-meta dd{margin:0;min-width:0;overflow-wrap:anywhere}',
  '.dsh-taskm-report-section{margin:16px 0 6px;font-size:13px;font-weight:700;color:var(--dsw-alias-label-primary)}',
  '.dsh-taskm-report-time{margin:0 0 6px;font-size:11px;color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-report-evidence-list{margin:8px 0 0;padding-left:18px}',
  '.dsh-taskm-report-evidence-list code{font-size:12px;overflow-wrap:anywhere}',
  '.dsh-taskm-pre{margin:0;padding:12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,monospace;font-size:12.5px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}',
  '.dsh-taskm-field{display:flex;flex-direction:column;gap:6px}',
  '.dsh-taskm-field-label{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-input{width:100%;box-sizing:border-box;height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}',
  '.dsh-taskm-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}',
  '.dsh-taskm-textarea{width:100%;box-sizing:border-box;min-height:120px;resize:vertical;padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}',
  '.dsh-taskm-textarea:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-1px}',
  '.dsh-taskm-title-row{display:flex;gap:8px;align-items:center}',
  '.dsh-taskm-title-row .dsh-taskm-input{flex:1}',
  '.dsh-taskm-ghost{display:inline-flex;align-items:center;height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 8%,transparent);color:var(--dsw-alias-brand-primary);cursor:pointer;font:inherit;font-size:12px;white-space:nowrap}',
  '.dsh-taskm-ghost:hover:not(:disabled){background:var(--dsw-alias-button-ghost-active-fill)}',
  '.dsh-taskm-ghost:disabled{opacity:.55;cursor:not-allowed}',
  '.dsh-taskm-radio{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;cursor:pointer}',
  '.dsh-taskm-radio:hover{border-color:var(--dsw-alias-brand-primary)}',
  '.dsh-taskm-radio input{margin:0;accent-color:var(--dsw-alias-brand-primary)}',
  '.dsh-taskm-radios{display:flex;flex-direction:column;gap:6px}',
  '.dsh-taskm-error{padding:10px 12px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);color:var(--dsw-alias-state-error-primary);font-size:13px}',
  '.dsh-taskm-footer{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:4px;flex-wrap:wrap}',
  '.dsh-taskm-tabs{display:flex;flex-wrap:wrap;align-items:center;gap:6px}',
  '.dsh-taskm-tab{display:inline-flex;align-items:center;height:28px;padding:0 11px;border:1px solid transparent;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:12.5px;white-space:nowrap;transition:color .14s ease,background-color .14s ease}',
  '.dsh-taskm-tab:hover{color:var(--dsw-alias-label-primary)}',
  '.dsh-taskm-tab.is-on{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 16%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 42%,transparent);color:var(--dsw-alias-brand-primary);font-weight:600}',
  '.dsh-taskm-primary{display:inline-flex;align-items:center;height:34px;padding:0 16px;border:none;border-radius:8px;background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);cursor:pointer;font:inherit;font-size:13px;font-weight:600}',
  '.dsh-taskm-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}',
  '.dsh-taskm-primary:disabled{opacity:.55;cursor:not-allowed}',
  '.dsh-taskm-danger{display:inline-flex;align-items:center;height:34px;padding:0 16px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px;background:transparent;color:var(--dsw-alias-state-error-primary);cursor:pointer;font:inherit;font-size:13px}',
  '.dsh-taskm-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}',
  '.dsh-taskm-danger:disabled{opacity:.55;cursor:not-allowed}',
  '.dsh-taskm-markdown{font-size:13px;line-height:1.7;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
  '.dsh-taskm-markdown h1,.dsh-taskm-markdown h2,.dsh-taskm-markdown h3{margin:14px 0 6px;line-height:1.4}',
  '.dsh-taskm-markdown h1{font-size:16px}.dsh-taskm-markdown h2{font-size:14.5px}.dsh-taskm-markdown h3{font-size:13.5px}',
  '.dsh-taskm-markdown p{margin:6px 0}.dsh-taskm-markdown ul,.dsh-taskm-markdown ol{margin:6px 0;padding-left:22px}',
  '.dsh-taskm-markdown code{font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px;background:var(--dsw-alias-bg-layer-2);padding:1px 4px;border-radius:4px}',
  '.dsh-taskm-markdown pre{background:var(--dsw-alias-bg-layer-2);padding:10px;border-radius:8px;overflow:auto}',
  '.dsh-taskm-markdown pre code{background:transparent;padding:0}',
  '.dsh-taskm-markdown table{border-collapse:collapse;margin:8px 0;font-size:12.5px}',
  '.dsh-taskm-markdown th,.dsh-taskm-markdown td{border:1px solid var(--dsw-alias-border-l2);padding:4px 8px}',
  '.dsh-taskm-markdown blockquote{margin:6px 0;padding-left:10px;border-left:3px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-markdown a{color:var(--dsw-alias-brand-primary)}',
  '.dsh-taskm-secondary{display:inline-flex;align-items:center;height:34px;padding:0 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font:inherit;font-size:13px}',
  '.dsh-taskm-secondary:hover:not(:disabled){background:var(--dsw-alias-button-ghost-active-fill)}',
  '.dsh-taskm-secondary:disabled{opacity:.55;cursor:not-allowed}',
  '.dsh-taskm-hint{font-size:12px;color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-filter{height:30px;padding:0 8px;box-sizing:border-box;max-width:200px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;flex:none}',
  '.dsh-taskm-kv{display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:20px}',
  '.dsh-taskm-kv-row{display:flex;gap:10px;align-items:baseline}',
  '.dsh-taskm-kv-key{flex:none;min-width:72px;color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-kv-value{color:var(--dsw-alias-label-primary);word-break:break-all}',
  '.dsh-taskm-report{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}',
  '.dsh-taskm-report-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
  '.dsh-taskm-report-text{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}',
  '.dsh-taskm-evidence{display:flex;flex-direction:column;gap:2px}',
  '.dsh-taskm-evidence-item{font-family:ui-monospace,monospace;font-size:12px;color:var(--dsw-alias-label-secondary);word-break:break-all}',
  '.dsh-taskm-checkbox{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;cursor:pointer;font-size:13px;color:var(--dsw-alias-label-primary)}',
  '.dsh-taskm-checkbox:hover{border-color:var(--dsw-alias-brand-primary)}',
  '.dsh-taskm-checkbox input{margin:0;accent-color:var(--dsw-alias-brand-primary)}',
].join('\n')

/**
 * Install plugin-owned styles and remove them when the plugin unloads.
 * @returns a disposer removing the injected stylesheet.
 */
export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const existing = document.getElementById('dsh-task-manager-styles')
  if (existing !== null) return () => undefined
  const style = document.createElement('style')
  style.id = 'dsh-task-manager-styles'
  style.textContent = CSS
  document.head.appendChild(style)
  return () => { style.remove() }
}

/** New-task dialog. Local state only; creates through the host on submit. */
function NewTaskDialog(props: {
  sessionId?: string
  context: ContextInfo
  onClose: () => void
  onCreated: (task: Task) => void
}): ReactElement {
  const [title, setTitle] = useState('')
  const [titleEdited, setTitleEdited] = useState(false)
  const [content, setContent] = useState('')
  const [runMode, setRunMode] = useState<RunMode>('cwd')
  const [branch, setBranch] = useState('')
  const [worktreePath, setWorktreePath] = useState(props.context.worktrees[0]?.path ?? '')
  const [directory, setDirectory] = useState(props.context.currentDir)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [needsFinalReview, setNeedsFinalReview] = useState(false)
  const [situation, setSituation] = useState<'' | TaskSituation>('')

  const idPrefix = useId()
  const titleHeadingId = `${idPrefix}-heading`
  const titleInputId = `${idPrefix}-title`
  const contentInputId = `${idPrefix}-content`
  const situationInputId = `${idPrefix}-situation`
  const directoryInputId = `${idPrefix}-directory`
  const branchInputId = `${idPrefix}-branch`
  const worktreeInputId = `${idPrefix}-worktree`
  const datalistId = `${idPrefix}-workspace-paths`

  useDialogEscape(props.onClose, saving)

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
    const validationKey = validateNewTaskForm({
      content,
      runMode,
      directory,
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
      const payload: Record<string, unknown> = {
        title: title.trim(),
        content,
        runMode,
        needsFinalReview,
        ...(props.sessionId !== undefined && props.sessionId !== '' ? { sessionId: props.sessionId } : {}),
        ...(situation === '' ? {} : { situation }),
      }
      if (runMode === 'cwd') {
        payload.directory = directory.trim()
      } else if (runMode === 'new-worktree') {
        payload.worktreeBranch = branch.trim()
      } else {
        payload.worktreePath = worktreePath.trim()
      }
      const created = await postJSON<Task>('/plugins/dsh-task-manager/create', payload)
      props.onCreated(created)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : translate('createError'))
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
      <div className="dsh-taskm-dialog" onClick={(event) => event.stopPropagation()}>
        <h2 id={titleHeadingId} className="dsh-taskm-dialog-title">{translate('newTask')}</h2>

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
          />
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
              {translate('runCwd')}
            </label>
            <label className="dsh-taskm-radio">
              <input
                type="radio"
                name={`${idPrefix}-runmode`}
                checked={runMode === 'new-worktree'}
                disabled={saving || props.context.repoRoot === null}
                onChange={() => setRunMode('new-worktree')}
              />
              {translate('runNewWorktree')}
            </label>
            <label className="dsh-taskm-radio">
              <input
                type="radio"
                name={`${idPrefix}-runmode`}
                checked={runMode === 'existing-worktree'}
                disabled={saving || props.context.worktrees.length === 0}
                onChange={() => setRunMode('existing-worktree')}
              />
              {translate('runExistingWorktree')}
            </label>
          </div>
          {props.context.repoRoot === null ? (
            <span className="dsh-taskm-hint">{translate('noRepo')}</span>
          ) : null}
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

        {runMode === 'cwd' ? (
          <div className="dsh-taskm-field">
            <label className="dsh-taskm-field-label" htmlFor={directoryInputId}>{translate('directory')}</label>
            <input
              id={directoryInputId}
              className="dsh-taskm-input"
              value={directory}
              disabled={saving}
              list={datalistId}
              onChange={(event) => setDirectory(event.target.value)}
            />
            <datalist id={datalistId}>
              {props.context.workspaces.map((workspace) => (
                <option key={workspace.path} value={workspace.path}>{workspace.title}</option>
              ))}
            </datalist>
            <span className="dsh-taskm-hint">{translate('directoryHint')}</span>
          </div>
        ) : null}

        {runMode === 'new-worktree' ? (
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
              {props.context.worktrees.map((row) => (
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

        {error !== null ? <div className="dsh-taskm-error" role="alert">{error}</div> : null}

        <div className="dsh-taskm-footer">
          <button type="button" className="dsh-taskm-secondary" disabled={saving} onClick={props.onClose}>
            {translate('close')}
          </button>
          <button type="button" className="dsh-taskm-primary" disabled={saving} onClick={() => { void submit() }}>
            {translate('create')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Settings dialog: allowed models + per-situation model mapping. */
function SettingsDialog(props: { onClose: () => void }): ReactElement {
  const [models, setModels] = useState<Array<{ route: string; name: string }>>([])
  const [allowed, setAllowed] = useState<string[]>([])
  const [situationModels, setSituationModels] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const idPrefix = useId()
  const titleHeadingId = `${idPrefix}-heading`

  useDialogEscape(props.onClose, saving)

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
      <div className="dsh-taskm-dialog" onClick={(event) => event.stopPropagation()}>
        <h2 id={titleHeadingId} className="dsh-taskm-dialog-title">{translate('settingsTitle')}</h2>
        {!loaded && error === null ? (
          <div className="dsh-taskm-hint">{translate('loading')}</div>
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
                    {model.name} <span className="dsh-taskm-hint">{model.route}</span>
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
        {error !== null ? <div className="dsh-taskm-error" role="alert">{error}</div> : null}
        <div className="dsh-taskm-footer">
          <button type="button" className="dsh-taskm-secondary" disabled={saving} onClick={props.onClose}>
            {translate('close')}
          </button>
          <button type="button" className="dsh-taskm-primary" disabled={saving || !loaded} onClick={() => { void save() }}>
            {translate('save')}
          </button>
        </div>
      </div>
    </div>
  )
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

/**
 * Inline reply box under a waiting task card. The answer is delivered by the
 * host to the conversation that asked; it is not a chat message here.
 */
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
    <div className="dsh-taskm-reply">
      {props.task.report !== undefined ? (
        <div className="dsh-taskm-reply-question">
          <span className="dsh-taskm-detail-label">{translate('pendingQuestion')}</span>
          <div className="dsh-taskm-report-text">{props.task.report.text}</div>
        </div>
      ) : null}
      {props.task.lastReply !== undefined ? (
        <div className="dsh-taskm-hint">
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
      />
      {error !== null ? <div className="dsh-taskm-error" role="alert">{error}</div> : null}
      <div className="dsh-taskm-footer">
        <button
          type="button"
          className="dsh-taskm-primary"
          disabled={sending || text.trim() === ''}
          onClick={() => { void send() }}
        >
          {translate('sendReply')}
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
    <div className="dsh-taskm-reply">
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
                  {translate('adoptRecommendation')}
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
      />
      <div className="dsh-taskm-footer">
        <button
          type="button"
          className="dsh-taskm-primary"
          disabled={sending || text.trim() === ''}
          onClick={() => { void answer(activeQuestion, text) }}
        >
          {translate('answerButton')}
        </button>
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
      <span className={`dsh-taskm-pill ${STATUS_CLASS[props.task.status]}`}>
        {statusLabel(translate, props.task.status)}
      </span>
      {conversationId !== undefined && conversationId !== '' ? (
        <button type="button" className="dsh-taskm-link" onClick={() => openConversation(conversationId)}>
          {translate('openConversation')} · {shortSessionId(conversationId)}
        </button>
      ) : null}
      <button type="button" className="dsh-taskm-link" onClick={() => setReportOpen(true)}>
        {translate('executionReport')}
      </button>
      <button type="button" className="dsh-taskm-link" onClick={() => setTestDocOpen(true)}>
        {translate('testDoc')}
      </button>
      {reportOpen ? <ReportDialog task={props.task} localeId={props.localeId} onClose={() => setReportOpen(false)} /> : null}
      {testDocOpen ? <TestDocDialog task={props.task} localeId={props.localeId} onClose={() => setTestDocOpen(false)} /> : null}
    </div>
  )
}

/** Structured execution report dialog. */
function ReportDialog(props: { task: Task; localeId: string; onClose: () => void }): ReactElement {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const titleHeadingId = useId()
  const rawUrl = `/plugins/dsh-task-manager/report?taskId=${encodeURIComponent(props.task.id)}`

  useDialogEscape(props.onClose)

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
      <div className="dsh-taskm-dialog dsh-taskm-report-dialog" onClick={(event) => event.stopPropagation()}>
        <div className="dsh-taskm-dialog-head">
          <h2 id={titleHeadingId} className="dsh-taskm-dialog-title">{props.task.title}</h2>
          <div className="dsh-taskm-report-actions">
            <button type="button" className="dsh-taskm-link" onClick={copy}>
              {translate(copied ? 'reportCopied' : 'reportCopy')}
            </button>
            <a className="dsh-taskm-link" href={rawUrl} target="_blank" rel="noreferrer">
              {translate('reportOpenTab')}
            </a>
            <button type="button" className="dsh-taskm-link" onClick={props.onClose}>
              {translate('close')}
            </button>
          </div>
        </div>
        <div className="dsh-taskm-report-body">
          {copyError !== null ? <p className="dsh-taskm-error" role="alert">{copyError}</p> : null}
          <dl className="dsh-taskm-report-meta">
            <dt>{translate('taskId')}</dt><dd><code>{props.task.id}</code></dd>
            <dt>{translate('status')}</dt><dd>{statusLabel(translate, props.task.status)}</dd>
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
      </div>
    </div>
  )
}

/** Test document dialog: consumes backend-sanitized HTML when present, else plain text. */
function TestDocDialog(props: { task: Task; localeId: string; onClose: () => void }): ReactElement {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const titleHeadingId = useId()
  const doc = props.task.testDoc

  useDialogEscape(props.onClose)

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
      <div className="dsh-taskm-dialog dsh-taskm-report-dialog" onClick={(event) => event.stopPropagation()}>
        <div className="dsh-taskm-dialog-head">
          <h2 id={titleHeadingId} className="dsh-taskm-dialog-title">{props.task.title} · {translate('testDoc')}</h2>
          <div className="dsh-taskm-report-actions">
            {doc === undefined ? null : (
              <button type="button" className="dsh-taskm-link" onClick={copy}>
                {translate(copied ? 'testDocCopied' : 'testDocCopy')}
              </button>
            )}
            <button type="button" className="dsh-taskm-link" onClick={props.onClose}>
              {translate('close')}
            </button>
          </div>
        </div>
        <div className="dsh-taskm-report-body">
          {copyError !== null ? <p className="dsh-taskm-error" role="alert">{copyError}</p> : null}
          {doc === undefined ? (
            <p className="dsh-taskm-hint">{translate('testDocEmpty')}</p>
          ) : (
            <>
              <p className="dsh-taskm-report-time">{formatTimestamp(doc.at, props.localeId)}</p>
              {typeof doc.html === 'string' && doc.html !== '' ? (
                <div className="dsh-taskm-markdown" dangerouslySetInnerHTML={{ __html: doc.html }} />
              ) : (
                <pre className="dsh-taskm-pre">{doc.text}</pre>
              )}
              <p className="dsh-taskm-hint">
                {translate(doc.origin === 'session' ? 'testDocFormalHint' : 'testDocHint')}
              </p>
            </>
          )}
        </div>
      </div>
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
          {translate('sendReply')}
        </button>
      </div>
    </div>
  )
}

/** Managed conversations list rendered in its own collapsible section (never hides TaskList). */
function ManagedList(props: { cards: ManagedCard[]; onReplied: () => void }): ReactElement {
  const statusLabelOf = (status: ManagedStatus): string => {
    if (status === 'paused') return translate('statusPaused')
    if (status === 'done') return translate('statusDone')
    if (status === 'problem') return translate('statusProblem')
    return translate('statusInProgress')
  }
  const statusClassOf = (status: ManagedStatus): string => {
    if (status === 'paused') return 'dsh-taskm-badge-muted'
    if (status === 'done') return 'dsh-taskm-badge-ok'
    if (status === 'problem') return 'dsh-taskm-badge-danger'
    return 'dsh-taskm-badge-active'
  }
  return (
    <div className="dsh-taskm-list">
      {props.cards.map((card) => (
        <article key={card.workerId} className="dsh-taskm-item">
          <div className="dsh-taskm-row">
            <div className="dsh-taskm-row-head">
              <span className="dsh-taskm-row-title" title={card.title}>{card.title}</span>
              {card.pendingQuestions !== undefined && card.pendingQuestions > 0 ? (
                <span className="dsh-taskm-pill dsh-taskm-badge-wait">
                  {translate('managedQuestion')} · {card.pendingQuestions}
                </span>
              ) : null}
              <span className={`dsh-taskm-pill ${statusClassOf(card.status)}`}>{statusLabelOf(card.status)}</span>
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
              {translate('openConversation')} · {shortSessionId(card.workerId)}
            </button>
            <a
              className="dsh-taskm-link"
              href={`/plugins/dsh-task-manager/managed-report?workerSessionId=${encodeURIComponent(card.workerId)}&managerSessionId=${encodeURIComponent(card.managerId)}`}
              target="_blank"
              rel="noreferrer"
            >
              {translate('executionReport')}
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

/** Task detail: title, content, status, orchestration, merge errors, conversations, worktree. */
function TaskDetail(props: {
  task: Task
  localeId: string
  onBack: () => void
  onStatusChange: (next: Task) => void
  onReplied: () => void
  onAnswered: (delivered: 'live' | 'resumed' | 'none') => void
  onDeleted: () => void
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

  return (
    <div className="dsh-taskm-detail">
      <div>
        <button type="button" className="dsh-taskm-back" onClick={props.onBack}>
          <BackIcon />
          {translate('back')}
        </button>
      </div>
      <div className="dsh-taskm-detail-title">{task.title}</div>
      <div className="dsh-taskm-detail-meta">
        {task.situation !== undefined ? <span className="dsh-taskm-badge">{translate(`situation_${task.situation}`)}</span> : null}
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
        {task.category !== undefined && task.category !== '' ? (
          <span className="dsh-taskm-badge dsh-taskm-badge-muted">{task.category}</span>
        ) : null}
        {task.needsFinalReview === true ? (
          <span className="dsh-taskm-badge dsh-taskm-badge-check">{translate('needsFinalReview')}</span>
        ) : null}
        <span>{translate('createdAt')}: {formatTimestamp(task.createdAt, props.localeId)}</span>
        <span>{translate('updatedAt')}: {formatTimestamp(task.updatedAt, props.localeId)}</span>
        {task.testStartedAt !== undefined && task.testStartedAt > 0 ? (
          <span>{translate('testStartedAt')}: {formatTimestamp(task.testStartedAt, props.localeId)}</span>
        ) : null}
      </div>

      {task.mergeError !== undefined && task.mergeError.trim() !== '' ? (
        <div className="dsh-taskm-merge-error" role="alert">
          <strong>{translate('mergeErrorBanner')}</strong>: {task.mergeError}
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
              <span className="dsh-taskm-kv-value">{task.mergeCommit}</span>
            </div>
          )}
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('managerSession')}</span>
            <span className="dsh-taskm-kv-value">
              {task.consoleSessionId !== undefined && task.consoleSessionId !== ''
                ? <span className="dsh-taskm-conv-id">{shortSessionId(task.consoleSessionId)}</span>
                : translate('notDispatched')}
            </span>
          </div>
        </div>
        <div className="dsh-taskm-footer">
          <button type="button" className="dsh-taskm-primary" disabled={saving} onClick={() => { void startExecution() }}>
            {task.captainSessionId !== undefined && task.captainSessionId !== ''
              ? translate('resumeExecution')
              : translate('startExecution')}
          </button>
          <button
            type="button"
            className="dsh-taskm-danger"
            disabled={saving || deleteBlocked}
            title={deleteBlocked ? translate('deleteDisabledInProgress') : undefined}
            onClick={() => setConfirmingDelete(true)}
          >
            {translate('delete')}
          </button>
          {notice !== null ? <span className="dsh-taskm-hint">{notice}</span> : null}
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
                {translate('deleteConfirmButton')}
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {questions.length > 0 ? (
        <div className="dsh-taskm-detail-section">
          <span className="dsh-taskm-detail-label">{translate('questionsSection')}</span>
          {questions.map((question) => (
            <div key={question.id} className="dsh-taskm-kv-row">
              <span className="dsh-taskm-kv-key">{question.answer === undefined ? '·' : '✓'}</span>
              <span className="dsh-taskm-kv-value">
                {question.text}
                {question.answer === undefined
                  ? (question.recommendation === undefined ? '' : ` · ${translate('recommendation')}: ${question.recommendation}`)
                  : ` → ${question.answer.text}`}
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
                <span className="dsh-taskm-conv-id">{shortSessionId(task.captainSessionId)}</span>
              ) : (
                translate('notDispatched')
              )}
            </span>
          </div>
          <div className="dsh-taskm-kv-row">
            <span className="dsh-taskm-kv-key">{translate('dispatchRound')}</span>
            <span className="dsh-taskm-kv-value">{(task.dispatchRound ?? 0) > 0 ? task.dispatchRound : translate('notDispatched')}</span>
          </div>
          {task.autoRetries !== undefined && task.autoRetries > 0 ? (
            <div className="dsh-taskm-kv-row">
              <span className="dsh-taskm-kv-key">{translate('autoRetries')}</span>
              <span className="dsh-taskm-kv-value">{task.autoRetries}</span>
            </div>
          ) : null}
        </div>
      </div>

      <div className="dsh-taskm-detail-section">
        <span className="dsh-taskm-detail-label">{translate('runLocation')}</span>
        <span>{runModeLabel(translate, task.runMode)}</span>
        <span>{shortPath(task.directory)}</span>
        {task.worktreeBranch !== undefined && task.worktreeBranch !== '' ? (
          <span>{translate('branch')}: {task.worktreeBranch}</span>
        ) : null}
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
            <div key={conversation.id} className="dsh-taskm-conversation">
              <span className="dsh-taskm-conv-id">{conversation.shortId}</span>
              <span className="dsh-taskm-conv-meta">
                {formatRelativeTime(conversation.createdAt ?? 0, props.localeId)}
                {conversation.origin === 'subagent' ? ` · ${translate('originSubagent')}` : ''}
                {conversation.cwd !== undefined ? ` · ${shortPath(conversation.cwd)}` : ''}
              </span>
            </div>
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
              <span className={`dsh-taskm-badge ${STATUS_CLASS[task.status]}`}>
                {statusLabel(translate, task.status)}
              </span>
              <span>{formatTimestamp(task.report.at, props.localeId)}</span>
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
            <div key={step.id} className="dsh-taskm-conversation">
              <span className="dsh-taskm-report-text">{step.text}</span>
              <span className="dsh-taskm-conv-meta">
                {translate(step.decidedBy === 'human' ? 'decidedByHuman' : 'decidedByProjectManager')} · {formatRelativeTime(step.at, props.localeId)}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      <TaskLinks task={task} localeId={props.localeId} />
      {task.status === 'waiting-reply'
        ? <ReplyBox task={task} localeId={props.localeId} managerSessionId={props.sessionId} onSent={props.onReplied} />
        : null}

      {error !== null ? <div className="dsh-taskm-error" role="alert">{error}</div> : null}
    </div>
  )
}

/** Task list: one card per task with title, merge alert, links, questions, and reply box. */
function TaskList(props: {
  tasks: Task[]
  localeId: string
  emptyKey?: string
  onOpen: (id: string) => void
  onReplied: () => void
  onAnswered: (delivered: 'live' | 'resumed' | 'none') => void
  sessionId?: string
}): ReactElement {
  if (props.tasks.length === 0) {
    return (
      <div className="dsh-taskm-empty">
        <span className="dsh-taskm-empty-mark"><SidebarIcon size={18} /></span>
        {translate(props.emptyKey ?? 'empty')}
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
            </div>
            <span className="dsh-taskm-row-question">
              {shortPath(task.project ?? task.directory)} · {formatRelativeTime(task.updatedAt, props.localeId)}
            </span>
          </button>
          {task.mergeError !== undefined && task.mergeError.trim() !== '' ? (
            <div className="dsh-taskm-merge-error dsh-taskm-merge-error-card" role="alert">
              <strong>{translate('mergeErrorBanner')}</strong>: {task.mergeError}
            </div>
          ) : null}
          <TaskLinks task={task} localeId={props.localeId} />
          <AnswerBox task={task} onAnswered={props.onAnswered} />
          {task.status === 'waiting-reply'
            ? <ReplyBox task={task} localeId={props.localeId} managerSessionId={props.sessionId} onSent={props.onReplied} />
            : null}
        </article>
      ))}
    </div>
  )
}

/** By-project overview: one card per project, click to drill into that project. */
function ProjectList(props: { tasks: Task[]; localeId: string; onPick: (project: string) => void }): ReactElement {
  const groups = new Map<string, Task[]>()
  for (const task of props.tasks) {
    const key = task.project ?? ''
    if (key === '') continue
    groups.set(key, [...(groups.get(key) ?? []), task])
  }
  if (groups.size === 0) {
    return <div className="dsh-taskm-empty">{translate('noProjects')}</div>
  }
  const rows = [...groups.entries()].sort((a, b) => {
    const latest = (list: Task[]): number => Math.max(...list.map((task) => task.updatedAt))
    return latest(b[1]) - latest(a[1])
  })
  return (
    <div className="dsh-taskm-list">
      {rows.map(([project, list]) => {
        const count = (status: Status): number => list.filter((task) => task.status === status).length
        const newest = [...list].sort((a, b) => b.updatedAt - a.updatedAt)[0]
        const name = project.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? project
        return (
          <button key={project} type="button" className="dsh-taskm-card" onClick={() => props.onPick(project)}>
            <div className="dsh-taskm-card-title">{name}</div>
            <div className="dsh-taskm-card-sub">{shortPath(project)}</div>
            <div className="dsh-taskm-card-sub">
              {translate('projectTasks')} {list.length}
              {count('waiting-check') > 0 ? ` · ${translate('statusWaitingCheck')} ${count('waiting-check')}` : ''}
              {count('in-progress') > 0 ? ` · ${translate('statusInProgress')} ${count('in-progress')}` : ''}
              {count('problem') > 0 ? ` · ${translate('statusProblem')} ${count('problem')}` : ''}
              {count('done') > 0 ? ` · ${translate('statusDone')} ${count('done')}` : ''}
            </div>
            {newest === undefined ? null : (
              <div className="dsh-taskm-card-sub">
                {newest.title.slice(0, 40)} · {formatRelativeTime(newest.updatedAt, props.localeId)}
              </div>
            )}
          </button>
        )
      })}
    </div>
  )
}

/** Task panel view: the center area when the task-manager panel is active. */
function TaskView(props: { sessionId?: string }): ReactElement {
  const localeId = useLocaleId()
  const subscribedSessionId = useActiveSessionId()
  const activeSessionId = props.sessionId !== undefined && props.sessionId !== '' ? props.sessionId : subscribedSessionId

  const [view, setView] = useState<'list' | 'detail'>('list')
  const [tasks, setTasks] = useState<Task[]>([])
  const [managed, setManaged] = useState<ManagedCard[]>([])
  const [managedUnavailable, setManagedUnavailable] = useState(false)
  const [managedOpen, setManagedOpen] = useState(false)
  const [selectedTask, setSelectedTask] = useState<Task | null>(null)
  const [context, setContext] = useState<ContextInfo | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [categoryFilter, setCategoryFilter] = useState('')
  const [filter, setFilter] = useState<TaskFilterTab>('all')
  const [byProject, setByProject] = useState(false)
  const [projectFilter, setProjectFilter] = useState('')
  const [assignText, setAssignText] = useState('')
  const [projectPath, setProjectPath] = useState('')
  const [assignNotice, setAssignNotice] = useState<string | null>(null)
  const [assignError, setAssignError] = useState<string | null>(null)
  const [assigning, setAssigning] = useState(false)
  const [deliveryWarning, setDeliveryWarning] = useState<string | null>(null)
  const [listNotice, setListNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const sessionIdRef = useRef(activeSessionId)
  sessionIdRef.current = activeSessionId
  const viewRef = useRef(view)
  viewRef.current = view
  const selectedTaskIdRef = useRef<string | null>(selectedTask?.id ?? null)
  selectedTaskIdRef.current = selectedTask?.id ?? null
  const reqSeqRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const authPausedRef = useRef(false)

  const refresh = useCallback(async (): Promise<void> => {
    const seq = ++reqSeqRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const [stateRes, ctxRes, managedRes] = await Promise.allSettled([
        getJSON<{ tasks: Task[] }>('/plugins/dsh-task-manager/state', controller.signal),
        getJSON<ContextInfo>(buildContextUrl(sessionIdRef.current), controller.signal),
        getJSON<ManagedView>('/plugins/dsh-task-manager/managed', controller.signal),
      ])
      if (seq !== reqSeqRef.current || controller.signal.aborted) return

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
      if (ctxRes.status === 'fulfilled') {
        setContext(ctxRes.value)
      }
      if (managedRes.status === 'fulfilled') {
        setManaged(managedRes.value.cards)
        setManagedUnavailable(managedRes.value.unavailable === true)
      }

      if (rejections.length > 0) {
        const first = rejections[0]
        setError(first instanceof Error && first.message !== '' ? first.message : translate('loadError'))
      } else {
        setError(null)
      }
    } finally {
      if (seq === reqSeqRef.current && !controller.signal.aborted) setLoading(false)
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
      abortRef.current?.abort()
    }
  }, [refresh])

  const prevSessionIdRef = useRef<string | undefined>(activeSessionId)
  useEffect(() => {
    if (prevSessionIdRef.current === activeSessionId) return
    prevSessionIdRef.current = activeSessionId
    if (!authPausedRef.current) void refresh()
  }, [activeSessionId, refresh])

  const retry = (): void => {
    authPausedRef.current = false
    void refresh()
  }

  const handleAnswered = (delivered: 'live' | 'resumed' | 'none'): void => {
    if (delivered === 'none') {
      setDeliveryWarning(translate('answerNotDelivered'))
    } else {
      setDeliveryWarning(null)
    }
    void refresh()
  }

  const onCreated = (): void => {
    setDialogOpen(false)
    setView('list')
    void refresh()
  }

  const onStatusChange = (next: Task): void => {
    setSelectedTask(next)
    setTasks((previous) => previous.map((task) => (task.id === next.id ? next : task)))
  }

  const categories = Array.from(
    new Set(
      tasks
        .map((task) => task.category)
        .filter((value): value is string => typeof value === 'string' && value !== ''),
    ),
  ).sort((a, b) => a.localeCompare(b))

  const { filtered: filteredTasks, counts, todoCount, isFilteredEmpty } = filterTasks(tasks, {
    categoryFilter,
    projectFilter,
    filter,
  })

  const assign = async (): Promise<void> => {
    if (assignText.trim() === '') return
    setAssigning(true)
    setAssignNotice(null)
    setAssignError(null)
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

  if (loading) {
    return <div className="dsh-taskm-main"><div className="dsh-taskm-main-body">{translate('loading')}</div></div>
  }

  const effectiveView = view === 'detail' && selectedTask !== null ? 'detail' : 'list'

  return (
    <div className="dsh-taskm-main" data-dsh-taskm-main="true">
      <div className="dsh-taskm-main-head">
        {effectiveView === 'detail' ? (
          <span className="dsh-taskm-main-title">{selectedTask?.title ?? ''}</span>
        ) : (
          <span className="dsh-taskm-main-title">{translate('panelTitle')}</span>
        )}
        {effectiveView === 'list' ? (
          <select
            className="dsh-taskm-filter"
            value={categoryFilter}
            aria-label={translate('category')}
            onChange={(event) => setCategoryFilter(event.target.value)}
          >
            <option value="">{translate('allCategories')}</option>
            <option value={UNCATEGORIZED}>{translate('uncategorized')}</option>
            {categories.map((category) => (
              <option key={category} value={category}>{category}</option>
            ))}
          </select>
        ) : null}
        <button type="button" className="dsh-taskm-secondary" onClick={() => setSettingsOpen(true)}>
          {translate('settings')}
        </button>
        <button
          type="button"
          className="dsh-taskm-main-create"
          disabled={context === null}
          onClick={() => { if (context !== null) setDialogOpen(true) }}
        >
          {translate('newTask')}
        </button>
      </div>

      <div className="dsh-taskm-main-body">
        {error !== null ? (
          <div className="dsh-taskm-error dsh-taskm-banner" role="alert">
            <span className="dsh-taskm-banner-text">{error}</span>
            <button type="button" className="dsh-taskm-secondary dsh-taskm-btn-sm" onClick={retry}>
              {translate('retry')}
            </button>
          </div>
        ) : null}

        {deliveryWarning !== null ? (
          <div className="dsh-taskm-warn dsh-taskm-banner" role="alert">
            <span className="dsh-taskm-banner-text">{deliveryWarning}</span>
            <button type="button" className="dsh-taskm-link" onClick={() => setDeliveryWarning(null)}>
              {translate('dismiss')}
            </button>
          </div>
        ) : null}

        {listNotice !== null && effectiveView === 'list' ? (
          <div className="dsh-taskm-notice dsh-taskm-banner" role="status">
            <span className="dsh-taskm-banner-text">{listNotice}</span>
            <button type="button" className="dsh-taskm-link" onClick={() => setListNotice(null)}>
              {translate('dismiss')}
            </button>
          </div>
        ) : null}

        {effectiveView === 'list' ? (
          <div className="dsh-taskm-reply dsh-taskm-assign-box">
            <span className="dsh-taskm-detail-label">{translate('assignTitle')}</span>
            <input
              className="dsh-taskm-input"
              value={projectPath}
              disabled={assigning}
              aria-label={translate('projectPath')}
              placeholder={translate('projectPathPlaceholder')}
              onChange={(event) => setProjectPath(event.target.value)}
            />
            <textarea
              className="dsh-taskm-textarea dsh-taskm-textarea-sm"
              value={assignText}
              disabled={assigning}
              aria-label={translate('assignTitle')}
              placeholder={translate('assignPlaceholder')}
              onChange={(event) => setAssignText(event.target.value)}
            />
            {assignError !== null ? <div className="dsh-taskm-error" role="alert">{assignError}</div> : null}
            <div className="dsh-taskm-footer">
              <button
                type="button"
                className="dsh-taskm-primary"
                disabled={assigning || assignText.trim() === ''}
                onClick={() => { void assign() }}
              >
                {translate('assignButton')}
              </button>
              {assignNotice !== null ? <span className="dsh-taskm-hint">{assignNotice}</span> : null}
            </div>
          </div>
        ) : null}

        {effectiveView === 'list' ? (
          <div className="dsh-taskm-tabs">
            {([['all', 'filterAll'], ['assigned', 'filterAssigned'], ['questions', 'filterQuestions'], ['next', 'filterNext'], ['running', 'filterRunning']] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={!byProject && filter === key ? 'dsh-taskm-tab is-on' : 'dsh-taskm-tab'}
                onClick={() => {
                  setFilter(key)
                  setByProject(false)
                }}
              >
                {translate(label)}{counts[key] > 0 ? ` · ${counts[key]}` : ''}
              </button>
            ))}
            <button
              type="button"
              className={byProject ? 'dsh-taskm-tab is-on' : 'dsh-taskm-tab'}
              onClick={() => setByProject((current) => !current)}
            >
              {translate('byProject')}
            </button>
            {todoCount > 0 ? <span className="dsh-taskm-hint">{translate('todoOnly')} · {todoCount}</span> : null}
          </div>
        ) : null}

        {effectiveView === 'list' && projectFilter !== '' ? (
          <div className="dsh-taskm-active-filter">
            <span>{translate('projectLabel')}: {shortPath(projectFilter)}</span>
            <button
              type="button"
              className="dsh-taskm-active-filter-clear"
              aria-label={translate('clearProjectFilter')}
              onClick={() => setProjectFilter('')}
            >
              ×
            </button>
          </div>
        ) : null}

        {effectiveView === 'list' ? (
          <>
            {byProject ? (
              <ProjectList
                tasks={tasks}
                localeId={localeId}
                onPick={(project) => {
                  setProjectFilter(project)
                  setByProject(false)
                }}
              />
            ) : (
              <TaskList
                tasks={filteredTasks}
                localeId={localeId}
                emptyKey={isFilteredEmpty ? 'emptyFiltered' : 'empty'}
                onReplied={() => { void refresh() }}
                onAnswered={handleAnswered}
                sessionId={activeSessionId}
                onOpen={(id) => {
                  const task = tasks.find((item) => item.id === id) ?? null
                  if (task === null) return
                  setListNotice(null)
                  setSelectedTask(task)
                  setView('detail')
                }}
              />
            )}
            {managedUnavailable ? (
              <div className="dsh-taskm-hint">{translate('managedUnavailable')}</div>
            ) : null}
            {managed.length > 0 ? (
              <section className="dsh-taskm-managed">
                <button
                  type="button"
                  className="dsh-taskm-managed-toggle"
                  aria-expanded={managedOpen}
                  onClick={() => setManagedOpen((open) => !open)}
                >
                  <span>{translate('managedSection')} · {managed.length}</span>
                  <span className="dsh-taskm-hint">
                    {translate(managedOpen ? 'managedToggleHide' : 'managedToggleShow')}
                  </span>
                </button>
                {managedOpen ? <ManagedList cards={managed} onReplied={() => { void refresh() }} /> : null}
              </section>
            ) : null}
          </>
        ) : (
          selectedTask !== null ? (
            <TaskDetail
              task={selectedTask}
              localeId={localeId}
              onBack={() => setView('list')}
              onStatusChange={onStatusChange}
              onReplied={() => { void refresh() }}
              onAnswered={handleAnswered}
              sessionId={activeSessionId}
              onDeleted={() => {
                setTasks((previous) => previous.filter((item) => item.id !== selectedTask.id))
                setSelectedTask(null)
                setView('list')
              }}
            />
          ) : null
        )}
      </div>

      {dialogOpen && context !== null ? (
        <NewTaskDialog
          sessionId={activeSessionId}
          context={context}
          onClose={() => setDialogOpen(false)}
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
 * @param ctx - client root context.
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

  /** Fail-open seat probe: an absent ledger reads as "not seated" and mounts. */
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
