"""Exercise the release command without reading credentials or contacting GitHub."""

import contextlib
import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import publish


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(contextlib.chdir(directory))
        self.enterContext(patch.dict(os.environ, GITHUB_REPOSITORY="demo/ReqFox",
                                    GITHUB_REF_NAME="v1.2.3", GITHUB_SHA="abc", clear=True))
        self.enterContext(patch.object(subprocess, "run", self.gh))
        self.release = None
        self.writes = []
        self.status = 404
        self.installers = ["ReqFox_1.2.3_" + suffix for suffix in
                           ("macOS-arm64.zip", "x64-setup.exe", "amd64.deb", "arm64.deb")]
        for name in self.installers:
            Path(name).write_text(name)

    def gh(self, args, **kwargs):
        if args[1] == "api":
            if args[2] == "repos/demo/ReqFox/git/ref/tags/v1.2.3":
                body = {"object": {"sha": "abc", "type": "commit"}}
            else:
                self.assertEqual(args[2], "repos/demo/ReqFox/releases/tags/v1.2.3")
                if self.release is None:
                    return subprocess.CompletedProcess(args, 1, "", f"gh: error (HTTP {self.status})")
                body = self.release
            return subprocess.CompletedProcess(args, 0, json.dumps(body), "")

        self.assertEqual(args[:2], ["gh", "release"])
        self.assertEqual(args[3], "v1.2.3")
        self.assertNotIn("--clobber", args)
        files = args[4:args.index("--repo")]
        self.writes.append((args[2], files))
        if args[2] == "create":
            self.assertIsNone(self.release)
            self.assertIn("--verify-tag", args)
            self.release = {"draft": False, "prerelease": False, "assets": []}
        else:
            self.assertEqual(args[2], "upload")
        for name in files:
            data = Path(name).read_bytes()
            self.release["assets"].append({"name": name, "state": "uploaded", "size": len(data),
                                           "digest": "sha256:" + hashlib.sha256(data).hexdigest()})

    def test_create_and_retry(self):
        publish.main()
        publish.main()
        self.assertEqual(self.writes, [("create", self.installers + ["SHA256SUMS.txt"])])
        self.assertEqual(Path("SHA256SUMS.txt").read_text(), "".join(
            f"{hashlib.sha256(name.encode()).hexdigest()}  {name}\n" for name in self.installers))

    def test_existing_empty_release_and_retry(self):
        self.release = {"draft": False, "prerelease": False, "assets": []}
        publish.main()
        publish.main()
        self.assertEqual(self.writes, [("upload", [name]) for name in self.installers + ["SHA256SUMS.txt"]])

    def test_fill_missing_preserving_other_assets(self):
        publish.main()
        self.release["assets"] = self.release["assets"][:3] + [{"name": "other.txt"}]
        self.writes.clear()
        publish.main()
        self.assertEqual(self.writes, [("upload", self.installers[3:]), ("upload", ["SHA256SUMS.txt"])])
        self.assertIn({"name": "other.txt"}, self.release["assets"])

    def test_conflict_aborts_before_uploads(self):
        publish.main()
        self.release["assets"].pop(0)
        Path(self.installers[-1]).write_text("different")
        self.writes.clear()
        with self.assertRaisesRegex(SystemExit, "conflicting"):
            publish.main()
        self.assertFalse(self.writes)

    def test_no_release_on_api_error_or_moved_tag(self):
        self.status = 403
        with self.assertRaisesRegex(SystemExit, "403"):
            publish.main()
        os.environ["GITHUB_SHA"] = "other"
        with self.assertRaisesRegex(SystemExit, "tag moved"):
            publish.main()
        self.assertFalse(self.writes)
