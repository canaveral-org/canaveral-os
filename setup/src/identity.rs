//! How an operator recognises this machine later, without its cluster.
use crate::{keys, link::public_of};
use std::{fs, io, os::unix::fs::MetadataExt, path::Path};

pub(crate) const ID: &str = "machine-id";
/// The private key, as the 64 digits of its seed. Only the machine has it.
pub(crate) const KEY: &str = "machine-key";

pub struct Identity {
    pub id: String,
    key: String,
}

/// Whether only root could read and change this file, as on a machine that we
/// installed. Without that, somebody else can know the key or have chosen it. A
/// file that is not there has nothing to hide.
pub(crate) fn is_private(file: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(file) {
        // SAFETY: this only returns a number.
        Ok(about) => Ok(about.is_file()
            && about.uid() == unsafe { libc::geteuid() }
            && about.mode() & 0o077 == 0
            && about.nlink() == 1),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(true),
        Err(error) => Err(error),
    }
}

impl Identity {
    /// Takes what is in this folder, and makes what is missing or damaged. It
    /// also makes a new key when others could read or change the old one.
    pub fn of(folder: &Path) -> io::Result<Self> {
        let read = |name| match fs::read(folder.join(name)) {
            Ok(bytes) => Ok(String::from_utf8(bytes).unwrap_or_default().trim_end().to_owned()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(String::new()),
            Err(error) => Err(error),
        };
        let (mut id, mut key) = (read(ID)?, read(KEY)?);
        if !keys::is_id(&id) {
            id = keys::hex(&keys::random::<16>());
        }
        if !is_private(&folder.join(KEY))? || keys::from_hex(&key).is_none_or(|seed| keys::hex(&seed) != key) {
            key = keys::hex(&keys::random::<32>());
        }
        Ok(Self { id, key })
    }

    /// The public half of its key.
    pub fn public(&self) -> Result<String, String> {
        public_of(&self.key)
    }

    pub(crate) fn files(&self) -> [(&'static str, String); 2] {
        [(ID, format!("{}\n", self.id)), (KEY, format!("{}\n", self.key))]
    }
}
