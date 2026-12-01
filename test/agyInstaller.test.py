# -*- coding: utf-8 -*-
"""Focused regression tests for the AGY hooks.json installer."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


REPO = Path(__file__).resolve().parent.parent
SETUP = REPO / "scripts" / "agentdeck-agy-setup.py"
SPEC = importlib.util.spec_from_file_location("agentdeck_agy_setup", SETUP)
installer = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(installer)
ORIGINAL = b'{\n  "custom": {"enabled": false},\n  "tabby-agentdeck": {"enabled": false, "customMetadata": {"initial": true}}\n}\n'


def temporary_names(path):
    return list(path.parent.glob(path.name + ".agentdeck-*.tmp"))


def backup_names(path):
    return list(path.parent.glob(path.name + ".agentdeck-backup-*"))


def run_setup(action, path):
    return subprocess.run(
        [sys.executable, str(SETUP), action, "--file", str(path)],
        check=True, capture_output=True, text=True,
    )


class InstallerConfigTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.path = Path(self.temporary_directory.name) / "hooks.json"
        self.path.write_bytes(ORIGINAL)
        if os.name != "nt":
            self.path.chmod(0o600)

    def tearDown(self):
        self.temporary_directory.cleanup()

    def test_reinstall_preserves_own_disabled_state_and_metadata(self):
        run_setup("install", self.path)
        installed = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertIs(installed["custom"]["enabled"], False)
        self.assertIs(installed["tabby-agentdeck"]["enabled"], False)
        self.assertEqual(installed["tabby-agentdeck"]["customMetadata"], {"initial": True})
        for event in installer.EVENTS:
            self.assertIn(event, installed["tabby-agentdeck"])

        self.path.write_text(json.dumps({
            "custom": {"enabled": False, "untouched": [1, 2, 3]},
            "tabby-agentdeck": {
                "enabled": False,
                "customMetadata": {"owner": "security-review"},
                "Stop": [{"type": "command", "command": "obsolete"}],
            },
        }), encoding="utf-8")
        run_setup("install", self.path)
        once = self.path.read_bytes()
        installed = json.loads(once)
        self.assertIs(installed["tabby-agentdeck"]["enabled"], False)
        self.assertEqual(
            installed["tabby-agentdeck"]["customMetadata"],
            {"owner": "security-review"},
        )
        self.assertNotEqual(
            installed["tabby-agentdeck"]["Stop"],
            [{"type": "command", "command": "obsolete"}],
        )
        self.assertEqual(installed["custom"], {"enabled": False, "untouched": [1, 2, 3]})

        run_setup("install", self.path)
        self.assertEqual(self.path.read_bytes(), once, "reinstall must be idempotent")
        self.assertEqual(len(backup_names(self.path)), 3, "backups must be unique")
        run_setup("uninstall", self.path)
        self.assertEqual(
            json.loads(self.path.read_text(encoding="utf-8")),
            {"custom": {"enabled": False, "untouched": [1, 2, 3]}},
        )

    @unittest.skipIf(os.name == "nt", "POSIX mode assertion")
    def test_existing_and_backup_modes_survive_install_and_uninstall(self):
        self.path.chmod(0o640)
        run_setup("install", self.path)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o640)
        backups = backup_names(self.path)
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].stat().st_mode & 0o777, 0o640)
        run_setup("uninstall", self.path)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o640)

    @unittest.skipIf(os.name == "nt", "POSIX os.replace fault injection")
    def test_posix_failure_before_replace_keeps_original_and_cleans_temporary(self):
        real_replace = installer.os.replace

        def fail_on_config_replace(source, destination):
            if Path(destination) == self.path:
                raise OSError("injected before commit")
            return real_replace(source, destination)

        with mock.patch.object(installer.os, "replace", side_effect=fail_on_config_replace):
            with self.assertRaisesRegex(OSError, "injected before commit"):
                installer.save(self.path, {"replacement": True})
        self.assertEqual(self.path.read_bytes(), ORIGINAL)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(temporary_names(self.path), [])

    @unittest.skipIf(os.name == "nt", "POSIX os.replace fault injection")
    def test_posix_failure_after_replace_rolls_back_bytes_mode_and_cleans_temporary(self):
        self.path.chmod(0o640)
        real_replace = installer.os.replace
        injected = False

        def replace_then_fail(source, destination):
            nonlocal injected
            real_replace(source, destination)
            if Path(destination) == self.path and not injected:
                injected = True
                raise OSError("injected after commit")

        with mock.patch.object(installer.os, "replace", side_effect=replace_then_fail):
            with self.assertRaisesRegex(OSError, "injected after commit"):
                installer.save(self.path, {"replacement": True})
        self.assertTrue(injected, "the fault must happen after a real atomic replacement")
        self.assertEqual(self.path.read_bytes(), ORIGINAL)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o640)
        self.assertEqual(temporary_names(self.path), [])
        self.assertEqual(len(backup_names(self.path)), 1)


@unittest.skipUnless(os.name == "nt", "Windows NTFS ACL and ReplaceFileW regression")
class WindowsAclTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.parent = Path(self.temporary_directory.name) / "parent with spaces"
        self.parent.mkdir()
        self.path = self.parent / "hooks.json"
        self.path.write_bytes(ORIGINAL)
        self._restrict_source_acl()
        self.source_sddl = self._sddl(self.path)
        self.assertNotEqual(
            self.source_sddl, self._sddl(self.parent),
            "fixture must make the source ACL stricter than its parent",
        )

    def tearDown(self):
        self.temporary_directory.cleanup()

    def _powershell(self, script, *arguments):
        # -File preserves individual path arguments, including spaces.
        helper = Path(self.temporary_directory.name) / "inspect-acl.ps1"
        helper.write_text("$ErrorActionPreference = 'Stop'\n" + script, encoding="utf-8-sig")
        completed = subprocess.run(
            [
                "powershell.exe", "-NoProfile", "-NonInteractive",
                "-ExecutionPolicy", "Bypass", "-File", str(helper),
                *(str(argument) for argument in arguments),
            ],
            capture_output=True, text=True, errors="replace",
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        return completed.stdout.strip()

    def _sddl(self, path):
        return self._powershell(
            "$acl = if ([IO.Directory]::Exists($args[0])) { [IO.Directory]::GetAccessControl($args[0]) } "
            "else { [IO.File]::GetAccessControl($args[0]) }; "
            "$acl.GetSecurityDescriptorSddlForm("
            "[System.Security.AccessControl.AccessControlSections]::All)",
            path,
        )

    def _restrict_source_acl(self):
        self._powershell(
            "$parentAcl = [IO.Directory]::GetAccessControl($args[0]); "
            "$everyone = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0'); "
            "$inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit "
            "-bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit; "
            "$readRule = [System.Security.AccessControl.FileSystemAccessRule]::new("
            "$everyone, [System.Security.AccessControl.FileSystemRights]::ReadAndExecute, "
            "$inheritance, [System.Security.AccessControl.PropagationFlags]::None, "
            "[System.Security.AccessControl.AccessControlType]::Allow); "
            "$parentAcl.AddAccessRule($readRule); "
            "[IO.Directory]::SetAccessControl($args[0], $parentAcl); "
            "$acl = [System.Security.AccessControl.FileSecurity]::new(); "
            "$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; "
            "$acl.SetOwner($identity); "
            "$acl.SetAccessRuleProtection($true, $false); "
            "$fullRule = [System.Security.AccessControl.FileSystemAccessRule]::new("
            "$identity, [System.Security.AccessControl.FileSystemRights]::FullControl, "
            "[System.Security.AccessControl.AccessControlType]::Allow); "
            "$acl.AddAccessRule($fullRule); "
            "[IO.File]::SetAccessControl($args[1], $acl)",
            self.parent, self.path,
        )

    def _fail_after_commit(self):
        if hasattr(installer, "_replace_file"):
            real_replace = installer._replace_file
            injected = False

            def replace_then_fail(source, destination):
                nonlocal injected
                real_replace(source, destination)
                if not injected:
                    injected = True
                    raise OSError("injected after Windows commit")

            return mock.patch.object(installer, "_replace_file", side_effect=replace_then_fail)

        # Compatibility with the old in-place writer makes its data-loss RED
        # observable without requiring the new helper to exist on baseline.
        real_open = Path.open

        class PartialWriter:
            def __init__(self, file):
                self.file = file

            def __enter__(self):
                return self

            def __exit__(self, *exception):
                self.file.close()

            def write(self, text):
                self.file.write(text[:12])
                self.file.flush()
                raise OSError("injected during legacy in-place write")

        def interrupted_open(path, *args, **kwargs):
            file = real_open(path, *args, **kwargs)
            if path == self.path and args and args[0] == "r+":
                return PartialWriter(file)
            return file

        return mock.patch.object(Path, "open", interrupted_open)

    def test_backup_and_atomic_final_file_retain_restrictive_source_sddl(self):
        installer.save(self.path, {"replacement": True})
        backups = backup_names(self.path)
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), ORIGINAL)
        self.assertEqual(self._sddl(backups[0]), self.source_sddl)
        self.assertEqual(self._sddl(self.path), self.source_sddl)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), {"replacement": True})
        self.assertEqual(temporary_names(self.path), [])

    def test_interruption_after_commit_restores_original_bytes_and_sddl(self):
        with self._fail_after_commit():
            with self.assertRaisesRegex(OSError, "injected"):
                installer.save(self.path, {"replacement": True})
        self.assertEqual(self.path.read_bytes(), ORIGINAL)
        self.assertEqual(self._sddl(self.path), self.source_sddl)
        backups = backup_names(self.path)
        self.assertEqual(len(backups), 1)
        self.assertEqual(self._sddl(backups[0]), self.source_sddl)
        self.assertEqual(temporary_names(self.path), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
