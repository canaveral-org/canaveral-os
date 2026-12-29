//! The connection screen of Canaveral OS, for a machine that gets no network by
//! itself.
//!
//! Two processes share the work. The screen runs on the machine's first console
//! as a user that may do nothing. It asks the other one, which runs as root,
//! for a few fixed things: show the connection, look for Wi-Fi networks, try
//! new settings, or drop them. There is no request for anything else.
//!
//! An operator can also change the connection over the network. Those requests
//! have a socket of their own, and `change` tries them.
#![forbid(unsafe_code)]

pub mod answer;
pub mod change;
pub mod screen;
pub mod settings;
pub mod status;
pub mod terminal;
pub mod wifi;

use serde::{Deserialize, Serialize};
use settings::Settings;
use status::Status;

/// What the screen may ask.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    // With braces, because serde takes unknown fields for a variant without.
    Look {},
    /// Look for Wi-Fi networks with the adapter that has this hardware address.
    Scan {
        adapter: String,
    },
    /// Try these settings, and keep them when they work. With `keep` they stay
    /// even if the network does not answer.
    Connect {
        settings: Settings,
        keep: bool,
    },
    /// Go back to what every machine does by itself.
    Forget {},
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Answer {
    Status(Status),
    Networks(Vec<wifi::Network>),
    Connected,
    /// Why it did not work, for the person at the screen.
    Problem {
        text: String,
        may_keep: bool,
    },
}

/// Text from outside for the screen: no control characters, and nothing that
/// the font of the console may lack.
pub fn clean(text: &str) -> String {
    text.chars().map(|letter| if (' '..='~').contains(&letter) { letter } else { '?' }).collect()
}

#[cfg(test)]
mod tests;
