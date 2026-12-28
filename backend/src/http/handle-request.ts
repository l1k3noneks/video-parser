import { createDiagnostics, errorCode, mediaCounts, withDiagnostics } from '../utils/diagnostics'
import type { Diagnostics } from '../utils/diagnostics'
import { safeDownloadFilename } from '../../../shared/media'
import { encodeRfc8187Value, sanitizeDownloadFilename } from '../../../shared/filename'
import { fetchMedia } from '../services/media-download'
import { AppError } from '../errors/app-error'
import { parseVideo } from '../services/parse-service'
import {
  CORS_HEADERS,
  ERROR_TOKEN_PATTERN,
  jsonResponse,
  notFoundResponse,
  optionsResponse,
} from '../utils/response'
import { enforceRateLimit } from '../utils/rate-limit'
import { readParseRequest } from '../utils/parse-input'
import {
  claimParseQuota,
  extractRedeemCode,
  redeemCodeForUser,
  refundParseQuota,
  type ParseClaim,
} from '../uid/service'
import { shanghaiDate } from '../uid/store'
import { handleAdmin, handleRedeem, handleRegister } from './uid-routes'
import { REDEEM_PAGE_HTML } from './redeem-page'
import { errorResponse } from '../utils/error-response'
import { downloadErrorPage } from '../utils/download-error-page'
import { acceptsParseStream, parseStreamResponse } from '../services/parse-stream'
import { detectParsePlatform, extractUrl, validateSupportedUrl } from '../utils/url'
import type { ApiRequestContext, ApiRuntime } from './runtime'

export { createDiagnostics, withDiagnostics } from '../utils/diagnostics'
export { downloadErrorPage } from '../utils/download-error-page'
export { CORS_HEADERS, ERROR_TOKEN_PATTERN }

export async function handleRequest(
  request: Request,
  runtime: ApiRuntime,
  context: ApiRequestContext,
): Promise<Response> {
  const trace = createDiagnostics(runtime.version)
  const started = Date.now()
  let url: URL | undefined
  try {
    url = new URL(request.url)
  } catch {
    const response = jsonResponse(
      { success: false, error: { code: 'INVALID_REQUEST', message: '请求地址格式不正确' } },
      400,
    )
    trace.emit('request_response', {
      operation: 'other',
      status: response.status,
      durationMs: Math.max(0, Date.now() - started),
    })
    return withDiagnostics(response, trace)
  }
  const response = await routeRequest(request, url, runtime, context, trace)
  const path = url.pathname
  const operation =
    path === '/api/parse' ? 'parse' : path === '/api/download' ? 'download' : 'other'
  trace.emit('request_response', {
    operation,
    status: response.status,
    durationMs: Math.max(0, Date.now() - started),
  })
  return withDiagnostics(response, trace)
}

async function routeRequest(
  request: Request,
  url: URL,
  runtime: ApiRuntime,
  context: ApiRequestContext,
  trace: Diagnostics,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return optionsResponse()
  }

  if (request.method === 'GET' && url.pathname === '/api/health') {
    return jsonResponse({
      success: true,
      data: {
        service: 'video-parser-api',
        status: 'ok',
        runtime: runtime.version.runtime,
        version: trace.version,
        versionTag: runtime.version.tag ?? null,
        versionCreatedAt: runtime.version.timestamp ?? null,
      },
    })
  }

  if (request.method === 'GET' && url.pathname === '/api/download') {
    return handleDownload(request, url, runtime, context, trace)
  }

  if (request.method === 'POST' && url.pathname === '/api/parse') {
    return handleParse(request, runtime, context, trace)
  }

  if (request.method === 'POST' && url.pathname === '/api/register') {
    return handleRegister(request, runtime, context)
  }

  if (request.method === 'GET' && url.pathname === '/redeem') {
    return new Response(REDEEM_PAGE_HTML, {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    })
  }

  if (request.method === 'POST' && url.pathname === '/api/redeem') {
    return handleRedeem(request, runtime, context)
  }

  if (url.pathname === '/api/admin' || url.pathname.startsWith('/api/admin/')) {
    return handleAdmin(request, url, runtime)
  }

  return notFoundResponse()
}

async function handleRedeemViaParse(
  runtime: ApiRuntime,
  uid: string | undefined,
  code: string,
): Promise<Response> {
  const popup = (code_: string, message: string) =>
    jsonResponse({ success: false, error: { code: code_, message } })
  if (!runtime.uidStore) return popup('REDEEM_UNAVAILABLE', '兑换服务暂时异常，请稍后重试')
  if (!uid) return popup('UID_REQUIRED', '请使用新版快捷指令兑换（旧版没有编号）')
  try {
    const user = await runtime.uidStore.getUser(uid)
    if (!user) return popup('UID_INVALID', '账号不存在，请使用新版快捷指令兑换')
    const now = runtime.now?.() ?? Date.now()
    const { days, expiresAt } = await redeemCodeForUser(runtime.uidStore, user, code, now)
    return popup(
      'REDEEM_OK',
      `兑换成功！已延长${days}天，会员到期：${shanghaiDate(Date.parse(expiresAt))}`,
    )
  } catch (error) {
    if (error instanceof AppError) return popup(error.code, error.message)
    console.error(JSON.stringify({ event: 'redeem_via_parse_failed' }))
    return popup('REDEEM_FAILED', '兑换失败，请稍后重试')
  }
}

async function handleParse(
  request: Request,
  runtime: ApiRuntime,
  context: ApiRequestContext,
  trace: Diagnostics,
): Promise<Response> {
  let claim: ParseClaim | null = null
  try {
    await enforceRateLimit(runtime, context.clientId, 'parse')
    const { input, uid, device } = await readParseRequest(request)
    // Redeem codes ride the parse endpoint: the buyer copies a code and runs
    // the shortcut; the result comes back in error.message, which the
    // shortcut already pops up. No quota is claimed for a redeem.
    const redeemCode = extractRedeemCode(input)
    if (redeemCode) {
      return handleRedeemViaParse(runtime, uid, redeemCode)
    }
    // Validate before claiming a quota slot so malformed links never count.
    const sourceUrl = extractUrl(input)
    validateSupportedUrl(sourceUrl)
    const platform = detectParsePlatform(sourceUrl)
    if (runtime.uidStore) {
      try {
        claim = await claimParseQuota(runtime.uidStore, {
          uid,
          platform,
          device,
          ip: context.clientId,
          geo: context.geo,
          now: runtime.now?.() ?? Date.now(),
        })
      } catch (error) {
        // Quota rejections are deliberate; a store outage must not take the
        // existing parse service down with it, so unexpected errors fail open.
        if (error instanceof AppError) throw error
        console.error(JSON.stringify({ event: 'uid_claim_failed_open' }))
        claim = null
      }
    }
    if (acceptsParseStream(request)) {
      const claimed = claim
      return parseStreamResponse(input, request.signal, trace, {
        quota: claimed?.quota,
        onFailure: claimed
          ? async () => {
              await refundParseQuota(runtime.uidStore!, claimed).catch(() => {})
            }
          : undefined,
      })
    }
    const video = await parseVideo(input, request.signal, trace)
    trace.emit('parse_result', mediaCounts(video))

    return jsonResponse({
      success: true,
      data: video,
      // The iOS shortcut reads error.message unconditionally and its
      // dictionary action errors when the key is absent, so success
      // responses carry error.message as null (an empty string still
      // counts as "has any value" in its If condition).
      error: { code: '', message: null },
      ...(claim ? { quota: claim.quota } : {}),
    } as { success: true; data: typeof video })
  } catch (error) {
    if (claim && runtime.uidStore) {
      // Only successful parses count: refund the reserved slot on failure.
      await refundParseQuota(runtime.uidStore, claim).catch(() => {})
    }
    const response = errorResponse(error, 'parse')
    trace.emit('request_error', { code: errorCode(error), status: response.status })
    return response
  }
}

async function handleDownload(
  request: Request,
  requestUrl: URL,
  runtime: ApiRuntime,
  context: ApiRequestContext,
  trace: Diagnostics,
): Promise<Response> {
  try {
    await enforceRateLimit(runtime, context.clientId, 'download')
    const rawUrl = requestUrl.searchParams.get('url')
    const filename = sanitizeDownloadFilename(requestUrl.searchParams.get('filename') || 'download')

    if (!rawUrl) {
      throw new AppError('INVALID_INPUT', '缺少下载地址')
    }

    if (rawUrl.length > 8192) throw new AppError('INVALID_URL', '下载地址过长，请重新解析')

    let mediaUrl: URL

    try {
      mediaUrl = new URL(rawUrl)
    } catch {
      throw new AppError('INVALID_URL', '下载地址格式不正确')
    }

    const upstream = await fetchMedia(mediaUrl, request.headers.get('Range'), request.signal, trace)

    const headers = new Headers()
    const contentType = upstream.headers.get('Content-Type')
    const contentLength = upstream.headers.get('Content-Length')
    const contentRange = upstream.headers.get('Content-Range')
    const acceptRanges = upstream.headers.get('Accept-Ranges')

    if (contentType) headers.set('Content-Type', contentType)
    if (contentLength) headers.set('Content-Length', contentLength)
    if (contentRange) headers.set('Content-Range', contentRange)
    if (acceptRanges) headers.set('Accept-Ranges', acceptRanges)

    headers.set('Access-Control-Allow-Origin', '*')
    headers.set('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length')
    headers.set('X-Content-Type-Options', 'nosniff')
    if (upstream.status !== 416)
      headers.set(
        'Content-Disposition',
        'attachment; filename="download"; filename*=UTF-8\'\'' +
          encodeRfc8187Value(safeDownloadFilename(filename, contentType)),
      )
    headers.set('Cache-Control', 'private, max-age=0, no-store')

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    })
  } catch (error) {
    const response = errorResponse(error, 'download')
    trace.emit('request_error', { code: errorCode(error), status: response.status })
    const token = requestUrl.searchParams.get('errorToken') ?? ''
    if (ERROR_TOKEN_PATTERN.test(token)) return downloadErrorPage(response, token, trace)
    return response
  }
}
