#!/usr/bin/env python3
"""Package accepted maintenance source only; never build, apply or deploy.

--check-only validates inputs without writing. --self-test uses invented files
under /tmp. The normal action creates two new sibling files exclusively.
"""
import argparse
import difflib
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
NAME = "flight-recorder-maintenance-1.2-15"
VERSION = "1.2(15)"
PRODUCTS = (
    "restored_webarchive/index.html", "restored_webarchive/styles.css",
    "restored_webarchive/handwriting.js", "restored_webarchive/icon.svg",
    "restored_webarchive/icon-180.png", "restored_webarchive/manifest.json",
    "restored_webarchive/app.js", "restored_webarchive/sw.js",
    "restored_webarchive/storage.js", "restored_webarchive/icon-512.png",
    "ios/debug.xcconfig", "ios/.gitignore", "ios/App/App.xcodeproj/project.pbxproj",
    "ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/IDEWorkspaceChecks.plist",
    "ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved",
    "ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme",
    "ios/App/App/FlightStoragePlugin.swift", "ios/App/App/FlightStore.swift",
    "ios/App/App/FlightStoreRecovery.swift", "ios/App/App/config.xml",
    "ios/App/App/FlightBackupPlugin.swift", "ios/App/App/PrivacyInfo.xcprivacy",
    "ios/App/App/capacitor.config.json", "ios/App/App/AppDelegate.swift",
    "ios/App/App/FlightRescueExport.swift", "ios/App/App/Info.plist",
    "ios/App/App/SceneDelegate.swift", "ios/App/App/Assets.xcassets/Contents.json",
    "ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png",
    "ios/App/App/Assets.xcassets/AppIcon.appiconset/Contents.json",
    "ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732.png",
    "ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732-1.png",
    "ios/App/App/Assets.xcassets/Splash.imageset/Contents.json",
    "ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732-2.png",
    "ios/App/App/Base.lproj/LaunchScreen.storyboard", "ios/App/App/Base.lproj/Main.storyboard",
    "ios/App/App/public/index.html", "ios/App/App/public/styles.css",
    "ios/App/App/public/cordova.js", "ios/App/App/public/handwriting.js",
    "ios/App/App/public/icon.svg", "ios/App/App/public/icon-180.png",
    "ios/App/App/public/manifest.json", "ios/App/App/public/cordova_plugins.js",
    "ios/App/App/public/app.js", "ios/App/App/public/sw.js",
    "ios/App/App/public/storage.js", "ios/App/App/public/icon-512.png",
    "ios/App/CapApp-SPM/README.md", "ios/App/CapApp-SPM/.gitignore",
    "ios/App/CapApp-SPM/Package.swift", "ios/App/CapApp-SPM/Sources/CapApp-SPM/CapApp-SPM.swift",
    "package.json", "package-lock.json", "capacitor.config.json",
)
ADDED_FROM_12 = {
    "ios/App/App/FlightStoragePlugin.swift", "ios/App/App/FlightStore.swift",
    "ios/App/App/FlightStoreRecovery.swift", "ios/App/App/FlightRescueExport.swift",
    "restored_webarchive/storage.js", "ios/App/App/public/storage.js",
}
BASELINE_PRODUCTS = tuple(name for name in PRODUCTS if name not in ADDED_FROM_12)
DOCS = (".gitignore", "README.md", "SOURCE_ORIGIN.json", "INTEGRATION_REVIEW.md")
SCRIPTS = tuple("scripts/" + name for name in (
    "package_maintenance.py", "verify_maintenance.py", "build_maintenance_release.py", "finalize_maintenance.py",
    "run_maintenance_native_smoke.py", "test_maintenance_release_ui.py",
    "run_recovery_web_regression.py", "inspect_rescue.py", "test_recovery_release_ui.py",
    "test_storage_v2.mjs", "test_offline_storage_v2.mjs", "test_handwriting.mjs",
    "test_handwriting_aspect.mjs", "test_handwriting_buttons.mjs", "test_quick_phrases.mjs",
    "test_ipados15_compat.mjs",
))
TESTS = tuple("tests/" + name for name in (
    "maintenance/MaintenanceSmokeUITests.swift", "integration/ServiceWorkerBoundaryTests.mjs",
    "ios/QuickPhraseUITests.swift", "ios/ReleaseRegressionUITests.swift",
    "recovery/RecoveryUITests.swift", "recovery/RescueBoundaryTests.mjs",
    "recovery/test_inspect_rescue.py", "recovery/BusinessBoundaryTests.mjs",
    "storage-v2/backup-review-tests.mjs", "storage-v2/NativeSchemaRecoveryTests.swift",
    "storage-v2/NativeRecoveryTests.swift", "storage-v2/NativeRescueExportTests.swift",
    "storage-v2/NativeStoreTests.swift", "storage-v2/LargeNativeFixture.swift",
    "storage-v2/independent/review-flight-import-uncertain.mjs",
    "storage-v2/independent/review-flight-ui-races.mjs",
    "storage-v2/independent/review-ink-lock-fixed.mjs",
    "storage-v2/independent/review-flight-delete-uncertain.mjs",
))
WEB_SUITES = ("storage", "handwriting", "aspect", "buttons", "phrases", "legacy_api", "offline",
              "backup_review", "review-flight-ui-races", "review-flight-import-uncertain",
              "review-flight-delete-uncertain", "review-ink-lock-fixed", "business-boundaries", "rescue-boundaries")
REPORTS = (
    "references/v14/final-summary.json",
    "build/integration/sw-boundaries/results.json",
    "build/integration/sw-v14-negative-final/results.json",
    "build/maintenance/web-final/provenance-results.json",
    "build/maintenance/release/final-release-verification.json",
    "build/maintenance/release/post-smoke-verification.json",
    "build/maintenance/release/verification-only.json",
    "build/maintenance/release/build-record-device.json",
    "build/maintenance/release/build-record-simulator.json",
    "build/maintenance/native-smoke/summary.json",
    "build/maintenance/package-self-test.json",
    "build/maintenance/verify-tool-review.json",
) + tuple("build/maintenance/web-final/" + name + ("/summary.json" if name == "legacy_api" else "/results.json") for name in WEB_SUITES)
REQUIRED_METADATA = set(DOCS) | {"scripts/verify_maintenance.py", "scripts/package_maintenance.py",
    "scripts/build_maintenance_release.py", "tests/integration/ServiceWorkerBoundaryTests.mjs"}
ALLOWED = set(PRODUCTS + DOCS + SCRIPTS + TESTS + REPORTS)
_SHA = re.compile(r"[0-9a-f]{64}")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def json_bytes(value):
    return (json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + "\n").encode()


def relative(name):
    require(isinstance(name, str) and bool(name) and "\\" not in name and "\x00" not in name,
            "Invalid recorded path")
    p = PurePosixPath(name)
    require(bool(p.parts) and not p.is_absolute() and ".." not in p.parts and "." not in p.parts and str(p) == name,
            "Unsafe recorded path")
    return p


def read_regular(root, name):
    """No symlink traversal, FIFO waiting or separate stat/open race."""
    parts = relative(name).parts
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    require(not Path(root).is_symlink(), "Symbolic input root")
    directory = os.open(root, flags | os.O_DIRECTORY)
    try:
        for part in parts[:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=directory)
            os.close(directory)
            directory = child
        descriptor = os.open(parts[-1], flags, dir_fd=directory)
        try:
            require(stat.S_ISREG(os.fstat(descriptor).st_mode), "Nonregular input: " + name)
            chunks = []
            while True:
                data = os.read(descriptor, 1024 * 1024)
                if not data:
                    return b"".join(chunks)
                chunks.append(data)
        finally:
            os.close(descriptor)
    finally:
        os.close(directory)


def hashes(value, label):
    require(isinstance(value, dict) and all(isinstance(k, str) and isinstance(v, str)
            and _SHA.fullmatch(v) for k, v in value.items()), "Invalid " + label)
    for name in value:
        relative(name)
    return value


def collect(root):
    final_bytes = read_regular(root, "INTEGRATION_FINAL.json")
    final = json.loads(final_bytes)
    require(final.get("passed") is True and final.get("version") == VERSION,
            "Final maintenance acceptance is absent or not passed")
    origin_bytes = read_regular(root, "SOURCE_ORIGIN.json")
    origin = json.loads(origin_bytes)
    products = hashes(final.get("productHashes"), "full product hashes")
    parent_hashes = hashes(origin.get("parentAllProductHashes"), "parent product hashes")
    require(len(PRODUCTS) == 55 and len(BASELINE_PRODUCTS) == 49 and set(products) == set(PRODUCTS)
            == set(origin.get("copiedProductFiles", [])) == set(parent_hashes),
            "Expected the complete 55-file product set")
    metadata = hashes(final.get("maintenanceMetadataHashes"), "maintenance metadata hashes")
    require(REQUIRED_METADATA <= set(metadata) and set(metadata) <= ALLOWED - set(PRODUCTS),
            "Missing required or unlisted maintenance metadata")
    require(sha(origin_bytes) == metadata["SOURCE_ORIGIN.json"], "Provenance differs from final record")
    require(origin.get("baselineVersion") == "1.1(12)" and origin.get("parentVersion") == "1.2(14)"
            and origin.get("plannedVersion") == VERSION, "Unexpected provenance versions")
    files = {name: read_regular(root, name) for name in PRODUCTS + DOCS + SCRIPTS + TESTS + REPORTS}
    for group in [products, metadata]:
        for name, expected in group.items():
            require(sha(files[name]) == expected, "Current input differs from final record: " + name)
    # References are evidence, not source from which to silently import code.
    for name in REPORTS:
        json.loads(files[name])
    for group in ["evidenceHashes", "evidence"]:
        if group not in final:
            continue
        require(isinstance(final[group], dict), "Invalid evidence hash mapping")
        for name, expected in final[group].items():
            if isinstance(expected, dict):
                expected = expected.get("sha256")
            require(name in REPORTS and isinstance(expected, str) and _SHA.fullmatch(expected),
                    "Unlisted evidence path or digest")
            require(sha(files[name]) == expected, "Evidence differs from final record: " + name)
    # Re-read every product/metadata byte at completion, rather than trusting
    # a partly changed source tree during archive construction.
    parent = Path(origin["validatedParent"])
    for name, expected in parent_hashes.items():
        require(sha(read_regular(parent, name)) == expected, "Preserved parent changed: " + name)
    baseline = Path(origin["baseline"])
    manifest_name = "build/ipados15-compat-fix-20261025/after-fix-manifest.json"
    baseline_manifest_bytes = read_regular(baseline, manifest_name)
    require(sha(baseline_manifest_bytes) == origin["baselineFileManifestSHA256"],
            "Baseline source manifest changed")
    baseline_manifest = json.loads(baseline_manifest_bytes)
    require(len(baseline_manifest) == 68, "Expected recorded 68-file baseline")
    delta = {}
    patch = []
    for name in sorted(PRODUCTS):
        before = read_regular(baseline, name) if name in BASELINE_PRODUCTS else None
        if before is not None:
            expected = baseline_manifest[name]
            if isinstance(expected, dict):
                expected = expected.get("sha256")
            require(sha(before) == expected, "Baseline product changed: " + name)
        after = files[name]
        changed = before != after
        binary = False
        if changed:
            try:
                require(b"\x00" not in (before or b"") + after, "binary")
                old_text = (before or b"").decode("utf-8")
                new_text = after.decode("utf-8")
                lines = difflib.unified_diff(old_text.splitlines(keepends=True),
                    new_text.splitlines(keepends=True), fromfile="baseline-1.1-12/" + name if before is not None else "/dev/null",
                    tofile=NAME + "/" + name)
                for line in lines:
                    patch.append(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n")
            except (UnicodeDecodeError, ValueError):
                binary = True
        delta[name] = {"beforeSHA256": sha(before) if before is not None else None,
                       "afterSHA256": sha(after), "change": "added" if before is None else "modified" if changed else "unchanged",
                       "binaryDifference": binary}
    files["INTEGRATION_FINAL.json"] = final_bytes
    files["PRODUCT_DELTA.json"] = json_bytes({"baselineVersion": "1.1(12)", "version": VERSION,
        "baselineProductFiles": 49, "productFiles": 55, "files": delta,
        "patch": "maintenance-from-1.1-12.patch", "patchIsReviewOnly": True,
        "fullCurrentSourceProvidesExactBinaryFiles": True, "gitLineChosen": False, "applied": False})
    files["maintenance-from-1.1-12.patch"] = "".join(patch).encode("utf-8")
    files["PACKAGE_CONTENTS.json"] = json_bytes({"version": VERSION, "productHashes": products,
        "files": {name: sha(data) for name, data in sorted(files.items())}, "deployed": False,
        "physicalDeviceWritten": False, "sourceCodeAndEvidenceOnly": True,
        "hashesEstablishConsistencyNotPublisherAuthenticity": True})
    files["SHA256SUMS"] = "".join(sha(data) + "  " + name + "\n" for name, data in sorted(files.items())).encode()
    for group in [products, metadata]:
        for name, expected in group.items():
            require(sha(read_regular(root, name)) == expected, "Input changed while packaging: " + name)
    require(read_regular(root, "INTEGRATION_FINAL.json") == final_bytes,
            "Final record changed while packaging")
    return files


def archive_bytes(files):
    buffer = io.BytesIO()
    with gzip.GzipFile(fileobj=buffer, filename="", mode="wb", mtime=0, compresslevel=9) as compressed:
        with tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as archive:
            for name, data in sorted(files.items()):
                relative(name)
                info = tarfile.TarInfo(NAME + "/" + name)
                info.size = len(data)
                info.mode = 0o644
                info.mtime = info.uid = info.gid = 0
                info.uname = info.gname = ""
                archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def package(root):
    archive = root.parent / (NAME + ".tar.gz")
    checksum = root.parent / (NAME + ".tar.gz.sha256")
    require(not os.path.lexists(archive) and not os.path.lexists(checksum), "Refusing to overwrite package outputs")
    files = collect(root)
    data = archive_bytes(files)
    owned = []
    try:
        for path, content in [(archive, data), (checksum, (sha(data) + "  " + archive.name + "\n").encode())]:
            descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            identity = os.fstat(descriptor)
            owned.append((path, (identity.st_dev, identity.st_ino)))
            with os.fdopen(descriptor, "wb") as output:
                output.write(content)
                output.flush()
                os.fsync(output.fileno())
            require(read_regular(path.parent, path.name) == content, "Output readback mismatch")
    except Exception:
        for path, identity in reversed(owned):
            try:
                current = path.lstat()
                if (current.st_dev, current.st_ino) == identity:
                    path.unlink()
            except OSError:
                pass
        raise
    return {"packaged": True, "version": VERSION, "archive": str(archive), "sha256": sha(data),
            "bytes": len(data), "files": len(files), "productFiles": 55, "deployed": False}


def self_test():
    checks = []
    with tempfile.TemporaryDirectory(prefix="flight-maintenance-package-", dir="/tmp") as temporary:
        top = Path(temporary)
        root, baseline, parent = (top / name for name in ["new", "baseline", "parent"])
        def put(folder, name, data):
            path = folder / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        def expect_failure(action):
            try:
                action()
            except (OSError, ValueError, KeyError, TypeError):
                return
            raise AssertionError("Expected refusal")
        for name in PRODUCTS:
            data = ("FICTIONAL product " + name + "\n").encode()
            if name.endswith(".png"):
                data = b"\x00FICTIONAL binary"
            put(parent, name, data)
            put(root, name, data)
            if name in BASELINE_PRODUCTS:
                put(baseline, name, data)
        put(root, "restored_webarchive/sw.js", b"FICTIONAL fixed service worker")
        put(root, "restored_webarchive/icon-180.png", b"\x00FICTIONAL changed binary")
        bmap = {name: sha(read_regular(baseline, name)) for name in BASELINE_PRODUCTS}
        for number in range(19):
            bmap["scripts/fictional-" + str(number) + ".py"] = sha(b"not used")
        manifest = json_bytes(bmap)
        put(baseline, "build/ipados15-compat-fix-20261025/after-fix-manifest.json", manifest)
        origin = {"baseline": str(baseline), "baselineVersion": "1.1(12)", "validatedParent": str(parent),
            "parentVersion": "1.2(14)", "plannedVersion": VERSION, "copiedProductFiles": list(PRODUCTS),
            "parentAllProductHashes": {name: sha(read_regular(parent, name)) for name in PRODUCTS},
            "baselineFileManifestSHA256": sha(manifest)}
        for name in DOCS + SCRIPTS + TESTS:
            put(root, name, ("FICTIONAL support " + name + "\n").encode())
        put(root, "SOURCE_ORIGIN.json", json_bytes(origin))
        for name in REPORTS:
            put(root, name, b'{"fictional":true}\n')
        product_hashes = {name: sha(read_regular(root, name)) for name in PRODUCTS}
        metadata = {name: sha(read_regular(root, name)) for name in REQUIRED_METADATA}
        final = {"passed": True, "version": VERSION, "productHashes": product_hashes,
                 "maintenanceMetadataHashes": metadata}
        put(root, "INTEGRATION_FINAL.json", json_bytes(final))
        first = collect(root)
        require(len(products := json.loads(first["PRODUCT_DELTA.json"])["files"]) == 55, "full product fixture")
        require(b"\\ No newline at end of file\n" in first["maintenance-from-1.1-12.patch"], "missing newline marker")
        require(products["restored_webarchive/icon-180.png"]["binaryDifference"], "binary change metadata missing")
        checks.append("complete 55 product set and baseline49 source delta")
        checks.append("unterminated text patch and exact binary source metadata")
        require(archive_bytes(first) == archive_bytes(collect(root)), "nondeterministic archive")
        checks.append("deterministic archive and exact SHA256SUMS")
        for line in first["SHA256SUMS"].decode().splitlines():
            expected, name = line.split("  ", 1)
            require(sha(first[name]) == expected, "checksum mismatch")
        # Only exact allowlisted files are collected, irrespective of extras.
        for name in ["build/private.sqlite3", "baseline/old-context.zip", ".private-release/key.p8", "output/private.png", "records-actual-release-v3.json"]:
            put(root, name, b"FICTIONAL unshippable")
        require(collect(root) == first, "private extra selected")
        checks.append("private data cache images archives and dependencies excluded")
        bad_final = dict(final, passed=False)
        put(root, "INTEGRATION_FINAL.json", json_bytes(bad_final))
        expect_failure(lambda: collect(root))
        bad_final = dict(final, productHashes=dict(list(product_hashes.items())[:19]))
        put(root, "INTEGRATION_FINAL.json", json_bytes(bad_final))
        expect_failure(lambda: collect(root))
        put(root, "INTEGRATION_FINAL.json", json_bytes(final))
        checks.append("pending acceptance and 19-file subset refused")
        path = root / "restored_webarchive/app.js"
        saved = path.read_bytes()
        path.write_bytes(b"FICTIONAL tamper")
        expect_failure(lambda: collect(root))
        path.unlink()
        path.symlink_to(parent / "restored_webarchive/app.js")
        expect_failure(lambda: collect(root))
        path.unlink()
        path.write_bytes(saved)
        checks.append("source tamper and symbolic input refused")
        path.unlink()
        os.mkfifo(path)
        worker = "import importlib.util,pathlib,sys;s=importlib.util.spec_from_file_location('p',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.collect(pathlib.Path(sys.argv[2]))"
        fifo = subprocess.run([sys.executable, "-c", worker, str(Path(__file__).resolve()), str(root)], capture_output=True, timeout=3)
        require(fifo.returncode != 0, "FIFO accepted")
        path.unlink()
        path.write_bytes(saved)
        checks.append("FIFO source refuses within three seconds")
        before = (parent / "ios/App/App/FlightStore.swift").read_bytes()
        (parent / "ios/App/App/FlightStore.swift").write_bytes(b"FICTIONAL changed parent")
        expect_failure(lambda: collect(root))
        (parent / "ios/App/App/FlightStore.swift").write_bytes(before)
        before = (baseline / "ios/App/App/Info.plist").read_bytes()
        (baseline / "ios/App/App/Info.plist").write_bytes(b"FICTIONAL changed baseline")
        expect_failure(lambda: collect(root))
        (baseline / "ios/App/App/Info.plist").write_bytes(before)
        checks.append("preserved parent and formal baseline hashes required")
        bad_final = dict(final, maintenanceMetadataHashes=dict(metadata, **{"baseline/private.json": sha(b"x")}))
        put(root, "INTEGRATION_FINAL.json", json_bytes(bad_final))
        expect_failure(lambda: collect(root))
        put(root, "INTEGRATION_FINAL.json", json_bytes(final))
        checks.append("unlisted metadata paths refused")
        # A metadata entry cannot substitute for the authoritative product hash.
        before = (root / "restored_webarchive/app.js").read_bytes()
        put(root, "restored_webarchive/app.js", b"FICTIONAL substituted product")
        collision = dict(metadata, **{"restored_webarchive/app.js": sha(b"FICTIONAL substituted product")})
        put(root, "INTEGRATION_FINAL.json", json_bytes(dict(final, maintenanceMetadataHashes=collision)))
        expect_failure(lambda: collect(root))
        put(root, "restored_webarchive/app.js", before)
        put(root, "INTEGRATION_FINAL.json", json_bytes(final))
        checks.append("metadata cannot override authoritative product hashes")
        for name in [".", "/private/file", "../outside", "ios/../private", "ios//App", "ios\\App"]:
            expect_failure(lambda name=name: relative(name))
        checks.append("unsafe archive paths refused")
        result = package(root)
        arc = Path(result["archive"])
        require(sha(arc.read_bytes()) == result["sha256"], "written archive differs")
        with tarfile.open(arc, "r:gz") as packed:
            members = packed.getmembers()
            require(all(m.isfile() and m.uid == m.gid == m.mtime == 0 for m in members), "unsafe member metadata")
            for member in members:
                rel = PurePosixPath(member.name).relative_to(NAME).as_posix()
                require(packed.extractfile(member).read() == first[rel], "member differs")
        expect_failure(lambda: package(root))
        require(sha(arc.read_bytes()) == result["sha256"], "refusal changed existing archive")
        checks.append("exclusive output and regular archive readback")
    return {"passed": True, "fictionalOnly": True, "checks": checks}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-only", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    try:
        if args.self_test:
            result = self_test()
        elif args.check_only:
            files = collect(ROOT)
            result = {"passed": True, "readOnly": True, "version": VERSION, "productFiles": 55,
                "files": len(files), "archiveSHA256": sha(archive_bytes(files))}
        else:
            result = package(ROOT)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        print(json.dumps({"packaged": False, "error": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
