import {
	decodeOutcome,
	encodeRequest,
	Flags,
	KECCAK_EMPTY,
	MemoryStore,
	Spec,
	type ExecuteOptions,
	type Outcome,
} from 'evm-wasm-loader';
import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

import {createEvmSync} from '../../evm-wasm-loader/src/index.js';
import {tohex, unhex} from '../../revm-wasm/test/fixture-runner.js';
import {createEvm2Sync} from '../src/index.js';

// The frame recorder (ADR 0009): what ran, how each frame ended, and where.

const artifact = (path: string) =>
	new Uint8Array(readFileSync(new URL(path, import.meta.url)));
const EVM2 = artifact('../wasm/evm2.wasm');

const addr = (hex: string) => unhex(hex.padStart(40, '0'));
const CALLER = addr('ca11e2');
const OUTER = addr('3000');
const REVERTS = addr('3001');
const BURNS = addr('3002');
const SUCCEEDS = addr('3003');
const EMPTY = addr('dead');
const CREATES = addr('3005');

/** A call to `to` with the one-byte input 0xee, the result dropped. */
const call = (op: 'f1' | 'f4' | 'fa', to: Uint8Array, gas = '61ffff') =>
	'60ee600053' + // MSTORE8(0, 0xee)
	'6000600060016000' + // no return data, input at 0..1
	(op === 'f1' ? '6000' : '') + // value
	`73${tohex(to)}${gas}${op}50`;

// PUSH1 5 JUMP(2) .. JUMPDEST(5) PUSH1 1 PUSH1 12 JUMPI(10) .. JUMPDEST(12)
// MSTORE8(0)=aa, REVERT(0,1) at 22
const REVERTS_CODE = '600556fefe5b6001600c57fe5b60aa60005360016000fd';
/** Seven PUSH1 (3 each), JUMP 8, JUMPI 10, two JUMPDEST (1 each), MSTORE8 3 and its word of memory 3. */
const REVERTS_GAS = 47n;
const BURNS_CODE = '5b600056'; // JUMPDEST PUSH1 0 JUMP(3), until the gas is gone
const SUCCEEDS_CODE = '600456fe5b00'; // one jump, then STOP
// CREATE of init code that is one INVALID byte
const CREATES_CODE = '60fe600053600160006000f05000';

/** Calls each of them, then reverts when it is given calldata. */
const OUTER_CODE = (() => {
	const body =
		call('f1', SUCCEEDS) +
		call('fa', REVERTS) +
		call('f1', BURNS, '6103e8') +
		call('f4', REVERTS) +
		call('f1', EMPTY);
	// CALLDATASIZE PUSH2 dest JUMPI STOP JUMPDEST REVERT(0, 0)
	const dest = (body.length / 2 + 6).toString(16).padStart(4, '0');
	return `${body}3661${dest}57005b60006000fd`;
})();

function evmWith(code: Record<string, string>) {
	const state = new MemoryStore({});
	const put = (a: Uint8Array, bytes?: Uint8Array) => {
		// any 32 bytes will do: the engine only asks the store for them
		const codeHash = bytes ? unhex(tohex(a).padStart(64, '1')) : KECCAK_EMPTY;
		if (bytes) state.setCode(codeHash, bytes);
		state.setAccount(a, {balance: 10n ** 20n, nonce: 0n, codeHash});
	};
	put(CALLER);
	for (const [a, c] of Object.entries(code)) put(unhex(a), unhex(c));
	return {evm: createEvm2Sync({wasm: EVM2, state, spec: Spec.OSAKA}), state};
}

const world = () =>
	evmWith({
		[tohex(OUTER)]: OUTER_CODE,
		[tohex(REVERTS)]: REVERTS_CODE,
		[tohex(BURNS)]: BURNS_CODE,
		[tohex(SUCCEEDS)]: SUCCEEDS_CODE,
		[tohex(CREATES)]: CREATES_CODE,
	});
const base = {from: CALLER, to: OUTER, gasLimit: 1_000_000n};
const failing = {...base, data: unhex('01')};

describe('recordFrames: what is recorded', () => {
	const {recordedFrames: frames} = world().evm.call({
		...failing,
		recordFrames: true,
	});
	const [top, ok, reverted, burnt, delegated, empty] = frames!;

	it('every frame, in entry order, with its depth', () => {
		expect(frames!.map((f) => [f.kind, f.depth, f.status])).toEqual([
			['CALL', 0, 'revert'],
			['CALL', 1, 'success'],
			['STATICCALL', 1, 'revert'],
			['CALL', 1, 'halt'],
			['DELEGATECALL', 1, 'revert'],
			['CALL', 1, 'success'],
		]);
		expect(tohex(top.from)).toBe(tohex(CALLER));
		expect(tohex(top.input)).toBe('01');
		expect(tohex(ok.input)).toBe('ee');
	});

	it('the jumps and the last instruction of a frame that failed', () => {
		expect([...reverted.jumps]).toEqual([2, 10]);
		expect(reverted.lastPc).toBe(22);
		expect(tohex(reverted.output)).toBe('aa');
		expect(reverted.stop).toBe('Revert');
		expect(top.jumps).toHaveLength(1);
		// see REVERTS_GAS
		expect(reverted.gasUsed).toBe(REVERTS_GAS);
	});

	it('where a frame ran out of gas, and that it used all of it', () => {
		expect(burnt.stop).toBe('OutOfGas');
		expect([0, 1, 3]).toContain(burnt.lastPc);
		expect(burnt.gasLimit).toBe(1000n);
		expect(burnt.gasUsed).toBe(1000n);
		expect(new Set(burnt.jumps)).toEqual(new Set([3]));
	});

	it('no jump of a frame that succeeded', () => {
		expect(ok.jumps).toHaveLength(0);
		expect(ok.jumpsDropped).toBe(false);
		expect(ok.lastPc).toBe(5);
	});

	it('a delegatecall runs as its caller, with the code of its target', () => {
		expect(tohex(delegated.to)).toBe(tohex(OUTER));
		expect(tohex(delegated.codeAddress)).toBe(tohex(REVERTS));
	});

	it('no instruction for an account without code', () => {
		expect(empty.lastPc).toBeUndefined();
		expect(empty.stop).toBe('Stop');
	});

	it('the kinds, below the first level too, and a precompile', () => {
		const deep = addr('5000');
		const middle = addr('5001');
		const {evm} = evmWith({
			[tohex(deep)]:
				call('f1', middle) +
				// CREATE2(value 0, offset 0, size 0, salt 1)
				'6001600060006000f550' +
				// STATICCALL to sha256
				call('fa', addr('02')),
			// CALLCODE has a value, as CALL has
			[tohex(middle)]: call('f1', SUCCEEDS).replace(/f150$/, 'f250'),
			[tohex(SUCCEEDS)]: SUCCEEDS_CODE,
		});
		const out = evm.call({...base, to: deep, recordFrames: true});
		expect(out.recordedFrames!.map((f) => [f.kind, f.depth, f.lastPc])).toEqual(
			[
				['CALL', 0, expect.any(Number)],
				['CALL', 1, expect.any(Number)],
				['CALLCODE', 2, 5],
				['CREATE2', 1, undefined],
				['STATICCALL', 1, undefined],
			],
		);
		const [, , callcode, , sha256] = out.recordedFrames!;
		expect(tohex(callcode.to)).toBe(tohex(middle));
		expect(tohex(callcode.callTarget)).toBe(tohex(SUCCEEDS));
		expect(sha256.output).toHaveLength(32);
	});

	it('an EIP-7702 account: what was called, and whose code ran', () => {
		const account = addr('7702');
		const outer = addr('6000');
		const {evm} = evmWith({
			[tohex(account)]: `ef0100${tohex(REVERTS)}`,
			[tohex(REVERTS)]: REVERTS_CODE,
			[tohex(outer)]: call('f4', account),
		});
		const out = evm.call({...base, to: outer, recordFrames: true});
		const [, frame] = out.recordedFrames!;
		expect(tohex(frame.to)).toBe(tohex(outer));
		expect(tohex(frame.callTarget)).toBe(tohex(account));
		expect(tohex(frame.codeAddress)).toBe(tohex(REVERTS));
		expect(frame.lastPc).toBe(22);
	});

	it('a create, by the address it would have had', () => {
		const out = world().evm.call({...base, to: CREATES, recordFrames: true});
		const [, created] = out.recordedFrames!;
		expect(created).toMatchObject({kind: 'CREATE', status: 'halt', lastPc: 0});
		expect(created.stop).toBe('InvalidFEOpcode');
		expect(tohex(created.input)).toBe('fe');
		expect(tohex(created.to)).not.toBe(tohex(new Uint8Array(20)));
	});

	it('a value the caller does not have: the frame that never ran', () => {
		const poor = addr('4000');
		const code = `600060006000600068${'ff'.repeat(9)}73${tohex(SUCCEEDS)}5af100`;
		const {evm} = evmWith({
			[tohex(poor)]: code,
			[tohex(SUCCEEDS)]: SUCCEEDS_CODE,
		});
		const {recordedFrames} = evm.call({...base, to: poor, recordFrames: true});
		expect(recordedFrames![1]).toMatchObject({
			status: 'halt',
			stop: 'OutOfFunds',
			value: BigInt('0x' + 'ff'.repeat(9)),
		});
		expect(recordedFrames![1].lastPc).toBeUndefined();
	});

	it('past the limit, the last instruction without the jumps', () => {
		const out = world().evm.call({
			...base,
			to: BURNS,
			gasLimit: 30_000_000n,
			disableTxGasLimitCap: true,
			recordFrames: true,
		});
		const [loop] = out.recordedFrames!;
		expect(loop.jumpsDropped).toBe(true);
		expect(loop.jumps).toHaveLength(0);
		expect(loop.lastPc).toBeLessThan(4);
	});

	it('the limit counts what is held, over all the frames', () => {
		// Each call makes about 200,000 jumps and succeeds; then one runs out of gas.
		const outer = addr('8000');
		const loop = addr('8001');
		const COUNT = '62030d405b600190038060045700'; // 200,000 turns
		const {evm} = evmWith({
			[tohex(loop)]: COUNT,
			[tohex(outer)]:
				call('f1', loop, '5a').repeat(7) + call('f1', BURNS, '5a'),
			[tohex(BURNS)]: BURNS_CODE,
		});
		const out = evm.call({
			...base,
			to: outer,
			gasLimit: 80_000_000n,
			disableTxGasLimitCap: true,
			block: {gasLimit: 100_000_000n},
			recordFrames: true,
		});
		const calls = out.recordedFrames!.slice(1);
		expect(calls.slice(0, 7).every((f) => f.status === 'success')).toBe(true);
		expect(calls.map((f) => f.jumpsDropped)).toEqual([
			...Array(7).fill(false),
			true,
		]);
		// and just under it, all are kept
		const under = evm.call({
			...base,
			to: BURNS,
			gasLimit: 21_000n + 12n * 1_000_000n,
			recordFrames: true,
		});
		expect(under.recordedFrames![0].jumpsDropped).toBe(false);
		expect(under.recordedFrames![0].jumps).toHaveLength(1_000_000);
	});

	/** Calls `EMPTY` with `size` bytes until the gas is gone. */
	const caller = (size: number) =>
		`5b6000600062${size.toString(16).padStart(6, '0')}600073${tohex(EMPTY)}61ffff` +
		'fa50600056';

	it('no more than 4 MiB of data, whatever the calls carry', () => {
		const big = addr('9000');
		const {evm} = evmWith({[tohex(big)]: caller(1_000_000)});
		const out = evm.call({
			...base,
			to: big,
			gasLimit: 6_000_000n,
			recordFrames: true,
		});
		const calls = out.recordedFrames!.slice(1);
		expect(calls.length).toBeGreaterThan(1000);
		expect(calls.filter((f) => !f.dataDropped)).toHaveLength(4);
		expect(calls[3].input).toHaveLength(1_000_000);
		expect(calls[4].input).toHaveLength(0);
		// the frame itself, with no data of its own, is whole
		expect(out.recordedFrames![0]).toMatchObject({
			dataDropped: false,
			stop: 'OutOfGas',
		});
	});

	it('no more than 32,768 frames, and always the last ones', () => {
		const many = addr('9001');
		// 40,000 calls, then one that reverts, then a revert
		const {evm} = evmWith({
			[tohex(many)]:
				`619c405b6000600060006000 73${tohex(EMPTY)}5afa50600190038060035750`.replace(
					' ',
					'',
				) +
				call('fa', REVERTS) +
				'60006000fd',
			[tohex(REVERTS)]: REVERTS_CODE,
		});
		const out = evm.call({
			...base,
			to: many,
			gasLimit: 16_000_000n,
			recordFrames: true,
		});
		expect(out.status).toBe('revert');
		const frames = out.recordedFrames!;
		expect(frames.length + out.recordedFramesDropped!).toBe(40_002);
		expect(out.recordedFramesDropped).toBe(32_767);
		expect(frames[0]).toMatchObject({depth: 0, status: 'revert'});
		expect(tohex(frames[0].to)).toBe(tohex(many));
		expect(frames.at(-1)).toMatchObject({status: 'revert', lastPc: 22});
	});

	it('nothing, but a list, for a transaction refused before it runs', () => {
		const out = world().evm.transact({...base, nonce: 9n, recordFrames: true});
		expect(out.status).toBe('validation-error');
		expect(out.recordedFrames).toEqual([]);
		expect(out.recordedFramesDropped).toBe(0);
	});
});

describe('sibling', () => {
	it('shares the state, and nothing else', () => {
		const {evm, state} = world();
		const other = evm.sibling();
		expect(other.state).toBe(state);
		other.transact({...base, to: SUCCEEDS});
		expect(evm.transact({...base, to: SUCCEEDS, nonce: 1n}).status).toBe(
			'success',
		);
		// the hardfork and the chain id of the first, without being told
		const chainId = addr('b000'); // CHAINID, PUSH0 (Shanghai), MSTORE, RETURN(0, 32)
		const made = createEvm2Sync({
			wasm: EVM2,
			state: evmWith({[tohex(chainId)]: '465f5260205ff3'}).state,
			spec: Spec.OSAKA,
			chainId: 77n,
		});
		const {returnData} = made.sibling().call({...base, to: chainId});
		expect(returnData.at(-1)).toBe(77);
	});

	it('shares the state it was given by default', () => {
		const evm = createEvm2Sync({wasm: EVM2});
		expect(evm.sibling().state).toBe(evm.state);
	});

	it('can be lost to a recursion without end', () => {
		const recursive = addr('a000');
		const {evm} = evmWith({
			[tohex(recursive)]: '6000600060006000600030 5af100'.replace(' ', ''),
		});
		const forever = {
			...base,
			to: recursive,
			gasLimit: 10n ** 12n,
			block: {gasLimit: 10n ** 13n},
			disableTxGasLimitCap: true,
		};
		const other = evm.sibling();
		expect(() => other.call({...forever, recordFrames: true})).toThrow();
		expect(() => other.call(base)).toThrow();
		expect(evm.call({...base, to: EMPTY}).status).toBe('success');
		expect(evm.sibling().call({...base, to: EMPTY}).status).toBe('success');
	});
});

describe('recordFrames: observing changes nothing', () => {
	const scenarios: [string, 'call' | 'transact' | 'create', ExecuteOptions][] =
		[
			['call', 'call', base],
			['call that fails', 'call', failing],
			['light path', 'call', {...failing, returnState: false}],
			['transact', 'transact', base],
			['transact that fails', 'transact', failing],
			[
				'create',
				'create',
				{from: CALLER, gasLimit: 1_000_000n, data: unhex(CREATES_CODE)},
			],
			['refused', 'transact', {...base, nonce: 9n}],
		];
	const dump = (s: MemoryStore) =>
		JSON.stringify(
			[[...s.accounts], [...s.storage].map(([k, m]) => [k, [...m]])],
			(_, v) => (typeof v === 'bigint' ? `${v}` : v),
		);
	for (const [name, entry, options] of scenarios)
		it(name, () => {
			const runWith = (extra: ExecuteOptions) => {
				const {evm, state} = world();
				const out: Outcome = evm[entry]({...options, ...extra});
				const {
					recordedFrames,
					recordedCalls,
					recordedFramesDropped: _,
					...rest
				} = out;
				return {rest, state: dump(state), recordedFrames, recordedCalls};
			};
			const off = runWith({});
			const on = runWith({recordFrames: true});
			expect(on.rest).toEqual(off.rest);
			expect(on.state).toBe(off.state);
			expect(off.recordedFrames).toBeUndefined();
			// and beside the other recorder
			const calls = runWith({recordCallsTo: REVERTS});
			const both = runWith({recordCallsTo: REVERTS, recordFrames: true});
			expect(both.rest).toEqual(off.rest);
			expect(both.recordedCalls).toEqual(calls.recordedCalls);
			expect(both.recordedFrames).toEqual(on.recordedFrames);
		});

	it('and an instance goes back to not recording', () => {
		const {evm} = world();
		evm.call({...failing, recordFrames: true});
		expect(evm.call(failing).recordedFrames).toBeUndefined();
	});
});

describe('recordFrames: the section', () => {
	const {evm} = world();
	const request = (flags: number) =>
		encodeRequest(
			failing,
			{spec: Spec.OSAKA, chainId: 1n, block: {}},
			Flags.DISABLE_BASE_FEE | flags,
		);

	it('comes after the blob the same request gives without it', () => {
		const off = evm.executeRaw(request(0));
		const on = evm.executeRaw(request(Flags.RECORD_FRAMES));
		expect(on.length).toBeGreaterThan(off.length);
		expect(tohex(on.subarray(0, off.length))).toBe(tohex(off));
	});

	it('is there, empty, on a malformed request', () => {
		const bad = request(Flags.RECORD_FRAMES);
		bad[0] = 9;
		const out = decodeOutcome(evm.executeRaw(bad), {recordedFrames: true});
		expect(out.error).toContain('RequestBadVersion');
		expect(out.recordedFrames).toEqual([]);
	});

	it('is refused when it is corrupt, or decoded without reading past it', () => {
		const good = evm.executeRaw(request(Flags.RECORD_FRAMES));
		const section = new DataView(good.buffer).getUint32(good.length - 4, true);
		for (let at = good.length - 4 - section; at < good.length; at += 3) {
			const bad = good.slice();
			bad[at] = 0xff;
			try {
				decodeOutcome(bad, {recordedFrames: true});
			} catch (e) {
				expect((e as Error).message).toMatch(/^evm-wasm-loader: /);
			}
		}
		// each of the counts, alone: none may be believed
		const view = new DataView(good.buffer);
		const start = good.length - 4 - section;
		const frames = view.getUint32(start + 4, true);
		for (const [offset, value] of [
			[start + 4, frames + 1],
			[start + 4, frames - 1],
			[start + 4, 0xffffffff],
			[good.length - 8, 1], // the last frame's jump count, which is 0
			[good.length - 8, 0xffffffff],
		]) {
			const bad = good.slice();
			new DataView(bad.buffer).setUint32(offset, value, true);
			expect(() => decodeOutcome(bad, {recordedFrames: true})).toThrow(
				/malformed recorded-frames section/,
			);
		}
		const long = good.slice();
		new DataView(long.buffer).setUint32(long.length - 4, 0x7fffffff, true);
		expect(() => decodeOutcome(long, {recordedFrames: true})).toThrow(
			/malformed recorded-frames section/,
		);
	});

	it('revm.wasm, which has none, is refused by name', () => {
		const revm = createEvmSync({
			wasm: artifact('../../revm-wasm/wasm/revm.wasm'),
			state: new MemoryStore({}),
		});
		expect(() => revm.call({...base, recordFrames: true})).toThrow(
			/does not record frames.*evm2-wasm 0\.2\.0; revm\.wasm does not/s,
		);
	});
});
