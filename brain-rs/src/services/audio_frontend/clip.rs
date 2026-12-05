//! Clip recorder: WAV + per-frame feature JSON dumps of recent audio.
use serde::Serialize;
use std::io::Write;
use std::path::{Path, PathBuf};

use super::{FrameFeatures, FRAME_SIZE, TARGET_RATE};

#[derive(Serialize)]
struct ClipMeta<'a> {
    reason: &'a str,
    sample_rate: u32,
    samples: usize,
    frame_size: usize,
    frames: &'a [FrameFeatures],
    /// Raw (pre band-pass) WAV next to this clip, if written.
    raw_file: Option<String>,
    raw_sample_rate: Option<u32>,
}

/// Files written for one clip.
#[derive(Debug)]
pub struct ClipOutput {
    pub wav: PathBuf,
    pub raw: Option<PathBuf>,
}

/// Writes `<dir>/<stamp>_<reason>.wav` (band-passed, 16 kHz), a matching `.json` of per-frame
/// features and optionally `<stamp>_<reason>_raw.wav` (pre-filter, device rate).
pub struct ClipRecorder {
    dir: PathBuf,
}

impl ClipRecorder {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn record(
        &self,
        reason: &str,
        stamp: &str,
        audio: &[f32],
        features: &[FrameFeatures],
        raw: Option<(&[f32], u32)>,
    ) -> std::io::Result<ClipOutput> {
        std::fs::create_dir_all(&self.dir)?;
        let safe: String =
            reason.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect();
        let base = format!("{stamp}_{safe}");
        let wav_path = self.dir.join(format!("{base}.wav"));
        write_wav_16(&wav_path, audio, TARGET_RATE)?;
        let raw_path = match raw {
            Some((samples, rate)) => {
                let p = self.dir.join(format!("{base}_raw.wav"));
                write_wav_16(&p, samples, rate)?;
                Some(p)
            }
            None => None,
        };
        let meta = ClipMeta {
            reason,
            sample_rate: TARGET_RATE,
            samples: audio.len(),
            frame_size: FRAME_SIZE,
            frames: features,
            raw_file: raw_path.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()),
            raw_sample_rate: raw.map(|(_, r)| r),
        };
        let json = serde_json::to_vec_pretty(&meta).map_err(std::io::Error::other)?;
        std::fs::write(self.dir.join(format!("{base}.json")), json)?;
        Ok(ClipOutput { wav: wav_path, raw: raw_path })
    }
}

/// Minimal mono 16-bit PCM WAV writer.
pub fn write_wav_16(path: &Path, samples: &[f32], rate: u32) -> std::io::Result<()> {
    let data_len = (samples.len() * 2) as u32;
    let mut f = std::io::BufWriter::new(std::fs::File::create(path)?);
    f.write_all(b"RIFF")?;
    f.write_all(&(36 + data_len).to_le_bytes())?;
    f.write_all(b"WAVEfmt ")?;
    f.write_all(&16u32.to_le_bytes())?;
    f.write_all(&1u16.to_le_bytes())?; // PCM
    f.write_all(&1u16.to_le_bytes())?; // mono
    f.write_all(&rate.to_le_bytes())?;
    f.write_all(&(rate * 2).to_le_bytes())?;
    f.write_all(&2u16.to_le_bytes())?;
    f.write_all(&16u16.to_le_bytes())?;
    f.write_all(b"data")?;
    f.write_all(&data_len.to_le_bytes())?;
    for &s in samples {
        f.write_all(&((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes())?;
    }
    f.flush()
}

/// Keep the clip directory bounded: delete the oldest clip files (`*.wav` / `*.json` directly in
/// `dir`, oldest first by their timestamp-prefixed name) until at most `max_files` files and
/// `max_bytes` bytes remain. A limit of 0 is unlimited. Sub-directories (long recording sessions)
/// are never touched. Returns the number of files deleted.
pub fn prune_clips(dir: &Path, max_files: usize, max_bytes: u64) -> std::io::Result<usize> {
    if max_files == 0 && max_bytes == 0 {
        return Ok(0);
    }
    let mut files: Vec<(String, PathBuf, u64)> = Vec::new();
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        let path = e.path();
        let is_clip = matches!(path.extension().and_then(|x| x.to_str()), Some("wav" | "json"));
        let md = match e.metadata() {
            Ok(m) if m.is_file() && is_clip => m,
            _ => continue,
        };
        files.push((e.file_name().to_string_lossy().into_owned(), path, md.len()));
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut count = files.len();
    let mut bytes: u64 = files.iter().map(|f| f.2).sum();
    let mut deleted = 0;
    for (_, path, len) in files {
        if (max_files == 0 || count <= max_files) && (max_bytes == 0 || bytes <= max_bytes) {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            deleted += 1;
        }
        count -= 1;
        bytes = bytes.saturating_sub(len);
    }
    Ok(deleted)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("sw_prune_{name}_{}", std::process::id()));
        std::fs::remove_dir_all(&d).ok();
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn put(d: &Path, name: &str, len: usize) {
        std::fs::write(d.join(name), vec![0u8; len]).unwrap();
    }

    fn names(d: &Path) -> Vec<String> {
        let mut v: Vec<String> =
            std::fs::read_dir(d).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        v.sort();
        v
    }

    #[test]
    fn prune_by_file_count_deletes_oldest_first() {
        let d = tmp("count");
        for i in 1..=5 {
            put(&d, &format!("2026010{i}T000000.000_shout.wav"), 10);
        }
        assert_eq!(prune_clips(&d, 3, 0).unwrap(), 2);
        let n = names(&d);
        assert_eq!(n.len(), 3);
        assert!(n[0].starts_with("20260103"), "{n:?}");
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn prune_by_bytes_and_zero_is_unlimited() {
        let d = tmp("bytes");
        for i in 1..=4 {
            put(&d, &format!("2026010{i}T000000.000_shout.json"), 100);
        }
        assert_eq!(prune_clips(&d, 0, 0).unwrap(), 0);
        assert_eq!(prune_clips(&d, 0, 250).unwrap(), 2);
        assert_eq!(names(&d).len(), 2);
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn prune_leaves_sessions_and_foreign_files() {
        let d = tmp("keep");
        std::fs::create_dir_all(d.join("session_a")).unwrap();
        put(&d.join("session_a"), "raw_0000.wav", 1000);
        put(&d, "notes.txt", 1000);
        put(&d, "20260101T000000.000_shout.wav", 10);
        put(&d, "20260102T000000.000_shout.wav", 10);
        assert_eq!(prune_clips(&d, 1, 0).unwrap(), 1);
        assert!(d.join("session_a/raw_0000.wav").exists() && d.join("notes.txt").exists());
        assert!(d.join("20260102T000000.000_shout.wav").exists());
        std::fs::remove_dir_all(&d).ok();
    }
}
