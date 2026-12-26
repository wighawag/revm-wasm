import {
	storeToHostFunctions,
	type HostFunctions,
	type MemoryProvider,
	type StateStore,
} from './host.js';
import {MemoryStore} from './memory-store.js';
import {decodeOutcome} from './outcome.js';
import {
	encodeRequest,
	Flags,
	simulationFlags,
	SIMULATION_FLAGS,
	type RequestDefaults,
} from './request.js';
import {Spec, specToByte, type SpecInput} from './spec.js';
import type {
	Address,
	BlockEnv,
	Bytes32,
	ExecuteOptions,
	Outcome,
} from './types.js';

/**
 * Where the `.wasm` comes from.
 *
 * A `URL` or a string is fetched (and streamed-compiled when the server sends
 * `application/wasm`). Bytes, a `Response` or an already-compiled
 * `WebAssembly.Module` are used as given. A `Module` is the one to prefer when
 * you create several instances: compilation is the expensive part and a module
 * can be instantiated many times.
 */
export type WasmSource =
	| Uint8Array
	| ArrayBuffer
	| WebAssembly.Module
	| URL
	| string
	| Response
	| Promise<Response>;

export interface CreateOptions {
	wasm: WasmSource;
	/**
	 * Your state. Defaults to a fresh {@link MemoryStore}, which is fine for
	 * tests and wrong for anything that owns state elsewhere.
	 */
	state?: StateStore;
	/**
	 * Bypass {@link StateStore} and supply the raw pointer-level host directly.
	 * Mutually exclusive with `state`. For consumers who want zero marshalling.
	 *
	 * A raw host needs the instance's linear memory, which does not exist until
	 * the imports are ready, so pass a **factory**: it is called with a
	 * `MemoryProvider` that becomes valid as soon as instantiation completes. A
	 * plain object is also accepted for a host that needs no memory access.
	 */
	host?: HostFunctions | ((memory: MemoryProvider) => HostFunctions);
	/** Default hardfork for calls that do not name one. Defaults to `CANCUN`. */
	spec?: SpecInput;
	/** Default chain id. Defaults to `1n`. */
	chainId?: bigint;
	/** Default block environment, merged under each call's own `block`. */
	block?: BlockEnv;
	/**
	 * Refuse an artifact that is not this engine (`'revm'`, `'evm2'`), by name
	 * and at creation. Every engine speaks the same ABI, so without this the
	 * wrong `.wasm` runs perfectly and nothing says which EVM answered. Omit it
	 * to accept any engine and read {@link Evm.engine}.
	 */
	expectEngine?: string;
}

export interface RecoverSignerOptions {
	/** The 32-byte message hash that was signed. */
	hash: Bytes32;
	/** Recovery id. Accepts 27/28 as `v`, or 0/1 as `yParity`. */
	v?: number;
	yParity?: number;
	r: Bytes32;
	s: Bytes32;
}

/**
 * What the artifact says about itself, verbatim, for a bug report to quote.
 *
 * Two shapes exist. An artifact that names its engine reports `engine`,
 * `version` and `rev`. The revm artifact predates engine names and reports
 * `revm` and `revmRev`, and keeps doing so. Read {@link Evm.engine},
 * {@link Evm.engineVersion} and {@link Evm.engineRevision} instead of either.
 */
export interface ArtifactInfo {
	/** The build configuration, for example `precompiles=all`. */
	build: string;
	/** The engine's name, for example `evm2`. Absent on the revm artifact. */
	engine?: string;
	/** The engine's version. Absent on the revm artifact. */
	version?: string;
	/** The engine's exact git revision. Absent on the revm artifact. */
	rev?: string;
	/** revm's crate version. Only the revm artifact has it. */
	revm?: string;
	/** revm's exact git revision. Only the revm artifact has it. */
	revmRev?: string;
}

/**
 * The raw wasm exports. The `revm_wasm_` prefix (and the `revm_wasm_host`
 * import module) is part of call ABI v1, which every engine implements, so it
 * is the same whichever engine is behind it.
 */
export interface RawExports {
	memory: WebAssembly.Memory;
	revm_wasm_abi_version(): number;
	revm_wasm_outcome_format_version(): number;
	revm_wasm_info_ptr(): number;
	revm_wasm_info_len(): number;
	revm_wasm_request_buffer(len: number): number;
	revm_wasm_outcome_ptr(): number;
	revm_wasm_execute(len: number): number;
	revm_wasm_execute_light(len: number): number;
	revm_wasm_ecrecover(): number;
}

/** The ABI version this loader knows how to drive. */
const SUPPORTED_ABI_VERSION = 1;

/**
 * One EVM instance.
 *
 * Each instance owns its own `WebAssembly.Instance`, its own linear memory and
 * its own host bindings. Two instances in one page never see each other's state:
 * the host functions are supplied per instantiation rather than through a shared
 * module-level binding. That is deliberate. The spike, which used wasm-bindgen's
 * module-level glue, hit exactly the opposite: loading two builds in one process
 * silently made the second one's linear memory answer the first one's state
 * reads, and it produced plausible numbers with the wrong sign.
 */
export class Evm {
	readonly #exports: RawExports;
	readonly #defaults: RequestDefaults;
	readonly #store: StateStore | undefined;
	/** How errors name the package a user installed: `revm-wasm`, `evm2-wasm`. */
	readonly #label: string;
	/**
	 * Whether this artifact was built with the engine's optional validation switches.
	 * The shipped one is; a custom build might not be, and then the switches are
	 * silently ignored down in wasm, so they are refused up here instead.
	 */
	readonly #hasValidationSwitches: boolean;

	/** What this artifact is. Quote it in a bug report. */
	readonly info: ArtifactInfo;
	/** Which EVM this is, as the artifact itself reports it: `revm`, `evm2`. */
	readonly engine: string;
	/** The engine's version, for example `1.0.0`. */
	readonly engineVersion: string;
	/** The exact git revision of the engine the artifact was built from. */
	readonly engineRevision: string;
	/** Layout version of the outcome blob this artifact produces. */
	readonly outcomeFormatVersion: number;
	/** Version of the call ABI. */
	readonly abiVersion: number;

	#view: Uint8Array;

	constructor(
		exports: RawExports,
		defaults: RequestDefaults,
		store?: StateStore,
		expectEngine?: string,
	) {
		this.#exports = exports;
		this.#defaults = defaults;
		this.#store = store;
		this.#view = new Uint8Array(exports.memory.buffer);

		this.abiVersion = exports.revm_wasm_abi_version();
		if (this.abiVersion !== SUPPORTED_ABI_VERSION) {
			throw new Error(
				`${labelOf(expectEngine)}: artifact speaks call ABI v${this.abiVersion}, this loader speaks v${SUPPORTED_ABI_VERSION}. ` +
					`Use a matching ${labelOf(expectEngine)} version.`,
			);
		}
		this.outcomeFormatVersion = exports.revm_wasm_outcome_format_version();

		const ptr = exports.revm_wasm_info_ptr();
		const len = exports.revm_wasm_info_len();
		this.info = JSON.parse(
			new TextDecoder().decode(new Uint8Array(exports.memory.buffer, ptr, len)),
		) as ArtifactInfo;
		this.engine = this.info.engine ?? 'revm';
		this.engineVersion = this.info.version ?? this.info.revm ?? 'unknown';
		this.engineRevision = this.info.rev ?? this.info.revmRev ?? 'unknown';
		this.#label = labelOf(this.engine);
		if (expectEngine !== undefined && this.engine !== expectEngine) {
			throw new Error(
				`${labelOf(expectEngine)}: this artifact is ${this.engine} ${this.engineVersion}, not ${expectEngine}. ` +
					`Pass the ${expectEngine}.wasm that ${labelOf(expectEngine)} ships.`,
			);
		}
		// Read from the artifact rather than assumed, because the loader and the
		// wasm can be from different builds: `createEvm({wasm})` takes any bytes.
		this.#hasValidationSwitches = this.info.build.includes(
			'+relaxed-validation',
		);
	}

	/**
	 * A second instance of the same artifact, over the same state and with the
	 * same defaults. Its memory and its stack are its own, so whatever happens to
	 * it does not reach this one.
	 *
	 * For work that may exhaust them: an instance that threw a `RangeError` or a
	 * `WebAssembly.RuntimeError` cannot be used again.
	 */
	sibling(): Evm {
		const make = siblings.get(this);
		if (!make)
			throw new Error(
				`${this.#label}: sibling() needs an instance made by createEvm or its like`,
			);
		return make();
	}

	/** The store backing this instance, when one was used (rather than a raw host). */
	get state(): StateStore | undefined {
		return this.#store;
	}

	/** Linear memory, refreshed when a growth has detached the cached view. */
	#mem(): Uint8Array {
		if (this.#view.byteLength === 0)
			this.#view = new Uint8Array(this.#exports.memory.buffer);
		return this.#view;
	}

	/**
	 * Run a request blob and return the raw outcome blob.
	 *
	 * Public because a differential test needs to compare bytes, and because a
	 * consumer who wants to record and replay outcomes should not have to
	 * re-encode a decoded object. Ordinary use goes through {@link call},
	 * {@link transact} and {@link create}.
	 */
	executeRaw(request: Uint8Array, options: {light?: boolean} = {}): Uint8Array {
		const e = this.#exports;
		// Writing the request may grow memory, so the view is taken AFTER the
		// buffer is reserved, never before.
		const ptr = e.revm_wasm_request_buffer(request.length);
		this.#mem().set(request, ptr);
		const len = options.light
			? e.revm_wasm_execute_light(request.length)
			: e.revm_wasm_execute(request.length);
		const outPtr = e.revm_wasm_outcome_ptr();
		return this.#mem().slice(outPtr, outPtr + len);
	}

	#run(options: ExecuteOptions, flags: number): Outcome {
		const light = options.returnState === false;
		if (light && flags & Flags.COMMIT) {
			throw new Error(
				`${this.#label}: returnState:false cannot be combined with committing`,
			);
		}
		if (flags & SIMULATION_FLAGS) {
			if (flags & Flags.COMMIT) {
				// Refused rather than honoured: these switches let through a
				// transaction the chain would reject, and disableBalanceCheck makes
				// revm raise the caller's balance to cover the value. Committing that
				// writes funds that never existed into the consumer's own state, and
				// it would do it silently.
				throw new Error(
					`${this.#label}: disableBaseFee / disableBalanceCheck / disableBlockGasLimit / disableEip3607 / ` +
						'disableTxGasLimitCap are ' +
						'simulation-only and cannot be combined with committing. Use call(), or ' +
						'transact({commit: false}) to simulate without writing.',
				);
			}
			if (!this.#hasValidationSwitches) {
				// Down in wasm an unknown capability is ignored, which here would mean
				// the very check the caller asked to skip rejecting the call. Said
				// plainly, once, instead of as a confusing GasPriceLessThanBasefee.
				throw new Error(
					`${this.#label}: this artifact (build "${this.info.build}") was built without ` +
						'`relaxed-validation`, so disableBaseFee / disableBalanceCheck / ' +
						'disableBlockGasLimit / disableEip3607 / disableTxGasLimitCap cannot be honoured. ' +
						`Use the shipped ${this.engine}.wasm.`,
				);
			}
		}
		const record = options.recordCallsTo !== undefined;
		if (record) {
			// Observation, not a simulation switch: allowed on every path,
			// committing included. What is refused is an artifact that predates
			// it, because it would ignore the bit and the caller would get an empty
			// list that looks like "nothing called the address".
			if (this.outcomeFormatVersion < 5) {
				throw new Error(
					`${this.#label}: this artifact (build "${this.info.build}", outcome format ` +
						`v${this.outcomeFormatVersion}) predates recordCallsTo, which needs ` +
						`outcome format v5. Use the shipped ${this.engine}.wasm.`,
				);
			}
			flags |= Flags.RECORD_CALLS;
		}
		const frames = options.recordFrames === true;
		if (frames) {
			// As above: an artifact without it would ignore the bit.
			if (this.outcomeFormatVersion < 6) {
				throw new Error(
					`${this.#label}: this artifact (build "${this.info.build}", outcome format ` +
						`v${this.outcomeFormatVersion}) does not record frames, which needs ` +
						'outcome format v6. evm2.wasm has it from evm2-wasm 0.2.0; revm.wasm does not.',
				);
			}
			flags |= Flags.RECORD_FRAMES;
		}
		const blob = this.executeRaw(
			encodeRequest(options, this.#defaults, flags),
			{light},
		);
		return decodeOutcome(blob, {
			recordedCalls: record,
			recordedFrames: frames,
		});
	}

	/**
	 * Execute read-only. Never commits, whatever the options say.
	 *
	 * This is the `eth_call` / `eth_estimateGas` entry point. The nonce is not
	 * checked unless you ask for it, which is `eth_call` semantics.
	 *
	 * The fee and balance checks, however, are still ON unless you ask otherwise,
	 * because turning them off is not free of consequences and this package does
	 * not decide that for you. A node serving `eth_call` generally wants:
	 *
	 * ```ts
	 * evm.call({
	 *   from, to, data, gasLimit,
	 *   block: {...realBlock},      // the REAL base fee, not a zeroed one,
	 *   disableBaseFee: true,       // which these two make servable from an
	 *   disableBalanceCheck: true,  // address that holds no ether,
	 *   disableEip3607: true,       // and this one from a contract address,
	 *   disableTxGasLimitCap: true, // and this one above EIP-7825's cap
	 * });
	 * ```
	 */
	call(options: ExecuteOptions = {}): Outcome {
		let flags = simulationFlags(options);
		if (options.checkNonce) flags |= Flags.CHECK_NONCE;
		return this.#run(options, flags);
	}

	/**
	 * Execute a transaction, committing the resulting state through the store.
	 *
	 * `checkNonce` defaults to `true` here, unlike the raw artifact where the
	 * flag is off unless set. A transaction executed without a nonce check is
	 * silently replayable, and defaulting a caller into that is not a trap this
	 * package is willing to ship.
	 *
	 * Pass `commit: false` to simulate a transaction with full transaction
	 * semantics (fees charged, nonce checked) while leaving state untouched.
	 */
	transact(options: ExecuteOptions = {}): Outcome {
		let flags = options.commit === false ? 0 : Flags.COMMIT;
		if (options.checkNonce !== false) flags |= Flags.CHECK_NONCE;
		flags |= simulationFlags(options);
		return this.#run(options, flags);
	}

	/**
	 * Execute a contract-creation transaction: `to` is ignored and `data` is the
	 * init code. Commits by default, exactly like {@link transact}.
	 *
	 * The created account's code arrives in the outcome's `stateChanges` with its
	 * `code` populated, and the deployed runtime is also the outcome's
	 * `returnData`.
	 */
	create(options: ExecuteOptions = {}): Outcome {
		let flags = Flags.CREATE;
		if (options.commit !== false) flags |= Flags.COMMIT;
		if (options.checkNonce !== false) flags |= Flags.CHECK_NONCE;
		flags |= simulationFlags(options);
		return this.#run(options, flags);
	}

	/**
	 * Recover the signer of `(hash, v, r, s)`.
	 *
	 * Returns the 20-byte address, or `undefined` when the signature does not
	 * recover. This is the same k256 code the `0x01` precompile runs, reached
	 * without a database, a gas limit, a block environment or a journal, so a
	 * transaction's sender can be recovered before there is any state to run it
	 * against.
	 *
	 * It is **not** a speedup over going through the precompile: measured at 1%
	 * to 4%, because a recovery is around 450 microseconds of k256 and the
	 * transaction machinery around it is around 4. It is roughly 4.3x faster than
	 * `@noble/curves` in Node, which is the comparison that justifies it.
	 */
	recoverSigner(options: RecoverSignerOptions): Address | undefined {
		const e = this.#exports;
		const buf = new Uint8Array(97);
		buf.set(options.hash.subarray(0, 32), 0);
		buf[32] = options.v ?? options.yParity ?? 0;
		buf.set(options.r.subarray(0, 32), 33);
		buf.set(options.s.subarray(0, 32), 65);
		const ptr = e.revm_wasm_request_buffer(97);
		this.#mem().set(buf, ptr);
		const len = e.revm_wasm_ecrecover();
		if (len !== 20) return undefined;
		const outPtr = e.revm_wasm_outcome_ptr();
		return this.#mem().slice(outPtr, outPtr + 20);
	}
}

/**
 * The package a user of this engine installed. Every binding package is named
 * after its engine (`revm-wasm`, `evm2-wasm`), so this is where they look.
 */
function labelOf(engine: string | undefined): string {
	return engine === undefined ? 'evm-wasm-loader' : `${engine}-wasm`;
}

async function toModule(source: WasmSource): Promise<WebAssembly.Module> {
	if (source instanceof WebAssembly.Module) return source;
	if (source instanceof Uint8Array)
		return WebAssembly.compile(source as unknown as BufferSource);
	if (source instanceof ArrayBuffer) return WebAssembly.compile(source);
	if (typeof Response !== 'undefined' && source instanceof Response) {
		return compileResponse(source);
	}
	if (source instanceof URL || typeof source === 'string') {
		return compileResponse(fetch(source));
	}
	// A promise of a Response, i.e. `fetch(...)` passed through unawaited.
	return compileResponse(source as Promise<Response>);
}

async function compileResponse(
	res: Response | Promise<Response>,
): Promise<WebAssembly.Module> {
	if (typeof WebAssembly.compileStreaming === 'function') {
		try {
			return await WebAssembly.compileStreaming(res);
		} catch {
			// Falls through: a server that does not send `application/wasm` makes
			// compileStreaming throw, and that is a server configuration problem
			// the consumer should not have to fix before anything works at all.
		}
	}
	const resolved = await res;
	return WebAssembly.compile(await resolved.arrayBuffer());
}

function buildDefaults(options: CreateOptions): RequestDefaults {
	return {
		spec: specToByte(options.spec, Spec.CANCUN),
		chainId: options.chainId ?? 1n,
		block: options.block ?? {},
	};
}

/** A class {@link createEvmOf} can build: {@link Evm} or a subclass of it. */
export type EvmClass<T extends Evm> = new (
	exports: RawExports,
	defaults: RequestDefaults,
	store?: StateStore,
	expectEngine?: string,
) => T;

/** How to make another of each instance: see {@link Evm.sibling}. */
const siblings = new WeakMap<Evm, () => Evm>();

function instantiate<T extends Evm>(
	EvmType: EvmClass<T>,
	module: WebAssembly.Module,
	options: CreateOptions,
): T {
	const label = labelOf(options.expectEngine);
	if (options.host && options.state) {
		throw new Error(`${label}: pass either \`state\` or \`host\`, not both`);
	}
	const store = options.host ? undefined : (options.state ?? new MemoryStore());

	// The host needs the instance's memory and the instance needs the host, so
	// the memory is reached through a closure rather than a value. This is the
	// whole reason instances are isolated: the binding is per instantiation, not
	// per module.
	let instance: WebAssembly.Instance | undefined;
	const memory = (): WebAssembly.Memory => {
		if (!instance)
			throw new Error(`${label}: host called before instantiation completed`);
		return instance.exports.memory as WebAssembly.Memory;
	};
	const host =
		typeof options.host === 'function'
			? options.host(memory)
			: (options.host ?? storeToHostFunctions(store!, memory));

	instance = new WebAssembly.Instance(module, {
		revm_wasm_host: host as unknown as WebAssembly.ModuleImports,
	});
	const evm = new EvmType(
		instance.exports as unknown as RawExports,
		buildDefaults(options),
		store,
		options.expectEngine,
	);
	// `state: store`, or a defaulted MemoryStore would not be shared.
	const again = options.host ? options : {...options, state: store};
	siblings.set(evm, () => instantiate(EvmType, module, again));
	return evm;
}

/** {@link CreateOptions} whose wasm needs no awaiting. */
export type SyncCreateOptions = CreateOptions & {
	wasm: Uint8Array | ArrayBuffer | WebAssembly.Module;
};

/**
 * {@link createEvm} for a subclass of {@link Evm}. For binding packages that add
 * engine-specific fields (`revm-wasm`'s `Revm`); everyone else wants `createEvm`.
 */
export async function createEvmOf<T extends Evm>(
	EvmType: EvmClass<T>,
	options: CreateOptions,
): Promise<T> {
	return instantiate(EvmType, await toModule(options.wasm), options);
}

/** {@link createEvmSync} for a subclass of {@link Evm}. */
export function createEvmOfSync<T extends Evm>(
	EvmType: EvmClass<T>,
	options: SyncCreateOptions,
): T {
	const module =
		options.wasm instanceof WebAssembly.Module
			? options.wasm
			: new WebAssembly.Module(options.wasm as BufferSource);
	return instantiate(EvmType, module, options);
}

/**
 * Create an EVM instance from any engine's artifact.
 *
 * ```ts
 * const evm = await createEvm({wasm: wasmUrl, state: myStore, expectEngine: 'evm2'});
 * const out = evm.call({to: addr, data, gasLimit: 100_000n});
 * ```
 */
export async function createEvm(options: CreateOptions): Promise<Evm> {
	return createEvmOf(Evm, options);
}

/**
 * Create an EVM instance without awaiting, when the wasm is already bytes or an
 * already-compiled module. Useful in Node, in a worker, and in tests.
 */
export function createEvmSync(options: SyncCreateOptions): Evm {
	return createEvmOfSync(Evm, options);
}
