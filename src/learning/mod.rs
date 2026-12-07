pub mod diff;
pub mod session;

pub use diff::{diff_report, diff_report_with_noise, matches_release_state, DiffResult};
pub use session::{CoverageAuditReport, LearningFrameOutcome, LearningPhase, LearningSession};
