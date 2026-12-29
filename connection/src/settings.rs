//! What a person can set, checked before anything uses it.
use serde::{Deserialize, Serialize};
use std::{
    fmt::Write as _,
    fs::{self, OpenOptions},
    io::{self, Write as _},
    net::IpAddr,
    os::unix::fs::OpenOptionsExt,
    path::Path,
};

/// One connection. Every other wired port keeps getting its address by itself.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    /// Hardware address of the adapter, because its name can change.
    pub adapter: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wifi: Option<Wifi>,
    /// Without it the network gives the address.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixed: Option<Fixed>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dns: Vec<IpAddr>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Wifi {
    /// The name in hexadecimal, because it can hold any byte.
    pub network: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Fixed {
    pub address: IpAddr,
    pub prefix: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub router: Option<IpAddr>,
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut text, byte| {
        let _ = write!(text, "{byte:02x}");
        text
    })
}

pub fn unhex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 || !text.bytes().all(|letter| matches!(letter, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    (0..text.len()).step_by(2).map(|place| u8::from_str_radix(&text[place..place + 2], 16).ok()).collect()
}

/// A hardware address as Linux writes it.
pub fn is_adapter(text: &str) -> bool {
    text.len() == 17
        && text.bytes().enumerate().all(|(place, letter)| match place % 3 {
            2 => letter == b':',
            _ => matches!(letter, b'0'..=b'9' | b'a'..=b'f'),
        })
}

fn is_host(address: &IpAddr) -> bool {
    !(address.is_unspecified()
        || address.is_loopback()
        || address.is_multicast()
        || matches!(address, IpAddr::V4(address) if address.is_broadcast()))
}

fn bits(address: &IpAddr) -> (u128, u8) {
    match address {
        IpAddr::V4(address) => (u128::from(u32::from(*address)), 32),
        IpAddr::V6(address) => (u128::from(*address), 128),
    }
}

impl Fixed {
    fn check(&self) -> Result<(), String> {
        let (address, size) = bits(&self.address);
        if !is_host(&self.address) {
            return Err(format!("{} is not the address of a machine.", self.address));
        }
        if self.prefix == 0 || self.prefix > size {
            return Err(format!("The number after the / goes from 1 to {size}."));
        }
        let host = if self.prefix == size { 0 } else { u128::MAX >> (128 - (size - self.prefix)) };
        // The first and the last address of a network belong to all of it.
        if size == 32 && host > 1 && (address & host == 0 || address & host == host) {
            return Err(format!("{}/{} stands for a whole network.", self.address, self.prefix));
        }
        let Some(router) = self.router else { return Ok(()) };
        let (other, other_size) = bits(&router);
        if !is_host(&router) || other_size != size || router == self.address {
            return Err(format!("{router} cannot be the router of this machine."));
        }
        let near = matches!(router, IpAddr::V6(router) if router.segments()[0] & 0xffc0 == 0xfe80);
        if !near && address & !host != other & !host {
            return Err(format!("The router {router} is not in the network of {}/{}.", self.address, self.prefix));
        }
        Ok(())
    }
}

impl Settings {
    /// Says what is wrong in words for the person who typed it.
    pub fn check(&self) -> Result<(), String> {
        if !is_adapter(&self.adapter) {
            return Err("This is not a network adapter.".into());
        }
        if let Some(wifi) = &self.wifi {
            if !unhex(&wifi.network).is_some_and(|name| (1..=32).contains(&name.len())) {
                return Err("The name of a Wi-Fi network has 1 to 32 characters.".into());
            }
            if let Some(password) = &wifi.password {
                if !(8..=63).contains(&password.len())
                    || !password.bytes().all(|letter| (b' '..=b'~').contains(&letter))
                {
                    return Err("A Wi-Fi password has 8 to 63 letters, numbers and signs.".into());
                }
            }
        }
        if let Some(fixed) = &self.fixed {
            fixed.check()?;
        }
        if self.dns.len() > 3 {
            return Err("Give at most three DNS servers.".into());
        }
        match self.dns.iter().find(|address| !is_host(address)) {
            Some(address) => Err(format!("{address} cannot be a DNS server.")),
            None => Ok(()),
        }
    }

    /// For systemd-networkd. Goes before the file that every port starts with.
    pub fn network_file(&self) -> String {
        // Networks for workloads can copy the address of a port. They have a
        // kind, and hardware has none.
        let mut file = format!("[Match]\nMACAddress={}\nType=ether wlan\nKind=!*\n\n[Network]\n", self.adapter);
        match &self.fixed {
            Some(fixed) => {
                let _ = writeln!(file, "Address={}/{}", fixed.address, fixed.prefix);
                if let Some(router) = &fixed.router {
                    let _ = writeln!(file, "Gateway={router}");
                }
            }
            None => file.push_str("DHCP=yes\n"),
        }
        for server in &self.dns {
            let _ = writeln!(file, "DNS={server}");
        }
        if self.wifi.is_some() {
            // Moving between two access points is not a lost connection.
            file.push_str("IgnoreCarrierLoss=5s\n");
        }
        let own_dns = if self.dns.is_empty() { "" } else { "UseDNS=no\n" };
        let _ = write!(file, "\n[DHCPv4]\nClientIdentifier=mac\n{own_dns}\n[DHCPv6]\n{own_dns}");
        file
    }
}

/// For wpa_supplicant. An adapter without Wi-Fi settings only looks around.
pub fn wifi_file(wifi: Option<&Wifi>) -> String {
    let mut file = format!("ctrl_interface={}\nsae_pwe=2\n", crate::wifi::CONTROL);
    if let Some(wifi) = wifi {
        // No quotes around the name makes it hexadecimal. `scan_ssid` also finds
        // a network that hides its name.
        let _ = write!(file, "network={{\nssid={}\nscan_ssid=1\n", wifi.network);
        match &wifi.password {
            // WPA2 and WPA3, whichever the network has.
            Some(password) => {
                let _ = write!(file, "key_mgmt=WPA-PSK WPA-PSK-SHA256 SAE\nieee80211w=1\npsk=\"{password}\"\n");
            }
            None => file.push_str("key_mgmt=NONE\n"),
        }
        file.push_str("}\n");
    }
    file
}

/// Settings that were saved. Damaged ones count as none.
pub fn load(path: &Path) -> Option<Settings> {
    let settings: Settings = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    settings.check().is_ok().then_some(settings)
}

/// Replaces a file in one step, so that a power cut leaves the old or the new.
pub fn replace(path: &Path, content: &str, mode: u32) -> io::Result<()> {
    let new = path.with_extension("new");
    match fs::remove_file(&new) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut file = OpenOptions::new().write(true).create_new(true).mode(mode).open(&new)?;
    file.write_all(content.as_bytes())?;
    file.sync_all()?;
    fs::rename(&new, path)?;
    fs::File::open(path.parent().unwrap_or(path))?.sync_all()
}

/// Removes a file so that it is still gone after a power cut.
pub fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => fs::File::open(path.parent().unwrap_or(path))?.sync_all(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}
