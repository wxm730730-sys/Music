import json
import sys
import os
import threading

os.environ["PYTHONIOENCODING"] = "utf-8"

def search_source(source_name, q, results_map):
    try:
        from musicdl import musicdl
        if source_name == "KuwoMusicClient":
            from musicdl.modules.sources import kuwo
            kuwo.KuwoMusicClient.MUSIC_QUALITIES = [(320, 'mp3')]
        client = musicdl.MusicClient(music_sources=[source_name])
        res = client.search(q)
        items = res.get(source_name, []) or []
        out = []
        label = "咪咕" if source_name == "MiguMusicClient" else "酷我"
        for idx, it in enumerate(items[:8]):
            url = getattr(it, "download_url", None) or ""
            if not url:
                continue
            ext = str(getattr(it, "ext", "") or "mp3").lower()
            out.append({
                "id": f"{label}_{getattr(it, 'identifier', idx)}",
                "title": str(getattr(it, "song_name", "") or "未知曲目"),
                "artist": str(getattr(it, "singers", "") or "未知歌手"),
                "album": str(getattr(it, "album", "") or ""),
                "duration": str(getattr(it, "duration", "") or ""),
                "fileSize": str(getattr(it, "file_size", "") or ""),
                "source": label,
                "ext": ext,
                "cover": str(getattr(it, "cover_url", "") or ""),
                "url": str(url),
            })
        results_map[source_name] = out
    except Exception:
        results_map[source_name] = []

def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        print(json.dumps({"results": []}, ensure_ascii=False))
        return
    q = sys.argv[1].strip()
    real_stdout = sys.stdout
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
    results_map = {}
    try:
        threads = [
            threading.Thread(target=search_source, args=("MiguMusicClient", q, results_map), daemon=True),
            threading.Thread(target=search_source, args=("KuwoMusicClient", q, results_map), daemon=True),
        ]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=18)
    finally:
        sys.stdout.close()
        sys.stdout = real_stdout

    # Put Migu first (faster/smaller MP3), then Kuwo
    combined = results_map.get("MiguMusicClient", []) + results_map.get("KuwoMusicClient", [])
    print(json.dumps({"results": combined}, ensure_ascii=False))

if __name__ == "__main__":
    main()
