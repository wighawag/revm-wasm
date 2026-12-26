/**
 * `evm-wasm-loader`: the typed JavaScript API that `revm-wasm` and `evm2-wasm`
 * share. It loads an EVM compiled to WebAssembly behind one fixed ABI, encodes
 * the requests, decodes the outcomes and adapts your state store.
 *
 * It contains no EVM. Install `revm-wasm` or `evm2-wasm`, which ship one each
 * (see `docs/adr/0008-...`).
 */

export {
	createEvm,
	createEvmOf,
	createEvmOfSync,
	createEvmSync,
	Evm,
} from './instance.js';
export type {
	ArtifactInfo,
	CreateOptions,
	EvmClass,
	RawExports,
	RecoverSignerOptions,
	SyncCreateOptions,
	WasmSource,
} from './instance.js';

export {MemoryStore, KECCAK_EMPTY} from './memory-store.js';
export type {MemoryStoreOptions} from './memory-store.js';

export {storeToHostFunctions} from './host.js';
export type {HostFunctions, MemoryProvider, StateStore} from './host.js';

export {Spec} from './spec.js';
export type {SpecInput, SpecName} from './spec.js';

export {decodeOutcome, OUTCOME_FORMAT_VERSION} from './outcome.js';
export type {DecodeOptions} from './outcome.js';
export {encodeRequest, Flags, SIMULATION_FLAGS} from './request.js';
export type {RequestDefaults} from './request.js';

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
} from './types.js';
