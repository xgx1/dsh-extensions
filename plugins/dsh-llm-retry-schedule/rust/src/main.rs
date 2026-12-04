//! NDJSON stdio loop for `dsh-llm-retry-schedule-core`: one request line in,
//! one JSON response line out; `close` or clean EOF exits 0.
//! Fatal and I/O errors go to stderr only so stdout stays pure IPC JSON.

use std::io::{self, Write};
use std::process::ExitCode;

use dsh_llm_retry_schedule_core::{
    LineRead, MAX_LINE_BYTES, RetryEngine, error_line, read_bounded_line, step,
};

fn write_response(out: &mut impl Write, line: &str) -> io::Result<()> {
    writeln!(out, "{line}")?;
    out.flush()
}

fn main() -> ExitCode {
    let mut engine = RetryEngine::new();
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let mut out = io::stdout();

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
