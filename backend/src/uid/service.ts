import { AppError } from '../errors/app-error'
import {
  FREE_DAILY_QUOTA,
  REGISTER_DAILY_LIMIT_PER_IP,
  computeFlagged,
  dailyLimit,
  deviceFingerprint,
  effectiveTodayCount,
  generateUid,
  isUnlimited,
  mergeCityHistory,
  mergeFingerprint,
  shanghaiDate,
  type ActivityUpdate,
  type DeviceInfo,
  type GeoInfo,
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
  usedToday: number
  freeDailyQuota: number
  unlimited: boolean
  expiresAt: string | null
}

export interface ParseClaim {
  uid: string
  claimDate: string
  quota: QuotaInfo
}

export interface PublicUidUser {
  uid: string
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

async function buildActivity(
  user: UidUserRecord,
  input: { now: number; ip: string; geo?: GeoInfo; device: DeviceInfo },
): Promise<ActivityUpdate> {
  const fingerprint = await deviceFingerprint(input.device)
  const fingerprints = mergeFingerprint(user.fingerprints, fingerprint)
  const cityHistory = mergeCityHistory(user.cityHistory, input.geo?.city, input.now)
  return {
    now: input.now,
    today: shanghaiDate(input.now),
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
): Promise<{ uid: string; freeDailyQuota: number }> {
  const today = shanghaiDate(input.now)
  const fingerprint = await deviceFingerprint(input.device)
  const fingerprints = fingerprint ? [fingerprint] : []
  const cityHistory = mergeCityHistory([], input.geo?.city, input.now)
  // A uid collision is astronomically unlikely; retry a few times anyway.
  for (let attempt = 0; attempt < 3; attempt++) {
    const record: UidUserRecord = {
      uid: generateUid(),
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
      return { uid: record.uid, freeDailyQuota: FREE_DAILY_QUOTA }
    }
    if (!(await store.getUser(record.uid))) {
      throw new AppError('REGISTER_LIMITED', '注册过于频繁，请明天再试', 429)
    }
  }
  throw new AppError('REGISTER_FAILED', '注册失败，请稍后重试', 500)
}

export interface ClaimInput {
  uid?: string
  device: DeviceInfo
  ip: string
  geo?: GeoInfo
  now: number
}

/**
 * Decide whether a parse may proceed and, when a known uid is present,
 * atomically reserve its slot. Returns null when no quota applies (legacy
 * request while enforcement is off). Throws AppError for rejections.
 *
 * Counting semantics: the slot is reserved before parsing and refunded by
 * the caller when parsing fails, so only successful parses count while
 * concurrent requests still cannot overshoot the daily limit.
 * Bonus semantics: bonus_count permanently raises the daily allowance
 * (effective limit = FREE_DAILY_QUOTA + bonus_count, every day); it is not
 * a consumable pool. Admins can revoke it with a negative bonus.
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
      throw new AppError('UID_BANNED', '该账号已被封禁，如有疑问请联系作者（QQ442309942）', 403)
    }
    const limit = enforce && !unlimited ? dailyLimit(user) : null
    if (limit !== null && effectiveTodayCount(user, activity.today) >= limit) {
      await store.touchActivity(user.uid, activity).catch(() => {})
      throw new AppError('QUOTA_EXCEEDED', '今日免费次数已用完，联系作者开通（QQ442309942）', 429)
    }
    const claimed = await store.tryClaimParse(user.uid, limit, activity)
    if (claimed) {
      return {
        uid: claimed.uid,
        claimDate: activity.today,
        quota: {
          usedToday: effectiveTodayCount(claimed, activity.today),
          freeDailyQuota: dailyLimit(claimed),
          unlimited,
          expiresAt: claimed.expiresAt === null ? null : new Date(claimed.expiresAt).toISOString(),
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
  throw new AppError('QUOTA_EXCEEDED', '今日免费次数已用完，联系作者开通（QQ442309942）', 429)
}

export async function refundParseQuota(store: UidStore, claim: ParseClaim): Promise<void> {
  await store.refundParse(claim.uid, claim.claimDate)
}

/* ------------------------------- admin ops ------------------------------- */

function invalidInput(message: string): AppError {
  return new AppError('INVALID_INPUT', message, 400)
}

async function requireUser(store: UidStore, uid: string): Promise<UidUserRecord> {
  const user = await store.getUser(uid)
  if (!user) throw new AppError('UID_NOT_FOUND', '用户不存在', 404)
  return user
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
  return { items: items.map((user) => toPublicUser(user, now)), total, page, pageSize }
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
  return patchedUser(store, uid, { todayDate: shanghaiDate(now), todayCount: 0 }, now)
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
