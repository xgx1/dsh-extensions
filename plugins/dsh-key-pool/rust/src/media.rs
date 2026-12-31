//! Omni accepts images and audio, not video containers. Convert before pool selection.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use tokio::{fs, process::Command, sync::Semaphore, time::timeout};

type Result<T> = std::result::Result<T, &'static str>;
static SLOTS: Semaphore = Semaphore::const_new(2);

pub(crate) async fn prepare(body: &mut Value) -> Result<()> {
    if body["model"] != "omni" {
        return Ok(());
    }
    match body.as_object_mut().unwrap().remove("raw") {
        Some(Value::Bool(true)) => return Ok(()),
        None | Some(Value::Bool(false)) => {}
        _ => return Err("omni raw must be boolean"),
    }
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return Ok(());
    };
    for message in messages {
        let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        for part in std::mem::take(parts) {
            let kind = part["type"].as_str().unwrap_or_default();
            let video = match kind {
                "video_url" | "video" | "input_video" => true,
                "audio_url" | "audio" | "input_audio" => false,
                _ => {
                    parts.push(part);
                    continue;
                }
            };
            let payload = part.get(kind).unwrap_or(&part);
            let data = payload
                .get("data")
                .or_else(|| payload.get("url"))
                .unwrap_or(payload)
                .as_str()
                .ok_or("missing omni media data")?;
            let encoded = data.split_once(";base64,").map_or(data, |(_, b64)| b64);
            let _permit = SLOTS.acquire().await.unwrap();
            let bytes = STANDARD
                .decode(encoded)
                .map_err(|_| "omni requires inline base64 media; use raw:true for external URLs")?;
            let output = timeout(Duration::from_secs(90), transcode(bytes, video))
                .await
                .map_err(|_| "omni media conversion timed out")??;
            parts.extend(output);
        }
    }
    Ok(())
}

async fn run(tool: &str, dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    // A seekable descriptor handles MP4 with trailing metadata without allowing nested file/network URLs.
    let input = std::fs::File::open(dir.join("source")).map_err(|_| "cannot open omni media")?;
    let out = Command::new(tool)
        .current_dir(dir)
        .kill_on_drop(true)
        .stdin(input)
        .stderr(std::process::Stdio::null())
        .args(["-v", "error", "-protocol_whitelist", "fd", "-i", "fd:"])
        .args(args)
        .output()
        .await
        .map_err(|_| "omni requires ffmpeg and ffprobe with fd support")?;
    if !out.status.success() {
        return Err("cannot decode omni media; check file and ffmpeg fd support");
    }
    Ok(out.stdout)
}

async fn transcode(bytes: Vec<u8>, video: bool) -> Result<Vec<Value>> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let dir = builder
        .tempdir()
        .map_err(|_| "cannot create omni temp directory")?;
    let dir = dir.path();
    fs::write(dir.join("source"), bytes)
        .await
        .map_err(|_| "cannot stage omni media")?;
    let mut parts = Vec::new();
    let mut args = vec!["-xerror"];
    let filter;
    let mut audio = true;
    if video {
        let probe = run(
            "ffprobe",
            dir,
            &[
                "-show_entries",
                "stream=codec_type:format=duration",
                "-of",
                "json",
            ],
        )
        .await?;
        let meta: Value = serde_json::from_slice(&probe).map_err(|_| "invalid video metadata")?;
        let duration = meta["format"]["duration"]
            .as_str()
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|s| s.is_finite() && *s > 0.)
            .ok_or("missing video duration")?;
        audio = meta["streams"]
            .as_array()
            .is_some_and(|streams| streams.iter().any(|s| s["codec_type"] == "audio"));
        filter = format!(
            "fps=1/{}:round=up,scale='min(512,iw)':'min(512,ih)':force_original_aspect_ratio=decrease",
            (duration / 24.).max(1.)
        );
        args.extend([
            "-map",
            "0:V:0",
            "-vf",
            &filter,
            "-frames:v",
            "24",
            "-threads",
            "2",
            "-q:v",
            "8",
            "%d.jpg",
        ]);
    }
    if audio {
        args.extend([
            "-map",
            "0:a:0",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-b:a",
            "24k",
            "-c:a",
            "libmp3lame",
            "audio.mp3",
        ]);
    }
    run("ffmpeg", dir, &args).await?;
    if video {
        for i in 1..=24 {
            let path = dir.join(format!("{i}.jpg"));
            if i > 1 && !path.exists() {
                break;
            }
            let jpeg = fs::read(path).await.map_err(|_| "missing video frame")?;
            parts.push(json!({"type":"image_url","image_url":{"url":format!("data:image/jpeg;base64,{}",STANDARD.encode(jpeg)),"detail":"low"}}));
        }
    }
    if audio {
        let mp3 = fs::read(dir.join("audio.mp3"))
            .await
            .map_err(|_| "missing audio")?;
        parts.push(json!({"type":"input_audio","input_audio":{"format":"mp3","data":STANDARD.encode(mp3)}}));
    }
    Ok(parts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bypass_is_explicit_and_local() {
        let mut body = json!({"model":"omni","messages":[{"content":[{"type":"video_url","video_url":{"url":"https://example.invalid/v"}}]}]});
        let original = body.clone();
        body["raw"] = json!(true);
        prepare(&mut body).await.unwrap();
        assert_eq!(body, original);
        assert!(prepare(&mut body).await.is_err());
        body = original;
        body["model"] = json!("other");
        let other = body.clone();
        prepare(&mut body).await.unwrap();
        assert_eq!(body, other);
    }

    #[tokio::test]
    #[ignore = "requires ffmpeg and ffprobe with fd support"]
    async fn inline_media_is_compact() {
        for video in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let file = tmp.path().join(if video { "in.avi" } else { "in.wav" });
            let mut cmd = std::process::Command::new("ffmpeg");
            cmd.args(["-v", "error", "-f", "lavfi", "-i", "sine=duration=26"]);
            if video {
                cmd.args([
                    "-f",
                    "lavfi",
                    "-i",
                    "testsrc2=s=640x360:r=3:d=26",
                    "-c:v",
                    "mpeg4",
                ]);
            }
            let source = cmd.arg(&file).output().unwrap();
            assert!(source.status.success());
            let data = STANDARD.encode(std::fs::read(file).unwrap());
            let part = if video {
                json!({"type":"video_url","video_url":{"url":format!("data:video/avi;base64,{data}")}})
            } else {
                json!({"type":"input_audio","input_audio":{"format":"wav","data":data}})
            };
            let mut body = json!({"model":"omni","messages":[{"content":[part]}]});
            prepare(&mut body).await.unwrap();
            let parts = body["messages"][0]["content"].as_array().unwrap();
            assert_eq!(parts.len(), if video { 25 } else { 1 });
            let audio = &parts.last().unwrap()["input_audio"];
            assert_eq!(audio["format"], "mp3");
            assert!(
                (77000..80000).contains(
                    &STANDARD
                        .decode(audio["data"].as_str().unwrap())
                        .unwrap()
                        .len()
                )
            );
            assert!(body.to_string().len() < data.len());
        }
    }
}
