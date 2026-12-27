import { Cluster, type Id } from './raft.ts'

export type Action =
  | { at: number; kind: 'isolate' | 'stop' | 'start'; node: Id }
  | { at: number; kind: 'heal' }
  | { at: number; kind: 'write'; node: Id; value: string }

export type Trace = { version: 1; seed: number; end: number; actions: Action[] }

export function applyAction(cluster: Cluster, action: Action): void {
  switch (action.kind) {
    case 'start':
      return cluster.setOnline(action.node, true)
    case 'stop':
      return cluster.setOnline(action.node, false)
    case 'isolate':
      return cluster.isolate(action.node)
    case 'heal':
      return cluster.heal()
    case 'write':
      if (!cluster.propose(action.value, action.node)) {
        throw new Error(`Node ${action.node} cannot accept a write at ${action.at} ms.`)
      }
  }
}

export const MAX_TIME = 300_000
const MAX_ACTIONS = 300

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_TIME
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readAction(input: unknown, earliest: number): Action {
  if (!isObject(input) || !isTime(input.at) || input.at < earliest) {
    throw new Error('Actions need ordered, nonnegative millisecond timestamps.')
  }
  const { at, kind, node, value } = input
  if (kind === 'heal') return { at, kind }
  if (node === 'A' || node === 'B' || node === 'C' || node === 'D' || node === 'E') {
    if (kind === 'start' || kind === 'stop' || kind === 'isolate') return { at, kind, node }
    if (kind === 'write' && typeof value === 'string' && value.trim() && value.length <= 48) {
      return { at, kind, node, value }
    }
  }
  throw new Error(`Invalid action at ${at} ms. Writes must contain 1–48 characters.`)
}

// Normalize untrusted input. A preflight replay also rejects impossible writes before
// replacing the viewer's current experiment.
export function readTrace(input: unknown): Trace {
  if (
    !isObject(input) ||
    input.version !== 1 ||
    !isTime(input.end) ||
    typeof input.seed !== 'number' ||
    !Number.isInteger(input.seed) ||
    input.seed < 0 ||
    input.seed > 0xffffffff ||
    !Array.isArray(input.actions) ||
    input.actions.length > MAX_ACTIONS
  ) {
    throw new Error('Expected a version 1 trace, up to 300 actions and 5 minutes.')
  }
  const trace: Trace = { version: 1, seed: input.seed, end: input.end, actions: [] }
  let last = 0
  for (const item of input.actions) {
    const action = readAction(item, last)
    if (action.at > trace.end) throw new Error('Action beyond end of trace.')
    trace.actions.push(action)
    last = action.at
  }
  new Timeline(trace).seek(trace.end)
  return trace
}

export class Timeline {
  readonly cluster: Cluster
  private cursor = 0
  private recording: Trace

  constructor(trace: Trace) {
    this.recording = { ...trace, actions: [...trace.actions] }
    this.cluster = new Cluster(trace.seed)
    this.seek(0)
  }

  get trace(): Readonly<Trace> {
    return this.recording
  }

  seek(time: number) {
    if (!isTime(time) || time > this.trace.end) throw new RangeError('Outside this trace.')
    if (time < this.cluster.time) {
      this.cluster.reset()
      this.cursor = 0
    }
    while (this.cursor < this.trace.actions.length) {
      const action = this.trace.actions[this.cursor]
      if (action.at > time) break
      this.cluster.advance(action.at - this.cluster.time)
      applyAction(this.cluster, action)
      this.cursor++
    }
    this.cluster.advance(time - this.cluster.time)
    this.cluster.assertSafety()
  }

  // An intervention keeps the observed prefix and replaces the unobserved future.
  branch(action: Action) {
    if (this.cursor >= MAX_ACTIONS) throw new Error('Trace full. Save it and start a new experiment.')
    if (action.at !== this.cluster.time) throw new Error('Branch at the current time.')
    if (action.at >= MAX_TIME) throw new Error('Time limit reached. Rewind or open a new case.')
    const next = readAction(action, this.cluster.time)
    applyAction(this.cluster, next)
    this.recording.actions.splice(this.cursor, Infinity, next)
    this.cursor++
    this.recording.end = Math.min(MAX_TIME, Math.max(this.trace.end, action.at + 8000))
    this.cluster.assertSafety()
  }

  extend() {
    this.recording.end = Math.min(MAX_TIME, this.trace.end + 10_000)
  }
}
