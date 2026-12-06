"""
Pull playable 720p MP4 proxy videos from Google Photos into Eagle DAM,
replacing the .jpg placeholder while keeping the original Google Photos URL,
folders, tags, and thumbnail intact.
"""
import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import time
from pathlib import Path
import cv2

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "v2" / "data"
DB_FILE = DATA_DIR / "catalog.sqlite"
VIDEOS_DIR = DATA_DIR / "photos_videos"
THUMBS_DIR = DATA_DIR / "photos_thumbs"
CHECKPOINTS_DIR = DATA_DIR / "checkpoints"


def save_checkpoint(profile_id: str, section: str, payload: dict):
    try:
        CHECKPOINTS_DIR.mkdir(parents=True, exist_ok=True)
        cp_file = CHECKPOINTS_DIR / f"{profile_id}.json"
        data = json.loads(cp_file.read_text(encoding="utf-8")) if cp_file.is_file() else {"profile_id": profile_id}
        payload["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        payload["updated_ts"] = time.time()
        data[section] = payload
        cp_file.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def probe_mp4(path: Path) -> tuple[int, int, float]:
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        return (720, 1280, 0.0)
    try:
        w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 720)
        h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 1280)
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
        frames = float(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0.0)
        dur = round(frames / fps, 2) if fps > 0 and frames > 0 else 0.0
        return (w, h, dur)
    finally:
        cap.release()


def sanitize_filename(name: str, fallback: str) -> str:
    import re
    clean = re.sub(r'[:*?"<>|/\\]', '', (name or '').strip())
    clean = re.sub(r'\s+', ' ', clean).strip('. ')
    return (clean or fallback)[:120]


def parse_label_date(label: str):
    import re
    from datetime import datetime
    m = re.search(r'(\d{1,2})\s+thg\s+(\d{1,2}),\s*(\d{4})', label or '', re.I)
    if m:
        try:
            return datetime(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        except ValueError:
            pass
    m2 = re.search(r'\b(20\d{2})\b', label or '')
    if m2:
        return datetime(int(m2.group(1)), 1, 1)
    return None


def main():
    from datetime import datetime, timedelta
    ap = argparse.ArgumentParser()
    ap.add_argument("--profile-id", default="ecf083d0e579452e840e068f6095c978")
    ap.add_argument("--eagle-lib", default="/Users/macmini/Library/CloudStorage/GoogleDrive-khaihoan.marketing.pt@gmail.com/Drive cu\u0309a to\u0302i/g\u00f3c c\u1ee7a T\u00e2y.library")
    ap.add_argument("--limit", type=int, default=20, help="Number of videos to pull (0 = all)")
    ap.add_argument("--max-age-days", type=int, default=730, help="Skip videos older than N days (default 730 = 2 years; 0 = no limit)")
    ap.add_argument("--quality", choices=["1080p", "original", "720p", "360p"], default="1080p")
    ap.add_argument("--upgrade-existing", action="store_true", help="Re-download & replace older MP4_Proxy_720p clips with original HQ")
    ap.add_argument("--concurrency", type=int, default=3)
    args = ap.parse_args()

    cutoff_dt = (datetime.now() - timedelta(days=args.max_age_days)) if args.max_age_days > 0 else None

    VIDEOS_DIR.mkdir(parents=True, exist_ok=True)
    eagle_lib = Path(args.eagle_lib)
    images_dir = eagle_lib / "images"
    if not images_dir.exists():
        raise SystemExit(f"Eagle images dir not found: {images_dir}")

    with sqlite3.connect(str(DB_FILE)) as db:
        db.row_factory = sqlite3.Row
        prof = db.execute("SELECT path FROM profiles WHERE id=?", (args.profile_id,)).fetchone()
        if not prof:
            raise SystemExit(f"Profile not found: {args.profile_id}")
        profile_dir = prof["path"]
        rows = db.execute(
            "SELECT id, body FROM photos_items WHERE profile_id=? ORDER BY rowid ASC",
            (args.profile_id,),
        ).fetchall()

    videos = []
    skipped_old = 0
    for r in rows:
        b = json.loads(r["body"])
        if b.get("kind") != "video":
            continue
        dt = parse_label_date(b.get("label", ""))
        if cutoff_dt and dt and dt < cutoff_dt:
            skipped_old += 1
            continue
        vid_id = r["id"]
        out_path = VIDEOS_DIR / f"{vid_id}.mp4"
        videos.append({
            "id": vid_id,
            "label": b.get("label", ""),
            "year": dt.year if dt else None,
            "photo_url": b.get("photo_url", ""),
            "thumbnail_url": b.get("thumbnail_url", ""),
            "out_path": str(out_path),
        })
        if args.limit > 0 and len(videos) >= args.limit:
            break

    print(f"Found {len(videos)} target videos (quality={args.quality}, skipped_older_than_2y={skipped_old}).", flush=True)

    def already_hq_in_eagle(vid_id: str) -> bool:
        info_dir = images_dir / f"{vid_id[:13].upper()}.info"
        meta_f = info_dir / "metadata.json"
        if not (info_dir.is_dir() and meta_f.is_file()):
            return False
        has_mp4 = any(f.stat().st_size > 4096 for f in info_dir.glob("*.mp4"))
        if not has_mp4:
            return False
        if args.quality in ("original", "1080p") and args.upgrade_existing:
            try:
                tags = json.loads(meta_f.read_text(encoding="utf-8")).get("tags") or []
                return "Video_Gốc_HQ" in tags
            except Exception:
                return False
        return True

    to_fetch = [
        v for v in videos
        if not already_hq_in_eagle(v["id"])
        and not (Path(v["out_path"]).exists() and Path(v["out_path"]).stat().st_size > 4096)
    ]
    total_recent_all = sum(
        1 for r in rows
        if json.loads(r["body"]).get("kind") == "video"
        and not (cutoff_dt and parse_label_date(json.loads(r["body"]).get("label", "")) and parse_label_date(json.loads(r["body"]).get("label", "")) < cutoff_dt)
    )
    already_done_before = len(videos) - len(to_fetch)
    save_checkpoint(args.profile_id, "video_sync", {
        "status": "running" if to_fetch else "done",
        "quality": args.quality,
        "batch_limit": args.limit,
        "total_recent_2y": total_recent_all,
        "completed_in_batch": already_done_before,
        "remaining_in_batch": len(to_fetch),
        "last_video_id": "",
        "last_video_name": "",
        "note": f"Đang kéo {len(to_fetch)} clip {args.quality} còn thiếu" if to_fetch else "Đã đủ clip trong đợt này",
    })

    if to_fetch:
        node = shutil.which("node") or "/Users/macmini/.local/bin/node"
        proc = subprocess.Popen(
            [node, str(BASE_DIR / "photos_video_fetch.js"), profile_dir],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8",
        )
        proc.stdin.write(json.dumps({
            "items": to_fetch,
            "quality": args.quality,
            "concurrency": args.concurrency,
        }))
        proc.stdin.close()
        fetched_ok = 0
        last_vid = ""
        for line in proc.stdout:
            line = line.strip()
            if line:
                print(line, flush=True)
                try:
                    ev = json.loads(line)
                    if ev.get("event") == "progress":
                        fetched_ok = ev.get("ok", fetched_ok)
                        last_vid = ev.get("id", last_vid)
                        if ev.get("done", 0) % 10 == 0:
                            save_checkpoint(args.profile_id, "video_sync", {
                                "status": "running",
                                "quality": args.quality,
                                "batch_limit": args.limit,
                                "total_recent_2y": total_recent_all,
                                "completed_in_batch": already_done_before + fetched_ok,
                                "remaining_in_batch": max(0, len(to_fetch) - ev.get("done", 0)),
                                "last_video_id": last_vid,
                                "note": f"Đang tải {ev.get('done')}/{len(to_fetch)} (OK: {fetched_ok})",
                            })
                except Exception:
                    pass
        err = proc.stderr.read().strip()
        ret = proc.wait()
        if ret != 0 and err:
            print("FETCH_ERROR:", err, flush=True)
            save_checkpoint(args.profile_id, "video_sync", {
                "status": "interrupted",
                "quality": args.quality,
                "batch_limit": args.limit,
                "total_recent_2y": total_recent_all,
                "completed_in_batch": already_done_before + fetched_ok,
                "remaining_in_batch": max(0, len(to_fetch) - fetched_ok),
                "last_video_id": last_vid,
                "error": err[:200],
                "note": "Bị ngắt kết nối Chrome giữa chừng — có thể chạy tiếp từ điểm dừng!",
            })

    # Upgrade Eagle items from .jpg placeholder -> real .mp4 video
    updated = 0
    skipped = 0
    now_ms = int(time.time() * 1000)
    for v in videos:
        mp4_src = Path(v["out_path"])
        if not mp4_src.exists() or mp4_src.stat().st_size < 4096:
            skipped += 1
            continue

        eagle_id = v["id"][:13].upper()
        info_dir = images_dir / f"{eagle_id}.info"
        info_dir.mkdir(parents=True, exist_ok=True)
        meta_file = info_dir / "metadata.json"

        meta = json.loads(meta_file.read_text(encoding="utf-8")) if meta_file.exists() else {}
        clean_name = meta.get("name") or sanitize_filename(v["label"], eagle_id)
        dest_mp4 = info_dir / f"{clean_name}.mp4"
        dest_thumb = info_dir / f"{clean_name}_thumbnail.png"

        # Copy MP4 into Eagle .info folder
        if not dest_mp4.exists() or dest_mp4.stat().st_size != mp4_src.stat().st_size:
            shutil.copy2(mp4_src, dest_mp4)

        # Auto-cleanup duplicate cache in v2/data/photos_videos once safely verified in Eagle
        if dest_mp4.exists() and dest_mp4.stat().st_size == mp4_src.stat().st_size and dest_mp4.stat().st_size > 4096:
            try:
                mp4_src.unlink()
            except Exception:
                pass

        # Preserve/create _thumbnail.png from existing jpg so Eagle displays instant cover
        old_jpg = info_dir / f"{clean_name}.jpg"
        thumb_src = old_jpg if old_jpg.exists() else (THUMBS_DIR / f"{v['id']}.jpg")
        if thumb_src.exists() and not dest_thumb.exists():
            try:
                from PIL import Image
                with Image.open(thumb_src) as im:
                    im.save(dest_thumb, format="PNG")
            except Exception:
                pass

        # Remove old .jpg placeholder so Eagle treats item purely as MP4 video
        for f in info_dir.glob("*.jpg"):
            try:
                f.unlink()
            except Exception:
                pass

        w, h, dur = probe_mp4(dest_mp4)
        fsize = dest_mp4.stat().st_size
        year_folder = "VID_2026" if v.get("year") == 2026 else ("VID_2025" if v.get("year") == 2025 else "VID_TIME")
        year_tag = f"Năm_{v['year']}" if v.get("year") else "Video_Gần_Đây"
        orient_tag = "Dọc_9:16" if h >= w else "Ngang_16:9"
        max_dim = max(w, h)
        res_tag = "4K_UHD" if max_dim >= 3000 else ("1080p_FullHD" if max_dim >= 1800 else "720p_HD")
        quality_tag = "Video_Gốc_HQ" if args.quality in ("original", "1080p") else "MP4_Proxy_720p"
        old_tags = [
            t for t in (meta.get("tags") or [])
            if not t.startswith("Khách_") and (args.quality not in ("original", "1080p") or t != "MP4_Proxy_720p")
        ]
        tags = list(dict.fromkeys(old_tags + [quality_tag, res_tag, year_tag, orient_tag]))

        # Assign cleanly to the new 3-tier video folder tree (preserve any existing BIZ_*/VID_* folders)
        kept_folders = [
            fid for fid in (meta.get("folders") or [])
            if not (fid.startswith("M_ROOT_") or fid.startswith("M_VIDEO_") or fid.startswith("M_PHOTO_") or fid.startswith("MV_") or fid.startswith("MP_") or fid.startswith("V_") or fid == "P_ARCHIVE001")
        ]
        has_classified = any(fid.startswith("BIZ_") or fid in {"VID_SPEECH", "VID_ASMR", "VID_BROLL", "VID_HOOK3S", "VID_REJECT"} for fid in kept_folders)
        new_folders = list(dict.fromkeys(kept_folders + ([year_folder] if has_classified else ["VID_INBOX", year_folder])))

        meta.update({
            "id": eagle_id,
            "name": clean_name,
            "size": fsize,
            "ext": "mp4",
            "width": w,
            "height": h,
            "duration": dur,
            "tags": tags,
            "folders": new_folders,
            "url": meta.get("url") or v["photo_url"],
            "isDeleted": False,
            "modificationTime": now_ms,
            "noThumbnail": False,
        })
        from eagle_integrity_fix import parse_capture_datetime as _parse_cap_dt
        _cap_dt = _parse_cap_dt(clean_name, new_folders)
        _cap_ms = int(_cap_dt.timestamp() * 1000) if _cap_dt else now_ms
        meta["btime"] = _cap_ms
        meta["mtime"] = _cap_ms
        meta.setdefault("star", 4)
        meta.setdefault("annotation", f"🎬 VIDEO CHẤT LƯỢNG CAO ({w}x{h} · {res_tag} · {dur}s)\n• Kéo thẳng vào CapCut/Premiere dựng ngay\n• 🔗 Link gốc Google Photos: {v['photo_url']}")

        meta_file.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        updated += 1

    final_hq_count = sum(1 for r in rows if json.loads(r["body"]).get("kind") == "video" and already_hq_in_eagle(r["id"]))
    remaining_all = max(0, total_recent_all - final_hq_count)
    # If this was a full run (--limit 0), any remaining items are permanently unavailable/failed on Photos -> mark DONE so resume banner clears!
    is_finished = (remaining_all == 0) or (args.limit == 0)
    save_checkpoint(args.profile_id, "video_sync", {
        "status": "done" if is_finished else "paused_between_batches",
        "quality": args.quality,
        "batch_limit": args.limit,
        "total_recent_2y": total_recent_all,
        "completed_total": final_hq_count,
        "remaining_total": remaining_all,
        "last_video_id": videos[-1]["id"] if videos else "",
        "last_video_name": videos[-1]["label"] if videos else "",
        "note": (
            f"Hoàn tất {final_hq_count}/{total_recent_all} clip {args.quality}"
            + (f" ({remaining_all} clip không tải được từ Photos)" if remaining_all > 0 else " (100%!)")
        ) if is_finished else f"Đã xong {final_hq_count}/{total_recent_all} clip {args.quality} (còn {remaining_all} clip)",
    })
    if updated > 0:
        try:
            log_file = DATA_DIR / "activity_log.jsonl"
            entry = {
                "ts": time.strftime("%H:%M:%S %d/%m"),
                "kind": "video_sync",
                "title": f"Kéo thêm {updated} video MP4 ({args.quality}) vào Eagle",
                "detail": f"Chất lượng {args.quality} · Bỏ qua {skipped_old} clip >2 năm · Đã tự dọn cache trùng",
            }
            with open(log_file, "a", encoding="utf-8") as lf:
                lf.write(json.dumps(entry, ensure_ascii=False) + "\n")
        except Exception:
            pass
    print(f"DONE_EAGLE_VIDEO_UPGRADE: updated={updated}, skipped={skipped}", flush=True)


if __name__ == "__main__":
    main()
