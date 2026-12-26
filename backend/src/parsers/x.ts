import { AppError } from '../errors/app-error'
import type { VideoInfo } from '../types/video'
import type { VideoParser } from './base'

export const X_HOST_SUFFIXES = ['x.com', 'twitter.com'] as const

const STATUS_PATH = /^\/(?:[A-Za-z0-9_]{1,15}|i)\/status(?:es)?\/(\d{1,25})(?:\/.*)?$/

export function extractXStatusId(url: URL): string | undefined {
  const host = url.hostname.toLowerCase()
  if (!X_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix))) {
    return undefined
  }
  return STATUS_PATH.exec(url.pathname)?.[1]
}

interface FxFormat {
  url?: string
  bitrate?: number
  container?: string
}
interface FxMedia {
  type?: string
  url?: string
  thumbnail_url?: string
  duration?: number
  formats?: FxFormat[]
}
interface FxTweet {
  text?: string
  author?: { name?: string; screen_name?: string }
  media?: { videos?: FxMedia[]; photos?: FxMedia[]; all?: FxMedia[] }
}

interface VxMedia {
  type?: string
  url?: string
  thumbnail_url?: string
  duration_millis?: number
}
interface VxTweet {
  text?: string
  user_name?: string
  user_screen_name?: string
  media_extended?: VxMedia[]
}

function truncateTitle(text: string | undefined, fallback: string): string {
  const cleaned = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return fallback
  return cleaned.length > 120 ? cleaned.slice(0, 120) + '…' : cleaned
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(15000)])
    : AbortSignal.timeout(15000)
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'video-parser/1.0' },
    signal: requestSignal,
  })
  if (!response.ok) throw new Error('upstream ' + response.status)
  return (await response.json()) as T
}

function bestMp4(media: FxMedia): string | undefined {
  const mp4s = (media.formats ?? []).filter(
    (format) => format.container === 'mp4' && typeof format.url === 'string',
  )
  if (mp4s.length) {
    return mp4s.reduce((best, format) =>
      (format.bitrate ?? 0) > (best.bitrate ?? 0) ? format : best,
    ).url
  }
  return typeof media.url === 'string' && media.url.includes('.mp4') ? media.url : undefined
}

export class XParser implements VideoParser {
  supports(url: string): boolean {
    try {
      return !!extractXStatusId(new URL(url))
    } catch {
      return false
    }
  }

  async parse(url: string, signal?: AbortSignal): Promise<VideoInfo> {
    const sourceUrl = new URL(url)
    const statusId = extractXStatusId(sourceUrl)
    if (!statusId) throw new AppError('VIDEO_NOT_FOUND', '没有从链接中识别到 X 帖子 ID')
    try {
      return await this.parseViaFx(statusId, sourceUrl, signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof AppError && error.code === 'VIDEO_NOT_FOUND') throw error
      return this.parseViaVx(statusId, sourceUrl, signal)
    }
  }

  private async parseViaFx(
    statusId: string,
    sourceUrl: URL,
    signal?: AbortSignal,
  ): Promise<VideoInfo> {
    const data = await fetchJson<{ code?: number; tweet?: FxTweet }>(
      'https://api.fxtwitter.com/status/' + statusId,
      signal,
    )
    const tweet = data.tweet
    if (!tweet) throw new Error('fx empty')
    const author = tweet.author?.name
      ? tweet.author.name + (tweet.author.screen_name ? ' (@' + tweet.author.screen_name + ')' : '')
      : tweet.author?.screen_name
    const base = {
      platform: 'x' as const,
      videoId: statusId,
      sourceUrl: sourceUrl.toString(),
      title: truncateTitle(tweet.text, 'X 帖子 ' + statusId),
      author,
      parseStatus: 'complete' as const,
      parseReason: 'complete' as const,
    }
    const video = (tweet.media?.videos ?? tweet.media?.all ?? []).find(
      (media) => media.type === 'video' || media.type === 'gif',
    )
    if (video) {
      const videoUrl = bestMp4(video)
      if (videoUrl) {
        return {
          ...base,
          mediaType: 'video',
          videoUrl,
          cover: video.thumbnail_url,
          duration: video.duration ? Math.round(video.duration * 1000) : undefined,
        }
      }
    }
    const photos = (tweet.media?.photos ?? tweet.media?.all ?? []).filter(
      (media) => media.type === 'photo' && typeof media.url === 'string',
    )
    if (photos.length) {
      return {
        ...base,
        mediaType: 'image',
        images: photos.map((photo) => ({ url: photo.url as string, watermarkFree: true })),
        cover: photos[0]?.url,
        imagesComplete: true,
      }
    }
    throw new AppError('VIDEO_NOT_FOUND', '这条 X 帖子没有可下载的视频或图片')
  }

  private async parseViaVx(
    statusId: string,
    sourceUrl: URL,
    signal?: AbortSignal,
  ): Promise<VideoInfo> {
    let tweet: VxTweet
    try {
      tweet = await fetchJson<VxTweet>(
        'https://api.vxtwitter.com/Twitter/status/' + statusId,
        signal,
      )
    } catch {
      signal?.throwIfAborted()
      throw new AppError('REQUEST_FAILED', 'X 解析失败，帖子可能不存在、已删除或为私密账号', 502)
    }
    const base = {
      platform: 'x' as const,
      videoId: statusId,
      sourceUrl: sourceUrl.toString(),
      title: truncateTitle(tweet.text, 'X 帖子 ' + statusId),
      author: tweet.user_name
        ? tweet.user_name + (tweet.user_screen_name ? ' (@' + tweet.user_screen_name + ')' : '')
        : tweet.user_screen_name,
      parseStatus: 'complete' as const,
      parseReason: 'complete' as const,
    }
    const media = tweet.media_extended ?? []
    const video = media.find((item) => item.type === 'video' || item.type === 'gif')
    if (video?.url) {
      return {
        ...base,
        mediaType: 'video',
        videoUrl: video.url,
        cover: video.thumbnail_url,
        duration: video.duration_millis,
      }
    }
    const photos = media.filter((item) => item.type === 'image' && item.url)
    if (photos.length) {
      return {
        ...base,
        mediaType: 'image',
        images: photos.map((photo) => ({ url: photo.url as string, watermarkFree: true })),
        cover: photos[0]?.url,
        imagesComplete: true,
      }
    }
    throw new AppError('VIDEO_NOT_FOUND', '这条 X 帖子没有可下载的视频或图片')
  }
}
