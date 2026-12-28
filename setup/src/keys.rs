//! Ed25519 keys as the TLS library wants them, and as hexadecimal text.
use ring::{digest, rand::SecureRandom};
use serde::{Deserialize, Serialize};

const PUBLIC: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
const PRIVATE: [u8; 16] =
    [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];

/// What the CLI wrote on this medium. Neither key opens a cluster: one shows
/// who may give orders, the other shows that the machine started from this
/// medium.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Medium {
    pub version: u32,
    pub id: String,
    /// Public key of the operator who made the medium.
    pub operator: String,
    /// Private key of the medium.
    pub key: String,
}

impl Medium {
    pub const PARTITION: &'static str = "/dev/canaveral/canaveral-medium";

    /// Reads the partition for it, which is zero from the end of the text on.
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let end = bytes.iter().position(|&byte| byte == 0).unwrap_or(bytes.len());
        if end == 0 {
            return Err("this medium was not prepared with the canaveral command".into());
        }
        let medium: Self =
            serde_json::from_slice(&bytes[..end]).map_err(|_| "the settings of this medium cannot be read")?;
        if medium.version != 1 {
            return Err("this medium was prepared by a newer canaveral command".into());
        }
        if !is_id(&medium.id) || from_hex(&medium.operator).is_none() || from_hex(&medium.key).is_none() {
            return Err("the settings of this medium are damaged".into());
        }
        Ok(medium)
    }
}

/// 32 lowercase hexadecimal digits.
pub fn is_id(text: &str) -> bool {
    text.len() == 32 && text.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn public_der(key: &[u8; 32]) -> Vec<u8> {
    [&PUBLIC[..], key].concat()
}

pub fn private_der(seed: &[u8; 32]) -> Vec<u8> {
    [&PRIVATE[..], seed].concat()
}

pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    ring::rand::SystemRandom::new().fill(&mut bytes).expect("the system has random numbers");
    bytes
}

pub fn digest(bytes: &[u8]) -> String {
    hex(digest::digest(&digest::SHA256, bytes).as_ref())
}

const DIGITS: &[u8; 16] = b"0123456789abcdef";

pub fn hex(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        text.push(char::from(DIGITS[usize::from(byte >> 4)]));
        text.push(char::from(DIGITS[usize::from(byte & 15)]));
    }
    text
}

pub fn from_hex(text: &str) -> Option<[u8; 32]> {
    let digits = text.as_bytes();
    if digits.len() != 64 || !digits.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    let mut bytes = [0; 32];
    for (byte, pair) in bytes.iter_mut().zip(digits.chunks(2)) {
        *byte = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
    }
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_medium_is_read_up_to_the_zeros_that_fill_its_partition() {
        let key = "ab".repeat(32);
        let id = "0".repeat(32);
        let text = format!(r#"{{"version":1,"id":"{id}","operator":"{key}","key":"{key}"}}"#);
        let mut bytes = text.clone().into_bytes();
        bytes.resize(4096, 0);
        assert_eq!(Medium::parse(&bytes).ok().unwrap().id, id);

        for (bytes, problem) in [
            (vec![0; 4096], "was not prepared"),
            (b"{\"version\":1".to_vec(), "cannot be read"),
            (text.replace("\"version\":1", "\"version\":2").into_bytes(), "newer"),
            (text.replace(&key, "ab").into_bytes(), "damaged"),
            (text.replace(&id, "../..").into_bytes(), "damaged"),
        ] {
            let error = Medium::parse(&bytes).err().unwrap();
            assert!(error.contains(problem), "{error}");
        }
    }
}
