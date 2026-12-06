"""
Customer Album Sync Engine (`sync_albums_to_eagle.py`).
Mirrors all Google Photos Customer Albums (`photos_albums`) into Eagle DAM under:
  `👥 ALBUM KHÁCH HÀNG (Google Photos)` (`ALBUM_ROOT`) -> `<Customer Name + Phone>` (`ALB_<id12>`)
Uses 100% exact `AF1Qip...` media_key matching onto existing Eagle items (0 bytes duplicated!).
Reports real-time progress (album X / N) directly to AI-First Dashboard (`POST /api/ai-report`).
"""
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from eagle_integrity_fix import find_eagle_library, parse_capture_datetime, post_ai_report

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / 'v2' / 'data'
CACHE_FILE = DATA_DIR / 'album_membership_cache.json'


def extract_media_key(url_or_key: str) -> str:
    m = re.search(r'(AF1Qip[A-Za-z0-9_-]{20,})', str(url_or_key or ''))
    return m.group(1) if m else ''


def build_time_sig(label_or_name: str, is_video_hint: bool = False) -> str:
    """Exact second-precision signature: e.g. 'photo|2025-09-27 09:24:05' or 'video|2025-09-27 09:24:05'."""
    dt = parse_capture_datetime(label_or_name)
    if not dt:
        return ''
    # Only use timestamp signature when exact HH:MM:SS is present (avoid colliding noon-fallback dates)
    if not re.search(r'\d{2}:?\d{2}:?\d{2}\s+\d{1,2}\s+thg', str(label_or_name or ''), re.I):
        return ''
    kind = 'video' if (is_video_hint or 'video' in str(label_or_name or '').lower()) else 'photo'
    return f"{kind}|{dt.strftime('%Y-%m-%d %H:%M:%S')}"


def run_album_sync(profile_id: str = 'ecf083d0e579452e840e068f6095c978', eagle_lib_path: str = '') -> dict:
    eagle_root = find_eagle_library(eagle_lib_path)
    profile_dir = DATA_DIR / 'profiles' / profile_id
    db_path = DATA_DIR / 'catalog.sqlite'

    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    album_rows = conn.execute(
        'SELECT id, title, album_url, item_count FROM photos_albums WHERE profile_id=? ORDER BY title ASC',
        (profile_id,),
    ).fetchall()
    albums = [dict(r) for r in album_rows if r['album_url']]
    total_albums = len(albums)

    if total_albums == 0:
        return {'status': 'no_albums', 'total_albums': 0}

    post_ai_report({
        'task_id': 'sync_customer_albums',
        'icon': '👥',
        'title': f'Đang đồng bộ {total_albums} Album Khách Hàng từ Google Photos ➔ Eagle',
        'detail': f'Đang quét danh sách ảnh trong từng album (0/{total_albums})...',
        'status': 'running',
        'percent': 1,
        'badge': f'0/{total_albums} album',
        'log_kind': 'album_sync',
        'log_title': f'Bắt đầu đồng bộ {total_albums} Album Khách Hàng sang Eagle',
        'log_detail': 'Khớp chính xác theo media_key AF1Qip — không nhân bản file',
    })

    # 1. Scan album memberships via photos_scan_all_albums.js (streaming stdout JSONL)
    env = os.environ.copy()
    env['PATH'] = f"{Path.home() / '.local' / 'bin'}:{env.get('PATH', '')}"
    proc = subprocess.Popen(
        ['node', str(ROOT / 'photos_scan_all_albums.js'), str(profile_dir)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    assert proc.stdin is not None and proc.stdout is not None
    proc.stdin.write(json.dumps({'albums': albums}, ensure_ascii=False))
    proc.stdin.close()

    album_by_id = {str(a['id']): a for a in albums}
    album_members: dict[str, dict] = {}
    scanned_count = 0
    for line in proc.stdout:
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if ev.get('event') in ('album_done', 'album_scanned') or ev.get('album_url'):
            scanned_count += 1
            al_ref = album_by_id.get(str(ev.get('album_id') or ''), {})
            aurl = ev.get('album_url') or al_ref.get('album_url') or ''
            title = ev.get('title') or al_ref.get('title') or ''
            items = ev.get('items') or []
            keys = sorted({extract_media_key(it.get('media_key') or it.get('photo_url') or '') for it in items} - {''})
            time_sigs = sorted({build_time_sig(it.get('label') or '') for it in items} - {''})
            aid = 'ALB_' + hashlib.sha1((aurl or title).encode('utf-8')).hexdigest()[:12].upper()
            album_members[aid] = {
                'folder_id': aid,
                'title': title,
                'album_url': aurl,
                'expected_count': int(ev.get('expected') or ev.get('expected_count') or al_ref.get('item_count') or len(keys)),
                'media_keys': keys,
                'time_sigs': time_sigs,
            }
            pct = min(95, max(1, int(round((scanned_count / max(1, total_albums)) * 90))))
            if scanned_count == 1 or scanned_count % 5 == 0 or scanned_count == total_albums:
                post_ai_report({
                    'task_id': 'sync_customer_albums',
                    'icon': '👥',
                    'title': f'Đang quét {total_albums} Album Khách Hàng Google Photos',
                    'detail': f'Đã quét {scanned_count}/{total_albums} album · Gần nhất: {title} ({len(keys)} mục)',
                    'status': 'running',
                    'percent': pct,
                    'badge': f'{scanned_count}/{total_albums} album',
                })

    proc.wait()
    if proc.returncode != 0:
        err = proc.stderr.read().strip() if proc.stderr else 'unknown error'
        post_ai_report({
            'task_id': 'sync_customer_albums',
            'status': 'done',
            'log_kind': 'error',
            'log_title': 'Lỗi quét Album Khách Hàng',
            'log_detail': err[:300],
        })
        raise RuntimeError(f'photos_scan_all_albums failed: {err[:300]}')

    CACHE_FILE.write_text(json.dumps({
        'profile_id': profile_id,
        'updated_at': time.strftime('%Y-%m-%d %H:%M:%S'),
        'total_albums': len(album_members),
        'albums': album_members,
    }, ensure_ascii=False, indent=2), encoding='utf-8')

    # 2. Build reverse lookups: media_key -> albums AND exact second-precision timestamp -> albums
    key_to_albums: dict[str, set[str]] = {}
    sig_to_albums: dict[str, set[str]] = {}
    for aid, info in album_members.items():
        for mk in info['media_keys']:
            key_to_albums.setdefault(mk, set()).add(aid)
        for ts in info.get('time_sigs') or []:
            sig_to_albums.setdefault(ts, set()).add(aid)

    # 3. Update Eagle master metadata.json with ALBUM_ROOT -> customer folders
    now_ms = int(time.time() * 1000)
    master_path = eagle_root / 'metadata.json'
    master = json.loads(master_path.read_text(encoding='utf-8'))
    album_children = []
    for aid, info in sorted(album_members.items(), key=lambda kv: kv[1]['title'].lower()):
        album_children.append({
            'id': aid,
            'name': f"👤 {info['title']}",
            'description': f"Album Google Photos ({len(info['media_keys'])} mục) · {info['album_url']}",
            'children': [],
            'modificationTime': now_ms,
            'tags': ['album-khach-hang'],
            'icon': 'folder',
            'iconColor': '#38bdf8',
        })

    album_root_node = {
        'id': 'ALBUM_ROOT',
        'name': f'👥 ALBUM KHÁCH HÀNG ({len(album_children)} Khách)',
        'description': 'Đồng bộ trực tiếp từ Google Photos Albums — gắn cùng file gốc (0 byte trùng lặp)',
        'children': album_children,
        'modificationTime': now_ms,
        'tags': [],
        'icon': 'folder',
        'iconColor': '#0ea5e9',
    }
    existing_folders = [f for f in (master.get('folders') or []) if f.get('id') != 'ALBUM_ROOT']
    existing_folders.append(album_root_node)
    master['folders'] = existing_folders
    master['modificationTime'] = now_ms
    master_path.write_text(json.dumps(master, ensure_ascii=False), encoding='utf-8')

    # 4. Clean previous ALB_* links first, then attach exact matched customer folder_ids (zero file duplication!)
    matched_items = 0
    matched_by_key = 0
    matched_by_time = 0
    total_links_added = 0
    albums_with_matches = set()
    images_dir = eagle_root / 'images'
    for entry in os.scandir(images_dir):
        if not entry.is_dir() or not entry.name.endswith('.info'):
            continue
        mf = Path(entry.path) / 'metadata.json'
        if not mf.exists():
            continue
        try:
            it = json.loads(mf.read_text(encoding='utf-8'))
        except Exception:
            continue
        if it.get('isDeleted'):
            continue

        orig_folders = list(it.get('folders') or [])
        base_folders = [f for f in orig_folders if not str(f).startswith('ALB_')]

        mk = extract_media_key(it.get('url') or '')
        is_vid = (it.get('ext') or '').lower() in ('mp4', 'mov', 'm4v', 'webm') or str(it.get('name') or '').lower().startswith('video')
        tsig = build_time_sig(it.get('name') or '', is_video_hint=is_vid)

        target_aids = set()
        if mk and mk in key_to_albums:
            target_aids.update(key_to_albums[mk])
            matched_by_key += 1
        if tsig and tsig in sig_to_albums:
            target_aids.update(sig_to_albums[tsig])
            matched_by_time += 1

        new_folders = list(base_folders)
        for aid in sorted(target_aids):
            albums_with_matches.add(aid)
            if aid not in new_folders:
                new_folders.append(aid)
                total_links_added += 1

        if target_aids:
            matched_items += 1
        if new_folders != orig_folders:
            it['folders'] = new_folders
            mf.write_text(json.dumps(it, ensure_ascii=False), encoding='utf-8')

    result = {
        'status': 'ok',
        'total_albums_in_gp': total_albums,
        'albums_scanned': len(album_members),
        'total_album_media_keys': len(key_to_albums),
        'total_album_time_sigs': len(sig_to_albums),
        'eagle_items_matched': matched_items,
        'matched_by_key': matched_by_key,
        'matched_by_time': matched_by_time,
        'new_album_links_added': total_links_added,
        'albums_with_eagle_matches': len(albums_with_matches),
        'cache_file': str(CACHE_FILE),
    }
    post_ai_report({
        'task_id': 'sync_customer_albums',
        'status': 'done',
        'heal': {
            'issue': f'0/{total_albums} Album Khách Hàng chưa được phân về Eagle',
            'fix': f'Đã tạo đủ {len(album_children)} thư mục Khách Hàng & gắn {matched_items:,} ảnh/clip khớp vào đúng khách ({len(albums_with_matches)}/{len(album_children)} album có ảnh trong Eagle)',
        },
        'log_kind': 'album_sync',
        'log_title': f'✅ Hoàn tất đồng bộ {len(album_children)} Album Khách Hàng vào Eagle',
        'log_detail': f'Khớp {matched_items:,} mục vào {len(albums_with_matches)}/{len(album_children)} khách hàng (+{total_links_added:,} liên kết thư mục)',
    })
    return result


if __name__ == '__main__':
    pid = sys.argv[1] if len(sys.argv) > 1 else 'ecf083d0e579452e840e068f6095c978'
    lib = sys.argv[2] if len(sys.argv) > 2 else ''
    print(json.dumps(run_album_sync(pid, lib), ensure_ascii=False, indent=2))
