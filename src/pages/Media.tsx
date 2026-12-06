import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { MediaModal } from '../components/media/MediaModal'
import { useAuth } from '../context/AuthContext'
import { useFavorites } from '../context/FavoritesContext'
import { ApiError, fetchMediaItem } from '../lib/api'
import type { MediaItem } from '../types/media'

export default function Media() {
  const { mediaUuid = '' } = useParams()
  const navigate = useNavigate()
  const { user, loading: authLoading } = useAuth()
  const { isFavorite, toggleFavorite } = useFavorites()
  const requestKey = `${mediaUuid}:${user?.uuid ?? ''}`
  const [result, setResult] = useState<{ key: string; item?: MediaItem; error?: string } | null>(null)

  useEffect(() => {
    if (authLoading) return
    let cancelled = false
    setResult(null)
    void fetchMediaItem(mediaUuid)
      .then((item) => {
        if (!cancelled) setResult({ key: requestKey, item })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        let message = 'Не удалось загрузить медиа. Попробуйте обновить страницу.'
        if (error instanceof ApiError && error.status === 404) {
          message = 'Файл не найден. Возможно, он был удалён.'
        } else if (error instanceof ApiError && error.status === 403) {
          message = user
            ? 'У вас нет доступа к этому файлу.'
            : 'Для просмотра этого файла войдите в аккаунт с доступом через форму вверху страницы.'
        }
        setResult({ key: requestKey, error: message })
      })
    return () => { cancelled = true }
  }, [authLoading, mediaUuid, requestKey, user])

  const currentResult = !authLoading && result?.key === requestKey ? result : null

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 text-slate-50">
      <Link to="/gallery" className="text-sm text-sky-400 hover:text-sky-300">Перейти в галерею</Link>
      {!currentResult ? (
        <p className="mt-8 text-sm text-slate-400">Загрузка медиа...</p>
      ) : currentResult.error ? (
        <p role="alert" className="mt-8 rounded-2xl border border-red-700/40 bg-red-950/30 px-4 py-3 text-sm text-red-300">
          {currentResult.error}
        </p>
      ) : (
        <MediaModal
          item={currentResult.item ?? null}
          open={Boolean(currentResult.item)}
          onClose={() => navigate('/gallery', { replace: true })}
          isFavorite={isFavorite}
          onToggleFavorite={toggleFavorite}
        />
      )}
    </div>
  )
}
