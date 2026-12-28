//! What the canaveral command does with an install medium, for the lab.
//!
//!   client prepare DIRECTORY            write new keys, and medium.json for the medium
//!   client find DIRECTORY ADDRESS       print who answers at a broadcast address
//!   client look DIRECTORY ADDRESS       print what the machine is, as JSON
//!   client install DIRECTORY ADDRESS PLAN.json
use canaveral_setup::{
    find,
    keys::{hex, random, Medium},
    link::{client, connect, public_of, ClientLink, PORT},
    plan::Plan,
    serve::{Reply, Request, Stage},
};
use std::{
    env,
    error::Error,
    fs,
    net::{TcpStream, ToSocketAddrs, UdpSocket},
    path::Path,
    time::Duration,
};

type Outcome<T> = Result<T, Box<dyn Error>>;

fn open(directory: &Path, address: &str) -> Outcome<ClientLink> {
    let medium: Medium = serde_json::from_slice(&fs::read(directory.join("medium.json"))?)?;
    let operator = fs::read_to_string(directory.join("operator.key"))?;
    let address = if address.contains(':') { address.to_owned() } else { format!("{address}:{PORT}") };
    let address = address.to_socket_addrs()?.next().ok_or("no address")?;
    let stream = TcpStream::connect_timeout(&address, Duration::from_secs(5))?;
    stream.set_read_timeout(Some(Duration::from_secs(60)))?;
    Ok(connect(client(&operator, &public_of(&medium.key)?)?, stream)?)
}

fn main() -> Outcome<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["prepare", directory] => {
            let directory = Path::new(directory);
            fs::create_dir_all(directory)?;
            let operator = hex(&random::<32>());
            let medium = Medium {
                version: 1,
                id: hex(&random::<16>()),
                operator: public_of(&operator)?,
                key: hex(&random::<32>()),
            };
            fs::write(directory.join("operator.key"), operator)?;
            fs::write(directory.join("medium.json"), serde_json::to_vec(&medium)?)?;
        }
        ["find", directory, address] => {
            let medium: Medium = serde_json::from_slice(&fs::read(Path::new(directory).join("medium.json"))?)?;
            let socket = UdpSocket::bind("0.0.0.0:0")?;
            socket.set_broadcast(true)?;
            socket.set_read_timeout(Some(Duration::from_secs(2)))?;
            socket.send_to(find::question(&medium.id).as_bytes(), (address, PORT))?;
            let mut said = [0; 128];
            while let Ok((length, from)) = socket.recv_from(&mut said) {
                if said[..length] == *find::answer(&medium.id).as_bytes() {
                    println!("{}", from.ip());
                }
            }
        }
        ["look", directory, address] => {
            let mut link = open(Path::new(directory), address)?;
            link.send(&Request::Describe)?;
            match link.receive()?.ok_or("the machine hung up")? {
                Reply::Description(description) => println!("{}", serde_json::to_string_pretty(&description)?),
                _ => return Err("an unexpected answer".into()),
            }
        }
        ["install", directory, address, plan] => {
            let plan: Box<Plan> = serde_json::from_slice(&fs::read(plan)?)?;
            let mut link = open(Path::new(directory), address)?;
            link.send(&Request::Install { plan })?;
            loop {
                match link.receive()?.ok_or("the machine hung up")? {
                    Reply::Progress(progress) => {
                        println!("{}", serde_json::to_string(&progress)?);
                        match progress.stage {
                            Stage::Restarting => return Ok(()),
                            stage if stage.is_busy() => {}
                            _ => std::process::exit(3),
                        }
                    }
                    Reply::Problem(problem) => {
                        println!("{}", serde_json::to_string(&problem)?);
                        std::process::exit(3);
                    }
                    Reply::Description(_) => return Err("an unexpected answer".into()),
                }
            }
        }
        _ => return Err("usage: client prepare|find|look|install DIRECTORY [ADDRESS] [PLAN.json]".into()),
    }
    Ok(())
}
