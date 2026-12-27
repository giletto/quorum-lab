import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { Cluster } from '../src/raft.ts'
import { applyAction, type Action, type Trace } from '../src/trace.ts'

const START = 5000
const WINDOWS = [180, 2600]
const SAMPLE_MS = 100

export class Counterexample extends Error {
  readonly trace: Trace

  constructor(cause: unknown, trace: Trace) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.trace = trace
  }
}

function* choices(cluster: Cluster, step: number): Generator<Action> {
  const at = cluster.time
  for (const node of cluster.nodes) {
    if (node.online && !node.isolated) yield { at, kind: 'isolate', node: node.id }
    yield { at, kind: node.online ? 'stop' : 'start', node: node.id }
    if (node.role === 'leader') {
      yield { at, kind: 'write', node: node.id, value: `write-${step}-${node.id}` }
    }
  }
  if (cluster.nodes.some((n) => n.isolated)) yield { at, kind: 'heal' }
}

function aligned(cluster: Cluster) {
  const leader = cluster.nodes.find((n) => n.role === 'leader')
  if (leader && cluster.nodes.every((n) => n.leaderId === leader.id && n.term === leader.term)) {
    return leader
  }
}

function converged(cluster: Cluster) {
  const leader = aligned(cluster)
  if (leader?.log.at(-1)?.value !== 'barrier' || leader.log.at(-1)?.term !== leader.term) return false
  return cluster.nodes.every(
    (n) =>
      n.commitIndex === leader.log.length &&
      n.log.length === n.commitIndex &&
      n.log.every((e, i) => e.term === leader.log[i]!.term && e.value === leader.log[i]!.value),
  )
}

export function explore({ seed = 42, depth = 3, deadline = 16_000 } = {}) {
  for (const [name, value, min, max] of [
    ['seed', seed, 0, 0xffffffff],
    ['depth', depth, 1, 3],
    ['deadline', deadline, 1, 60_000],
  ] as const) {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new RangeError(`${name} must be an integer between ${min} and ${max}`)
    }
  }

  const stats = {
    seed,
    depth,
    deadline,
    schedules: 0,
    recovered: 0,
    checks: 0,
    slowestMs: 0,
    competingLeaders: 0,
    withoutQuorum: 0,
    repairedConflicts: 0,
    actions: { isolate: 0, stop: 0, start: 0, heal: 0, write: 0 },
  }
  let slowest: Trace = { version: 1, seed, end: 0, actions: [] }

  // Reconstruct each prefix from its public trace. No simulator snapshots or test-only state.
  function replay(actions: Action[], delay: number, recover: boolean) {
    const cluster = new Cluster(seed)
    const trace: Trace = { version: 1, seed, end: 0, actions: [] }
    let competing = false
    let minority = false
    function check() {
      cluster.assertSafety()
      stats.checks++
      competing ||= cluster.nodes.filter((n) => n.role === 'leader').length > 1
      minority ||= cluster.nodes.filter((n) => n.online && !n.isolated).length < 3
    }
    function advance(to: number) {
      trace.end = to
      cluster.advance(to - cluster.time)
      check()
    }
    function apply(action: Action) {
      trace.actions.push(action)
      applyAction(cluster, action)
      check()
    }
    try {
      advance(START)
      const first = aligned(cluster)
      if (first) apply({ at: START, kind: 'write', node: first.id, value: 'initial' })
      for (const action of actions) {
        advance(action.at)
        apply(action)
      }
      advance(cluster.time + delay)
      if (!recover) return cluster

      stats.schedules++
      for (const action of actions) stats.actions[action.kind]++
      const at = cluster.time
      if (cluster.nodes.some((n) => n.isolated)) apply({ at, kind: 'heal' })
      for (const n of cluster.nodes) if (!n.online) apply({ at, kind: 'start', node: n.id })

      // An idle leader may leave a longer, uncommitted follower suffix intact.
      // A fresh entry forces a prefix comparison and commitment in the current term.
      let sentTerm = 0
      while (cluster.time < at + deadline) {
        const leader = aligned(cluster)
        // An election can interrupt a write even after all links are healthy.
        if (leader && leader.term !== sentTerm) {
          apply({ at: cluster.time, kind: 'write', node: leader.id, value: 'barrier' })
          sentTerm = leader.term
        }
        advance(Math.min(cluster.time + SAMPLE_MS, at + deadline))
        if (converged(cluster)) break
      }
      if (!converged(cluster)) throw new Error(`Recovery exceeded ${deadline} ms`)
      stats.recovered++
      if (competing) stats.competingLeaders++
      if (minority) stats.withoutQuorum++
      if (cluster.events.some((e) => e.kind === 'sync')) stats.repairedConflicts++
      if (cluster.time - at > stats.slowestMs) {
        stats.slowestMs = cluster.time - at
        slowest = trace
      }
      return cluster
    } catch (cause) {
      throw new Counterexample(cause, trace)
    }
  }

  function visit(prefix: Action[]) {
    if (prefix.length === depth) {
      replay(prefix, 2600, true)
      return
    }
    for (const delay of WINDOWS) {
      const cluster = replay(prefix, delay, false)
      for (const action of choices(cluster, prefix.length + 1)) visit([...prefix, action])
    }
  }
  visit([])
  return { stats, slowest }
}

function main() {
  try {
    const { values } = parseArgs({
      options: {
        seed: { type: 'string', default: '42' },
        depth: { type: 'string', default: '3' },
        deadline: { type: 'string', default: '16000' },
        trace: { type: 'boolean' },
      },
    })
    for (const option of ['seed', 'depth', 'deadline'] as const) {
      if (!/^\d+$/.test(values[option])) throw new Error(`Expected a decimal integer for --${option}`)
    }
    const result = explore({
      seed: Number(values.seed),
      depth: Number(values.depth),
      deadline: Number(values.deadline),
    })
    console.log(JSON.stringify(values.trace ? result.slowest : result.stats, null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    if (error instanceof Counterexample) console.log(JSON.stringify(error.trace, null, 2))
    process.exitCode = 1
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main()
