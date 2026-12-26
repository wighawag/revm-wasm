/**
 * `evm2-wasm`: evm2 (alloy-rs, MIT OR Apache-2.0) compiled to WebAssembly, with
 * a typed JavaScript API.
 *
 * UNOFFICIAL. Not affiliated with the evm2 project.
 *
 * The API is `evm-wasm-loader`'s, the same one `revm-wasm` has, so the two
 * engines are interchangeable: same options, same outcomes, same state store.
 */
import {createEvm, createEvmSync, type Evm} from 'evm-wasm-loader';
import type {
	CreateOptions as LoaderCreateOptions,
	SyncCreateOptions,
} from 'evm-wasm-loader';

/** `createEvm2`'s options. The engine is not one of them: it is evm2. */
export type CreateOptions = Omit<LoaderCreateOptions, 'expectEngine'>;

/**
 * Create an EVM instance backed by evm2.
 *
 * ```ts
 * import {wasmUrl} from 'evm2-wasm/wasm-url';
 * const evm = await createEvm2({wasm: wasmUrl, state: myStore});
 * const out = evm.call({to: addr, data, gasLimit: 100_000n});
 * ```
 *
 * Another engine's artifact is refused by name.
 */
export async function createEvm2(options: CreateOptions): Promise<Evm> {
	return createEvm({...options, expectEngine: 'evm2'});
}

/**
 * Create an EVM instance without awaiting, when the wasm is already bytes or an
 * already-compiled module.
 */
export function createEvm2Sync(
	options: Omit<SyncCreateOptions, 'expectEngine'>,
): Evm {
	return createEvmSync({...options, expectEngine: 'evm2'});
}

export {
	decodeOutcome,
	encodeRequest,
	Evm,
	Flags,
	KECCAK_EMPTY,
	MemoryStore,
	OUTCOME_FORMAT_VERSION,
	SIMULATION_FLAGS,
	Spec,
	storeToHostFunctions,
} from 'evm-wasm-loader';
export type {
	AccessListEntry,
	AccountChange,
	AccountState,
	Address,
	ArtifactInfo,
	Authorization,
	BlockEnv,
	Bytes32,
	DecodeOptions,
	ExecuteOptions,
	ExecutionStatus,
	HostFunctions,
	Log,
	MemoryProvider,
	MemoryStoreOptions,
	Outcome,
	RecordedFrame,
	RecoverSignerOptions,
	RequestDefaults,
	SpecInput,
	SpecName,
	StateStore,
	WasmSource,
} from 'evm-wasm-loader';
