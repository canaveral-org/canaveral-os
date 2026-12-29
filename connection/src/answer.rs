//! The half that runs as root. It answers the requests of the screen, one line
//! of JSON each, and starts the machine with the settings that were saved.
use crate::{
    change,
    settings::{self, Settings},
    status::{self, Adapter, RUN, STATE},
    wifi::{self, Control, CONTROL},
    Answer, Request,
};
use nix::fcntl::{Flock, FlockArg};
use std::{
    fs::{self, File},
    io::{self, BufRead, Read, Write},
    net::{IpAddr, UdpSocket},
    os::unix::{fs::DirBuilderExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};

const NETWORK: &str = "/run/systemd/network/50-canaveral-connection.network";
const PROGRAM: &str = "/usr/lib/canaveral-wifi/wpa_supplicant";
const LONGEST_REQUEST: u64 = 16 * 1024;

/// Why an attempt did not work, and whether the settings can still be right.
pub(crate) struct Failed(pub String, pub bool);

pub fn serve(from: impl Read, mut to: impl Write) -> io::Result<()> {
    let mut from = io::BufReader::new(from);
    loop {
        let mut line = Vec::new();
        if from.by_ref().take(LONGEST_REQUEST).read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        // The screen sends nothing else, so this is not the screen.
        let request = serde_json::from_slice(&line).map_err(|_| io::Error::other("this is not a request"))?;
        let mut said = serde_json::to_vec(&answer(&request))?;
        said.push(b'\n');
        to.write_all(&said)?;
        to.flush()?;
    }
}

fn answer(request: &Request) -> Answer {
    let wrong = |error: io::Error| Answer::Problem { text: format!("This did not work: {error}"), may_keep: false };
    match request {
        Request::Look {} => Answer::Status(status::look()),
        Request::Scan { adapter } => match scan(adapter) {
            Ok(networks) => Answer::Networks(networks),
            Err(error) => wrong(error),
        },
        Request::Connect { settings, keep } => match connect(settings, *keep) {
            Ok(()) => Answer::Connected,
            Err(Failed(text, may_keep)) => Answer::Problem { text, may_keep },
        },
        Request::Forget {} => match forget() {
            Ok(()) => Answer::Connected,
            Err(error) => wrong(error),
        },
    }
}

fn find(id: &str) -> Option<Adapter> {
    status::look().adapters.into_iter().find(|adapter| adapter.id == id)
}

fn scan(id: &str) -> io::Result<Vec<wifi::Network>> {
    let adapter = find(id).filter(|adapter| adapter.wifi);
    let adapter = adapter.ok_or_else(|| io::Error::other("the Wi-Fi adapter is gone"))?;
    control(&adapter.name)?.scan()
}

/// The program for Wi-Fi may still be starting.
fn control(adapter: &str) -> io::Result<Control> {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        match Control::open(Path::new(CONTROL), adapter) {
            Err(_) if Instant::now() < end => sleep(Duration::from_millis(250)),
            Err(_) => return Err(io::Error::other("the Wi-Fi adapter does not answer")),
            opened => return opened,
        }
    }
}

/// A new screen can start while the change of the one before still runs. That
/// one has settings that nobody tried yet, so this one waits for its end.
pub(crate) fn alone() -> io::Result<Flock<File>> {
    Flock::lock(lock_file()?, FlockArg::LockExclusive).map_err(|(_, error)| error.into())
}

/// The same without waiting, or nothing when another change runs.
pub(crate) fn alone_now() -> io::Result<Option<Flock<File>>> {
    match Flock::lock(lock_file()?, FlockArg::LockExclusiveNonblock) {
        Ok(lock) => Ok(Some(lock)),
        Err((_, nix::errno::Errno::EWOULDBLOCK)) => Ok(None),
        Err((_, error)) => Err(error.into()),
    }
}

fn lock_file() -> io::Result<File> {
    folders()?;
    File::create(Path::new(RUN).join("connection.lock"))
}

fn forget() -> io::Result<()> {
    let _alone = alone()?;
    let before = status::current();
    let done = put(None).and_then(|()| save(None));
    if done.is_err() {
        put_back(before.as_ref())?;
        return done;
    }
    change::replaced()
}

fn broken(error: io::Error) -> Failed {
    Failed(format!("This did not work: {error}"), false)
}

fn connect(settings: &Settings, keep: bool) -> Result<(), Failed> {
    settings.check().map_err(|text| Failed(text, false))?;
    let _alone = alone().map_err(broken)?;
    let before = status::current();
    let done = match try_out(settings, Duration::ZERO) {
        Err(Failed(_, true)) if keep => save(Some(settings)).map_err(broken),
        Err(failed) => Err(failed),
        Ok(()) => save(Some(settings)).map_err(broken),
    };
    if done.is_err() {
        // A mistake must not cost the machine the connection that it had.
        put_back(before.as_ref()).map_err(broken)?;
        return done;
    }
    change::replaced().map_err(broken)
}

/// Uses settings, and finds out whether they work. `settle` is for an address
/// that is still there from before.
pub(crate) fn try_out(settings: &Settings, settle: Duration) -> Result<(), Failed> {
    let adapter = find(&settings.adapter).ok_or(Failed("That network adapter is gone.".into(), false))?;
    if adapter.wifi != settings.wifi.is_some() {
        return Err(Failed(
            if adapter.wifi {
                "This is a Wi-Fi adapter without a network. Choose one on the screen of the machine first.".into()
            } else {
                "These settings are for another kind of adapter.".into()
            },
            false,
        ));
    }
    let events = match settings.wifi {
        Some(_) => {
            let events = control(&adapter.name).map_err(broken)?;
            events.tell("ATTACH").map_err(broken)?;
            Some(events)
        }
        None => None,
    };
    put(Some(settings)).map_err(broken)?;
    sleep(settle);
    attempt(settings, &adapter, events.as_ref())
}

/// Lets every port ask its network, and finds out whether one gives an address.
pub(crate) fn try_automatic(settle: Duration) -> Result<(), Failed> {
    put(None).map_err(broken)?;
    sleep(settle);
    let ready = || status::look().adapters.iter().any(|adapter| adapter.link && !adapter.addresses.is_empty());
    if wait_until(38, ready) {
        return Ok(());
    }
    Err(Failed("No network gives this machine an address.".into(), true))
}

fn wait_until(seconds: u64, mut ready: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + Duration::from_secs(seconds);
    loop {
        if ready() {
            return true;
        }
        if Instant::now() >= end {
            return false;
        }
        sleep(Duration::from_millis(500));
    }
}

fn attempt(settings: &Settings, adapter: &Adapter, events: Option<&Control>) -> Result<(), Failed> {
    let mut last = Adapter::default();
    let mut look = || {
        last = find(&adapter.id).unwrap_or_default();
        last.clone()
    };
    if let Some(events) = events {
        let (mut refused, mut reached) = (None, false);
        let linked = wait_until(30, || {
            while let Some(event) = events.event(Duration::from_millis(50)) {
                refused = refused.or(wifi::failure(&event));
                reached |= wifi::reached(&event);
            }
            refused.is_some() || look().link
        });
        if let Some(refused) = refused {
            return Err(Failed(refused.into(), false));
        }
        if !linked {
            let why = if reached {
                "That Wi-Fi network does not let this machine in. The password may be wrong."
            } else {
                "That Wi-Fi network is out of reach, or has another name."
            };
            return Err(Failed(why.into(), true));
        }
    } else if !wait_until(8, || look().link) {
        return Err(Failed(format!("No cable is connected to {}.", adapter.name), true));
    }

    let wanted = settings.fixed.as_ref().map(|fixed| fixed.address.to_string());
    let addressed = wait_until(30, || {
        let addresses = look().addresses;
        wanted.as_ref().map_or(!addresses.is_empty(), |wanted| addresses.contains(wanted))
    });
    if !addressed {
        return Err(match wanted {
            Some(wanted) => Failed(format!("This machine could not take the address {wanted}."), true),
            None => Failed("The network gives this machine no address. Enter one yourself.".into(), true),
        });
    }
    let router = settings.fixed.as_ref().map_or(last.router, |fixed| fixed.router);
    match router {
        Some(IpAddr::V4(router)) if !wait_until(8, || answers(router.into(), &adapter.name)) => {
            Err(Failed(format!("The router {router} does not answer."), true))
        }
        _ => Ok(()),
    }
}

/// Whether the kernel learned the hardware address of the router. That works
/// also when the router drops every other question.
fn answers(router: IpAddr, adapter: &str) -> bool {
    if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
        // Another adapter can be in the same network.
        #[cfg(target_os = "linux")]
        let _ = nix::sys::socket::setsockopt(&socket, nix::sys::socket::sockopt::BindToDevice, &adapter.into());
        let _ = socket.send_to(&[], (router, 9));
    }
    knows(&fs::read_to_string("/proc/net/arp").unwrap_or_default(), &router.to_string(), adapter)
}

pub(crate) fn knows(table: &str, router: &str, adapter: &str) -> bool {
    table.lines().skip(1).any(|line| {
        let fields: Vec<_> = line.split_whitespace().collect();
        matches!(fields[..], [address, _, flags, _, _, name] if address == router && name == adapter
            && u32::from_str_radix(flags.trim_start_matches("0x"), 16).is_ok_and(|flags| flags & 2 != 0))
    })
}

fn file_for(adapter: &str) -> PathBuf {
    Path::new(RUN).join("wifi").join(format!("{adapter}.conf"))
}

/// Uses new settings from now on, until the machine restarts. Every Wi-Fi
/// adapter has to follow. One that is late could still have its old network, so
/// that somebody keeps settings over a connection that ends after that.
fn put(settings: Option<&Settings>) -> io::Result<()> {
    all_followed(use_now(settings)?)
}

/// Uses settings again that worked before. Only their own adapter has to follow,
/// because nothing else may keep the machine out of reach.
pub(crate) fn put_back(settings: Option<&Settings>) -> io::Result<()> {
    own_followed(settings, use_now(settings)?)
}

pub(crate) fn all_followed(late: Vec<(String, io::Error)>) -> io::Result<()> {
    late.into_iter().next().map_or(Ok(()), |(_, error)| Err(error))
}

pub(crate) fn own_followed(settings: Option<&Settings>, mut late: Vec<(String, io::Error)>) -> io::Result<()> {
    late.retain(|(adapter, _)| settings.is_some_and(|settings| settings.adapter == *adapter));
    all_followed(late)
}

/// Returns the Wi-Fi adapters that did not follow. The other ports do.
fn use_now(settings: Option<&Settings>) -> io::Result<Vec<(String, io::Error)>> {
    write(settings)?;
    let mut late = Vec::new();
    for adapter in status::adapters(Path::new("/")).into_iter().filter(|adapter| adapter.wifi) {
        // Without the driver pack nothing listens here.
        let Ok(control) = Control::open(Path::new(CONTROL), &adapter.name) else { continue };
        if let Err(error) = control.tell("RECONFIGURE") {
            eprintln!("canaveral-connection: {}: {error}", adapter.name);
            let why = format!("the Wi-Fi adapter {} does not take new settings", adapter.name);
            late.push((adapter.id, io::Error::other(why)));
        }
    }
    run(Command::new("networkctl").arg("reload"))?;
    Ok(late)
}

fn write(settings: Option<&Settings>) -> io::Result<()> {
    folders()?;
    let used = Path::new(RUN).join("connection.json");
    match settings {
        Some(settings) => {
            settings::replace(Path::new(NETWORK), &settings.network_file(), 0o644)?;
            settings::replace(&used, &serde_json::to_string(settings)?, 0o600)?;
        }
        None => {
            settings::remove(Path::new(NETWORK))?;
            settings::remove(&used)?;
        }
    }
    for adapter in status::adapters(Path::new("/")).iter().filter(|adapter| adapter.wifi) {
        write_wifi(adapter, settings)?;
    }
    Ok(())
}

fn write_wifi(adapter: &Adapter, settings: Option<&Settings>) -> io::Result<()> {
    let own = settings.filter(|settings| settings.adapter == adapter.id);
    settings::replace(&file_for(&adapter.name), &settings::wifi_file(own.and_then(|own| own.wifi.as_ref())), 0o600)
}

fn folders() -> io::Result<()> {
    fs::create_dir_all("/run/systemd/network")?;
    let private = Path::new(RUN).join("wifi");
    fs::DirBuilder::new().recursive(true).mode(0o755).create(RUN)?;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(private)
}

/// Keeps the settings for the next start. The install medium does not: people
/// lend it, and it would tell the next one the Wi-Fi password.
pub(crate) fn save(settings: Option<&Settings>) -> io::Result<()> {
    let saved = Path::new(STATE).join("connection.json");
    match settings {
        _ if status::on_medium() => Ok(()),
        Some(settings) => {
            fs::create_dir_all(STATE)?;
            settings::replace(&saved, &serde_json::to_string(settings)?, 0o600)
        }
        None => settings::remove(&saved),
    }
}

pub(crate) fn saved() -> Option<Settings> {
    settings::load(&Path::new(STATE).join("connection.json"))
}

/// Before the network starts.
pub fn restore() -> io::Result<()> {
    folders()?;
    write(saved().as_ref())
}

/// Runs the program for one Wi-Fi adapter, in place of this one.
pub fn wifi(name: &str) -> io::Result<()> {
    folders()?;
    let adapters = status::adapters(Path::new("/"));
    // Somebody can take a USB adapter out while this starts.
    let Some(adapter) = adapters.iter().find(|adapter| adapter.name == name && adapter.wifi) else {
        eprintln!("canaveral-connection: the Wi-Fi adapter {name} is gone");
        return Ok(());
    };
    write_wifi(adapter, status::current().as_ref())?;
    Err(Command::new(PROGRAM).args(["-D", "nl80211", "-i", name, "-c"]).arg(file_for(name)).exec())
}

fn run(command: &mut Command) -> io::Result<()> {
    let output = command.stdin(Stdio::null()).output()?;
    if output.status.success() {
        return Ok(());
    }
    let said = String::from_utf8_lossy(&output.stderr);
    Err(io::Error::other(crate::clean(said.lines().last().unwrap_or("networkctl failed"))))
}
