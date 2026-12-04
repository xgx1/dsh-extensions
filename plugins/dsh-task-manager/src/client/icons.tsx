/**
 * Crisp inline SVG icons (14px/16px, uniform 1.75 stroke, aria-hidden).
 * Zero emoji or unicode symbols in UI chrome.
 */
import type { ReactElement } from 'react'
import type { ManagedStatus, Status } from './model'

interface IconProps {
  size?: number
  className?: string
}

function Svg(props: IconProps & { children: ReactElement | ReactElement[]; strokeWidth?: number }): ReactElement {
  const size = props.size ?? 14
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={props.strokeWidth ?? 1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={props.className}
    >
      {props.children}
    </svg>
  )
}

/** Sidebar panel and empty-state icon (18px shell navigation glyph). */
export function SidebarIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 18} strokeWidth={1.6} className={props.className}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.75" />
      <path d="M2 6.5h12M6.5 6.5v7" />
    </Svg>
  )
}

export function StatusIcon(props: IconProps & { status: Status }): ReactElement {
  const size = props.size ?? 14
  switch (props.status) {
    case 'not-started':
      return (
        <Svg size={size} className={props.className}>
          <circle cx="8" cy="8" r="5.25" strokeDasharray="2.6 2.6" />
        </Svg>
      )
    case 'in-progress':
      return (
        <Svg size={size} className={props.className}>
          <path d="M8 2.5A5.5 5.5 0 1 1 2.75 9.6" />
          <path d="M6.75 6.25 10 8l-3.25 1.75v-3.5Z" fill="currentColor" stroke="none" />
        </Svg>
      )
    case 'waiting-reply':
      return (
        <Svg size={size} className={props.className}>
          <path d="M3.25 3.25h9.5A1.25 1.25 0 0 1 14 4.5v5.25A1.25 1.25 0 0 1 12.75 11H7.25L4 13.5V11h-.75A1.25 1.25 0 0 1 2 9.75V4.5a1.25 1.25 0 0 1 1.25-1.25Z" />
        </Svg>
      )
    case 'problem':
      return (
        <Svg size={size} className={props.className}>
          <path d="M8 2.4 13.8 12.8H2.2L8 2.4Z" />
          <path d="M8 6.2v3.1" />
          <circle cx="8" cy="11.1" r="0.75" fill="currentColor" stroke="none" />
        </Svg>
      )
    case 'waiting-check':
      return (
        <Svg size={size} className={props.className}>
          <rect x="3" y="2.5" width="10" height="11" rx="1.75" />
          <path d="m5.75 8.2 1.55 1.55 3.1-3.3" />
        </Svg>
      )
    case 'done':
      return (
        <Svg size={size} className={props.className}>
          <circle cx="8" cy="8" r="5.5" />
          <path d="m5.6 8.15 1.65 1.65 3.25-3.5" />
        </Svg>
      )
  }
}

export function ManagedStatusIcon(props: IconProps & { status: ManagedStatus }): ReactElement {
  if (props.status === 'paused') {
    return (
      <Svg size={props.size ?? 14} className={props.className}>
        <circle cx="8" cy="8" r="5.5" />
        <path d="M6.6 5.8v4.4M9.4 5.8v4.4" />
      </Svg>
    )
  }
  return <StatusIcon status={props.status} size={props.size} className={props.className} />
}

export function BackIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 15} className={props.className}>
      <path d="M10 3.25 5.25 8 10 12.75" />
    </Svg>
  )
}

export function PlusIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="M8 3v10M3 8h10" />
    </Svg>
  )
}

export function SettingsIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2v1.4M8 12.6V14M2 8h1.4M12.6 8H14M3.75 3.75l1 1M11.25 11.25l1 1M12.25 3.75l-1 1M4.75 11.25l-1 1" />
    </Svg>
  )
}

export function RefreshIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="M13 8a5 5 0 1 1-1.35-3.42" />
      <path d="M13 2.75v2.75h-2.75" />
    </Svg>
  )
}

export function ListIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="M5.5 4.25h8M5.5 8h8M5.5 11.75h8M2.5 4.25h.01M2.5 8h.01M2.5 11.75h.01" />
    </Svg>
  )
}

export function BoardIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <rect x="2" y="2.5" width="3.2" height="11" rx="0.8" />
      <rect x="6.4" y="2.5" width="3.2" height="7.5" rx="0.8" />
      <rect x="10.8" y="2.5" width="3.2" height="9.5" rx="0.8" />
    </Svg>
  )
}

export function FolderIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
    </Svg>
  )
}

export function SendIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="M13.5 2.5 7.25 8.75" />
      <path d="m13.5 2.5-4.1 11-2.15-4.75L2.5 6.6l11-4.1Z" />
    </Svg>
  )
}

export function ChevronIcon(props: IconProps & { open?: boolean }): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d={props.open ? 'm4.25 9.75 3.75-3.75 3.75 3.75' : 'm4.25 6.25 3.75 3.75 3.75-3.75'} />
    </Svg>
  )
}

export function CloseIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="m4 4 8 8M12 4l-8 8" />
    </Svg>
  )
}

export function CopyIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <rect x="5.25" y="5.25" width="8" height="8" rx="1.5" />
      <path d="M3.25 10.75a1 1 0 0 1-.75-.97V3.75a1.5 1.5 0 0 1 1.5-1.5h6.03a1 1 0 0 1 .97.75" />
    </Svg>
  )
}

export function CheckIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="m3.25 8.25 3.1 3.1 6.4-6.7" />
    </Svg>
  )
}

export function ExternalLinkIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="M9.5 2.75h3.75V6.5" />
      <path d="M7.25 8.75 13.25 2.75" />
      <path d="M12 9.25v2.5A1.5 1.5 0 0 1 10.5 13.25h-6.25A1.5 1.5 0 0 1 2.75 11.75v-6.25A1.5 1.5 0 0 1 4.25 4h2.5" />
    </Svg>
  )
}

export function TerminalIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="m3.25 5 3.25 3-3.25 3" />
      <path d="M8 11.25h4.75" />
    </Svg>
  )
}

export function FileTextIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="M4.25 2.25h5l3.5 3.5v8a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" />
      <path d="M9 2.5v3.5h3.5M5.5 8.5h5M5.5 11h3.5" />
    </Svg>
  )
}

export function ClipboardCheckIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <rect x="3" y="3" width="10" height="10.75" rx="1.5" />
      <path d="M6 2.25h4" />
      <path d="m5.75 8.5 1.55 1.55 3-3.1" />
    </Svg>
  )
}

export function AlertIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 5.2v3.3" />
      <circle cx="8" cy="10.8" r="0.75" fill="currentColor" stroke="none" />
    </Svg>
  )
}

export function QuestionIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M6.5 6.3a1.65 1.65 0 0 1 3.15.65c0 1.05-1.65 1.35-1.65 2.25" />
      <circle cx="8" cy="11.15" r="0.7" fill="currentColor" stroke="none" />
    </Svg>
  )
}

export function TrashIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="M3 4.5h10M6 4.5V3.25A.75.75 0 0 1 6.75 2.5h2.5a.75.75 0 0 1 .75.75V4.5" />
      <path d="M4.5 4.5 5.1 12.75a1 1 0 0 0 1 .95h3.8a1 1 0 0 0 1-.95L11.5 4.5" />
    </Svg>
  )
}

export function PlayIcon(props: IconProps): ReactElement {
  return (
    <Svg size={props.size ?? 14} className={props.className}>
      <path d="M4.5 3.25 12.5 8l-8 4.75v-9.5Z" />
    </Svg>
  )
}
