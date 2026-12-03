//! NDJSON stdio loop: one request line in, one response line out.
//! Usage: `dsh-sidebar-taskbar-core <db path>`; `close` exits 0.

use std::io::{BufRead, Write};
use std::path::Path;
use std::process::ExitCode;

use dsh_sidebar_taskbar_core::{Store, error_line, step};

fn main() -> ExitCode {
    let Some(path) = std::env::args_os().nth(1) else {
        println!("{}", error_line("usage: dsh-sidebar-taskbar-core <db path>"));
        return ExitCode::from(2);
    };
    let mut store = match Store::open(Path::new(&path)) {
        Ok(store) => store,
        Err(error) => {
            println!("{}", error_line(&error));
            return ExitCode::from(2);
        }
    };

    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    // Each response is flushed before the next read: the caller waits on it.
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let exchange = step(&mut store, &line);
        let written = writeln!(out, "{}", exchange.response).and_then(|()| out.flush());
        if written.is_err() {
            break;
        }
        if exchange.exit {
            return ExitCode::SUCCESS;
        }
    }
    ExitCode::SUCCESS
}
