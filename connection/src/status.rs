//! The connection as it is now, and what is wrong with it.
use crate::{
    clean,
    settings::{self, Settings},
    wifi::{self, Control, CONTROL},
};
use nix::ifaddrs::getifaddrs;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    path::Path,
};

pub const STATE: &str = "/var/lib/canaveral-os";
pub const RUN: &str = "/run/canaveral-os";
/// The installer, and the settings of a medium in case the installer is damaged.
const MEDIUM: [&str; 2] = ["/usr/lib/canaveral-setup/canaveral-setup", "/dev/canaveral/canaveral-medium"];

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub name: String,
    pub release: String,
    /// This is the install medium, not an installed machine.
    pub medium: bool,
    pub adapters: Vec<Adapter>,
    /// Somebody changed the connection here.
    pub changed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Adapter {
    /// Hardware address.
    pub id: String,
    pub name: String,
    pub wifi: bool,
    /// The cable, or the Wi-Fi network, is connected.
    pub link: bool,
    /// Name of the Wi-Fi network.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub network: String,
    pub addresses: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub router: Option<IpAddr>,
}

fn text(path: impl AsRef<Path>) -> String {
    fs::read_to_string(path).map(|text| text.trim().to_owned()).unwrap_or_default()
}

pub fn on_medium() -> bool {
    // Without looking behind the link, because this program cannot see the disk.
    MEDIUM.iter().any(|path| Path::new(path).symlink_metadata().is_ok())
}

/// The ports and Wi-Fi adapters of the machine, without the networks that
/// Canaveral makes for workloads.
pub fn adapters(root: &Path) -> Vec<Adapter> {
    let mut names: Vec<_> = fs::read_dir(root.join("sys/class/net"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
        .into_iter()
        .filter_map(|name| {
            let port = root.join("sys/class/net").join(&name);
            let id = text(port.join("address"));
            // Only hardware has a device. Type 1 is Ethernet, also for Wi-Fi.
            (port.join("device").exists() && text(port.join("type")) == "1" && settings::is_adapter(&id)).then(|| {
                Adapter {
                    wifi: port.join("phy80211").exists(),
                    link: text(port.join("carrier")) == "1",
                    id,
                    name,
                    ..Adapter::default()
                }
            })
        })
        .collect()
}

/// The router of each adapter, from the tables of the kernel.
pub fn routers(ipv4: &str, ipv6: &str) -> Vec<(String, IpAddr)> {
    let four = ipv4.lines().skip(1).filter_map(|line| {
        let fields: Vec<_> = line.split_whitespace().collect();
        let [name, "00000000", router, ..] = fields[..] else { return None };
        let router = Ipv4Addr::from(u32::from_str_radix(router, 16).ok()?.to_le_bytes());
        (fields.get(7) == Some(&"00000000") && !router.is_unspecified()).then(|| (name.to_owned(), router.into()))
    });
    let six = ipv6.lines().filter_map(|line| {
        let fields: Vec<_> = line.split_whitespace().collect();
        let [to, "00", _, _, router, .., name] = fields[..] else { return None };
        let router = Ipv6Addr::from(u128::from_str_radix(router, 16).ok()?);
        (to.bytes().all(|digit| digit == b'0') && !router.is_unspecified()).then(|| (name.to_owned(), router.into()))
    });
    four.chain(six).collect()
}

pub fn look() -> Status {
    let mut adapters = adapters(Path::new("/"));
    let known: Vec<_> = getifaddrs().into_iter().flatten().collect();
    let routers = routers(&text("/proc/net/route"), &text("/proc/net/ipv6_route"));
    for adapter in &mut adapters {
        for one in known.iter().filter(|one| one.interface_name == adapter.name) {
            let Some(address) = one.address else { continue };
            if let Some(four) = address.as_sockaddr_in() {
                adapter.addresses.push(four.ip().to_string());
            } else if let Some(six) = address.as_sockaddr_in6() {
                // Every port has a local one, also without a network.
                if six.ip().segments()[0] & 0xffc0 != 0xfe80 {
                    adapter.addresses.push(six.ip().to_string());
                }
            }
        }
        adapter.router = routers.iter().find(|(name, _)| *name == adapter.name).map(|(_, router)| *router);
        if adapter.wifi {
            let state = Control::open(Path::new(CONTROL), &adapter.name).and_then(|control| control.status());
            let state = state.unwrap_or_default();
            adapter.link = state.get("wpa_state").is_some_and(|state| state == "COMPLETED");
            if adapter.link {
                adapter.network = state.get("ssid").map(|name| wifi::shown(name)).unwrap_or_default();
            }
        }
    }
    let state = Path::new(STATE);
    let own = text(state.join("name"));
    Status {
        name: clean(&if own.is_empty() { text("/proc/sys/kernel/hostname") } else { own }),
        release: clean(
            text("/usr/lib/os-release")
                .lines()
                .find_map(|line| line.strip_prefix("IMAGE_VERSION="))
                .unwrap_or_default()
                .trim_matches('"'),
        ),
        medium: on_medium(),
        adapters,
        changed: current().is_some(),
    }
}

/// The settings that are in use, if a person made any.
pub fn current() -> Option<Settings> {
    settings::load(&Path::new(RUN).join("connection.json"))
}

impl Status {
    /// The most useful thing to say about it, and whether it works.
    pub fn summary(&self) -> (bool, String) {
        if let Some(ready) = self.adapters.iter().find(|adapter| !adapter.addresses.is_empty() && adapter.link) {
            return match ready.router {
                Some(_) => (true, "This machine has a network.".into()),
                None => (true, "This machine has an address, but no way out of its own network.".into()),
            };
        }
        let linked = self.adapters.iter().find(|adapter| adapter.link);
        let wired = self.adapters.iter().any(|adapter| !adapter.wifi);
        let wifi = self.adapters.iter().any(|adapter| adapter.wifi);
        let problem = match (linked, wired, wifi) {
            (Some(adapter), _, _) if adapter.wifi => {
                "Connected to Wi-Fi, but the network gives this machine no address."
            }
            (Some(_), _, _) => "The cable is connected, but the network gives this machine no address.",
            (None, false, false) => "Canaveral OS finds no network adapter in this machine.",
            (None, true, false) => "No network cable is connected.",
            (None, false, true) => "This machine is not connected to Wi-Fi.",
            (None, true, true) => "No network cable is connected, and no Wi-Fi is set up.",
        };
        (false, problem.into())
    }
}
