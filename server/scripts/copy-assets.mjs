// tsc 不会搬运非 TS 文件，构建后把 .sql 迁移脚本复制到 dist 下同样的相对位置。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const from = path.join(here, '..', 'src', 'db', 'migrations')
const to = path.join(here, '..', 'dist', 'db', 'migrations')

fs.mkdirSync(to, { recursive: true })
fs.cpSync(from, to, { recursive: true })
console.log(`[build] copied migrations -> ${to}`)
