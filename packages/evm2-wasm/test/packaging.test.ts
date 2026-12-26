import {describe, expect, it} from 'vitest';
import {readFileSync, existsSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {createEvm2, createEvm2Sync} from '../src/index.js';

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
const wasmPath = join(pkgDir, 'wasm', 'evm2.wasm');

/** A `.wasm` missing from `files` only fails in a consumer's browser. */
describe('the published tarball', () => {
	it('includes the artifact, and exposes it', () => {
		expect(pkg.files).toContain('wasm/evm2.wasm');
		expect(pkg.exports['./evm2.wasm']).toBe('./wasm/evm2.wasm');
		const bytes = readFileSync(wasmPath);
		expect([...bytes.subarray(0, 8)]).toEqual([
			0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		]);
	});

	it('loads from its wasm-url entry, through a Response as a browser would', async () => {
		const {wasmUrl} = await import('../src/wasm-url.js');
		expect(fileURLToPath(wasmUrl)).toBe(wasmPath);
		const evm = await createEvm2({
			wasm: new Response(readFileSync(fileURLToPath(wasmUrl)), {
				headers: {'content-type': 'application/wasm'},
			}),
		});
		expect(evm.engine).toBe('evm2');
		expect(evm.engineVersion).toBe('1.0.0');
		expect(evm.abiVersion).toBe(1);
		expect(evm.outcomeFormatVersion).toBe(6);
	});

	it('credits evm2 and says it is unofficial', () => {
		expect(existsSync(join(pkgDir, 'LICENSE'))).toBe(true);
		// npm adds LICENSE and README on its own, but not NOTICE.
		expect(pkg.files).toContain('NOTICE');
		expect(readFileSync(join(pkgDir, 'NOTICE'), 'utf8')).toContain(
			'alloy-rs/evm2',
		);
		expect(pkg.description).toContain('UNOFFICIAL');
	});
});

describe('the artifact', () => {
	it('imports nothing but the host interface', () => {
		// evm2's `std` feature, or a C crypto backend, would show up here first:
		// both drag extra imports into the module (see crates-evm2/Cargo.toml).
		const module = new WebAssembly.Module(readFileSync(wasmPath));
		const modules = WebAssembly.Module.imports(module).map((i) => i.module);
		expect([...new Set(modules)]).toEqual(['revm_wasm_host']);
	});

	it('refuses revm.wasm', () => {
		const revm = readFileSync(
			join(pkgDir, '..', 'revm-wasm', 'wasm', 'revm.wasm'),
		);
		expect(() => createEvm2Sync({wasm: new Uint8Array(revm)})).toThrow(
			/^evm2-wasm: this artifact is revm 42\.0\.1, not evm2/,
		);
	});
});
