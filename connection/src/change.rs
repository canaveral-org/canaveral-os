//! Settings that an operator sends over the network that they change.
//!
//! They can cut the machine off, so it only tries them. When they do not work,
//! or when nobody keeps them in time, it goes back to the saved ones. They are
//! saved only when somebody keeps them, so a restart goes back as well. The
//! machine counts the time itself, because nobody may be able to reach it.
use crate::{
    answer::{self, Failed},
    settings::{self, Fixed, Settings},
    status::{self, RUN},
};
use nix::fcntl::Flock;
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, BufRead, Read, Write},
    net::IpAddr,
    path::{Path, PathBuf},
    process::Command,
    thread::sleep,
    time::{Duration, Instant},
};

const LONGEST_REQUEST: u64 = 4 * 1024;
/// So that the answer still leaves over the old connection.
const BEFORE: Duration = Duration::from_secs(2);
/// The old address can stay for a moment after a change.
const SETTLE: Duration = Duration::from_secs(2);
/// How long somebody has to keep settings that seem to work.
const PATIENCE: Duration = Duration::from_secs(120);
/// Between two attempts to go back.
const AGAIN: Duration = Duration::from_secs(5);

#[derive(Debug, Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", deny_unknown_fields)]
enum Asked {
    Look {},
    /// Without settings, every port asks its network.
    Try {
        id: String,
        settings: Option<Wanted>,
    },
    Keep {
        id: String,
    },
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Said {
    Network(Network),
    Accepted,
    /// The change that this names is not there any more.
    Changed,
    /// Other settings are being tried.
    Busy,
}

/// Settings without the ones for Wi-Fi. A Wi-Fi adapter keeps its network, so
/// that no password goes this way.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Wanted {
    pub port: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub router: Option<IpAddr>,
    #[serde(default)]
    pub name_servers: Vec<IpAddr>,
}

#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Network {
    #[serde(skip_serializing_if = "Option::is_none")]
    settings: Option<Wanted>,
    #[serde(skip_serializing_if = "Option::is_none")]
    change: Option<Shown>,
}

#[derive(Debug, PartialEq, Serialize)]
struct Shown {
    id: String,
    state: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum State {
    Trying,
    Waiting,
    Kept,
    Undone,
}

/// The last change since the machine started.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Change {
    pub id: String,
    pub state: State,
    pub message: Option<String>,
    /// The run of the service that tries it.
    pub run: String,
    /// Whether the machine may still use the settings that nobody kept.
    pub in_use: bool,
}

/// Where that change is kept. Whoever writes it holds the lock.
pub(crate) struct Changes(pub PathBuf);

impl Changes {
    fn here() -> Self {
        Self(Path::new(RUN).join("network.json"))
    }

    pub fn last(&self) -> Option<Change> {
        serde_json::from_slice(&fs::read(&self.0).ok()?).ok()
    }

    pub fn write(&self, change: &Change) -> io::Result<()> {
        eprintln!("canaveral-connection: network change {} is {:?}", change.id, change.state);
        settings::replace(&self.0, &serde_json::to_string(change)?, 0o600)
    }

    /// The change that this run of the service has to clean up.
    fn left_by(&self, run: &str) -> Option<Change> {
        self.last().filter(|last| last.run == run && last.in_use)
    }

    /// Ends a change with `put`, which uses the saved settings again. When that
    /// fails, the next call does it again.
    pub fn go_back(&self, id: &str, why: &str, put: impl FnOnce() -> io::Result<()>) -> io::Result<()> {
        let change = self.last();
        // Somebody chose other settings since then.
        if change.as_ref().is_some_and(|change| change.id != id || !change.in_use) {
            return Ok(());
        }
        let undone = change.map(|change| Change { state: State::Undone, message: Some(why.into()), ..change });
        // First, because nobody may keep settings that the machine gives up.
        let told = undone.as_ref().map_or(Ok(()), |undone| self.write(undone));
        put()?;
        told?;
        undone.map_or(Ok(()), |undone| self.write(&Change { in_use: false, ..undone }))
    }

    /// Whether a change with this name began before, and is not undone.
    pub fn known(&self, id: &str) -> Option<bool> {
        self.last().filter(|last| last.id == id).map(|last| last.state != State::Undone)
    }

    /// Starts a change, or says why not. With the lock, nobody else tries one
    /// that has not got as far as waiting.
    pub fn begin(&self, id: &str, run: &str) -> io::Result<Option<()>> {
        if self.last().is_some_and(|last| last.state == State::Waiting) {
            return Ok(None);
        }
        self.write(&Change { id: id.into(), state: State::Trying, message: None, run: run.into(), in_use: true })?;
        Ok(Some(()))
    }

    /// The change, if it still waits for somebody to keep it.
    fn waiting(&self, id: &str) -> Option<Change> {
        self.last().filter(|last| last.id == id && last.state == State::Waiting)
    }
}

impl From<&Settings> for Wanted {
    fn from(used: &Settings) -> Self {
        Self {
            port: used.adapter.clone(),
            address: used.fixed.as_ref().map(|fixed| format!("{}/{}", fixed.address, fixed.prefix)),
            router: used.fixed.as_ref().and_then(|fixed| fixed.router),
            name_servers: used.dns.clone(),
        }
    }
}

impl Wanted {
    /// The whole settings, with the Wi-Fi network that this adapter has now.
    pub fn settings(&self, now: Option<&Settings>) -> Result<Settings, String> {
        let fixed = match self.address.as_deref() {
            None if self.router.is_some() => return Err("A router needs an address of this machine.".into()),
            None => None,
            Some(text) => {
                let parts = text.split_once('/').and_then(|(address, prefix)| {
                    Some(Fixed { address: address.parse().ok()?, prefix: prefix.parse().ok()?, router: self.router })
                });
                Some(parts.ok_or("This is not an address with the length of its prefix.")?)
            }
        };
        let settings = Settings {
            adapter: self.port.clone(),
            wifi: now.filter(|now| now.adapter == self.port).and_then(|now| now.wifi.clone()),
            fixed,
            dns: self.name_servers.clone(),
        };
        settings.check().map(|()| settings)
    }
}

/// Answers one request, and tries new settings after that.
pub fn serve(from: impl Read, mut to: impl Write) -> io::Result<()> {
    let mut line = Vec::new();
    io::BufReader::new(from.take(LONGEST_REQUEST)).read_until(b'\n', &mut line)?;
    let request = serde_json::from_slice(&line).map_err(|_| io::Error::other("this is not a request"))?;
    let mut say = |said: Said| {
        let mut line = serde_json::to_vec(&said)?;
        line.push(b'\n');
        to.write_all(&line)?;
        to.flush()
    };
    let changes = Changes::here();
    match request {
        Asked::Look {} => {
            let change = changes.last();
            say(Said::Network(Network {
                settings: status::current().as_ref().map(Wanted::from),
                change: change.map(|Change { id, state, message, .. }| Shown { id, state, message }),
            }))
        }
        Asked::Keep { id } => say(keep(&changes, &id)?),
        Asked::Try { id, settings } => {
            if id.len() != 36 || !id.bytes().all(|letter| letter == b'-' || letter.is_ascii_hexdigit()) {
                return Err(io::Error::other("this change has no usable name"));
            }
            // A repeat of the request, also while its first one still tries.
            match changes.known(&id) {
                Some(true) => return say(Said::Accepted),
                Some(false) => return say(Said::Changed),
                None => {}
            }
            // The screen, or another change, may be trying settings now.
            let Some(alone) = answer::alone_now()? else { return say(Said::Busy) };
            let run = std::env::var("INVOCATION_ID").unwrap_or_default();
            match changes.begin(&id, &run)? {
                None => say(Said::Busy),
                Some(()) => {
                    // Without a caller the change goes on. Nobody keeps it then.
                    let _ = say(Said::Accepted);
                    sleep(BEFORE);
                    if let Err(why) = attempt(settings.as_ref()) {
                        return go_back(&changes, &id, &why, alone);
                    }
                    let trying = changes.last().ok_or(io::ErrorKind::NotFound)?;
                    changes.write(&Change { state: State::Waiting, ..trying })?;
                    drop(alone);
                    wait(&changes, &id)
                }
            }
        }
    }
}

fn keep(changes: &Changes, id: &str) -> io::Result<Said> {
    let Some(_alone) = answer::alone_now()? else { return Ok(Said::Busy) };
    let Some(change) = changes.last().filter(|last| last.id == id) else { return Ok(Said::Changed) };
    Ok(match change.state {
        State::Trying => Said::Busy,
        State::Undone => Said::Changed,
        State::Kept => Said::Accepted,
        State::Waiting => {
            answer::save(status::current().as_ref())?;
            changes.write(&Change { state: State::Kept, in_use: false, ..change })?;
            Said::Accepted
        }
    })
}

/// Uses the settings, and says why they do not work.
fn attempt(wanted: Option<&Wanted>) -> Result<(), String> {
    let now = status::current();
    let settings = wanted.map(|wanted| wanted.settings(now.as_ref())).transpose()?;
    let tried = match &settings {
        Some(settings) => answer::try_out(settings, SETTLE),
        None => answer::try_automatic(SETTLE),
    };
    tried.map_err(|Failed(why, _)| why)
}

fn wait(changes: &Changes, id: &str) -> io::Result<()> {
    let end = Instant::now() + PATIENCE;
    while changes.waiting(id).is_some() {
        if Instant::now() >= end {
            let alone = answer::alone()?;
            // Somebody may have kept them while this waited for the lock.
            if changes.waiting(id).is_none() {
                break;
            }
            let why = "Nobody kept the new settings in time. The machine may have been out of reach with them.";
            return go_back(changes, id, why, alone);
        }
        sleep(Duration::from_millis(500));
    }
    Ok(())
}

/// Uses the saved settings again, and tries that until it works. Nobody can
/// reach the machine before that. Between two attempts it lets go of the lock,
/// so that somebody can choose settings on the screen.
fn go_back(changes: &Changes, id: &str, why: &str, mut alone: Flock<File>) -> io::Result<()> {
    while let Err(error) = changes.go_back(id, why, || answer::put_back(answer::saved().as_ref())) {
        eprintln!("canaveral-connection: cannot go back yet: {error}");
        // A machine that turns off uses the saved settings when it starts.
        if turns_off() {
            break;
        }
        drop(alone);
        sleep(AGAIN);
        alone = answer::alone()?;
    }
    Ok(())
}

fn turns_off() -> bool {
    let state = Command::new("systemctl").arg("is-system-running").output();
    state.is_ok_and(|state| state.stdout.starts_with(b"stopping"))
}

/// After the service that tried settings ended, also when something killed it.
pub fn clean_up() -> io::Result<()> {
    let run = std::env::var("INVOCATION_ID").unwrap_or_default();
    let changes = Changes::here();
    if changes.left_by(&run).is_none() {
        return Ok(());
    }
    let alone = answer::alone()?;
    match changes.left_by(&run) {
        Some(change) => {
            // It can have stopped while it went back for another reason.
            let why = change.message.as_deref().unwrap_or("The attempt stopped before its end.");
            go_back(&changes, &change.id, why, alone)
        }
        None => Ok(()),
    }
}

/// Somebody chose settings on the screen of the machine, which count more.
/// Whoever calls this holds the lock.
pub(crate) fn replaced() -> io::Result<()> {
    let changes = Changes::here();
    let Some(change) = changes.last().filter(|last| last.in_use) else { return Ok(()) };
    // Those settings are in use now, so there is nothing to put back.
    changes.go_back(&change.id, "Somebody chose other settings at the machine itself.", || Ok(()))
}
