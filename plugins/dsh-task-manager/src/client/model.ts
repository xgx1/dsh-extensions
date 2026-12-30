/**
 * Unified client domain models, i18n, sidebar session classifier + done persistence,
 * task filters, PollGuard, API helpers, and XSS-safe Markdown AST parser.
 */
import type { ComponentType } from 'react'

export const API_BASE = '/plugins/dsh-task-manager'
export const SIDEBAR_DONE_PATH = `${API_BASE}/sidebar-done`
export const SIDEBAR_CHANNEL = 'dsh-task-manager-sidebar'
export const LOCALE_NS = 'dsh-task-manager'

// --- Domain Models (frozen contracts.md Section 1) ---
export type Status = 'queued' | 'running' | 'waiting' | 'paused' | 'done' | 'failed'
export const STATUSES: readonly Status[] = ['queued', 'running', 'waiting', 'paused', 'done', 'failed']
export type RunMode = 'cwd' | 'worktree'
export type ToolRole = 'global' | 'project' | 'exec' | 'general'
export type FilterTab = 'all' | 'queued' | 'running' | 'waiting' | 'awaitingAcceptance' | 'needsAttention' | 'paused' | 'done' | 'failed'
export type AnswerSource = 'user' | 'recommendation' | 'default' | 'timeout-default'
export const ANSWER_SOURCES: readonly AnswerSource[] = ['user', 'recommendation', 'default', 'timeout-default']
export interface QuestionOption { label: string; isDefault?: boolean }
export interface QuestionAnswer { text: string; at: number; source?: AnswerSource; overriddenFrom?: AnswerSource }
export interface TaskQuestion {
  id: string; text: string; recommendation?: string; defaultAnswer?: string; options?: QuestionOption[]
  blocking?: boolean; safety?: string; deadlineAt?: number; at: number
  answer?: QuestionAnswer
}
export interface TaskReport { text: string; at: number; evidence?: string[]; status?: string }
export interface ImageAttachmentRef {
  attachmentId: string; mediaType: string; bytes: number; width: number; height: number; name?: string
}
export interface FileAttachmentRef { attachmentId: string; name: string; bytes: number }
export type TaskAttachment =
  | { kind: 'image'; attachment: ImageAttachmentRef; addedAt?: number }
  | { kind: 'file'; attachment: FileAttachmentRef; addedAt?: number }
export type TaskPhase = 'dev' | 'testing' | 'done'
export type AcceptanceState = 'idle' | 'running' | 'ready-for-human' | 'rejected' | 'blocked'
export interface GuideFeature { name: string; howToTest: string; expected: string }
export interface GuideReadingItem { title: string; location: string; focus: string }
export interface ManualAcceptanceGuide {
  launch: string[]; deviceNotes: string; features: GuideFeature[]
  /** 要用户阅读哪些内容（文档/汇报：名称、位置、重点）；旧数据没有该字段。 */
  readingList?: GuideReadingItem[]
  /** 逐条可核对的验收通过标准，全部满足才算通过；旧数据没有该字段。 */
  passCriteria?: string[]
  changedFiles: string; notDone: string; updatedAt: number
  // 旧版 6 段纯文本字段：升级前写入的文档还会带这些，新文档不再有
  startup?: string; runningServices?: string; restartGuide?: string; userSteps?: string
}
export interface GuideLaunchResult { targetId: string; ok: boolean; output: string }
export type PauseSource = 'user' | 'manager' | 'engine'
export type TaskWorkflowStage =
  | 'queued' | 'running' | 'waiting_ai_acceptance' | 'waiting_human_acceptance'
  | 'verified_unmerged' | 'locked_done' | 'paused' | 'failed'
export interface SelfCheckResult {
  passed: boolean; exitCode: number; commands?: string[]; summary: string; checkedAt: number
}
export interface StuckAlert {
  id: string; whyStuck: string; problemPurpose: string
  decisionOptions: string[]; recommendedChoice: string
  createdAt: number; resolved?: boolean; resolution?: string
}
export interface RequirementGroup {
  id: string; displayCode: string; project: string; title: string
  description?: string; docPath?: string; docFingerprint?: string
  collapsed: boolean; archived: boolean; order: number
  createdAt: number; updatedAt: number
}
export type SystemModeKind = 'auto_by_time' | 'locked_manual' | 'locked_auto'
export type EffectiveMode = 'manual' | 'auto'
export interface SystemModeView {
  mode: SystemModeKind; effectiveMode: EffectiveMode; label: string
  workStartHour: number; workEndHour: number; acceptanceSlots: number[]
  autoTsEnabled: boolean
  nextScheduleChangeHour?: number; nextAcceptanceSlot?: number
  updatedAt: number; updatedBy: string
}
export type DecisionRiskLevel = 'low' | 'medium' | 'high' | 'destructive'
export type PendingDecisionStatus = 'pending' | 'auto_applied' | 'confirmed' | 'overridden' | 'dismissed'
export interface PendingDecision {
  id: string; project: string; taskId: string
  question: string; purpose: string; recommendedDefault: string
  riskLevel: DecisionRiskLevel; status: PendingDecisionStatus
  userAnswer?: string; autoApplied: boolean
  createdAt: number; resolvedAt?: number
}
export interface AutoDecision {
  id: string; at: number; project?: string; taskId?: string; gateId?: string
  action: string; source: string; safetyLevel?: string; detail: string; actor?: string
}
export interface AcceptanceBatchRecord {
  id: string; slotHour: number; project: string; trigger: string; status: string
  taskIds: string[]; passedIds: string[]; failedIds: string[]
  acceptanceSessionId?: string; startedAt: number; completedAt?: number
}
export interface OwnerSessionRecord {
  project: string; sessionId: string; cwd: string; rolloverCount: number
  contextTokens: number; inFlightSubagents: number
  lastFingerprint?: string; rolloverBriefPath?: string; updatedAt: number
}
export interface DocFingerprint {
  id: string; project: string; docPath: string; sha256: string
  updatedAt: number; lockedByTaskId?: string
}
export interface MergePreviewResult {
  taskId: string; project: string; branch: string; targetBranch: string
  canMergeCleanly: boolean; conflicts: string[]; diffStat: string
  commits: string[]; worktreePath?: string
}
export interface MergeExecuteResult {
  ok: boolean; taskId: string; branch: string; targetBranch: string
  mergeCommit?: string; worktreeRemoved: boolean; branchDeleted: boolean; message: string
}
export interface StructureReviewReport {
  project: string; totalTasks: number; ungroupedTasks: number
  maxChainDepth: number; stalePausedTasks: number; verifiedUnmergedTasks: number
  recommendations: string[]; generatedAt: number
}
export interface StructureReviewHold { pending: boolean; since: number }
export interface LastStructureReview { at: number; summary: string; changedTaskIds?: string[]; clearedReviewCount?: number }
export type TaskPriority = 'p0' | 'p1' | 'p2' | 'p3'

export interface TaskRecord {
  id: string; displayCode?: string; legacyId?: string; requirementId?: string
  title: string; content: string; attachments?: TaskAttachment[]; status: Status
  workflowStage?: TaskWorkflowStage
  project: string; directory: string; runMode: RunMode
  worktreeBranch?: string; worktreePath?: string; writeScopes?: string[]
  verifiedUnmerged?: boolean
  globalSessionId?: string; projectSessionId?: string; execSessionId?: string; devSubagentId?: string
  phase?: TaskPhase; testSessionId?: string; testModel?: string
  testRound?: number; skipTest?: boolean; pendingAcceptanceFeedback?: string
  source?: string; goalId?: string; batch?: string; priority?: TaskPriority; order?: number
  structureReview?: StructureReviewHold; dependsOn?: string[]; strictDependency?: boolean
  docFingerprint?: string; lockedDone?: boolean; reworkOf?: string
  pauseReason?: string; pauseSource?: PauseSource; pausedAt?: number
  retryAfter?: number; riskNotes?: string[]; selfCheckGate?: SelfCheckResult; stuckAlert?: StuckAlert
  needsAttention?: boolean; attentionReason?: string; assumptions?: string[]; nextRetryAt?: number; retryBudgetUsed?: number
  model?: string; escalationIndex?: number; modelHistory?: ModelAttempt[]
  needsReview: boolean; acknowledged: boolean
  autoRetries: number
  questions: TaskQuestion[]; report?: TaskReport; reports?: TaskReport[]
  manualGuide?: ManualAcceptanceGuide
  createdAt: number; updatedAt: number
}
export interface GoalNode {
  id: string; displayCode?: string; requirementId?: string
  title: string; description?: string; batch?: string
  dependsOn: string[]; finalized: boolean; paused: boolean; pauseReason?: string
  order: number; createdAt: number; updatedAt: number
}
export type GateVerdict = 'accepted' | 'rejected'
export interface GateDecision { verdict: GateVerdict; note?: string; at: number; source?: string; approvedBy?: string }
export interface AcceptanceGate {
  id: string; title: string; goalIds: string[]; blocking: boolean
  decisions: Record<string, GateDecision>; order: number
  acceptanceSessionId?: string; acceptanceModel?: string
  acceptanceState?: AcceptanceState; acceptanceRound?: number
  acceptanceLastNote?: string; manualGuide?: ManualAcceptanceGuide; skipAcceptance?: boolean
  autoAccept?: boolean; reviewWindowUntil?: number; safetySensitive?: boolean; riskNotes?: string[]
  createdAt: number; updatedAt: number
}
export interface ProjectGraph {
  project: string; requirements?: RequirementGroup[]; goals: GoalNode[]; gates: AcceptanceGate[]; updatedAt: number
  lastStructureReview?: LastStructureReview
}
export type GateGoalState = 'ready' | 'accepted' | 'rejected' | 'pending'
export interface AcceptanceGateGoalItem {
  readonly goalId: string; readonly goalTitle: string; readonly batch?: string
  readonly state: GateGoalState; readonly decisionNote?: string
  readonly tasks: readonly TaskRecord[]
  readonly primaryExecSessionId?: string; readonly primaryModel?: string
}
export interface PendingAcceptanceGate {
  readonly key: string; readonly project: string; readonly gate: AcceptanceGate
  readonly goals: readonly AcceptanceGateGoalItem[]
  readonly readyGoalIds: readonly string[]; readonly acceptedGoalIds: readonly string[]
  readonly rejectedGoalIds: readonly string[]; readonly pendingGoalIds: readonly string[]
}
export interface TaskGateLink {
  readonly key: string; readonly project: string; readonly gate: AcceptanceGate
  readonly goalId: string; readonly goalTitle: string
  readonly state: GateGoalState; readonly decisionNote?: string
}
export interface TimelineSessionSummary {
  treeTitle: string; done: number; total: number; currentStep?: string; currentStatus?: string
}
export interface ModelAttempt { model: string; reason: string; at: number }
export interface ModelCatalogEntry { route: string; provider: string; model: string; name: string; providerName?: string }
export type AutonomyLevel = 'l0' | 'l1' | 'l2' | 'l3'
export interface AutonomyConfig {
  level: AutonomyLevel
  questionGraceMs?: number
  acceptanceReviewWindowMs?: number
  goalAutoFinalizeMs?: number
  retry?: { baseMs?: number; factor?: number; maxMs?: number; jitter?: boolean; budget?: number }
  safetyGate?: { categories?: string[]; allowlist?: string[] }
}
export interface ModelRoutingConfig { managerModel?: string; acceptanceModel?: string; aiAutoSelect: boolean; escalationLadder: string[]; autonomy?: AutonomyConfig }
export interface ManagerEntry { sessionId: string; cwd: string; preset: string; createdAt: number; updatedAt: number }
export interface ConsoleState { global?: ManagerEntry; projects: Record<string, ManagerEntry> }
export interface ProjectSummary { project: string; total: number; running: number; waiting: number; unreadDone: number }
export type AlertSeverity = 'urgent' | 'attention' | 'info'
export type AlertKind =
  | 'acceptance_ready' | 'acceptance_blocked' | 'waiting_question' | 'no_verdict' | 'auto_paused'
  | 'failed' | 'retry_cap' | 'done_needs_review' | 'done_digest' | 'device_offline'
  | 'dependency_digest' | 'auto_decision_digest'
export interface Alert {
  key: string; kind: AlertKind; severity: AlertSeverity; project: string
  taskId?: string; gateId?: string; goalId?: string
  title: string; detail: string
  firstSeenAt: number; updatedAt: number
  ackedAt?: number; ackedBy?: string; snoozedUntil?: number
  resolvedAt?: number; resolveReason?: string
  notifyCount?: number; lastNotifiedAt?: number; nextRemindAt?: number
  active: boolean
}
export interface AlertCounts { urgent: number; attention: number; info: number; unread: number; total: number }
export interface StateSnapshot {
  schemaVersion?: number
  tasks: TaskRecord[]; projects: ProjectSummary[]; console: ConsoleState
  graphs?: ProjectGraph[]; timeline?: Record<string, TimelineSessionSummary>
  routing?: ModelRoutingConfig; availableModels?: ModelCatalogEntry[]
  routingWarnings?: string[]
  systemMode?: SystemModeView
  pendingDecisions?: PendingDecision[]
  decisionsAudit?: AutoDecision[]
  acceptanceBatches?: AcceptanceBatchRecord[]
  ownerSessions?: OwnerSessionRecord[]
  docFingerprints?: DocFingerprint[]
  alerts?: Alert[]
  alertCounts?: AlertCounts
}
export interface WorkspaceBrief { title: string; path: string }
export interface ContextInfo { defaultDirectory: string; workspaces: WorkspaceBrief[] }
export interface SidebarDoneState { readonly shown: readonly string[]; readonly unread: readonly string[] }

// --- Structural DSH Client Types (zero extra package deps) ---
export type SessionId = string
export type LocaleId = 'zh' | 'en'
export interface LocaleSnapshot { readonly active?: string; readonly id?: string }
export type Translate = (key: string) => string
export interface SessionSummary {
  readonly id: SessionId; readonly displayTitle: string; readonly running: boolean
  readonly updatedAt: number; readonly parentId?: SessionId; readonly origin?: string
  readonly retainedBy: Readonly<Record<string, number | undefined>>
  /** Summary projection values; `agentPreset` tells the task console's own sessions apart. */
  readonly projectionValues?: Readonly<{ readonly agentPreset?: unknown }>
}
export interface SessionListState {
  readonly ids: readonly SessionId[]
  readonly byId: Readonly<Record<SessionId, SessionSummary | undefined>>
  readonly phase: string
}
export interface SessionStatus {
  readonly running: boolean | undefined; readonly pendingInteraction: unknown
  readonly completionUnread: boolean; readonly completionFailed: boolean
}
export type SessionStatusSnapshot = ReadonlyMap<SessionId, SessionStatus>
export interface SnapshotSource<T> { getSnapshot(): T; subscribe(cb: () => void): () => void }
export interface RetainedSessionRef { readonly ready: Promise<unknown>; release(): void }
export interface UiWorkspaceNavigation { openSession(sessionId: SessionId): void }
export interface SidebarSessions {
  list: SnapshotSource<SessionListState>
  status: SnapshotSource<SessionStatusSnapshot>
  open(id: SessionId): void
  retain?(id: SessionId): RetainedSessionRef
}
export interface Slots {
  inject(name: string, register: () => void | (() => void)): void
  register(options: { readonly name: string; readonly id?: string; readonly key?: string; readonly order?: number; readonly label?: string | (() => string); readonly locale?: string }, component: ComponentType<any>): () => void
  entries?(name: string): Array<{ options?: Record<string, unknown> }>
}
export interface Locale {
  register(ns: string, dicts: { readonly zh: Record<string, string>; readonly en: Record<string, string> }): () => void
  getLocale?(): LocaleSnapshot; getSnapshot?(): LocaleSnapshot
  subscribe(cb: () => void): () => void
}
export interface ClientContext {
  effect(factory: () => void | (() => void), label?: string): void
  get?(name: string): unknown
  slots: Slots; locale: Locale
  sessions?: { list?: SnapshotSource<SessionListState>; retain?: (id: SessionId, opts: unknown) => RetainedSessionRef }
  uiSession?: { sessionStatus?: SnapshotSource<SessionStatusSnapshot> }
  uiWorkspace?: UiWorkspaceNavigation
}

// --- Compact zh/en i18n Dictionary ---
export const READER_FONT_SIZES = [20, 24, 28] as const
export type ReaderFontSize = (typeof READER_FONT_SIZES)[number]

export const DICTS: Record<LocaleId, Record<string, string>> = {
  zh: {
    sideLabel: '任务管理', navLabel: '会话任务栏', groupWaiting: '等待回复', groupRunning: '运行中',
    groupDone: '运行结束', statusFailedText: '运行失败', close: '关闭', clear: '清空',
    statusQueued: '已派发', statusRunning: '执行中', statusWaiting: '待人工确认', statusPaused: '已暂停', statusDone: '已完成', statusFailed: '失败',
    filterAll: '全部', filterQueued: '待处理', filterRunning: '执行中', filterWaiting: '待人工确认', filterAwaitingAcceptance: '等待验收', filterNeedsAttention: '需关注', filterPaused: '已暂停', filterDone: '已完成', filterFailed: '失败',
    allProjects: '全部项目', autoProject: '自动识别项目', dispatchPlaceholder: '输入任务需求，交给大管理器自动路由…',
    dispatch: '派发', dispatching: '派发中…', newTask: '新建任务', refresh: '刷新', retryLoad: '重试',
    openManager: '打开管理器', openGlobal: '大管理器', openProject: '项目管理器', openExec: '执行会话',
    startExec: '开始执行', acknowledge: '确认完成', retryExec: '重新执行', markFailed: '标记失败', deleteTask: '删除',
    backToList: '返回列表', emptyTasks: '暂无任务，在上方派发或新建一条任务开始。', emptyFiltered: '当前筛选下没有匹配的任务。',
    selectHint: '选择左侧任务查看详情与操作。', loading: '加载中…', needsReview: '待你确认', unreadDone: '未读',
    sourceLabel: '来源', retriesLabel: '重试', runCwd: '当前目录', runWorktree: '独立隔离目录',
    questionsTitle: '决策记录', recommendation: '推荐方案', acceptRec: '采纳推荐', sendReply: '提交回复',
    replyPlaceholder: '输入你的答复…', answeredLabel: '已答复', reportTitle: '执行汇报', evidenceTitle: '证据清单', reportLatestTag: '最新汇报', reportReplyTag: '会话最新答复', reportHistoryTitle: '历史汇报',
    modalTitle: '新建任务', fieldTitle: '任务标题（可选）', fieldTitlePh: '留空将自动从内容截取',
    fieldContent: '任务内容', fieldContentPh: '描述你要完成的目标、范围与验收标准…',
    fieldProject: '项目目录', fieldCustomDir: '或输入绝对目录路径', fieldRunMode: '运行方式',
    fieldNeedsReview: '完成后需人工确认', cancel: '取消', create: '创建任务', creating: '创建中…',
    errContentRequired: '请填写任务内容', errProjectRequired: '请选择或输入项目目录',
    errTaskRunning: '正在执行中的任务不允许直接删除，请先停止或变更状态后再删除。',
    errUnauthorized: '未授权访问（401），请刷新页面或重新登录后重试。',
    dispatchDone: '已送交大管理器处理', dispatchQueued: '已登记至大管理器',
    dispatchModalTitle: '派发任务需求', dispatchHint: 'Ctrl+Enter 快捷派发 · 关闭弹窗会保留已写草稿', fieldWorkspace: '目标工作区',
    pauseTask: '暂停', resumeTask: '恢复', resumeAllPaused: '一键恢复全部暂停',
    resumeAllDone: '已恢复 {count} 条暂停任务', resumeAllPartial: '已恢复 {resumed} 条，{failed} 条失败',
    retryAllFailed: '一键重试全部失败',
    retryAllDone: '已重试 {count} 条失败任务', retryAllPartial: '已重试 {retried} 条，{failed} 条失败',
    blockingTag: '阻塞后续',
    viewList: '任务清单', viewGraph: '项目编排图',
    goalDraft: '待定型', goalEmpty: '未挂任务', goalReady: '可定型执行', goalRunning: '执行中', goalWaiting: '待回复',
    goalPaused: '已暂停', goalBlocked: '前置阻塞', goalAwaitingAcceptance: '待验收',
    goalAccepted: '已验收', goalRejected: '打回修改', goalFailed: '失败',
    gateHard: '硬门控验收', gateSoft: '中途验收', gateReadyPrefix: '可验收',
    acceptAllReady: '全部验收通过', acceptGoal: '验收通过', rejectGoal: '打回修改',
    rejectPlaceholder: '写明打回原因与修改要求，将直接发回原执行会话…', submitReject: '确认打回',
    finalizeGoal: '确认定型', unfinalizeGoal: '退回草案', startGoal: '立即执行', wakeManagerForGoal: '唤醒管理器', wakeManagerGoalSent: '已唤醒项目管理器处理空目标',
    requestRefactor: '请求重构任务', refactorModalTitle: '请求项目管理器重构任务图',
    structureReviewBtn: '结构审视', structureReviewSent: '已发送结构审视请求给项目管理器',
    structureReviewPending: '待结构审视', structureReviewPendingCount: '待审视 {count}',
    structureReviewLast: '最近审视', structureReviewCleared: '已放行 {count}',
    refactorPlaceholder: '例如：将第2批的语音模块提前到首屏前做、合并重复的登录任务、拆分独立模块并行…',
    refactorSent: '已发送重构请求给项目管理器',
    graphEmptyTitle: '当前项目暂无任务',
    graphEmptyDesc: '派发或创建任务后，系统将自动生成功能目标圆圈编排图（验收统一走固定时段批量 AI 验收）。',
    graphAutoTag: '已自动生成',
    graphAiRefineBtn: 'AI 梳理依赖',
    graphSelectProject: '请选择一个项目查看编排图。',
    graphLegendGoal: '功能目标圈', graphLegendGate: '验收圈',
    progressChartTitle: '功能实时进度与当前步骤（同步官方 Timeline）',
    colFeature: '功能目标', colStatus: '状态', colProgress: '进度', colStage: '当前到了哪一步', colActions: '操作',
    goalTasksTitle: '关联执行任务', goalNoTasks: '该目标下尚未挂载执行任务。',
    gateGoalsTitle: '本验收圈包含功能', gateNoGoals: '本验收圈暂未关联功能目标。',
    gatePendingLabel: '未完成', gateReadyLabel: '可验收', gateAcceptedLabel: '已通过', gateRejectedLabel: '已打回',
    stageDoneWaitAccept: '已完成 · 待验收', stageAccepted: '验收已通过', stageRunningNoTl: '执行中（等待 Timeline 步骤）',
    stageReady: '前置已满足 · 可定型执行', stageEmpty: '前置已满足 · 尚未挂载执行任务', stageDraft: '待定型草案', stageFailed: '执行失败 · 后续已暂停',
    summaryAccepted: '已验收', summaryAwait: '待验收', summaryRunning: '执行中', summaryBlocked: '暂停/阻塞', summaryPending: '待执行',
    routingBtn: '设置', routingModalTitle: '任务台设置',
    routingManagerLabel: '大/项目管理器模型', routingManagerHint: '推荐稳定快速的模型专职路由与重构，把强模型额度留给执行与返工',
    routingAutoSelect: '允许 AI 为各任务自动选择执行模型',
    routingLadderLabel: '执行与返工升级阶梯（按顺序由弱到强）',
    routingLadderHint: '默认从第 1 档起步；你检查不通过打回返工时，自动交接并切换为下一档更强模型。',
    routingLadderSingleTier: '阶梯只有 1 档时，测试会话直接用这一档模型（与开发会话相同）；再加一档就能让测试自动换成更强的模型。',
    routingAddModel: '添加模型到阶梯', routingApplyRecommended: '一键填入推荐可用阶梯',
    routingSave: '保存路由', routingSaving: '保存中…', routingTier: '档',
    routingAutonomyLabel: '自治编排等级', routingAutonomyHint: '默认 L2：问题按推荐自动答复、验收自动接受并保留复议窗口；安全门永远保留人工确认，可随时回退 L0 严格人工。',
    autonomyLevelL0: 'L0 · 严格人工（回退）', autonomyLevelL1: 'L1 · 超时后按默认执行', autonomyLevelL2: 'L2 · 自动默认（推荐）', autonomyLevelL3: 'L3 · 全自动（立即生效）',
    autonomyBadgePrefix: '自治',
    reworkEscalateBtn: '打回升级返工', reworkPlaceholder: '说明哪里不行，将自动升级下一档模型交接返工…',
    nextModelHint: '打回后将自动升级切换至', modelLabel: '模型', moveUp: '上移', moveDown: '下移',
    acceptancePanelTitle: '验收面板', acceptanceGatesGroup: '可验收门控', acceptanceTasksGroup: '待验收任务',
    acceptanceEmpty: '当前没有待验收的门控或任务。', taskGatesSectionTitle: '门控验收', gateReadyCountLabel: '待验收门控',
    openInGraph: '在编排图中查看', viewTaskDetail: '查看任务详情',
    acceptanceDoneNotice: '已验收通过', rejectionSentNotice: '已打回修改并交接返工',
    phaseDev: '开发中', phaseTesting: '测试中', testRoundLabel: '测试返工',
    openTest: '测试会话', openAcceptance: '验收会话',
    continueTest: '继续再跑 1 轮', skipTest: '跳过测试放行',
    rerunAcceptance: '重跑验收', skipAcceptance: '跳过自动验收',
    accStateIdle: '未验收', accStateRunning: '自动验收中', accStateReadyForHuman: '待人工验收', accStateRejected: '验收打回', accStateBlocked: '验收阻塞',
    manualGuideTitle: '人工测试文档', guideLaunch: '一键启动全部服务', guideLaunching: '启动中…', guideLaunchNone: '这份文档没有启动命令',
    guideReadingList: '要阅读哪些内容', guidePassCriteria: '验收通过标准', guidePassHint: '全部满足才算通过；任一条不满足请打回并写明理由',
    guideDeviceNotes: '需要你连接的设备', guideFeatures: '功能点清单', guideHowToTest: '怎么测', guideExpected: '应该看到',
    guideExtraToggle: '改动文件与未做项', guideChangedFiles: '改动文件清单', guideNotDone: '未做项清单',
    guideLegacyHint: '这是旧版格式的文档（没有一键启动与功能点清单），点「重跑验收」重新生成。',
    guideStartup: '如何启动验收', guideRunningServices: '已在桌面预启动的程序/服务', guideRestartGuide: '意外关闭后的重启方式', guideUserSteps: '用户验收操作步骤',
    devTestReportsToggle: '展开开发 / 测试原始执行汇报',
    routingAcceptanceLabel: '验收会话模型（可选）', routingAcceptanceHint: '留空默认自动跟随测试会话最高档（即开发 + 1 档）', routingAcceptanceAuto: '自动跟随测试档位',
    rerunAcceptanceNotice: '已重新拉起验收会话', skipAcceptanceNotice: '已跳过自动验收，可直接人工验收',
    graphLegendDev: '开发运行', graphLegendTest: '独立测试', graphLegendAccepting: '自动验收中', graphLegendRework: '打回返工',
    pillDev: '开发', pillTest: '测试', pillRework: '返工', pillBreaker: '熔断',
    pillAccepting: '验收中', pillGuideReady: '文档就绪', pillAccRejected: '打回测试', pillAccBlocked: '验收阻塞',
    stageTestingNoTl: '独立测试会话运行中', stageAcceptingNoTl: '验收会话逐模块冒烟中', stageGuideReady: '人工测试文档已就绪 · 待你验收',
    chartGatesTitle: '验收会话与门控实时进度', openManualGuide: '查看文档 / 验收',
    graphModeMetro: '地铁轨道', graphModeGantt: '依赖甘特',
    ganttTreeCol: '目标 / 子任务 / 门控', ganttStageFinal: '终验门控',
    ganttExpandAll: '全展开', ganttCollapseAll: '全收起', ganttStagePrefix: '阶段',
    metroRailMain: '主干轨', metroRailBranch: '支线',
    attachSectionTitle: '任务附件', attachCountLabel: '附件',
    attachPickerTitle: '任务附件（可选）',
    attachDropTitle: '点击选择或拖拽图片/视频到此处',
    attachDropHint: '支持多选、拖拽与粘贴 · 图片单张上限 50 MiB · 视频与其他文件不设上限，大文件上传较慢',
    attachUploading: '上传中…', attachUploadingBlocked: '附件上传中，完成后才能提交',
    attachDone: '已完成', attachFailed: '上传失败', attachRetry: '重试', attachRemove: '移除',
    attachLimitReached: '最多添加 20 个附件，超出部分已忽略',
    attachImageTooLarge: '图片超过 50 MiB 上限，无法上传',
    attachUnsupportedImage: '仅支持 PNG / JPEG / WebP / GIF 图片',
    attachLargeVideoHint: '大视频（≥ 50 MiB）会按文件附件保存：模型只能拿到只读路径，不会直接观看画面。',
    attachVideoPlaybackHint: '能否直接播放取决于浏览器编码支持（mp4/H.264、webm 最稳）；播不了可下载。',
    attachDownload: '下载', attachLightboxLabel: '查看大图', attachImageAlt: '任务附件图片',
    viewAcceptance: '验收与合入',
    masterOwner: '项目主会话', masterRollover: '静默换代', masterStructureReview: '结构审视',
    modeCycleHint: '点击切换三态模式（按时段自动 / 锁定人工 / 锁定自动）',
    pendingDecisionsTitle: '待审决策表', pendingDecisionsEmpty: '当前无待审决策',
    decColQuestion: '问题正文', decColPurpose: '回答它是为了干什么', decColDefault: 'AI 推荐默认', decColAnswer: '你的最终选择',
    decConfirmAll: '全部确认默认', decSubmitWake: '提交回推主会话',
    batchTriggerBtn: '立即触发批量 AI 验收', batchSlotsTitle: '每日 4 档批量 AI 验收',
    humanChecklistTitle: '人工勾选验收清单', humanCheckoffBtn: '☑ OK，这个功能完成了',
    humanRejectBtn: '打回 dev-tk', lockedDoneBadge: '已锁死终态', createReworkBtn: '建返工卡',
    wtUnmergedTitle: '待合入 Worktree 分支（零自动合并）', wtPreviewBtn: '预检冲突与 Diff',
    wtMergeBtn: '合入主干并清理分支/worktree', wtCleanBadge: '无冲突可安全合入', wtConflictBadge: '检测到冲突',
    readerFontLabel: '界面字号', readerFontHint: '整个任务台默认 20px，可整体切到 24px / 28px（点击即时生效）。',
    pauseSourceUser: '人工暂停', pauseSourceManager: '主控暂缓', pauseSourceEngine: '安全门/引擎暂停',
    autoPausedBanner: '有 {n} 个任务被自动暂停，等待你确认是否恢复', autoPausedView: '查看暂停任务',
    autoPausedTag: '自动暂停', pauseReasonLabel: '暂停原因', pauseSourceLabel: '暂停来源',
    pauseSourceUnknown: '自动暂停（旧记录）',
    stuckTitle: '重大卡死阻断告警',
    alertCenterTitle: '任务台提醒', alertUrgent: '紧急', alertAttention: '关注', alertInfo: '提示',
    alertUnreadUnit: '项待处理', alertAck: '知道了', alertAckAll: '全部已读', alertSnooze: '稍后 30 分',
    alertSnoozed: '已推迟提醒', alertSnoozedRemain: '已稍后，{n} 分钟后提醒', alertAcked: '已读', alertResolved: '已自动解除',
    taskbarAlerts: '待处理提醒', taskbarAlertsUrgent: '紧急',
    needsAttentionLabel: '需关注', attentionBannerPrefix: '需关注：', attentionDefaultReason: '需要人工关注',
    riskNotesTitle: '风险标记', assumptionsTitle: '自动决策假设',
    nextRetryLabel: '下次自动重试', retryBudgetLabel: '重试预算已用', escalationLabel: '模型升级',
    decisionAuditTitle: '自动决策审计日志', auditActorLabel: '操作者',
    answerSourceUser: '人工答复', answerSourceRecommendation: '自动：按推荐', answerSourceDefault: '自动：按默认', answerSourceTimeoutDefault: '自动：超时默认',
    overrideAnswerBtn: '覆盖自动答案', overrideFromLabel: '覆盖自', safetyGateLabel: '安全门', defaultAnswerLabel: '默认答案',
    autoDecisionReviewable: '自动决策（可复议）', pendingHumanTag: '待人工确认',
    gateSafetySensitive: '安全门 · 不自动接受', gateManualAccept: '强制人工验收', gateAutoAcceptedTag: '已自动接受',
    gateReviewWindow: '复议窗口剩余 {min} 分钟', gateReviewWindowExpired: '复议窗口已结束（仍可人工打回覆写）',
    gateRiskNotesTitle: '验收风险标记',
  },
  en: {
    sideLabel: 'Task Manager', navLabel: 'Session Task Bar', groupWaiting: 'Waiting', groupRunning: 'Running',
    groupDone: 'Finished', statusFailedText: 'Failed', close: 'Close', clear: 'Clear',
    statusQueued: 'Queued', statusRunning: 'Running', statusWaiting: 'Awaiting Human', statusPaused: 'Paused', statusDone: 'Done', statusFailed: 'Failed',
    filterAll: 'All', filterQueued: 'Queued', filterRunning: 'Running', filterWaiting: 'Awaiting Human', filterAwaitingAcceptance: 'To Accept', filterNeedsAttention: 'Needs Attention', filterPaused: 'Paused', filterDone: 'Done', filterFailed: 'Failed',
    allProjects: 'All projects', autoProject: 'Auto-detect project', dispatchPlaceholder: 'Describe a task for the global manager…',
    dispatch: 'Dispatch', dispatching: 'Dispatching…', newTask: 'New Task', refresh: 'Refresh', retryLoad: 'Retry',
    openManager: 'Open Manager', openGlobal: 'Global Manager', openProject: 'Project Manager', openExec: 'Exec Session',
    startExec: 'Start', acknowledge: 'Acknowledge', retryExec: 'Retry', markFailed: 'Mark Failed', deleteTask: 'Delete',
    backToList: 'Back', emptyTasks: 'No tasks yet. Dispatch or create one above.', emptyFiltered: 'No tasks match the current filter.',
    selectHint: 'Select a task on the left to inspect details.', loading: 'Loading…', needsReview: 'Review required', unreadDone: 'Unread',
    sourceLabel: 'Source', retriesLabel: 'Retries', runCwd: 'Current dir', runWorktree: 'Worktree',
    questionsTitle: 'Decision Log', recommendation: 'Recommendation', acceptRec: 'Accept recommendation', sendReply: 'Reply',
    replyPlaceholder: 'Enter your reply…', answeredLabel: 'Answered', reportTitle: 'Report', evidenceTitle: 'Evidence', reportLatestTag: 'Latest report', reportReplyTag: 'Latest reply', reportHistoryTitle: 'Previous reports',
    modalTitle: 'New Task', fieldTitle: 'Title (optional)', fieldTitlePh: 'Auto-derived from content if blank',
    fieldContent: 'Task content', fieldContentPh: 'Describe the goal, scope, and acceptance criteria…',
    fieldProject: 'Project directory', fieldCustomDir: 'Or enter an absolute directory path', fieldRunMode: 'Run mode',
    fieldNeedsReview: 'Requires human review when done', cancel: 'Cancel', create: 'Create', creating: 'Creating…',
    errContentRequired: 'Task content is required', errProjectRequired: 'Project directory is required',
    errTaskRunning: 'Cannot delete a running task. Mark it done or failed first.',
    errUnauthorized: 'Unauthorized (401). Refresh or sign in again.',
    dispatchDone: 'Dispatched to global manager', dispatchQueued: 'Queued for global manager',
    dispatchModalTitle: 'Dispatch Task', dispatchHint: 'Ctrl+Enter to dispatch · draft is preserved when closed', fieldWorkspace: 'Workspace',
    pauseTask: 'Pause', resumeTask: 'Resume', resumeAllPaused: 'Resume All Paused',
    resumeAllDone: 'Resumed {count} paused task(s)', resumeAllPartial: 'Resumed {resumed}; {failed} failed',
    retryAllFailed: 'Retry All Failed',
    retryAllDone: 'Retried {count} failed task(s)', retryAllPartial: 'Retried {retried}; {failed} failed',
    blockingTag: 'Blocks downstream',
    viewList: 'Task List', viewGraph: 'Project Graph',
    goalDraft: 'Draft', goalEmpty: 'No Tasks', goalReady: 'Ready', goalRunning: 'Running', goalWaiting: 'Waiting',
    goalPaused: 'Paused', goalBlocked: 'Blocked', goalAwaitingAcceptance: 'Ready to Accept',
    goalAccepted: 'Accepted', goalRejected: 'Rework', goalFailed: 'Failed',
    gateHard: 'Hard Gate', gateSoft: 'Midway Gate', gateReadyPrefix: 'Ready',
    acceptAllReady: 'Accept All Ready', acceptGoal: 'Accept', rejectGoal: 'Reject',
    rejectPlaceholder: 'Describe required fixes; sent directly to the original execution session…', submitReject: 'Send Rework',
    finalizeGoal: 'Finalize', unfinalizeGoal: 'Back to Draft', startGoal: 'Start Now', wakeManagerForGoal: 'Wake Manager', wakeManagerGoalSent: 'Project manager notified to handle empty goal',
    requestRefactor: 'Refactor Plan', refactorModalTitle: 'Ask Project Manager to Refactor Graph',
    structureReviewBtn: 'Structure Review', structureReviewSent: 'Structure review request sent to Project Manager',
    structureReviewPending: 'Pending structure review', structureReviewPendingCount: 'Pending {count}',
    structureReviewLast: 'Last review', structureReviewCleared: 'Released {count}',
    refactorPlaceholder: 'e.g. Move batch-2 voice feature ahead of splash screen, merge duplicate tasks…',
    refactorSent: 'Refactor request sent to Project Manager',
    graphEmptyTitle: 'No tasks in this project yet',
    graphEmptyDesc: 'Goal & acceptance circles are generated automatically as soon as tasks exist.',
    graphAutoTag: 'Auto-generated',
    graphAiRefineBtn: 'AI Refine Deps',
    graphSelectProject: 'Select a project to view its graph.',
    graphLegendGoal: 'Feature Goal', graphLegendGate: 'Acceptance Gate',
    progressChartTitle: 'Live Feature Progress (Synced with Official Timeline)',
    colFeature: 'Feature Goal', colStatus: 'Status', colProgress: 'Progress', colStage: 'Current Step', colActions: 'Actions',
    goalTasksTitle: 'Linked Execution Tasks', goalNoTasks: 'No execution tasks linked to this goal yet.',
    gateGoalsTitle: 'Features in This Acceptance Gate', gateNoGoals: 'No feature goals linked to this gate.',
    gatePendingLabel: 'In progress', gateReadyLabel: 'Ready to accept', gateAcceptedLabel: 'Accepted', gateRejectedLabel: 'Rejected',
    stageDoneWaitAccept: 'Done · Ready to accept', stageAccepted: 'Accepted', stageRunningNoTl: 'Running (awaiting Timeline)',
    stageReady: 'Dependencies met · Ready', stageEmpty: 'Dependencies met · No tasks linked', stageDraft: 'Draft (unfinalized)', stageFailed: 'Failed · Downstream paused',
    summaryAccepted: 'Accepted', summaryAwait: 'To Accept', summaryRunning: 'Running', summaryBlocked: 'Paused/Blocked', summaryPending: 'Pending',
    routingBtn: 'Settings', routingModalTitle: 'Task Manager Settings',
    routingManagerLabel: 'Manager Model (Global + Project)', routingManagerHint: 'Use a fast reliable model for routing/refactoring; reserve stronger tiers for execution & rework',
    routingAutoSelect: 'Allow AI to auto-select execution model per task',
    routingLadderLabel: 'Execution & Rework Escalation Ladder (weakest → strongest)',
    routingLadderHint: 'Tasks start at Tier 1 by default; rejected tasks automatically escalate to the next stronger tier on rework.',
    routingLadderSingleTier: 'With a single tier the test session runs on that same model; add one more tier to have tests run on a stronger model.',
    routingAddModel: 'Add model to ladder', routingApplyRecommended: 'Fill Recommended Working Tiers',
    routingSave: 'Save Routing', routingSaving: 'Saving…', routingTier: 'Tier',
    routingAutonomyLabel: 'Autonomy Level', routingAutonomyHint: 'Default L2: auto-answer with recommendations, auto-accept gates with a review window; safety gates always stay human, and L0 strict can be restored anytime.',
    autonomyLevelL0: 'L0 · Strict Manual (fallback)', autonomyLevelL1: 'L1 · Default on timeout', autonomyLevelL2: 'L2 · Auto Default (recommended)', autonomyLevelL3: 'L3 · Full Auto (immediate)',
    autonomyBadgePrefix: 'Autonomy',
    reworkEscalateBtn: 'Reject & Escalate', reworkPlaceholder: 'Describe issues; automatically hands off to the next stronger model…',
    nextModelHint: 'Next rework tier', modelLabel: 'Model', moveUp: 'Up', moveDown: 'Down',
    acceptancePanelTitle: 'Acceptance Panel', acceptanceGatesGroup: 'Ready Gates', acceptanceTasksGroup: 'Tasks to Accept',
    acceptanceEmpty: 'No gates or tasks awaiting acceptance.', taskGatesSectionTitle: 'Gate Acceptance', gateReadyCountLabel: 'Ready Gates',
    openInGraph: 'View in Graph', viewTaskDetail: 'View Task',
    acceptanceDoneNotice: 'Accepted', rejectionSentNotice: 'Rejected and handed off for rework',
    phaseDev: 'Developing', phaseTesting: 'Testing', testRoundLabel: 'Test Round',
    openTest: 'Test Session', openAcceptance: 'Acceptance Session',
    continueTest: 'Run 1 More Round', skipTest: 'Skip Test & Release',
    rerunAcceptance: 'Rerun Acceptance', skipAcceptance: 'Skip Auto Acceptance',
    accStateIdle: 'Idle', accStateRunning: 'Auto-Accepting', accStateReadyForHuman: 'Ready for Human', accStateRejected: 'Rejected', accStateBlocked: 'Blocked',
    manualGuideTitle: 'Manual Acceptance Guide', guideLaunch: 'Launch Everything', guideLaunching: 'Launching…', guideLaunchNone: 'This guide has no launch commands',
    guideReadingList: 'What to Read', guidePassCriteria: 'Acceptance Pass Criteria', guidePassHint: 'All criteria must hold to pass; reject with a reason if any fails',
    guideDeviceNotes: 'Devices to Connect', guideFeatures: 'Feature Checklist', guideHowToTest: 'How to Test', guideExpected: 'Expected Result',
    guideExtraToggle: 'Changed Files & Gaps', guideChangedFiles: 'Changed Files', guideNotDone: 'Not Done / Gaps',
    guideLegacyHint: 'Legacy guide format (no launch button or feature checklist). Click "Rerun Acceptance" to regenerate.',
    guideStartup: 'How to Start Acceptance', guideRunningServices: 'Pre-launched Apps / Services', guideRestartGuide: 'How to Restart if Closed', guideUserSteps: 'User Acceptance Steps',
    devTestReportsToggle: 'Show Dev / Test Execution Reports',
    routingAcceptanceLabel: 'Acceptance Session Model (Optional)', routingAcceptanceHint: 'Leave empty to follow the highest test tier (Dev + 1 tier)', routingAcceptanceAuto: 'Auto (follow test tier)',
    rerunAcceptanceNotice: 'Acceptance session restarted', skipAcceptanceNotice: 'Auto acceptance skipped; ready for manual review',
    graphLegendDev: 'Dev Running', graphLegendTest: 'Test Session', graphLegendAccepting: 'Auto-Accepting', graphLegendRework: 'Rework Loop',
    pillDev: 'Dev', pillTest: 'Test', pillRework: 'Rework', pillBreaker: 'Paused',
    pillAccepting: 'Accepting', pillGuideReady: 'Guide Ready', pillAccRejected: 'To Test', pillAccBlocked: 'Blocked',
    stageTestingNoTl: 'Test session verifying', stageAcceptingNoTl: 'Acceptance session smoke-checking', stageGuideReady: 'Manual guide ready · Awaiting review',
    chartGatesTitle: 'Live Acceptance Sessions & Gates', openManualGuide: 'Guide / Accept',
    graphModeMetro: 'Metro Map', graphModeGantt: 'Pipeline Gantt',
    ganttTreeCol: 'Goals / Tasks / Gates', ganttStageFinal: 'Final Gate',
    ganttExpandAll: 'Expand All', ganttCollapseAll: 'Collapse All', ganttStagePrefix: 'Stage',
    metroRailMain: 'Main Rail', metroRailBranch: 'Branch',
    attachSectionTitle: 'Attachments', attachCountLabel: 'Attachments',
    attachPickerTitle: 'Task attachments (optional)',
    attachDropTitle: 'Click to choose or drop images / videos here',
    attachDropHint: 'Multi-select, drag & drop, or paste · Images up to 50 MiB each · Videos and other files have no size limit; large uploads take longer',
    attachUploading: 'Uploading…', attachUploadingBlocked: 'Attachments are still uploading; wait until they finish before submitting',
    attachDone: 'Done', attachFailed: 'Upload failed', attachRetry: 'Retry', attachRemove: 'Remove',
    attachLimitReached: 'At most 20 attachments; extra files were ignored',
    attachImageTooLarge: 'Image exceeds the 50 MiB limit and cannot be uploaded',
    attachUnsupportedImage: 'Only PNG / JPEG / WebP / GIF images are supported',
    attachLargeVideoHint: 'Large videos (≥ 50 MiB) are stored as file attachments: the model only gets a read-only path and cannot view frames directly.',
    attachVideoPlaybackHint: 'Inline playback depends on browser codec support (mp4/H.264 and webm work best); download if it cannot play.',
    attachDownload: 'Download', attachLightboxLabel: 'View full image', attachImageAlt: 'Task attachment image',
    viewAcceptance: 'Acceptance & Merge',
    masterOwner: 'Owner Session', masterRollover: 'Silent Rollover', masterStructureReview: 'Structure Review',
    modeCycleHint: 'Click to cycle mode (Auto by time / Locked Manual / Locked Auto)',
    pendingDecisionsTitle: 'Pending Decisions', pendingDecisionsEmpty: 'No pending decisions',
    decColQuestion: 'Question', decColPurpose: 'Why this matters', decColDefault: 'AI Default', decColAnswer: 'Your Decision',
    decConfirmAll: 'Confirm All Defaults', decSubmitWake: 'Submit & Wake Owner',
    batchTriggerBtn: 'Trigger Batch AI Acceptance', batchSlotsTitle: '4-Slot Batched AI Acceptance',
    humanChecklistTitle: 'Human Acceptance Checklist', humanCheckoffBtn: '☑ OK, Feature Complete',
    humanRejectBtn: 'Reject to dev-tk', lockedDoneBadge: 'Locked Done', createReworkBtn: 'Create Rework',
    wtUnmergedTitle: 'Unmerged Worktree Branches (0 Auto-Merge)', wtPreviewBtn: 'Preview Conflicts & Diff',
    wtMergeBtn: 'Merge & Cleanup Branch/Worktree', wtCleanBadge: 'Clean merge', wtConflictBadge: 'Conflicts detected',
    readerFontLabel: 'Interface Font Size', readerFontHint: 'Default 20px across the task manager; switch all areas to 24px / 28px (applies immediately).',
    pauseSourceUser: 'Paused by user', pauseSourceManager: 'Paused by owner', pauseSourceEngine: 'Paused by safety gate/engine',
    autoPausedBanner: '{n} task(s) auto-paused; confirm whether to resume', autoPausedView: 'View paused tasks',
    autoPausedTag: 'Auto-paused', pauseReasonLabel: 'Pause reason', pauseSourceLabel: 'Paused by',
    pauseSourceUnknown: 'Auto-paused (legacy record)',
    stuckTitle: 'Blocking Stuck Alert',
    alertCenterTitle: 'Task Alerts', alertUrgent: 'Urgent', alertAttention: 'Attention', alertInfo: 'Info',
    alertUnreadUnit: 'pending', alertAck: 'Got it', alertAckAll: 'Ack all', alertSnooze: 'Snooze 30m',
    alertSnoozed: 'Snoozed', alertSnoozedRemain: 'Snoozed, reminds in {n}m', alertAcked: 'Acked', alertResolved: 'Auto-resolved',
    taskbarAlerts: 'Pending alerts', taskbarAlertsUrgent: 'urgent',
    needsAttentionLabel: 'Needs attention', attentionBannerPrefix: 'Needs attention: ', attentionDefaultReason: 'Needs human attention',
    riskNotesTitle: 'Risk Notes', assumptionsTitle: 'Auto-Decision Assumptions',
    nextRetryLabel: 'Next auto retry', retryBudgetLabel: 'Retry budget used', escalationLabel: 'Escalated',
    decisionAuditTitle: 'Auto Decision Audit Log', auditActorLabel: 'Actor',
    answerSourceUser: 'Human answer', answerSourceRecommendation: 'Auto: recommendation', answerSourceDefault: 'Auto: default', answerSourceTimeoutDefault: 'Auto: timeout default',
    overrideAnswerBtn: 'Override auto answer', overrideFromLabel: 'overridden from', safetyGateLabel: 'Safety gate', defaultAnswerLabel: 'Default answer',
    autoDecisionReviewable: 'Auto-decided (reviewable)', pendingHumanTag: 'Awaiting human',
    gateSafetySensitive: 'Safety gate · no auto accept', gateManualAccept: 'Manual acceptance only', gateAutoAcceptedTag: 'Auto-accepted',
    gateReviewWindow: 'Review window: {min} min left', gateReviewWindowExpired: 'Review window closed (manual rejection still overrides)',
    gateRiskNotesTitle: 'Gate risk notes',
  },
}

export function resolveLocaleId(snapshot: LocaleSnapshot | undefined): LocaleId {
  const raw = (snapshot?.active ?? snapshot?.id ?? '').toLowerCase()
  return raw.startsWith('en') ? 'en' : 'zh'
}
export function lookupTranslation(locale: LocaleId, key: string): string {
  return DICTS[locale]?.[key] ?? DICTS.zh[key] ?? key
}
export function statusLabel(t: Translate, status: Status): string {
  return t(`status${status.charAt(0).toUpperCase()}${status.slice(1)}`)
}

/// A paused task needs the user's decision when it was not manually paused by them.
/// Legacy rows have no pauseSource: treat a persisted pauseReason (other than the old
/// manual placeholder) as an automatic pause so the notice still reaches the user.
export function isAutoPausedTask(task: TaskRecord): boolean {
  if (task.status !== 'paused') return false
  if (task.pauseSource === 'user') return false
  if (task.pauseSource === 'manager' || task.pauseSource === 'engine') return true
  const reason = (task.pauseReason ?? '').trim()
  if (!reason) return false
  return reason !== '用户手动暂停'
}

// --- Sidebar Session Classification & Done Persistence (dsh-sidebar-taskbar parity) ---
export const EMPTY_DONE: SidebarDoneState = { shown: [], unread: [] }
/** Rust core rejects (400) any sidebar-done array over MAX_SIDEBAR_IDS, so the client caps before saving. */
export const SIDEBAR_DONE_LIMIT = 500
export type SidebarGroupKind = 'waiting' | 'running' | 'done'
export interface SidebarRow {
  id: SessionId; title: string; taskTitle?: string; failed?: boolean; active?: boolean
}
export interface SidebarGroups { waiting: SidebarRow[]; running: SidebarRow[]; done: SidebarRow[] }

export function isSubagentSession(session: SessionSummary): boolean {
  return session.origin === 'subagent'
}
/** 任务台三个 preset（同 rust/src/models.rs 的 GLOBAL/PROJECT/EXEC_PRESET）：这些会话只在任务台面板里看，不进会话任务栏。 */
export const TASK_MANAGER_PRESETS: readonly string[] = ['task-console-global', 'task-console-project', 'task-exec']
export function isTaskManagerSession(session: SessionSummary): boolean {
  const preset = session.projectionValues?.agentPreset
  return typeof preset === 'string' && TASK_MANAGER_PRESETS.includes(preset)
}
function rootOf(list: SessionListState, start: SessionSummary): SessionId | undefined {
  const visited = new Set<SessionId>()
  let cur: SessionSummary | undefined = start
  while (cur !== undefined && isSubagentSession(cur)) {
    const parent: SessionSummary | undefined = cur.parentId === undefined ? undefined : list.byId[cur.parentId]
    if (parent === undefined || visited.has(cur.id)) return undefined
    visited.add(cur.id)
    cur = parent
  }
  // A task console session owns no taskbar row, so its subagent lineage folds into nothing either.
  return cur !== undefined && isTaskManagerSession(cur) ? undefined : cur?.id
}
export function runningRoots(list: SessionListState, status: SessionStatusSnapshot): ReadonlySet<SessionId> {
  const out = new Set<SessionId>()
  for (const row of Object.values(list.byId)) {
    if (row === undefined || isTaskManagerSession(row) || (status.get(row.id)?.running ?? row.running) !== true) continue
    const root = isSubagentSession(row) ? rootOf(list, row) : row.id
    if (root !== undefined) out.add(root)
  }
  return out
}
export function waitingRoots(list: SessionListState, status: SessionStatusSnapshot): ReadonlySet<SessionId> {
  const out = new Set<SessionId>()
  for (const row of Object.values(list.byId)) {
    if (row === undefined || isTaskManagerSession(row) || status.get(row.id)?.pendingInteraction === undefined) continue
    const root = isSubagentSession(row) ? rootOf(list, row) : row.id
    if (root !== undefined) out.add(root)
  }
  return out
}
export function buildSessionTaskMap(tasks: readonly TaskRecord[]): Map<SessionId, string> {
  const sorted = [...tasks].sort((a, b) => b.updatedAt - a.updatedAt)
  const map = new Map<SessionId, string>()
  for (const t of sorted) { if (t.execSessionId && !map.has(t.execSessionId)) map.set(t.execSessionId, t.title) }
  for (const t of sorted) { if (t.testSessionId && !map.has(t.testSessionId)) map.set(t.testSessionId, `测试 · ${t.title}`) }
  for (const t of sorted) { if (t.projectSessionId && !map.has(t.projectSessionId)) map.set(t.projectSessionId, t.title) }
  for (const t of sorted) { if (t.globalSessionId && !map.has(t.globalSessionId)) map.set(t.globalSessionId, t.title) }
  return map
}
export function classifySidebarSessions(
  list: SessionListState, status: SessionStatusSnapshot, finished: ReadonlySet<SessionId>,
  taskTitles?: ReadonlyMap<SessionId, string>,
): SidebarGroups {
  const waiting: SidebarRow[] = []; const running: SidebarRow[] = []; const done: SidebarRow[] = []
  const busy = runningRoots(list, status); const pending = waitingRoots(list, status)
  for (const id of list.ids) {
    const s = list.byId[id]
    if (s === undefined || isSubagentSession(s) || isTaskManagerSession(s)) continue
    const facts = status.get(id)
    const taskTitle = taskTitles?.get(id)
    const row: SidebarRow = {
      id, title: s.displayTitle,
      ...(taskTitle ? { taskTitle } : {}),
      ...((s.retainedBy.mainView ?? 0) > 0 ? { active: true } : {}),
    }
    if (pending.has(id)) waiting.push(row)
    else if (busy.has(id)) running.push(row)
    else if (finished.has(id)) done.push(facts?.completionFailed === true ? { ...row, failed: true } : row)
  }
  const sortRows = (rows: SidebarRow[], newest: boolean): SidebarRow[] =>
    [...rows].sort((a, b) => { const d = (list.byId[a.id]?.updatedAt ?? 0) - (list.byId[b.id]?.updatedAt ?? 0); return newest ? -d : d })
  return { waiting: sortRows(waiting, false), running: sortRows(running, false), done: sortRows(done, true) }
}
export function recordRunning(list: SessionListState, status: SessionStatusSnapshot, seenRunning: Set<SessionId>): void {
  if (list.phase === 'ready') {
    const listed = new Set(list.ids)
    for (const id of [...seenRunning]) {
      const s = list.byId[id]
      if (!listed.has(id) || s === undefined || isSubagentSession(s) || isTaskManagerSession(s)) seenRunning.delete(id)
    }
  }
  for (const id of runningRoots(list, status)) seenRunning.add(id)
}
export function reduceDone(
  state: SidebarDoneState, list: SessionListState, status: SessionStatusSnapshot,
  seenRunning: Set<SessionId> = new Set(),
): SidebarDoneState {
  if (list.phase !== 'ready') return state
  const shown = new Set(state.shown); const announced = new Set(state.unread)
  const running = runningRoots(list, status); const waiting = waitingRoots(list, status)
  const listed = new Set(list.ids)
  for (const id of [...seenRunning]) { if (!listed.has(id) || list.byId[id] === undefined) seenRunning.delete(id) }
  for (const id of list.ids) {
    const s = list.byId[id]
    if (s === undefined || isSubagentSession(s) || isTaskManagerSession(s)) { shown.delete(id); announced.delete(id); seenRunning.delete(id); continue }
    if (running.has(id)) { shown.delete(id); announced.delete(id); seenRunning.add(id); continue }
    if (waiting.has(id)) continue
    const facts = status.get(id)
    if (announced.has(id)) { seenRunning.delete(id); continue }
    // Check seenRunning before bailing on missing status: idle main-view sessions drop their status entry.
    const wasRunning = seenRunning.has(id)
    if (!wasRunning && facts === undefined) continue
    if (wasRunning || facts?.completionUnread === true) { shown.add(id); announced.add(id); seenRunning.delete(id) }
  }
  const announcedIds = list.ids.filter((id) => announced.has(id))
  let unread = announcedIds
  if (announcedIds.length > SIDEBAR_DONE_LIMIT) {
    const keep = new Set(announcedIds.filter((id) => shown.has(id)).slice(0, SIDEBAR_DONE_LIMIT))
    const rest = announcedIds.filter((id) => !keep.has(id))
      .sort((a, b) => (list.byId[b]?.updatedAt ?? 0) - (list.byId[a]?.updatedAt ?? 0))
    for (const id of rest) { if (keep.size >= SIDEBAR_DONE_LIMIT) break; keep.add(id) }
    unread = announcedIds.filter((id) => keep.has(id))
  }
  const next: SidebarDoneState = { shown: unread.filter((id) => shown.has(id)), unread }
  return sameDone(state, next) ? state : next
}
export function dismissDone(state: SidebarDoneState, id: SessionId): SidebarDoneState {
  return state.shown.includes(id) ? { shown: state.shown.filter((x) => x !== id), unread: state.unread } : state
}
export function dismissAllDone(state: SidebarDoneState): SidebarDoneState {
  return state.shown.length === 0 ? state : { shown: [], unread: state.unread }
}
const sameIds = (a: readonly string[], b: readonly string[]): boolean => {
  const sa = new Set(a); const sb = new Set(b)
  return sa.size === sb.size && [...sa].every((x) => sb.has(x))
}
export function sameDone(a: SidebarDoneState, b: SidebarDoneState): boolean {
  return sameIds(a.shown, b.shown) && sameIds(a.unread, b.unread)
}
export function parseDoneState(value: unknown): SidebarDoneState | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const rec = value as Record<string, unknown>
  const okArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')
  return okArr(rec.shown) && okArr(rec.unread) ? { shown: rec.shown, unread: rec.unread } : undefined
}
export async function loadSidebarDone(): Promise<SidebarDoneState> {
  const res = await fetch(SIDEBAR_DONE_PATH, { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`sidebar-done read failed (${res.status})`)
  const parsed = parseDoneState(await res.json() as unknown)
  if (parsed === undefined) throw new Error('malformed sidebar-done payload')
  return parsed
}
export async function saveSidebarDone(state: SidebarDoneState): Promise<void> {
  const res = await fetch(SIDEBAR_DONE_PATH, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(state),
  })
  if (!res.ok) throw new Error(`sidebar-done write failed (${res.status})`)
}
export interface SaveQueue {
  enqueue(state: SidebarDoneState, onSaved?: (s: SidebarDoneState) => void, onError?: (err: unknown) => void): void
  cancel(): void
}
export function createSaveQueue(writer: (s: SidebarDoneState) => Promise<void> = saveSidebarDone): SaveQueue {
  let inFlight = false; let cancelled = false
  let pending: { state: SidebarDoneState; onSaved?: (s: SidebarDoneState) => void; onError?: (e: unknown) => void } | undefined
  const drain = async (): Promise<void> => {
    if (inFlight) return; inFlight = true
    try {
      while (!cancelled && pending !== undefined) {
        const next = pending; pending = undefined
        try { await writer(next.state); if (!cancelled) next.onSaved?.(next.state) }
        catch (err) { if (!cancelled) next.onError?.(err) }
      }
    } finally { inFlight = false }
  }
  return {
    enqueue(state, onSaved, onError) { if (!cancelled) { pending = { state, onSaved, onError }; void drain() } },
    cancel() { cancelled = true; pending = undefined },
  }
}

// --- Shared Task-Title Store (links TaskPanel -> SidebarBar without polling duplication) ---
let sharedTaskTitles: ReadonlyMap<SessionId, string> = new Map()
const taskTitleListeners = new Set<() => void>()
export function publishTasks(tasks: readonly TaskRecord[]): void {
  sharedTaskTitles = buildSessionTaskMap(tasks)
  for (const cb of taskTitleListeners) cb()
}
export function getSharedTaskTitles(): ReadonlyMap<SessionId, string> { return sharedTaskTitles }
export function subscribeSharedTaskTitles(cb: () => void): () => void {
  taskTitleListeners.add(cb); return () => { taskTitleListeners.delete(cb) }
}
const sidebarAckListeners = new Set<(sessionId: SessionId) => void>()
export function notifySidebarAck(sessionId: SessionId): void {
  for (const cb of sidebarAckListeners) cb(sessionId)
}
export function subscribeSidebarAck(cb: (sessionId: SessionId) => void): () => void {
  sidebarAckListeners.add(cb); return () => { sidebarAckListeners.delete(cb) }
}
export function resetSharedTaskTitles(): void { sharedTaskTitles = new Map(); taskTitleListeners.clear(); sidebarAckListeners.clear() }

// --- Shared Alert Counts Store (links TaskPanel -> SidebarBar unread badge) ---
export const EMPTY_ALERT_COUNTS: AlertCounts = { urgent: 0, attention: 0, info: 0, unread: 0, total: 0 }
/** A snoozed alert stays listed but leaves the unread badge until its snooze expires. */
export function isAlertSnoozed(a: Pick<Alert, 'snoozedUntil'>, now: number = Date.now()): boolean {
  return a.snoozedUntil !== undefined && a.snoozedUntil > now
}
export function countActiveAlerts(alerts: readonly Alert[], now: number = Date.now()): AlertCounts {
  const counts: AlertCounts = { urgent: 0, attention: 0, info: 0, unread: 0, total: 0 }
  for (const a of alerts) {
    counts.total += 1
    if (!a.active || isAlertSnoozed(a, now)) continue
    counts.unread += 1
    if (a.severity === 'urgent') counts.urgent += 1
    else if (a.severity === 'attention') counts.attention += 1
    else counts.info += 1
  }
  return counts
}
let sharedAlertCounts: AlertCounts = EMPTY_ALERT_COUNTS
const alertCountListeners = new Set<() => void>()
export function publishAlerts(alerts: readonly Alert[], now: number = Date.now()): void {
  sharedAlertCounts = countActiveAlerts(alerts, now)
  for (const cb of alertCountListeners) cb()
}
export function getSharedAlertCounts(): AlertCounts { return sharedAlertCounts }
export function subscribeSharedAlertCounts(cb: () => void): () => void {
  alertCountListeners.add(cb); return () => { alertCountListeners.delete(cb) }
}
export function resetSharedAlerts(): void { sharedAlertCounts = EMPTY_ALERT_COUNTS; alertCountListeners.clear() }

// --- Task Filtering, PollGuard, and API Helpers ---
export function openQuestions(task: Pick<TaskRecord, 'questions'>): TaskQuestion[] {
  return (task.questions ?? []).filter((q) => q.answer === undefined)
}
export function isNeedsAttention(task: Pick<TaskRecord, 'needsAttention'>): boolean {
  return task.needsAttention === true
}
export function questionDefaultAnswer(q: Pick<TaskQuestion, 'recommendation' | 'defaultAnswer' | 'options'>): string | undefined {
  const rec = q.recommendation?.trim()
  if (rec) return rec
  const def = q.defaultAnswer?.trim()
  if (def) return def
  return q.options?.find((o) => o.isDefault)?.label?.trim()
}
export function questionAnswerSource(q: Pick<TaskQuestion, 'answer'>): AnswerSource | undefined {
  return q.answer === undefined ? undefined : (q.answer.source ?? 'user')
}
export function isAutoAnsweredQuestion(q: Pick<TaskQuestion, 'answer'>): boolean {
  const src = questionAnswerSource(q)
  return src !== undefined && src !== 'user'
}
export function answerSourceLabel(t: Translate, source: AnswerSource | undefined): string {
  if (source === 'recommendation') return t('answerSourceRecommendation')
  if (source === 'default') return t('answerSourceDefault')
  if (source === 'timeout-default') return t('answerSourceTimeoutDefault')
  return t('answerSourceUser')
}
export const AUTO_DECISION_SOURCES: readonly string[] = ['auto', 'auto-risk', 'timeout-default']
export function isAutoDecisionSource(source: string | undefined): boolean {
  return source !== undefined && AUTO_DECISION_SOURCES.includes(source)
}
export function gateGoalDecision(gate: Pick<AcceptanceGate, 'decisions'>, goalId: string): GateDecision | undefined {
  return gate.decisions[goalId]
}
export function isGateGoalAutoAccepted(gate: Pick<AcceptanceGate, 'decisions'>, goalId: string): boolean {
  return isAutoDecisionSource(gate.decisions[goalId]?.source)
}
export function gateReviewWindowRemainingMs(gate: Pick<AcceptanceGate, 'reviewWindowUntil'>, now = Date.now()): number | undefined {
  return gate.reviewWindowUntil === undefined ? undefined : gate.reviewWindowUntil - now
}
export function gateReviewWindowLabel(t: Translate, gate: Pick<AcceptanceGate, 'reviewWindowUntil'>, now = Date.now()): string | undefined {
  const left = gateReviewWindowRemainingMs(gate, now)
  if (left === undefined) return undefined
  if (left <= 0) return t('gateReviewWindowExpired')
  return t('gateReviewWindow').replace('{min}', String(Math.max(1, Math.ceil(left / 60_000))))
}
export function isWaitingReply(task: Pick<TaskRecord, 'status' | 'questions'>): boolean {
  return task.status === 'waiting' || openQuestions(task).length > 0
}
export function isUnreadDone(task: Pick<TaskRecord, 'status' | 'acknowledged'>): boolean {
  return task.status === 'done' && !task.acknowledged
}
const EMPTY_READY_GOALS: ReadonlySet<string> = new Set()
const GATE_STATE_ORDER: Record<GateGoalState, number> = { ready: 0, rejected: 1, pending: 2, accepted: 3 }

function readyGoalKey(project: string, goalId: string): string {
  return `${project}\0${goalId}`
}

/** True only after AI acceptance passes (ready-for-human) or gate explicitly skips AI acceptance. */
export function isGateReadyForHuman(gate: Pick<AcceptanceGate, 'acceptanceState' | 'skipAcceptance'>): boolean {
  return gate.skipAcceptance === true || gate.acceptanceState === 'ready-for-human'
}

function evaluateGateGoalState(
  gate: AcceptanceGate, goalId: string, goalTasks: readonly TaskRecord[],
): { state: GateGoalState; decisionNote?: string } {
  const dec = gate.decisions[goalId]
  const done = goalTasks.length > 0 && goalTasks.every((t) => t.status === 'done')
  if (dec?.verdict === 'accepted' && done) return { state: 'accepted', ...(dec.note ? { decisionNote: dec.note } : {}) }
  if (dec?.verdict === 'rejected') return { state: 'rejected', ...(dec.note ? { decisionNote: dec.note } : {}) }
  if (done && isGateReadyForHuman(gate)) return { state: 'ready' }
  return { state: 'pending' }
}

export function collectPendingAcceptanceGates(
  tasks: readonly TaskRecord[], graphs: readonly ProjectGraph[] = [], project = '',
): PendingAcceptanceGate[] {
  const out: PendingAcceptanceGate[] = []
  for (const graph of graphs) {
    if (project !== '' && graph.project !== project) continue
    const projTasks = tasks.filter((t) => t.project === graph.project || t.directory === graph.project)
    const goalMap = new Map(graph.goals.map((g) => [g.id, g]))
    const sortedGates = [...graph.gates].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    for (const gate of sortedGates) {
      const readyGoalIds: string[] = []
      const acceptedGoalIds: string[] = []
      const rejectedGoalIds: string[] = []
      const pendingGoalIds: string[] = []
      const goals: AcceptanceGateGoalItem[] = []
      for (const gid of gate.goalIds) {
        const goalTasks = projTasks.filter((t) => t.goalId === gid).sort((a, b) => b.updatedAt - a.updatedAt)
        const { state, decisionNote } = evaluateGateGoalState(gate, gid, goalTasks)
        if (state === 'ready') readyGoalIds.push(gid)
        else if (state === 'accepted') acceptedGoalIds.push(gid)
        else if (state === 'rejected') rejectedGoalIds.push(gid)
        else pendingGoalIds.push(gid)
        const goalNode = goalMap.get(gid)
        const primaryTask = goalTasks.find((x) => x.execSessionId) ?? goalTasks[0]
        goals.push({
          goalId: gid,
          goalTitle: goalNode?.title ?? gid,
          ...(goalNode?.batch ? { batch: goalNode.batch } : {}),
          state,
          ...(decisionNote ? { decisionNote } : {}),
          tasks: goalTasks,
          ...(primaryTask?.execSessionId ? { primaryExecSessionId: primaryTask.execSessionId } : {}),
          ...(primaryTask?.model ? { primaryModel: primaryTask.model } : {}),
        })
      }
      if (readyGoalIds.length === 0) continue
      goals.sort((a, b) => GATE_STATE_ORDER[a.state] - GATE_STATE_ORDER[b.state])
      out.push({
        key: `${graph.project}::${gate.id}`,
        project: graph.project,
        gate,
        goals,
        readyGoalIds,
        acceptedGoalIds,
        rejectedGoalIds,
        pendingGoalIds,
      })
    }
  }
  return out
}

export function readyGoalKeysFromGraphs(
  tasks: readonly TaskRecord[], graphs: readonly ProjectGraph[] = [],
): ReadonlySet<string> {
  if (graphs.length === 0) return EMPTY_READY_GOALS
  const keys = new Set<string>()
  for (const item of collectPendingAcceptanceGates(tasks, graphs)) {
    for (const gid of item.readyGoalIds) keys.add(readyGoalKey(item.project, gid))
  }
  return keys
}

export function gatedGoalKeysFromGraphs(graphs: readonly ProjectGraph[] = []): ReadonlySet<string> {
  if (graphs.length === 0) return EMPTY_READY_GOALS
  const keys = new Set<string>()
  for (const graph of graphs) {
    for (const gate of graph.gates) {
      for (const gid of gate.goalIds) keys.add(readyGoalKey(graph.project, gid))
    }
  }
  return keys
}

export function linkedGatesForTask(
  task: TaskRecord, tasks: readonly TaskRecord[], graphs: readonly ProjectGraph[] = [],
): TaskGateLink[] {
  if (!task.goalId || graphs.length === 0) return []
  const proj = task.project || task.directory
  const graph = graphs.find((g) => g.project === proj || g.project === task.directory)
  if (!graph) return []
  const goalTasks = tasks.filter((t) => (t.project === graph.project || t.directory === graph.project) && t.goalId === task.goalId)
  const goalTitle = graph.goals.find((g) => g.id === task.goalId)?.title ?? task.goalId
  const out: TaskGateLink[] = []
  for (const gate of [...graph.gates].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))) {
    if (!gate.goalIds.includes(task.goalId)) continue
    const { state, decisionNote } = evaluateGateGoalState(gate, task.goalId, goalTasks)
    out.push({
      key: `${graph.project}::${gate.id}`,
      project: graph.project,
      gate,
      goalId: task.goalId,
      goalTitle,
      state,
      ...(decisionNote ? { decisionNote } : {}),
    })
  }
  return out.sort((a, b) => GATE_STATE_ORDER[a.state] - GATE_STATE_ORDER[b.state])
}

export function isAwaitingAcceptance(
  task: Pick<TaskRecord, 'status' | 'acknowledged'> & Partial<Pick<TaskRecord, 'project' | 'directory' | 'goalId'>>,
  readyGoalKeys?: ReadonlySet<string>,
  gatedGoalKeys?: ReadonlySet<string>,
): boolean {
  if (task.status !== 'done') return false
  const proj = task.project || task.directory || ''
  // Tasks governed by an acceptance gate wait for AI acceptance to finish (ready-for-human) instead of raw !acknowledged.
  if (task.goalId && gatedGoalKeys && gatedGoalKeys.size > 0) {
    const key = readyGoalKey(proj, task.goalId)
    if (gatedGoalKeys.has(key)) return Boolean(readyGoalKeys && readyGoalKeys.has(key))
  }
  if (!task.acknowledged) return true
  if (!readyGoalKeys || readyGoalKeys.size === 0 || !task.goalId) return false
  return readyGoalKeys.has(readyGoalKey(proj, task.goalId))
}
export function filterTasks(
  tasks: readonly TaskRecord[], opts: { status?: FilterTab; project?: string; graphs?: readonly ProjectGraph[] } = {},
): { filtered: TaskRecord[]; counts: Record<FilterTab, number>; readyGoalKeys: ReadonlySet<string>; gatedGoalKeys: ReadonlySet<string> } {
  const proj = opts.project ?? ''
  const scoped = (proj === '' ? [...tasks] : tasks.filter((t) => t.project === proj || t.directory === proj))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const readyGoalKeys = opts.graphs && opts.graphs.length > 0 ? readyGoalKeysFromGraphs(tasks, opts.graphs) : EMPTY_READY_GOALS
  const gatedGoalKeys = opts.graphs && opts.graphs.length > 0 ? gatedGoalKeysFromGraphs(opts.graphs) : EMPTY_READY_GOALS
  const counts: Record<FilterTab, number> = {
    all: scoped.length, queued: 0, running: 0, waiting: 0, awaitingAcceptance: 0, needsAttention: 0, paused: 0, done: 0, failed: 0,
  }
  for (const t of scoped) {
    if (t.status !== 'waiting') counts[t.status] += 1
    if (isWaitingReply(t)) counts.waiting += 1
    if (isAwaitingAcceptance(t, readyGoalKeys, gatedGoalKeys)) counts.awaitingAcceptance += 1
    if (isNeedsAttention(t)) counts.needsAttention += 1
  }
  const tab = opts.status ?? 'all'
  const filtered = tab === 'all'
    ? scoped
    : tab === 'waiting'
      ? scoped.filter((t) => isWaitingReply(t))
      : tab === 'awaitingAcceptance'
        ? scoped.filter((t) => isAwaitingAcceptance(t, readyGoalKeys, gatedGoalKeys))
        : tab === 'needsAttention'
          ? scoped.filter(isNeedsAttention)
          : scoped.filter((t) => t.status === tab)
  return { filtered, counts, readyGoalKeys, gatedGoalKeys }
}
export function shortModelName(route: string): string {
  const trimmed = route.trim()
  const idx = trimmed.indexOf('/')
  if (idx < 0) return trimmed
  const rest = trimmed.slice(idx + 1)
  const slash = rest.lastIndexOf('/')
  return slash >= 0 ? rest.slice(slash + 1) : rest
}
export function nextEscalatedModel(task: Pick<TaskRecord, 'model' | 'escalationIndex'>, ladder: readonly string[]): string | undefined {
  if (ladder.length === 0) return undefined
  const curIdx = task.model ? ladder.indexOf(task.model) : -1
  const baseIdx = curIdx >= 0 ? curIdx : (task.escalationIndex ?? 0)
  return ladder[Math.min(Math.max(baseIdx + 1, 0), ladder.length - 1)]
}
export function shortPath(p: string): string {
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
  return parts.length <= 2 ? (parts.join('/') || p) : parts.slice(-2).join('/')
}
export const ATTACHMENT_UPLOAD_PATH = `${API_BASE}/attachments/upload`
export const ATTACHMENT_READ_PATH = `${API_BASE}/attachment`
export const MAX_TASK_ATTACHMENTS = 20
export const IMAGE_ATTACHMENT_MEDIA_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
export const VIDEO_ATTACHMENT_EXTENSIONS: readonly string[] = ['.mp4', '.webm', '.m4v', '.mov', '.mkv', '.avi', '.ogv']
export const LARGE_VIDEO_BYTES = 50 * 1024 * 1024
export function attachmentKindForFile(file: { readonly type?: string; readonly name?: string }): 'image' | 'file' {
  const mediaType = (file.type ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
  return IMAGE_ATTACHMENT_MEDIA_TYPES.includes(mediaType) ? 'image' : 'file'
}
export function isVideoFileName(name: string): boolean {
  const lower = name.trim().toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 && VIDEO_ATTACHMENT_EXTENSIONS.includes(lower.slice(dot))
}
export function attachmentReadUrl(taskId: string, attachmentId: string): string {
  return `${ATTACHMENT_READ_PATH}?taskId=${encodeURIComponent(taskId)}&id=${encodeURIComponent(attachmentId)}`
}
export function attachmentUploadUrl(name: string, kind: 'image' | 'file'): string {
  return `${ATTACHMENT_UPLOAD_PATH}?name=${encodeURIComponent(name)}&kind=${kind}`
}
export function attachmentDisplayName(attachment: TaskAttachment): string {
  if (attachment.kind === 'image') return attachment.attachment.name?.trim() || attachment.attachment.attachmentId
  return attachment.attachment.name
}
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1 }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}
export function formatRelativeTime(ts: number, locale: LocaleId, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const ms = ts < 1e12 ? ts * 1000 : ts
  const diffSec = Math.round((ms - now) / 1000)
  const abs = Math.abs(diffSec)
  const rtf = new Intl.RelativeTimeFormat(locale === 'en' ? 'en' : 'zh-CN', { numeric: 'auto' })
  if (abs < 60) return rtf.format(0, 'second')
  if (abs < 3600) return rtf.format(Math.trunc(diffSec / 60), 'minute')
  if (abs < 86400) return rtf.format(Math.trunc(diffSec / 3600), 'hour')
  return rtf.format(Math.trunc(diffSec / 86400), 'day')
}
export class ApiError extends Error {
  readonly status: number; readonly code?: string
  constructor(status: number, message: string, code?: string) { super(message); this.status = status; this.code = code }
}
export function parseApiError(status: number, payload: unknown): ApiError {
  if (typeof payload === 'object' && payload !== null) {
    const r = payload as Record<string, unknown>
    const code = typeof r.code === 'string' ? r.code : undefined
    const msg = typeof r.error === 'string' ? r.error : typeof r.message === 'string' ? r.message : `HTTP ${status}`
    return new ApiError(status, msg, code)
  }
  return new ApiError(status, typeof payload === 'string' && payload ? payload : `HTTP ${status}`)
}
export async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: init.body !== undefined ? { 'content-type': 'application/json', ...(init.headers ?? {}) } : init.headers,
  })
  const text = await res.text()
  let parsed: unknown = undefined
  if (text) { try { parsed = JSON.parse(text) as unknown } catch { parsed = text } }
  if (!res.ok) throw parseApiError(res.status, parsed)
  return parsed as T
}
export interface PollGuard {
  begin(): { seq: number; controller: AbortController }; invalidate(): number; isCurrent(seq: number, signal: AbortSignal): boolean
}
export function createPollGuard(): PollGuard {
  let seq = 0; let active: AbortController | null = null
  return {
    begin() { seq += 1; active?.abort(); active = new AbortController(); return { seq, controller: active } },
    invalidate() { seq += 1; active?.abort(); active = null; return seq },
    isCurrent(token, signal) { return token === seq && !signal.aborted },
  }
}

// --- Safe Markdown Block & Inline AST Parser (ZERO dangerouslySetInnerHTML) ---
export type MdInline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'link'; text: string; href: string }
export type MdBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; inlines: MdInline[] }
  | { type: 'code'; lang?: string; code: string }
  | { type: 'ul'; items: MdInline[][] }
  | { type: 'ol'; items: MdInline[][] }
  | { type: 'table'; headers: MdInline[][]; rows: MdInline[][][] }
  | { type: 'paragraph'; inlines: MdInline[] }

export function isSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '' || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith('//')) return null
  try {
    const url = new URL(trimmed)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}
export function parseInline(text: string): MdInline[] {
  const out: MdInline[] = []
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g
  let last = 0; let m: RegExpExecArray | null
  const pushText = (s: string): void => {
    if (!s) return
    const prev = out[out.length - 1]
    if (prev?.type === 'text') prev.text += s
    else out.push({ type: 'text', text: s })
  }
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) pushText(text.slice(last, m.index))
    if (m[1] !== undefined) out.push({ type: 'code', text: m[1] })
    else if (m[2] !== undefined) out.push({ type: 'bold', text: m[2] })
    else if (m[3] !== undefined && m[4] !== undefined) {
      const href = isSafeHttpUrl(m[4])
      if (href !== null) out.push({ type: 'link', text: m[3], href })
      else pushText(m[3])
    }
    last = re.lastIndex
  }
  if (last < text.length) pushText(text.slice(last))
  return out.length > 0 ? out : [{ type: 'text', text }]
}
function splitTableCells(line: string): string[] {
  const trimmed = line.trim()
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  return inner.split('|').map((c) => c.trim())
}
function isTableSeparator(line: string): boolean {
  if (!line.includes('-')) return false
  const cells = splitTableCells(line)
  return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c))
}
function isTableStart(lines: readonly string[], idx: number): boolean {
  const cur = lines[idx]
  const next = lines[idx + 1]
  if (cur === undefined || next === undefined) return false
  return cur.includes('|') && isTableSeparator(next)
}
export function parseMarkdown(source: string): MdBlock[] {
  const src = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MdBlock[] = []
  let i = 0
  while (i < src.length) {
    const line = src[i]!
    if (line.trim() === '') { i += 1; continue }
    if (isTableStart(src, i)) {
      const headers = splitTableCells(line).map((c) => parseInline(c))
      const colCount = headers.length
      i += 2
      const rows: MdInline[][][] = []
      while (i < src.length && src[i]!.trim() !== '' && src[i]!.includes('|')) {
        const rawCells = splitTableCells(src[i]!)
        const padded = Array.from({ length: colCount }, (_, ci) => parseInline(rawCells[ci] ?? ''))
        rows.push(padded)
        i += 1
      }
      blocks.push({ type: 'table', headers, rows })
      continue
    }
    const fence = /^```([a-zA-Z0-9_-]*)/.exec(line.trim())
    if (fence !== null) {
      const lang = fence[1] || undefined; const code: string[] = []; i += 1
      while (i < src.length && !src[i]!.trim().startsWith('```')) { code.push(src[i]!); i += 1 }
      if (i < src.length) i += 1
      blocks.push({ type: 'code', ...(lang ? { lang } : {}), code: code.join('\n') })
      continue
    }
    const hd = /^(#{1,4})\s+(.+)$/.exec(line.trim())
    if (hd !== null) {
      blocks.push({ type: 'heading', level: hd[1]!.length as 1 | 2 | 3 | 4, inlines: parseInline(hd[2]!) })
      i += 1; continue
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: MdInline[][] = []
      while (i < src.length && /^\s*[-*+]\s+/.test(src[i]!)) { items.push(parseInline(src[i]!.replace(/^\s*[-*+]\s+/, ''))); i += 1 }
      blocks.push({ type: 'ul', items }); continue
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: MdInline[][] = []
      while (i < src.length && /^\s*\d+[.)]\s+/.test(src[i]!)) { items.push(parseInline(src[i]!.replace(/^\s*\d+[.)]\s+/, ''))); i += 1 }
      blocks.push({ type: 'ol', items }); continue
    }
    const para: string[] = []
    while (i < src.length && src[i]!.trim() !== '' && !isTableStart(src, i) && !/^```|^#{1,4}\s+|^\s*(?:[-*+]|\d+[.)])\s+/.test(src[i]!)) {
      para.push(src[i]!); i += 1
    }
    blocks.push({ type: 'paragraph', inlines: parseInline(para.join(' ')) })
  }
  return blocks
}
