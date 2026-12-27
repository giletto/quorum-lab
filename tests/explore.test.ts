import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { Counterexample, explore } from '../scripts/explore.ts'
import { Timeline, readTrace } from '../src/trace.ts'

test('each first intervention covers both delivery windows and every valid target', () => {
  const { stats, slowest } = explore({ depth: 1 })
  assert.equal(stats.schedules, 22)
  assert.equal(stats.recovered, stats.schedules)
  assert.deepEqual(stats.actions, { isolate: 10, stop: 10, start: 0, heal: 0, write: 2 })
  assert.ok(stats.competingLeaders > 0)
  assert.deepEqual(explore({ depth: 1 }).slowest, slowest)
  const run = new Timeline(readTrace(slowest))
  run.seek(slowest.end)
  const reference = run.cluster.nodes[0]!.log
  assert.equal(reference.at(-1)?.value, 'barrier')
  for (const node of run.cluster.nodes) {
    assert.deepEqual(node.log, reference)
    assert.equal(node.commitIndex, reference.length)
  }
})

test('depth three reaches quorum loss and conflicting histories before full recovery', () => {
  const { stats } = explore()
  assert.equal(stats.schedules, 9362)
  assert.equal(stats.recovered, stats.schedules)
  assert.ok(stats.withoutQuorum > 0)
  assert.ok(stats.repairedConflicts > 0)
  assert.ok(stats.slowestMs <= stats.deadline)
  assert.equal(
    Object.values(stats.actions).reduce((sum, n) => sum + n, 0),
    3 * stats.schedules,
  )
})

test('a missed deadline returns the exact trace for the browser', () => {
  let failure: Counterexample | undefined
  try {
    explore({ deadline: 100, depth: 1 })
  } catch (error) {
    assert.ok(error instanceof Counterexample)
    failure = error
  }
  assert.ok(failure)
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/explore.ts', '--deadline', '100', '--depth', '1'],
    { encoding: 'utf8' },
  )
  assert.equal(child.status, 1)
  assert.match(child.stderr, /Recovery exceeded 100 ms/)
  assert.deepEqual(readTrace(JSON.parse(child.stdout)), failure.trace)
})

test('the explorer rejects unsafe bounds before running any schedules', () => {
  assert.throws(() => explore({ seed: 2 ** 32 }), RangeError)
  assert.throws(() => explore({ depth: 4 }), RangeError)
  assert.throws(() => explore({ depth: 1.5 }), RangeError)
  assert.throws(() => explore({ deadline: 0 }), RangeError)
})

test('the CLI rejects a blank seed instead of silently using zero', () => {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/explore.ts', '--seed', '   ', '--depth', '1'],
    { encoding: 'utf8' },
  )
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /decimal integer for --seed/)
})
