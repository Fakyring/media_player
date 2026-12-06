/** @file Simple fullscreen modal for displaying media player. */

import { useEffect, useState } from 'react'
import type { MediaItem } from '../../types/media'
import { MediaPlayer } from './MediaPlayer'
import { Check, ChevronLeft, ChevronRight, Link, X, Star } from 'lucide-react'

/**
 * Props for MediaModal component.
 */
interface MediaModalProps {
  /** Media item to display, or null if closed. */
  item: MediaItem | null
  /** Controls whether the modal is visible. */
  open: boolean
  /** Called when user closes the modal. */
  onClose: () => void
  /** Returns true if the item is in favorites. */
  isFavorite: (id: string) => boolean
  /** Toggles favorite state for the item. */
  onToggleFavorite: (id: string) => void
  onNavigate?: (direction: -1 | 1) => void
  canNavigatePrevious?: boolean
  canNavigateNext?: boolean
}

/**
 * MediaModal renders a fullscreen overlay with MediaPlayer and basic controls.
 */
export function MediaModal({
  item,
  open,
  onClose,
  isFavorite,
  onToggleFavorite,
  onNavigate,
  canNavigatePrevious = false,
  canNavigateNext = false,
}: MediaModalProps) {
  const [fitMode, setFitMode] = useState<'contain' | 'video'>(() => item?.type === 'video' ? 'video' : 'contain')
  const [aspectRatio, setAspectRatio] = useState(16 / 9)
  const [shareResult, setShareResult] = useState<{ uuid: string; url: string; copied: boolean } | null>(null)

  useEffect(() => {
    setShareResult(null)
  }, [open, item?.uuid])

  useEffect(() => {
    if (!item) return
    setFitMode(item.type === 'video' ? 'video' : 'contain')
  }, [item?.uuid, item?.type])

  useEffect(() => {
    if (!open || !item || !onNavigate) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return
      if (event.key === 'ArrowLeft' && canNavigatePrevious) {
        event.preventDefault()
        onNavigate(-1)
      } else if (event.key === 'ArrowRight' && canNavigateNext) {
        event.preventDefault()
        onNavigate(1)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, item, onNavigate, canNavigatePrevious, canNavigateNext])

  if (!open || !item) return null

  const favorite = isFavorite(item.id)
  const fittedWidth = `min(95vw, ${Math.max(0.5, aspectRatio) * 82}vh)`
  const currentShareResult = shareResult?.uuid === item.uuid ? shareResult : null

  const copyLink = async () => {
    const url = new URL(window.location.href)
    url.search = ''
    url.hash = `/media/${encodeURIComponent(item.uuid)}`
    let copied = false
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(url.href)
        copied = true
      } catch {
        // Try the same fallback used on HTTP, where Clipboard API is unavailable.
      }
    }

    if (!copied) {
      const previousFocus = document.activeElement
      const field = document.createElement('textarea')
      field.value = url.href
      field.readOnly = true
      field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
      document.body.appendChild(field)

      try {
        field.focus({ preventScroll: true })
        field.select()
        field.setSelectionRange(0, field.value.length)
        copied = document.execCommand('copy')
      } catch {
        // Leave the manual copy field available if the browser blocks both methods.
      } finally {
        field.remove()
        if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true })
      }
    }

    setShareResult({ uuid: item.uuid, url: url.href, copied })
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/80 px-3 py-4"
      onClick={onClose}
    >
      <div
        style={fitMode === 'video' && item.type === 'video' ? { width: fittedWidth } : undefined}
        className={`relative flex ${fitMode === 'video' && item.type === 'video' ? 'max-h-[95vh]' : 'h-full w-full max-w-5xl'} flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-950 shadow-2xl shadow-black/80`}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-4 py-2.5">
          <div className="flex min-w-0 max-w-full flex-col">
            <h2 className="truncate text-sm font-medium text-slate-100">{item.title}</h2>
            <p className="truncate text-xs text-slate-400">
              {item.type === 'video' ? 'Видео' : 'Картинка'} • {item.categories.join(', ') || 'Без категории'} • Автор: {item.authorName}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {item.type === 'video' && (
              <div className="flex rounded-full bg-slate-900 p-0.5" aria-label="Масштаб видео">
                <button
                  type="button"
                  aria-pressed={fitMode === 'contain'}
                  onClick={() => setFitMode('contain')}
                  className={`rounded-full px-2.5 py-1 text-[11px] ${fitMode === 'contain' ? 'bg-sky-500 text-slate-950' : 'text-slate-300 hover:bg-slate-800'}`}
                >
                  Вписать
                </button>
                <button
                  type="button"
                  aria-pressed={fitMode === 'video'}
                  onClick={() => setFitMode('video')}
                  className={`rounded-full px-2.5 py-1 text-[11px] ${fitMode === 'video' ? 'bg-sky-500 text-slate-950' : 'text-slate-300 hover:bg-slate-800'}`}
                >
                  По размеру видео
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => void copyLink()}
              aria-label={currentShareResult?.copied ? 'Ссылка скопирована' : 'Копировать ссылку'}
              title="Копировать ссылку"
              className="inline-flex h-8 items-center justify-center gap-1 rounded-full bg-slate-900 px-3 text-xs text-slate-200 hover:bg-slate-800"
            >
              {currentShareResult?.copied ? <Check className="h-4 w-4" /> : <Link className="h-4 w-4" />}
              <span className="sr-only sm:not-sr-only" role="status">
                {currentShareResult?.copied ? 'Скопировано' : 'Копировать ссылку'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onToggleFavorite(item.id)}
              className="inline-flex h-8 items-center justify-center gap-1 rounded-full bg-slate-900 px-3 text-xs text-slate-200 hover:bg-slate-800"
            >
              <Star
                className={`h-4 w-4 text-amber-400 ${
                  favorite ? 'fill-amber-400' : 'fill-transparent'
                }`}
              />
              <span className="hidden sm:inline">
                {favorite ? 'В избранном' : 'В избранное'}
              </span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-slate-900 text-slate-200 hover:bg-slate-800"
              aria-label="Закрыть"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </header>

        {currentShareResult && !currentShareResult.copied && (
          <label className="block border-b border-slate-800 px-4 py-3 text-xs text-slate-300">
            Скопируйте ссылку вручную
            <input
              type="text"
              readOnly
              autoFocus
              value={currentShareResult.url}
              onFocus={(event) => event.currentTarget.select()}
              onClick={(event) => event.currentTarget.select()}
              className="mt-2 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-slate-100"
            />
          </label>
        )}

        <div
          style={fitMode === 'video' && item.type === 'video' ? { aspectRatio, maxHeight: '82vh' } : undefined}
          className={`min-h-0 bg-black ${fitMode === 'video' && item.type === 'video' ? 'w-full flex-none' : 'flex-1'}`}
        >
          <MediaPlayer item={item} onAspectRatioChange={setAspectRatio} />
        </div>
        {onNavigate && (
          <>
            <button
              type="button"
              aria-label="Предыдущее медиа"
              disabled={!canNavigatePrevious}
              onClick={() => onNavigate(-1)}
              className="absolute left-3 top-1/2 z-10 inline-flex h-12 w-12 -translate-y-1/2 items-center justify-center rounded-full border border-white/20 bg-white/15 text-white/90 shadow-lg backdrop-blur-sm transition hover:bg-white/30 disabled:cursor-default disabled:opacity-25 sm:left-5 sm:h-14 sm:w-14"
            >
              <ChevronLeft className="h-7 w-7" />
            </button>
            <button
              type="button"
              aria-label="Следующее медиа"
              disabled={!canNavigateNext}
              onClick={() => onNavigate(1)}
              className="absolute right-3 top-1/2 z-10 inline-flex h-12 w-12 -translate-y-1/2 items-center justify-center rounded-full border border-white/20 bg-white/15 text-white/90 shadow-lg backdrop-blur-sm transition hover:bg-white/30 disabled:cursor-default disabled:opacity-25 sm:right-5 sm:h-14 sm:w-14"
            >
              <ChevronRight className="h-7 w-7" />
            </button>
          </>
        )}
      </div>
    </div>
  )
}
