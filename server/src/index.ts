#!/usr/bin/env node
/**
 * 服务端入口。
 *
 *   node src/index.ts                                  # 用 DEEPSEEK_API_KEY
 *   node src/index.ts --port 8787 --api-key sk-xxx
 *
 * 启动后：
 *   curl -N -X POST localhost:8787/v1/chat -H 'content-type: application/json' \
 *        -d '{"sessionId":"s1","text":"现在几点了？"}'
 */
import { createPaopaoServer } from './server.ts'

const USAGE = `paopao-server —— 泡泡的服务端版本

用法: node src/index.ts [选项]

  --port <n>        监听端口（默认 8787）
  --host <addr>     监听地址（默认 127.0.0.1，只对本机开放）
  --model <name>    模型名（默认 deepseek-v4-flash）
  --api-key <key>   API Key（默认读环境变量 DEEPSEEK_API_KEY）
  --timezone <tz>   时区（默认 Asia/Shanghai）
  -h, --help        显示帮助
`

function main(argv: string[]): void {
  let port = 8787
  let host = '127.0.0.1'
  let model = 'deepseek-v4-flash'
  let apiKey = process.env.DEEPSEEK_API_KEY ?? ''
  let timeZone = 'Asia/Shanghai'

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = (): string => {
      const v = argv[i + 1]
      if (v === undefined) throw new Error(`${arg} 需要一个参数`)
      i += 1
      return v
    }
    switch (arg) {
      case '--port': port = Number(next()); break
      case '--host': host = next(); break
      case '--model': model = next(); break
      case '--api-key': apiKey = next(); break
      case '--timezone': timeZone = next(); break
      case '-h': case '--help': process.stdout.write(USAGE); return
      default: throw new Error(`未知参数：${arg}`)
    }
  }

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`端口不合法：${port}`)
  }

  const app = createPaopaoServer({ config: { apiKey, model }, timeZone })

  app.server.listen(port, host, () => {
    const base = `http://${host}:${port}`
    process.stdout.write(`paopao-server 已启动：${base}\n`)
    process.stdout.write(`  模型：${model}（${apiKey === '' ? '⚠️ 未配置 API Key，对话会返回 500' : '已配置 Key'}）\n`)
    process.stdout.write(`  POST ${base}/v1/chat          SSE 流式对话\n`)
    process.stdout.write(`  GET  ${base}/v1/trace/<runId>  取某次运行的完整轨迹\n`)
    process.stdout.write(`  GET  ${base}/v1/sessions/<id>  取会话概览\n`)
    process.stdout.write(`  GET  ${base}/health          健康检查\n`)
  })
}

try {
  main(process.argv.slice(2))
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n\n${USAGE}`)
  process.exit(2)
}
