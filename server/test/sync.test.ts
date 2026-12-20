/**
 * 双端同步 HTTP 端到端测试（配对短码 / push / pull / LWW / 墓碑 / 500 上限 / 401）。
 */
import { createPaopaoServer } from '../src/server.ts'
import { DEFAULT_MAX_PUSH_RECORDS, DEFAULT_PAIRING_TTL_MS, InMemorySyncStore, type SyncRecord } from '../src/sync.ts'
import { check, deepEq, eq, section, summary } from './helpers.ts'

let clock = Date.parse('2026-12-20T10:00:00+08:00')
const store = new InMemorySyncStore()
const app = createPaopaoServer({ syncStore: store, now: () => clock })

await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve))
const addr = app.server.address()
if (addr === null || typeof addr === 'string') throw new Error('拿不到监听端口')
const base = `http://127.0.0.1:${addr.port}`

function makePersona(uuid: string, updatedAt: number, name: string, deleted = false): SyncRecord {
  return {
    uuid,
    kind: 'persona',
    updatedAt,
    deleted,
    payload: {
      name,
      gender: 'female',
      ageBand: 'youth',
      relationship: '学习搭子',
      spec: {
        tone: '温柔但有主见',
        style: '短句',
        boundaries: ['不聊考试排名'],
        background: '同班同学',
        exampleReplies: ['慢慢来'],
        mood: '元气满满',
        appearance: '黑发双马尾',
        signature: '慢慢来，比较快',
        tags: ['自律'],
      },
      avatarRef: '🐱',
    },
  }
}

function makeMemory(uuid: string, personaUuid: string, updatedAt: number, content: string, deleted = false): SyncRecord {
  return {
    uuid,
    kind: 'memory',
    updatedAt,
    deleted,
    payload: {
      personaUuid,
      content,
      category: '偏好',
      importance: 4,
      pinned: true,
      createdAt: updatedAt,
      lastUsedAt: updatedAt,
    },
  }
}

function authHeaders(token: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
  }
}

section('[1] 未配对与错误 token 返回 401')
{
  const pushNoAuth = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'phone-1', records: [] }),
  })
  eq('未配对 push 返回 401', pushNoAuth.status, 401)

  const pullNoAuth = await fetch(`${base}/v1/sync/pull?since=0`)
  eq('未配对 pull 返回 401', pullNoAuth.status, 401)

  const pushBadToken = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders('wrong-token'),
    body: JSON.stringify({ deviceId: 'phone-1', records: [] }),
  })
  eq('错 token push 返回 401', pushBadToken.status, 401)

  const pullBadScheme = await fetch(`${base}/v1/sync/pull?since=0`, {
    headers: { authorization: 'Basic abc123' },
  })
  eq('非 Bearer 方案返回 401', pullBadScheme.status, 401)
}

section('[2] 配对短码：6 位、5 分钟过期、一次性、32 字节 base64url token')
let token = ''
{
  const expired = await app.sync.createPairingCode()
  check('短码为 6 位数字', /^\d{6}$/.test(expired.shortCode), expired.shortCode)
  eq('有效期为 5 分钟', expired.expiresAt - clock, DEFAULT_PAIRING_TTL_MS)

  clock += DEFAULT_PAIRING_TTL_MS
  const expiredRes = await fetch(`${base}/v1/sync/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: expired.shortCode }),
  })
  eq('过期短码兑换返回 401', expiredRes.status, 401)

  const missingCode = await fetch(`${base}/v1/sync/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  eq('空短码返回 400', missingCode.status, 400)

  const valid = await app.sync.createPairingCode()
  const wrongCode = valid.shortCode === '000000' ? '999999' : '000000'
  const wrongRes = await fetch(`${base}/v1/sync/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: wrongCode }),
  })
  eq('错误短码返回 401', wrongRes.status, 401)

  clock += 60_000
  const okRes = await fetch(`${base}/v1/sync/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: valid.shortCode }),
  })
  eq('正确短码兑换返回 200', okRes.status, 200)
  const okBody = (await okRes.json()) as { token: string; serverTime: number }
  token = okBody.token
  check('token 为 base64url 字符串', /^[A-Za-z0-9_-]+$/.test(token), token)
  eq('token 解码后为 32 字节', Buffer.from(token, 'base64url').length, 32)
  eq('兑换返回 serverTime', okBody.serverTime, clock)

  const replayRes = await fetch(`${base}/v1/sync/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: valid.shortCode }),
  })
  eq('短码一次性，二次兑换返回 401', replayRes.status, 401)

  const stillWrong = await fetch(`${base}/v1/sync/pull?since=0`, {
    headers: authHeaders('not-the-issued-token'),
  })
  eq('配对后错 token 仍返回 401', stillWrong.status, 401)
}

section('[3] push / pull 增量同步与 LWW 新旧裁决')
const t1 = clock
const pUuid = '9f1c0000-0000-4000-8000-000000000001'
const mUuid = '9f1c0000-0000-4000-8000-000000000002'
{
  const push1 = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({
      deviceId: 'phone-1',
      records: [
        makePersona(pUuid, t1, '阿棠'),
        makeMemory(mUuid, pUuid, t1 + 100, '不吃香菜'),
      ],
    }),
  })
  eq('首次 push 返回 200', push1.status, 200)
  const push1Body = (await push1.json()) as { accepted: number; serverTime: number }
  eq('首次 push accepted=2', push1Body.accepted, 2)
  eq('push 返回 serverTime', push1Body.serverTime, clock)

  const pullAll = await fetch(`${base}/v1/sync/pull?since=0`, { headers: authHeaders(token) })
  eq('pull 返回 200', pullAll.status, 200)
  const pullAllBody = (await pullAll.json()) as { records: SyncRecord[]; serverTime: number }
  eq('pull 返回 2 条记录', pullAllBody.records.length, 2)
  eq('pull 返回 serverTime', pullAllBody.serverTime, clock)

  // since 严格大于：传 t1 只应拉回 updatedAt === t1 + 100 的记忆
  const pullInc = await fetch(`${base}/v1/sync/pull?since=${t1}`, { headers: authHeaders(token) })
  const pullIncBody = (await pullInc.json()) as { records: SyncRecord[] }
  deepEq('since 严格大于过滤', pullIncBody.records.map((r) => r.uuid), [mUuid])

  // 推进时钟后以旧 serverTime 为 since（但所有记录 updatedAt <= t1+100）
  const pullNone = await fetch(`${base}/v1/sync/pull?since=${t1 + 100}`, { headers: authHeaders(token) })
  const pullNoneBody = (await pullNone.json()) as { records: SyncRecord[] }
  eq('无新记录返回空数组', pullNoneBody.records.length, 0)

  // LWW：旧记录与同刻记录被拒绝，新记录胜出
  const pushOlder = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({
      deviceId: 'desktop-1',
      records: [
        makePersona(pUuid, t1 - 50, '旧阿棠'),
        makePersona(pUuid, t1, '同刻阿棠'),
      ],
    }),
  })
  const pushOlderBody = (await pushOlder.json()) as { accepted: number }
  eq('旧/同刻记录 accepted=0', pushOlderBody.accepted, 0)

  const pushNewer = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({
      deviceId: 'desktop-1',
      records: [makePersona(pUuid, t1 + 500, '新阿棠')],
    }),
  })
  const pushNewerBody = (await pushNewer.json()) as { accepted: number }
  eq('更新记录 accepted=1', pushNewerBody.accepted, 1)

  const afterLww = (await (await fetch(`${base}/v1/sync/pull?since=${t1}`, { headers: authHeaders(token) })).json()) as {
    records: SyncRecord[]
  }
  const persona = afterLww.records.find((r) => r.uuid === pUuid)
  eq('LWW 保留较新内容', persona?.payload.name, '新阿棠')
}

section('[4] 墓碑同步与不复活')
{
  const deleteAt = t1 + 1000
  const delRes = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({
      deviceId: 'phone-1',
      records: [makeMemory(mUuid, pUuid, deleteAt, '', true)],
    }),
  })
  eq('推送墓碑 accepted=1', ((await delRes.json()) as { accepted: number }).accepted, 1)

  // pull 必须包含墓碑
  const pullTomb = (await (await fetch(`${base}/v1/sync/pull?since=${t1 + 900}`, { headers: authHeaders(token) })).json()) as {
    records: SyncRecord[]
  }
  eq('pull 返回墓碑', pullTomb.records.length, 1)
  eq('墓碑 deleted=true', pullTomb.records[0]?.deleted, true)

  // 旧活记录与同刻活记录均不得复活墓碑
  const staleRes = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({
      deviceId: 'desktop-1',
      records: [
        makeMemory(mUuid, pUuid, deleteAt - 1, '旧活记忆', false),
        makeMemory(mUuid, pUuid, deleteAt, '同刻活记忆', false),
      ],
    }),
  })
  eq('旧/同刻活记录不能复活墓碑 (accepted=0)', ((await staleRes.json()) as { accepted: number }).accepted, 0)

  const checkTomb = (await (await fetch(`${base}/v1/sync/pull?since=${deleteAt - 1}`, { headers: authHeaders(token) })).json()) as {
    records: SyncRecord[]
  }
  eq('墓碑仍保持 deleted=true', checkTomb.records[0]?.deleted, true)

  // 依据 §4：删除之后严格更新的编辑会按 LWW 复活
  const reviveRes = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({
      deviceId: 'desktop-1',
      records: [makeMemory(mUuid, pUuid, deleteAt + 100, '重新记住不吃香菜', false)],
    }),
  })
  eq('删除后更新时间的编辑 accepted=1', ((await reviveRes.json()) as { accepted: number }).accepted, 1)
  const checkRevived = (await (await fetch(`${base}/v1/sync/pull?since=${deleteAt}`, { headers: authHeaders(token) })).json()) as {
    records: SyncRecord[]
  }
  eq('记录按 LWW 恢复 deleted=false', checkRevived.records[0]?.deleted, false)
  eq('恢复记录内容正确', checkRevived.records[0]?.payload.content, '重新记住不吃香菜')
}

section('[5] 单次 500 条上限与输入校验')
{
  const overLimit: SyncRecord[] = []
  for (let i = 0; i < DEFAULT_MAX_PUSH_RECORDS + 1; i += 1) {
    overLimit.push(makeMemory(`over-${i}`, pUuid, t1 + 2000 + i, `m-${i}`))
  }
  const res501 = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ deviceId: 'phone-1', records: overLimit }),
  })
  eq('501 条返回 400', res501.status, 400)

  const checkNone = (await (await fetch(`${base}/v1/sync/pull?since=${t1 + 1999}`, { headers: authHeaders(token) })).json()) as {
    records: SyncRecord[]
  }
  eq('超限批次未落库', checkNone.records.length, 0)

  const exactLimit: SyncRecord[] = []
  for (let i = 0; i < DEFAULT_MAX_PUSH_RECORDS; i += 1) {
    exactLimit.push(makeMemory(`ok-${i}`, pUuid, t1 + 2000 + i, `m-${i}`))
  }
  const res500 = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ deviceId: 'phone-1', records: exactLimit }),
  })
  eq('500 条返回 200', res500.status, 200)
  eq('500 条全部 accepted', ((await res500.json()) as { accepted: number }).accepted, DEFAULT_MAX_PUSH_RECORDS)

  const badSince = await fetch(`${base}/v1/sync/pull?since=not-a-number`, { headers: authHeaders(token) })
  eq('非法 since 返回 400', badSince.status, 400)

  const badRecord = await fetch(`${base}/v1/sync/push`, {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({ records: [{ uuid: 'x', kind: 'invalid', updatedAt: 1, deleted: false, payload: {} }] }),
  })
  eq('非法 kind 返回 400', badRecord.status, 400)
}

section('[6] 解除配对后 token 失效 & 存储适配器已注入')
{
  const stored = await store.getRecord(pUuid)
  eq('注入的内存 store 可读取已同步记录', stored?.payload.name, '新阿棠')

  await app.sync.unpair()
  const afterUnpair = await fetch(`${base}/v1/sync/pull?since=0`, { headers: authHeaders(token) })
  eq('解除配对后原 token 返回 401', afterUnpair.status, 401)
}

await app.close()
summary('双端同步协议（配对 / push / pull / LWW）')
