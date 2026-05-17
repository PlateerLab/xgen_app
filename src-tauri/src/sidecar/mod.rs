//! Python sidecar process management (xgen-workflow, etc.).

pub mod commands;
pub mod manager;

pub use manager::{SidecarConfig, SidecarManager, SidecarStatus};
