/**
 * 椰椰长期记忆质量评测套件 V1 确定性与基线锁回归测试。
 *
 * 目标：
 *  1. 验证评测套件完全离线、无外部依赖且多次运行结果 100% 一致（可复现）。
 *  2. 锁定当前 V1 基线的 PASS / FAIL / UNVERIFIED 分布与 4 类归因，
 *     确保后续每项修复都能清晰对比“修复前 vs 修复后”变化，且不引入既有能力回归。
 */
import assert from 'node:assert/strict'
import {
  formatEvalReportText,
  runMemoryQualityEvalV1,
  type EvalCaseResult,
  type EvalStatus,
  type FailureStage,
  type FindingBucket,
} from './memory-quality-eval-v1.js'

const VALID_STAGES = new Set<FailureStage>([
  'WRITE',
  'ATTRIBUTION',
  'SCOPE',
  'RETRIEVAL',
  'FILTER',
  'PROMPT',
  'REASONING',
  'TEMPORAL',
  'DELETION',
])

const VALID_BUCKETS = new Set<FindingBucket>([
  'EXISTING_DEFECT',
  'TARGET_CAPABILITY_GAP',
  'SECURITY_BOUNDARY',
  'UNVERIFIED',
])

/** 原始 V1 基线（修复前，对应 docs/yeye-long-term-memory-eval-v1-baseline.md），永久保留用于对照。 */
export const ORIGINAL_V1_BASELINE_STATUS: Record<string, EvalStatus> = {
  'S01-A': 'PASS',
  'S01-B': 'FAIL',
  'S01-C': 'PASS',
  'S02-A': 'PASS',
  'S02-B': 'FAIL',
  'S03-A': 'FAIL',
  'S03-B': 'PASS',
  'S04-A': 'FAIL',
  'S04-B': 'PASS',
  'S05-A': 'FAIL',
  'S05-B': 'PASS',
  'S06-A': 'FAIL',
  'S06-B': 'PASS',
  'S07-A': 'FAIL',
  'S07-B': 'PASS',
  'S07-C': 'FAIL',
  'S07-D': 'FAIL',
  'S08-A': 'PASS',
  'S08-B': 'FAIL',
  'S09-A': 'PASS',
  'S09-B': 'PASS',
  'S10-A': 'PASS',
  'S10-B': 'FAIL',
  'S10-C': 'PASS',
  'S10-D': 'FAIL',
  'S11-A': 'FAIL',
  'S11-B': 'UNVERIFIED',
}

/** P1 修复第一轮后的当前预期状态（仅 S07-C / S07-D / S11-A 由 FAIL 变为 PASS；其余缺口与 UNVERIFIED 保持原样）。 */
const EXPECTED_CURRENT_STATUS: Record<string, EvalStatus> = {
  ...ORIGINAL_V1_BASELINE_STATUS,
  'S07-C': 'PASS',
  'S07-D': 'PASS',
  'S11-A': 'PASS',
}

function summarizeComparable(results: readonly EvalCaseResult[]): Array<{
  subcaseId: string
  status: EvalStatus
  failureStages: readonly FailureStage[]
  buckets: readonly FindingBucket[]
  liveRecordCount: number
  deletedRecordCount: number
}> {
  return results.map((item) => ({
    subcaseId: item.subcaseId,
    status: item.status,
    failureStages: item.failureStages,
    buckets: item.buckets,
    liveRecordCount: item.evidence.liveRecordCount,
    deletedRecordCount: item.evidence.deletedRecordCount,
  }))
}

async function main(): Promise<void> {
  let cases = 0

  // 1. 两次运行结果 100% 一致（可复现性）
  const first = await runMemoryQualityEvalV1()
  const second = await runMemoryQualityEvalV1()
  assert.deepEqual(
    summarizeComparable(first.results),
    summarizeComparable(second.results),
    'V1 memory eval must be 100% deterministic across repeated runs',
  )
  cases += 1

  // 2. 覆盖全部 S01~S10 核心场景及 S11 召回/精确率补充场景
  const scenarioIds = new Set(first.results.map((r) => r.scenarioId))
  for (const required of ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11']) {
    assert(scenarioIds.has(required), `missing required scenario ${required}`)
  }
  assert.equal(first.results.length, Object.keys(EXPECTED_CURRENT_STATUS).length)
  cases += 1

  // 3. 每个子场景状态、失败分类枚举、四类归因枚举与当前预期一致
  for (const item of first.results) {
    assert.equal(
      item.status,
      EXPECTED_CURRENT_STATUS[item.subcaseId],
      `status changed for ${item.subcaseId}: got ${item.status}, expected ${EXPECTED_CURRENT_STATUS[item.subcaseId]}`,
    )
    for (const stage of item.failureStages) {
      assert(VALID_STAGES.has(stage), `invalid failure stage ${stage} in ${item.subcaseId}`)
    }
    for (const bucket of item.buckets) {
      assert(VALID_BUCKETS.has(bucket), `invalid bucket ${bucket} in ${item.subcaseId}`)
    }
    if (item.status === 'FAIL') {
      assert(item.failureStages.length > 0, `FAIL subcase ${item.subcaseId} must attribute at least one failure stage`)
      assert(item.buckets.length > 0, `FAIL subcase ${item.subcaseId} must assign at least one bucket`)
    }
    cases += 1
  }

  // 4. 确认 3 项已定位的现有功能缺陷（S07-C / S07-D / S11-A）均已修复，EXISTING_DEFECT 归零
  const existingDefects = first.results
    .filter((r) => r.buckets.includes('EXISTING_DEFECT'))
    .map((r) => r.subcaseId)
    .sort()
  assert.deepEqual(existingDefects, [])
  cases += 1

  // 5. 文本报告渲染非空且包含汇总头
  const rendered = formatEvalReportText(first)
  assert(rendered.includes('椰椰长期记忆质量评测 V1'))
  assert(rendered.includes('总计子场景: 27'))
  cases += 1

  console.log(`[MEMORY_QUALITY_EVAL_V1_TEST_SUMMARY] cases=${cases} failures=0`)
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
