/**
 * #1502 P6：对话执行状态（`context-execution-v1`）共享解析/投影。
 *
 * 后端在对话响应（SSE `done`/JSON 响应）附加：
 *
 * ```
 * context_execution: {
 *   contract: 'context-execution-v1',
 *   current: { send, reason, model_calls, usage, stage_key },
 *   task:    { send, reason, model_calls, usage }
 * }
 * ```
 *
 * 本模块是唯一解析入口（P7/P8 复用），纯函数、无 IO、无 React 依赖。
 *
 * 诚实呈现不变量：
 * - `send` 只有三值：`sent`/`not_sent`/`unknown`；任何缺失/非法值一律
 *   `unknown`，**绝**降级成 `not_sent`（伪造「未发送」）或 `sent`（伪造成功）。
 * - `usage`/`model_calls` 缺失或非法保持 `null`（未知），不得显示 0。
 * - `reason` 是开放字符串：后端权威 7 码（completed / pre_accept_blocked /
 *   pre_send_blocked / provider_rejected / output_budget_exhausted /
 *   outcome_unknown / unrecorded）做本地化映射；已记录但未知的码保留原文
 *   并按「未知（原文）」展示，绝不伪装成 `unrecorded`（不猜语义）。
 * - `current` = 最近一轮，`task` = 整段会话；同 Stage 多轮时二者不同，
 *   必须分开呈现。
 */

/** 已定稿契约标识（响应里原样回显，不参与兼容判定）。 */
export const CONTEXT_EXECUTION_CONTRACT = 'context-execution-v1'

/** 本轮是否真的把请求发给了模型。 */
export type ContextSendState = 'sent' | 'not_sent' | 'unknown'

/** 已知 `reason` 枚举（仅用于文案映射，不是白名单：未知值原样保留）。 */
export type ContextExecutionReason =
  | 'completed'
  | 'pre_accept_blocked'
  | 'pre_send_blocked'
  | 'provider_rejected'
  | 'output_budget_exhausted'
  | 'outcome_unknown'
  | 'unrecorded'

/** 真实 token 用量（wire 为 snake_case，投影后 camelCase）。 */
export interface ContextExecutionUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  /**
   * 用量是否为估算值（wire `estimated`）。只有明确 `estimated: true` 才是
   * 估算；缺失/非法一律按未估算（false）处理，渲染层据此追加「估算」徽标。
   */
  readonly estimated: boolean
}

/** 单条执行事实（current 或 task）。 */
export interface ContextExecutionLeg {
  readonly send: ContextSendState
  /** 原始 reason 字符串；缺失/空白为 `unrecorded`。 */
  readonly reason: string
  /** 模型调用次数；缺失/非法为 null（未知，不是 0）。 */
  readonly modelCalls: number | null
  readonly usage: ContextExecutionUsage | null
  readonly stageKey: string | null
}

/** 一次响应携带的完整执行事实。 */
export interface ContextExecution {
  readonly contract: string
  readonly current: ContextExecutionLeg
  readonly task: ContextExecutionLeg
}

/** 展示用投影（已安全回退；组件只渲染这些字段）。 */
export interface ExecutionView {
  readonly send: ContextSendState
  /** 原始 reason（保留未知值原文，供「保留原文」展示）。 */
  readonly reason: string
  /** 已知 send 的中文标准短语。 */
  readonly sendLabel: string
  /** 已知 reason 的中文标准短语；已记录未知识别为「未知」（原文另附）。 */
  readonly reasonLabel: string
  readonly sendLabelKey: string
  readonly reasonLabelKey: string
  /** 原始 reason 是否属于已知枚举（未知时组件按「未知（原文）」渲染）。 */
  readonly isKnownReason: boolean
  readonly modelCalls: number | null
  readonly usage: ContextExecutionUsage | null
  readonly stageKey: string | null
  /** 响应是否携带了 `context_execution` 段（false = 未知（未记录））。 */
  readonly recorded: boolean
}

interface LabelPair {
  readonly label: string
  readonly key: string
}

const SEND_LABELS: Record<ContextSendState, LabelPair> = {
  sent: { label: '已发送', key: 'research.execution.send.sent' },
  not_sent: { label: '未发送', key: 'research.execution.send.not_sent' },
  unknown: { label: '无法确认', key: 'research.execution.send.unknown' },
}

const REASON_LABELS: Record<ContextExecutionReason, LabelPair> = {
  completed: { label: '本轮已完成', key: 'research.execution.reason.completed' },
  pre_accept_blocked: { label: '受理前被阻止', key: 'research.execution.reason.pre_accept_blocked' },
  pre_send_blocked: { label: '发送前被阻止', key: 'research.execution.reason.pre_send_blocked' },
  provider_rejected: { label: '供应商拒绝', key: 'research.execution.reason.provider_rejected' },
  output_budget_exhausted: {
    label: '输出预算耗尽',
    key: 'research.execution.reason.output_budget_exhausted',
  },
  outcome_unknown: { label: '结果未知', key: 'research.execution.reason.outcome_unknown' },
  unrecorded: { label: '未记录', key: 'research.execution.reason.unrecorded' },
}

const UNRECORDED_LABEL: LabelPair = {
  label: '未记录',
  key: 'research.execution.reason.unrecorded',
}

/**
 * 已记录但不在已知词表的 reason：文案是「未知（原文）」，
 * 与「整段未记录」（`unrecorded`）严格区分，避免把后端新码说成未记录。
 */
const UNKNOWN_REASON_LABEL: LabelPair = {
  label: '未知',
  key: 'research.execution.reason.unknownValue',
}

/** reason 最大保留长度（防畸形巨型字符串撑爆 DOM；不改变语义）。 */
const MAX_REASON_LENGTH = 128

const EMPTY_LEG: ContextExecutionLeg = {
  send: 'unknown',
  reason: 'unrecorded',
  modelCalls: null,
  usage: null,
  stageKey: null,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseSend(value: unknown): ContextSendState {
  return value === 'sent' || value === 'not_sent' || value === 'unknown' ? value : 'unknown'
}

function parseCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function parseUsage(value: unknown): ContextExecutionUsage | null {
  if (!isRecord(value)) return null
  // wire 为 snake_case，已投影对象为 camelCase；两种形状同一规则解析，
  // 便于 SSE 状态/durable 行/投影响应共用入口且重复解析幂等。
  const input = parseCount(value.input_tokens ?? value.inputTokens)
  const output = parseCount(value.output_tokens ?? value.outputTokens)
  // 两键必须同时合法才接受整组；半截 usage 视为未知（不猜另一个数）。
  if (input === null || output === null) return null
  // estimated 只在 wire 明确 true 时保留；缺失/非布尔一律按非估算（false），
  // 绝不用「未标注」冒充「已估算」或反之。
  return { inputTokens: input, outputTokens: output, estimated: value.estimated === true }
}

function parseReason(value: unknown): string {
  if (value === undefined || value === null) return 'unrecorded'
  // 非字符串 reason 不猜语义：按未记录处理。
  if (typeof value !== 'string') return 'unrecorded'
  const trimmed = value.trim()
  if (trimmed === '') return 'unrecorded'
  return trimmed.length > MAX_REASON_LENGTH ? trimmed.slice(0, MAX_REASON_LENGTH) : trimmed
}

function parseStageKey(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function parseLeg(value: unknown): ContextExecutionLeg {
  if (!isRecord(value)) return EMPTY_LEG
  return {
    send: parseSend(value.send),
    reason: parseReason(value.reason),
    modelCalls: parseCount(value.model_calls ?? value.modelCalls),
    usage: parseUsage(value.usage),
    stageKey: parseStageKey(value.stage_key ?? value.stageKey),
  }
}

/**
 * 解析 `context_execution`（SSE 事件 / 页面响应 / 持久化消息行同一入口）。
 *
 * - 非对象（缺失、null、字符串、数组）→ `null`（调用方显示「未知（未记录）」）。
 * - 对象存在但 `current`/`task` 缺失或畸形 → 对应 leg 全 unknown（不伪造）。
 * - 已解析的 `ContextExecution` 再次传入时按键名兼容（camelCase）重新解析，
 *   结果等价（幂等；不做短路返回，避免把「看起来像投影对象」当作可信输入）。
 */
export function parseContextExecution(value: unknown): ContextExecution | null {
  if (value === null || value === undefined) return null
  if (!isRecord(value)) return null
  return {
    contract: typeof value.contract === 'string' ? value.contract : '',
    current: parseLeg(value.current),
    task: parseLeg(value.task),
  }
}

function isKnownReason(reason: string): reason is ContextExecutionReason {
  return Object.prototype.hasOwnProperty.call(REASON_LABELS, reason)
}

function legView(leg: ContextExecutionLeg, recorded: boolean): ExecutionView {
  const send = SEND_LABELS[leg.send]
  const reason = leg.reason
  const known = isKnownReason(reason)
  const reasonLabel = leg.reason === 'unrecorded'
    ? UNRECORDED_LABEL
    : known
      ? REASON_LABELS[reason]
      : UNKNOWN_REASON_LABEL
  return {
    send: leg.send,
    reason,
    sendLabel: send.label,
    reasonLabel: reasonLabel.label,
    sendLabelKey: send.key,
    reasonLabelKey: reasonLabel.key,
    isKnownReason: known,
    modelCalls: leg.modelCalls,
    usage: leg.usage,
    stageKey: leg.stageKey,
    recorded,
  }
}

/**
 * 本轮（`current`）展示投影。
 *
 * `null`（响应未携带该段）→ `send=unknown` + 「未记录」，`recorded=false`；
 * 组件据 `recorded` 显示「未知（未记录）」整句式，而不是零值。
 */
export function resolveExecutionView(execution: ContextExecution | null): ExecutionView {
  if (execution === null) return legView(EMPTY_LEG, false)
  return legView(execution.current, true)
}

/** 会话级（`task`）展示投影；语义同 `resolveExecutionView`。 */
export function resolveExecutionTaskView(execution: ContextExecution | null): ExecutionView {
  if (execution === null) return legView(EMPTY_LEG, false)
  return legView(execution.task, true)
}

/** 可回填执行事实的最小 turn 形状（面板 turn / durable 恢复轮共用）。 */
export interface TurnWithExecutionFacts {
  readonly role: 'user' | 'assistant'
  readonly contextExecution?: ContextExecution | null
}

/**
 * #1502 P6（复审修复）：后端持久化消息行只给 **assistant 行**注入
 * `context_execution`；逐行映射后 durable user 轮刷新回来没有任何事实，
 * 徽标会恒为「未知（未记录）」。这里按阅读顺序把**紧邻在本轮之后的
 * assistant 轮**执行事实回填给 user 轮：
 *
 * - user 轮已有事实（live/controller 轮）→ 原样保留，绝不覆盖；
 * - 后面不是 assistant 行（缺行/顺序异常）→ 不猜，保持「未记录」；
 * - 只做相邻配对，不跨轮猜测归属。
 */
export function backfillUserTurnExecution<T extends TurnWithExecutionFacts>(
  turns: readonly T[],
): T[] {
  return turns.map((turn, index) => {
    if (turn.role !== 'user') return turn
    if ((turn.contextExecution ?? null) !== null) return turn
    const next = turns[index + 1]
    const execution = next !== undefined && next.role === 'assistant'
      ? next.contextExecution ?? null
      : null
    if (execution === null) return turn
    return { ...turn, contextExecution: execution }
  })
}
