use std::{
    error::Error,
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use http::Uri;
use hyper_util::client::proxy::matcher::Matcher;
use reqwest::{
    Client, ClientBuilder, Response,
    dns::{Addrs, Name, Resolve, Resolving},
    redirect::Policy,
};
use tokio::net::lookup_host;
use url::Url;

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
struct PublicResolver;

impl Resolve for PublicResolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addresses = lookup_public(name.as_str()).await??;
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

async fn lookup_public(host: &str) -> io::Result<Result<Vec<SocketAddr>, PrivateAddress>> {
    let addresses: Vec<SocketAddr> = lookup_host((host, 0)).await?.collect();
    if addresses.iter().any(|address| is_private_address(address.ip())) {
        return Ok(Err(PrivateAddress(host.to_string())));
    }
    Ok(Ok(addresses))
}

#[derive(Debug, thiserror::Error)]
#[error("'{0}' resolves to a private or reserved address")]
struct PrivateAddress(String);

/// Fetches remote images without reaching private addresses. A proxy looks up
/// the image's host itself, so that host is checked here before asking it.
pub struct RemoteImageClient {
    direct: Client,
    proxied: Client,
    proxies: Matcher,
}

impl RemoteImageClient {
    pub fn from_env() -> reqwest::Result<Self> {
        Self::with_proxies(Matcher::from_system(), Self::builder())
    }

    fn with_proxies(proxies: Matcher, proxied: ClientBuilder) -> reqwest::Result<Self> {
        Ok(Self {
            direct: Self::builder().no_proxy().dns_resolver(Arc::new(PublicResolver)).build()?,
            proxied: proxied.build()?,
            proxies,
        })
    }

    fn builder() -> ClientBuilder {
        Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
    }

    pub async fn get(&self, url: Url) -> Result<Response, Box<dyn Error + Send + Sync>> {
        let uri: Uri = url.as_str().parse()?;
        if self.proxies.intercept(&uri).is_none() {
            return Ok(self.direct.get(url).send().await?);
        }

        // A network that only allows a proxy may have no DNS, so a failed
        // lookup leaves the decision to the proxy.
        if let Some(host) = url.domain()
            && let Ok(addresses) = lookup_public(host).await
        {
            addresses?;
        }
        Ok(self.proxied.get(url).send().await?)
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use reqwest::Proxy;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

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

    async fn image_server() -> SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let address = listener.local_addr().expect("address");
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let _ = stream.read(&mut [0; 1024]).await;
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\ncontent-length: 5\r\nconnection: close\r\n\r\nimage",
                    )
                    .await;
            }
        });
        address
    }

    fn client_behind(proxy: &str, no_proxy: &str) -> RemoteImageClient {
        let matcher =
            Matcher::builder().http(proxy.to_string()).no(no_proxy.to_string()).build_lossy();
        let proxied =
            RemoteImageClient::builder().proxy(Proxy::http(proxy).expect("proxy address"));
        RemoteImageClient::with_proxies(matcher, proxied).expect("client")
    }

    async fn is_fetched(client: &RemoteImageClient, url: &str) -> bool {
        client.get(url.parse().expect("url")).await.is_ok()
    }

    #[tokio::test]
    async fn a_proxy_is_not_asked_for_a_private_address() {
        let client = client_behind(&format!("http://{}", image_server().await), "");
        assert!(!is_fetched(&client, "http://localhost/a.png").await);
    }

    #[tokio::test]
    async fn a_proxy_on_a_private_address_still_serves_public_images() {
        let port = image_server().await.port();
        let client = client_behind(&format!("http://localhost:{port}"), "");
        assert!(is_fetched(&client, "http://1.1.1.1/a.png").await);
    }

    #[tokio::test]
    async fn a_name_only_the_proxy_can_look_up_is_left_to_it() {
        let client = client_behind(&format!("http://{}", image_server().await), "");
        assert!(is_fetched(&client, "http://cdn.invalid/a.png").await);
    }

    #[tokio::test]
    async fn sharing_a_name_with_the_proxy_does_not_make_an_image_host_trusted() {
        let port = image_server().await.port();
        let proxy = format!("http://localhost:{port}");
        let url = format!("http://localhost:{port}/a.png");

        assert!(!is_fetched(&client_behind(&proxy, "localhost"), &url).await);
        assert!(!is_fetched(&client_behind(&proxy, ""), &url).await);
    }
}
