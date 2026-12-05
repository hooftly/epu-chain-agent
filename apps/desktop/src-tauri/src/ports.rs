//! Who is listening on the Daemon's port. Linux lists every TCP socket with its owner's uid in
//! `/proc/net/tcp` and `/proc/net/tcp6`.

use std::fs;

/// The socket state `/proc/net/tcp` prints for LISTEN.
const LISTEN: &str = "0A";

/// The uids that own listening sockets which accept connections to `127.0.0.1:<port>`.
pub fn loopback_listeners(port: u16) -> std::io::Result<Vec<u32>> {
    let mut uids = parse(&fs::read_to_string("/proc/net/tcp")?, port, false);
    // tcp6 is missing when IPv6 is disabled.
    if let Ok(table) = fs::read_to_string("/proc/net/tcp6") {
        uids.extend(parse(&table, port, true));
    }
    Ok(uids)
}

/// What to do about the port, given its listeners and this user's uid.
#[derive(Debug, PartialEq, Eq)]
pub enum PortUse {
    Free,
    /// Only this user listens: it may be a Daemon to use.
    Ours,
    /// Another user listens. Never load it: a look-alike page could collect the wallet password.
    Foreign(u32),
}

pub fn classify(owners: &[u32], me: u32) -> PortUse {
    match owners.iter().find(|&&uid| uid != me) {
        Some(&other) => PortUse::Foreign(other),
        None if owners.is_empty() => PortUse::Free,
        None => PortUse::Ours,
    }
}

/// The uids of LISTEN sockets in one table whose address reaches 127.0.0.1 on `port`.
pub fn parse(table: &str, port: u16, v6: bool) -> Vec<u32> {
    let port_hex = format!("{port:04X}");
    table
        .lines()
        .skip(1)
        .filter_map(|line| {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() < 8 || f[3] != LISTEN {
                return None;
            }
            let (addr, p) = f[1].split_once(':')?;
            if !p.eq_ignore_ascii_case(&port_hex) || !reaches_loopback(addr, v6) {
                return None;
            }
            f[7].parse().ok()
        })
        .collect()
}

/// The kernel prints each 32-bit word of an address in host byte order.
fn word(bytes: [u8; 4]) -> String {
    format!("{:08X}", u32::from_ne_bytes(bytes))
}

/// Whether a socket bound to `addr` accepts connections to 127.0.0.1.
fn reaches_loopback(addr: &str, v6: bool) -> bool {
    let addr = addr.to_ascii_uppercase();
    if v6 {
        let zero = word([0, 0, 0, 0]);
        let mapped = word([0, 0, 0xff, 0xff]);
        // `::` (a dual-stack socket also takes IPv4), `::ffff:0.0.0.0` and `::ffff:127.0.0.1`.
        let any = zero.repeat(4);
        let mapped_any = format!("{zero}{zero}{mapped}{zero}");
        let mapped_loopback = format!("{zero}{zero}{mapped}{}", word([127, 0, 0, 1]));
        addr == any || addr == mapped_any || addr == mapped_loopback
    } else {
        addr == word([127, 0, 0, 1]) || addr == word([0, 0, 0, 0])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";

    fn row(local: &str, state: &str, uid: u32) -> String {
        format!("   0: {local} 00000000:0000 {state} 00000000:00000000 00:00000000 00000000  {uid}        0 12345 1 0000000000000000 100 0 0 10 0\n")
    }

    #[test]
    fn finds_loopback_and_wildcard_listeners_on_the_port() {
        let lo = word([127, 0, 0, 1]);
        let any = word([0, 0, 0, 0]);
        let other = word([127, 0, 0, 2]);
        let table = format!(
            "{HEADER}{}{}{}{}{}",
            row(&format!("{lo}:1306"), "0A", 1000), // 127.0.0.1:4870, listening
            row(&format!("{any}:1306"), "0A", 0),   // 0.0.0.0:4870, listening
            row(&format!("{lo}:1306"), "01", 1001), // established, not a listener
            row(&format!("{other}:1306"), "0A", 1002), // 127.0.0.2 does not take 127.0.0.1
            row(&format!("{lo}:1307"), "0A", 1003), // another port
        );
        assert_eq!(parse(&table, 4870, false), vec![1000, 0]);
    }

    #[test]
    fn ipv6_wildcard_and_mapped_loopback_count() {
        let zero = word([0, 0, 0, 0]);
        let mapped = word([0, 0, 0xff, 0xff]);
        let lo = word([127, 0, 0, 1]);
        let v6_any = zero.repeat(4);
        let v6_mapped_lo = format!("{zero}{zero}{mapped}{lo}");
        let v6_loopback = format!("{zero}{zero}{zero}{}", word([0, 0, 0, 1])); // ::1 only
        let table = format!(
            "{HEADER}{}{}{}",
            row(&format!("{v6_any}:1306"), "0A", 1000),
            row(&format!("{v6_mapped_lo}:1306"), "0A", 1001),
            row(&format!("{v6_loopback}:1306"), "0A", 1002),
        );
        assert_eq!(parse(&table, 4870, true), vec![1000, 1001]);
    }

    #[test]
    fn another_users_listener_is_refused_even_beside_ours() {
        assert_eq!(classify(&[], 1000), PortUse::Free);
        assert_eq!(classify(&[1000, 1000], 1000), PortUse::Ours);
        assert_eq!(classify(&[1000, 1001], 1000), PortUse::Foreign(1001));
        assert_eq!(classify(&[0], 1000), PortUse::Foreign(0));
    }

    #[test]
    fn reads_this_machines_tables() {
        // Port 1 is privileged and unused on a normal machine.
        assert!(loopback_listeners(1)
            .expect("readable /proc/net/tcp")
            .is_empty());
    }
}
