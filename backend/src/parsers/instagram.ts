import { AppError } from '../errors/app-error'
import type { VideoInfo } from '../types/video'
import type { VideoParser } from './base'

export const INSTAGRAM_HOST_SUFFIXES = ['instagram.com', 'instagr.am'] as const

export type InstagramKind = 'p' | 'reel' | 'tv'

export interface InstagramPostRef {
  kind: InstagramKind
  code: string
}

const CODE = '[A-Za-z0-9_-]{5,30}'
const POST_PATH = new RegExp(`^/(p|reel|reels|tv)/(${CODE})(?:/.*)?$`)
const USER_POST_PATH = new RegExp(`^/[A-Za-z0-9._]{1,30}/(p|reel|reels|tv)/(${CODE})(?:/.*)?$`)
const SHARE_PATH = new RegExp(`^/share/(?:(p|reel|reels|tv)/)?(${CODE})(?:/.*)?$`)
const STORIES_PATH = /^\/stories(?:\/.*)?$/

const DISCORD_BOT_UA = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const MAX_CAROUSEL_ITEMS = 20

function normalizeKind(kind: string): InstagramKind {
  return kind === 'reels' ? 'reel' : (kind as InstagramKind)
}

export function isInstagramHost(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  return INSTAGRAM_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith('.' + suffix))
}

const RESERVED_FIRST_SEGMENTS = new Set([
  'share',
  'stories',
  'p',
  'reel',
  'reels',
  'tv',
  'explore',
  'accounts',
  'direct',
])

export function extractInstagramPost(url: URL): InstagramPostRef | undefined {
  if (!isInstagramHost(url)) return undefined
  const firstSegment = url.pathname.split('/')[1]?.toLowerCase() ?? ''
  const match =
    POST_PATH.exec(url.pathname) ??
    (RESERVED_FIRST_SEGMENTS.has(firstSegment) ? null : USER_POST_PATH.exec(url.pathname))
  if (!match) return undefined
  return { kind: normalizeKind(match[1]!), code: match[2]! }
}

export function isInstagramStories(url: URL): boolean {
  return isInstagramHost(url) && STORIES_PATH.test(url.pathname)
}

export function isInstagramShare(url: URL): boolean {
  return isInstagramHost(url) && SHARE_PATH.test(url.pathname)
}

/** 能识别的 Instagram 链接形态：帖子/Reels、share 短链、Stories。 */
export function isRecognizedInstagramUrl(url: URL): boolean {
  return !!extractInstagramPost(url) || isInstagramShare(url) || isInstagramStories(url)
}

export function canonicalInstagramUrl(ref: InstagramPostRef): string {
  return `https://www.instagram.com/${ref.kind}/${ref.code}/`
}

interface MediaItem {
  index: number
  type: 'video' | 'image'
  url: string
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
}

function decodeEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function metaContent(html: string, property: string): string | undefined {
  const pattern = new RegExp(
    `<meta[^>]+property=["']${property}["'][^>]+content=["']([^"']*)["']`,
    'i',
  )
  const reversed = new RegExp(
    `<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${property}["']`,
    'i',
  )
  const value = pattern.exec(html)?.[1] ?? reversed.exec(html)?.[1]
  return value ? decodeEntities(value) : undefined
}

/** 从 embeds.now 的 embed 页 HTML 里提取全部媒体，按序号排序去重。 */
export function extractEmbedsNowMedia(html: string, code: string): MediaItem[] {
  const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(
    `https://embeds\\.now/media/ig/${escaped}/(\\d+)\\.(mp4|jpg|jpeg|png|webp)`,
    'gi',
  )
  const byIndex = new Map<number, MediaItem>()
  for (const match of html.matchAll(pattern)) {
    const index = Number(match[1])
    if (!byIndex.has(index)) {
      byIndex.set(index, {
        index,
        type: match[2]!.toLowerCase() === 'mp4' ? 'video' : 'image',
        url: match[0],
      })
    }
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index)
}

function toVideoInfo(
  ref: InstagramPostRef,
  media: MediaItem[],
  extra: { title?: string; author?: string; cover?: string },
): VideoInfo {
  const base = {
    platform: 'instagram' as const,
    videoId: ref.code,
    sourceUrl: canonicalInstagramUrl(ref),
    title: extra.title || `Instagram 帖子 ${ref.code}`,
    author: extra.author,
    parseStatus: 'complete' as const,
    parseReason: 'complete' as const,
  }
  if (media.length === 1 && media[0]!.type === 'video') {
    return { ...base, mediaType: 'video', videoUrl: media[0]!.url, cover: extra.cover }
  }
  // 单图、轮播、图文视频混合都走 images[]，顺序与原帖一致。
  return {
    ...base,
    mediaType: 'image',
    images: media.map((item) => ({ url: item.url, watermarkFree: true })),
    cover: extra.cover ?? media.find((item) => item.type === 'image')?.url,
    imagesComplete: true,
  }
}

export class InstagramParser implements VideoParser {
  supports(url: string): boolean {
    try {
      return isRecognizedInstagramUrl(new URL(url))
    } catch {
      return false
    }
  }

  async parse(url: string, signal?: AbortSignal): Promise<VideoInfo> {
    const sourceUrl = new URL(url)
    if (isInstagramStories(sourceUrl)) {
      throw new AppError(
        'UNSUPPORTED_PLATFORM',
        '暂不支持 Instagram Stories，请粘贴帖子或 Reels 链接',
      )
    }
    const ref = extractInstagramPost(sourceUrl) ?? (await this.resolveShare(sourceUrl, signal))
    if (!ref) {
      throw new AppError('VIDEO_NOT_FOUND', '没有从链接中识别到 Instagram 帖子')
    }
    try {
      return await this.parseViaEmbedsNow(ref, signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof AppError && error.code === 'VIDEO_NOT_FOUND') {
        // 主路明确说没媒体（私密/已删）时仍给备路一次机会，两路都空才报错。
      }
      return this.parseViaUu(ref, signal)
    }
  }

  /** share 短链跟随跳转（仅限 Instagram 域名）拿到帖子 code。 */
  private async resolveShare(
    shareUrl: URL,
    signal?: AbortSignal,
  ): Promise<InstagramPostRef | undefined> {
    let current = shareUrl
    for (let hop = 0; hop < 5; hop += 1) {
      const response = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': MOBILE_UA, Accept: 'text/html' },
        signal: withTimeout(signal, 8000),
      }).catch(() => undefined)
      if (!response) return undefined
      if (!response.bodyUsed) void response.body?.cancel().catch(() => {})
      const location = response.headers.get('location')
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return undefined
      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        return undefined
      }
      if (!isInstagramHost(next)) return undefined
      if (isInstagramStories(next)) {
        throw new AppError(
          'UNSUPPORTED_PLATFORM',
          '暂不支持 Instagram Stories，请粘贴帖子或 Reels 链接',
        )
      }
      const ref = extractInstagramPost(next)
      if (ref) return ref
      current = next
    }
    return undefined
  }

  private async parseViaEmbedsNow(ref: InstagramPostRef, signal?: AbortSignal): Promise<VideoInfo> {
    const response = await fetch(`https://embeds.now/instagram.com/${ref.kind}/${ref.code}/`, {
      headers: { 'User-Agent': DISCORD_BOT_UA, Accept: 'text/html' },
      signal: withTimeout(signal, 12000),
    })
    if (!response.ok) throw new Error('embeds.now upstream ' + response.status)
    const html = await response.text()
    const media = extractEmbedsNowMedia(html, ref.code)
    if (!media.length) throw new AppError('VIDEO_NOT_FOUND', 'embeds.now 未返回媒体')
    const author = metaContent(html, 'og:title')
    const description = metaContent(html, 'og:description')
    const cover = metaContent(html, 'og:image')
    return toVideoInfo(ref, media, {
      author: author?.startsWith('@') ? author : undefined,
      title: description?.replace(/\s+/g, ' ').trim().slice(0, 120) || undefined,
      cover: cover && /^https:\/\//.test(cover) ? cover : undefined,
    })
  }

  /**
   * 备路 uuinstagram（InstaFix）：/images/{code}/N 逐个枚举全部媒体
   * （视频也走这个路径，302 到 CDN 的 .mp4），越界返回 200 空响应。
   * 返回 uu 的媒体 URL 本身，不解析成 CDN 签名链。
   */
  private async parseViaUu(ref: InstagramPostRef, signal?: AbortSignal): Promise<VideoInfo> {
    const media: MediaItem[] = []
    for (let index = 1; index <= MAX_CAROUSEL_ITEMS; index += 1) {
      signal?.throwIfAborted()
      const probeUrl = `https://www.uuinstagram.com/images/${ref.code}/${index}`
      let response: Response
      try {
        response = await fetch(probeUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: { 'User-Agent': DISCORD_BOT_UA, Range: 'bytes=0-0' },
          signal: withTimeout(signal, 8000),
        })
      } catch {
        signal?.throwIfAborted()
        break
      }
      if (!response.bodyUsed) void response.body?.cancel().catch(() => {})
      const location = response.headers.get('location')
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) break
      let target: URL
      try {
        target = new URL(location, probeUrl)
      } catch {
        break
      }
      const isVideo = /\.mp4$/i.test(target.pathname)
      media.push({
        index,
        type: isVideo ? 'video' : 'image',
        url: isVideo ? `https://www.uuinstagram.com/videos/${ref.code}/${index}` : probeUrl,
      })
    }
    if (!media.length) {
      throw new AppError(
        'REQUEST_FAILED',
        'Instagram 解析失败，帖子可能为私密账号、已删除，或解析服务暂时不可用',
        502,
      )
    }
    return toVideoInfo(ref, media, {})
  }
}
