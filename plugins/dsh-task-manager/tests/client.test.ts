import { afterEach, describe, expect, it } from 'vitest'
import {
  ApiError,
  DICTS,
  UNASSIGNED_PROJECT,
  UNCATEGORIZED,
  apply,
  autoTitle,
  buildContextUrl,
  buildCreatePayload,
  buildProjectGroups,
  createPollGuard,
  filterTasks,
  formatRelativeTime,
  hasOpenQuestions,
  installStyles,
  parseApiError,
  readActiveSessionId,
  resetClientModuleState,
  resolveCategoryFilter,
  resolveLocaleId,
  shortPath,
  shouldShowReplyBox,
  validateNewTaskForm,
  wrapMarkdownTables,
  type ClientContext,
  type LocaleSnapshot,
  type ProjectSummary,
  type Task,
} from '../src/client/index.tsx'

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    title: 'Sample task',
    content: 'Do something useful',
    status: 'not-started',
    runMode: 'cwd',
    directory: '/home/sx/projects/MyAI',
    dispatchRound: 0,
    needsFinalReview: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

afterEach(() => {
  resetClientModuleState()
})

describe('DICTS (locale parity and copy hygiene)', () => {
  it('has 100% identical key sets between zh and en with non-empty values', () => {
    const zhKeys = Object.keys(DICTS.zh).sort()
    const enKeys = Object.keys(DICTS.en).sort()
    expect(enKeys).toEqual(zhKeys)
    expect(zhKeys.length).toBeGreaterThan(0)
    for (const key of zhKeys) {
      expect(DICTS.zh[key]?.trim(), `zh.${key} must be non-empty`).not.toBe('')
      expect(DICTS.en[key]?.trim(), `en.${key} must be non-empty`).not.toBe('')
    }
  })

  it('contains no dev-instance wording in either locale', () => {
    const forbidden = /dev\s*实例|dev\s*组成|dev\s+instance/i
    for (const [locale, dict] of Object.entries(DICTS)) {
      for (const [key, value] of Object.entries(dict)) {
        expect(forbidden.test(value), `${locale}.${key} leaked dev wording: ${value}`).toBe(false)
      }
    }
  })

  it('keeps English waiting-check terminology consistent and includes key entries', () => {
    expect(DICTS.en.statusWaitingCheck).toBe('Waiting for check')
    expect(DICTS.en.needsFinalReviewHint).toContain('Waiting for check')
    expect(DICTS.en.needsFinalReviewHint.toLowerCase()).toContain('merge')
    expect(DICTS.en.testDocHint).toContain('Waiting for check')
    expect(DICTS.en.testDocEmpty).toContain('Waiting for check')
    expect(DICTS.en.projectPath).toBeTruthy()
    expect(DICTS.en.projectPathPlaceholder).toBeTruthy()
    expect(DICTS.en.sources).toBe('Sources')
    expect(DICTS.zh.sources).toBe('触发源')
  })
})

describe('shortPath', () => {
  it('collapses /home/<user>, /root, /Users/<user>, and Windows backslash paths', () => {
    expect(shortPath('/home/sx/projects/MyAI')).toBe('~/projects/MyAI')
    expect(shortPath('/home/sx')).toBe('~')
    expect(shortPath('/root/work/app')).toBe('~/work/app')
    expect(shortPath('/root')).toBe('~')
    expect(shortPath('/Users/alice/code')).toBe('~/code')
    expect(shortPath('C:\\Users\\alice\\repo')).toBe('~/repo')
    expect(shortPath('C:\\Users\\alice')).toBe('~')
    expect(shortPath('D:\\work\\repo')).toBe('D:/work/repo')
    expect(shortPath('/tmp/scratch')).toBe('/tmp/scratch')
  })
})

describe('formatRelativeTime', () => {
  const now = 1_700_000_000_000

  it('returns em-dash for zero, negative, or non-finite timestamps', () => {
    expect(formatRelativeTime(0, 'en', now)).toBe('—')
    expect(formatRelativeTime(-5000, 'zh', now)).toBe('—')
    expect(formatRelativeTime(Number.NaN, 'en', now)).toBe('—')
    expect(formatRelativeTime(Number.POSITIVE_INFINITY, 'zh', now)).toBe('—')
  })

  it('formats seconds, minutes, hours, and days using Intl.RelativeTimeFormat', () => {
    expect(formatRelativeTime(now - 10_000, 'en', now)).toBe('now')
    expect(formatRelativeTime(now - 10_000, 'zh', now)).toBe('现在')
    expect(formatRelativeTime(now - 5 * 60_000, 'en', now)).toBe('5 minutes ago')
    expect(formatRelativeTime(now - 5 * 60_000, 'zh', now)).toBe('5分钟前')
    expect(formatRelativeTime(now - 2 * 3_600_000, 'en', now)).toBe('2 hours ago')
    expect(formatRelativeTime(now - 3 * 86_400_000, 'en', now)).toBe('3 days ago')
  })

  it('normalizes epoch-second timestamps and handles invalid locales safely', () => {
    const twoHoursAgoSeconds = Math.floor((now - 2 * 3_600_000) / 1000)
    expect(formatRelativeTime(twoHoursAgoSeconds, 'en', now)).toBe('2 hours ago')
    expect(formatRelativeTime(now - 5 * 60_000, 'invalid___locale', now)).toBe('5 minutes ago')
  })
})

describe('filterTasks', () => {
  const tasks: Task[] = [
    makeTask({
      id: 't1',
      status: 'in-progress',
      category: 'frontend',
      project: '/home/sx/proj-a',
      nextSteps: [{ id: 'ns-1', text: 'ship it', decidedBy: 'human', at: 1 }],
    }),
    makeTask({
      id: 't2',
      status: 'waiting-reply',
      category: 'backend',
      project: '/home/sx/proj-a',
      questions: [{ id: 'q1', text: 'Use Turso?', at: 1 }],
    }),
    makeTask({
      id: 't3',
      status: 'done',
      project: '/home/sx/proj-b',
      questions: [{ id: 'q2', text: 'Done?', at: 1, answer: { text: 'Yes', at: 2 } }],
    }),
    makeTask({
      id: 't4',
      status: 'not-started',
    }),
  ]

  it('distinguishes truly empty lists from filtered-empty lists', () => {
    const empty = filterTasks([])
    expect(empty.hasAnyTasks).toBe(false)
    expect(empty.isFilteredEmpty).toBe(false)
    expect(empty.counts).toEqual({ all: 0, assigned: 0, questions: 0, next: 0, running: 0 })

    const noMatch = filterTasks(tasks, { projectFilter: '/home/sx/proj-b', filter: 'running' })
    expect(noMatch.hasAnyTasks).toBe(true)
    expect(noMatch.filtered).toEqual([])
    expect(noMatch.isFilteredEmpty).toBe(true)
  })

  it('filters by category, uncategorized sentinel, project, and tab with scoped counts', () => {
    const all = filterTasks(tasks)
    expect(all.counts).toEqual({ all: 4, assigned: 3, questions: 1, next: 1, running: 1 })
    expect(all.todoCount).toBe(1)

    const projA = filterTasks(tasks, { projectFilter: '/home/sx/proj-a' })
    expect(projA.filtered.map((t) => t.id)).toEqual(['t1', 't2'])
    expect(projA.counts).toEqual({ all: 2, assigned: 2, questions: 1, next: 1, running: 1 })

    const projARunning = filterTasks(tasks, { projectFilter: '/home/sx/proj-a', filter: 'running' })
    expect(projARunning.filtered.map((t) => t.id)).toEqual(['t1'])

    const uncategorized = filterTasks(tasks, { categoryFilter: UNCATEGORIZED })
    expect(uncategorized.filtered.map((t) => t.id)).toEqual(['t3', 't4'])

    const questionsOnly = filterTasks(tasks, { filter: 'questions' })
    expect(questionsOnly.filtered.map((t) => t.id)).toEqual(['t2'])

    const nextOnly = filterTasks(tasks, { filter: 'next' })
    expect(nextOnly.filtered.map((t) => t.id)).toEqual(['t1'])

    const assignedOnly = filterTasks(tasks, { filter: 'assigned' })
    expect(assignedOnly.filtered.map((t) => t.id)).toEqual(['t1', 't2', 't3'])
  })
})

describe('validateNewTaskForm', () => {
  const base = {
    content: 'Fix frontend issues',
    runMode: 'cwd' as const,
    directory: '/home/sx/projects/MyAI',
    worktreeBranch: 'feature/fix-client',
    worktreePath: '/home/sx/projects/MyAI-wt',
  }

  it('rejects empty content', () => {
    expect(validateNewTaskForm({ ...base, content: '   ' })).toBe('validationContentRequired')
  })

  it('validates cwd mode requires an absolute path', () => {
    expect(validateNewTaskForm({ ...base, runMode: 'cwd', directory: '  ' })).toBe('validationDirectoryRequired')
    expect(validateNewTaskForm({ ...base, runMode: 'cwd', directory: 'relative/path' })).toBe('validationDirectoryAbsolute')
    expect(validateNewTaskForm({ ...base, runMode: 'cwd', directory: '/home/sx/repo' })).toBeNull()
    expect(validateNewTaskForm({ ...base, runMode: 'cwd', directory: 'C:\\work\\repo' })).toBeNull()
  })

  it('validates new-worktree branch names strictly', () => {
    expect(validateNewTaskForm({ ...base, runMode: 'new-worktree', worktreeBranch: '' })).toBe('validationBranchRequired')
    expect(validateNewTaskForm({ ...base, runMode: 'new-worktree', worktreeBranch: '-leading-dash' })).toBe('validationBranchInvalid')
    expect(validateNewTaskForm({ ...base, runMode: 'new-worktree', worktreeBranch: 'has space' })).toBe('validationBranchInvalid')
    expect(validateNewTaskForm({ ...base, runMode: 'new-worktree', worktreeBranch: 'a..b' })).toBe('validationBranchInvalid')
    expect(validateNewTaskForm({ ...base, runMode: 'new-worktree', worktreeBranch: 'feat.lock' })).toBe('validationBranchInvalid')
    expect(validateNewTaskForm({ ...base, runMode: 'new-worktree', worktreeBranch: 'feature/ui-fix' })).toBeNull()
  })

  it('validates existing-worktree requires a selected path', () => {
    expect(validateNewTaskForm({ ...base, runMode: 'existing-worktree', worktreePath: ' ' })).toBe('validationWorktreeRequired')
    expect(validateNewTaskForm({ ...base, runMode: 'existing-worktree', worktreePath: '/home/sx/wt' })).toBeNull()
  })
})

describe('ApiError & parseApiError', () => {
  it('constructs structured ApiError with status and optional code', () => {
    const err = parseApiError(409, { error: 'task is running', code: 'TASK_IN_PROGRESS' })
    expect(err).toBeInstanceOf(Error)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.name).toBe('ApiError')
    expect(err.status).toBe(409)
    expect(err.code).toBe('TASK_IN_PROGRESS')
    expect(err.message).toBe('task is running')
  })

  it('supports message fallback and HTTP status fallback for empty/non-object bodies', () => {
    const fromMessage = parseApiError(401, { message: 'token expired', code: 'UNAUTHORIZED' })
    expect(fromMessage.status).toBe(401)
    expect(fromMessage.code).toBe('UNAUTHORIZED')
    expect(fromMessage.message).toBe('token expired')

    const fallback = parseApiError(502, null)
    expect(fallback.status).toBe(502)
    expect(fallback.code).toBeUndefined()
    expect(fallback.message).toBe('HTTP 502')
  })
})

describe('locale, sessionId, autoTitle, and plugin lifecycle', () => {
  it('resolves LocaleSnapshot.active with fallback to legacy id', () => {
    expect(resolveLocaleId({ active: 'en', id: 'zh' })).toBe('en')
    expect(resolveLocaleId({ active: 'zh' })).toBe('zh')
    expect(resolveLocaleId({ id: 'en' })).toBe('en')
    expect(resolveLocaleId(undefined)).toBe('zh')
  })

  it('omits empty ?sessionId= in buildContextUrl', () => {
    expect(buildContextUrl(undefined)).toBe('/plugins/dsh-task-manager/context')
    expect(buildContextUrl('')).toBe('/plugins/dsh-task-manager/context')
    expect(buildContextUrl('   ')).toBe('/plugins/dsh-task-manager/context')
    expect(buildContextUrl('session-123/a')).toBe('/plugins/dsh-task-manager/context?sessionId=session-123%2Fa')
  })

  it('reads active sessionId safely from uiSession or sessions service', () => {
    const viaUiSession = {
      get: (name: string) => name === 'uiSession' ? { adapter: { current: { getSnapshot: () => ({ key: 'session-live-1' }) } } } : undefined,
    }
    expect(readActiveSessionId(viaUiSession)).toBe('session-live-1')

    const viaSessionsList = {
      get: (name: string) => name === 'sessions' ? { list: { getSnapshot: () => ({ byId: { a: { id: 's-bg', retainedBy: {} }, b: { id: 's-main', retainedBy: { mainView: 1 } } } }) } } : undefined,
    }
    expect(readActiveSessionId(viaSessionsList)).toBe('s-main')

    expect(readActiveSessionId(undefined)).toBeUndefined()
    expect(readActiveSessionId({ get: () => { throw new Error('boom') } })).toBeUndefined()
  })

  it('derives clean autoTitle from markdown-prefixed content', () => {
    expect(autoTitle('# Fix bug\nMore details')).toBe('Fix bug')
    expect(autoTitle('   ')).toBe('')
  })

  it('subscribes to locale changes via active and resets module state on dispose', () => {
    const disposers: Array<() => void> = []
    let snapshot: LocaleSnapshot = { active: 'en', revision: 1 }
    const localeListeners = new Set<() => void>()
    let sidebarLabel: (() => string) | string | undefined

    const ctx: ClientContext = {
      effect: (factory) => {
        const cleanup = factory()
        if (typeof cleanup === 'function') disposers.push(cleanup)
      },
      get: () => undefined,
      slots: {
        inject: (_name, register) => {
          const cleanup = register()
          if (typeof cleanup === 'function') disposers.push(cleanup)
        },
        register: (options) => {
          if (options.name === 'sidebar.panellist') sidebarLabel = options.label
          return () => undefined
        },
      },
      locale: {
        register: () => () => undefined,
        bind: () => (key) => key,
        getLocale: () => snapshot,
        subscribe: (cb) => {
          localeListeners.add(cb)
          return () => { localeListeners.delete(cb) }
        },
      },
    }

    apply(ctx)
    expect(typeof sidebarLabel).toBe('function')
    expect((sidebarLabel as () => string)()).toBe('Task Commander')

    snapshot = { active: 'zh', revision: 2 }
    for (const cb of localeListeners) cb()
    expect((sidebarLabel as () => string)()).toBe('任务管理')

    // Dispose cleans up listeners and resets module-level state back to defaults.
    for (const dispose of disposers) dispose()
    expect(localeListeners.size).toBe(0)
    expect(formatRelativeTime(1_700_000_000_000 - 10_000, undefined, 1_700_000_000_000)).toBe('现在')
  })
})

describe('C3 & B6 client functional regressions', () => {
  it('[C3] buildCreatePayload always includes target repo directory for new-worktree', () => {
    const fromRepoRoot = buildCreatePayload({
      title: 'Worktree feature',
      content: 'Implement feature in worktree',
      runMode: 'new-worktree',
      directory: '',
      worktreeBranch: 'feature/dracula',
      worktreePath: '',
      needsFinalReview: true,
      situation: 'complex',
      sessionId: 'session-abc',
      context: { repoRoot: '/home/sx/repo', currentDir: '/home/sx/repo/sub' },
    })
    expect(fromRepoRoot.directory).toBe('/home/sx/repo')
    expect(fromRepoRoot.worktreeBranch).toBe('feature/dracula')
    expect(fromRepoRoot.runMode).toBe('new-worktree')

    const fromCurrentDirFallback = buildCreatePayload({
      title: 'Fallback dir',
      content: 'Fallback to currentDir when repoRoot is null',
      runMode: 'new-worktree',
      directory: '',
      worktreeBranch: 'feature/fallback',
      worktreePath: '',
      needsFinalReview: false,
      situation: '',
      context: { repoRoot: null, currentDir: '/home/sx/work' },
    })
    expect(fromCurrentDirFallback.directory).toBe('/home/sx/work')

    const explicitOverride = buildCreatePayload({
      title: 'Override repo',
      content: 'Use overridden git repo',
      runMode: 'new-worktree',
      directory: ' /home/sx/other-repo ',
      worktreeBranch: 'feature/override',
      worktreePath: '',
      needsFinalReview: false,
      situation: '',
      context: { repoRoot: '/home/sx/repo', currentDir: '/home/sx/repo' },
    })
    expect(explicitOverride.directory).toBe('/home/sx/other-repo')
  })

  it('[C3] validateNewTaskForm validates repository directory for new-worktree', () => {
    const base = {
      content: 'Task body',
      runMode: 'new-worktree' as const,
      directory: '/home/sx/repo',
      worktreeBranch: 'feature/ok',
      worktreePath: '',
    }
    expect(validateNewTaskForm({ ...base, directory: '   ' })).toBe('validationDirectoryRequired')
    expect(validateNewTaskForm({ ...base, directory: 'relative/repo' })).toBe('validationDirectoryAbsolute')
    expect(validateNewTaskForm(base)).toBeNull()
  })

  it('[B6] resolveCategoryFilter resets stale categories to empty string', () => {
    const tasks = [
      makeTask({ id: 't1', category: 'frontend' }),
      makeTask({ id: 't2', category: 'backend' }),
    ]
    expect(resolveCategoryFilter('frontend', tasks)).toBe('frontend')
    expect(resolveCategoryFilter('deleted-cat', tasks)).toBe('')
    expect(resolveCategoryFilter(UNCATEGORIZED, tasks)).toBe('')
    expect(resolveCategoryFilter(UNCATEGORIZED, [...tasks, makeTask({ id: 't3' })])).toBe(UNCATEGORIZED)
    expect(resolveCategoryFilter('', tasks)).toBe('')
  })

  it('[B6] buildProjectGroups preserves unassigned GUI tasks and merges server projects', () => {
    const tasks: Task[] = [
      makeTask({ id: 'assigned-1', project: '/home/sx/proj-a', directory: '/home/sx/proj-a', status: 'in-progress', updatedAt: 200 }),
      makeTask({ id: 'gui-1', directory: '/home/sx/local-gui', status: 'not-started', updatedAt: 300 }),
    ]
    const serverProjects: ProjectSummary[] = [
      { project: '/home/sx/proj-a', total: 1, active: 1, openQuestions: 0, waitingCheck: 0, problem: 0, done: 0, latestUpdatedAt: 200 },
      { project: '/home/sx/local-gui', total: 1, active: 1, openQuestions: 0, waitingCheck: 0, problem: 0, done: 0, latestUpdatedAt: 300 },
      { project: '/home/sx/server-only', total: 2, active: 1, openQuestions: 1, waitingCheck: 1, problem: 0, done: 1, latestUpdatedAt: 100 },
    ]
    const groups = buildProjectGroups(tasks, serverProjects)
    expect(groups.map((g) => g.key)).toEqual([UNASSIGNED_PROJECT, '/home/sx/proj-a', '/home/sx/server-only'])
    const unassigned = groups.find((g) => g.key === UNASSIGNED_PROJECT)
    expect(unassigned?.isUnassigned).toBe(true)
    expect(unassigned?.tasks.map((t) => t.id)).toEqual(['gui-1'])

    const filteredUnassigned = filterTasks(tasks, { projectFilter: UNASSIGNED_PROJECT })
    expect(filteredUnassigned.filtered.map((t) => t.id)).toEqual(['gui-1'])
  })

  it('[B6] suppresses duplicate ReplyBox when an open question exists for AnswerBox', () => {
    const withOpenQuestion = makeTask({
      status: 'waiting-reply',
      questions: [{ id: 'q1', text: 'Pick approach?', at: 10 }],
    })
    expect(hasOpenQuestions(withOpenQuestion)).toBe(true)
    expect(shouldShowReplyBox(withOpenQuestion)).toBe(false)

    const withAnsweredQuestion = makeTask({
      status: 'waiting-reply',
      questions: [{ id: 'q1', text: 'Pick approach?', at: 10, answer: { text: 'A', at: 20 } }],
    })
    expect(hasOpenQuestions(withAnsweredQuestion)).toBe(false)
    expect(shouldShowReplyBox(withAnsweredQuestion)).toBe(true)

    const inProgress = makeTask({ status: 'in-progress' })
    expect(shouldShowReplyBox(inProgress)).toBe(false)
  })

  it('[B6] poll guard aborts in-flight polls and rejects stale responses after mutation', () => {
    const guard = createPollGuard()
    const poll1 = guard.begin()
    expect(guard.isCurrent(poll1.seq, poll1.controller.signal)).toBe(true)
    expect(poll1.controller.signal.aborted).toBe(false)

    // Mutation (e.g. onDeleted / onStatusChange) invalidates & aborts poll1.
    const invalidatedSeq = guard.invalidate()
    expect(invalidatedSeq).toBeGreaterThan(poll1.seq)
    expect(poll1.controller.signal.aborted).toBe(true)
    expect(guard.isCurrent(poll1.seq, poll1.controller.signal)).toBe(false)

    // Starting poll2 also aborts any prior poll3 when superseded.
    const poll2 = guard.begin()
    const poll3 = guard.begin()
    expect(poll2.controller.signal.aborted).toBe(true)
    expect(guard.isCurrent(poll2.seq, poll2.controller.signal)).toBe(false)
    expect(guard.isCurrent(poll3.seq, poll3.controller.signal)).toBe(true)
  })

  it('wraps sanitized markdown tables in horizontal scroll containers', () => {
    const html = '<p>Summary</p><table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>'
    const wrapped = wrapMarkdownTables(html)
    expect(wrapped).toContain('<div class="dsh-taskm-table-wrap"><table>')
    expect(wrapped).toContain('</table></div>')
  })

  it('installs and cleanly disposes the plugin stylesheet', () => {
    const nodes = new Map<string, { id: string; textContent: string; removed: boolean; remove: () => void }>()
    const prevDocument = globalThis.document
    ;(globalThis as unknown as { document: unknown }).document = {
      getElementById: (id: string) => nodes.get(id) ?? null,
      createElement: () => {
        const node = {
          id: '',
          textContent: '',
          removed: false,
          remove() {
            node.removed = true
            nodes.delete(node.id)
          },
        }
        return node
      },
      head: {
        appendChild: (node: { id: string; textContent: string; removed: boolean; remove: () => void }) => {
          nodes.set(node.id, node)
        },
      },
    }
    try {
      const dispose = installStyles()
      const installed = nodes.get('dsh-task-manager-styles')
      expect(installed).toBeDefined()
      expect(installed?.textContent).toContain('.dsh-taskm-main')
      // Second call while mounted is a no-op.
      const noopDispose = installStyles()
      noopDispose()
      expect(nodes.has('dsh-task-manager-styles')).toBe(true)
      // Disposing original handle removes the style tag cleanly.
      dispose()
      expect(installed?.removed).toBe(true)
      expect(nodes.has('dsh-task-manager-styles')).toBe(false)
    } finally {
      ;(globalThis as unknown as { document: unknown }).document = prevDocument
    }
  })
})
