//! The disks of this machine: how to tell them apart, what is on them, and
//! which ones must never be written.
use crate::{keys, link_name, names, text};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

/// Room for the boot partition, two system slots and 1 GB of state.
pub const SMALLEST: u64 = 6 << 30;
/// A partition table sits in the first and the last MiB of a disk.
const EDGE: u64 = 1 << 20;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Disk {
    /// From the hardware, so that it stays the same after a restart.
    pub id: String,
    /// The name in this start only. Never use it to choose a disk.
    pub name: String,
    pub model: String,
    pub bytes: u64,
    pub connection: String,
    pub contents: Contents,
    /// The data of the Canaveral OS machine that this disk holds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<State>,
    /// Why this disk cannot be chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    /// The name of the partition in this start only.
    pub partition: String,
    pub encrypted: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Contents {
    pub blank: bool,
    /// Changes when somebody partitions or erases the disk.
    pub digest: String,
    /// What the whole disk is, when it has no partitions.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub filesystem: String,
    pub partitions: Vec<Partition>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Partition {
    pub name: String,
    pub bytes: u64,
    pub filesystem: String,
}

/// Where the kernel and udev describe the disks. Tests use a copy.
pub struct System {
    root: PathBuf,
}

impl Default for System {
    fn default() -> Self {
        Self { root: "/".into() }
    }
}

impl System {
    #[cfg(test)]
    pub fn at(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn path(&self, path: &str) -> PathBuf {
        self.root.join(path)
    }

    /// What udev found out about a block device.
    fn properties(&self, device: &Path) -> BTreeMap<String, String> {
        let number = text(device.join("dev"));
        fs::read(self.path(&format!("run/udev/data/b{number}")))
            .map(|data| {
                String::from_utf8_lossy(&data)
                    .lines()
                    .filter_map(|line| line.strip_prefix("E:")?.split_once('='))
                    .map(|(name, value)| (name.to_owned(), printable(value)))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The disks below a block device: itself, the disk of a partition, or
    /// everything that a mapped device is made of.
    fn below(&self, number: &str, found: &mut BTreeSet<String>) {
        let Ok(device) = self.path(&format!("sys/dev/block/{number}")).canonicalize() else {
            return;
        };
        let parts = names(device.join("slaves"));
        if !parts.is_empty() {
            for part in parts {
                self.below(&text(device.join("slaves").join(part).join("dev")), found);
            }
        } else if device.join("partition").exists() {
            found.extend(device.parent().and_then(Path::file_name).map(|name| name.to_string_lossy().into_owned()));
        } else {
            found.extend(device.file_name().map(|name| name.to_string_lossy().into_owned()));
        }
    }

    /// The disks that hold a mounted file system or swap space.
    fn in_use(&self) -> io::Result<BTreeSet<String>> {
        let mut found = BTreeSet::new();
        // Without this list no disk is safe to write.
        for line in fs::read_to_string(self.path("proc/self/mountinfo"))?.lines() {
            if let Some(number) = line.split(' ').nth(2) {
                self.below(number, &mut found);
            }
        }
        for line in fs::read_to_string(self.path("proc/swaps"))?.lines().skip(1) {
            if let Some(name) = line.split_whitespace().next().and_then(|path| path.strip_prefix("/dev/")) {
                self.below(&text(self.path(&format!("sys/class/block/{name}/dev"))), &mut found);
            }
        }
        Ok(found)
    }

    /// The disk that this system started from.
    fn medium(&self) -> io::Result<BTreeSet<String>> {
        let mut found = BTreeSet::new();
        for line in fs::read_to_string(self.path("proc/self/mountinfo"))?.lines() {
            let mut fields = line.split(' ').skip(2);
            if let (Some(number), Some(_), Some("/")) = (fields.next(), fields.next(), fields.next()) {
                self.below(number, &mut found);
            }
        }
        if found.is_empty() {
            return Err(io::Error::other("cannot tell which disk is the install medium"));
        }
        Ok(found)
    }

    /// All disks, with a reason for each one that cannot be chosen.
    pub fn disks(&self) -> io::Result<Vec<Disk>> {
        let (medium, in_use) = (self.medium()?, self.in_use()?);
        let mut disks = Vec::new();
        for name in names(self.path("sys/block")) {
            let device = self.path(&format!("sys/block/{name}"));
            let bytes = text(device.join("size")).parse::<u64>().unwrap_or(0) * 512;
            let skipped = ["loop", "ram", "zram", "dm-", "md", "sr", "fd", "nbd"];
            if bytes == 0
                || skipped.iter().any(|kind| name.starts_with(kind))
                || (name.starts_with("mmcblk") && (name.contains("boot") || name.contains("rpmb")))
            {
                continue;
            }
            let about = self.properties(&device);
            let property = |name: &str| about.get(name).cloned().unwrap_or_default();
            let id = property("ID_SERIAL");
            let model = match property("ID_MODEL") {
                model if model.is_empty() => text(device.join("device/model")),
                model => model.replace('_', " "),
            };
            let held = names(self.path("sys/class/block")).iter().any(|part| {
                (part == &name || self.path(&format!("sys/block/{name}/{part}")).exists())
                    && !names(self.path(&format!("sys/class/block/{part}/holders"))).is_empty()
            });
            let (contents, unreadable) = match self.contents(&name, bytes, &about) {
                Ok(contents) => (contents, None),
                Err(error) => (Contents::default(), Some(format!("it cannot be read: {error}"))),
            };
            let refused = if medium.contains(&name) {
                Some("this machine started from it".to_owned())
            } else if in_use.contains(&name) || held {
                Some("it is in use".to_owned())
            } else if text(device.join("ro")) != "0" {
                Some("it is write-protected".to_owned())
            } else if bytes < SMALLEST {
                Some(format!("it is smaller than {} GB", SMALLEST >> 30))
            } else if id.is_empty() {
                Some("it has no serial number, so it could be mistaken for another disk".to_owned())
            } else {
                unreadable
            };
            disks.push(Disk {
                state: self.state(&name),
                id,
                model,
                bytes,
                connection: connection(&name, &property("ID_BUS")),
                name,
                contents,
                refused,
            });
        }
        for index in 0..disks.len() {
            let id = disks[index].id.clone();
            if !id.is_empty() && disks.iter().filter(|disk| disk.id == id).count() > 1 {
                disks[index].refused.get_or_insert("another disk has the same serial number".to_owned());
            }
        }
        Ok(disks)
    }

    /// Only a disk with nothing but the partitions of Canaveral OS counts, so
    /// that replacing the system cannot touch anything else. An installation
    /// that was cut off can have left only the data.
    fn state(&self, disk: &str) -> Option<State> {
        let mut state = None;
        for part in names(self.path(&format!("sys/block/{disk}"))) {
            let device = self.path(&format!("sys/block/{disk}/{part}"));
            if !device.join("partition").exists() {
                continue;
            }
            let about = self.properties(&device);
            let property = |name: &str| about.get(name).map(String::as_str).unwrap_or_default();
            match property("ID_PART_ENTRY_NAME") {
                "canaveral-var" if state.is_none() => {
                    let encrypted = match property("ID_FS_TYPE") {
                        "crypto_LUKS" => true,
                        "ext4" => false,
                        _ => return None,
                    };
                    state = Some(State { partition: part, encrypted });
                }
                "esp" | "_empty" => {}
                name if name.starts_with("canaveral_") || name.starts_with("canaveral-verity_") => {}
                _ => return None,
            }
        }
        state
    }

    fn contents(&self, name: &str, bytes: u64, about: &BTreeMap<String, String>) -> io::Result<Contents> {
        let mut disk = File::open(self.path(&format!("dev/{name}")))?;
        let edge = EDGE.min(bytes);
        let mut edges = vec![0; 2 * edge as usize];
        disk.read_exact(&mut edges[..edge as usize])?;
        disk.seek(SeekFrom::Start(bytes - edge))?;
        disk.read_exact(&mut edges[edge as usize..])?;
        let empty = edges.iter().all(|&byte| byte == 0);
        edges.extend(bytes.to_le_bytes());

        let device = self.path(&format!("sys/block/{name}"));
        let mut partitions: Vec<(u32, Partition)> = names(&device)
            .into_iter()
            .filter(|part| part.starts_with(name))
            .filter_map(|part| {
                let part = device.join(part);
                let number = text(part.join("partition")).parse().ok()?;
                let about = self.properties(&part);
                let property = |name: &str| about.get(name).cloned().unwrap_or_default();
                let name = match property("ID_PART_ENTRY_NAME") {
                    name if name.is_empty() => property("ID_FS_LABEL"),
                    name => name,
                };
                let bytes = text(part.join("size")).parse::<u64>().unwrap_or(0) * 512;
                Some((number, Partition { name, bytes, filesystem: property("ID_FS_TYPE") }))
            })
            .collect();
        partitions.sort_by_key(|(number, _)| *number);
        let filesystem = about.get("ID_FS_TYPE").cloned().unwrap_or_default();
        Ok(Contents {
            blank: empty && partitions.is_empty() && filesystem.is_empty(),
            digest: keys::digest(&edges),
            filesystem,
            partitions: partitions.into_iter().map(|(_, partition)| partition).collect(),
        })
    }
}

fn connection(name: &str, bus: &str) -> String {
    match bus {
        "usb" => "USB",
        "ata" => "SATA",
        _ if name.starts_with("nvme") => "NVMe",
        _ if name.starts_with("mmcblk") => "SD or eMMC",
        _ if name.starts_with("vd") => "virtual",
        "scsi" => "SCSI",
        _ => "other",
    }
    .to_owned()
}

/// udev writes a space and other special bytes as `\x20`. A disk chooses its
/// own names, so nothing may reach a terminal as a control character.
fn printable(value: &str) -> String {
    let mut bytes = Vec::new();
    let mut rest = value.as_bytes();
    while let Some((&byte, after)) = rest.split_first() {
        let escaped = (byte == b'\\' && after.first() == Some(&b'x'))
            .then(|| std::str::from_utf8(after.get(1..3)?).ok())
            .flatten()
            .and_then(|digits| u8::from_str_radix(digits, 16).ok());
        bytes.push(escaped.unwrap_or(byte));
        rest = if escaped.is_some() { &after[3..] } else { after };
    }
    String::from_utf8_lossy(&bytes).trim().chars().filter(|c| !c.is_control()).collect()
}

/// The name of the driver that runs a device.
pub(crate) fn driver(device: &Path) -> String {
    link_name(device.join("driver/module"))
}
