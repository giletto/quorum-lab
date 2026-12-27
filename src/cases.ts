import type { Trace } from './trace.ts'

const initial: Trace = {
  version: 1,
  seed: 42,
  end: 12500,
  actions: [
    { at: 2300, kind: 'write', node: 'B', value: 'x=1' },
    { at: 3100, kind: 'write', node: 'B', value: 'y=2' },
    { at: 3900, kind: 'write', node: 'B', value: 'z=3' },
  ],
}

export const cases = [
  {
    name: 'Conflicting writes',
    start: 8640,
    trace: {
      ...initial,
      actions: [
        ...initial.actions,
        { at: 4700, kind: 'isolate', node: 'B' },
        { at: 5100, kind: 'write', node: 'B', value: 'x=4' },
        { at: 8100, kind: 'write', node: 'E', value: 'x=9' },
        { at: 10000, kind: 'heal' },
      ],
    },
  },
  {
    name: 'Leader crash',
    start: 4200,
    trace: {
      ...initial,
      actions: [
        ...initial.actions,
        { at: 4600, kind: 'stop', node: 'B' },
        { at: 8300, kind: 'start', node: 'B' },
      ],
    },
  },
  {
    name: 'Quorum loss',
    start: 6000,
    trace: {
      ...initial,
      actions: [
        ...initial.actions,
        { at: 4700, kind: 'stop', node: 'A' },
        { at: 4700, kind: 'stop', node: 'C' },
        { at: 4700, kind: 'stop', node: 'D' },
        { at: 5100, kind: 'write', node: 'B', value: 'x=4' },
        { at: 8100, kind: 'start', node: 'C' },
        { at: 9300, kind: 'start', node: 'A' },
        { at: 9300, kind: 'start', node: 'D' },
      ],
    },
  },
  { name: 'Empty cluster', start: 0, trace: { ...initial, actions: [], end: 15000 } },
] satisfies { name: string; start: number; trace: Trace }[]
