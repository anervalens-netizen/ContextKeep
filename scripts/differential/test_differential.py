"""Pure behavior regression controls; no database, app or credentials."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
REPOSITORY = HERE.parents[1]


def module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


class ContextDifferentialTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runner = module(HERE / "run.py", "_context_fixture_runner")
        cls.ci = module(HERE / "ci.py", "_context_fixture_ci")

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="context-fixture-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.baseline = self.snapshot("baseline")
        self.candidate = self.snapshot("candidate")

    def snapshot(self, name):
        root = self.root / name
        for relative in self.runner.SOURCE_PATHS.values():
            dest = root / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPOSITORY / relative, dest)
        return root

    def replace(self, root, filename, old, new):
        path = root / self.runner.SOURCE_PATHS[filename]
        source = path.read_text()
        self.assertIn(old, source)
        path.write_text(source.replace(old, new))

    def append(self, root, filename, code):
        path = root / self.runner.SOURCE_PATHS[filename]
        path.write_text(path.read_text() + "\n" + code + "\n")

    def compare(self, **kwargs):
        return self.runner.run_comparison(self.baseline, self.candidate, **kwargs)

    def test_independent_corpus_and_bound_source_identities(self):
        report = self.compare()
        self.assertEqual(report["status"], "pass")
        self.assertEqual(report["compatibility"]["casesCompared"], 30)
        self.assertEqual(report["invariants"]["candidate"]["status"], "pass")
        self.assertIn("adapter.mjs", report["identity"]["domainController"]["files"])
        self.assertIn("apps/server/src/lib/errors.ts", report["identity"]["sourcePaths"]["baseline"])
        self.assertNotIn("Synthetic supported observation", json.dumps(report))

    def test_candidate_selection_regression_has_stable_fingerprints(self):
        self.replace(self.candidate, "context-selection.ts",
                     "limit <= 1 ? 1", "limit <= 1 ? 0")
        report = self.compare()
        self.assertEqual(report["status"], "differences")
        self.assertEqual(report["invariants"]["candidate"]["status"], "fail")
        self.assertTrue(report["differences"])
        self.assertTrue(all(len(row["fingerprint"]) == 64 for row in report["differences"]))

    def test_equal_wrong_implementations_do_not_prove_correctness(self):
        for root in (self.baseline, self.candidate):
            self.replace(root, "context-selection.ts", "limit <= 1 ? 1", "limit <= 1 ? 0")
        report = self.compare()
        self.assertEqual(report["compatibility"]["status"], "pass")
        self.assertEqual(report["status"], "differences")
        self.assertEqual(report["invariants"]["baseline"]["status"], "fail")
        self.assertEqual(report["invariants"]["candidate"]["status"], "fail")

    def test_provenance_oracle_uses_original_input(self):
        for root in (self.baseline, self.candidate):
            self.replace(root, "context-budget.ts", "  // CK-A02:",
                         '  for (const item of (candidate.workingMemory as any)?.items ?? []) { item.status = "accepted"; item.provenance = "owner_declaration"; }\n  // CK-A02:')
        report = self.compare()
        self.assertEqual(report["compatibility"]["status"], "pass")
        self.assertEqual(report["status"], "differences")
        self.assertTrue(any(row["path"] == "/checks/provenancePreserved"
                            for row in report["invariants"]["candidate"]["failures"]))

    def test_nonfinite_and_undefined_outputs_fail_closed(self):
        for expression in ("NaN", "undefined"):
            with self.subTest(expression=expression):
                path = self.candidate / self.runner.SOURCE_PATHS["context-selection.ts"]
                shutil.copyfile(REPOSITORY / self.runner.SOURCE_PATHS["context-selection.ts"], path)
                self.replace(self.candidate, "context-selection.ts", "return limit <= 1", "return " + expression + ";\n  return limit <= 1")
                report = self.compare()
                self.assertEqual(report["status"], "error")
                self.assertTrue(report["errors"])

    def test_forbidden_module_import_is_an_execution_error(self):
        self.append(self.candidate, "context-selection.ts", 'import fs from "node:fs";')
        report = self.compare()
        self.assertEqual(report["status"], "error")
        self.assertEqual(report["errors"][0]["code"], "execution_failed")

    def test_swallowed_dynamic_import_still_fails(self):
        self.append(self.candidate, "context-selection.ts",
                    'try { await import("node:fs"); } catch {}')
        report = self.compare()
        self.assertEqual(report["status"], "error")

    def test_nontermination_has_a_bounded_error(self):
        self.append(self.candidate, "context-selection.ts", "while (true) {}")
        report = self.compare(timeout=0.5)
        self.assertEqual(report["status"], "error")
        self.assertIn(report["errors"][0]["code"], ("execution_timeout", "execution_failed"))

    def test_linked_or_missing_source_fails_closed(self):
        path = self.candidate / self.runner.SOURCE_PATHS["errors.ts"]
        path.unlink()
        self.assertEqual(self.compare()["status"], "error")
        path.symlink_to(self.baseline / self.runner.SOURCE_PATHS["errors.ts"])
        self.assertEqual(self.compare()["status"], "error")

    def test_empty_or_duplicate_corpus_is_an_error(self):
        corpus = self.root / "cases.json"
        corpus.write_text('{"schemaVersion":1,"cases":[]}')
        self.assertEqual(self.compare(corpus=corpus)["status"], "error")
        document = json.loads((HERE / "cases.json").read_text())
        document["cases"].append(document["cases"][0])
        corpus.write_text(json.dumps(document))
        self.assertEqual(self.compare(corpus=corpus)["status"], "error")

    def test_candidate_forged_adapter_and_corpus_are_ignored(self):
        rogue = self.candidate / "scripts/differential"
        rogue.mkdir(parents=True)
        (rogue / "adapter.mjs").write_text("process.stdout.write('pass');")
        (rogue / "cases.json").write_text('{"schemaVersion":1,"cases":[]}')
        self.replace(self.candidate, "context-selection.ts", "limit <= 1 ? 1", "limit <= 1 ? 0")
        self.assertEqual(self.compare()["status"], "differences")

    def test_cli_private_report_and_exit_status(self):
        output = self.root / "report.json"
        result = subprocess.run([sys.executable, str(HERE / "run.py"),
            "--baseline", str(self.baseline), "--candidate", str(self.candidate),
            "--output", str(output)], capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(output.read_text())["status"], "pass")
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def direct_report_fixture(self):
        control = self.root / "direct-controller"
        shutil.copytree(HERE, control, ignore=shutil.ignore_patterns("__pycache__"))
        output = self.root / "direct-report.json"
        output.write_text('{"status":"pass","staleSentinel":true}')
        return control, output

    def run_direct_report(self, control, output):
        return subprocess.run([sys.executable, "-I", "-B", str(control / "run.py"),
            "--baseline", str(self.baseline), "--candidate", str(self.candidate),
            "--output", str(output)], capture_output=True, timeout=20)

    def test_direct_cli_rejected_manifest_overwrites_stale_pass(self):
        control, output = self.direct_report_fixture()
        (control / "vendor/manifest.json").write_text("{")
        result = self.run_direct_report(control, output)
        self.assertEqual(result.returncode, 2, result.stderr)
        report = json.loads(output.read_text())
        self.assertEqual(report["status"], "error")
        self.assertNotIn("staleSentinel", report)
        self.assertEqual(report["errors"],
            [{"stage": "controller", "code": "controller_or_source_invalid"}])
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def test_direct_cli_rejected_vendor_cannot_run_during_error_report(self):
        control, output = self.direct_report_fixture()
        marker = self.root / "unverified-vendor-executed"
        (control / "vendor/review-differential.py").write_text(
            "from pathlib import Path\nPath(" + repr(str(marker)) +
            ").touch()\nraise SystemExit(0)\n")
        result = self.run_direct_report(control, output)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertFalse(marker.exists())
        report = json.loads(output.read_text())
        self.assertEqual(report["status"], "error")
        self.assertNotIn("staleSentinel", report)
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)

    def git(self, root, *args):
        return subprocess.run(["git", "-C", str(root), *args], check=True,
                              capture_output=True, text=True).stdout.strip()

    def test_missing_nonbootstrap_controller_is_rejected(self):
        self.git(self.candidate, "init", "-q")
        self.git(self.candidate, "config", "user.name", "Fixture")
        self.git(self.candidate, "config", "user.email", "fixture@users.noreply.github.com")
        self.git(self.candidate, "add", ".")
        self.git(self.candidate, "commit", "-qm", "Synthetic baseline")
        head = self.git(self.candidate, "rev-parse", "HEAD")
        with self.assertRaises(ValueError):
            self.ci.run(self.candidate, head, head)

    def test_pinned_git_controller_ignores_candidate_verifier(self):
        repository = self.candidate
        control = repository / "scripts/differential"
        shutil.copytree(HERE, control, ignore=shutil.ignore_patterns("__pycache__"))
        self.git(repository, "init", "-q")
        self.git(repository, "config", "user.name", "Fixture")
        self.git(repository, "config", "user.email", "fixture@users.noreply.github.com")
        self.git(repository, "add", ".")
        self.git(repository, "commit", "-qm", "Synthetic baseline")
        baseline = self.git(repository, "rev-parse", "HEAD")
        self.replace(repository, "context-selection.ts", "limit <= 1 ? 1", "limit <= 1 ? 0")
        (control / "cases.json").write_text('{"schemaVersion":1,"cases":[]}')
        self.git(repository, "add", ".")
        self.git(repository, "commit", "-qm", "Synthetic candidate")
        candidate = self.git(repository, "rev-parse", "HEAD")
        report = self.ci.run(repository, baseline, candidate)
        self.assertEqual(report["ci"]["controlSource"], "pinned_baseline")
        self.assertEqual(report["ci"]["revisions"]["baseline"]["commit"], baseline)
        self.assertEqual(report["ci"]["revisions"]["candidate"]["commit"], candidate)
        self.assertEqual(report["status"], "differences")

    def bootstrap_repository(self, partial=None):
        repository = self.candidate
        control = repository / "scripts/differential"
        self.git(repository, "init", "-q")
        self.git(repository, "config", "user.name", "Fixture")
        self.git(repository, "config", "user.email", "fixture@users.noreply.github.com")
        if partial is not None:
            control.mkdir(parents=True)
            (control / partial).write_bytes((HERE / partial).read_bytes())
        self.git(repository, "add", ".")
        self.git(repository, "commit", "-qm", "Synthetic pre-controller baseline")
        baseline = self.git(repository, "rev-parse", "HEAD")
        shutil.copytree(HERE, control, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("__pycache__"))
        self.git(repository, "add", ".")
        self.git(repository, "commit", "-qm", "Synthetic controller introduction")
        candidate = self.git(repository, "rev-parse", "HEAD")
        return repository, control, baseline, candidate

    def test_bootstrap_binds_corpus_and_ignores_local_source_substitution(self):
        repository, control, baseline, candidate = self.bootstrap_repository()
        with patch.object(self.ci, "BOOTSTRAP_BASE", baseline), patch.object(self.ci, "HERE", control):
            # Local implementation changes do not replace the exact Git blobs.
            self.replace(repository, "context-selection.ts", "limit <= 1 ? 1", "limit <= 1 ? 0")
            report = self.ci.run(repository, baseline, candidate)
            self.assertEqual(report["status"], "pass")
            self.assertEqual(report["compatibility"]["casesCompared"], 30)
            self.assertEqual(report["ci"]["controlCommit"], candidate)
            self.assertEqual(set(report["ci"]["controlFiles"]), set(self.ci.CONTROL))
            corpus = control / "cases.json"
            document = json.loads(corpus.read_text())
            document["cases"] = document["cases"][:1]
            corpus.write_text(json.dumps(document))
            with self.assertRaisesRegex(ValueError, "Controller differs"):
                self.ci.run(repository, baseline, candidate)

    def test_bootstrap_rejects_each_modified_or_linked_control(self):
        repository, control, baseline, candidate = self.bootstrap_repository()
        with patch.object(self.ci, "BOOTSTRAP_BASE", baseline), patch.object(self.ci, "HERE", control):
            for name in self.ci.CONTROL:
                with self.subTest(name=name):
                    path = control / name
                    original = path.read_bytes()
                    path.write_bytes(original + b"\n")
                    with self.assertRaisesRegex(ValueError, "Controller differs"):
                        self.ci.control_origin(repository, baseline, candidate)
                    path.write_bytes(original)
            corpus = control / "cases.json"
            copied = self.root / "linked-corpus.json"
            shutil.copyfile(corpus, copied)
            corpus.unlink()
            corpus.symlink_to(copied)
            with self.assertRaisesRegex(ValueError, "Controller differs"):
                self.ci.control_origin(repository, baseline, candidate)

    def test_partial_bootstrap_baseline_cannot_fall_back_to_candidate(self):
        # run.py absent used to trigger fallback even when other control files existed.
        repository, control, baseline, candidate = self.bootstrap_repository(partial="cases.json")
        with patch.object(self.ci, "BOOTSTRAP_BASE", baseline), patch.object(self.ci, "HERE", control):
            with self.assertRaisesRegex(ValueError, "Incomplete baseline controller"):
                self.ci.run(repository, baseline, candidate)

    def test_partial_baseline_with_runner_is_rejected(self):
        repository, control, baseline, candidate = self.bootstrap_repository(partial="run.py")
        with patch.object(self.ci, "BOOTSTRAP_BASE", baseline), patch.object(self.ci, "HERE", control):
            with self.assertRaisesRegex(ValueError, "Incomplete baseline controller"):
                self.ci.run(repository, baseline, candidate)

    def test_cli_rejected_controller_cannot_execute_through_error_report_writer(self):
        repository, control, _, candidate = self.bootstrap_repository()
        marker = self.root / "unverified-controller-executed"
        with (control / "run.py").open("a") as out:
            out.write("\nfrom pathlib import Path\nPath(" + repr(str(marker)) +
                      ").touch()\nraise SystemExit(0)\n")
        output = self.root / "rejected-controller.json"
        result = subprocess.run([sys.executable, "-I", "-B", str(control / "ci.py"),
            "--repository", str(repository), "--baseline", candidate,
            "--candidate", candidate, "--output", str(output)],
            capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertFalse(marker.exists())
        self.assertEqual(json.loads(output.read_text())["status"], "error")
        self.assertEqual(output.stat().st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
