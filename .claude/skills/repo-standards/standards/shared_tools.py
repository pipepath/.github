"""Shared CI tools check: repos use the actions of pipepath/.github, not their own copies (spec 2026-12-20 §6.2)."""

import os
import re
from pathlib import Path

from standards import ci

# Phase switch: False reports findings as warnings, True as failures.
SHARED_TOOLS_REQUIRED = True

EXEMPT_NAMES = (".github",)  # uses its actions locally
LOCAL_COPIES = ("scripts/ci/dependency-age.ts", "scripts/ci/coverage-ratchet.ts")
# Root lockfiles the dependency-age action reads.
DEPENDENCY_LOCKFILES = ("pnpm-lock.yaml", "package-lock.json", "go.sum")
AGE_JOB = "dependency-age"
AGE_ACTION = "pipepath/.github/actions/dependency-age"
ACTION_REF = re.compile(r"^pipepath/\.github/actions/([\w.-]+)@(\S+)$")
# The only job `if:` accepted on dependency-age (the event filter the repositories use): it cannot skip the job on
# a pull request. Any other `if:` is rejected, because the check proves nothing if it can be skipped.
AGE_IF = "github.event_name == 'pull_request' || github.event_name == 'push'"
# The `if:` accepted on a step that runs the action: none, AGE_IF, or the filter six repositories use, which skips
# only manual runs (workflow_dispatch). Any other step `if:` is rejected.
AGE_STEP_IF = (AGE_IF, "github.event_name != 'workflow_dispatch'")
# GitHub's default pull_request activity types: a `types:` filter on ci.yml must keep all of them.
AGE_PR_TYPES = ("opened", "synchronize", "reopened")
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


def _squash(expr):
    """The expression without the whitespace outside its '...' string literals, which GitHub ignores."""
    out, quoted = [], False
    for ch in expr:
        if ch == "'":
            quoted = not quoted  # a '' escape toggles twice
        if quoted or not ch.isspace():
            out.append(ch)
    return "".join(out)


def _softened(raw):
    """True for a continue-on-error that is present and not a literal false."""
    return raw is not None and ci._expr(raw) != "false"


def _pr_trigger_problem(wf):
    """Why ci.yml may not run on every code change of a pull request, or None."""
    if wf["on"] is None or wf["on_unmodeled"]:
        return "cannot model `on:`; write it in block style with `pull_request`"
    if "pull_request" not in wf["on"]:
        return "must trigger on `pull_request`"
    pr = wf["on"]["pull_request"]
    extra = sorted(set(pr) - {"types"})
    if extra:
        return "`pull_request` may only filter `types` (found %s)" % ", ".join(extra)
    if "types" in pr and not set(AGE_PR_TYPES) <= set(pr["types"]):
        return "`pull_request` types must include %s" % ", ".join(AGE_PR_TYPES)
    return None


def _why_not(cond):
    """How to describe a rejected `if:`: `always()` cannot skip the job, it is only not accepted."""
    return ("which this check does not accept" if _squash(ci._expr(cond)) == "always()"
            else "which can skip it on a pull request")


def _age_problem(wf):
    """Why ci.yml has no dependency-age job that runs, and fails, on every pull request; None when it has one."""
    job = wf["jobs"].get(AGE_JOB)
    # Only a real step credits the job: a `uses:` under `with:` or `env:` is an input or a variable.
    steps = [] if job is None or job["unparsed"] else [
        st for st in job["steps"] if (st["uses"] or "").startswith(AGE_ACTION + "@")]
    if not any(st["uses_raw"] is not None and not ci._pin_problem(st["uses_raw"]) for st in steps):
        return "no job '%s' whose steps use %s@<sha> with a version comment" % (AGE_JOB, AGE_ACTION)
    trigger = _pr_trigger_problem(wf)
    if trigger:
        return "job '%s' does not run on every pull request: ci.yml %s" % (AGE_JOB, trigger)
    if "needs" in job["props"]:
        return ("job '%s' must not have `needs:` (found %s): when a needed job fails or is skipped, GitHub skips "
                "dependency-age, and a skipped job reports success; remove the `needs:`"
                % (AGE_JOB, ", ".join(job["needs"]) or "an empty or unreadable list"))
    if _softened(job["continue_on_error"]):
        return ("job '%s' sets `continue-on-error: %s`, so a dependency that is too new would not fail the check; "
                "remove it" % (AGE_JOB, job["continue_on_error"]))
    for st in steps:
        if _softened(st["continue_on_error"]):
            return ("the %s step of job '%s' sets `continue-on-error: %s`, so a dependency that is too new would not "
                    "fail the check; remove it" % (AGE_ACTION, AGE_JOB, st["continue_on_error"]))
    if job["if"] is not None and _squash(ci._expr(job["if"])) != _squash(AGE_IF):
        return ("job '%s' has `if: %s`, %s; remove the `if:` or use exactly `if: %s`"
                % (AGE_JOB, job["if"], _why_not(job["if"]), AGE_IF))
    for st in steps:
        if st["if"] is not None and _squash(ci._expr(st["if"])) not in [_squash(f) for f in AGE_STEP_IF]:
            return ("the %s step has `if: %s`, %s; remove the `if:` or use exactly `if: %s`"
                    % (AGE_ACTION, st["if"], _why_not(st["if"]), "` or `if: ".join(AGE_STEP_IF)))
    return None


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
                problem = _age_problem(wf)
                if problem:
                    report.add("shared-tools", level, rel, problem)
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
