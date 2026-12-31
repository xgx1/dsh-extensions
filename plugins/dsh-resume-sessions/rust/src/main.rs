//! NDJSON stdio loop for `dsh-resume-sessions-core`.
//! Usage:
//!   `dsh-resume-sessions-core <db path>`      — persistent NDJSON server over stdio
//!   `dsh-resume-sessions-core --resolve-config` — one-shot config validation from stdin
//! Startup and fatal I/O errors go strictly to stderr so stdout stays pure JSON.

use std::ffi::OsStr;
use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;

use dsh_resume_sessions_core::{
    LineRead, MAX_LINE_BYTES, Store, error_line, read_bounded_line, step,
    step_resolve_config_only,
};

fn write_response(out: &mut impl Write, line: &str) -> io::Result<()> {
    writeln!(out, "{line}")?;
    out.flush()
}

fn emit_or_exit(out: &mut impl Write, line: &str) -> Option<ExitCode> {
    match write_response(out, line) {
        Ok(()) => None,
        Err(err) if err.kind() == io::ErrorKind::BrokenPipe => Some(ExitCode::SUCCESS),
        Err(err) => {
            eprintln!("stdout write failed: {err}");
            Some(ExitCode::from(1))
        }
    }
}

fn run_resolve_config_once() -> ExitCode {
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut out = io::stdout();
    let response = match read_bounded_line(&mut reader, MAX_LINE_BYTES) {
        Ok(LineRead::Eof) => step_resolve_config_only("{}"),
        Ok(LineRead::TooLong) => error_line(&format!(
            "invalid input: request line exceeds {MAX_LINE_BYTES} bytes"
        )),
        Ok(LineRead::InvalidUtf8) => {
            error_line("invalid input: request line is not valid utf-8")
        }
        Ok(LineRead::Line(line)) => step_resolve_config_only(&line),
        Err(err) => {
            eprintln!("stdin read failed: {err}");
            return ExitCode::from(1);
        }
    };
    emit_or_exit(&mut out, &response).unwrap_or(ExitCode::SUCCESS)
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() != 1 || args[0].is_empty() {
        eprintln!("usage: dsh-resume-sessions-core <db path> | --resolve-config");
        return ExitCode::from(2);
    }
    if args[0] == OsStr::new("--resolve-config") {
        return run_resolve_config_once();
    }

    let mut store = match Store::open(Path::new(&args[0])) {
        Ok(store) => store,
        Err(error) => {
            eprintln!("failed to open store: {error}");
            return ExitCode::from(2);
        }
    };

    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut out = io::stdout();
    loop {
        match read_bounded_line(&mut reader, MAX_LINE_BYTES) {
            Ok(LineRead::Eof) => {
                let _ = store.checkpoint_truncate();
                return ExitCode::SUCCESS;
            }
            Ok(LineRead::TooLong) => {
                let msg = error_line(&format!(
                    "invalid input: request line exceeds {MAX_LINE_BYTES} bytes"
                ));
                if let Some(code) = emit_or_exit(&mut out, &msg) {
                    return code;
                }
            }
            Ok(LineRead::InvalidUtf8) => {
                let msg = error_line("invalid input: request line is not valid utf-8");
                if let Some(code) = emit_or_exit(&mut out, &msg) {
                    return code;
                }
            }
            Ok(LineRead::Line(line)) => {
                let exchange = step(&mut store, &line);
                if let Some(code) = emit_or_exit(&mut out, &exchange.response) {
                    return code;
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
