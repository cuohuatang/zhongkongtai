// 章鱼中控台内嵌 DS-Bot 原生 Host 启动器。
// 源码优先：直接 fork third_party/DS-Bot-feicraft/app/src/host.mjs，
// 不修改、不重写 DS-Bot 任何前后端模块；Host 自带 Web 静态服务与完整 API。
import { fork } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const BOT = join(ROOT, 'third_party', 'DS-Bot-feicraft')
const DATA = process.env.ZK_DSBOT_DATA || join(ROOT, 'data', 'dsbot-home')
const RUNTIME = join(BOT, '.ds-bot-runtime')
mkdirSync(DATA, { recursive: true })
mkdirSync(RUNTIME, { recursive: true })

const env = {
  ...process.env,
  DSH_HOME: DATA,
  DS_BOT_PORT: process.env.ZK_DSBOT_PORT || '0',
  DS_BOT_APP: '1',
  DS_BOT_APP_VERSION: '0.4.15',
  DS_BOT_UI_DIR: join(BOT, 'app', 'ui', 'dist'),
  DS_BOT_RUNTIME_DIR: RUNTIME,
}
const child = fork(join(BOT, 'app', 'src', 'host.mjs'), [], {
  cwd: join(BOT, 'app'),
  env,
  execArgv: [],
  stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
})
child.on('message', (m) => {
  if (m && (m.type === 'ready' || m.type === 'checked' || m.type === 'fatal')) {
    process.stdout.write('DSBOT_MSG ' + JSON.stringify(m) + '\n')
  }
})
child.on('exit', (code, signal) => {
  process.stdout.write('DSBOT_EXIT ' + JSON.stringify({ code, signal }) + '\n')
  process.exit(code || 0)
})
let closing = false
const shutdown = () => {
  if (closing) return
  closing = true
  try { child.kill('SIGTERM') } catch {}
  setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 2500).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
