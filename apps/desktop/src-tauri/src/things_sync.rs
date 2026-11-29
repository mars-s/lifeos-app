use std::{
    fmt,
    process::Command,
    sync::mpsc::{self, Receiver, RecvTimeoutError, Sender},
    thread,
    time::{Duration, Instant, SystemTime},
};

use serde_json::Value;

use crate::{
    convex::{CallError, Claimed, Convex},
    osa,
};

/// How often the loop claims Things Operations.
const TICK: Duration = Duration::from_secs(10);
/// How often the loop reads Things and syncs a snapshot when nothing else asked for one.
const SNAPSHOT_EVERY: Duration = Duration::from_secs(60);
/// How long the loop waits before asking the Keychain again for a missing or refused token.
const TOKEN_RETRY: Duration = Duration::from_secs(60);
/// The most operations one cycle claims, so a long queue cannot starve the snapshot.
const OPERATIONS_PER_CYCLE: usize = 20;
const BACKOFF_FIRST: Duration = Duration::from_secs(1);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
const KEYCHAIN_SERVICE: &str = "lifeos-app-things-sync";
const TOKEN_VAR: &str = "LIFEOS_THINGS_SYNC_TOKEN";

/// What the menu bar shows about the Things Bridge.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Status {
    pub(crate) synced_at: Option<SystemTime>,
    pub(crate) waiting: u64,
    pub(crate) problem: Option<String>,
}

impl Status {
    /// The first menu line: the last problem, or when Things last synced.
    pub(crate) fn headline(&self, now: SystemTime) -> String {
        match (&self.problem, self.synced_at) {
            (Some(problem), _) => problem.clone(),
            (None, Some(at)) => format!(
                "Synced with Things {}",
                ago(now.duration_since(at).unwrap_or_default())
            ),
            (None, None) => "Not synced with Things yet".to_owned(),
        }
    }
}

/// Wakes the Things Worker loop. Managed as Tauri state.
#[derive(Debug)]
pub(crate) struct Bridge {
    wake: Sender<()>,
}

impl Bridge {
    /// Asks the loop for a full cycle now: operations, then a snapshot.
    pub(crate) fn sync_now(&self) {
        if self.wake.send(()).is_err() {
            eprintln!("things-sync: the loop is not running");
        }
    }
}

/// Starts the Things Worker loop on its own thread. `report` runs after every cycle.
pub(crate) fn start(report: impl FnMut(&Status) + Send + 'static) -> Bridge {
    let (wake, woken) = mpsc::channel();
    thread::Builder::new()
        .name("things-sync".into())
        .spawn(move || Worker::new(report).run(&woken))
        .expect("the Things sync thread starts");
    Bridge { wake }
}

/// Wakes the Things Worker loop from the web app, as `invoke("sync_things_now")`.
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri hands commands their state by value"
)]
pub(crate) fn sync_things_now(bridge: tauri::State<'_, Bridge>) {
    bridge.sync_now();
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Wake {
    Asked,
    Tick,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Problem {
    NoToken,
    BadToken,
    Things(String),
    Offline,
    Convex(String),
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoToken => f.write_str("No Things Worker token in the Keychain"),
            Self::BadToken => f.write_str("LifeOS does not accept the Things Worker token"),
            Self::Things(detail) => write!(f, "Cannot read Things: {detail}"),
            Self::Offline => f.write_str("Cannot reach LifeOS"),
            Self::Convex(detail) => write!(f, "LifeOS refused the sync: {detail}"),
        }
    }
}

#[derive(Debug)]
enum Token {
    Held(String),
    Lacking {
        checked: Option<Instant>,
        problem: Problem,
    },
}

struct Worker<R> {
    convex: Convex,
    report: R,
    token: Token,
    synced_at: Option<SystemTime>,
    waiting: u64,
    last_snapshot: Option<Instant>,
    operations_problem: Option<Problem>,
    snapshot_problem: Option<Problem>,
}

impl<R: FnMut(&Status)> Worker<R> {
    fn new(report: R) -> Self {
        Self {
            convex: Convex::new(),
            report,
            token: Token::Lacking {
                checked: None,
                problem: Problem::NoToken,
            },
            synced_at: None,
            waiting: 0,
            last_snapshot: None,
            operations_problem: None,
            snapshot_problem: None,
        }
    }

    fn run(mut self, woken: &Receiver<()>) {
        let mut wake = Wake::Asked;
        loop {
            self.cycle(wake);
            let status = self.status();
            (self.report)(&status);
            wake = match woken.recv_timeout(TICK) {
                Ok(()) => Wake::Asked,
                Err(RecvTimeoutError::Timeout) => Wake::Tick,
                Err(RecvTimeoutError::Disconnected) => {
                    thread::sleep(TICK);
                    Wake::Tick
                }
            };
            while woken.try_recv().is_ok() {}
        }
    }

    fn status(&self) -> Status {
        let token_problem = match &self.token {
            Token::Held(_) => None,
            Token::Lacking { problem, .. } => Some(problem),
        };
        Status {
            synced_at: self.synced_at,
            waiting: self.waiting,
            problem: token_problem
                .or(self.snapshot_problem.as_ref())
                .or(self.operations_problem.as_ref())
                .map(Problem::to_string),
        }
    }

    fn cycle(&mut self, wake: Wake) {
        let Some(token) = self.token(wake) else {
            return;
        };
        let finished = self.drain_operations(&token);
        if matches!(self.token, Token::Lacking { .. }) {
            return;
        }
        let due = self
            .last_snapshot
            .is_none_or(|at| at.elapsed() >= SNAPSHOT_EVERY);
        if wake == Wake::Asked || finished > 0 || due {
            self.snapshot(&token);
        }
    }

    fn token(&mut self, wake: Wake) -> Option<String> {
        match &self.token {
            Token::Held(token) => return Some(token.clone()),
            Token::Lacking { checked, .. } => {
                let due =
                    wake == Wake::Asked || checked.is_none_or(|at| at.elapsed() >= TOKEN_RETRY);
                if !due {
                    return None;
                }
            }
        }
        let Some(token) = read_token() else {
            eprintln!("things-sync: no Worker token in the Keychain (service {KEYCHAIN_SERVICE})");
            self.token = Token::Lacking {
                checked: Some(Instant::now()),
                problem: Problem::NoToken,
            };
            return None;
        };
        self.token = Token::Held(token.clone());
        Some(token)
    }

    fn drain_operations(&mut self, token: &str) -> usize {
        self.operations_problem = None;
        let mut finished = 0;
        while finished < OPERATIONS_PER_CYCLE {
            match self.convex.claim(token) {
                Ok(None) => break,
                Ok(Some(claimed)) => {
                    self.carry_out(token, claimed);
                    finished += 1;
                }
                Err(error) => {
                    self.operations_problem = Some(self.fail("claim an operation", error));
                    return finished;
                }
            }
        }
        if finished > 0 {
            eprintln!("things-sync: finished {finished} Things operation(s)");
        }
        finished
    }

    fn carry_out(&mut self, token: &str, first: Claimed) {
        let mut claimed = first;
        loop {
            let output = osa::apply(&claimed.step);
            match self.advance(token, &claimed, &output) {
                Ok(Some(next)) => claimed = next,
                Ok(None) => return,
                Err(error) => {
                    self.operations_problem =
                        Some(self.fail("advance an operation (dropped)", error));
                    return;
                }
            }
        }
    }

    fn advance(
        &self,
        token: &str,
        ran: &Claimed,
        output: &Value,
    ) -> Result<Option<Claimed>, CallError> {
        let mut failures = 0;
        loop {
            match self.convex.advance(token, ran, output) {
                Err(CallError::Unreachable(detail)) => {
                    let wait = backoff(failures);
                    eprintln!(
                        "things-sync: could not report a step ({detail}), retrying in {wait:?}"
                    );
                    thread::sleep(wait);
                    failures += 1;
                }
                reply => return reply,
            }
        }
    }

    fn snapshot(&mut self, token: &str) {
        self.last_snapshot = Some(Instant::now());
        let raw = match osa::read_things() {
            Ok(raw) => raw,
            Err(detail) => {
                eprintln!("things-sync: could not read Things: {detail}");
                self.snapshot_problem = Some(Problem::Things(detail));
                return;
            }
        };
        match self.convex.sync(token, &raw) {
            Ok(synced) => {
                eprintln!(
                    "things-sync: synced with Things, {} waiting",
                    synced.waiting
                );
                self.synced_at = synced.at.or_else(|| Some(SystemTime::now()));
                self.waiting = synced.waiting;
                self.snapshot_problem = None;
            }
            Err(error) => self.snapshot_problem = Some(self.fail("sync a snapshot", error)),
        }
    }

    fn fail(&mut self, doing: &str, error: CallError) -> Problem {
        match error {
            CallError::Unreachable(detail) => {
                eprintln!("things-sync: could not {doing}: {detail}");
                Problem::Offline
            }
            CallError::BadToken => {
                eprintln!("things-sync: could not {doing}: Convex refused the Worker token");
                self.token = Token::Lacking {
                    checked: Some(Instant::now()),
                    problem: Problem::BadToken,
                };
                Problem::BadToken
            }
            CallError::Rejected(detail) => {
                eprintln!("things-sync: could not {doing}: {detail}");
                Problem::Convex(detail)
            }
        }
    }
}

fn read_token() -> Option<String> {
    if let Some(token) = std::env::var(TOKEN_VAR)
        .ok()
        .filter(|token| !token.is_empty())
    {
        return Some(token);
    }
    let account = std::env::var("USER")
        .or_else(|_| std::env::var("LOGNAME"))
        .ok()?;
    let found = Command::new("security")
        .args([
            "find-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            &account,
            "-w",
        ])
        .output()
        .ok()?;
    if !found.status.success() {
        return None;
    }
    let token = String::from_utf8(found.stdout).ok()?.trim().to_owned();
    (!token.is_empty()).then_some(token)
}

/// The wait before retry number `failures`: one second, doubling, capped at thirty.
fn backoff(failures: u32) -> Duration {
    BACKOFF_FIRST
        .saturating_mul(2_u32.saturating_pow(failures))
        .min(BACKOFF_MAX)
}

/// How long ago something happened, as the menu says it.
fn ago(elapsed: Duration) -> String {
    let minutes = elapsed.as_secs() / 60;
    let hours = minutes / 60;
    let days = hours / 24;
    match (minutes, hours, days) {
        (0, _, _) => "just now".to_owned(),
        (m, 0, _) => format!("{m} min ago"),
        (_, 1, 0) => "an hour ago".to_owned(),
        (_, h, 0) => format!("{h} hours ago"),
        (_, _, 1) => "a day ago".to_owned(),
        (_, _, d) => format!("{d} days ago"),
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, SystemTime};

    use super::{Status, ago, backoff};

    #[test]
    fn backoff_doubles_from_one_second_to_thirty() {
        let waits: Vec<u64> = (0..8).map(|n| backoff(n).as_secs()).collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 30, 30, 30], "backoff steps");
        assert_eq!(
            backoff(u32::MAX),
            Duration::from_secs(30),
            "never overflows"
        );
    }

    #[test]
    fn ago_reads_like_a_person() {
        for (seconds, want) in [
            (0, "just now"),
            (59, "just now"),
            (60, "1 min ago"),
            (59 * 60, "59 min ago"),
            (3600, "an hour ago"),
            (5 * 3600, "5 hours ago"),
            (24 * 3600, "a day ago"),
            (3 * 24 * 3600, "3 days ago"),
        ] {
            assert_eq!(ago(Duration::from_secs(seconds)), want, "{seconds} seconds");
        }
    }

    #[test]
    fn the_headline_puts_a_problem_first() {
        let now = SystemTime::now();
        let synced = Status {
            synced_at: now.checked_sub(Duration::from_secs(120)),
            waiting: 0,
            problem: None,
        };
        assert_eq!(
            synced.headline(now),
            "Synced with Things 2 min ago",
            "synced"
        );
        let stuck = Status {
            problem: Some("Cannot read Things: Things is not running".into()),
            ..synced
        };
        assert_eq!(
            stuck.headline(now),
            "Cannot read Things: Things is not running",
            "problem"
        );
        assert_eq!(
            Status::default().headline(now),
            "Not synced with Things yet",
            "never synced"
        );
    }

    #[test]
    fn a_sync_from_the_future_reads_as_just_now() {
        let now = SystemTime::now();
        let status = Status {
            synced_at: now.checked_add(Duration::from_secs(5)),
            ..Status::default()
        };
        assert_eq!(
            status.headline(now),
            "Synced with Things just now",
            "clock skew"
        );
    }
}
