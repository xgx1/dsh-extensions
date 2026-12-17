/**
 * Task attachment UI: one shared upload picker (multi-select / drag & drop /
 * paste / progress / retry / remove) used by CreateTaskModal and DispatchModal,
 * plus the read-only task-detail section (image grid + lightbox, inline video
 * playback over the Range-capable read route, and file cards with download).
 */
import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  ApiError,
  LARGE_VIDEO_BYTES,
  MAX_TASK_ATTACHMENTS,
  attachmentDisplayName,
  attachmentKindForFile,
  attachmentReadUrl,
  attachmentUploadUrl,
  formatBytes,
  isVideoFileName,
  lookupTranslation,
  parseApiError,
  type LocaleId,
  type TaskAttachment,
  type TaskRecord,
  type Translate,
} from './model.ts'

export interface AttachmentPickerChange {
  attachments: TaskAttachment[]
  uploading: boolean
}

export interface TaskAttachmentPickerProps {
  localeId?: LocaleId
  disabled?: boolean
  /** Called whenever the completed refs or the uploading flag change. */
  onChange?: (state: AttachmentPickerChange) => void
}

type UploadStatus = 'uploading' | 'done' | 'error'

interface PickerItem {
  key: string
  file: File
  name: string
  size: number
  kind: 'image' | 'file'
  previewUrl: string | null
  status: UploadStatus
  progress: number
  attachment: TaskAttachment | null
  error: string | null
}

export interface UploadHandle {
  promise: Promise<TaskAttachment>
  abort: () => void
}

function makePreviewUrl(file: File): string | null {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null
  try { return URL.createObjectURL(file) } catch { return null }
}

function revokePreviewUrl(url: string | null): void {
  if (url === null) return
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
  try { URL.revokeObjectURL(url) } catch { /* already gone */ }
}

/** Upload one file via XHR so `upload.onprogress` can drive the progress bar. */
export function uploadTaskAttachment(file: File, kind: 'image' | 'file', onProgress: (percent: number) => void): UploadHandle {
  let request: XMLHttpRequest | null = null
  let settled = false
  const promise = new Promise<TaskAttachment>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    request = xhr
    xhr.open('POST', attachmentUploadUrl(file.name, kind), true)
    if (kind === 'image') {
      const mediaType = (file.type || 'image/png').split(';')[0]!.trim().toLowerCase()
      xhr.setRequestHeader('content-type', mediaType)
    }
    if (xhr.upload !== null && xhr.upload !== undefined) {
      xhr.upload.onprogress = (event) => {
        if (settled) return
        const total = typeof event.total === 'number' ? event.total : 0
        const loaded = typeof event.loaded === 'number' ? event.loaded : 0
        const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0
        onProgress(percent)
      }
    }
    xhr.onload = () => {
      if (settled) return
      settled = true
      let parsed: unknown = undefined
      if (xhr.responseText) { try { parsed = JSON.parse(xhr.responseText) as unknown } catch { parsed = xhr.responseText } }
      if (xhr.status >= 200 && xhr.status < 300) {
        const payload = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>
        const payloadKind = payload['kind']
        const attachment = payload['attachment']
        if ((payloadKind === 'image' || payloadKind === 'file') && typeof attachment === 'object' && attachment !== null) {
          resolve({ kind: payloadKind, attachment } as TaskAttachment)
          return
        }
        reject(new ApiError(xhr.status, 'invalid upload response', 'INVALID_RESPONSE'))
        return
      }
      reject(parseApiError(xhr.status, parsed))
    }
    xhr.onerror = () => {
      if (settled) return
      settled = true
      reject(new ApiError(0, 'network error', 'NETWORK_ERROR'))
    }
    xhr.onabort = () => {
      if (settled) return
      settled = true
      reject(new ApiError(0, 'upload aborted', 'ABORTED'))
    }
    try { xhr.send(file) } catch (error) {
      if (!settled) { settled = true; reject(error instanceof Error ? error : new Error(String(error))) }
    }
  })
  return {
    promise,
    abort: () => {
      if (settled) return
      try { request?.abort() } catch { /* ignore */ }
    },
  }
}

function describeUploadError(error: unknown, t: Translate): string {
  if (error instanceof ApiError) {
    if (error.code === 'IMAGE_TOO_LARGE' || error.code === 'IMAGES_TOO_LARGE') return t('attachImageTooLarge')
    if (error.code === 'UNSUPPORTED_IMAGE_TYPE') return t('attachUnsupportedImage')
    if (error.code === 'ABORTED' || error.code === 'NETWORK_ERROR') return t('attachFailed')
    return error.message || t('attachFailed')
  }
  return error instanceof Error && error.message !== '' ? error.message : t('attachFailed')
}

export function TaskAttachmentPicker({ localeId = 'zh', disabled = false, onChange }: TaskAttachmentPickerProps) {
  const t: Translate = (key) => lookupTranslation(localeId, key)
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const dropzoneRef = useRef<HTMLDivElement | null>(null)
  const addFilesRef = useRef<(files: readonly File[]) => void>(() => {})
  const [items, setItems] = useState<PickerItem[]>([])
  const [pickerError, setPickerError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const itemsRef = useRef<PickerItem[]>([])
  itemsRef.current = items
  const abortMapRef = useRef(new Map<string, () => void>())
  const previewsRef = useRef(new Set<string>())
  const keySeqRef = useRef(0)
  const aliveRef = useRef(true)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const textRef = useRef(t)
  textRef.current = t

  const uploading = items.some((item) => item.status === 'uploading')

  useEffect(() => {
    const done = items
      .filter((item) => item.status === 'done' && item.attachment !== null)
      .map((item) => item.attachment as TaskAttachment)
    onChangeRef.current?.({ attachments: done, uploading: items.some((item) => item.status === 'uploading') })
  }, [items])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      for (const abort of abortMapRef.current.values()) abort()
      abortMapRef.current.clear()
      for (const url of previewsRef.current) revokePreviewUrl(url)
      previewsRef.current.clear()
    }
  }, [])

  const startUpload = (key: string, file: File, kind: 'image' | 'file'): void => {
    const handle = uploadTaskAttachment(file, kind, (percent) => {
      if (!aliveRef.current) return
      setItems((prev) => prev.map((item) => (item.key === key ? { ...item, progress: percent } : item)))
    })
    abortMapRef.current.set(key, handle.abort)
    handle.promise.then((attachment) => {
      abortMapRef.current.delete(key)
      if (!aliveRef.current) return
      setItems((prev) => prev.map((item) => (
        item.key === key ? { ...item, status: 'done', progress: 100, attachment, error: null } : item
      )))
    }).catch((error: unknown) => {
      abortMapRef.current.delete(key)
      if (!aliveRef.current) return
      const message = describeUploadError(error, textRef.current)
      setItems((prev) => {
        if (!prev.some((item) => item.key === key)) return prev
        return prev.map((item) => (
          item.key === key ? { ...item, status: 'error', error: message } : item
        ))
      })
    })
  }

  const addFiles = (incoming: readonly File[]): void => {
    if (disabled || incoming.length === 0) return
    setPickerError(null)
    const current = itemsRef.current
    const remaining = Math.max(0, MAX_TASK_ATTACHMENTS - current.length)
    const accepted = incoming.slice(0, remaining)
    if (accepted.length < incoming.length) setPickerError(textRef.current('attachLimitReached'))
    if (accepted.length === 0) return
    const created: PickerItem[] = accepted.map((file) => {
      keySeqRef.current += 1
      const kind = attachmentKindForFile(file)
      const previewUrl = kind === 'image' ? makePreviewUrl(file) : null
      if (previewUrl !== null) previewsRef.current.add(previewUrl)
      return {
        key: `att-${keySeqRef.current}`,
        file,
        name: file.name || 'file',
        size: typeof file.size === 'number' ? file.size : 0,
        kind,
        previewUrl,
        status: 'uploading',
        progress: 0,
        attachment: null,
        error: null,
      }
    })
    itemsRef.current = [...current, ...created]
    setItems((prev) => [...prev, ...created])
    for (const item of created) startUpload(item.key, item.file, item.kind)
  }
  addFilesRef.current = addFiles

  // Allow pasting images/files anywhere while the picker is open (e.g. while the
  // modal textarea has focus), skipping pastes the dropzone already handled.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      if (disabled || event.defaultPrevented) return
      const files = event.clipboardData?.files
      if (files === undefined || files === null || files.length === 0) return
      const target = event.target as Node | null
      const zone = dropzoneRef.current
      if (zone !== null && target !== null && typeof zone.contains === 'function' && zone.contains(target)) return
      event.preventDefault()
      addFilesRef.current(Array.from(files))
    }
    document.addEventListener('paste', onPaste as unknown as EventListener)
    return () => { document.removeEventListener('paste', onPaste as unknown as EventListener) }
  }, [disabled])

  const retryItem = (key: string): void => {
    const target = itemsRef.current.find((item) => item.key === key)
    if (target === undefined || target.status !== 'error') return
    setItems((prev) => prev.map((item) => (
      item.key === key ? { ...item, status: 'uploading', progress: 0, error: null } : item
    )))
    startUpload(key, target.file, target.kind)
  }

  const removeItem = (key: string): void => {
    const abort = abortMapRef.current.get(key)
    if (abort !== undefined) { abort(); abortMapRef.current.delete(key) }
    const target = itemsRef.current.find((item) => item.key === key)
    if (target?.previewUrl) { revokePreviewUrl(target.previewUrl); previewsRef.current.delete(target.previewUrl) }
    itemsRef.current = itemsRef.current.filter((item) => item.key !== key)
    setItems((prev) => prev.filter((item) => item.key !== key))
  }

  const renderItem = (item: PickerItem): ReactNode => {
    const video = isVideoFileName(item.name)
    const largeVideo = item.kind === 'file' && video && item.size >= LARGE_VIDEO_BYTES
    const badge = item.kind === 'image' ? 'IMG' : video ? 'VID' : 'FILE'
    return (
      <li key={item.key} className="dsh-taskm-attach-upload-item" data-attachment-item={item.key} data-attachment-kind={item.kind} data-attachment-status={item.status}>
        {item.kind === 'image' && item.previewUrl !== null
          ? <img className="dsh-taskm-attach-upload-thumb" src={item.previewUrl} alt={item.name} />
          : <span className="dsh-taskm-attach-file-badge" aria-hidden="true">{badge}</span>}
        <div className="dsh-taskm-attach-upload-body">
          <div className="dsh-taskm-attach-upload-head">
            <span className="dsh-taskm-attach-name" title={item.name}>{item.name}</span>
            <span className="dsh-taskm-attach-size">{formatBytes(item.size)}</span>
          </div>
          {item.status === 'uploading' ? (
            <>
              <span className="dsh-taskm-attach-status" data-attachment-status-text="uploading">{`${t('attachUploading')} ${item.progress}%`}</span>
              <div className="dsh-taskm-upload-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={item.progress}>
                <div className="dsh-taskm-upload-fill" style={{ width: `${item.progress}%` }} />
              </div>
            </>
          ) : null}
          {item.status === 'error' ? (
            <span className="dsh-taskm-attach-error" role="alert" data-attachment-error="">{item.error ?? t('attachFailed')}</span>
          ) : null}
          {item.status === 'done' ? (
            <span className="dsh-taskm-attach-status" data-attachment-status-text="done">{t('attachDone')}</span>
          ) : null}
          {largeVideo ? <span className="dsh-taskm-attach-note" data-large-video-hint="">{t('attachLargeVideoHint')}</span> : null}
        </div>
        <div className="dsh-taskm-attach-item-actions">
          {item.status === 'error' ? (
            <button type="button" className="dsh-taskm-btn dsh-taskm-btn-xs" data-attachment-retry={item.key} onClick={() => retryItem(item.key)}>{t('attachRetry')}</button>
          ) : null}
          <button type="button" className="dsh-taskm-btn dsh-taskm-btn-xs" data-attachment-remove={item.key} aria-label={`${t('attachRemove')} ${item.name}`} onClick={() => removeItem(item.key)}>{t('attachRemove')}</button>
        </div>
      </li>
    )
  }

  return (
    <div className="dsh-taskm-field dsh-taskm-attach-picker" data-task-attachment-picker="">
      <label htmlFor={inputId}>{t('attachPickerTitle')}</label>
      <input
        ref={inputRef}
        id={inputId}
        className="dsh-taskm-attach-input"
        data-attachment-input=""
        type="file"
        multiple
        accept="image/*,video/*"
        disabled={disabled}
        onChange={(event) => {
          const files = event.target.files ? Array.from(event.target.files) : []
          try { event.target.value = '' } catch { /* ignore */ }
          addFiles(files)
        }}
      />
      <div
        ref={dropzoneRef}
        className={dragOver ? 'dsh-taskm-attach-drop is-drag' : 'dsh-taskm-attach-drop'}
        data-attachment-dropzone=""
        role="button"
        tabIndex={0}
        aria-disabled={disabled ? 'true' : undefined}
        onClick={() => { if (!disabled) inputRef.current?.click() }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            if (!disabled) inputRef.current?.click()
          }
        }}
        onDragOver={(event) => { event.preventDefault(); if (!disabled) setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragOver(false)
          if (disabled) return
          const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : []
          addFiles(files)
        }}
        onPaste={(event) => {
          const files = event.clipboardData?.files
          if (files === undefined || files === null || files.length === 0) return
          event.preventDefault()
          addFiles(Array.from(files))
        }}
      >
        <span className="dsh-taskm-attach-drop-title">{t('attachDropTitle')}</span>
        <span className="dsh-taskm-hint-inline">{t('attachDropHint')}</span>
      </div>
      {items.length > 0 ? <ul className="dsh-taskm-attach-upload-list" data-attachment-list="">{items.map(renderItem)}</ul> : null}
      {pickerError !== null ? <div className="dsh-taskm-attach-error" role="alert">{pickerError}</div> : null}
      {uploading ? <span className="dsh-taskm-hint-inline" role="status">{t('attachUploadingBlocked')}</span> : null}
    </div>
  )
}

export interface TaskAttachmentsProps {
  task: Pick<TaskRecord, 'id' | 'attachments'>
  localeId?: LocaleId
}

export function TaskAttachments({ task, localeId = 'zh' }: TaskAttachmentsProps) {
  const t: Translate = (key) => lookupTranslation(localeId, key)
  const attachments = task.attachments ?? []
  const [lightbox, setLightbox] = useState<{ taskId: string; url: string; name: string } | null>(null)
  const activeLightbox = lightbox !== null && lightbox.taskId === task.id ? lightbox : null

  // Switching tasks must drop any open preview so a stale image never leaks across tasks.
  useEffect(() => { setLightbox(null) }, [task.id])

  useEffect(() => {
    if (activeLightbox === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') { event.preventDefault(); setLightbox(null) }
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [activeLightbox])

  if (attachments.length === 0) return null

  return (
    <div className="dsh-taskm-section dsh-taskm-attachments" data-task-attachments={task.id}>
      <h3 className="dsh-taskm-section-title">{`${t('attachSectionTitle')} (${attachments.length})`}</h3>
      <div className="dsh-taskm-attach-grid">
        {attachments.map((item, index) => {
          const attachmentId = item.attachment.attachmentId
          const url = attachmentReadUrl(task.id, attachmentId)
          const key = `${attachmentId}-${index}`
          const name = attachmentDisplayName(item)
          const title = `${name} · ${item.attachment.bytes} B (${formatBytes(item.attachment.bytes)})`
          if (item.kind === 'image') {
            return (
              <button
                key={key}
                type="button"
                className="dsh-taskm-attach-item dsh-taskm-attach-image"
                data-attachment-id={attachmentId}
                data-attachment-kind="image"
                title={title}
                aria-label={`${t('attachLightboxLabel')}: ${name}`}
                onClick={() => setLightbox({ taskId: task.id, url, name })}
              >
                <img className="dsh-taskm-attach-img" loading="lazy" src={url} alt={name || t('attachImageAlt')} />
                <span className="dsh-taskm-attach-meta">
                  <span className="dsh-taskm-attach-name">{name}</span>
                  <span className="dsh-taskm-attach-size">{formatBytes(item.attachment.bytes)}</span>
                </span>
              </button>
            )
          }
          if (isVideoFileName(name)) {
            return (
              <div
                key={key}
                className="dsh-taskm-attach-item dsh-taskm-attach-video-card"
                data-attachment-id={attachmentId}
                data-attachment-kind="video"
                title={title}
              >
                <video className="dsh-taskm-attach-video" controls preload="metadata" src={url} />
                <div className="dsh-taskm-attach-meta">
                  <span className="dsh-taskm-attach-name" title={name}>{name}</span>
                  <span className="dsh-taskm-attach-size">{formatBytes(item.attachment.bytes)}</span>
                  <a className="dsh-taskm-btn dsh-taskm-btn-xs" href={url} download={name}>{t('attachDownload')}</a>
                </div>
                {item.attachment.bytes >= LARGE_VIDEO_BYTES ? (
                  <span className="dsh-taskm-attach-note" data-large-video-hint="">{t('attachLargeVideoHint')}</span>
                ) : null}
                <span className="dsh-taskm-hint-inline">{t('attachVideoPlaybackHint')}</span>
              </div>
            )
          }
          return (
            <div
              key={key}
              className="dsh-taskm-attach-item dsh-taskm-attach-file"
              data-attachment-id={attachmentId}
              data-attachment-kind="file"
              title={title}
            >
              <span className="dsh-taskm-attach-file-badge" aria-hidden="true">FILE</span>
              <span className="dsh-taskm-attach-meta">
                <span className="dsh-taskm-attach-name" title={name}>{name}</span>
                <span className="dsh-taskm-attach-size">{formatBytes(item.attachment.bytes)}</span>
                <a className="dsh-taskm-btn dsh-taskm-btn-xs" href={url} download={name}>{t('attachDownload')}</a>
              </span>
            </div>
          )
        })}
      </div>
      {activeLightbox !== null ? (
        <div
          className="dsh-taskm-lightbox"
          data-image-lightbox=""
          role="dialog"
          aria-modal="true"
          aria-label={activeLightbox.name}
          onClick={(event) => { if (event.target === event.currentTarget) setLightbox(null) }}
        >
          <button type="button" className="dsh-taskm-btn dsh-taskm-lightbox-close" aria-label={t('close')} onClick={() => setLightbox(null)}>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" /></svg>
          </button>
          <img className="dsh-taskm-lightbox-img" src={activeLightbox.url} alt={activeLightbox.name} />
        </div>
      ) : null}
    </div>
  )
}
