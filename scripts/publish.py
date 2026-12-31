"""Publish the four installers in the current directory, preserving existing assets."""

import hashlib
import json
import os
import subprocess
from pathlib import Path


def api(path, *, allow_missing=False):
    endpoint = f"repos/{os.environ['GITHUB_REPOSITORY']}/{path}"
    result = subprocess.run(["gh", "api", endpoint], capture_output=True, text=True)
    if result.returncode:
        if allow_missing and "(HTTP 404)" in result.stderr:
            return None
        raise SystemExit(f"Failed to read {path}: {result.stderr.strip()}")
    return json.loads(result.stdout)


def verify_tag(tag):
    # A branch can have the same name. Resolve the exact tag, including annotated tags.
    ref = api(f"git/ref/tags/{tag}")["object"]
    while ref["type"] == "tag":
        ref = api(f"git/tags/{ref['sha']}")["object"]
    if ref["type"] != "commit" or ref["sha"] != os.environ["GITHUB_SHA"]:
        raise SystemExit("Release tag moved during build")


def sha256(name):
    path = Path(name)
    if not path.is_file() or path.is_symlink() or not path.stat().st_size:
        raise SystemExit(f"Missing or invalid release file: {name}")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def missing_assets(release, hashes):
    if release["draft"] or release["prerelease"]:
        raise SystemExit("Expected a published, stable release")
    assets = {asset["name"]: asset for asset in release["assets"]}
    missing = []
    for name, digest in hashes.items():
        asset = assets.get(name)
        if asset is None:
            missing.append(name)
        elif (asset["state"] != "uploaded" or asset["size"] != Path(name).stat().st_size
              or asset.get("digest") != f"sha256:{digest}"):
            raise SystemExit(f"Refusing to overwrite conflicting or unverifiable asset: {name}")
    return missing


def main():
    tag = os.environ["GITHUB_REF_NAME"]
    repo = os.environ["GITHUB_REPOSITORY"]
    suffixes = ("macOS-arm64.zip", "x64-setup.exe", "amd64.deb", "arm64.deb")
    names = [f"ReqFox_{tag.removeprefix('v')}_{suffix}" for suffix in suffixes]
    hashes = {name: sha256(name) for name in names}
    manifest = "SHA256SUMS.txt"
    Path(manifest).write_text("".join(f"{digest}  {name}\n" for name, digest in hashes.items()))
    hashes[manifest] = sha256(manifest)

    endpoint = f"releases/tags/{tag}"
    verify_tag(tag)
    release = api(endpoint, allow_missing=True)
    if release is None:
        subprocess.run(["gh", "release", "create", tag, *hashes, "--repo", repo,
                        "--verify-tag", "--generate-notes", "--title", f"ReqFox {tag}"], check=True)
    else:
        # Preflight every existing file before appending anything. Upload the manifest last.
        missing = missing_assets(release, hashes)
        if missing and release.get("immutable"):
            raise SystemExit(f"Release {tag} is immutable")
        for name in missing:
            if name == manifest and missing_assets(api(endpoint), hashes) != [manifest]:
                raise SystemExit("Release changed before uploading the checksum file")
            subprocess.run(["gh", "release", "upload", tag, name, "--repo", repo], check=True)

    verify_tag(tag)
    missing = missing_assets(api(endpoint), hashes)
    if missing:
        raise SystemExit(f"Release is missing: {', '.join(missing)}")
    print(f"Verified four installers and {manifest} for {tag}")


if __name__ == "__main__":
    main()
