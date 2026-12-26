import { afterEach, expect, test, vi } from 'vitest'
import { parseVideo } from '../backend/src/services/parse-service'
import { extractEmbedsNowMedia, extractInstagramPost } from '../backend/src/parsers/instagram'

afterEach(() => vi.unstubAllGlobals())

function embedsHtml(code, media, author = '@nasa') {
  const tags = media
    .map(
      (item) => `<meta property="og:image" content="https://embeds.now/media/ig/${code}/${item}"/>`,
    )
    .join('')
  return `<html><head><meta property="og:title" content="${author}"/><meta property="og:description" content=""/>${tags}</head></html>`
}

function stubFetch(handler) {
  const fetchMock = vi.fn(async (url, init) => handler(String(url), init))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

test('recognizes p/reel/reels/tv, username prefix and strips query params', () => {
  expect(extractInstagramPost(new URL('https://www.instagram.com/p/ABC123_-x/'))).toEqual({
    kind: 'p',
    code: 'ABC123_-x',
  })
  expect(
    extractInstagramPost(new URL('https://www.instagram.com/reels/ABC123_-x/?igsh=zzz')),
  ).toEqual({ kind: 'reel', code: 'ABC123_-x' })
  expect(extractInstagramPost(new URL('https://www.instagram.com/tv/ABC123_-x/'))).toEqual({
    kind: 'tv',
    code: 'ABC123_-x',
  })
  expect(
    extractInstagramPost(new URL('https://www.instagram.com/nasa/p/ABC123_-x/?img_index=2')),
  ).toEqual({ kind: 'p', code: 'ABC123_-x' })
  expect(extractInstagramPost(new URL('https://instagr.am/reel/ABC123_-x/'))).toEqual({
    kind: 'reel',
    code: 'ABC123_-x',
  })
  expect(extractInstagramPost(new URL('https://www.instagram.com/nasa/'))).toBeUndefined()
  expect(extractInstagramPost(new URL('https://example.com/p/ABC123_-x/'))).toBeUndefined()
})

test('extracts and orders embeds.now media, deduped', () => {
  const html = [
    'https://embeds.now/media/ig/CODE12345/2.jpg',
    'https://embeds.now/media/ig/CODE12345/1.jpg',
    'https://embeds.now/media/ig/CODE12345/2.jpg',
    'https://embeds.now/media/ig/OTHER9999/1.mp4',
  ].join(' ')
  expect(extractEmbedsNowMedia(html, 'CODE12345')).toEqual([
    { index: 1, type: 'image', url: 'https://embeds.now/media/ig/CODE12345/1.jpg' },
    { index: 2, type: 'image', url: 'https://embeds.now/media/ig/CODE12345/2.jpg' },
  ])
})

test('parses a Reel via embeds.now into videoUrl, from share text', async () => {
  stubFetch(async (url) => {
    expect(url).toBe('https://embeds.now/instagram.com/reel/DggJ6HXJodo/')
    return new Response(embedsHtml('DggJ6HXJodo', ['1.mp4']), { status: 200 })
  })
  const result = await parseVideo(
    '看看这个 https://www.instagram.com/reel/DggJ6HXJodo/?igsh=abc123 好看',
  )
  expect(result.platform).toBe('instagram')
  expect(result.mediaType).toBe('video')
  expect(result.videoUrl).toBe('https://embeds.now/media/ig/DggJ6HXJodo/1.mp4')
  expect(result.author).toBe('@nasa')
  expect(result.sourceUrl).toBe('https://www.instagram.com/reel/DggJ6HXJodo/')
})

test('parses a carousel into ordered images', async () => {
  stubFetch(
    async () =>
      new Response(embedsHtml('DgqSvVqn29N', ['1.jpg', '2.jpg', '3.jpg']), { status: 200 }),
  )
  const result = await parseVideo('https://www.instagram.com/nasa/p/DgqSvVqn29N/?img_index=2')
  expect(result.mediaType).toBe('image')
  expect(result.images.map((image) => image.url)).toEqual([
    'https://embeds.now/media/ig/DgqSvVqn29N/1.jpg',
    'https://embeds.now/media/ig/DgqSvVqn29N/2.jpg',
    'https://embeds.now/media/ig/DgqSvVqn29N/3.jpg',
  ])
})

test('mixed carousel keeps all media in order inside images', async () => {
  stubFetch(
    async () =>
      new Response(embedsHtml('MIXED12345', ['1.jpg', '2.mp4', '3.jpg']), { status: 200 }),
  )
  const result = await parseVideo('https://www.instagram.com/p/MIXED12345/')
  expect(result.mediaType).toBe('image')
  expect(result.images.map((image) => image.url)).toEqual([
    'https://embeds.now/media/ig/MIXED12345/1.jpg',
    'https://embeds.now/media/ig/MIXED12345/2.mp4',
    'https://embeds.now/media/ig/MIXED12345/3.jpg',
  ])
})

test('falls back to uuinstagram probing when embeds.now has no media', async () => {
  stubFetch(async (url) => {
    if (url.startsWith('https://embeds.now/')) {
      return new Response(
        '<html><head><meta property="og:title" content="embeds.now"/></head></html>',
        {
          status: 200,
        },
      )
    }
    const match = /uuinstagram\.com\/images\/DgqSvVqn29N\/(\d+)$/.exec(url)
    const index = Number(match[1])
    if (index <= 2) {
      return new Response(null, {
        status: 302,
        headers: { location: `https://scontent.cdninstagram.com/v/x_${index}_n.jpg?sig=1` },
      })
    }
    return new Response(null, { status: 200 })
  })
  const result = await parseVideo('https://www.instagram.com/p/DgqSvVqn29N/')
  expect(result.mediaType).toBe('image')
  expect(result.images.map((image) => image.url)).toEqual([
    'https://www.uuinstagram.com/images/DgqSvVqn29N/1',
    'https://www.uuinstagram.com/images/DgqSvVqn29N/2',
  ])
})

test('uu fallback detects video by redirect target extension', async () => {
  stubFetch(async (url) => {
    if (url.startsWith('https://embeds.now/')) return new Response('nope', { status: 502 })
    if (url.endsWith('/images/DggJ6HXJodo/1')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://scontent.cdninstagram.com/o1/v/clip.mp4?sig=1' },
      })
    }
    return new Response(null, { status: 200 })
  })
  const result = await parseVideo('https://www.instagram.com/reel/DggJ6HXJodo/')
  expect(result.mediaType).toBe('video')
  expect(result.videoUrl).toBe('https://www.uuinstagram.com/videos/DggJ6HXJodo/1')
})

test('both routes empty returns a clear error, not empty success', async () => {
  stubFetch(async (url) => {
    if (url.startsWith('https://embeds.now/')) return new Response('<html></html>', { status: 200 })
    return new Response(null, { status: 200 })
  })
  await expect(parseVideo('https://www.instagram.com/p/PRIVATE123/')).rejects.toMatchObject({
    code: 'REQUEST_FAILED',
  })
})

test('stories are explicitly unsupported', async () => {
  stubFetch(async () => new Response('', { status: 200 }))
  await expect(
    parseVideo('https://www.instagram.com/stories/nasa/123456789/'),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_PLATFORM' })
})

test('share short link follows redirect to the post', async () => {
  stubFetch(async (url) => {
    if (url.includes('/share/')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://www.instagram.com/reel/DggJ6HXJodo/?igsh=xyz' },
      })
    }
    expect(url).toBe('https://embeds.now/instagram.com/reel/DggJ6HXJodo/')
    return new Response(embedsHtml('DggJ6HXJodo', ['1.mp4']), { status: 200 })
  })
  const result = await parseVideo('https://www.instagram.com/share/reel/AbCdEf12345')
  expect(result.mediaType).toBe('video')
  expect(result.videoId).toBe('DggJ6HXJodo')
})
