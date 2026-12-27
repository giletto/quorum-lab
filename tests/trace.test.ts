import assert from 'node:assert/strict'
import test from 'node:test'
import { cases } from '../src/cases.ts'
import { MAX_TIME, readTrace, Timeline, type Trace } from '../src/trace.ts'

const empty: Trace = { version: 1, seed: 42, end: 5000, actions: [] }

function scenario(name: string) {
  const entry = cases.find((item) => item.name === name)
  assert.ok(entry, `missing case ${name}`)
  return new Timeline(readTrace(entry.trace))
}

function snapshot(timeline: Timeline) {
  const { time, nodes, events, messages } = timeline.cluster
  return structuredClone({ time, nodes, events, messages })
}

test('invalid metadata, ordering, action shapes and impossible writes fail before replay', () => {
  const write = { at: 2500, kind: 'write', node: 'B', value: 'x=1' }
  for (const invalid of [
    null,
    [],
    {},
    { ...empty, version: 2 },
    { ...empty, end: MAX_TIME + 1 },
    { ...empty, seed: -1 },
    { ...empty, seed: 2 ** 32 },
    { ...empty, seed: 1.5 },
    { ...empty, actions: Array(301).fill({ kind: 'heal', at: 0 }) },
    { ...empty, actions: [write, { at: 2499, kind: 'heal' }] },
  ])
    assert.throws(() => readTrace(invalid))

  for (const action of [
    null,
    { ...write, at: -1 },
    { ...write, at: 5001 },
    { ...write, at: 1.5 },
    { ...write, kind: 'unknown' },
    { ...write, node: 'Z' },
    { ...write, value: '\t  ' },
    { ...write, value: 'x'.repeat(49) },
    { ...write, value: 9 },
  ])
    assert.throws(() => readTrace({ ...empty, actions: [action] }))

  assert.throws(() => readTrace({ ...empty, actions: [{ ...write, node: 'A' }] }), /cannot accept/)
  assert.throws(() => readTrace({ ...empty, actions: [{ ...write, at: 0 }] }), /cannot accept/)
  assert.deepEqual(readTrace({ ...empty, actions: [{ ...write, extra: true }] }).actions, [write])
})

test('same-time actions preserve file order and seeks do not reapply them', () => {
  const run = new Timeline(
    readTrace({
      ...empty,
      actions: [
        { at: 0, kind: 'stop', node: 'E' },
        { at: 0, kind: 'stop', node: 'E' },
        { at: 0, kind: 'start', node: 'E' },
        { at: 0, kind: 'isolate', node: 'D' },
        { at: 0, kind: 'heal' },
      ],
    }),
  )
  const first = snapshot(run)
  assert.ok(first.nodes.every((n) => !n.isolated && n.online))
  run.seek(0)
  assert.deepEqual(snapshot(run), first)
  run.seek(5000)
  run.seek(0)
  assert.deepEqual(snapshot(run), first)
  assert.throws(() => run.seek(5001), RangeError)
  assert.throws(() => run.seek(-1), RangeError)
})

test('a branch replaces only future actions and keeps the original case intact', () => {
  const run = scenario('Conflicting writes')
  const original = structuredClone(run.trace)
  run.seek(4500)
  assert.throws(() => run.branch({ kind: 'write', at: 4500, node: 'D', value: 'wrong' }))
  assert.throws(() => run.branch({ kind: 'heal', at: 4600 }))
  assert.deepEqual(run.trace, original)
  run.branch({ kind: 'write', at: 4500, node: 'B', value: 'x=7' })
  run.branch({ kind: 'write', at: 4500, node: 'B', value: 'x=8' })
  assert.deepEqual(run.trace.actions.slice(0, 3), original.actions.slice(0, 3))
  assert.equal(run.trace.actions.length, 5)
  run.seek(run.trace.end)
  const final = snapshot(run)
  for (const node of final.nodes) {
    assert.equal(node.commitIndex, 5)
    assert.deepEqual(
      node.log.slice(3).map((e) => e.value),
      ['x=7', 'x=8'],
    )
  }
  run.seek(0)
  run.seek(run.trace.end)
  assert.deepEqual(snapshot(run), final)
  assert.deepEqual(scenario('Conflicting writes').trace, original)
})

test('action count and time limits still allow editing an earlier prefix', () => {
  const run = new Timeline(
    readTrace({
      ...empty,
      end: MAX_TIME - 1,
      actions: Array(300).fill({ kind: 'heal', at: 2 }),
    }),
  )
  run.seek(2)
  assert.throws(() => run.branch({ kind: 'heal', at: 2 }), /full/)
  run.seek(1)
  run.branch({ kind: 'isolate', node: 'A', at: 1 })
  assert.equal(run.trace.actions.length, 1)
  run.extend()
  assert.equal(run.trace.end, MAX_TIME)
  run.seek(MAX_TIME)
  assert.throws(() => run.branch({ kind: 'heal', at: MAX_TIME }), /Time limit/)
})

for (const item of cases) {
  test(`${item.name} replays identically after seeking and finishes with one committed log`, () => {
    const run = new Timeline(readTrace(item.trace))
    run.seek(item.start)
    const start = snapshot(run)
    for (let at = item.start; at < item.trace.end; at += 50) run.seek(at)
    run.seek(item.trace.end)
    const final = snapshot(run)
    assert.equal(final.nodes.filter((n) => n.role === 'leader').length, 1)
    for (const node of final.nodes) {
      assert.ok(node.online && !node.isolated)
      assert.equal(node.commitIndex, node.log.length)
      assert.deepEqual(node.log, final.nodes[0]!.log)
    }
    run.seek(item.start)
    assert.deepEqual(snapshot(run), start)
    run.seek(item.trace.end)
    assert.deepEqual(snapshot(run), final)
  })
}

test('conflicting writes keep the committed prefix and replace B’s fourth entry', () => {
  const run = scenario('Conflicting writes')
  run.seek(8640)
  const { nodes } = run.cluster
  const old = nodes.find((n) => n.id === 'B')!
  const current = nodes.find((n) => n.id === 'E')!
  assert.equal(old.role, 'leader')
  assert.equal(current.role, 'leader')
  assert.ok(old.term < current.term)
  assert.equal(old.commitIndex, 3)
  assert.equal(current.commitIndex, 4)
  assert.equal(old.log[3]?.value, 'x=4')
  assert.equal(current.log[3]?.value, 'x=9')
  const prefix = old.log.slice(0, 3)
  run.seek(run.trace.end)
  for (const n of run.cluster.nodes) {
    assert.deepEqual(n.log.slice(0, 3), prefix)
    assert.equal(n.log[3]?.value, 'x=9')
    assert.equal(n.commitIndex, 4)
  }
  assert.ok(run.cluster.events.some((e) => e.kind === 'sync' && e.node === 'B'))
})

test('crash and quorum cases exhibit different availability failures', () => {
  const crash = scenario('Leader crash')
  crash.seek(4800)
  assert.ok(crash.cluster.nodes.every((n) => n.role !== 'leader'))
  crash.seek(8200)
  assert.ok(crash.cluster.nodes.some((n) => n.role === 'leader' && n.id !== 'B'))
  const minority = scenario('Quorum loss')
  minority.seek(8000)
  const online = minority.cluster.nodes.filter((n) => n.online)
  assert.equal(online.length, 2)
  assert.ok(online.every((n) => n.log.length === 4 && n.commitIndex === 3))
  minority.seek(9000)
  assert.ok(minority.cluster.nodes.some((n) => n.commitIndex === 4))
})
