//! Where the window may go. It shows the bundled loading page and the Daemon's UI; other web
//! links open in the system browser, and everything else is dropped.

use url::Url;

#[derive(Debug, PartialEq, Eq)]
pub enum Nav {
    Allow,
    /// Open in the system browser instead.
    External,
    Deny,
}

pub fn decide(url: &Url, port: u16) -> Nav {
    let no_credentials = url.username().is_empty() && url.password().is_none();
    match url.scheme() {
        // The bundled loading page.
        "tauri" if url.host_str() == Some("localhost") => Nav::Allow,
        "http"
            if url.host_str() == Some("127.0.0.1")
                && url.port_or_known_default() == Some(port)
                && no_credentials =>
        {
            Nav::Allow
        }
        "http" | "https" => Nav::External,
        "about" if url.as_str() == "about:blank" => Nav::Allow,
        _ => Nav::Deny,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(u: &str) -> Nav {
        decide(&Url::parse(u).unwrap(), 4870)
    }

    #[test]
    fn only_the_loading_page_and_the_daemon_stay_in_the_window() {
        assert_eq!(d("tauri://localhost/index.html#error=x"), Nav::Allow);
        assert_eq!(d("http://127.0.0.1:4870/"), Nav::Allow);
        assert_eq!(d("http://127.0.0.1:4870/settings?tab=policy"), Nav::Allow);
        assert_eq!(d("about:blank"), Nav::Allow);
    }

    #[test]
    fn other_web_links_go_to_the_system_browser() {
        assert_eq!(d("https://etherscan.io/tx/0xabc"), Nav::External);
        assert_eq!(d("http://127.0.0.1:4871/"), Nav::External);
        assert_eq!(d("http://localhost:4870/"), Nav::External);
        assert_eq!(d("https://127.0.0.1:4870/"), Nav::External);
        assert_eq!(d("http://user:pw@127.0.0.1:4870/"), Nav::External);
    }

    #[test]
    fn everything_else_is_dropped() {
        assert_eq!(d("tauri://evil.example/"), Nav::Deny);
        assert_eq!(d("file:///etc/passwd"), Nav::Deny);
        assert_eq!(d("javascript:alert(1)"), Nav::Deny);
        assert_eq!(d("data:text/html,hi"), Nav::Deny);
        assert_eq!(d("about:config"), Nav::Deny);
    }
}
