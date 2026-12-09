"""Receive a tar stream on stdin, validate the update, then switch the public feed."""
import base64
import fcntl
import hashlib
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tempfile

import yaml


ROOT = Path("/srv/server-workbench-updates")
VERSION = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
INSTALLER = rf"Server-Workbench-{VERSION}-x64-Setup\.exe"


def receive(directory):
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as archive:
        for member in archive:
            limit = 128 * 1024 if member.name == "latest.yml" else 512 * 1024**2
            if not (member.name == "latest.yml" or re.fullmatch(INSTALLER + r"(?:\.blockmap)?", member.name)):
                raise ValueError("Unexpected asset name")
            if not member.isfile() or not 0 < member.size <= limit or len(list(directory.iterdir())) >= 3:
                raise ValueError("Invalid release archive")
            with (directory / member.name).open("xb") as output:
                shutil.copyfileobj(archive.extractfile(member), output)
    info = yaml.safe_load((directory / "latest.yml").read_bytes())
    version = str(info["version"])
    if not re.fullmatch(VERSION, version):
        raise ValueError("Invalid stable version")
    name = f"Server-Workbench-{version}-x64-Setup.exe"
    if {p.name for p in directory.iterdir()} != {name, name + ".blockmap", "latest.yml"}:
        raise ValueError("Missing or mixed release files")
    [file] = info["files"]
    installer = directory / name
    if info["path"] != name or file["url"] != name or file["size"] != installer.stat().st_size:
        raise ValueError("Installer metadata mismatch")
    digest = sha512(installer)
    if digest != file["sha512"] or digest != info["sha512"]:
        raise ValueError("Installer SHA-512 mismatch")
    return version


def sha512(path):
    digest = hashlib.sha512()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024**2), b""):
            digest.update(chunk)
    return base64.b64encode(digest.digest()).decode()


def publish():
    with (ROOT / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = ROOT / "current"
        with tempfile.TemporaryDirectory(dir=ROOT) as temp:
            stage = Path(temp) / "assets"
            stage.mkdir()
            version = receive(stage)
            dest = ROOT / version
            old = current.resolve(strict=True) if current.is_symlink() else None
            if old:
                if old.parent != ROOT or not re.fullmatch(VERSION, old.name):
                    raise ValueError("Unexpected current release")
                if tuple(map(int, version.split("."))) < tuple(map(int, old.name.split("."))):
                    raise ValueError("Refusing downgrade")
            if dest.exists():
                if any(sha512(path) != sha512(dest / path.name) for path in stage.iterdir()):
                    raise ValueError("Version already exists with different contents")
            else:
                stage.rename(dest)
            link = Path(temp) / "next"
            link.symlink_to(dest.name)
            os.replace(link, current)
            if old and old != dest:
                shutil.rmtree(old)
            print(f"Published {version}", flush=True)


if __name__ == "__main__":
    publish()
