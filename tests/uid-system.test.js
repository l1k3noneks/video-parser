import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { handleRequest } from '../backend/src/http/handle-request.ts'
import { createD1UidStore } from '../backend/src/uid/d1-store.ts'
import { createMemoryUidStore } from '../backend/src/uid/memory-store.ts'
import worker from '../worker/src/index.ts'

const ADMIN_KEY = 'test-admin-key'
const SOURCE = 'https://www.douyin.com/video/123'
// 2026-12-27 12:00 Asia/Shanghai
const NOON = Date.UTC(2026, 11, 27, 4, 0, 0)

let now
let store
let upstreamFails

function runtime(overrides = {}) {
  return {
    version: { runtime: 'node', id: 'uid-test' },
    rateLimit: async () => ({ status: 'allowed' }),
    uidStore: store,
    adminKey: ADMIN_KEY,
    now: () => now,
    ...overrides,
  }
}

function context(overrides = {}) {
  return {
    clientId: '192.0.2.1',
    geo: { country: 'CN', region: 'Guangdong', city: 'Shenzhen', asn: 12345, asOrg: 'Example ISP' },
    ...overrides,
  }
}

async function call(path, { method = 'GET', body, headers = {}, ctx, rt } = {}) {
  const response = await handleRequest(
    new Request('https://api.example' + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }),
    rt ?? runtime(),
    ctx ?? context(),
  )
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json, text, headers: response.headers }
}

const register = (
  body = { deviceModel: 'iPhone16,2', deviceName: 'Test iPhone', osVersion: '18.0' },
  ctx,
) => call('/api/register', { method: 'POST', body, ctx })

const parse = (extra = {}, ctx) =>
  call('/api/parse', { method: 'POST', body: { url: SOURCE, ...extra }, ctx })

const admin = (path, { method = 'GET', body, headers = {} } = {}) =>
  call(path, { method, body, headers: { 'x-admin-key': ADMIN_KEY, ...headers } })

async function registerUid(ctx) {
  const { status, json } = await register(undefined, ctx)
  expect(status).toBe(200)
  return json.data.uid
}

async function setEnforce(value) {
  const { status, json } = await admin('/api/admin/settings', {
    method: 'POST',
    body: { enforceQuota: value },
  })
  expect(status).toBe(200)
  expect(json.data.enforceQuota).toBe(value)
}

beforeEach(() => {
  now = NOON
  store = createMemoryUidStore()
  upstreamFails = false
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  global.fetch = async () => {
    if (upstreamFails) return Response.json({}, { status: 200 })
    return Response.json({
      aweme_detail: {
        aweme_id: '123',
        desc: 'test',
        author: { nickname: 'author' },
        video: {
          play_addr: { url_list: ['https://v.douyinvod.com/video.mp4'] },
          cover: { url_list: ['https://p.douyinpic.com/cover.jpg'] },
        },
      },
    })
  }
})
afterEach(() => vi.restoreAllMocks())

describe('registration', () => {
  test('issues an unguessable uid and records device + geo', async () => {
    const { status, json } = await register()
    expect(status).toBe(200)
    expect(json.success).toBe(true)
    expect(json.data.uid).toMatch(/^[A-Za-z0-9_-]{32,}$/)
    expect(json.data.freeDailyQuota).toBe(10)

    const detail = await admin('/api/admin/users/' + json.data.uid)
    expect(detail.json.data).toMatchObject({
      uid: json.data.uid,
      deviceModel: 'iPhone16,2',
      deviceName: 'Test iPhone',
      osVersion: '18.0',
      lastIp: '192.0.2.1',
      country: 'CN',
      region: 'Guangdong',
      city: 'Shenzhen',
      asn: 12345,
      asOrg: 'Example ISP',
      todayCount: 0,
      totalCount: 0,
      bonusCount: 0,
      expiresAt: null,
      status: 'active',
      isOwner: false,
      note: null,
      fingerprintCount: 1,
      flagged: false,
    })
    expect(detail.json.data.createdAt).toBe(new Date(NOON).toISOString())
  })

  test('empty body still registers', async () => {
    const { status, json } = await call('/api/register', { method: 'POST', body: '' })
    expect(status).toBe(200)
    expect(json.data.uid).toBeTruthy()
  })

  test('per-IP daily registration limit', async () => {
    for (let i = 0; i < 5; i++) expect((await register()).status).toBe(200)
    const blocked = await register()
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.code).toBe('REGISTER_LIMITED')
    // A different IP is unaffected, and the limit resets on the next Shanghai day.
    expect((await register(undefined, context({ clientId: '192.0.2.2' }))).status).toBe(200)
    now = Date.UTC(2026, 11, 27, 16, 0, 1) // 2026-12-28 00:00:01 Shanghai
    expect((await register()).status).toBe(200)
  })

  test('register without a store is 503, parse is unaffected', async () => {
    const rt = runtime({ uidStore: undefined })
    const reg = await call('/api/register', { method: 'POST', body: {}, rt })
    expect(reg.status).toBe(503)
    expect(reg.json.error.code).toBe('UID_NOT_CONFIGURED')
    const parsed = await call('/api/parse', { method: 'POST', body: { url: SOURCE }, rt })
    expect(parsed.status).toBe(200)
    expect(parsed.json.quota).toBeUndefined()
  })
})

describe('quota enforcement', () => {
  test('10th parse passes, 11th is blocked; failures do not count', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    for (let i = 1; i <= 9; i++) {
      const { status, json } = await parse({ uid })
      expect(status).toBe(200)
      expect(json.data.videoId).toBe('123')
      expect(json.quota).toEqual({
        usedToday: i,
        freeDailyQuota: 10,
        unlimited: false,
        expiresAt: null,
        platform: 'douyin',
        platformUsedToday: i,
        platformFreeDailyQuota: 10,
        platformCounts: { douyin: i, x: 0, instagram: 0 },
        platformQuotas: { douyin: 10, x: 3, instagram: 3 },
      })
    }
    upstreamFails = true
    expect((await parse({ uid })).status).not.toBe(200)
    upstreamFails = false
    const tenth = await parse({ uid })
    expect(tenth.status).toBe(200)
    expect(tenth.json.quota.usedToday).toBe(10)
    const blocked = await parse({ uid })
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.code).toBe('QUOTA_EXCEEDED')
    expect(blocked.json.error.message).toContain('抖音今日免费次数已用完')
    expect(blocked.json.error.message).toContain('X、Instagram还有免费次数')
    expect(blocked.json.error.message).toContain('联系作者开通（QQ442309942）')
  })

  test('concurrent parses cannot overshoot the limit', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    for (let i = 0; i < 9; i++) await parse({ uid })
    const results = await Promise.all(Array.from({ length: 5 }, () => parse({ uid })))
    expect(results.filter((r) => r.status === 200)).toHaveLength(1)
    expect(results.filter((r) => r.status === 429)).toHaveLength(4)
  })

  test('quota resets at Asia/Shanghai midnight', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    for (let i = 0; i < 10; i++) await parse({ uid })
    expect((await parse({ uid })).status).toBe(429)
    now = Date.UTC(2026, 11, 27, 15, 59, 59) // 23:59:59 Shanghai, still blocked
    expect((await parse({ uid })).status).toBe(429)
    now = Date.UTC(2026, 11, 27, 16, 0, 1) // 00:00:01 Shanghai next day
    const { status, json } = await parse({ uid })
    expect(status).toBe(200)
    expect(json.quota.usedToday).toBe(1)
  })

  test('paid expiry is unlimited, then limited again after it lapses', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    const extended = await admin(`/api/admin/users/${uid}/extend`, {
      method: 'POST',
      body: { days: 1 },
    })
    expect(extended.json.data.expiresAt).toBe(new Date(NOON + 24 * 3600 * 1000).toISOString())
    for (let i = 0; i < 12; i++) {
      const { status, json } = await parse({ uid })
      expect(status).toBe(200)
      expect(json.quota.unlimited).toBe(true)
      expect(json.quota.expiresAt).toBe(extended.json.data.expiresAt)
    }
    now = NOON + 2 * 24 * 3600 * 1000
    const after = await parse({ uid })
    expect(after.status).toBe(200)
    expect(after.json.quota.unlimited).toBe(false)
    expect(after.json.quota.usedToday).toBe(1)
  })

  test('owner is unlimited', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    await admin(`/api/admin/users/${uid}/owner`, { method: 'POST', body: { isOwner: true } })
    for (let i = 0; i < 12; i++) {
      const { status, json } = await parse({ uid })
      expect(status).toBe(200)
      expect(json.quota.unlimited).toBe(true)
    }
  })

  test('banned uid is rejected in enforce mode', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    await admin(`/api/admin/users/${uid}/ban`, { method: 'POST', body: { banned: true } })
    const blocked = await parse({ uid })
    expect(blocked.status).toBe(403)
    expect(blocked.json.error.code).toBe('UID_BANNED')
    await admin(`/api/admin/users/${uid}/ban`, { method: 'POST', body: { banned: false } })
    expect((await parse({ uid })).status).toBe(200)
  })

  test('enforce off: record-only, nothing is blocked', async () => {
    const uid = await registerUid()
    // Legacy request without uid: unchanged response, no quota field.
    const legacy = await parse()
    expect(legacy.status).toBe(200)
    expect(legacy.json.quota).toBeUndefined()
    // Forged uid passes.
    expect((await parse({ uid: 'forged-uid-value' })).status).toBe(200)
    // Over-quota and banned still pass but keep counting.
    await admin(`/api/admin/users/${uid}/ban`, { method: 'POST', body: { banned: true } })
    for (let i = 0; i < 12; i++) expect((await parse({ uid })).status).toBe(200)
    const detail = await admin('/api/admin/users/' + uid)
    expect(detail.json.data.todayCount).toBe(12)
    expect(detail.json.data.totalCount).toBe(12)
  })

  test('enforce on: missing or forged uid gets the version-disabled error', async () => {
    await registerUid()
    await setEnforce(true)
    const missing = await parse()
    expect(missing.status).toBe(403)
    expect(missing.json).toEqual({
      success: false,
      error: { code: 'UID_REQUIRED', message: '此版本已停用，请联系作者获取新版' },
    })
    const forged = await parse({ uid: 'forged-uid-value' })
    expect(forged.status).toBe(403)
    expect(forged.json).toEqual({
      success: false,
      error: { code: 'UID_INVALID', message: '此版本已停用，请联系作者获取新版' },
    })
  })

  test('form-encoded parse carries uid and device fields', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    const { status, json } = await call('/api/parse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ url: SOURCE, uid, deviceModel: 'iPhone16,2' }).toString(),
    })
    expect(status).toBe(200)
    expect(json.quota.usedToday).toBe(1)
  })

  test('stream parse carries quota and refunds on failure', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    const streamParse = () =>
      call('/api/parse', {
        method: 'POST',
        headers: { Accept: 'application/x-ndjson' },
        body: { url: SOURCE, uid },
      })
    upstreamFails = true
    const failed = await streamParse()
    expect(failed.text).toContain('"type":"error"')
    upstreamFails = false
    const ok = await streamParse()
    const events = ok.text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const result = events.find((event) => event.type === 'result')
    expect(result.data.videoId).toBe('123')
    expect(result.quota.usedToday).toBe(1)
  })
})

describe('admin API', () => {
  test('auth: missing/wrong key 401, unconfigured 503, x-api-key grants nothing', async () => {
    expect((await call('/api/admin/overview')).status).toBe(401)
    const wrong = await call('/api/admin/overview', { headers: { 'x-admin-key': 'nope' } })
    expect(wrong.status).toBe(401)
    expect(wrong.json.error.code).toBe('ADMIN_UNAUTHORIZED')
    const viaApiKey = await call('/api/admin/overview', { headers: { 'x-api-key': ADMIN_KEY } })
    expect(viaApiKey.status).toBe(401)
    const unconfigured = await call('/api/admin/overview', {
      headers: { 'x-admin-key': ADMIN_KEY },
      rt: runtime({ adminKey: undefined }),
    })
    expect(unconfigured.status).toBe(503)
    expect(unconfigured.json.error.code).toBe('ADMIN_NOT_CONFIGURED')
  })

  test('overview, list search/filter/pagination, settings round-trip', async () => {
    const a = await registerUid()
    const b = await registerUid(context({ clientId: '192.0.2.9' }))
    await parse({ uid: a })
    await parse({ uid: a })
    await admin(`/api/admin/users/${b}/extend`, { method: 'POST', body: { days: 30 } })
    await admin(`/api/admin/users/${b}/note`, { method: 'POST', body: { note: 'paid via alipay' } })
    await admin(`/api/admin/users/${b}/ban`, { method: 'POST', body: { banned: true } })

    const overview = await admin('/api/admin/overview')
    expect(overview.json.data).toEqual({
      totalUsers: 2,
      activeToday: 2,
      parsesToday: 2,
      paidUsers: 1,
      enforceQuota: false,
      freeDailyQuota: 10,
      platformFreeDailyQuota: { douyin: 10, x: 3, instagram: 3 },
      freeWindow: null,
    })

    const all = await admin('/api/admin/users?page=1&pageSize=1')
    expect(all.json.data.total).toBe(2)
    expect(all.json.data.items).toHaveLength(1)
    expect(all.json.data.page).toBe(1)
    expect(all.json.data.pageSize).toBe(1)

    const byNote = await admin('/api/admin/users?q=' + encodeURIComponent('alipay'))
    expect(byNote.json.data.items.map((u) => u.uid)).toEqual([b])
    const byCity = await admin('/api/admin/users?q=Shenzhen')
    expect(byCity.json.data.total).toBe(2)
    const banned = await admin('/api/admin/users?status=banned')
    expect(banned.json.data.items.map((u) => u.uid)).toEqual([b])
    expect((await admin('/api/admin/users?status=nope')).status).toBe(400)

    expect((await admin('/api/admin/settings')).json.data).toEqual({ enforceQuota: false, freeWindow: null })
    await setEnforce(true)
    expect((await admin('/api/admin/settings')).json.data).toEqual({ enforceQuota: true, freeWindow: null })
    expect(
      (await admin('/api/admin/settings', { method: 'POST', body: { enforceQuota: 'yes' } }))
        .status,
    ).toBe(400)
  })

  test('extend accumulates from expiry, bonus raises daily limit, reset/note/owner', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    await admin(`/api/admin/users/${uid}/extend`, { method: 'POST', body: { days: 10 } })
    const again = await admin(`/api/admin/users/${uid}/extend`, {
      method: 'POST',
      body: { days: 5 },
    })
    expect(again.json.data.expiresAt).toBe(new Date(NOON + 15 * 24 * 3600 * 1000).toISOString())
    // Expire it again so the free quota applies.
    await admin(`/api/admin/users/${uid}/extend`, { method: 'POST', body: { days: -20 } })

    for (let i = 0; i < 10; i++) await parse({ uid })
    expect((await parse({ uid })).status).toBe(429)
    const bonus = await admin(`/api/admin/users/${uid}/bonus`, {
      method: 'POST',
      body: { count: 2 },
    })
    expect(bonus.json.data.bonusCount).toBe(2)
    const extra = await parse({ uid })
    expect(extra.status).toBe(200)
    expect(extra.json.quota.freeDailyQuota).toBe(12)
    expect((await parse({ uid })).status).toBe(200)
    expect((await parse({ uid })).status).toBe(429)

    const reset = await admin(`/api/admin/users/${uid}/reset-today`, { method: 'POST', body: {} })
    expect(reset.json.data.todayCount).toBe(0)
    expect((await parse({ uid })).status).toBe(200)

    const noted = await admin(`/api/admin/users/${uid}/note`, {
      method: 'POST',
      body: { note: '  friend  ' },
    })
    expect(noted.json.data.note).toBe('friend')
    const owned = await admin(`/api/admin/users/${uid}/owner`, {
      method: 'POST',
      body: { isOwner: true },
    })
    expect(owned.json.data.isOwner).toBe(true)
  })

  test('unknown user and invalid payloads', async () => {
    expect((await admin('/api/admin/users/nope')).status).toBe(404)
    expect(
      (await admin('/api/admin/users/nope/extend', { method: 'POST', body: { days: 1 } })).status,
    ).toBe(404)
    const uid = await registerUid()
    for (const [path, body] of [
      [`/api/admin/users/${uid}/extend`, { days: 0 }],
      [`/api/admin/users/${uid}/extend`, { days: '30' }],
      [`/api/admin/users/${uid}/bonus`, { count: 1.5 }],
      [`/api/admin/users/${uid}/ban`, { banned: 'yes' }],
      [`/api/admin/users/${uid}/note`, { note: 42 }],
      [`/api/admin/users/${uid}/owner`, {}],
    ]) {
      expect((await admin(path, { method: 'POST', body })).status, path).toBe(400)
    }
    expect((await admin('/api/admin/unknown')).status).toBe(404)
  })
})

describe('anomaly flagging', () => {
  test('more than three device fingerprints flags the uid', async () => {
    const uid = await registerUid()
    for (const model of ['iPhone15,2', 'iPhone14,2', 'iPhone13,2']) {
      await parse({ uid, deviceModel: model, deviceName: 'Other', osVersion: '17.0' })
    }
    const detail = await admin('/api/admin/users/' + uid)
    expect(detail.json.data.fingerprintCount).toBe(4)
    expect(detail.json.data.flagged).toBe(true)
  })

  test('rapid city changes flag the uid', async () => {
    const uid = await registerUid()
    for (const city of ['Guangzhou', 'Beijing', 'Shanghai']) {
      await parse(
        { uid },
        context({ geo: { country: 'CN', region: 'X', city, asn: 1, asOrg: 'ISP' } }),
      )
    }
    const detail = await admin('/api/admin/users/' + uid)
    expect(detail.json.data.city).toBe('Shanghai')
    expect(detail.json.data.flagged).toBe(true)
  })
})

describe('worker entry wiring', () => {
  const allowed = { limit: async () => ({ success: true }) }
  const env = {
    PARSE_RATE_LIMITER: allowed,
    DOWNLOAD_RATE_LIMITER: allowed,
    API_KEY: 'test-api-key',
  }
  const workerCall = (path, { method = 'POST', headers = {}, body = '{}', env: e = env } = {}) =>
    worker.fetch(
      new Request('https://api.example' + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '192.0.2.1',
          ...headers,
        },
        body: method === 'GET' ? undefined : body,
      }),
      e,
    )

  test('register requires the same x-api-key as parse', async () => {
    expect((await workerCall('/api/register')).status).toBe(401)
    expect((await workerCall('/api/register', { headers: { 'x-api-key': 'wrong' } })).status).toBe(
      401,
    )
    // Correct key passes the gate; no DB binding in this env, so 503 from the handler.
    const ok = await workerCall('/api/register', { headers: { 'x-api-key': 'test-api-key' } })
    expect(ok.status).toBe(503)
    expect((await ok.json()).error.code).toBe('UID_NOT_CONFIGURED')
    expect((await workerCall('/api/parse', { body: JSON.stringify({ url: SOURCE }) })).status).toBe(
      401,
    )
  })

  test('admin routes are not gated by API_KEY and x-api-key cannot open them', async () => {
    // No ADMIN_KEY configured: 503, not the API-key 401.
    const unconfigured = await workerCall('/api/admin/overview', {
      method: 'GET',
      headers: { 'x-api-key': 'test-api-key', 'x-admin-key': 'anything' },
    })
    expect(unconfigured.status).toBe(503)
    expect((await unconfigured.json()).error.code).toBe('ADMIN_NOT_CONFIGURED')
    // ADMIN_KEY configured: x-api-key alone still fails admin auth.
    const withAdmin = { ...env, ADMIN_KEY: 'test-admin-key' }
    const viaApiKey = await workerCall('/api/admin/overview', {
      method: 'GET',
      headers: { 'x-api-key': 'test-api-key' },
      env: withAdmin,
    })
    expect(viaApiKey.status).toBe(401)
    const viaAdminKey = await workerCall('/api/admin/overview', {
      method: 'GET',
      headers: { 'x-admin-key': 'test-admin-key' },
      env: withAdmin,
    })
    expect(viaAdminKey.status).toBe(503) // auth passed, DB binding absent
    expect((await viaAdminKey.json()).error.code).toBe('UID_NOT_CONFIGURED')
  })
})

describe('D1 store (executed against real SQLite)', () => {
  function sqliteD1() {
    const db = new DatabaseSync(':memory:')
    return {
      prepare(sql) {
        const statement = db.prepare(sql)
        let bound = []
        return {
          bind(...values) {
            bound = values
            return this
          },
          async first() {
            return statement.get(...bound) ?? null
          },
          async all() {
            return { results: statement.all(...bound) }
          },
          async run() {
            const result = statement.run(...bound)
            return { meta: { changes: Number(result.changes) } }
          },
        }
      },
    }
  }

  test('full flow: register, claim to limit, settings, overview, search', async () => {
    store = createD1UidStore(sqliteD1())
    const uid = await registerUid()
    await setEnforce(true)
    for (let i = 1; i <= 10; i++) {
      const { status, json } = await parse({ uid })
      expect(status).toBe(200)
      expect(json.quota.usedToday).toBe(i)
    }
    expect((await parse({ uid })).status).toBe(429)
    // Refund path against SQL: reset, fail once, succeed once.
    await admin(`/api/admin/users/${uid}/reset-today`, { method: 'POST', body: {} })
    upstreamFails = true
    expect((await parse({ uid })).status).not.toBe(200)
    upstreamFails = false
    expect((await parse({ uid })).json.quota.usedToday).toBe(1)

    const overview = await admin('/api/admin/overview')
    expect(overview.json.data).toMatchObject({
      totalUsers: 1,
      activeToday: 1,
      parsesToday: 1,
      paidUsers: 0,
      enforceQuota: true,
    })
    const search = await admin('/api/admin/users?q=' + encodeURIComponent(uid.slice(0, 8)))
    expect(search.json.data.total).toBe(1)
    // Registration IP limit in SQL.
    for (let i = 0; i < 4; i++) expect((await register()).status).toBe(200)
    expect((await register()).status).toBe(429)
  })
})

describe('holiday free window', () => {
  test('unlimited inside the window, quota resumes after, ban still applies', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    for (let i = 0; i < 10; i++) expect((await parse({ uid })).status).toBe(200)
    expect((await parse({ uid })).status).toBe(429)

    const set = await admin('/api/admin/settings', {
      method: 'POST',
      body: {
        freeWindow: {
          startAt: new Date(now - 60_000).toISOString(),
          endAt: new Date(now + 60_000).toISOString(),
        },
      },
    })
    expect(set.status).toBe(200)
    expect(set.json.data.freeWindow.active).toBe(true)
    const during = await parse({ uid })
    expect(during.status).toBe(200)
    expect(during.json.quota.unlimited).toBe(true)

    await admin(`/api/admin/users/${uid}/ban`, { method: 'POST', body: { banned: true } })
    expect((await parse({ uid })).status).toBe(403)
    await admin(`/api/admin/users/${uid}/ban`, { method: 'POST', body: { banned: false } })

    now += 120_000
    expect((await parse({ uid })).status).toBe(429)

    const cleared = await admin('/api/admin/settings', {
      method: 'POST',
      body: { freeWindow: null },
    })
    expect(cleared.json.data.freeWindow).toBeNull()
    const invalid = await admin('/api/admin/settings', {
      method: 'POST',
      body: { freeWindow: { startAt: 'x', endAt: 'y' } },
    })
    expect(invalid.status).toBe(400)
  })
})

describe('per-platform quotas', () => {
  const X_SOURCE = 'https://x.com/someone/status/123456789'
  const IG_SOURCE = 'https://www.instagram.com/reel/ABC123xyz/'
  const parseUrl = (url, uid) => call('/api/parse', { method: 'POST', body: { url, uid } })

  beforeEach(() => {
    global.fetch = async (input) => {
      const url = String(input)
      if (upstreamFails) return Response.json({}, { status: 200 })
      if (url.includes('api.fxtwitter.com')) {
        return Response.json({
          tweet: {
            text: 'hello',
            author: { name: 'A', screen_name: 'someone' },
            media: { photos: [{ type: 'photo', url: 'https://pbs.twimg.com/x.jpg' }] },
          },
        })
      }
      if (url.includes('embeds.now')) {
        return new Response(
          '<html><body>https://embeds.now/media/ig/ABC123xyz/1.jpg</body></html>',
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        )
      }
      if (url.includes('uuinstagram.com')) return new Response('', { status: 200 })
      return Response.json({
        aweme_detail: {
          aweme_id: '123',
          desc: 'test',
          video: {
            play_addr: { url_list: ['https://v.douyinvod.com/video.mp4'] },
            cover: { url_list: ['https://p.douyinpic.com/cover.jpg'] },
          },
        },
      })
    }
  })

  test('X caps at 3/day, message names remaining platforms, douyin/IG unaffected', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    for (let i = 1; i <= 3; i++) {
      const { status, json } = await parseUrl(X_SOURCE, uid)
      expect(status).toBe(200)
      expect(json.quota.platform).toBe('x')
      expect(json.quota.platformUsedToday).toBe(i)
      expect(json.quota.freeDailyQuota).toBe(3)
    }
    const blocked = await parseUrl(X_SOURCE, uid)
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.code).toBe('QUOTA_EXCEEDED')
    expect(blocked.json.error.message).toContain('X今日免费次数已用完')
    expect(blocked.json.error.message).toContain('抖音、Instagram还有免费次数')
    expect(blocked.json.error.message).toContain('联系作者开通（QQ442309942）')

    const douyin = await parse({ uid })
    expect(douyin.status).toBe(200)
    expect(douyin.json.quota.platformCounts).toEqual({ douyin: 1, x: 3, instagram: 0 })

    const ig = await parseUrl(IG_SOURCE, uid)
    expect(ig.status).toBe(200)
    expect(ig.json.quota.platform).toBe('instagram')
    expect(ig.json.quota.platformUsedToday).toBe(1)
    expect(ig.json.quota.usedToday).toBe(5)

    const detail = await admin('/api/admin/users/' + uid)
    expect(detail.json.data.todayCount).toBe(5)
    expect(detail.json.data.todayPlatformCounts).toEqual({ douyin: 1, x: 3, instagram: 1 })

    // reset-today clears the per-platform counts too.
    await admin(`/api/admin/users/${uid}/reset-today`, { method: 'POST', body: {} })
    const afterReset = await parseUrl(X_SOURCE, uid)
    expect(afterReset.status).toBe(200)
    expect(afterReset.json.quota.platformUsedToday).toBe(1)
  })

  test('Instagram caps at 3/day independently; bonus raises every platform', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    for (let i = 0; i < 3; i++) expect((await parseUrl(IG_SOURCE, uid)).status).toBe(200)
    const blocked = await parseUrl(IG_SOURCE, uid)
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.message).toContain('Instagram今日免费次数已用完')
    expect(blocked.json.error.message).toContain('抖音、X还有免费次数')

    await admin(`/api/admin/users/${uid}/bonus`, { method: 'POST', body: { count: 1 } })
    const extra = await parseUrl(IG_SOURCE, uid)
    expect(extra.status).toBe(200)
    expect(extra.json.quota.platformFreeDailyQuota).toBe(4)
    expect(extra.json.quota.platformQuotas).toEqual({ douyin: 11, x: 4, instagram: 4 })
    expect((await parseUrl(IG_SOURCE, uid)).status).toBe(429)
  })

  test('failed parses refund the platform slot; all-exhausted message', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    upstreamFails = true
    expect((await parseUrl(X_SOURCE, uid)).status).not.toBe(200)
    upstreamFails = false
    const first = await parseUrl(X_SOURCE, uid)
    expect(first.status).toBe(200)
    expect(first.json.quota.platformUsedToday).toBe(1)

    for (let i = 0; i < 2; i++) await parseUrl(X_SOURCE, uid)
    for (let i = 0; i < 3; i++) await parseUrl(IG_SOURCE, uid)
    for (let i = 0; i < 10; i++) await parse({ uid })
    const blockedX = await parseUrl(X_SOURCE, uid)
    expect(blockedX.status).toBe(429)
    expect(blockedX.json.error.message).toContain('X今日免费次数已用完')
    expect(blockedX.json.error.message).toContain('三个平台今日免费次数都已用完')
    expect(blockedX.json.error.message).toContain('QQ442309942')
    const blockedDouyin = await parse({ uid })
    expect(blockedDouyin.status).toBe(429)
    expect(blockedDouyin.json.error.message).toContain('抖音今日免费次数已用完')
    expect(blockedDouyin.json.error.message).toContain('三个平台今日免费次数都已用完')
  })

  test('D1 runtime migration adds platform columns to a pre-existing database', async () => {
    const db = new DatabaseSync(':memory:')
    // Old schema, as deployed before per-platform quotas.
    db.exec(`CREATE TABLE users (
      uid TEXT PRIMARY KEY, device_model TEXT, device_name TEXT, os_version TEXT,
      first_ip TEXT, last_ip TEXT, country TEXT, region TEXT, city TEXT,
      asn INTEGER, as_org TEXT, created_at INTEGER NOT NULL, created_date TEXT NOT NULL,
      last_active_at INTEGER NOT NULL, last_active_date TEXT NOT NULL,
      today_date TEXT NOT NULL, today_count INTEGER NOT NULL DEFAULT 0,
      total_count INTEGER NOT NULL DEFAULT 0, bonus_count INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER, status TEXT NOT NULL DEFAULT 'active',
      is_owner INTEGER NOT NULL DEFAULT 0, note TEXT,
      fingerprints TEXT NOT NULL DEFAULT '[]', city_history TEXT NOT NULL DEFAULT '[]',
      flagged INTEGER NOT NULL DEFAULT 0
    )`)
    const wrap = () => ({
      prepare(sql) {
        const statement = db.prepare(sql)
        let bound = []
        return {
          bind(...values) {
            bound = values
            return this
          },
          async first() {
            return statement.get(...bound) ?? null
          },
          async all() {
            return { results: statement.all(...bound) }
          },
          async run() {
            const result = statement.run(...bound)
            return { meta: { changes: Number(result.changes) } }
          },
        }
      },
    })
    store = createD1UidStore(wrap())
    const uid = await registerUid()
    await setEnforce(true)
    for (let i = 0; i < 3; i++) expect((await parseUrl(X_SOURCE, uid)).status).toBe(200)
    expect((await parseUrl(X_SOURCE, uid)).status).toBe(429)
    expect((await parse({ uid })).status).toBe(200)
    const detail = await admin('/api/admin/users/' + uid)
    expect(detail.json.data.todayPlatformCounts).toEqual({ douyin: 1, x: 3, instagram: 0 })
    // A fresh store over the migrated database re-runs the migration harmlessly.
    store = createD1UidStore(wrap())
    expect((await admin('/api/admin/overview')).status).toBe(200)
  })
})

describe('redeem codes', () => {
  const createCodes = (body) => admin('/api/admin/codes', { method: 'POST', body })
  const redeem = (body, ctx) => call('/api/redeem', { method: 'POST', body, ctx })
  const DAY = 24 * 60 * 60 * 1000

  test('registration issues an 8-char short id, shown in admin detail and list', async () => {
    const { json } = await register()
    expect(json.data.shortId).toMatch(/^[A-HJ-NP-Z2-9]{8}$/)
    const detail = await admin('/api/admin/users/' + json.data.uid)
    expect(detail.json.data.shortId).toBe(json.data.shortId)
    const list = await admin('/api/admin/users?q=' + json.data.shortId)
    expect(list.json.data.total).toBe(1)
    expect(list.json.data.items[0].shortId).toBe(json.data.shortId)
  })

  test('admin generates codes, lists with stats, requires admin key', async () => {
    const denied = await call('/api/admin/codes', {
      method: 'POST',
      body: { count: 2, days: 30 },
    })
    expect(denied.status).toBe(401)
    const deniedList = await call('/api/admin/codes')
    expect(deniedList.status).toBe(401)

    const created = await createCodes({ count: 3, days: 30, note: '闲鱼月卡' })
    expect(created.status).toBe(200)
    expect(created.json.data.count).toBe(3)
    for (const code of created.json.data.codes) {
      expect(code).toMatch(/^DXI-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
    }
    expect(new Set(created.json.data.codes).size).toBe(3)

    const list = await admin('/api/admin/codes?status=unused&limit=2&offset=0')
    expect(list.json.data.total).toBe(3)
    expect(list.json.data.items).toHaveLength(2)
    expect(list.json.data.stats).toEqual({ total: 3, unused: 3, used: 0, disabled: 0 })
    expect(list.json.data.items[0]).toMatchObject({ days: 30, status: 'unused', note: '闲鱼月卡' })

    expect((await createCodes({ count: 0, days: 30 })).status).toBe(400)
    expect((await createCodes({ count: 501, days: 30 })).status).toBe(400)
    expect((await createCodes({ count: 1, days: 0 })).status).toBe(400)
  })

  test('redeem by short id extends expiry; stacking on unexpired membership', async () => {
    const { json } = await register()
    const { uid, shortId } = json.data
    const { json: created } = await createCodes({ count: 2, days: 30 })
    const [codeA, codeB] = created.data.codes

    // Lowercase + spaces are accepted for the short id and code.
    const first = await redeem({ id: ' ' + shortId.toLowerCase() + ' ', code: codeA.toLowerCase() })
    expect(first.status).toBe(200)
    expect(first.json.data.days).toBe(30)
    expect(first.json.data.expiresAt).toBe(new Date(NOON + 30 * DAY).toISOString())

    // Second code stacks from the current expiry, not from now.
    const second = await redeem({ id: uid, code: codeB })
    expect(second.status).toBe(200)
    expect(second.json.data.expiresAt).toBe(new Date(NOON + 60 * DAY).toISOString())

    const detail = await admin('/api/admin/users/' + uid)
    expect(detail.json.data.expiresAt).toBe(new Date(NOON + 60 * DAY).toISOString())
    const list = await admin('/api/admin/codes?status=used')
    expect(list.json.data.stats).toEqual({ total: 2, unused: 0, used: 2, disabled: 0 })
    expect(list.json.data.items[0].usedByUid).toBe(uid)
  })

  test('repeat / disabled / unknown code and unknown id fail with Chinese messages', async () => {
    const { json } = await register()
    const { shortId } = json.data
    const { json: created } = await createCodes({ count: 2, days: 90 })
    const [codeA, codeB] = created.data.codes
    expect((await redeem({ id: shortId, code: codeA })).status).toBe(200)

    const repeat = await redeem({ id: shortId, code: codeA })
    expect(repeat.status).toBe(409)
    expect(repeat.json.error.message).toContain('已被使用')

    const disabled = await admin('/api/admin/codes/disable', {
      method: 'POST',
      body: { code: codeB },
    })
    expect(disabled.json.data.status).toBe('disabled')
    const useDisabled = await redeem({ id: shortId, code: codeB })
    expect(useDisabled.status).toBe(409)
    expect(useDisabled.json.error.message).toContain('已停用')

    const unknownCode = await redeem({ id: shortId, code: 'DXI-AAAA-AAAA-AAAA' })
    expect(unknownCode.status).toBe(404)
    expect(unknownCode.json.error.message).toContain('兑换码不存在')

    const unknownId = await redeem({ id: 'ZZZZZZZZ', code: codeA })
    expect(unknownId.status).toBe(404)
    expect(unknownId.json.error.message).toContain('编号不存在')

    // Disabling a used code is rejected; unknown code 404s.
    expect(
      (await admin('/api/admin/codes/disable', { method: 'POST', body: { code: codeA } })).status,
    ).toBe(400)
    expect(
      (await admin('/api/admin/codes/disable', { method: 'POST', body: { code: 'DXI-AAAA-AAAA-AAAA' } }))
        .status,
    ).toBe(404)
  })

  test('banned user cannot redeem and the code stays unused', async () => {
    const { json } = await register()
    const { uid, shortId } = json.data
    const { json: created } = await createCodes({ count: 1, days: 30 })
    await admin(`/api/admin/users/${uid}/ban`, { method: 'POST', body: { banned: true } })
    const result = await redeem({ id: shortId, code: created.data.codes[0] })
    expect(result.status).toBe(403)
    expect(result.json.error.message).toContain('封禁')
    const list = await admin('/api/admin/codes')
    expect(list.json.data.stats.unused).toBe(1)
  })

  test('quota and ban popups carry the short id', async () => {
    const { json } = await register()
    const { uid, shortId } = json.data
    await setEnforce(true)
    for (let i = 0; i < 10; i++) expect((await parse({ uid })).status).toBe(200)
    const blocked = await parse({ uid })
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.message).toContain(`你的编号：${shortId}`)

    await admin(`/api/admin/users/${uid}/ban`, { method: 'POST', body: { banned: true } })
    const banned = await parse({ uid })
    expect(banned.status).toBe(403)
    expect(banned.json.error.message).toContain(`你的编号：${shortId}`)
  })

  test('redeem via parse endpoint: popup message, no quota consumed', async () => {
    const { json } = await register()
    const { uid } = json.data
    await setEnforce(true)
    const { json: created } = await createCodes({ count: 1, days: 30 })
    const code = created.data.codes[0]

    // Buyer copies the code (lowercase ok) and runs the shortcut.
    const result = await call('/api/parse', {
      method: 'POST',
      body: { url: ' ' + code.toLowerCase() + ' ', uid },
    })
    expect(result.status).toBe(200)
    expect(result.json.success).toBe(false)
    expect(result.json.error.code).toBe('REDEEM_OK')
    expect(result.json.error.message).toContain('兑换成功！已延长30天')
    expect(result.json.error.message).toContain('会员到期：2027-01-26')

    // No parse quota was consumed, and membership makes parses unlimited.
    const detail = await admin('/api/admin/users/' + uid)
    expect(detail.json.data.todayCount).toBe(0)
    expect(detail.json.data.expiresAt).toBe(new Date(NOON + 30 * DAY).toISOString())
    const parsed = await parse({ uid })
    expect(parsed.status).toBe(200)
    expect(parsed.json.quota.unlimited).toBe(true)

    // Repeat redeem shows the failure in the same popup channel.
    const repeat = await call('/api/parse', { method: 'POST', body: { url: code, uid } })
    expect(repeat.json.success).toBe(false)
    expect(repeat.json.error.message).toContain('已被使用')

    // Old shortcut without uid is told to upgrade.
    const noUid = await call('/api/parse', { method: 'POST', body: { url: code } })
    expect(noUid.json.error.message).toContain('新版快捷指令')
  })

  test('normal links still parse (redeem detection does not swallow URLs)', async () => {
    const uid = await registerUid()
    await setEnforce(true)
    const parsed = await parse({ uid })
    expect(parsed.status).toBe(200)
    expect(parsed.json.success).toBe(true)
    const shareText = await call('/api/parse', {
      method: 'POST',
      body: { url: `看看这个视频 ${SOURCE} 复制打开抖音`, uid },
    })
    expect(shareText.status).toBe(200)
    expect(shareText.json.success).toBe(true)
  })

  test('redeem page serves HTML', async () => {
    const page = await call('/redeem')
    expect(page.status).toBe(200)
    expect(page.text).toContain('DXI解析 会员兑换')
    expect(page.text).toContain('QQ442309942')
    expect(page.headers.get('content-type')).toContain('text/html')
  })

  test('legacy user without short id gets one backfilled on claim and admin read', async () => {
    // Simulate a pre-short-id record directly in the memory store.
    const uid = await registerUid()
    const record = await store.getUser(uid)
    record.shortId = null
    // Write it back through patchUser (null clears it).
    await store.patchUser(uid, { shortId: null })
    const detail = await admin('/api/admin/users/' + uid)
    expect(detail.json.data.shortId).toMatch(/^[A-HJ-NP-Z2-9]{8}$/)
  })
})
