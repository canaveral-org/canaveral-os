//! Waits for the operator, and does one thing at a time.
use crate::{
    disks::Disk,
    install::{Step, Trouble},
    keys::Medium,
    link::{accept, ServerLink},
    machine::Machine,
    plan::{refusal, Plan, Refusal},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io,
    net::{Shutdown, TcpListener, TcpStream},
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

/// Connections of somebody who has not shown the operator's key yet.
pub(crate) const MOST_STRANGERS: usize = 64;
/// The operator's CLI needs a fraction of a second.
const HANDSHAKE: Duration = Duration::from_secs(10);
/// How often a waiting CLI hears that the machine is still there.
const SIGN_OF_LIFE: Duration = Duration::from_secs(5);

#[derive(Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    /// Say what this machine is.
    Describe,
    /// Install what the operator approved.
    Install { plan: Box<Plan> },
    /// Say how the installation goes, until it ends.
    Follow,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Description {
    pub medium: String,
    pub start: String,
    pub release: String,
    pub identity: String,
    pub machine: Machine,
    pub disks: Vec<Disk>,
    pub progress: Progress,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Waiting,
    Checking,
    Writing,
    Verifying,
    Finishing,
    /// Installed. The machine starts from its disk now.
    Restarting,
    /// Nothing was written.
    Refused,
    /// The disk may be half written.
    Failed,
}

impl Stage {
    pub fn is_busy(self) -> bool {
        matches!(self, Self::Checking | Self::Writing | Self::Verifying | Self::Finishing)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub stage: Stage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<Refusal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    /// How to recognise the machine later. Known from the first write on, so an
    /// operator who loses the machine after that can still reach it. After a
    /// power cut the next installation can say something else, and that counts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    /// The public half of its key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_key: Option<String>,
}

impl Progress {
    fn new(stage: Stage, disk: Option<String>) -> Self {
        Self { stage, disk, problem: None, warning: None, machine_id: None, machine_key: None }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reply {
    Description(Box<Description>),
    Progress(Progress),
    Problem(Refusal),
}

/// The machine that this program runs on. Tests use another one.
pub trait Host: Send + Sync + 'static {
    fn look(&self) -> io::Result<(Machine, Vec<Disk>)>;
    fn install(
        &self,
        plan: &Plan,
        disk: &Disk,
        packs: &[String],
        step: &mut dyn FnMut(Step),
    ) -> Result<Option<String>, Trouble>;
    fn restart(&self);
}

pub struct Setup<H> {
    pub host: H,
    pub medium: Medium,
    /// New at each start of the machine.
    pub start: String,
    pub release: String,
    work: Mutex<(Progress, Option<Plan>)>,
    changed: Condvar,
}

impl<H: Host> Setup<H> {
    pub fn new(host: H, medium: Medium, start: String, release: String) -> Arc<Self> {
        let waiting = Progress::new(Stage::Waiting, None);
        Arc::new(Self { host, medium, start, release, work: Mutex::new((waiting, None)), changed: Condvar::new() })
    }

    pub fn listen(self: &Arc<Self>, listener: &TcpListener) -> Result<(), String> {
        let config = crate::link::server(&self.medium.key, &self.medium.operator)?;
        let strangers = Arc::new(Mutex::new(VecDeque::<(usize, TcpStream)>::new()));
        for (number, stream) in listener.incoming().enumerate() {
            let Ok((stream, same)) = stream.and_then(|stream| Ok((stream.try_clone()?, stream))) else { continue };
            {
                let mut strangers = strangers.lock().expect("no thread panics");
                // The new one can be the operator. Whoever has been silent for
                // longest is not, so nobody can keep the operator out by waiting.
                if strangers.len() >= MOST_STRANGERS {
                    if let Some((_, oldest)) = strangers.pop_front() {
                        let _ = oldest.shutdown(Shutdown::Both);
                    }
                }
                strangers.push_back((number, same));
            }
            let (setup, config, strangers) = (self.clone(), config.clone(), strangers.clone());
            std::thread::spawn(move || {
                let link = accept(config, stream, HANDSHAKE);
                strangers.lock().expect("no thread panics").retain(|(other, _)| *other != number);
                let _ = link.and_then(|mut link| setup.talk(&mut link));
            });
        }
        Ok(())
    }

    fn talk(self: &Arc<Self>, link: &mut ServerLink) -> io::Result<()> {
        while let Some(request) = link.receive::<Request>()? {
            match request {
                Request::Describe => {
                    let reply = self.describe().map_or_else(
                        |error| {
                            Reply::Problem(refusal(
                                "unreadable",
                                format!("The machine cannot list its disks: {error}."),
                            ))
                        },
                        |description| Reply::Description(Box::new(description)),
                    );
                    link.send(&reply)?;
                }
                Request::Install { plan } => match self.begin(*plan) {
                    Ok(()) => self.follow(link)?,
                    Err(problem) => link.send(&Reply::Problem(problem))?,
                },
                Request::Follow => self.follow(link)?,
            }
        }
        Ok(())
    }

    fn describe(&self) -> io::Result<Description> {
        let (machine, disks) = self.host.look()?;
        Ok(Description {
            medium: self.medium.id.clone(),
            start: self.start.clone(),
            release: self.release.clone(),
            identity: machine.identity(),
            machine,
            disks,
            progress: self.work.lock().expect("no thread panics").0.clone(),
        })
    }

    /// Starts the installation, which goes on when the CLI goes away. Asking
    /// again for the same one follows it.
    fn begin(self: &Arc<Self>, plan: Plan) -> Result<(), Refusal> {
        {
            let mut work = self.work.lock().expect("no thread panics");
            if work.0.stage.is_busy() || work.0.stage == Stage::Restarting {
                return if work.1.as_ref() == Some(&plan) {
                    Ok(())
                } else {
                    Err(refusal("busy", "The machine is already being installed."))
                };
            }
            *work = (Progress::new(Stage::Checking, Some(plan.disk.id.clone())), Some(plan.clone()));
        }
        let setup = self.clone();
        std::thread::spawn(move || {
            if setup.carry_out(&plan) {
                // Give the CLI time to hear that it worked.
                std::thread::sleep(Duration::from_secs(3));
                setup.host.restart();
            }
        });
        Ok(())
    }

    fn carry_out(&self, plan: &Plan) -> bool {
        let checked = self
            .host
            .look()
            .map_err(|error| refusal("unreadable", format!("The machine cannot list its disks: {error}.")))
            .and_then(|(machine, disks)| {
                let disk = plan.check(&self.start, &self.release, &machine, &disks)?.clone();
                Ok((machine, disk))
            });
        let (machine, disk) = match checked {
            Ok(checked) => checked,
            Err(problem) => {
                self.report(|progress| {
                    progress.stage = Stage::Refused;
                    progress.problem = Some(problem);
                });
                return false;
            }
        };
        let mut step = |step| {
            self.report(|progress| {
                progress.stage = match step {
                    Step::Writing { id, key } => {
                        progress.machine_id = Some(id);
                        progress.machine_key = Some(key);
                        Stage::Writing
                    }
                    Step::Verifying => Stage::Verifying,
                    Step::Finishing => Stage::Finishing,
                }
            });
        };
        let result = self.host.install(plan, &disk, &machine.driver_packs, &mut step);
        let installed = result.is_ok();
        self.report(|progress| match result {
            Ok(warning) => {
                progress.stage = Stage::Restarting;
                progress.warning = warning;
            }
            Err(Trouble::Refused(problem)) => {
                progress.stage = Stage::Refused;
                progress.problem = Some(problem);
            }
            Err(Trouble::Failed(message)) => {
                progress.stage = Stage::Failed;
                progress.problem = Some(refusal("not_installed", format!("The installation failed: {message}")));
            }
        });
        installed
    }

    fn report(&self, change: impl FnOnce(&mut Progress)) {
        let mut work = self.work.lock().expect("no thread panics");
        change(&mut work.0);
        eprintln!("canaveral-setup: {:?}", work.0.stage);
        self.changed.notify_all();
    }

    fn follow(&self, link: &mut ServerLink) -> io::Result<()> {
        let mut said = None;
        loop {
            let progress = {
                let work = self.work.lock().expect("no thread panics");
                let (work, _) = self
                    .changed
                    .wait_timeout_while(work, SIGN_OF_LIFE, |work| {
                        said.as_ref() == Some(&work.0) && work.0.stage.is_busy()
                    })
                    .expect("no thread panics");
                work.0.clone()
            };
            link.send(&Reply::Progress(progress.clone()))?;
            if !progress.stage.is_busy() {
                return Ok(());
            }
            said = Some(progress);
        }
    }
}
