use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use dsh_dracula_theme_core::palette::all_tokens;

fn bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_dsh-dracula-theme-core"))
}

fn unique_tmp_dir(tag: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("dsh-dracula-cli-{tag}-{}-{n}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn cli_emit_is_atomic_and_deterministic() {
    let dir = unique_tmp_dir("emit");
    let tokens_path = dir.join("tokens.generated.js");
    let client_src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/client.js");
    let client_out = dir.join("client.js");

    let out1 = bin()
        .args([
            "emit",
            tokens_path.to_str().unwrap(),
            "--client-src",
            client_src.to_str().unwrap(),
            "--client-out",
            client_out.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(out1.status.success(), "stderr: {}", String::from_utf8_lossy(&out1.stderr));
    let bytes1_tokens = fs::read(&tokens_path).unwrap();
    let bytes1_client = fs::read(&client_out).unwrap();

    let out2 = bin()
        .args([
            "emit",
            tokens_path.to_str().unwrap(),
            "--client-src",
            client_src.to_str().unwrap(),
            "--client-out",
            client_out.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(out2.status.success());
    assert_eq!(bytes1_tokens, fs::read(&tokens_path).unwrap());
    assert_eq!(bytes1_client, fs::read(&client_out).unwrap());

    // Standalone `emit <output-path>` also works without client bundle flags.
    let solo_path = dir.join("solo.js");
    let out3 = bin().args(["emit", solo_path.to_str().unwrap()]).output().unwrap();
    assert!(out3.status.success());
    assert_eq!(bytes1_tokens, fs::read(&solo_path).unwrap());

    // Ensure no leftover temporary files remain.
    let entries: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(entries.len(), 3);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn cli_check_without_root_and_with_synthetic_fixtures() {
    // Without DSH_CLIENT_ROOT: passes WCAG + ramps.
    let out = bin().arg("check").env_remove("DSH_CLIENT_ROOT").output().unwrap();
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    assert!(String::from_utf8_lossy(&out.stdout).contains("167 tokens verified"));

    // Missing styles directory fails with exit code 1.
    let empty_dir = unique_tmp_dir("empty");
    let fail_missing = bin().args(["check", empty_dir.to_str().unwrap()]).output().unwrap();
    assert!(!fail_missing.status.success());
    let _ = fs::remove_dir_all(&empty_dir);

    // Synthetic fixture with uncovered dark token fails with exit code 1.
    let bad_dir = unique_tmp_dir("bad-cov");
    let mut dp = String::from(":root {\n");
    for tok in all_tokens() {
        dp.push_str(&format!("  {}: {};\n", tok.name, tok.value));
    }
    dp.push_str("  --dsw-missing-token: #123456;\n}\nbody[data-ds-dark-theme] { --dsw-missing-token: #123456; }\n");
    fs::write(bad_dir.join("design-platform.css"), &dp).unwrap();
    for sheet in ["shiki.css", "onboarding.css", "gradient-shadow-text.css"] {
        fs::write(bad_dir.join(sheet), "body[data-ds-dark-theme] { --dsw-alias-bg-base: #000; }").unwrap();
    }
    let fail_cov = bin().args(["check", bad_dir.to_str().unwrap()]).output().unwrap();
    assert!(!fail_cov.status.success());
    assert!(String::from_utf8_lossy(&fail_cov.stderr).contains("--dsw-missing-token"));
    let _ = fs::remove_dir_all(&bad_dir);
}

#[test]
fn cli_rejects_unknown_subcommand() {
    let out = bin().arg("bogus").output().unwrap();
    assert!(!out.status.success());
}
