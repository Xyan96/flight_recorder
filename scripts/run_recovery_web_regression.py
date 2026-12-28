"""Run the maintenance web regressions and bind evidence to the 10 web files.

All fixtures are fictional; the old runtime is the immutable task-owned
integration baseline. Native Swift, physical devices and real backups are not
used by this runner. Native code needs its own independent Release evidence.
"""
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess


ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "build/maintenance/web-final"
OUT.mkdir(parents=True, exist_ok=True)


def now():
    return datetime.now(timezone.utc).isoformat()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def sources():
    return {
        str(path.relative_to(ROOT)): digest(path)
        for path in sorted((ROOT / "restored_webarchive").glob("*"))
        if path.is_file()
    }


env = dict(os.environ)
env.update({
    "PLAYWRIGHT_MODULE_PATH": env.get("PLAYWRIGHT_MODULE_PATH", str(Path.home() / '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs')),
    "PLAYWRIGHT_CHROMIUM_EXECUTABLE": env.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE", str(Path.home() / 'Library/Caches/ms-playwright/chromium_headless_shell-1223/chrome-headless-shell-mac-arm64/chrome-headless-shell')),
    "FLIGHT_TEST_NO_SCREENSHOTS": "1",
    "FLIGHT_WEB_ROOT": str(ROOT / "restored_webarchive"),
    "FLIGHT_APP_JS_PATH": str(ROOT / "restored_webarchive/app.js"),
})
for name in ["FLIGHT_TEST_PATTERN", "FLIGHT_COMPAT_TEST_PATTERN", "FLIGHT_COMPAT_BASELINE"]:
    env.pop(name, None)  # This command always runs the complete current suites.
cases = [
    ("storage", "scripts/test_storage_v2.mjs", "results.json", []),
    ("handwriting", "scripts/test_handwriting.mjs", "results.json", []),
    ("aspect", "scripts/test_handwriting_aspect.mjs", "results.json", []),
    ("buttons", "scripts/test_handwriting_buttons.mjs", "results.json", []),
    ("phrases", "scripts/test_quick_phrases.mjs", "results.json", []),
    ("legacy_api", "scripts/test_ipados15_compat.mjs", "summary.json", []),
    ("offline", "scripts/test_offline_storage_v2.mjs", "results.json", []),
    ("backup_review", "tests/storage-v2/backup-review-tests.mjs", "results.json", []),
    ("business-boundaries", "tests/recovery/BusinessBoundaryTests.mjs", "results.json", []),
    ("rescue-boundaries", "tests/recovery/RescueBoundaryTests.mjs", "results.json", []),
]
for name in ["review-flight-ui-races", "review-flight-import-uncertain", "review-flight-delete-uncertain", "review-ink-lock-fixed"]:
    cases.append((name, "tests/storage-v2/independent/" + name + ".mjs", "results.json", ["--expect-fixed"]))


def counts(value):
    if isinstance(value, list):
        return {"passed": sum(bool(item.get("passed")) for item in value), "total": len(value)}
    if isinstance(value, dict):
        if "passed" in value and "total" in value:
            return {key: value[key] for key in ["passed", "total"]}
        for key in ["tests", "results"]:
            if isinstance(value.get(key), list):
                return counts(value[key])
    return None


def run(case):
    name, script, report, args = case
    started, before, test_before = now(), sources(), digest(ROOT / script)
    directory = OUT / name
    directory.mkdir(parents=True, exist_ok=True)
    result_path = directory / report
    if result_path.exists():
        previous = directory / ("previous-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%f") + ".json")
        shutil.copy2(result_path, previous)
        result_path.unlink()  # A failed run must never inherit a prior report.
    task_env = dict(env)
    task_env["FLIGHT_TEST_SOURCE_DIR"] = str(ROOT / "restored_webarchive")
    task_env["FLIGHT_TEST_OUTPUT_DIR"] = str(directory)
    task_env["FLIGHT_TEST_PICTURES_DIR"] = str(directory / "pictures")
    task_env["FLIGHT_SW_TEST_OUTPUT"] = str(result_path)
    task_env["FLIGHT_REVIEW_RESULT"] = str(result_path)
    task_env["BACKUP_REVIEW_REPORT"] = str(result_path)
    error = None
    exit_code = None
    try:
        with (directory / "output.log").open("w") as log:
            process = subprocess.run(["node", script] + args, cwd=ROOT, env=task_env, stdout=log, stderr=subprocess.STDOUT, timeout=600)
        exit_code = process.returncode
    except (OSError, subprocess.TimeoutExpired) as exception:
        error = str(exception)
    after, test_after = sources(), digest(ROOT / script)
    result_counts = None
    if result_path.exists():
        try:
            result_counts = counts(json.loads(result_path.read_text()))
        except (OSError, ValueError) as exception:
            error = str(exception)
    canonical_report = result_path
    passed = exit_code == 0 and before == after and test_before == test_after and result_path.exists() and error is None
    if result_counts:
        passed = passed and result_counts["passed"] == result_counts["total"]
    return {
        "name": name, "startedUTC": started, "finishedUTC": now(),
        "command": ["node", script] + args, "exit": exit_code, "error": error,
        "sourceHashesBefore": before, "sourceHashesAfter": after,
        "sourceUnchangedDuringRun": before == after,
        "testSHA256Before": test_before, "testSHA256After": test_after,
        "testUnchangedDuringRun": test_before == test_after,
        "report": str(canonical_report.relative_to(ROOT)) if canonical_report.exists() else None,
        "reportSHA256": digest(canonical_report) if canonical_report.exists() else None,
        "counts": result_counts, "passed": passed,
        "runnerSHA256": digest(Path(__file__)), "reused": False,
    }


def can_reuse(result, case, current_sources):
    """Only reuse a passed observation whose exact inputs and output remain."""
    name, script, _report, args = case
    expected_command = ["node", script] + args
    if (result.get("name") != name or result.get("passed") is not True or result.get("exit") != 0
            or result.get("command") != expected_command
            or result.get("sourceHashesBefore") != current_sources
            or result.get("sourceHashesAfter") != current_sources
            or result.get("sourceUnchangedDuringRun") is not True
            or result.get("testUnchangedDuringRun") is not True):
        return False
    current_test = digest(ROOT / script)
    if result.get("testSHA256Before") != current_test or result.get("testSHA256After") != current_test:
        return False
    try:
        report = (ROOT / result["report"]).resolve()
        if not report.is_relative_to(OUT.resolve()) or not report.is_file():
            return False
        return digest(report) == result.get("reportSHA256")
    except (KeyError, OSError, TypeError):
        return False


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--retry-failed", action="store_true", help="Reuse only exact verified passed evidence; rerun failed or changed inputs")
arguments = parser.parse_args()
started = now()
prior = None
prior_path = None
prior_sha256 = None
if (OUT / "provenance-results.json").exists():
    prior_path = OUT / ("previous-provenance-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%f") + ".json")
    shutil.copy2(OUT / "provenance-results.json", prior_path)
    prior_sha256 = digest(prior_path)
    if arguments.retry_failed:
        prior = json.loads(prior_path.read_text())
elif arguments.retry_failed:
    parser.error("--retry-failed requires an existing provenance-results.json")
results = []
scheduled = []
current_sources = sources()
previous_by_name = {result["name"]: result for result in prior.get("tests", [])} if prior else {}
for case in cases:
    previous = previous_by_name.get(case[0])
    if previous and can_reuse(previous, case, current_sources):
        reused = dict(previous)
        reused["runnerSHA256"] = previous.get("runnerSHA256", prior["runnerSHA256"])
        reused["reused"] = True
        reused["reuseVerifiedAtUTC"] = now()
        reused["reusedFrom"] = {"report": str(prior_path.relative_to(ROOT)), "sha256": prior_sha256}
        results.append(reused)
        print("REUSE " + case[0] + " " + str(reused["counts"]), flush=True)
    else:
        scheduled.append(case)
with ThreadPoolExecutor(max_workers=max(1, min(3, int(env.get("FLIGHT_WEB_TEST_WORKERS", "2"))))) as pool:
    for future in as_completed([pool.submit(run, case) for case in scheduled]):
        result = future.result()
        results.append(result)
        (OUT / "progress.json").write_text(json.dumps(results, indent=2) + "\n")
        print(("PASS " if result["passed"] else "FAIL ") + result["name"] + " " + str(result["counts"]), flush=True)
final = sources()
cases_by_name = {case[0]: case for case in cases}
final_input_checks = {result["name"]: can_reuse(result, cases_by_name[result["name"]], final) for result in results}
report = {
    "startedUTC": started, "finishedUTC": now(), "userDataUsed": False,
    "physicalDeviceOperations": False, "nativeCodeExercised": False,
    "sourceScope": "all files in restored_webarchive; actual web code with fictional fixtures",
    "runnerSHA256": digest(Path(__file__)), "finalSourceHashes": final,
    "tests": sorted(results, key=lambda result: result["name"]),
    "allRunsAgainstFinalSource": all(result["sourceHashesAfter"] == final for result in results),
    "productionWebFileCount": len(final),
    "finalInputVerification": final_input_checks,
    "allEvidenceInputsStillCurrent": all(final_input_checks.values()),
    "retryFailed": arguments.retry_failed,
    "reusedSuites": sorted(result["name"] for result in results if result["reused"]),
    "executedSuites": sorted(result["name"] for result in results if not result["reused"]),
    "priorProvenance": {"report": str(prior_path.relative_to(ROOT)), "sha256": prior_sha256} if prior else None,
}
report["passed"] = report["allRunsAgainstFinalSource"] and report["allEvidenceInputsStillCurrent"] and all(result["passed"] for result in results)
(OUT / "provenance-results.json").write_text(json.dumps(report, indent=2) + "\n")
raise SystemExit(0 if report["passed"] else 1)
