#!/usr/bin/env python3
"""Compare pure ContextKeep selection, packing and provenance on synthetic input."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
UPSTREAM = "b72a41e148992bd831b49b2fe2305e8c29df4dcd"
SOURCE_PATHS = {
    "context-selection.ts": "apps/server/src/services/context-selection.ts",
    "context-packing.ts": "apps/server/src/services/context-packing.ts",
    "context-budget.ts": "apps/server/src/services/context-budget.ts",
    "evidence-read-defaults.ts": "apps/server/src/services/evidence-read-defaults.ts",
    "errors.ts": "apps/server/src/lib/errors.ts",
}
CONTROL_FILES = ("run.py", "adapter.py", "adapter.mjs", "ci.py", "vendor/manifest.json",
                 "vendor/review-differential.py", "vendor/review_differential_adapter.py")
MAX_SOURCE_BYTES = 2 * 1024 * 1024


def controller_hashes():
    result = {}
    for name in CONTROL_FILES:
        path = HERE / name
        if path.is_symlink() or not path.is_file():
            raise ValueError("Controller files must be regular")
        result[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result


def runtime():
    node = shutil.which("node")
    if not node:
        raise ValueError("Node unavailable")
    node = str(Path(node).resolve(strict=True))
    environment = {"PATH": str(Path(node).parent) + os.pathsep + os.defpath,
                   "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}
    version = subprocess.run([node, "--version"], check=True, capture_output=True,
                             timeout=5, env=environment).stdout.decode().strip()
    if not version.startswith("v24."):
        raise ValueError("Node 24 required")
    return node, version, environment


def load_runner():
    manifest = json.loads((HERE / "vendor/manifest.json").read_text())
    if (manifest.get("commit") != UPSTREAM
            or manifest.get("repository") != "anervalens-netizen/astancu-website"
            or set(manifest.get("files", {})) != {"review-differential.py", "review_differential_adapter.py"}):
        raise ValueError("Unknown shared runner")
    for name, identity in manifest["files"].items():
        if hashlib.sha256((HERE / "vendor" / name).read_bytes()).hexdigest() != identity["sha256"]:
            raise ValueError("Shared runner hash mismatch")
    spec = importlib.util.spec_from_file_location("_context_shared_differential", HERE / "vendor/review-differential.py")
    shared = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(shared)
    shared.IMPLEMENTATION_FILES = tuple(SOURCE_PATHS)
    shared.ADAPTER = HERE / "adapter.py"
    _, _, environment = runtime()
    shared.MINIMAL_ENV = environment
    return shared


def read_sources(root, destination=None):
    root = Path(root).resolve(strict=True)
    hashes = {}
    for name, relative in SOURCE_PATHS.items():
        path = root
        for part in Path(relative).parts:
            path = path / part
            if path.is_symlink():
                raise ValueError("Linked source path")
        if not path.is_file() or path.stat().st_size > MAX_SOURCE_BYTES:
            raise ValueError("Invalid source file")
        raw = path.read_bytes()
        if len(raw) > MAX_SOURCE_BYTES:
            raise ValueError("Source too large")
        hashes[relative] = hashlib.sha256(raw).hexdigest()
        if destination is not None:
            (destination / name).write_bytes(raw)
    return hashes


def run_comparison(baseline, candidate, corpus=None, *, timeout=20):
    report = {"schemaVersion": 1, "status": "error", "scope": "contextkeep-pure-fixture-replay",
              "errors": [], "identity": {}}
    try:
        hashes = controller_hashes()
        _, node_version, _ = runtime()
        shared = load_runner()
        with tempfile.TemporaryDirectory(prefix="context-differential-") as temporary:
            snapshots, sources = {}, {}
            for side, root in (("baseline", baseline), ("candidate", candidate)):
                folder = Path(temporary) / side
                folder.mkdir()
                sources[side] = read_sources(root, folder)
                snapshots[side] = folder
            report = shared.run_comparison(snapshots["baseline"], snapshots["candidate"],
                                           corpus or HERE / "cases.json", timeout=timeout)
        report["scope"] = "contextkeep-pure-fixture-replay"
        report["identity"]["domainController"] = {
            "files": hashes, "upstreamCommit": UPSTREAM, "nodeVersion": node_version}
        report["identity"]["sourcePaths"] = sources
        for side, root in (("baseline", baseline), ("candidate", candidate)):
            if read_sources(root) != sources[side]:
                report["status"] = "error"
                report["errors"].append({"stage": side, "code": "source_changed_during_run"})
        if controller_hashes() != hashes:
            report["status"] = "error"
            report["errors"].append({"stage": "controller", "code": "controller_changed_during_run"})
    except (OSError, ValueError, TypeError, KeyError, json.JSONDecodeError, subprocess.SubprocessError):
        report["status"] = "error"
        report["errors"].append({"stage": "controller", "code": "controller_or_source_invalid"})
    return report


def write_report(path, text):
    # Error reports must not import a runner that validation already refused.
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                     prefix=".context-pure-report-", delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(text)
            file.flush()
            os.fsync(file.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    try:
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", required=True)
    parser.add_argument("--candidate", required=True)
    parser.add_argument("--corpus", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--timeout", type=float, default=20)
    args = parser.parse_args()
    report = run_comparison(args.baseline, args.candidate, args.corpus, timeout=args.timeout)
    encoded = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    try:
        if args.output:
            write_report(args.output, encoded)
        else:
            print(encoded, end="")
    except (OSError, ValueError, subprocess.SubprocessError):
        return 2
    return {"pass": 0, "differences": 1}.get(report["status"], 2)


if __name__ == "__main__":
    raise SystemExit(main())
