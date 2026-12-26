import { afterEach, expect, test, vi } from 'vitest'
import { parseVideo } from '../backend/src/services/parse-service'

afterEach(() => vi.unstubAllGlobals())

test('parses an X video post via fxtwitter picking the highest bitrate mp4', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        code: 200,
        tweet: {
          text: 'hello x',
          author: { name: 'NASA', screen_name: 'NASA' },
          media: {
            videos: [
              {
                type: 'video',
                url: 'https://video.twimg.com/high.mp4',
                thumbnail_url: 'https://pbs.twimg.com/thumb.jpg',
                duration: 12.5,
                formats: [
                  { url: 'https://video.twimg.com/low.mp4', bitrate: 100, container: 'mp4' },
                  { url: 'https://video.twimg.com/high.mp4', bitrate: 900, container: 'mp4' },
                  { url: 'https://video.twimg.com/pl.m3u8', container: 'm3u8' },
                ],
              },
            ],
          },
        },
      }),
    ),
  )
  const result = await parseVideo('https://x.com/NASA/status/2118378879052120359')
  expect(result.platform).toBe('x')
  expect(result.mediaType).toBe('video')
  expect(result.videoUrl).toBe('https://video.twimg.com/high.mp4')
  expect(result.cover).toBe('https://pbs.twimg.com/thumb.jpg')
  expect(result.duration).toBe(12500)
})

test('parses an X photo post and accepts twitter.com /i/status links', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        code: 200,
        tweet: {
          text: 'photos',
          author: { name: 'A', screen_name: 'a' },
          media: { photos: [{ type: 'photo', url: 'https://pbs.twimg.com/media/1.jpg' }] },
        },
      }),
    ),
  )
  const result = await parseVideo('https://twitter.com/i/status/123456789')
  expect(result.mediaType).toBe('image')
  expect(result.images).toEqual([{ url: 'https://pbs.twimg.com/media/1.jpg', watermarkFree: true }])
})
