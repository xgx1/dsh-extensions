/**
 * Pure client domain types, localization dictionaries, filtering, validation,
 * project grouping, markdown table wrapping, and polling race guards.
 */
import type { ComponentType } from 'react'

export interface LocaleSnapshot {
  readonly active?: string
  readonly id?: string
  readonly revision?: number
}
export interface Translate {
  (key: string): string
}
export interface Slots {
  inject(name: string, register: () => void | (() => void)): void
  register(
    options: {
      readonly name: string
      readonly id?: string
      readonly key?: string
      readonly order?: number
      readonly label?: string | (() => string)
      readonly locale?: string
    },
    component: ComponentType<any>,
  ): () => void
}
export interface Locale {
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
export type ViewMode = 'list' | 'board' | 'projects'

export interface ConversationSummary {
  id: string
  shortId: string
  cwd?: string
  createdAt?: number
  origin?: string
}
export interface TaskReport {
  text: string
  at: number
  evidence?: string[]
}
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

export interface ProjectSummary {
  project: string
  total: number
  active: number
  openQuestions: number
  waitingCheck: number
  problem: number
  done: number
  latestUpdatedAt: number
}

export type ManagedStatus = 'in-progress' | 'done' | 'problem' | 'paused'
export interface ManagedQuestionItem {
  id: string
  question: string
  header?: string
  options?: string[]
}
export interface ManagedCard {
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
export interface ManagedView {
  cards: ManagedCard[]
  unavailable?: true
}

export interface WorktreeRow {
  path: string
  branch?: string
  head?: string
  isCurrent: boolean
}
export interface ContextInfo {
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
    refresh: 'Refresh',
    dismiss: 'Dismiss',
    delete: 'Delete',
    deleteConfirm: 'Delete this task? Only the task record is removed; linked sessions and worktrees are kept.',
    deleteConfirmButton: 'Confirm delete',
    deleteDisabledInProgress: 'Cannot delete a task while it is in progress.',
    deleteError: 'Failed to delete task.',
    answerNotDelivered: 'Answer recorded, but delivery to the execution session failed; use the reply box to reach it directly.',
    directoryHint: 'Type an absolute path, or pick one of the existing workspaces.',
    repoDirectory: 'Repository directory',
    repoDirectoryHint: 'Absolute path to the git repository where the new worktree will be created.',
    contextLoadError: 'Failed to load workspace context.',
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
    clearFilters: 'Reset filters',
    loading: 'Loading…',
    loadingTasks: 'Loading tasks…',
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
    noRepo: 'Current directory is not a git repository; enter a git repository path below.',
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
    needsFinalReviewHint: 'When enabled, a captain’s done report stops at “Waiting for check” for your review (closing the task automatically merges the task branch back into the project).',
    openConversation: 'Open conversation',
    openSession: 'Open session',
    statusPaused: 'Paused',
    managedTurnEnded: 'Turn ended',
    managedSection: 'Managed conversations',
    managedToggleShow: 'Show',
    managedToggleHide: 'Hide',
    managedEmpty: 'No active managed conversations.',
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
    quickDispatchPlaceholder: 'Quick-dispatch a task to managers…',
    quickDispatchExpand: 'Expand quick dispatch',
    quickDispatchCollapse: 'Collapse',
    submitShortcutHint: 'Ctrl/Cmd + Enter to submit',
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
    filterTabsLabel: 'Task filters',
    viewModeLabel: 'View mode',
    viewList: 'List',
    viewBoard: 'Board',
    viewProjects: 'By project',
    boardEmptyColumn: 'No tasks',
    mergedCommit: 'Merged as',
    byProject: 'By project',
    unassignedProject: 'Unassigned',
    unassignedProjectHint: 'Tasks created directly without an assigned project',
    clearProjectFilter: 'Clear project filter',
    projectTasks: 'tasks',
    openQuestionsCount: 'open questions',
    activeTasksCount: 'active',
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
    refresh: '刷新',
    dismiss: '关闭提示',
    delete: '删除',
    deleteConfirm: '确定删除这个任务？只删任务记录，关联会话与 worktree 不受影响。',
    deleteConfirmButton: '确认删除',
    deleteDisabledInProgress: '进行中的任务不可删除。',
    deleteError: '删除任务失败。',
    answerNotDelivered: '答复已记录，但未能送达执行会话；可用回复框直接回复。',
    directoryHint: '可直接输入绝对路径，或从已有工作区中选择。',
    repoDirectory: '目标仓库目录',
    repoDirectoryHint: '将在此 git 仓库下创建新的 worktree（须为绝对路径）。',
    contextLoadError: '加载工作区上下文失败。',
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
    clearFilters: '重置筛选',
    loading: '加载中…',
    loadingTasks: '正在加载任务…',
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
    noRepo: '当前目录不在 git 仓库里，请在下方填写或选择目标 git 仓库路径。',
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
    openSession: '打开会话',
    statusPaused: '已暂停',
    managedTurnEnded: '本轮已结束',
    managedSection: '纳管对话',
    managedToggleShow: '展开',
    managedToggleHide: '收起',
    managedEmpty: '当前没有纳管对话。',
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
    quickDispatchPlaceholder: '快速派发任务给管理员…',
    quickDispatchExpand: '展开快速派发',
    quickDispatchCollapse: '收起',
    submitShortcutHint: 'Ctrl/Cmd + Enter 提交',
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
    filterTabsLabel: '任务筛选',
    viewModeLabel: '视图切换',
    viewList: '列表',
    viewBoard: '看板',
    viewProjects: '按项目',
    boardEmptyColumn: '暂无任务',
    mergedCommit: '已合入提交',
    byProject: '按项目',
    unassignedProject: '未归类项目',
    unassignedProjectHint: '直接创建、尚未归入项目的任务',
    clearProjectFilter: '清除项目筛选',
    projectTasks: '任务',
    openQuestionsCount: '个待答问题',
    activeTasksCount: '个未完成',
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

export const STATUSES: readonly Status[] = [
  'not-started',
  'in-progress',
  'waiting-reply',
  'problem',
  'waiting-check',
  'done',
]
export const SITUATIONS: readonly TaskSituation[] = ['simple', 'complex', 'long-running']

/** Category-filter sentinel for tasks without a category. */
export const UNCATEGORIZED = '__uncategorized__'

/** Project-filter sentinel for GUI-created tasks without an assigned `task.project`. */
export const UNASSIGNED_PROJECT = '__unassigned_project__'

export const STATUS_CLASS: Readonly<Record<Status, string>> = {
  'not-started': 'dsh-taskm-badge-not-started',
  'in-progress': 'dsh-taskm-badge-in-progress',
  'waiting-reply': 'dsh-taskm-badge-waiting-reply',
  'problem': 'dsh-taskm-badge-problem',
  'waiting-check': 'dsh-taskm-badge-waiting-check',
  'done': 'dsh-taskm-badge-done',
}

export const SITUATION_CLASS: Readonly<Record<TaskSituation, string>> = {
  simple: 'dsh-taskm-badge-sit-simple',
  complex: 'dsh-taskm-badge-sit-complex',
  'long-running': 'dsh-taskm-badge-sit-long',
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

export function isAbortError(reason: unknown): boolean {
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

export function lookupTranslation(localeId: string, key: string): string {
  const normalized = localeId.toLowerCase()
  const primary = normalized.split('-')[0] ?? normalized
  const dict = normalized === 'zh' || primary === 'zh' ? DICTS.zh : DICTS.en
  return dict[key] ?? DICTS.en[key] ?? key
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

/** Build `/context` URL, omitting `?sessionId=` when no active session id exists. */
export function buildContextUrl(sessionId?: string): string {
  if (sessionId !== undefined && sessionId.trim() !== '') {
    return `/plugins/dsh-task-manager/context?sessionId=${encodeURIComponent(sessionId.trim())}`
  }
  return '/plugins/dsh-task-manager/context'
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
export function shortSessionId(id: string): string {
  return id.replace(/^session-/, '').slice(0, 8) || id.slice(0, 8)
}

/** Format epoch seconds/ms as localized relative time; returns `—` for <= 0 or invalid values. */
export function formatRelativeTime(value: number, locale = 'zh', now = Date.now()): string {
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

export function formatTimestamp(value: number, locale: string): string {
  if (!Number.isFinite(value) || value <= 0) return '—'
  const ms = value < 1e12 ? value * 1000 : value
  try {
    return new Date(ms).toLocaleString(locale)
  } catch {
    return new Date(ms).toLocaleString()
  }
}

export function hasOpenQuestions(task: Pick<Task, 'questions'>): boolean {
  return (task.questions ?? []).some((item) => item.answer === undefined)
}

/** Suppress duplicate ReplyBox when AnswerBox already handles open questions. */
export function shouldShowReplyBox(task: Pick<Task, 'status' | 'questions'>): boolean {
  return task.status === 'waiting-reply' && !hasOpenQuestions(task)
}

/** Reset categoryFilter to '' when the selected category no longer exists in tasks. */
export function resolveCategoryFilter(categoryFilter: string, tasks: readonly Task[]): string {
  if (categoryFilter === '') return ''
  if (categoryFilter === UNCATEGORIZED) {
    return tasks.some((task) => task.category === undefined || task.category === '') ? UNCATEGORIZED : ''
  }
  return tasks.some((task) => task.category === categoryFilter) ? categoryFilter : ''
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
    : projectFilter === UNASSIGNED_PROJECT
      ? byCategory.filter((task) => task.project === undefined || task.project === '')
      : byCategory.filter((task) => task.project === projectFilter)

  const isAssigned = (task: Task): boolean => task.project !== undefined && task.project !== ''
  const hasNextSteps = (task: Task): boolean => (task.nextSteps ?? []).length > 0
  const isRunning = (task: Task): boolean => task.status === 'in-progress'
  const isPendingTodo = (task: Task): boolean => hasOpenQuestions(task) || task.status === 'waiting-reply'

  const counts: Record<TaskFilterTab, number> = {
    all: scoped.length,
    assigned: scoped.filter(isAssigned).length,
    questions: scoped.filter(hasOpenQuestions).length,
    next: scoped.filter(hasNextSteps).length,
    running: scoped.filter(isRunning).length,
  }
  const todoCount = scoped.filter(isPendingTodo).length

  const filtered = scoped.filter((task) => {
    if (filter === 'assigned') return isAssigned(task)
    if (filter === 'questions') return hasOpenQuestions(task)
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

export interface ProjectGroup {
  key: string
  isUnassigned: boolean
  tasks: Task[]
  total: number
  active: number
  openQuestions: number
  inProgress: number
  waitingCheck: number
  problem: number
  done: number
  latestUpdatedAt: number
  newestTask?: Task
}

/**
 * Group tasks for ProjectList: incorporates server-computed `projects` summaries
 * AND preserves GUI-created tasks without `task.project` under UNASSIGNED_PROJECT.
 */
export function buildProjectGroups(
  tasks: readonly Task[],
  serverProjects: readonly ProjectSummary[] = [],
): ProjectGroup[] {
  const assignedMap = new Map<string, Task[]>()
  const unassignedTasks: Task[] = []
  const unassignedDirs = new Set<string>()

  for (const task of tasks) {
    const proj = task.project?.trim() ?? ''
    if (proj === '') {
      unassignedTasks.push(task)
      if (task.directory.trim() !== '') unassignedDirs.add(task.directory.trim())
    } else {
      const list = assignedMap.get(proj)
      if (list === undefined) assignedMap.set(proj, [task])
      else list.push(task)
    }
  }

  const serverByProject = new Map<string, ProjectSummary>()
  for (const summary of serverProjects) {
    const key = summary.project.trim()
    if (key !== '') serverByProject.set(key, summary)
  }

  const makeGroupFromTasks = (key: string, list: Task[], isUnassigned: boolean, summary?: ProjectSummary): ProjectGroup => {
    let latestUpdatedAt = summary?.latestUpdatedAt ?? 0
    let newestTask: Task | undefined
    let inProgress = 0
    let waitingCheck = 0
    let problem = 0
    let done = 0
    let active = 0
    let openQuestions = 0
    for (const task of list) {
      if (task.status !== 'done') active += 1
      if (task.status === 'in-progress') inProgress += 1
      else if (task.status === 'waiting-check') waitingCheck += 1
      else if (task.status === 'problem') problem += 1
      else if (task.status === 'done') done += 1
      openQuestions += (task.questions ?? []).filter((q) => q.answer === undefined).length
      if (newestTask === undefined || task.updatedAt > newestTask.updatedAt) newestTask = task
      if (task.updatedAt > latestUpdatedAt) latestUpdatedAt = task.updatedAt
    }
    return {
      key,
      isUnassigned,
      tasks: list,
      total: list.length,
      active,
      openQuestions,
      inProgress,
      waitingCheck,
      problem,
      done,
      latestUpdatedAt,
      newestTask,
    }
  }

  const rows: ProjectGroup[] = []
  for (const [key, list] of assignedMap.entries()) {
    rows.push(makeGroupFromTasks(key, list, false, serverByProject.get(key)))
  }

  for (const [key, summary] of serverByProject.entries()) {
    if (assignedMap.has(key) || unassignedDirs.has(key)) continue
    rows.push({
      key,
      isUnassigned: false,
      tasks: [],
      total: summary.total,
      active: summary.active,
      openQuestions: summary.openQuestions,
      inProgress: 0,
      waitingCheck: summary.waitingCheck,
      problem: summary.problem,
      done: summary.done,
      latestUpdatedAt: summary.latestUpdatedAt,
    })
  }

  if (unassignedTasks.length > 0) {
    rows.push(makeGroupFromTasks(UNASSIGNED_PROJECT, unassignedTasks, true))
  }

  rows.sort((a, b) => {
    if (b.latestUpdatedAt !== a.latestUpdatedAt) return b.latestUpdatedAt - a.latestUpdatedAt
    if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1
    return a.key.localeCompare(b.key)
  })
  return rows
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
    const dir = input.directory.trim()
    if (dir === '') return 'validationDirectoryRequired'
    if (!isAbsolutePath(dir)) return 'validationDirectoryAbsolute'
    const branch = input.worktreeBranch.trim()
    if (branch === '') return 'validationBranchRequired'
    if (!isValidGitBranchName(branch)) return 'validationBranchInvalid'
  } else if (input.runMode === 'existing-worktree') {
    if (input.worktreePath.trim() === '') return 'validationWorktreeRequired'
  }
  return null
}

export interface BuildCreatePayloadInput extends NewTaskFormInput {
  title: string
  needsFinalReview: boolean
  situation: '' | TaskSituation
  sessionId?: string
  context?: Pick<ContextInfo, 'repoRoot' | 'currentDir'>
}

/** Build `/create` payload; always supplies target repo `directory` for `new-worktree`. */
export function buildCreatePayload(input: BuildCreatePayloadInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    title: input.title.trim(),
    content: input.content,
    runMode: input.runMode,
    needsFinalReview: input.needsFinalReview,
    ...(input.sessionId !== undefined && input.sessionId !== '' ? { sessionId: input.sessionId } : {}),
    ...(input.situation === '' ? {} : { situation: input.situation }),
  }
  if (input.runMode === 'cwd') {
    payload.directory = input.directory.trim()
  } else if (input.runMode === 'new-worktree') {
    const explicit = input.directory.trim()
    const fallback = (input.context?.repoRoot ?? input.context?.currentDir ?? '').trim()
    payload.directory = explicit !== '' ? explicit : fallback
    payload.worktreeBranch = input.worktreeBranch.trim()
  } else {
    payload.worktreePath = input.worktreePath.trim()
  }
  return payload
}

/** Wrap sanitized markdown HTML tables in a horizontal scroll container. */
export function wrapMarkdownTables(html: string): string {
  return html.replace(/<table\b[\s\S]*?<\/table>/gi, (table) => `<div class="dsh-taskm-table-wrap">${table}</div>`)
}

export interface PollGuard {
  begin(): { seq: number; controller: AbortController }
  invalidate(): number
  isCurrent(seq: number, signal: AbortSignal): boolean
}

/** Monotonic sequence + AbortController guard so stale polls never overwrite mutations. */
export function createPollGuard(): PollGuard {
  let seq = 0
  let active: AbortController | null = null
  return {
    begin() {
      seq += 1
      active?.abort()
      const controller = new AbortController()
      active = controller
      return { seq, controller }
    },
    invalidate() {
      seq += 1
      active?.abort()
      active = null
      return seq
    },
    isCurrent(token: number, signal: AbortSignal) {
      return token === seq && !signal.aborted
    },
  }
}

export function statusLabel(t: Translate, status: Status): string {
  const key = `status${status.split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('')}`
  return t(key)
}

export function runModeLabel(t: Translate, mode: RunMode): string {
  if (mode === 'cwd') return t('runCwd')
  if (mode === 'new-worktree') return t('runNewWorktree')
  return t('runExistingWorktree')
}
