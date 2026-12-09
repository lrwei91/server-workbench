"""Publish the latest stable Windows release from this Mac to Volcengine."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

REPO = "lrwei91/server-workbench"
FEED = "https://qa.lrwei91.cn/updates/server-workbench/"


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            result.update(chunk)
    return "sha256:" + result.hexdigest()


def public_manifest():
    return subprocess.check_output(
        ["curl", "--silent", "--show-error", "--fail", "--max-time", "30",
         "--retry", "2", FEED + "latest.yml"]
    )


def publish(directory=None):
    info = json.loads(subprocess.check_output([
        "gh", "release", "view", "--repo", REPO, "--json",
        "tagName,isDraft,isPrerelease,assets",
    ], timeout=90))
    tag = info["tagName"]
    if not re.fullmatch(r"v(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", tag) or info["isDraft"] or info["isPrerelease"]:
        raise ValueError("Expected a published stable release")
    exe = "Server-Workbench-" + tag[1:] + "-x64-Setup.exe"
    names = ["latest.yml", exe, exe + ".blockmap"]
    assets = {a["name"]: a for a in info["assets"]}
    for name in names:
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", assets[name]["digest"] or ""):
            raise ValueError("Missing release digest for " + name)

    manifest_digest = assets["latest.yml"]["digest"]
    if "sha256:" + hashlib.sha256(public_manifest()).hexdigest() == manifest_digest:
        return tag + " 已发布"

    with tempfile.TemporaryDirectory() as tmp:
        folder = directory or Path(tmp)
        if directory is None:
            args = ["gh", "release", "download", tag, "--repo", REPO, "--dir", tmp]
            for name in names:
                args.extend(["--pattern", name])
            subprocess.run(args, check=True, timeout=2400)
        for name in names:
            path = folder / name
            if path.stat().st_size != assets[name]["size"] or digest(path) != assets[name]["digest"]:
                raise ValueError("Release file mismatch: " + name)
        config = Path(os.getenv("WORKBENCH_SSH_CONFIG", "~/.ssh/atlas_volcengine_config")).expanduser()
        host = os.getenv("WORKBENCH_SSH_HOST", "atlas-volc")
        command = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                   "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30",
                   "-o", "ServerAliveCountMax=3", "-F", str(config), "--", host,
                   "runuser -u workbench-publish -- /usr/bin/python3 /usr/local/libexec/server-workbench-publish.py"]
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=sys.stderr) as child:
            with child.stdin as pipe, tarfile.open(fileobj=pipe, mode="w|") as archive:
                for name in names:
                    archive.add(folder / name, arcname=name, recursive=False)
            if child.wait() != 0:
                raise RuntimeError("SSH upload failed")
        if public_manifest() != (folder / "latest.yml").read_bytes():
            raise RuntimeError("Published manifest differs from the release")
    return tag + " 已由本机上传并验证"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets-dir", type=Path)
    args = parser.parse_args()
    print(publish(args.assets_dir))
