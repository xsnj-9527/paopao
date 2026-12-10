# 双端同步设计：paopao（手机）× my-bot（桌面）

> 目标：手机上创建的角色和记忆，桌面端是同一个"人"——手机聊、电脑干活。
> 第一期只同步**人格 + 记忆**，手动同步；聊天记录 / 头像图片 / 日记第二期。

## 1. 架构

```
┌─────────────┐   push / pull    ┌──────────────────┐   push / pull    ┌─────────────┐
│  paopao     │ ───────────────► │  paopao/server   │ ◄─────────────── │   my-bot    │
│  (Android)  │ ◄─────────────── │  同步中枢 (Node)  │ ───────────────► │  (Electron) │
│  Room 本地库 │                  │  SQLite 记录库    │                  │  storage 层  │
└─────────────┘                  └──────────────────┘                  └─────────────┘
```

- 中枢复用现有 `server/`（Node/TS，已有 SSE `POST /v1/chat`，默认端口 8787），新增 sync 路由与一张记录表，不另起服务。
- 中枢只存**同步记录**（人格卡 + 记忆条目），不跑模型、不存聊天记录。
- 部署：第一期跑在桌面本机（my-bot 进程拉起或独立 `node src/index.ts`），手机经局域网 / Tailscale 连入；协议不依赖部署位置，以后可原样搬云上。
- 两端本地库仍是各自的事实源，同步是增量合并，不是远程直连数据库。

## 2. 同步对象与 Schema

每条记录统一信封：

```json
{
  "uuid": "9f1c…-…-4…-…",
  "kind": "persona | memory",
  "updatedAt": 1765350000000,
  "deleted": false,
  "payload": { }
}
```

- `uuid`：跨端唯一标识，创建时生成（UUIDv4）。本地自增 id（Room `Long`）不跨端。
- `updatedAt`：毫秒时间戳，冲突裁决与增量拉取都靠它。
- `deleted`：墓碑。删除不物理删记录，置 `deleted=true` 并更新 `updatedAt`，同步后各端自行清理。

### 2.1 persona payload（= PersonaSpec + 基础字段）

```json
{
  "name": "阿棠",
  "gender": "female",
  "ageBand": "youth",
  "relationship": "学习搭子",
  "spec": {
    "tone": "温柔但有主见",
    "style": "短句，爱用语气词",
    "boundaries": ["不聊考试排名"],
    "background": "同班同学，一起备考",
    "exampleReplies": ["先把这题拆开看嘛"],
    "mood": "元气满满",
    "appearance": "黑发双马尾",
    "signature": "慢慢来，比较快",
    "tags": ["自律", "夜猫子"]
  },
  "avatarRef": "🐱"
}
```

字段与 paopao 现有 `PersonaEntity` / `PersonaSpec` 一一对应（`personaJson` 本就是序列化 JSON，零转换成本）。`avatarRef` 第一期只同步 emoji 形式；`file:` 本地图片路径不同步，第二期走图片上传后换成中枢 URL。`homepageBg` 同理暂不同步。

### 2.2 memory payload（= MemoryEntity）

```json
{
  "personaUuid": "9f1c…",
  "content": "不吃香菜",
  "category": "偏好",
  "importance": 4,
  "pinned": true,
  "createdAt": 1765350000000,
  "lastUsedAt": 1765353600000
}
```

- `personaUuid` 指向所属角色（记忆按角色隔离的语义不变）；`personaUuid=null` 的旧数据不同步。
- `sourceConvId` 是本地会话 id，不跨端，不同步。

## 3. 协议

鉴权：所有 sync 接口带 `Authorization: Bearer <pairing-token>`（见 §5）。

### 3.1 推送

```
POST /v1/sync/push
{ "deviceId": "phone-…", "records": [ <信封>, … ] }
→ 200 { "accepted": 12, "serverTime": 1765350000123 }
```

中枢逐条按 §4 裁决后落库。单次上限 500 条，超限分批。

### 3.2 拉取（增量）

```
GET /v1/sync/pull?since=1765350000000
→ 200 { "records": [ <信封>, … ], "serverTime": 1765350000456 }
```

返回 `updatedAt > since` 的全部记录（含墓碑）。客户端保存本次 `serverTime` 作为下次 `since`（用服务端时间，避免两端时钟漂移漏拉）。

### 3.3 同步时序（手动触发）

```
手机/桌面                     中枢
   │  收集本地 updatedAt > lastSyncAt 的记录（含墓碑）
   │ ── POST /v1/sync/push ──►  逐条 LWW 裁决落库
   │ ◄── { serverTime } ──────
   │ ── GET /v1/sync/pull?since=lastPullServerTime ──►
   │ ◄── { records, serverTime }
   │  逐条 LWW 合并进本地库；更新 lastSyncAt / lastPullServerTime
```

先推后拉：本端新改动先上中枢，拉回的集合即全局最新，合并一次到位。

## 4. 冲突裁决

**Last-Write-Wins（按记录粒度）**：同 `uuid` 两条记录，`updatedAt` 大者胜；相等则内容视为一致，任取。单人双端、手动同步，冲突窗口极小，不上 CRDT。

- 人格卡整卡裁决（不做字段级合并）：手机改心情、桌面同时改签名，后写者整卡覆盖——第一期接受，第二期如痛再拆字段。
- 墓碑参与同一裁决：删除后另一端又编辑且 `updatedAt` 更新，则记录"复活"，符合直觉。
- 时钟：`updatedAt` 由写入端打。两端系统时间偏差分钟级内无碍；拉取游标用 `serverTime` 已消除漏拉风险。

## 5. 配对与安全

1. 桌面端（my-bot 设置页）点「生成配对码」→ 中枢生成随机 token（32 字节，base64url）+ 6 位短码，展示二维码（内容：`paopao-sync://<host>:8787?token=…`）与短码。
2. 手机「我 → 双端同步」扫码或输 host + 短码 → 中枢校验短码（5 分钟有效、一次性）→ 返回 token，手机存入 Keystore 加密存储（与 API Key 同级）。
3. token 长期有效；桌面可随时「解除配对」使 token 失效。第一期单 token（单手机），多设备第二期再拆 per-device。
4. 传输：局域网/Tailscale 内 HTTP 可接受；若中枢上公网，必须 HTTPS（反代终止 TLS），token 不走明文公网。

## 6. 两端改造清单

### paopao（Android）

- [ ] `PersonaEntity` / `MemoryEntity` 加字段：`uuid: String`、`updatedAt: Long`、`deleted: Boolean`；Room 迁移：存量记录回填 uuid、`updatedAt=createdAt`。
- [ ] 所有人格/记忆写路径（Repository 层统一）更新 `updatedAt`；删除改软删（置墓碑），列表查询过滤 `deleted`。
- [ ] 同步客户端：push/pull + LWW 合并（按 uuid upsert，墓碑删本地行并留墓碑表防复活误判——第一期可保留墓碑行、查询过滤即可）。
- [ ] UI：「我 → 双端同步」页（扫码/输码配对、立即同步按钮、上次同步时间）；同步状态行已在「我」页占位。
- [ ] 不动 agent 逻辑：同步进来的人格/记忆走现有 Repository 写入，`buildSystemPrompt` 与记忆注入自动生效。

### server（中枢）

- [ ] `src/sync.ts`：push/pull/pair 三个路由，挂到现有 `server.ts`。
- [ ] SQLite 一张表：`records(uuid PK, kind, updated_at, deleted, payload_json)` + `pairing(token, short_code, expires_at)`。
- [ ] LWW 裁决、500 条分批、Bearer 校验。

### my-bot（Electron）

- [ ] storage 层加 persona/memory 同步表（uuid/updatedAt/deleted 与信封同构），映射进现有分层记忆：同步记忆进「长期/事实层」，与本地工作记忆隔离不互相污染。
- [ ] 人格卡 → my-bot 角色配置的映射（spec 字段拼 system prompt 的规则与 paopao `buildSystemPrompt` 对齐，同一角色两端说话风格一致）。
- [ ] 同步客户端（与手机同一协议）；设置页配对码生成 + 立即同步。
- [ ] subagent 角色绑定人格卡 uuid，为第二期「群聊派活」留键。

## 7. 验收标准

1. 手机改角色心情（mood）→ 两端各点一次同步 → 桌面端该角色回复风格随之变化。
2. 手机聊天里说「记住我不吃香菜」→ 同步 → 桌面端问晚饭建议，它知道避开香菜。
3. 桌面端新建角色 → 同步 → 手机联系人出现该角色，可直接开聊。
4. 任一端删除一条记忆 → 同步 → 另一端该记忆消失，且再次同步不复活。
5. 断网时点同步：明确报错、不丢本地数据；恢复后同步成功且无重复记录。
6. 未配对/错 token 请求被中枢拒绝（401）。

## 8. 第二期（不在本期范围）

- 聊天记录同步（会话 + 消息，量大，需分页与附件策略）
- 头像/主页背景图片上传与 URL 化
- 日记（day_summaries）、收藏、便签同步
- 自动同步（前台触发/定时）、多设备 token、人格字段级合并
- 群聊编排：群成员绑定 my-bot subagent，群里派活、审批回群
