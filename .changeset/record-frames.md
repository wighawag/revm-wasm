---
'evm-wasm-loader': minor
'evm2-wasm': minor
'revm-wasm': minor
---

Add `recordFrames` to `evm2-wasm`: it returns every call and create of an execution as `outcome.recordedFrames`, with how each one ended, its last program counter, and the jumps of those that failed. That is what a source map needs to say which line of Solidity failed.

Nothing is recorded unless asked. What is recorded is bounded, and says when something was left out. It takes more of the JavaScript stack per nested call, so there is also `evm.sibling()`, on every engine: a second instance over the same state, to run it on. `recordFrames` changes nothing else about the execution, and `evm2.wasm` grows by 3.7 kB gzipped. The outcome format of `evm2.wasm` goes from 5 to 6; without the option its blobs are the same bytes as before.

`revm.wasm` is unchanged and does not have it. `revm-wasm` refuses the option with a message that says so, and its `OUTCOME_FORMAT_VERSION`, the newest format the decoder reads, is now 6.
