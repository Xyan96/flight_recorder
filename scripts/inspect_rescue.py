#!/usr/bin/env python3
"""Inspect a flight-log-rescue v3 file without opening or repairing SQLite.

Default output is aggregate metadata only. --extract-dir must name a NEW
directory. Extracted source files are evidence, not an importable App backup:
copying bytes cannot recreate missing/corrupt bytes or prove business validity.
No network, SQLite, App container, or original-file writes are used.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import stat
import sys
from typing import Any


DEFAULT_MAXIMUM_BYTES = 256 * 1024 * 1024
_NAMES = {
    "store-v2.sqlite3": "database",
    "store-v2.sqlite3-wal": "wal",
    "store-v2.sqlite3-shm": "shm",
    "store-v2.sqlite3-journal": "journal",
}
_UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.I)
_SHA256 = re.compile(r"[0-9a-f]{64}", re.I)
_WS = " \t\r\n"
_LOGICAL_SOURCES = ("currentProjection", "sessionProjection", "webKitLegacy",
                    "liveDraft", "recoveryEvidence")


class RescueError(Exception):
    """Safe, content-free diagnostic code."""


def _require(condition: bool, code: str) -> None:
    if not condition:
        raise RescueError(code)


def _pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        _require(key not in result, "DUPLICATE_JSON_KEY")
        result[key] = value
    return result


def _constant(_: str) -> None:
    raise RescueError("NON_FINITE_JSON_NUMBER")


def _float(value: str) -> float:
    result = float(value)
    _require(math.isfinite(result), "NON_FINITE_JSON_NUMBER")
    return result


_DECODER = json.JSONDecoder(object_pairs_hook=_pairs, parse_constant=_constant,
                            parse_float=_float)


def _skip(text: str, index: int) -> int:
    while index < len(text) and text[index] in _WS:
        index += 1
    return index


def _members(text: str, start: int) -> dict[str, tuple[int, int]]:
    """Raw spans for an already validated object's immediate values.

    Preserve the exact manifest UTF-8 bytes streamed by the native exporter;
    re-serializing parsed JSON would change pretty-print whitespace and hashes.
    """
    index = _skip(text, start)
    _require(text[index:index + 1] == "{", "INVALID_OBJECT")
    index = _skip(text, index + 1)
    result: dict[str, tuple[int, int]] = {}
    while text[index:index + 1] != "}":
        key, index = _DECODER.raw_decode(text, index)
        _require(isinstance(key, str), "INVALID_OBJECT_KEY")
        index = _skip(text, index)
        _require(text[index:index + 1] == ":", "INVALID_OBJECT")
        value_start = index + 1
        _, value_end = _DECODER.raw_decode(text, _skip(text, value_start))
        index = _skip(text, value_end)
        # The native streamer places no outer padding around the file. Include
        # any leading/trailing manifest whitespace from that exact file too.
        result[key] = (value_start, index)
        if text[index:index + 1] == "}":
            break
        _require(text[index:index + 1] == ",", "INVALID_OBJECT")
        index = _skip(text, index + 1)
    return result


def _elements(text: str, start: int) -> list[tuple[int, int]]:
    index = _skip(text, start)
    _require(text[index:index + 1] == "[", "INVALID_CAPTURE_LIST")
    index = _skip(text, index + 1)
    result = []
    while text[index:index + 1] != "]":
        value_start = index
        _, value_end = _DECODER.raw_decode(text, value_start)
        result.append((value_start, value_end))
        index = _skip(text, value_end)
        if text[index:index + 1] == "]":
            break
        _require(text[index:index + 1] == ",", "INVALID_CAPTURE_LIST")
        index = _skip(text, index + 1)
    return result


def _sha(value: Any) -> str:
    _require(isinstance(value, str) and _SHA256.fullmatch(value) is not None,
             "INVALID_SHA256")
    return value.lower()


def _size(value: Any) -> int:
    _require(type(value) is int and value >= 0, "INVALID_BYTE_LENGTH")
    return value


def _decode_file(file: dict[str, Any]) -> bytes:
    encoded = file.get("dataBase64")
    _require(isinstance(encoded, str), "INVALID_BASE64")
    try:
        decoded = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        raise RescueError("INVALID_BASE64") from None
    # Reject non-canonical padding/bits as well as whitespace and extra padding.
    _require(base64.b64encode(decoded).decode("ascii") == encoded, "INVALID_BASE64")
    _require(len(decoded) == _size(file.get("bytes")), "RAW_LENGTH_MISMATCH")
    _require(hashlib.sha256(decoded).hexdigest() == _sha(file.get("sha256")),
             "RAW_HASH_MISMATCH")
    return decoded


def _validate_capture(capture: Any, manifest_bytes: bytes, index: int) -> dict[str, Any]:
    _require(isinstance(capture, dict), "INVALID_CAPTURE")
    identifier = capture.get("captureID")
    _require(isinstance(identifier, str) and _UUID.fullmatch(identifier) is not None,
             "INVALID_CAPTURE_ID")
    manifest = capture.get("manifest")
    _require(isinstance(manifest, dict), "INVALID_MANIFEST")
    _require(type(manifest.get("version")) is int and manifest["version"] == 1
             and manifest.get("format") == "flight-recorder-native-recovery",
             "UNSUPPORTED_MANIFEST")
    _require(manifest.get("id") == identifier, "CAPTURE_ID_MISMATCH")
    _require(hashlib.sha256(manifest_bytes).hexdigest() == _sha(capture.get("manifestSHA256")),
             "MANIFEST_HASH_MISMATCH")
    state = manifest.get("status")
    _require(state in {"captured", "partial", "unavailable", "missing"}, "INVALID_CAPTURE_STATUS")
    sources = manifest.get("sourceFiles", [])
    _require(isinstance(sources, list), "INVALID_SOURCE_LIST")
    expected: dict[str, dict[str, Any]] = {}
    seen_sources = set()
    for source in sources:
        _require(isinstance(source, dict), "INVALID_SOURCE_FILE")
        name = source.get("name")
        _require(isinstance(name, str) and name in _NAMES, "UNSAFE_FILE_NAME")
        _require(name not in seen_sources, "DUPLICATE_SOURCE_FILE")
        seen_sources.add(name)
        _require(source.get("role") == _NAMES[name], "SOURCE_ROLE_MISMATCH")
        _require(type(source.get("captured")) is bool, "INVALID_SOURCE_CAPTURE_FLAG")
        if source["captured"]:
            _size(source.get("bytes"))
            _sha(source.get("sha256"))
            expected[name] = source
    files = capture.get("rawFiles")
    _require(isinstance(files, list), "INVALID_RAW_FILE_LIST")
    seen_files = set()
    verified = []
    for file in files:
        _require(isinstance(file, dict), "INVALID_RAW_FILE")
        name = file.get("name")
        _require(isinstance(name, str) and name in _NAMES, "UNSAFE_FILE_NAME")
        _require(name not in seen_files, "DUPLICATE_RAW_FILE")
        seen_files.add(name)
        _require(name in expected, "UNLISTED_RAW_FILE")
        _require(_size(file.get("bytes")) == expected[name]["bytes"]
                 and _sha(file.get("sha256")) == _sha(expected[name]["sha256"]),
                 "MANIFEST_FILE_MISMATCH")
        _decode_file(file)
        verified.append({"role": _NAMES[name], "bytes": file["bytes"],
                         "sha256": _sha(file["sha256"])})
    _require(seen_files == set(expected), "CAPTURE_FILES_MISSING")
    stability = manifest.get("sourceStability", {}).get("status", "unverified") \
        if isinstance(manifest.get("sourceStability", {}), dict) else "unverified"
    _require(stability in {"stable", "changed", "unverified"}, "INVALID_STABILITY_STATUS")
    # A valid container is not a promise that SQLite or business data is intact.
    return {"index": index, "status": state, "sourceStability": stability,
            "manifestSHA256": _sha(capture["manifestSHA256"]),
            "verifiedFileCount": len(verified), "verifiedFiles": verified,
            "verifiedBytes": sum(file["bytes"] for file in verified),
            "automaticRestoreVerified": False, "businessCompleteness": "notGuaranteed"}


def _write_file(parent_fd: int, name: str, data: bytes) -> None:
    descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                         0o600, dir_fd=parent_fd)
    with os.fdopen(descriptor, "wb") as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())


def _verify_written(parent_fd: int, name: str, expected: bytes) -> None:
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent_fd)
    digest, length = hashlib.sha256(), 0
    with os.fdopen(descriptor, "rb") as stored:
        for block in iter(lambda: stored.read(64 * 1024), b""):
            digest.update(block)
            length += len(block)
    _require(length == len(expected) and digest.digest() == hashlib.sha256(expected).digest(),
             "EXTRACTED_ORIGINAL_HASH_MISMATCH")


def _extract(target: Path, captures: list[dict[str, Any]], manifests: list[bytes],
             summary: dict[str, Any], original: bytes) -> None:
    # Resolve only the explicitly selected parent. The final component is never
    # followed or reused; mkdir is atomic even for dangling links or races.
    _require(target.name not in {"", ".", ".."}, "INVALID_EXTRACT_DIRECTORY")
    try:
        parent = target.parent.resolve(strict=True)
        parent_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        raise RescueError("EXTRACT_PARENT_UNAVAILABLE") from None
    created = None
    target_path = parent / target.name
    try:
        try:
            os.mkdir(target.name, 0o700, dir_fd=parent_fd)
            created = os.stat(target.name, dir_fd=parent_fd, follow_symlinks=False)
        except FileExistsError:
            raise RescueError("EXTRACT_DIRECTORY_EXISTS") from None
        root_fd = os.open(target.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                          dir_fd=parent_fd)
        try:
            _write_file(root_fd, ".INCOMPLETE", b"Extraction has not finished.\n")
            _write_file(root_fd, "RESCUE_ORIGINAL.json", original)
            _verify_written(root_fd, "RESCUE_ORIGINAL.json", original)
            for index, (capture, manifest) in enumerate(zip(captures, manifests), 1):
                name = f"capture-{index:04d}"
                os.mkdir(name, 0o700, dir_fd=root_fd)
                capture_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                                     dir_fd=root_fd)
                try:
                    _write_file(capture_fd, "manifest.json", manifest)
                    if capture["rawFiles"]:
                        os.mkdir("source", 0o700, dir_fd=capture_fd)
                        source_fd = os.open("source", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                                            dir_fd=capture_fd)
                        try:
                            for file in capture["rawFiles"]:
                                _write_file(source_fd, file["name"], _decode_file(file))
                            os.fsync(source_fd)
                        finally:
                            os.close(source_fd)
                    os.fsync(capture_fd)
                finally:
                    os.close(capture_fd)
            _write_file(root_fd, "READ_ME.txt", (
                "Evidence only. No database was opened, repaired, or imported.\n"
                "RESCUE_ORIGINAL.json retains the full selected v3 file byte-for-byte.\n"
                "Any included native raw files and manifest bytes passed SHA-256 checks.\n"
                "Logical sources are preserved but not validated as business records.\n"
                "Hashes check container consistency, not publisher authenticity.\n"
                "If .INCOMPLETE exists, extraction was interrupted and is incomplete.\n"
                "Missing/corrupt source bytes and unsaved state may still be absent.\n"
                "Do not replace an App database with these files. Make another copy\n"
                "before any SQLite analysis; opening SQLite may modify sidecars.\n"
                "Business completeness and automatic restoration are not verified.\n"
            ).encode("utf-8"))
            _write_file(root_fd, "inspection.json",
                        (json.dumps(summary, sort_keys=True, indent=2) + "\n").encode("utf-8"))
            os.unlink(".INCOMPLETE", dir_fd=root_fd)
            os.fsync(root_fd)
        finally:
            os.close(root_fd)
        os.fsync(parent_fd)
    except Exception as error:
        # Remove only this invocation's new directory, and only while its inode
        # is still the one created above. Never clean an existing user folder.
        if created is not None:
            try:
                current = os.stat(target.name, dir_fd=parent_fd, follow_symlinks=False)
                if (current.st_dev, current.st_ino) == (created.st_dev, created.st_ino) \
                        and stat.S_ISDIR(current.st_mode):
                    shutil.rmtree(target_path)
            except OSError:
                pass
        if isinstance(error, RescueError):
            raise
        raise RescueError("EXTRACTION_FAILED") from None
    finally:
        os.close(parent_fd)


def inspect_rescue(path: Path | str, extract_dir: Path | str | None = None,
                   max_bytes: int = DEFAULT_MAXIMUM_BYTES) -> dict[str, Any]:
    _require(type(max_bytes) is int and max_bytes > 0, "INVALID_SIZE_LIMIT")
    try:
        with Path(path).open("rb") as source:
            _require(stat.S_ISREG(os.fstat(source.fileno()).st_mode), "INPUT_NOT_REGULAR_FILE")
            _require(os.fstat(source.fileno()).st_size <= max_bytes, "INPUT_TOO_LARGE")
            raw = source.read(max_bytes + 1)
            _require(len(raw) <= max_bytes, "INPUT_TOO_LARGE")
    except OSError:
        raise RescueError("INPUT_UNREADABLE") from None
    try:
        text = raw.decode("utf-8", errors="strict")
        payload, end = _DECODER.raw_decode(text, _skip(text, 0))
        _require(_skip(text, end) == len(text), "TRAILING_JSON_CONTENT")
        _require(isinstance(payload, dict), "INVALID_RESCUE")
        _require(type(payload.get("version")) is int and payload["version"] == 3
                 and payload.get("kind") == "flight-log-rescue", "UNSUPPORTED_RESCUE")
        captures = payload.get("nativeRecoveryCaptures", [])
        _require(isinstance(captures, list), "INVALID_CAPTURE_LIST")
        sources = payload.get("sources")
        _require(sources is None or isinstance(sources, dict), "INVALID_LOGICAL_SOURCES")
        _require(bool(captures) or isinstance(sources, dict), "RESCUE_SOURCES_REQUIRED")
        root_members = _members(text, _skip(text, 0))
        capture_spans = _elements(text, root_members["nativeRecoveryCaptures"][0]) \
            if "nativeRecoveryCaptures" in root_members else []
        _require(len(capture_spans) == len(captures), "INVALID_CAPTURE_LIST")
        seen_ids = set()
        manifests = []
        summaries = []
        for index, (capture, capture_span) in enumerate(zip(captures, capture_spans), 1):
            _require(isinstance(capture, dict), "INVALID_CAPTURE")
            members = _members(text, capture_span[0])
            _require("manifest" in members, "INVALID_MANIFEST")
            start, end = members["manifest"]
            manifest = text[start:end].encode("utf-8")
            summary = _validate_capture(capture, manifest, index)
            identifier = capture["captureID"].lower()
            _require(identifier not in seen_ids, "DUPLICATE_CAPTURE_ID")
            seen_ids.add(identifier)
            manifests.append(manifest)
            summaries.append(summary)
    except (UnicodeError, json.JSONDecodeError, RecursionError, IndexError, KeyError, TypeError):
        raise RescueError("INVALID_JSON_OR_STRUCTURE") from None
    result = {"format": "flight-recorder-rescue-inspection", "version": 1,
              "valid": True, "rescueVersion": 3, "captureCount": len(summaries),
              "rescueSHA256": hashlib.sha256(raw).hexdigest(), "rescueBytes": len(raw),
              "physicalDatabaseEvidence": any(file["role"] == "database"
                                               for capture in summaries for file in capture["verifiedFiles"]),
              "logicalSources": {"present": isinstance(sources, dict),
                                 "sourceCount": len(sources) if isinstance(sources, dict) else 0,
                                 "knownSourcePresence": {key: key in sources for key in _LOGICAL_SOURCES}
                                 if isinstance(sources, dict) else {key: False for key in _LOGICAL_SOURCES},
                                 "unknownSourceCount": len(set(sources) - set(_LOGICAL_SOURCES))
                                 if isinstance(sources, dict) else 0,
                                 "businessValidation": "notPerformed"},
              "verifiedBytes": sum(capture["verifiedBytes"] for capture in summaries),
              "captures": summaries, "automaticRestoreVerified": False,
              "businessCompleteness": "notGuaranteed", "extracted": extract_dir is not None}
    if extract_dir is not None:
        _extract(Path(extract_dir), captures, manifests, result, raw)
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rescue_file", type=Path)
    parser.add_argument("--extract-dir", type=Path,
                        help="new directory only; never opens or repairs extracted SQLite")
    parser.add_argument("--max-bytes", type=int, default=DEFAULT_MAXIMUM_BYTES,
                        help="explicit memory/input limit; default 256 MiB")
    arguments = parser.parse_args(argv)
    try:
        result = inspect_rescue(arguments.rescue_file, arguments.extract_dir, arguments.max_bytes)
    except RescueError as error:
        print(json.dumps({"valid": False, "error": str(error),
                          "automaticRestoreVerified": False}), file=sys.stderr)
        return 2
    print(json.dumps(result, sort_keys=True, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
