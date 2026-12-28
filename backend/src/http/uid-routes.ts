import { AppError } from '../errors/app-error'
import {
  adminAddBonus,
  adminCreateRedeemCodes,
  adminDisableRedeemCode,
  adminListRedeemCodes,
  adminExtendUser,
  adminGetUser,
  adminListUsers,
  adminOverview,
  adminResetToday,
  adminSetFreeWindow,
  adminSetBanned,
  adminSetNote,
  adminSetOwner,
  redeemById,
  registerUidUser,
} from '../uid/service'
import { cleanDeviceInfo, constantTimeEqual, type UidStore } from '../uid/store'
import { readBodyText } from '../utils/parse-input'
import { jsonResponse } from '../utils/response'
import type { ApiRequestContext, ApiRuntime } from './runtime'

const MAX_JSON_BODY_BYTES = 32 * 1024
const UID_PATH_PATTERN = /^[A-Za-z0-9_-]{1,256}$/

function uidErrorResponse(error: unknown): Response {
  if (error instanceof AppError) {
    return jsonResponse(
      { success: false, error: { code: error.code, message: error.message } },
      error.status,
    )
  }
  // Never log request data here: bodies/headers may carry uids or keys.
  console.error(JSON.stringify({ event: 'uid_store_unavailable' }))
  return jsonResponse(
    {
      success: false,
      error: { code: 'UID_STORE_UNAVAILABLE', message: '服务暂时异常，请稍后重试' },
    },
    503,
  )
}

/** Lenient JSON body: empty body counts as {}, anything else must be an object. */
async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const text = await readBodyText(request, MAX_JSON_BODY_BYTES)
  if (!text.trim()) return {}
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new AppError('INVALID_INPUT', '请求内容格式不正确', 400)
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('INVALID_INPUT', '请求内容格式不正确', 400)
  }
  return body as Record<string, unknown>
}

function requireStore(runtime: ApiRuntime): UidStore {
  if (!runtime.uidStore) {
    throw new AppError('UID_NOT_CONFIGURED', 'UID 服务未配置', 503)
  }
  return runtime.uidStore
}

const nowOf = (runtime: ApiRuntime): number => runtime.now?.() ?? Date.now()

/** POST /api/register — x-api-key is enforced by the Worker entry, like parse. */
export async function handleRegister(
  request: Request,
  runtime: ApiRuntime,
  context: ApiRequestContext,
): Promise<Response> {
  try {
    const store = requireStore(runtime)
    const body = await readJsonObject(request)
    const data = await registerUidUser(store, {
      device: cleanDeviceInfo(body),
      ip: context.clientId,
      geo: context.geo,
      now: nowOf(runtime),
    })
    return jsonResponse({ success: true, data })
  } catch (error) {
    return uidErrorResponse(error)
  }
}

/**
 * /api/admin/* — guarded solely by x-admin-key against ADMIN_KEY. The
 * shortcut's x-api-key grants nothing here, and these routes are not subject
 * to the Worker's API_KEY check (which only covers parse/register).
 */
export async function handleAdmin(
  request: Request,
  url: URL,
  runtime: ApiRuntime,
): Promise<Response> {
  try {
    if (!runtime.adminKey) {
      throw new AppError('ADMIN_NOT_CONFIGURED', '管理员接口未配置', 503)
    }
    const presented = request.headers.get('x-admin-key') ?? ''
    if (!constantTimeEqual(presented, runtime.adminKey)) {
      throw new AppError('ADMIN_UNAUTHORIZED', '管理员鉴权失败', 401)
    }
    const store = requireStore(runtime)
    const now = nowOf(runtime)
    const path = url.pathname
    const method = request.method

    if (method === 'GET' && path === '/api/admin/overview') {
      return jsonResponse({ success: true, data: await adminOverview(store, now) })
    }
    if (method === 'GET' && path === '/api/admin/settings') {
      return jsonResponse({
        success: true,
        data: {
          enforceQuota: await store.getEnforceQuota(),
          freeWindow: (await adminOverview(store, now)).freeWindow,
        },
      })
    }
    if (method === 'POST' && path === '/api/admin/settings') {
      const body = await readJsonObject(request)
      if ('enforceQuota' in body) {
        if (typeof body.enforceQuota !== 'boolean') {
          throw new AppError('INVALID_INPUT', 'enforceQuota 必须是布尔值', 400)
        }
        await store.setEnforceQuota(body.enforceQuota)
      }
      if ('freeWindow' in body) {
        await adminSetFreeWindow(store, body.freeWindow)
      }
      const overview = await adminOverview(store, now)
      return jsonResponse({
        success: true,
        data: { enforceQuota: overview.enforceQuota, freeWindow: overview.freeWindow },
      })
    }
    if (method === 'GET' && path === '/api/admin/users') {
      const data = await adminListUsers(
        store,
        {
          q: url.searchParams.get('q') ?? undefined,
          status: url.searchParams.get('status') ?? undefined,
          page: url.searchParams.get('page') ?? undefined,
          pageSize: url.searchParams.get('pageSize') ?? undefined,
        },
        now,
      )
      return jsonResponse({ success: true, data })
    }

    if (method === 'POST' && path === '/api/admin/codes') {
      const body = await readJsonObject(request)
      return jsonResponse({
        success: true,
        data: await adminCreateRedeemCodes(
          store,
          { count: body.count, days: body.days, note: body.note },
          now,
        ),
      })
    }
    if (method === 'GET' && path === '/api/admin/codes') {
      return jsonResponse({
        success: true,
        data: await adminListRedeemCodes(store, {
          status: url.searchParams.get('status') ?? undefined,
          limit: url.searchParams.get('limit') ?? undefined,
          offset: url.searchParams.get('offset') ?? undefined,
        }),
      })
    }
    if (method === 'POST' && path === '/api/admin/codes/disable') {
      const body = await readJsonObject(request)
      return jsonResponse({ success: true, data: await adminDisableRedeemCode(store, body.code) })
    }

    const userMatch = /^\/api\/admin\/users\/([^/]+)(?:\/([a-z-]+))?$/.exec(path)
    if (userMatch) {
      let uid: string
      try {
        uid = decodeURIComponent(userMatch[1])
      } catch {
        throw new AppError('UID_NOT_FOUND', '用户不存在', 404)
      }
      if (!UID_PATH_PATTERN.test(uid)) {
        throw new AppError('UID_NOT_FOUND', '用户不存在', 404)
      }
      const action = userMatch[2]
      if (method === 'GET' && !action) {
        return jsonResponse({ success: true, data: await adminGetUser(store, uid, now) })
      }
      if (method === 'POST' && action) {
        const body = await readJsonObject(request)
        switch (action) {
          case 'extend':
            return jsonResponse({
              success: true,
              data: await adminExtendUser(store, uid, body.days, now),
            })
          case 'bonus':
            return jsonResponse({
              success: true,
              data: await adminAddBonus(store, uid, body.count, now),
            })
          case 'reset-today':
            return jsonResponse({ success: true, data: await adminResetToday(store, uid, now) })
          case 'ban':
            return jsonResponse({
              success: true,
              data: await adminSetBanned(store, uid, body.banned, now),
            })
          case 'note':
            return jsonResponse({
              success: true,
              data: await adminSetNote(store, uid, body.note, now),
            })
          case 'owner':
            return jsonResponse({
              success: true,
              data: await adminSetOwner(store, uid, body.isOwner, now),
            })
        }
      }
    }

    return jsonResponse(
      { success: false, error: { code: 'NOT_FOUND', message: '接口不存在' } },
      404,
    )
  } catch (error) {
    return uidErrorResponse(error)
  }
}

/**
 * Best-effort per-IP failure limiter for the public redeem endpoint.
 * In-isolate memory only (Workers run many isolates); the code entropy
 * (~60 bits) is the real defense, this just slows casual probing.
 */
const redeemFailures = new Map<string, { count: number; windowStart: number }>()
const REDEEM_FAILURE_LIMIT = 20
const REDEEM_FAILURE_WINDOW_MS = 10 * 60 * 1000

/** POST /api/redeem — public (buyer web page), no x-api-key. */
export async function handleRedeem(
  request: Request,
  runtime: ApiRuntime,
  context: ApiRequestContext,
): Promise<Response> {
  const now = nowOf(runtime)
  const entry = redeemFailures.get(context.clientId)
  if (entry && now - entry.windowStart < REDEEM_FAILURE_WINDOW_MS && entry.count >= REDEEM_FAILURE_LIMIT) {
    return jsonResponse(
      {
        success: false,
        error: { code: 'REDEEM_RATE_LIMITED', message: '尝试次数过多，请稍后再试' },
      },
      429,
    )
  }
  try {
    const store = requireStore(runtime)
    const body = await readJsonObject(request)
    const data = await redeemById(store, { id: body.id, code: body.code }, now)
    redeemFailures.delete(context.clientId)
    return jsonResponse({ success: true, data })
  } catch (error) {
    if (error instanceof AppError && error.status < 500) {
      const current = redeemFailures.get(context.clientId)
      if (!current || now - current.windowStart >= REDEEM_FAILURE_WINDOW_MS) {
        redeemFailures.set(context.clientId, { count: 1, windowStart: now })
      } else {
        current.count++
      }
      if (redeemFailures.size > 10000) redeemFailures.clear()
    }
    return uidErrorResponse(error)
  }
}
