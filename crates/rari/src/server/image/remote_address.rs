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
use tokio::{net::lookup_host, time};
use url::Url;

const PROXY_LOOKUP_TIMEOUT: Duration = Duration::from_secs(2);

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

type PublicLookup = io::Result<Result<Vec<SocketAddr>, PrivateAddress>>;

async fn lookup_public(host: &str) -> PublicLookup {
    let addresses: Vec<SocketAddr> = lookup_host((host, 0)).await?.collect();
    if addresses.iter().any(|address| is_private_address(address.ip())) {
        return Ok(Err(PrivateAddress(host.to_string())));
    }
    Ok(Ok(addresses))
}

/// A network that only allows a proxy may have no working DNS, so a lookup that
/// fails or takes too long leaves the decision to the proxy.
async fn check_before_proxy(
    lookup: impl Future<Output = PublicLookup>,
    limit: Duration,
) -> Result<(), PrivateAddress> {
    match time::timeout(limit, lookup).await {
        Ok(Ok(addresses)) => addresses.map(|_| ()),
        Ok(Err(_)) | Err(_) => Ok(()),
    }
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

        if let Some(host) = url.domain() {
            check_before_proxy(lookup_public(host), PROXY_LOOKUP_TIMEOUT).await?;
        }
        Ok(self.proxied.get(url).send().await?)
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::{
        future,
        sync::atomic::{AtomicUsize, Ordering},
    };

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

    struct TestProxy {
        port: u16,
        requests: Arc<AtomicUsize>,
    }

    impl TestProxy {
        async fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
            let port = listener.local_addr().expect("address").port();
            let requests = Arc::new(AtomicUsize::new(0));
            let counter = Arc::clone(&requests);
            tokio::spawn(async move {
                while let Ok((mut stream, _)) = listener.accept().await {
                    counter.fetch_add(1, Ordering::SeqCst);
                    let _ = stream.read(&mut [0; 1024]).await;
                    let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n").await;
                }
            });
            Self { port, requests }
        }

        async fn is_asked_for(&self, url: &str, no_proxy: &str) -> bool {
            let address = format!("http://localhost:{}", self.port);
            let matcher =
                Matcher::builder().all(address.clone()).no(no_proxy.to_string()).build_lossy();
            let proxied =
                RemoteImageClient::builder().proxy(Proxy::all(&address).expect("proxy address"));
            let client = RemoteImageClient::with_proxies(matcher, proxied).expect("client");

            let _ = client.get(url.parse().expect("url")).await;
            self.requests.load(Ordering::SeqCst) > 0
        }
    }

    #[tokio::test]
    async fn a_proxy_is_not_asked_for_a_private_address() {
        let proxy = TestProxy::start().await;
        assert!(!proxy.is_asked_for("https://localhost/a.png", "").await);
    }

    #[tokio::test]
    async fn a_proxy_on_a_private_address_is_still_asked_for_public_images() {
        let proxy = TestProxy::start().await;
        assert!(proxy.is_asked_for("https://1.1.1.1/a.png", "").await);
    }

    #[tokio::test]
    async fn a_name_only_the_proxy_can_look_up_is_left_to_it() {
        let proxy = TestProxy::start().await;
        assert!(proxy.is_asked_for("https://cdn.invalid/a.png", "").await);
    }

    #[tokio::test]
    async fn sharing_a_name_with_the_proxy_does_not_make_an_image_host_trusted() {
        let proxy = TestProxy::start().await;
        let url = format!("https://localhost:{}/a.png", proxy.port);
        assert!(!proxy.is_asked_for(&url, "localhost").await);
        assert!(!proxy.is_asked_for(&url, "").await);
    }

    #[tokio::test]
    async fn a_slow_lookup_does_not_hold_up_the_proxy() {
        let limit = Duration::from_millis(10);
        let check = check_before_proxy(future::pending(), limit);
        assert!(time::timeout(Duration::from_secs(5), check).await.expect("bounded").is_ok());
    }
}
