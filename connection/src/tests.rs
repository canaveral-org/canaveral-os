use crate::{
    answer::{all_followed, knows, own_followed},
    change::{Changes, State, Wanted},
    screen::Screen,
    settings::{load, replace, wifi_file, Fixed, Settings, Wifi},
    status::{routers, Adapter, Status},
    terminal::{
        keys,
        Key::{self, *},
    },
    wifi::{Network, Security},
    Answer, Request,
};
use std::{fs, os::unix::fs::PermissionsExt};

const PORT: &str = "52:54:00:00:00:01";
const RADIO: &str = "02:00:00:00:00:00";

fn settings(address: &str, prefix: u8, router: Option<&str>) -> Settings {
    let router = router.map(|router| router.parse().unwrap());
    Settings {
        adapter: PORT.into(),
        wifi: None,
        fixed: Some(Fixed { address: address.parse().unwrap(), prefix, router }),
        dns: vec![],
    }
}

#[test]
fn an_address_must_be_one_that_a_machine_can_have() {
    let good = |address, prefix, router| settings(address, prefix, router).check().unwrap();
    good("192.0.2.20", 24, Some("192.0.2.1"));
    good("192.0.2.20", 24, None);
    good("192.0.2.0", 31, Some("192.0.2.1"));
    good("2001:db8::2", 64, Some("fe80::1"));
    let bad = |address, prefix, router| settings(address, prefix, router).check().unwrap_err();
    assert!(bad("192.0.2.20", 24, Some("192.0.3.1")).contains("not in the network"));
    assert!(bad("192.0.2.20", 24, Some("192.0.2.20")).contains("cannot be the router"));
    assert!(bad("192.0.2.20", 24, Some("2001:db8::1")).contains("cannot be the router"));
    assert!(bad("192.0.2.0", 24, None).contains("whole network"));
    assert!(bad("192.0.2.255", 24, None).contains("whole network"));
    assert!(bad("192.0.2.20", 0, None).contains("from 1 to 32"));
    assert!(bad("192.0.2.20", 33, None).contains("from 1 to 32"));
    assert!(bad("127.0.0.1", 8, None).contains("not the address of a machine"));
    assert!(bad("224.0.0.1", 24, None).contains("not the address of a machine"));
}

#[test]
fn nothing_typed_can_add_a_line_to_a_settings_file() {
    let with = |network: &str, password: &str| Settings {
        adapter: RADIO.into(),
        wifi: Some(Wifi { network: network.into(), password: Some(password.into()) }),
        fixed: None,
        dns: vec![],
    };
    for (network, password) in [
        ("486f6d65", "short"),
        ("486f6d65", "line\nbreak123"),
        ("486f6d65", "caf\u{e9} caf\u{e9}"),
        ("Home", "password123"),
        ("486f6d6", "password123"),
        ("", "password123"),
        (&"41".repeat(33), "password123"),
    ] {
        assert!(with(network, password).check().is_err(), "{network} {password}");
    }
    let quotes = with("486f6d65", "a \"b\" }c#");
    quotes.check().unwrap();
    let file = wifi_file(quotes.wifi.as_ref());
    assert!(file.contains("\nssid=486f6d65\n") && file.contains("\npsk=\"a \"b\" }c#\"\n"), "{file}");
    assert!(!quotes.network_file().contains("}c#"));
    let mut other = quotes.clone();
    other.adapter = "02:00:00:00:00:00\nX=1".into();
    assert!(other.check().is_err());
}

#[test]
fn the_network_file_holds_what_was_set() {
    let mut fixed = settings("192.0.2.20", 24, Some("192.0.2.1"));
    fixed.dns = vec!["192.0.2.53".parse().unwrap()];
    let file = fixed.network_file();
    for line in ["MACAddress=52:54:00:00:00:01", "Address=192.0.2.20/24", "Gateway=192.0.2.1", "DNS=192.0.2.53"] {
        assert!(file.lines().any(|other| other == line), "{line}: {file}");
    }
    assert!(!file.contains("DHCP=yes"));
    fixed.fixed = None;
    let file = fixed.network_file();
    assert!(file.contains("\nDHCP=yes\n") && file.contains("\nUseDNS=no\n"), "{file}");
}

#[test]
fn saved_settings_are_private_and_damaged_ones_count_as_none() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("connection.json");
    assert_eq!(load(&path), None);
    let saved = settings("192.0.2.20", 24, None);
    for _ in 0..2 {
        replace(&path, &serde_json::to_string(&saved).unwrap(), 0o600).unwrap();
        assert_eq!(load(&path).as_ref(), Some(&saved));
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    fs::write(&path, r#"{"adapter":"52:54:00:00:00:01","dns":["127.0.0.1"]}"#).unwrap();
    assert_eq!(load(&path), None);
    fs::write(&path, r#"{"adapter":"52:54:00:00:00:01","run":"sh"}"#).unwrap();
    assert_eq!(load(&path), None);
}

#[test]
fn the_kernel_says_who_the_router_is_and_whether_it_answers() {
    let four = "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n\
        enp1s0\t00000000\t010200C0\t0003\t0\t0\t1024\t00000000\t0\t0\t0\n\
        enp1s0\t000200C0\t00000000\t0001\t0\t0\t1024\t00FFFFFF\t0\t0\t0\n";
    let six = "00000000000000000000000000000000 00 00000000000000000000000000000000 00 \
        fe800000000000000000000000000001 00000400 00000001 00000000 00000003   enp2s0\n";
    let found = routers(four, six);
    assert_eq!(found, [("enp1s0".into(), "192.0.2.1".parse().unwrap()), ("enp2s0".into(), "fe80::1".parse().unwrap())]);
    let table = "IP address       HW type     Flags       HW address            Mask     Device\n\
        192.0.2.1        0x1         0x2         52:54:00:00:00:99     *        enp1s0\n\
        192.0.2.2        0x1         0x0         00:00:00:00:00:00     *        enp1s0\n";
    assert!(knows(table, "192.0.2.1", "enp1s0"));
    assert!(!knows(table, "192.0.2.1", "enp2s0") && !knows(table, "192.0.2.2", "enp1s0"));
}

#[test]
fn only_a_few_keys_mean_something() {
    assert_eq!(keys(b"\x1b"), [Escape]);
    assert_eq!(keys(b"\x1b[A\x1b[B\t\x1b[Z\r"), [Up, Down, Down, Up, Enter]);
    assert_eq!(keys(b"a\x7f~"), [Char('a'), Backspace, Char('~')]);
    // Function keys, Delete, Ctrl-C, Ctrl-Z, Ctrl-\, Alt-x and letters outside ASCII.
    assert_eq!(keys(b"\x1b[[A\x1b[3~\x1b[1;5A\x03\x1a\x1c\x1bx\xc3\xa9"), []);
}

fn machine(changed: bool) -> Answer {
    let adapter = |id: &str, name: &str, wifi| Adapter { id: id.into(), name: name.into(), wifi, ..Adapter::default() };
    Answer::Status(Status {
        name: "node-1".into(),
        release: "7".into(),
        medium: false,
        adapters: vec![adapter(PORT, "enp1s0", false), adapter(RADIO, "wlan0", true)],
        changed,
    })
}

fn press(screen: &mut Screen, keys: &[Key]) {
    keys.iter().for_each(|key| screen.key(*key));
}

fn write(screen: &mut Screen, text: &str) {
    text.chars().for_each(|letter| screen.key(Char(letter)));
}

fn shown(screen: &Screen) -> String {
    let line = |(marked, line): (bool, String)| if marked { format!(">{line}") } else { line };
    screen.draw().into_iter().map(line).collect::<Vec<_>>().join("\n") + "\n"
}

#[test]
fn a_fixed_address_takes_only_the_keyboard() {
    let mut screen = Screen::default();
    screen.answer(machine(false));
    assert!(shown(&screen).contains("No network cable is connected, and no Wi-Fi is set up."));
    press(&mut screen, &[Enter]);
    write(&mut screen, "192.0.2.20");
    press(&mut screen, &[Enter]);
    write(&mut screen, "192.0.2.1");
    press(&mut screen, &[Enter, Enter]);
    assert_eq!(screen.request(), None);
    assert!(shown(&screen).contains("Add the size of the network"));
    press(&mut screen, &[Up, Up]);
    write(&mut screen, "/24");
    press(&mut screen, &[Enter, Enter, Enter]);
    let mut wanted = settings("192.0.2.20", 24, Some("192.0.2.1"));
    wanted.dns = vec!["192.0.2.1".parse().unwrap()];
    assert_eq!(screen.request(), Some(Request::Connect { settings: wanted.clone(), keep: false }));
    assert_eq!(screen.request(), None);

    // It does not answer, but the person knows better.
    press(&mut screen, &[Enter, Escape, Char('x')]);
    screen.answer(Answer::Problem { text: "The router 192.0.2.1 does not answer.".into(), may_keep: true });
    assert!(shown(&screen).contains("does not answer") && shown(&screen).contains(">  Change the settings"));
    press(&mut screen, &[Down, Enter]);
    assert_eq!(screen.request(), Some(Request::Connect { settings: wanted, keep: true }));
    screen.answer(Answer::Connected);
    assert!(shown(&screen).contains("It works"));
    press(&mut screen, &[Enter]);
    screen.answer(machine(true));
    press(&mut screen, &[Down, Down, Enter]);
    assert_eq!(screen.request(), Some(Request::Forget {}));
    screen.answer(Answer::Connected);
    assert!(shown(&screen).contains("automatic settings again"));
}

#[test]
fn a_machine_with_an_address_of_its_own_gets_a_dns_server() {
    let mut screen = Screen::default();
    screen.answer(machine(false));
    press(&mut screen, &[Enter]);
    assert!(shown(&screen).contains("DNS servers   (automatic)"));
    write(&mut screen, "192.0.2.20/24");
    assert!(shown(&screen).contains("DNS servers   (none)"));
    press(&mut screen, &[Enter]);
    write(&mut screen, "192.0.2.9");
    assert!(shown(&screen).contains("DNS servers   192.0.2.9"));
    // It follows the router, until somebody changes it.
    press(&mut screen, &[Backspace]);
    write(&mut screen, "1");
    press(&mut screen, &[Enter]);
    assert!(shown(&screen).contains("DNS servers   192.0.2.1_"));
    press(&mut screen, &[Backspace; 9]);
    press(&mut screen, &[Enter]);
    assert_eq!(screen.request(), None);
    assert!(shown(&screen).contains("Enter a DNS server too."));
    write(&mut screen, "192.0.2.53 192.0.2.54");
    press(&mut screen, &[Up, Backspace]);
    write(&mut screen, "3");
    press(&mut screen, &[Down, Enter]);
    let mut wanted = settings("192.0.2.20", 24, Some("192.0.2.3"));
    wanted.dns = ["192.0.2.53", "192.0.2.54"].map(|address| address.parse().unwrap()).into();
    assert_eq!(screen.request(), Some(Request::Connect { settings: wanted, keep: false }));

    // Without a router there is only the own network, which may have none.
    let mut screen = Screen::default();
    screen.answer(machine(false));
    press(&mut screen, &[Enter]);
    write(&mut screen, "192.0.2.20/24");
    press(&mut screen, &[Enter, Enter, Enter]);
    let wanted = settings("192.0.2.20", 24, None);
    assert_eq!(screen.request(), Some(Request::Connect { settings: wanted, keep: false }));
}

#[test]
fn a_wifi_network_is_chosen_from_a_list_or_typed() {
    let network = |id: &str, name: &str, security| Network { id: id.into(), name: name.into(), security, signal: -50 };
    let found = vec![
        network("486f6d65", "Home", Security::Password),
        network("576f726b", "Work", Security::Unsupported),
        network("43616665", "Cafe", Security::Open),
    ];
    let mut screen = Screen::default();
    screen.answer(machine(false));
    let scan = |screen: &mut Screen| {
        press(screen, &[Down, Enter]);
        assert_eq!(screen.request(), Some(Request::Scan { adapter: RADIO.into() }));
        screen.answer(Answer::Networks(found.clone()));
    };
    let wanted = |network: &str, password: Option<&str>| {
        let wifi = Some(Wifi { network: network.into(), password: password.map(Into::into) });
        let settings = Settings { adapter: RADIO.into(), wifi, fixed: None, dns: vec![] };
        Some(Request::Connect { settings, keep: false })
    };

    scan(&mut screen);
    press(&mut screen, &[Enter, Enter, Enter, Enter, Enter]);
    assert_eq!(screen.request(), None);
    assert!(shown(&screen).contains("This network needs a password."));
    press(&mut screen, &[Up, Up, Up]);
    write(&mut screen, "correct horse");
    press(&mut screen, &[Enter, Enter, Enter, Enter]);
    assert_eq!(screen.request(), wanted("486f6d65", Some("correct horse")));
    // A wrong password cannot be kept, and does not have to be typed again.
    screen.answer(Answer::Problem { text: "The password is wrong.".into(), may_keep: false });
    assert!(!shown(&screen).contains("Keep them anyway"));
    press(&mut screen, &[Down, Enter]);
    assert!(shown(&screen).contains("correct horse"));
    press(&mut screen, &[Escape]);

    scan(&mut screen);
    press(&mut screen, &[Down, Enter]);
    assert!(shown(&screen).contains("Which Wi-Fi network?"), "a network that cannot work was taken");
    press(&mut screen, &[Down, Enter, Enter, Enter, Enter]);
    assert_eq!(screen.request(), wanted("43616665", None));
    screen.answer(Answer::Connected);
    press(&mut screen, &[Enter]);

    scan(&mut screen);
    press(&mut screen, &[Down, Down, Down, Enter]);
    write(&mut screen, "Hidden");
    press(&mut screen, &[Enter]);
    write(&mut screen, "password123");
    press(&mut screen, &[Enter, Enter, Enter, Enter]);
    assert_eq!(screen.request(), wanted("48696464656e", Some("password123")));
}

#[test]
fn a_name_from_the_air_cannot_draw_on_the_screen() {
    let mut screen = Screen::default();
    let Answer::Status(mut status) = machine(false) else { unreachable!() };
    status.adapters[1].link = true;
    status.adapters[1].network = "\u{1b}[2J\u{1b}]0;x\u{7}".into();
    screen.answer(Answer::Status(status));
    assert!(screen.draw().iter().all(|(_, line)| line.chars().all(|letter| (' '..='~').contains(&letter))));
}

#[test]
fn there_is_no_request_for_anything_else() {
    for request in [
        r#"{"do":"run","command":"sh"}"#,
        r#"{"do":"look","file":"/etc/shadow"}"#,
        r#"{"do":"connect","keep":true,"settings":{"adapter":"52:54:00:00:00:01","script":"x"}}"#,
        "",
    ] {
        assert!(serde_json::from_str::<Request>(request).is_err(), "{request}");
    }
}

#[test]
fn settings_from_the_network_keep_the_wifi_network_of_their_adapter() {
    let wanted = |port: &str, address: Option<&str>| Wanted {
        port: port.into(),
        address: address.map(Into::into),
        router: address.map(|_| "192.0.2.1".parse().unwrap()),
        name_servers: vec!["192.0.2.53".parse().unwrap()],
    };
    let now = Settings {
        adapter: RADIO.into(),
        wifi: Some(Wifi { network: "486f6d65".into(), password: Some("password123".into()) }),
        fixed: None,
        dns: vec![],
    };
    let fixed = wanted(RADIO, Some("192.0.2.20/24")).settings(Some(&now)).unwrap();
    assert_eq!(fixed.wifi, now.wifi);
    assert_eq!(fixed.fixed, settings("192.0.2.20", 24, Some("192.0.2.1")).fixed);
    assert_eq!(wanted(PORT, None).settings(Some(&now)).unwrap().wifi, None);
    // What goes back to the operator has no password.
    let shown = serde_json::to_string(&Wanted::from(&fixed)).unwrap();
    assert!(shown.contains("192.0.2.20/24") && !shown.contains("password"), "{shown}");
    for wrong in ["192.0.2.20", "192.0.2.0/24", "192.0.3.20/24", "192.0.2.20/24\nGateway=192.0.2.9"] {
        assert!(wanted(PORT, Some(wrong)).settings(None).is_err(), "{wrong}");
    }
}

#[test]
fn one_change_runs_at_a_time_and_a_repeat_starts_nothing() {
    let folder = tempfile::tempdir().unwrap();
    let changes = Changes(folder.path().join("network.json"));
    let state = |state| changes.write(&crate::change::Change { state, ..changes.last().unwrap() }).unwrap();
    assert_eq!(changes.known("a"), None);
    assert_eq!(changes.begin("a", "1").unwrap(), Some(()));
    assert_eq!(changes.last().unwrap().state, State::Trying);
    assert_eq!(changes.known("a"), Some(true));
    state(State::Waiting);
    assert_eq!(changes.known("a"), Some(true));
    assert_eq!(changes.known("b"), None);
    assert_eq!(changes.begin("b", "2").unwrap(), None);
    assert_eq!(changes.last().unwrap().run, "1");
    state(State::Undone);
    assert_eq!(changes.known("a"), Some(false));
    assert_eq!(changes.begin("b", "2").unwrap(), Some(()));
    assert_eq!(changes.last().unwrap().id, "b");
    assert_eq!(changes.known("a"), None);
}

#[test]
fn a_machine_that_cannot_go_back_yet_keeps_nothing_and_tries_again() {
    let folder = tempfile::tempdir().unwrap();
    let changes = Changes(folder.path().join("network.json"));
    let last = || changes.last().unwrap();
    let broken = || Err(std::io::Error::other("no answer"));
    changes.begin("a", "1").unwrap();
    changes.write(&crate::change::Change { state: State::Waiting, ..last() }).unwrap();
    changes.go_back("a", "Too late.", broken).unwrap_err();
    // `keep` takes only a change that waits, and another one can begin.
    assert_eq!((last().state, last().in_use), (State::Undone, true));
    assert_eq!(last().message.as_deref(), Some("Too late."));
    changes.go_back("a", "Too late.", || Ok(())).unwrap();
    assert_eq!((last().state, last().in_use), (State::Undone, false));
    changes.go_back("a", "Again.", || panic!("it is back already")).unwrap();

    changes.begin("b", "2").unwrap();
    changes.go_back("b", "Too late.", broken).unwrap_err();
    assert_eq!(changes.begin("c", "3").unwrap(), Some(()));
    changes.go_back("b", "Too late.", || panic!("another change runs")).unwrap();
    assert_eq!((last().id.as_str(), last().state), ("c", State::Trying));
}

#[test]
fn a_late_wifi_adapter_stops_new_settings_but_not_the_way_back() {
    let late = || vec![(RADIO.to_owned(), std::io::Error::from(std::io::ErrorKind::TimedOut))];
    let cable = settings("192.0.2.5", 24, None);
    let radio = Settings { adapter: RADIO.into(), ..cable.clone() };
    assert!(all_followed(late()).is_err());
    assert!(all_followed(vec![]).is_ok());
    assert!(own_followed(None, late()).is_ok());
    assert!(own_followed(Some(&cable), late()).is_ok());
    assert!(own_followed(Some(&radio), late()).is_err());
}
