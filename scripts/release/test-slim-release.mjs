#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildFingerprint, checkSource, entry, files, inside, json, options, required, save, sha256, verifyRelease } from './build-slim-release.mjs'

const ownFile = fileURLToPath(import.meta.url)
const filter = fileURLToPath(new URL('./filter-dry-run.mjs', import.meta.url))

function evidenceFor(args, ...readOnlyRoots) {
  const evidence = fs.realpathSync(required(args, 'evidence'))
  for (const root of readOnlyRoots) {
    assert(!inside(evidence, root) && !inside(root, evidence), 'Evidence overlaps a protected tree')
  }
  return evidence
}

function sandbox(evidence) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yeye-release-tests-'))
  const guard = path.join(root, 'offline.cjs')
  fs.writeFileSync(guard, String.raw`
const net = require('node:net')
const dgram = require('node:dgram')
const tls = require('node:tls')
const pipe = /^\\\\\.\\pipe\\(?:dsh-(?:ambient|memory-log-persist)-|wechat-agent-ack-|owner-chat-test-|owner-(?:alias|private|dispatch|delivery)-|synthetic-image-(?:admission|intent)-|image-outbound-e2e-|summary-|response-write-|ambient-intent-|contextual-generation-test-|gflow-failure-test-|group-flow-test-|group-creation-(?:test|restart)-|group-edit-test-)[a-z0-9_-]+$/i
const loopback = new Set(['localhost', '::1', '127.0.0.1'])
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const value = Array.isArray(args[0]) ? args[0][0] : args[0]
  const socketPath = value?.path ?? (typeof value === 'string' ? value : null)
  const host = value?.host ?? value?.hostname ?? (typeof args[1] === 'string' ? args[1] : 'localhost')
  if (socketPath ? !pipe.test(socketPath) : !loopback.has(host)) throw Error('Offline tests blocked a connection')
  return connect.apply(this, args)
}
const listen = net.Server.prototype.listen
net.Server.prototype.listen = function (...args) {
  const socketPath = args[0]?.path ?? (typeof args[0] === 'string' ? args[0] : null)
  if (socketPath && !pipe.test(socketPath)) throw Error('Offline tests blocked a named pipe listener')
  return listen.apply(this, args)
}
dgram.createSocket = () => { throw Error('Offline tests blocked UDP') }
tls.connect = () => { throw Error('Offline tests blocked TLS') }
`)
  const dotenv = path.join(root, 'fixtures.env')
  fs.writeFileSync(dotenv, '')
  const env = Object.fromEntries(['SystemRoot', 'ComSpec', 'WINDIR', 'PATHEXT'].filter(k => process.env[k]).map(k => [k, process.env[k]]))
  Object.assign(env, {
    PATH: path.dirname(process.execPath) + path.delimiter + path.join(env.SystemRoot, 'System32'),
    TEMP: root, TMP: root, HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, DOTENV_CONFIG_PATH: dotenv,
    NODE_OPTIONS: '--require="' + guard.split(path.sep).join('/') + '"',
  })
  return { root, env, evidence }
}

function capture(program, argv, logfile, runOptions) {
  const fd = fs.openSync(logfile, 'wx')
  try {
    execFileSync(program, argv, { ...runOptions, stdio: ['ignore', fd, fd], timeout: 10 * 60_000 })
  } finally {
    fs.closeSync(fd)
  }
}

function sourceTest(args) {
  const source = fs.realpathSync(required(args, 'source'))
  const repo = fs.realpathSync(required(args, 'repo'))
  const evidence = evidenceFor(args, source, repo)
  const agentSha = required(args, 'agent-sha')
  checkSource(repo, source, agentSha)
  assert(!inside(source, repo), 'Source tests must run from an isolated archive')
  const { env } = sandbox(evidence)
  const installEnv = { ...env }
  // Installation uses the registry. Only the committed lock and package files
  // are read, and dependency lifecycle scripts are disabled.
  delete installEnv.NODE_OPTIONS
  capture(env.ComSpec, ['/d', '/c', 'npm.cmd', 'ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
    path.join(evidence, 'source-install.log'), { cwd: source, env: installEnv })
  const pkg = json(path.join(source, 'package.json'))
  const testScript = String(pkg?.scripts?.test ?? '')
  for (const requiredSuite of [
    'dist/google-flow-image-generation.test.js',
    'dist/memory-quality-eval-v1.test.js',
    'dist/doubao-tts.test.js',
    'dist/doubao-tts-preview.test.js',
    'dist/natural-voice-reply.test.js',
  ]) {
    assert(testScript.includes(requiredSuite), 'package.json scripts.test missing required suite: ' + requiredSuite)
  }
  capture(env.ComSpec, ['/d', '/c', 'npm.cmd', 'test'], path.join(evidence, 'source-npm-test.log'), { cwd: source, env })
  checkSource(repo, source, agentSha, true)
  const receipt = { result: 'PASS', source, agentSha, node: process.version, buildFingerprint: buildFingerprint(source) }
  save(path.join(evidence, 'source-test.json'), receipt)
  console.log('FULL_NPM_TEST=PASS')
}

export function snapshotProduction(powerShell = 'powershell.exe') {
  const code = String.raw`
$p=Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
  $_.Name -in @('Weixin.exe','WeixinHook.UI.exe') -or
  ($_.Name -eq 'node.exe' -and $_.CommandLine -match 'production-agent-receiver\.js.*WeChat-Agent-Production')
}
$items=@($p | Sort-Object ProcessId | ForEach-Object {
  [ordered]@{ name=$_.Name; pid=$_.ProcessId; executable=$_.ExecutablePath;
    started=$_.CreationDate.ToUniversalTime().ToString('o'); entry=if($_.Name -eq 'node.exe'){
      [regex]::Match($_.CommandLine,'(?i)[A-Z]:[^"\r\n]*?production-agent-receiver\.js').Value
    }else{''} }
})
[ordered]@{processes=$items; pipe=([IO.Directory]::GetFiles('\\.\pipe\') -contains '\\.\pipe\WeChat-Agent-Production')} | ConvertTo-Json -Depth 4 -Compress
`
  // Use encoded UTF-16 for the Windows PowerShell child, not shell interpolation.
  const result = execFileSync(powerShell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(code, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 30_000 })
  return JSON.parse(result.trim())
}

function licenseCheck(agent) {
  const nm = path.join(agent, 'node_modules')
  const licenseName = /^(licen[cs]e|notice|copying|copyright)(?:[.-][a-z0-9._-]+)?$/iu
  assert.match(fs.readFileSync(path.join(agent, 'LICENSE'), 'utf8'), /Apache License\s+Version 2\.0/u)
  const manifests = files(nm).filter(rel => /(?:^|\/node_modules\/)(?:@[^/]+\/)?[^/]+\/package\.json$/u.test(rel))
  assert(manifests.length > 0)
  for (const rel of manifests) {
    const location = path.join(nm, rel)
    const root = path.dirname(location)
    const meta = json(location)
    const declared = meta.license?.type ?? meta.license ?? meta.licenses
    const named = typeof declared === 'string' && /^SEE LICEN[CS]E IN (.+)$/iu.exec(declared)
    if (named) {
      const target = path.resolve(root, named[1])
      assert(inside(target, root) && fs.statSync(target).isFile(), 'Missing named license: ' + rel)
    }
    assert(declared || files(root).some(p => !p.startsWith('node_modules/') && licenseName.test(path.basename(p))),
      'Package has no retained license or declaration: ' + rel)
  }
  return manifests.length
}

async function smoke(args) {
  const profile = process.env.LOCALAPPDATA
  assert(profile && /^yeye-release-tests-/u.test(path.basename(profile)) &&
    fs.existsSync(path.join(profile, 'offline.cjs')), 'Smoke probes require an isolated profile')
  const root = fs.realpathSync(required(args, 'release'))
  const agent = path.join(root, 'agent')
  const plan = json(required(args, 'plan'))
  assert(plan.selfChecksPass && plan.dependencyClosure.ok)
  const load = name => import(pathToFileURL(path.join(agent, name)).href)
  const require = createRequire(path.join(agent, entry))
  for (const name of plan.resolvedRuntimeFiles.filter(name => name.startsWith('dist/') && name.endsWith('.js'))) await load(name)
  for (const name of ['dotenv/config', 'jimp', 'silk-wasm', 'phin', 'centra', 'follow-redirects', 'string_decoder/']) {
    assert(inside(require.resolve(name), path.join(agent, 'node_modules')), 'Dependency escaped release: ' + name)
  }
  console.log('DEPENDENCY_CLOSURE=PASS')
  console.log('PRODUCTION_IMPORT=PASS')

  const Jimp = require('jimp')
  const image = new Jimp(4, 4, 0xff0000ff)
  for (const mime of ['image/png', 'image/jpeg', 'image/tiff']) {
    const encoded = await image.getBufferAsync(mime)
    const decoded = await Jimp.read(encoded)
    assert.equal(decoded.resize(2, 2).bitmap.width, 2, mime)
  }
  const gif = Buffer.from('R0lGODlhAQABAIABAP///wAAACwAAAAAAQABAAACAkQBADs=', 'base64')
  assert.equal((await Jimp.read(gif)).bitmap.width, 1)

  const pcm = Buffer.alloc(32000)
  const { DoubaoTtsClient } = await load('dist/doubao-tts.js')
  const tts = new DoubaoTtsClient('synthetic', undefined, undefined, async () => new Response([
    '{"event":"ready"}', JSON.stringify({ event: 'audio', audio: pcm.toString('base64') }),
    '{"event":"final","is_final":true,"reason":"TTS_STREAM_FINAL_REASON_CLOSED"}',
  ].join('\n')))
  const { encodeVoiceSilk, validateVoiceSilk } = await load('dist/voice-silk.js')
  const { silk, durationMs } = await encodeVoiceSilk(await tts.synthesize('合成验收', AbortSignal.timeout(5000)))
  assert.equal(durationMs, 1000)
  assert.equal(validateVoiceSilk(silk), 1000)
  const decoded = await require('silk-wasm').decode(silk, 16000)
  assert.equal(decoded.data.length, pcm.length)

  const filePath = path.join(process.env.LOCALAPPDATA, 'legacy-memory.json')
  const { MemoryText } = await load('dist/memory-models.js')
  const { MemoryStore } = await load('dist/memory-store.js')
  const record = {
    memoryId: 'legacy-1', scopeType: 'OWNER', scopeId: 'fixture-owner', content: '合成记忆',
    contentHash: MemoryText.hash('合成记忆'), visibility: 'SHARED', origin: 'EXPLICIT_OWNER',
    sourceConversationType: 'GROUP', sourceConversationId: 'fixture@chatroom', sourceSenderId: 'fixture-owner',
    createdAt: 1, updatedAt: 1, isDeleted: false,
  }
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, records: [record, { ...record, memoryId: 'deleted', isDeleted: true }] }))
  const old = sha256(filePath)
  const store = new MemoryStore({ filePath, log: () => {} })
  assert(store.isEnabled)
  assert.deepEqual(store.retrieve([{ scopeType: 'OWNER', scopeId: 'fixture-owner', visibility: 'SHARED' }], 5).map(r => r.memoryId), ['legacy-1'])
  assert.equal(sha256(filePath), old)

  Object.assign(process.env, { OPENAI_API_BASE: 'https://synthetic.invalid', OPENAI_API_KEY: 'synthetic',
    OPENAI_MODEL: 'synthetic', WEB_SEARCH_ENABLED: '1', TAVILY_API_BASE: 'https://synthetic.invalid', TAVILY_API_KEY: 'synthetic' })
  for (const provider of ['degoog', 'searxng', 'tavily']) {
    process.env.SEARCH_PROVIDER = provider
    const { config, validateChatConfig } = await import(pathToFileURL(path.join(agent, 'dist/config.js')).href + '?provider=' + provider)
    assert.equal(config.searchProvider, provider)
    validateChatConfig()
  }
  const { DegoogSearchProvider } = await load('dist/providers/degoog-provider.js')
  const { SearXNGSearchProvider } = await load('dist/providers/searxng-provider.js')
  const { TavilySearchProvider } = await load('dist/providers/tavily-provider.js')
  assert(new DegoogSearchProvider('http://127.0.0.1:4444'))
  assert(new SearXNGSearchProvider('http://127.0.0.1:8088', ['360search']))
  assert(new TavilySearchProvider('https://synthetic.invalid', 'synthetic'))
  process.env.WECHAT_GFLOW_IMAGE_ENABLED = '1'
  process.env.WECHAT_GFLOW_PROFILE = 'default'
  const { config: flow } = await import(pathToFileURL(path.join(agent, 'dist/config.js')).href + '?flow')
  const { GoogleFlowImageGenerator } = await load('dist/google-flow-image-generator.js')
  assert(flow.googleFlowImageEnabled && flow.googleFlowProfile === 'default')
  assert(new GoogleFlowImageGenerator({ executable: flow.googleFlowExecutable, profile: flow.googleFlowProfile }))
  console.log('FUNCTIONAL_TESTS=PASS')
  console.log('LICENSE_VALIDATION=PASS PACKAGES=' + licenseCheck(agent))
}

function checkOnly(data, script, components, expectedPair, evidence, label) {
  for (const [args, marker] of components) {
    const log = path.join(evidence, label + '-' + marker.toLowerCase() + '.log')
    capture(data.PowerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args, '-CheckOnly'], log, {})
    const lines = fs.readFileSync(log, 'utf8').split(/\r?\n/u)
    assert(lines.includes(marker + '=PASS PAIR=' + expectedPair), 'CheckOnly result missing: ' + label + ' / ' + marker)
  }
}

const acceptanceChecks = [
  'FULL_NPM_TEST', 'DEPENDENCY_CLOSURE', 'PRODUCTION_IMPORT', 'FUNCTIONAL_TESTS', 'LICENSE_VALIDATION',
  'PAIR_ID_VALIDATION', 'MANIFEST_VALIDATION', 'PAYLOAD_HASH_VALIDATION', 'CHECK_ONLY', 'ROLLBACK_PREFLIGHT', 'PRODUCTION_UNCHANGED',
]

function entryGate(args) {
  const root = fs.realpathSync(required(args, 'release'))
  const previous = fs.realpathSync(required(args, 'previous-release'))
  const evidence = evidenceFor(args, root, previous)
  const accepted = json(path.join(evidence, 'acceptance.json'))
  const independent = json(path.join(evidence, 'release-verify.json'))
  const before = json(path.join(evidence, 'production-before.json'))
  assert.equal(accepted.result, 'PASS')
  assert.deepEqual(accepted.checks, acceptanceChecks)
  const current = verifyRelease(root, independent.runtimeSource, previous, independent.agentSha, independent.runtimeSha)
  assert.deepEqual(current, independent)
  assert.deepEqual(accepted, { ...current, result: 'PASS', checks: acceptanceChecks })
  assert.deepEqual(snapshotProduction(json(path.join(root, 'release.json')).PowerShell), before, 'Production snapshot mismatch')
  console.log('ENTRY_GATE=PASS')
}

function packageTest(args) {
  const root = fs.realpathSync(required(args, 'release'))
  const previous = fs.realpathSync(required(args, 'previous-release'))
  const runtimeSource = fs.realpathSync(args['runtime-source'] ?? previous)
  const evidence = evidenceFor(args, root, previous, runtimeSource)
  const data = json(path.join(root, 'release.json'))
  const tested = json(path.join(evidence, 'source-test.json'))
  const independent = json(path.join(evidence, 'release-verify.json'))
  assert.equal(tested.result, 'PASS')
  const receipt = verifyRelease(root, runtimeSource, previous, tested.agentSha, independent.runtimeSha)
  assert.deepEqual(receipt, independent, 'The release differs from the independent verification')
  const before = json(path.join(evidence, 'production-before.json'))
  assert.deepEqual(snapshotProduction(data.PowerShell), before, 'Production state changed before CheckOnly')

  const { env } = sandbox(evidence)
  const planDir = path.join(evidence, 'packaged-selection')
  fs.mkdirSync(planDir)
  capture(process.execPath, ['--experimental-import-meta-resolve', filter, '--agent-root', path.join(root, 'agent'), '--out', planDir],
    path.join(evidence, 'package-dependencies.log'), { cwd: evidence, env })
  capture(process.execPath, [ownFile, 'smoke', '--release', root, '--plan', path.join(planDir, 'plan.json')],
    path.join(evidence, 'package-functional.log'), { cwd: evidence, env })

  checkOnly(data, path.join(root, 'Start-YeyeAgent.ps1'), [[[], 'AGENT_CHECK_ONLY']], data.PairId, evidence, 'dpapi-entry')
  const components = [['Agent', 'AGENT_CHECK_ONLY'], ['Runtime', 'RUNTIME_CHECK_ONLY']]
  const invocation = suffix => components.map(([name, marker]) => [['-Component', name, ...suffix], marker])
  checkOnly(data, path.join(root, 'Start-Yeye.ps1'), invocation([]), data.PairId, evidence, 'release')
  checkOnly(data, path.join(root, 'Start-Yeye.ps1'), invocation(['-Rollback']), data.Rollback.PairId, evidence, 'rollback')
  assert.deepEqual(snapshotProduction(data.PowerShell), before, 'Production state changed during release verification')
  assert.deepEqual(verifyRelease(root, runtimeSource, previous, receipt.agentSha, receipt.runtimeSha), receipt)
  save(path.join(evidence, 'acceptance.json'), { ...receipt, result: 'PASS', checks: acceptanceChecks })
  console.log('PACKAGE_ACCEPTANCE=PASS')
}

const [mode, ...args] = process.argv.slice(2)
if (mode === 'source-test') sourceTest(options(args, ['source', 'repo', 'agent-sha', 'evidence']))
else if (mode === 'snapshot-production') {
  const input = options(args, ['phase', 'evidence', 'powershell'])
  const phase = required(input, 'phase')
  assert(['before', 'after'].includes(phase))
  save(path.join(fs.realpathSync(required(input, 'evidence')), 'production-' + phase + '.json'), snapshotProduction(input.powershell))
} else if (mode === 'package') packageTest(options(args, ['release', 'previous-release', 'runtime-source', 'evidence']))
else if (mode === 'entry-gate') entryGate(options(args, ['release', 'previous-release', 'evidence']))
else if (mode === 'smoke') await smoke(options(args, ['release', 'plan']))
else throw new Error('Expected source-test, snapshot-production, or package')
