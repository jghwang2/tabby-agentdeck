# -*- coding: utf-8 -*-
"""Install or remove AgentDeck's Antigravity lifecycle hooks without changing permissions."""
import argparse
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
import uuid

GROUP = "tabby-agentdeck"
EVENTS = ("PreInvocation", "PreToolUse", "PostToolUse", "PostInvocation", "Stop")


def command(event):
    script = Path(__file__).resolve().parent.parent / "hooks" / "agentdeck-agy-notify.py"
    parts = [sys.executable, str(script), event]
    rendered = subprocess.list2cmdline(parts) if os.name == "nt" else " ".join(shlex.quote(part) for part in parts)
    return {"type": "command", "command": rendered, "timeout": 5}


def own_group():
    group = {}
    for event in EVENTS:
        if event in ("PreToolUse", "PostToolUse"):
            group[event] = [{"matcher": "*", "hooks": [command(event)]}]
        else:
            group[event] = [command(event)]
    return group


def _copy_windows_security(source, destination):
    """Copy owner, group, DACL, and inheritance protection without weakening either file's ACL."""
    import ctypes
    from ctypes import wintypes

    se_file_object = 1
    owner_group_dacl = 0x1 | 0x2 | 0x4
    protected_dacl = 0x80000000
    unprotected_dacl = 0x20000000
    se_dacl_protected = 0x1000
    advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    get_security = advapi32.GetNamedSecurityInfoW
    get_security.argtypes = [
        wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD,
        ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_void_p),
        ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_void_p),
        ctypes.POINTER(ctypes.c_void_p),
    ]
    get_security.restype = wintypes.DWORD
    set_security = advapi32.SetNamedSecurityInfoW
    set_security.argtypes = [
        wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD,
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
    ]
    set_security.restype = wintypes.DWORD
    get_control = advapi32.GetSecurityDescriptorControl
    get_control.argtypes = [
        ctypes.c_void_p, ctypes.POINTER(wintypes.WORD), ctypes.POINTER(wintypes.DWORD),
    ]
    get_control.restype = wintypes.BOOL
    local_free = kernel32.LocalFree
    local_free.argtypes = [ctypes.c_void_p]
    local_free.restype = ctypes.c_void_p

    owner = ctypes.c_void_p()
    group = ctypes.c_void_p()
    dacl = ctypes.c_void_p()
    descriptor = ctypes.c_void_p()
    control = wintypes.WORD()
    revision = wintypes.DWORD()
    result = get_security(
        str(source), se_file_object, owner_group_dacl,
        ctypes.byref(owner), ctypes.byref(group), ctypes.byref(dacl), None,
        ctypes.byref(descriptor),
    )
    if result:
        raise ctypes.WinError(result)
    try:
        if not get_control(descriptor, ctypes.byref(control), ctypes.byref(revision)):
            raise ctypes.WinError(ctypes.get_last_error())
        inheritance = protected_dacl if control.value & se_dacl_protected else unprotected_dacl
        result = set_security(
            str(destination), se_file_object, owner_group_dacl | inheritance,
            owner, group, dacl, None,
        )
        if result:
            raise ctypes.WinError(result)
    finally:
        if descriptor:
            local_free(descriptor)


def _windows_replace_file(replacement, destination):
    """Atomically replace destination while retaining its security descriptor."""
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    replace_file = kernel32.ReplaceFileW
    replace_file.argtypes = [
        wintypes.LPWSTR, wintypes.LPWSTR, wintypes.LPWSTR,
        wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p,
    ]
    replace_file.restype = wintypes.BOOL
    # Both files already carry the original ACL. Do not request ACL-error
    # suppression: an ACL failure must abort and trigger rollback instead.
    if not replace_file(str(destination), str(replacement), None, 0, None, None):
        raise ctypes.WinError(ctypes.get_last_error())


def _replace_file(replacement, destination):
    if os.name == "nt" and destination.exists():
        _windows_replace_file(replacement, destination)
    else:
        os.replace(str(replacement), str(destination))


def _write_temporary(destination, payload, security_source=None):
    """Write and sync a same-directory temporary file with final permissions."""
    descriptor, temporary_name = tempfile.mkstemp(
        dir=destination.parent, prefix=destination.name + ".agentdeck-", suffix=".tmp",
    )
    temporary = Path(temporary_name)
    try:
        if os.name == "nt":
            if security_source is not None:
                # Apply the restrictive ACL before any config bytes are written.
                _copy_windows_security(security_source, temporary)
        else:
            mode = security_source.stat().st_mode & 0o777 if security_source is not None else 0o600
            os.fchmod(descriptor, mode)
        with os.fdopen(descriptor, "wb") as file:
            descriptor = -1
            file.write(payload)
            file.flush()
            os.fsync(file.fileno())
        return temporary
    except BaseException:
        if descriptor >= 0:
            os.close(descriptor)
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass
        raise


def _remove_temporary(temporary):
    if temporary is None:
        return
    try:
        temporary.unlink()
    except FileNotFoundError:
        pass


def _create_backup(path):
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    backup = path.with_name(path.name + ".agentdeck-backup-" + stamp + "-" + uuid.uuid4().hex[:8])
    temporary = _write_temporary(backup, path.read_bytes(), security_source=path)
    try:
        # The backup name is unique and did not exist, so this publishes a fully
        # written file whose restrictive ACL/mode was set before the copy.
        os.replace(str(temporary), str(backup))
    finally:
        _remove_temporary(temporary)
    return backup


def _restore_backup(path, backup):
    rollback = _write_temporary(path, backup.read_bytes(), security_source=backup)
    try:
        _replace_file(rollback, path)
    finally:
        _remove_temporary(rollback)


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    backup = _create_backup(path) if path.exists() else None
    serialized = (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    temporary = _write_temporary(path, serialized, security_source=path if backup is not None else None)
    try:
        try:
            _replace_file(temporary, path)
        except BaseException:
            # ReplaceFileW/os.replace normally either succeed or leave the old
            # file intact. Rolling back on every exception also covers an error
            # delivered immediately after the atomic replacement took effect.
            if backup is not None:
                _restore_backup(path, backup)
            elif path.exists() and not temporary.exists():
                path.unlink()
            raise
    finally:
        _remove_temporary(temporary)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("install", "uninstall"))
    parser.add_argument("--file", type=Path, default=Path.home() / ".gemini" / "config" / "hooks.json")
    args = parser.parse_args()
    path = args.file.expanduser()
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("AGY hooks.json must contain a JSON object; no changes made")
    else:
        data = {}
    if args.action == "install":
        group = own_group()
        existing = data.get(GROUP)
        if isinstance(existing, dict):
            # Refresh only AgentDeck's event handlers. Preserve enabled:false
            # and unrelated metadata owned by the user or other tooling.
            group.update({key: value for key, value in existing.items() if key not in EVENTS})
        data[GROUP] = group
    else:
        data.pop(GROUP, None)
    save(path, data)


if __name__ == "__main__":
    main()
