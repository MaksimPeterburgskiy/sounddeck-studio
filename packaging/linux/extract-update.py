"""Unpack a verified release into a fresh private directory, never over a live app."""
from pathlib import Path
import shutil
import sys
import tarfile

PREFIX = "usr/lib/sounddeck-studio/"
EXECUTABLES = {"sounddeck-studio", "chrome_crashpad_handler", "resources/native-tools/yt-dlp"}
# Earlier packages without this extractor cannot acknowledge a trial.
required = EXECUTABLES | {"resources/app.asar", "extract-update.py"}
destination = Path(sys.argv[2])
destination.mkdir(mode=0o700)
remaining = 1024**3
with tarfile.open(sys.argv[1], "r:gz") as archive:
    for index, entry in enumerate(archive):
        if index >= 10000:
            raise ValueError("Too many archive entries")
        if not entry.name.startswith(PREFIX):
            continue  # In particular ignore usr/bin and usr/share.
        name = entry.name[len(PREFIX):]
        if any(part in ("", ".", "..") for part in name.split("/")):
            raise ValueError("Invalid update path")
        target = destination / name
        if entry.isdir():
            target.mkdir(mode=0o700, exist_ok=True)
            continue
        remaining -= entry.size
        if not entry.isfile() or entry.size < 0 or remaining < 0:
            raise ValueError("Invalid update file")
        required.discard(name)
        if name in ("chrome-sandbox", "extract-update.py"):
            continue
        with archive.extractfile(entry) as source, target.open("xb") as output:
            shutil.copyfileobj(source, output)
        target.chmod(0o700 if name in EXECUTABLES else 0o600)

if required:
    raise ValueError("Incomplete update")
# Only DEB installs the privileged helper. RPM and Arch use user namespaces.
sandbox = Path("/usr/lib/sounddeck-studio/chrome-sandbox")
if sandbox.exists():
    (destination / sandbox.name).symlink_to(sandbox)
