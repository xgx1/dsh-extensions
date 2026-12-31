//! NDJSON stdio loop: one request line in, one response line out.
//! Usage: `dsh-sidebar-taskbar-core <db path>`; `close` exits 0.
//! Startup and fatal errors go to stderr only so stdout stays pure IPC JSON.

use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;

use dsh_sidebar_taskbar_core::{
    LineRead, MAX_LINE_BYTES, Store, error_line, read_bounded_line, step,
};

fn write_response(out: &mut impl Write, line: &str) -> io::Result<()> {
    writeln!(out, "{line}")?;
    out.flush()
}

fn main() -> ExitCode {
    let Some(path) = std::env::args_os().nth(1) else {
        eprintln!("usage: dsh-sidebar-taskbar-core <db path>");
        return ExitCode::from(2);
    };
    let mut store = match Store::open(Path::new(&path)) {
        Ok(store) => store,
        Err(error) => {
            eprintln!("failed to open store: {error}");
            return ExitCode::from(2);
        }
    };

    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut out = io::stdout();
    // Each response is flushed before the next read: the caller waits on it.
    loop {
        match read_bounded_line(&mut reader, MAX_LINE_BYTES) {
            Ok(LineRead::Eof) => return ExitCode::SUCCESS,
            Ok(LineRead::TooLong) => {
                let msg = error_line(&format!(
                    "invalid input: request line exceeds {MAX_LINE_BYTES} bytes"
                ));
                if let Err(err) = write_response(&mut out, &msg) {
                    if err.kind() == io::ErrorKind::BrokenPipe {
                        return ExitCode::SUCCESS;
                    }
                    eprintln!("stdout write failed: {err}");
                    return ExitCode::from(1);
                }
            }
            Ok(LineRead::InvalidUtf8) => {
                let msg = error_line("invalid input: request line is not valid utf-8");
                if let Err(err) = write_response(&mut out, &msg) {
                    if err.kind() == io::ErrorKind::BrokenPipe {
                        return ExitCode::SUCCESS;
                    }
                    eprintln!("stdout write failed: {err}");
                    return ExitCode::from(1);
                }
            }
            Ok(LineRead::Line(line)) => {
                let exchange = step(&mut store, &line);
                if let Err(err) = write_response(&mut out, &exchange.response) {
                    if err.kind() == io::ErrorKind::BrokenPipe {
                        return ExitCode::SUCCESS;
                    }
                    eprintln!("stdout write failed: {err}");
                    return ExitCode::from(1);
                }
                if exchange.exit {
                    return ExitCode::SUCCESS;
                }
            }
            Err(error) => {
                eprintln!("stdin read failed: {error}");
                return ExitCode::from(1);
            }
        }
    }
}
