//! Deterministic image shrink guard, ported from auto-router-image.mjs (sharp -> image crate).

use std::collections::HashMap;
use std::io::Cursor;
use std::sync::Mutex;

use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageFormat};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

static DATA_URL_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^data:(image/[a-z0-9.+-]+);base64,").unwrap());
const SHARE_VERSION: &str = "ar-image-v2";

#[derive(Debug, Clone)]
pub struct ImageShrinkOptions {
    pub max_total_base64_bytes: usize,
    pub max_dimension: u32,
    pub max_pixels: u64,
    pub max_input_pixels: u64,
    pub qualities: Vec<u8>,
    pub min_dimension: u32,
    pub min_target_bytes: usize,
    pub cache_entries: usize,
}

impl Default for ImageShrinkOptions {
    fn default() -> Self {
        ImageShrinkOptions {
            max_total_base64_bytes: 1536 * 1024,
            max_dimension: 2048,
            max_pixels: 2048 * 2048,
            max_input_pixels: 25_000_000,
            qualities: vec![85, 75, 60],
            min_dimension: 256,
            min_target_bytes: 8 * 1024,
            cache_entries: 64,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShrinkReport {
    pub count: usize,
    pub before_base64_bytes: usize,
    pub after_base64_bytes: usize,
    pub replaced: usize,
    pub skipped: usize,
    pub cached: usize,
    pub ms: u64,
    pub budget_bytes: usize,
}

#[derive(Clone)]
enum SlotKind {
    UrlString,
    UrlObject,
    Anthropic,
}

#[derive(Clone)]
struct Slot {
    msg_idx: usize,
    part_idx: usize,
    kind: SlotKind,
    media_type: String,
    base64: String,
}

fn parse_data_url(url: &str) -> Option<(String, String)> {
    let m = DATA_URL_RE.captures(url)?;
    let media = m.get(1)?.as_str().to_lowercase();
    let rest = url[m.get(0)?.end()..].to_string();
    if rest.is_empty() { return None; }
    Some((media, rest))
}

fn collect_slots(body: &Value) -> Vec<Slot> {
    let mut slots = Vec::new();
    let Some(messages) = body.get("messages").and_then(|m| m.as_array()) else { return slots; };
    for (mi, message) in messages.iter().enumerate() {
        let Some(content) = message.get("content").and_then(|c| c.as_array()) else { continue; };
        for (pi, part) in content.iter().enumerate() {
            let ptype = part.get("type").and_then(|t| t.as_str()).unwrap_or("");
            if ptype == "image_url" {
                match part.get("image_url") {
                    Some(Value::String(s)) => {
                        if let Some((mt, b64)) = parse_data_url(s) {
                            slots.push(Slot { msg_idx: mi, part_idx: pi, kind: SlotKind::UrlString, media_type: mt, base64: b64 });
                        }
                    }
                    Some(iu) if iu.is_object() => {
                        if let Some(url) = iu.get("url").and_then(|u| u.as_str()) {
                            if let Some((mt, b64)) = parse_data_url(url) {
                                slots.push(Slot { msg_idx: mi, part_idx: pi, kind: SlotKind::UrlObject, media_type: mt, base64: b64 });
                            }
                        }
                    }
                    _ => {}
                }
            } else if ptype == "image" {
                if let Some(src) = part.get("source") {
                    if src.get("type").and_then(|t| t.as_str()) == Some("base64") {
                        if let Some(data) = src.get("data").and_then(|d| d.as_str()) {
                            let media_type = src.get("media_type").and_then(|m| m.as_str()).unwrap_or("image/png").to_lowercase();
                            slots.push(Slot { msg_idx: mi, part_idx: pi, kind: SlotKind::Anthropic, media_type, base64: data.to_string() });
                        }
                    }
                }
            }
        }
    }
    slots
}

pub fn image_payload_stats(body: &Value) -> (usize, usize) {
    let slots = collect_slots(body);
    let bytes: usize = slots.iter().map(|s| s.base64.len()).sum();
    (slots.len(), bytes)
}

fn decode_b64(s: &str) -> Option<Vec<u8>> {
    let std_engine = base64::engine::general_purpose::STANDARD;
    std_engine.decode(s).or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(s)).ok()
}

fn fit_inside(width: u32, height: u32, max_dim: u32, max_pixels: u64) -> (u32, u32) {
    if width == 0 || height == 0 { return (1, 1); }
    let scale = 1.0_f64
        .min(max_dim as f64 / width.max(height) as f64)
        .min((max_pixels as f64 / (width as f64 * height as f64)).sqrt());
    (((width as f64 * scale).floor() as u32).max(1), ((height as f64 * scale).floor() as u32).max(1))
}

#[derive(Clone)]
struct Encoded {
    media_type: &'static str,
    base64: String,
    width: u32,
    height: u32,
}

fn encode_jpeg(img: &DynamicImage, quality: u8) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut buf, quality);
    // JPEG has no alpha: composite on white like sharp's srgb output.
    let rgb = img.to_rgb8();
    enc.encode(&rgb, rgb.width(), rgb.height(), image::ExtendedColorType::Rgb8).ok()?;
    Some(buf)
}

fn encode_lossless_webp(img: &DynamicImage) -> Option<Vec<u8>> {
    let mut buf = Cursor::new(Vec::new());
    img.write_to(&mut buf, ImageFormat::WebP).ok()?;
    Some(buf.into_inner())
}

fn encode_within_limit(img: &DynamicImage, width: u32, height: u32, has_alpha: bool, target_bytes: usize, opts: &ImageShrinkOptions) -> Option<(Vec<u8>, u32, u32, &'static str)> {
    let start = fit_inside(width, height, opts.max_dimension, opts.max_pixels);
    let mut edge = start.0.max(start.1);
    let mut dims = start;
    let mut best: Option<(Vec<u8>, u32, u32, &'static str)> = None;
    for _level in 0..8 {
        for &quality in &opts.qualities {
            let resized = if dims.0 == width && dims.1 == height {
                img.clone()
            } else {
                img.resize_exact(dims.0, dims.1, FilterType::Triangle)
            };
            // shortcut: image crate's WebP encoder is lossless only (sharp used lossy webp at quality levels)
            let data: Option<(Vec<u8>, &'static str)> = if has_alpha {
                encode_lossless_webp(&resized).map(|w| (w, "image/webp"))
            } else {
                encode_jpeg(&resized, quality).map(|j| (j, "image/jpeg"))
            };
            let Some((data, mtype)) = data else { continue; };
            if best.as_ref().map(|b| data.len() < b.0.len()).unwrap_or(true) {
                best = Some((data.clone(), resized.width(), resized.height(), mtype));
            }
            if data.len() <= target_bytes {
                return Some((data, resized.width(), resized.height(), mtype));
            }
        }
        if edge <= opts.min_dimension { break; }
        let best_len = best.as_ref().map(|b| b.0.len()).unwrap_or(0);
        let shrink = ((best_len as f64 / target_bytes.max(1) as f64).sqrt()).clamp(1.15, 2.0);
        let next_edge = opts.min_dimension.max((edge as f64 / shrink).floor() as u32);
        if next_edge >= edge { break; }
        edge = next_edge;
        let scale = 1.0_f64.min(edge as f64 / width.max(height) as f64);
        dims = fit_inside(((width as f64 * scale).floor() as u32).max(1), ((height as f64 * scale).floor() as u32).max(1), opts.max_dimension, opts.max_pixels);
        if let Some(b) = &best {
            if b.1 == dims.0 && b.2 == dims.1 { break; }
        }
    }
    best
}

pub struct ImageShrinker {
    opts: ImageShrinkOptions,
    cache: Mutex<(HashMap<String, Encoded>, Vec<String>)>,
    log: Box<dyn Fn(String) + Send + Sync>,
}

impl ImageShrinker {
    pub fn new(options: ImageShrinkOptions, log: Box<dyn Fn(String) + Send + Sync>) -> Self {
        ImageShrinker { opts: options, cache: Mutex::new((HashMap::new(), Vec::new())), log }
    }
    pub fn budget_base64_bytes(&self) -> usize { self.opts.max_total_base64_bytes }
    pub fn available(&self) -> bool { true }

    fn cache_get(&self, key: &str) -> Option<Encoded> {
        let mut g = self.cache.lock().unwrap();
        let v = g.0.get(key).cloned()?;
        g.1.retain(|k| k != key);
        g.1.push(key.to_string());
        Some(v)
    }
    fn cache_set(&self, key: String, value: Encoded) {
        let mut g = self.cache.lock().unwrap();
        if !g.0.contains_key(&key) { g.1.push(key.clone()); }
        g.0.insert(key, value);
        while g.0.len() > self.opts.cache_entries {
            if let Some(old) = g.1.first().cloned() {
                g.1.remove(0);
                g.0.remove(&old);
            } else { break; }
        }
    }

    pub fn shrink(&self, body: &mut Value) -> ShrinkReport {
        let slots = collect_slots(body);
        let before: usize = slots.iter().map(|s| s.base64.len()).sum();
        if slots.is_empty() {
            return ShrinkReport { budget_bytes: self.opts.max_total_base64_bytes, ..Default::default() };
        }
        if before <= self.opts.max_total_base64_bytes {
            return ShrinkReport { count: slots.len(), before_base64_bytes: before, after_base64_bytes: before, budget_bytes: self.opts.max_total_base64_bytes, ..Default::default() };
        }
        let started = std::time::Instant::now();
        let share_base64 = (self.opts.max_total_base64_bytes / slots.len() / 4) * 4;
        let target_bytes = self.opts.min_target_bytes.max((share_base64 / 4) * 3);
        let mut after = before;
        let mut report = ShrinkReport { count: slots.len(), before_base64_bytes: before, budget_bytes: self.opts.max_total_base64_bytes, ..Default::default() };
        let qualities_key = self.opts.qualities.iter().map(|q| q.to_string()).collect::<Vec<_>>().join(",");
        let mut replacements: Vec<(usize, usize, SlotKind, String, String)> = Vec::new();
        for slot in &slots {
            let original_b64 = &slot.base64;
            if original_b64.len() <= share_base64 { continue; }
            let hash = {
                let mut h = Sha256::new();
                h.update(original_b64.as_bytes());
                h.update(format!("|{SHARE_VERSION}|{target_bytes}|{}|{}|{qualities_key}", self.opts.max_dimension, self.opts.max_pixels).as_bytes());
                hex_encode(&h.finalize())
            };
            let encoded = if let Some(cached) = self.cache_get(&hash) {
                report.cached += 1;
                cached
            } else {
                let Some(raw) = decode_b64(original_b64) else {
                    report.skipped += 1;
                    (self.log)(format!("image-shrink skip one image: invalid base64"));
                    continue;
                };
                let img = match image::load_from_memory(&raw) {
                    Ok(img) => img,
                    Err(e) => {
                        report.skipped += 1;
                        (self.log)(format!("image-shrink skip one image: {e}"));
                        continue;
                    }
                };
                let (w, h) = img.dimensions();
                if w == 0 || h == 0 || (w as u64 * h as u64) > self.opts.max_input_pixels {
                    report.skipped += 1;
                    (self.log)("image-shrink skip one image: dimensions out of range".to_string());
                    continue;
                }
                let has_alpha = img.color().has_alpha();
                let Some((data, ew, eh, mtype)) = encode_within_limit(&img, w, h, has_alpha, target_bytes, &self.opts) else {
                    report.skipped += 1;
                    (self.log)("image-shrink skip one image: encode failed".to_string());
                    continue;
                };
                let enc = Encoded {
                    media_type: mtype,
                    base64: base64::engine::general_purpose::STANDARD.encode(&data),
                    width: ew,
                    height: eh,
                };
                self.cache_set(hash, enc.clone());
                enc
            };
            if encoded.base64.len() >= original_b64.len() {
                report.skipped += 1;
                continue;
            }
            after = after + encoded.base64.len() - original_b64.len();
            report.replaced += 1;
            replacements.push((slot.msg_idx, slot.part_idx, slot.kind.clone(), encoded.media_type.to_string(), encoded.base64.clone()));
        }
        for (mi, pi, kind, media, b64) in replacements {
            let Some(part) = body.get_mut("messages").and_then(|m| m.get_mut(mi)).and_then(|m| m.get_mut("content")).and_then(|c| c.get_mut(pi)) else { continue; };
            match kind {
                SlotKind::UrlString => {
                    let url = format!("data:{media};base64,{b64}");
                    if let Some(iu) = part.get_mut("image_url") { *iu = Value::String(url); }
                }
                SlotKind::UrlObject => {
                    let url = format!("data:{media};base64,{b64}");
                    if let Some(iu) = part.get_mut("image_url").and_then(|i| i.get_mut("url")) { *iu = Value::String(url); }
                }
                SlotKind::Anthropic => {
                    if let Some(src) = part.get_mut("source") {
                        src["media_type"] = Value::String(media);
                        src["data"] = Value::String(b64);
                    }
                }
            }
        }
        report.after_base64_bytes = after;
        report.ms = started.elapsed().as_millis() as u64;
        report
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes { s.push_str(&format!("{b:02x}")); }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stats_counts_both_slot_shapes() {
        let body = json!({"messages":[{"role":"user","content":[
            {"type":"text","text":"hi"},
            {"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}},
            {"type":"image","source":{"type":"base64","media_type":"image/png","data":"BBBB"}}
        ]}]});
        assert_eq!(image_payload_stats(&body), (2, 8));
    }

    #[test]
    fn budget_noop_leaves_body_untouched() {
        let mut body = json!({"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,AAAA"}}]}]});
        let opts = ImageShrinkOptions { max_total_base64_bytes: 1024, ..Default::default() };
        let s = ImageShrinker::new(opts, Box::new(|_| {}));
        let r = s.shrink(&mut body);
        assert_eq!(r.replaced, 0);
        assert_eq!(r.before_base64_bytes, 4);
        assert_eq!(body["messages"][0]["content"][0]["image_url"]["url"], "data:image/png;base64,AAAA");
    }

    #[test]
    fn shrinks_noisy_png_into_budget_and_is_deterministic() {
        // deterministic noisy 800x600 RGB PNG
        let mut seed: u64 = 123456789;
        let mut raw = Vec::with_capacity(800 * 600 * 3);
        for _ in 0..(800 * 600 * 3) {
            seed = seed.wrapping_mul(1103515245).wrapping_add(12345) & 0x7fffffff;
            raw.push((seed & 0xff) as u8);
        }
        let img = image::RgbImage::from_raw(800, 600, raw).unwrap();
        let mut png = Vec::new();
        DynamicImage::ImageRgb8(img).write_to(&mut Cursor::new(&mut png), ImageFormat::Png).unwrap();
        let url = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&png));
        let mk = || json!({"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":url}}]}]});
        let mut b1 = mk();
        let mut b2 = mk();
        let opts = ImageShrinkOptions { max_total_base64_bytes: 60 * 1024, max_dimension: 512, max_pixels: 512 * 512, ..Default::default() };
        let s = ImageShrinker::new(opts, Box::new(|_| {}));
        let r1 = s.shrink(&mut b1);
        assert_eq!(r1.replaced, 1, "image should be re-encoded");
        let (count, bytes) = image_payload_stats(&b1);
        assert_eq!(count, 1);
        assert!(bytes <= 60 * 1024, "base64 bytes {bytes} over budget");
        assert!(b1["messages"][0]["content"][0]["image_url"]["url"].as_str().unwrap().starts_with("data:image/jpeg;base64,"));
        // deterministic across fresh shrinker
        let s2 = ImageShrinker::new(ImageShrinkOptions { max_total_base64_bytes: 60 * 1024, max_dimension: 512, max_pixels: 512 * 512, ..Default::default() }, Box::new(|_| {}));
        s2.shrink(&mut b2);
        assert_eq!(b1["messages"][0]["content"][0]["image_url"]["url"], b2["messages"][0]["content"][0]["image_url"]["url"]);
    }
}
