//! NDJSON stdio loop for `dsh-auto-continue-core`: one request line in, one response line out.
//! Startup and fatal errors go strictly to stderr so stdout stays pure IPC JSON.

use std::io::{self, Write};
use std::process::ExitCode;

use dsh_auto_continue_core::{
    AutoContinueEngine, LineRead, MAX_LINE_BYTES, error_line, read_bounded_line, step,
};

fn write_response(out: &mut impl Write, line: &str) -> io::Result<()> {
    writeln!(out, "{line}")?;
    out.flush()
}

fn main() -> ExitCode {
    if std::env::args_os().len() > 1 {
        eprintln!("usage: dsh-auto-continue-core (no arguments)");
        return ExitCode::from(2);
    }

    let mut engine = AutoContinueEngine::new();
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut out = io::stdout();

    // Each response is flushed before reading the next line: the caller waits strictly FIFO.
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
                let exchange = step(&mut engine, &line);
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
