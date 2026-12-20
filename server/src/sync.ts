/**
 * 双端同步中枢（SYNC_DESIGN.md §2–§5 最小切片）。
 *
 * - 存储通过 `SyncStore` 接口抽象：默认提供内存实现，后续可直接换成 SQLite。
 * - 配对：6 位短码，5 分钟有效、一次性，兑换 32 字节 base64url Bearer token（第一期单 token）。
 * - 同步：POST /v1/sync/push（单次上限 500 条，逐条 LWW 裁决）、GET /v1/sync/pull?since=（含墓碑）。
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

export type SyncKind = 'persona' | 'memory'

export interface SyncRecord {
  uuid: string
  kind: SyncKind
  updatedAt: number
  deleted: boolean
  payload: Record<string, unknown>
}

export interface PairingState {
  shortCode: string
  expiresAt: number
  token: string
}

export interface PairingCode {
  shortCode: string
  expiresAt: number
}

export interface SyncPushResult {
  accepted: number
  serverTime: number
}

export interface SyncPullResult {
  records: SyncRecord[]
  serverTime: number
}

export interface SyncStore {
  getRecord(uuid: string): Promise<SyncRecord | undefined>
  putRecord(record: SyncRecord): Promise<void>
  listRecordsSince(since: number): Promise<SyncRecord[]>
  getPairing(): Promise<PairingState | null>
  setPairing(pairing: PairingState | null): Promise<void>
  getActiveToken(): Promise<string | null>
  setActiveToken(token: string | null): Promise<void>
}

// ── 内存存储适配器（可替换为 SQLite 实现） ────────────────────────────────

export class InMemorySyncStore implements SyncStore {
  private readonly records = new Map<string, SyncRecord>()
  private pairing: PairingState | null = null
  private activeToken: string | null = null

  async getRecord(uuid: string): Promise<SyncRecord | undefined> {
    const record = this.records.get(uuid)
    return record === undefined ? undefined : cloneRecord(record)
  }

  async putRecord(record: SyncRecord): Promise<void> {
    this.records.set(record.uuid, cloneRecord(record))
  }

  async listRecordsSince(since: number): Promise<SyncRecord[]> {
    const out: SyncRecord[] = []
    for (const record of this.records.values()) {
      if (record.updatedAt > since) {
        out.push(cloneRecord(record))
      }
    }
    out.sort((a, b) => a.updatedAt - b.updatedAt || (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0))
    return out
  }

  async getPairing(): Promise<PairingState | null> {
    return this.pairing === null ? null : { ...this.pairing }
  }

  async setPairing(pairing: PairingState | null): Promise<void> {
    this.pairing = pairing === null ? null : { ...pairing }
  }

  async getActiveToken(): Promise<string | null> {
    return this.activeToken
  }

  async setActiveToken(token: string | null): Promise<void> {
    this.activeToken = token
  }
}

// ── 协议错误 ──────────────────────────────────────────────────────────────

export class SyncError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'SyncError'
    this.status = status
  }
}

// ── 同步服务 ──────────────────────────────────────────────────────────────

export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000
export const DEFAULT_MAX_PUSH_RECORDS = 500
const TOKEN_BYTES = 32

export interface SyncOptions {
  store?: SyncStore
  now?: () => number
  pairingTtlMs?: number
  maxPushRecords?: number
}

export class SyncService {
  readonly store: SyncStore
  private readonly now: () => number
  private readonly pairingTtlMs: number
  private readonly maxPushRecords: number
  private pairingChain: Promise<unknown> = Promise.resolve()

  constructor(options: SyncOptions = {}) {
    this.store = options.store ?? new InMemorySyncStore()
    this.now = options.now ?? Date.now
    this.pairingTtlMs = options.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS
    this.maxPushRecords = options.maxPushRecords ?? DEFAULT_MAX_PUSH_RECORDS
  }

  /** 生成 6 位配对短码（5 分钟有效、一次性）。兑换前 token 不生效。 */
  async createPairingCode(): Promise<PairingCode> {
    return this.withPairingLock(async () => {
      const shortCode = randomInt(0, 1_000_000).toString().padStart(6, '0')
      const expiresAt = this.now() + this.pairingTtlMs
      const token = randomBytes(TOKEN_BYTES).toString('base64url')
      await this.store.setPairing({ shortCode, expiresAt, token })
      return { shortCode, expiresAt }
    })
  }

  /** 使用 6 位短码兑换 32 字节 base64url Bearer token（一次性消费）。 */
  async exchangePairingCode(code: unknown): Promise<{ token: string; serverTime: number }> {
    if (typeof code !== 'string' || code.trim() === '') {
      throw new SyncError(400, '配对短码不能为空')
    }
    const normalized = code.trim()

    return this.withPairingLock(async () => {
      const pairing = await this.store.getPairing()
      if (pairing === null) {
        throw new SyncError(401, '没有可用的配对短码')
      }
      const serverTime = this.now()
      if (serverTime >= pairing.expiresAt) {
        await this.store.setPairing(null)
        throw new SyncError(401, '配对短码已过期')
      }
      if (!safeEqual(normalized, pairing.shortCode)) {
        throw new SyncError(401, '配对短码无效')
      }
      await this.store.setPairing(null)
      await this.store.setActiveToken(pairing.token)
      return { token: pairing.token, serverTime }
    })
  }

  /** 解除配对，使当前 token 失效。 */
  async unpair(): Promise<void> {
    return this.withPairingLock(async () => {
      await this.store.setPairing(null)
      await this.store.setActiveToken(null)
    })
  }

  /** 校验 Authorization 头中的 Bearer token。 */
  async verifyAuthHeader(header: string | undefined): Promise<boolean> {
    if (header === undefined) return false
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
    const token = match?.[1]
    if (token === undefined) return false
    const activeToken = await this.store.getActiveToken()
    if (activeToken === null || activeToken === '') return false
    return safeEqual(token, activeToken)
  }

  /** 逐条校验并按 LWW（含墓碑）裁决落库。 */
  async push(rawRecords: unknown): Promise<SyncPushResult> {
    if (!Array.isArray(rawRecords)) {
      throw new SyncError(400, 'records 必须是数组')
    }
    if (rawRecords.length > this.maxPushRecords) {
      throw new SyncError(400, `单次最多推送 ${this.maxPushRecords} 条记录`)
    }

    const validated = rawRecords.map((item, idx) => validateRecord(item, idx))
    let accepted = 0

    for (const incoming of validated) {
      const existing = await this.store.getRecord(incoming.uuid)
      // 严格 >：同时间戳不覆盖，避免同刻/更旧记录复活墓碑
      if (existing === undefined || incoming.updatedAt > existing.updatedAt) {
        await this.store.putRecord(incoming)
        accepted += 1
      }
    }

    return { accepted, serverTime: this.now() }
  }

  /** 拉取 updatedAt > since 的全部记录（含墓碑）。 */
  async pull(sinceRaw: string | null): Promise<SyncPullResult> {
    let since = 0
    if (sinceRaw !== null && sinceRaw !== '') {
      const parsed = Number(sinceRaw)
      if (!Number.isFinite(parsed)) {
        throw new SyncError(400, 'since 必须是合法数字')
      }
      since = parsed
    }
    const records = await this.store.listRecordsSince(since)
    return { records, serverTime: this.now() }
  }

  private withPairingLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.pairingChain.then(fn, fn)
    this.pairingChain = run.catch(() => {})
    return run
  }
}

// ── 小工具 ────────────────────────────────────────────────────────────────

function validateRecord(value: unknown, index: number): SyncRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SyncError(400, `records[${index}] 必须是对象`)
  }
  const obj = value as Record<string, unknown>
  if (typeof obj.uuid !== 'string' || obj.uuid.trim() === '') {
    throw new SyncError(400, `records[${index}].uuid 必须是非空字符串`)
  }
  if (obj.kind !== 'persona' && obj.kind !== 'memory') {
    throw new SyncError(400, `records[${index}].kind 必须是 persona 或 memory`)
  }
  if (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt)) {
    throw new SyncError(400, `records[${index}].updatedAt 必须是有限数字`)
  }
  if (typeof obj.deleted !== 'boolean') {
    throw new SyncError(400, `records[${index}].deleted 必须是布尔值`)
  }
  if (obj.payload === null || typeof obj.payload !== 'object' || Array.isArray(obj.payload)) {
    throw new SyncError(400, `records[${index}].payload 必须是对象`)
  }
  return {
    uuid: obj.uuid,
    kind: obj.kind,
    updatedAt: obj.updatedAt,
    deleted: obj.deleted,
    payload: obj.payload as Record<string, unknown>,
  }
}

function cloneRecord(record: SyncRecord): SyncRecord {
  return {
    uuid: record.uuid,
    kind: record.kind,
    updatedAt: record.updatedAt,
    deleted: record.deleted,
    payload: structuredClone(record.payload),
  }
}

function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}
