"""
Stage 1 (0-Token Offline Mac AI) Video Analyzer & Storyboard Builder for Eagle DAM.
For every MP4_Proxy_720p clip in Eagle:
  1. Probes exact duration, resolution, aspect ratio, sharpness (blur check).
  2. Extracts audio via imageio_ffmpeg -> detects Speech vs ASMR (>4.5kHz) vs Silence.
  3. Runs local Faster-Whisper (tiny, int8, Vietnamese) when speech energy is detected.
  4. Generates a 6-frame timestamped Storyboard JPEG in v2/data/storyboards/<EAGLE_ID>.jpg
     for ultra-fast, low-token Stage 2 AI Vision review.
  5. Auto-files into the new 3-tier Eagle Video tree (VID_SPEECH / VID_ASMR / VID_BROLL / VID_REJECT)
     and writes structured tags + transcript + summary into Eagle metadata.json.
  6. Writes v2/data/content_audit_report.json so AI can suggest optimal Content Pillars.
"""
import argparse
import json
import os
import subprocess
import tempfile
import time
import wave
from collections import Counter
from pathlib import Path

import cv2
import imageio_ffmpeg
import numpy as np

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "v2" / "data"
SB_DIR = DATA_DIR / "storyboards"
REPORT_FILE = DATA_DIR / "content_audit_report.json"

_WHISPER = None


def get_whisper():
    global _WHISPER
    if _WHISPER is None:
        try:
            from faster_whisper import WhisperModel
            _WHISPER = WhisperModel("tiny", device="cpu", compute_type="int8", cpu_threads=2)
        except Exception:
            _WHISPER = False
    return _WHISPER if _WHISPER is not False else None


def analyze_audio(mp4_path: Path, dur: float) -> dict:
    """Extract 16kHz mono WAV via ffmpeg, measure speech/ASMR energy, and transcribe if speech."""
    out = {"has_audio": False, "audio_type": "mute", "rms": 0.0, "high_ratio": 0.0, "transcript": ""}
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    tmp_wav = Path(tempfile.gettempdir()) / f"eagle_aud_{os.getpid()}_{mp4_path.stem[:16]}.wav"
    try:
        # Cap extraction at 45s for speed on long clips
        cmd = [
            ffmpeg, "-y", "-i", str(mp4_path),
            "-t", "45", "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", str(tmp_wav)
        ]
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)
        if res.returncode != 0 or not tmp_wav.exists() or tmp_wav.stat().st_size < 1000:
            return out

        with wave.open(str(tmp_wav), "rb") as wf:
            frames = wf.readframes(wf.getnframes())
            sr = wf.getframerate()
        samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
        if len(samples) < sr // 4:
            return out

        rms = float(np.sqrt(np.mean(samples ** 2)))
        out["rms"] = round(rms, 4)
        if rms < 0.008:
            out["audio_type"] = "mute"
            return out

        out["has_audio"] = True
        # Spectral check: speech band (300-3400Hz) vs ASMR tactile band (>4000Hz)
        fft = np.abs(np.fft.rfft(samples[: min(len(samples), sr * 20)]))
        freqs = np.fft.rfftfreq(min(len(samples), sr * 20), 1.0 / sr)
        total_e = float(np.sum(fft ** 2)) + 1e-9
        speech_e = float(np.sum(fft[(freqs >= 300) & (freqs <= 3400)] ** 2))
        high_e = float(np.sum(fft[freqs >= 4000] ** 2))
        speech_ratio = speech_e / total_e
        high_ratio = high_e / total_e
        out["high_ratio"] = round(high_ratio, 3)

        # Run local Faster-Whisper if enough speech energy and clip >= 2.5s
        if dur >= 2.5 and speech_ratio >= 0.25 and rms >= 0.015:
            model = get_whisper()
            if model:
                segs, _ = model.transcribe(str(tmp_wav), language="vi", beam_size=1, vad_filter=True)
                text = " ".join(s.text.strip() for s in segs if s.text.strip()).strip()
                # Filter common Whisper silence hallucinations
                bad_phrases = {"cảm ơn các bạn đã theo dõi", "hãy subscribe cho kênh", "subtitles by"}
                if text and not any(b in text.lower() for b in bad_phrases) and len(text.split()) >= 4:
                    out["transcript"] = text[:600]
                    out["audio_type"] = "speech"
                    return out

        if high_ratio >= 0.12 and rms >= 0.012:
            out["audio_type"] = "asmr"
        else:
            out["audio_type"] = "ambient"
        return out
    except Exception:
        return out
    finally:
        try:
            if tmp_wav.exists():
                tmp_wav.unlink()
        except Exception:
            pass


def build_storyboard_and_sharpness(mp4_path: Path, sb_out: Path) -> tuple[float, float, int, int]:
    """Sample 6 timestamped frames, compute average sharpness, and save 3x2 storyboard JPG."""
    cap = cv2.VideoCapture(str(mp4_path))
    if not cap.isOpened():
        return (0.0, 0.0, 720, 1280)
    try:
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 720)
        h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 1280)
        dur = round(total_frames / fps, 2) if fps > 0 and total_frames > 0 else 0.0

        n_frames = 6
        times = [min(max(0.0, dur - 0.1), (dur * i) / max(1, n_frames - 1)) for i in range(n_frames)] if dur > 0.5 else [0.0]
        tiles = []
        sharp_scores = []
        for t in times:
            cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, t * 1000.0))
            ok, frame = cap.read()
            if not ok:
                continue
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            sharp_scores.append(float(cv2.Laplacian(gray, cv2.CV_64F).var()))
            tw = 240
            th = max(120, int(h * (tw / max(1, w))))
            small = cv2.resize(frame, (tw, th))
            cv2.rectangle(small, (0, 0), (105, 26), (0, 0, 0), -1)
            cv2.putText(small, f"{t:04.1f}s", (6, 19), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 255, 255), 2)
            tiles.append(small)

        if tiles:
            while len(tiles) < 6:
                tiles.append(tiles[-1].copy())
            row1 = np.hstack(tiles[:3])
            row2 = np.hstack(tiles[3:6])
            sheet = np.vstack([row1, row2])
            cv2.imwrite(str(sb_out), sheet, [int(cv2.IMWRITE_JPEG_QUALITY), 82])

        avg_sharp = round(float(np.mean(sharp_scores)), 1) if sharp_scores else 0.0
        return (dur, avg_sharp, w, h)
    finally:
        cap.release()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--eagle-lib", default="/Users/macmini/Library/CloudStorage/GoogleDrive-khaihoan.marketing.pt@gmail.com/Drive cu\u0309a to\u0302i/g\u00f3c c\u1ee7a T\u00e2y.library")
    ap.add_argument("--limit", type=int, default=0, help="Max clips to process in this run (0 = all)")
    ap.add_argument("--skip-whisper", action="store_true")
    args = ap.parse_args()

    SB_DIR.mkdir(parents=True, exist_ok=True)
    lib = Path(args.eagle_lib)
    images_dir = lib / "images"

    targets = []
    for mf in sorted(images_dir.glob("*.info/metadata.json")):
        try:
            m = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue
        if m.get("ext") != "mp4":
            continue
        tags = m.get("tags") or []
        if "MP4_Proxy_720p" not in tags and "Video_Gốc_HQ" not in tags:
            continue
        if "AI_Vision_Đã_Xem" in tags or "Mac_AI_Đã_Quét" in tags:
            continue
        mp4_path = mf.parent / f"{m['name']}.mp4"
        if mp4_path.exists():
            targets.append((mf, mp4_path, m))
        if args.limit > 0 and len(targets) >= args.limit:
            break

    print(f"STAGE1_START: pending_mp4={len(targets)}", flush=True)
    stats = Counter()
    transcripts_sample = []
    now_ms = int(time.time() * 1000)

    for idx, (mf, mp4_path, m) in enumerate(targets, 1):
        eid = m["id"]
        sb_out = SB_DIR / f"{eid}.jpg"
        dur, sharp, w, h = build_storyboard_and_sharpness(mp4_path, sb_out)
        aud = {"has_audio": False, "audio_type": "ambient", "rms": 0.0, "high_ratio": 0.0, "transcript": ""} if args.skip_whisper else analyze_audio(mp4_path, dur)

        # Smart 0-token classification into the 3-tier Eagle tree
        yr_folder = "VID_2026" if "2026" in m.get("name", "") else ("VID_2025" if "2025" in m.get("name", "") else "VID_TIME")
        extra_tags = ["Mac_AI_Đã_Quét", "Dọc_9:16" if h >= w else "Ngang_16:9"]
        if dur < 2.0 or sharp < 18.0:
            cat_folder = "VID_REJECT"
            cat_label = "Clip ngắn (<2s) / Mờ rung"
            extra_tags.append("Lọc_Mờ_Ngắn")
            star = 2
        elif aud["audio_type"] == "speech":
            cat_folder = "VID_SPEECH"
            cat_label = "Có Lời Thoại (Talking Head / Tư Vấn)"
            extra_tags.extend(["Có_Lời_Thoại", "Whisper_Đã_Bóc"])
            star = 4
            if len(transcripts_sample) < 30:
                transcripts_sample.append({"id": eid, "name": m["name"], "dur": dur, "text": aud["transcript"]})
        elif aud["audio_type"] == "asmr":
            cat_folder = "VID_ASMR"
            cat_label = "Âm Thanh ASMR / Cận Cảnh Dụng Cụ"
            extra_tags.append("ASMR_Audio")
            star = 4
        else:
            cat_folder = "VID_BROLL"
            cat_label = "B-Roll & Thao Tác (Lồng Nhạc BGM)"
            extra_tags.append("B-Roll_BGM")
            star = 3

        if dur <= 6.0:
            extra_tags.append("Clip_Ngắn_<=6s")
        elif dur <= 20.0:
            extra_tags.append("Clip_Trung_6-20s")
        else:
            extra_tags.append("Clip_Dài_>20s")

        stats[cat_folder] += 1

        # Cleanly move out of VID_INBOX into the classified Stage 1 folder
        kept_folders = [
            fid for fid in (m.get("folders") or [])
            if fid not in {"VID_INBOX", "VID_SPEECH", "VID_ASMR", "VID_BROLL", "VID_REJECT"}
        ]
        m["folders"] = list(dict.fromkeys(kept_folders + [cat_folder, yr_folder]))
        m["tags"] = list(dict.fromkeys((m.get("tags") or []) + extra_tags))
        m["star"] = max(int(m.get("star") or 0), star) if cat_folder != "VID_REJECT" else 2
        m["duration"] = dur
        m["width"] = w
        m["height"] = h
        m["modificationTime"] = now_ms

        lines = [
            f"🤖 [MAC AI TẦNG 1 · 0 TOKEN · {dur}s · Độ nét {sharp}]",
            f"• Phân nhóm tự động: {cat_label}",
            f"• Âm thanh: {aud['audio_type']} (RMS={aud['rms']}, HighFreq={aud['high_ratio']})",
        ]
        if aud["transcript"]:
            lines.append(f"• 🗣️ Lời thoại (Whisper): \"{aud['transcript']}\"")
        lines.append(f"• 🖼️ Storyboard nhảy giây đã sẵn sàng: {sb_out.name}")
        lines.append(f"• 🔗 Link 4K gốc: {m.get('url', '')}")
        m["annotation"] = "\n".join(lines)

        mf.write_text(json.dumps(m, ensure_ascii=False, indent=2), encoding="utf-8")
        if idx % 10 == 0 or idx == len(targets):
            print(f"STAGE1_PROGRESS: {idx}/{len(targets)} | stats={dict(stats)}", flush=True)

    # Save/merge audit report
    report = {
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "processed_in_run": len(targets),
        "stats": dict(stats),
        "speech_samples": transcripts_sample,
    }
    REPORT_FILE.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    if len(targets) > 0:
        try:
            log_file = DATA_DIR / "activity_log.jsonl"
            entry = {
                "ts": time.strftime("%H:%M:%S %d/%m"),
                "kind": "stage1_ai",
                "title": f"Mac AI (0-token) đã quét xong {len(targets)} clip MP4",
                "detail": f"Lời thoại: {stats.get('VID_SPEECH',0)} · ASMR: {stats.get('VID_ASMR',0)} · B-Roll: {stats.get('VID_BROLL',0)} · Lọc mờ/ngắn: {stats.get('VID_REJECT',0)}",
            }
            with open(log_file, "a", encoding="utf-8") as lf:
                lf.write(json.dumps(entry, ensure_ascii=False) + "\n")
        except Exception:
            pass
    print(f"STAGE1_DONE: {json.dumps(stats, ensure_ascii=False)}", flush=True)


if __name__ == "__main__":
    main()
