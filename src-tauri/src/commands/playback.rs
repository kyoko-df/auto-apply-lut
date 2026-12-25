//! Real-time graded playback: allowlisted media streaming plus display LUTs
//! baked through the shared FFmpeg filter graph.
//!
//! The webview decodes the clip natively and samples a 3D LUT baked with the
//! exact preview/export filter chain. Only `auto` and `rec709` SDR input is
//! eligible: the webview controls YCbCr→RGB conversion itself, so HDR transfer
//! handling and Sony full-range Log decoding cannot be reproduced faithfully.
//! Rendered output therefore approximates the export; paused still-frame
//! previews remain the accurate reference.

use crate::commands::preview::{
    fingerprint, resolve_ffmpeg_path, run_preview, temporary_directory, PreviewState, CANCELLED,
};
use crate::database::{queries::video::get_video_by_path, DatabaseManager};
use crate::types::ui_err;
use crate::utils::config::ConfigManager;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tauri::State;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

const MEDIA_TOKENS: usize = 16;
static MEDIA_READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
const BAKED_LUT_ENTRIES: usize = 8;
const BAKED_LUT_BYTES: usize = 16 * 1024 * 1024;
const CHUNK_BYTES: u64 = 8 * 1024 * 1024;
const CLUT_FILE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Default)]
pub struct PlaybackState {
    media: Mutex<VecDeque<(String, Arc<MediaFile>)>>,
    /// Baked LUT bytes: little-endian u16 RGB triplets, x=r / y=g / z=b order.
    luts: Mutex<VecDeque<(String, Arc<Vec<u8>>, usize)>>,
    lut_bytes: Mutex<usize>,
}

struct MediaFile {
    // Pin the opened file: replacing a path must not redirect an active token.
    file: Mutex<std::fs::File>,
    mime: &'static str,
    len: u64,
}

impl PlaybackState {
    fn lookup(&self, token: &str) -> Option<Arc<MediaFile>> {
        self.media
            .lock()
            .ok()?
            .iter()
            .find(|(id, _)| id == token)
            .map(|(_, file)| file.clone())
    }

    fn register(&self, file: MediaFile) -> Result<PlaybackMedia, String> {
        let token = uuid::Uuid::new_v4().simple().to_string();
        let mut media = self.media.lock().map_err(|error| error.to_string())?;
        if media.len() >= MEDIA_TOKENS {
            media.pop_front();
        }
        media.push_back((token.clone(), Arc::new(file)));
        let url = if cfg!(windows) || cfg!(target_os = "android") {
            format!("http://lutlab-media.localhost/{token}")
        } else {
            format!("lutlab-media://localhost/{token}")
        };
        Ok(PlaybackMedia { token, url })
    }

    fn revoke(&self, token: &str) -> Result<(), String> {
        let mut media = self.media.lock().map_err(|error| error.to_string())?;
        media.retain(|(id, _)| id != token);
        Ok(())
    }
}

#[derive(Debug, Serialize)]
pub struct PlaybackMedia {
    pub token: String,
    pub url: String,
}

#[tauri::command]
pub async fn register_playback_media(
    path: String,
    state: State<'_, PlaybackState>,
    db: State<'_, DatabaseManager>,
) -> Result<PlaybackMedia, String> {
    let db = db.inner().clone();
    let file = tokio::task::spawn_blocking(move || open_media(&db, &path))
        .await
        .map_err(|error| error.to_string())??;
    state.register(file)
}

#[tauri::command]
pub async fn unregister_playback_media(
    token: String,
    state: State<'_, PlaybackState>,
) -> Result<(), String> {
    state.revoke(&token)
}

fn open_media(db: &DatabaseManager, path: &str) -> Result<MediaFile, String> {
    let invalid = || {
        ui_err(
            "playback.media_missing",
            "请重新导入有效的 MP4、MOV 或 M4V 视频",
        )
    };
    let mime = media_mime(Path::new(path)).ok_or_else(invalid)?;
    let record = {
        let connection = db.connection();
        let conn = connection.lock().map_err(|e| e.to_string())?;
        get_video_by_path(&conn, path).map_err(|e| e.to_string())?
    }
    .filter(|v| v.width.unwrap_or(0) > 0 && v.height.unwrap_or(0) > 0)
    .ok_or_else(invalid)?;
    let canonical = std::fs::canonicalize(path).map_err(|_| invalid())?;
    if media_mime(&canonical) != Some(mime) || !canonical.is_file() {
        return Err(invalid());
    }
    let mut file = std::fs::File::open(canonical).map_err(|_| invalid())?;
    let metadata = file.metadata().map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() != record.file_size as u64 {
        return Err(invalid());
    }
    let mut header = [0; 8];
    file.read_exact(&mut header).map_err(|_| invalid())?;
    if !matches!(
        &header[4..],
        b"ftyp" | b"moov" | b"mdat" | b"wide" | b"free" | b"skip"
    ) {
        return Err(invalid());
    }
    Ok(MediaFile {
        file: Mutex::new(file),
        mime,
        len: metadata.len(),
    })
}

#[derive(Debug, Clone, Deserialize)]
pub struct PlaybackLutRequest {
    #[serde(default)]
    pub lut_path: Option<String>,
    #[serde(default = "default_intensity")]
    pub intensity: f32,
    #[serde(default = "default_space")]
    pub input_color_space: String,
    /// Samples per axis. Must be a perfect square (hald level squared): 16…64.
    #[serde(default = "default_grid")]
    pub grid: u32,
    #[serde(default = "default_client")]
    pub client_id: String,
}

fn default_intensity() -> f32 {
    1.0
}
fn default_space() -> String {
    "auto".into()
}
fn default_grid() -> u32 {
    64
}
fn default_client() -> String {
    "playback".into()
}

#[derive(Debug, Clone, Serialize)]
pub struct PlaybackLut {
    /// Samples per axis (grid); the 3D texture is size³ RGBA after upload.
    pub size: u32,
    /// Base64 little-endian u16 RGB triplets in x=r / y=g / z=b texel order.
    pub data: String,
    pub cached: bool,
}

fn validate_request(request: &PlaybackLutRequest) -> Result<(), String> {
    if !matches!(request.input_color_space.as_str(), "auto" | "rec709") {
        return Err(ui_err(
            "playback.unsupported_space",
            "实时回放仅支持自动识别或 Rec.709 输入，请使用帧预览检查其他色彩空间",
        ));
    }
    if !request.intensity.is_finite() || !(0.0..=1.0).contains(&request.intensity) {
        return Err(ui_err(
            "preview.bad_intensity",
            "LUT 强度必须在 0 到 1 之间",
        ));
    }
    let level = (request.grid as f64).sqrt();
    if !(16..=64).contains(&request.grid) || level.fract() != 0.0 {
        return Err(ui_err(
            "playback.bad_grid",
            "回放 LUT 网格必须是 16 到 64 之间的平方数",
        ));
    }
    if request.client_id.is_empty() || request.client_id.len() > 128 {
        return Err(ui_err("preview.bad_client", "预览客户端标识无效"));
    }
    Ok(())
}

#[tauri::command]
pub async fn generate_playback_lut(
    request: PlaybackLutRequest,
    preview_state: State<'_, PreviewState>,
    playback_state: State<'_, PlaybackState>,
    config_manager: State<'_, Mutex<ConfigManager>>,
) -> Result<PlaybackLut, String> {
    validate_request(&request)?;
    let _active = preview_state.begin(&request.client_id)?;
    let token = _active.token.clone();
    let ffmpeg_path = tokio::select! {
        biased;
        _ = token.cancelled() => return Err(CANCELLED.into()),
        resolved = resolve_ffmpeg_path(&config_manager) => resolved?,
    };

    let mut key_hash = Sha256::new();
    key_hash.update(b"playback-lut-v1");
    let ffmpeg_path = fingerprint(&ffmpeg_path, &mut key_hash).await?;
    key_hash.update(request.input_color_space.as_bytes());
    key_hash.update(request.grid.to_le_bytes());
    key_hash.update(request.intensity.to_le_bytes());
    let lut_path = if let Some(path) = request
        .lut_path
        .as_deref()
        .filter(|path| request.intensity > 0.0 && !path.trim().is_empty())
    {
        let mut lut_hash = Sha256::new();
        let path = fingerprint(Path::new(path), &mut lut_hash).await?;
        key_hash.update(format!("{:x}", lut_hash.finalize()).as_bytes());
        Some(path)
    } else {
        None
    };
    let key = format!("{:x}", key_hash.finalize());

    if token.is_cancelled() {
        return Err(CANCELLED.into());
    }
    if let Some(bytes) = cached_lut(&playback_state, &key) {
        return Ok(PlaybackLut {
            size: request.grid,
            data: STANDARD.encode(bytes.as_slice()),
            cached: true,
        });
    }
    let _permit = tokio::select! {
        biased;
        _ = token.cancelled() => return Err(CANCELLED.into()),
        permit = preview_state.permits.clone().acquire_owned() => permit.map_err(|error| error.to_string())?,
    };
    if let Some(bytes) = cached_lut(&playback_state, &key) {
        return Ok(PlaybackLut {
            size: request.grid,
            data: STANDARD.encode(bytes.as_slice()),
            cached: true,
        });
    }

    let bytes = bake_lut(&request, &ffmpeg_path, lut_path.as_deref(), &token).await?;
    if token.is_cancelled() {
        return Err(CANCELLED.into());
    }
    let bytes = Arc::new(bytes);
    {
        let mut luts = playback_state.luts.lock().map_err(|e| e.to_string())?;
        let mut budget = playback_state.lut_bytes.lock().map_err(|e| e.to_string())?;
        let size = bytes.len();
        if size <= BAKED_LUT_BYTES {
            while luts.len() >= BAKED_LUT_ENTRIES || *budget + size > BAKED_LUT_BYTES {
                if let Some((_, _, old)) = luts.pop_front() {
                    *budget -= old;
                } else {
                    break;
                }
            }
            *budget += size;
            luts.push_back((key, bytes.clone(), size));
        }
    }
    Ok(PlaybackLut {
        size: request.grid,
        data: STANDARD.encode(bytes.as_slice()),
        cached: false,
    })
}

fn cached_lut(state: &PlaybackState, key: &str) -> Option<Arc<Vec<u8>>> {
    let mut luts = state.luts.lock().ok()?;
    let position = luts.iter().position(|(entry, _, _)| entry == key)?;
    let (_, bytes, _) = luts.remove(position)?;
    luts.push_back((key.to_string(), bytes.clone(), bytes.len()));
    Some(bytes)
}

/// Run the shared color/LUT chain over an identity Hald CLUT and return the
/// resulting 3D table as u16le RGB triplets in x=r / y=g / z=b order.
async fn bake_lut(
    request: &PlaybackLutRequest,
    ffmpeg_path: &Path,
    lut_path: Option<&Path>,
    token: &CancellationToken,
) -> Result<Vec<u8>, String> {
    let directory = temporary_directory("lut-playback-bake-")?;
    let level = (request.grid as f64).sqrt() as u32;
    let graph = {
        let color = crate::core::ffmpeg::color::prepare_input_filter(
            &request.input_color_space,
            directory.path(),
        )
        .await
        .map_err(|error| error.to_string())?;
        let lut_filter = match lut_path {
            Some(path) => {
                let prepared =
                    crate::core::ffmpeg::lut::prepare_luts(&[path.to_path_buf()], directory.path())
                        .await
                        .map_err(|error| error.to_string())?;
                crate::core::ffmpeg::lut::build_lut_filter(&prepared, request.intensity)
                    .map_err(|error| error.to_string())?
            }
            None => "null".into(),
        };
        // Tag the identity CLUT as full-range Rec.709 RGB, matching the working
        // frame domain the shared chain expects after decode.
        format!(
            "{},setparams=range=full:color_primaries=bt709:color_trc=bt709:colorspace=gbr,{},{},format=rgb48be",
            crate::core::ffmpeg::color::decode_filter(&request.input_color_space),
            color,
            lut_filter,
        )
    };
    let output = directory.path().join("baked.png");
    let mut command = Command::new(ffmpeg_path);
    command.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-y",
        "-f",
        "lavfi",
        "-i",
        &format!("haldclutsrc=level={level}"),
        "-filter_threads",
        "1",
        "-vf",
        &graph,
        "-frames:v",
        "1",
        "-an",
        "-sn",
        "-dn",
        "-c:v",
        "png",
        "-pix_fmt",
        "rgb48be",
        "-fs",
        &CLUT_FILE_BYTES.to_string(),
    ]);
    command.arg(&output);
    run_preview(command, token).await?;
    let png = tokio::fs::read(&output)
        .await
        .map_err(|error| error.to_string())?;
    let image = tokio::task::spawn_blocking(move || {
        image::load_from_memory_with_format(&png, image::ImageFormat::Png)
            .map(|image| image.into_rgb16())
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())??;
    // haldclutsrc level L produces (L³)² pixels covering a (L²)³ grid.
    let side = level.pow(3) as usize;
    if image.width() as usize != side || image.height() as usize != side {
        return Err(ui_err("playback.bake_failed", "回放 LUT 烘焙结果尺寸异常"));
    }
    let grid = request.grid as usize;
    // FFmpeg's haldclutsrc sweeps red fastest, then green, then blue — the same
    // order as a (x=r, y=g, z=b) texelFetch layout, so pixels copy verbatim.
    let mut baked = vec![0u8; grid * grid * grid * 3 * 2];
    for (texel, pixel) in image.as_raw().chunks_exact(3).enumerate() {
        for (channel, value) in pixel.iter().enumerate() {
            let bytes = value.to_le_bytes();
            let offset = (texel * 3 + channel) * 2;
            baked[offset] = bytes[0];
            baked[offset + 1] = bytes[1];
        }
    }
    Ok(baked)
}

// ---------------------------------------------------------------------------
// lutlab-media:// streaming

fn media_mime(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "mp4" | "m4v" => Some("video/mp4"),
        "mov" => Some("video/quicktime"),
        _ => None,
    }
}

/// First-range-only `bytes=` parser. Returns (start, inclusive end) clamped to
/// the file, or None when the range cannot be satisfied.
fn parse_range(header: &str, len: u64) -> Result<Option<(u64, u64)>, ()> {
    let spec = match header.trim().strip_prefix("bytes=") {
        Some(spec) => spec.split(',').next().unwrap_or_default().trim(),
        None => return Ok(None),
    };
    let (start, end) = spec.split_once('-').ok_or(())?;
    if len == 0 {
        return Err(());
    }
    if start.is_empty() {
        let suffix: u64 = end.trim().parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        Ok(Some((len.saturating_sub(suffix), len - 1)))
    } else {
        let start: u64 = start.trim().parse().map_err(|_| ())?;
        if start >= len {
            return Err(());
        }
        let end = if end.trim().is_empty() {
            len - 1
        } else {
            end.trim().parse::<u64>().map_err(|_| ())?
        };
        if end < start {
            return Err(());
        }
        Ok(Some((start, end.min(len - 1))))
    }
}

fn media_response(
    status: u16,
    mime: &str,
    body: Vec<u8>,
    headers: &[(&str, String)],
) -> tauri::http::Response<Vec<u8>> {
    let mut builder = tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Accept-Ranges", "bytes")
        // CORS-clean so the video element can feed WebGL texImage2D.
        .header("Access-Control-Allow-Origin", "*")
        .header("Content-Length", body.len().to_string());
    for (name, value) in headers {
        builder = builder.header(*name, value);
    }
    builder.body(body).unwrap()
}

fn read_slice(media: &MediaFile, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    let mut file = media
        .file
        .lock()
        .map_err(|_| std::io::Error::other("media lock"))?;
    file.seek(SeekFrom::Start(start))?;
    let mut body = vec![0; (end - start + 1) as usize];
    file.read_exact(&mut body)?;
    Ok(body)
}

/// Wait for capacity before looking up the token so queued seeks expire on pause.
pub async fn serve_media(
    state: &PlaybackState,
    request: &tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let token = request.uri().path().rsplit('/').next().unwrap_or_default();
    let permit = MEDIA_READS.acquire().await.expect("static media semaphore");
    let Some(media) = state.lookup(token) else {
        return media_response(404, "text/plain", b"not found".to_vec(), &[]);
    };
    let (mime, len) = (media.mime, media.len);
    if request.method() == tauri::http::Method::HEAD {
        let mut response = media_response(200, mime, vec![], &[]);
        response.headers_mut().insert("Content-Length", len.into());
        return response;
    }
    if request.method() != tauri::http::Method::GET {
        return media_response(405, "text/plain", vec![], &[("Allow", "GET, HEAD".into())]);
    }
    let range = request
        .headers()
        .get("range")
        .and_then(|value| value.to_str().ok())
        .map(|header| parse_range(header, len));
    let (start, end, status) = match range {
        Some(Ok(Some((start, end)))) => (start, end.min(start + CHUNK_BYTES - 1), 206),
        Some(Err(())) => {
            return media_response(
                416,
                "text/plain",
                vec![],
                &[("Content-Range", format!("bytes */{len}"))],
            )
        }
        _ if len <= CHUNK_BYTES => (0, len - 1, 200),
        // Tauri buffers the entire response. Never send an unsolicited 206 or
        // allocate a whole large clip for clients that cannot request ranges.
        _ => return media_response(413, "text/plain", b"Range required".to_vec(), &[]),
    };
    let read = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        read_slice(&media, start, end)
    })
    .await;
    let Ok(Ok(body)) = read else {
        return media_response(500, "text/plain", b"read failed".to_vec(), &[]);
    };
    if status == 206 {
        media_response(
            206,
            mime,
            body,
            &[("Content-Range", format!("bytes {start}-{end}/{len}"))],
        )
    } else {
        media_response(200, mime, body, &[])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> PlaybackLutRequest {
        PlaybackLutRequest {
            lut_path: None,
            intensity: 1.0,
            input_color_space: "auto".into(),
            grid: 64,
            client_id: "playback-test".into(),
        }
    }

    #[test]
    fn only_sdr_spaces_are_eligible() {
        for space in ["auto", "rec709"] {
            let mut input = request();
            input.input_color_space = space.into();
            assert!(validate_request(&input).is_ok(), "{space}");
        }
        for space in [
            "rec2020-pq",
            "rec2020-hlg",
            "sony-slog3",
            "sony-slog3-cine",
            "bogus",
        ] {
            let mut input = request();
            input.input_color_space = space.into();
            assert!(validate_request(&input).is_err(), "{space}");
        }
    }

    #[test]
    fn grid_must_be_a_bounded_perfect_square() {
        for grid in [16, 25, 36, 49, 64] {
            let mut input = request();
            input.grid = grid;
            assert!(validate_request(&input).is_ok(), "{grid}");
        }
        for grid in [0, 8, 17, 33, 63, 65, 100] {
            let mut input = request();
            input.grid = grid;
            assert!(validate_request(&input).is_err(), "{grid}");
        }
    }

    #[test]
    fn range_parsing_covers_open_suffix_and_clamping() {
        let len = 1000;
        assert_eq!(parse_range("bytes=0-499", len).unwrap(), Some((0, 499)));
        assert_eq!(parse_range("bytes=500-", len).unwrap(), Some((500, 999)));
        assert_eq!(parse_range("bytes=-100", len).unwrap(), Some((900, 999)));
        assert_eq!(
            parse_range("bytes=950-5000", len).unwrap(),
            Some((950, 999))
        );
        assert_eq!(parse_range("bytes=0-0,200-300", len).unwrap(), Some((0, 0)));
        assert!(parse_range("bytes=1200-", len).is_err());
        assert!(parse_range("bytes=-0", len).is_err());
        assert!(parse_range("bytes=500-100", len).is_err());
        // Other range units are ignored, not errors.
        assert_eq!(parse_range("items=0-1", len).unwrap(), None);
        assert_eq!(parse_range("bytes=0-499", 0), Err(()));
    }

    fn record_clip(db: &DatabaseManager, path: &Path) {
        let info = serde_json::from_value(serde_json::json!({
            "path": path, "filename": "clip.mp4", "size": path.metadata().unwrap().len(),
            "width": 1280, "height": 720, "codec": "h264"
        }))
        .unwrap();
        crate::database::runtime::upsert_video_info(db, &info).unwrap();
    }

    #[test]
    fn registration_requires_imported_video_and_expires_old_tokens() {
        let state = PlaybackState::default();
        let db = DatabaseManager::in_memory().unwrap();
        let directory = tempfile::tempdir().unwrap();
        let clip = directory.path().join("片段.MP4");
        let path = clip.to_str().unwrap();
        std::fs::write(&clip, b"0000ftypisom").unwrap();
        assert!(open_media(&db, path).is_err());
        record_clip(&db, &clip);
        let first = state.register(open_media(&db, path).unwrap()).unwrap();
        for _ in 0..MEDIA_TOKENS {
            state.register(open_media(&db, path).unwrap()).unwrap();
        }
        assert!(state.lookup(&first.token).is_none());
        std::fs::write(&clip, b"not a video!").unwrap();
        assert!(open_media(&db, path).is_err());
        let other = directory.path().join("clip.mkv");
        std::fs::write(&other, b"0000ftypisom").unwrap();
        record_clip(&db, &other);
        assert!(open_media(&db, other.to_str().unwrap()).is_err());
    }

    #[tokio::test]
    async fn media_serves_bounded_ranges_and_revokes_individual_sessions() {
        let state = PlaybackState::default();
        let db = DatabaseManager::in_memory().unwrap();
        let directory = tempfile::tempdir().unwrap();
        let clip = directory.path().join("clip.mov");
        let path = clip.to_str().unwrap();
        std::fs::write(&clip, b"0000ftypisom").unwrap();
        record_clip(&db, &clip);
        let register = || state.register(open_media(&db, path).unwrap()).unwrap();
        let old = register();
        let current = register();
        state.revoke(&old.token).unwrap();
        let request = |url: &str, method: &str, range: Option<&str>| {
            let mut builder = tauri::http::Request::builder().uri(url).method(method);
            if let Some(range) = range {
                builder = builder.header("Range", range);
            }
            builder.body(vec![]).unwrap()
        };
        assert_eq!(
            serve_media(&state, &request(&old.url, "GET", None))
                .await
                .status(),
            404
        );
        let get = |range| request(&current.url, "GET", range);
        let full = serve_media(&state, &get(None)).await;
        assert_eq!(full.status(), 200);
        assert_eq!(full.body(), b"0000ftypisom");
        let partial = serve_media(&state, &get(Some("bytes=4-7"))).await;
        assert_eq!(partial.status(), 206);
        assert_eq!(partial.headers()["Content-Range"], "bytes 4-7/12");
        assert_eq!(partial.body(), b"ftyp");
        assert_eq!(
            serve_media(&state, &get(Some("bytes=12-"))).await.status(),
            416
        );
        let head = serve_media(&state, &request(&current.url, "HEAD", None)).await;
        assert_eq!(head.headers()["Content-Length"], "12");
        assert!(head.body().is_empty());
        std::fs::OpenOptions::new()
            .write(true)
            .open(&clip)
            .unwrap()
            .set_len(CHUNK_BYTES + 1)
            .unwrap();
        assert!(open_media(&db, path).is_err());
        record_clip(&db, &clip);
        let large = register();
        assert_eq!(
            serve_media(&state, &request(&large.url, "GET", None))
                .await
                .status(),
            413
        );
        let chunk = serve_media(&state, &request(&large.url, "GET", Some("bytes=0-"))).await;
        assert_eq!(chunk.body().len() as u64, CHUNK_BYTES);
        assert_eq!(chunk.headers()["Content-Range"], "bytes 0-8388607/8388609");
    }

    #[tokio::test]
    async fn probed_clip_streams_original_bytes() {
        let Ok((ffmpeg, ffprobe)) = crate::core::ffmpeg::discover_ffmpeg_pair() else {
            assert!(
                std::env::var_os("LUTLAB_REQUIRE_MEDIA_TESTS").is_none(),
                "FFmpeg and FFprobe required"
            );
            return;
        };
        let directory = tempfile::tempdir().unwrap();
        let clip = directory.path().join("回放 sample.mp4");
        let output = Command::new(&ffmpeg)
            .args([
                "-nostdin",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=160x90:r=10:d=1",
                "-c:v",
                "libx264",
                "-threads",
                "1",
            ])
            .arg(&clip)
            .kill_on_drop(true)
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let manager = crate::core::video::VideoManager::with_paths(
            ffmpeg.to_string_lossy().into_owned(),
            ffprobe.to_string_lossy().into_owned(),
        );
        let info = manager.get_video_info(&clip).await.unwrap();
        let db = DatabaseManager::in_memory().unwrap();
        crate::database::runtime::upsert_video_info(&db, &info).unwrap();
        let state = PlaybackState::default();
        let session = state
            .register(open_media(&db, clip.to_str().unwrap()).unwrap())
            .unwrap();
        let request = tauri::http::Request::builder()
            .uri(session.url)
            .header("Range", "bytes=-256")
            .body(vec![])
            .unwrap();
        let response = serve_media(&state, &request).await;
        let bytes = std::fs::read(&clip).unwrap();
        assert_eq!(response.status(), 206);
        assert_eq!(response.body(), &bytes[bytes.len() - 256..]);
    }

    #[tokio::test]
    async fn baked_lut_matches_the_shared_filter_chain() {
        let Ok(ffmpeg) = crate::core::ffmpeg::discover_ffmpeg_path() else {
            assert!(
                std::env::var_os("LUTLAB_REQUIRE_MEDIA_TESTS").is_none(),
                "FFmpeg required"
            );
            eprintln!("FFmpeg unavailable; skipping bake integration test");
            return;
        };
        let directory = tempfile::tempdir().unwrap();
        let lut = directory.path().join("invert.cube");
        let mut cube = String::from("LUT_3D_SIZE 2\n");
        for b in 0..=1 {
            for g in 0..=1 {
                for r in 0..=1 {
                    cube.push_str(&format!("{} {} {}\n", 1 - r, 1 - g, 1 - b));
                }
            }
        }
        tokio::fs::write(&lut, cube).await.unwrap();
        let token = CancellationToken::new();
        let mut input = request();
        input.lut_path = Some(lut.to_string_lossy().into());
        input.intensity = 1.0;
        let baked = bake_lut(&input, &ffmpeg, Some(&lut), &token).await.unwrap();
        let grid = input.grid as usize;
        assert_eq!(baked.len(), grid * grid * grid * 3 * 2);
        let sample = |r: usize, g: usize, b: usize| -> [u16; 3] {
            let offset = (r + g * grid + b * grid * grid) * 3;
            let mut channels = [0u16; 3];
            for channel in 0..3 {
                let at = (offset + channel) * 2;
                channels[channel] = u16::from_le_bytes([baked[at], baked[at + 1]]);
            }
            channels
        };
        let white = sample(grid - 1, grid - 1, grid - 1);
        for channel in white {
            assert!(
                channel < 4096,
                "inverted white should be near black: {channel}"
            );
        }
        let black = sample(0, 0, 0);
        for channel in black {
            assert!(
                channel > 65535 - 4096,
                "inverted black should be near white: {channel}"
            );
        }
        // Identity LUT without a LUT file returns identity samples.
        let mut identity = request();
        identity.lut_path = None;
        identity.intensity = 0.0;
        identity.grid = 16;
        let baked = bake_lut(&identity, &ffmpeg, None, &token).await.unwrap();
        let grid = 16usize;
        let at = (grid - 1) + (grid - 1) * grid + 0 * grid * grid;
        let r = u16::from_le_bytes([baked[at * 6], baked[at * 6 + 1]]);
        let g = u16::from_le_bytes([baked[at * 6 + 2], baked[at * 6 + 3]]);
        let b = u16::from_le_bytes([baked[at * 6 + 4], baked[at * 6 + 5]]);
        assert!(
            r > 64000 && g > 64000 && b < 2000,
            "identity r={r} g={g} b={b}"
        );

        // The Rec.709 interpretation runs its zscale normalization over the
        // CLUT and stays near-identity for full-range RGB input.
        let mut rec = request();
        rec.input_color_space = "rec709".into();
        rec.grid = 16;
        let baked = bake_lut(&rec, &ffmpeg, None, &token).await.unwrap();
        let sample = |index: usize| -> [u16; 3] {
            let mut channels = [0u16; 3];
            for channel in 0..3 {
                let at = (index * 3 + channel) * 2;
                channels[channel] = u16::from_le_bytes([baked[at], baked[at + 1]]);
            }
            channels
        };
        let mid = sample(8 + 8 * 16 + 8 * 256);
        for channel in mid {
            assert!(
                (channel as i32 - (8 * 65535 / 15)).abs() < 5000,
                "rec709 mid sample {channel}"
            );
        }
    }
}
