// 云海（Yunhai）的状态契约。必须自包含：不 import、不 reference。

export type TenderBucket = 'hot' | 'warm' | 'cold'

/** 一次测量的结果，面板与状态行都读它。 */
export type TenderSnapshot = {
  tokens: number
  window: number
  percent: number
  hotTokens: number
  warmTokens: number
  coldTokens: number
  hotTurns: number
  warmTurns: number
  coldTurns: number
  zone: 'idle' | 'soft' | 'hard'
  lastAction: string
  lastActionAt: number
  sweeps: number
  droppedTokens: number
}

/** 指纹 -> 桶。指纹取用户提示的前 120 字，跨压缩稳定。 */
export type TenderMarks = Record<string, TenderBucket>

/** 排队中的一次压缩：模型或用户请求，等下轮结束时执行。 */
export type TenderPending = {
  at: number
  instructions?: string
  reason: string
}

declare module 'claude-code' {
  interface PluginState {
    yunhai: {
      snapshot: Shaped<TenderSnapshot | null>
      marks: Shaped<TenderMarks>
      pending: Shaped<TenderPending | null>
    }
  }
}
