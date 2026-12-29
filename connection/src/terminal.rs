//! The keyboard and the text console of the machine.
use nix::sys::termios::{cfmakeraw, tcflow, tcgetattr, tcsetattr, FlowArg, SetArg};
use std::os::fd::AsFd;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key {
    Up,
    Down,
    Enter,
    Escape,
    Backspace,
    Char(char),
}

/// Every key comes to this program, also Ctrl-C and Ctrl-Z.
pub fn take_over(terminal: impl AsFd) -> nix::Result<()> {
    let mut settings = tcgetattr(&terminal)?;
    cfmakeraw(&mut settings);
    tcsetattr(&terminal, SetArg::TCSAFLUSH, &settings)
}

/// The Scroll Lock key stops the console. Only a program that stopped it too can
/// start it again.
pub fn unlock(terminal: impl AsFd) -> nix::Result<()> {
    tcflow(&terminal, FlowArg::TCOOFF)?;
    tcflow(&terminal, FlowArg::TCOON)
}

/// The console sends all bytes of a key at once, so an Escape alone is the key.
pub fn keys(mut bytes: &[u8]) -> Vec<Key> {
    let mut keys = Vec::new();
    while let [first, rest @ ..] = bytes {
        bytes = rest;
        match *first {
            0x1b => match rest {
                [] => keys.push(Key::Escape),
                // The function keys have a second bracket.
                [b'[', b'[', rest @ ..] => bytes = rest.get(1..).unwrap_or_default(),
                [b'[' | b'O', rest @ ..] => {
                    let end = rest.iter().position(|byte| (0x40..=0x7e).contains(byte));
                    match end.map(|end| (&rest[..end], rest[end])) {
                        Some((b"", b'A')) | Some((b"", b'Z')) => keys.push(Key::Up),
                        Some((b"", b'B')) => keys.push(Key::Down),
                        _ => {}
                    }
                    bytes = end.map_or(&[][..], |end| &rest[end + 1..]);
                }
                [_, rest @ ..] => bytes = rest,
            },
            b'\r' | b'\n' => keys.push(Key::Enter),
            b'\t' => keys.push(Key::Down),
            0x7f | 0x08 => keys.push(Key::Backspace),
            letter @ b' '..=b'~' => keys.push(Key::Char(letter as char)),
            _ => {}
        }
    }
    keys
}
