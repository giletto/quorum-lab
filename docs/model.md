# The model behind Quorum Lab

The engine runs five independent replicas in a discrete-event simulation. Each reacts to its own timer, messages and local proposals. A separate observer checks invariants. It never grants votes, picks a winner or repairs a log.

The implementation follows the fixed-membership rules in figures 2–3 and section 5 of [Ongaro and Ousterhout’s extended Raft paper](https://raft.github.io/raft.pdf). For a concrete reading path, start with `campaign`, `receive`, `replicate` and `acknowledge` in [raft.ts](../src/raft.ts).

## Why two leaders can appear

Open **Conflicting writes**. At 8,640 ms the cluster has two different entries at index 4.

| Node | Term | Local value | Commit index | What the node knows |
| --- | ---: | --- | ---: | --- |
| B | 1 | x=4 | 3 | No peer can acknowledge its isolated write. |
| E | 2 | x=9 | 4 | A majority stored the new value. |
| A, C, D | 2 | x=9 | 3 | The new entry arrived before notice of its commitment. |

B cannot observe the later election across the partition. Links return at 10,000 ms. At 10,343 ms, B learns the higher term and steps down. At 10,497 ms it replaces its conflicting entry. The first three entries survive on all five nodes.

A leader counts replicas only for an entry from its current term. This commits its entire prefix, including inherited entries. A newly elected, idle leader may need a fresh write to make progress on earlier work. The simulator intentionally leaves this step visible. See the restart test in [raft.test.ts](../tests/raft.test.ts).

## Replaying the clock

All times are integer milliseconds. A seeded 32-bit linear congruential generator supplies election delays of 1,300–2,899 ms and one-way packet delays of 120–220 ms. Heartbeats run every 450 ms. Packets can arrive out of order. A delayed rejection cannot invalidate an already acknowledged prefix.

At a shared timestamp, packets arrive in send order, timers fire in node order, then external actions execute in file order. A backward seek starts from the seed and replays the prefix. Intervening discards only the remaining future. Frame rate never chooses an outcome.

- **Stop** cancels traffic and clears the role. Restart retains the term, vote, log and a checkpoint of the local commit index.
- **Isolate** cuts links in both directions and discards in-flight packets touching the node. Local clocks continue. Each isolated node is a separate island.
- **Heal** restores links. Stopped nodes still need a restart.
- **Write** appends an opaque string at a specified leader. Acceptance is local and the entry can still be lost. Index zero denotes the empty prefix.

The engine omits disk failures, membership changes, log compaction, a state machine, client deduplication and real sockets. The last 100 human-readable events are retained. A replay uses the action trace, so older log messages can scroll away safely.

## Searching for a failure

Run from the repository root after `npm ci`.

```sh
npm run explore
npm run explore -- --seed 7 --depth 2
npm run --silent explore -- --trace > slowest.json
```

Import `slowest.json` into the viewer to inspect the longest observed recovery. To exercise the error path, impose an unrealistic 100 ms deadline. The command exits with status 1, emits the diagnosis on stderr and writes the failing schedule on stdout.

```sh
npm run --silent explore -- --deadline 100 > timeout.json
```

[The explorer](../scripts/explore.ts) starts at 5,000 ms and sends an initial write if all nodes agree on a leader. At each level it explores two intervention windows, 180 ms and 2,600 ms after the preceding step. It enumerates every valid stop, restart, online-node isolation, global heal and leader-targeted write at that instant. Depth is limited to 1–3 interventions. Seeds range from 0 through 4,294,967,295.

After the last action it waits 2,600 ms, restores all links and restarts stopped nodes. It samples every 100 ms and sends a barrier write once per agreed leader term. An election can interrupt even that write. Recovery requires all five nodes to agree on a leader, term, identical log and full commitment through the current term’s barrier. The default recovery deadline is 16,000 simulated ms, adjustable from 1 to 60,000.

The safety observer checks accepted leadership by term, log matching, committed prefixes, later leaders’ inclusion of committed entries and majority retention. It records the term **when an entry commits** separately from the term **when the entry was proposed**. An older isolated leader can legitimately lack a value that only became committed during a later term.

With seed 42 and depth 3, the test suite checks 9,362 schedules. Coverage counts overlap. A schedule with competing leaders may also repair a conflict. Counts for interventions exclude startup and recovery actions. The check count includes repeated prefix replays. A deadline miss indicates slow recovery under that schedule. An invariant exception indicates a safety defect. This bounded search samples specific timings and cannot establish correctness for every possible execution.
