# paopao-server

> 泡泡的服务端版本：把安卓上那套 Agent 循环重写成 **Node / TypeScript**，加上 **SSE 流式 API** 与 **结构化执行轨迹**。

这是 `paopao`（安卓原生 AI Agent Harness）的第三条线：

| | 形态 | 运行时 | 它的价值 |
|---|---|---|---|
| `paopao` | 安卓 App | Kotlin / Compose | 端侧 Agent 循环，有真实用户 |
| `agent-core` | 可复用库 | Kotlin / JVM（无 Android） | 内核与宿主解耦，**评测能脱离模拟器跑** |
| **`paopao-server`** | **服务** | **Node / TypeScript** | **补齐「服务端 / 分布式」这条叙事：流式协议、可观测性、并发会话** |

---

## 它比安卓版多了什么

不是翻译一遍。三件事是端侧做不到、只有服务端形态才成立的：

**1. SSE 流式协议。** 一次对话把 `delta` / `tool_call` / `tool_result` / `done` 按真实发生顺序推给客户端 —— 前端能实时画出「模型正在调哪个工具、调了多久、成功没有」，而不是等一个黑盒结果。

**2. 结构化执行轨迹（trace）。** 安卓版把过程打成 Logcat 文本，事后想回答「这轮为什么失败」只能翻日志。这里每一步都是**结构化事件**：轮次、每次工具调用的参数、成败、**耗时**，还可按工具聚合出调用次数与失败率。轨迹能整体导出成 JSON，直接喂给评测与回归。

**3. 并发会话与取消。** 会话相互隔离、各自带历史；客户端断开时 `AbortSignal` 一路传到网络层，模型请求立刻止损，不会空转烧 token。

---

## 跑起来

```bash
npm install
DEEPSEEK_API_KEY=sk-xxx npm start          # 默认 127.0.0.1:8787
```

试一条：

```bash
curl -N -X POST localhost:8787/v1/chat \
  -H 'content-type: application/json' \
  -d '{"sessionId":"s1","text":"明天早上七点半叫我起床"}'
```

```
event: tool_call
data: {"name":"create_reminder","argumentsJson":"{\"title\":\"起床\",\"triggerAt\":\"2026-09-15T07:30:00+08:00\"}"}

event: tool_result
data: {"name":"create_reminder","success":true,"message":"已设置提醒「起床」，9月15日 07:30","durationMs":0}

event: delta
data: {"text":"明天早上 7 点半叫你起床。"}

event: done
data: {"answer":"...","runId":"run_...","summary":{"rounds":2,"durationMs":3,"estimatedTokens":1234,...}}
```

### 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/v1/chat` | SSE 流式对话。body：`{sessionId, text, personaId?, systemPrompt?}` |
| `GET` | `/v1/trace/<runId>` | 某次运行的完整轨迹（事件序列 + 汇总 + 按工具的统计） |
| `GET` | `/v1/sessions/<id>` | 会话概览：历史条数、每次运行摘要 |
| `GET` | `/health` | 健康检查，返回当前模型与已注册工具 |

### 命令行

| 选项 | 默认 | 说明 |
|---|---|---|
| `--port` | `8787` | 监听端口 |
| `--host` | `127.0.0.1` | 默认只对本机开放 |
| `--model` | `deepseek-v4-flash` | 模型名 |
| `--api-key` | `$DEEPSEEK_API_KEY` | 未配置时对话返回 **500 并说明原因**，不静默假装成功 |
| `--timezone` | `Asia/Shanghai` | 影响 `get_time` 与提醒回执 |

---

## 设计取舍

**零运行时依赖。** 只用 `node:http` / `node:fetch` / `Intl`。四个路由不值得引一个 Web 框架；SSE 需要精确控制头部与 flush 时机，框架反而碍事。

**手写 SSE 解析，并且处理分片。** 两个坑：模型的工具调用参数是**分片到达**的（`{"title":"开会"...}` 可能拆成十几个 delta），必须按 `index` 归并；`data:` 行可能被 TCP 切断，必须维护跨 chunk 缓冲区。见 `src/llm/client.ts`。

**时间解析刻意不用 `new Date(...)`。** 它的宽松解析会把 `明天早上七点半` 在某些引擎上悄悄解成某个时间，让模型以为参数被接受了。这里只认 ISO 8601 的显式正则，解析不了就明确报错并告诉模型正确格式。

**端口是纯接口。** `NoteStore` / `MemoryStore` / `ReminderGateway` 与 `agent-core` 的 Kotlin 版是同一组契约。工具只认接口，所以内存实现能跑、换 Postgres 也只是换实现。

**错误走事件而不是断连。** 工具失败回填成 `role=tool` 的失败消息，让模型看到原因自行纠正；客户端收到 `tool_result.success=false` 而不是连接被掐断。

**Node 原生 TS + 独立的类型检查门禁。** 用 Node 的类型擦除直接跑 `.ts`，免构建步骤；但**擦除不做类型检查**，所以 `npm test` 第一步是 `tsc --noEmit` —— 这道门禁已经抓到过三个只在类型层面存在的错误（比如某个 `execute` 实现少声明了一个参数）。

---

## 测试

```bash
npm test
```

| 步骤 | 项数 | 覆盖 |
|---|---|---|
| 类型检查 | — | `tsc --noEmit`，strict 模式 |
| 工具层 | 48 | 四个工具的参数校验、时区与格式化、ISO 解析、注册表边界 |
| Agent 循环 | 39 | 工具回填顺序、风险等级、最大轮次、异常兜底、**trace 完整性**、**取消信号** |
| HTTP + SSE 端到端 | 41 | **起真实 HTTP 服务**，用 fetch 消费真实 SSE 流：事件顺序、轨迹查询、多轮历史、会话隔离、错误码、断线止损 |
| 跨实现差分 | 16 | **复用 `paopao/evals/cases/` 那 33 条用例**，把同一份模型脚本喂给 TS 引擎，断言工具序列、参数、执行结果全部吻合 |

**测试完全不联网**：模型侧注入脚本化客户端，确定性可复现。真实模型的随机性交给 `paopao/evals` 的评测去处理。

### 一份用例，两个实现

`test/eval-parity.test.ts` 直接读 `paopao/evals/cases/` 下那 33 条用例 ——
**它们原本只喂给 Kotlin 的 `AgentEngine`**。现在同一份用例、同一份模型脚本也喂给 TS 引擎，
断言工具序列、参数匹配、以及工具执行结果与期望完全吻合。

这就是「同一套契约的两种实现」该有的验证方式：**不各写一套用例，而是让两个实现在同一份用例上对齐**。
任何一侧改了工具描述、参数名或循环语义，这个测试立刻会红 —— 它第一次跑就抓到
TS 侧匹配器漏读数字类型参数（`importance: 5`）的移植缺陷。

---

## 已知边界

- **会话与轨迹都在内存里**，进程重启即丢。做持久化只需换掉 `Ports` 实现，接口已经隔离好了。
- **确认机制（`riskLevel: confirm`）目前默认放行**，还没有接到人机确认通道上。
- **没有鉴权**：默认只监听 `127.0.0.1`。要对外暴露必须先加认证，不能直接改 `--host 0.0.0.0`。
- **历史只按条数截断**（默认 20 条），还没接上下文压缩 —— 那部分在 `agent-core` 的 `TokenBudget` 里做。

## License

MIT
