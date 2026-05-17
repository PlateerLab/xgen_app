//! Shared process-wide HTTP client.
//!
//! `reqwest::Client` owns a connection pool and is cheap to clone (it is
//! reference-counted internally). Reuse one client instead of constructing a
//! fresh one — and a fresh pool — on every request. Per-request settings such
//! as timeouts can still be applied via `RequestBuilder::timeout`.

use std::sync::OnceLock;

static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// The shared HTTP client. Cloning is cheap and shares the connection pool.
pub fn client() -> reqwest::Client {
    CLIENT.get_or_init(reqwest::Client::new).clone()
}
