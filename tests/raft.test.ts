import assert from 'node:assert/strict'
import test from 'node:test'
import { Cluster, type Id } from '../src/raft.ts'

function elected() {
  const cluster = new Cluster()
  cluster.advance(3_000)
  return cluster
}

function node(cluster: Cluster, id: Id) {
  return cluster.nodes.find((n) => n.id === id)!
}

function leaders(cluster: Cluster) {
  return cluster.nodes.filter((n) => n.role === 'leader').map((n) => n.id)
}

function expectCommitted(cluster: Cluster, values: string[]) {
  cluster.assertSafety()
  for (const replica of cluster.nodes.filter((n) => n.online && !n.isolated)) {
    assert.deepEqual(
      replica.log.map((e) => e.value),
      values,
      replica.id,
    )
    assert.equal(replica.commitIndex, values.length, replica.id)
  }
}

test('the first election actually waits for a majority of delivered votes', () => {
  const cluster = new Cluster(42)
  assert.equal(cluster.propose('too early'), false)
  cluster.advance(1441)
  assert.equal(node(cluster, 'B').role, 'candidate')
  assert.equal(cluster.messages.filter((m) => m.kind === 'vote').length, 4)
  cluster.advance(336)
  assert.deepEqual(leaders(cluster), [])
  cluster.advance(1)
  assert.deepEqual(leaders(cluster), ['B'])
  assert.equal(cluster.messages.filter((m) => m.kind === 'append').length, 4)
  cluster.advance(20_000)
  assert.ok(cluster.nodes.every((n) => n.term === 1 && n.leaderId === 'B'))
})

test('splitting time into animation frames does not change events, packets or logs', () => {
  const cluster = new Cluster(193)
  function play(step: number) {
    const advance = (duration: number) => {
      for (let i = 0; i < duration; i += step) cluster.advance(Math.min(step, duration - i))
    }
    advance(5000)
    assert.ok(cluster.propose('one'))
    advance(180)
    cluster.isolate(leaders(cluster)[0]!)
    advance(4400)
    assert.ok(cluster.propose('two'))
    cluster.heal()
    advance(5577)
    cluster.assertSafety()
    return structuredClone([cluster.nodes, cluster.events, cluster.messages])
  }
  const baseline = play(10_000)
  cluster.reset()
  assert.deepEqual(play(17), baseline)
  assert.equal(cluster.time, 15_157)
  assert.throws(() => cluster.advance(-1), RangeError)
  assert.throws(() => cluster.advance(0.4), RangeError)
})

test('a partition permits two distinct terms but only the majority branch commits', () => {
  const cluster = elected()
  cluster.isolate('B')
  assert.ok(cluster.propose('abandoned', 'B'))
  cluster.advance(4500)
  assert.deepEqual(leaders(cluster), ['B', 'D'])
  assert.equal(node(cluster, 'B').term, 1)
  assert.equal(node(cluster, 'D').term, 2)
  assert.ok(cluster.propose('retained'))
  cluster.advance(1500)
  expectCommitted(cluster, ['retained'])
  assert.equal(node(cluster, 'B').commitIndex, 0)
  assert.equal(node(cluster, 'B').log[0]?.value, 'abandoned')
  cluster.heal()
  cluster.advance(2000)
  expectCommitted(cluster, ['retained'])
  assert.deepEqual(leaders(cluster), ['D'])
  assert.ok(cluster.events.some((e) => e.kind === 'sync' && e.node === 'B'))
})

test('a live minority fails to commit until the third replica returns', () => {
  const cluster = elected()
  for (const id of ['C', 'D', 'E'] as const) cluster.setOnline(id, false)
  assert.equal(cluster.propose('   '), false)
  assert.equal(cluster.propose('no redirect', 'A'), false)
  assert.ok(cluster.propose('held'))
  cluster.advance(8000)
  assert.equal(node(cluster, 'A').log.length, 1)
  assert.ok(cluster.nodes.every((n) => n.commitIndex === 0))
  cluster.heal()
  assert.equal(node(cluster, 'C').online, false)
  cluster.setOnline('C', true)
  cluster.advance(2000)
  expectCommitted(cluster, ['held'])
})

test('a restarted leader retains its vote and must commit a current-term entry first', () => {
  const cluster = elected()
  assert.ok(cluster.propose('old term'))
  // Stopping the sender before delivery leaves its log as the only up-to-date one.
  for (const id of ['B', 'C', 'D'] as const) cluster.setOnline(id, false)
  assert.equal(cluster.messages.length, 0)
  cluster.setOnline('B', true)
  assert.equal(node(cluster, 'B').votedFor, 'B')
  assert.equal(node(cluster, 'B').role, 'follower')
  cluster.advance(12_000)
  assert.deepEqual(leaders(cluster), ['B'])
  for (const replica of cluster.nodes.filter((n) => n.online)) {
    assert.ok(replica.term > 1)
    assert.equal(replica.log[0]?.term, 1)
    assert.equal(replica.commitIndex, 0)
  }
  assert.ok(cluster.propose('current term'))
  cluster.advance(2000)
  expectCommitted(cluster, ['old term', 'current term'])
})

test('late append replies and missing prefixes cannot roll back newer writes', () => {
  const cluster = elected()
  cluster.setOnline('E', false)
  const values = Array.from({ length: 36 }, (_, i) => String(i))
  for (const value of values) {
    assert.ok(cluster.propose(value))
    cluster.advance(12)
    cluster.assertSafety()
  }
  cluster.advance(1000)
  expectCommitted(cluster, values)
  assert.equal(node(cluster, 'E').log.length, 0)
  cluster.setOnline('E', true)
  cluster.advance(1500)
  expectCommitted(cluster, values)
})

test('an isolated candidate cannot elect itself and event history stays bounded', () => {
  const cluster = elected()
  cluster.isolate('C')
  cluster.advance(360_000)
  assert.equal(node(cluster, 'C').role, 'candidate')
  assert.deepEqual(leaders(cluster), ['B'])
  assert.equal(cluster.events.length, 100)
  assert.ok(cluster.events[0]!.time > 0)
  cluster.heal()
  cluster.advance(10_000)
  assert.equal(leaders(cluster).length, 1)
  assert.ok(cluster.propose('after term change'))
  cluster.advance(2000)
  expectCommitted(cluster, ['after term change'])
})

test('seeded disruptions preserve safety, including indirectly committed older entries', () => {
  // Seed 967 leaves a stale leader without an entry first committed in a later term.
  for (const seed of [0, 7, 29, 63, 148, 967, 1999]) {
    const cluster = new Cluster(seed)
    let state = 52 + seed * 31
    function random(limit: number) {
      state = Math.imul(state, 16807) >>> 0
      return Math.floor((state / 2 ** 32) * limit)
    }
    for (let i = 0; i < 100; i++) {
      const n = cluster.nodes[random(5)]!
      switch (random(8)) {
        case 0:
          cluster.isolate(n.id)
          break
        case 1:
          cluster.setOnline(n.id, !n.online)
          break
        case 2:
          cluster.heal()
          break
        case 3:
          cluster.setOnline(n.id, true)
          break
        default:
          cluster.propose(String(i))
      }
      cluster.advance(random(1800))
      cluster.assertSafety()
    }
    for (const n of cluster.nodes) cluster.setOnline(n.id, true)
    cluster.heal()
    cluster.advance(24_000)
    assert.ok(cluster.propose('barrier'))
    cluster.advance(10_000)
    expectCommitted(
      cluster,
      node(cluster, 'A').log.map((e) => e.value),
    )
    assert.equal(node(cluster, 'A').log.at(-1)?.value, 'barrier')
  }
})

test('the independent observer rejects a local commit with no quorum evidence', () => {
  const cluster = elected()
  cluster.isolate('B')
  assert.ok(cluster.propose('isolated'))
  // Inject an invalid transition into the observer's input.
  Object.assign(node(cluster, 'B'), { commitIndex: 1 })
  assert.throws(() => cluster.assertSafety(), /without quorum evidence/)
})
