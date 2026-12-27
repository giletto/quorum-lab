import type { Cluster, Id, NodeState } from './raft.ts'

export function get<T extends HTMLElement = HTMLElement>(id: string) {
  const element = document.getElementById(id)
  if (!element) throw new Error('Missing #' + id)
  return element as T
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
  const element = document.createElement(tag)
  element.textContent = text
  element.className = className
  return element
}

const svg = 'http://www.w3.org/2000/svg'
const paths = {
  play: 'M6 4 20 12 6 20Z',
  pause: 'M8 5V19M16 5V19',
  rewind: 'M4 6v6h6 M4 12a8 8 0 1 1 2.3 5.7',
  step: 'M5 5 15 12 5 19Z M19 5V19',
  down: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  up: 'M12 15V3m-5 5 5-5 5 5M4 15v5h16v-5',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  help: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M9.5 9a2.5 2.5 0 1 1 4 2L12 12v1m0 3h.01',
  close: 'M6 6 18 18M6 18 18 6',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5m0-9v.5',
  cut: 'M3 3l18 18M10 6l2-2a5 5 0 0 1 7 7M14 18l-2 2a5 5 0 0 1-7-7l1-1',
  heal: 'M10 13a4 4 0 0 1 .8-5l4-4a4 4 0 0 1 6 6l-2 2M14 11a4 4 0 0 1-.8 5l-4 4a4 4 0 0 1-6-6l2-2',
  stop: 'M5 5h14v14H5Z',
}

export function icon(parent: HTMLElement, name: keyof typeof paths, label = '') {
  const symbol = document.createElementNS(svg, 'svg')
  symbol.setAttribute('viewBox', '0 0 24 24')
  symbol.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg, 'path')
  path.setAttribute('d', paths[name])
  symbol.append(path)
  parent.replaceChildren(symbol, label)
}

for (const item of document.querySelectorAll<HTMLElement>('[data-icon]')) {
  icon(item, item.dataset.icon as keyof typeof paths, item.textContent ?? '')
}

export const seconds = (ms: number) => (ms / 1000).toFixed(3) + 's'
const loc: Record<Id, [number, number]> = {
  A: [42, 16],
  B: [14, 46],
  C: [84, 20],
  D: [84, 75],
  E: [42, 79],
}

function state(node: NodeState) {
  return !node.online ? 'stopped' : node.isolated ? 'isolated' : node.role
}

export function makeMap(select: (node: Id) => void) {
  const map = get('map')
  const links = document.querySelector<SVGSVGElement>('#links')!
  const ids = Object.keys(loc) as Id[]
  const edges = ids.flatMap((a, i) =>
    ids.slice(i + 1).map((b) => {
      const line = document.createElementNS(svg, 'line')
      line.setAttribute('x1', String(loc[a][0]))
      line.setAttribute('y1', String(loc[a][1]))
      line.setAttribute('x2', String(loc[b][0]))
      line.setAttribute('y2', String(loc[b][1]))
      links.append(line)
      return { a, b, line }
    }),
  )
  const buttons = ids.map((id) => {
    const button = el('button', '', 'node')
    const role = el('small')
    button.append(el('b', id), ' ', role)
    button.onclick = () => select(id)
    button.style.left = loc[id][0] + '%'
    button.style.top = loc[id][1] + '%'
    map.append(button)
    return { button, role }
  })
  const particles: HTMLElement[] = []
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)')
  return {
    nodes(cluster: Cluster, chosen: Id) {
      const byId = new Map(cluster.nodes.map((n) => [n.id, n]))
      for (const { a, b, line } of edges) {
        const pair = [byId.get(a)!, byId.get(b)!]
        const cut = pair.some((n) => n.isolated || !n.online)
        line.setAttribute('class', cut ? 'cut' : pair.some((n) => n.role === 'leader') ? 'active' : '')
      }
      cluster.nodes.forEach((n, i) => {
        const { button, role } = buttons[i]
        button.className = 'node ' + state(n)
        button.setAttribute('aria-pressed', String(chosen === n.id))
        role.textContent = n.online ? `${n.role} · T${n.term}` : 'stopped'
        button.setAttribute('aria-description', n.isolated ? 'Isolated from all peers' : 'Select node')
      })
    },
    packets(cluster: Cluster) {
      const visible = reduce.matches ? [] : cluster.messages.slice(0, 80)
      while (particles.length < visible.length) {
        const dot = el('i')
        map.append(dot)
        particles.push(dot)
      }
      particles.forEach((dot, i) => {
        const packet = visible[i]
        dot.hidden = !packet
        if (!packet) return
        const ratio = (cluster.time - packet.sentAt) / (packet.deliverAt - packet.sentAt)
        const a = loc[packet.from],
          b = loc[packet.to]
        dot.style.left = a[0] + (b[0] - a[0]) * ratio + '%'
        dot.style.top = a[1] + (b[1] - a[1]) * ratio + '%'
        dot.className = packet.kind
      })
    },
  }
}

export function logs(cluster: Cluster, selected: Id) {
  const matrix = get('matrix')
  const width = Math.max(5, ...cluster.nodes.map((n) => n.log.length))
  const stickRight = matrix.scrollWidth - matrix.scrollLeft - matrix.clientWidth < 4
  const grid = el('div', '', 'grid')
  grid.style.setProperty('--count', String(width))
  grid.append(el('small', 'Node', 'row-name'))
  for (let i = 1; i <= width; i++) grid.append(el('small', '#' + i))
  for (const n of cluster.nodes) {
    const label = el('b', n.id, 'row-name ' + state(n) + (n.id === selected ? ' chosen' : ''))
    label.append(el('span', 'T' + n.term))
    grid.append(label)
    for (let i = 0; i < width; i++) {
      const entry = n.log[i]
      const status = !entry ? 'empty' : i < n.commitIndex ? 'committed' : 'pending'
      const block = el('div', '', 'block ' + status)
      if (entry) {
        block.append(el('span', entry.value), el('small', 'T' + entry.term))
        block.title = `${n.id} #${i + 1} · ${entry.value} · term ${entry.term} · ${status}`
        block.setAttribute('aria-label', block.title)
      }
      grid.append(block)
    }
  }
  matrix.replaceChildren(grid)
  if (stickRight) matrix.scrollLeft = matrix.scrollWidth
}

export function journal(cluster: Cluster, jump: (ms: number) => void) {
  const filter = get<HTMLSelectElement>('filter').value
  const rows = cluster.events
    .filter((e) => !filter || e.kind === filter)
    .reverse()
    .map((event) => {
      const row = el('button')
      row.append(
        el('time', seconds(event.time)),
        el('span', event.kind, event.kind),
        el('b', event.node ?? '–'),
        el('span', event.text),
      )
      row.title = 'Jump to ' + seconds(event.time)
      row.onclick = () => jump(event.time)
      return row
    })
  get('events').replaceChildren(...(rows.length ? rows : [el('p', 'No matching events at this time.')]))
}

export function describe(cluster: Cluster) {
  const leaders = cluster.nodes.filter((n) => n.role === 'leader')
  const connected = cluster.nodes.filter((n) => n.online && !n.isolated)
  const active = connected.find((n) => n.role === 'leader')
  if (connected.length < 3)
    return 'No majority. A leader needs at least three replicas, including itself, to commit a new write.'
  if (leaders.length > 1 && leaders.every((n) => !n.isolated)) {
    return 'Links restored. Play or step to let the older leader learn the higher term.'
  }
  if (leaders.length > 1)
    return `${leaders.length === 2 ? 'Two' : leaders.length} leaders in different terms. Only the majority can commit. Restore the links to see which entry survives.`
  if (!active)
    return 'Waiting for a leader. The first candidate with three votes becomes leader for its term.'
  if (active.commitIndex < active.log.length && active.log.at(-1)!.term < active.term) {
    return 'The leader inherited an uncommitted entry. Send a new command in its current term to commit the prefix.'
  }
  if (active.commitIndex < active.log.length)
    return `Node ${active.id} has a pending write. Watch for acknowledgements from two peers.`
  if (connected.length < 5)
    return `Node ${active.id} can still reach a majority. Recover the missing nodes to bring their logs up to date.`
  if (
    connected.some((n) => n.commitIndex !== active.commitIndex || n.log.length !== active.log.length)
  ) {
    return 'The leader is sending entries and its commit index to followers. A conflicting suffix is replaced only when new entries arrive.'
  }
  return `All five logs agree through index ${active.commitIndex}. Try isolating leader ${active.id} or stopping three replicas.`
}
