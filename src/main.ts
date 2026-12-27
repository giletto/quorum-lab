import { cases } from './cases.ts'
import { MAX_TIME, Timeline, readTrace, type Action, type Trace } from './trace.ts'
import type { Id } from './raft.ts'
import { describe, el, get, icon, journal, logs, makeMap, seconds } from './views.ts'

const scenario = get<HTMLSelectElement>('case')
const play = get<HTMLButtonElement>('play')
const seek = get<HTMLInputElement>('seek')
const target = get<HTMLSelectElement>('target')
const value = get<HTMLInputElement>('value')
const input = get<HTMLInputElement>('file')
const speed = get<HTMLSelectElement>('speed')
const options: { name: string; trace: Trace; start: number }[] = [...cases]
let timeline: Timeline
let selected: Id = 'B'
let playing = false
let previous = 0
let timer = 0
let lastState = ''
let leaderList = ''
let lastEvent = -1

function notify(message: string) {
  const box = get('notice')
  box.hidden = false
  box.textContent = message
  clearTimeout(timer)
  timer = window.setTimeout(() => (box.hidden = true), 4000)
}

const map = makeMap((id) => {
  selected = id
  if (Array.from(target.options).some((option) => option.value === id)) target.value = id
  render()
})

function ruler() {
  const { actions, end, seed } = timeline.trace
  get('seed').textContent = String(seed)
  seek.max = String(end)
  get('end').textContent = seconds(end)
  get('ticks').replaceChildren(
    ...actions.map((action) => {
      const marker = el('i', '', action.kind)
      marker.style.left = 100 * (action.at / (end || 1)) + '%'
      return marker
    }),
  )
}

function render() {
  const { cluster } = timeline
  seek.value = String(cluster.time)
  seek.style.setProperty('--position', 100 * (cluster.time / (timeline.trace.end || 1)) + '%')
  get('current').textContent = seconds(cluster.time)
  seek.setAttribute('aria-valuetext', seconds(cluster.time))
  map.packets(cluster)
  const id = cluster.events.at(-1)?.id ?? 0
  if (id !== lastEvent) {
    journal(cluster, jump)
    lastEvent = id
  }
  const signature =
    selected +
    cluster.nodes
      .map((n) =>
        [n.term, n.role, n.isolated, n.online, n.commitIndex, n.log.length, n.log.at(-1)?.term].join(
          ':',
        ),
      )
      .join('/')
  if (signature === lastState) return
  lastState = signature
  map.nodes(cluster, selected)
  logs(cluster, selected)
  const chosen = cluster.nodes.find((n) => n.id === selected)!
  const isolated = cluster.nodes.some((n) => n.isolated)
  const reachable = cluster.nodes.filter((n) => n.online && !n.isolated).length
  get('health').className = reachable === 5 ? 'healthy' : 'disrupted'
  get('health').textContent =
    reachable === 5 ? 'Connected' : reachable < 3 ? 'No quorum' : isolated ? 'Partitioned' : 'Degraded'
  get('chosen').textContent = 'Node ' + selected
  get<HTMLButtonElement>('isolate').disabled = chosen.isolated || !chosen.online
  get<HTMLButtonElement>('heal').disabled = !isolated
  icon(get('stop'), chosen.online ? 'stop' : 'play', chosen.online ? 'Stop' : 'Start')
  get('explain').textContent = describe(cluster)
  const leaders = cluster.nodes
    .filter((n) => n.online && n.role === 'leader')
    .sort((a, b) => b.term - a.term)
  const list = leaders.map((n) => n.id).join()
  if (!target.options.length || leaderList !== list) {
    leaderList = list
    target.replaceChildren(...leaders.map((n) => new Option('Leader ' + n.id, n.id)))
    if (!leaders.length) target.add(new Option('No leader', ''))
    target.disabled = get<HTMLButtonElement>('write').disabled = !leaders.length
  }
}

function pause() {
  playing = false
  icon(play, 'play', 'Play')
  cancelAnimationFrame(frame)
}

function jump(ms: number) {
  pause()
  timeline.seek(ms)
  render()
}

function restore() {
  const item = options[scenario.selectedIndex]
  timeline = new Timeline(item.trace)
  lastState = leaderList = ''
  target.replaceChildren()
  lastEvent = -1
  selected = 'B'
  get('branch').hidden = true
  ruler()
  jump(item.start)
}

function intervene(action: Action) {
  pause()
  try {
    timeline.branch(action)
    ruler()
    render()
    get('branch').hidden = false
    notify('Branch saved in memory. Press Play to advance.')
  } catch (error) {
    notify((error as Error).message)
  }
}

let frame = 0
function tick(now: number) {
  if (!playing) return
  const elapsed = Math.max(0, Math.min(now - previous, 100))
  const ms = Math.floor(elapsed * Number(speed.value))
  previous = now - (elapsed - ms / Number(speed.value))
  timeline.seek(Math.min(timeline.cluster.time + ms, timeline.trace.end))
  render()
  if (timeline.cluster.time >= timeline.trace.end) pause()
  else frame = requestAnimationFrame(tick)
}

function continueAtEnd() {
  if (timeline.cluster.time === MAX_TIME) jump(0)
  if (timeline.cluster.time === timeline.trace.end) {
    timeline.extend()
    ruler()
  }
}

play.onclick = () => {
  if (playing) return pause()
  continueAtEnd()
  playing = true
  previous = performance.now()
  frame = requestAnimationFrame(tick)
  icon(play, 'pause', 'Pause')
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) pause()
})
get('step').onclick = () => {
  continueAtEnd()
  jump(Math.min(timeline.cluster.time + 100, timeline.trace.end))
}
get('rewind').onclick = () => jump(0)
seek.oninput = () => jump(seek.valueAsNumber)
get('filter').onchange = () => journal(timeline.cluster, jump)
get('help').onclick = () => {
  pause()
  get<HTMLDialogElement>('instructions').showModal()
}
get('isolate').onclick = () => intervene({ at: timeline.cluster.time, kind: 'isolate', node: selected })
get('heal').onclick = () => intervene({ at: timeline.cluster.time, kind: 'heal' })
get('stop').onclick = () => {
  const online = timeline.cluster.nodes.find((n) => n.id === selected)!.online
  intervene({ at: timeline.cluster.time, kind: online ? 'stop' : 'start', node: selected })
}
get('command').onsubmit = (event) => {
  event.preventDefault()
  if (target.value && value.value.trim()) {
    intervene({
      at: timeline.cluster.time,
      kind: 'write',
      node: target.value as Id,
      value: value.value.trim(),
    })
  } else notify('Choose a leader and enter a command.')
}
get('save').onclick = () => {
  const link = el('a')
  link.download = 'quorum-' + timeline.trace.seed + '.json'
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(timeline.trace, null, 2)], { type: 'application/json' }),
  )
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
get('import').onclick = () => {
  pause()
  input.click()
}
input.onchange = async () => {
  const file = input.files?.[0]
  if (!file) return
  try {
    if (file.size > 128 * 1024) throw new Error('Trace file exceeds 128 KiB.')
    const trace = readTrace(JSON.parse(await file.text()))
    options[cases.length] = { name: 'Imported trace', trace, start: 0 }
    if (scenario.length === cases.length) scenario.add(new Option('Imported trace'))
    scenario.selectedIndex = cases.length
    restore()
  } catch (error) {
    notify(error instanceof SyntaxError ? 'This file is not valid JSON.' : (error as Error).message)
  } finally {
    input.value = ''
  }
}
for (const item of options) scenario.add(new Option(item.name))
scenario.onchange = restore
get('restore').onclick = restore
restore()
