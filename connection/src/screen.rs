//! What the screen shows, and what a key does. It only draws text and makes
//! requests, so a test can use it without a console.
use crate::{
    clean,
    settings::{hex, Fixed, Settings, Wifi},
    status::{Adapter, Status},
    terminal::Key,
    wifi::{Network, Security},
    Answer, Request,
};
use std::net::IpAddr;

const WIDTH: usize = 78;
const ROWS: usize = 12;

#[derive(Default)]
pub struct Screen {
    status: Status,
    view: View,
    request: Option<Request>,
}

enum View {
    Home(usize),
    /// Waits for an answer. `None` when a failure has no form to go back to.
    Busy(String, Option<Form>),
    Networks {
        adapter: String,
        found: Vec<Network>,
        at: usize,
    },
    Form(Form),
    /// What went wrong, and the form to change or keep.
    Failed {
        text: String,
        may_keep: bool,
        form: Option<Form>,
        at: usize,
    },
    Done(&'static str),
}

impl Default for View {
    fn default() -> Self {
        Self::Home(0)
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Name,
    Password,
    Address,
    Router,
    Dns,
}

#[derive(Clone)]
struct Field {
    kind: Kind,
    text: String,
}

#[derive(Clone)]
struct Form {
    title: String,
    adapter: String,
    /// The chosen Wi-Fi network. `None` in it asks for the name.
    wifi: Option<Option<String>>,
    fields: Vec<Field>,
    at: usize,
    problem: String,
    /// What the form filled in as the DNS server.
    filled: String,
}

enum Choice<'a> {
    Cable(&'a Adapter),
    Wifi(&'a Adapter),
    Forget,
}

impl Form {
    fn new(title: String, adapter: &str, wifi: Option<Option<String>>, password: bool) -> Self {
        let mut kinds = Vec::new();
        if wifi == Some(None) {
            kinds.push(Kind::Name);
        }
        if password {
            kinds.push(Kind::Password);
        }
        kinds.extend([Kind::Address, Kind::Router, Kind::Dns]);
        let fields = kinds.into_iter().map(|kind| Field { kind, text: String::new() }).collect();
        Self { title, adapter: adapter.to_owned(), wifi, fields, at: 0, problem: String::new(), filled: String::new() }
    }

    fn text(&self, kind: Kind) -> &str {
        self.fields.iter().find(|field| field.kind == kind).map(|field| field.text.as_str()).unwrap_or_default()
    }

    /// With an address of its own the machine hears of no DNS server. Most
    /// routers are one, so that is what the form fills in until somebody types
    /// something else.
    fn fill(&mut self) {
        let fixed = !self.text(Kind::Address).trim().is_empty();
        let router = if fixed { self.text(Kind::Router).trim().to_owned() } else { String::new() };
        if let Some(dns) = self.fields.iter_mut().find(|field| field.kind == Kind::Dns && field.text == self.filled) {
            dns.text.clone_from(&router);
            self.filled = router;
        }
    }

    fn settings(&self) -> Result<Settings, String> {
        let address = |text: &str| text.parse::<IpAddr>().map_err(|_| format!("{text} is not an address."));
        let whole = self.text(Kind::Address).trim();
        let router = self.text(Kind::Router).trim();
        let fixed = match whole {
            "" if router.is_empty() => None,
            "" => return Err("Enter an address for this machine too, or no router.".into()),
            whole => {
                let example = "Add the size of the network to the address, as in 192.168.1.20/24.";
                let (own, prefix) = whole.split_once('/').ok_or(example)?;
                Some(Fixed {
                    address: address(own)?,
                    prefix: prefix.parse().map_err(|_| example)?,
                    router: if router.is_empty() { None } else { Some(address(router)?) },
                })
            }
        };
        let dns = self.text(Kind::Dns).split([' ', ',']).filter(|text| !text.is_empty());
        let dns: Vec<_> = dns.map(address).collect::<Result<_, _>>()?;
        if dns.is_empty() && fixed.as_ref().is_some_and(|fixed| fixed.router.is_some()) {
            return Err("Enter a DNS server too. Most routers are one.".into());
        }
        let wifi = self.wifi.as_ref().map(|network| Wifi {
            network: network.clone().unwrap_or_else(|| hex(self.text(Kind::Name).as_bytes())),
            password: Some(self.text(Kind::Password).to_owned()).filter(|password| !password.is_empty()),
        });
        // Only a network that the person named can turn out to need none.
        if self.wifi.as_ref().is_some_and(Option::is_some)
            && self.fields.iter().any(|field| field.kind == Kind::Password && field.text.is_empty())
        {
            return Err("This network needs a password.".into());
        }
        let settings = Settings { adapter: self.adapter.clone(), wifi, fixed, dns };
        settings.check().map(|()| settings)
    }
}

fn step(at: usize, key: Key, count: usize) -> usize {
    match key {
        Key::Up => at.saturating_sub(1),
        Key::Down => (at + 1).min(count.saturating_sub(1)),
        _ => at,
    }
}

impl Screen {
    /// What to ask next, once.
    pub fn request(&mut self) -> Option<Request> {
        self.request.take()
    }

    pub fn answer(&mut self, answer: Answer) {
        match answer {
            Answer::Status(status) => self.status = status,
            Answer::Networks(found) => {
                if let Some(Request::Scan { adapter }) = self.scanned() {
                    self.view = View::Networks { adapter, found, at: 0 };
                }
            }
            Answer::Connected => {
                self.view = View::Done(match &self.view {
                    View::Busy(_, None) => "This machine uses the automatic settings again.",
                    _ if self.status.medium => "It works.",
                    _ => "It works, and this machine keeps these settings.",
                });
            }
            Answer::Problem { text, may_keep } => {
                let form = match std::mem::take(&mut self.view) {
                    View::Busy(_, form) => form.filter(|form| !form.fields.is_empty()),
                    _ => None,
                };
                self.view = View::Failed { text: clean(&text), may_keep, form, at: 0 };
            }
        }
    }

    /// The scan that the screen waits for. A form without fields stands for it.
    fn scanned(&self) -> Option<Request> {
        match &self.view {
            View::Busy(_, Some(form)) if form.fields.is_empty() => {
                Some(Request::Scan { adapter: form.adapter.clone() })
            }
            _ => None,
        }
    }

    fn choices(&self) -> Vec<Choice<'_>> {
        let mut choices: Vec<_> = self
            .status
            .adapters
            .iter()
            .map(|adapter| if adapter.wifi { Choice::Wifi(adapter) } else { Choice::Cable(adapter) })
            .collect();
        if self.status.changed {
            choices.push(Choice::Forget);
        }
        choices
    }

    fn submit(&mut self, mut form: Form, keep: bool) {
        self.view = match form.settings() {
            Ok(settings) => {
                self.request = Some(Request::Connect { settings, keep });
                form.problem.clear();
                View::Busy("Connecting. This can take a minute.".into(), Some(form))
            }
            Err(problem) => {
                form.problem = clean(&problem);
                View::Form(form)
            }
        };
    }

    pub fn key(&mut self, key: Key) {
        match std::mem::take(&mut self.view) {
            View::Home(at) => {
                let choices = self.choices();
                let at = step(at.min(choices.len().saturating_sub(1)), key, choices.len());
                if key != Key::Enter {
                    self.view = View::Home(at);
                    return;
                }
                let (view, request) = match choices.get(at) {
                    Some(Choice::Cable(adapter)) => {
                        let title = format!("Connect with a cable ({})", clean(&adapter.name));
                        (View::Form(Form::new(title, &adapter.id, None, false)), None)
                    }
                    Some(Choice::Wifi(adapter)) => {
                        let mut waiting = Form::new(String::new(), &adapter.id, None, false);
                        waiting.fields.clear();
                        let request = Request::Scan { adapter: adapter.id.clone() };
                        (View::Busy("Looking for Wi-Fi networks.".into(), Some(waiting)), Some(request))
                    }
                    Some(Choice::Forget) => {
                        (View::Busy("Going back to the automatic settings.".into(), None), Some(Request::Forget {}))
                    }
                    None => (View::Home(at), None),
                };
                self.view = view;
                self.request = request;
            }
            // The answer comes anyway, so a key cannot stop it.
            busy @ View::Busy(..) => self.view = busy,
            View::Networks { adapter, found, at } => {
                let at = step(at, key, found.len() + 1);
                self.view = match (key, found.get(at)) {
                    (Key::Escape, _) => View::Home(0),
                    (Key::Enter, None) => {
                        View::Form(Form::new("Connect to another Wi-Fi network".into(), &adapter, Some(None), true))
                    }
                    (Key::Enter, Some(network)) if network.security != Security::Unsupported => {
                        let password = network.security == Security::Password;
                        let title = format!("Connect to {}", network.name);
                        View::Form(Form::new(title, &adapter, Some(Some(network.id.clone())), password))
                    }
                    _ => View::Networks { adapter, found, at },
                };
            }
            View::Form(mut form) => {
                match key {
                    Key::Escape => return,
                    Key::Up | Key::Down => form.at = step(form.at, key, form.fields.len()),
                    Key::Enter if form.at + 1 < form.fields.len() => form.at += 1,
                    Key::Enter => return self.submit(form, false),
                    Key::Backspace => {
                        form.fields[form.at].text.pop();
                        form.fill();
                    }
                    Key::Char(letter) => {
                        let field = &mut form.fields[form.at];
                        if field.text.len() < 63 {
                            field.text.push(letter);
                        }
                        form.fill();
                    }
                }
                self.view = View::Form(form);
            }
            View::Failed { text, may_keep, form, at } => {
                let count = if may_keep && form.is_some() { 2 } else { 1 };
                let at = step(at, key, count);
                self.view = match (key, form) {
                    (Key::Enter | Key::Escape, None) | (Key::Escape, Some(_)) => View::Home(0),
                    (Key::Enter, Some(form)) if at == 1 => return self.submit(form, true),
                    (Key::Enter, Some(form)) => View::Form(form),
                    (_, form) => View::Failed { text, may_keep, form, at },
                };
            }
            View::Done(_) => {}
        }
    }

    /// Lines for the console. A marked one is where the person is.
    pub fn draw(&self) -> Vec<(bool, String)> {
        let status = &self.status;
        let kind = if status.medium { "install medium" } else { status.name.as_str() };
        let mut lines = vec![
            (false, format!(" Canaveral OS {}   {kind}", status.release)),
            (false, " ".to_owned() + &"-".repeat(WIDTH - 2)),
            (false, String::new()),
        ];
        let mut say = |text: &str| lines.push((false, text.to_owned()));
        let help = match &self.view {
            View::Home(_) => {
                say(&format!(" {}", status.summary().1));
                say("");
                for adapter in &status.adapters {
                    say(&format!(" {}", describe(adapter)));
                }
                say("");
                "Use the arrow keys and Enter. This screen only changes the connection."
            }
            View::Busy(text, _) => {
                say(&format!(" {text}"));
                ""
            }
            View::Networks { .. } => {
                say(" Which Wi-Fi network?");
                say("");
                "Use the arrow keys and Enter. Esc goes back."
            }
            View::Form(form) => {
                say(&format!(" {}", form.title));
                say("");
                "Enter goes on, the arrow keys move, and Esc goes back without a change."
            }
            View::Failed { text, .. } => {
                say(&format!(" {text}"));
                say("");
                "Nothing changed yet. Use the arrow keys and Enter."
            }
            View::Done(text) => {
                say(&format!(" {text}"));
                say("");
                say(&format!(" {}", status.summary().1));
                "Press any key."
            }
        };
        match &self.view {
            View::Home(at) => {
                for (place, choice) in self.choices().iter().enumerate() {
                    let text = match choice {
                        Choice::Cable(adapter) => format!("Set the address for the cable in {}", clean(&adapter.name)),
                        Choice::Wifi(adapter) => format!("Connect to Wi-Fi with {}", clean(&adapter.name)),
                        Choice::Forget => "Go back to the automatic settings".to_owned(),
                    };
                    lines.push((place == *at, format!("  {text}  ")));
                }
            }
            View::Networks { found, at, .. } => {
                let first = at.saturating_sub(ROWS - 1);
                for (place, network) in found.iter().enumerate().skip(first).take(ROWS) {
                    let more = match (network.security, network.signal) {
                        (Security::Unsupported, _) => "cannot be used here",
                        (Security::Open, _) => "no password",
                        (_, -60..) => "strong",
                        (_, -75..) => "good",
                        _ => "weak",
                    };
                    lines.push((place == *at, format!("  {:<34}{more}  ", network.name)));
                }
                if *at >= found.len() || found.len() - first < ROWS {
                    lines.push((*at == found.len(), "  Another network  ".to_owned()));
                }
            }
            View::Form(form) => {
                let fixed = !form.text(Kind::Address).trim().is_empty();
                for (place, field) in form.fields.iter().enumerate() {
                    let (label, empty) = match field.kind {
                        Kind::Name => ("Network name", ""),
                        Kind::Password if form.wifi == Some(None) => ("Password", "none"),
                        Kind::Password => ("Password", ""),
                        Kind::Address => ("Address", "automatic, or as in 192.168.1.20/24"),
                        Kind::Router => ("Router", if fixed { "none" } else { "automatic" }),
                        Kind::Dns => ("DNS servers", if fixed { "none" } else { "automatic" }),
                    };
                    // Keyboards differ, so the password shows. Who stands here
                    // could also take the disk along.
                    let here = place == form.at;
                    let text = match (field.text.as_str(), here) {
                        ("", false) => format!("({empty})"),
                        ("", true) if !empty.is_empty() => format!("_ ({empty})"),
                        (text, true) => format!("{text}_"),
                        (text, false) => text.to_owned(),
                    };
                    let text = if text == "()" { String::new() } else { text };
                    lines.push((here, format!("  {label:<14}{text}  ")));
                }
                if !form.problem.is_empty() {
                    lines.push((false, String::new()));
                    lines.push((false, format!(" {}", form.problem)));
                }
            }
            View::Failed { may_keep, form, at, .. } => match form {
                Some(_) => {
                    lines.push((*at == 0, "  Change the settings  ".to_owned()));
                    if *may_keep {
                        lines.push((*at == 1, "  Keep them anyway  ".to_owned()));
                    }
                }
                None => lines.push((true, "  Go back  ".to_owned())),
            },
            View::Busy(..) | View::Done(_) => {}
        }
        lines.push((false, String::new()));
        lines.push((false, format!(" {help}")));
        if status.medium && matches!(self.view, View::Home(_)) && status.summary().0 {
            lines.push((false, " On your own computer, `canaveral os machines` now finds this machine.".to_owned()));
        }
        lines.into_iter().map(|(marked, line)| (marked, line.chars().take(WIDTH).collect())).collect()
    }
}

fn describe(adapter: &Adapter) -> String {
    let kind = if adapter.wifi { "Wi-Fi" } else { "Cable" };
    let mut text = format!("{kind}  {:<16}", clean(&adapter.name));
    if !adapter.link {
        return text + "not connected";
    }
    if !adapter.network.is_empty() {
        text += &format!("{}  ", clean(&adapter.network));
    }
    if adapter.addresses.is_empty() {
        return text + "no address";
    }
    text += &adapter.addresses.join(" ");
    match &adapter.router {
        Some(router) => format!("{text}  router {router}"),
        None => format!("{text}  no router"),
    }
}
