//! Lets the operator find a machine on their network without its address.
//!
//! The machine announces nothing. It answers only somebody who already knows
//! the id of its medium. The answer proves nothing: the keys do that later,
//! when the CLI connects to the address that the answer came from.
use std::{io, net::UdpSocket};

const PROTOCOL: &str = "canaveral-setup/1";

pub fn question(medium: &str) -> String {
    format!("{PROTOCOL} find {medium}\n")
}

/// Not longer than the question, so that nobody can use the machine to flood
/// somebody else.
pub fn answer(medium: &str) -> String {
    format!("{PROTOCOL} here {medium}\n")
}

pub fn listen(socket: &UdpSocket, medium: &str) -> io::Result<()> {
    let (question, answer) = (question(medium), answer(medium));
    let mut said = [0; 128];
    loop {
        // An error here is about one sender, such as a closed port.
        let Ok((length, from)) = socket.recv_from(&mut said) else { continue };
        if said[..length] == *question.as_bytes() {
            let _ = socket.send_to(answer.as_bytes(), from);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{net::Ipv4Addr, time::Duration};

    #[test]
    fn only_somebody_who_names_the_medium_gets_an_answer() {
        let machine = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = machine.local_addr().unwrap();
        std::thread::spawn(move || listen(&machine, "aa11"));
        let operator = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        operator.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
        let mut said = [0; 128];
        for wrong in [question("bb22"), question("aa1"), "canaveral-setup/1 find\n".into(), String::new()] {
            operator.send_to(wrong.as_bytes(), address).unwrap();
            assert!(operator.recv_from(&mut said).is_err(), "{wrong:?}");
        }
        operator.send_to(question("aa11").as_bytes(), address).unwrap();
        let (length, from) = operator.recv_from(&mut said).unwrap();
        assert_eq!((&said[..length], from), (answer("aa11").as_bytes(), address));
        assert!(answer("aa11").len() <= question("aa11").len());
    }
}
