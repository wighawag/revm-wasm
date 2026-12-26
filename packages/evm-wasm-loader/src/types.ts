import type {SpecInput} from './spec.js';

/**
 * A 20-byte address. Always exactly 20 bytes; this package never accepts a
 * hex string on the hot path, because hex construction is measurably more
 * expensive than everything else a state access does (the spike measured JS-side
 * key building at ~0.8 microseconds against a ~0.51 microsecond wasm crossing).
 */
export type Address = Uint8Array;

/** A 32-byte value: a storage slot key, a storage value, a hash, a topic. */
export type Bytes32 = Uint8Array;

/** An Ethereum account, as this package hands it to and takes it from a store. */
export interface AccountState {
	balance: bigint;
	nonce: bigint;
	/** keccak256 of the account's code. `KECCAK_EMPTY` for an account with none. */
	codeHash: Bytes32;
}

/** One EIP-2930 access-list entry. */
export interface AccessListEntry {
	address: Address;
	storageKeys?: readonly Bytes32[];
}

/** One EIP-7702 authorization, already signed. */
export interface Authorization {
	chainId: bigint;
	address: Address;
	nonce: bigint;
	/** `yParity`, 0 or 1. */
	yParity: number;
	r: Bytes32;
	s: Bytes32;
}

/** The block environment a call executes against. */
export interface BlockEnv {
	number?: bigint;
	timestamp?: bigint;
	gasLimit?: bigint;
	coinbase?: Address;
	/**
	 * EIP-1559 base fee per gas, i.e. what `BASEFEE` reads.
	 *
	 * Pass the block's real value even when simulating: `disableBaseFee` exists
	 * so that a zero-gas-price read no longer has to be paid for with a zero base
	 * fee, which is a lie a contract can observe.
	 */
	baseFeePerGas?: bigint;
	/** EIP-4844 `excessBlobGas`. Omit for a block that carries no blob gas. */
	excessBlobGas?: bigint;
	/**
	 * EIP-4399 `prevRandao` (the post-merge `mixHash`), i.e. what `PREVRANDAO`
	 * reads. 32 bytes. Omitted means zero, which is revm's own default and was
	 * the only value reachable before this option existed.
	 */
	prevRandao?: Bytes32;
}

/**
 * Everything one execution needs. Every entry point takes an options object and
 * nothing positional, so a future capability can be added without changing a
 * signature.
 */
export interface ExecuteOptions {
	/** Sender. Defaults to the zero address. */
	from?: Address;
	/** Target. Ignored by `create`. Defaults to the zero address. */
	to?: Address;
	/** Calldata, or init code for `create`. */
	data?: Uint8Array;
	/** Wei to transfer. */
	value?: bigint;
	gasLimit?: bigint;

	/** Overrides the instance default. */
	spec?: SpecInput;
	/** Overrides the instance default. */
	chainId?: bigint;
	/** Merged over the instance default block. */
	block?: BlockEnv;

	/**
	 * Legacy / EIP-2930 gas price. revm keeps this and `maxFeePerGas` in one
	 * field, so supplying both is not meaningful; `maxFeePerGas` wins.
	 */
	gasPrice?: bigint;
	/** EIP-1559 `maxFeePerGas`. */
	maxFeePerGas?: bigint;
	/**
	 * EIP-1559 `maxPriorityFeePerGas`. Its *presence* is what makes revm derive a
	 * 1559-family transaction type, so leaving it undefined is not the same as
	 * setting it to 0.
	 */
	maxPriorityFeePerGas?: bigint;
	/** Sender nonce. Only enforced when `checkNonce` is on. */
	nonce?: bigint;
	/**
	 * Explicit EIP-2718 transaction type. Omit to let revm derive it from the
	 * fields, which is what an ordinary caller wants: the derivation is the part
	 * most easily got wrong by hand.
	 */
	txType?: number;
	accessList?: readonly AccessListEntry[];
	/** EIP-4844 versioned hashes. */
	blobVersionedHashes?: readonly Bytes32[];
	/** EIP-4844 `maxFeePerBlobGas`. */
	maxFeePerBlobGas?: bigint;
	/** EIP-7702 authorization list. */
	authorizationList?: readonly Authorization[];

	/**
	 * Enforce `nonce` against the sender's account nonce.
	 *
	 * Defaults to `false` for `call` (`eth_call` semantics) and `true` for
	 * `transact` and `create`. That default differs from the raw artifact's,
	 * where the flag is off unless set: a caller who forgets it on a transaction
	 * gets a silently replayable transaction, so this layer opts in for them.
	 */
	checkNonce?: boolean;

	/**
	 * Write the resulting state back through the store before returning.
	 * Defaults to `false` for `call` and `true` for `transact` and `create`.
	 * `call` cannot be made to commit.
	 */
	commit?: boolean;

	/**
	 * Skip the check that the gas price covers the block's base fee (revm's
	 * `disable_base_fee`, which is what upstream clients set to serve
	 * `eth_call`). Defaults to `false` everywhere, so nothing changes for a
	 * caller who does not ask.
	 *
	 * This is the switch that lets a node keep its REAL block environment while
	 * serving a read. Without it, an `eth_call` at gas price 0 against a block
	 * with a non-zero base fee is rejected with `GasPriceLessThanBasefee`, and
	 * the only way out is to pass `baseFeePerGas: 0n`, which makes every
	 * contract that reads `block.basefee` in a view function see a number the
	 * chain never had.
	 *
	 * It suppresses the *check*, not the arithmetic: `effectiveGasPrice` and the
	 * caller's charge are still revm's own, computed against the base fee you
	 * passed.
	 */
	disableBaseFee?: boolean;

	/**
	 * Skip the check that the sender can afford `gasLimit * gasPrice + value`
	 * (revm's `disable_balance_check`). Defaults to `false`.
	 *
	 * The other half of `eth_call` semantics: reads are routinely simulated from
	 * the zero address, or from an address that holds no ether, and rejecting
	 * those with `LackOfFundForMaxFee` is correct for a transaction and wrong for
	 * a simulation. Pre-funding the caller instead would invent state that a read
	 * must not invent.
	 *
	 * **It fabricates the caller's balance in the RESULT.** revm raises the
	 * caller's post-deduction balance to at least `value`, so the balance
	 * reported for the sender in `stateChanges` can be a number the chain never
	 * had. Harmless for a discarded read, which is why this may not be combined
	 * with committing: `transact({commit: true, disableBalanceCheck: true})`
	 * throws rather than writing invented funds into your store.
	 */
	disableBalanceCheck?: boolean;

	/**
	 * Skip the check that `gasLimit` is at most the block's gas limit (revm's
	 * `disable_block_gas_limit`). Defaults to `false`.
	 *
	 * For an `eth_estimateGas` binary search whose upper bound starts above the
	 * block's own limit, which is otherwise rejected with
	 * `CallerGasLimitMoreThanBlock`.
	 */
	disableBlockGasLimit?: boolean;

	/**
	 * Skip EIP-3607, which rejects a caller that has deployed code (revm's
	 * `disable_eip3607`). Defaults to `false`.
	 *
	 * EIP-3607 is a transaction-validity rule, not an execution rule: it stops a
	 * transaction being *sent* from an address that carries code, and a
	 * simulation is not a transaction. `eth_call` routinely needs to read from a
	 * contract address — smart-account and ERC-4337 flows, multicall
	 * aggregators, a UI previewing what one contract sees when called by another
	 * — and without this switch such a read is rejected with
	 * `Transaction(RejectCallerWithCode)`, while the same read succeeds on an
	 * engine (e.g. `@ethereumjs/evm`) whose `runCall` path does not enforce
	 * EIP-3607 at all.
	 *
	 * Like the other simulation switches it may not be combined with committing:
	 * a committed transaction from a contract address is one the chain would
	 * reject, which breaks the cross-engine equivalence a consumer's gate exists
	 * to protect. Use `call()`, or `transact({commit: false})`.
	 */
	disableEip3607?: boolean;

	/**
	 * Lift EIP-7825's per-transaction gas limit cap (revm's
	 * `CfgEnv::tx_gas_limit_cap`, set to `u64::MAX`). Defaults to `false`.
	 *
	 * From Osaka on, a transaction may not ask for more than 16,777,216 gas, and
	 * revm applies that to every execution, so without this switch a read above
	 * the cap is rejected with `TxGasLimitGreaterThanCap` even when
	 * `disableBlockGasLimit` is set. The cap bounds what a transaction may ask
	 * for, and a simulation is not a transaction: geth skips it for `eth_call`
	 * (while still applying it to `eth_estimateGas`), and `@ethereumjs/evm`'s
	 * `runCall` does not enforce it at all. With the switch on, the call runs
	 * with its whole `gasLimit`, and gas is what it would be with no cap.
	 *
	 * It lifts only the cap. EIP-7623's calldata floor
	 * (`GasFloorMoreThanGasLimit`), the intrinsic-gas check and every other
	 * validation still apply. Before Osaka there is no cap, and from Amsterdam
	 * (EIP-8037) on the cap no longer rejects a transaction but meters it, so
	 * in both cases the switch changes nothing.
	 *
	 * Like the other simulation switches it may not be combined with committing:
	 * a committed transaction above the cap is one the chain would reject. Use
	 * `call()`, `transact({commit: false})` or `create({commit: false})`.
	 */
	disableTxGasLimitCap?: boolean;

	/**
	 * Decode logs and state changes. `true` by default.
	 *
	 * Setting it to `false` takes a lighter path in the artifact that never
	 * builds the state map, worth roughly 0.9 microseconds per call (22% to 33%
	 * of the empty-call floor). The outcome then has `logs`, `logsBloom` and
	 * `stateChanges` all `undefined`, so it only suits an `eth_call` whose caller
	 * genuinely wants nothing but the return value and the gas.
	 */
	returnState?: boolean;

	/**
	 * Record the input bytes of every call frame that runs this address's code,
	 * and return them as {@link Outcome.recordedCalls}. Off unless set.
	 *
	 * Built for Hardhat / forge-std `console.log`, which STATICCALLs the empty
	 * account `0x000000000000000000636F6e736F6c652e6c6f67` with ABI-encoded
	 * arguments, but any address works. It OBSERVES: gas, return data, logs and
	 * state changes are exactly what they are without it, and nothing is
	 * pre-warmed (a precompile at that address would be, and would make the
	 * first touch in each transaction 2,500 gas cheaper than on a real chain:
	 * 100 instead of 2,600).
	 *
	 * - Matched on the frame's CODE address: CALL and STATICCALL to the address,
	 *   and DELEGATECALL / CALLCODE into it, are all recorded. The transaction's
	 *   own top-level call counts when `to` is the address. CREATE never does.
	 * - In the order frames are entered, INCLUDING frames inside sub-calls that
	 *   later revert and frames of a transaction that reverts as a whole.
	 * - A frame refused before it runs (call depth over 1024, a value the caller
	 *   cannot afford) is not recorded.
	 *
	 * Allowed on every entry point, committing or not, and with
	 * `returnState: false`. Needs an artifact with outcome format 5 or later; an
	 * older one is refused rather than returning a silently empty list.
	 */
	recordCallsTo?: Address;

	/**
	 * Record every call and create frame, and return them as
	 * {@link Outcome.recordedFrames}. Off unless set.
	 *
	 * For explaining a failure: which calls led there, how each one ended, and
	 * the program counters a source map needs to turn it into a line. It
	 * OBSERVES: gas, return data, logs and state changes are what they are
	 * without it, as long as the JavaScript stack holds: it takes about a fifth
	 * more of it per nested call, so very deep recursion throws a `RangeError` a
	 * little sooner, and THAT LEAVES ANY INSTANCE UNUSABLE. It is also slower,
	 * since every instruction is watched. So the intended use is to run a failed
	 * call a second time, on {@link Evm.sibling}.
	 *
	 * Allowed on every entry point, committing or not, and with
	 * `returnState: false`. Only `evm2.wasm` has it (outcome format 6); any other
	 * artifact is refused rather than returning a silently empty list.
	 */
	recordFrames?: boolean;
}

/** One emitted log, in emission order. */
export interface Log {
	address: Address;
	topics: Bytes32[];
	data: Uint8Array;
}

/**
 * What one account looked like after execution, and what a host must do about
 * it. No flag bits and no byte offsets: those belong to the wire format, which
 * is this package's problem and not yours.
 */
export interface AccountChange {
	address: Address;
	balance: bigint;
	nonce: bigint;
	codeHash: Bytes32;
	/**
	 * Present exactly when the account's code hash CHANGED during execution, not
	 * merely whenever revm happened to load the code. revm populates
	 * `AccountInfo::code` for any contract that executes, so the naive rule would
	 * ship the full bytecode of every contract touched, on every call.
	 */
	code?: Uint8Array;
	selfdestructed: boolean;
	touched: boolean;
	created: boolean;
	/**
	 * The account must be REMOVED, with its storage, rather than updated. True
	 * for `SELFDESTRUCT` and for EIP-161 empty-account clearing.
	 *
	 * This is stated rather than derived so a host applying the changes itself
	 * never has to re-implement EIP-161 and get it subtly wrong. Expect it to be
	 * set on the coinbase constantly when the priority fee is zero: an unpaid
	 * coinbase stays touched-and-empty and is correctly deleted.
	 */
	deleted: boolean;
	storage: {slot: Bytes32; value: Bytes32}[];
}

export type ExecutionStatus =
	'success' | 'revert' | 'halt' | 'validation-error';

/** The result of one execution. */
export interface Outcome {
	status: ExecutionStatus;
	/** `status === 'success'`. */
	success: boolean;
	/** Gas charged to the transaction, net of refunds. */
	gasUsed: bigint;
	/** Gas spent before refunds were applied. */
	totalGasSpent: bigint;
	/** Gas refunded. */
	gasRefunded: bigint;
	/**
	 * What the sender actually paid per unit of gas: revm's own
	 * `Transaction::effective_gas_price`, not a second implementation of
	 * `min(maxFee, baseFee + tip)`. Use this for a receipt's `effectiveGasPrice`.
	 */
	effectiveGasPrice: bigint;
	/**
	 * EIP-4844 blob gas used: revm's own `Transaction::total_blob_gas`, i.e. the
	 * versioned-hash count times the per-blob gas constant (`GAS_PER_BLOB`).
	 *
	 * Zero for a non-blob transaction, so a consumer can test `blobGasUsed > 0n`
	 * to know whether the call carried blobs. Use this for a type-3 receipt's
	 * `blobGasUsed`, alongside `blobGasPrice`.
	 */
	blobGasUsed: bigint;
	/**
	 * EIP-4844 blob gas price: revm's own `Block::blob_gasprice`, i.e.
	 * `calc_blob_gasprice` over the block's excess blob gas — the same
	 * `fake_exponential` rule the engine charges blob gas with, not a second
	 * implementation on the JavaScript side.
	 *
	 * Zero for a non-blob transaction. Use this for a type-3 receipt's
	 * `blobGasPrice`, alongside `blobGasUsed`.
	 */
	blobGasPrice: bigint;
	/** Return data, or the revert data, or the deployed code for a creation. */
	returnData: Uint8Array;
	/**
	 * For `status === 'validation-error'`, revm's own `InvalidTransaction`
	 * variant rendered as text (for example `NonceTooHigh { tx: 99, state: 5 }`).
	 * Undefined otherwise.
	 */
	error?: string;
	/** Emission order. Logs from reverted frames are already excluded by revm. */
	logs?: Log[];
	/**
	 * The 256-byte receipts bloom over `logs`. Always 256 bytes here; the wire
	 * format omits it when there are no logs, and this layer materialises the
	 * all-zero bloom so a consumer never has to know that.
	 */
	logsBloom?: Uint8Array;
	/** Undefined when `returnState: false` was requested. */
	stateChanges?: AccountChange[];
	/**
	 * Input bytes of every call frame that ran the `recordCallsTo` address's
	 * code, in the order the frames were entered. Present (possibly empty)
	 * exactly when `recordCallsTo` was set, undefined otherwise.
	 */
	recordedCalls?: Uint8Array[];
	/**
	 * Every frame, in the order they were entered, the top-level one first.
	 * Present exactly when `recordFrames` was set, and empty when the transaction
	 * was refused before it ran.
	 */
	recordedFrames?: RecordedFrame[];
	/**
	 * How many frames were given up because there were more than 32,768. Those
	 * that remain always hold the path to the last one entered.
	 */
	recordedFramesDropped?: number;
}

/** One call or create, as recorded by `recordFrames`. */
export interface RecordedFrame {
	kind:
		'CALL' | 'DELEGATECALL' | 'CALLCODE' | 'CREATE' | 'CREATE2' | 'STATICCALL';
	/** 0 for the transaction's own frame. A frame's parent is the closest one before it with a smaller depth. */
	depth: number;
	from: Uint8Array;
	/** The account the frame runs as. For a create, the new contract's address. */
	to: Uint8Array;
	/** The address that was called: not `to` for DELEGATECALL and CALLCODE. */
	callTarget: Uint8Array;
	/**
	 * Where its code came from: the called address, or what an EIP-7702 account
	 * delegates to. For a create the code is `input`.
	 */
	codeAddress: Uint8Array;
	value: bigint;
	/** Gas the frame was given, and what it used, before any refund. */
	gasLimit: bigint;
	gasUsed: bigint;
	input: Uint8Array;
	/** Return data, revert data, or a create's deployed code. */
	output: Uint8Array;
	/** `halt` covers a frame refused before it ran, whose `lastPc` is undefined. */
	status: 'success' | 'revert' | 'halt';
	/**
	 * The engine's name for how it ended: `Stop`, `Return`, `Revert`, `OutOfGas`,
	 * `InvalidJump`, `OutOfFunds`... Meant to be read, and not a closed list.
	 */
	stop: string;
	/** The last instruction the frame started. Undefined when it ran none. */
	lastPc?: number;
	/**
	 * Program counters of its JUMP and JUMPI instructions, in order. Kept only for
	 * a frame that FAILED, so that a long transaction costs little.
	 */
	jumps: Uint32Array;
	/** The jumps passed the limit (about a million) and were dropped: `jumps` is empty. */
	jumpsDropped: boolean;
	/** Its input or output was left out, and is empty: all of them pass 4 MiB together. */
	dataDropped: boolean;
}
