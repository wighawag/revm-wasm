/**
 * `revm-wasm`: revm (bluealloy, MIT) compiled to WebAssembly, with a typed
 * JavaScript API.
 *
 * UNOFFICIAL. Not affiliated with the revm project.
 *
 * Deliberately not a general-purpose binding. The build configuration is fixed
 * (all precompiles, opt-level 3: see `docs/adr/0001-...`), the host interface
 * has one shape, and it ships no custom precompiles and no inspector (the one
 * observation hook is `recordCallsTo`, see ADR 0007).
 */

export {createRevm, createRevmSync, Revm} from './instance.js';
export type {BuildInfo, CreateOptions} from './instance.js';

// Everything that is not revm-specific is evm-wasm-loader's, re-exported so that
// a consumer of this package imports from this package only (ADR 0008).
export type {RecoverSignerOptions, WasmSource} from 'evm-wasm-loader';

export {MemoryStore, KECCAK_EMPTY} from 'evm-wasm-loader';
export type {MemoryStoreOptions} from 'evm-wasm-loader';

export {storeToHostFunctions} from 'evm-wasm-loader';
export type {HostFunctions, MemoryProvider, StateStore} from 'evm-wasm-loader';

export {Spec} from 'evm-wasm-loader';
export type {SpecInput, SpecName} from 'evm-wasm-loader';

export {decodeOutcome, OUTCOME_FORMAT_VERSION} from 'evm-wasm-loader';
export type {DecodeOptions} from 'evm-wasm-loader';
export {encodeRequest, Flags, SIMULATION_FLAGS} from 'evm-wasm-loader';
export type {RequestDefaults} from 'evm-wasm-loader';

export type {
	AccessListEntry,
	AccountChange,
	AccountState,
	Address,
	Authorization,
	BlockEnv,
	Bytes32,
	ExecuteOptions,
	ExecutionStatus,
	Log,
	Outcome,
	RecordedFrame,
} from 'evm-wasm-loader';
