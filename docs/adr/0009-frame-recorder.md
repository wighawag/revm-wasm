# ADR 0009: record frames and their jumps, on evm2 only, for explaining a failure

- Status: accepted
- Date: 2026-12-26
- Applies to: `ExecuteOptions.recordFrames`, `Outcome.recordedFrames`, flag bit 10, outcome format v6, `crates-evm2`

## Context

A local node wants to say where in the Solidity source a call failed, and why when it failed without a message. A source map turns a program counter into a line, so the engine has to report which frames ran, how each one ended, and at which program counters.

## Decision

**One recorder, buffered in wasm.** As [ADR 0004](0004-what-v1-leaves-open.md) asks: nothing calls JavaScript per instruction. The frames are a new section of the outcome, present only when bit 10 is set, with a footer like the recorded calls ([ADR 0007](0007-call-input-recorder.md)).

**Facts, not a decoded answer.** Each frame carries what ran it (kind, addresses, value, gas, input), how it ended (status, the engine's own name for it, output) and where: its last instruction, and its jumps. Source maps, ABIs and wording belong above.

**Jumps rather than every step.** With solc's source map the jumps give the internal call path, and the last instruction the place of the failure. Tried in webevm on nine typical Solidity failures (a `require`, a custom error, a panic, a call to no code...), they gave the same lines as all the steps, for about a tenth of the program counters.

**Everything recorded is bounded, because gas does not bound it.** A call costs 100 gas whatever the size of its input, so without a limit 3 million gas of calls run the instance out of memory. The jumps of a frame that succeeds are dropped when it ends. All frames together hold at most 1,048,576 jumps and 4 MiB of input and output: what does not fit is left out, and its frame says so (`jumpsDropped`, `dataDropped`). Past 32,768 frames, those that have ended are given up and counted (`recordedFramesDropped`), so the path to a late failure is always there.

**A sibling instance to run it on.** Recording takes more of the JavaScript stack per nested call: in Node, about 780 calls deep instead of 970. Running out of it throws a `RangeError` and leaves the instance unusable, recording or not. `evm.sibling()` makes a second instance over the same state, so a caller can record on one it can afford to lose.

**Refused frames are recorded**, unlike in ADR 0007: a call too deep, or with a value its caller does not have, explains a failure. They have no last instruction. On Amsterdam evm2 refuses a create before it announces it, so that one is missing.

**evm2 only.** evm2's inspector builds for wasm as it is. revm's needs the build workaround ADR 0004 describes, and changing `revm.wasm` for it is not worth it while nobody asks. `revm.wasm` stays at outcome format 5, and the loader refuses `recordFrames` on it by name.

## Consequences

- `evm2.wasm` grows by 3.7 kB gzipped (466,725 to 470,418 bytes). A request without the bit takes the path it took before.
- With it, every instruction is watched. It is meant for running a failed call a second time.
- It is not a step trace. A tracer that reports stack and memory (geth's `structLogs`) would be another section. For geth's `callTracer` the logs are missing, and what a SELFDESTRUCT sent where. The top frame's gas leaves out the intrinsic gas.
