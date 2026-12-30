/**
 * Extract local markdown document paths from an acceptance guide location and
 * turn them into direct links to the local pstool doc preview service.
 */
export const PSTOOL_DOC_BASE = 'http://127.0.0.1:10011'
export const PSTOOL_DOC_START_CMD = 'systemctl --user start mdview.service'

export interface DocLink {
  readonly abs: string
  readonly name: string
  readonly href: string
}

const MD_PATH_RE = /(?:\/|[A-Za-z]:[\\/])?[\w.\-]+(?:\/[\w.\-]+)*\.(?:md|markdown)\b/gi

function normalizeAbs(raw: string): string | undefined {
  if (/^[A-Za-z]:[\\/]/.test(raw)) return raw
  if (!raw.startsWith('/')) return undefined
  const parts: string[] = []
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return '/' + parts.join('/')
}

/** Pull local markdown paths out of free text (absolute or project-relative; URLs and ~/ are skipped). */
export function extractDocPaths(location: string, project: string): DocLink[] {
  const links: DocLink[] = []
  const seen = new Set<string>()
  const base = project.replace(/\/+$/, '')
  for (const match of location.matchAll(MD_PATH_RE)) {
    const token = match[0]
    const index = match.index ?? 0
    const prev = index > 0 ? location[index - 1] : ''
    if (prev === '/' || prev === ':' || prev === '~') continue
    const abs = token.startsWith('/')
      ? normalizeAbs(token)
      : base.startsWith('/') ? normalizeAbs(base + '/' + token.replace(/^\.\//, '')) : undefined
    if (abs === undefined || seen.has(abs)) continue
    seen.add(abs)
    links.push({
      abs,
      name: abs.slice(abs.lastIndexOf('/') + 1),
      href: PSTOOL_DOC_BASE + '/f?p=' + encodeURIComponent(abs),
    })
  }
  return links
}
