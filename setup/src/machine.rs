//! What this machine is, and which driver packs it needs.
use crate::{
    disks::{driver, System},
    keys, names, text,
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, fs};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub vendor: String,
    pub product: String,
    pub serial: String,
    pub uuid: String,
    pub architecture: String,
    pub memory_bytes: u64,
    /// A security chip that can keep the key of an encrypted disk.
    pub tpm: bool,
    /// Without it somebody can start another system here, and that can unlock the
    /// data too.
    pub secure_boot: bool,
    pub uefi: bool,
    pub networks: Vec<Network>,
    /// The driver packs that an installed system needs on this machine.
    pub driver_packs: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Network {
    pub name: String,
    pub address: String,
    pub driver: String,
    pub connected: bool,
}

impl Machine {
    /// `packs` has a line `PACK MODULE` for each driver in a pack.
    pub fn read(system: &System, packs: &str) -> Self {
        let dmi = |name: &str| text(system.path(&format!("sys/class/dmi/id/{name}")));
        let tree = |name: &str| text(system.path(&format!("proc/device-tree/{name}")));
        let either = |first: String, second: String| if first.is_empty() { second } else { first };
        let networks: Vec<Network> = names(system.path("sys/class/net"))
            .into_iter()
            .filter_map(|name| {
                let port = system.path(&format!("sys/class/net/{name}"));
                port.join("device").exists().then(|| Network {
                    address: text(port.join("address")),
                    driver: driver(&port.join("device")),
                    connected: text(port.join("carrier")) == "1",
                    name,
                })
            })
            .collect();
        let memory = text(system.path("proc/meminfo"));
        Self {
            vendor: dmi("sys_vendor"),
            product: either(dmi("product_name"), tree("model")),
            serial: either(dmi("product_serial"), tree("serial-number")),
            uuid: dmi("product_uuid"),
            architecture: if cfg!(target_arch = "aarch64") { "arm64" } else { "x86-64" }.to_owned(),
            memory_bytes: memory.split_whitespace().nth(1).and_then(|size| size.parse::<u64>().ok()).unwrap_or(0)
                * 1024,
            // The chip must have the registers that the key is bound to.
            tpm: system.path("sys/class/tpmrm/tpmrm0").exists()
                && system.path("sys/class/tpm/tpm0/pcr-sha256").exists(),
            secure_boot: fs::read(
                system.path("sys/firmware/efi/efivars/SecureBoot-8be4df61-93ca-11d2-aa0d-00e098032b8c"),
            )
            .is_ok_and(|value| value.last() == Some(&1)),
            uefi: system.path("sys/firmware/efi").exists(),
            driver_packs: needed_packs(system, packs, networks.iter().map(|port| port.driver.clone())),
            networks,
        }
    }

    /// Changes when the machine is another one, or gets other network ports.
    pub fn identity(&self) -> String {
        let mut addresses: Vec<_> = self.networks.iter().map(|port| &port.address).collect();
        addresses.sort();
        let parts = (&self.vendor, &self.product, &self.serial, &self.uuid, addresses);
        keys::digest(&serde_json::to_vec(&parts).expect("text becomes JSON"))
    }
}

/// The medium loads every driver there is. A pack is needed when one of its
/// drivers runs a device, or helps a driver that does.
fn needed_packs(system: &System, packs: &str, ports: impl Iterator<Item = String>) -> Vec<String> {
    let mut used: BTreeSet<_> = ports.collect();
    for bus in names(system.path("sys/bus")) {
        let devices = system.path(&format!("sys/bus/{bus}/devices"));
        used.extend(names(&devices).iter().map(|device| driver(&devices.join(device))));
    }
    used.remove("");
    let mut waiting: Vec<_> = used.iter().cloned().collect();
    let modules = names(system.path("sys/module"));
    while let Some(user) = waiting.pop() {
        for helper in &modules {
            let holder = format!("sys/module/{helper}/holders/{user}");
            if !used.contains(helper) && system.path(&holder).symlink_metadata().is_ok() {
                used.insert(helper.clone());
                waiting.push(helper.clone());
            }
        }
    }
    packs
        .lines()
        .filter_map(|line| line.split_once(' '))
        .filter(|(_, module)| used.contains(&module.replace('-', "_")))
        .map(|(pack, _)| pack.to_owned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}
