"""Read-only source/lock verification. Never build, sign, install or publish."""
import hashlib
import json
from pathlib import Path
import re
import sys
from package_maintenance import PRODUCTS, REQUIRED_METADATA, ALLOWED, hashes, read_regular

ROOT = Path(__file__).resolve().parents[1]


def dependency_graph(lock):
    # npm package identity changes do not upgrade any installed dependency.
    value = json.loads(json.dumps(lock))
    value.pop("version", None)
    value.get("packages", {}).get("", {}).pop("version", None)
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def verify():
    final = json.loads(read_regular(ROOT, "INTEGRATION_FINAL.json"))
    if final.get("passed") is not True or final.get("version") != "1.2(15)":
        raise ValueError("Final integration record is not accepted")
    products = hashes(final.get("productHashes"), "product hashes")
    metadata = hashes(final.get("maintenanceMetadataHashes"), "metadata hashes")
    origin = json.loads(read_regular(ROOT, "SOURCE_ORIGIN.json"))
    if len(PRODUCTS) != 55 or set(products) != set(PRODUCTS) or set(products) != set(origin.get("copiedProductFiles", [])) or set(products) != set(origin.get("parentAllProductHashes", {})):
        raise ValueError("Expected complete 55-file product set")
    if not REQUIRED_METADATA <= set(metadata) or not set(metadata) <= ALLOWED or set(metadata) & set(PRODUCTS):
        raise ValueError("Missing required or unlisted maintenance metadata")
    files = {name: read_regular(ROOT, name) for name in set(products) | set(metadata)}
    for group in ["productHashes", "maintenanceMetadataHashes"]:
        for name, expected in final[group].items():
            if hashlib.sha256(files[name]).hexdigest() != expected:
                raise ValueError("Source differs from final record: " + name)
    for name in products:
        if name.startswith("restored_webarchive/") and files[name] != files["ios/App/App/public/" + Path(name).name]:
            raise ValueError("Web source/public mismatch: " + name)
    config = files["ios/App/App.xcodeproj/project.pbxproj"].decode()
    if set(re.findall(r"MARKETING_VERSION\s*=\s*([^;]+);", config)) != {"1.2"} or set(re.findall(r"CURRENT_PROJECT_VERSION\s*=\s*([^;]+);", config)) != {"15"}:
        raise ValueError("Unexpected native version")
    package = json.loads(files["package.json"])
    lock = json.loads(files["package-lock.json"])
    if package["version"] != "1.2.15" or lock["version"] != package["version"]:
        raise ValueError("Unexpected npm identity")
    if dependency_graph(lock) != final["npmDependencyGraphSHA256"]:
        raise ValueError("Dependency graph changed")
    if (ROOT / "node_modules").is_symlink():
        raise ValueError("Shared node_modules link is unsafe for maintenance")
    for name in ["@capacitor/core", "@capacitor/ios", "@capacitor/cli"]:
        expected = lock["packages"]["node_modules/" + name]["version"]
        installed = ROOT / "node_modules" / name / "package.json"
        if installed.exists() and json.loads(read_regular(ROOT, "node_modules/" + name + "/package.json"))["version"] != expected:
            raise ValueError("Installed dependency differs from lock: " + name)
    return {"passed": True, "readOnly": True, "version": final["version"],
            "sourceRoot": str(ROOT), "productFilesVerified": len(final["productHashes"]),
            "metadataFilesVerified": len(final["maintenanceMetadataHashes"]),
            "sharedDependencyLink": False, "deployed": False,
            "hashesEstablishConsistencyNotPublisherAuthenticity": True}


if __name__ == "__main__":
    try:
        print(json.dumps(verify(), ensure_ascii=False, indent=2))
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(json.dumps({"passed": False, "readOnly": True, "error": str(error)}, ensure_ascii=False))
        sys.exit(2)
