import type {
  ActivityUpdate,
  UidListQuery,
  FreeWindow,
  UidOverviewCounts,
  UidStore,
  RedeemCodeRecord,
  UidUserPatch,
  UidUserRecord,
} from './store'

/**
 * In-memory UidStore for tests. Mutations happen synchronously inside each
 * method (no await between check and write), mirroring the atomicity the D1
 * implementation gets from single conditional UPDATE statements.
 */
export function createMemoryUidStore(): UidStore {
  const users = new Map<string, UidUserRecord>()
  const redeemCodes = new Map<string, RedeemCodeRecord>()
  let enforceQuota = false
  let freeWindow: FreeWindow | null = null

  const clone = (user: UidUserRecord): UidUserRecord => ({
    ...user,
    fingerprints: [...user.fingerprints],
    cityHistory: user.cityHistory.map((visit) => ({ ...visit })),
  })

  const applyActivity = (user: UidUserRecord, activity: ActivityUpdate): void => {
    user.lastActiveAt = activity.now
    user.lastActiveDate = activity.today
    user.lastIp = activity.ip
    if (activity.geo?.country) user.country = activity.geo.country
    if (activity.geo?.region) user.region = activity.geo.region
    if (activity.geo?.city) user.city = activity.geo.city
    if (activity.geo?.asn !== undefined) user.asn = activity.geo.asn
    if (activity.geo?.asOrg) user.asOrg = activity.geo.asOrg
    if (activity.device.deviceModel) user.deviceModel = activity.device.deviceModel
    if (activity.device.deviceName) user.deviceName = activity.device.deviceName
    if (activity.device.osVersion) user.osVersion = activity.device.osVersion
    user.fingerprints = [...activity.fingerprints]
    user.cityHistory = activity.cityHistory.map((visit) => ({ ...visit }))
    user.flagged = activity.flagged
  }

  return {
    async getEnforceQuota() {
      return enforceQuota
    },
    async setEnforceQuota(value) {
      enforceQuota = value
    },
    async getFreeWindow() {
      return freeWindow ? { ...freeWindow } : null
    },
    async setFreeWindow(window) {
      freeWindow = window ? { ...window } : null
    },
    async createUser(record, ipDailyLimit) {
      if (users.has(record.uid)) return false
      if (
        record.shortId &&
        [...users.values()].some((user) => user.shortId === record.shortId)
      ) {
        return false
      }
      let sameIpToday = 0
      for (const user of users.values()) {
        if (user.firstIp === record.firstIp && user.createdDate === record.createdDate) {
          sameIpToday++
        }
      }
      if (sameIpToday >= ipDailyLimit) return false
      users.set(record.uid, clone(record))
      return true
    },
    async getUser(uid) {
      const user = users.get(uid)
      return user ? clone(user) : null
    },
    async getUserByShortId(shortId) {
      for (const user of users.values()) {
        if (user.shortId === shortId) return clone(user)
      }
      return null
    },
    async insertRedeemCode(record) {
      if (redeemCodes.has(record.code)) return false
      redeemCodes.set(record.code, { ...record })
      return true
    },
    async getRedeemCode(code) {
      const record = redeemCodes.get(code)
      return record ? { ...record } : null
    },
    async listRedeemCodes(query) {
      const all = [...redeemCodes.values()].sort((a, b) => b.createdAt - a.createdAt)
      const stats = {
        total: all.length,
        unused: all.filter((c) => c.status === 'unused').length,
        used: all.filter((c) => c.status === 'used').length,
        disabled: all.filter((c) => c.status === 'disabled').length,
      }
      const matched = query.status ? all.filter((c) => c.status === query.status) : all
      return {
        items: matched.slice(query.offset, query.offset + query.limit).map((c) => ({ ...c })),
        total: matched.length,
        stats,
      }
    },
    async disableRedeemCode(code) {
      const record = redeemCodes.get(code)
      if (!record || record.status !== 'unused') return null
      record.status = 'disabled'
      return { ...record }
    },
    async claimRedeemCode(code, uid, now) {
      const record = redeemCodes.get(code)
      if (!record || record.status !== 'unused') return null
      record.status = 'used'
      record.usedAt = now
      record.usedByUid = uid
      return { ...record }
    },
    async extendUserExpiry(uid, days, now) {
      const user = users.get(uid)
      if (!user) return null
      const base = Math.max(now, user.expiresAt ?? now)
      user.expiresAt = base + days * 24 * 60 * 60 * 1000
      return clone(user)
    },
    async tryClaimParse(uid, platform, limit, activity) {
      const user = users.get(uid)
      if (!user) return null
      const sameDay = user.todayDate === activity.today
      const field =
        platform === 'x'
          ? 'todayXCount'
          : platform === 'instagram'
            ? 'todayInstagramCount'
            : 'todayDouyinCount'
      const platformCount = sameDay ? user[field] : 0
      if (limit !== null && platformCount >= limit) return null
      if (!sameDay) {
        user.todayDouyinCount = 0
        user.todayXCount = 0
        user.todayInstagramCount = 0
      }
      user.todayDate = activity.today
      user.todayCount = (sameDay ? user.todayCount : 0) + 1
      user[field] = platformCount + 1
      user.totalCount += 1
      applyActivity(user, activity)
      return clone(user)
    },
    async touchActivity(uid, activity) {
      const user = users.get(uid)
      if (user) applyActivity(user, activity)
    },
    async refundParse(uid, claimDate, platform) {
      const user = users.get(uid)
      if (!user) return
      user.totalCount = Math.max(0, user.totalCount - 1)
      if (user.todayDate === claimDate) {
        user.todayCount = Math.max(0, user.todayCount - 1)
        const field =
          platform === 'x'
            ? 'todayXCount'
            : platform === 'instagram'
              ? 'todayInstagramCount'
              : 'todayDouyinCount'
        user[field] = Math.max(0, user[field] - 1)
      }
    },
    async patchUser(uid, patch: UidUserPatch) {
      const user = users.get(uid)
      if (!user) return null
      if (
        patch.shortId &&
        [...users.values()].some((other) => other.uid !== uid && other.shortId === patch.shortId)
      ) {
        throw new Error('UNIQUE constraint failed: users.short_id')
      }
      Object.assign(user, patch)
      return clone(user)
    },
    async overview(today, now): Promise<UidOverviewCounts> {
      let activeToday = 0
      let parsesToday = 0
      let paidUsers = 0
      for (const user of users.values()) {
        if (user.lastActiveDate === today) activeToday++
        if (user.todayDate === today) parsesToday += user.todayCount
        if (user.expiresAt !== null && user.expiresAt > now) paidUsers++
      }
      return { totalUsers: users.size, activeToday, parsesToday, paidUsers }
    },
    async listUsers(query: UidListQuery) {
      const needle = query.q?.trim().toLowerCase()
      const matched = [...users.values()]
        .filter((user) => !query.status || user.status === query.status)
        .filter(
          (user) =>
            !needle ||
            [user.uid, user.shortId, user.deviceName, user.note, user.city].some((field) =>
              field?.toLowerCase().includes(needle),
            ),
        )
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.createdAt - a.createdAt)
      const start = (query.page - 1) * query.pageSize
      return {
        items: matched.slice(start, start + query.pageSize).map(clone),
        total: matched.length,
      }
    },
  }
}
