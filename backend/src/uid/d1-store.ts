import type {
  ActivityUpdate,
  CityVisit,
  ParsePlatform,
  RedeemCodeRecord,
  RedeemCodeStatus,
  UidListQuery,
  UidOverviewCounts,
  UidStatus,
  UidStore,
  UidUserPatch,
  UidUserRecord,
} from './store'

/** Minimal structural slice of Cloudflare D1; avoids a workers-types dependency. */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike
  first<T = Record<string, unknown>>(): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
  run(): Promise<{ meta?: { changes?: number } }>
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike
}

type Row = Record<string, unknown>

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    uid TEXT PRIMARY KEY,
    device_model TEXT,
    device_name TEXT,
    os_version TEXT,
    first_ip TEXT,
    last_ip TEXT,
    country TEXT,
    region TEXT,
    city TEXT,
    asn INTEGER,
    as_org TEXT,
    created_at INTEGER NOT NULL,
    created_date TEXT NOT NULL,
    last_active_at INTEGER NOT NULL,
    last_active_date TEXT NOT NULL,
    today_date TEXT NOT NULL,
    today_count INTEGER NOT NULL DEFAULT 0,
    today_douyin_count INTEGER NOT NULL DEFAULT 0,
    today_x_count INTEGER NOT NULL DEFAULT 0,
    today_instagram_count INTEGER NOT NULL DEFAULT 0,
    total_count INTEGER NOT NULL DEFAULT 0,
    bonus_count INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    status TEXT NOT NULL DEFAULT 'active',
    is_owner INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    fingerprints TEXT NOT NULL DEFAULT '[]',
    city_history TEXT NOT NULL DEFAULT '[]',
    flagged INTEGER NOT NULL DEFAULT 0,
    short_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS redeem_codes (
    code TEXT PRIMARY KEY,
    days INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'unused',
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    used_by_uid TEXT,
    note TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_users_first_ip_date ON users (first_ip, created_date)',
  'CREATE INDEX IF NOT EXISTS idx_users_last_active_date ON users (last_active_date)',
  'CREATE INDEX IF NOT EXISTS idx_users_today_date ON users (today_date)',
]

/** Added after launch: applied to pre-existing databases at runtime. */
const MIGRATION_STATEMENTS = [
  'ALTER TABLE users ADD COLUMN today_douyin_count INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE users ADD COLUMN today_x_count INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE users ADD COLUMN today_instagram_count INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE users ADD COLUMN short_id TEXT',
]

const PLATFORM_COUNT_COLUMN: Record<ParsePlatform, string> = {
  douyin: 'today_douyin_count',
  x: 'today_x_count',
  instagram: 'today_instagram_count',
}

const USER_COLUMNS = [
  'uid',
  'device_model',
  'device_name',
  'os_version',
  'first_ip',
  'last_ip',
  'country',
  'region',
  'city',
  'asn',
  'as_org',
  'created_at',
  'created_date',
  'last_active_at',
  'last_active_date',
  'today_date',
  'today_count',
  'today_douyin_count',
  'today_x_count',
  'today_instagram_count',
  'total_count',
  'bonus_count',
  'expires_at',
  'status',
  'is_owner',
  'note',
  'fingerprints',
  'city_history',
  'flagged',
  'short_id',
] as const

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function parseFingerprints(value: unknown): string[] {
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

function parseCityHistory(value: unknown): CityVisit[] {
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is CityVisit =>
        !!item &&
        typeof item === 'object' &&
        typeof (item as CityVisit).city === 'string' &&
        typeof (item as CityVisit).at === 'number',
    )
  } catch {
    return []
  }
}

function rowToUser(row: Row): UidUserRecord {
  return {
    uid: String(row.uid),
    shortId: textOrNull(row.short_id),
    deviceModel: textOrNull(row.device_model),
    deviceName: textOrNull(row.device_name),
    osVersion: textOrNull(row.os_version),
    firstIp: textOrNull(row.first_ip),
    lastIp: textOrNull(row.last_ip),
    country: textOrNull(row.country),
    region: textOrNull(row.region),
    city: textOrNull(row.city),
    asn: typeof row.asn === 'number' ? row.asn : null,
    asOrg: textOrNull(row.as_org),
    createdAt: numberOr(row.created_at, 0),
    createdDate: textOrNull(row.created_date) ?? '',
    lastActiveAt: numberOr(row.last_active_at, 0),
    lastActiveDate: textOrNull(row.last_active_date) ?? '',
    todayDate: textOrNull(row.today_date) ?? '',
    todayCount: numberOr(row.today_count, 0),
    todayDouyinCount: numberOr(row.today_douyin_count, 0),
    todayXCount: numberOr(row.today_x_count, 0),
    todayInstagramCount: numberOr(row.today_instagram_count, 0),
    totalCount: numberOr(row.total_count, 0),
    bonusCount: numberOr(row.bonus_count, 0),
    expiresAt: typeof row.expires_at === 'number' ? row.expires_at : null,
    status: row.status === 'banned' ? 'banned' : 'active',
    isOwner: row.is_owner === 1,
    note: textOrNull(row.note),
    fingerprints: parseFingerprints(row.fingerprints),
    cityHistory: parseCityHistory(row.city_history),
    flagged: row.flagged === 1,
  }
}

function userValues(user: UidUserRecord): unknown[] {
  return [
    user.uid,
    user.deviceModel,
    user.deviceName,
    user.osVersion,
    user.firstIp,
    user.lastIp,
    user.country,
    user.region,
    user.city,
    user.asn,
    user.asOrg,
    user.createdAt,
    user.createdDate,
    user.lastActiveAt,
    user.lastActiveDate,
    user.todayDate,
    user.todayCount,
    user.todayDouyinCount,
    user.todayXCount,
    user.todayInstagramCount,
    user.totalCount,
    user.bonusCount,
    user.expiresAt,
    user.status,
    user.isOwner ? 1 : 0,
    user.note,
    JSON.stringify(user.fingerprints),
    JSON.stringify(user.cityHistory),
    user.flagged ? 1 : 0,
    user.shortId,
  ]
}

/** Bind values shared by claim/touch activity updates (?1..?14). */
function activityValues(activity: ActivityUpdate): unknown[] {
  return [
    activity.today,
    activity.now,
    activity.ip,
    activity.geo?.country ?? null,
    activity.geo?.region ?? null,
    activity.geo?.city ?? null,
    activity.geo?.asn ?? null,
    activity.geo?.asOrg ?? null,
    activity.device.deviceModel ?? null,
    activity.device.deviceName ?? null,
    activity.device.osVersion ?? null,
    JSON.stringify(activity.fingerprints),
    JSON.stringify(activity.cityHistory),
    activity.flagged ? 1 : 0,
  ]
}

const ACTIVITY_SET = `
  last_active_at = ?2,
  last_active_date = ?1,
  last_ip = ?3,
  country = COALESCE(?4, country),
  region = COALESCE(?5, region),
  city = COALESCE(?6, city),
  asn = COALESCE(?7, asn),
  as_org = COALESCE(?8, as_org),
  device_model = COALESCE(?9, device_model),
  device_name = COALESCE(?10, device_name),
  os_version = COALESCE(?11, os_version),
  fingerprints = ?12,
  city_history = ?13,
  flagged = ?14`

const PATCH_COLUMNS: Record<keyof UidUserPatch, string> = {
  shortId: 'short_id',
  expiresAt: 'expires_at',
  bonusCount: 'bonus_count',
  todayDate: 'today_date',
  todayCount: 'today_count',
  todayDouyinCount: 'today_douyin_count',
  todayXCount: 'today_x_count',
  todayInstagramCount: 'today_instagram_count',
  status: 'status',
  note: 'note',
  isOwner: 'is_owner',
}

function rowToCode(row: Row): RedeemCodeRecord {
  return {
    code: String(row.code),
    days: numberOr(row.days, 0),
    status: (row.status === 'used' || row.status === 'disabled'
      ? row.status
      : 'unused') as RedeemCodeStatus,
    createdAt: numberOr(row.created_at, 0),
    usedAt: typeof row.used_at === 'number' ? row.used_at : null,
    usedByUid: textOrNull(row.used_by_uid),
    note: textOrNull(row.note),
  }
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

/**
 * D1-backed UidStore. Tables are created lazily at runtime
 * (CREATE TABLE IF NOT EXISTS) so provisioning the database binding is the
 * only deployment step; there is no migration to run.
 */
const storeCache = new WeakMap<D1DatabaseLike, UidStore>()

export function createD1UidStore(db: D1DatabaseLike): UidStore {
  const cached = storeCache.get(db)
  if (cached) return cached
  const store = buildD1UidStore(db)
  storeCache.set(db, store)
  return store
}

function buildD1UidStore(db: D1DatabaseLike): UidStore {
  let schemaReady: Promise<void> | undefined
  const ensureSchema = (): Promise<void> => {
    schemaReady ??= (async () => {
      for (const statement of SCHEMA_STATEMENTS) {
        await db.prepare(statement).run()
      }
      for (const statement of MIGRATION_STATEMENTS) {
        try {
          await db.prepare(statement).run()
        } catch (error) {
          // Column already exists on databases created after the change
          // (or migrated by an earlier isolate); anything else is real.
          if (!(error instanceof Error) || !/duplicate column/i.test(error.message)) throw error
        }
      }
      // After the short_id migration so pre-existing databases have the
      // column; NULLs (not-yet-backfilled users) never collide in SQLite.
      await db
        .prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_short_id ON users (short_id)')
        .run()
    })().catch((error: unknown) => {
      schemaReady = undefined
      throw error
    })
    return schemaReady
  }

  return {
    async getEnforceQuota() {
      await ensureSchema()
      const row = await db
        .prepare("SELECT value FROM settings WHERE key = 'enforce_quota'")
        .first<Row>()
      return row?.value === '1'
    },
    async setEnforceQuota(value) {
      await ensureSchema()
      await db
        .prepare(
          `INSERT INTO settings (key, value) VALUES ('enforce_quota', ?1)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .bind(value ? '1' : '0')
        .run()
    },
    async getFreeWindow() {
      await ensureSchema()
      const rows = await db
        .prepare("SELECT key, value FROM settings WHERE key IN ('free_start_at', 'free_end_at')")
        .all<Row>()
      const values = new Map((rows.results ?? []).map((row) => [String(row.key), row.value]))
      const startAt = Number(values.get('free_start_at'))
      const endAt = Number(values.get('free_end_at'))
      if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) return null
      return { startAt, endAt }
    },
    async setFreeWindow(window) {
      await ensureSchema()
      if (!window) {
        await db
          .prepare("DELETE FROM settings WHERE key IN ('free_start_at', 'free_end_at')")
          .run()
        return
      }
      for (const [key, value] of [
        ['free_start_at', String(window.startAt)],
        ['free_end_at', String(window.endAt)],
      ] as const) {
        await db
          .prepare(
            `INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .bind(key, value)
          .run()
      }
    },
    async createUser(record, ipDailyLimit) {
      await ensureSchema()
      const placeholders = USER_COLUMNS.map((_, index) => `?${index + 1}`).join(', ')
      const limitParam = USER_COLUMNS.length + 1
      try {
        const result = await db
          .prepare(
            `INSERT INTO users (${USER_COLUMNS.join(', ')})
             SELECT ${placeholders}
             WHERE (SELECT COUNT(*) FROM users WHERE first_ip = ?5 AND created_date = ?13) < ?${limitParam}`,
          )
          .bind(...userValues(record), ipDailyLimit)
          .run()
        return (result.meta?.changes ?? 0) > 0
      } catch (error) {
        // A uid primary-key collision is reported as "not created" so the
        // caller can retry with a fresh uid; anything else is a real failure.
        if (error instanceof Error && /unique|constraint/i.test(error.message)) return false
        throw error
      }
    },
    async getUser(uid) {
      await ensureSchema()
      const row = await db.prepare('SELECT * FROM users WHERE uid = ?1').bind(uid).first<Row>()
      return row ? rowToUser(row) : null
    },
    async getUserByShortId(shortId) {
      await ensureSchema()
      const row = await db
        .prepare('SELECT * FROM users WHERE short_id = ?1')
        .bind(shortId)
        .first<Row>()
      return row ? rowToUser(row) : null
    },
    async insertRedeemCode(record) {
      await ensureSchema()
      try {
        const result = await db
          .prepare(
            `INSERT INTO redeem_codes (code, days, status, created_at, used_at, used_by_uid, note)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
          )
          .bind(
            record.code,
            record.days,
            record.status,
            record.createdAt,
            record.usedAt,
            record.usedByUid,
            record.note,
          )
          .run()
        return (result.meta?.changes ?? 0) > 0
      } catch (error) {
        if (error instanceof Error && /unique|constraint/i.test(error.message)) return false
        throw error
      }
    },
    async getRedeemCode(code) {
      await ensureSchema()
      const row = await db
        .prepare('SELECT * FROM redeem_codes WHERE code = ?1')
        .bind(code)
        .first<Row>()
      return row ? rowToCode(row) : null
    },
    async listRedeemCodes(query) {
      await ensureSchema()
      const statsRow = await db
        .prepare(
          `SELECT COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN status = 'unused' THEN 1 ELSE 0 END), 0) AS unused,
             COALESCE(SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END), 0) AS used,
             COALESCE(SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END), 0) AS disabled
           FROM redeem_codes`,
        )
        .first<Row>()
      const where = query.status ? 'WHERE status = ?1' : ''
      const countRow = await db
        .prepare(`SELECT COUNT(*) AS total FROM redeem_codes ${where}`)
        .bind(...(query.status ? [query.status] : []))
        .first<Row>()
      const limitParam = query.status ? 2 : 1
      const { results } = await db
        .prepare(
          `SELECT * FROM redeem_codes ${where}
           ORDER BY created_at DESC, code ASC
           LIMIT ?${limitParam} OFFSET ?${limitParam + 1}`,
        )
        .bind(...(query.status ? [query.status] : []), query.limit, query.offset)
        .all<Row>()
      return {
        items: results.map(rowToCode),
        total: numberOr(countRow?.total, 0),
        stats: {
          total: numberOr(statsRow?.total, 0),
          unused: numberOr(statsRow?.unused, 0),
          used: numberOr(statsRow?.used, 0),
          disabled: numberOr(statsRow?.disabled, 0),
        },
      }
    },
    async disableRedeemCode(code) {
      await ensureSchema()
      const row = await db
        .prepare(
          `UPDATE redeem_codes SET status = 'disabled'
           WHERE code = ?1 AND status = 'unused' RETURNING *`,
        )
        .bind(code)
        .first<Row>()
      return row ? rowToCode(row) : null
    },
    async claimRedeemCode(code, uid, now) {
      await ensureSchema()
      const row = await db
        .prepare(
          `UPDATE redeem_codes SET status = 'used', used_at = ?2, used_by_uid = ?3
           WHERE code = ?1 AND status = 'unused' RETURNING *`,
        )
        .bind(code, now, uid)
        .first<Row>()
      return row ? rowToCode(row) : null
    },
    async extendUserExpiry(uid, days, now) {
      await ensureSchema()
      const row = await db
        .prepare(
          `UPDATE users
           SET expires_at = MAX(COALESCE(expires_at, ?2), ?2) + ?3
           WHERE uid = ?1 RETURNING *`,
        )
        .bind(uid, now, days * 24 * 60 * 60 * 1000)
        .first<Row>()
      return row ? rowToUser(row) : null
    },
    async tryClaimParse(uid, platform, limit, activity) {
      await ensureSchema()
      const column = PLATFORM_COUNT_COLUMN[platform]
      const otherColumns = Object.values(PLATFORM_COUNT_COLUMN).filter((c) => c !== column)
      const row = await db
        .prepare(
          `UPDATE users SET
             today_count = CASE WHEN today_date = ?1 THEN today_count + 1 ELSE 1 END,
             ${column} = CASE WHEN today_date = ?1 THEN ${column} + 1 ELSE 1 END,
             ${otherColumns
               .map((c) => `${c} = CASE WHEN today_date = ?1 THEN ${c} ELSE 0 END`)
               .join(',\n             ')},
             today_date = ?1,
             total_count = total_count + 1,
             ${ACTIVITY_SET}
           WHERE uid = ?15
             AND (?16 IS NULL OR (CASE WHEN today_date = ?1 THEN ${column} ELSE 0 END) < ?16)
           RETURNING *`,
        )
        .bind(...activityValues(activity), uid, limit)
        .first<Row>()
      return row ? rowToUser(row) : null
    },
    async touchActivity(uid, activity) {
      await ensureSchema()
      await db
        .prepare(`UPDATE users SET ${ACTIVITY_SET} WHERE uid = ?15`)
        .bind(...activityValues(activity), uid)
        .run()
    },
    async refundParse(uid, claimDate, platform) {
      await ensureSchema()
      const column = PLATFORM_COUNT_COLUMN[platform]
      await db
        .prepare(
          `UPDATE users SET
             total_count = MAX(total_count - 1, 0),
             today_count = CASE WHEN today_date = ?2 THEN MAX(today_count - 1, 0) ELSE today_count END,
             ${column} = CASE WHEN today_date = ?2 THEN MAX(${column} - 1, 0) ELSE ${column} END
           WHERE uid = ?1`,
        )
        .bind(uid, claimDate)
        .run()
    },
    async patchUser(uid, patch) {
      await ensureSchema()
      const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
      if (entries.length === 0) {
        const row = await db.prepare('SELECT * FROM users WHERE uid = ?1').bind(uid).first<Row>()
        return row ? rowToUser(row) : null
      }
      const assignments = entries
        .map(([key], index) => `${PATCH_COLUMNS[key as keyof UidUserPatch]} = ?${index + 1}`)
        .join(', ')
      const values = entries.map(([key, value]) => (key === 'isOwner' ? (value ? 1 : 0) : value))
      const row = await db
        .prepare(`UPDATE users SET ${assignments} WHERE uid = ?${entries.length + 1} RETURNING *`)
        .bind(...values, uid)
        .first<Row>()
      return row ? rowToUser(row) : null
    },
    async overview(today, now): Promise<UidOverviewCounts> {
      await ensureSchema()
      const row = await db
        .prepare(
          `SELECT
             COUNT(*) AS total_users,
             COALESCE(SUM(CASE WHEN last_active_date = ?1 THEN 1 ELSE 0 END), 0) AS active_today,
             COALESCE(SUM(CASE WHEN today_date = ?1 THEN today_count ELSE 0 END), 0) AS parses_today,
             COALESCE(SUM(CASE WHEN expires_at IS NOT NULL AND expires_at > ?2 THEN 1 ELSE 0 END), 0) AS paid_users
           FROM users`,
        )
        .bind(today, now)
        .first<Row>()
      return {
        totalUsers: numberOr(row?.total_users, 0),
        activeToday: numberOr(row?.active_today, 0),
        parsesToday: numberOr(row?.parses_today, 0),
        paidUsers: numberOr(row?.paid_users, 0),
      }
    },
    async listUsers(query: UidListQuery) {
      await ensureSchema()
      const conditions: string[] = []
      const values: unknown[] = []
      if (query.status) {
        values.push(query.status satisfies UidStatus)
        conditions.push(`status = ?${values.length}`)
      }
      const needle = query.q?.trim()
      if (needle) {
        values.push(`%${escapeLike(needle)}%`)
        const param = `?${values.length}`
        conditions.push(
          `(uid LIKE ${param} ESCAPE '\\' OR short_id LIKE ${param} ESCAPE '\\' OR device_name LIKE ${param} ESCAPE '\\' OR note LIKE ${param} ESCAPE '\\' OR city LIKE ${param} ESCAPE '\\')`,
        )
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
      const countRow = await db
        .prepare(`SELECT COUNT(*) AS total FROM users ${where}`)
        .bind(...values)
        .first<Row>()
      const offset = (query.page - 1) * query.pageSize
      const { results } = await db
        .prepare(
          `SELECT * FROM users ${where}
           ORDER BY last_active_at DESC, created_at DESC
           LIMIT ?${values.length + 1} OFFSET ?${values.length + 2}`,
        )
        .bind(...values, query.pageSize, offset)
        .all<Row>()
      return { items: results.map(rowToUser), total: numberOr(countRow?.total, 0) }
    },
  }
}
