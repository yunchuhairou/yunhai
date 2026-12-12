/** Types for the generated copy of yunhai-universal/src/tender-core.mjs. Do not edit by hand. */

export type Tier = 'hot' | 'warm' | 'cold'
export type Zone = 'idle' | 'soft' | 'hard'

export type Config = {
  soft: number
  hard: number
  postTurn: number
  hotTurns: number
  coldAfter: number
  toolShareCold: number
}

export type Msg = {
  role: 'user' | 'assistant'
  text: string
  toolUses?: readonly Record<string, unknown>[]
  toolResults?: readonly Record<string, unknown>[]
}

export type Turn = {
  key: string
  from: number
  to: number
  text: string
  tokens: number
  textTokens: number
  toolTokens: number
  isPrompt: boolean
}

export type Plan = {
  groups: Turn[]
  hot: Turn[]
  warm: Turn[]
  cold: Turn[]
  drop: Set<number>
  hotTokens: number
  warmTokens: number
  coldTokens: number
}

export type TriageRow = {
  index: number
  age: number
  bucket: Tier
  tokens: number
  preview: string
}

export const VERSION: string
export const DEFAULTS: Readonly<Config>
export function estimateTokens(text: string | null | undefined): number
export function k(n: number): string
export function fingerprint(text: string): string
export function normalizeMessage(entry: unknown): Msg | null
export function tokensOf(m: Msg): number
export function groupsOf(messages: readonly Msg[]): Turn[]
export function makePlan(messages: readonly Msg[], config?: Partial<Config>, marks?: Record<string, Tier>): Plan
export function zoneOf(tokens: number, config?: Partial<Config>): Zone
export type Pin = { id: string; note: string; triggers: string[]; memo?: string; at: number }
export const PIN_LIMITS: Readonly<{ count: number; note: number; triggers: number }>
export function makePin(input: { note?: string; triggers?: readonly string[]; memo?: string }, id: string, now?: number): Pin
export function matchPins<P extends Pin>(pins: readonly P[], text: string | null | undefined): P[]
export function pinLines(pins: readonly Pin[]): string[]
export function instructionsFor(
  plan: Plan,
  extra?: string,
  options?: { pins?: readonly Pin[]; replace?: boolean },
): string
export function triageRows(
  plan: Plan,
  options?: { config?: Partial<Config>; limit?: number; preview?: number },
): TriageRow[]
export function formatRows(rows: readonly TriageRow[]): string[]
export function parseTranscript(raw: string | null | undefined): Msg[]
export function sinceLastCompaction<T>(rows: readonly T[]): T[]
export function report(
  messages: readonly Msg[],
  options?: { config?: Partial<Config>; marks?: Record<string, Tier>; tokens?: number; window?: number },
): { plan: Plan; zone: Zone; used: number; rows: TriageRow[]; text: string }
