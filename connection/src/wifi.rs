//! Talks to wpa_supplicant, which the driver pack for Wi-Fi brings.
use crate::settings::hex;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs, io,
    os::unix::net::UnixDatagram,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, Ordering},
    time::{Duration, Instant},
};

/// Where wpa_supplicant listens, with a socket for each adapter.
pub const CONTROL: &str = "/run/canaveral-os/wifi/control";
const PATIENCE: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Security {
    Open,
    Password,
    /// A company login or an old kind of security.
    Unsupported,
}

/// A network that the adapter hears.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Network {
    /// The name in hexadecimal, and as text for the screen.
    pub id: String,
    pub name: String,
    pub security: Security,
    /// In dBm. Closer to zero is stronger.
    pub signal: i32,
}

pub struct Control {
    socket: UnixDatagram,
    own: PathBuf,
}

impl Drop for Control {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.own);
    }
}

impl Control {
    pub fn open(directory: &Path, adapter: &str) -> io::Result<Self> {
        static COUNT: AtomicU32 = AtomicU32::new(0);
        let number = COUNT.fetch_add(1, Ordering::Relaxed);
        let own = directory.with_file_name(format!("answer-{}-{number}", std::process::id()));
        let _ = fs::remove_file(&own);
        let control = Self { socket: UnixDatagram::bind(&own)?, own };
        control.socket.connect(directory.join(adapter))?;
        Ok(control)
    }

    fn receive(&self, end: Instant) -> io::Result<String> {
        let left = end.checked_duration_since(Instant::now()).filter(|left| !left.is_zero());
        self.socket.set_read_timeout(Some(left.ok_or(io::ErrorKind::TimedOut)?))?;
        let mut said = vec![0; 8192];
        let length = self.socket.recv(&mut said)?;
        Ok(String::from_utf8_lossy(&said[..length]).trim_end().to_owned())
    }

    pub fn ask(&self, question: &str) -> io::Result<String> {
        self.socket.send(question.as_bytes())?;
        let end = Instant::now() + PATIENCE;
        loop {
            // What happens meanwhile starts with its importance, as in <3>.
            let said = self.receive(end)?;
            if !said.starts_with('<') {
                return Ok(said);
            }
        }
    }

    pub fn tell(&self, order: &str) -> io::Result<()> {
        match self.ask(order)?.as_str() {
            "OK" => Ok(()),
            said => Err(io::Error::other(format!("wpa_supplicant said {said} to {order}"))),
        }
    }

    /// The next thing that happens, or nothing for this long.
    pub fn event(&self, patience: Duration) -> Option<String> {
        let end = Instant::now() + patience;
        loop {
            if let Some((_, event)) = self.receive(end).ok()?.strip_prefix('<').and_then(|said| said.split_once('>')) {
                return Some(event.to_owned());
            }
        }
    }

    pub fn status(&self) -> io::Result<BTreeMap<String, String>> {
        self.ask("STATUS").map(|text| fields(&text))
    }

    /// The networks around, the strongest first.
    pub fn scan(&self) -> io::Result<Vec<Network>> {
        let events = Self::open(Path::new(CONTROL), &self.adapter()?)?;
        events.tell("ATTACH")?;
        // It refuses while it already looks around, and then finishes that.
        let _ = self.tell("SCAN");
        let end = Instant::now() + Duration::from_secs(12);
        while Instant::now() < end {
            match events.event(Duration::from_secs(1)) {
                Some(event) if event.starts_with("CTRL-EVENT-SCAN-RESULTS") => break,
                _ => {}
            }
        }
        let mut found = Vec::new();
        // One at a time: the list of all of them is cut off after 4 KB. The mask
        // asks for the number, signal, security and name.
        let mut next = "FIRST".to_owned();
        while found.len() < 256 {
            let one = fields(&self.ask(&format!("BSS {next} MASK=0x1881"))?);
            let Some(id) = one.get("id") else { break };
            next = format!("NEXT-{id}");
            found.push(one);
        }
        Ok(networks(&found))
    }

    fn adapter(&self) -> io::Result<String> {
        let peer = self.socket.peer_addr()?;
        let name = peer.as_pathname().and_then(Path::file_name);
        name.map(|name| name.to_string_lossy().into_owned()).ok_or_else(|| io::ErrorKind::NotFound.into())
    }
}

fn fields(text: &str) -> BTreeMap<String, String> {
    text.lines()
        .filter_map(|line| line.split_once('='))
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect()
}

/// wpa_supplicant writes unusual bytes of a name as \xNN.
fn name(text: &str) -> Vec<u8> {
    let mut bytes = Vec::new();
    let mut rest = text.as_bytes();
    while let [first, tail @ ..] = rest {
        rest = tail;
        if *first != b'\\' {
            bytes.push(*first);
            continue;
        }
        let [kind, tail @ ..] = rest else { break };
        rest = tail;
        match kind {
            b'n' => bytes.push(b'\n'),
            b'r' => bytes.push(b'\r'),
            b't' => bytes.push(b'\t'),
            b'e' => bytes.push(0x1b),
            b'x' if rest.len() >= 2 => {
                let digits = std::str::from_utf8(&rest[..2]).ok();
                bytes.extend(digits.and_then(|digits| u8::from_str_radix(digits, 16).ok()));
                rest = &rest[2..];
            }
            other => bytes.push(*other),
        }
    }
    bytes
}

/// That name for the screen.
pub fn shown(text: &str) -> String {
    crate::clean(&String::from_utf8_lossy(&name(text)))
}

fn networks(found: &[BTreeMap<String, String>]) -> Vec<Network> {
    let mut best: BTreeMap<String, Network> = BTreeMap::new();
    for one in found {
        let bytes = one.get("ssid").map(|text| name(text)).unwrap_or_default();
        // A hidden network has no name, or one of zeros.
        if bytes.iter().all(|byte| *byte == 0) || bytes.len() > 32 {
            continue;
        }
        let flags = one.get("flags").map(String::as_str).unwrap_or_default();
        let security = if flags.contains("PSK") || flags.contains("SAE") {
            Security::Password
        } else if ["WPA", "RSN", "WEP", "OWE", "OSEN"].iter().any(|kind| flags.contains(kind)) {
            Security::Unsupported
        } else {
            Security::Open
        };
        let network = Network {
            id: hex(&bytes),
            name: crate::clean(&String::from_utf8_lossy(&bytes)),
            security,
            signal: one.get("level").and_then(|level| level.parse().ok()).unwrap_or(-100),
        };
        best.entry(network.id.clone())
            .and_modify(|known| {
                if known.signal < network.signal {
                    *known = network.clone();
                }
            })
            .or_insert(network);
    }
    let mut networks: Vec<_> = best.into_values().collect();
    networks.sort_by_key(|network| -network.signal);
    networks.truncate(64);
    networks
}

/// What to say about an event that ends an attempt, or nothing.
pub fn failure(event: &str) -> Option<&'static str> {
    // WPA3 checks the password first: kind 3, refused with a wrong answer (15).
    if event.starts_with("CTRL-EVENT-AUTH-REJECT")
        && event.contains("auth_type=3 ")
        && event.split(' ').any(|word| word == "status_code=15")
    {
        return Some("The password is wrong.");
    }
    if !event.starts_with("CTRL-EVENT-SSID-TEMP-DISABLED") {
        return None;
    }
    Some(if event.contains("reason=WRONG_KEY") {
        "The password is wrong."
    } else {
        "The network refused this machine. The password may be wrong."
    })
}

/// Whether the event shows that the network is there.
pub fn reached(event: &str) -> bool {
    event.starts_with("SME: Trying to authenticate with") || event.starts_with("Trying to associate with")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn a_name_can_hold_any_byte() {
        assert_eq!(name("caf\\xc3\\xa9 \\\\ \\\"x\\\""), b"caf\xc3\xa9 \\ \"x\"");
        assert_eq!(name(r"\e[2J\n"), b"\x1b[2J\n");
        assert_eq!(name(r"\x4"), b"x4");
        assert_eq!(shown(r#"Lab \"5 GHz\" \e"#), "Lab \"5 GHz\" ?");
    }

    #[test]
    fn each_network_shows_once_and_without_control_characters() {
        let one = |ssid: &str, level: &str, flags: &str| {
            fields(&format!("id=1\nlevel={level}\nflags={flags}\nssid={ssid}\n"))
        };
        let networks = networks(&[
            one("Home", "-70", "[WPA2-PSK-CCMP][ESS]"),
            one("Guests", "-60", "[ESS]"),
            one("Home", "-40", "[WPA2-PSK+SAE-CCMP][ESS]"),
            one(r"\x00\x00", "-10", "[ESS]"),
            one("", "-10", "[ESS]"),
            one("Work", "-80", "[WPA2-EAP-CCMP][ESS]"),
            one(r"\e[2J", "-90", "[WEP][ESS]"),
        ]);
        let shown: Vec<_> = networks.iter().map(|one| (one.name.as_str(), one.security, one.signal)).collect();
        assert_eq!(
            shown,
            [
                ("Home", Security::Password, -40),
                ("Guests", Security::Open, -60),
                ("Work", Security::Unsupported, -80),
                ("?[2J", Security::Unsupported, -90),
            ]
        );
        assert_eq!(networks[0].id, "486f6d65");
    }

    #[test]
    fn only_a_refusal_ends_an_attempt() {
        assert_eq!(failure("CTRL-EVENT-SCAN-STARTED "), None);
        let rejected = "CTRL-EVENT-AUTH-REJECT 02:00:00:00:01:00 auth_type=3 auth_transaction=2 status_code=1";
        assert_eq!(failure(&format!("{rejected}5")), Some("The password is wrong."));
        assert_eq!(failure(&format!("{rejected}7")), None);
        assert!(reached("SME: Trying to authenticate with 02:00:00:00:01:00 (SSID='x' freq=2412 MHz)"));
        assert!(!reached("CTRL-EVENT-NETWORK-NOT-FOUND "));
        let refused = "CTRL-EVENT-SSID-TEMP-DISABLED id=0 ssid=\"x\" auth_failures=1 duration=10 reason=";
        assert_eq!(failure(&format!("{refused}WRONG_KEY")), Some("The password is wrong."));
        assert!(failure(&format!("{refused}CONN_FAILED")).unwrap().contains("may be wrong"));
    }
}
