#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const entry = 'dist/production-agent-receiver.js'
const scripts = ['Start-Yeye.ps1', 'Start-YeyeAgent.ps1', 'Start-ReleaseAgent.ps1', 'Start-ReleaseRuntime.ps1']
const templateDir = fileURLToPath(new URL('./templates', import.meta.url))
const forbiddenPowerShell = /[\\/]\.cache[\\/]codex-runtimes[\\/]/iu
const shaPattern = /^[0-9a-f]{40}$/u
const hashPattern = /^[0-9A-F]{64}$/u
const checksumName = 'payload.sha256'
const normalized = p => p.split(path.sep).join('/')
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0

export function options(args, allowed, switches = []) {
  const result = Object.create(null)
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    assert(arg.startsWith('--'), 'Expected named argument: ' + arg)
    const key = arg.slice(2)
    assert(!Object.hasOwn(result, key), 'Duplicate option: ' + key)
    if (switches.includes(key)) result[key] = true
    else {
      assert(allowed.includes(key) && args[i + 1] && !args[i + 1].startsWith('--'), 'Invalid option: ' + key)
      result[key] = args[++i]
    }
  }
  return result
}
export function required(args, key) {
  assert(args[key], 'Missing --' + key)
  return args[key]
}
export const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase()
export const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''))
export const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
export const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], {
  encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
})
export function inside(child, parent) {
  const rel = path.relative(parent, child)
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))
}
function disjoint(a, b) {
  assert(!inside(a, b) && !inside(b, a), 'Overlapping release paths: ' + a + ' / ' + b)
}
function regular(root, rel) {
  const file = resolveFile(root, rel)
  assert(fs.lstatSync(file).isFile() && inside(fs.realpathSync(file), root), 'Not a regular file in the input: ' + rel)
  return file
}
function resolveFile(root, rel) {
  assert(typeof rel === 'string' && !rel.includes('\\') && !rel.includes(':') &&
    !/[\u0000-\u001f]/u.test(rel) && rel.split('/').every(part => part && part !== '..' && part !== '.'),
  'Unsafe relative path: ' + rel)
  return path.join(root, rel)
}
function freshDirectory(input) {
  assert(path.isAbsolute(input), 'Destination must be absolute')
  const resolved = path.resolve(input)
  assert(resolved !== path.parse(resolved).root, 'Destination is a volume root')
  const parent = fs.realpathSync(path.dirname(resolved))
  assert.equal(parent, path.dirname(resolved), 'Destination parent is not canonical')
  assert(!fs.existsSync(resolved), 'Destination already exists: ' + resolved)
  return resolved
}
export function files(root) {
  assert(fs.lstatSync(root).isDirectory(), 'Expected a real directory: ' + root)
  const list = fs.readdirSync(root, { recursive: true, withFileTypes: true }).map(item => {
    assert(item.isDirectory() || item.isFile(), 'Unsupported file type: ' + item.name)
    return item.isFile() ? normalized(path.relative(root, path.join(item.parentPath, item.name))) : null
  }).filter(Boolean).sort(order)
  assert.equal(new Set(list.map(p => p.toLowerCase())).size, list.length, 'Case-colliding paths')
  for (const rel of list) resolveFile(root, rel)
  return list
}

function digestRows(rows) {
  return createHash('sha256').update(rows.join('\n')).digest('hex').toUpperCase()
}
export function buildFingerprint(source) {
  return digestRows(['package.json', 'package-lock.json', 'LICENSE', ...['dist', 'node_modules'].flatMap(dir =>
    files(path.join(source, dir)).map(rel => dir + '/' + rel))]
    .map(rel => sha256(regular(source, rel)) + '  ' + rel))
}
export function checkSource(repo, source, commit, installed = false) {
  assert(shaPattern.test(commit), 'Expected a full Git commit SHA')
  assert.equal(git(repo, 'rev-parse', commit + '^{commit}').trim(), commit)
  const expected = new Set()
  for (const item of git(repo, 'ls-tree', '-rz', commit).split('\0').filter(Boolean)) {
    const [, , kind, hash, name] = /^(100644|100755) (\S+) ([0-9a-f]{40})\t(.+)$/su.exec(item) ?? []
    assert.equal(kind, 'blob', 'Unsupported Git input: ' + item)
    const bytes = fs.readFileSync(regular(source, name))
    const actual = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
    assert.equal(actual, hash, 'Git source bytes differ: ' + name)
    expected.add(name)
  }
  for (const dirent of fs.readdirSync(source, { withFileTypes: true })) {
    if (installed && ['dist', 'node_modules'].includes(dirent.name) && dirent.isDirectory()) continue
    if (dirent.isFile()) assert(expected.has(dirent.name), 'Untracked build input: ' + dirent.name)
    else {
      assert(dirent.isDirectory(), 'Unsupported build input: ' + dirent.name)
      for (const rel of files(path.join(source, dirent.name))) {
        assert(expected.has(dirent.name + '/' + rel), 'Untracked build input: ' + dirent.name + '/' + rel)
      }
    }
  }
}

function payload(root) {
  const lines = fs.readFileSync(regular(root, checksumName), 'utf8').trimEnd().split(/\r?\n/u)
  const rows = new Map()
  for (const line of lines) {
    const [, hash, rel] = /^([0-9A-F]{64})  (.+)$/u.exec(line) ?? []
    assert(hash && rel !== checksumName && !rows.has(rel), 'Invalid or duplicate payload row: ' + line)
    assert.equal(sha256(regular(root, rel)), hash, 'Payload mismatch: ' + rel)
    rows.set(rel, hash)
  }
  assert.deepEqual([...rows.keys()].sort(order), files(root).filter(file => file !== checksumName), 'Payload path set differs')
  return rows
}

function parseFields(text) {
  return Object.fromEntries(text.trim().split(/\r?\n/u).filter(line => line.includes('=')).map(line => {
    const index = line.indexOf('=')
    return [line.slice(0, index), line.slice(index + 1)]
  }))
}
function verifyRuntimeDir(runtime, {
  manifestFile = 'manifest.txt',
  freezeFile = 'freeze.txt',
  expectedRuntimeSha,
  expectedManifestSha256,
  expectedFreezeSha256,
  requireFrozenCandidateGates = false,
  requireExactFileSet = false,
} = {}) {
  const manifestPath = regular(runtime, manifestFile)
  const freezePath = regular(runtime, freezeFile)
  const text = fs.readFileSync(manifestPath, 'utf8')
  const blocks = text.trim().split(/\r?\n\r?\n|\r?\n\s*\r?\n/u)
  const header = parseFields(blocks[0])
  const artifacts = blocks.slice(1).filter(block => /(?:^|\r?\n)ArtifactPath=/u.test(block))
  const footer = Object.assign({}, ...blocks.slice(1).filter(block => !/(?:^|\r?\n)ArtifactPath=/u.test(block)).map(parseFields))
  const descriptor = { ...header, ...footer }
  const freeze = parseFields(fs.readFileSync(freezePath, 'utf8'))
  const hash = sha256(manifestPath)
  const freezeHash = sha256(freezePath)
  if (expectedManifestSha256) assert.equal(hash, expectedManifestSha256)
  if (expectedFreezeSha256) assert.equal(freezeHash, expectedFreezeSha256)
  assert.equal(descriptor.CandidateType, 'ACCEPTANCE_CANDIDATE')
  assert(shaPattern.test(descriptor.CreatedFromCommit))
  if (expectedRuntimeSha) assert.equal(descriptor.CreatedFromCommit, expectedRuntimeSha)
  assert.equal(freeze.CreatedFromCommit, descriptor.CreatedFromCommit)
  assert.equal(freeze.CandidateId, descriptor.CandidateId)
  assert.equal(freeze.ManifestSHA256 ?? freeze.ManifestSha256, hash)
  assert(hashPattern.test(descriptor.CandidateContentSHA256))
  assert.equal(freeze.CandidateContentSHA256, descriptor.CandidateContentSHA256)
  assert(artifacts.length >= 16)
  assert.equal(artifacts.length, Number(descriptor.ArtifactCount))
  if (requireFrozenCandidateGates) {
    assert.equal(descriptor.WorkingTreeDirty, 'NO', 'Runtime candidate must come from a clean commit')
    assert.equal(freeze.WorkingTreeDirty, 'NO', 'Runtime freeze must come from a clean commit')
    assert.equal(freeze.NATIVE_LOADABILITY, 'PASS', 'Runtime candidate native loadability gate did not pass')
    assert.equal(freeze.APPHOST_LOADABILITY, 'PASS', 'Runtime candidate apphost loadability gate did not pass')
    assert.equal(freeze.WEBVIEW2_RUNTIME_GATE, 'PASS', 'Runtime candidate WebView2 runtime gate did not pass')
  }
  const seen = new Set()
  const contentRows = []
  const fileHashes = new Map([
    ['runtime/' + manifestFile, hash],
    ['runtime/' + freezeFile, freezeHash],
  ])
  for (const block of artifacts) {
    const item = parseFields(block)
    assert(!seen.has(item.ArtifactPath), 'Duplicate Runtime entry')
    seen.add(item.ArtifactPath)
    const file = regular(runtime, item.ArtifactPath)
    assert.equal(fs.statSync(file).size, Number(item.Size), item.ArtifactPath)
    assert.equal(sha256(file), item.SHA256, item.ArtifactPath)
    contentRows.push(`${item.ArtifactPath}|${item.Size}|${item.SHA256}`)
    fileHashes.set('runtime/' + item.ArtifactPath, item.SHA256)
  }
  const computedContentHash = createHash('sha256').update(contentRows.sort(order).join('\n')).digest('hex').toUpperCase()
  assert.equal(computedContentHash, descriptor.CandidateContentSHA256, 'Runtime CandidateContentSHA256 mismatch')
  if (requireExactFileSet) {
    const expectedFiles = [...seen, manifestFile, freezeFile].sort(order)
    assert.deepEqual(files(runtime), expectedFiles, 'Runtime candidate contains unaccounted files')
  }
  return {
    runtimeSha: descriptor.CreatedFromCommit,
    candidateId: descriptor.CandidateId,
    manifestFile,
    manifestSha256: hash,
    freezeFile,
    freezeSha256: freezeHash,
    runtimeNativeOrigin: descriptor.RuntimeNativeOrigin ?? descriptor.CreatedFromCommit,
    runtimeRows: [...fileHashes.entries()].sort(([a], [b]) => order(a, b)),
  }
}
function runtimeIdentity(root, manifest) {
  const runtime = path.join(root, 'runtime')
  assert.equal(manifest.RuntimeRoot, runtime)
  return verifyRuntimeDir(runtime, {
    manifestFile: manifest.RuntimeManifestFile,
    freezeFile: manifest.RuntimeFreezeFile,
    expectedRuntimeSha: manifest.RuntimeMainSha,
    expectedManifestSha256: manifest.RuntimeManifestSha256,
    expectedFreezeSha256: manifest.RuntimeFreezeSha256,
  }).runtimeSha
}
function hasUtf8Bom(file) {
  const bytes = fs.readFileSync(file)
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
}
export function resolveStablePowerShell(requested) {
  const candidate = requested ?? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  assert(path.isAbsolute(candidate), 'PowerShell path must be absolute: ' + candidate)
  assert(!forbiddenPowerShell.test(candidate), 'PowerShell must not reference transient Codex cache: ' + candidate)
  assert(fs.existsSync(candidate) && fs.statSync(candidate).isFile(), 'PowerShell executable not found: ' + candidate)
  return fs.realpathSync.native(candidate)
}
function checkPair(root, data, expectedAgent, expectedRuntime, { allowLegacyPowerShell = false } = {}) {
  assert.equal(data.SchemaVersion, 1)
  assert.equal(data.PipeName, 'WeChat-Agent-Production')
  assert.equal(data.PairId, path.basename(root))
  assert.equal(data.ReleaseId, data.PairId)
  const agent = path.join(root, 'agent')
  assert.equal(data.AgentRoot, agent)
  assert.equal(data.AgentEntry, path.join(agent, entry))
  assert.equal(data.BuildSourceCommit, data.AgentMainSha)
  assert(shaPattern.test(data.AgentMainSha))
  if (expectedAgent) assert.equal(data.AgentMainSha, expectedAgent)
  if (expectedRuntime) assert.equal(data.RuntimeMainSha, expectedRuntime)
  assert.equal(runtimeIdentity(root, data), data.RuntimeMainSha)

  const agentFile = regular(root, 'agent-artifacts.json')
  assert.equal(sha256(agentFile), data.AgentManifestSha256)
  const manifest = json(agentFile)
  assert.equal(manifest.SchemaVersion, 1)
  assert.equal(manifest.Component, 'Agent')
  assert.equal(manifest.PairId, data.PairId)
  assert.equal(manifest.Protocol, data.Protocol)
  assert.equal(manifest.Commit, data.AgentMainSha)
  assert.equal(manifest.PairedCommit, data.RuntimeMainSha)
  assert.equal(manifest.Entry, entry)
  assert.equal(manifest.PackageJsonSha256, sha256(regular(agent, 'package.json')))
  assert.equal(manifest.PackageLockSha256, sha256(regular(agent, 'package-lock.json')))
  const dist = files(path.join(agent, 'dist')).map(rel => 'dist/' + rel)
  assert.deepEqual(manifest.Artifacts.map(item => item.Name).sort(order), dist)
  assert(dist.includes(entry))
  for (const item of manifest.Artifacts) {
    const file = regular(agent, item.Name)
    assert.equal(fs.statSync(file).size, item.Size, item.Name)
    assert.equal(sha256(file), item.Sha256, item.Name)
  }
  for (const key of ['Node', 'AgentWorkingDirectory', 'AgentDotenv', 'BaseProfile', 'ImageOverrides']) {
    assert(path.isAbsolute(data[key]) && fs.existsSync(data[key]), 'Invalid machine configuration reference: ' + key)
  }
  assert(path.isAbsolute(data.PowerShell), 'Invalid machine configuration reference: PowerShell')
  if (!allowLegacyPowerShell) {
    assert(!forbiddenPowerShell.test(data.PowerShell), 'PowerShell must not reference transient Codex cache: ' + data.PowerShell)
    assert(fs.existsSync(data.PowerShell), 'Invalid machine configuration reference: PowerShell')
  }
}
function approved(root) {
  const data = json(regular(root, 'release.json'))
  assert(data.ReleaseKind === 'FINAL_DISK_RELEASE' && !data.IsolatedCandidate, 'Expected an approved formal pair: ' + root)
  checkPair(root, data, undefined, undefined, { allowLegacyPowerShell: true })
  return { data, hashes: payload(root) }
}
const runtimeRows = hashes => [...hashes].filter(([rel]) => rel.startsWith('runtime/')).sort(([a], [b]) => order(a, b))
function loadRuntimeSource(runtimeSource) {
  if (fs.existsSync(path.join(runtimeSource, 'release.json'))) {
    const src = approved(runtimeSource)
    return {
      kind: 'APPROVED_PAIR',
      pairId: src.data.PairId,
      runtimeSha: src.data.RuntimeMainSha,
      protocol: src.data.Protocol,
      runtimeNativeOrigin: src.data.RuntimeNativeOrigin,
      manifestFile: src.data.RuntimeManifestFile,
      manifestSha256: src.data.RuntimeManifestSha256,
      freezeFile: src.data.RuntimeFreezeFile,
      freezeSha256: src.data.RuntimeFreezeSha256,
      runtimeRows: runtimeRows(src.hashes),
      copyFrom: rel => regular(runtimeSource, rel),
      approvedPair: src,
    }
  }
  const cand = verifyRuntimeDir(runtimeSource, {
    manifestFile: 'manifest.txt',
    freezeFile: 'freeze.txt',
    requireFrozenCandidateGates: true,
    requireExactFileSet: true,
  })
  return {
    kind: 'ACCEPTANCE_CANDIDATE',
    pairId: null,
    candidateId: cand.candidateId,
    runtimeSha: cand.runtimeSha,
    protocol: null,
    runtimeNativeOrigin: cand.runtimeNativeOrigin,
    manifestFile: cand.manifestFile,
    manifestSha256: cand.manifestSha256,
    freezeFile: cand.freezeFile,
    freezeSha256: cand.freezeSha256,
    runtimeRows: cand.runtimeRows,
    copyFrom: rel => regular(runtimeSource, rel.slice('runtime/'.length)),
    approvedPair: null,
  }
}

export function verifyRelease(root, runtimeSource, previous, expectedAgent, expectedRuntime) {
  const data = json(regular(root, 'release.json'))
  assert((data.ReleaseKind === 'FINAL_DISK_RELEASE' && !data.IsolatedCandidate) ||
    (data.ReleaseKind === 'ISOLATED_CANDIDATE' && data.IsolatedCandidate === true))
  checkPair(root, data, expectedAgent, expectedRuntime)
  regular(root, 'agent/LICENSE')
  assert.equal(data.ArtifactChecksumFile, checksumName)
  const hashes = payload(root)
  const source = loadRuntimeSource(runtimeSource)
  const rollbackSource = previous === runtimeSource && source.approvedPair ? source.approvedPair : approved(previous)
  assert(data.PairId !== rollbackSource.data.PairId && (source.pairId === null || data.PairId !== source.pairId), 'Reused release ID')
  assert.equal(data.RuntimeMainSha, source.runtimeSha)
  if (source.protocol) assert.equal(data.Protocol, source.protocol)
  assert.equal(data.Protocol, rollbackSource.data.Protocol)
  assert.deepEqual(runtimeRows(hashes), source.runtimeRows)
  const rollback = data.Rollback
  assert.equal(rollback.ReleaseManifest, path.join(previous, 'release.json'))
  assert.equal(rollback.ReleaseManifestSha256, sha256(rollback.ReleaseManifest))
  assert.equal(rollback.PairId, rollbackSource.data.PairId)
  assert.equal(rollback.AgentMainSha, rollbackSource.data.AgentMainSha)
  assert.equal(rollback.RuntimeMainSha, rollbackSource.data.RuntimeMainSha)
  for (const script of scripts) {
    const templateFile = regular(templateDir, script)
    assert(hasUtf8Bom(templateFile), 'Launcher template missing UTF-8 BOM: ' + script)
    assert.equal(hashes.get(script), sha256(templateFile), script)
  }
  return {
    pairId: data.PairId, agentSha: data.AgentMainSha, runtimeSha: data.RuntimeMainSha, previous, runtimeSource,
    releaseDir: root, releaseManifestSha256: sha256(path.join(root, 'release.json')),
    payloadSha256: sha256(path.join(root, checksumName)), rollbackSha256: rollback.ReleaseManifestSha256,
    files: hashes.size + 1, bytes: [...hashes.keys(), checksumName].reduce((n, file) => n + fs.statSync(path.join(root, file)).size, 0),
  }
}

function inputDirectory(args, key) {
  return fs.realpathSync(required(args, key))
}

function verify(args) {
  const root = inputDirectory(args, 'release')
  const evidence = inputDirectory(args, 'evidence')
  disjoint(root, evidence)
  const runtimeSource = inputDirectory(args, 'runtime-source')
  const previous = inputDirectory(args, 'previous-release')
  disjoint(evidence, runtimeSource)
  disjoint(evidence, previous)
  const receipt = verifyRelease(root, runtimeSource, previous, required(args, 'expected-agent-sha'), required(args, 'expected-runtime-sha'))
  save(path.join(evidence, 'release-verify.json'), receipt)
  console.log(JSON.stringify(receipt))
}

function build(args) {
  const repo = inputDirectory(args, 'repo')
  const source = inputDirectory(args, 'source')
  const evidence = inputDirectory(args, 'evidence')
  const runtimeSource = inputDirectory(args, 'runtime-source')
  const previous = inputDirectory(args, 'previous-release')
  const target = freshDirectory(required(args, 'dest'))
  for (const input of [repo, source, previous, runtimeSource]) {
    disjoint(target, input)
    disjoint(evidence, input)
  }
  disjoint(target, evidence)
  const commit = required(args, 'agent-sha')
  assert(shaPattern.test(commit))
  const pairId = args['pair-id'] ?? path.basename(target)
  const prefix = args.isolated ? 'yeye-slim-test-' : 'yeye-slim-final-release-'
  assert(pairId.startsWith(prefix) && /^[a-z0-9][a-z0-9-]{10,95}$/u.test(pairId) &&
    pairId.endsWith(commit.slice(0, 12)) && pairId === path.basename(target), 'Invalid independent pair ID')
  const formalParent = path.dirname(previous)
  if (args.isolated) assert(!inside(target, formalParent), 'Isolated build must be outside formal release root')
  else {
    assert.equal(path.dirname(target), formalParent, 'Formal build must be a new sibling of previous pair')
    for (const ref of ['refs/heads/main', 'refs/remotes/origin/main']) assert.equal(git(repo, 'rev-parse', ref).trim(), commit)
    assert.equal(git(repo, 'ls-remote', '--exit-code', 'origin', 'refs/heads/main').trim().split(/\s/u)[0], commit)
  }
  checkSource(repo, source, commit, true)
  const tested = json(regular(evidence, 'source-test.json'))
  assert.equal(tested.result, 'PASS')
  assert.equal(tested.agentSha, commit)
  assert.equal(tested.source, source)
  assert.equal(tested.buildFingerprint, buildFingerprint(source))

  const runtime = loadRuntimeSource(runtimeSource)
  const prior = runtimeSource === previous && runtime.approvedPair ? runtime.approvedPair : approved(previous)
  assert.equal(runtime.runtimeSha, required(args, 'runtime-sha'), 'Requested Runtime differs from binary provenance')
  if (runtime.protocol) assert.equal(runtime.protocol, prior.data.Protocol)
  const protocol = runtime.protocol ?? prior.data.Protocol
  const selection = path.join(evidence, 'selection')
  fs.mkdirSync(selection)
  execFileSync(process.execPath, ['--experimental-import-meta-resolve',
    fileURLToPath(new URL('./filter-dry-run.mjs', import.meta.url)), '--agent-root', source, '--out', selection], { stdio: 'inherit' })
  const plan = json(path.join(selection, 'plan.json'))
  assert(plan.mode === 'formal-agent-plan' && plan.selfChecksPass && plan.dependencyClosure.ok, 'Filter did not pass')
  const rows = json(path.join(selection, 'keep-list.json'))
  const hashLines = fs.readFileSync(path.join(selection, 'keep-sha256.txt'), 'utf8').trimEnd().split(/\r?\n/u)
  assert.deepEqual(rows.map(item => {
    assert(/^agent\/(?:dist\/|node_modules\/|package(?:-lock)?\.json$)/u.test(item.path))
    const from = regular(source, item.path.slice(6))
    assert.equal(fs.statSync(from).size, item.bytes)
    return sha256(from) + '  ' + item.path
  }), hashLines)
  assert.equal(new Set(rows.map(item => item.path.toLowerCase())).size, rows.length)
  assert(!rows.some(item => item.path === 'agent/dist/main.js' ||
    /^agent\/dist\/.*\.test(?:-fixture)?\.js$/u.test(item.path) ||
    /^agent\/node_modules\/(?:@wechaty\/|wechaty(?:[-/]|$))/u.test(item.path)), 'Unexpected legacy or test file')
  assert(rows.some(item => item.path === 'agent/' + entry))
  assert(pairId !== prior.data.PairId && (runtime.pairId === null || pairId !== runtime.pairId))

  // No files outside the exclusively created destination are ever replaced.
  fs.mkdirSync(target)
  const copy = (from, rel, expected = sha256(from)) => {
    const to = resolveFile(target, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
    assert.equal(sha256(to), expected, rel)
  }
  for (const [index, item] of rows.entries()) copy(regular(source, item.path.slice(6)), item.path, hashLines[index].slice(0, 64))
  copy(regular(source, 'LICENSE'), 'agent/LICENSE')
  for (const [rel, hash] of runtime.runtimeRows) copy(runtime.copyFrom(rel), rel, hash)
  for (const script of scripts) {
    const templateFile = regular(templateDir, script)
    assert(hasUtf8Bom(templateFile), 'Launcher template missing UTF-8 BOM: ' + script)
    copy(templateFile, script, sha256(templateFile))
  }
  const agent = path.join(target, 'agent')
  const agentManifest = path.join(target, 'agent-artifacts.json')
  save(agentManifest, {
    SchemaVersion: 1, PairId: pairId, Protocol: protocol, Component: 'Agent',
    Commit: commit, PairedCommit: runtime.runtimeSha, Entry: entry,
    PackageJsonSha256: sha256(path.join(agent, 'package.json')),
    PackageLockSha256: sha256(path.join(agent, 'package-lock.json')),
    Artifacts: files(path.join(agent, 'dist')).map(rel => {
      const Name = 'dist/' + rel
      const file = path.join(agent, Name)
      return { Name, Size: fs.statSync(file).size, Sha256: sha256(file) }
    }),
  })
  const config = prior.data
  save(path.join(target, 'release.json'), {
    SchemaVersion: 1, PairId: pairId, ReleaseId: pairId, Protocol: protocol,
    ReleaseKind: args.isolated ? 'ISOLATED_CANDIDATE' : 'FINAL_DISK_RELEASE',
    ...(args.isolated ? { IsolatedCandidate: true } : {}),
    AgentMainSha: commit, BuildSourceCommit: commit, AgentBaseSha: config.AgentMainSha,
    RuntimeMainSha: runtime.runtimeSha, RuntimeBaseSha: config.RuntimeMainSha,
    AgentManifestSha256: sha256(agentManifest),
    ...(runtime.kind === 'APPROVED_PAIR'
      ? { RuntimeComponentUnchanged: runtime.pairId }
      : { RuntimeCandidateId: runtime.candidateId, PayloadOrigin: 'SLIM_AGENT_CLEAN_BUILD_WITH_FROZEN_RUNTIME_CANDIDATE' }),
    RuntimeNativeOrigin: runtime.runtimeNativeOrigin,
    RuntimeManifestFile: runtime.manifestFile, RuntimeManifestSha256: runtime.manifestSha256,
    RuntimeFreezeFile: runtime.freezeFile, RuntimeFreezeSha256: runtime.freezeSha256,
    AgentRoot: agent, AgentEntry: path.join(agent, entry), RuntimeRoot: path.join(target, 'runtime'),
    Node: config.Node, PowerShell: resolveStablePowerShell(args.powershell), AgentWorkingDirectory: config.AgentWorkingDirectory,
    AgentDotenv: config.AgentDotenv, BaseProfile: config.BaseProfile, ImageOverrides: config.ImageOverrides,
    PipeName: config.PipeName, Scope: config.Scope, StartupEntrypoint: 'Start-Yeye.ps1',
    AgentDpapiEntrypoint: 'Start-YeyeAgent.ps1', ArtifactChecksumFile: checksumName,
    ReleaseEntryScope: 'PRODUCTION_ENTRY_ONLY', LIVE_WECHAT_TEST: 'NOT_ATTEMPTED',
    Rollback: { PairId: config.PairId, AgentMainSha: config.AgentMainSha, RuntimeMainSha: config.RuntimeMainSha,
      ReleaseManifest: path.join(previous, 'release.json'), ReleaseManifestSha256: prior.hashes.get('release.json') },
  })
  fs.writeFileSync(path.join(target, 'RELEASE-NOTES.md'),
    '# ' + pairId + '\n\nAgent ' + commit + '\n\nRuntime ' + runtime.runtimeSha +
    '\n\nProduction entry: agent/' + entry + '\n\nPrevious pair: ' + config.PairId + '\n', { flag: 'wx' })
  fs.writeFileSync(path.join(target, checksumName), files(target).map(file =>
    sha256(regular(target, file)) + '  ' + file).join('\n') + '\n', { flag: 'wx' })
  console.log(JSON.stringify(verifyRelease(target, runtimeSource, previous, commit, runtime.runtimeSha)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'build') build(options(args, ['repo', 'source', 'agent-sha', 'runtime-sha', 'runtime-source', 'previous-release', 'pair-id', 'dest', 'evidence', 'powershell'], ['isolated']))
  else if (mode === 'verify') verify(options(args, ['release', 'runtime-source', 'previous-release', 'expected-agent-sha', 'expected-runtime-sha', 'evidence']))
  else throw new Error('Expected build or verify')
}
