# Architecture decision records

| # | title | the one-line reason it exists |
| --- | --- | --- |
| [0001](0001-all-precompiles-opt-level-3.md) | all precompiles, opt-level 3, and why neither half is negotiable | someone will try to make the 420 KB artifact smaller, and both obvious levers are traps |
| [0002](0002-raw-abi-no-wasm-bindgen.md) | a raw C ABI instead of wasm-bindgen | module-level glue made two instances share linear memory, silently |
| [0003](0003-commit-the-wasm.md) | the built `.wasm` is committed, not built at release | so the tests, and the publish step, need no Rust |
| [0004](0004-what-v1-leaves-open.md) | what v1 deliberately leaves open, and the rules for adding it | a tracer, custom precompiles and build variants must stay additive |
| [0005](0005-pinned-toolchain.md) | pin revm, rustc and wasm-opt; accept behaviourally, not byte for byte | three things move the bytes, and the bytes are not the contract |
| [0006](0006-simulation-switches.md) | expose revm's validation switches, off by default, never committed | a read had to lie about the base fee to be servable at all |
| [0007](0007-call-input-recorder.md) | record call inputs to one address, through the precompile seam, not an inspector | `console.log` must be observable without a precompile changing gas |
| [0008](0008-evm2-wasm-and-a-shared-loader.md) | evm2 ships as `evm2-wasm`, on a loader it shares with `revm-wasm` | two engines behind one ABI, and a `.wasm` that must not be mistaken for the other |
| [0009](0009-frame-recorder.md) | record frames and their jumps, on evm2 only | a node has to say which line failed, without a callback per instruction |

If you are about to change the build configuration, read 0001 first. If you are about to add a capability, read 0004 first.
