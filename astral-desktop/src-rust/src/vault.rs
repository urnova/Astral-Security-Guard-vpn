// Vanguard Vault — Implémentation Rust compatible bit-à-bit avec le format binaire VGV1 (libsodium).
// - En-tête : 'VGV1' | ver(2B BE) | vaultId(16B) | flags(1B) | reserved(9B) | Slot(s) 99B
// - KDF : Argon2id v1.3 + séparation de domaine BLAKE2b (crypto_kdf_derive_from_key)
// - Enveloppe clé maîtresse : XChaCha20-Poly1305-IETF
// - Flux fichiers & index : crypto_secretstream_xchacha20poly1305 (exact libsodium)

use crate::{profile, win_util};
use argon2::{Algorithm, Argon2, Params, Version};
use blake2::digest::Mac;
use chacha20::cipher::{KeyIvInit, StreamCipher, StreamCipherSeek};
use chacha20::{ChaCha20, hchacha};
use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce};
use poly1305::Poly1305;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use zeroize::Zeroize;

pub const MAGIC_BYTES: &[u8; 4] = b"VGV1";
pub const FORMAT_VERSION: u16 = 1;
pub const HEADER_PREFIX_SIZE: usize = 32;
#[allow(dead_code)]
pub const SLOT_METADATA_SIZE: usize = 27;
pub const SLOT_SIZE: usize = 99;
pub const SLOT_TYPE_PASSWORD: u8 = 0x01;
pub const SLOT_TYPE_RECOVERY: u8 = 0x02;
pub const KDF_ALG_ARGON2ID: u8 = 0x02;
pub const AEAD_ALG_XCHACHA20_POLY1305: u8 = 0x01;

pub const STREAM_HEADER_BYTES: usize = 24;
pub const STREAM_ABYTES: usize = 17;
pub const STREAM_CHUNK_SIZE: usize = 65536;
pub const TAG_MESSAGE: u8 = 0;
pub const TAG_REKEY: u8 = 2;
pub const TAG_FINAL: u8 = 3;
pub const OBJECT_TYPE_PAYLOAD: u8 = 0x01;
pub const OBJECT_TYPE_INDEX: u8 = 0x02;

const MIN_OPSLIMIT: u32 = 1;
const MAX_OPSLIMIT: u32 = 5;
const MIN_MEMLIMIT: u32 = 8192;
const MAX_MEMLIMIT: u32 = 256 * 1024 * 1024;
const DEFAULT_OPSLIMIT: u32 = 2;
const DEFAULT_MEMLIMIT: u32 = 64 * 1024 * 1024;

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

#[derive(Debug, Clone)]
pub struct VaultSlot {
    pub slot_type: u8,
    pub kdf_alg: u8,
    pub opslimit: u32,
    pub memlimit: u32,
    pub salt: [u8; 16],
    pub aead_alg: u8,
    pub nonce: [u8; 24],
    pub wrapped_key: [u8; 48],
}

#[derive(Debug, Clone)]
pub struct VaultHeader {
    pub format_version: u16,
    pub vault_id: [u8; 16],
    pub flags: u8,
    pub password_slot: VaultSlot,
    pub recovery_slot: Option<VaultSlot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileEntry {
    pub id: String,
    pub virtual_path: String,
    pub size: u64,
    pub sha256: String,
    pub created_at: String,
    pub modified_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultIndexData {
    pub format_version: u32,
    pub vault_id: String,
    pub generation: u64,
    pub last_tx_id: String,
    pub updated_at: String,
    pub files: Vec<VaultFileEntry>,
}

struct ActiveSession {
    vault_root: PathBuf,
    vault_id: String,
    vault_id_bytes: [u8; 16],
    header: VaultHeader,
    master_key: [u8; 32],
    meta_key: [u8; 32],
    data_key: [u8; 32],
    index: VaultIndexData,
}

impl Drop for ActiveSession {
    fn drop(&mut self) {
        self.master_key.zeroize();
        self.meta_key.zeroize();
        self.data_key.zeroize();
    }
}

static SESSION: Mutex<Option<ActiveSession>> = Mutex::new(None);

fn validate_kdf(opslimit: u32, memlimit: u32) -> Result<(), String> {
    if !(MIN_OPSLIMIT..=MAX_OPSLIMIT).contains(&opslimit) {
        return Err(format!("opslimit hors bornes : {opslimit}"));
    }
    if !(MIN_MEMLIMIT..=MAX_MEMLIMIT).contains(&memlimit) {
        return Err(format!("memlimit hors bornes : {memlimit}"));
    }
    Ok(())
}

pub fn derive_argon2id(secret: &[u8], salt: &[u8; 16], opslimit: u32, memlimit: u32) -> Result<[u8; 32], String> {
    validate_kdf(opslimit, memlimit)?;
    let m_kib = (memlimit / 1024).max(8);
    let params = Params::new(m_kib, opslimit, 1, Some(32)).map_err(|e| e.to_string())?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = [0u8; 32];
    argon
        .hash_password_into(secret, salt, &mut out)
        .map_err(|e| format!("Échec Argon2id : {e}"))?;
    Ok(out)
}

/// Compatible exact libsodium `crypto_kdf_derive_from_key(32, subkey_id, context, master_key)`
/// via BLAKE2b-256 keyed avec salt=[subkey_id_le(8),0..0] et personal=[context(8),0..0].
pub fn derive_subkey(master_key: &[u8; 32], subkey_id: u64, context: &[u8; 8]) -> [u8; 32] {
    type Blake2bMac256 = blake2::Blake2bMac<blake2::digest::consts::U32>;

    let mut salt = [0u8; 16];
    salt[..8].copy_from_slice(&subkey_id.to_le_bytes());
    let mut personal = [0u8; 16];
    personal[..8].copy_from_slice(context);

    let mac = Blake2bMac256::new_with_salt_and_personal(master_key, &salt, &personal)
        .expect("BLAKE2b KDF params");
    let res = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&res);
    out
}

pub fn build_header_prefix(vault_id: &[u8; 16], flags: u8, version: u16) -> [u8; 32] {
    let mut p = [0u8; 32];
    p[0..4].copy_from_slice(MAGIC_BYTES);
    p[4..6].copy_from_slice(&version.to_be_bytes());
    p[6..22].copy_from_slice(vault_id);
    p[22] = flags;
    p
}

pub fn build_slot_aad(vault_id: &[u8; 16], slot: &VaultSlot, version: u16) -> [u8; 59] {
    let mut aad = [0u8; 59];
    aad[0..4].copy_from_slice(MAGIC_BYTES);
    aad[4..6].copy_from_slice(&version.to_be_bytes());
    aad[6..22].copy_from_slice(vault_id);
    // bytes 22..32 restent à 0x00 (découplage flags)
    let mut o = 32;
    aad[o] = slot.slot_type; o += 1;
    aad[o] = slot.kdf_alg; o += 1;
    aad[o..o + 4].copy_from_slice(&slot.opslimit.to_be_bytes()); o += 4;
    aad[o..o + 4].copy_from_slice(&slot.memlimit.to_be_bytes()); o += 4;
    aad[o..o + 16].copy_from_slice(&slot.salt); o += 16;
    aad[o] = slot.aead_alg;
    aad
}

fn serialize_slot(s: &VaultSlot) -> [u8; SLOT_SIZE] {
    let mut b = [0u8; SLOT_SIZE];
    let mut o = 0;
    b[o] = s.slot_type; o += 1;
    b[o] = s.kdf_alg; o += 1;
    b[o..o + 4].copy_from_slice(&s.opslimit.to_be_bytes()); o += 4;
    b[o..o + 4].copy_from_slice(&s.memlimit.to_be_bytes()); o += 4;
    b[o..o + 16].copy_from_slice(&s.salt); o += 16;
    b[o] = s.aead_alg; o += 1;
    b[o..o + 24].copy_from_slice(&s.nonce); o += 24;
    b[o..o + 48].copy_from_slice(&s.wrapped_key);
    b
}

pub fn serialize_header(h: &VaultHeader) -> Vec<u8> {
    let has_rec = h.recovery_slot.is_some();
    let flags = (h.flags & 0xFC) | 0x01 | if has_rec { 0x02 } else { 0x00 };
    let mut out = Vec::with_capacity(32 + SLOT_SIZE * if has_rec { 2 } else { 1 });
    out.extend_from_slice(&build_header_prefix(&h.vault_id, flags, h.format_version));
    out.extend_from_slice(&serialize_slot(&h.password_slot));
    if let Some(ref rec) = h.recovery_slot {
        out.extend_from_slice(&serialize_slot(rec));
    }
    out
}

fn parse_slot(buf: &[u8], expected: u8) -> Result<VaultSlot, String> {
    if buf.len() != SLOT_SIZE {
        return Err("Taille de slot invalide.".into());
    }
    if buf[0] != expected {
        return Err(format!("Type de slot inattendu : {}", buf[0]));
    }
    if buf[1] != KDF_ALG_ARGON2ID {
        return Err(format!("KDF non supporté : {}", buf[1]));
    }
    let opslimit = u32::from_be_bytes([buf[2], buf[3], buf[4], buf[5]]);
    let memlimit = u32::from_be_bytes([buf[6], buf[7], buf[8], buf[9]]);
    let mut salt = [0u8; 16];
    salt.copy_from_slice(&buf[10..26]);
    if buf[26] != AEAD_ALG_XCHACHA20_POLY1305 {
        return Err("AEAD non supporté.".into());
    }
    let mut nonce = [0u8; 24];
    nonce.copy_from_slice(&buf[27..51]);
    let mut wrapped_key = [0u8; 48];
    wrapped_key.copy_from_slice(&buf[51..99]);
    Ok(VaultSlot {
        slot_type: buf[0],
        kdf_alg: buf[1],
        opslimit,
        memlimit,
        salt,
        aead_alg: buf[26],
        nonce,
        wrapped_key,
    })
}

pub fn deserialize_header(raw: &[u8]) -> Result<VaultHeader, String> {
    if raw.len() < HEADER_PREFIX_SIZE + SLOT_SIZE {
        return Err("En-tête VGV1 tronqué ou corrompu.".into());
    }
    if &raw[0..4] != MAGIC_BYTES {
        return Err("Signature magique VGV1 invalide.".into());
    }
    let version = u16::from_be_bytes([raw[4], raw[5]]);
    if version != FORMAT_VERSION {
        return Err(format!("Version de format non supportée : {version}"));
    }
    let mut vault_id = [0u8; 16];
    vault_id.copy_from_slice(&raw[6..22]);
    let flags = raw[22];
    if flags & 0x01 == 0 {
        return Err("Slot mot de passe manquant.".into());
    }
    let password_slot = parse_slot(&raw[32..32 + SLOT_SIZE], SLOT_TYPE_PASSWORD)?;
    let recovery_slot = if flags & 0x02 != 0 {
        if raw.len() < 32 + SLOT_SIZE * 2 {
            return Err("Slot de récupération tronqué.".into());
        }
        Some(parse_slot(&raw[32 + SLOT_SIZE..32 + SLOT_SIZE * 2], SLOT_TYPE_RECOVERY)?)
    } else {
        None
    };
    Ok(VaultHeader {
        format_version: version,
        vault_id,
        flags,
        password_slot,
        recovery_slot,
    })
}

pub fn wrap_master_key(master_key: &[u8; 32], kek: &[u8; 32], nonce: &[u8; 24], aad: &[u8]) -> Result<[u8; 48], String> {
    let cipher = XChaCha20Poly1305::new(kek.into());
    let ct = cipher
        .encrypt(XNonce::from_slice(nonce), Payload { msg: master_key, aad })
        .map_err(|_| "Échec chiffrement enveloppe.".to_string())?;
    let mut out = [0u8; 48];
    out.copy_from_slice(&ct);
    Ok(out)
}

pub fn unwrap_master_key(wrapped: &[u8; 48], kek: &[u8; 32], nonce: &[u8; 24], aad: &[u8]) -> Result<[u8; 32], String> {
    let cipher = XChaCha20Poly1305::new(kek.into());
    let pt = cipher
        .decrypt(XNonce::from_slice(nonce), Payload { msg: wrapped, aad })
        .map_err(|_| "Mot de passe incorrect ou en-tête altéré.".to_string())?;
    let mut out = [0u8; 32];
    out.copy_from_slice(&pt);
    Ok(out)
}

pub fn build_stream_aad(vault_id: &[u8; 16], file_id: &[u8; 16], object_type: u8, version: u16) -> [u8; 35] {
    let mut aad = [0u8; 35];
    aad[0..16].copy_from_slice(vault_id);
    aad[16..32].copy_from_slice(file_id);
    aad[32] = object_type;
    aad[33..35].copy_from_slice(&version.to_be_bytes());
    aad
}

// ── Implémentation exacte libsodium crypto_secretstream_xchacha20poly1305 ──
struct SecretStreamState {
    key: [u8; 32],
    nonce: [u8; 12], // [counter_le(4), inonce(8)]
}

impl Drop for SecretStreamState {
    fn drop(&mut self) {
        self.key.zeroize();
        self.nonce.zeroize();
    }
}

impl SecretStreamState {
    fn init(master_subkey: &[u8; 32], header: &[u8; 24]) -> Self {
        let k_arr = chacha20::Key::from_slice(master_subkey);
        let n16 = chacha20::XNonce::from_slice(&[0u8; 24]);
        let mut h_in = [0u8; 16];
        h_in.copy_from_slice(&header[..16]);
        let _ = n16;
        let subkey = hchacha::<chacha20::cipher::consts::U10>(k_arr, h_in.as_slice().into());
        let mut key = [0u8; 32];
        key.copy_from_slice(&subkey);
        let mut nonce = [0u8; 12];
        nonce[0..4].copy_from_slice(&1u32.to_le_bytes());
        nonce[4..12].copy_from_slice(&header[16..24]);
        Self { key, nonce }
    }

    fn pad16(len: usize) -> &'static [u8] {
        static ZEROS: [u8; 16] = [0u8; 16];
        let rem = len % 16;
        if rem == 0 { &[] } else { &ZEROS[..16 - rem] }
    }

    fn pad_libsodium_ct(mlen: usize) -> &'static [u8] {
        // Libsodium historical formula: (0x10 - 64 + mlen) & 0x0f == mlen & 0x0f
        static ZEROS: [u8; 16] = [0u8; 16];
        &ZEROS[..(mlen & 0x0f)]
    }

    fn rekey(&mut self) {
        let mut buf = [0u8; 40];
        buf[..32].copy_from_slice(&self.key);
        buf[32..40].copy_from_slice(&self.nonce[4..12]);
        let mut c = ChaCha20::new(self.key.as_slice().into(), self.nonce.as_slice().into());
        c.apply_keystream(&mut buf);
        self.key.copy_from_slice(&buf[..32]);
        self.nonce[4..12].copy_from_slice(&buf[32..40]);
        self.nonce[0..4].copy_from_slice(&1u32.to_le_bytes());
        buf.zeroize();
    }

    fn push_chunk(&mut self, msg: &[u8], ad: &[u8], tag: u8) -> Vec<u8> {
        let mut c = ChaCha20::new(self.key.as_slice().into(), self.nonce.as_slice().into());
        let mut poly_key = [0u8; 32];
        c.apply_keystream(&mut poly_key);
        c.seek(64u32);

        let mut tag_block = [0u8; 64];
        tag_block[0] = tag;
        c.apply_keystream(&mut tag_block);

        let mut ct = vec![0u8; 1 + msg.len() + 16];
        ct[0] = tag_block[0];
        let m_end = 1 + msg.len();
        ct[1..m_end].copy_from_slice(msg);
        c.apply_keystream(&mut ct[1..m_end]);

        let mut acc = Vec::with_capacity(ad.len() + 16 + 64 + msg.len() + 16 + 16);
        acc.extend_from_slice(ad);
        acc.extend_from_slice(Self::pad16(ad.len()));
        acc.extend_from_slice(&tag_block);
        acc.extend_from_slice(&ct[1..m_end]);
        acc.extend_from_slice(Self::pad_libsodium_ct(msg.len()));
        acc.extend_from_slice(&(ad.len() as u64).to_le_bytes());
        acc.extend_from_slice(&((64 + msg.len()) as u64).to_le_bytes());
        let mac = Poly1305::new(poly_key.as_slice().into()).compute_unpadded(&acc);
        ct[m_end..m_end + 16].copy_from_slice(&mac);

        for i in 0..8 {
            self.nonce[4 + i] ^= mac[i];
        }
        let ctr = u32::from_le_bytes([self.nonce[0], self.nonce[1], self.nonce[2], self.nonce[3]]);
        let next_ctr = ctr.wrapping_add(1);
        self.nonce[0..4].copy_from_slice(&next_ctr.to_le_bytes());
        if (tag & TAG_REKEY) != 0 || next_ctr == 0 {
            self.rekey();
        }
        poly_key.zeroize();
        ct
    }

    fn pull_chunk(&mut self, ct: &[u8], ad: &[u8]) -> Result<(Vec<u8>, u8), String> {
        if ct.len() < STREAM_ABYTES {
            return Err("Bloc secretstream trop court.".into());
        }
        let m_len = ct.len() - STREAM_ABYTES;
        let mac_in = &ct[ct.len() - 16..];

        let mut c = ChaCha20::new(self.key.as_slice().into(), self.nonce.as_slice().into());
        let mut poly_key = [0u8; 32];
        c.apply_keystream(&mut poly_key);
        c.seek(64u32);

        let mut tag_block = [0u8; 64];
        tag_block[0] = ct[0];
        let mut pad_ks = [0u8; 64];
        c.apply_keystream(&mut pad_ks);
        let tag = ct[0] ^ pad_ks[0];
        tag_block[1..64].copy_from_slice(&pad_ks[1..64]);

        let mut acc = Vec::with_capacity(ad.len() + 16 + 64 + m_len + 16 + 16);
        acc.extend_from_slice(ad);
        acc.extend_from_slice(Self::pad16(ad.len()));
        acc.extend_from_slice(&tag_block);
        acc.extend_from_slice(&ct[1..1 + m_len]);
        acc.extend_from_slice(Self::pad_libsodium_ct(m_len));
        acc.extend_from_slice(&(ad.len() as u64).to_le_bytes());
        acc.extend_from_slice(&((64 + m_len) as u64).to_le_bytes());
        let mac = Poly1305::new(poly_key.as_slice().into()).compute_unpadded(&acc);
        if mac.as_slice() != mac_in {
            poly_key.zeroize();
            return Err("Échec d'authentification Secretstream (MAC invalide).".into());
        }

        let mut msg = ct[1..1 + m_len].to_vec();
        c.apply_keystream(&mut msg);

        for i in 0..8 {
            self.nonce[4 + i] ^= mac[i];
        }
        let ctr = u32::from_le_bytes([self.nonce[0], self.nonce[1], self.nonce[2], self.nonce[3]]);
        let next_ctr = ctr.wrapping_add(1);
        self.nonce[0..4].copy_from_slice(&next_ctr.to_le_bytes());
        if (tag & TAG_REKEY) != 0 || next_ctr == 0 {
            self.rekey();
        }
        poly_key.zeroize();
        Ok((msg, tag))
    }
}

pub fn encrypt_buffer_stream(plaintext: &[u8], subkey: &[u8; 32], aad: &[u8; 35]) -> Vec<u8> {
    let mut header = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut header);
    let mut st = SecretStreamState::init(subkey, &header);
    let mut out = Vec::with_capacity(24 + plaintext.len() + 32);
    out.extend_from_slice(&header);

    if plaintext.is_empty() {
        let ct = st.push_chunk(&[], aad, TAG_FINAL);
        out.extend_from_slice(&(ct.len() as u32).to_be_bytes());
        out.extend_from_slice(&ct);
        return out;
    }

    let total = plaintext.len();
    let mut off = 0;
    while off < total {
        let end = (off + STREAM_CHUNK_SIZE).min(total);
        let tag = if end >= total { TAG_FINAL } else { TAG_MESSAGE };
        let ct = st.push_chunk(&plaintext[off..end], aad, tag);
        out.extend_from_slice(&(ct.len() as u32).to_be_bytes());
        out.extend_from_slice(&ct);
        off = end;
    }
    out
}

pub fn decrypt_buffer_stream(ciphertext: &[u8], subkey: &[u8; 32], aad: &[u8; 35]) -> Result<Vec<u8>, String> {
    if ciphertext.len() < STREAM_HEADER_BYTES + 4 + STREAM_ABYTES {
        return Err("Flux chiffré trop court.".into());
    }
    let mut header = [0u8; 24];
    header.copy_from_slice(&ciphertext[..24]);
    let mut st = SecretStreamState::init(subkey, &header);

    let mut off = 24usize;
    let mut out = Vec::new();
    let mut saw_final = false;
    while off < ciphertext.len() {
        if saw_final {
            return Err("Données surnuméraires après TAG_FINAL.".into());
        }
        if off + 4 > ciphertext.len() {
            return Err("Longueur de trame tronquée.".into());
        }
        let len = u32::from_be_bytes([ciphertext[off], ciphertext[off + 1], ciphertext[off + 2], ciphertext[off + 3]]) as usize;
        off += 4;
        if !(STREAM_ABYTES..=STREAM_CHUNK_SIZE + STREAM_ABYTES).contains(&len) || off + len > ciphertext.len() {
            return Err("Trame secretstream invalide.".into());
        }
        let (pt, tag) = st.pull_chunk(&ciphertext[off..off + len], aad)?;
        off += len;
        out.extend_from_slice(&pt);
        if tag == TAG_FINAL {
            saw_final = true;
        } else if tag != TAG_MESSAGE && tag != TAG_REKEY {
            return Err(format!("Tag secretstream non supporté : {tag}"));
        }
    }
    if !saw_final {
        return Err("Flux tronqué : TAG_FINAL manquant.".into());
    }
    Ok(out)
}

fn crc32_ieee(buf: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &b in buf {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xEDB8_8320 } else { crc >> 1 };
        }
    }
    !crc
}

pub fn encode_recovery_key(key: &[u8; 32]) -> String {
    let mut bits = 0u32;
    let mut bit_count = 0u32;
    let mut payload = String::with_capacity(56);
    for &b in key {
        bits = (bits << 8) | b as u32;
        bit_count += 8;
        while bit_count >= 5 {
            bit_count -= 5;
            payload.push(CROCKFORD[((bits >> bit_count) & 0x1F) as usize] as char);
        }
    }
    if bit_count > 0 {
        payload.push(CROCKFORD[((bits << (5 - bit_count)) & 0x1F) as usize] as char);
    }
    let crc20 = (crc32_ieee(key) >> 12) & 0xFFFFF;
    for shift in [15, 10, 5, 0] {
        payload.push(CROCKFORD[((crc20 >> shift) & 0x1F) as usize] as char);
    }
    payload
        .as_bytes()
        .chunks(4)
        .map(|c| std::str::from_utf8(c).unwrap_or(""))
        .collect::<Vec<_>>()
        .join("-")
}

pub fn decode_recovery_key(formatted: &str) -> Result<[u8; 32], String> {
    let norm: String = formatted
        .chars()
        .filter(|c| *c != '-' && !c.is_whitespace())
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            x => x,
        })
        .collect();
    if norm.len() != 56 {
        return Err("Longueur de clé de secours invalide (56 caractères attendus).".into());
    }
    let pos = |c: char| CROCKFORD.iter().position(|&x| x as char == c);
    let mut bits = 0u32;
    let mut bit_count = 0u32;
    let mut raw = Vec::with_capacity(32);
    for c in norm[..52].chars() {
        let v = pos(c).ok_or_else(|| format!("Caractère invalide : {c}"))? as u32;
        bits = (bits << 5) | v;
        bit_count += 5;
        if bit_count >= 8 {
            bit_count -= 8;
            raw.push(((bits >> bit_count) & 0xFF) as u8);
        }
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&raw[..32]);
    let mut chk = 0u32;
    for c in norm[52..56].chars() {
        let v = pos(c).ok_or_else(|| format!("Caractère checksum invalide : {c}"))? as u32;
        chk = (chk << 5) | v;
    }
    let expected = (crc32_ieee(&key) >> 12) & 0xFFFFF;
    if chk != expected {
        return Err("Somme de contrôle de la clé de secours invalide.".into());
    }
    Ok(key)
}

fn uuid_to_bytes(s: &str) -> Result<[u8; 16], String> {
    let clean: String = s.chars().filter(|c| *c != '-').collect();
    let v = hex::decode(clean).map_err(|_| "UUID invalide.")?;
    if v.len() != 16 {
        return Err("UUID invalide.".into());
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&v);
    Ok(out)
}

fn bytes_to_uuid(b: &[u8; 16]) -> String {
    let h = hex::encode(b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

fn default_vault_dir() -> PathBuf {
    win_util::app_data_dir().join("VanguardVault")
}

fn dir_has_vault(dir: &Path) -> bool {
    dir.join("vault.header").is_file()
}

fn dir_has_content(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    fs::read_dir(dir).ok().and_then(|mut rd| rd.next()).is_some()
}

fn load_cleaned_known_vaults() -> Vec<Value> {
    let p = profile::load_profile();
    let orig = p.get("knownVaults").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut cleaned: Vec<Value> = orig
        .iter()
        .filter(|v| {
            v.get("path")
                .and_then(|x| x.as_str())
                .map(|s| {
                    let lc = s.to_lowercase();
                    !lc.contains("vg_test_") && Path::new(s).is_dir() && dir_has_vault(Path::new(s))
                })
                .unwrap_or(false)
        })
        .cloned()
        .collect();

    let def = default_vault_dir();
    let def_str = def.to_string_lossy().to_string();
    let def_lc = def_str.to_lowercase();
    if dir_has_vault(&def)
        && !cleaned
            .iter()
            .any(|v| v.get("path").and_then(|x| x.as_str()).unwrap_or("").to_lowercase() == def_lc)
    {
        cleaned.insert(
            0,
            json!({
                "path": def_str,
                "vaultId": "",
                "lastOpened": chrono::Utc::now().to_rfc3339(),
                "isPrimary": true
            }),
        );
    }

    for (i, item) in cleaned.iter_mut().enumerate() {
        if let Some(o) = item.as_object_mut() {
            let is_def = o.get("path").and_then(|v| v.as_str()).unwrap_or("").to_lowercase() == def_lc;
            o.insert("isPrimary".into(), json!(is_def || i == 0));
        }
    }

    if cleaned.len() != orig.len() {
        #[cfg(not(test))]
        profile::save_profile_patch(&json!({ "knownVaults": cleaned }));
    }
    cleaned
}

pub fn get_default_path() -> Value {
    let def = default_vault_dir();
    let exists = def.exists();
    let has_vault = dir_has_vault(&def);
    let has_content = dir_has_content(&def);
    let known = load_cleaned_known_vaults();
    let (primary_path, primary_has) = if has_vault {
        (def.to_string_lossy().to_string(), true)
    } else if let Some(first) = known.first().and_then(|v| v.get("path")).and_then(|v| v.as_str()) {
        (first.to_string(), dir_has_vault(Path::new(first)))
    } else {
        (def.to_string_lossy().to_string(), false)
    };
    json!({
        "success": true,
        "path": def.to_string_lossy().to_string(),
        "exists": exists,
        "hasVault": has_vault,
        "hasContent": has_content,
        "primaryVaultPath": primary_path,
        "primaryHasVault": primary_has
    })
}

pub fn get_known_vaults() -> Value {
    Value::Array(load_cleaned_known_vaults())
}

#[cfg(not(test))]
fn remember_vault(path: &str, vault_id: &str) {
    let mut arr = load_cleaned_known_vaults();
    let p_lc = path.to_lowercase();
    arr.retain(|v| v["path"].as_str().unwrap_or("").to_lowercase() != p_lc);
    arr.insert(
        0,
        json!({
            "path": path,
            "vaultId": vault_id,
            "lastOpened": chrono::Utc::now().to_rfc3339(),
            "isPrimary": true
        }),
    );
    arr.truncate(10);
    profile::save_profile_patch(&json!({ "knownVaults": arr }));
}

#[cfg(test)]
fn remember_vault(_path: &str, _vault_id: &str) {}

pub fn get_status() -> Value {
    let auto_lock_min = profile::load_profile()
        .get("vaultAutoLockMin")
        .and_then(|v| v.as_u64())
        .unwrap_or(15) as u32;
    let g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    match g.as_ref() {
        Some(s) => {
            let total_bytes: u64 = s.index.files.iter().map(|f| f.size).sum();
            let has_rec = s.header.recovery_slot.is_some();
            json!({
                "success": true,
                "isOpen": true,
                "unlocked": true,
                "vaultRoot": s.vault_root.to_string_lossy().to_string(),
                "vaultId": s.vault_id,
                "hasRecoveryKey": has_rec,
                "hasRecoverySlot": has_rec,
                "recoveryStatus": "PRIMARY_OK",
                "unreconciledBlobs": [],
                "files": s.index.files,
                "fileCount": s.index.files.len(),
                "filesCount": s.index.files.len(),
                "totalSizeBytes": total_bytes,
                "autoLockMinutes": auto_lock_min,
                "isBusy": false
            })
        }
        None => json!({
            "success": true,
            "isOpen": false,
            "unlocked": false,
            "vaultRoot": Value::Null,
            "vaultId": Value::Null,
            "hasRecoveryKey": false,
            "hasRecoverySlot": false,
            "recoveryStatus": "CLOSED",
            "unreconciledBlobs": [],
            "files": [],
            "fileCount": 0,
            "filesCount": 0,
            "totalSizeBytes": 0,
            "autoLockMinutes": auto_lock_min,
            "isBusy": false
        }),
    }
}

pub fn create_vault(vault_root: &str, password: &str, with_recovery: bool) -> Value {
    let root = PathBuf::from(vault_root);
    if root.exists() {
        if let Ok(mut rd) = fs::read_dir(&root) {
            if rd.next().is_some() {
                return json!({ "success": false, "error": "Le dossier cible n'est pas vide." });
            }
        }
    } else if let Err(e) = fs::create_dir_all(&root) {
        return json!({ "success": false, "error": e.to_string() });
    }

    let mut vault_id = [0u8; 16];
    let mut master_key = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut vault_id);
    rand::thread_rng().fill_bytes(&mut master_key);

    let mut salt_p = [0u8; 16];
    let mut nonce_p = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut salt_p);
    rand::thread_rng().fill_bytes(&mut nonce_p);
    let kek_p = match derive_argon2id(password.as_bytes(), &salt_p, DEFAULT_OPSLIMIT, DEFAULT_MEMLIMIT) {
        Ok(k) => k,
        Err(e) => return json!({ "success": false, "error": e }),
    };
    let mut pw_slot = VaultSlot {
        slot_type: SLOT_TYPE_PASSWORD,
        kdf_alg: KDF_ALG_ARGON2ID,
        opslimit: DEFAULT_OPSLIMIT,
        memlimit: DEFAULT_MEMLIMIT,
        salt: salt_p,
        aead_alg: AEAD_ALG_XCHACHA20_POLY1305,
        nonce: nonce_p,
        wrapped_key: [0u8; 48],
    };
    let aad_p = build_slot_aad(&vault_id, &pw_slot, FORMAT_VERSION);
    pw_slot.wrapped_key = match wrap_master_key(&master_key, &kek_p, &nonce_p, &aad_p) {
        Ok(w) => w,
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let mut recovery_formatted = None;
    let rec_slot = if with_recovery {
        let mut rec_raw = [0u8; 32];
        let mut salt_r = [0u8; 16];
        let mut nonce_r = [0u8; 24];
        rand::thread_rng().fill_bytes(&mut rec_raw);
        rand::thread_rng().fill_bytes(&mut salt_r);
        rand::thread_rng().fill_bytes(&mut nonce_r);
        let kek_r = match derive_argon2id(&rec_raw, &salt_r, DEFAULT_OPSLIMIT, DEFAULT_MEMLIMIT) {
            Ok(k) => k,
            Err(e) => return json!({ "success": false, "error": e }),
        };
        let mut rs = VaultSlot {
            slot_type: SLOT_TYPE_RECOVERY,
            kdf_alg: KDF_ALG_ARGON2ID,
            opslimit: DEFAULT_OPSLIMIT,
            memlimit: DEFAULT_MEMLIMIT,
            salt: salt_r,
            aead_alg: AEAD_ALG_XCHACHA20_POLY1305,
            nonce: nonce_r,
            wrapped_key: [0u8; 48],
        };
        let aad_r = build_slot_aad(&vault_id, &rs, FORMAT_VERSION);
        rs.wrapped_key = match wrap_master_key(&master_key, &kek_r, &nonce_r, &aad_r) {
            Ok(w) => w,
            Err(e) => return json!({ "success": false, "error": e }),
        };
        recovery_formatted = Some(encode_recovery_key(&rec_raw));
        Some(rs)
    } else {
        None
    };

    let flags = 0x01 | if rec_slot.is_some() { 0x02 } else { 0x00 };
    let header = VaultHeader {
        format_version: FORMAT_VERSION,
        vault_id,
        flags,
        password_slot: pw_slot,
        recovery_slot: rec_slot,
    };
    let h_bytes = serialize_header(&header);
    let _ = fs::write(root.join("vault.header"), &h_bytes);
    let _ = fs::write(root.join("vault.header.bak"), &h_bytes);
    let _ = fs::create_dir_all(root.join("blobs"));
    let _ = fs::create_dir_all(root.join("staging"));
    let _ = fs::write(root.join("journal.log"), b"");

    let meta_key = derive_subkey(&master_key, 1, b"vgv_meta");
    let vault_id_str = bytes_to_uuid(&vault_id);
    let index = VaultIndexData {
        format_version: 1,
        vault_id: vault_id_str.clone(),
        generation: 1,
        last_tx_id: uuid::Uuid::new_v4().to_string(),
        updated_at: chrono::Utc::now().to_rfc3339(),
        files: vec![],
    };
    let idx_aad = build_stream_aad(&vault_id, &vault_id, OBJECT_TYPE_INDEX, 1);
    let idx_enc = encrypt_buffer_stream(&serde_json::to_vec(&index).unwrap_or_default(), &meta_key, &idx_aad);
    let _ = fs::write(root.join("index.enc"), &idx_enc);
    let _ = fs::write(root.join("index.enc.bak"), &idx_enc);
    master_key.zeroize();
    remember_vault(vault_root, &vault_id_str);

    json!({
        "success": true,
        "vaultId": vault_id_str,
        "recoveryKeyFormatted": recovery_formatted
    })
}

pub fn open_vault(vault_root: &str, password: Option<&str>, recovery_key: Option<&str>) -> Value {
    let root = PathBuf::from(vault_root);
    let raw = fs::read(root.join("vault.header"))
        .or_else(|_| fs::read(root.join("vault.header.bak")));
    let Ok(raw_bytes) = raw else {
        return json!({ "success": false, "error": "Coffre introuvable (vault.header manquant)." });
    };
    let header = match deserialize_header(&raw_bytes) {
        Ok(h) => h,
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let master_key = if let Some(pw) = password {
        if pw.is_empty() {
            return json!({ "success": false, "error": "Mot de passe requis." });
        }
        let s = &header.password_slot;
        let kek = match derive_argon2id(pw.as_bytes(), &s.salt, s.opslimit, s.memlimit) {
            Ok(k) => k,
            Err(e) => return json!({ "success": false, "error": e }),
        };
        let aad = build_slot_aad(&header.vault_id, s, header.format_version);
        match unwrap_master_key(&s.wrapped_key, &kek, &s.nonce, &aad) {
            Ok(mk) => mk,
            Err(e) => return json!({ "success": false, "error": e }),
        }
    } else if let Some(rk_str) = recovery_key {
        let Some(ref s) = header.recovery_slot else {
            return json!({ "success": false, "error": "Aucune clé de secours configurée sur ce coffre." });
        };
        let rk_raw = match decode_recovery_key(rk_str) {
            Ok(r) => r,
            Err(e) => return json!({ "success": false, "error": e }),
        };
        let kek = match derive_argon2id(&rk_raw, &s.salt, s.opslimit, s.memlimit) {
            Ok(k) => k,
            Err(e) => return json!({ "success": false, "error": e }),
        };
        let aad = build_slot_aad(&header.vault_id, s, header.format_version);
        match unwrap_master_key(&s.wrapped_key, &kek, &s.nonce, &aad) {
            Ok(mk) => mk,
            Err(e) => return json!({ "success": false, "error": e }),
        }
    } else {
        return json!({ "success": false, "error": "Mot de passe ou clé de secours requis." });
    };

    let meta_key = derive_subkey(&master_key, 1, b"vgv_meta");
    let data_key = derive_subkey(&master_key, 1, b"vgv_data");
    let idx_aad = build_stream_aad(&header.vault_id, &header.vault_id, OBJECT_TYPE_INDEX, 1);
    let idx_enc = fs::read(root.join("index.enc"))
        .or_else(|_| fs::read(root.join("index.enc.bak")));
    let Ok(idx_bytes) = idx_enc else {
        return json!({ "success": false, "error": "Index du coffre introuvable." });
    };
    let idx_plain = match decrypt_buffer_stream(&idx_bytes, &meta_key, &idx_aad) {
        Ok(p) => p,
        Err(e) => return json!({ "success": false, "error": e }),
    };
    let index: VaultIndexData = match serde_json::from_slice(&idx_plain) {
        Ok(i) => i,
        Err(e) => return json!({ "success": false, "error": format!("Index corrompu : {e}") }),
    };
    let vid = bytes_to_uuid(&header.vault_id);
    remember_vault(vault_root, &vid);

    {
        let mut g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
        *g = Some(ActiveSession {
            vault_root: root,
            vault_id: vid,
            vault_id_bytes: header.vault_id,
            header,
            master_key,
            meta_key,
            data_key,
            index,
        });
    }
    get_status()
}

pub fn cleanup_preview_temp() {
    let temp_dir = std::env::temp_dir().join("vanguard-vault-preview");
    if temp_dir.exists() {
        let _ = fs::remove_dir_all(&temp_dir);
    }
}

pub fn lock_vault() -> Value {
    let mut g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    *g = None; // Drop zeroizes keys
    cleanup_preview_temp();
    json!({ "success": true, "isOpen": false, "unlocked": false })
}

fn persist_index(s: &mut ActiveSession) -> Result<(), String> {
    s.index.generation += 1;
    s.index.last_tx_id = uuid::Uuid::new_v4().to_string();
    s.index.updated_at = chrono::Utc::now().to_rfc3339();
    let idx_aad = build_stream_aad(&s.vault_id_bytes, &s.vault_id_bytes, OBJECT_TYPE_INDEX, 1);
    let enc = encrypt_buffer_stream(&serde_json::to_vec(&s.index).map_err(|e| e.to_string())?, &s.meta_key, &idx_aad);
    let idx_path = s.vault_root.join("index.enc");
    let bak_path = s.vault_root.join("index.enc.bak");
    let tmp_path = s.vault_root.join("staging").join("index.enc.tmp");
    let _ = fs::create_dir_all(s.vault_root.join("staging"));
    fs::write(&tmp_path, &enc).map_err(|e| e.to_string())?;
    if idx_path.exists() {
        let _ = fs::copy(&idx_path, &bak_path);
    }
    fs::rename(&tmp_path, &idx_path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn import_files(paths: &[String]) -> Value {
    let mut g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = g.as_mut() else {
        return json!({ "success": false, "error": "Coffre verrouillé." });
    };
    let mut imported = Vec::new();
    for p_str in paths {
        let p = Path::new(p_str);
        let Ok(raw) = fs::read(p) else { continue };
        let fname = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "file".into());
        let sha = hex::encode(Sha256::digest(&raw));
        let mut blob_id = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut blob_id);
        let blob_hex = hex::encode(blob_id);
        let sub_dir = s.vault_root.join("blobs").join(&blob_hex[..2]);
        let _ = fs::create_dir_all(&sub_dir);
        let aad = build_stream_aad(&s.vault_id_bytes, &blob_id, OBJECT_TYPE_PAYLOAD, 1);
        let enc = encrypt_buffer_stream(&raw, &s.data_key, &aad);
        if fs::write(sub_dir.join(format!("{blob_hex}.enc")), enc).is_err() {
            continue;
        }
        let now = chrono::Utc::now().to_rfc3339();
        // Remplacer proprement une entrée existante portant le même virtual_path (et supprimer l'ancien blob)
        if let Some(pos) = s.index.files.iter().position(|f| f.virtual_path == fname) {
            let old = s.index.files.remove(pos);
            let old_blob = s.vault_root.join("blobs").join(&old.id[..2]).join(format!("{}.enc", old.id));
            let _ = fs::remove_file(old_blob);
        }
        let entry = VaultFileEntry {
            id: blob_hex,
            virtual_path: fname,
            size: raw.len() as u64,
            sha256: sha,
            created_at: now.clone(),
            modified_at: now,
        };
        imported.push(entry.clone());
        s.index.files.push(entry);
    }
    if let Err(e) = persist_index(s) {
        return json!({ "success": false, "error": e });
    }
    json!({ "success": true, "imported": imported, "files": s.index.files })
}

pub fn extract_file(virtual_path: &str, dest_path: &str) -> Value {
    let g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = g.as_ref() else {
        return json!({ "success": false, "error": "Coffre verrouillé." });
    };
    let Some(entry) = s.index.files.iter().find(|f| f.virtual_path == virtual_path) else {
        return json!({ "success": false, "error": "Fichier introuvable dans le coffre." });
    };
    let Ok(blob_id) = uuid_to_bytes(&entry.id) else {
        return json!({ "success": false, "error": "Identifiant de blob invalide." });
    };
    let blob_path = s.vault_root.join("blobs").join(&entry.id[..2]).join(format!("{}.enc", entry.id));
    let Ok(enc) = fs::read(blob_path) else {
        return json!({ "success": false, "error": "Blob chiffré introuvable." });
    };
    let aad = build_stream_aad(&s.vault_id_bytes, &blob_id, OBJECT_TYPE_PAYLOAD, 1);
    let plain = match decrypt_buffer_stream(&enc, &s.data_key, &aad) {
        Ok(p) => p,
        Err(e) => return json!({ "success": false, "error": e }),
    };
    let sha = hex::encode(Sha256::digest(&plain));
    if let Err(e) = fs::write(dest_path, &plain) {
        return json!({ "success": false, "error": e.to_string() });
    }
    json!({ "success": true, "bytesExtracted": plain.len(), "sha256Verified": sha == entry.sha256 })
}

pub fn preview_file(virtual_path: &str) -> Value {
    let g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = g.as_ref() else {
        return json!({ "success": false, "error": "Coffre verrouillé." });
    };
    let Some(entry) = s.index.files.iter().find(|f| f.virtual_path == virtual_path) else {
        return json!({ "success": false, "error": "Fichier introuvable." });
    };
    let Ok(blob_id) = uuid_to_bytes(&entry.id) else {
        return json!({ "success": false, "error": "ID invalide." });
    };
    let blob_path = s.vault_root.join("blobs").join(&entry.id[..2]).join(format!("{}.enc", entry.id));
    let Ok(enc) = fs::read(blob_path) else {
        return json!({ "success": false, "error": "Blob manquant." });
    };
    let aad = build_stream_aad(&s.vault_id_bytes, &blob_id, OBJECT_TYPE_PAYLOAD, 1);
    let plain = match decrypt_buffer_stream(&enc, &s.data_key, &aad) {
        Ok(p) => p,
        Err(e) => return json!({ "success": false, "error": e }),
    };
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&plain);
    let mime = mime_guess::from_path(&entry.virtual_path).first_or_octet_stream().to_string();
    let file_name = Path::new(&entry.virtual_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| entry.virtual_path.clone());
    let ext = Path::new(&file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let (category, inline_supported, text_content) = if mime.starts_with("image/") {
        ("image", true, Value::Null)
    } else if mime.starts_with("audio/") {
        ("audio", true, Value::Null)
    } else if mime.starts_with("video/") {
        ("video", true, Value::Null)
    } else if ext == "pdf" {
        ("pdf", true, Value::Null)
    } else if mime.starts_with("text/")
        || ["json", "md", "csv", "log", "xml", "yaml", "yml", "ini", "toml", "js", "ts", "rs"].contains(&ext.as_str())
    {
        let txt = if plain.len() <= 512 * 1024 {
            Value::String(String::from_utf8_lossy(&plain).to_string())
        } else {
            Value::Null
        };
        ("text", true, txt)
    } else {
        ("other", false, Value::Null)
    };
    json!({
        "success": true,
        "inlineSupported": inline_supported,
        "category": category,
        "virtualPath": entry.virtual_path,
        "fileName": file_name,
        "name": entry.virtual_path,
        "mimeType": mime,
        "size": plain.len(),
        "dataUrl": if inline_supported { Value::String(format!("data:{mime};base64,{b64}")) } else { Value::Null },
        "textContent": text_content
    })
}

pub fn open_file_temp(virtual_path: &str) -> Value {
    let temp_dir = std::env::temp_dir().join("vanguard-vault-preview");
    let _ = fs::create_dir_all(&temp_dir);
    let file_name = Path::new(virtual_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "fichier".into());
    let dest = temp_dir.join(&file_name);
    let mut res = extract_file(virtual_path, &dest.to_string_lossy());
    if res["success"].as_bool().unwrap_or(false) {
        let opened = win_util::cmd_hidden("explorer.exe").arg(&dest).spawn().is_ok();
        if let Some(o) = res.as_object_mut() {
            o.insert("opened".into(), json!(opened));
            o.insert("fileName".into(), json!(file_name));
            o.insert("tempPath".into(), json!(dest.to_string_lossy().to_string()));
        }
    }
    res
}

pub fn delete_file(virtual_path: &str) -> Value {
    let mut g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = g.as_mut() else {
        return json!({ "success": false, "error": "Coffre verrouillé." });
    };
    let Some(pos) = s.index.files.iter().position(|f| f.virtual_path == virtual_path) else {
        return json!({ "success": false, "error": "Fichier introuvable." });
    };
    let entry = s.index.files.remove(pos);
    let blob_path = s.vault_root.join("blobs").join(&entry.id[..2]).join(format!("{}.enc", entry.id));
    let _ = fs::remove_file(blob_path);
    if let Err(e) = persist_index(s) {
        return json!({ "success": false, "error": e });
    }
    json!({ "success": true, "files": s.index.files })
}

static LAST_ACTIVITY_MS: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static AUTOLOCK_MINUTES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(15);

pub fn touch_activity() {
    LAST_ACTIVITY_MS.store(
        chrono::Utc::now().timestamp_millis(),
        std::sync::atomic::Ordering::SeqCst,
    );
}

pub fn set_autolock_delay(minutes: u64) -> Value {
    let clamped = minutes.min(240);
    AUTOLOCK_MINUTES.store(clamped, std::sync::atomic::Ordering::SeqCst);
    profile::save_profile_patch(&json!({ "vaultAutoLockMin": clamped }));
    touch_activity();
    json!({ "success": true, "minutes": clamped })
}

pub fn check_autolock() -> bool {
    let is_open = SESSION.lock().ok().and_then(|g| g.as_ref().map(|_| true)).unwrap_or(false);
    if !is_open {
        return false;
    }
    let last = LAST_ACTIVITY_MS.load(std::sync::atomic::Ordering::SeqCst);
    if last == 0 {
        return false;
    }
    let mins = profile::load_profile()
        .get("vaultAutoLockMin")
        .and_then(|v| v.as_u64())
        .unwrap_or_else(|| AUTOLOCK_MINUTES.load(std::sync::atomic::Ordering::SeqCst));
    if mins == 0 {
        return false;
    }
    let elapsed_ms = chrono::Utc::now().timestamp_millis().saturating_sub(last);
    if elapsed_ms >= (mins as i64) * 60_000 {
        let _ = lock_vault();
        return true;
    }
    false
}

fn persist_header_atomic(vault_root: &Path, header: &VaultHeader) -> Result<(), String> {
    let bytes = serialize_header(header);
    let tmp = vault_root.join(format!("vault.header.tmp.{}", chrono::Utc::now().timestamp_millis()));
    let hdr = vault_root.join("vault.header");
    let bak = vault_root.join("vault.header.bak");
    fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    if hdr.exists() {
        let _ = fs::copy(&hdr, &bak);
    }
    fs::rename(&tmp, &hdr).map_err(|e| e.to_string())?;
    let _ = fs::copy(&hdr, &bak);
    Ok(())
}

pub fn change_password(new_password: &str) -> Value {
    if new_password.is_empty() {
        return json!({ "success": false, "error": "Le nouveau mot de passe ne peut pas être vide." });
    }
    touch_activity();
    let mut g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = g.as_mut() else {
        return json!({ "success": false, "error": "Le coffre doit être ouvert pour changer le mot de passe." });
    };

    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut nonce);

    let mut kek = match derive_argon2id(new_password.as_bytes(), &salt, DEFAULT_OPSLIMIT, DEFAULT_MEMLIMIT) {
        Ok(k) => k,
        Err(e) => return json!({ "success": false, "error": e }),
    };

    let mut new_slot = VaultSlot {
        slot_type: SLOT_TYPE_PASSWORD,
        kdf_alg: KDF_ALG_ARGON2ID,
        opslimit: DEFAULT_OPSLIMIT,
        memlimit: DEFAULT_MEMLIMIT,
        salt,
        aead_alg: AEAD_ALG_XCHACHA20_POLY1305,
        nonce,
        wrapped_key: [0u8; 48],
    };
    let aad = build_slot_aad(&s.vault_id_bytes, &new_slot, s.header.format_version);
    let wrapped = match wrap_master_key(&s.master_key, &kek, &nonce, &aad) {
        Ok(w) => w,
        Err(e) => {
            kek.zeroize();
            return json!({ "success": false, "error": e });
        }
    };
    kek.zeroize();
    new_slot.wrapped_key = wrapped;

    let mut updated = s.header.clone();
    updated.password_slot = new_slot;
    if let Err(e) = persist_header_atomic(&s.vault_root, &updated) {
        return json!({ "success": false, "error": e });
    }
    s.header = updated;
    json!({ "success": true, "message": "Mot de passe du coffre mis à jour." })
}

pub fn configure_recovery(action: &str) -> Value {
    touch_activity();
    let mut g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = g.as_mut() else {
        return json!({ "success": false, "error": "Le coffre doit être ouvert." });
    };

    if action == "remove" {
        if s.header.recovery_slot.is_none() {
            return json!({ "success": false, "error": "Aucune clé de secours n'est configurée." });
        }
        let mut updated = s.header.clone();
        updated.flags &= !0x02;
        updated.recovery_slot = None;
        if let Err(e) = persist_header_atomic(&s.vault_root, &updated) {
            return json!({ "success": false, "error": e });
        }
        s.header = updated;
        return json!({ "success": true, "hasRecoveryKey": false });
    }

    if action != "add" {
        return json!({ "success": false, "error": "Action invalide (add ou remove attendu)." });
    }

    let mut rec_raw = [0u8; 32];
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut rec_raw);
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut nonce);

    let mut kek = match derive_argon2id(&rec_raw, &salt, DEFAULT_OPSLIMIT, DEFAULT_MEMLIMIT) {
        Ok(k) => k,
        Err(e) => {
            rec_raw.zeroize();
            return json!({ "success": false, "error": e });
        }
    };

    let mut slot = VaultSlot {
        slot_type: SLOT_TYPE_RECOVERY,
        kdf_alg: KDF_ALG_ARGON2ID,
        opslimit: DEFAULT_OPSLIMIT,
        memlimit: DEFAULT_MEMLIMIT,
        salt,
        aead_alg: AEAD_ALG_XCHACHA20_POLY1305,
        nonce,
        wrapped_key: [0u8; 48],
    };
    let aad = build_slot_aad(&s.vault_id_bytes, &slot, s.header.format_version);
    let wrapped = match wrap_master_key(&s.master_key, &kek, &nonce, &aad) {
        Ok(w) => w,
        Err(e) => {
            kek.zeroize();
            rec_raw.zeroize();
            return json!({ "success": false, "error": e });
        }
    };
    kek.zeroize();
    slot.wrapped_key = wrapped;

    let mut updated = s.header.clone();
    updated.flags |= 0x02;
    updated.recovery_slot = Some(slot);
    if let Err(e) = persist_header_atomic(&s.vault_root, &updated) {
        rec_raw.zeroize();
        return json!({ "success": false, "error": e });
    }
    s.header = updated;
    let formatted = encode_recovery_key(&rec_raw);
    rec_raw.zeroize();
    json!({
        "success": true,
        "hasRecoveryKey": true,
        "recoveryKeyFormatted": formatted
    })
}

pub fn export_recovery_kit(vault_id: &str, recovery_key_formatted: &str) -> Value {
    let default_name = format!("Vanguard-Vault-Recovery-{}.txt", &vault_id[..vault_id.len().min(8)]);
    let Some(dest) = win_util::pick_save_file(
        "Enregistrer le kit de récupération",
        &default_name,
        "Fichier texte (*.txt)|*.txt|Tous (*.*)|*.*",
    ) else {
        return json!({ "success": false, "cancelled": true });
    };
    let content = format!(
        "========================================================\r\n\
         VANGUARD VAULT — KIT DE RÉCUPÉRATION (VGV1)\r\n\
         ========================================================\r\n\
         Date d'export : {}\r\n\
         Identifiant coffre : {vault_id}\r\n\r\n\
         CLÉ DE SECOURS (56 caractères / 14 groupes) :\r\n\
         {recovery_key_formatted}\r\n\r\n\
         IMPORTANT :\r\n\
         - Conservez ce fichier hors ligne dans un endroit sûr.\r\n\
         - Ne le partagez jamais. Il permet de déverrouiller votre coffre.\r\n\
         ========================================================\r\n",
        chrono::Utc::now().to_rfc3339()
    );
    match fs::write(&dest, content) {
        Ok(_) => json!({ "success": true, "path": dest, "exportedPath": dest }),
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

fn normalize_for_prefix_check(path: &Path) -> String {
    let resolved = if let Ok(c) = fs::canonicalize(path) {
        c
    } else {
        // Remonter jusqu'au premier ancêtre existant pour résoudre \\?\ et les liens symboliques
        let mut suffix: Vec<std::ffi::OsString> = Vec::new();
        let mut cur = path.to_path_buf();
        loop {
            if let Ok(c) = fs::canonicalize(&cur) {
                let mut full = c;
                for part in suffix.into_iter().rev() {
                    full.push(part);
                }
                break full;
            }
            match (cur.file_name(), cur.parent()) {
                (Some(name), Some(parent)) if parent != cur => {
                    suffix.push(name.to_os_string());
                    cur = parent.to_path_buf();
                }
                _ => break path.to_path_buf(),
            }
        }
    };
    let mut s = resolved.to_string_lossy().replace('/', "\\").to_lowercase();
    if let Some(stripped) = s.strip_prefix("\\\\?\\") {
        s = stripped.to_string();
    }
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    s
}

fn is_path_inside(child: &Path, parent: &Path) -> bool {
    let cs = normalize_for_prefix_check(child);
    let ps = normalize_for_prefix_check(parent);
    cs == ps || cs.starts_with(&format!("{ps}\\"))
}

fn collect_encrypted_vault_files(vault_root: &Path) -> Vec<(String, PathBuf, u64)> {
    let mut files = Vec::new();
    for name in ["vault.header", "vault.header.bak", "index.enc", "index.enc.bak"] {
        let p = vault_root.join(name);
        if p.is_file() {
            if let Ok(m) = fs::metadata(&p) {
                files.push((name.to_string(), p, m.len()));
            }
        }
    }
    let blobs_dir = vault_root.join("blobs");
    if blobs_dir.is_dir() {
        if let Ok(subdirs) = fs::read_dir(&blobs_dir) {
            for sd in subdirs.flatten() {
                if !sd.path().is_dir() {
                    continue;
                }
                let sub_name = sd.file_name().to_string_lossy().to_string();
                if let Ok(entries) = fs::read_dir(sd.path()) {
                    for e in entries.flatten() {
                        let ep = e.path();
                        if ep.is_file() && ep.extension().and_then(|x| x.to_str()) == Some("enc") {
                            let fname = e.file_name().to_string_lossy().to_string();
                            if let Ok(m) = fs::metadata(&ep) {
                                files.push((format!("blobs/{sub_name}/{fname}"), ep, m.len()));
                            }
                        }
                    }
                }
            }
        }
    }
    files
}

fn sanitize_rel_virtual_path(vpath: &str) -> Result<PathBuf, String> {
    let norm = vpath.replace('\\', "/");
    let mut out = PathBuf::new();
    for seg in norm.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains(':') {
            return Err(format!("Chemin virtuel non sûr : {vpath}"));
        }
        out.push(seg);
    }
    if out.as_os_str().is_empty() {
        return Err("Chemin virtuel vide.".into());
    }
    Ok(out)
}

pub fn export_vault(dest_path: &str, mode: &str, overwrite: bool) -> Value {
    if dest_path.trim().is_empty() {
        return json!({ "success": false, "error": "Destination d'export invalide." });
    }
    touch_activity();
    let g = SESSION.lock().unwrap_or_else(|e| e.into_inner());
    let Some(s) = g.as_ref() else {
        return json!({ "success": false, "error": "Le coffre doit être ouvert pour exporter." });
    };

    let dest = Path::new(dest_path);
    if is_path_inside(dest, &s.vault_root) {
        return json!({ "success": false, "error": "Destination invalide : impossible d'exporter à l'intérieur du coffre source." });
    }

    match mode {
        "backup_encrypted" => {
            if let Err(e) = fs::create_dir_all(dest) {
                return json!({ "success": false, "error": e.to_string() });
            }
            let files = collect_encrypted_vault_files(&s.vault_root);
            let mut total = 0u64;
            let mut count = 0usize;
            for (rel, src, sz) in files {
                let target = dest.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
                if let Some(parent) = target.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if target.exists() && !overwrite {
                    return json!({ "success": false, "error": format!("Conflit de destination : {}", target.display()) });
                }
                if let Err(e) = fs::copy(&src, &target) {
                    return json!({ "success": false, "error": e.to_string() });
                }
                total += sz;
                count += 1;
            }
            json!({ "success": true, "mode": mode, "filesExported": count, "totalBytes": total, "destPath": dest_path })
        }
        "extract_all_plaintext" => {
            if let Err(e) = fs::create_dir_all(dest) {
                return json!({ "success": false, "error": e.to_string() });
            }
            let mut total = 0u64;
            let mut count = 0usize;
            for entry in &s.index.files {
                let rel = match sanitize_rel_virtual_path(&entry.virtual_path) {
                    Ok(r) => r,
                    Err(e) => return json!({ "success": false, "error": e }),
                };
                let target = dest.join(rel);
                if target.exists() && !overwrite {
                    return json!({ "success": false, "error": format!("Conflit de destination : {}", target.display()) });
                }
                if let Some(parent) = target.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let Ok(blob_id) = uuid_to_bytes(&entry.id) else {
                    return json!({ "success": false, "error": "Identifiant de blob invalide." });
                };
                let blob_path = s.vault_root.join("blobs").join(&entry.id[..2]).join(format!("{}.enc", entry.id));
                let Ok(enc) = fs::read(&blob_path) else {
                    return json!({ "success": false, "error": format!("Blob manquant pour {}", entry.virtual_path) });
                };
                let aad = build_stream_aad(&s.vault_id_bytes, &blob_id, OBJECT_TYPE_PAYLOAD, 1);
                let plain = match decrypt_buffer_stream(&enc, &s.data_key, &aad) {
                    Ok(p) => p,
                    Err(e) => return json!({ "success": false, "error": e }),
                };
                let sha = hex::encode(Sha256::digest(&plain));
                if sha != entry.sha256 {
                    return json!({ "success": false, "error": format!("Vérification SHA-256 échouée sur {}", entry.virtual_path) });
                }
                if let Err(e) = fs::write(&target, &plain) {
                    return json!({ "success": false, "error": e.to_string() });
                }
                total += plain.len() as u64;
                count += 1;
            }
            json!({ "success": true, "mode": mode, "filesExported": count, "totalBytes": total, "destPath": dest_path })
        }
        "archive_portable_vgv" => {
            let final_path = if dest_path.to_lowercase().ends_with(".vgv") {
                PathBuf::from(dest_path)
            } else {
                PathBuf::from(format!("{dest_path}.vgv"))
            };
            if is_path_inside(&final_path, &s.vault_root) {
                return json!({ "success": false, "error": "L'archive .vgv ne peut pas être créée dans le coffre source." });
            }
            if let Some(parent) = final_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            // Format binaire exact Electron vaultStorage.ts
            let files: Vec<_> = collect_encrypted_vault_files(&s.vault_root)
                .into_iter()
                .filter(|(rel, _, _)| rel != "index.enc.bak")
                .collect();
            let tmp_path = PathBuf::from(format!("{}.tmp_{}", final_path.display(), chrono::Utc::now().timestamp_millis()));
            let mut buf = Vec::new();
            buf.extend_from_slice(b"VGV1\0\0\0\0");
            buf.extend_from_slice(&1u32.to_be_bytes());
            buf.extend_from_slice(&(files.len() as u32).to_be_bytes());
            let mut total_bytes = 0u64;
            for (rel, src, _) in &files {
                let Ok(data) = fs::read(src) else {
                    return json!({ "success": false, "error": format!("Lecture impossible : {rel}") });
                };
                let sha = Sha256::digest(&data);
                let rel_b = rel.as_bytes();
                buf.extend_from_slice(&(rel_b.len() as u32).to_be_bytes());
                buf.extend_from_slice(rel_b);
                buf.extend_from_slice(&(data.len() as u64).to_be_bytes());
                buf.extend_from_slice(&sha);
                buf.extend_from_slice(&data);
                total_bytes += data.len() as u64;
            }
            buf.extend_from_slice(b"VGV_END\0");
            if let Err(e) = fs::write(&tmp_path, &buf) {
                return json!({ "success": false, "error": e.to_string() });
            }
            if final_path.exists() {
                let _ = fs::remove_file(&final_path);
            }
            if let Err(e) = fs::rename(&tmp_path, &final_path) {
                let _ = fs::copy(&tmp_path, &final_path);
                let _ = fs::remove_file(&tmp_path);
                if !final_path.exists() {
                    return json!({ "success": false, "error": e.to_string() });
                }
            }
            json!({
                "success": true,
                "mode": mode,
                "filesExported": files.len(),
                "totalBytes": total_bytes,
                "archivePath": final_path.to_string_lossy().to_string()
            })
        }
        _ => json!({ "success": false, "error": format!("Mode d'export inconnu : {mode}") }),
    }
}

pub fn import_archive(archive_path: &str, target_vault_dir: &str) -> Value {
    let arch = Path::new(archive_path);
    if !arch.is_file() {
        return json!({ "success": false, "error": "Archive .vgv introuvable." });
    }
    let target = Path::new(target_vault_dir);
    if target.exists() {
        if let Ok(mut rd) = fs::read_dir(target) {
            if rd.next().is_some() {
                return json!({ "success": false, "error": "Le dossier cible n'est pas vide." });
            }
        }
    } else if let Err(e) = fs::create_dir_all(target) {
        return json!({ "success": false, "error": e.to_string() });
    }

    let Ok(bytes) = fs::read(arch) else {
        return json!({ "success": false, "error": "Impossible de lire l'archive .vgv." });
    };
    if bytes.len() < 16 || &bytes[0..4] != b"VGV1" {
        return json!({ "success": false, "error": "Signature VGV1 invalide dans l'archive." });
    }
    let version = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    if version != 1 {
        return json!({ "success": false, "error": format!("Version d'archive non supportée : {version}") });
    }
    let count = u32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
    let mut off = 16usize;
    let mut extracted = 0usize;
    let mut total_bytes = 0u64;

    for _ in 0..count {
        if off + 4 > bytes.len() {
            return json!({ "success": false, "error": "Archive tronquée (pathLen)." });
        }
        let plen = u32::from_be_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]]) as usize;
        off += 4;
        if off + plen + 40 > bytes.len() {
            return json!({ "success": false, "error": "Archive tronquée (métadonnées)." });
        }
        let Ok(rel) = std::str::from_utf8(&bytes[off..off + plen]) else {
            return json!({ "success": false, "error": "Chemin UTF-8 invalide dans l'archive." });
        };
        off += plen;

        let allowed = rel == "vault.header"
            || rel == "vault.header.bak"
            || rel == "index.enc"
            || (rel.starts_with("blobs/") && rel.ends_with(".enc"));
        if !allowed || rel.contains("..") || rel.starts_with('/') || rel.starts_with('\\') || rel.contains(':') {
            return json!({ "success": false, "error": format!("Composant non autorisé dans l'archive : {rel}") });
        }

        let dsize = u64::from_be_bytes([
            bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3],
            bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7],
        ]) as usize;
        off += 8;
        let expected_sha = &bytes[off..off + 32];
        off += 32;
        if off + dsize > bytes.len() {
            return json!({ "success": false, "error": "Archive tronquée (payload)." });
        }
        let payload = &bytes[off..off + dsize];
        off += dsize;
        let actual_sha = Sha256::digest(payload);
        if actual_sha.as_slice() != expected_sha {
            return json!({ "success": false, "error": format!("Intégrité SHA-256 invalide : {rel}") });
        }

        let out_path = target.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        if let Some(parent) = out_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Err(e) = fs::write(&out_path, payload) {
            return json!({ "success": false, "error": e.to_string() });
        }
        extracted += 1;
        total_bytes += dsize as u64;
    }

    let hdr_bytes = match fs::read(target.join("vault.header")) {
        Ok(b) => b,
        Err(_) => return json!({ "success": false, "error": "Archive corrompue : vault.header absent." }),
    };
    let hdr = match deserialize_header(&hdr_bytes) {
        Ok(h) => h,
        Err(e) => return json!({ "success": false, "error": e }),
    };
    let vid = bytes_to_uuid(&hdr.vault_id);
    let _ = fs::create_dir_all(target.join("staging"));
    let _ = fs::copy(target.join("index.enc"), target.join("index.enc.bak"));
    remember_vault(target_vault_dir, &vid);

    json!({
        "success": true,
        "targetVaultDir": target_vault_dir,
        "vaultId": vid,
        "filesExtracted": extracted,
        "totalBytes": total_bytes,
        "headerValid": true
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vgv1_header_roundtrip() {
        let mut vid = [0u8; 16];
        vid.copy_from_slice(&[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16]);
        let h = VaultHeader {
            format_version: 1,
            vault_id: vid,
            flags: 0x01,
            password_slot: VaultSlot {
                slot_type: SLOT_TYPE_PASSWORD,
                kdf_alg: KDF_ALG_ARGON2ID,
                opslimit: 2,
                memlimit: 64 * 1024 * 1024,
                salt: [7u8; 16],
                aead_alg: AEAD_ALG_XCHACHA20_POLY1305,
                nonce: [9u8; 24],
                wrapped_key: [3u8; 48],
            },
            recovery_slot: None,
        };
        let bytes = serialize_header(&h);
        assert_eq!(bytes.len(), 32 + 99);
        let parsed = deserialize_header(&bytes).unwrap();
        assert_eq!(parsed.vault_id, vid);
        assert_eq!(parsed.password_slot.salt, [7u8; 16]);
    }

    #[test]
    fn secretstream_roundtrip_empty_and_multichunk() {
        let key = [42u8; 32];
        let aad = build_stream_aad(&[1u8; 16], &[2u8; 16], OBJECT_TYPE_PAYLOAD, 1);

        let ct_empty = encrypt_buffer_stream(&[], &key, &aad);
        let pt_empty = decrypt_buffer_stream(&ct_empty, &key, &aad).unwrap();
        assert!(pt_empty.is_empty());

        let data = vec![0xABu8; STREAM_CHUNK_SIZE * 2 + 123];
        let ct = encrypt_buffer_stream(&data, &key, &aad);
        let pt = decrypt_buffer_stream(&ct, &key, &aad).unwrap();
        assert_eq!(pt, data);

        let mut bad_aad = aad;
        bad_aad[0] ^= 1;
        assert!(decrypt_buffer_stream(&ct, &key, &aad).is_ok());
        assert!(decrypt_buffer_stream(&ct, &key, &bad_aad).is_err());
    }

    #[test]
    fn recovery_key_roundtrip() {
        let mut key = [0u8; 32];
        for (i, b) in key.iter_mut().enumerate() {
            *b = i as u8;
        }
        let encoded = encode_recovery_key(&key);
        assert_eq!(encoded.replace('-', "").len(), 56);
        let decoded = decode_recovery_key(&encoded).unwrap();
        assert_eq!(decoded, key);
    }

    #[test]
    fn cross_compat_with_libsodium_vgv1() {
        let mk = [0x11u8; 32];
        let sub = derive_subkey(&mk, 1, b"vgv_meta");
        assert_eq!(
            hex::encode(sub),
            "164b0de1f759506239b62f07b5006ddf3b4be46b7fe8d0bcb2984e2f254941e6",
            "BLAKE2b crypto_kdf_derive_from_key mismatch!"
        );

        let salt = [0x22u8; 16];
        let pwh = derive_argon2id(b"testpass", &salt, 2, 65536 * 1024).unwrap();
        assert_eq!(
            hex::encode(pwh),
            "b345e17e6ec46b1b5694c0da5403fd2a02c38366ecd0603ba5b2a91ef0bfee8f",
            "Argon2id crypto_pwhash mismatch!"
        );

        let header = hex::decode("c68b5d75a697ca25ca3f5af2b27fb38351322a6b59c7648f").unwrap();
        let ct = hex::decode("20f514b90983a66e9131f78e3be658bdda2c53a4c1ae6d4d29903b19557d320d05f51a386f7d8b6d9499c9").unwrap();
        let aad_vec = hex::decode("3333333333333333333333333333333333333333333333333333333333333333333333").unwrap();
        let mut aad = [0u8; 35];
        aad.copy_from_slice(&aad_vec);

        let mut framed = Vec::new();
        framed.extend_from_slice(&header);
        framed.extend_from_slice(&(ct.len() as u32).to_be_bytes());
        framed.extend_from_slice(&ct);

        let pt = decrypt_buffer_stream(&framed, &sub, &aad).expect("libsodium secretstream decrypt failed!");
        assert_eq!(String::from_utf8(pt).unwrap(), "Hello Vanguard Vault VGV1!");
    }

    #[test]
    fn full_vault_lifecycle_and_portable_archive_roundtrip() {
        let base = std::env::temp_dir().join(format!("vg_test_{}", uuid::Uuid::new_v4()));
        let v1 = base.join("vault1");
        let v2 = base.join("vault2");
        let backup = base.join("backup");
        let plain_out = base.join("plain_out");
        let archive = base.join("portable.vgv");
        let sample = base.join("secret.txt");
        let _ = fs::create_dir_all(&base);
        fs::write(&sample, b"Donnees confidentielles Vanguard VGV1").unwrap();

        let cr = create_vault(&v1.to_string_lossy(), "OldPass!123", false);
        assert_eq!(cr["success"], true);

        let op = open_vault(&v1.to_string_lossy(), Some("OldPass!123"), None);
        assert_eq!(op["isOpen"], true);

        let imp = import_files(&[sample.to_string_lossy().to_string()]);
        assert_eq!(imp["success"], true);

        let cp = change_password("NewPass!456");
        assert_eq!(cp["success"], true);

        let rec = configure_recovery("add");
        assert_eq!(rec["success"], true);
        let rec_key = rec["recoveryKeyFormatted"].as_str().unwrap().to_string();

        let ex_bak = export_vault(&backup.to_string_lossy(), "backup_encrypted", true);
        assert_eq!(ex_bak["success"], true);
        let ex_pt = export_vault(&plain_out.to_string_lossy(), "extract_all_plaintext", true);
        assert_eq!(ex_pt["success"], true);
        assert_eq!(fs::read(plain_out.join("secret.txt")).unwrap(), b"Donnees confidentielles Vanguard VGV1");

        let ex_arch = export_vault(&archive.to_string_lossy(), "archive_portable_vgv", true);
        assert_eq!(ex_arch["success"], true);
        assert!(archive.exists());

        // Anti-recursion check
        let bad = export_vault(&v1.join("inside").to_string_lossy(), "backup_encrypted", true);
        assert_eq!(bad["success"], false);

        lock_vault();

        // Old password must fail
        assert_eq!(open_vault(&v1.to_string_lossy(), Some("OldPass!123"), None)["success"], false);
        // Recovery key must work
        assert_eq!(open_vault(&v1.to_string_lossy(), None, Some(&rec_key))["isOpen"], true);
        // Remove recovery key
        assert_eq!(configure_recovery("remove")["success"], true);
        lock_vault();
        assert_eq!(open_vault(&v1.to_string_lossy(), None, Some(&rec_key))["success"], false);

        // Import portable archive into clean folder and unlock with new password
        let imp_arch = import_archive(&archive.to_string_lossy(), &v2.to_string_lossy());
        assert_eq!(imp_arch["success"], true);
        assert_eq!(open_vault(&v2.to_string_lossy(), Some("NewPass!456"), None)["isOpen"], true);
        let extracted = base.join("out.txt");
        let ext = extract_file("secret.txt", &extracted.to_string_lossy());
        assert_eq!(ext["success"], true);
        assert_eq!(ext["sha256Verified"], true);
        assert_eq!(fs::read(&extracted).unwrap(), b"Donnees confidentielles Vanguard VGV1");
        lock_vault();

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn vault_default_path_and_status_shape() {
        let def = get_default_path();
        let p = def["path"].as_str().unwrap_or("");
        assert!(p.to_lowercase().ends_with(r"vanguard-core\vanguardvault"), "Unexpected default path: {p}");
        assert!(def.get("hasVault").is_some());
        assert!(def.get("primaryVaultPath").is_some());
        assert!(def.get("primaryHasVault").is_some());

        let known = get_known_vaults();
        assert!(known.is_array(), "knownVaults must be a raw JSON array");
        for item in known.as_array().unwrap() {
            let ip = item["path"].as_str().unwrap_or("").to_lowercase();
            assert!(!ip.contains("vg_test_"), "test vault leaked into knownVaults: {ip}");
        }

        let st = get_status();
        assert!(st.get("hasRecoverySlot").is_some());
        assert!(st.get("filesCount").is_some());
        assert!(st.get("totalSizeBytes").is_some());
        assert!(st.get("recoveryStatus").is_some());
    }
}
