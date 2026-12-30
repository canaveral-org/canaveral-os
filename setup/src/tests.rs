//! A made-up machine, described by files as the kernel and udev do it.
use crate::{
    disks::{Disk, System},
    identity::Identity,
    install::{give, kept_identity, own_folder, Step, Trouble},
    keys::{hex, random, Medium},
    link::{client, connect, public_of, ClientLink},
    machine::Machine,
    plan::{Data, Keep, New, Plan, Target},
    serve::{Description, Host, Progress, Reply, Request, Setup, Stage, MOST_STRANGERS},
};
use std::{
    fs, io,
    net::{SocketAddr, TcpListener, TcpStream},
    os::unix::fs::{symlink, PermissionsExt},
    path::Path,
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use tempfile::TempDir;

const SIZE: u64 = 20 << 30;

struct Fake(TempDir);

impl Fake {
    /// A machine that started from the USB stick sda and has the disk nvme0n1.
    fn new() -> Self {
        let fake = Self(tempfile::tempdir().unwrap());
        fake.disk("sda", "8:0", 32 << 30, "E:ID_SERIAL=stick_1\nE:ID_BUS=usb\n");
        fake.partition("sda", "sda1", "8:1", 1, "system");
        fake.disk("nvme0n1", "259:0", SIZE, "E:ID_SERIAL=DISK_1\nE:ID_MODEL=Fast_Disk\n");
        fake.write(
            "proc/self/mountinfo",
            "22 1 8:1 / / ro shared:1 - erofs /dev/root ro\n24 22 0:5 / /dev rw - devtmpfs dev rw\n",
        );
        fake.write("proc/swaps", "Filename Type Size Used Priority\n");
        fake.write("proc/meminfo", "MemTotal:        2048 kB\n");
        fake.write("sys/class/dmi/id/product_uuid", "11111111-2222-3333-4444-555555555555\n");
        fake.write("sys/firmware/efi/runtime", "");
        fake
    }

    fn write(&self, path: &str, content: &str) {
        let path = self.0.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn link(&self, path: &str, target: &str) {
        let path = self.0.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let _ = fs::remove_file(&path);
        symlink(self.0.path().join(target), path).unwrap();
    }

    fn device(&self, name: &str, directory: &str, number: &str, bytes: u64, udev: &str) {
        self.write(&format!("{directory}/dev"), number);
        self.write(&format!("{directory}/size"), &(bytes / 512).to_string());
        self.write(&format!("run/udev/data/b{number}"), udev);
        self.link(&format!("sys/class/block/{name}"), directory);
        self.link(&format!("sys/dev/block/{number}"), directory);
    }

    fn disk(&self, name: &str, number: &str, bytes: u64, udev: &str) {
        let directory = format!("sys/block/{name}");
        self.device(name, &directory, number, bytes, udev);
        self.write(&format!("{directory}/ro"), "0\n");
        self.write(&format!("{directory}/diskseq"), &format!("{}\n", number.replace(':', "")));
        self.write(&format!("dev/{name}"), "");
        fs::File::options().write(true).open(self.0.path().join("dev").join(name)).unwrap().set_len(bytes).unwrap();
    }

    fn partition(&self, disk: &str, name: &str, number: &str, index: u32, label: &str) {
        let directory = format!("sys/block/{disk}/{name}");
        self.device(name, &directory, number, 1 << 30, &format!("E:ID_PART_ENTRY_NAME={label}\nE:ID_FS_TYPE=ext4\n"));
        self.write(&format!("{directory}/partition"), &index.to_string());
    }

    fn system(&self) -> System {
        System::at(self.0.path())
    }

    fn refused(&self, name: &str) -> Option<String> {
        self.system().disks().unwrap().into_iter().find(|disk| disk.name == name).unwrap().refused
    }
}

#[test]
fn describes_a_disk_by_what_its_hardware_says() {
    let fake = Fake::new();
    let disks = fake.system().disks().unwrap();
    assert_eq!(disks.len(), 2);
    let disk = &disks[0];
    assert_eq!((disk.id.as_str(), disk.model.as_str(), disk.bytes), ("DISK_1", "Fast Disk", SIZE));
    assert_eq!((disk.connection.as_str(), &disk.refused), ("NVMe", &None));
    assert!(disk.contents.blank);

    // A partition, or a table in the last sectors only, makes it no longer blank.
    fake.partition("nvme0n1", "nvme0n1p2", "259:2", 2, r"My\x20files\x1b[31m");
    let contents = fake.system().disks().unwrap()[0].contents.clone();
    assert!(!contents.blank);
    assert_eq!(contents.partitions[0].name, "My files[31m");
    let digest = contents.digest;
    use std::os::unix::fs::FileExt;
    let device = fs::File::options().write(true).open(fake.0.path().join("dev/nvme0n1")).unwrap();
    device.write_all_at(b"EFI PART", SIZE - 512).unwrap();
    assert_ne!(fake.system().disks().unwrap()[0].contents.digest, digest);
}

#[test]
fn a_disk_without_a_partition_table_can_still_be_full() {
    use std::os::unix::fs::FileExt;
    let fake = Fake::new();
    let path = fake.0.path().join("dev/nvme0n1");
    // Where the first partition was, and data in the middle.
    for (start, length) in [((1 << 20) + 1024, 1), (SIZE / 2, 200 << 20)] {
        let device = fs::File::options().write(true).open(&path).unwrap();
        device.set_len(0).unwrap();
        device.set_len(SIZE).unwrap();
        assert!(fake.system().disks().unwrap()[0].contents.blank);
        for at in (start..start + length).step_by(32 << 10) {
            device.write_all_at(b"x", at).unwrap();
        }
        assert!(!fake.system().disks().unwrap()[0].contents.blank);
    }
}

#[test]
fn a_disk_that_took_the_name_of_the_approved_one_is_not_written() {
    let fake = Fake::new();
    let system = fake.system();
    let approved = system.disks().unwrap().remove(0);
    assert_eq!(approved.name, "nvme0n1");
    {
        let held = system.hold(&approved).unwrap().unwrap();
        assert!(held.is_there());
        fake.write("sys/block/nvme0n1/diskseq", "9\n");
        assert!(!held.is_there());
    }
    // It looks the same in everything but the number that the kernel gave it.
    assert!(system.hold(&approved).unwrap().is_none());
    fake.write("sys/block/nvme0n1/diskseq", "2590\n");
    assert!(system.hold(&approved).unwrap().is_some());

    // The same disk, which somebody started to use.
    fake.write(
        "proc/self/mountinfo",
        "22 1 8:1 / / ro - erofs /dev/root ro\n30 22 259:0 / /mnt rw - ext4 /dev/nvme0n1 rw\n",
    );
    assert!(system.hold(&approved).unwrap().is_none());
    fs::remove_file(fake.0.path().join("dev/nvme0n1")).unwrap();
    assert!(system.hold(&approved).is_err());
}

#[test]
fn data_from_elsewhere_cannot_lead_out_of_its_disk() {
    let fake = tempfile::tempdir().unwrap();
    let (new, state, medium) = (fake.path().join("new"), fake.path().join("state"), fake.path().join("medium"));
    for folder in [&new.join("driver-packs"), &state.join("lib/canaveral-os/driver-packs"), &medium] {
        fs::create_dir_all(folder).unwrap();
    }
    fs::write(new.join("driver-packs/canaveral-wifi_7.raw"), "new").unwrap();
    fs::write(new.join("connection.json"), "{}").unwrap();
    fs::write(medium.join("canaveral_7.efi"), "medium").unwrap();
    let folder = state.join("lib/canaveral-os/driver-packs");
    fs::write(folder.join("canaveral-network_6.raw"), "old").unwrap();
    let packs = ["wifi".to_owned()];

    // An installation that was cut off left this one behind.
    fs::write(folder.with_file_name("connection.new"), "half").unwrap();
    let (list, old) = (folder.with_file_name("operator-keys"), format!("ed25519 {}= old\n", "A".repeat(43)));
    fs::write(&list, &old).unwrap();
    fs::set_permissions(&list, fs::Permissions::from_mode(0o600)).unwrap();
    give(&new, &state, &packs, "7", None).unwrap();
    assert_eq!(crate::names(&folder), ["canaveral-wifi_7.raw"]);
    assert_eq!(crate::names(folder.parent().unwrap()), ["connection.json", "driver-packs", "operator-keys"]);
    assert_eq!(fs::read_to_string(folder.with_file_name("connection.json")).unwrap(), "{}");
    assert_eq!(fs::read_to_string(&list).unwrap(), old);
    fs::write(new.join("operator-keys"), "new").unwrap();
    give(&new, &state, &packs, "7", None).unwrap();
    assert_eq!(fs::read_to_string(&list).unwrap(), "new");

    for name in ["machine-key", "operator-keys"] {
        let file = folder.with_file_name(name);
        let _ = fs::remove_file(&file);
        symlink(medium.join("canaveral_7.efi"), &file).unwrap();
        assert!(give(&new, &state, &packs, "7", None)
            .unwrap_err()
            .to_string()
            .contains(&format!("{name} is not a small file")));
        fs::remove_file(&file).unwrap();
    }
    assert_eq!(fs::read_to_string(medium.join("canaveral_7.efi")).unwrap(), "medium");

    // Nothing may stop halfway, because then the disk is no longer as it was.
    for name in ["machine-key.new", "connection.new", "driver-packs/a-folder"] {
        let in_the_way = folder.parent().unwrap().join(name);
        fs::create_dir(&in_the_way).unwrap();
        assert!(own_folder(&state).unwrap_err().to_string().contains("is not a"), "{name}");
        fs::remove_dir(&in_the_way).unwrap();
    }
    own_folder(&state).unwrap();

    for part in ["lib/canaveral-os/driver-packs", "lib/canaveral-os", "lib"] {
        let part = state.join(part);
        fs::remove_dir_all(&part).unwrap();
        symlink(&medium, &part).unwrap();
        assert!(give(&new, &state, &packs, "7", None).unwrap_err().to_string().contains("is not a folder"));
        assert_eq!(crate::names(&medium), ["canaveral_7.efi"]);
        fs::remove_file(&part).unwrap();
        fs::create_dir(&part).unwrap();
    }
}

#[test]
fn only_the_machine_can_read_its_key_and_change_its_settings() {
    let fake = tempfile::tempdir().unwrap();
    let (new, state) = (fake.path().join("new"), fake.path().join("state"));
    let own = state.join("lib/canaveral-os");
    fs::create_dir_all(new.join("driver-packs")).unwrap();
    fs::create_dir_all(&own).unwrap();
    for (name, content) in Identity::of(&new).unwrap().files() {
        fs::write(new.join(name), content).unwrap();
    }
    // The order brings no keys for the operator, and nobody knows who made these.
    for name in ["machine-key", "operator-keys"] {
        fs::write(own.join(name), "old").unwrap();
    }
    let everybody = |path: &Path, mode| fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    for name in ["", "lib", "lib/canaveral-os"] {
        everybody(&state.join(name), 0o777);
    }
    for name in ["machine-key", "operator-keys"] {
        everybody(&own.join(name), 0o666);
    }
    give(&new, &state, &[], "7", None).unwrap();
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    for name in ["", "lib", "lib/canaveral-os", "lib/canaveral-os/driver-packs"] {
        assert_eq!(mode(&state.join(name)), 0o755, "{name}");
    }
    for name in ["machine-id", "machine-key"] {
        assert_eq!(mode(&own.join(name)), 0o600, "{name}");
    }
    assert_eq!(fs::read(own.join("machine-key")).unwrap(), fs::read(new.join("machine-key")).unwrap());
    assert!(!own.join("operator-keys").exists());

    // A good list stays, and only a good one.
    let line = format!("ed25519 {}= me\n", "A".repeat(43));
    for (list, stays) in [(line.clone(), true), (line + "ed25519 short me\n", false), (String::new(), false)] {
        fs::write(own.join("operator-keys"), &list).unwrap();
        everybody(&own.join("operator-keys"), 0o600);
        give(&new, &state, &[], "7", None).unwrap();
        assert_eq!(fs::read_to_string(own.join("operator-keys")).ok(), stays.then_some(list));
    }
    // The repair of the disk after a power cut brought a bad one. The operators
    // of the list that passed the check can still reach the machine.
    let checked = format!("ed25519 {}= checked\n", "A".repeat(43));
    let other = format!("ed25519 {}= other\n", "A".repeat(43));
    for (list, mode_of_list, stays) in
        [(&other, 0o600, &other), (&other, 0o620, &checked), (&String::new(), 0o600, &checked)]
    {
        fs::write(own.join("operator-keys"), list).unwrap();
        everybody(&own.join("operator-keys"), mode_of_list);
        give(&new, &state, &[], "7", Some(&checked)).unwrap();
        assert_eq!(&fs::read_to_string(own.join("operator-keys")).unwrap(), stays);
        assert_eq!(mode(&own.join("operator-keys")), 0o600);
    }
}

#[test]
fn a_machine_keeps_its_name_and_key_and_gets_what_is_missing() {
    let folder = tempfile::tempdir().unwrap();
    let write = |identity: &Identity| {
        for (name, content) in identity.files() {
            fs::write(folder.path().join(name), content).unwrap();
            fs::set_permissions(folder.path().join(name), fs::Permissions::from_mode(0o600)).unwrap();
        }
    };
    let first = Identity::of(folder.path()).unwrap();
    assert_ne!(Identity::of(folder.path()).unwrap().public(), first.public());
    write(&first);
    let key = fs::read_to_string(folder.path().join("machine-key")).unwrap();
    assert!(key.len() == 65 && key.ends_with('\n') && !key.contains(&first.public().unwrap()));
    assert_eq!(first.public().unwrap(), public_of(key.trim_end()).unwrap());

    let same = Identity::of(folder.path()).unwrap();
    assert_eq!((&same.id, same.public()), (&first.id, first.public()));

    // One of them can be missing or damaged. The other one stays.
    for damaged in ["", "abc", &"G".repeat(64), &"AB".repeat(32)] {
        fs::write(folder.path().join("machine-key"), damaged).unwrap();
        let next = Identity::of(folder.path()).unwrap();
        assert_eq!(next.id, first.id);
        assert_ne!(next.public().unwrap(), first.public().unwrap());
    }
    write(&first);
    fs::remove_file(folder.path().join("machine-id")).unwrap();
    let next = Identity::of(folder.path()).unwrap();
    assert_ne!(next.id, first.id);
    assert_eq!(next.public(), first.public());
}

#[test]
fn keys_that_others_could_read_or_change_do_not_stay() {
    let state = tempfile::tempdir().unwrap();
    let own = state.path().join("lib/canaveral-os");
    fs::create_dir_all(&own).unwrap();
    let mode = |name: &str, mode| fs::set_permissions(own.join(name), fs::Permissions::from_mode(mode)).unwrap();
    let first = Identity::of(&own).unwrap();
    for (name, content) in
        first.files().into_iter().chain([("operator-keys", format!("ed25519 {}= me\n", "A".repeat(43)))])
    {
        fs::write(own.join(name), content).unwrap();
        mode(name, 0o600);
    }
    let keep = |keys: &[&str]| Keep { operator_keys: keys.iter().map(|&key| key.into()).collect(), ..Keep::default() };
    let kept = |keys: &[&str]| {
        kept_identity(state.path(), &keep(keys)).map(|(identity, _)| (identity.id.clone(), identity.public()))
    };
    let same = (first.id.clone(), first.public());
    assert_eq!(kept(&[]).unwrap(), same);
    let list = |keys: &[&str]| kept_identity(state.path(), &keep(keys)).unwrap().1;
    assert_eq!(list(&[]), Some(format!("ed25519 {}= me\n", "A".repeat(43))));
    assert_eq!(list(&["new"]), None);

    // The machine gets a new key, and is still the same machine.
    let new_key = |why: &str| {
        let next = kept(&[]).unwrap();
        assert!(next.0 == same.0 && next.1 != same.1, "{why}");
    };
    for open in [0o640, 0o604, 0o620, 0o602] {
        mode("machine-key", open);
        new_key(&format!("{open:o}"));
    }
    mode("machine-key", 0o600);
    fs::hard_link(own.join("machine-key"), state.path().join("another-name")).unwrap();
    new_key("another name");
    fs::remove_file(state.path().join("another-name")).unwrap();
    assert_eq!(kept(&[]).unwrap(), same);

    // Nobody knows who put a key in this list. New ones replace all of it.
    mode("operator-keys", 0o620);
    assert!(kept(&[]).unwrap_err().to_string().contains("others could change"));
    assert_eq!(kept(&["new"]).unwrap(), same);
    mode("operator-keys", 0o600);
    assert_eq!(kept(&[]).unwrap(), same);
    for damaged in ["", "ed25519 short me\n"] {
        fs::write(own.join("operator-keys"), damaged).unwrap();
        assert!(kept(&[]).unwrap_err().to_string().contains("damaged"));
        assert_eq!(kept(&["new"]).unwrap(), same);
    }
    fs::remove_file(own.join("operator-keys")).unwrap();
    assert_eq!(kept(&[]).unwrap(), same);
}

#[test]
fn never_offers_a_disk_that_is_in_use_or_unclear() {
    let fake = Fake::new();
    assert_eq!(fake.refused("sda").unwrap(), "this machine started from it");
    assert_eq!(fake.refused("nvme0n1"), None);

    // The system partition can be a mapped device, as with a verified system.
    fake.write("sys/devices/dm-0/dev", "254:0");
    fake.link("sys/devices/dm-0/slaves/sda1", "sys/block/sda/sda1");
    fake.link("sys/dev/block/254:0", "sys/devices/dm-0");
    fake.write("proc/self/mountinfo", "22 1 254:0 / / ro - erofs /dev/mapper/root ro\n");
    assert_eq!(fake.refused("sda").unwrap(), "this machine started from it");

    // A partition of the disk is mounted, used as swap, or part of an array.
    fake.partition("nvme0n1", "nvme0n1p1", "259:1", 1, "data");
    let mounts = "22 1 8:1 / / ro - erofs /dev/root ro\n30 22 259:1 / /mnt rw - ext4 /dev/nvme0n1p1 rw\n";
    fake.write("proc/self/mountinfo", mounts);
    assert_eq!(fake.refused("nvme0n1").unwrap(), "it is in use");
    fake.write("proc/self/mountinfo", mounts.lines().next().unwrap());
    assert_eq!(fake.refused("nvme0n1"), None);
    fake.write("proc/swaps", "Filename Type\n/dev/nvme0n1p1 partition 1 0 -2\n");
    assert_eq!(fake.refused("nvme0n1").unwrap(), "it is in use");
    fake.write("proc/swaps", "Filename Type\n");
    fake.write("sys/block/nvme0n1/nvme0n1p1/holders/md0", "");
    assert_eq!(fake.refused("nvme0n1").unwrap(), "it is in use");
    fs::remove_file(fake.0.path().join("sys/block/nvme0n1/nvme0n1p1/holders/md0")).unwrap();

    fake.write("sys/block/nvme0n1/ro", "1");
    assert_eq!(fake.refused("nvme0n1").unwrap(), "it is write-protected");

    fake.disk("sdb", "8:16", SIZE, "");
    assert!(fake.refused("sdb").unwrap().contains("no serial number"));
    fake.disk("sdb", "8:16", SIZE, "E:ID_SERIAL=SAME\n");
    assert_eq!(fake.refused("sdb"), None);
    fake.disk("sdc", "8:32", SIZE, "E:ID_SERIAL=SAME\n");
    for name in ["sdb", "sdc"] {
        assert_eq!(fake.refused(name).unwrap(), "another disk has the same serial number");
    }
    fake.disk("sdd", "8:48", 4 << 30, "E:ID_SERIAL=SMALL\n");
    assert!(fake.refused("sdd").unwrap().contains("smaller than 6 GB"));

    // Without the list of mounts nothing is known to be safe.
    fs::remove_file(fake.0.path().join("proc/self/mountinfo")).unwrap();
    assert!(fake.system().disks().is_err());
}

#[test]
fn keeps_only_the_driver_packs_that_run_a_device_here() {
    let fake = Fake::new();
    let packs = "network 8139too\nnetwork mii\nstorage st\nwifi iwl-mvm\nwifi mac80211\nwifi cfg80211\n";
    assert_eq!(Machine::read(&fake.system(), packs).driver_packs, [""; 0]);

    fake.link("sys/bus/pci/devices/0000:00:03.0/driver/module", "sys/module/8139too");
    assert_eq!(Machine::read(&fake.system(), packs).driver_packs, ["network"]);

    // The driver of the device can be in the core image and its helper in a pack.
    fake.link("sys/bus/pci/devices/0000:00:03.0/driver/module", "sys/module/core_wifi");
    fake.write("sys/module/iwl_mvm/holders/core_wifi", "");
    assert_eq!(Machine::read(&fake.system(), packs).driver_packs, ["wifi"]);
}

/// A machine that notes what was installed on it.
struct Noted {
    fake: Fake,
    installed: Mutex<Vec<String>>,
    result: Result<Option<String>, Trouble>,
    restarted: Mutex<mpsc::Sender<()>>,
}

impl Host for Noted {
    fn look(&self) -> io::Result<(Machine, Vec<Disk>)> {
        Ok((Machine::read(&self.fake.system(), ""), self.fake.system().disks()?))
    }

    fn install(
        &self,
        _: &Plan,
        disk: &Disk,
        _: &[String],
        step: &mut dyn FnMut(Step),
    ) -> Result<Option<String>, Trouble> {
        step(Step::Writing { id: "a-machine".into(), key: "its-key".into() });
        self.installed.lock().unwrap().push(disk.name.clone());
        self.result.clone()
    }

    fn restart(&self) {
        self.restarted.lock().unwrap().send(()).unwrap();
    }
}

fn new() -> New {
    New { name: "node-1".into(), join: Some("cnv1.abc".into()), operator_keys: vec![], recovery_key: None, track: None }
}

const RECOVERY_KEY: &str = "cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv-cbdefghi-jklnrtuv";

struct Lab {
    setup: Arc<Setup<Noted>>,
    operator: String,
    address: SocketAddr,
    restarted: mpsc::Receiver<()>,
}

impl Lab {
    fn new(result: Result<Option<String>, Trouble>) -> Self {
        let operator = hex(&random::<32>());
        let medium = Medium {
            version: 1,
            id: hex(&random::<16>()),
            operator: public_of(&operator).unwrap(),
            key: hex(&random::<32>()),
        };
        let (sender, restarted) = mpsc::channel();
        let host = Noted { fake: Fake::new(), installed: Mutex::default(), result, restarted: Mutex::new(sender) };
        let setup = Setup::new(host, medium, hex(&random::<16>()), "7".into());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let there = setup.clone();
        std::thread::spawn(move || there.listen(&listener));
        Self { setup, operator, address, restarted }
    }

    fn link(&self) -> ClientLink {
        let config = client(&self.operator, &public_of(&self.setup.medium.key).unwrap()).unwrap();
        connect(config, TcpStream::connect(self.address).unwrap()).unwrap()
    }

    fn look(&self) -> Description {
        let mut link = self.link();
        link.send(&Request::Describe).unwrap();
        match link.receive().unwrap().unwrap() {
            Reply::Description(description) => *description,
            _ => panic!("not a description"),
        }
    }

    fn plan(&self) -> Plan {
        let seen = self.look();
        let disk = seen.disks.iter().find(|disk| disk.name == "nvme0n1").unwrap();
        Plan {
            start: seen.start,
            machine: seen.identity,
            disk: Target {
                id: disk.id.clone(),
                bytes: disk.bytes,
                contents: disk.contents.digest.clone(),
                erase: false,
            },
            release: seen.release,
            data: Data::New(new()),
        }
    }

    /// Asks for an installation and returns how it ended.
    fn install(&self, plan: Plan) -> Progress {
        let mut link = self.link();
        link.send(&Request::Install { plan: Box::new(plan) }).unwrap();
        loop {
            match link.receive().unwrap().unwrap() {
                Reply::Progress(progress) if progress.stage.is_busy() => {}
                Reply::Progress(progress) => return progress,
                _ => panic!("not a progress"),
            }
        }
    }

    fn installed(&self) -> Vec<String> {
        self.setup.host.installed.lock().unwrap().clone()
    }

    fn file(&self, path: &str) -> std::path::PathBuf {
        Path::new(self.setup.host.fake.0.path()).join(path)
    }
}

#[test]
fn installs_the_approved_disk_and_restarts() {
    let lab = Lab::new(Ok(None));
    let plan = lab.plan();
    let said = lab.install(plan.clone());
    assert_eq!(said.stage, Stage::Restarting);
    assert_eq!((said.machine_id.unwrap(), said.machine_key.unwrap()), ("a-machine".into(), "its-key".into()));
    assert_eq!(lab.installed(), ["nvme0n1"]);
    // Asking again must not write again.
    assert_eq!(lab.install(plan).stage, Stage::Restarting);
    lab.restarted.recv_timeout(Duration::from_secs(20)).unwrap();
    assert_eq!(lab.installed().len(), 1);
}

#[test]
fn anything_that_changed_since_the_approval_stops_before_the_first_write() {
    let lab = Lab::new(Ok(None));
    let approved = lab.plan();
    let refused = |plan: Plan, code: &str| {
        let end = lab.install(plan);
        assert_eq!((end.stage, end.problem.unwrap().code.as_str()), (Stage::Refused, code));
    };
    refused(Plan { start: "0".repeat(32), ..approved.clone() }, "restarted");
    refused(Plan { machine: "0".repeat(64), ..approved.clone() }, "machine_changed");
    refused(Plan { release: "8".into(), ..approved.clone() }, "other_release");
    let with = |new: New| Plan { data: Data::New(new), ..approved.clone() };
    refused(with(New { name: "a b".into(), ..new() }), "bad_name");
    refused(with(New { name: "x\nY=1".into(), ..new() }), "bad_name");
    refused(with(New { join: Some("cnv1.a b".into()), ..new() }), "bad_join_code");
    refused(with(New { operator_keys: vec!["ssh-ed25519 AAAA me".into()], ..new() }), "bad_operator_key");
    refused(with(New { recovery_key: Some(RECOVERY_KEY.into()), ..new() }), "no_tpm");
    refused(Plan { data: Data::Keep(Keep::default()), ..approved.clone() }, "nothing_to_keep");
    let other = |change: fn(&mut Target)| {
        let mut plan = approved.clone();
        change(&mut plan.disk);
        plan
    };
    refused(other(|disk| disk.id = "stick_1".into()), "disk_refused");
    refused(other(|disk| disk.id = String::new()), "disk_missing");
    refused(other(|disk| disk.id = "nvme0n1".into()), "disk_missing");
    refused(other(|disk| disk.bytes += 512), "disk_changed");

    // Somebody writes to the disk between the approval and the installation.
    fs::write(lab.file("sys/block/nvme0n1/size"), (SIZE / 512).to_string()).unwrap();
    use std::os::unix::fs::FileExt;
    fs::File::options().write(true).open(lab.file("dev/nvme0n1")).unwrap().write_all_at(b"x", 0).unwrap();
    refused(approved, "disk_changed");
    // Looking again is not enough, because now there is something to lose.
    refused(lab.plan(), "not_erased");
    assert_eq!(lab.installed(), [""; 0]);

    let mut plan = lab.plan();
    plan.disk.erase = true;
    assert_eq!(lab.install(plan).stage, Stage::Restarting);
    assert_eq!(lab.installed(), ["nvme0n1"]);
}

#[test]
fn a_machine_with_a_security_chip_is_never_left_unencrypted() {
    let lab = Lab::new(Ok(None));
    lab.setup.host.fake.write("sys/class/tpmrm/tpmrm0/dev", "");
    lab.setup.host.fake.write("sys/class/tpm/tpm0/pcr-sha256/7", "");
    let with = |key: Option<&str>| {
        lab.install(Plan { data: Data::New(New { recovery_key: key.map(str::to_owned), ..new() }), ..lab.plan() })
    };
    assert_eq!(with(None).problem.unwrap().code, "no_recovery_key");
    assert_eq!(with(Some("cbdefghi")).problem.unwrap().code, "bad_recovery_key");
    assert_eq!(with(Some(RECOVERY_KEY)).stage, Stage::Restarting);
}

#[test]
fn only_a_disk_that_holds_a_machine_and_nothing_else_can_keep_its_data() {
    let lab = Lab::new(Ok(None));
    let fake = &lab.setup.host.fake;
    let state = || lab.look().disks.into_iter().find(|disk| disk.name == "nvme0n1").unwrap().state;
    let keep = |keys: &[&str]| {
        let keep = Keep { recovery_keys: keys.iter().map(|&key| key.to_owned()).collect(), ..Keep::default() };
        lab.install(Plan { data: Data::Keep(keep), ..lab.plan() })
    };
    assert_eq!(state(), None);
    for (index, label) in ["esp", "canaveral_7", "canaveral-verity_7", "_empty", "_empty"].iter().enumerate() {
        let index = index as u32 + 1;
        fake.partition("nvme0n1", &format!("nvme0n1p{index}"), &format!("259:{index}"), index, label);
    }
    assert_eq!(state(), None);
    fake.partition("nvme0n1", "nvme0n1p6", "259:6", 6, "canaveral-var");
    assert!(!state().unwrap().encrypted);
    fake.partition("nvme0n1", "nvme0n1p7", "259:7", 7, "photos");
    assert_eq!(state(), None);
    assert_eq!(keep(&[]).problem.unwrap().code, "nothing_to_keep");
    fs::remove_dir_all(lab.file("sys/block/nvme0n1/nvme0n1p7")).unwrap();

    fake.write("run/udev/data/b259:6", "E:ID_PART_ENTRY_NAME=canaveral-var\nE:ID_FS_TYPE=crypto_LUKS\n");
    assert!(state().unwrap().encrypted);
    assert_eq!(keep(&[]).problem.unwrap().code, "no_recovery_key");
    assert_eq!(keep(&["x"]).problem.unwrap().code, "bad_recovery_key");
    assert_eq!(keep(&[RECOVERY_KEY]).problem.unwrap().code, "no_tpm");
    fake.write("sys/class/tpmrm/tpmrm0/dev", "");
    fake.write("sys/class/tpm/tpm0/pcr-sha256/7", "");
    // An order to erase does not become one to keep, and the other way around.
    let keep = Keep { recovery_keys: vec![RECOVERY_KEY.into()], ..Keep::default() };
    let mut both = Plan { data: Data::Keep(keep), ..lab.plan() };
    both.disk.erase = true;
    assert_eq!(lab.install(both).problem.unwrap().code, "nothing_to_keep");
    let keep_with = |line: &str| {
        let keep = Keep { recovery_keys: vec![RECOVERY_KEY.into()], operator_keys: vec![line.into()] };
        lab.install(Plan { data: Data::Keep(keep), ..lab.plan() })
    };
    // canaverald reads none of these, and then lets nobody in.
    let a = |count| "A".repeat(count);
    for key in ["short".into(), a(44), a(42) + "==", a(42) + "B=", "=".to_owned() + &a(43), a(20) + "=" + &a(22) + "="]
    {
        assert_eq!(keep_with(&format!("ed25519 {key} me")).problem.unwrap().code, "bad_operator_key", "{key}");
    }
    assert_eq!(lab.installed(), [""; 0]);
    let line = format!("ed25519 {}= me", "A".repeat(43));
    assert_eq!(keep_with(&line).stage, Stage::Restarting);
}

#[test]
fn a_refusal_just_before_the_first_write_is_no_failure() {
    let problem = crate::plan::refusal("wrong_recovery_key", "No.");
    let lab = Lab::new(Err(Trouble::Refused(problem.clone())));
    let end = lab.install(lab.plan());
    assert_eq!((end.stage, end.problem), (Stage::Refused, Some(problem)));
}

#[test]
fn a_failed_installation_says_so_and_does_not_restart() {
    let lab = Lab::new(Err("the disk is broken".into()));
    let end = lab.install(lab.plan());
    assert_eq!(end.stage, Stage::Failed);
    assert!(end.problem.unwrap().message.contains("the disk is broken"));
    assert_eq!(lab.look().progress.stage, Stage::Failed);
    assert!(lab.restarted.recv_timeout(Duration::from_secs(4)).is_err());
}

#[test]
fn somebody_who_only_waits_cannot_keep_the_operator_out() {
    let lab = Lab::new(Ok(None));
    let waiting: Vec<_> = (0..2 * MOST_STRANGERS).map(|_| TcpStream::connect(lab.address).unwrap()).collect();
    assert_eq!(lab.look().progress.stage, Stage::Waiting);
    // Once the machine knows the operator, that connection does not make room.
    let mut link = lab.link();
    let mut ask = || {
        link.send(&Request::Describe).unwrap();
        assert!(matches!(link.receive().unwrap(), Some(Reply::Description(_))));
    };
    ask();
    let more: Vec<_> = (0..2 * MOST_STRANGERS).map(|_| TcpStream::connect(lab.address).unwrap()).collect();
    assert_eq!(lab.look().progress.stage, Stage::Waiting);
    ask();
    drop((waiting, more));
}

#[test]
fn a_plan_with_something_this_medium_does_not_know_is_not_carried_out() {
    let lab = Lab::new(Ok(None));
    let mut request = serde_json::to_value(Request::Install { plan: Box::new(lab.plan()) }).unwrap();
    request["plan"]["data"]["new"]["keepData"] = true.into();
    let mut link = lab.link();
    link.send(&request).unwrap();
    assert!(!matches!(link.receive::<Reply>(), Ok(Some(_))));
    assert_eq!(lab.look().progress.stage, Stage::Waiting);
    assert_eq!(lab.installed(), [""; 0]);
}
