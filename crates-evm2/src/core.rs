//! The engine half of `evm2-wasm`: `crates/core` re-implemented on evm2.
//!
//! Same public surface as `revm_wasm_core` (`HostDb`, `CallRequest`,
//! `TxExtras`, `CallExecutor`, `flags`, the outcome encoders), same wire formats.
//! The points where evm2 works differently, each handled below:
//!
//! * **The host owns state.** evm2 caches accepted state across transactions, so
//!   that cache is emptied before every request and nothing is ever accepted into
//!   it: writes go from `account_changes()` to the host.
//! * **Rejections** are reworded to revm's vocabulary (`revm_error_text`), which
//!   consumers match on.
//! * **`RECORD_CALLS`** is an evm2 `Inspector` (`CallRecorder`), installed only
//!   for a request that asks.
//! * **`RECORD_FRAMES`** (ADR 0009) is an inspector too (`FrameRecorder`). revm.wasm
//!   does not have it.
//! * **Deleted accounts** keep no last state in evm2, so the one the outcome
//!   reports is reconstructed (`outcome_info`). It carries no meaning.

use alloy_consensus::{
    TxEip1559, TxEip2930, TxEip4844, TxEip7702, TxLegacy, transaction::Recovered,
};
use alloy_eips::{
    eip2930::{AccessList, AccessListItem},
    eip7702::{Authorization, SignedAuthorization},
    eip7840::BlobParams,
};
use alloy_primitives::{Address, B256, Bloom, Bytes, KECCAK256_EMPTY, TxKind, U256};
use core::convert::Infallible;
use evm2::{
    AccountInfo, BaseEvmTypes, EvmFeatures, ExecutionConfig, Precompiles, SpecId, TxResult,
    Version,
    bytecode::Bytecode,
    env::BlockEnv,
    ethereum::{LazyTxEip7702, TxEnvelope, ethereum_tx_registry},
    evm::{Cache, Database, Db},
};

pub type Evm = evm2::Evm<'static, BaseEvmTypes>;

pub mod flags {
    pub const COMMIT: u32 = 1 << 0;
    pub const CREATE: u32 = 1 << 1;
    pub const RELAX_VALIDATION: u32 = 1 << 2;
    pub const CHECK_NONCE: u32 = 1 << 3;
    pub const DISABLE_BASE_FEE: u32 = 1 << 4;
    pub const DISABLE_BALANCE_CHECK: u32 = 1 << 5;
    pub const DISABLE_BLOCK_GAS_LIMIT: u32 = 1 << 6;
    pub const DISABLE_EIP3607: u32 = 1 << 7;
    pub const DISABLE_TX_GAS_LIMIT_CAP: u32 = 1 << 8;
    pub const RECORD_CALLS: u32 = 1 << 9;
    pub const RECORD_FRAMES: u32 = 1 << 10;
}

/// Same contract as `revm_wasm_core::HostDb`.
pub trait HostDb {
    fn basic(&mut self, address: &[u8; 20], out: &mut [u8; 72]) -> bool;
    fn storage(&mut self, address: &[u8; 20], key: &[u8; 32], out: &mut [u8; 32]);
    fn code_len(&mut self, code_hash: &[u8; 32]) -> usize;
    fn code_copy(&mut self, code_hash: &[u8; 32], out: &mut [u8]);
    fn block_hash(&mut self, number: u64, out: &mut [u8; 32]);
    fn set_account(&mut self, address: &[u8; 20], packed: &[u8; 72]);
    fn set_code(&mut self, code_hash: &[u8; 32], code: &[u8]);
    fn set_storage(&mut self, address: &[u8; 20], key: &[u8; 32], value: &[u8; 32]);
    fn clear_storage(&mut self, address: &[u8; 20]);
    fn remove_account(&mut self, address: &[u8; 20]);
}

/// evm2 `Database` over a [`HostDb`]. Infallible, like the revm adapter: a
/// host that cannot answer throws, which traps the instance.
pub struct HostDatabase<H: HostDb> {
    pub host: H,
}

impl<H: HostDb + 'static> Database for HostDatabase<H> {
    type Error = Infallible;

    fn get_account(&mut self, address: &Address) -> Result<Option<AccountInfo>, Infallible> {
        let mut out = [0u8; 72];
        if !self.host.basic(&address.0.0, &mut out) {
            return Ok(None);
        }
        let mut nonce = [0u8; 8];
        nonce.copy_from_slice(&out[32..40]);
        let mut info = AccountInfo::default()
            .with_balance(U256::from_be_slice(&out[0..32]))
            .with_nonce(u64::from_le_bytes(nonce));
        info.code_hash = B256::from_slice(&out[40..72]);
        Ok(Some(info))
    }

    fn get_code_by_hash(&mut self, code_hash: &B256) -> Result<Bytecode, Infallible> {
        let len = self.host.code_len(&code_hash.0);
        if len == 0 {
            return Ok(Bytecode::default());
        }
        let mut buf = vec![0u8; len];
        self.host.code_copy(&code_hash.0, &mut buf);
        Ok(Bytecode::new_raw(buf.into()))
    }

    fn get_storage(&mut self, address: &Address, key: &U256) -> Result<U256, Infallible> {
        let mut out = [0u8; 32];
        self.host.storage(&address.0.0, &key.to_be_bytes::<32>(), &mut out);
        Ok(U256::from_be_bytes(out))
    }

    fn get_block_hash(&mut self, number: &U256) -> Result<B256, Infallible> {
        let mut out = [0u8; 32];
        self.host.block_hash(number.saturating_to::<u64>(), &mut out);
        Ok(B256::from(out))
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ValidationSwitches {
    pub base_fee: bool,
    pub balance: bool,
    pub block_gas_limit: bool,
    pub eip3607: bool,
    pub tx_gas_limit_cap: bool,
}

impl ValidationSwitches {
    pub fn from_flags(f: u32) -> Self {
        let all = f & flags::RELAX_VALIDATION != 0;
        Self {
            base_fee: all || f & flags::DISABLE_BASE_FEE != 0,
            balance: all || f & flags::DISABLE_BALANCE_CHECK != 0,
            block_gas_limit: all || f & flags::DISABLE_BLOCK_GAS_LIMIT != 0,
            eip3607: f & flags::DISABLE_EIP3607 != 0,
            tx_gas_limit_cap: f & flags::DISABLE_TX_GAS_LIMIT_CAP != 0,
        }
    }
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct TxExtras {
    pub gas_price: u128,
    pub gas_priority_fee: Option<u128>,
    pub tx_type: Option<u8>,
    pub nonce: u64,
    pub access_list: AccessList,
    pub blob_hashes: Vec<B256>,
    pub max_fee_per_blob_gas: u128,
    pub authorization_list: Vec<SignedAuthorization>,
    pub basefee: u64,
    pub excess_blob_gas: Option<u64>,
    pub prev_randao: Option<B256>,
}

pub const TX_EXTRAS_VERSION: u8 = 1;
const TX_EXTRAS_HEAD: usize = 76;

fn read_u128_be(b: &[u8]) -> u128 {
    let mut a = [0u8; 16];
    a.copy_from_slice(b);
    u128::from_be_bytes(a)
}
fn read_u64_le(b: &[u8]) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(b);
    u64::from_le_bytes(a)
}
fn read_u32_le(b: &[u8]) -> u32 {
    let mut a = [0u8; 4];
    a.copy_from_slice(b);
    u32::from_le_bytes(a)
}

impl TxExtras {
    /// Byte-for-byte the layout `revm_wasm_core::TxExtras::decode` reads.
    pub fn decode(buf: &[u8]) -> Result<Self, String> {
        if buf.is_empty() {
            return Ok(Self::default());
        }
        if buf.len() < TX_EXTRAS_HEAD {
            return Err(format!("TxExtrasTooShort({})", buf.len()));
        }
        if buf[0] != TX_EXTRAS_VERSION {
            return Err(format!("TxExtrasBadVersion({})", buf[0]));
        }
        let present = buf[1];
        let mut out = Self {
            gas_price: read_u128_be(&buf[4..20]),
            gas_priority_fee: (present & 1 != 0).then(|| read_u128_be(&buf[20..36])),
            tx_type: (present & 2 != 0).then_some(buf[2]),
            nonce: read_u64_le(&buf[60..68]),
            max_fee_per_blob_gas: read_u128_be(&buf[36..52]),
            basefee: read_u64_le(&buf[52..60]),
            excess_blob_gas: (present & 4 != 0).then(|| read_u64_le(&buf[68..76])),
            ..Default::default()
        };
        let need = |o: usize, n: usize| -> Result<(), String> {
            if o + n > buf.len() {
                Err(format!("TxExtrasTruncated({o}+{n}>{})", buf.len()))
            } else {
                Ok(())
            }
        };
        let mut o = TX_EXTRAS_HEAD;
        need(o, 4)?;
        let n_entries = read_u32_le(&buf[o..o + 4]) as usize;
        o += 4;
        let mut items = Vec::with_capacity(n_entries);
        for _ in 0..n_entries {
            need(o, 24)?;
            let address = Address::from_slice(&buf[o..o + 20]);
            o += 20;
            let n_keys = read_u32_le(&buf[o..o + 4]) as usize;
            o += 4;
            need(o, n_keys * 32)?;
            let storage_keys = (0..n_keys).map(|i| B256::from_slice(&buf[o + i * 32..o + i * 32 + 32])).collect();
            o += n_keys * 32;
            items.push(AccessListItem { address, storage_keys });
        }
        out.access_list = AccessList(items);

        need(o, 4)?;
        let n_blobs = read_u32_le(&buf[o..o + 4]) as usize;
        o += 4;
        need(o, n_blobs * 32)?;
        out.blob_hashes = (0..n_blobs).map(|i| B256::from_slice(&buf[o + i * 32..o + i * 32 + 32])).collect();
        o += n_blobs * 32;

        need(o, 4)?;
        let n_auth = read_u32_le(&buf[o..o + 4]) as usize;
        o += 4;
        for _ in 0..n_auth {
            need(o, 125)?;
            let chain_id = U256::from_be_slice(&buf[o..o + 32]);
            let address = Address::from_slice(&buf[o + 32..o + 52]);
            let nonce = read_u64_le(&buf[o + 52..o + 60]);
            let y_parity = buf[o + 60];
            let r = U256::from_be_slice(&buf[o + 61..o + 93]);
            let s = U256::from_be_slice(&buf[o + 93..o + 125]);
            o += 125;
            out.authorization_list.push(SignedAuthorization::new_unchecked(
                Authorization { chain_id, address, nonce },
                y_parity,
                r,
                s,
            ));
        }
        if present & 8 != 0 {
            need(o, 32)?;
            out.prev_randao = Some(B256::from_slice(&buf[o..o + 32]));
        }
        Ok(out)
    }
}

pub struct CallRequest {
    pub caller: [u8; 20],
    pub to: [u8; 20],
    pub data: Vec<u8>,
    pub gas_limit: u64,
    pub value: [u8; 32],
    pub spec: SpecId,
    pub chain_id: u64,
    pub block_number: u64,
    pub block_timestamp: u64,
    pub block_gas_limit: u64,
    pub coinbase: [u8; 20],
    pub flags: u32,
    pub extras: TxExtras,
    pub record_calls_to: Option<[u8; 20]>,
}

impl CallRequest {
    pub fn record_target(&self) -> Option<[u8; 20]> {
        self.record_calls_to.filter(|_| self.flags & flags::RECORD_CALLS != 0)
    }
    pub fn records_frames(&self) -> bool {
        self.flags & flags::RECORD_FRAMES != 0
    }
    pub fn is_create(&self) -> bool {
        self.flags & flags::CREATE != 0
    }
    pub fn wants_commit(&self) -> bool {
        self.flags & flags::COMMIT != 0
    }
    pub fn checks_nonce(&self) -> bool {
        self.flags & flags::CHECK_NONCE != 0
    }
}

/// revm's discriminants are evm2's (both skip the non-EVM forks).
pub fn spec_from_u8(spec: u8) -> SpecId {
    SpecId::try_from_u32(spec as u32).unwrap_or(SpecId::CANCUN)
}

fn blob_params(spec: SpecId) -> BlobParams {
    if spec >= SpecId::OSAKA {
        BlobParams::osaka()
    } else if spec >= SpecId::PRAGUE {
        BlobParams::prague()
    } else {
        BlobParams::cancun()
    }
}

/// revm's `TxEnv::derive_tx_type`, unless the caller states the type.
fn tx_type_of(req: &CallRequest) -> u8 {
    let x = &req.extras;
    if let Some(t) = x.tx_type {
        return t;
    }
    if !x.authorization_list.is_empty() {
        4
    } else if !x.blob_hashes.is_empty() {
        3
    } else if x.gas_priority_fee.is_some() {
        2
    } else if !x.access_list.0.is_empty() {
        1
    } else {
        0
    }
}

fn build_tx(req: &CallRequest) -> Result<(TxEnvelope, u128), String> {
    let x = &req.extras;
    let kind = if req.is_create() { TxKind::Create } else { TxKind::Call(Address::from(req.to)) };
    let input: Bytes = req.data.clone().into();
    let value = U256::from_be_bytes(req.value);
    let chain_id = req.chain_id;
    let basefee = x.basefee as u128;
    let prio = x.gas_priority_fee.unwrap_or(0);
    let dyn_egp = |max_fee: u128| core::cmp::min(max_fee, basefee.saturating_add(prio));
    let to_addr = || match kind {
        TxKind::Call(a) => Ok(a),
        TxKind::Create => Err("CreateNotAllowedForTxType".to_string()),
    };
    Ok(match tx_type_of(req) {
        0 => (
            TxEnvelope::Legacy(TxLegacy {
                chain_id: Some(chain_id),
                nonce: x.nonce,
                gas_price: x.gas_price,
                gas_limit: req.gas_limit,
                to: kind,
                value,
                input,
            }),
            x.gas_price,
        ),
        1 => (
            TxEnvelope::Eip2930(TxEip2930 {
                chain_id,
                nonce: x.nonce,
                gas_price: x.gas_price,
                gas_limit: req.gas_limit,
                to: kind,
                value,
                access_list: x.access_list.clone(),
                input,
            }),
            x.gas_price,
        ),
        2 => (
            TxEnvelope::Eip1559(TxEip1559 {
                chain_id,
                nonce: x.nonce,
                gas_limit: req.gas_limit,
                max_fee_per_gas: x.gas_price,
                max_priority_fee_per_gas: prio,
                to: kind,
                value,
                access_list: x.access_list.clone(),
                input,
            }),
            dyn_egp(x.gas_price),
        ),
        3 => (
            TxEnvelope::Eip4844(
                TxEip4844 {
                    chain_id,
                    nonce: x.nonce,
                    gas_limit: req.gas_limit,
                    max_fee_per_gas: x.gas_price,
                    max_priority_fee_per_gas: prio,
                    to: to_addr()?,
                    value,
                    access_list: x.access_list.clone(),
                    blob_versioned_hashes: x.blob_hashes.clone(),
                    max_fee_per_blob_gas: x.max_fee_per_blob_gas,
                    input,
                }
                .into(),
            ),
            dyn_egp(x.gas_price),
        ),
        4 => (
            TxEnvelope::Eip7702(LazyTxEip7702::from_signed_authorizations(TxEip7702 {
                chain_id,
                nonce: x.nonce,
                gas_limit: req.gas_limit,
                max_fee_per_gas: x.gas_price,
                max_priority_fee_per_gas: prio,
                to: to_addr()?,
                value,
                access_list: x.access_list.clone(),
                authorization_list: x.authorization_list.clone(),
                input,
            })),
            dyn_egp(x.gas_price),
        ),
        t => return Err(format!("UnsupportedTxType({t})")),
    })
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

pub struct CallExecutor<H: HostDb + Clone + 'static> {
    evm: Evm,
    /// A second handle on the same host for the commit path. The ABI's host
    /// is zero-sized, so this is free; evm2 owns the read-side copy.
    writer: H,
    spec: SpecId,
    chain_id: u64,
}

impl<H: HostDb + Clone + 'static> CallExecutor<H> {
    pub fn new(host: H, spec: SpecId, chain_id: u64) -> Self {
        let evm = Evm::new(
            spec,
            BlockEnv::<BaseEvmTypes>::default(),
            ethereum_tx_registry(spec),
            Db::new(HostDatabase { host: host.clone() }),
            Precompiles::base(spec),
        );
        Self { evm, writer: host, spec, chain_id }
    }

    /// Everything per request is written unconditionally (the executor is
    /// persistent), mirroring `revm_wasm_core::CallExecutor::apply_env`.
    fn apply_env(&mut self, req: &CallRequest) {
        // The node owns state and may change it between calls (cheats, other
        // engines), so evm2's accepted-state overlay, which caches backing
        // reads across transactions, must not outlive a request.
        self.evm.overlay_db_mut().cache = Cache::default();

        let switches = ValidationSwitches::from_flags(req.flags);
        let mut version: Version = Version::base(self.spec).clone();
        version.chain_id = self.chain_id;
        let f = &mut version.features;
        // revm-wasm runs with `tx_chain_id_check = false`.
        f.remove(EvmFeatures::TX_CHAIN_ID_CHECK);
        f.set(EvmFeatures::NONCE_CHECK, req.checks_nonce());
        f.set(EvmFeatures::BASE_FEE_CHECK, !switches.base_fee);
        f.set(EvmFeatures::BALANCE_CHECK, !switches.balance);
        f.set(EvmFeatures::BLOCK_GAS_LIMIT_CHECK, !switches.block_gas_limit);
        f.set(EvmFeatures::EIP3607, !switches.eip3607);
        if switches.tx_gas_limit_cap && !version.features.contains(EvmFeatures::EIP8037) {
            version.tx_gas_limit_cap = u64::MAX;
        }

        let x = &req.extras;
        let mut block = BlockEnv::<BaseEvmTypes>::default();
        block.number = U256::from(req.block_number);
        block.timestamp = U256::from(req.block_timestamp);
        block.gas_limit = U256::from(req.block_gas_limit);
        block.beneficiary = Address::from(req.coinbase);
        block.basefee = U256::from(x.basefee);
        block.prevrandao = U256::from_be_bytes(x.prev_randao.unwrap_or(B256::ZERO).0);
        block.difficulty = U256::ZERO;
        block.blob_basefee = U256::from(blob_params(self.spec).calc_blob_fee(x.excess_blob_gas.unwrap_or(0)));

        self.evm.set_block_and_execution_config_within_spec(
            block,
            ExecutionConfig::for_spec_and_version(self.spec, version),
        );
    }

    pub fn execute(&mut self, req: &CallRequest) -> Vec<u8> {
        self.run(req, false)
    }

    pub fn execute_light(&mut self, req: &CallRequest) -> Vec<u8> {
        self.run(req, true)
    }

    fn run(&mut self, req: &CallRequest, light: bool) -> Vec<u8> {
        self.apply_env(req);
        let (tx, effective_gas_price) = match build_tx(req) {
            Ok(t) => t,
            Err(e) => return finish(req, encode_validation_error(&e)),
        };
        let blob_gas_used = (req.extras.blob_hashes.len() as u64) * 131_072;
        let blob_gas_price = if blob_gas_used > 0 {
            blob_params(self.spec).calc_blob_fee(req.extras.excess_blob_gas.unwrap_or(0))
        } else {
            0
        };
        let tx = Recovered::new_unchecked(tx, Address::from(req.caller));
        let commit = !light && req.wants_commit();
        let mut calls = req.record_target().map(|t| CallRecorder { target: Address::from(t), calls: Vec::new(), open: Vec::new() });
        let mut frames = req.records_frames().then(FrameRecorder::default);
        let executed = match (calls.as_mut(), frames.as_mut()) {
            (None, None) => self.evm.transact(&tx),
            (Some(c), None) => self.evm.transact_with_inspector(&tx, c),
            (None, Some(f)) => self.evm.transact_with_inspector(&tx, f),
            (Some(c), Some(f)) => self.evm.transact_with_inspector(&tx, &mut (c, f)),
        };
        // Before anything is committed: they are what can be large.
        let mut recorded = Vec::new();
        if let Some(r) = calls {
            encode_recorded_calls(&mut recorded, &r.calls);
        }
        if let Some(r) = frames {
            encode_recorded_frames(&mut recorded, &r);
        }
        let mut blob = match executed {
            Err(e) => encode_validation_error(&revm_error_text(&e)),
            Ok(executed) => {
                if light {
                    let mut out = Vec::with_capacity(64);
                    encode_head(&mut out, executed.result());
                    let _ = executed.discard();
                    out
                } else {
                    let out = encode_outcome(
                        executed.result(),
                        executed.account_changes(),
                        effective_gas_price,
                        blob_gas_used,
                        blob_gas_price,
                    );
                    if commit {
                        for c in executed.account_changes() {
                            commit_account(&mut self.writer, &c);
                        }
                    }
                    // Never accepted into evm2's overlay: the host is the state.
                    let _ = executed.discard();
                    out
                }
            }
        };
        blob.extend_from_slice(&recorded);
        blob
    }
}

fn finish(req: &CallRequest, mut blob: Vec<u8>) -> Vec<u8> {
    if req.record_target().is_some() {
        encode_recorded_calls(&mut blob, &[]);
    }
    if req.records_frames() {
        encode_recorded_frames(&mut blob, &FrameRecorder::default());
    }
    blob
}

/// revm-wasm's call recorder (its ADR 0007), as an evm2 inspector: the input
/// of every call frame whose CODE address is the target, in entry order,
/// surviving reverts. Installed only for a request that asks, so the ordinary
/// path runs uninspected.
struct CallRecorder {
    target: Address,
    calls: Vec<Bytes>,
    /// Per open call frame: the index of its recording, if it was recorded.
    open: Vec<Option<usize>>,
}

impl evm2::Inspector<BaseEvmTypes> for CallRecorder {
    fn inspector_config(&self) -> evm2::InspectorConfig {
        evm2::InspectorConfig::without_steps()
    }

    fn call(
        &mut self,
        interp: &mut evm2::interpreter::Interpreter<'_, '_, BaseEvmTypes>,
        message: &mut evm2::interpreter::Message<BaseEvmTypes>,
    ) -> Option<evm2::interpreter::MessageResult<BaseEvmTypes>> {
        // `call_target` is the requested callee before EIP-7702 resolution,
        // which for CALLCODE and DELEGATECALL is the code address: revm's
        // `CallInputs::bytecode_address`.
        if message.call_target == self.target {
            self.open.push(Some(self.calls.len()));
            self.calls.push(message.input.to_bytes(interp.memory()));
        } else {
            self.open.push(None);
        }
        None
    }

    /// evm2 announces a frame before its depth and value checks; revm's
    /// recorder sees only frames that are entered. A frame refused by those
    /// checks ends with `CallTooDeep` / `OutOfFunds` having run nothing, so
    /// its recording (necessarily the last one) is withdrawn.
    fn call_end(
        &mut self,
        _interp: &mut evm2::interpreter::Interpreter<'_, '_, BaseEvmTypes>,
        _message: &evm2::interpreter::Message<BaseEvmTypes>,
        result: &mut evm2::interpreter::MessageResult<BaseEvmTypes>,
    ) {
        use evm2::interpreter::InstrStop;
        if let Some(Some(index)) = self.open.pop() {
            if matches!(result.stop, InstrStop::CallTooDeep | InstrStop::OutOfFunds) {
                self.calls.truncate(index);
            }
        }
    }
}

/// One call or create frame, as [`FrameRecorder`] saw it.
pub struct Frame {
    kind: evm2::interpreter::MessageKind,
    depth: u16,
    from: Address,
    to: Address,
    call_target: Address,
    code_address: Address,
    value: U256,
    gas_limit: u64,
    gas_used: u64,
    stop: evm2::interpreter::InstrStop,
    input: Bytes,
    output: Bytes,
    /// Program counters of the frame's `JUMP`s and `JUMPI`s, in order. Kept only
    /// for a frame that failed.
    jumps: Vec<u32>,
    jumps_dropped: bool,
    /// Its input or its output was over what is left of [`MAX_BYTES`].
    data_dropped: bool,
    /// Of the last instruction the frame started. `None` when it ran none.
    last_pc: Option<u32>,
}

impl Frame {
    /// 0 success, 1 revert, 2 anything else: the outcome's own numbers.
    fn status(&self) -> u8 {
        use evm2::interpreter::InstrStop;
        match self.stop {
            s if s.is_success() => 0,
            InstrStop::Revert => 1,
            _ => 2,
        }
    }
}

/// Every frame, in the order they were entered, with the jumps of those that
/// failed (ADR 0009). Installed only for a request that asks.
///
/// EVERYTHING IT HOLDS IS BOUNDED, because gas does not bound it: a call costs 100
/// gas however large its input is, and running out of memory would take the whole
/// instance down.
#[derive(Default)]
pub struct FrameRecorder {
    frames: Vec<Frame>,
    /// Indices in `frames` of the frames still running, innermost last.
    open: Vec<usize>,
    /// Jumps held by all frames together, against [`MAX_JUMPS`].
    jumps: usize,
    /// Bytes of input and output held, against [`MAX_BYTES`].
    bytes: usize,
    /// Frames given up, see [`MAX_FRAMES`].
    dropped: u32,
}

/// Inputs and outputs. One that does not fit is left out, and its frame says so.
const MAX_BYTES: usize = 4 << 20;

/// Past it, the frames that have ended are given up, and only the path to the
/// running one is kept: what fails next is what the caller wants to hear about.
const MAX_FRAMES: usize = 1 << 15;

/// 4 MiB of program counters. A loop that runs out of the most gas a transaction
/// may have jumps more often than that, and its path tells nobody anything: the
/// frame then keeps its last program counter and says its jumps were dropped.
const MAX_JUMPS: usize = 1 << 20;

impl FrameRecorder {
    fn enter(
        &mut self,
        message: &evm2::interpreter::Message<BaseEvmTypes>,
        memory: &evm2::interpreter::Memory,
    ) {
        if self.frames.len() == MAX_FRAMES {
            self.drop_ended();
        }
        let fits = message.input.len() <= MAX_BYTES - self.bytes;
        let input = if fits { message.input.to_bytes(memory) } else { Bytes::new() };
        self.bytes += input.len();
        self.open.push(self.frames.len());
        self.frames.push(Frame {
            kind: message.kind,
            depth: message.depth,
            from: message.caller,
            to: message.destination,
            call_target: message.call_target,
            code_address: message.code_address,
            value: message.value,
            gas_limit: message.gas_limit,
            gas_used: 0,
            stop: Default::default(),
            input,
            output: Bytes::new(),
            jumps: Vec::new(),
            jumps_dropped: false,
            data_dropped: !fits,
            last_pc: None,
        });
    }

    /// Keeps the frames still running, of which there are at most 1,025.
    fn drop_ended(&mut self) {
        let all = core::mem::take(&mut self.frames);
        let before = all.len();
        let mut open = self.open.iter().peekable();
        for (i, frame) in all.into_iter().enumerate() {
            if open.next_if(|&&o| o == i).is_some() {
                self.frames.push(frame);
            } else {
                self.jumps -= frame.jumps.len();
                self.bytes -= frame.input.len() + frame.output.len();
            }
        }
        self.dropped += (before - self.frames.len()) as u32;
        self.open = (0..self.frames.len()).collect();
    }

    fn exit(&mut self, result: &evm2::interpreter::MessageResult<BaseEvmTypes>) {
        let Some(frame) = self.open.pop().and_then(|i| self.frames.get_mut(i)) else {
            return;
        };
        frame.stop = result.stop;
        frame.gas_used = frame.gas_limit.saturating_sub(result.gas.remaining());
        if result.output.len() <= MAX_BYTES - self.bytes {
            self.bytes += result.output.len();
            frame.output = result.output.clone();
        } else {
            frame.data_dropped = true;
        }
        if result.stop.is_success() {
            self.jumps -= frame.jumps.len();
            frame.jumps = Vec::new();
            frame.jumps_dropped = false;
        }
    }
}

impl evm2::Inspector<BaseEvmTypes> for FrameRecorder {
    fn step(&mut self, interp: &mut evm2::interpreter::Interpreter<'_, '_, BaseEvmTypes>) {
        const JUMP: u8 = 0x56;
        const JUMPI: u8 = 0x57;
        let Some(frame) = self.open.last().and_then(|&i| self.frames.get_mut(i)) else {
            return;
        };
        let pc = interp.pc() as u32;
        frame.last_pc = Some(pc);
        if frame.jumps_dropped || !matches!(interp.opcode(), JUMP | JUMPI) {
            return;
        }
        if self.jumps == MAX_JUMPS {
            self.jumps -= frame.jumps.len();
            frame.jumps = Vec::new();
            frame.jumps_dropped = true;
        } else {
            self.jumps += 1;
            frame.jumps.push(pc);
        }
    }

    fn call(
        &mut self,
        interp: &mut evm2::interpreter::Interpreter<'_, '_, BaseEvmTypes>,
        message: &mut evm2::interpreter::Message<BaseEvmTypes>,
    ) -> Option<evm2::interpreter::MessageResult<BaseEvmTypes>> {
        self.enter(message, interp.memory());
        None
    }

    fn call_end(
        &mut self,
        _interp: &mut evm2::interpreter::Interpreter<'_, '_, BaseEvmTypes>,
        _message: &evm2::interpreter::Message<BaseEvmTypes>,
        result: &mut evm2::interpreter::MessageResult<BaseEvmTypes>,
    ) {
        self.exit(result);
    }

    fn create(
        &mut self,
        interp: &mut evm2::interpreter::Interpreter<'_, '_, BaseEvmTypes>,
        message: &mut evm2::interpreter::Message<BaseEvmTypes>,
    ) -> Option<evm2::interpreter::MessageResult<BaseEvmTypes>> {
        self.enter(message, interp.memory());
        None
    }

    fn create_end(
        &mut self,
        _interp: &mut evm2::interpreter::Interpreter<'_, '_, BaseEvmTypes>,
        _message: &evm2::interpreter::Message<BaseEvmTypes>,
        result: &mut evm2::interpreter::MessageResult<BaseEvmTypes>,
    ) {
        self.exit(result);
    }
}

/// evm2's rejection, worded as revm-wasm has always worded it
/// (`Transaction(<revm InvalidTransaction variant>)`), so consumers that quote
/// or match revm's vocabulary (webevm/revm, its tests) see no difference.
/// Anything without a revm counterpart keeps evm2's own Debug text.
fn revm_error_text(e: &evm2::registry::HandlerError) -> String {
    use evm2::registry::HandlerError as H;
    let t = |s: String| format!("Transaction({s})");
    match e {
        H::InvalidNonce { expected, got } if got > expected => {
            t(format!("NonceTooHigh {{ tx: {got}, state: {expected} }}"))
        }
        H::InvalidNonce { expected, got } => t(format!("NonceTooLow {{ tx: {got}, state: {expected} }}")),
        H::InvalidChainId { .. } => t("InvalidChainId".into()),
        H::MissingChainId => t("MissingChainId".into()),
        H::IntrinsicGasTooLow { required, got } => t(format!(
            "CallGasCostMoreThanGasLimit {{ initial_gas: {required}, gas_limit: {got} }}"
        )),
        H::GasLimitBelowFloor { required, got } => {
            t(format!("GasFloorMoreThanGasLimit {{ gas_floor: {required}, gas_limit: {got} }}"))
        }
        H::InsufficientFunds { fee, balance } => {
            t(format!("LackOfFundForMaxFee {{ fee: {fee}, balance: {balance} }}"))
        }
        H::RejectCallerWithCode => t("RejectCallerWithCode".into()),
        H::NonceOverflow => t("NonceOverflowInTransaction".into()),
        H::GasLimitMoreThanBlock { .. } => t("CallerGasLimitMoreThanBlock".into()),
        H::TxGasLimitGreaterThanCap { gas_limit, cap } => {
            t(format!("TxGasLimitGreaterThanCap {{ gas_limit: {gas_limit}, cap: {cap} }}"))
        }
        H::CreateInitCodeSizeLimit { .. } => t("CreateInitCodeSizeLimit".into()),
        H::FeeCapLessThanBaseFee { .. } => t("GasPriceLessThanBasefee".into()),
        H::EmptyAuthorizationList => t("EmptyAuthorizationList".into()),
        H::BlobFeeCapLessThanBlobBaseFee { max_fee_per_blob_gas, blob_base_fee } => t(format!(
            "BlobGasPriceGreaterThanMax {{ block_blob_gas_price: {blob_base_fee}, tx_max_fee_per_blob_gas: {max_fee_per_blob_gas} }}"
        )),
        H::EmptyBlobs => t("EmptyBlobs".into()),
        H::TooManyBlobs { have, max } => t(format!("TooManyBlobs {{ max: {max}, have: {have} }}")),
        H::BlobVersionNotSupported => t("BlobVersionNotSupported".into()),
        H::PriorityFeeGreaterThanMaxFee => t("PriorityFeeGreaterThanMaxFee".into()),
        other => format!("{other:?}"),
    }
}

fn packed_info(info: Option<&AccountInfo>) -> [u8; 72] {
    let mut packed = [0u8; 72];
    match info {
        Some(i) => {
            packed[0..32].copy_from_slice(&i.balance.to_be_bytes::<32>());
            packed[32..40].copy_from_slice(&i.nonce.to_le_bytes());
            packed[40..72].copy_from_slice(i.code_hash.as_slice());
        }
        None => packed[40..72].copy_from_slice(KECCAK256_EMPTY.as_slice()),
    }
    packed
}

/// revm-wasm's commit rules, applied to evm2's change view. evm2 has already
/// applied EIP-161 and SELFDESTRUCT: an account it reports with no `current`
/// does not exist after the transaction.
fn commit_account<H: HostDb>(host: &mut H, c: &evm2::evm::AccountChanges<'_>) {
    if !c.is_changed() {
        return;
    }
    let addr = &c.address.0.0;
    let Some(current) = c.current else {
        host.clear_storage(addr);
        host.remove_account(addr);
        return;
    };
    if c.created || c.storage.wiped {
        host.clear_storage(addr);
    }
    if let Some((hash, code)) = c.code {
        host.set_code(&hash.0, code.original_byte_slice());
    }
    host.set_account(addr, &packed_info(Some(current)));
    for (key, value) in c.storage.changed_slots() {
        host.set_storage(addr, &key.to_be_bytes::<32>(), &value.current.to_be_bytes::<32>());
    }
}

// ---------------------------------------------------------------------------
// Outcome encoding (format v5, see revm-wasm docs/outcome-format.md)
// ---------------------------------------------------------------------------

pub fn encode_recorded_calls(out: &mut Vec<u8>, calls: &[Bytes]) {
    let start = out.len();
    out.extend_from_slice(&(calls.len() as u32).to_le_bytes());
    for c in calls {
        out.extend_from_slice(&(c.len() as u32).to_le_bytes());
        out.extend_from_slice(c.as_ref());
    }
    let section_len = (out.len() - start) as u32;
    out.extend_from_slice(&section_len.to_le_bytes());
}

/// The frames section (outcome format v6, ADR 0009), framed by a footer as the
/// recorded calls are, and always AFTER them. The layout is in
/// `docs/outcome-format.md`.
pub fn encode_recorded_frames(out: &mut Vec<u8>, recorder: &FrameRecorder) {
    let start = out.len();
    let bytes = |out: &mut Vec<u8>, b: &[u8]| {
        out.extend_from_slice(&(b.len() as u32).to_le_bytes());
        out.extend_from_slice(b);
    };
    out.extend_from_slice(&recorder.dropped.to_le_bytes());
    out.extend_from_slice(&(recorder.frames.len() as u32).to_le_bytes());
    for f in &recorder.frames {
        out.push(f.kind as u8);
        out.push(f.status());
        out.push(
            u8::from(f.last_pc.is_some())
                | (u8::from(f.jumps_dropped) << 1)
                | (u8::from(f.data_dropped) << 2),
        );
        out.extend_from_slice(&f.depth.to_le_bytes());
        out.extend_from_slice(f.from.as_slice());
        out.extend_from_slice(f.to.as_slice());
        out.extend_from_slice(f.call_target.as_slice());
        out.extend_from_slice(f.code_address.as_slice());
        out.extend_from_slice(&f.value.to_be_bytes::<32>());
        out.extend_from_slice(&f.gas_limit.to_le_bytes());
        out.extend_from_slice(&f.gas_used.to_le_bytes());
        out.extend_from_slice(&f.last_pc.unwrap_or(0).to_le_bytes());
        // The variant's name is the vocabulary: no number of evm2's leaks out.
        bytes(out, format!("{:?}", f.stop).as_bytes());
        bytes(out, &f.input);
        bytes(out, &f.output);
        out.extend_from_slice(&(f.jumps.len() as u32).to_le_bytes());
        for pc in &f.jumps {
            out.extend_from_slice(&pc.to_le_bytes());
        }
    }
    let section_len = (out.len() - start) as u32;
    out.extend_from_slice(&section_len.to_le_bytes());
}

pub fn encode_validation_error(msg: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(msg.len() + 64);
    out.push(3u8);
    out.extend_from_slice(&0u64.to_le_bytes());
    out.extend_from_slice(&0u64.to_le_bytes());
    out.extend_from_slice(&0u64.to_le_bytes());
    out.extend_from_slice(&(msg.len() as u32).to_le_bytes());
    out.extend_from_slice(msg.as_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u128.to_be_bytes());
    out.extend_from_slice(&0u64.to_le_bytes());
    out.extend_from_slice(&0u128.to_be_bytes());
    out
}

fn encode_head(out: &mut Vec<u8>, r: &TxResult) {
    let status = if r.is_success() {
        0
    } else if r.is_revert() {
        1
    } else {
        2
    };
    // revm reports no return data for a halt.
    let ret: &[u8] = if status == 2 { &[] } else { r.output.as_ref() };
    out.push(status);
    out.extend_from_slice(&r.tx_gas_used().to_le_bytes());
    out.extend_from_slice(&r.total_gas_spent.to_le_bytes());
    // revm's `final_refunded`: the refund actually granted once the EIP-7623
    // floor is applied.
    let spent_sub_refunded = r.total_gas_spent.saturating_sub(r.refunded);
    let final_refunded = if spent_sub_refunded >= r.floor_gas { r.refunded } else { 0 };
    out.extend_from_slice(&final_refunded.to_le_bytes());
    out.extend_from_slice(&(ret.len() as u32).to_le_bytes());
    out.extend_from_slice(ret);
}

fn encode_outcome<'a>(
    r: &TxResult,
    changes: impl Iterator<Item = evm2::evm::AccountChanges<'a>>,
    effective_gas_price: u128,
    blob_gas_used: u64,
    blob_gas_price: u128,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(256);
    encode_head(&mut out, r);

    let logs = &r.logs;
    out.extend_from_slice(&(logs.len() as u32).to_le_bytes());
    for log in logs {
        out.extend_from_slice(log.address.as_slice());
        let topics = log.topics();
        out.push(topics.len() as u8);
        for t in topics {
            out.extend_from_slice(t.as_slice());
        }
        out.extend_from_slice(&(log.data.data.len() as u32).to_le_bytes());
        out.extend_from_slice(log.data.data.as_ref());
    }
    if !logs.is_empty() {
        let mut bloom = Bloom::ZERO;
        bloom.accrue_logs(logs);
        out.extend_from_slice(bloom.as_slice());
    }

    // revm lists every account the transaction LOADED, touched or not.
    let mut accounts: Vec<_> = changes.collect();
    accounts.sort_by_key(|c| c.address);
    out.extend_from_slice(&(accounts.len() as u32).to_le_bytes());
    for c in accounts {
        out.extend_from_slice(c.address.as_slice());
        let deleted = c.current.is_none() && (c.original.is_some() || c.touched);
        let mut fl = 0u8;
        if c.selfdestructed {
            fl |= 1;
        }
        if c.touched {
            fl |= 2;
        }
        if c.created {
            fl |= 4;
        }
        if c.code.is_some() {
            fl |= 8;
        }
        if deleted {
            fl |= 16;
        }
        out.push(fl);
        out.extend_from_slice(&outcome_info(&c));
        if let Some((_, code)) = c.code {
            let bytes = code.original_byte_slice();
            out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
            out.extend_from_slice(bytes);
        }
        let mut slots: Vec<_> = c.storage.changed_slots().collect();
        slots.sort_by_key(|(k, _)| **k);
        out.extend_from_slice(&(slots.len() as u32).to_le_bytes());
        for (key, v) in slots {
            out.extend_from_slice(&key.to_be_bytes::<32>());
            out.extend_from_slice(&v.current.to_be_bytes::<32>());
        }
    }

    out.extend_from_slice(&effective_gas_price.to_be_bytes());
    out.extend_from_slice(&blob_gas_used.to_le_bytes());
    out.extend_from_slice(&blob_gas_price.to_be_bytes());
    out
}

/// The info revm reports for an account. For one evm2 reports as gone, revm
/// still reports its last state, which evm2 does not keep: a deleted account
/// is either EIP-161 empty (all zero) or SELFDESTRUCTed with its balance
/// already moved out. Its nonce is the one before execution, or 1 for an
/// account created in this transaction (EIP-161 starts contracts at 1), and
/// its code is gone. A host must remove a deleted account, so these fields
/// carry no meaning; matching revm only keeps the blob byte-identical.
fn outcome_info(c: &evm2::evm::AccountChanges<'_>) -> [u8; 72] {
    if let Some(current) = c.current {
        return packed_info(Some(current));
    }
    let nonce = match c.original {
        Some(o) if !c.created => o.nonce,
        _ if c.created => 1,
        _ => 0,
    };
    let mut packed = packed_info(None);
    packed[32..40].copy_from_slice(&nonce.to_le_bytes());
    packed
}

/// Same recovery the `0x01` precompile runs (evm2's `Crypto`).
pub fn ecrecover_address(hash: &[u8; 32], v: u8, r: &[u8; 32], s: &[u8; 32]) -> Option<[u8; 20]> {
    let recid = match v {
        27 | 28 => v - 27,
        0 | 1 => v,
        _ => return None,
    };
    let mut sig = [0u8; 64];
    sig[0..32].copy_from_slice(r);
    sig[32..64].copy_from_slice(s);
    let out = evm2::crypto().secp256k1_ecrecover(&sig, recid, hash).ok()?;
    let mut addr = [0u8; 20];
    addr.copy_from_slice(&out[12..32]);
    Some(addr)
}
