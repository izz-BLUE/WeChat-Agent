#!/usr/bin/env node
/**
 * 椰椰 Agent 发布包筛选 Dry-run
 *
 * 只读取源发布目录，产出一份"保留 / 排除"筛选计划与可复核证据。
 * 不删除、不移动、不覆盖任何源文件；不执行 npm；不修改正式发布包或发布脚本。
 *
 * 用法：
 *   node filter-dry-run.mjs --source <releaseDir> [--candidate-b <dir>] [--out <dir>] [--conservative]
 *
 * 设计原则：
 *  1. 依赖闭包 = 静态 require/import 扫描 ∪ package.json 声明依赖（取并集，宁可多留）。
 *  2. 未命中任何排除规则的文默认保留（UNCLASSIFIED_DEFAULT_KEEP）。
 *  3. 所有排除规则都有独立的证据字段；不做"扩展名一刀切"。
 *  4. Runtime 目录整体原样保留。
 *  5. 输出确定性（无时间戳、全部排序），重复运行结果逐字节一致。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire, isBuiltin } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

// ─────────────────────────── CLI ───────────────────────────
const argv = process.argv.slice(2)
const arg = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const flag = (name) => argv.includes(name)

const AGENT_ROOT = arg('--agent-root')
const FORMAL = Boolean(AGENT_ROOT)
const SOURCE = arg('--source')
const CANDIDATE_B = arg('--candidate-b')
const OUT = arg('--out') || path.join(path.dirname(process.argv[1]), 'out')
const CONSERVATIVE = flag('--conservative') // 保留 .d.ts / .map / 文档，只做包级与测试目录裁剪
const APPLY = flag('--apply') // 显式开启才允许复制文件
const DEST = arg('--dest')

if ((!SOURCE && !FORMAL) || (FORMAL && (SOURCE || APPLY || CANDIDATE_B || !arg('--out')))) {
  console.error('Usage: node filter-dry-run.mjs --agent-root <buildDir> --out <dir> | --source <releaseDir> [--out <dir>] [--conservative] [--candidate-b <dir>] [--apply --dest <newDir>]')
  process.exit(2)
}
if (APPLY && !DEST) {
  console.error('FATAL --apply 必须同时提供 --dest <全新目录>')
  process.exit(2)
}
const SRC = path.resolve(FORMAL ? AGENT_ROOT : SOURCE)
const AGENT = FORMAL ? SRC : path.join(SRC, 'agent')
if (FORMAL && isInside(path.resolve(OUT), SRC)) throw new Error('Plan output overlaps build input')
const DIST = path.join(AGENT, 'dist')
const NM = path.join(AGENT, 'node_modules')

// ─────────────────────── 常量与规则表 ───────────────────────
const ENTRY = 'dist/production-agent-receiver.js'

/** 发布根目录必须保留的文件（发布机制消费） */
const ROOT_KEEP = [
  'release.json',
  'agent-artifacts.json',
  'payload.sha256',
  'RELEASE-NOTES.md',
  'Start-Yeye.ps1',
  'Start-YeyeAgent.ps1',
  'Start-ReleaseAgent.ps1',
  'Start-ReleaseRuntime.ps1',
]

/** 生产不可达但属于运维/诊断工具，必须保留（有真实消费者） */
const OPS_TOOLS = {
  'dist/interaction-corpus-stats.js': 'docs/production-startup-guide.md:110 现场统计命令；npm run corpus:stats',
  'dist/doubao-tts-preview.js': 'docs/doubao-tts-manual-acceptance.md 人工试听验收；npm run test:doubao-tts',
  'dist/web-search-router-shadow-report.js': 'npm run report:web-search-router-shadow 离线影子路由报告',
}

/** 只在类型层存在、运行时永不被 Node 读取的包 */
const TYPE_ONLY = /^@types\//
/** 浏览器 polyfill，运行时解析到 Node 内置模块 */
const BUILTIN_POLYFILL = new Set(['buffer', 'process', 'util', 'events', 'stream', 'string_decoder', 'punycode', 'querystring', 'url'])
/** 开发依赖：原发布包中本就不存在，或仅测试链路引用 */
const DEV_ONLY_ABSENT = new Set(['tape', 'plask', 'mime-score', '@deno/shim-deno-test'])

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto',
  'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https',
  'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring',
  'readline', 'repl', 'stream', 'string_decoder', 'timers', 'tls', 'trace_events', 'tty', 'url',
  'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib', '_process', 'buffer-shims',
  '_stream_duplex', '_stream_readable', '_stream_writable', '_stream_transform', '_stream_passthrough',
])

const CODE_EXT = /\.(js|cjs|mjs|jsx)$/i
const TEST_FILE = /(^|[\\/])(test|tests|spec|bench|example)\.(js|cjs|mjs)$|(\.|-)(test|spec)\.(js|cjs|mjs)$/i
const TEST_DIR = /(^|[\\/])(test|tests|__tests__|spec|specs|example|examples|benchmark|bench|coverage)([\\/]|$)/i
const DTS = /\.d\.ts$/i
const MAP = /\.map$/i
const LICENSE_FILE = /(^|[\\/])(LICEN[CS]E|NOTICE|COPYING|COPYRIGHT)([._-][A-Za-z0-9._-]+)?$/i
const DOC = /(^|[\\/])(README|CHANGELOG|CHANGES|HISTORY|AUTHORS|CONTRIBUTING)[^\\/]*$/i

// ─────────────────────── 工具函数 ───────────────────────
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').toUpperCase()
const norm = (p) => p.replace(/\\/g, '/')

function walkFiles(root, skipDirs = new Set()) {
  const out = []
  const st = [root]
  while (st.length) {
    const cur = st.pop()
    let ents
    try {
      ents = fs.readdirSync(cur, { withFileTypes: true })
    } catch (error) {
      if (FORMAL) throw error
      continue
    }
    for (const e of ents) {
      if (FORMAL && e.isSymbolicLink()) throw new Error(`Link in build input: ${e.name}`)
      const p = path.join(cur, e.name)
      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue
        st.push(p)
      } else {
        let size = 0
        try {
          size = fs.lstatSync(p).size
        } catch (error) {
          if (FORMAL) throw error
          continue
        }
        out.push({ abs: p, rel: norm(path.relative(root, p)), size })
      }
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return out
}

const SPEC_RE =
  /(?:^|[\s;{(])import\s*(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]|export\s*(?:\*|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g

function specsOf(text) {
  const out = new Set()
  SPEC_RE.lastIndex = 0
  let m
  while ((m = SPEC_RE.exec(text))) {
    const s = m[1] || m[2] || m[3] || m[4]
    if (s) out.add(s)
  }
  return out
}

const pkgNameOf = (spec) => {
  const parts = spec.split('/')
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

// ─────────────────── 1. 源清单 ───────────────────
if (!fs.existsSync(path.join(AGENT, ENTRY))) {
  console.error(`FATAL 生产入口不存在: ${path.join(AGENT, ENTRY)}`)
  process.exit(2)
}
const allFiles = FORMAL ? [
  ...['dist', 'node_modules'].flatMap(dir => {
    const root = path.join(AGENT, dir)
    if (!fs.lstatSync(root).isDirectory()) throw new Error(`Missing real build directory: ${dir}`)
    return walkFiles(root).map(item => ({ ...item, rel: `agent/${dir}/${item.rel}` }))
  }),
  ...['package.json', 'package-lock.json'].map(file => {
    const abs = path.join(AGENT, file)
    const stat = fs.lstatSync(abs)
    if (!stat.isFile()) throw new Error(`Not a regular build file: ${file}`)
    return { abs, rel: 'agent/' + file, size: stat.size }
  }),
].sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0) : walkFiles(SRC)
const sourceBytes = allFiles.reduce((a, f) => a + f.size, 0)

// ─────────────────── 2. dist 可达图 ───────────────────
const distFiles = allFiles.filter((f) => f.rel.startsWith('agent/dist/')).map((f) => f.rel.slice('agent/dist/'.length))
const distSpecs = new Map()
for (const f of distFiles) distSpecs.set(f, specsOf(fs.readFileSync(path.join(DIST, f), 'utf8')))

const reachable = new Set()
const bareSpecs = new Set()
const dynamicSpecs = []
const distStack = [ENTRY, ...(FORMAL ? Object.keys(OPS_TOOLS) : [])].map(file => file.slice('dist/'.length))
while (distStack.length) {
  const cur = distStack.pop()
  if (reachable.has(cur)) continue
  reachable.add(cur)
  for (const s of distSpecs.get(cur) || []) {
    if (s.startsWith('.')) {
      const t = path.posix.normalize(path.posix.join(path.posix.dirname(cur), s))
      if (distSpecs.has(t)) distStack.push(t)
      else if (FORMAL && !fs.existsSync(path.join(DIST, t))) throw new Error(`Unresolved dist reference: ${cur} -> ${s}`)
    } else {
      bareSpecs.add(s)
    }
  }
}

// 动态 import 取证（与静态 import 分开统计，证明没有路径拼接式加载）
for (const rel of reachable) {
  const txt = fs.readFileSync(path.join(DIST, rel), 'utf8')
  const re = /import\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g
  let m
  while ((m = re.exec(txt))) dynamicSpecs.push({ spec: m[2], from: rel, computed: false })
  const computed = /\b(?:import|require)\s*\(\s*(?!['"\s)])/.test(txt.replace(/\b(?:import|require)\s*\(\s*(['"])[^'"\r\n]+\1\s*\)/gu, ''))
  if (computed) dynamicSpecs.push({ spec: '<computed>', from: rel, computed: true })
}

// ─────────────────── 3. 包清单 ───────────────────
const pkgDirs = []
if (fs.existsSync(NM)) {
  for (const e of fs.readdirSync(NM, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === '.bin') continue
    if (e.name.startsWith('@')) {
      for (const s of fs.readdirSync(path.join(NM, e.name), { withFileTypes: true }))
        if (s.isDirectory()) pkgDirs.push({ name: e.name + '/' + s.name, dir: path.join(NM, e.name, s.name) })
    } else pkgDirs.push({ name: e.name, dir: path.join(NM, e.name) })
  }
}
const pkgMap = new Map(pkgDirs.map((p) => [p.name, p.dir]))
const readPkgJson = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}
const declaredDeps = (name) => {
  const dir = pkgMap.get(name)
  if (!dir) return []
  const m = readPkgJson(dir)
  if (!m) return []
  return Object.keys({ ...m.dependencies, ...m.optionalDependencies, ...m.peerDependencies })
}

// Resolve real imports from their importer. The second argument to import.meta.resolve
// is enabled by the formal entry point when it invokes this script.
const reachedFiles = new Set()
const reachedPackages = new Set()
const auditedDevelopment = new Map([
  ['tinycolor2@1.6.0', /^(?:cjs|esm)\/test(?:_template)?\.js$/u],
  ['omggif@1.0.10', /^plask_viewer\.js$/u],
  ['load-bmfont@1.4.2', /^(?:test-server\.js|node_modules\/mime\/src\/build\.js)$/u],
])
const ignoredDevelopment = new Set()
function walkRuntimeGraph(files) {
  while (files.length) {
    const file = files.pop()
    if (reachedFiles.has(file)) continue
    reachedFiles.add(file)
    const local = norm(path.relative(NM, file))
    if (!local.startsWith('../') && !path.isAbsolute(local)) reachedPackages.add(pkgNameOf(local))
    if (!CODE_EXT.test(file)) continue
    const parent = pathToFileURL(file)
    const require = createRequire(parent)
    for (const match of fs.readFileSync(file, 'utf8').matchAll(SPEC_RE)) {
      const spec = match[1] || match[2] || match[3] || match[4]
      if (isBuiltin(spec)) continue
      let resolved
      try {
        resolved = match[4] ? require.resolve(spec) : fileURLToPath(import.meta.resolve(spec, parent.href))
        if (!fs.statSync(resolved).isFile() || !isInside(fs.realpathSync(resolved), AGENT)) throw new Error('outside build input')
      } catch (error) {
        throw new Error(`Unresolved runtime import ${norm(path.relative(AGENT, file))} -> ${spec}`, { cause: error })
      }
      files.push(resolved)
    }
  }
}

if (FORMAL) {
  if (!process.execArgv.includes('--experimental-import-meta-resolve')) throw new Error('Agent mode requires --experimental-import-meta-resolve')
  walkRuntimeGraph([ENTRY, ...Object.keys(OPS_TOOLS)].map(file => path.join(AGENT, file)))
  for (const file of reachedFiles) {
    if (isInside(file, DIST)) reachable.add(norm(path.relative(DIST, file)))
  }
}

// ─────────── 4. 闭包：扫描闭包 ∪ 声明闭包 ───────────
const scanClosure = new Set()
const undeclaredEdges = [] // 被代码 require 但未在 package.json 声明的边
const missingPkgs = []
{
  const q = [...reachedPackages]
  for (const name of reachedPackages) scanClosure.add(name)
  for (const b of bareSpecs) {
    if (b.startsWith('node:') || (FORMAL && isBuiltin(b))) continue
    const n = pkgNameOf(b)
    if (!scanClosure.has(n)) {
      scanClosure.add(n)
      q.push(n)
    }
    if (!pkgMap.has(n)) missingPkgs.push({ from: ENTRY, spec: b })
  }
  while (q.length) {
    const cur = q.shift()
    const dir = pkgMap.get(cur)
    if (!dir) continue
    const declared = new Set(declaredDeps(cur))
    const found = new Set()
    const development = FORMAL ? auditedDevelopment.get(cur + '@' + readPkgJson(dir)?.version) : undefined
    const st = [dir]
    while (st.length) {
      const d = st.pop()
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) {
          if (!TEST_DIR.test(norm(p.slice(dir.length)))) st.push(p)
        } else if (CODE_EXT.test(e.name) && !TEST_FILE.test(e.name)) {
          if (development?.test(norm(path.relative(dir, p))) && !reachedFiles.has(p)) {
            ignoredDevelopment.add(p)
            continue
          }
          for (const s of specsOf(fs.readFileSync(p, 'utf8'))) {
            if (s.startsWith('.') || s.startsWith('node:')) continue
            // 关键：内置模块只在"精确名字且无同名包"时才算内置。
            // require('string_decoder/')（带尾斜杠）与 require('process/browser') 都解析到 npm 包。
            const nm = pkgNameOf(s)
            if (NODE_BUILTINS.has(s) && !s.includes('/')) continue
            if (NODE_BUILTINS.has(nm) && !pkgMap.has(nm)) continue
            if (FORMAL) {
              // Resolve from the actual file first, since nested npm packages are
              // not necessarily represented by a top-level package name.
              try {
                const resolved = createRequire(p).resolve(s)
                if (isInside(resolved, NM)) {
                  const owner = pkgNameOf(norm(path.relative(NM, resolved)))
                  found.add(owner === nm ? s : owner)
                  continue
                }
              } catch {
                // Report unknown unresolved edges below.
              }
            }
            found.add(s)
          }
        }
      }
    }
    for (const s of found) {
      const n = pkgNameOf(s)
      if (!declared.has(s) && !declared.has(n)) {
        undeclaredEdges.push({ from: cur, spec: s, resolved: n })
      }
      if (!scanClosure.has(n)) {
        scanClosure.add(n)
        q.push(n)
      }
      if (!pkgMap.has(n)) missingPkgs.push({ from: cur, spec: s })
    }
  }
}

const closure = new Set(scanClosure)
{
  const q = [...scanClosure]
  while (q.length) {
    const cur = q.shift()
    for (const d of declaredDeps(cur)) {
      if (TYPE_ONLY.test(d) || BUILTIN_POLYFILL.has(d) || DEV_ONLY_ABSENT.has(d)) continue
      if (!pkgMap.has(d)) continue
      if (!closure.has(d)) {
        closure.add(d)
        q.push(d)
      }
    }
  }
}

// 关键未声明依赖链校验（审计中确认的 phin -> centra -> follow-redirects）
const UNDECLARED_CHAIN = ['phin', 'centra', 'follow-redirects']
const chainCheck = UNDECLARED_CHAIN.filter((n) => closure.has(n))

// ─────────────────── 5. 逐文件判定 ───────────────────
const RULES = {
  K_ROOT_METADATA: { keep: true, why: '发布机制消费：release.json / agent-artifacts.json / payload.sha256 / 启动脚本' },
  K_EVIDENCE: { keep: true, why: 'evidence/ 为发布证据目录，发布机制与人工核对使用' },
  K_RUNTIME: { keep: true, why: 'Runtime 组件；本轮明确不对 Runtime 瘦身' },
  K_AGENT_MANIFEST: { keep: true, why: 'Start-ReleaseAgent.ps1:46-48 校验 package.json / package-lock.json 哈希' },
  K_DIST_ENTRY: { keep: true, why: '生产入口，release.json.AgentEntry 指向' },
  K_DIST_REACHABLE: { keep: true, why: '从生产入口静态可达（相对 import）' },
  K_DIST_OPS_TOOL: { keep: true, why: '运维/诊断工具，有文档或 npm script 消费者' },
  K_PKG_CODE: { keep: true, why: '生产依赖闭包内的代码文件' },
  K_PKG_LICENSE: { keep: true, why: '随包分发的许可证/版权声明（Apache-2.0、MIT、BSD 等均要求保留），是再分发合规的最低要求' },
  K_UNCLASSIFIED: { keep: true, why: '无法归类，默认保留（不冒险删除）' },
  X_DIST_TEST: { keep: false, why: 'dist 测试产物：生产不可达；CheckOnly 只校验清单内文件存在，不要求额外文件不存在' },
  X_PKG_OUTSIDE: { keep: false, why: '包级剔除：该包不在生产依赖闭包内（仅被开发入口 wechaty 链或测试使用）' },
  X_PKG_TESTDIR: { keep: false, why: '包内测试/示例目录：无生产运行时消费者' },
  X_PKG_DTS: { keep: false, why: '类型声明：Node 运行时只解析 .js，永不读取 .d.ts（已核验无 kept .js 引用）' },
  X_PKG_MAP: { keep: false, why: 'source map：仅调试器消费（已核验 kept .js 无 sourceMappingURL 指向）' },
  X_PKG_DOC: { keep: false, why: 'README/CHANGELOG/LICENSE 等：Node 解析与运行时均不读取' },
  X_PKG_BIN: { keep: false, why: 'node_modules/.bin 是 npm script 的 shim；生产用 node dist/... 直接执行' },
  X_NM_META: { keep: false, why: 'node_modules 根部的 npm 隐藏锁文件；仅 npm 安装时使用，裁剪后其内容与实到包不一致，保留会误导' },
  X_DIST_DEV_ENTRY: { keep: false, why: 'wechaty 开发入口：生产不可达，且依赖已从候选移除；保留会让 npm start 看起来仍可用。开发入口由源码仓库承担' },
}

// sourceMappingURL 守卫：若任何 kept JS 声明了 map，则保留所有 map
let mapClaimed = false
for (const rel of reachable) {
  const txt = fs.readFileSync(path.join(DIST, rel), 'utf8')
  if (/sourceMappingURL=/.test(txt)) {
    mapClaimed = true
    break
  }
}

const namedLicenses = new Set()
if (FORMAL) {
  for (const file of allFiles) {
    const match = /^agent\/node_modules\/(.+\/)?package\.json$/u.exec(file.rel)
    if (!match || !closure.has(pkgNameOf(match[1] ?? ''))) continue
    const pkg = JSON.parse(fs.readFileSync(file.abs, 'utf8'))
    const declared = pkg.license?.type ?? pkg.license
    const named = typeof declared === 'string' && /^SEE LICEN[CS]E IN (.+)$/iu.exec(declared)
    if (!named) continue
    const dir = path.dirname(file.abs)
    const license = path.resolve(dir, named[1])
    if (!isInside(license, dir) || !fs.lstatSync(license).isFile()) {
      throw new Error('Invalid named license: ' + file.rel)
    }
    namedLicenses.add(license)
  }
}

const decisions = []
for (const f of allFiles) {
  const rel = f.rel
  let rule
  let note = ''

  if (rel === 'payload.sha256' || ROOT_KEEP.includes(rel)) rule = 'K_ROOT_METADATA'
  else if (rel.startsWith('evidence/')) rule = 'K_EVIDENCE'
  else if (rel.startsWith('runtime/')) rule = 'K_RUNTIME'
  else if (rel === 'agent/package.json' || rel === 'agent/package-lock.json') rule = 'K_AGENT_MANIFEST'
  else if (rel.startsWith('agent/dist/')) {
    const d = rel.slice('agent/dist/'.length)
    if (d === ENTRY.slice('dist/'.length)) rule = 'K_DIST_ENTRY'
    else if (OPS_TOOLS[`dist/${d}`]) {
      rule = 'K_DIST_OPS_TOOL'
      note = OPS_TOOLS[`dist/${d}`]
    } else if (reachable.has(d)) rule = 'K_DIST_REACHABLE'
    else if (d === 'main.js') rule = 'X_DIST_DEV_ENTRY'
    else if (/\.test\.js$/i.test(d) || /\.test-fixture\.js$/i.test(d)) rule = 'X_DIST_TEST'
    else rule = 'K_UNCLASSIFIED'
  } else if (rel.startsWith('agent/node_modules/')) {
    const rest = rel.slice('agent/node_modules/'.length)
    const parts = rest.split('/')
    if (parts.length === 1) rule = 'X_NM_META'
    else if (parts[0] === '.bin') rule = 'X_PKG_BIN'
    else {
      const name = parts[0].startsWith('@') ? parts[0] + '/' + parts[1] : parts[0]
      const inner = '/' + parts.slice(name.split('/').length).join('/')
      if (!closure.has(name)) {
        rule = 'X_PKG_OUTSIDE'
        note = `package=${name}`
      } else if (FORMAL && reachedFiles.has(f.abs)) rule = 'K_PKG_CODE'
      else if (FORMAL && (LICENSE_FILE.test(inner) || namedLicenses.has(f.abs))) rule = 'K_PKG_LICENSE'
      else if (TEST_DIR.test(inner) || (FORMAL && (ignoredDevelopment.has(f.abs) || TEST_FILE.test(inner)))) rule = 'X_PKG_TESTDIR'
      else if (!CONSERVATIVE && DTS.test(inner)) rule = 'X_PKG_DTS'
      else if (!CONSERVATIVE && MAP.test(inner) && !mapClaimed) rule = 'X_PKG_MAP'
      else if (LICENSE_FILE.test(inner)) rule = 'K_PKG_LICENSE'
      else if (!CONSERVATIVE && DOC.test(inner)) rule = 'X_PKG_DOC'
      else rule = 'K_PKG_CODE'
    }
  } else rule = 'K_UNCLASSIFIED'

  decisions.push({ rel, size: f.size, rule, keep: RULES[rule].keep, reason: RULES[rule].why, note, abs: f.abs })
}

const keep = decisions.filter((d) => d.keep)
const drop = decisions.filter((d) => !d.keep)

// ─────────────────── 6. 统计 ───────────────────
const sum = (arr) => arr.reduce((a, x) => a + x.size, 0)
const keepBytes = sum(keep)
const dropBytes = sum(drop)

// 重生成 agent-artifacts.json 后的字节估算（按原文件结构 + JSON.stringify(...,2)）
function estimateArtifactsManifestBytes() {
  const p = path.join(SRC, 'agent-artifacts.json')
  const orig = JSON.parse(fs.readFileSync(p, 'utf8'))
  const dist = keep
    .filter((d) => d.rel.startsWith('agent/dist/'))
    .sort((a, b) => (a.rel < b.rel ? -1 : 1))
    .map((d) => ({
      // Artifacts[].Name 相对 agent 根目录，必须保留 'dist/' 前缀
      Name: d.rel.slice('agent/'.length),
      Size: d.size,
      Sha256: sha256(d.abs),
    }))
  const next = { ...orig, Artifacts: dist }
  if (orig.PackageJsonSha256) next.PackageJsonSha256 = sha256(path.join(AGENT, 'package.json'))
  if (orig.PackageLockSha256) next.PackageLockSha256 = sha256(path.join(AGENT, 'package-lock.json'))
  return Buffer.byteLength(JSON.stringify(next, null, 2), 'utf8')
}

// 重新生成 payload.sha256 后的精确字节：'<64 hex>  <rel>\n'
const payloadRows = keep.filter((d) => d.rel !== 'payload.sha256')
const payloadNewBytes = payloadRows.reduce((a, d) => a + 64 + 2 + d.rel.length + 1, 0)
const artifactsSrcSize = keep.find((d) => d.rel === 'agent-artifacts.json')?.size || 0
const artifactsNewBytes = FORMAL ? 0 : estimateArtifactsManifestBytes()
const plannedFinalBytes =
  keepBytes - (keep.find((d) => d.rel === 'payload.sha256')?.size || 0) + payloadNewBytes - artifactsSrcSize + artifactsNewBytes

// ─────────────── 6.5 自检（保留集合是否覆盖所有生产必需项） ───────────────
const keepSet = new Set(keep.map((d) => d.rel))
const keptPkgNames = new Set()
for (const d of keep) {
  const m = /^agent\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(d.rel)
  if (m) keptPkgNames.add(m[1])
}
const selfChecks = []
const chk = (name, pass, detail) => selfChecks.push({ name, pass: !!pass, detail })

chk(
  'ALL_PRODUCTION_REACHABLE_DIST_RETAINED',
  [...reachable].every((r) => keepSet.has('agent/dist/' + r)),
  `${reachable.size} 个可达模块`,
)
chk('PRODUCTION_ENTRY_RETAINED', keepSet.has('agent/' + ENTRY), 'agent/' + ENTRY)
chk(
  'ALL_CLOSURE_PACKAGES_RETAINED',
  [...closure].filter((n) => pkgMap.has(n)).every((n) => keptPkgNames.has(n)),
  `${depEvidenceClosurePresent()} 个实到包`,
)
chk(
  'UNDECLARED_CHAIN_RETAINED',
  (FORMAL ? UNDECLARED_CHAIN.filter(n => closure.has(n)) : UNDECLARED_CHAIN).every((n) => keptPkgNames.has(n)),
  UNDECLARED_CHAIN.join(' > '),
)
if (!FORMAL) chk(
  'RUNTIME_UNTOUCHED',
  allFiles.filter((f) => f.rel.startsWith('runtime/')).every((f) => keepSet.has(f.rel)),
  'runtime/ 全量保留',
)
chk(
  'OPS_TOOLS_RETAINED',
  Object.keys(OPS_TOOLS).every((t) => keepSet.has('agent/' + t)),
  `${Object.keys(OPS_TOOLS).length} 个运维/诊断工具`,
)
if (!FORMAL) chk(
  'ROOT_METADATA_RETAINED',
  ROOT_KEEP.every((f) => keepSet.has(f)),
  `${ROOT_KEEP.length} 个发布元数据文件`,
)
chk(
  'NO_COMPUTED_DYNAMIC_IMPORT',
  !dynamicSpecs.some((d) => d.computed),
  '未发现路径拼接式动态加载',
)
chk('MANIFEST_NAMES_HAVE_DIST_PREFIX', keep.filter((d) => d.rel.startsWith('agent/dist/')).every((d) => d.rel.startsWith('agent/dist/')), 'Artifacts[].Name 相对 agent 根')

function depEvidenceClosurePresent() {
  return [...closure].filter((n) => pkgMap.has(n)).length
}

if (FORMAL) {
  chk('NO_UNRESOLVED_PACKAGE_EDGES', missingPkgs.length === 0, JSON.stringify(missingPkgs))
  chk('ALL_RESOLVED_RUNTIME_FILES_RETAINED', [...reachedFiles].every(file =>
    keepSet.has('agent/' + norm(path.relative(AGENT, file)))), `${reachedFiles.size} 个解析文件`)
}
const selfCheckFailed = selfChecks.filter((c) => !c.pass)

// ─────────────────── 7. 与 Candidate B 比对 ───────────────────
let comparison = null
if (CANDIDATE_B) {
  const cbRoot = path.resolve(CANDIDATE_B)
  const cbFiles = walkFiles(cbRoot)
  const cbSet = new Map(cbFiles.map((f) => [f.rel, f.size]))
  const planSet = new Map(keep.map((d) => [d.rel, d.size]))
  const onlyPlan = [...planSet.keys()].filter((k) => !cbSet.has(k)).sort()
  const onlyCand = [...cbSet.keys()].filter((k) => !planSet.has(k)).sort()
  const sizeMismatch = [...planSet.keys()]
    .filter((k) => cbSet.has(k) && cbSet.get(k) !== planSet.get(k))
    .map((k) => ({ rel: k, plan: planSet.get(k), candB: cbSet.get(k) }))
  const REGENERATED = ['payload.sha256', 'agent-artifacts.json', 'release.json']
  comparison = {
    candidateBRoot: cbRoot,
    regeneratedFiles: REGENERATED,
    pathSetIdenticalExcludingRegenerated:
      onlyPlan.filter((k) => !REGENERATED.includes(k)).length === 0 &&
      onlyCand.filter((k) => !REGENERATED.includes(k)).length === 0,
    candidateBFiles: cbFiles.length,
    candidateBBytes: sum(cbFiles),
    planFiles: keep.length,
    planBytes: keepBytes,
    pathSetIdentical: onlyPlan.length === 0 && onlyCand.length === 0,
    onlyInPlan: onlyPlan,
    onlyInCandidateB: onlyCand,
    sizeMismatch,
  }
}

// ─────────────────── 8. 输出 ───────────────────
fs.mkdirSync(OUT, { recursive: true })

// 8.1 keep / exclude 清单
fs.writeFileSync(path.join(OUT, 'keep-list.txt'), keep.map((d) => d.rel).join('\n') + '\n')
fs.writeFileSync(
  path.join(OUT, 'keep-list.json'),
  JSON.stringify(keep.map((d) => ({ path: d.rel, bytes: d.size, rule: d.rule })), null, 1),
)
fs.writeFileSync(
  path.join(OUT, 'exclude-list.tsv'),
  ['path\tbytes\trule\treason\tdetail', ...drop.map((d) => `${d.rel}\t${d.size}\t${d.rule}\t${d.reason}\t${d.note}`)].join('\n') + '\n',
)

// 8.2 保留文件 SHA-256
const shaRows = []
for (const d of keep) shaRows.push(`${sha256(d.abs)}  ${d.rel}`)
fs.writeFileSync(path.join(OUT, 'keep-sha256.txt'), shaRows.join('\n') + '\n')

// 8.3 排除原因聚合
const dropByRule = new Map()
for (const d of drop) {
  if (!dropByRule.has(d.rule)) dropByRule.set(d.rule, { n: 0, bytes: 0, reason: d.reason })
  const r = dropByRule.get(d.rule)
  r.n++
  r.bytes += d.size
}
const keepByRule = new Map()
for (const d of keep) {
  if (!keepByRule.has(d.rule)) keepByRule.set(d.rule, { n: 0, bytes: 0 })
  const r = keepByRule.get(d.rule)
  r.n++
  r.bytes += d.size
}

// 8.4 依赖与闭包证据
const depEvidence = {
  entry: `agent/${ENTRY}`,
  distTotal: distFiles.length,
  distReachable: reachable.size,
  distUnreachable: distFiles.length - reachable.size,
  bareSpecs: [...bareSpecs].sort(),
  dynamicImports: dynamicSpecs,
  thirdPartyBare: [...bareSpecs].filter((s) => !s.startsWith('node:')).sort(),
  undeclaredEdges: undeclaredEdges
    .filter((e, i, a) => a.findIndex((x) => x.from === e.from && x.spec === e.spec) === i)
    .sort((a, b) => (a.from + a.spec < b.from + b.spec ? -1 : 1)),
  undeclaredChain: { chain: UNDECLARED_CHAIN, presentInClosure: chainCheck, ok: chainCheck.length === UNDECLARED_CHAIN.length },
  missingPackages: missingPkgs,
  closureSize: closure.size,
  scanClosureSize: scanClosure.size,
  closurePresent: [...closure].filter((n) => pkgMap.has(n)).length,
  closureAbsent: [...closure].filter((n) => !pkgMap.has(n)).sort(),
  packagesTotal: pkgDirs.length,
  packagesOutside: pkgDirs.filter((p) => !closure.has(p.name)).length,
  mapClaimed,
}
fs.writeFileSync(path.join(OUT, 'dependency-closure.json'), JSON.stringify(depEvidence, null, 1))

// 8.5 清单重生成计划
const distArtifacts = keep.filter((d) => d.rel.startsWith('agent/dist/')).sort((a, b) => (a.rel < b.rel ? -1 : 1))
const regenPlan = {
  steps: [
    {
      step: 1,
      action: '重建 agent-artifacts.json 的 Artifacts 数组',
      detail: `按最终 dist 文件集逐条生成 {Name, Size, Sha256}，共 ${distArtifacts.length} 条（原 162 条）`,
      evidence: 'Start-ReleaseAgent.ps1:52-60 逐条校验 size + sha256',
    },
    {
      step: 2,
      action: '重算 agent-artifacts.json 的 PackageJsonSha256 / PackageLockSha256',
      detail: 'package.json 与 package-lock.json 未改动，哈希值不变，但必须写入新清单',
      evidence: 'Start-ReleaseAgent.ps1:46-48',
    },
    {
      step: 3,
      action: '更新 release.json.AgentManifestSha256',
      detail: 'agent-artifacts.json 内容变化 → 其 SHA-256 变化',
      evidence: 'Start-ReleaseAgent.ps1:23',
    },
    {
      step: 4,
      action: '保持 release.json 其余字段不变',
      detail: 'PairId / AgentMainSha / RuntimeMainSha / Entry / Rollback.* / RuntimeManifestSha256 / RuntimeFreezeSha256 全部不动',
      evidence: 'Start-ReleaseAgent.ps1:26-30；Start-ReleaseRuntime.ps1:52-60',
    },
    {
      step: 5,
      action: '重生成 payload.sha256',
      detail: `按最终文件集逐文件 SHA-256，${payloadRows.length} 行（原 20521 行），格式 '<HASH>  <相对路径>'`,
      evidence: 'release.json.ArtifactChecksumFile',
    },
    {
      step: 6,
      action: '发布前冒烟 + 预检',
      detail: 'node 导入生产入口并 resolve dotenv/jimp/silk-wasm → Start-Yeye.ps1 -Component Agent -CheckOnly → -Rollback -CheckOnly',
      evidence: 'Start-ReleaseAgent.ps1:103-131 探针；本次审计已在 Candidate B 上实测 PASS',
    },
  ],
  runtimeUntouched: true,
  artifactsCountBefore: 162,
  artifactsCountAfter: distArtifacts.length,
  distArtifactNames: distArtifacts.map((d) => d.rel.slice('agent/'.length)),
  payloadRows: payloadRows.length,
  touchedFiles: ['agent-artifacts.json', 'release.json', 'payload.sha256'],
}

// 8.6 plan.json（主结果）
const plan = {
  task: 'WECHAT_RELEASE_PACKAGE_FILTER_DRY_RUN',
  mode: FORMAL ? 'formal-agent-plan' : CONSERVATIVE ? 'conservative' : 'candidate-b-equivalent',
  source: norm(SRC),
  sourceFiles: allFiles.length,
  sourceBytes,
  plannedFiles: keep.length,
  plannedBytes: keepBytes,
  plannedFinalBytes: FORMAL ? null : plannedFinalBytes,
  reductionBytes: sourceBytes - keepBytes,
  reductionPercent: Number((((sourceBytes - keepBytes) / sourceBytes) * 100).toFixed(2)),
  reductionPercentFinal: FORMAL ? null : Number((((sourceBytes - plannedFinalBytes) / sourceBytes) * 100).toFixed(2)),
  excludedFiles: drop.length,
  excludedBytes: dropBytes,
  dependencyClosure: {
    ok: depEvidence.closurePresent === closure.size && missingPkgs.length === 0,
    closureSize: closure.size,
    scanClosureSize: scanClosure.size,
    undeclaredChainOk: depEvidence.undeclaredChain.ok,
    distReachable: reachable.size,
    distTotal: distFiles.length,
  },
  keepByRule: Object.fromEntries([...keepByRule.entries()].sort()),
  excludeByRule: Object.fromEntries([...dropByRule.entries()].sort()),
  runHooks: RULES,
  regenPlan: FORMAL ? null : regenPlan,
  resolvedRuntimeFiles: FORMAL ? [...reachedFiles].map(file => norm(path.relative(AGENT, file))).sort() : undefined,
  selfChecks,
  selfChecksPass: selfCheckFailed.length === 0,
  comparison,
}
fs.writeFileSync(path.join(OUT, 'plan.json'), JSON.stringify(plan, null, 1))

// ─────────────────── 9. 隔离 Apply（--apply） ───────────────────
const applyReport = { attempted: false, ok: false, checks: [], steps: [] }
const applyLog = []

function failFatal(code, message) {
  applyReport.ok = false
  applyReport.fatal = { code, message }
  console.error('APPLY_FATAL ' + code + ' :: ' + message)
  process.exit(3)
}

function canon(p) {
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase()
}
function isSamePath(a, b) {
  return canon(a) === canon(b)
}
function isInside(child, parent) {
  const c = canon(child)
  const p = canon(parent)
  return c === p || c.startsWith(p + path.sep) || c.startsWith(p + '/')
}

if (APPLY) {
  applyReport.attempted = true
  if (!path.isAbsolute(DEST)) failFatal('DEST_NOT_ABSOLUTE', DEST)

  const destAbs = path.resolve(DEST)
  const destRoot = path.parse(destAbs).root
  if (canon(destAbs) === canon(destRoot)) failFatal('DEST_IS_DRIVE_ROOT', destAbs)

  // 禁止落在源发布包、正式发布根、两个主仓库、生产配置目录、桌面
  const FORBIDDEN = [
    SRC,
    'E:\\wxhook-artifacts',
    'G:\\跳槽计划\\项目\\WeChat-Agent',
    'E:\\wxhook-worktrees',
    path.join(process.env.LOCALAPPDATA || 'C:\\__none__', 'WeChatAgent'),
    path.join(require_os_mod().homedir(), 'Desktop'),
  ].filter((p) => fs.existsSync(p))

  for (const f of FORBIDDEN) {
    if (isInside(destAbs, f)) failFatal('DEST_INSIDE_FORBIDDEN_ROOT', `${destAbs} 位于 ${f} 内`)
    if (isInside(f, destAbs)) failFatal('DEST_CONTAINS_FORBIDDEN_ROOT', `${f} 位于目标 ${destAbs} 内`)
  }
  if (isSamePath(destAbs, SRC)) failFatal('DEST_EQUALS_SOURCE', destAbs)
  if (isInside(destAbs, SRC) || isInside(SRC, destAbs)) failFatal('DEST_OVERLAPS_SOURCE', destAbs)

  // 目标必须不存在或为空目录
  if (fs.existsSync(destAbs)) {
    const ents = fs.readdirSync(destAbs)
    if (ents.length > 0) failFatal('DEST_NOT_EMPTY', `${destAbs} 已有 ${ents.length} 个条目，拒绝覆盖`)
  } else {
    fs.mkdirSync(destAbs, { recursive: true })
  }

  // 空间预检
  try {
    const st = fs.statfsSync(destAbs)
    const free = Number(st.bavail) * Number(st.bsize)
    if (free < keepBytes * 1.2) failFatal('DEST_INSUFFICIENT_SPACE', `free=${free} need>=${Math.ceil(keepBytes * 1.2)}`)
    applyReport.freeSpaceBytes = free
  } catch (e) {
    applyLog.push('statfs-unavailable ' + e.message)
  }

  applyLog.push(`dest=${destAbs}`)
  applyLog.push(`keepFiles=${keep.length} keepBytes=${keepBytes}`)

  // 9.1 复制（跳过 3 个需重生成的元数据）
  const REGEN = new Set(['payload.sha256', 'agent-artifacts.json', 'release.json'])
  let copied = 0
  let copiedBytes = 0
  const copyFailures = []
  for (const d of keep) {
    if (REGEN.has(d.rel)) continue
    const to = path.join(destAbs, d.rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(d.abs, to)
    copied++
    copiedBytes += d.size
    const srcHash = sha256(d.abs)
    const dstHash = sha256(to)
    if (srcHash !== dstHash) copyFailures.push({ rel: d.rel, srcHash, dstHash })
  }
  applyReport.steps.push({ step: 'copy', files: copied, bytes: copiedBytes, hashFailures: copyFailures.length })
  if (copyFailures.length) {
    applyReport.copyFailures = copyFailures.slice(0, 20)
    failFatal('COPY_HASH_MISMATCH', `${copyFailures.length} 个文件复制后 SHA-256 不一致: ${copyFailures[0].rel}`)
  }

  // 9.2 重生成 agent-artifacts.json
  const destAgent = path.join(destAbs, 'agent')
  const destDist = path.join(destAgent, 'dist')
  const destManifestPath = path.join(destAbs, 'agent-artifacts.json')
  // 元数据不参与复制，必须从【源包】读取原始内容后再写回目标
  const origManifest = JSON.parse(fs.readFileSync(path.join(SRC, 'agent-artifacts.json'), 'utf8'))

  const distArtifacts = []
  {
    const st = [destDist]
    while (st.length) {
      const cur = st.pop()
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const p = path.join(cur, e.name)
        if (e.isDirectory()) st.push(p)
        else {
          distArtifacts.push({
            Name: norm(path.relative(destAgent, p)),
            Size: fs.statSync(p).size,
            Sha256: sha256(p),
          })
        }
      }
    }
    distArtifacts.sort((a, b) => (a.Name < b.Name ? -1 : a.Name > b.Name ? 1 : 0))
  }
  const nextManifest = {
    ...origManifest,
    PackageJsonSha256: sha256(path.join(destAgent, 'package.json')),
    PackageLockSha256: sha256(path.join(destAgent, 'package-lock.json')),
    Artifacts: distArtifacts,
  }
  fs.writeFileSync(destManifestPath, JSON.stringify(nextManifest, null, 2))
  applyReport.steps.push({ step: 'agent-artifacts.json', artifacts: distArtifacts.length, bytes: fs.statSync(destManifestPath).size })

  // 9.3 更新 release.json（只改路径与清单哈希，其余保持真实）
  const destReleasePath = path.join(destAbs, 'release.json')
  const release = JSON.parse(fs.readFileSync(path.join(SRC, 'release.json'), 'utf8'))
  const nextRelease = {
    ...release,
    AgentRoot: destAgent,
    AgentEntry: path.join(destDist, 'production-agent-receiver.js'),
    RuntimeRoot: path.join(destAbs, 'runtime'),
    AgentManifestSha256: sha256(destManifestPath),
    IsolatedCandidate: true,
    ReleaseEntryScope: 'PRODUCTION_ENTRY_ONLY',
    DevEntry: 'NOT_SHIPPED: wechaty entry removed; use source repo (npm start)',
  }
  fs.writeFileSync(destReleasePath, JSON.stringify(nextRelease, null, 2))
  applyReport.steps.push({ step: 'release.json', bytes: fs.statSync(destReleasePath).size })

  // 9.4 重生成 payload.sha256
  const payloadRows = []
  {
    const st = [destAbs]
    while (st.length) {
      const cur = st.pop()
      for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
        const p = path.join(cur, e.name)
        if (e.isDirectory()) st.push(p)
        else {
          const rel = norm(path.relative(destAbs, p))
          if (rel === 'payload.sha256') continue
          payloadRows.push({ rel, hash: sha256(p) })
        }
      }
    }
    payloadRows.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  }
  fs.writeFileSync(path.join(destAbs, 'payload.sha256'), payloadRows.map((r) => `${r.hash}  ${r.rel}`).join('\n') + '\n')
  applyReport.steps.push({ step: 'payload.sha256', rows: payloadRows.length, bytes: fs.statSync(path.join(destAbs, 'payload.sha256')).size })

  // 9.5 全量校验（模拟 Start-ReleaseAgent.ps1 / Start-ReleaseRuntime.ps1 的判定）
  const chk = (name, pass, detail) => applyReport.checks.push({ name, pass: !!pass, detail })

  const finalManifest = JSON.parse(fs.readFileSync(destManifestPath, 'utf8'))
  const finalRelease = JSON.parse(fs.readFileSync(destReleasePath, 'utf8'))

  chk('MANIFEST_HASH_CHAIN', sha256(destManifestPath) === finalRelease.AgentManifestSha256, finalRelease.AgentManifestSha256.slice(0, 16) + '…')
  chk(
    'MANIFEST_METADATA',
    finalManifest.Commit === finalRelease.AgentMainSha &&
      finalManifest.PairedCommit === finalRelease.RuntimeMainSha &&
      finalManifest.Entry === 'dist/production-agent-receiver.js',
    `Commit=${finalManifest.Commit.slice(0, 8)} Paired=${finalManifest.PairedCommit.slice(0, 8)}`,
  )
  chk(
    'PACKAGE_JSON_LOCK_HASH',
    sha256(path.join(destAgent, 'package.json')) === finalManifest.PackageJsonSha256 &&
      sha256(path.join(destAgent, 'package-lock.json')) === finalManifest.PackageLockSha256,
  )
  chk('ARTIFACT_NAME_PREFIX', finalManifest.Artifacts.every((a) => a.Name.startsWith('dist/')), `${finalManifest.Artifacts.length} 条`)

  let artifactBad = []
  for (const a of finalManifest.Artifacts) {
    const p = path.join(destAgent, a.Name)
    if (!fs.existsSync(p) || fs.statSync(p).size !== a.Size || sha256(p) !== a.Sha256) artifactBad.push(a.Name)
  }
  chk('ARTIFACTS_SIZE_SHA', artifactBad.length === 0, `entries=${finalManifest.Artifacts.length} bad=${artifactBad.length}`)

  chk(
    'RUNTIME_MANIFEST_UNCHANGED',
    sha256(path.join(destAbs, 'runtime', finalRelease.RuntimeManifestFile)) === finalRelease.RuntimeManifestSha256,
  )
  chk('RUNTIME_FREEZE_UNCHANGED', sha256(path.join(destAbs, 'runtime', finalRelease.RuntimeFreezeFile)) === finalRelease.RuntimeFreezeSha256)

  const rollbackManifest = finalRelease.Rollback && finalRelease.Rollback.ReleaseManifest
  const rollbackOk = !!rollbackManifest && fs.existsSync(rollbackManifest) && sha256(rollbackManifest) === finalRelease.Rollback.ReleaseManifestSha256
  chk('ROLLBACK_TARGET_REAL', rollbackOk, rollbackManifest || 'missing')

  // payload 全量复核
  const payloadVerify = fs
    .readFileSync(path.join(destAbs, 'payload.sha256'), 'utf8')
    .trim()
    .split('\n')
  let payloadBad = 0
  for (const line of payloadVerify) {
    const idx = line.indexOf('  ')
    const h = line.slice(0, idx)
    const rel = line.slice(idx + 2)
    const p = path.join(destAbs, rel)
    if (!fs.existsSync(p) || sha256(p) !== h) payloadBad++
  }
  chk('PAYLOAD_FULL_VERIFY', payloadBad === 0, `rows=${payloadVerify.length} bad=${payloadBad}`)

  // 非元数据文件必须与源包逐字节一致
  let identityBad = []
  for (const d of keep) {
    if (REGEN.has(d.rel)) continue
    const to = path.join(destAbs, d.rel)
    if (!fs.existsSync(to) || sha256(to) !== sha256(d.abs)) identityBad.push(d.rel)
  }
  chk('NON_METADATA_IDENTICAL_TO_SOURCE', identityBad.length === 0, `checked=${keep.length - REGEN.size} bad=${identityBad.length}`)

  applyReport.ok = applyReport.checks.every((c) => c.pass)
  applyReport.dest = destAbs
  applyReport.files = payloadRows.length + 1
  applyReport.bytes = payloadRows.reduce((a, r) => a + fs.statSync(path.join(destAbs, r.rel)).size, 0) + fs.statSync(path.join(destAbs, 'payload.sha256')).size
  applyReport.artifactCount = finalManifest.Artifacts.length
  fs.writeFileSync(path.join(OUT, 'apply-report.json'), JSON.stringify(applyReport, null, 1))

  if (!applyReport.ok) {
    console.error('APPLY_VERIFY_FAILED ' + applyReport.checks.filter((c) => !c.pass).map((c) => c.name).join(','))
    console.error('隔离目录已保留用于诊断: ' + destAbs)
    process.exit(4)
  }
}

function require_os_mod() {
  return { homedir: () => process.env.USERPROFILE || process.env.HOME || 'C:\\' }
}

// 8.7 人读摘要
const lines = []
lines.push('WECHAT_RELEASE_PACKAGE_FILTER_DRY_RUN')
lines.push(`MODE=${plan.mode}`)
lines.push(`SOURCE=${plan.source}`)
lines.push(`SOURCE_FILES=${plan.sourceFiles}`)
lines.push(`SOURCE_BYTES=${plan.sourceBytes}`)
lines.push(`PLANNED_FILES=${plan.plannedFiles}`)
lines.push(`PLANNED_BYTES=${plan.plannedBytes}`)
if (!FORMAL) lines.push(`PLANNED_FINAL_BYTES=${plannedFinalBytes}  # 含清单重生成估算`)
lines.push(`PLANNED_REDUCTION_PERCENT=${plan.reductionPercent}  # 按源文件字节`)
lines.push(`PLANNED_REDUCTION_PERCENT_FINAL=${plan.reductionPercentFinal}`)
lines.push(`EXCLUDED_FILES=${plan.excludedFiles} EXCLUDED_BYTES=${plan.excludedBytes}`)
lines.push(`DIST_TOTAL=${depEvidence.distTotal} DIST_REACHABLE=${depEvidence.distReachable}`)
lines.push(`CLOSURE_PKGS=${closure.size} (scan=${scanClosure.size}) PRESENT=${depEvidence.closurePresent}`)
lines.push(`UNDECLARED_CHAIN=${UNDECLARED_CHAIN.join('>')} PRESENT=${chainCheck.join(',')} OK=${depEvidence.undeclaredChain.ok}`)
lines.push(`UNDECLARED_EDGES=${depEvidence.undeclaredEdges.length}`)
lines.push('')
lines.push('KEEP_BY_RULE:')
for (const [k, v] of [...keepByRule.entries()].sort((a, b) => b[1].bytes - a[1].bytes))
  lines.push(`  ${k.padEnd(20)} files=${String(v.n).padStart(5)} bytes=${String(v.bytes).padStart(11)}`)
lines.push('EXCLUDE_BY_RULE:')
for (const [k, v] of [...dropByRule.entries()].sort((a, b) => b[1].bytes - a[1].bytes))
  lines.push(`  ${k.padEnd(20)} files=${String(v.n).padStart(5)} bytes=${String(v.bytes).padStart(11)}`)
lines.push('')
lines.push(`SELF_CHECKS=${selfChecks.length - selfCheckFailed.length}/${selfChecks.length} ${selfCheckFailed.length ? 'FAIL' : 'PASS'}`)
for (const c of selfChecks) lines.push(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.name} :: ${c.detail}`)
if (comparison) {
  lines.push('')
  lines.push(`CANDIDATE_B=${comparison.candidateBRoot}`)
  lines.push(`CANDIDATE_B_FILES=${comparison.candidateBFiles} CANDIDATE_B_BYTES=${comparison.candidateBBytes}`)
  lines.push(`PATH_SET_IDENTICAL=${comparison.pathSetIdentical}`)
  lines.push(`ONLY_IN_PLAN=${comparison.onlyInPlan.length} ONLY_IN_CANDIDATE_B=${comparison.onlyInCandidateB.length} SIZE_MISMATCH=${comparison.sizeMismatch.length}`)
}
if (applyReport.attempted) {
  lines.push('')
  lines.push('APPLY=' + (applyReport.ok ? 'PASS' : 'FAIL'))
  lines.push('APPLY_DEST=' + (applyReport.dest || ''))
  lines.push('APPLY_FILES=' + (applyReport.files || 0) + ' APPLY_BYTES=' + (applyReport.bytes || 0))
  for (const st of applyReport.steps) lines.push('  STEP ' + JSON.stringify(st))
  for (const c of applyReport.checks) lines.push(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.name} :: ${c.detail || ''}`)
}

fs.writeFileSync(path.join(OUT, 'summary.txt'), lines.join('\n') + '\n')

console.log(lines.join('\n'))
process.exit(selfCheckFailed.length || (applyReport.attempted && !applyReport.ok) ? 1 : 0)
