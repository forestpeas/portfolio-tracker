/**
 * 开发模式启动器。存在的唯一理由是：**Windows 上 Ctrl+C 杀不干净**。
 *
 * Unix 的 Ctrl+C 把 SIGINT 发给整个前台进程组，一次全下去。Windows 没有进程组
 * 这个概念，信号只到最外层那个进程；中间隔着 concurrently，转发经常断在半路。
 * 结果是终端提示符回来了、看着像停了，实际 tsx 和 vite 还活着占着端口。
 *
 * 这个坑不是理论上的：曾经攒下 5 轮没退干净的 dev（28 个 node 进程，最早的跨了
 * 一整天）。5173 被占后 Vite 默认顺延到 5174 —— 正好是后端端口 —— 抢走
 * [::1]:5174 这条更具体的地址，于是浏览器打开 localhost:5174 看到的是前端，
 * 它的 /api 代理又指回自己，形成自指的环，每个请求都要挂到超时才放行。
 * 排查这个现象花的时间远超写这个文件。
 *
 * 所以这里接管信号，退出时对子进程树做一次强制清理。
 */
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const isWin = process.platform === 'win32'

// 直接跑 concurrently 的 JS 入口，不走 node_modules/.bin 的 .cmd 包装。
// 那个包装在 Windows 上是个两难：.cmd 必须经 shell 才能启动（Node 18+ 的限制），
// 但 shell 又会把 "tsx watch ..." 这种带空格的参数重新按空格拆开。
// 用 process.execPath 直接执行 .js 两个问题一起没有，还少一层进程。
const conc = path.join(root, 'node_modules', 'concurrently', 'dist', 'bin', 'concurrently.js')

// 子命令里也不写 `npm run` —— 每多一层 npm 就多一层信号要转发，
// 而每一层都可能是断点。concurrently 的 "npm:xxx" 语法正是这么插进来的。
const child = spawn(
  process.execPath,
  [
    conc,
    '-n', 'server,web',
    '-c', 'cyan,magenta',
    '--kill-others',
    'tsx watch --clear-screen=false server/src/index.ts',
    'vite web',
  ],
  { cwd: root, stdio: 'inherit', detached: !isWin, env: withLocalBin() },
)

/**
 * 把 node_modules/.bin 塞进 PATH。
 *
 * 平时是 `npm run` 在做这件事，所以脚本里能直接写 `tsx` / `vite`。这里绕过了
 * npm（就是为了少一层信号转发），那份便利也跟着没了，得自己补上，
 * 否则子命令会报「'tsx' 不是内部或外部命令」。
 */
function withLocalBin() {
  const dir = path.join(root, 'node_modules', '.bin')
  // Windows 的环境变量名不区分大小写，实际拿到的可能是 Path 而不是 PATH
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  return { ...process.env, [key]: `${dir}${path.delimiter}${process.env[key] ?? ''}` }
}

let cleaned = false
function cleanup() {
  if (cleaned) return
  cleaned = true
  if (!child.pid) return
  if (isWin) {
    // /T 连子孙一起，/F 强制。这是 Windows 上唯一可靠的整树清理方式。
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      /* 组已经没了 */
    }
  }
}

// SIGINT = Ctrl+C，SIGTERM = 被别的进程要求退出，exit = 本进程因任何原因收尾。
// 三个都挂上，漏掉任何一个都会留下孤儿。
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    cleanup()
    process.exit(0)
  })
}
process.on('exit', cleanup)

child.on('exit', (code) => {
  cleanup()
  process.exit(code ?? 0)
})
