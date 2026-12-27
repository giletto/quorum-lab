# Quorum Lab

**[Try the live simulator](https://giletto.github.io/quorum-lab/)** · [Open the single-file viewer](https://giletto.github.io/quorum-lab/quorum-lab.html) · [Model notes](docs/model.md)

A five-node Raft simulator with a rewindable network and a search tool for failure schedules. The viewer and command-line explorer run the same TypeScript model.

Open **Conflicting writes** and look at the fourth column. Two nodes think they are leader. B accepted `x=4` in term 1. E committed `x=9` in term 2. What happens to the first three entries when B reconnects?

![At 8.640 seconds node B is isolated, E has committed x=9, and B still holds a conflicting pending x=4](docs/lab.png)

## Run the viewer

Use Node.js 22.12 or later and npm. The simulator runs entirely in the browser. Vite serves the files during development.

```sh
npm ci
npm run dev
```

Open the local address printed by Vite. To share an offline copy instead, run `npm run portable` and open `dist/quorum-lab.html` directly. For a static site, `npm run build` writes the site to `dist/` using relative asset paths.

## Reproduce the conflict

1. Press **Play**. At 10 seconds the scripted partition ends. At 10.497 seconds B replaces its fourth entry. The first three stay in place.
2. Filter the event stream to **Network** and jump to the disconnect at 4.700 seconds. Send another command to B. This branches the timeline and removes the remaining scripted actions.
3. Advance until the other four elect a leader. Choose that leader in the write control, send a different command, and advance again. Restore the links and press **Play** again. Watch the pending entries and compare each local commit index.
4. **Save trace** downloads the entire schedule, including future actions. **Import** starts a trace from zero. **Restore scenario** discards edits to the selected case.

The other cases isolate a crash, loss of a majority and an empty cluster. Stopping a replica preserves its log and term. Isolating it leaves its clock running while cutting every link to its peers. Interventions pause playback so you can stack several changes at the same instant.

## Find a failure schedule

```sh
npm run explore
npm run --silent explore -- --trace > slowest.json
```

Import `slowest.json` in the viewer. With the default seed of 42 and depth of three, the explorer ran **9,362 schedules**. Of these, 1,441 had competing leaders, 3,840 lost a connected majority and 244 repaired a conflicting log. Categories overlap. All recovered within 6,500 simulated milliseconds after reconnection and restart. Recovery includes a fresh write in the current leader’s term.

To see the failure path, run `npm run --silent explore -- --deadline 100 > timeout.json`. This deliberately tight deadline produces a nonzero exit code and a replayable trace. A missed deadline describes a liveness problem in that schedule. A safety failure is a separate error.

This is bounded exploration at selected timings. It cannot prove correctness for all possible schedules. The [model notes](docs/model.md) describe the clock, ordering, assertions and limits.

## Code map

| File | Responsibility |
| --- | --- |
| [src/raft.ts](src/raft.ts) | Replica timers, votes, RPCs, replication, log repair and a separate safety observer |
| [src/trace.ts](src/trace.ts) | Ordered actions, rewind by deterministic replay, branch editing and import validation |
| [scripts/explore.ts](scripts/explore.ts) | Enumerate valid interventions, force recovery and export a counterexample or slowest schedule |
| [src/views.ts](src/views.ts) | Render live links, packets, local logs and events from the model |
| [tests](tests/) | State-machine, trace, exploration and browser regression tests |

All traces carry a seed, simulated end time and ordered actions with timestamps in milliseconds. The viewer limits imports to 128 KiB, 300 actions and five simulated minutes. It validates the full trace before replacing the current experiment. Commands are opaque strings. No user-supplied code executes.

## Checks

```sh
npm test
npm run build
npx playwright install chromium
npm run test:browser
```

The last command serves the production build on loopback port 4198. Set `BROWSER_CHANNEL=chrome` to run it with an installed Chrome browser. The UI tests cover file round trips, invalid imports, keyboard focus, reduced motion, narrow touch layouts and recovery from the conflicting-write case.

The simulator models fixed membership and in-memory persistence across node restarts. It does not implement storage failures, log compaction, linearizable reads or an application state machine. The type checker, TS test runner, build tool and browser harness are development dependencies. The viewer has no runtime package dependencies.

The locally bundled Space Grotesk Latin font is from Fontsource Variable 6.0.1 under the [SIL Open Font License](public/OFL.txt).
