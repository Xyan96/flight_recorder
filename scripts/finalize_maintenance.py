"""Bind accepted maintenance source, inherited evidence and fresh checks."""
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path

from package_maintenance import PRODUCTS, DOCS, SCRIPTS, TESTS, REPORTS, read_regular
from verify_maintenance import dependency_graph

ROOT = Path(__file__).resolve().parents[1]


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read(name):
    return json.loads(read_regular(ROOT, name))


def current_hashes(names):
    return {name: hashlib.sha256(read_regular(ROOT, name)).hexdigest() for name in names}


origin = read("SOURCE_ORIGIN.json")
assert set(PRODUCTS) == set(origin["copiedProductFiles"]) == set(origin["parentAllProductHashes"]) and len(PRODUCTS) == 55
product = current_hashes(PRODUCTS)
parent = Path(origin["validatedParent"])
assert all(sha(parent / name) == value for name, value in origin["parentAllProductHashes"].items())
baseline = Path(origin["baseline"])
base_manifest = json.loads(Path(origin["baselineFileManifest"]).read_text())
assert len(base_manifest) == 68
assert all(sha(baseline / name) == (value["sha256"] if isinstance(value, dict) else value) for name, value in base_manifest.items())
assert sha(ROOT.parent / "flight-recorder-recovery-delivery.tar.gz") == origin["parentRecoveryDeliverySHA256"]
assert sha(ROOT.parent / "flight-recorder-integration.tar.gz") == "37dfc0bfc0b25f2fe9c0015e3b443048d42e08e487d1307fedc7b640ea6b0b7a"

native = {name: value for name, value in product.items() if name.endswith(".swift")}
assert native and set(native) == {name for name in origin["parentAllProductHashes"] if name.endswith(".swift")}
assert all(value == origin["parentAllProductHashes"][name] for name, value in native.items())
for name in ["restored_webarchive/storage.js", "restored_webarchive/handwriting.js", "scripts/inspect_rescue.py", "tests/recovery/test_inspect_rescue.py"]:
    assert sha(ROOT / name) == sha(parent / name)
assert dependency_graph(read("package-lock.json")) == dependency_graph(json.loads((baseline / "package-lock.json").read_text()))
assert not (ROOT / "node_modules").is_symlink()

web = read("build/maintenance/web-final/provenance-results.json")
assert web["passed"] and web["allRunsAgainstFinalSource"] and web["allEvidenceInputsStillCurrent"]
assert all(sha(ROOT / name) == value for name, value in web["finalSourceHashes"].items())
assert len(web["tests"]) == 14 and all(test["passed"] for test in web["tests"])
for test in web["tests"]:
    assert sha(ROOT / test["report"]) == test["reportSHA256"]
    assert all(sha(ROOT / name) == value for name, value in test["sourceHashesAfter"].items())
cases = sum(test["counts"]["total"] for test in web["tests"] if test.get("counts"))
assert cases == 232
sw = read("build/integration/sw-boundaries/results.json")
negative = read("build/integration/sw-v14-negative-final/results.json")
assert sw["passed"] == sw["total"] == 5 and sw["sourceUnchanged"]
assert negative["passed"] == 0 and negative["total"] == 5 and negative["sourceUnchanged"]
for report, source in [(sw, ROOT), (negative, parent)]:
    assert all(sha(source / "restored_webarchive" / name) == value for name, value in report["sourceAfter"].items())

release = read("build/maintenance/release/final-release-verification.json")
post = read("build/maintenance/release/post-smoke-verification.json")
smoke = read("build/maintenance/native-smoke/summary.json")
assert release["passed"] and release["productSourceStable"] and release["nativeBytesMatchValidated14"]
assert release["sourceHashesBefore"] == release["sourceHashesAfter"] == post["sourceHashes"] == product
assert post["passed"] and post["nativeSmokeSHA256"] == sha(ROOT / "build/maintenance/native-smoke/summary.json")
assert post["releaseVerificationSHA256"] == sha(ROOT / "build/maintenance/release/final-release-verification.json")
assert smoke["passed"] and smoke["sourceStable"] and smoke["actualReleaseSmokeCases"] == 1
assert smoke["sourceHashesBefore"] == smoke["sourceHashesAfter"] == product
assert smoke["textAndInkAfterColdRestart"] and smoke["actualUI"]["installedMatchesOriginalReleaseUUID"] and smoke["actualUI"]["webResourcesMatchOriginalRelease"]
assert smoke["forcedNetworkDisconnectionPerformed"] is False
for name, value in post["finalToolHashes"].items():
    assert sha(ROOT / name) == value
for build in release["builds"].values():
    app = Path(build["path"])
    assert app.resolve().is_relative_to((ROOT / "build").resolve())
    assert build["version"] == "1.2" and build["build"] == "15" and build["minimumOSVersion"] == "15.0" and build["unsigned"]
    assert sha(app / "App") == build["executableSHA256"]
    for name, value in build["webResources"].items():
        assert sha(app / "public" / name) == value == sha(ROOT / "restored_webarchive" / name) == sha(ROOT / "ios/App/App/public" / name)

pack_review = read("build/maintenance/package-self-test.json")
assert pack_review["exitCode"] == 0 and pack_review["sourceUnchanged"] and json.loads(pack_review["stdout"])["passed"]
assert pack_review["sourceSHA256After"] == sha(ROOT / "scripts/package_maintenance.py")
helper_review = read("build/maintenance/verify-tool-review.json")
assert helper_review["passed"] and helper_review["testsPassed"] == helper_review["testsTotal"] == 10
assert helper_review["sourceUnchangedDuringRun"]
assert helper_review["sourceHashesBefore"] == helper_review["sourceHashesAfter"]
assert all(sha(ROOT / name) == value for name, value in helper_review["sourceHashesAfter"].items())

origin["status"] = "accepted_independent_maintenance_source"
origin["acceptedVersion"] = "1.2(15)"
origin["nativeSourceUnchangedFrom14"] = True
(ROOT / "SOURCE_ORIGIN.json").write_text(json.dumps(origin, indent=2, ensure_ascii=False) + "\n")
metadata = current_hashes(DOCS + SCRIPTS + TESTS)
evidence = current_hashes(REPORTS)
result = {
    "passed": True, "version": "1.2(15)", "generatedUTC": datetime.now(timezone.utc).isoformat(),
    "maintenanceRoot": str(ROOT), "project": str(ROOT / "ios/App/App.xcodeproj"),
    "formalBaselineVersion": "1.1(12)", "preservedValidatedParentVersion": "1.2(14)",
    "productHashes": product, "maintenanceMetadataHashes": metadata, "evidenceHashes": evidence,
    "npmDependencyGraphSHA256": dependency_graph(read("package-lock.json")),
    "counts": {"productFiles": 55, "baselineFilesVerified": 68, "webCases": 232,
               "independentWebGroups": 4, "serviceWorkerPositiveCases": 5,
               "expectedOld14Failures": 5, "actual15ReleaseSmokeCases": 1},
    "nativeSwiftFilesUnchangedFrom14": native,
    "reusedEvidence": {"native77": "unchanged full native Swift set", "inspector30": "unchanged inspector/recovery/export sources",
                       "actual14UI9AndLarge1": "unchanged persistence, handwriting and backup behavior; not rerun or claimed as version15 UI"},
    "webExecutedSuites": web["executedSuites"], "webReusedVerifiedSuites": web["reusedSuites"],
    "boundedAuditComplete": True, "oldGitLineChosen": False, "oldGitWritten": False,
    "physicalDeviceOperated": False, "deployed": False, "published": False,
    "limitations": ["Physical iPadOS26.3/Pencil/real OS termination and memory pressure unverified",
                    "No forced host network disconnection or direct live native SW registry inspection",
                    "Historical unscoped asset caches deliberately retained where ownership cannot be established",
                    "Old repository history integration was not selected or performed"],
}
(ROOT / "INTEGRATION_FINAL.json").write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n")
print(json.dumps({"passed": True, "version": result["version"], "productFiles": len(product), "metadataFiles": len(metadata), "evidenceFiles": len(evidence), "counts": result["counts"]}))
