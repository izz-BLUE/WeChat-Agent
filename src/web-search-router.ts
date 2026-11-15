/** R1 is a shadow proof only. It never supplies a production routing decision. */
export interface WebSearchShadowInput {
  readonly canonicalQuestion?: string
  readonly admission?: {
    readonly plannerEligible?: boolean
    readonly plannerEnabled?: boolean
    readonly metadataComplete?: boolean
    readonly conversationType?: string
    readonly mentionState?: string
    readonly userContentSpanTrust?: string
    readonly rawMessageType?: number
    readonly aliasWake?: boolean
    readonly sideEffectHandlingComplete?: boolean
  }
  readonly currentRequesterActiveContext?: readonly unknown[]
  readonly otherMemberActiveContext?: readonly unknown[]
  readonly recentContext?: readonly unknown[]
  readonly requesterLocalContext?: readonly unknown[]
  readonly recentGroupAmbient?: readonly unknown[]
  readonly topicContext?: readonly unknown[]
  readonly authorizedMemory?: readonly unknown[]
  readonly quotedContext?: unknown
  readonly conversationDynamics?: { readonly continuity?: string }
}

export type WebSearchShadowCandidate =
  | { candidateRoute: 'DIRECT_BYPASS'; reason: 'FULL_ARITHMETIC_EMPTY_EVIDENCE'; proofChars: number }
  | { candidateRoute: 'LLM_PLANNER'; reason: 'MISSING_METADATA' | 'INELIGIBLE_ADMISSION' | 'VISIBLE_EVIDENCE' | 'CONTINUITY' | 'ARITHMETIC_REJECTED' | 'CLASSIFIER_EXCEPTION' }

// Match the offline P1-C reference. Bounds reject to Planner, never to DIRECT.
// 12 decimal digits and reduced rational components <= 10^18 bound every
// BigInt intermediate to at most 37 decimal digits before reduction.
export const WEB_SEARCH_SHADOW_LIMITS = Object.freeze({
  chars: 128,
  tokens: 64,
  factorDepth: 8,
  literalDigits: 12,
  rationalComponent: 10n ** 18n,
})

type Rational = { numerator: bigint; denominator: bigint }

function absolute(value: bigint): bigint { return value < 0n ? -value : value }

function bounded(numerator: bigint, denominator: bigint): Rational {
  if (denominator === 0n) throw new Error('DIVISION_BY_ZERO')
  if (denominator < 0n) { numerator = -numerator; denominator = -denominator }
  let left = absolute(numerator)
  let right = denominator
  while (right !== 0n) { const remainder = left % right; left = right; right = remainder }
  numerator /= left
  denominator /= left
  if (absolute(numerator) > WEB_SEARCH_SHADOW_LIMITS.rationalComponent ||
      denominator > WEB_SEARCH_SHADOW_LIMITS.rationalComponent) throw new Error('RATIONAL_LIMIT')
  return { numerator, denominator }
}

/** Recursive descent: expr -> term ((+|-) term)*; term -> factor ((*|/) factor)*;
 * factor -> (+|-) factor | '(' expr ')' | integer. Only ASCII space/tab ignored.
 * Depth counts all factor recursion (parentheses AND unary signs), as in audit.
 */
function proveArithmetic(input: string): boolean {
  if (input.length === 0 || input.length > WEB_SEARCH_SHADOW_LIMITS.chars) return false
  let position = 0
  let tokens = 0
  let depth = 0
  let binaryOperators = 0
  const whitespace = () => { while (input[position] === ' ' || input[position] === '\t') position += 1 }
  const token = () => { if (++tokens > WEB_SEARCH_SHADOW_LIMITS.tokens) throw new Error('TOKEN_LIMIT') }
  const take = (value: string): boolean => {
    whitespace()
    if (input[position] !== value) return false
    position += 1
    token()
    return true
  }
  const factor = (): Rational => {
    if (++depth > WEB_SEARCH_SHADOW_LIMITS.factorDepth) throw new Error('DEPTH_LIMIT')
    let value: Rational
    if (take('+')) value = factor()
    else if (take('-')) { const inner = factor(); value = { numerator: -inner.numerator, denominator: inner.denominator } }
    else if (take('(')) {
      value = expression()
      if (!take(')')) throw new Error('PARENTHESIS')
    } else {
      whitespace()
      const start = position
      while (input[position] >= '0' && input[position] <= '9') position += 1
      const literal = input.slice(start, position)
      if (literal.length === 0 || literal.length > WEB_SEARCH_SHADOW_LIMITS.literalDigits ||
          (literal.length > 1 && literal[0] === '0')) throw new Error('INTEGER_GRAMMAR')
      token()
      value = bounded(BigInt(literal), 1n)
    }
    depth -= 1
    return value
  }
  const term = (): Rational => {
    let value = factor()
    while (true) {
      if (take('*')) {
        const right = factor()
        value = bounded(value.numerator * right.numerator, value.denominator * right.denominator)
      } else if (take('/')) {
        const right = factor()
        value = bounded(value.numerator * right.denominator, value.denominator * right.numerator)
      } else break
      binaryOperators += 1
    }
    return value
  }
  const expression = (): Rational => {
    let value = term()
    while (true) {
      const sign = take('+') ? 1n : take('-') ? -1n : 0n
      if (sign === 0n) break
      const right = term()
      value = bounded(value.numerator * right.denominator + sign * right.numerator * value.denominator,
        value.denominator * right.denominator)
      binaryOperators += 1
    }
    return value
  }
  try {
    expression()
    whitespace()
    return position === input.length && binaryOperators > 0
  } catch { return false }
}

export function classifyWebSearchShadowCandidate(input?: WebSearchShadowInput): WebSearchShadowCandidate {
  const fallback = (reason: Extract<WebSearchShadowCandidate, { candidateRoute: 'LLM_PLANNER' }>['reason']): WebSearchShadowCandidate =>
    ({ candidateRoute: 'LLM_PLANNER', reason })
  try {
    const admission = input?.admission
    if (!admission || typeof input?.canonicalQuestion !== 'string' ||
        typeof admission.plannerEligible !== 'boolean' || typeof admission.plannerEnabled !== 'boolean' ||
        typeof admission.metadataComplete !== 'boolean' || typeof admission.aliasWake !== 'boolean' ||
        typeof admission.sideEffectHandlingComplete !== 'boolean' ||
        typeof admission.conversationType !== 'string' || typeof admission.mentionState !== 'string' ||
        typeof admission.userContentSpanTrust !== 'string' || typeof admission.rawMessageType !== 'number') {
      return fallback('MISSING_METADATA')
    }
    // `mentionState` here is the native mention verdict, and it is deliberately
    // paired with the native span proof in `metadataComplete` (which requires a
    // positive span count). This is an R1 shadow ROUTE proof over a
    // runtime-proven native token, not an address gate: it never supplies a
    // production routing decision, and a hand-written "@bot" is refused here for
    // the same reason a native mention with an unprovable span claim is.
    if (admission.plannerEligible !== true || admission.plannerEnabled !== true || admission.metadataComplete !== true ||
        admission.conversationType !== 'GROUP' || admission.mentionState !== 'MENTIONED' ||
        admission.userContentSpanTrust !== 'VALID' || admission.rawMessageType !== 1 ||
        admission.aliasWake !== false || admission.sideEffectHandlingComplete !== true) return fallback('INELIGIBLE_ADMISSION')
    const evidence = [input.currentRequesterActiveContext, input.otherMemberActiveContext, input.recentContext,
      input.requesterLocalContext, input.recentGroupAmbient, input.topicContext, input.authorizedMemory]
    if (evidence.some((items) => !Array.isArray(items)) || input.quotedContext === undefined ||
        typeof input.conversationDynamics?.continuity !== 'string') return fallback('MISSING_METADATA')
    if (evidence.some((items) => items!.length !== 0) || input.quotedContext !== null) return fallback('VISIBLE_EVIDENCE')
    if (input.conversationDynamics!.continuity !== 'NONE') return fallback('CONTINUITY')
    if (!proveArithmetic(input.canonicalQuestion)) return fallback('ARITHMETIC_REJECTED')
    return { candidateRoute: 'DIRECT_BYPASS', reason: 'FULL_ARITHMETIC_EMPTY_EVIDENCE', proofChars: input.canonicalQuestion.length }
  } catch { return fallback('CLASSIFIER_EXCEPTION') }
}
