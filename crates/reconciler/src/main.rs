//! `reconcile [snapshot.json]`: reads a snapshot from the path or stdin and prints the report on stdout.
//! Exit 0 agree, 1 differences, 2 incomplete, 3 bad snapshot (message on stderr).

use reconciler::report::Outcome;
use std::io::{Read, Write};
use std::process::ExitCode;

fn main() -> ExitCode {
    let input = match std::env::args_os().nth(1) {
        Some(path) => std::fs::read(&path).map_err(|e| format!("cannot read {}: {e}", path.to_string_lossy())),
        None => {
            let mut buf = Vec::new();
            std::io::stdin().read_to_end(&mut buf).map(|_| buf).map_err(|e| format!("cannot read stdin: {e}"))
        }
    };
    let report = match input.and_then(|bytes| reconciler::run(&bytes).map_err(|e| e.to_string())) {
        Ok(report) => report,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(3);
        }
    };
    if std::io::stdout().write_all(reconciler::to_json(&report).as_bytes()).is_err() {
        return ExitCode::from(3);
    }
    ExitCode::from(match report.result {
        Outcome::Agree => 0,
        Outcome::Differences => 1,
        Outcome::Incomplete => 2,
    })
}
