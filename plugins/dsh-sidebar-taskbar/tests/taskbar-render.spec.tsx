import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { Group } from '../src/client/TaskBar.tsx'

/** Brand a spec-local string literal as a Session identity. */
const sid = (value: string): SessionId => value as SessionId

/** Render one group of rows exactly as the bar does. */
function render(rows: { id: string; title: string }[], dismiss = false): string {
  return renderToStaticMarkup(
    <Group
      label="运行中"
      rows={rows.map(row => ({ id: sid(row.id), title: row.title }))}
      color="#ef4444"
      onJump={() => {}}
      {...(dismiss ? { onDismiss: () => {} } : {})}
    />,
  )
}

describe('Group rows', () => {
  it('carries the session id on the row so same-titled sessions are distinguishable', () => {
    const markup = render([
      { id: 'session-a', title: '同名标题' },
      { id: 'session-b', title: '同名标题' },
    ])
    expect(markup).toContain('data-taskbar-row=""')
    expect(markup).toContain('data-session-id="session-a"')
    expect(markup).toContain('data-session-id="session-b"')
    expect(markup.match(/data-session-id=/g)).toHaveLength(2)
  })

  it('keeps the row tooltip on the full title', () => {
    const markup = render([{ id: 'session-a', title: 'dsh-sidebar-taskbar 需要优化，也' }])
    expect(markup).toContain('title="dsh-sidebar-taskbar 需要优化，也"')
    expect(markup).toContain('>dsh-sidebar-taskbar 需要优化，也</span>')
  })

  it('tags the close button with the same session id', () => {
    const markup = render([{ id: 'session-done', title: '已经结束' }], true)
    expect(markup.match(/data-session-id=/g)).toHaveLength(2)
    expect(markup).toContain('aria-label="关闭：已经结束"')
  })

  it('renders nothing for an empty group', () => {
    expect(render([])).toBe('')
  })
})
