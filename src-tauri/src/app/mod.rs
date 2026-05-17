//! Application-level glue: shared state, persistent settings, runtime mode.

pub mod mode;
pub mod settings;
pub mod setup;
pub mod state;

pub use state::*;
