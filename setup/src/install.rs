//! Writes the release of this medium to the approved disk.
//!
//! `systemd-repart` gives the disk new ids and writes its partition table
//! last. Until then the disk has none, so after a power cut the machine starts
//! from the medium again.
//!
//! When the machine keeps its data, only the other partitions are replaced. The
//! data stays in the table all the time, so this can start again too.
use crate::{
    disks::{Disk, System},
    efi,
    identity::{is_private, Identity, ID, KEY as MACHINE_KEY},
    names,
    plan::{check_operator_keys, refusal, Data, Keep, New, Plan, Refusal},
};
use serde::Deserialize;
use std::{
    ffi::CString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    mem::MaybeUninit,
    os::{
        fd::AsRawFd,
        unix::{
            ffi::OsStrExt,
            fs::{chown, DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        },
    },
    path::{Path, PathBuf},
    process::Command,
};

const WORK: &str = "/run/canaveral-setup";
/// Never inside the directory above, which each installation empties.
const MOUNT: &str = "/run/canaveral-setup-mount";
const KEY: &str = "/run/canaveral-setup/recovery-key";
const DEFINITIONS: &str = "/usr/lib/canaveral-setup/repart.d";
const ENCRYPTED: &str = "/usr/lib/canaveral-setup/encrypted.d";
const PACKS: &str = "/var/lib/canaveral-os/driver-packs";
/// Where Canaveral OS keeps its own files, below the root of the machine.
const STATE: &str = "var/lib/canaveral-os";
const DRIVER_PACKS: &str = "driver-packs";
const OPERATOR_KEYS: &str = "operator-keys";
const CONNECTION_FILE: &str = "connection.json";
/// What a machine that keeps its data can get again.
const SETTINGS: [&str; 4] = [ID, MACHINE_KEY, OPERATOR_KEYS, CONNECTION_FILE];
/// How to mount the data on a disk that can come from anywhere. The last one
/// keeps every path on that disk.
const FOREIGN: &str = "nosuid,nodev,noexec,nosymfollow";
/// What somebody set on the connection screen of this machine, if anything.
const CONNECTION: &str = "/run/canaveral-os/connection.json";

#[derive(Clone, Debug)]
pub enum Trouble {
    /// Nothing was written.
    Refused(Refusal),
    /// The disk may be half written.
    Failed(String),
}

impl<T: Into<String>> From<T> for Trouble {
    fn from(message: T) -> Self {
        Self::Failed(message.into())
    }
}

pub enum Step {
    /// With what the operator recognises the machine by: its name for itself,
    /// and the public half of its key.
    Writing {
        id: String,
        key: String,
    },
    Verifying,
    Finishing,
}

/// A part of a partition table, as systemd-repart reports it.
#[derive(Deserialize)]
struct Made {
    label: String,
    uuid: String,
}

/// Returns a warning when the firmware does not know the new disk.
pub fn install(
    system: &System,
    plan: &Plan,
    disk: &Disk,
    packs: &[String],
    step: &mut dyn FnMut(Step),
) -> Result<Option<String>, Trouble> {
    let release = &plan.release;
    prepare(plan, packs).map_err(|error| format!("could not prepare the files: {error}"))?;
    // That took a while. From here on the disk stays open, so its name cannot
    // go to another disk, and it must still be what was approved.
    let held = system.hold(disk).map_err(|error| changed(disk, &format!(" ({error})")))?;
    let held = held.ok_or_else(|| changed(disk, ""))?;
    let mut repart = Command::new("systemd-repart");
    repart.args(["--dry-run=no", "--seed=random", "--json=short"]).arg(format!("--definitions={DEFINITIONS}"));
    let kept = match &plan.data {
        Data::Keep(keep) => {
            repart.args(["--empty=refuse", "--factory-reset=yes"]);
            Some(Kept::find(disk, keep)?)
        }
        Data::New(new) => {
            // A disk that was blank a moment ago must still be blank.
            repart.arg(if disk.contents.blank { "--empty=require" } else { "--empty=force" });
            if let Some(key) = &new.recovery_key {
                write_key(key)?;
                repart.arg(format!("--definitions={ENCRYPTED}")).arg(format!("--key-file={KEY}")).args(chip());
            }
            None
        }
    };

    let state = Path::new(WORK).join(STATE);
    let (kept, identity) = match kept {
        // A machine that keeps its data stays the same machine.
        Some((kept, identity)) => (Some(kept), identity),
        None => (None, Identity::of(&state).map_err(|error| error.to_string())?),
    };
    for (name, content) in identity.files() {
        private(&state.join(name), &content).map_err(|error| format!("could not prepare the files: {error}"))?;
    }
    step(Step::Writing { id: identity.id.clone(), key: identity.public()? });
    let table = run(repart.arg(format!("/dev/{}", disk.name)))?;
    let made: Vec<Made> =
        serde_json::from_str(&table).map_err(|_| "systemd-repart did not say which partitions it made")?;
    let partition = |label: &str| {
        made.iter()
            .find(|part| part.label == label)
            .map(|part| (part.uuid.clone(), PathBuf::from(format!("/dev/disk/by-partuuid/{}", part.uuid))))
            .ok_or(format!("the disk has no partition {label}"))
    };
    run(Command::new("udevadm").args(["settle", "--timeout=30"]))?;

    step(Step::Verifying);
    let checksums = format!("canaveral-verity_{release}");
    for (source, label) in [
        ("/dev/mapper/root".to_owned(), format!("canaveral_{release}")),
        (format!("/dev/canaveral/{checksums}"), checksums),
    ] {
        if !same(Path::new(&source), &partition(&label)?.1)
            .map_err(|error| format!("could not read back what was written: {error}"))?
        {
            return Err("the disk does not hold what was written to it, so it may be broken".into());
        }
    }

    step(Step::Finishing);
    if let Some(kept) = kept {
        if !held.is_there() {
            return Err("the disk went away".into());
        }
        kept.update(packs, release)?;
    }
    let _ = fs::remove_file(KEY);
    // Last, because without a boot loader the machine starts from the medium.
    let (id, boot) = partition("esp")?;
    let known = with_mounted(&boot, "vfat", "umask=0077", |boot| {
        let install = |more: &[&str]| {
            run(Command::new("bootctl").arg("install").arg(format!("--esp-path={}", boot.display())).args(more))
        };
        install(&["--no-variables"])?;
        // Some firmware refuses to note the disk, and still starts from it.
        Ok(install(&[]))
    })?;
    // SAFETY: this has no arguments and cannot fail.
    unsafe { libc::sync() };
    Ok(known
        .and_then(|_| efi::start_once_from(&id).map_err(|error| error.to_string()))
        .err()
        .map(|error| format!("{error}. If the machine starts from the install medium again, remove the medium.")))
}

fn changed(disk: &Disk, why: &str) -> Trouble {
    Trouble::Refused(refusal(
        "disk_changed",
        format!("The disk {} changed or went away since you looked at it{why}. Look at it again.", disk.id),
    ))
}

/// Binds a key to the security chip of this machine. Register 7 holds the
/// Secure Boot settings and who signed the boot files. The others are zero
/// until somebody adds kernel options, credentials or extensions to the boot
/// files, or until open-state has unlocked the data.
fn chip() -> [String; 2] {
    let zero = "0".repeat(64);
    ["--tpm2-device=auto".into(), format!("--tpm2-pcrs=7:sha256+12:sha256={zero}+13:sha256={zero}+15:sha256={zero}")]
}

/// The data of a machine that gets a new system.
struct Kept {
    partition: PathBuf,
    encrypted: bool,
    /// The list of operators that passed the check, when it stays.
    operators: Option<String>,
}

impl Kept {
    const OPEN: &'static str = "canaveral-kept";

    /// Finds the key that opens the data, and tries the data with it. This only
    /// reads, so that a refusal leaves the disk as it was.
    fn find(disk: &Disk, keep: &Keep) -> Result<(Self, Identity), Trouble> {
        let state = disk.state.as_ref().ok_or("the disk holds no data to keep")?;
        let mut kept =
            Self { partition: Path::new("/dev").join(&state.partition), encrypted: state.encrypted, operators: None };
        if kept.encrypted {
            let mut opens = false;
            for key in &keep.recovery_keys {
                write_key(key)?;
                opens = kept.opened(true, |_| Ok(())).is_ok();
                if opens {
                    break;
                }
            }
            if !opens {
                return Err(Trouble::Refused(refusal(
                    "wrong_recovery_key",
                    "None of the recovery keys opens the data on this disk. Nothing was changed.",
                )));
            }
        }
        // Linux repairs a file system even for somebody who only reads, unless
        // its device cannot be written. An encrypted one already is like that.
        let options = if kept.encrypted { "ro,noload" } else { "ro,noload,loop" };
        let tried = kept.opened(true, |device| {
            with_mounted(device, "ext4", &format!("{FOREIGN},{options}"), |state| {
                kept_identity(state, keep).map_err(|error| error.to_string())
            })
        });
        let (identity, operators) = tried.map_err(|error| {
            Trouble::Refused(refusal(
                "unusable_data",
                format!("The data on this disk cannot be used: {error}. Nothing was changed."),
            ))
        })?;
        kept.operators = operators;
        Ok((kept, identity))
    }

    /// Does something with the device that holds the file system.
    fn opened<T>(&self, read_only: bool, work: impl FnOnce(&Path) -> Result<T, String>) -> Result<T, String> {
        if !self.encrypted {
            return work(&self.partition);
        }
        let options = if read_only { "luks,headless=true,tries=1,read-only" } else { "luks,headless=true,tries=1" };
        run(Command::new("systemd-cryptsetup").args(["attach", Self::OPEN]).arg(&self.partition).args([KEY, options]))?;
        let done = work(&Path::new("/dev/mapper").join(Self::OPEN));
        let closed = run(Command::new("systemd-cryptsetup").args(["detach", Self::OPEN]));
        let done = done?;
        closed.map(|_| done)
    }

    /// The new system needs driver packs of its own release, and the chip of
    /// this machine needs the key, which can be another chip than before.
    fn update(&self, packs: &[String], release: &str) -> Result<(), String> {
        let new = Path::new(WORK).join(STATE);
        self.opened(false, |device| {
            with_mounted(device, "ext4", FOREIGN, |state| {
                give(&new, state, packs, release, self.operators.as_deref())
                    .map_err(|error| format!("could not give the machine its driver packs and settings: {error}"))
            })
        })?;
        if self.encrypted {
            // First on its own. Together with a new key, systemd leaves the key
            // of another chip in place when it is for the same registers.
            run(Command::new("systemd-cryptenroll").arg("--wipe-slot=tpm2").arg(&self.partition))?;
            run(Command::new("systemd-cryptenroll")
                .arg(format!("--unlock-key-file={KEY}"))
                .args(chip())
                .arg(&self.partition))?;
        }
        Ok(())
    }
}

/// Who the machine with this data is, and its list of operators when that
/// stays. It does without new keys for the operator, so nobody else may have
/// been able to add a key to it.
pub(crate) fn kept_identity(state: &Path, keep: &Keep) -> io::Result<(Identity, Option<String>)> {
    let own = own_folder(state)?;
    let list = own.join(OPERATOR_KEYS);
    let mut operators = None;
    if keep.operator_keys.is_empty() && list.exists() {
        operators = usable_list(&list)?;
        if operators.is_none() {
            return Err(io::Error::other(
                "its list of operators is damaged or others could change it, so it needs a new key for direct access",
            ));
        }
    }
    Ok((Identity::of(&own)?, operators))
}

/// This list, when canaverald can use it and nobody else could change it.
fn usable_list(file: &Path) -> io::Result<Option<String>> {
    let list = String::from_utf8_lossy(&fs::read(file)?).into_owned();
    let keys: Vec<_> = list.lines().map(str::to_owned).collect();
    Ok((is_private(file)? && !keys.is_empty() && check_operator_keys(&keys).is_ok()).then_some(list))
}

/// Whether not even root can change or remove this until somebody unlocks it.
fn is_locked(path: &Path) -> io::Result<bool> {
    let name = CString::new(path.as_os_str().as_bytes())?;
    let mut about = MaybeUninit::<libc::statx>::zeroed();
    // SAFETY: the name ends with a zero, and the kernel only fills `about`.
    let about = unsafe {
        if libc::statx(libc::AT_FDCWD, name.as_ptr(), libc::AT_SYMLINK_NOFOLLOW, 0, about.as_mut_ptr()) != 0 {
            return Err(io::Error::last_os_error());
        }
        about.assume_init()
    };
    Ok(about.stx_attributes & (libc::STATX_ATTR_IMMUTABLE | libc::STATX_ATTR_APPEND) as u64 != 0)
}

/// The folder of Canaveral OS in the data of a machine. A disk from elsewhere
/// can hold anything there, such as a link to the files of the medium.
pub(crate) fn own_folder(state: &Path) -> io::Result<PathBuf> {
    let is = |path: &Path, right: fn(&fs::Metadata) -> bool, kind| match fs::symlink_metadata(path) {
        Ok(about) if right(&about) => match is_locked(path)? {
            true => Err(io::Error::other(format!(
                "its {} is locked",
                path.file_name().unwrap_or_default().to_string_lossy()
            ))),
            false => Ok(()),
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(io::Error::other(format!(
            "its {} is not a {kind}",
            path.file_name().unwrap_or_default().to_string_lossy()
        ))),
    };
    let own = state.join("lib/canaveral-os");
    let packs = own.join(DRIVER_PACKS);
    for folder in [state, &state.join("lib"), &own, &packs] {
        is(folder, fs::Metadata::is_dir, "folder")?;
    }
    for file in SETTINGS.map(|name| own.join(name)) {
        for file in [&unfinished(&file), &file] {
            is(file, |about| about.is_file() && about.len() < 1 << 20, "small file")?;
        }
    }
    // The old driver packs have to go, and nobody knows what is in a folder.
    for pack in inside(&packs)? {
        is(&pack, |about| !about.is_dir(), "file")?;
    }
    Ok(own)
}

fn inside(folder: &Path) -> io::Result<Vec<PathBuf>> {
    match fs::read_dir(folder) {
        Ok(entries) => entries.map(|entry| entry.map(|entry| entry.path())).collect(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

/// Replaces the driver packs in `state` by those in `new`, and each setting
/// that `new` has. `operators` is the list that passed the check.
pub(crate) fn give(
    new: &Path,
    state: &Path,
    packs: &[String],
    release: &str,
    operators: Option<&str>,
) -> io::Result<()> {
    let own = own_folder(state)?;
    let folder = own.join(DRIVER_PACKS);
    fs::create_dir_all(&folder)?;
    // A disk from elsewhere can let anybody write here. These get the owner that
    // they have on a new machine.
    let owner = fs::metadata(new)?;
    let owned = |path: &Path, mode| {
        chown(path, Some(owner.uid()), Some(owner.gid()))?;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
    };
    for folder in [state, &state.join("lib"), &own, &folder] {
        owned(folder, 0o755)?;
    }
    for file in inside(&folder)? {
        fs::remove_file(file)?;
    }
    for pack in packs {
        let file = format!("canaveral-{pack}_{release}.raw");
        fs::copy(new.join(DRIVER_PACKS).join(&file), folder.join(&file))?;
    }
    for name in SETTINGS {
        match fs::read_to_string(new.join(name)) {
            Ok(content) => replace(&own.join(name), &content)?,
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            // The check only read the disk. After a power cut that can show an
            // older list than now, when Linux has repaired the file system. If
            // this one is no good, the operators of the older one keep access.
            Err(_) if name == OPERATOR_KEYS && own.join(name).exists() && usable_list(&own.join(name))?.is_none() => {
                match operators {
                    Some(list) => replace(&own.join(name), list)?,
                    None => fs::remove_file(own.join(name))?,
                }
            }
            Err(_) if own.join(name).exists() => owned(&own.join(name), 0o600)?,
            Err(_) => {}
        }
    }
    Ok(())
}

/// The name of a file until all of it is on the disk.
fn unfinished(path: &Path) -> PathBuf {
    path.with_extension("new")
}

/// After a power cut there is the old file or the new one, and never none.
fn replace(path: &Path, content: &str) -> io::Result<()> {
    let new = unfinished(path);
    match fs::remove_file(&new) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    private(&new, content)?;
    File::open(&new)?.sync_all()?;
    fs::rename(&new, path)
}

fn write_key(key: &str) -> Result<(), String> {
    let _ = fs::remove_file(KEY);
    private(Path::new(KEY), key).map_err(|error| format!("could not prepare the recovery key: {error}"))
}

fn with_mounted<T>(
    device: &Path,
    kind: &str,
    options: &str,
    work: impl FnOnce(&Path) -> Result<T, String>,
) -> Result<T, String> {
    fs::create_dir_all(MOUNT).map_err(|error| error.to_string())?;
    run(Command::new("mount").args(["-t", kind, "-o", options]).arg(device).arg(MOUNT))?;
    let done = work(Path::new(MOUNT));
    let unmounted = run(Command::new("umount").arg(MOUNT));
    let done = done?;
    unmounted.map(|_| done)
}

fn prepare(plan: &Plan, packs: &[String]) -> io::Result<()> {
    let work = Path::new(WORK);
    match fs::remove_dir_all(work) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    fs::DirBuilder::new().mode(0o700).create(work)?;

    let release = &plan.release;
    let images = work.join("boot/EFI/Linux");
    fs::create_dir_all(&images)?;
    let file = names("/efi/EFI/Linux")
        .into_iter()
        .find(|name| name == &format!("canaveral_{release}.efi"))
        .ok_or_else(|| io::Error::other("the medium has no boot file for its release"))?;
    fs::copy(Path::new("/efi/EFI/Linux").join(&file), images.join(&file))?;

    let state = work.join(STATE);
    let folder = state.join(DRIVER_PACKS);
    fs::create_dir_all(&folder)?;
    for pack in packs {
        let file = format!("canaveral-{pack}_{release}.raw");
        fs::copy(Path::new(PACKS).join(&file), folder.join(&file))?;
    }
    let operator_keys = match &plan.data {
        Data::New(new) => {
            start_with(new, &state)?;
            &new.operator_keys
        }
        Data::Keep(keep) => &keep.operator_keys,
    };
    if !operator_keys.is_empty() {
        private(&state.join(OPERATOR_KEYS), &format!("{}\n", operator_keys.join("\n")))?;
    }
    match fs::read_to_string(CONNECTION) {
        // The machine needs it again to reach its cluster.
        Ok(connection) => private(&state.join(CONNECTION_FILE), &connection)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    Ok(())
}

fn start_with(new: &New, state: &Path) -> io::Result<()> {
    private(&state.join("name"), &format!("{}\n", new.name))?;
    if let Some(track) = new.track {
        private(&state.join("update.conf"), &format!("track={}\n", track.name()))?;
    }
    if let Some(code) = &new.join {
        let join = state.join("join");
        fs::DirBuilder::new().mode(0o700).create(&join)?;
        private(&join.join("code"), code)?;
        private(&join.join("name"), &format!("{}\n", new.name))?;
    }
    Ok(())
}

fn private(path: &Path, content: &str) -> io::Result<()> {
    OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?.write_all(content.as_bytes())
}

/// Compares a partition with its copy, read from the disk and not from memory.
fn same(source: &Path, copy: &Path) -> io::Result<bool> {
    let (mut source, mut copy) = (File::open(source)?, File::open(copy)?);
    // SAFETY: both numbers belong to open files, and this only drops a cache.
    unsafe { libc::posix_fadvise(copy.as_raw_fd(), 0, 0, libc::POSIX_FADV_DONTNEED) };
    let (mut left, mut right) = (vec![0; 4 << 20], vec![0; 4 << 20]);
    loop {
        let size = source.read(&mut left)?;
        if size == 0 {
            return Ok(true);
        }
        copy.read_exact(&mut right[..size])?;
        if left[..size] != right[..size] {
            return Ok(false);
        }
    }
}

/// Runs a program, and returns its output or the end of what it complained.
fn run(command: &mut Command) -> Result<String, String> {
    let name = command.get_program().to_string_lossy().into_owned();
    let output = command.output().map_err(|error| format!("{name} did not start: {error}"))?;
    let complaint = String::from_utf8_lossy(&output.stderr);
    eprint!("{complaint}");
    if !output.status.success() {
        let lines: Vec<_> = complaint.lines().rev().take(3).collect();
        let lines: Vec<_> = lines.into_iter().rev().collect();
        return Err(format!("{name} failed: {}", lines.join(" / ")));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}
