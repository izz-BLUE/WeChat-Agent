#!/usr/bin/env node
/**
 * 独立本地数据提供器打包（与 Runtime 解耦）
 *
 * 只按显式白名单复制提供器运行所需文件，产出可独立分发/安装的目录。
 * 不执行 npm、不修改任何源文件、不读取任何密钥或真实快照。
 *
 * 用法：
 *   node scripts/release/build-history-provider.mjs --out <dir> [--tag <tag>]
 *
 * 产物：
 *   <out>/yeye-history-provider-<tag>/
 *     history-snapshot/history_snapshot.py
 *     history-snapshot/README.md
 *     history-snapshot/exporter.config.example.json
 *     history-snapshot/runtime-exporter.example.json
 *     WeChatDbProbe/decrypt_db.py
 *     PROVIDER-MANIFEST.json
 *
 * 打包后会断言：密钥获取工具、密钥材料、明文快照、聊天记录一律不在包内。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const argv = process.argv.slice(2)
const arg = name => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

const outRoot = arg('--out')
const tag = arg('--tag') ?? 'local'
if (!outRoot || !/^[a-z0-9][a-z0-9.-]{0,63}$/u.test(tag)) {
  console.error('Usage: node build-history-provider.mjs --out <dir> [--tag <a-z0-9.-]')
  process.exit(2)
}

/** 显式白名单：只有这些文件进入提供器包。 */
const FILES = [
  'tools/history-snapshot/history_snapshot.py',
  'tools/history-snapshot/README.md',
  'tools/history-snapshot/exporter.config.example.json',
  'tools/history-snapshot/runtime-exporter.example.json',
  'tools/WeChatDbProbe/decrypt_db.py',
]

/** 绝对禁止出现在包内的文件名或后缀。 */
const FORBIDDEN_NAMES = new Set(['extract_keys.py', 'scan_key.py', 'keys.json', 'current.json', 'snapshot-manifest.json'])
const FORBIDDEN_SUFFIXES = ['.dec.db', '.enc.db', '.jsonl', '.db-wal', '.db-shm']

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

const target = path.join(path.resolve(outRoot), `yeye-history-provider-${tag}`)
if (fs.existsSync(target)) {
  console.error(`FATAL 目标目录已存在，拒绝覆盖：${target}`)
  process.exit(1)
}
fs.mkdirSync(target, { recursive: true })

const entries = []
for (const rel of FILES) {
  const from = path.join(repoRoot, rel)
  if (!fs.existsSync(from)) {
    console.error(`FATAL 缺少提供器源文件：${rel}`)
    process.exit(1)
  }
  const to = path.join(target, rel.slice('tools/'.length))
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to)
  entries.push({ path: rel.slice('tools/'.length).split(path.sep).join('/'), bytes: fs.statSync(to).size, sha256: sha256(to) })
}

// 逐文件复核：包内不得出现密钥获取工具、密钥材料、明文快照或聊天记录。
const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(dirent => {
  const full = path.join(dir, dirent.name)
  return dirent.isDirectory() ? walk(full) : [full]
})
for (const file of walk(target)) {
  const name = path.basename(file)
  if (FORBIDDEN_NAMES.has(name) || FORBIDDEN_SUFFIXES.some(suffix => name.endsWith(suffix))) {
    console.error(`FATAL 包内出现禁止文件：${path.relative(target, file)}`)
    process.exit(1)
  }
}

const manifest = {
  schemaVersion: 1,
  component: 'HistoryDataProvider',
  tag,
  entry: 'history-snapshot/history_snapshot.py',
  commands: { check: 'python history-snapshot/history_snapshot.py --config <config.json> check',
    generate: 'python history-snapshot/history_snapshot.py --config <config.json> generate --output <snapshot-root> --job-id <id>' },
  externalDependencies: {
    python: '>=3.9（本机验证版本 3.11.9）',
    packages: ['cryptography'],
    authorizedInputs: ['已授权的微信 db_storage 目录', '已授权的 keys.json（由使用者自行提供，不随包分发）'],
  },
  runtimeDescriptor: '%LOCALAPPDATA%\\WeChatAgent\\history\\exporter.json',
  files: entries,
}
const manifestPath = path.join(target, 'PROVIDER-MANIFEST.json')
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
entries.push({ path: 'PROVIDER-MANIFEST.json', bytes: fs.statSync(manifestPath).size, sha256: sha256(manifestPath) })

console.log(JSON.stringify({ ok: true, target, files: entries.length }, null, 2))
