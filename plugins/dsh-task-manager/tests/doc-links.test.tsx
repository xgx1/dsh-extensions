import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { PSTOOL_DOC_BASE, extractDocPaths } from '../src/client/doc-links.ts'
import { ManualGuideView } from '../src/client/AcceptancePanel.tsx'
import { lookupTranslation } from '../src/client/model.ts'

const project = '/home/sx/projects/demo'

describe('extractDocPaths', () => {
  it('extracts absolute and relative markdown paths, dedupes, skips URLs and ~/', () => {
    const links = extractDocPaths(
      'docs/audit.md（/home/sx/projects/demo/docs/audit.md）；GLOSSARY.md；~/notes/a.md；/etc/passwd；https://example.com/remote.md',
      project,
    )
    expect(links.map((l) => l.abs)).toEqual([
      '/home/sx/projects/demo/docs/audit.md',
      '/home/sx/projects/demo/GLOSSARY.md',
    ])
    expect(links[0]!.name).toBe('audit.md')
    expect(links[0]!.href).toBe(PSTOOL_DOC_BASE + '/f?p=' + encodeURIComponent('/home/sx/projects/demo/docs/audit.md'))
  })

  it('ignores locations without local markdown files', () => {
    expect(extractDocPaths('任务卡片 TASK-206 汇报正文；/tmp/log.txt', project)).toEqual([])
  })
})

describe('ManualGuideView doc links', () => {
  it('renders a clickable pstool doc link for each reading-list document', () => {
    const html = renderToStaticMarkup(createElement(ManualGuideView, {
      project,
      t: (k: string) => lookupTranslation('zh', k),
      renderMarkdown: (text: string) => text,
      guide: {
        launch: [],
        deviceNotes: '',
        features: [],
        readingList: [{ title: '验收报告', location: '/home/sx/.dsh/tmp/r/final-report.md', focus: '核对结论' }],
        passCriteria: ['全部通过'],
        changedFiles: '',
        notDone: '',
        updatedAt: 1,
      },
    }))
    expect(html).toContain('data-guide-doc-link="/home/sx/.dsh/tmp/r/final-report.md"')
    expect(html).toContain('href="http://127.0.0.1:10011/f?p=%2Fhome%2Fsx%2F.dsh%2Ftmp%2Fr%2Ffinal-report.md"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('data-guide-doc-hint')
    expect(html).toContain('systemctl --user start mdview.service')
  })
})
