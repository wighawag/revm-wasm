# evm2-wasm

## 0.2.0

### Minor Changes

- 03ca431: Add `recordFrames` to `evm2-wasm`: it returns every call and create of an execution as `outcome.recordedFrames`, with how each one ended, its last program counter, and the jumps of those that failed. That is what a source map needs to say which line of Solidity failed.

  Nothing is recorded unless asked. What is recorded is bounded, and says when something was left out. It takes more of the JavaScript stack per nested call, so there is also `evm.sibling()`, on every engine: a second instance over the same state, to run it on. `recordFrames` changes nothing else about the execution, and `evm2.wasm` grows by 3.7 kB gzipped. The outcome format of `evm2.wasm` goes from 5 to 6; without the option its blobs are the same bytes as before.

  `revm.wasm` is unchanged and does not have it. `revm-wasm` refuses the option with a message that says so, and its `OUTCOME_FORMAT_VERSION`, the newest format the decoder reads, is now 6.

### Patch Changes

- Updated dependencies [03ca431]
  - evm-wasm-loader@0.2.0

## 0.1.0

### Minor Changes

- 0d5a26a: New package `evm2-wasm`: [evm2](https://github.com/alloy-rs/evm2) 1.0.0, the revm authors' rewrite of revm, with the same API as `revm-wasm`. It passes `revm-wasm`'s whole test suite, including the outcomes recorded from native revm byte for byte.

  New package `evm-wasm-loader`: the JavaScript both packages share. `revm-wasm` now depends on it and re-exports it, so its own imports and API do not change, and `revm.wasm` is the same file as before.

  Changes in `revm-wasm`:

  - An instance also reports `engine`, `engineVersion` and `engineRevision`. `revmVersion` and `revmRevision` stay.
  - `createRevm` and `createRevmSync` refuse another engine's artifact by name.
  - Errors thrown while encoding a request or decoding an outcome (a value of the wrong length, an unknown spec, a malformed section) now start with `evm-wasm-loader:` instead of `revm-wasm:`. Errors thrown by the instance itself are unchanged.

### Patch Changes

- Updated dependencies [0d5a26a]
  - evm-wasm-loader@0.1.0
