use canaveral_connection::{
    answer, change,
    screen::Screen,
    terminal::{keys, take_over, unlock},
    Answer, Request,
};
use nix::poll::{poll, PollFd, PollFlags, PollTimeout};
use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read, Write},
    os::{fd::AsFd, unix::net::UnixStream},
    process::ExitCode,
    time::{Duration, Instant},
};

const SOCKET: &str = "/run/canaveral-connection.sock";

fn main() -> ExitCode {
    let arguments: Vec<_> = std::env::args().skip(1).collect();
    let arguments: Vec<_> = arguments.iter().map(String::as_str).collect();
    let done = match arguments[..] {
        ["screen"] => show(),
        ["answer"] => answer::serve(io::stdin(), io::stdout()),
        ["restore"] => answer::restore(),
        ["change"] => change::serve(io::stdin(), io::stdout()),
        ["clean-up"] => change::clean_up(),
        ["wifi", adapter] => answer::wifi(adapter),
        _ => Err(io::Error::other("use screen, answer, restore, change, clean-up or wifi ADAPTER")),
    };
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("canaveral-connection: {error}");
            ExitCode::FAILURE
        }
    }
}

fn show() -> io::Result<()> {
    // Without a buffer, because `poll` does not know what waits in one.
    let mut keyboard = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let mut console = io::stdout();
    take_over(keyboard.as_fd())?;
    let socket = UnixStream::connect(SOCKET)?;
    let mut answers = BufReader::new(socket.try_clone()?);
    let mut screen = Screen::default();
    let mut waiting = false;
    let mut looked = None::<Instant>;
    let ask = |request: &Request| -> io::Result<()> {
        let mut line = serde_json::to_vec(request)?;
        line.push(b'\n');
        (&socket).write_all(&line)
    };
    loop {
        let mut text = "\x1b[?25l\x1b[H".to_owned();
        for (marked, line) in screen.draw() {
            text += &if marked { format!("\x1b[7m{line}\x1b[0m\x1b[K\r\n") } else { format!("{line}\x1b[K\r\n") };
        }
        unlock(console.as_fd())?;
        console.write_all((text + "\x1b[J").as_bytes())?;
        console.flush()?;

        if !waiting && looked.is_none_or(|looked| looked.elapsed() > Duration::from_secs(2)) {
            ask(&Request::Look {})?;
            (waiting, looked) = (true, Some(Instant::now()));
        }
        let mut ready =
            [PollFd::new(keyboard.as_fd(), PollFlags::POLLIN), PollFd::new(socket.as_fd(), PollFlags::POLLIN)];
        poll(&mut ready, PollTimeout::from(1000u16))?;
        let [typed, said] = ready.map(|one| one.revents().is_some_and(|events| !events.is_empty()));
        if said {
            let mut line = String::new();
            if answers.read_line(&mut line)? == 0 {
                return Err(io::Error::other("the other half stopped"));
            }
            waiting = false;
            screen.answer(serde_json::from_str::<Answer>(&line)?);
        }
        if typed {
            let mut bytes = [0; 256];
            let length = keyboard.read(&mut bytes)?;
            if length == 0 {
                return Err(io::Error::other("the console is gone"));
            }
            for key in keys(&bytes[..length]) {
                screen.key(key);
            }
        }
        if !waiting {
            if let Some(request) = screen.request() {
                ask(&request)?;
                waiting = true;
            }
        }
    }
}
