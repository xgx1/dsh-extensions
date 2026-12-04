import { afterEach, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  CLIENT_CSS,
  NewTaskDialog,
  ProjectList,
  ReportDialog,
  STATUSES,
  STATUS_CLASS,
  SettingsDialog,
  SkeletonList,
  StatusBadge,
  TaskBoard,
  TaskDetail,
  TaskList,
  TaskView,
  TestDocDialog,
  UNASSIGNED_PROJECT,
  resetClientModuleState,
  type ContextInfo,
  type ProjectSummary,
  type Task,
} from '../src/client/index.tsx'

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-ui-1',
    title: 'Upgrade Task Manager UI',
    content: 'Redesign workbench with Dracula tokens and fix client races.',
    status: 'in-progress',
    runMode: 'cwd',
    directory: '/home/sx/projects/MyAI',
    dispatchRound: 2,
    needsFinalReview: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_120_000,
    ...overrides,
  }
}

const noop = (): void => undefined

afterEach(() => {
  resetClientModuleState()
})

describe('Rendered HTML & ARIA contracts (client-ui)', () => {
  it('renders skeleton shimmer cards during initial loading state', () => {
    const html = renderToStaticMarkup(<TaskView />)
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-live="polite"')
    expect(html).toContain('dsh-taskm-skeleton-card')
    expect(html).toContain('dsh-taskm-skeleton-line')
    const standalone = renderToStaticMarkup(<SkeletonList count={4} />)
    expect(standalone.match(/dsh-taskm-skeleton-card/g)?.length).toBe(4)
  })

  it('renders Operate-mode shell with tablist, segmented view switcher, and collapsed quick-dispatch', () => {
    const html = renderToStaticMarkup(<TaskView initialLoading={false} />)
    expect(html).toContain('role="tablist"')
    expect(html).toContain('role="tab"')
    expect(html).toContain('aria-selected="true"')
    expect(html).toContain('aria-selected="false"')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('aria-pressed="false"')
    expect(html).toContain('dsh-taskm-quick-bar')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('dsh-taskm-main-head')
    expect(html).toContain('dsh-taskm-main-create')
  })

  it('renders unified 6-state semantic StatusBadge with SVG icons and pulse dot only on in-progress', () => {
    for (const status of STATUSES) {
      const html = renderToStaticMarkup(<StatusBadge status={status} />)
      expect(html).toContain(`class="dsh-taskm-badge ${STATUS_CLASS[status]}"`)
      expect(html).toContain(`data-status="${status}"`)
      expect(html).toContain('<svg')
      expect(html).toContain('aria-hidden="true"')
      expect(html).not.toMatch(/class="dsh-taskm-badge"/)
      if (status === 'in-progress') {
        expect(html).toContain('dsh-taskm-pulse-dot')
      } else {
        expect(html).not.toContain('dsh-taskm-pulse-dot')
      }
    }
  })

  it('renders 6 status columns in Board view with tasks routed to their status column', () => {
    const tasks: Task[] = STATUSES.map((status, idx) =>
      makeTask({
        id: `board-${idx}`,
        title: `Card ${status}`,
        status,
        situation: idx % 2 === 0 ? 'complex' : 'simple',
      }),
    )
    const html = renderToStaticMarkup(<TaskBoard tasks={tasks} localeId="zh" onOpen={noop} />)
    expect(html).toContain('data-view="board"')
    for (const status of STATUSES) {
      expect(html).toContain(`data-board-status="${status}"`)
      expect(html).toContain(`Card ${status}`)
    }
    expect(html).not.toMatch(/class="dsh-taskm-badge"/)
  })

  it('renders ProjectList with both server-computed projects and Unassigned GUI tasks', () => {
    const tasks: Task[] = [
      makeTask({ id: 'p1', project: '/home/sx/proj-alpha', directory: '/home/sx/proj-alpha', status: 'in-progress' }),
      makeTask({ id: 'gui-only', project: undefined, directory: '/home/sx/scratch', status: 'not-started' }),
    ]
    const serverProjects: ProjectSummary[] = [
      { project: '/home/sx/proj-alpha', total: 1, active: 1, openQuestions: 0, waitingCheck: 0, problem: 0, done: 0, latestUpdatedAt: 100 },
      { project: '/home/sx/server-beta', total: 3, active: 2, openQuestions: 1, waitingCheck: 1, problem: 0, done: 1, latestUpdatedAt: 90 },
    ]
    const html = renderToStaticMarkup(
      <ProjectList tasks={tasks} projects={serverProjects} localeId="zh" onPick={noop} onNewTask={noop} />,
    )
    expect(html).toContain('data-project-key="/home/sx/proj-alpha"')
    expect(html).toContain('data-project-key="/home/sx/server-beta"')
    expect(html).toContain(`data-project-key="${UNASSIGNED_PROJECT}"`)
    expect(html).toContain('未归类项目')
  })

  it('renders TaskDetail with clickable session buttons, semantic situation badge, no bare badges, and suppresses duplicate ReplyBox', () => {
    const taskWithQuestion = makeTask({
      status: 'waiting-reply',
      situation: 'complex',
      category: 'frontend',
      consoleSessionId: 'session-console-1111',
      captainSessionId: 'session-captain-2222',
      conversations: [
        { id: 'session-conv-3333', shortId: 'conv3333', cwd: '/home/sx/projects/MyAI', createdAt: 1_700_000_000_000 },
      ],
      questions: [
        { id: 'q-open', text: 'Use Dracula purple?', recommendation: 'Yes', at: 1_700_000_050_000 },
        { id: 'q-done', text: 'Keep tests?', at: 1_700_000_010_000, answer: { text: 'Always', at: 1_700_000_020_000 } },
      ],
      nextSteps: [
        { id: 'ns-1', text: 'Run full vitest suite', decidedBy: 'human', at: 1_700_000_060_000 },
      ],
    })
    const html = renderToStaticMarkup(
      <TaskDetail
        task={taskWithQuestion}
        localeId="en"
        onStatusChange={noop}
        onReplied={noop}
        onAnswered={noop}
        onDeleted={noop}
      />,
    )
    // Situation badge carries semantic modifier, never bare dsh-taskm-badge
    expect(html).toContain('dsh-taskm-badge dsh-taskm-badge-sit-complex')
    expect(html).not.toMatch(/class="dsh-taskm-badge"/)
    // Back button is moved to sticky .dsh-taskm-main-head, not duplicated in detail body
    expect(html).not.toContain('dsh-taskm-back')
    // ALL session chips are clickable <button type="button"> elements
    expect(html).toMatch(/<button[^>]*type="button"[^>]*data-session-id="session-console-1111"/)
    expect(html).toMatch(/<button[^>]*type="button"[^>]*data-session-id="session-captain-2222"/)
    expect(html).toMatch(/<button[^>]*type="button"[^>]*data-session-id="session-conv-3333"/)
    // Open question shows AnswerBox and suppresses duplicate ReplyBox
    expect(html).toContain('data-answer-box="true"')
    expect(html).not.toContain('data-reply-box="true"')
    // Next steps uses dedicated responsive layout
    expect(html).toContain('dsh-taskm-next-step')

    // When waiting-reply has NO open questions, ReplyBox renders cleanly
    const taskWithoutOpenQuestions = makeTask({
      status: 'waiting-reply',
      questions: [{ id: 'q-done', text: 'Done?', at: 1, answer: { text: 'Yes', at: 2 } }],
    })
    const replyHtml = renderToStaticMarkup(
      <TaskDetail
        task={taskWithoutOpenQuestions}
        localeId="en"
        onStatusChange={noop}
        onReplied={noop}
        onAnswered={noop}
        onDeleted={noop}
      />,
    )
    expect(replyHtml).toContain('data-reply-box="true"')
    expect(replyHtml).not.toContain('data-answer-box="true"')
  })

  it('renders TaskList without duplicate ReplyBox when open questions exist', () => {
    const task = makeTask({
      status: 'waiting-reply',
      questions: [{ id: 'q1', text: 'Need decision', at: 10 }],
    })
    const html = renderToStaticMarkup(
      <TaskList tasks={[task]} localeId="zh" onOpen={noop} onReplied={noop} onAnswered={noop} />,
    )
    expect(html).toContain('data-answer-box="true"')
    expect(html).not.toContain('data-reply-box="true"')
    expect(html).not.toMatch(/class="dsh-taskm-badge"/)
  })

  it('[C3] renders NewTaskDialog new-worktree mode with editable target repo directory defaulting to repoRoot', () => {
    const context: ContextInfo = {
      currentDir: '/home/sx/projects/MyAI/sub',
      repoRoot: '/home/sx/projects/MyAI',
      workspaces: [{ title: 'MyAI', path: '/home/sx/projects/MyAI' }],
      worktrees: [],
    }
    const html = renderToStaticMarkup(
      <NewTaskDialog context={context} defaultRunMode="new-worktree" onClose={noop} onCreated={noop} />,
    )
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-modal="true"')
    expect(html).toContain('<form')
    expect(html).toContain('type="submit"')
    expect(html).toContain('value="/home/sx/projects/MyAI"')
    expect(html).toContain('dsh-taskm-dialog-head')
    expect(html).toContain('dsh-taskm-dialog-body')
    expect(html).toContain('dsh-taskm-dialog-foot')
  })

  it('renders ReportDialog, TestDocDialog (wrapped tables), and SettingsDialog with sticky dialog layout', () => {
    const task = makeTask({
      testDoc: {
        text: '| Col | Val |\n|---|---|\n| A | 1 |',
        at: 1_700_000_000_000,
        origin: 'generated',
        html: '<table><tr><th>Col</th><th>Val</th></tr><tr><td>A</td><td>1</td></tr></table>',
      },
    })
    const reportHtml = renderToStaticMarkup(<ReportDialog task={task} localeId="en" onClose={noop} />)
    expect(reportHtml).toContain('role="dialog"')
    expect(reportHtml).toContain('dsh-taskm-badge dsh-taskm-badge-in-progress')
    expect(reportHtml).toContain('dsh-taskm-dialog-foot')

    const testDocHtml = renderToStaticMarkup(<TestDocDialog task={task} localeId="en" onClose={noop} />)
    expect(testDocHtml).toContain('dsh-taskm-table-wrap')
    expect(testDocHtml).toContain('dsh-taskm-dialog-foot')

    const settingsHtml = renderToStaticMarkup(<SettingsDialog onClose={noop} />)
    expect(settingsHtml).toContain('role="dialog"')
    expect(settingsHtml).toContain('dsh-taskm-dialog-body')
    expect(settingsHtml).toContain('dsh-taskm-dialog-foot')
  })
})

describe('Dracula craft-floor & responsive CSS invariants', () => {
  it('defines Dracula tokens, 6-state badge palette, responsive breakpoints, focus-visible, and reduced-motion', () => {
    // Scoped Dracula surface & text defaults backed by --dsw-*
    expect(CLIENT_CSS).toContain('#282a36')
    expect(CLIENT_CSS).toContain('#21222c')
    expect(CLIENT_CSS).toContain('#2d303e')
    expect(CLIENT_CSS).toContain('#343746')
    expect(CLIENT_CSS).toContain('#3d4052')
    expect(CLIENT_CSS).toContain('#44475a')
    expect(CLIENT_CSS).toContain('#f8f8f2')
    expect(CLIENT_CSS).toContain('#c5cde8')
    expect(CLIENT_CSS).toContain('#9eaad4')
    expect(CLIENT_CSS).toContain('var(--dsw-alias-brand-primary,#bd93f9)')
    expect(CLIENT_CSS).toContain('--dsw-alias-label-on-color')
    // 6-state semantic badge tokens
    expect(CLIENT_CSS).toContain('#8be9fd')
    expect(CLIENT_CSS).toContain('#ffb86c')
    expect(CLIENT_CSS).toContain('#ff6e6e')
    expect(CLIENT_CSS).toContain('#ff79c6')
    expect(CLIENT_CSS).toContain('#50fa7b')
    // Modal scrim & border discipline
    expect(CLIENT_CSS).toContain('rgba(15,16,22,0.72)')
    expect(CLIENT_CSS).toContain('rgba(98,114,164,0.38)')
    // Responsive breakpoints, keyboard focus ring, reduced-motion
    expect(CLIENT_CSS).toContain('container-type:inline-size')
    expect(CLIENT_CSS).toContain('@container (max-width: 720px)')
    expect(CLIENT_CSS).toContain('@media (max-width: 640px)')
    expect(CLIENT_CSS).toContain('@media (min-width: 1200px)')
    expect(CLIENT_CSS).toContain('@media (max-height: 680px)')
    expect(CLIENT_CSS).toContain('@media (prefers-reduced-motion: reduce)')
    expect(CLIENT_CSS).toContain(':focus-visible')
    expect(CLIENT_CSS).toContain('tabular-nums')
  })

  it('enforces craft-floor bans: no border-left bars, no backdrop-filter, no break-all, no #6272a4 text', () => {
    expect(CLIENT_CSS).not.toMatch(/border-left\s*:/i)
    expect(CLIENT_CSS).not.toMatch(/backdrop-filter\s*:/i)
    expect(CLIENT_CSS).not.toMatch(/word-break\s*:\s*break-all/i)
    expect(CLIENT_CSS).not.toMatch(/color\s*:\s*#6272a4/i)
    expect(CLIENT_CSS).not.toMatch(/background-clip\s*:\s*text/i)
  })
})
