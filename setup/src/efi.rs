//! Tells the firmware to start from the new disk once, also when the install
//! medium is still in the machine and comes first.
use std::{fs, io, path::Path};

const VARIABLES: &str = "/sys/firmware/efi/efivars";
const GLOBAL: &str = "8be4df61-93ca-11d2-aa0d-00e098032b8c";
/// Kept without power, and readable during and after the start.
const ATTRIBUTES: [u8; 4] = [7, 0, 0, 0];

/// A GUID as the firmware stores it: the first three groups are little-endian.
fn guid(text: &str) -> Option<[u8; 16]> {
    let digits: String = text.chars().filter(|c| *c != '-').collect();
    if digits.len() != 32 || !digits.is_ascii() {
        return None;
    }
    let mut bytes = [0; 16];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&digits[2 * index..2 * index + 2], 16).ok()?;
    }
    bytes[..4].reverse();
    bytes[4..6].reverse();
    bytes[6..8].reverse();
    Some(bytes)
}

fn variable(directory: &Path, name: &str) -> io::Result<Vec<u8>> {
    let mut value = fs::read(directory.join(format!("{name}-{GLOBAL}")))?;
    if value.len() < 4 {
        return Err(io::Error::other(format!("the firmware's {name} is damaged")));
    }
    value.drain(..4);
    Ok(value)
}

/// The number of the firmware's entry for the boot partition `partition`.
fn entry(directory: &Path, partition: &str) -> io::Result<u16> {
    let wanted = guid(partition).ok_or_else(|| io::Error::other("a partition has no usable id"))?;
    let order = variable(directory, "BootOrder")?;
    order
        .chunks_exact(2)
        .map(|number| u16::from_le_bytes([number[0], number[1]]))
        .find(|number| {
            variable(directory, &format!("Boot{number:04X}"))
                .is_ok_and(|entry| entry.windows(16).any(|bytes| bytes == wanted))
        })
        .ok_or_else(|| io::Error::other("the firmware has no entry for the new disk"))
}

/// Makes the next start, and only that one, use the boot partition.
pub fn start_once_from(partition: &str) -> io::Result<()> {
    let directory = Path::new(VARIABLES);
    let number = entry(directory, partition)?;
    let value = [&ATTRIBUTES[..], &number.to_le_bytes()].concat();
    fs::write(directory.join(format!("BootNext-{GLOBAL}")), value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_entry_of_the_new_disk_among_others() {
        let directory = tempfile::tempdir().unwrap();
        let write = |name: &str, value: &[u8]| {
            let value = [&ATTRIBUTES[..], value].concat();
            fs::write(directory.path().join(format!("{name}-{GLOBAL}")), value).unwrap();
        };
        let (old, new) = ("00112233-4455-6677-8899-aabbccddeeff", "c12a7328-f81f-11d2-ba4b-00a0c93ec93b");
        write("BootOrder", &[2, 0, 0x1a, 0]);
        write("Boot0002", &[&[1, 0, 0, 0][..], &guid(old).unwrap(), &[9]].concat());
        assert!(entry(directory.path(), new).is_err());
        write("Boot001A", &[&[1, 0, 0, 0][..], &guid(new).unwrap(), &[9]].concat());
        assert_eq!(entry(directory.path(), new).unwrap(), 0x1a);
        assert_eq!(guid(new).unwrap()[..8], [0x28, 0x73, 0x2a, 0xc1, 0x1f, 0xf8, 0xd2, 0x11]);
        assert!(entry(directory.path(), "").is_err());
    }
}
