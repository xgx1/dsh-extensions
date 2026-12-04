//! CLI entrypoint for `dsh-dracula-theme-core`.
//!
//! Subcommands:
//! - `emit <output-path> [--client-src <src> --client-out <out>]`: verify WCAG + ramps,
//!   then atomically emit `lib/tokens.generated.js` (and optionally classic `lib/client.js`).
//! - `check [dsh-client-root]`: verify WCAG + ramps + optional DSH stylesheet coverage.

use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use dsh_dracula_theme_core::coverage::verify_dsh_coverage;
use dsh_dracula_theme_core::emit::{emit_client_bundle, emit_tokens_esm, write_atomic};
use dsh_dracula_theme_core::wcag::{verify_monotonic_ramps, verify_wcag};

fn usage() -> &'static str {
    "Usage:\n  dsh-dracula-theme-core emit <tokens-out> [--client-src <src> --client-out <out>]\n  dsh-dracula-theme-core check [dsh-client-root]"
}

fn verify_core() -> Result<(dsh_dracula_theme_core::wcag::WcagReport, dsh_dracula_theme_core::wcag::RampReport), Vec<String>> {
    let mut all_errors = Vec::new();
    let wcag = match verify_wcag() {
        Ok(r) => Some(r),
        Err(errs) => {
            all_errors.extend(errs);
            None
        }
    };
    let ramps = match verify_monotonic_ramps() {
        Ok(r) => Some(r),
        Err(errs) => {
            all_errors.extend(errs);
            None
        }
    };
    if let (Some(w), Some(r)) = (wcag, ramps) {
        Ok((w, r))
    } else {
        Err(all_errors)
    }
}

fn run_emit(args: &[String]) -> ExitCode {
    let Some(tokens_out) = args.first() else {
        eprintln!("error: `emit` requires <tokens-out>\n{}", usage());
        return ExitCode::FAILURE;
    };

    let mut client_src: Option<PathBuf> = None;
    let mut client_out: Option<PathBuf> = None;
    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--client-src" => {
                let Some(val) = args.get(i + 1) else {
                    eprintln!("error: `--client-src` requires a path");
                    return ExitCode::FAILURE;
                };
                client_src = Some(PathBuf::from(val));
                i += 2;
            }
            "--client-out" => {
                let Some(val) = args.get(i + 1) else {
                    eprintln!("error: `--client-out` requires a path");
                    return ExitCode::FAILURE;
                };
                client_out = Some(PathBuf::from(val));
                i += 2;
            }
            other => {
                eprintln!("error: unknown option `{other}`\n{}", usage());
                return ExitCode::FAILURE;
            }
        }
    }

    if client_src.is_some() != client_out.is_some() {
        eprintln!("error: `--client-src` and `--client-out` must be provided together");
        return ExitCode::FAILURE;
    }

    // Gate emission on full WCAG + monotonicity verification so broken tokens are never written.
    let (wcag, ramps) = match verify_core() {
        Ok(v) => v,
        Err(errors) => {
            for err in errors {
                eprintln!("FAIL: {err}");
            }
            return ExitCode::FAILURE;
        }
    };

    let esm = emit_tokens_esm();
    let tokens_path = PathBuf::from(tokens_out);
    if let Err(err) = write_atomic(&tokens_path, &esm) {
        eprintln!("error: failed to write {}: {err}", tokens_path.display());
        return ExitCode::FAILURE;
    }

    let mut emitted = vec![tokens_path.display().to_string()];

    if let (Some(src_path), Some(out_path)) = (client_src, client_out) {
        let runtime_src = match fs::read_to_string(&src_path) {
            Ok(s) => s,
            Err(err) => {
                eprintln!("error: failed to read {}: {err}", src_path.display());
                return ExitCode::FAILURE;
            }
        };
        let bundle = match emit_client_bundle(&runtime_src) {
            Ok(b) => b,
            Err(err) => {
                eprintln!("error: {err}");
                return ExitCode::FAILURE;
            }
        };
        if let Err(err) = write_atomic(&out_path, &bundle) {
            eprintln!("error: failed to write {}: {err}", out_path.display());
            return ExitCode::FAILURE;
        }
        emitted.push(out_path.display().to_string());
    }

    println!(
        "ok: {} tokens verified (WCAG AA text {}/{}, AAA {}/{}, UI {}/{}; ramps {}+{}+{}); emitted {}",
        ramps.token_count,
        wcag.text_aa_passed,
        wcag.text_pairs,
        wcag.text_aaa_passed,
        wcag.text_pairs,
        wcag.ui_aa_passed,
        wcag.ui_pairs,
        ramps.surface_ladder_steps,
        ramps.bluish_ramp_steps,
        ramps.neutral_ramp_steps,
        emitted.join(", ")
    );
    ExitCode::SUCCESS
}

fn run_check(args: &[String]) -> ExitCode {
    if args.len() > 1 {
        eprintln!("error: `check` takes at most one [dsh-client-root] argument\n{}", usage());
        return ExitCode::FAILURE;
    }

    let (wcag, ramps) = match verify_core() {
        Ok(v) => v,
        Err(errors) => {
            for err in errors {
                eprintln!("FAIL: {err}");
            }
            return ExitCode::FAILURE;
        }
    };

    let client_root = args
        .first()
        .map(PathBuf::from)
        .or_else(|| env::var("DSH_CLIENT_ROOT").ok().filter(|s| !s.trim().is_empty()).map(PathBuf::from));

    if let Some(root) = client_root {
        match verify_dsh_coverage(&root) {
            Ok(cov) => {
                println!(
                    "ok: {} tokens verified (WCAG AA text {}/{}, AAA {}/{}, UI {}/{}; ramps {}+{}+{}; DSH coverage {}/{} sheets, {} dark decls in {})",
                    ramps.token_count,
                    wcag.text_aa_passed,
                    wcag.text_pairs,
                    wcag.text_aaa_passed,
                    wcag.text_pairs,
                    wcag.ui_aa_passed,
                    wcag.ui_pairs,
                    ramps.surface_ladder_steps,
                    ramps.bluish_ramp_steps,
                    ramps.neutral_ramp_steps,
                    cov.sheets_checked,
                    cov.sheets_checked,
                    cov.dark_declarations_checked,
                    cov.styles_dir
                );
            }
            Err(err) => {
                eprintln!("FAIL: {err}");
                return ExitCode::FAILURE;
            }
        }
    } else {
        println!(
            "ok: {} tokens verified (WCAG AA text {}/{}, AAA {}/{}, UI {}/{}; ramps {}+{}+{}; DSH coverage skipped: no [dsh-client-root] or DSH_CLIENT_ROOT)",
            ramps.token_count,
            wcag.text_aa_passed,
            wcag.text_pairs,
            wcag.text_aaa_passed,
            wcag.text_pairs,
            wcag.ui_aa_passed,
            wcag.ui_pairs,
            ramps.surface_ladder_steps,
            ramps.bluish_ramp_steps,
            ramps.neutral_ramp_steps
        );
    }

    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("emit") => run_emit(&args[1..]),
        Some("check") => run_check(&args[1..]),
        _ => {
            eprintln!("{}", usage());
            ExitCode::FAILURE
        }
    }
}
