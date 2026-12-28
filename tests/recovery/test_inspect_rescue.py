"""Fictional evidence only; no application container or user backups."""

import base64
import contextlib
import copy
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[2]
MODULE_PATH = ROOT / "scripts" / "inspect_rescue.py"
SPEC = importlib.util.spec_from_file_location("inspect_rescue", MODULE_PATH)
rescue = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rescue)
IDENTIFIER = "12345678-ABCD-1234-ABCD-1234567890AB"
SECRET = "FICTIONAL_PRIVATE_NOTE_不应打印"


def capture(files=None, identifier=IDENTIFIER, state="partial"):
    if files is None:
        files = {"store-v2.sqlite3": b"not a database\x00\xff\x80",
                 "store-v2.sqlite3-wal": b"fictional WAL latest value",
                 "store-v2.sqlite3-shm": b""}
    source_files = []
    raw_files = []
    for name, role in rescue._NAMES.items():
        source = {"name": name, "role": role, "captured": name in files,
                  "sourcePresent": name in files}
        if name in files:
            data = files[name]
            source.update(bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
            raw_files.append({"name": name, "bytes": len(data), "sha256": source["sha256"],
                              "dataBase64": base64.b64encode(data).decode("ascii")})
        source_files.append(source)
    return {"captureID": identifier,
            "manifest": {"version": 1, "format": "flight-recorder-native-recovery",
                         "id": identifier, "status": state,
                         "sourceStability": {"status": "stable", "atomicSnapshotGuaranteed": False},
                         "sourceFiles": source_files,
                         "sqlite": {"tables": [{"name": "future_table", "rows": [SECRET]}]},
                         "automaticRestoreVerified": False, "completeness": "notGuaranteed"},
            "rawFiles": raw_files}


def encode(captures=None, version=3, kind="flight-log-rescue", manifest_indent=2):
    captures = [capture()] if captures is None else captures
    encoded = []
    for item in captures:
        item = copy.deepcopy(item)
        manifest = json.dumps(item.pop("manifest"), indent=manifest_indent,
                              sort_keys=True, ensure_ascii=False)
        digest = item.pop("manifestSHA256", hashlib.sha256(manifest.encode("utf-8")).hexdigest())
        encoded.append("{" + json.dumps("manifest") + ":" + manifest + ","
                       + json.dumps("manifestSHA256") + ":" + json.dumps(digest) + ","
                       + json.dumps(item, ensure_ascii=False)[1:])
    return ("{" + '"version":' + json.dumps(version) + ',"kind":' + json.dumps(kind)
            + ',"liveDraft":{"fictionalPrivateField":' + json.dumps(SECRET, ensure_ascii=False)
            + '},"nativeRecoveryCaptures":[' + ",".join(encoded) + "]}").encode("utf-8")


class InspectRescueTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="flight-rescue-tool-fictional-")
        self.root = Path(self.temporary.name)
        self.source = self.root / "fictional-rescue.json"

    def tearDown(self):
        self.temporary.cleanup()

    def write(self, data=None):
        self.source.write_bytes(encode() if data is None else data)
        return self.source

    def rejects(self, data, code=None):
        self.write(data)
        destination = self.root / "new-extraction"
        original = self.source.read_bytes()
        with self.assertRaises(rescue.RescueError) as error:
            rescue.inspect_rescue(self.source, destination)
        if code is not None:
            self.assertEqual(str(error.exception), code)
        self.assertFalse(destination.exists())
        self.assertEqual(self.source.read_bytes(), original)

    def test_default_is_read_only_and_anonymous(self):
        self.write()
        original = self.source.read_bytes()
        result = rescue.inspect_rescue(self.source)
        self.assertTrue(result["valid"])
        self.assertFalse(result["extracted"])
        self.assertFalse(result["automaticRestoreVerified"])
        self.assertEqual(result["businessCompleteness"], "notGuaranteed")
        self.assertEqual(result["captureCount"], 1)
        self.assertEqual(result["captures"][0]["verifiedFileCount"], 3)
        rendered = json.dumps(result, ensure_ascii=False)
        for private in (SECRET, IDENTIFIER, str(self.source)):
            self.assertNotIn(private, rendered)
        self.assertEqual(self.source.read_bytes(), original)
        self.assertEqual(list(self.root.iterdir()), [self.source])

    def test_extract_exact_bytes_and_manifest_with_private_permissions(self):
        fixture = capture()
        encoded = encode([fixture])
        self.write(encoded)
        destination = self.root / "new-extraction"
        result = rescue.inspect_rescue(self.source, destination)
        self.assertTrue(result["extracted"])
        folder = destination / "capture-0001"
        for file in fixture["rawFiles"]:
            path = folder / "source" / file["name"]
            self.assertEqual(path.read_bytes(), base64.b64decode(file["dataBase64"]))
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        expected_manifest = json.dumps(fixture["manifest"], indent=2, sort_keys=True,
                                       ensure_ascii=False).encode("utf-8")
        self.assertEqual((folder / "manifest.json").read_bytes(), expected_manifest)
        for path in (destination, folder, folder / "source"):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)
        self.assertEqual(self.source.read_bytes(), encoded)
        self.assertFalse((destination / ".INCOMPLETE").exists())
        self.assertEqual((destination / "RESCUE_ORIGINAL.json").read_bytes(), encoded)
        self.assertEqual(result["rescueSHA256"], hashlib.sha256(encoded).hexdigest())
        self.assertTrue(result["physicalDatabaseEvidence"])
        self.assertFalse(json.loads((destination / "inspection.json").read_text())["automaticRestoreVerified"])

    def test_manifest_exact_spans_support_pretty_compact_and_unicode(self):
        for indent in (None, 0, 2, 8):
            with self.subTest(indent=indent):
                self.write(encode(manifest_indent=indent))
                self.assertTrue(rescue.inspect_rescue(self.source)["valid"])

    def test_manifest_hash_mismatch_refuses_before_writes(self):
        fixture = capture()
        fixture["manifestSHA256"] = "0" * 64
        self.rejects(encode([fixture]), "MANIFEST_HASH_MISMATCH")

    def test_raw_hash_mismatch_refuses_before_writes(self):
        fixture = capture()
        fixture["rawFiles"][0]["dataBase64"] = base64.b64encode(b"x" * fixture["rawFiles"][0]["bytes"]).decode()
        self.rejects(encode([fixture]), "RAW_HASH_MISMATCH")

    def test_manifest_file_digest_or_size_mismatch(self):
        for field, value in (("sha256", "0" * 64), ("bytes", 999)):
            fixture = capture()
            fixture["rawFiles"][0][field] = value
            self.rejects(encode([fixture]), "MANIFEST_FILE_MISMATCH")

    def test_missing_and_unlisted_raw_files(self):
        fixture = capture()
        fixture["rawFiles"].pop()
        self.rejects(encode([fixture]), "CAPTURE_FILES_MISSING")
        fixture = capture()
        fixture["manifest"]["sourceFiles"][0]["captured"] = False
        self.rejects(encode([fixture]), "UNLISTED_RAW_FILE")

    def test_duplicate_raw_and_source_names(self):
        fixture = capture()
        fixture["rawFiles"].append(copy.deepcopy(fixture["rawFiles"][0]))
        self.rejects(encode([fixture]), "DUPLICATE_RAW_FILE")
        fixture = capture()
        fixture["manifest"]["sourceFiles"].append(copy.deepcopy(fixture["manifest"]["sourceFiles"][0]))
        self.rejects(encode([fixture]), "DUPLICATE_SOURCE_FILE")

    def test_duplicate_capture_ids_are_case_insensitive(self):
        self.rejects(encode([capture(), capture(identifier=IDENTIFIER.lower())]), "DUPLICATE_CAPTURE_ID")

    def test_capture_id_mismatch_or_path_is_rejected(self):
        fixture = capture()
        fixture["manifest"]["id"] = IDENTIFIER.lower()
        self.rejects(encode([fixture]), "CAPTURE_ID_MISMATCH")
        self.rejects(encode([capture(identifier="../outside")]), "INVALID_CAPTURE_ID")

    def test_paths_and_unknown_file_names_rejected(self):
        for name in ("../outside", "/tmp/outside", "sub/store-v2.sqlite3", "C:\\outside",
                     "store-v2.sqlite3/..", "unknown", "store-v2.sqlite3\x00"):
            for location in ("manifest", "raw"):
                with self.subTest(name=name, location=location):
                    fixture = capture()
                    target = fixture["manifest"]["sourceFiles"][0] if location == "manifest" else fixture["rawFiles"][0]
                    target["name"] = name
                    self.rejects(encode([fixture]), "UNSAFE_FILE_NAME")

    def test_unknown_envelope_version_and_kind(self):
        for version in (1, 2, 4, True, 3.0, "3"):
            self.rejects(encode(version=version), "UNSUPPORTED_RESCUE")
        self.rejects(encode(kind="normal-backup"), "UNSUPPORTED_RESCUE")

    def test_unknown_manifest_version_format_and_status(self):
        for key, value, code in (("version", 2, "UNSUPPORTED_MANIFEST"),
                                 ("version", True, "UNSUPPORTED_MANIFEST"),
                                 ("format", "other", "UNSUPPORTED_MANIFEST"),
                                 ("status", "complete", "INVALID_CAPTURE_STATUS")):
            fixture = capture()
            fixture["manifest"][key] = value
            self.rejects(encode([fixture]), code)

    def test_source_role_and_flag_checked(self):
        fixture = capture()
        fixture["manifest"]["sourceFiles"][0]["role"] = "wal"
        self.rejects(encode([fixture]), "SOURCE_ROLE_MISMATCH")
        fixture["manifest"]["sourceFiles"][0]["role"] = "database"
        fixture["manifest"]["sourceFiles"][0]["captured"] = 1
        self.rejects(encode([fixture]), "INVALID_SOURCE_CAPTURE_FLAG")

    def test_invalid_base64_padding_whitespace_unicode_and_pad_bits(self):
        for encoded in ("Zg", "Zg===", "Z g==", "Zg==\n", "Zh==", "字", "!!!!"):
            fixture = capture({"store-v2.sqlite3": b"f"})
            fixture["rawFiles"][0]["dataBase64"] = encoded
            self.rejects(encode([fixture]), "INVALID_BASE64")

    def test_byte_lengths_and_hash_formats_are_strict(self):
        for value in (True, -1, 1.0, "1", None):
            fixture = capture()
            fixture["manifest"]["sourceFiles"][0]["bytes"] = value
            self.rejects(encode([fixture]), "INVALID_BYTE_LENGTH")
        fixture = capture()
        fixture["manifestSHA256"] = "../not-a-hash"
        self.rejects(encode([fixture]), "INVALID_SHA256")

    def test_duplicate_json_fields_rejected_even_in_unknown_metadata(self):
        data = encode().replace(b'"liveDraft":{', b'"extra":{"secret":1,"secret":2},"liveDraft":{')
        self.rejects(data, "DUPLICATE_JSON_KEY")

    def test_malformed_json_encoding_nonfinite_or_trailing_input(self):
        for data in (b"", b"\xff", encode()[:-1], encode() + b"{}",
                     b'{"version":NaN}', b'{"extra":1e999}', b"\xef\xbb\xbf" + encode(),
                     b"[" * 2000 + b"0" + b"]" * 2000):
            self.rejects(data)

    def test_empty_native_capture_list_requires_a_logical_sources_object(self):
        self.rejects(encode([]), "RESCUE_SOURCES_REQUIRED")

    def test_js_only_sources_preserved_without_inventing_physical_evidence(self):
        for include_empty_native_list in (False, True):
            with self.subTest(include_empty_native_list=include_empty_native_list):
                sources = {"liveDraft": {"state": {"private": SECRET}},
                           "webKitLegacy": {"readable": True, "values": {SECRET: SECRET}},
                           "recoveryEvidence": {"kind": "indexeddb-logical-capture", "stores": []},
                           SECRET: {"unknownOriginal": SECRET}}
                payload = {"version": 3, "kind": "flight-log-rescue", "sources": sources}
                if include_empty_native_list:
                    payload["nativeRecoveryCaptures"] = []
                raw = json.dumps(payload, indent=2, ensure_ascii=False).encode("utf-8")
                self.write(raw)
                destination = self.root / f"js-extraction-{include_empty_native_list}"
                result = rescue.inspect_rescue(self.source, destination)
                self.assertTrue(result["valid"])
                self.assertFalse(result["physicalDatabaseEvidence"])
                self.assertFalse(result["automaticRestoreVerified"])
                self.assertEqual(result["captureCount"], 0)
                self.assertEqual(result["logicalSources"]["sourceCount"], 4)
                self.assertEqual(result["logicalSources"]["unknownSourceCount"], 1)
                self.assertTrue(result["logicalSources"]["knownSourcePresence"]["liveDraft"])
                self.assertEqual(result["logicalSources"]["businessValidation"], "notPerformed")
                self.assertNotIn(SECRET, json.dumps(result, ensure_ascii=False))
                self.assertEqual((destination / "RESCUE_ORIGINAL.json").read_bytes(), raw)
                self.assertFalse(list(destination.glob("capture-*")))
                self.assertFalse((destination / "source").exists())

    def test_invalid_logical_sources_or_native_capture_types_rejected(self):
        for sources in ([], 1, "text", True):
            payload = {"version": 3, "kind": "flight-log-rescue", "sources": sources}
            self.rejects(json.dumps(payload).encode(), "INVALID_LOGICAL_SOURCES")
        self.rejects(b'{"version":3,"kind":"flight-log-rescue","sources":{},"nativeRecoveryCaptures":{}}',
                     "INVALID_CAPTURE_LIST")

    def test_empty_logical_sources_is_explicitly_no_evidence(self):
        self.write(b'{"version":3,"kind":"flight-log-rescue","sources":{}}')
        result = rescue.inspect_rescue(self.source)
        self.assertEqual(result["logicalSources"]["sourceCount"], 0)
        self.assertFalse(result["physicalDatabaseEvidence"])
        self.assertEqual(result["verifiedBytes"], 0)
        self.assertFalse(result["automaticRestoreVerified"])

    def test_failed_capture_can_be_preserved_without_false_completeness(self):
        fixture = capture(files={}, state="unavailable")
        self.write(encode([fixture]))
        result = rescue.inspect_rescue(self.source)
        self.assertEqual(result["captures"][0]["verifiedFileCount"], 0)
        self.assertEqual(result["captures"][0]["status"], "unavailable")
        self.assertFalse(result["automaticRestoreVerified"])
        fixture["manifest"].pop("sourceFiles")
        self.write(encode([fixture]))
        self.assertTrue(rescue.inspect_rescue(self.source)["valid"])
        destination = self.root / "metadata-only"
        result = rescue.inspect_rescue(self.source, destination)
        self.assertFalse(result["physicalDatabaseEvidence"])
        self.assertTrue((destination / "capture-0001" / "manifest.json").exists())
        self.assertFalse((destination / "capture-0001" / "source").exists())

    def test_multiple_captures_retained_separately(self):
        other_id = "00000000-0000-0000-0000-000000000001"
        self.write(encode([capture(), capture({"store-v2.sqlite3": b"different"}, other_id)]))
        destination = self.root / "new-extraction"
        result = rescue.inspect_rescue(self.source, destination)
        self.assertEqual(result["captureCount"], 2)
        first = destination / "capture-0001" / "source" / "store-v2.sqlite3"
        second = destination / "capture-0002" / "source" / "store-v2.sqlite3"
        self.assertNotEqual(first.read_bytes(), second.read_bytes())

    def test_existing_directory_file_or_dangling_symlink_never_overwritten(self):
        self.write()
        for kind in ("directory", "file", "symlink"):
            destination = self.root / ("existing-" + kind)
            if kind == "directory":
                destination.mkdir()
                (destination / "keep.txt").write_text(SECRET)
            elif kind == "file":
                destination.write_text(SECRET)
            else:
                destination.symlink_to(self.root / "does-not-exist")
            with self.assertRaisesRegex(rescue.RescueError, "EXTRACT_DIRECTORY_EXISTS"):
                rescue.inspect_rescue(self.source, destination)
            if kind == "directory":
                self.assertEqual((destination / "keep.txt").read_text(), SECRET)
            elif kind == "file":
                self.assertEqual(destination.read_text(), SECRET)
            else:
                self.assertTrue(destination.is_symlink())

    def test_mid_write_failure_removes_only_new_output(self):
        self.write()
        original = self.source.read_bytes()
        destination = self.root / "new-extraction"
        preserved = self.root / "unrelated"
        preserved.mkdir()
        (preserved / "keep.txt").write_text(SECRET)
        original_write = rescue._write_file
        calls = 0

        def fail_after_one(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError("fictional failure")
            return original_write(*args, **kwargs)

        with mock.patch.object(rescue, "_write_file", side_effect=fail_after_one):
            with self.assertRaisesRegex(rescue.RescueError, "EXTRACTION_FAILED"):
                rescue.inspect_rescue(self.source, destination)
        self.assertFalse(destination.exists())
        self.assertEqual((preserved / "keep.txt").read_text(), SECRET)
        self.assertEqual(self.source.read_bytes(), original)

    def test_interrupted_extraction_is_explicitly_marked_incomplete(self):
        self.write()
        original = self.source.read_bytes()
        destination = self.root / "interrupted-extraction"
        original_write = rescue._write_file
        calls = 0

        def interrupt_after_marker(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise KeyboardInterrupt()
            return original_write(*args, **kwargs)

        with mock.patch.object(rescue, "_write_file", side_effect=interrupt_after_marker):
            with self.assertRaises(KeyboardInterrupt):
                rescue.inspect_rescue(self.source, destination)
        self.assertTrue((destination / ".INCOMPLETE").exists())
        self.assertFalse((destination / "inspection.json").exists())
        self.assertEqual(self.source.read_bytes(), original)

    def test_extracted_original_is_reread_and_hash_checked(self):
        self.write()
        destination = self.root / "tampered-copy"
        original_write = rescue._write_file

        def mutate_original(parent_fd, name, data):
            if name == "RESCUE_ORIGINAL.json":
                data = b"fictional injected corruption"
            return original_write(parent_fd, name, data)

        with mock.patch.object(rescue, "_write_file", side_effect=mutate_original):
            with self.assertRaisesRegex(rescue.RescueError, "EXTRACTED_ORIGINAL_HASH_MISMATCH"):
                rescue.inspect_rescue(self.source, destination)
        self.assertFalse(destination.exists())

    def test_size_limit_is_checked_before_any_output(self):
        self.write()
        with self.assertRaisesRegex(rescue.RescueError, "INPUT_TOO_LARGE"):
            rescue.inspect_rescue(self.source, self.root / "new-extraction", max_bytes=1)
        self.assertFalse((self.root / "new-extraction").exists())
        with self.assertRaisesRegex(rescue.RescueError, "INVALID_SIZE_LIMIT"):
            rescue.inspect_rescue(self.source, max_bytes=True)

    def test_cli_stdout_and_failures_never_echo_private_contents(self):
        self.write()
        output, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            self.assertEqual(rescue.main([str(self.source)]), 0)
        for value in (SECRET, IDENTIFIER, str(self.source)):
            self.assertNotIn(value, output.getvalue() + errors.getvalue())
        self.source.write_text('{"private":"' + SECRET + '", broken')
        output, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            self.assertEqual(rescue.main([str(self.source)]), 2)
        self.assertEqual(output.getvalue(), "")
        self.assertNotIn(SECRET, errors.getvalue())
        self.assertNotIn(str(self.source), errors.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)
