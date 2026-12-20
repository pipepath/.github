"""Shared CI tools check: repos use the actions of pipepath/.github, not their own copies (spec 2026-12-20 §6.2)."""

import os
import re
from pathlib import Path

from standards import ci

# Phase switch: False reports findings as warnings, True as failures.
SHARED_TOOLS_REQUIRED = False

EXEMPT_NAMES = (".github",)  # uses its actions locally
LOCAL_COPIES = ("scripts/ci/dependency-age.ts", "scripts/ci/coverage-ratchet.ts")
# Lockfiles the dependency-age action reads; a later change adds go.sum.
DEPENDENCY_LOCKFILES = ("pnpm-lock.yaml", "package-lock.json")
AGE_JOB = "dependency-age"
AGE_ACTION = "pipepath/.github/actions/dependency-age"
ACTION_REF = re.compile(r"^pipepath/\.github/actions/([\w.-]+)@(\S+)$")
CENTRAL_SHA = re.compile(r"@([0-9a-f]{40})$")


def _workflows(root, report):
    wf_dir = root / ".github/workflows"
    if not wf_dir.is_dir():
        return
    for path in sorted(p for p in wf_dir.iterdir() if p.suffix in (".yml", ".yaml") and not p.is_dir()):
        rel = path.relative_to(root).as_posix()
        text = ci._read(path, rel, "shared-tools", report)
        if text is not None:
            yield path.name, rel, ci.parse_workflow(text)


def _central_sha(root, report):
    """The SHA pinned for the central workflow in standards.yml, or None when it has no conforming pin."""
    for name, _, wf in _workflows(root, report):
        if name != "standards.yml":
            continue
        for job in wf["jobs"].values():
            ref = ci.strip_comment(job["job_uses"] or "").strip()
            if ci.CENTRAL_WORKFLOW.match(ref) and not ci._pin_problem(job["job_uses"]):
                return CENTRAL_SHA.search(ref).group(1)
    return None


def _age_job_ok(wf):
    job = wf["jobs"].get(AGE_JOB)
    if job is None or job["unparsed"]:
        return False
    for ref in job["uses"]:
        base = ci.unquote(ci.strip_comment(ref).strip())
        if base.startswith(AGE_ACTION + "@") and not ci._pin_problem(ref):
            return True
    return False


def check_shared_tools(root, report, repo_name=None, required=None):
    if required is None:
        required = SHARED_TOOLS_REQUIRED
    if repo_name in EXEMPT_NAMES:
        return
    root = Path(root)
    rules = root / "org-rules"
    if rules.is_dir() and not rules.is_symlink():
        return
    level = "FAIL" if required else "WARN"
    for rel in LOCAL_COPIES:
        if os.path.lexists(root / rel):
            report.add("shared-tools", level, rel, "replace this copy with the shared action in "
                       "pipepath/.github/actions/ (see the repo-standards skill)")
    if any((root / lock).is_file() for lock in DEPENDENCY_LOCKFILES):
        for name, rel, wf in _workflows(root, report):
            if name == ci.CI_WORKFLOW:
                if not _age_job_ok(wf):
                    report.add("shared-tools", level, rel, "no job '%s' whose steps use %s@<sha> with a version "
                               "comment" % (AGE_JOB, AGE_ACTION))
                break
        else:
            report.add("shared-tools", level, ".github/workflows/ci.yml", "no ci.yml with a job '%s'" % AGE_JOB)
    central = _central_sha(root, report)
    if central is None:
        return  # standards-workflow already fails without a conforming pin
    for _, rel, wf in _workflows(root, report):
        for job in wf["jobs"].values():
            for ref in job["uses"] + ([job["job_uses"]] if job["job_uses"] else []):
                match = ACTION_REF.match(ci.unquote(ci.strip_comment(ref).strip()))
                if match and match.group(2) != central:
                    report.add("shared-tools", level, rel, "pipepath/.github/actions/%s is pinned to %s, but "
                               "standards.yml pins the central workflow to %s; use the same SHA"
                               % (match.group(1), match.group(2), central))
