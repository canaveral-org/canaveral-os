//! What the operator approved, and whether that still fits this machine.
use crate::{disks::Disk, machine::Machine};
use serde::{Deserialize, Serialize};

/// Everything the operator saw when they said yes. It has no `Debug`, because
/// the join code must not reach a log.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Plan {
    /// The start of the machine that the operator looked at.
    pub start: String,
    pub machine: String,
    pub disk: Target,
    /// The release on the medium.
    pub release: String,
    pub data: Data,
}

/// What happens to the data of the machine.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Data {
    New(New),
    Keep(Keep),
}

/// The machine starts with nothing but this.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct New {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join: Option<String>,
    /// Lines for the file with the keys that may reach this machine directly.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub operator_keys: Vec<String>,
    /// Opens the encrypted data when the security chip does not. A machine with
    /// a chip needs one, and one without a chip cannot use it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_key: Option<String>,
    /// Where updates come from. Without it the machine looks for none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub track: Option<Track>,
}

/// Only the system is replaced.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Keep {
    /// The same lines as for a new machine. They replace the ones that are
    /// there, and none leaves those as they are.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub operator_keys: Vec<String>,
    /// The operator may not know which of their keys belongs to this disk.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recovery_keys: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Track {
    Dev,
    Nightly,
    Stable,
}

impl Track {
    pub fn name(self) -> &'static str {
        match self {
            Self::Dev => "dev",
            Self::Nightly => "nightly",
            Self::Stable => "stable",
        }
    }
}

/// 256 bits, in the letters that systemd uses for a recovery key.
fn is_recovery_key(text: &str) -> bool {
    let groups: Vec<_> = text.split('-').collect();
    groups.len() == 8
        && groups.iter().all(|group| group.len() == 8 && group.bytes().all(|byte| b"cbdefghijklnrtuv".contains(&byte)))
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    pub id: String,
    pub bytes: u64,
    pub contents: String,
    /// The operator agreed to lose what is on it. Not needed for a blank one.
    pub erase: bool,
}

/// Why nothing was written.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Refusal {
    pub code: String,
    pub message: String,
}

pub fn refusal(code: &str, message: impl Into<String>) -> Refusal {
    Refusal { code: code.into(), message: message.into() }
}

impl Plan {
    /// Finds the approved disk, or says what is different now.
    pub fn check<'a>(
        &self,
        start: &str,
        release: &str,
        machine: &Machine,
        disks: &'a [Disk],
    ) -> Result<&'a Disk, Refusal> {
        if self.start != start {
            return Err(refusal("restarted", "The machine started again since you looked at it. Look at it again."));
        }
        if self.machine != machine.identity() {
            return Err(refusal(
                "machine_changed",
                "This is not the machine that you approved, or its network ports changed.",
            ));
        }
        if self.release != release {
            return Err(refusal("other_release", format!("The install medium holds release {release}.")));
        }
        if !machine.uefi {
            return Err(refusal("no_uefi", "The machine started in BIOS mode. Turn on UEFI in its firmware settings."));
        }
        let mut found = disks.iter().filter(|disk| !self.disk.id.is_empty() && disk.id == self.disk.id);
        let (Some(disk), None) = (found.next(), found.next()) else {
            return Err(refusal(
                "disk_missing",
                "The disk that you chose is not there any more, or two disks have its serial number.",
            ));
        };
        if let Some(reason) = &disk.refused {
            return Err(refusal("disk_refused", format!("The disk {} cannot be used: {reason}.", disk.id)));
        }
        if disk.bytes != self.disk.bytes || disk.contents.digest != self.disk.contents {
            return Err(refusal(
                "disk_changed",
                format!("The disk {} changed since you looked at it. Look at it again.", disk.id),
            ));
        }
        match &self.data {
            Data::New(new) => {
                if !disk.contents.blank && !self.disk.erase {
                    return Err(refusal(
                        "not_erased",
                        format!("The disk {} is not empty, and you did not agree to erase it.", disk.id),
                    ));
                }
                new.check(machine)?;
            }
            Data::Keep(keep) => keep.check(machine, disk, self.disk.erase)?,
        }
        Ok(disk)
    }
}

/// These end up in files that other programs read line by line.
fn is_word(text: &str, longest: usize) -> bool {
    (1..=longest).contains(&text.len())
        && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

/// 32 bytes in base64. That is 43 characters and one `=`, and the last
/// character has two bits too many. canaverald refuses the whole list when they
/// are not zero, and then nobody reaches the machine.
fn is_public_key(text: &str) -> bool {
    text.len() == 44
        && text.strip_suffix('=').is_some_and(|key| {
            key.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"+/".contains(&byte))
                && key.ends_with(|last| "AEIMQUYcgkosw048".contains(last))
        })
}

pub(crate) fn check_operator_keys(lines: &[String]) -> Result<(), Refusal> {
    let key = |line: &String| {
        let parts: Vec<_> = line.split(' ').collect();
        matches!(parts[..], ["ed25519", key, label] if is_public_key(key) && is_word(label, 64))
    };
    if lines.len() > 16 || !lines.iter().all(key) {
        return Err(refusal("bad_operator_key", "A key for direct access is not valid."));
    }
    Ok(())
}

impl Keep {
    fn check(&self, machine: &Machine, disk: &Disk, erase: bool) -> Result<(), Refusal> {
        let Some(state) = disk.state.as_ref().filter(|_| !erase) else {
            return Err(refusal(
                "nothing_to_keep",
                format!("The disk {} does not hold a Canaveral OS machine.", disk.id),
            ));
        };
        check_operator_keys(&self.operator_keys)?;
        if self.recovery_keys.len() > 8 || !self.recovery_keys.iter().all(|key| is_recovery_key(key)) {
            return Err(refusal("bad_recovery_key", "This is not a recovery key."));
        }
        if state.encrypted && self.recovery_keys.is_empty() {
            return Err(refusal(
                "no_recovery_key",
                "The data on this disk is encrypted, so this needs its recovery key.",
            ));
        }
        if state.encrypted && !machine.tpm {
            return Err(refusal(
                "no_tpm",
                "The data on this disk is encrypted, and this machine has no security chip (TPM 2.0) to unlock it.",
            ));
        }
        Ok(())
    }
}

impl New {
    fn check(&self, machine: &Machine) -> Result<(), Refusal> {
        if !is_word(&self.name, 63) || !self.name.as_bytes()[0].is_ascii_alphanumeric() {
            return Err(refusal(
                "bad_name",
                "A name has 1 to 63 letters, digits, dots, dashes or underscores, and starts with a letter or digit.",
            ));
        }
        if let Some(code) = &self.join {
            let data = code.strip_prefix("cnv1.").unwrap_or_default();
            if data.is_empty() || !data.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte)) {
                return Err(refusal("bad_join_code", "This is not a join code."));
            }
        }
        check_operator_keys(&self.operator_keys)?;
        match &self.recovery_key {
            Some(_) if !machine.tpm => {
                Err(refusal("no_tpm", "This machine has no security chip (TPM 2.0), so its data cannot be encrypted."))
            }
            Some(key) if !is_recovery_key(key) => Err(refusal("bad_recovery_key", "This is not a recovery key.")),
            None if machine.tpm => Err(refusal(
                "no_recovery_key",
                "This machine has a security chip, so its data gets encrypted. That needs a recovery key.",
            )),
            _ => Ok(()),
        }?;
        Ok(())
    }
}
