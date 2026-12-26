# evm2-wasm

[evm2](https://github.com/alloy-rs/evm2) compiled to WebAssembly, with a typed JavaScript API. Run it in a browser without a Rust toolchain.

> **This is an UNOFFICIAL binding.** It is not affiliated with, endorsed by, or maintained by the evm2 project. evm2 is by the alloy-rs contributors, MIT OR Apache-2.0. All of the EVM in this package is theirs.

```bash
npm install evm2-wasm
```

```ts
import {createEvm2, MemoryStore} from 'evm2-wasm';
import {wasmUrl} from 'evm2-wasm/wasm-url';

const evm = await createEvm2({wasm: wasmUrl, state: new MemoryStore(), spec: 'CANCUN'});
const out = evm.call({from, to, data, gasLimit: 200_000n});

evm.engine; // 'evm2'
evm.engineVersion; // '1.0.0'
```

The API is the one [`revm-wasm`](https://github.com/wighawag/evm-wasm#readme) has, with `createEvm2` and `createEvm2Sync` in place of `createRevm` and `createRevmSync`. Its README documents every option, how to bring your own state, and how to load the wasm. The exceptions are `revmVersion` and `revmRevision`, which this package does not have: read `engineVersion` and `engineRevision`.

## Finding where a call failed

This is the one thing `revm-wasm` does not have. `recordFrames` returns every call and create of an execution, and for those that failed, the program counters a compiler's source map needs:

```ts
const out = evm.sibling().call({from, to, data, gasLimit, recordFrames: true});
for (const f of out.recordedFrames) {
	f.kind; // 'CALL', 'STATICCALL', 'CREATE'...
	f.depth; // 0 for the first; its parent is the closest one before it with a smaller depth
	f.status; // 'success', 'revert' or 'halt', and f.stop says how: 'OutOfGas', 'InvalidJump'...
	f.codeAddress; // whose code ran
	f.lastPc; // where it ended
	f.jumps; // the jumps that led there, when it failed
}
```

It changes nothing about the execution. It is slower, since every instruction is watched, and it takes more of the JavaScript stack per nested call. An instance that runs out of stack cannot be used again, so run a failed call a second time on `evm.sibling()`, another instance over the same state. It works on every entry point, and with `returnState: false`. What it keeps is limited, and `jumpsDropped`, `dataDropped` and `recordedFramesDropped` say when something was left out. ([ADR 0009](https://github.com/wighawag/evm-wasm/blob/main/docs/adr/0009-frame-recorder.md))

## evm2 or revm?

`revm-wasm` is the default choice. It has been in use for longer, and its artifact is about 10% smaller. evm2 is the revm authors' rewrite. Measured in Chromium, it is about 1.4x faster on arithmetic-heavy execution and about the same on keccak and on small `eth_call`s.

Results and gas do not depend on the choice. This package runs `revm-wasm`'s whole test suite, including outcomes recorded from native revm and compared byte for byte, in Node, Chromium and WebKit. Rejected transactions are reported in revm's words too (`NonceTooLow`, `LackOfFundForMaxFee`).

`createEvm2` refuses `revm.wasm`, and `createRevm` refuses `evm2.wasm`, so you cannot run one while believing it is the other.

## Licence

MIT. See [LICENSE](LICENSE), and [NOTICE](NOTICE) for evm2 and the other code compiled into the artifact.
