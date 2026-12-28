import { AppError } from '../errors/app-error'
import {
  FREE_DAILY_QUOTA,
  PARSE_PLATFORMS,
  PLATFORM_FREE_DAILY_QUOTA,
  PLATFORM_LABELS,
  REGISTER_DAILY_LIMIT_PER_IP,
  computeFlagged,
  dailyLimit,
  deviceFingerprint,
  effectivePlatformCount,
  effectivePlatformCounts,
  effectiveTodayCount,
  generateRedeemCode,
  generateShortId,
  generateUid,
  isUnlimited,
  mergeCityHistory,
  mergeFingerprint,
  shanghaiDate,
  type ActivityUpdate,
  type DeviceInfo,
  type GeoInfo,
  type ParsePlatform,
  type RedeemCodeRecord,
  type RedeemCodeStatus,
  type UidStatus,
  type UidStore,
  type UidUserRecord,
} from './store'

/**
 * Shown to old shortcut versions once enforcement is on. Deliberately reveals
 * nothing about uid validity, so forged uids cannot be probed.
 */
export const VERSION_DISABLED_MESSAGE = '此版本已停用，请联系作者获取新版'

export interface QuotaInfo {
  /** Today's total across platforms (legacy field). */
  usedToday: number
  /** This platform's daily allowance (legacy field name). */
  freeDailyQuota: number
  unlimited: boolean
  expiresAt: string | null
  platform: ParsePlatform
  platformUsedToday: number
  platformFreeDailyQuota: number
  platformCounts: Record<ParsePlatform, number>
  platformQuotas: Record<ParsePlatform, number>
}

export interface ParseClaim {
  uid: string
  claimDate: string
  platform: ParsePlatform
  quota: QuotaInfo
}

export interface PublicUidUser {
  uid: string
  shortId: string | null
  deviceModel: string | null
  deviceName: string | null
  osVersion: string | null
  lastIp: string | null
  country: string | null
  region: string | null
  city: string | null
  asn: number | null
  asOrg: string | null
  createdAt: string
  lastActiveAt: string
  todayCount: number
  todayPlatformCounts: Record<ParsePlatform, number>
  totalCount: number
  bonusCount: number
  expiresAt: string | null
  status: UidStatus
  isOwner: boolean
  note: string | null
  fingerprintCount: number
  flagged: boolean
}

export function toPublicUser(user: UidUserRecord, now: number): PublicUidUser {
  return {
    uid: user.uid,
    shortId: user.shortId,
    deviceModel: user.deviceModel,
    deviceName: user.deviceName,
    osVersion: user.osVersion,
    lastIp: user.lastIp,
    country: user.country,
    region: user.region,
    city: user.city,
    asn: user.asn,
    asOrg: user.asOrg,
    createdAt: new Date(user.createdAt).toISOString(),
    lastActiveAt: new Date(user.lastActiveAt).toISOString(),
    todayCount: effectiveTodayCount(user, shanghaiDate(now)),
    todayPlatformCounts: effectivePlatformCounts(user, shanghaiDate(now)),
    totalCount: user.totalCount,
    bonusCount: user.bonusCount,
    expiresAt: user.expiresAt === null ? null : new Date(user.expiresAt).toISOString(),
    status: user.status,
    isOwner: user.isOwner,
    note: user.note,
    fingerprintCount: user.fingerprints.length,
    flagged: computeFlagged(user.fingerprints, user.cityHistory, now),
  }
}

/**
 * Backfill the short id for users registered before it existed. Retries on
 * the (rare) unique collision; best-effort callers swallow store failures so
 * a backfill hiccup never blocks parsing.
 */
export async function ensureShortId(
  store: UidStore,
  user: UidUserRecord,
): Promise<UidUserRecord> {
  if (user.shortId) return user
  for (let attempt = 0; attempt < 5; attempt++) {
    const shortId = generateShortId()
    try {
      const patched = await store.patchUser(user.uid, { shortId })
      if (patched) return patched
      return user
    } catch (error) {
      if (error instanceof Error && /unique|constraint/i.test(error.message)) continue
      throw error
    }
  }
  return user
}

async function buildActivity(
  user: UidUserRecord,
  input: { now: number; ip: string; geo?: GeoInfo; device: DeviceInfo; platform: ParsePlatform },
): Promise<ActivityUpdate> {
  const fingerprint = await deviceFingerprint(input.device)
  const fingerprints = mergeFingerprint(user.fingerprints, fingerprint)
  const cityHistory = mergeCityHistory(user.cityHistory, input.geo?.city, input.now)
  return {
    now: input.now,
    today: shanghaiDate(input.now),
    platform: input.platform,
    ip: input.ip,
    geo: input.geo,
    device: input.device,
    fingerprints,
    cityHistory,
    flagged: computeFlagged(fingerprints, cityHistory, input.now),
  }
}

export interface RegisterInput {
  device: DeviceInfo
  ip: string
  geo?: GeoInfo
  now: number
}

export async function registerUidUser(
  store: UidStore,
  input: RegisterInput,
): Promise<{ uid: string; shortId: string; freeDailyQuota: number }> {
  const today = shanghaiDate(input.now)
  const fingerprint = await deviceFingerprint(input.device)
  const fingerprints = fingerprint ? [fingerprint] : []
  const cityHistory = mergeCityHistory([], input.geo?.city, input.now)
  // A uid collision is astronomically unlikely; retry a few times anyway.
  for (let attempt = 0; attempt < 5; attempt++) {
    const record: UidUserRecord = {
      uid: generateUid(),
      shortId: generateShortId(),
      deviceModel: input.device.deviceModel ?? null,
      deviceName: input.device.deviceName ?? null,
      osVersion: input.device.osVersion ?? null,
      firstIp: input.ip,
      lastIp: input.ip,
      country: input.geo?.country ?? null,
      region: input.geo?.region ?? null,
      city: input.geo?.city ?? null,
      asn: input.geo?.asn ?? null,
      asOrg: input.geo?.asOrg ?? null,
      createdAt: input.now,
      createdDate: today,
      lastActiveAt: input.now,
      lastActiveDate: today,
      todayDate: today,
      todayCount: 0,
      todayDouyinCount: 0,
      todayXCount: 0,
      todayInstagramCount: 0,
      totalCount: 0,
      bonusCount: 0,
      expiresAt: null,
      status: 'active',
      isOwner: false,
      note: null,
      fingerprints,
      cityHistory,
      flagged: false,
    }
    if (await store.createUser(record, REGISTER_DAILY_LIMIT_PER_IP)) {
      return { uid: record.uid, shortId: record.shortId!, freeDailyQuota: FREE_DAILY_QUOTA }
    }
    // Distinguish an id collision (retry) from the per-IP daily limit.
    const collision =
      (await store.getUser(record.uid)) || (await store.getUserByShortId(record.shortId!))
    if (!collision) {
      throw new AppError('REGISTER_LIMITED', '注册过于频繁，请明天再试', 429)
    }
  }
  throw new AppError('REGISTER_FAILED', '注册失败，请稍后重试', 500)
}

export interface ClaimInput {
  uid?: string
  platform: ParsePlatform
  device: DeviceInfo
  ip: string
  geo?: GeoInfo
  now: number
}

/**
 * QUOTA_EXCEEDED message naming the exhausted platform and, based on the
 * user's actual remaining counts, which other platforms still have free
 * parses today. The shortcut displays this verbatim.
 */
export function quotaExceededMessage(
  user: UidUserRecord,
  platform: ParsePlatform,
  today: string,
): string {
  const label = PLATFORM_LABELS[platform]
  const remaining = PARSE_PLATFORMS.filter(
    (other) =>
      other !== platform && effectivePlatformCount(user, other, today) < dailyLimit(user, other),
  )
  const head = `${label}今日免费次数已用完`
  const suffix = user.shortId ? `。你的编号：${user.shortId}` : ''
  if (remaining.length === 0) {
    return `${head}，抖音、X、Instagram 三个平台今日免费次数都已用完，联系作者开通（QQ442309942）${suffix}`
  }
  const names = remaining.map((other) => PLATFORM_LABELS[other]).join('、')
  return `${head}，${names}还有免费次数，联系作者开通（QQ442309942）${suffix}`
}

/**
 * Decide whether a parse may proceed and, when a known uid is present,
 * atomically reserve its slot. Returns null when no quota applies (legacy
 * request while enforcement is off). Throws AppError for rejections.
 *
 * Counting semantics: the slot is reserved before parsing and refunded by
 * the caller when parsing fails, so only successful parses count while
 * concurrent requests still cannot overshoot the daily limit.
 * Bonus semantics: bonus_count permanently raises every platform's daily
 * allowance (effective limit = platform quota + bonus_count, every day);
 * it is not a consumable pool. Admins can revoke it with a negative bonus.
 * Quotas are per platform: douyin 10/day, X 3/day, Instagram 3/day.
 */
export async function claimParseQuota(
  store: UidStore,
  input: ClaimInput,
): Promise<ParseClaim | null> {
  const enforce = await store.getEnforceQuota()
  const freeWindow = await store.getFreeWindow()
  const inFreeWindow =
    freeWindow !== null && input.now >= freeWindow.startAt && input.now < freeWindow.endAt
  if (!input.uid) {
    if (enforce) throw new AppError('UID_REQUIRED', VERSION_DISABLED_MESSAGE, 403)
    return null
  }
  let user = await store.getUser(input.uid)
  if (user && !user.shortId) {
    // Backfill so quota/ban popups can show the redeem id; never block a
    // parse on it (the popup simply omits the id if this fails).
    user = await ensureShortId(store, user).catch(() => user!)
  }
  if (!user) {
    if (enforce) throw new AppError('UID_INVALID', VERSION_DISABLED_MESSAGE, 403)
    // Record the anomaly without logging the (possibly forged) uid itself.
    console.warn(JSON.stringify({ event: 'uid_unknown', enforce: false }))
    return null
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const activity = await buildActivity(user, input)
    const unlimited = inFreeWindow || isUnlimited(user, input.now)
    if (enforce && user.status === 'banned') {
      await store.touchActivity(user.uid, activity).catch(() => {})
      throw new AppError(
        'UID_BANNED',
        `该账号已被封禁，如有疑问请联系作者（QQ442309942）${user.shortId ? `。你的编号：${user.shortId}` : ''}`,
        403,
      )
    }
    const limit = enforce && !unlimited ? dailyLimit(user, input.platform) : null
    if (
      limit !== null &&
      effectivePlatformCount(user, input.platform, activity.today) >= limit
    ) {
      await store.touchActivity(user.uid, activity).catch(() => {})
      throw new AppError(
        'QUOTA_EXCEEDED',
        quotaExceededMessage(user, input.platform, activity.today),
        429,
      )
    }
    const claimed = await store.tryClaimParse(user.uid, input.platform, limit, activity)
    if (claimed) {
      return {
        uid: claimed.uid,
        claimDate: activity.today,
        platform: input.platform,
        quota: {
          usedToday: effectiveTodayCount(claimed, activity.today),
          freeDailyQuota: dailyLimit(claimed, input.platform),
          unlimited,
          expiresAt: claimed.expiresAt === null ? null : new Date(claimed.expiresAt).toISOString(),
          platform: input.platform,
          platformUsedToday: effectivePlatformCount(claimed, input.platform, activity.today),
          platformFreeDailyQuota: dailyLimit(claimed, input.platform),
          platformCounts: effectivePlatformCounts(claimed, activity.today),
          platformQuotas: {
            douyin: dailyLimit(claimed, 'douyin'),
            x: dailyLimit(claimed, 'x'),
            instagram: dailyLimit(claimed, 'instagram'),
          },
        },
      }
    }
    // Lost a race against concurrent claims: re-read and re-decide once.
    const refreshed = await store.getUser(user.uid)
    if (!refreshed) {
      if (enforce) throw new AppError('UID_INVALID', VERSION_DISABLED_MESSAGE, 403)
      return null
    }
    user = refreshed
  }
  throw new AppError(
    'QUOTA_EXCEEDED',
    quotaExceededMessage(user, input.platform, shanghaiDate(input.now)),
    429,
  )
}

export async function refundParseQuota(store: UidStore, claim: ParseClaim): Promise<void> {
  await store.refundParse(claim.uid, claim.claimDate, claim.platform)
}

/* ------------------------------- admin ops ------------------------------- */

function invalidInput(message: string): AppError {
  return new AppError('INVALID_INPUT', message, 400)
}

async function requireUser(store: UidStore, uid: string): Promise<UidUserRecord> {
  const user = await store.getUser(uid)
  if (!user) throw new AppError('UID_NOT_FOUND', '用户不存在', 404)
  return ensureShortId(store, user).catch(() => user)
}

async function patchedUser(
  store: UidStore,
  uid: string,
  patch: Parameters<UidStore['patchUser']>[1],
  now: number,
): Promise<PublicUidUser> {
  const user = await store.patchUser(uid, patch)
  if (!user) throw new AppError('UID_NOT_FOUND', '用户不存在', 404)
  return toPublicUser(user, now)
}

export async function adminOverview(store: UidStore, now: number) {
  const counts = await store.overview(shanghaiDate(now), now)
  const freeWindow = await store.getFreeWindow()
  return {
    ...counts,
    enforceQuota: await store.getEnforceQuota(),
    freeDailyQuota: FREE_DAILY_QUOTA,
    platformFreeDailyQuota: { ...PLATFORM_FREE_DAILY_QUOTA },
    freeWindow: freeWindow
      ? {
          startAt: new Date(freeWindow.startAt).toISOString(),
          endAt: new Date(freeWindow.endAt).toISOString(),
          active: now >= freeWindow.startAt && now < freeWindow.endAt,
        }
      : null,
  }
}

/** Validate and persist the holiday free window (null clears it). */
export async function adminSetFreeWindow(store: UidStore, value: unknown) {
  if (value === null) {
    await store.setFreeWindow(null)
    return null
  }
  if (typeof value !== 'object') throw invalidInput('freeWindow 必须是对象或 null')
  const { startAt, endAt } = value as Record<string, unknown>
  const start = typeof startAt === 'string' ? Date.parse(startAt) : Number(startAt)
  const end = typeof endAt === 'string' ? Date.parse(endAt) : Number(endAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw invalidInput('freeWindow 需要有效的 startAt / endAt，且结束时间晚于开始时间')
  }
  await store.setFreeWindow({ startAt: start, endAt: end })
  return {
    startAt: new Date(start).toISOString(),
    endAt: new Date(end).toISOString(),
  }
}

export async function adminListUsers(
  store: UidStore,
  query: { q?: string; status?: string; page?: string; pageSize?: string },
  now: number,
) {
  const status = query.status === 'active' || query.status === 'banned' ? query.status : undefined
  if (query.status && !status) throw invalidInput('status 参数不正确')
  const page = Math.max(1, Math.floor(Number(query.page)) || 1)
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(query.pageSize)) || 20))
  const { items, total } = await store.listUsers({ q: query.q, status, page, pageSize })
  const ensured = await Promise.all(
    items.map((user) => ensureShortId(store, user).catch(() => user)),
  )
  return { items: ensured.map((user) => toPublicUser(user, now)), total, page, pageSize }
}

export async function adminGetUser(
  store: UidStore,
  uid: string,
  now: number,
): Promise<PublicUidUser> {
  return toPublicUser(await requireUser(store, uid), now)
}

export async function adminExtendUser(
  store: UidStore,
  uid: string,
  days: unknown,
  now: number,
): Promise<PublicUidUser> {
  if (typeof days !== 'number' || !Number.isInteger(days) || days === 0 || Math.abs(days) > 3650) {
    throw invalidInput('days 必须是非零整数')
  }
  const user = await requireUser(store, uid)
  const base = Math.max(now, user.expiresAt ?? now)
  return patchedUser(store, uid, { expiresAt: base + days * 24 * 60 * 60 * 1000 }, now)
}

export async function adminAddBonus(
  store: UidStore,
  uid: string,
  count: unknown,
  now: number,
): Promise<PublicUidUser> {
  if (
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count === 0 ||
    Math.abs(count) > 100000
  ) {
    throw invalidInput('count 必须是非零整数')
  }
  const user = await requireUser(store, uid)
  return patchedUser(store, uid, { bonusCount: Math.max(0, user.bonusCount + count) }, now)
}

export async function adminResetToday(
  store: UidStore,
  uid: string,
  now: number,
): Promise<PublicUidUser> {
  await requireUser(store, uid)
  return patchedUser(
    store,
    uid,
    {
      todayDate: shanghaiDate(now),
      todayCount: 0,
      todayDouyinCount: 0,
      todayXCount: 0,
      todayInstagramCount: 0,
    },
    now,
  )
}

export async function adminSetBanned(
  store: UidStore,
  uid: string,
  banned: unknown,
  now: number,
): Promise<PublicUidUser> {
  if (typeof banned !== 'boolean') throw invalidInput('banned 必须是布尔值')
  await requireUser(store, uid)
  return patchedUser(store, uid, { status: banned ? 'banned' : 'active' }, now)
}

export async function adminSetNote(
  store: UidStore,
  uid: string,
  note: unknown,
  now: number,
): Promise<PublicUidUser> {
  if (typeof note !== 'string' || note.length > 500) throw invalidInput('note 必须是字符串')
  await requireUser(store, uid)
  return patchedUser(store, uid, { note: note.trim() ? note.trim() : null }, now)
}

export async function adminSetOwner(
  store: UidStore,
  uid: string,
  isOwner: unknown,
  now: number,
): Promise<PublicUidUser> {
  if (typeof isOwner !== 'boolean') throw invalidInput('isOwner 必须是布尔值')
  await requireUser(store, uid)
  return patchedUser(store, uid, { isOwner }, now)
}

/* ----------------------------- redeem codes ----------------------------- */

export interface PublicRedeemCode {
  code: string
  days: number
  status: RedeemCodeStatus
  createdAt: string
  usedAt: string | null
  usedByUid: string | null
  note: string | null
}

function toPublicCode(record: RedeemCodeRecord): PublicRedeemCode {
  return {
    code: record.code,
    days: record.days,
    status: record.status,
    createdAt: new Date(record.createdAt).toISOString(),
    usedAt: record.usedAt === null ? null : new Date(record.usedAt).toISOString(),
    usedByUid: record.usedByUid,
    note: record.note,
  }
}

/**
 * Normalize a buyer-typed code: whitespace stripped, uppercased, and the
 * DXI- prefix / dashes restored when omitted. Returns null when the shape
 * cannot be a code at all.
 */
export function normalizeRedeemCode(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const compact = value.replace(/\s+/g, '').toUpperCase()
  const match = /^(?:DXI-?)?([A-HJ-NP-Z2-9]{4})-?([A-HJ-NP-Z2-9]{4})-?([A-HJ-NP-Z2-9]{4})$/.exec(
    compact,
  )
  if (!match) return null
  return `DXI-${match[1]}-${match[2]}-${match[3]}`
}

/**
 * Strict shape check for the parse endpoint: the whole clipboard content
 * (whitespace stripped) must be exactly a code, so real links never match.
 */
export function extractRedeemCode(input: string): string | null {
  const compact = input.replace(/\s+/g, '').toUpperCase()
  return /^DXI-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(compact)
    ? compact
    : null
}

export async function adminCreateRedeemCodes(
  store: UidStore,
  input: { count: unknown; days: unknown; note?: unknown },
  now: number,
): Promise<{ codes: string[]; days: number; count: number }> {
  const { count, days } = input
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 500) {
    throw invalidInput('count 必须是 1-500 的整数')
  }
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 3650) {
    throw invalidInput('days 必须是 1-3650 的整数')
  }
  let note: string | null = null
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string' || input.note.length > 200) {
      throw invalidInput('note 必须是 200 字以内的字符串')
    }
    note = input.note.trim() ? input.note.trim() : null
  }
  const codes: string[] = []
  let guard = 0
  while (codes.length < count) {
    if (++guard > count * 10) throw new AppError('CODE_GENERATE_FAILED', '生成失败，请重试', 500)
    const code = generateRedeemCode()
    const inserted = await store.insertRedeemCode({
      code,
      days,
      status: 'unused',
      createdAt: now,
      usedAt: null,
      usedByUid: null,
      note,
    })
    if (inserted) codes.push(code)
  }
  return { codes, days, count: codes.length }
}

export async function adminListRedeemCodes(
  store: UidStore,
  query: { status?: string; limit?: string; offset?: string },
) {
  const status =
    query.status === 'unused' || query.status === 'used' || query.status === 'disabled'
      ? query.status
      : undefined
  if (query.status && !status) throw invalidInput('status 参数不正确')
  const limit = Math.min(200, Math.max(1, Math.floor(Number(query.limit)) || 50))
  const offset = Math.max(0, Math.floor(Number(query.offset)) || 0)
  const { items, total, stats } = await store.listRedeemCodes({ status, limit, offset })
  return { items: items.map(toPublicCode), total, stats, limit, offset }
}

export async function adminDisableRedeemCode(
  store: UidStore,
  rawCode: unknown,
): Promise<PublicRedeemCode> {
  const code = normalizeRedeemCode(rawCode)
  if (!code) throw invalidInput('兑换码格式不正确')
  const existing = await store.getRedeemCode(code)
  if (!existing) throw new AppError('CODE_NOT_FOUND', '兑换码不存在', 404)
  if (existing.status === 'used') throw invalidInput('已使用的兑换码不能停用')
  if (existing.status === 'disabled') return toPublicCode(existing)
  const disabled = await store.disableRedeemCode(code)
  return toPublicCode(disabled ?? existing)
}

/**
 * Core redeem flow shared by the web page and the shortcut (via parse).
 * `user` must already be resolved; throws AppError with a buyer-facing
 * Chinese message on every failure. The code claim is atomic, so the same
 * code can never extend two accounts.
 */
export async function redeemCodeForUser(
  store: UidStore,
  user: UidUserRecord,
  rawCode: unknown,
  now: number,
): Promise<{ days: number; expiresAt: string }> {
  const code = normalizeRedeemCode(rawCode)
  if (!code) throw new AppError('CODE_INVALID', '兑换码格式不正确，请检查后重试', 400)
  const record = await store.getRedeemCode(code)
  if (!record) throw new AppError('CODE_NOT_FOUND', '兑换码不存在，请检查是否复制完整', 404)
  if (record.status === 'used') {
    throw new AppError('CODE_USED', '该兑换码已被使用', 409)
  }
  if (record.status === 'disabled') {
    throw new AppError('CODE_DISABLED', '该兑换码已停用，如有疑问请联系作者（QQ442309942）', 409)
  }
  if (user.status === 'banned') {
    throw new AppError('UID_BANNED', '账号已封禁，无法兑换，如有疑问请联系作者（QQ442309942）', 403)
  }
  const claimed = await store.claimRedeemCode(code, user.uid, now)
  if (!claimed) throw new AppError('CODE_USED', '该兑换码已被使用', 409)
  const extended = await store.extendUserExpiry(user.uid, claimed.days, now)
  const expiresAt = extended?.expiresAt ?? Math.max(now, user.expiresAt ?? now) + claimed.days * 86400000
  return { days: claimed.days, expiresAt: new Date(expiresAt).toISOString() }
}

/**
 * Web redeem: `id` is the 8-char short id (case-insensitive) or the full
 * uid (exact, whitespace ignored).
 */
export async function redeemById(
  store: UidStore,
  input: { id: unknown; code: unknown },
  now: number,
): Promise<{ days: number; expiresAt: string }> {
  const id = typeof input.id === 'string' ? input.id.replace(/\s+/g, '') : ''
  if (!id) throw new AppError('INVALID_INPUT', '请输入你的编号', 400)
  let user: UidUserRecord | null = null
  if (/^[A-HJ-NP-Z2-9]{8}$/i.test(id)) {
    user = await store.getUserByShortId(id.toUpperCase())
  }
  user ??= await store.getUser(id)
  if (!user) {
    throw new AppError('UID_NOT_FOUND', '编号不存在，请检查后重试（编号在快捷指令次数用完的弹窗里）', 404)
  }
  return redeemCodeForUser(store, user, input.code, now)
}
