#!/usr/bin/env python3
"""Refresh the bundled adult IPTV catalog from its public upstream lists.

Downloads the four upstream playlists, writes the raw sources, merges and
deduplicates entries, quarantines IP-literal hosts and credential-carrying
URLs, probes each unique stream for reachability, and regenerates the review
playlists and JSON catalog under apps/web/public/sources/adult-iptv/.

Reachable means the HTTP endpoint answered a small ranged GET with a 2xx/3xx
status. It is NOT a license or content verification.
"""

from __future__ import annotations

import concurrent.futures
import ipaddress
import json
import re
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent / "apps/web/public/sources/adult-iptv"
UPSTREAMS = [
    ("keglr", "https://raw.githubusercontent.com/Keglr/IPTV_V6/main/Adult.m3u"),
    ("dragonadd", "https://raw.githubusercontent.com/dragonadd/my_m3u/main/NSFW.m3u"),
    ("adultiptv", "https://adultiptv.net/chs.m3u"),
    ("iptvmate", "https://iptvmate.net/files/adult.m3u"),
]
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
IP_LITERAL = re.compile(r"^\d{1,3}(?:\.\d{1,3}){3}$|^[0-9a-fA-F:]*:[0-9a-fA-F:]+$")
XTREAM = re.compile(r"/(?:player_api|get)\.php|username=.*password=|type=m3u_plus", re.IGNORECASE)


def fetch(url: str, timeout: int = 20) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read().decode("utf-8", errors="replace")


def host_is_ip(host: str) -> bool:
    if not IP_LITERAL.match(host or ""):
        return False
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def parse_entries(text: str, source: str):
    """Yield (name, url) pairs from an M3U playlist."""
    name = ""
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXTINF"):
            name = line.rsplit(",", 1)[-1].strip() or "Adult stream"
        elif not line.startswith("#"):
            yield name, line
            name = ""


def probe(url: str) -> bool:
    for method_headers in (
        {"Range": "bytes=0-0"},
        {},
    ):
        request = urllib.request.Request(url, headers={"User-Agent": UA, **method_headers})
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status < 400
        except Exception:
            continue
    return False


def main() -> int:
    print("Downloading upstream playlists...")
    report = []
    merged: dict[str, dict] = {}
    quarantine: list[dict] = []
    for name, url in UPSTREAMS:
        try:
            text = fetch(url)
            (ROOT / "sources" / f"{name}.m3u").write_text(text, encoding="utf-8")
            report.append({"name": name, "url": url, "status": "DOWNLOADED"})
        except Exception as error:
            print(f"  {name}: FAILED ({error})")
            report.append({"name": name, "url": url, "status": f"FAILED: {error}"})
            continue
        entries = 0
        for channel, stream in parse_entries(text, name):
            entries += 1
            try:
                host = urlsplit(stream.split("|", 1)[0]).hostname or ""
            except ValueError:
                host = ""
            if host and host_is_ip(host):
                quarantine.append({"name": channel, "source": name, "host": host, "reason": "IP_LITERAL_HOST"})
                continue
            if XTREAM.search(stream):
                quarantine.append({"name": channel, "source": name, "host": host, "reason": "POSSIBLE_XTREAM_CREDENTIAL_PATH"})
                continue
            if stream not in merged:
                merged[stream] = {"name": channel, "url": stream, "sources": [name]}
            elif name not in merged[stream]["sources"]:
                merged[stream]["sources"].append(name)
        print(f"  {name}: {entries} entries")

    items = list(merged.values())
    print(f"Merged: {len(items)} unique streams; quarantined: {len(quarantine)}")

    print("Probing reachability (ranged GET)...")
    statuses: dict[str, bool] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        futures = {pool.submit(probe, item["url"]): item["url"] for item in items}
        done = 0
        for future in concurrent.futures.as_completed(futures):
            statuses[futures[future]] = future.result()
            done += 1
            if done % 25 == 0:
                print(f"  probed {done}/{len(items)}")
    reachable = sum(1 for value in statuses.values() if value)
    print(f"Reachable: {reachable}/{len(items)}")

    def slug(name: str) -> str:
        cleaned = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
        return cleaned[:80] or "adult-stream"

    def channel_id(item: dict) -> str:
        return slug(item["name"])

    channels = []
    for item in items:
        scheme = "https" if item["url"].startswith("https://") else "http"
        channels.append({
            "channel_id": channel_id(item),
            "name": item["name"],
            "tvg_id": "",
            "tvg_name": "",
            "tvg_logo": "",
            "country": "",
            "language": "",
            "source": item["sources"][0],
            "url": item["url"],
            "classification": "HTTPS_REVIEW" if scheme == "https" else "HTTP_REVIEW",
            "reason": "INSECURE_HTTP" if scheme == "http" else "",
            "license_status": "NOT_VERIFIED",
            "stream_status": "REACHABLE" if statuses.get(item["url"]) else "FAILED",
            "sources": item["sources"],
        })
    channels.sort(key=lambda c: (c["classification"], c["name"].lower()))

    def write_playlist(filename: str, group: str, selected):
        lines = ["#EXTM3U"]
        for channel in selected:
            lines.append(f'#EXTINF:-1 group-title="{group}",{channel["name"]}')
            lines.append(channel["url"])
        (ROOT / filename).write_text("\n".join(lines) + "\n", encoding="utf-8")

    tested = [c for c in channels if c["stream_status"] == "REACHABLE"]
    https_channels = [c for c in channels if c["classification"] == "HTTPS_REVIEW"]
    http_channels = [c for c in channels if c["classification"] == "HTTP_REVIEW"]
    write_playlist("adult-review.m3u", "Adult - Unverified", channels)
    write_playlist("adult-tested.m3u", "Adult - FFprobe Reachable - License Unverified", tested)
    write_playlist("adult-http-review.m3u", "Adult - HTTP - Insecure", http_channels)
    write_playlist("adult-https-review.m3u", "Adult - HTTPS - License Unverified", https_channels)

    catalog = {
        "name": "YouTV Adult IPTV Catalog",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "total_unique_streams": len(channels),
        "https_streams": len(https_channels),
        "http_streams": len(http_channels),
        "ffprobe_reachable": len(tested),
        "license_status": "NOT_VERIFIED",
        "channels": channels,
    }
    (ROOT / "catalog.json").write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ROOT / "quarantine.json").write_text(json.dumps(quarantine, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (ROOT / "sources-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"Catalog: {len(channels)} unique ({len(https_channels)} https, {len(http_channels)} http), reachable {len(tested)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
