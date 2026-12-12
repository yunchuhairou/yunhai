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

/** 排队中的一次压缩：模型或用户请求。at 为 0 时本轮结束就执行，否则等上下文到 at 再执行。 */
export type TenderPending = {
  at: number
  instructions?: string
  /** true：instructions 就是完整说明，云海只在后面补钉层。 */
  replace?: boolean
  reason: string
}

/** 钉层的一张纸条。 */
export type TenderPin = {
  id: string
  note: string
  triggers: string[]
  memo?: string
  at: number
}

/** 插件自己的运行记录，不给人看。 */
export type TenderRuntime = {
  /** prompt.submit 钩子最近一次真正跑到的时间；0 表示被跳过或还没来过。 */
  submitSeen: number
  /** 主会话已结束的轮数。 */
  turns: number
  /** 上次提醒「可以整理了」时的轮数。 */
  lastNudge: number
  /** 已过硬阈值、已经提醒过模型，下一轮结束仍无安排就自动压缩。 */
  hardWarned: boolean
  nextPin: number
}

declare module 'claude-code' {
  interface PluginState {
    yunhai: {
      snapshot: Shaped<TenderSnapshot | null>
      marks: Shaped<TenderMarks>
      pending: Shaped<TenderPending | null>
      pins: Shaped<TenderPin[]>
      runtime: Shaped<TenderRuntime>
    }
  }
}
