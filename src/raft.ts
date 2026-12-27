const IDS = ['A', 'B', 'C', 'D', 'E'] as const
const MAJORITY = 3
const HEARTBEAT_MS = 450
const EVENT_LIMIT = 100

export type Id = (typeof IDS)[number]
export type Entry = Readonly<{ term: number; value: string }>
export type NodeState = {
  id: Id
  role: 'follower' | 'candidate' | 'leader'
  term: number
  votedFor: Id | null
  leaderId: Id | null
  online: boolean
  isolated: boolean
  log: readonly Entry[]
  commitIndex: number
}

type Replica = NodeState & {
  log: Entry[]
  due: number
  votes: Set<Id>
  progress: Map<Id, { next: number; matched: number }>
}

type Rpc =
  | { kind: 'vote'; lastIndex: number; lastTerm: number }
  | { kind: 'ballot'; granted: boolean }
  | { kind: 'append'; prevIndex: number; prevTerm: number; entries: Entry[]; committed: number }
  | { kind: 'ack'; prevIndex: number; matched: number | null }

export type Message = Rpc & {
  id: number
  term: number
  from: Id
  to: Id
  sentAt: number
  deliverAt: number
}

export type LogEvent = {
  id: number
  time: number
  node: Id | null
  kind: 'election' | 'network' | 'write' | 'commit' | 'sync'
  text: string
}

// Protocol indexes start at 1. The implicit entry at index 0 is always term 0.
function termAt(node: Replica, index: number) {
  return node.log[index - 1]?.term ?? 0
}

function sameEntry(a: Entry | undefined, b: Entry) {
  return a?.term === b.term && a.value === b.value
}

export class Cluster {
  private seed = 42
  private state = 0
  private clock = 0
  private sequence = 0
  private replicas: Replica[] = []
  private queue: Message[] = []
  private history: LogEvent[] = []

  // Observers only. The protocol never consults global knowledge to make decisions.
  private elected = new Map<number, Id>()
  private committed: { entry: Entry; commitTerm: number }[] = []

  get time() {
    return this.clock
  }
  get nodes(): readonly Readonly<NodeState>[] {
    return this.replicas
  }
  get messages(): readonly Readonly<Message>[] {
    return this.queue
  }
  get events(): readonly Readonly<LogEvent>[] {
    return this.history
  }

  constructor(seed = 42) {
    this.reset(seed)
  }

  reset(seed = this.seed) {
    this.seed = this.state = seed >>> 0
    this.clock = this.sequence = 0
    this.history = []
    this.queue = []
    this.elected.clear()
    this.committed = []
    this.replicas = IDS.map((id) => ({
      id,
      role: 'follower',
      term: 0,
      votedFor: null,
      leaderId: null,
      online: true,
      isolated: false,
      log: [],
      commitIndex: 0,
      due: this.electionDeadline(),
      votes: new Set<Id>(),
      progress: new Map(),
    }))
    this.record('network', null, 'Five nodes started')
  }

  // Jump between events. Arrivals win ties with timers, then node ID breaks timer ties.
  advance(ms: number) {
    const end = this.clock + ms
    if (ms < 0 || !Number.isSafeInteger(end)) throw new RangeError('Expected whole milliseconds')
    while (true) {
      const next = this.replicas.reduce((a, b) => (a.due <= b.due ? a : b))
      const packet = this.queue[0]
      const at = Math.min(next.due, packet?.deliverAt ?? Infinity)
      if (at > end) break
      this.clock = at
      if (packet?.deliverAt === at) {
        this.queue.shift()
        this.receive(this.node(packet.to), packet)
      } else if (next.role === 'leader') {
        this.broadcast(next)
      } else {
        this.campaign(next)
      }
    }
    this.clock = end
  }

  setOnline(id: Id, online: boolean) {
    const node = this.node(id)
    if (node.online === online) return
    node.online = online
    this.dropTraffic(id)
    node.role = 'follower'
    node.leaderId = null
    node.votes.clear()
    node.progress.clear()
    node.due = online ? this.electionDeadline() : Infinity
    this.record('network', id, online ? 'Restarted with saved log' : 'Stopped')
  }

  isolate(id: Id) {
    const node = this.node(id)
    if (node.isolated) return
    node.isolated = true
    this.dropTraffic(id)
    this.record('network', id, 'Disconnected from all peers')
  }

  heal() {
    if (!this.replicas.some((n) => n.isolated)) return
    for (const node of this.replicas) node.isolated = false
    this.record('network', null, 'All links restored')
  }

  // Success means accepted locally. Only commitIndex indicates replication by a quorum.
  propose(value: string, leaderId?: Id) {
    const leader = this.replicas
      .filter((n) => n.online && n.role === 'leader' && (!leaderId || n.id === leaderId))
      .sort((a, b) => b.term - a.term)[0]
    if (!leader || !value.trim()) return false
    leader.log.push({ term: leader.term, value })
    this.record('write', leader.id, `Proposed #${leader.log.length} · ${value}`)
    this.broadcast(leader)
    return true
  }

  private node(id: Id) {
    const node = this.replicas.find((n) => n.id === id)
    if (!node) throw new RangeError('Unknown node')
    return node
  }

  private random(limit: number) {
    this.state = (Math.imul(1664525, this.state) + 1013904223) >>> 0
    return Math.floor((this.state / 2 ** 32) * limit)
  }

  private electionDeadline() {
    return this.clock + 1300 + this.random(1600)
  }

  private record(kind: LogEvent['kind'], node: Id | null, text: string) {
    this.history.push({ id: ++this.sequence, time: this.clock, kind, node, text })
    if (this.history.length > EVENT_LIMIT) this.history.shift()
  }

  private dropTraffic(id: Id) {
    this.queue = this.queue.filter((m) => m.from !== id && m.to !== id)
  }

  private send(sender: Replica, to: Id, body: Rpc) {
    const peer = this.node(to)
    if (sender.isolated || peer.isolated || !peer.online) return
    this.queue.push({
      ...body,
      id: ++this.sequence,
      term: sender.term,
      from: sender.id,
      to,
      sentAt: this.clock,
      deliverAt: this.clock + 120 + this.random(101),
    })
    this.queue.sort((a, b) => a.deliverAt - b.deliverAt || a.id - b.id)
  }

  private campaign(node: Replica) {
    node.role = 'candidate'
    node.term++
    node.leaderId = null
    node.votedFor = node.id
    node.votes = new Set([node.id])
    node.due = this.electionDeadline()
    this.record('election', node.id, `Called election for term ${node.term}`)
    for (const to of IDS) {
      if (to !== node.id)
        this.send(node, to, {
          kind: 'vote',
          lastIndex: node.log.length,
          lastTerm: termAt(node, node.log.length),
        })
    }
  }

  private win(node: Replica) {
    if (this.elected.has(node.term)) throw new Error('Two leaders in one term')
    this.elected.set(node.term, node.id)
    node.role = 'leader'
    node.leaderId = node.id
    for (const id of IDS) {
      if (id !== node.id) node.progress.set(id, { next: node.log.length + 1, matched: 0 })
    }
    this.record('election', node.id, `Elected leader for term ${node.term} · ${node.votes.size}/5 votes`)
    this.broadcast(node)
  }

  private broadcast(leader: Replica) {
    leader.due = this.clock + HEARTBEAT_MS
    for (const [to, progress] of leader.progress) this.append(leader, to, progress.next)
  }

  private append(leader: Replica, to: Id, next: number) {
    const prevIndex = next - 1
    this.send(leader, to, {
      kind: 'append',
      prevIndex,
      prevTerm: termAt(leader, prevIndex),
      entries: leader.log.slice(prevIndex),
      committed: leader.commitIndex,
    })
  }

  private receive(node: Replica, packet: Message) {
    if (packet.term > node.term) {
      if (node.role === 'leader') {
        this.record('election', node.id, `Stepped down in term ${packet.term}`)
        node.due = this.electionDeadline()
      }
      node.term = packet.term
      node.role = 'follower'
      node.votedFor = node.leaderId = null
      node.progress.clear()
    }
    const current = packet.term === node.term
    switch (packet.kind) {
      case 'vote': {
        const lastTerm = termAt(node, node.log.length)
        const fresh =
          packet.lastTerm > lastTerm ||
          (packet.lastTerm === lastTerm && packet.lastIndex >= node.log.length)
        const granted = current && fresh && (!node.votedFor || node.votedFor === packet.from)
        if (granted) {
          node.votedFor = packet.from
          node.due = this.electionDeadline()
        }
        this.send(node, packet.from, { kind: 'ballot', granted })
        break
      }
      case 'ballot':
        if (current && node.role === 'candidate' && packet.granted) {
          node.votes.add(packet.from)
          if (node.votes.size >= MAJORITY) this.win(node)
        }
        break
      case 'append': {
        const matched = current ? this.replicate(node, packet) : null
        this.send(node, packet.from, { kind: 'ack', prevIndex: packet.prevIndex, matched })
        break
      }
      case 'ack':
        if (current && node.role === 'leader') this.acknowledge(node, packet)
    }
  }

  private replicate(node: Replica, packet: Message & { kind: 'append' }) {
    node.role = 'follower'
    node.leaderId = packet.from
    node.due = this.electionDeadline()
    if (termAt(node, packet.prevIndex) !== packet.prevTerm) return null

    // An older, shorter packet may arrive late. Only an actual conflict permits truncation.
    let matched = packet.prevIndex
    for (const entry of packet.entries) {
      const local = node.log[matched]
      if (local && local.term !== entry.term) {
        if (matched < node.commitIndex) throw new Error('Overwriting a committed entry')
        this.record('sync', node.id, `Replaced conflicting log from #${matched + 1}`)
        node.log.length = matched
      }
      if (node.log.length === matched) node.log.push(entry)
      matched++
    }
    node.commitIndex = Math.max(node.commitIndex, Math.min(packet.committed, matched))
    return matched
  }

  private acknowledge(leader: Replica, packet: Message & { kind: 'ack' }) {
    const progress = leader.progress.get(packet.from)!
    if (packet.matched === null) {
      // Ignore superseded rejections. Never backtrack through a proven match.
      if (progress.next === packet.prevIndex + 1 && packet.prevIndex > progress.matched) {
        progress.next--
        this.append(leader, packet.from, progress.next)
      }
      return
    }
    progress.matched = Math.max(progress.matched, packet.matched)
    progress.next = Math.max(progress.next, progress.matched + 1)
    const copies = [leader.log.length, ...Array.from(leader.progress.values(), (p) => p.matched)]
    const index = copies.sort((a, b) => b - a)[MAJORITY - 1]!
    if (index <= leader.commitIndex || termAt(leader, index) !== leader.term) return

    leader.commitIndex = index
    // A previous term's entries can become committed indirectly in this term.
    for (let i = this.committed.length; i < index; i++) {
      this.committed.push({ entry: leader.log[i]!, commitTerm: leader.term })
    }
    this.record('commit', leader.id, `Committed through #${index} · majority reached`)
  }

  assertSafety() {
    for (const a of this.replicas) {
      if (a.commitIndex > a.log.length) throw new Error('Commit exceeds log')
      if (a.commitIndex > this.committed.length) throw new Error('Commit without quorum evidence')
      if (a.role === 'leader' && this.elected.get(a.term) !== a.id) throw new Error('Invalid leader')
      for (let i = 0; i < this.committed.length; i++) {
        const { entry, commitTerm } = this.committed[i]!
        if (sameEntry(a.log[i], entry)) continue
        if (i < a.commitIndex) throw new Error('Committed logs disagree')
        if (a.role === 'leader' && a.term > commitTerm) throw new Error('Leader missing committed entry')
      }
      for (const b of this.replicas) {
        if (b.id <= a.id) continue
        let divergent = false
        for (let i = 0; i < Math.min(a.log.length, b.log.length); i++) {
          const entry = b.log[i]!
          if (!sameEntry(a.log[i], entry)) divergent = true
          if (divergent && a.log[i]!.term === entry.term) throw new Error('Log matching violation')
        }
      }
    }
    const last = this.committed.length - 1
    if (last >= 0) {
      const copies = this.replicas.filter((n) => sameEntry(n.log[last], this.committed[last]!.entry))
      if (copies.length < MAJORITY) throw new Error('Committed entry lost its majority')
    }
  }
}
