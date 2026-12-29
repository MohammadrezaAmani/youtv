#!/usr/bin/env python3
"""Clean bundled IPTV playlists in place.

Removes channels whose stream URL host is an IP literal (unstable, and always
blocked as mixed content on the HTTPS deployment) and drops exact duplicate
URLs within each file, keeping the first entry. Original directives and
channel metadata are preserved untouched.

Usage:
  python3 scripts/clean_iptv_catalog.py [paths...]   # defaults to all sources
"""

from __future__ import annotations

import ipaddress
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent / "apps/web/public/sources"
IP_LITERAL = re.compile(r"^\d{1,3}(?:\.\d{1,3}){3}$|^[0-9a-fA-F:]*:[0-9a-fA-F:]+$")


def host_is_ip(host: str) -> bool:
    if not IP_LITERAL.match(host or ""):
        return False
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def clean_file(path: Path) -> tuple[int, int, int]:
    """Return (before, after, removed_ip) channel counts."""
    lines = path.read_text(encoding="utf-8", errors="surrogateescape").splitlines()
    before = 0
    after = 0
    removed_ip = 0
    seen_urls: set[str] = set()
    output: list[str] = ["#EXTM3U"]
    pending_extinf: list[str] = []
    for raw in lines[1:]:
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            if line.startswith("#EXTINF"):
                before += 1
                pending_extinf = [raw]
            else:
                # Preserve non-channel directives (EXT-X-*, comments, XTVG).
                if not pending_extinf:
                    output.append(raw)
            continue
        url = line.split("|", 1)[0].strip()
        try:
            host = urlsplit(url).hostname or ""
        except ValueError:
            host = ""
        if host and host_is_ip(host):
            removed_ip += 1
            pending_extinf = []
            continue
        if url in seen_urls:
            pending_extinf = []
            continue
        seen_urls.add(url)
        if pending_extinf:
            output.append(pending_extinf[0])
            pending_extinf = []
        output.append(raw)
        after += 1
    if before != after:
        path.write_text("\n".join(output) + "\n", encoding="utf-8", errors="surrogateescape")
    return before, after, removed_ip


def main(argv: list[str]) -> int:
    targets = [Path(a).resolve() for a in argv[1:]] if len(argv) > 1 else [
        p for p in (ROOT / "world-iptv").rglob("*.m3u")
    ] + [
        p for p in (ROOT / "adult-iptv").rglob("*.m3u")
        if p.parent.name != "sources"
    ]
    total_before = total_after = total_ip = 0
    for path in sorted(targets):
        before, after, removed_ip = clean_file(path)
        total_before += before
        total_after += after
        total_ip += removed_ip
        if before != after:
            rel = path.relative_to(ROOT.parent.parent.parent)
            print(f"{rel}: {before} -> {after} (dropped {removed_ip} IP-literal, {before - after - removed_ip} duplicate)")
    print(f"TOTAL: {total_before} -> {total_after} (IP-literal: {total_ip}, duplicates: {total_before - total_after - total_ip})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
