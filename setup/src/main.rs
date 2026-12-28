use canaveral_setup::{
    disks::{Disk, System},
    find, install,
    keys::{hex, random, Medium},
    link::PORT,
    machine::Machine,
    plan::Plan,
    serve::{Host, Setup},
};
use std::{
    fs, io,
    net::{TcpListener, UdpSocket},
    process::Command,
};

struct ThisMachine {
    system: System,
    packs: String,
}

impl Host for ThisMachine {
    fn look(&self) -> io::Result<(Machine, Vec<Disk>)> {
        // A disk that was plugged in a moment ago may not have its name yet.
        Command::new("udevadm").args(["settle", "--timeout=10"]).status()?;
        Ok((Machine::read(&self.system, &self.packs), self.system.disks()?))
    }

    fn install(
        &self,
        plan: &Plan,
        disk: &Disk,
        packs: &[String],
        step: &mut dyn FnMut(install::Step),
    ) -> Result<Option<String>, install::Trouble> {
        install::install(plan, disk, packs, step)
    }

    fn restart(&self) {
        if let Err(error) = Command::new("systemctl").arg("reboot").status() {
            eprintln!("canaveral-setup: could not restart the machine: {error}");
        }
    }
}

fn serve() -> Result<(), String> {
    let settings =
        fs::read(Medium::PARTITION).map_err(|error| format!("the settings of this medium cannot be read: {error}"))?;
    let medium = Medium::parse(&settings)?;
    let release = fs::read_to_string("/usr/lib/os-release")
        .ok()
        .and_then(|text| {
            let line = text.lines().find_map(|line| line.strip_prefix("IMAGE_VERSION="))?;
            Some(line.trim_matches('"').to_owned())
        })
        .ok_or("the medium does not name its release")?;
    let packs = fs::read_to_string("/usr/lib/canaveral-os/driver-packs.modules")
        .map_err(|error| format!("the medium does not list its drivers: {error}"))?;
    let listener = TcpListener::bind(("::", PORT)).map_err(|error| format!("cannot listen: {error}"))?;
    // Without this the operator can still type the address.
    match UdpSocket::bind(("::", PORT)) {
        Ok(socket) => {
            let id = medium.id.clone();
            std::thread::spawn(move || find::listen(&socket, &id));
        }
        Err(error) => eprintln!("canaveral-setup: this machine cannot be found by itself: {error}"),
    }
    eprintln!("canaveral-setup: waiting for the operator of medium {}", medium.id);
    Setup::new(ThisMachine { system: System::default(), packs }, medium, hex(&random::<16>()), release)
        .listen(&listener)
}

fn main() {
    if let Err(problem) = serve() {
        eprintln!("canaveral-setup: {problem}");
        std::process::exit(1);
    }
}
