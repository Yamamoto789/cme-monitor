"""Fetch unmodified Binance daily trade ZIPs for the local archive importer."""
import argparse
import json
import zipfile
from datetime import date, timedelta
from hashlib import file_digest
from pathlib import Path
import re
import subprocess
import tempfile


def fetch(symbol, day, directory):
    name = f"{symbol}-trades-{day.isoformat()}.zip"
    url = f"https://data.binance.vision/data/futures/um/daily/trades/{symbol}/{name}"
    curl = ["curl", "--fail", "--silent", "--show-error", "--retry", "2", "--max-time", "300"]
    digest = subprocess.check_output(curl + [url + ".CHECKSUM"], text=True).split()[0]
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("Invalid checksum response")
    directory.mkdir(parents=True, exist_ok=True)
    dest = directory / name
    if not dest.exists():
        with tempfile.NamedTemporaryFile(dir=directory) as tmp:
            subprocess.run(curl + ["--output", tmp.name, url], check=True)
            if file_digest(tmp, "sha256").hexdigest() != digest:
                raise ValueError("Downloaded file checksum mismatch")
            dest.hardlink_to(tmp.name)
    with dest.open("rb") as f:
        if file_digest(f, "sha256").hexdigest() != digest:
            raise ValueError(f"Checksum mismatch, existing file left intact: {dest}")
    print("SHA-256 OK", dest, flush=True)


def sample(directory):
    """Extract two real UTC minutes from the verified daily archives."""
    rows = []
    for day in ("2025-09-22", "2025-09-23"):
        name = f"ETHUSDT-trades-{day}"
        with zipfile.ZipFile(directory / (name + ".zip")) as z, z.open(name + ".csv") as src:
            for line in src:
                if line.startswith(b"id,"):
                    continue
                ident, price, size, _, ts, maker = line.strip().split(b",")
                ms = int(ts)
                if ms >= 1758585660000:
                    break
                if ms >= 1758585540000:
                    rows.append([ms, int(ident), price.decode(), size.decode(), maker.lower() == b"true"])
    if not rows or any(b[1] <= a[1] for a, b in zip(rows, rows[1:])):
        raise ValueError("Unexpected sample")
    dest = Path(__file__).resolve().parent.parent / ".local-data" / "um-midnight.json"
    dest.parent.mkdir(exist_ok=True)
    dest.write_text(json.dumps(rows, separators=(",", ":")))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("symbol", choices=["BTCUSDT", "ETHUSDT"])
    parser.add_argument("first", type=date.fromisoformat)
    parser.add_argument("last", type=date.fromisoformat, nargs="?")
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parent.parent / ".local-data" / "um-daily")
    parser.add_argument("--sample", action="store_true", help="Extract the ETHUSDT demo for 2025-09-22 and 2025-09-23")
    args = parser.parse_args()
    last = args.last or args.first
    if last < args.first:
        parser.error("last must not precede first")
    d = args.first
    while d <= last:
        fetch(args.symbol, d, args.out)
        d += timedelta(days=1)
    if args.sample:
        sample(args.out)
