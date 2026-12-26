import {
  CORS_HEADERS,
  createDiagnostics,
  downloadErrorPage,
  ERROR_TOKEN_PATTERN,
  handleRequest,
  withDiagnostics,
} from '@video-parser/backend/http'
import { createCloudflareRuntime, type Env } from './cloudflare-runtime'
import { constantTimeEqual, type GeoInfo } from '../../backend/src/uid/store'

const IPV4_LITERAL =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

function normalizeWorkerClientIp(raw: string): string | undefined {
  if (!raw || raw.length > 64 || /\s|,|%/.test(raw)) return undefined
  if (IPV4_LITERAL.test(raw)) return raw
  if (!raw.includes(':')) return undefined
  let canonical: string
  try {
    canonical = new URL(`http://[${raw}]/`).hostname.slice(1, -1)
  } catch {
    return undefined
  }
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(canonical)
  if (mapped) {
    const high = parseInt(mapped[1], 16)
    const low = parseInt(mapped[2], 16)
    return [high >>> 8, high & 255, low >>> 8, low & 255].join('.')
  }
  if (canonical === '::1') return '::1'
  const [leftRaw, rightRaw] = canonical.split('::')
  const left = leftRaw ? leftRaw.split(':') : []
  const right = rightRaw ? rightRaw.split(':') : []
  const missing = 8 - left.length - right.length
  const hextets = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right]
  return `${hextets.slice(0, 4).join(':')}::/64`
}

async function workerPublicError(
  request: Request,
  env: Env,
  status: number,
  code: string,
  message: string,
): Promise<Response> {
  const runtime = createCloudflareRuntime(env)
  const trace = createDiagnostics(runtime.version)
  let response = Response.json(
    { success: false, error: { code, message } },
    { status, headers: CORS_HEADERS },
  )
  if (request.method === 'GET') {
    let url: URL | undefined
    try {
      url = new URL(request.url)
    } catch {
      url = undefined
    }
    const token = url?.searchParams.get('errorToken') ?? ''
    if (url?.pathname === '/api/download' && ERROR_TOKEN_PATTERN.test(token)) {
      response = await downloadErrorPage(response, token, trace)
    }
  }
  return withDiagnostics(response, trace)
}

interface RequestCf {
  country?: unknown
  region?: unknown
  city?: unknown
  asn?: unknown
  asOrganization?: unknown
}

/** Geo from Cloudflare's trusted request.cf; never from client headers/body. */
function requestGeo(request: Request): GeoInfo | undefined {
  const cf = (request as { cf?: RequestCf }).cf
  if (!cf || typeof cf !== 'object') return undefined
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim().slice(0, 128) : undefined
  const geo: GeoInfo = {
    country: text(cf.country),
    region: text(cf.region),
    city: text(cf.city),
    asn: typeof cf.asn === 'number' && Number.isFinite(cf.asn) ? cf.asn : undefined,
    asOrg: text(cf.asOrganization),
  }
  return Object.values(geo).some((value) => value !== undefined) ? geo : undefined
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Cloudflare sets this header at the edge. Never use the public X-Forwarded-For header.
    const rawHeader = request.headers.get('CF-Connecting-IP')
    let clientId = 'unknown'
    if (rawHeader !== null) {
      const normalized = normalizeWorkerClientIp(rawHeader)
      if (!normalized) {
        return workerPublicError(request, env, 400, 'INVALID_CLIENT_ADDRESS', '客户端地址无效')
      }
      clientId = normalized
    }
    try {
      const pathname = new URL(request.url).pathname
      // The shortcut key guards parse and register alike, so rotating the
      // API_KEY secret disables old shortcut copies on both endpoints.
      // Admin routes are deliberately not covered: they use x-admin-key only.
      if (
        env.API_KEY &&
        (pathname === '/api/parse' || pathname === '/api/register') &&
        request.method !== 'OPTIONS' &&
        !constantTimeEqual(request.headers.get('x-api-key') ?? '', env.API_KEY)
      ) {
        return new Response('Unauthorized', { status: 401, headers: CORS_HEADERS })
      }
      return await handleRequest(request, createCloudflareRuntime(env), {
        clientId,
        geo: requestGeo(request),
      })
    } catch {
      return workerPublicError(request, env, 500, 'INTERNAL_ERROR', '服务暂时异常，请稍后重试')
    }
  },
}
