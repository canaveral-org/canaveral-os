//! The program on the install medium of Canaveral OS.
//!
//! A machine that starts from the medium does nothing by itself. It waits for
//! the operator who made the medium, says what it is and which disks it has,
//! and installs only what that operator approved for this start, this machine
//! and this disk.
pub mod disks;
pub mod efi;
pub mod find;
pub mod identity;
pub mod install;
pub mod keys;
pub mod link;
pub mod machine;
pub mod plan;
pub mod serve;

use std::{fs, path::Path};

/// The content of a small text file without surrounding space, or nothing.
pub(crate) fn text(path: impl AsRef<Path>) -> String {
    fs::read(path)
        .map(|bytes| {
            String::from_utf8_lossy(&bytes)
                .trim_matches(|c: char| c.is_whitespace() || c == '\0')
                .chars()
                .filter(|c| !c.is_control())
                .collect()
        })
        .unwrap_or_default()
}

/// The last part of the path that a link points to, or nothing.
pub(crate) fn link_name(path: impl AsRef<Path>) -> String {
    fs::read_link(path)
        .ok()
        .and_then(|target| Some(target.file_name()?.to_string_lossy().into_owned()))
        .unwrap_or_default()
}

/// The names in a directory, in order. A missing directory has none.
pub(crate) fn names(path: impl AsRef<Path>) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[cfg(test)]
mod tests;
