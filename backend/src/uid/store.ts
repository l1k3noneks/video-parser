/**
 * UID quota system: storage contract shared by the D1 (Cloudflare) and
 * in-memory (tests) implementations. Business rules live in service.ts;
 * a store only persists records and provides the atomic claim primitive.
 *
 * Time convention: every timestamp is epoch milliseconds (number) and every
 * "day" is an Asia/Shanghai calendar date string (YYYY-MM-DD). The HTTP layer
 * converts timestamps to ISO strings.
 */

export const FREE_DAILY_QUOTA = 10
export const REGISTER_DAILY_LIMIT_PER_IP = 5

/** Platforms with separate daily free quotas. */
export type ParsePlatform = 'douyin' | 'x' | 'instagram'

export const PARSE_PLATFORMS: readonly ParsePlatform[] = ['douyin', 'x', 'instagram']

export const PLATFORM_FREE_DAILY_QUOTA: Record<ParsePlatform, number> = {
  douyin: 10,
  x: 3,
  instagram: 3,
}

export const PLATFORM_LABELS: Record<ParsePlatform, string> = {
  douyin: '抖音',
  x: 'X',
  instagram: 'Instagram',
}

/** Geo data supplied by the adapter (Cloudflare request.cf); never client-sent. */
export interface GeoInfo {
  country?: string
  region?: string
  city?: string
  asn?: number
  asOrg?: string
}

/** Device fields reported by the shortcut; all optional and untrusted. */
export interface DeviceInfo {
  deviceModel?: string
  deviceName?: string
  osVersion?: string
}

export interface CityVisit {
  city: string
  at: number
}

export type UidStatus = 'active' | 'banned'

export interface UidUserRecord {
  uid: string
  /** 8-char human-typable id shown in quota/ban popups for redeeming codes. */
  shortId: string | null
  deviceModel: string | null
  deviceName: string | null
  osVersion: string | null
  firstIp: string | null
  lastIp: string | null
  country: string | null
  region: string | null
  city: string | null
  asn: number | null
  asOrg: string | null
  createdAt: number
  createdDate: string
  lastActiveAt: number
  lastActiveDate: string
  todayDate: string
  /** Today's total successful parses across all platforms. */
  todayCount: number
  todayDouyinCount: number
  todayXCount: number
  todayInstagramCount: number
  totalCount: number
  bonusCount: number
  expiresAt: number | null
  status: UidStatus
  isOwner: boolean
  note: string | null
  fingerprints: string[]
  cityHistory: CityVisit[]
  flagged: boolean
}

/** Activity metadata merged into a user row on every parse attempt. */
export interface ActivityUpdate {
  now: number
  today: string
  platform: ParsePlatform
  ip: string
  geo?: GeoInfo
  device: DeviceInfo
  fingerprints: string[]
  cityHistory: CityVisit[]
  flagged: boolean
}

/** Columns an admin operation may patch; everything else is activity-owned. */
export interface UidUserPatch {
  shortId?: string | null
  expiresAt?: number | null
  bonusCount?: number
  todayDate?: string
  todayCount?: number
  todayDouyinCount?: number
  todayXCount?: number
  todayInstagramCount?: number
  status?: UidStatus
  note?: string | null
  isOwner?: boolean
}

export interface UidListQuery {
  q?: string
  status?: UidStatus
  page: number
  pageSize: number
}

export interface UidOverviewCounts {
  totalUsers: number
  activeToday: number
  parsesToday: number
  paidUsers: number
}

/** Holiday free window: everyone parses unlimited between startAt and endAt. */
export interface FreeWindow {
  startAt: number
  endAt: number
}

export type RedeemCodeStatus = 'unused' | 'used' | 'disabled'

export interface RedeemCodeRecord {
  code: string
  days: number
  status: RedeemCodeStatus
  createdAt: number
  usedAt: number | null
  usedByUid: string | null
  note: string | null
}

export interface RedeemCodeListQuery {
  status?: RedeemCodeStatus
  limit: number
  offset: number
}

export interface RedeemCodeStats {
  total: number
  unused: number
  used: number
  disabled: number
}

export interface UidStore {
  getEnforceQuota(): Promise<boolean>
  setEnforceQuota(value: boolean): Promise<void>
  getFreeWindow(): Promise<FreeWindow | null>
  setFreeWindow(window: FreeWindow | null): Promise<void>
  /**
   * Insert a new user only while registrations from the same IP on the same
   * Shanghai date are below `ipDailyLimit`. Returns false when the limit is
   * hit or the uid already exists (caller distinguishes via getUser).
   */
  createUser(record: UidUserRecord, ipDailyLimit: number): Promise<boolean>
  getUser(uid: string): Promise<UidUserRecord | null>
  /** Look up by the 8-char short id (stored uppercase). */
  getUserByShortId(shortId: string): Promise<UidUserRecord | null>
  /** Insert one redeem code; false when the code already exists. */
  insertRedeemCode(record: RedeemCodeRecord): Promise<boolean>
  getRedeemCode(code: string): Promise<RedeemCodeRecord | null>
  listRedeemCodes(
    query: RedeemCodeListQuery,
  ): Promise<{ items: RedeemCodeRecord[]; total: number; stats: RedeemCodeStats }>
  /** Disable an unused code; returns the updated record, or null if not unused. */
  disableRedeemCode(code: string): Promise<RedeemCodeRecord | null>
  /**
   * Atomically mark an unused code used by `uid`. Returns the claimed
   * record, or null when it was no longer unused (lost a race).
   */
  claimRedeemCode(code: string, uid: string, now: number): Promise<RedeemCodeRecord | null>
  /** Atomically extend expiry by `days` from max(now, current expiry). */
  extendUserExpiry(uid: string, days: number, now: number): Promise<UidUserRecord | null>
  /**
   * Atomically reserve one parse slot: increments today/total counters and
   * merges activity metadata in a single conditional update. When `limit`
   * is non-null the update only applies while today's count is below it, so
   * concurrent requests cannot overshoot the quota. Returns the updated
   * record, or null when the condition failed (quota raced out / no user).
   * The caller refunds via refundParse when the parse itself fails, which is
   * what makes counting "successful parses only" without a race window.
   */
  tryClaimParse(
    uid: string,
    platform: ParsePlatform,
    limit: number | null,
    activity: ActivityUpdate,
  ): Promise<UidUserRecord | null>
  /** Record a rejected attempt (banned / over quota) without counting it. */
  touchActivity(uid: string, activity: ActivityUpdate): Promise<void>
  /** Undo one claim after a failed parse. */
  refundParse(uid: string, claimDate: string, platform: ParsePlatform): Promise<void>
  patchUser(uid: string, patch: UidUserPatch): Promise<UidUserRecord | null>
  overview(today: string, now: number): Promise<UidOverviewCounts>
  listUsers(query: UidListQuery): Promise<{ items: UidUserRecord[]; total: number }>
}

const shanghaiFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** Asia/Shanghai calendar date (YYYY-MM-DD) for an epoch-ms instant. */
export function shanghaiDate(now: number): string {
  const parts = shanghaiFormatter.formatToParts(new Date(now))
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

/** 32 random bytes as base64url (43 chars): unguessable and non-enumerable. */
/**
 * Alphabet for short ids and redeem codes: uppercase + digits minus the
 * easily confused 0/O/1/I, so buyers can type them off a popup reliably.
 */
export const ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function randomFromAlphabet(length: number): string {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  // 256 % 32 === 0, so the modulo is unbiased for this 32-char alphabet.
  return [...bytes].map((byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join('')
}

/** 8-char short id, e.g. "K7QX2M9P". Uniqueness is enforced by the store. */
export function generateShortId(): string {
  return randomFromAlphabet(8)
}

/** Redeem code, e.g. "DXI-K7QX-2M9P-AB3D" (~60 bits of entropy). */
export function generateRedeemCode(): string {
  return `DXI-${randomFromAlphabet(4)}-${randomFromAlphabet(4)}-${randomFromAlphabet(4)}`
}

export function generateUid(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

/** Trim an untrusted text field; empty / non-string / oversized becomes undefined. */
export function cleanText(value: unknown, maxLength = 128): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength) return undefined
  return trimmed
}

export function cleanDeviceInfo(source: Record<string, unknown>): DeviceInfo {
  return {
    deviceModel: cleanText(source.deviceModel),
    deviceName: cleanText(source.deviceName),
    osVersion: cleanText(source.osVersion),
  }
}

/**
 * Stable fingerprint of the reported device identity, or null when the
 * shortcut sent no device fields at all. Hashed so the stored set does not
 * duplicate raw device names.
 */
export async function deviceFingerprint(device: DeviceInfo): Promise<string | null> {
  const parts = [device.deviceModel, device.deviceName, device.osVersion].map((part) =>
    (part ?? '').trim().toLowerCase(),
  )
  if (parts.every((part) => !part)) return null
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('|')))
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

const MAX_FINGERPRINTS = 50
const CITY_HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const CITY_FLAG_WINDOW_MS = 24 * 60 * 60 * 1000

export function mergeFingerprint(existing: string[], fingerprint: string | null): string[] {
  if (!fingerprint || existing.includes(fingerprint)) return existing
  return [...existing, fingerprint].slice(-MAX_FINGERPRINTS)
}

export function mergeCityHistory(
  existing: CityVisit[],
  city: string | undefined,
  now: number,
): CityVisit[] {
  const kept = existing.filter((visit) => now - visit.at <= CITY_HISTORY_WINDOW_MS)
  if (!city || kept.at(-1)?.city === city) return kept
  return [...kept, { city, at: now }].slice(-MAX_FINGERPRINTS)
}

/** Anomaly signal for the admin list: shared uid across devices or cities. */
export function computeFlagged(
  fingerprints: string[],
  cityHistory: CityVisit[],
  now: number,
): boolean {
  if (fingerprints.length > 3) return true
  const recentCities = new Set(
    cityHistory.filter((visit) => now - visit.at <= CITY_FLAG_WINDOW_MS).map((visit) => visit.city),
  )
  return recentCities.size >= 4
}

const PLATFORM_COUNT_FIELD: Record<
  ParsePlatform,
  'todayDouyinCount' | 'todayXCount' | 'todayInstagramCount'
> = {
  douyin: 'todayDouyinCount',
  x: 'todayXCount',
  instagram: 'todayInstagramCount',
}

/** Today's count, treating a stale today_date (previous Shanghai day) as 0. */
export function effectiveTodayCount(user: UidUserRecord, today: string): number {
  return user.todayDate === today ? user.todayCount : 0
}

/** Today's successful parses on one platform (0 when today_date is stale). */
export function effectivePlatformCount(
  user: UidUserRecord,
  platform: ParsePlatform,
  today: string,
): number {
  return user.todayDate === today ? user[PLATFORM_COUNT_FIELD[platform]] : 0
}

export function effectivePlatformCounts(
  user: UidUserRecord,
  today: string,
): Record<ParsePlatform, number> {
  return {
    douyin: effectivePlatformCount(user, 'douyin', today),
    x: effectivePlatformCount(user, 'x', today),
    instagram: effectivePlatformCount(user, 'instagram', today),
  }
}

export function isUnlimited(user: UidUserRecord, now: number): boolean {
  return user.isOwner || (user.expiresAt !== null && user.expiresAt > now)
}

/**
 * Effective daily allowance on one platform: that platform's base quota
 * plus the admin-granted bonus (bonus applies to every platform).
 */
export function dailyLimit(user: UidUserRecord, platform: ParsePlatform = 'douyin'): number {
  return PLATFORM_FREE_DAILY_QUOTA[platform] + Math.max(0, user.bonusCount)
}

/** Length-independent comparison for shared secrets (admin / API keys). */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder()
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  let diff = left.length ^ right.length
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index++) {
    diff |=
      (left[index % Math.max(1, left.length)] ?? 0) ^
      (right[index % Math.max(1, right.length)] ?? 0)
  }
  return diff === 0
}
