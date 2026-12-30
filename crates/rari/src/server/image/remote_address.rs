use std::{
    env,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use tokio::net::lookup_host;
use url::Url;

const PROXY_VARIABLES: [&str; 6] =
    ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];

pub fn is_private_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_private_v4(ip),
        IpAddr::V6(ip) => is_private_v6(ip),
    }
}

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 0
        || (a == 100 && (64..=127).contains(&b))
        || ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
}

fn is_private_v6(ip: Ipv6Addr) -> bool {
    let segments = ip.segments();
    let embedded_v4 = |high: u16, low: u16| {
        let [a, b] = high.to_be_bytes();
        let [c, d] = low.to_be_bytes();
        Ipv4Addr::new(a, b, c, d)
    };

    if ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || ip.is_unique_local()
        || ip.is_unicast_link_local()
    {
        return true;
    }

    match segments {
        [0, 0, 0, 0, 0, 0 | 0xffff, high, low] | [0x64, 0xff9b, 0, 0, 0, 0, high, low] => {
            is_private_v4(embedded_v4(high, low))
        }
        [0x2002, high, low, ..] => is_private_v4(embedded_v4(high, low)),
        [0x2001, 0, server_high, server_low, _, _, client_high, client_low] => {
            is_private_v4(embedded_v4(server_high, server_low))
                || is_private_v4(embedded_v4(!client_high, !client_low))
        }
        _ => false,
    }
}

/// Checks the addresses the connection will actually use, so a name can't pass
/// a check and then resolve to something else.
pub struct PublicResolver {
    proxy_hosts: Vec<String>,
}

impl PublicResolver {
    pub fn from_env() -> Self {
        Self {
            proxy_hosts: PROXY_VARIABLES
                .iter()
                .filter_map(|name| env::var(name).ok())
                .filter_map(|value| proxy_host(&value))
                .collect(),
        }
    }
}

fn proxy_host(value: &str) -> Option<String> {
    let url = if value.contains("://") {
        Url::parse(value)
    } else {
        Url::parse(&format!("http://{value}"))
    };
    url.ok()?.host_str().map(str::to_string)
}

impl Resolve for PublicResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        let is_proxy = self.proxy_hosts.iter().any(|proxy| proxy.eq_ignore_ascii_case(&host));

        Box::pin(async move {
            let addresses: Vec<SocketAddr> = lookup_host((host.as_str(), 0)).await?.collect();
            if !is_proxy && addresses.iter().any(|address| is_private_address(address.ip())) {
                return Err(format!("'{host}' resolves to a private or reserved address").into());
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn private_addresses_are_recognised_in_every_form() {
        for ip in [
            "0.0.0.0",
            "10.0.0.1",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::7f00:1",
            "::ffff:10.0.0.1",
            "64:ff9b::a9fe:a9fe",
            "2002:7f00:1::",
            "2001:0:a00:1::",
            "2001:0:808:808::80ff:fffe",
            "fc00::1",
            "fe80::1",
            "ff02::1",
        ] {
            assert!(is_private_address(ip.parse().expect("address")), "{ip}");
        }
    }

    #[test]
    fn public_addresses_are_not_blocked() {
        for ip in [
            "1.1.1.1",
            "100.63.0.1",
            "100.128.0.1",
            "172.15.0.1",
            "172.32.0.1",
            "::ffff:1.1.1.1",
            "64:ff9b::101:101",
            "2606:4700:4700::1111",
        ] {
            assert!(!is_private_address(ip.parse().expect("address")), "{ip}");
        }
    }

    #[tokio::test]
    async fn only_a_configured_proxy_may_be_private() {
        let resolve = |proxy_hosts: Vec<String>| async move {
            let name = "localhost".parse::<Name>().expect("name");
            PublicResolver { proxy_hosts }.resolve(name).await.is_ok()
        };

        assert!(!resolve(Vec::new()).await);
        assert!(resolve(vec!["localhost".to_string()]).await);
    }

    #[test]
    fn proxy_hosts_are_read_with_or_without_a_scheme() {
        assert_eq!(proxy_host("http://user:pass@proxy.corp:3128").as_deref(), Some("proxy.corp"));
        assert_eq!(proxy_host("proxy.corp:3128").as_deref(), Some("proxy.corp"));
        assert_eq!(proxy_host(""), None);
    }
}
