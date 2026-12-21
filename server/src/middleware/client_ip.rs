use std::net::{IpAddr, SocketAddr};

use axum::http::HeaderMap;

/// Picks the IP address to rate-limit on.
///
/// With `trusted_proxy_hops` at 0 the server is reached directly, so the peer
/// address is the client and forwarding headers are ignored: any client could
/// set them.
///
/// Behind proxies, only what the connected proxy wrote is trusted. Each proxy
/// appends the address it saw to `X-Forwarded-For`, on the last line or on a
/// line of its own, so the entry `trusted_proxy_hops` from the right end of
/// the lines read as one list (RFC 9110 §5.3) is the client as the outermost
/// trusted proxy saw it. Entries left of it, and
/// `X-Real-IP`, may come from the client. Without a usable entry the peer
/// address is used.
///
/// An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) comes back as its IPv4
/// address, so it is keyed, stored and shown like one.
pub fn client_ip(headers: &HeaderMap, addr: SocketAddr, trusted_proxy_hops: u32) -> IpAddr {
    forwarded_ip(headers, trusted_proxy_hops)
        .unwrap_or_else(|| addr.ip())
        .to_canonical()
}

fn forwarded_ip(headers: &HeaderMap, trusted_proxy_hops: u32) -> Option<IpAddr> {
    let skip = trusted_proxy_hops.checked_sub(1)?;
    let lines = headers
        .get_all("x-forwarded-for")
        .iter()
        .map(|line| line.to_str().ok())
        .collect::<Option<Vec<_>>>()?;
    lines
        .join(",")
        .rsplit(',')
        .nth(skip as usize)?
        .trim()
        .parse()
        .ok()
}

/// Rate-limit key for an IP. IPv4 uses the full address. IPv6 uses the /64
/// prefix, since one user can easily rotate through a whole /64.
pub fn rate_limit_ip_key(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            let segments = v6.segments();
            format!(
                "{:x}:{:x}:{:x}:{:x}::/64",
                segments[0], segments[1], segments[2], segments[3]
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr() -> SocketAddr {
        "10.0.0.1:12345".parse().unwrap()
    }

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.append(*name, value.parse().unwrap());
        }
        headers
    }

    #[test]
    fn not_behind_proxy_ignores_both_headers() {
        let headers = headers(&[
            ("x-forwarded-for", "203.0.113.5"),
            ("x-real-ip", "198.51.100.1"),
        ]);
        assert_eq!(client_ip(&headers, addr(), 0), addr().ip());
    }

    #[test]
    fn behind_proxy_ignores_client_real_ip_for_forwarded_for() {
        let headers = headers(&[
            ("x-real-ip", "198.51.100.1"),
            ("x-forwarded-for", "203.0.113.5"),
        ]);
        assert_eq!(client_ip(&headers, addr(), 1), ip("203.0.113.5"));
    }

    #[test]
    fn behind_proxy_ignores_client_real_ip_without_forwarded_for() {
        let headers = headers(&[("x-real-ip", "198.51.100.1")]);
        assert_eq!(client_ip(&headers, addr(), 1), addr().ip());
    }

    #[test]
    fn behind_proxy_takes_the_rightmost_forwarded_for_entry() {
        let headers = headers(&[("x-forwarded-for", "198.51.100.1, 203.0.113.5")]);
        assert_eq!(client_ip(&headers, addr(), 1), ip("203.0.113.5"));
    }

    #[test]
    fn behind_proxy_reads_the_last_forwarded_for_line() {
        let headers = headers(&[
            ("x-forwarded-for", "198.51.100.1"),
            ("x-forwarded-for", "203.0.113.5"),
        ]);
        assert_eq!(client_ip(&headers, addr(), 1), ip("203.0.113.5"));
    }

    #[test]
    fn trusted_proxy_hops_count_across_forwarded_for_lines() {
        // HAProxy adds its own line instead of appending to the last one.
        let headers = headers(&[
            ("x-forwarded-for", "198.51.100.1, 203.0.113.5"),
            ("x-forwarded-for", "198.51.100.9"),
        ]);
        assert_eq!(client_ip(&headers, addr(), 2), ip("203.0.113.5"));
    }

    #[test]
    fn trusted_proxy_hops_counts_entries_from_the_right() {
        let headers = headers(&[("x-forwarded-for", "203.0.113.5, 198.51.100.9")]);
        assert_eq!(client_ip(&headers, addr(), 1), ip("198.51.100.9"));
        assert_eq!(client_ip(&headers, addr(), 2), ip("203.0.113.5"));
        assert_eq!(client_ip(&headers, addr(), 3), addr().ip());
    }

    #[test]
    fn behind_proxy_falls_back_to_connect_info_when_headers_absent() {
        assert_eq!(client_ip(&HeaderMap::new(), addr(), 1), addr().ip());
    }

    #[test]
    fn behind_proxy_falls_back_to_connect_info_when_header_unparseable() {
        let headers = headers(&[("x-forwarded-for", "not-an-ip")]);
        assert_eq!(client_ip(&headers, addr(), 1), addr().ip());
    }

    #[test]
    fn ipv4_mapped_addresses_are_keyed_as_ipv4() {
        let key = |peer: &str, forwarded: &str| {
            let headers = headers(&[("x-forwarded-for", forwarded)]);
            rate_limit_ip_key(client_ip(&headers, peer.parse().unwrap(), 1))
        };
        let mapped = key("10.0.0.1:1", "::ffff:203.0.113.5");
        assert_eq!(mapped, rate_limit_ip_key(ip("203.0.113.5")));
        assert_ne!(mapped, key("10.0.0.1:1", "::ffff:203.0.113.6"));
        // A dual-stack listener reports an IPv4 peer in mapped form too.
        assert_eq!(key("[::ffff:203.0.113.5]:1", "bogus"), "203.0.113.5");
    }

    #[test]
    fn rate_limit_ip_key_keeps_ipv4_as_full_address() {
        assert_eq!(rate_limit_ip_key(ip("203.0.113.5")), "203.0.113.5");
    }

    #[test]
    fn rate_limit_ip_key_collapses_ipv6_to_slash_64() {
        // Addresses in the same /64 must share a key.
        let a = ip("2001:db8:1234:5678:aaaa:bbbb:cccc:dddd");
        let b = ip("2001:db8:1234:5678:1111:2222:3333:4444");
        assert_eq!(rate_limit_ip_key(a), rate_limit_ip_key(b));
        assert_eq!(rate_limit_ip_key(a), "2001:db8:1234:5678::/64");
    }

    #[test]
    fn rate_limit_ip_key_distinguishes_different_ipv6_prefixes() {
        let a = ip("2001:db8:1234:5678::1");
        let b = ip("2001:db8:1234:5679::1");
        assert_ne!(rate_limit_ip_key(a), rate_limit_ip_key(b));
    }
}
