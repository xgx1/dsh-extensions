/** Stylesheet for the read-only Context Groups inventory panel. */
const STYLE_ID = 'dsh-context-groups-style'

const CSS = [
  '.cg-root{',
  '  --cg-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;',
  '  --cg-surface:var(--md-sys-color-surface,light-dark(#fef7ff,#151218));',
  '  --cg-surface-low:var(--md-sys-color-surface-container-low,light-dark(#f9f1fa,#1d1a21));',
  '  --cg-surface-high:var(--md-sys-color-surface-container-high,light-dark(#ede6ef,#2c292f));',
  '  --cg-on-surface:var(--md-sys-color-on-surface,light-dark(#1d1a21,#e8e0e9));',
  '  --cg-on-variant:var(--md-sys-color-on-surface-variant,light-dark(#4a4451,#ccc3d3));',
  '  --cg-on-subtle:var(--md-sys-color-on-surface-subtle,light-dark(#62596b,#b1a8b7));',
  '  --cg-outline:var(--md-sys-color-outline-variant,light-dark(#ccc3d3,#4a4451));',
  '  --cg-primary:var(--md-sys-color-primary,light-dark(#714aaa,#d7baff));',
  '  --cg-primary-bg:var(--md-sys-color-primary-container,light-dark(#eaddff,#4a3976));',
  '  --cg-primary-fg:var(--md-sys-color-on-primary-container,light-dark(#25005a,#eaddff));',
  '  --cg-success:var(--md-sys-color-success,light-dark(#006e2b,#31e368));',
  '  --cg-warning:var(--md-sys-color-warning,light-dark(#87520d,#ffb86c));',
  '  --cg-error:var(--md-sys-color-error,light-dark(#b71f29,#ffb3ae));',
  '  container-type:inline-size;box-sizing:border-box;height:100%;overflow-y:auto;',
  '  padding:12px 14px 24px;color:var(--cg-on-surface);font-size:14px;line-height:1.5;',
  '}',
  '.cg-root *{box-sizing:border-box}',
  '.cg-inner{max-width:1280px;margin:0 auto}',
  '.cg-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:12px}',
  '.cg-title{margin:0;font-size:21px;font-weight:650;line-height:1.3;letter-spacing:.01em}',
  '.cg-sub{margin:4px 0 0;color:var(--cg-on-variant);font-size:12.5px}',
  '.cg-head-actions{margin-left:auto;display:flex;align-items:center;gap:8px}',
  '.cg-btn{display:inline-flex;align-items:center;min-height:28px;padding:0 12px;border:1px solid var(--cg-outline);border-radius:9px;background:transparent;color:var(--cg-on-variant);font-family:inherit;font-size:12.5px;cursor:pointer}',
  '.cg-btn:hover:not(:disabled){background:var(--cg-surface-high);color:var(--cg-on-surface)}',
  '.cg-btn:focus-visible,.cg-root summary:focus-visible{outline:2px solid var(--cg-primary);outline-offset:2px}',
  '.cg-btn:disabled{opacity:.55;cursor:default}',
  '.cg-metrics{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}',
  '.cg-metric{display:inline-flex;align-items:baseline;gap:5px;padding:4px 10px;border-radius:999px;background:var(--cg-surface-high);color:var(--cg-on-variant);font-size:12px}',
  '.cg-metric strong{color:var(--cg-on-surface);font-size:13px;font-variant-numeric:tabular-nums}',
  '.cg-notice{padding:10px 12px;margin-bottom:12px;border-radius:10px;border:1px solid var(--cg-outline);background:var(--cg-surface-low);color:var(--cg-on-variant);font-size:12.5px}',
  '.cg-notice-error{border-color:color-mix(in srgb,var(--cg-error) 45%,transparent);color:var(--cg-error)}',
  '.cg-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(330px,1fr));gap:12px;align-items:start}',
  '.cg-card{border:1px solid var(--cg-outline);border-radius:14px;background:var(--cg-surface-low);padding:14px 16px 15px;min-width:0}',
  '.cg-card[data-loaded="true"]{border-color:color-mix(in srgb,var(--cg-success) 35%,var(--cg-outline))}',
  '.cg-card-head{display:flex;align-items:flex-start;gap:10px;justify-content:space-between}',
  '.cg-card-title-wrap{min-width:0}',
  '.cg-card-title{margin:0;font-size:16px;font-weight:650;line-height:1.35}',
  '.cg-id{display:inline-block;margin-top:3px;padding:1px 6px;border-radius:6px;background:var(--cg-surface-high);color:var(--cg-on-subtle);font-family:var(--cg-mono);font-size:11px}',
  '.cg-badges{display:flex;flex-direction:column;align-items:flex-end;gap:5px;flex-shrink:0}',
  '.cg-badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;line-height:1.45;border:1px solid transparent;white-space:nowrap}',
  '.cg-badge-pinned{background:var(--cg-primary-bg);color:var(--cg-primary-fg)}',
  '.cg-badge-loaded{color:var(--cg-success);border-color:color-mix(in srgb,var(--cg-success) 45%,transparent);background:color-mix(in srgb,var(--cg-success) 9%,transparent)}',
  '.cg-badge-idle{color:var(--cg-on-subtle);border-color:var(--cg-outline)}',
  '.cg-desc{margin:9px 0 0;color:var(--cg-on-variant);font-size:12.8px;line-height:1.65;white-space:pre-wrap;word-break:break-word}',
  '.cg-section{margin-top:12px}',
  '.cg-section-title{display:flex;align-items:center;gap:6px;margin-bottom:6px;color:var(--cg-on-subtle);font-size:11.5px;font-weight:600;letter-spacing:.02em}',
  '.cg-count{font-variant-numeric:tabular-nums;color:var(--cg-on-variant);font-weight:500}',
  '.cg-chips{display:flex;flex-wrap:wrap;gap:5px}',
  '.cg-skill{display:inline-flex;align-items:center;padding:2px 7px;border-radius:7px;background:var(--cg-surface-high);color:var(--cg-on-variant);font-family:var(--cg-mono);font-size:11.2px;line-height:1.5;max-width:100%;overflow-wrap:anywhere}',
  '.cg-root-chip{display:inline-flex;align-items:center;padding:2px 7px;border-radius:7px;border:1px dashed var(--cg-outline);color:var(--cg-on-subtle);font-family:var(--cg-mono);font-size:11px;max-width:100%;overflow-wrap:anywhere}',
  '.cg-empty{color:var(--cg-on-subtle);font-size:12px}',
  '.cg-mcp{display:flex;flex-direction:column;gap:5px}',
  '.cg-mcp-row{display:flex;align-items:center;gap:7px;min-width:0;flex-wrap:wrap}',
  '.cg-mcp-name{font-family:var(--cg-mono);font-size:11.8px;color:var(--cg-on-surface);overflow-wrap:anywhere}',
  '.cg-mcp-status{display:inline-flex;padding:1px 7px;border-radius:999px;font-size:10.8px;border:1px solid var(--cg-outline);color:var(--cg-on-subtle);white-space:nowrap}',
  '.cg-mcp-status-connected{color:var(--cg-success);border-color:color-mix(in srgb,var(--cg-success) 45%,transparent)}',
  '.cg-mcp-status-failed{color:var(--cg-error);border-color:color-mix(in srgb,var(--cg-error) 45%,transparent)}',
  '.cg-mcp-status-loading{color:var(--cg-warning);border-color:color-mix(in srgb,var(--cg-warning) 45%,transparent)}',
  '.cg-mcp-error{margin:0;color:var(--cg-error);font-size:11.5px;overflow-wrap:anywhere}',
  '.cg-section details{margin-top:4px}',
  '.cg-details{margin-top:16px;border-top:1px solid var(--cg-outline);padding-top:12px}',
  '.cg-details summary,.cg-card details summary{cursor:pointer;color:var(--cg-on-variant);font-size:12.5px;user-select:none}',
  '.cg-details .cg-chips,.cg-card details .cg-chips{margin-top:8px;max-height:220px;overflow-y:auto}',
  '.cg-subdetails{margin-top:10px}',
  '.cg-footer{display:flex;flex-wrap:wrap;gap:6px 12px;margin-top:14px;color:var(--cg-on-subtle);font-size:11.5px}',
  '.cg-footer-path{font-family:var(--cg-mono);overflow-wrap:anywhere}',
  '.cg-loading{padding:28px 4px;color:var(--cg-on-subtle);font-size:13px}',
  // The panel lives in the right sidebar, so it adapts to its own width, not the viewport's.
  '@container (max-width:620px){.cg-inner{padding:0}.cg-grid{grid-template-columns:1fr}.cg-title{font-size:17px}}',
  '@container (max-width:420px){.cg-head-actions{margin-left:0}}',
  '.cg-header-btn{display:inline-flex;flex:none;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:28px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
  '.cg-header-btn:focus-visible{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover)}',
  '@media (hover:hover){.cg-header-btn:hover{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover)}}',
  '@media (prefers-reduced-motion:reduce){.cg-root *{scroll-behavior:auto}}',
].join('\n')

let styleRefs = 0
let styleElement: HTMLStyleElement | undefined

/** Reference-counted stylesheet mount; safe under HMR and route remounts. */
export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  styleRefs += 1
  if (styleElement === undefined || !styleElement.isConnected) {
    styleElement = document.getElementById(STYLE_ID) instanceof HTMLStyleElement
      ? document.getElementById(STYLE_ID) as HTMLStyleElement
      : document.createElement('style')
    styleElement.id = STYLE_ID
    styleElement.textContent = CSS
    if (!styleElement.isConnected) document.head.appendChild(styleElement)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    styleRefs -= 1
    if (styleRefs === 0) {
      styleElement?.remove()
      styleElement = undefined
    }
  }
}
