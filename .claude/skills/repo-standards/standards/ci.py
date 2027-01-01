"""Workflow and repository checks (spec §3.2, §3.3). A line parser, not a YAML parser: it models the
block-style workflows Pipepath writes. Anything it cannot model is a FAIL (the check gates every repo, so it
fails closed) unless the exact `<workflow file>/<job>` key is listed in `.github/standards-allow.yml`.

Threat model: a conformance check. It catches drift and honest mistakes by trusted members and agents; it is
not an adversarial boundary (a repo author can delete the workflow). Where a guarantee matters, it is made
structural: the central reusable workflow runs gitleaks itself, and the commands this module accepts for the
gitleaks scan and the `required` aggregate are exact allowlists of canonical forms, not denylists."""

import re
from pathlib import Path

from .docs import present

CANONICAL_RUNS_ON = (
    "${{ fromJSON(((github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name"
    " == github.repository) && github.actor != 'dependabot[bot]' && vars.PIPEPATH_RUNNER) || '\"ubuntu-24.04\"') }}"
)
GITLEAKS_IMAGE = re.compile(r"ghcr\.io/gitleaks/gitleaks:v[\d.]+@sha256:[0-9a-f]{64}")
# The only accepted local gitleaks command: a single line, nothing else in the step.
GITLEAKS_EXACT = re.compile(
    r'docker run --rm -v "\$PWD:/repo" ghcr\.io/gitleaks/gitleaks:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64} git /repo'
    r"( --redact)?( --verbose)?( --config [\w./-]+)?")
CENTRAL_WORKFLOW = re.compile(r"^pipepath/\.github/\.github/workflows/repo-standards\.yml@[0-9a-f]{40}$")
PR_HEADINGS = ["## Qué cambia", "## Cómo se probó", "## Spec"]
VERSION_FILE = ".claude/skills/repo-standards/VERSION"

JOB_KEY = re.compile(r"""^(?:'([^']*)'|"([^"]*)"|([\w.-]+)):(?:\s+(.*))?$""")
KEY_VALUE = re.compile(r"^([\w.-]+):(?:\s+(.*))?$")
TOP_KEY = re.compile(r"""^['"]?([\w.-]+)['"]?\s*:(.*)$""")
BLOCK_SCALAR = re.compile(r"^[|>](?:[+-]\d?|\d[+-]?)?$")
ALIAS_VALUE = re.compile(r"^[&*][A-Za-z_][\w-]*(?:\s|$)")
# A quoted spelling of a key this checker relies on: YAML-equal to the plain key, invisible to KEY_VALUE.
QUOTED_KEY = re.compile(r"""^['"](?:uses|run|runs-on|needs|continue-on-error|if|steps|with|shell|strategy|env|secrets)['"]\s*:""")
# A job line (outside `with:` and `env:`) that may hold a `uses:` key this parser does not read as a plain key: a
# complex key, a tag, an alias, an anchor or a merge key, `uses :`, a quoted key, a double-quoted key with an escape
# (only as a key: a quoted value such as a matrix item `"\\d+"` is not one), or a flow collection that mentions
# `uses` or holds anything that could spell it (an escape, an alias, an anchor, a tag, a `?` key or a `<<` merge).
# Its action could not be pin-checked, so it is a pinned-actions FAIL. Where a step, the steps list or the whole job
# goes, any flow collection fails (FLOW_START), whatever it holds.
HIDDEN_USES = re.compile(
    r"""^(?:[?!*&]|<<|uses\s+:|'uses'\s*:|"uses"\s*:|"(?:[^"\\]|\\.)*\\.(?:[^"\\]|\\.)*"\s*:"""
    r"""|[{\[].*(?:\buses\b|\\|\*|&|!|\?|<<))""")
# Item indicators at the start of a raw line (`- `, `- - `), before HIDDEN_USES reads it as a key.
ITEM_PREFIX = re.compile(r"^(?:-(?:[ \t]+|$))+")
# Any `uses` key token in a raw line (plain, quoted, in a flow collection, after `-`, `{`, `,`, `[` or `?`), used to
# scan every raw line of a job the parser could not model.
RAW_USES = re.compile(r"""(?:^|[\s{,\[?-])(?:"uses"|'uses'|uses)\s*:""")
FLOW_START = ("{", "[")
# Inline values `pull_request` and `push` may have and still be unfiltered (YAML null); other inline values there
# (an alias, anchor, tag or scalar) hide their filters. Other events are not modeled.
NULL_VALUES = ("", "null", "Null", "NULL", "~")
FILTERED_EVENTS = ("pull_request", "push")

# YAML 1.1 line breaks that this line parser would read as part of one line (for example, inside a comment).
LINE_SEPARATORS = ("\x85", "\u2028", "\u2029")
# Values inside `jobs:` that may be a one-line flow mapping (everything else in braces is not modeled).
FLOW_MAP_KEYS = {"with", "env", "permissions"}
# A one-line plain or quoted job name; double-quoted names must not use escapes.
PLAIN_NAME = re.compile(r"""^(?:'(?:[^']|'')*'|"[^"\\]*"|[^\s!&*|>{}\[\]%@`'"#][^#]*)$""")
CI_WORKFLOW = "ci.yml"

# `if:` values with which GitHub can skip `required` (when it is skipped, why); a skipped job reports success, even
# as a required check, so none of them is a usable aggregate. No `if:` is the old form (a) (an implied `success()`).
REQ_SKIPPED_IF = {
    None: "when a need fails",
    "success()": "when a need fails",
    "true": "when a need fails",
    "failure()": "when a need is cancelled and none failed",
    "!cancelled()": "when the run is cancelled",
}
# The only `if:` with which `required` runs in every case, so its step can fail the check.
REQ_RUNS_IF = {"always()"}
NOT_SET = {"", "false"}
RESULT_VAR = re.compile(r"^\$\{\{\s*needs\.([\w-]+)\.result\s*\}\}$")
# `required` check step, canonical form 1: one expression over all needed results.
REQ_CONTAINS = ("if [ \"${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') "
                "|| contains(needs.*.result, 'skipped') }}\" = \"true\" ]; then")
REQ_ECHO = re.compile(r'echo "(?!.*\$\()[^"`\\]*"( >&2)?')
REQ_ENV_LINE = re.compile(r'if \[ "\$(\w+)" = "pull_request" \] \|\| \[ "\$(\w+)" = "push" \]; then')
REQ_ALL_OK = re.compile(r'if (\[ "\$\w+" = "success" \](?: && \[ "\$\w+" = "success" \])*); then ok=true; fi')
# Form 3, the area-aware aggregate: needs may be skipped on purpose, so the expression leaves `skipped` out and the
# step also fails unless the job named `ci` (the area-aware gate, itself `if: always()`) succeeded.
AREA_GATE = "ci"
AREA_GATE_VAR = "CI_RESULT"
REQ_AREA_CONTAINS = ("if [ \"${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') }}\" "
                     "= \"true\" ]; then")
REQ_AREA_GATE = 'if [ "$%s" != "success" ]; then' % AREA_GATE_VAR


def strip_comment(text):
    """Drop a trailing YAML comment (` # ...`) that is outside quotes."""
    quote = None
    for i, ch in enumerate(text):
        if quote:
            quote = None if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch == "#" and (i == 0 or text[i - 1].isspace()):
            return text[:i].rstrip()
    return text.rstrip()


def unquote(v):
    if len(v) >= 2 and v[0] == v[-1] == "'":
        return v[1:-1].replace("''", "'")
    if len(v) >= 2 and v[0] == v[-1] == '"':
        return v[1:-1].replace('\\"', '"')
    return v


def _value(line):
    return line.split(":", 1)[1].strip()


def _quoted_end(text, i):
    """Index of the quote that closes the quoted scalar opening at text[i], or None if it does not close here."""
    q, i = text[i], i + 1
    while i < len(text):
        if q == '"' and text[i] == "\\":
            i += 2
        elif text[i] == q:
            if q == "'" and text[i + 1:i + 2] == "'":
                i += 2  # '' is an escaped quote in a single-quoted scalar
            else:
                return i
        else:
            i += 1
    return None


# The YAML subset this check models, line by line (see _syntax_problem). Anything else in a workflow is a
# workflow-parse FAIL for the whole file, which no allowlist entry can exempt: the check does not try to read YAML
# the way libyaml does, it refuses what it does not model.
CONTINUES = "a quoted value or flow collection continues on the next line"
PROPERTIES = "a YAML anchor, alias, tag or merge key (`&name`, `*name`, `!tag`, `<<:`)"
FLOW_SUBSET = ("a flow collection this check does not model (write `[a, b]` or `{k: v}` on one line, with plain words "
               "or quoted strings without quotes or backslashes inside, or use block style)")
AFTER_NODE = "text after a quoted value or a flow collection"
RESERVED = "a value that starts with a reserved or flow indicator"
# A plain word inside a flow collection: letters, digits and `_ . / @ $ ( ) - *`, with inner spaces; never `:` or
# `#`, and not starting like an alias (`*`), a reserved indicator (`@`) or a block item (`- `).
FLOW_WORD = re.compile(r"(?![*@]|-(?:[ ,\]}]|$))[A-Za-z0-9_./@$()*-]+(?: +[A-Za-z0-9_./@$()*-]+)*")
MERGE_KEY = re.compile(r"<<[ \t]*:(?:[ \t]|$)")


def _skip_blanks(text, i):
    while i < len(text) and text[i] in " \t":
        i += 1
    return i


def _token_end(text, i):
    """Index just past the node property (`!tag`, `!<verbatim tag>`, `&anchor`) or alias (`*name`) at text[i]."""
    if text.startswith("!<", i):
        end = text.find(">", i)
        return len(text) if end < 0 else end + 1
    i += 1
    while i < len(text) and text[i] not in " \t" and not (text[i] == ":" and text[i + 1:i + 2] in ("", " ", "\t")):
        i += 1
    return i


def _flow_scalar(text, j):
    """(end, problem) for one item, key or value of a flow collection at text[j]: a plain word, a single-quoted
    string without `'` inside, or a double-quoted string without `"` or a backslash inside."""
    if text[j] in "'\"":
        end = text.find(text[j], j + 1)
        if end < 0:
            return None, CONTINUES
        if (text[j] == "'" and text[end + 1:end + 2] == "'") or (text[j] == '"' and "\\" in text[j + 1:end]):
            return None, FLOW_SUBSET
        return end + 1, None
    m = FLOW_WORD.match(text, j)
    return (m.end(), None) if m else (None, FLOW_SUBSET)


def _flow_problem(text, i):
    """(end, problem) for the flow collection opening at text[i]: `end` is the index of its closing bracket when it
    is in the subset (one line; `,` between items and `: ` between a key and its value; each a _flow_scalar)."""
    close = "]" if text[i] == "[" else "}"
    j, first = i + 1, True
    while True:
        j = _skip_blanks(text, j)
        if j >= len(text):
            return None, CONTINUES
        if first and text[j] == close:
            return j, None
        j, problem = _flow_scalar(text, j)
        if problem:
            return None, problem
        if close == "}":
            j = _skip_blanks(text, j)
            if j >= len(text):
                return None, CONTINUES
            if text[j:j + 2] != ": ":
                return None, FLOW_SUBSET
            j = _skip_blanks(text, j + 1)
            if j >= len(text):
                return None, CONTINUES
            j, problem = _flow_scalar(text, j)
            if problem:
                return None, problem
        j = _skip_blanks(text, j)
        if j >= len(text):
            return None, CONTINUES
        if text[j] == close:
            return j, None
        if text[j] != ",":
            return None, FLOW_SUBSET
        j, first = j + 1, False


def _syntax_problem(line):
    return _line_scan(line)[0]


def _line_scan(line):
    """(problem, owner) for this line, with `problem` as described below. `owner` is the index, in the stripped
    line, of the key or the `- `/`? `/`: ` indicator whose value is a plain scalar ending the line, or None: a deeper
    line after it would be a continuation of that plain scalar (see parse_workflow).

    Why this line (stripped, outside block-scalar content) is outside the YAML subset this check models, or
    None. The subset: `- ` items, then a plain or quoted key and `: `, then a value that is a plain scalar, a block
    scalar header, a quoted scalar that closes on this line, or a flow collection in the FLOW_WORD subset; a comment
    may follow. Node properties and aliases (`&`, `*`, `!` where a node starts) and `<<:` merge keys are refused,
    and so is a quoted scalar or flow collection that does not close on this line (CONTINUES, reported first: YAML
    would read the next lines as part of it). A plain scalar cannot hold `: ` nor open a quote, so the `&&`, `*`,
    `!`, quotes and brackets inside one are ordinary characters."""
    v, i, props, owner = line.strip(" \t"), 0, None, None
    while True:
        j = _skip_blanks(v, i)
        if j >= len(v) or v[j] == "#":
            return props, None
        ch = v[j]
        if ch in "-?:" and v[j + 1:j + 2] in ("", " ", "\t"):
            i, owner = j + 1, j  # an item, an explicit key or an explicit value
            continue
        if ch in "&*!":
            props, i = props or PROPERTIES, _token_end(v, j)
            continue
        if MERGE_KEY.match(v, j):
            props, i = props or PROPERTIES, j + 2
            continue
        if ch in "'\"":
            end, flow = _quoted_end(v, j), False
            if end is None:
                return CONTINUES, None
        elif ch in "[{":
            end, problem = _flow_problem(v, j)
            if problem:
                return problem, None
            flow = True
        elif ch in "]},%@`":
            return props or RESERVED, None
        else:
            sep = re.search(r":(?=[ \t]|$)|[ \t]#", v[j:])
            if sep is None or sep.group() != ":":
                # a plain value, maybe with a comment (a `|`/`>` header starts a block scalar, not a plain value)
                return props, (None if ch in "|>" else owner)
            i, owner = j + sep.start() + 1, j  # a plain key: its value follows
            continue
        # after a quoted scalar or a flow collection: nothing, a comment, or (a quoted key) its `: `
        k = _skip_blanks(v, end + 1)
        if k >= len(v) or (v[k] == "#" and k > end + 1):
            return props, None
        if v[k] == ":" and v[k + 1:k + 2] in ("", " ", "\t") and not flow:
            i, owner = k + 1, j
            continue
        return props or (FLOW_SUBSET if flow else AFTER_NODE), None


def _new_job():
    return {"runs_on": None, "uses": [], "bad_uses": [], "input_uses": [], "steps": [], "needs": [], "unparsed": False,
            "structure": None, "job_uses": None, "raw": [], "uses_lines": set(),
            "reason": "", "continue_on_error": None, "if": None, "strategy": False,
            "keys": set(), "timeouts": [], "dups": [], "flow": [], "props": set(), "name": None}


def _new_step():
    return {"run": None, "run_block": False, "run_style": None, "uses": None, "uses_raw": None,
            "continue_on_error": None, "if": None,
            "shell": None, "fetch0": False, "env": {}, "env_flow": False, "dups": [], "keys": set()}


def _plain_item(body):
    """True for a sequence item that is plainly a scalar (not a key, tag, anchor, flow or block indicator)."""
    v = strip_comment(body).strip()
    return bool(v) and v[0] not in "?:!&*|>{[%@`-" and not re.search(r":(\s|$)", v)


def may_name(name, target):
    """True when a job `name:` (which may contain `${{ }}` expressions) could render as `target`."""
    parts = re.split(r"\$\{\{.*?\}\}", name.strip())
    if len(parts) == 1:
        return name.strip().lower() == target
    return re.fullmatch(".*".join(re.escape(p) for p in parts), target, re.IGNORECASE | re.DOTALL) is not None


def _flag(job, reason, block=False):
    """Mark the job as one this check cannot model. `job["structure"]` keeps the first reason that may also hide its
    structure: every reason but a folded block scalar (`block`), whose lines are skipped as block content exactly
    like a literal one's."""
    job["unparsed"] = True
    job["reason"] = job["reason"] or reason
    if not block:
        job["structure"] = job["structure"] or reason


def _list(val):
    """Items of a one-line flow sequence (or a single scalar); a `,` inside a quoted item does not split it."""
    items, buf, quote = [], "", None
    for ch in strip_comment(val).strip("[]"):
        if quote:
            quote = None if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch == ",":
            items, buf = items + [buf], ""
            continue
        buf += ch
    return [unquote(n.strip()) for n in items + [buf] if n.strip()]


def _expr(raw):
    """Normalize a scalar that may be wrapped in `${{ }}`."""
    v = unquote(strip_comment(raw or "").strip()).strip()
    if v.startswith("${{") and v.endswith("}}"):
        v = v[3:-2].strip()
    return v.lower() if v.lower() in ("true", "false") else v


def _is_set(raw):
    """True unless the value is absent or a literal false (an expression may be true: treat it as set)."""
    return raw is not None and _expr(raw) not in NOT_SET


def _flow_map(val):
    """Parse a one-line flow mapping `{k: v, ...}` into a dict, or None if it is not plainly one."""
    val = strip_comment(val).strip()
    if len(val) < 2 or val[0] != "{" or val[-1] != "}":
        return None
    items, buf, quote, depth = [], "", None, 0
    for ch in val[1:-1]:
        if quote:
            quote = None if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch in "{[":
            depth += 1
        elif ch in "}]":
            depth -= 1
        elif ch == "," and depth == 0:
            items.append(buf)
            buf = ""
            continue
        buf += ch
    if quote or depth:
        return None
    if buf.strip():
        items.append(buf)
    out = {}
    for item in items:
        if ":" not in item:
            return None
        k, v = item.split(":", 1)
        k = unquote(k.strip())
        if not k or k in out:
            return None
        out[k] = unquote(v.strip())
    return out


def _filter_values(val):
    val = strip_comment(val).strip()
    if val.startswith("["):
        return _list(val)
    return [unquote(val)] if val else []


def parse_workflow(text):
    """Return {jobs, notes, on, on_unmodeled, defaults_shell, env_keys}; notes are lines the parser could not model."""
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    wf_notes = []
    if any(ch in text for ch in LINE_SEPARATORS):
        wf_notes.append("contains a Unicode line separator (U+0085, U+2028 or U+2029), which YAML may read as a line "
                        "break")
    if any(ch.isspace() and ch not in " \t\n\r" and ch not in LINE_SEPARATORS for ch in text):
        wf_notes.append("contains a whitespace character other than space and tab (for example U+00A0 or U+3000), "
                        "which YAML reads as content and this check would read as a blank")
    contentful = [len(l) - len(l.lstrip(" ")) for l in lines
                  if l.strip(" \t") and not l.lstrip(" \t").startswith("#")]
    base = min(contentful) if contentful else 0
    wf = {"jobs": {}, "notes": [], "on": None, "on_unmodeled": False, "defaults_shell": False, "env_keys": set(),
          "env_unmodeled": False}
    jobs, notes = wf["jobs"], wf["notes"]
    notes.extend(wf_notes)
    cur, in_jobs, section, seen_content, top_keys = None, False, None, False, set()
    job_indent = prop_indent = None
    block_col, block_target, needs_open = None, None, False
    steps_open, step_indent, step, step_col, nested, nested_keys = False, None, None, None, None, set()
    on_ind = on_event = on_filter = None
    late_flags = []  # (job, reason) for a line outside the subset: the file fails, and its job is not modeled
    plain_col = None  # column of the key or `- ` whose plain value ended the last line: deeper lines continue it
    for raw in lines:
        if not raw.strip(" \t"):
            continue
        indent = len(raw) - len(raw.lstrip(" ")) - base
        if block_col is not None:
            if indent > block_col:
                if block_target is not None:
                    block_target.append(raw.strip())
                if cur is not None:
                    jobs[cur]["raw"].append(raw)  # scanned if the job cannot be modeled (the block may be fake)
                continue
            block_col = None
        if "\t" in raw[:len(raw) - len(raw.lstrip(" \t"))] and "indents a line with a tab" not in notes:
            notes.append("indents a line with a tab")  # outside block scalars, where YAML forbids it
        if raw.lstrip(" \t").startswith("#"):
            continue
        line = raw.strip(" \t")
        if plain_col is not None and indent > plain_col:
            # YAML reads a deeper line after a plain value as part of that value, a `- ` item included
            notes.append("a plain value continues on a deeper line, which YAML reads as part of it (%r)" % line)
            if section == "on" and not in_jobs:
                wf["on_unmodeled"] = True
            if in_jobs and cur is not None:
                late_flags.append((jobs[cur], "a plain value continues on a deeper line (%r)" % line))
        syntax, owner = _line_scan(line)
        plain_col = None if owner is None else len(raw) - len(raw.lstrip(" \t")) - base + owner
        if syntax:
            notes.append("%s (%r)" % (syntax, line))  # in any section; the allowlist cannot exempt it
        if indent <= 0:
            cur, job_indent, prop_indent, step, steps_open, section, in_jobs = None, None, None, None, False, None, False
            if line in ("---", "...") or line.startswith(("--- ", "---\t", "... ", "...\t")):
                if strip_comment(line) not in ("---", "..."):
                    notes.append("content on a document marker line is not modeled (%r)" % line)
                if seen_content:
                    notes.append("multi-document YAML (--- or ...) is not modeled")
                continue
            seen_content = True
            km = TOP_KEY.match(line) if indent == 0 else None
            if not km:
                notes.append("cannot model top-level line %r" % line)
                continue
            section, rest = km.group(1), strip_comment(km.group(2)).strip()
            if syntax and section == "on":
                wf["on_unmodeled"] = True
            if BLOCK_SCALAR.match(rest):
                block_col, block_target = 0, None  # its content is not structure
            if section in top_keys:
                notes.append("duplicate top-level key %r (parsers may pick different values)" % section)
            top_keys.add(section)
            if section == "env" and rest:
                wf["env_unmodeled"] = True  # flow mapping, alias or scalar: its keys are not modeled
            if section == "defaults" and rest:
                notes.append("workflow `defaults` is not a block mapping")
            if section == "jobs":
                in_jobs = True
                if rest:
                    notes.append("'jobs' is not a block mapping (flow mapping or alias)")
            elif section == "on":
                on_ind = on_event = on_filter = None
                wf["on"] = {}
                if rest.startswith("{") or rest.startswith("&") or rest.startswith("*"):
                    wf["on_unmodeled"] = True
                elif rest.startswith("["):
                    wf["on"] = {e: {} for e in _list(rest)}
                elif rest:
                    wf["on"] = {unquote(rest): {}}
            continue
        if not in_jobs:
            item = line[2:].lstrip() if line.startswith("- ") else line
            km = KEY_VALUE.match(strip_comment(item))
            if syntax and section == "on":
                wf["on_unmodeled"] = True  # the triggers after it may be part of the value
            if km and BLOCK_SCALAR.match(strip_comment(km.group(2) or "").strip()):
                block_col, block_target = indent + len(line) - len(item), None  # its content is not structure
            elif BLOCK_SCALAR.match(strip_comment(item).strip()):
                block_col, block_target = indent, None  # a `- |` item
            if section == "defaults":
                dval = strip_comment(km.group(2) or "").strip() if km else ""
                if not km or line.startswith("- ") or dval[:1] in ("{", "[", "&", "*", "!", "|", ">"):
                    notes.append("workflow `defaults` has a line this check cannot model (%r)" % line)
                elif km.group(1) == "shell":
                    wf["defaults_shell"] = True
            elif section == "env":
                if km and not line.startswith("- "):
                    wf["env_keys"].add(km.group(1))
                else:
                    wf["env_unmodeled"] = True
            elif section == "on":
                if on_ind is None:
                    on_ind = indent
                if indent == on_ind:
                    on_filter = None
                    if line.startswith("- "):
                        wf["on"][unquote(strip_comment(line[2:].strip()))] = {}
                        on_event = None
                    elif km:
                        on_event = km.group(1)
                        wf["on"][on_event] = {}
                        val = (km.group(2) or "").strip()
                        if val.startswith("{"):
                            fm = _flow_map(val)
                            if fm is None:
                                wf["on_unmodeled"] = True
                            else:
                                wf["on"][on_event] = {k: _filter_values(v) for k, v in fm.items()}
                        elif on_event in FILTERED_EVENTS and val not in NULL_VALUES:
                            wf["on_unmodeled"] = True  # an alias, anchor, tag or scalar: its filters are not modeled
                    else:
                        wf["on_unmodeled"] = True
                elif on_event is not None and indent > on_ind:
                    if line.startswith("- ") and on_filter is not None:
                        wf["on"][on_event][on_filter].append(unquote(strip_comment(line[2:].strip())))
                    elif km:
                        on_filter = km.group(1)
                        wf["on"][on_event][on_filter] = _filter_values(km.group(2) or "")
                    else:
                        wf["on_unmodeled"] = True
            continue
        if job_indent is None:
            job_indent = indent
        if indent <= job_indent:
            m = JOB_KEY.match(strip_comment(line)) if indent == job_indent else None
            if not m:
                cur, step, steps_open = None, None, False
                notes.append("cannot model line %r" % line)
                continue
            cur, prop_indent, needs_open = m.group(1) or m.group(2) or m.group(3), None, False
            if m.group(2) is not None and "\\" in m.group(2):
                notes.append("job id uses an escape (%r)" % line)
            step, steps_open, step_indent = None, False, None
            if cur in jobs:
                notes.append("job %r is defined twice (parsers may pick different definitions)" % cur)
            jobs[cur] = _new_job()
            jobs[cur]["raw"].append(raw)
            if syntax:
                late_flags.append((jobs[cur], "%s (%r)" % (syntax, line)))
            inline = strip_comment(m.group(4) or "").strip()
            if inline:
                _flag(jobs[cur], "job is not a block mapping (flow mapping or alias)")
                if inline[:1] in FLOW_START or HIDDEN_USES.match(inline):  # it may call a workflow or hold a step
                    jobs[cur]["bad_uses"].append((line, "key"))
            continue
        if cur is None:
            continue
        job = jobs[cur]
        job["raw"].append(raw)
        if prop_indent is None:
            prop_indent = indent
        if job.get("_ro_open"):
            if indent > prop_indent:
                _flag(job, "runs-on continues on a following line (plain-scalar continuation)")
            else:
                job["_ro_open"] = False
        is_item = line.startswith("- ") or line == "-"  # a lone `-` starts an item whose mapping follows below
        body = line[2:].lstrip() if is_item else line
        if syntax:
            late_flags.append((job, "%s (%r)" % (syntax, line)))  # after the line's own, more specific reason
        if needs_open and is_item and not KEY_VALUE.match(body) and indent >= prop_indent:
            job["needs"].append(unquote(strip_comment(body)))
            continue
        if indent <= prop_indent and not is_item:
            needs_open = False
            steps_open, step = False, None
        key_col = indent + (len(line) - len(body))
        m = KEY_VALUE.match(strip_comment(body))
        key, val = (m.group(1), (m.group(2) or "").strip()) if m else (None, "")
        if not m and not (is_item and _plain_item(body)):
            _flag(job, "cannot model line %r" % line)
        if val[:1] == "!":
            _flag(job, "a value has a YAML tag (%r)" % line)
        if val[:1] == "{" and not (key in FLOW_MAP_KEYS and _flow_map(val) is not None):
            _flag(job, "a flow mapping this check cannot model (%r)" % line)
        if val[:1] == ">":
            _flag(job, "a folded block scalar (%r)" % line, block=BLOCK_SCALAR.match(val) is not None)
        if key:
            job["keys"].add(key)
            if key == "timeout-minutes":
                job["timeouts"].append(val)
            if val[:1] in ("[", "{", "!") and not (key == "with" and _flow_map(val) is not None):
                job["flow"].append("%s: %s" % (key, val[:20]))
        new_step = False
        if is_item and steps_open:
            if step_indent is None:
                step_indent = indent
            if indent == step_indent:
                new_step = True
                step = _new_step()
                job["steps"].append(step)
                step_col, nested = key_col, None
                if not m:
                    _flag(job, "a step is not a block mapping (flow mapping, alias or quoted key)")
        at_step = step is not None and (new_step or (not is_item and indent == step_col))
        if new_step or (at_step and key):
            nested, nested_keys = None, set()
        if QUOTED_KEY.match(body):
            _flag(job, "uses a quoted spelling of a key this check relies on")
        if indent == prop_indent and not is_item:
            job["_prop"] = key  # None for a key this parser cannot read: it still ends a job-level `with:`/`env:`
        if indent == prop_indent and not is_item and key:
            seen = job.setdefault("_seen", set())
            if key in seen:
                job["dups"].append(key)
            seen.add(key)
            job["props"].add(key)
            if key == "name":
                if not PLAIN_NAME.match(val):
                    _flag(job, "the job name is not a plain one-line scalar (%r)" % line)
                job["name"] = unquote(val)
        if at_step and key:
            if key in step["keys"]:
                step["dups"].append(key)
            step["keys"].add(key)
        # Inside a `with:` or `env:` block (of a step or of the job) a `uses` key is an input or a variable, not an
        # action: it is neither pin-checked nor credited.
        under_map = ((step is not None and not at_step and nested in ("with", "env") and indent > step_col)
                     or (step is None and job.get("_prop") in ("with", "env") and indent > prop_indent))
        if under_map:
            if key == "uses" or HIDDEN_USES.match(body):
                job["input_uses"].append(line)  # reported only if the job cannot be modeled (it may be a step)
        elif (HIDDEN_USES.match(body)
              or (body[:1] in FLOW_START and ((indent == prop_indent and not is_item) or job.get("_prop") == "steps"))
              or (key == "steps" and (val[:1] in FLOW_START or HIDDEN_USES.match(val)))):
            job["bad_uses"].append((line, "key"))  # a flow where a step, the steps or the job body goes: any content
        if key == "uses" and (not val or val[0] in "|>") and not under_map:
            # A block scalar or an empty value (continued below) is not read, so its pin cannot be checked.
            job["bad_uses"].append((line, "value"))
        if BLOCK_SCALAR.match(val):
            block_col = key_col
            block_target = None
            if key == "run" and at_step:
                step["run"], step["run_block"], step["run_style"] = [], True, val
                block_target = step["run"]
            elif key in ("if", "continue-on-error"):
                target = step if at_step else job if (indent == prop_indent and not is_item) else None
                if target is not None:
                    target["if" if key == "if" else "continue_on_error"] = "<block scalar>"
            if key == "runs-on" and indent == prop_indent:
                _flag(job, "runs-on is a block scalar")
            continue
        if ALIAS_VALUE.match(val) or ALIAS_VALUE.match(body) or body.startswith("<<:"):
            _flag(job, "uses YAML anchors or aliases")
        if key == "uses" and val and not under_map:
            job["uses_lines"].add(line)
            raw_uses = _value(body)
            if indent == prop_indent and not is_item:
                job["job_uses"] = raw_uses
            else:
                job["uses"].append(raw_uses)
        if at_step and key:
            if key == "run":
                step["run"] = [val]
            elif key == "uses":
                step["uses"] = unquote(strip_comment(_value(body)).strip())
                step["uses_raw"] = _value(body)
            elif key == "continue-on-error":
                step["continue_on_error"] = val
            elif key == "if":
                step["if"] = val
            elif key == "shell":
                step["shell"] = unquote(val)
            elif key in ("with", "env") and val == "":
                nested = key
            elif key == "with":
                flow = _flow_map(val)
                if flow is None:
                    _flag(job, "step 'with' is not a plain block or flow mapping")
                elif flow.get("fetch-depth") == "0":
                    step["fetch0"] = True
            elif key == "env":
                flow = _flow_map(val)
                step["env_flow"] = True
                if flow is not None:
                    step["env"].update(flow)
            continue
        if step is not None and nested and key and indent > step_col:
            if key in nested_keys:
                step["dups"].append("%s.%s" % (nested, key))
            nested_keys.add(key)
            if nested == "with" and key == "fetch-depth" and unquote(val) == "0":
                step["fetch0"] = True
            elif nested == "env":
                step["env"][key] = unquote(val)
            continue
        if indent == prop_indent and not is_item:
            if key == "runs-on":
                v = unquote(val)
                if v == "" or v[0] in "[{" or v[0] in "&*":
                    _flag(job, "runs-on is not a plain scalar")
                job["runs_on"] = v
                job["_ro_open"] = True
            elif key == "needs":
                if val:
                    job["needs"] = _list(val)
                else:
                    job["needs"], needs_open = [], True
            elif key == "steps":
                steps_open, step_indent, step = val == "", None, None
                if val:
                    _flag(job, "steps is not a block sequence")
            elif key == "continue-on-error":
                job["continue_on_error"] = val
            elif key == "if":
                job["if"] = val
            elif key == "strategy":
                job["strategy"] = True
    for job, reason in late_flags:
        _flag(job, reason)
    if wf["env_unmodeled"]:
        notes.append("workflow `env` is not a block mapping of plain keys")
    for job in jobs.values():
        job.pop("_seen", None)
        job.pop("_ro_open", None)
        job.pop("_prop", None)
        if job["unparsed"]:  # the parser state may be wrong: an input named `uses` may really be a step
            job["bad_uses"].extend((line, "input") for line in job["input_uses"])
            _scan_raw_uses(job)
        job.pop("raw", None)
        job.pop("uses_lines", None)
    return wf


def _scan_raw_uses(job):
    """Backstop for a job the parser could not model: pin-check every `uses` key token in its raw lines (block scalar
    content included), so a step the parser read as something else is still checked. Where its structure may be
    wrong (any reason but a folded block scalar), a line HIDDEN_USES reads as a key that may spell `uses` fails too.
    Each failing line is a bad_uses entry of kind "raw". A false positive here is preferred over a missed step."""
    done = job["uses_lines"] | {line for line, _ in job["bad_uses"]}
    known = set(job["uses"]) | ({job["job_uses"]} if job["job_uses"] else set())
    for raw in job["raw"]:
        line = raw.strip()
        if line in done or line.startswith("#"):
            continue
        bad = job["structure"] is not None and HIDDEN_USES.match(ITEM_PREFIX.sub("", line))
        hits = list(RAW_USES.finditer(line))
        for n, hit in enumerate(hits):
            value = line[hit.end():hits[n + 1].start() if n + 1 < len(hits) else len(line)].strip().rstrip(",")
            bad = bad or not value or value[0] in "|>" or (value not in known and _pin_problem(value))
        if bad:
            job["bad_uses"].append((line, "raw"))
            done.add(line)


def parse(text):
    wf = parse_workflow(text)
    return wf["jobs"], wf["notes"]


def parse_jobs(text):
    return parse(text)[0]


def load_allow(root):
    path = Path(root) / ".github/standards-allow.yml"
    allow = {}
    if path.is_file():
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and ":" in line:
                key, reason = line.split(":", 1)
                if reason.strip():
                    allow[key.strip()] = reason.strip()
    return allow


def _pin_problem(ref):
    ref = ref.strip()
    base = strip_comment(ref)
    if base.startswith("./") or re.match(r"^docker://[^@\s]+@sha256:[0-9a-f]{64}$", base):
        return None
    if not re.match(r"^[^@\s]+@[0-9a-f]{40}$", base):
        return "pin by 40-hex SHA"
    if not ref[len(base):].strip().lstrip("#").strip():
        return "missing version comment after the SHA"
    return None


def _read(path, rel, check, report, level="WARN"):
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as e:
        report.add(check, level, rel, "cannot read file (%s); it cannot be verified" % type(e).__name__
                   if level == "FAIL" else "cannot read file (%s); check it by hand" % type(e).__name__)
        return None


def _trigger_problem(wf):
    """Why this workflow would not run on every pull request and on push to main, or None."""
    if wf["on"] is None or wf["on_unmodeled"]:
        return "cannot model `on:`; write it in block style (pull_request, and push with branches: [main])"
    on = wf["on"]
    if "pull_request" not in on:
        return "must trigger on `pull_request`"
    if on["pull_request"]:
        return "`pull_request` must have no filters (found %s)" % ", ".join(sorted(on["pull_request"]))
    if "push" not in on:
        return "must trigger on `push` to main"
    push = on["push"]
    extra = sorted(set(push) - {"branches"})
    if extra:
        return "`push` may only filter `branches: [main]` (found %s)" % ", ".join(extra)
    if push and push.get("branches") != ["main"]:
        return "`push` must be unfiltered or `branches: [main]`"
    return None


def _workflow_problem(wf):
    if wf["defaults_shell"]:
        return "the workflow sets `defaults.run.shell`"
    bad = sorted(k for k in wf["env_keys"] if re.match(r"^(DOCKER_|BASH_ENV$|ENV$|PATH$|LD_)", k))
    if bad:
        return "the workflow sets %s in `env:`, which can redirect the scan" % ", ".join(bad)
    return None


def _job_hazards(job, strict=False):
    """Job properties that can skip or soften any job this check relies on."""
    if (job["continue_on_error"] is not None) if strict else _is_set(job["continue_on_error"]):
        return "the job has continue-on-error"
    if job["strategy"]:
        return "the job uses a strategy matrix, which this check cannot model"
    if job["keys"] & {"shell", "working-directory"}:
        return "the job sets `shell:` or `working-directory:` (anywhere in the job)"
    if any(_expr(t) in ("0", "") for t in job["timeouts"]):
        return "the job sets `timeout-minutes: 0`"
    return None


def _step_hazards(step, strict=False):
    if (step["continue_on_error"] is not None) if strict else _is_set(step["continue_on_error"]):
        return "a step has continue-on-error"
    if step["if"] is not None:
        return "a step has an `if:`"
    if step["shell"] is not None:
        return "a step sets `shell:`"
    return None


def _mentions_scan(step):
    return any("ghcr.io/gitleaks" in l or ("docker" in l and "gitleaks" in l.lower()) for l in (step["run"] or []))


def _gitleaks_job(job, wf_problem):
    """(valid, problem). Valid: a modeled job with checkout(s) and exactly one exact-form scan step."""
    mentions = [s for s in job["steps"] if _mentions_scan(s)]
    if not mentions:
        return False, None
    if wf_problem:
        return False, wf_problem
    if job["unparsed"]:
        return False, "cannot model the job (%s)" % job["reason"]
    for what, found in (("duplicate keys (a parser may pick a different value)", job["dups"]),
                        ("a YAML construct this check does not model (%s)" % ", ".join(job["flow"]), job["flow"]),
                        ("duplicate keys in a step", [d for s in job["steps"] for d in s["dups"]])):
        if found:
            return False, "the job has " + what
    if job["if"] is not None:
        return False, "the gitleaks job must not have an `if:`"
    problem = _job_hazards(job, strict=True)
    if problem:
        return False, problem
    if "env" in job["keys"]:
        return False, "the gitleaks job must not set `env:`"
    scans, checkout_seen, full = 0, False, False
    for step in job["steps"]:
        is_scan = _mentions_scan(step)
        if is_scan:
            if step["run_block"] or len(step["run"]) != 1 or not GITLEAKS_EXACT.fullmatch(step["run"][0]):
                return False, ("the scan step must be exactly one line: docker run --rm -v \"$PWD:/repo\" "
                               "ghcr.io/gitleaks/gitleaks:vX.Y.Z@sha256:<digest> git /repo [--redact] [--verbose] "
                               "[--config <path>]")
            problem = _step_hazards(step, strict=True)
            if problem:
                return False, problem
            if step["env"] or step["env_flow"]:
                return False, "the scan step must not set `env:`"
            if not full:
                return False, "gitleaks job must check out the full history (fetch-depth: 0) before the scan"
            scans += 1
        elif step["uses"] and step["uses"].startswith("actions/checkout@") and step["run"] is None:
            checkout_seen = True
            full = full or step["fetch0"]
        else:
            return False, ("the gitleaks job may only contain actions/checkout steps and the scan step "
                           "(found another step)")
    if scans != 1 or not checkout_seen:
        return False, "the gitleaks job must have a checkout step and exactly one scan step"
    return True, None


def _needs_vars(step, needs):
    """Env var -> need id for `${{ needs.X.result }}` values, or None if the set differs from `needs`."""
    out = {}
    for var, value in step["env"].items():
        m = RESULT_VAR.match(value.strip())
        if m:
            out[var] = m.group(1)
    return out if sorted(out.values()) == sorted(needs) else None


def _exit_block(lines, head):
    """Lines after a `head` line, an optional echo, `exit 1` and `fi`; None when they do not start that way."""
    if lines[:1] != [head]:
        return None
    rest = lines[1:]
    if rest and REQ_ECHO.fullmatch(rest[0]):
        rest = rest[1:]
    return rest[2:] if rest[:2] == ["exit 1", "fi"] else None


def _usable_step(step):
    return (step["run_block"] and step["run_style"] in ("|", "|-") and not _step_hazards(step)
            and not step["env_flow"] and not step["dups"])


def _area_gate_step(step):
    """True when the step's `run:` is exactly the area-aware form (form 3): the failure/cancelled block, then the
    block that fails unless `$CI_RESULT` (the step's only env var, `${{ needs.ci.result }}`) is `success`."""
    if not _usable_step(step) or step["env"] != {AREA_GATE_VAR: "${{ needs.%s.result }}" % AREA_GATE}:
        return False
    rest = _exit_block(step["run"], REQ_AREA_CONTAINS)
    return rest is not None and _exit_block(rest, REQ_AREA_GATE) == []


def _canonical_required_step(step, job):
    """True when the step's `run:` is one of the two canonical forms (exact lines, nothing else)."""
    if not _usable_step(step):
        return False
    lines = step["run"]
    if lines[:1] == [REQ_CONTAINS]:
        return _exit_block(lines, REQ_CONTAINS) == [] and not step["env"]
    # Form 2 (spawn-control): per-need env vars, an `ok` flag, and a final `exit 1` unless every need succeeded.
    vars_ = _needs_vars(step, job["needs"])
    if not vars_ or not lines or not REQ_ECHO.fullmatch(lines[0]):
        return False
    event_vars = [v for v, val in step["env"].items() if val.strip() == "${{ github.event_name }}"]
    if len(event_vars) != 1 or len(step["env"]) != len(vars_) + 1:
        return False
    ev = event_vars[0]
    m_all = REQ_ALL_OK.fullmatch(lines[3]) if len(lines) == 9 else None
    conj_vars = re.findall(r'\$(\w+)', m_all.group(1)) if m_all else []
    return (len(lines) == 9 and lines[1] == "ok=false"
            and lines[2] == 'if [ "$%s" = "pull_request" ] || [ "$%s" = "push" ]; then' % (ev, ev)
            and sorted(conj_vars) == sorted(vars_) and lines[4] == "fi"
            and lines[5] == 'if [ "$ok" != "true" ]; then' and REQ_ECHO.fullmatch(lines[6])
            and lines[7] == "exit 1" and lines[8] == "fi")


REQ_FORMS = (
    "(b) `if: always()` plus a `run: |` step that fails unless every need "
    "succeeded: the "
    "canonical `if [ \"${{ contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled') "
    "|| contains(needs.*.result, 'skipped') }}\" = \"true\" ]; then ...; exit 1; fi` block, or the per-need "
    "`ok` form; (c) area-aware: `if: always()`, a needed job named `ci` that has `if: always()` and needs every "
    "job but `required`, and a single step (job keys: name, needs, if, runs-on, timeout-minutes, steps) with only "
    "`env: CI_RESULT: ${{ needs.ci.result }}` that runs the same block "
    "without `skipped` and then "
    "`if [ \"$CI_RESULT\" != \"success\" ]; then ...; exit 1; fi`; any other `if:` is rejected, including none "
    "(the old form (a)), `success()`, `failure()` and `${{ !cancelled() }}`: GitHub can then skip the job, and a "
    "skipped job reports success, even as a required check")


# In every form, nothing in the workflow may change how the single check step of `required` runs (shell, runner,
# environment): see _environment_problem. Form (c) is also an exact allowlist: the `required` job may only carry
# these keys, and nothing may add another check named `required` or `ci`.
AREA_REQUIRED_PROPS = {"name", "needs", "if", "runs-on", "timeout-minutes", "steps"}
REQ_ENV_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
REQ_ENV_DENY = re.compile(r"^(BASH_|BASHOPTS$|SHELLOPTS$|ENV$|PATH$|IFS$|PS4$|GLOBIGNORE$|CDPATH$|LD_|DOCKER_|%s$)"
                          % AREA_GATE_VAR)
# Job keys that change where or with which environment the check step runs.
REQ_JOB_DENY = ("container", "env")


def _environment_problem(job, wf):
    """None when nothing in `required` (any accepted form) or its workflow can change how its check step runs."""
    if job["dups"]:
        return "the job has duplicate keys (%s); a parser may pick a different value" % ", ".join(job["dups"])
    if job["runs_on"] != CANONICAL_RUNS_ON:
        return "the job needs the canonical runs-on, even if it is allowlisted"
    if len(job["steps"]) != 1:
        return ("the job allows exactly one step, the check (another step could change how it runs, for example "
                "through $GITHUB_ENV or $GITHUB_PATH)")
    found = [k for k in REQ_JOB_DENY if k in job["props"]]
    if found:
        return "the job must not set %s, which can change how the check step runs" % " or ".join(
            "`%s:`" % k for k in found)
    if wf["defaults_shell"]:
        return "the workflow sets `defaults.run.shell`, which changes how the check step runs"
    bad = sorted(k for k in wf["env_keys"] if not REQ_ENV_NAME.match(k) or REQ_ENV_DENY.match(k))
    if wf["env_unmodeled"] or bad:
        return ("the workflow `env:` must be a block mapping of plain names that cannot change how the step runs; "
                "found %s" % (", ".join(bad) or "an unmodeled `env:`"))
    return None


def _step_env_problem(job):
    """Form (b): None unless the check step's own `env:` (the per-need form names its variables) sets a name that can
    change how bash runs the step."""
    bad = sorted(k for st in job["steps"] for k in st["env"] if not REQ_ENV_NAME.match(k) or REQ_ENV_DENY.match(k))
    if bad:
        return ("the check step sets %s in `env:`, which can change how it runs; name the variables after the needs "
                "(for example TEST or GITLEAKS)" % ", ".join(bad))
    return None


def _area_problem(job, wf):
    """None when `required` (whose step is the form (c) step, with `if: always()`) and its workflow make form (c)
    fail closed; _environment_problem covers the shell, runner and environment."""
    jobs = wf["jobs"]
    extra = sorted(job["props"] - AREA_REQUIRED_PROPS)
    if extra:
        return "the area-aware form allows only %s on the job; found %s" % (
            ", ".join(sorted(AREA_REQUIRED_PROPS)), ", ".join(extra))
    if job["name"] is not None and job["name"] != "required":  # its other aliases are reported for every form
        return "the area-aware form keeps the check name `required` (no other `name:`)"
    if AREA_GATE not in job["needs"]:
        return "the area-aware form needs the gate job `%s` among the needs" % AREA_GATE
    for other_id, other in jobs.items():
        if other_id != AREA_GATE and (other_id.lower() == AREA_GATE or may_name(other["name"] or "", AREA_GATE)):
            return "job %s would report a second check named `%s` (display name %r)" % (other_id, AREA_GATE,
                                                                                         other["name"])
    gate = jobs.get(AREA_GATE)
    if (gate is None or gate["unparsed"] or gate["job_uses"] or gate["if"] is None
            or _expr(gate["if"]) != "always()"):
        return ("the area-aware form needs the job `%s` to run steps with `if: always()`, or a skipped or failed "
                "upstream job would skip the gate" % AREA_GATE)
    problem = _job_hazards(gate) or next(
        ("a step has continue-on-error" for st in gate["steps"] if _is_set(st["continue_on_error"])), None)
    if problem:
        return "the area-aware gate `%s` must not be softened: %s" % (AREA_GATE, problem)
    unjudged = [j for j in jobs if j not in ("required", AREA_GATE) and j not in gate["needs"]]
    if unjudged:
        return ("the area-aware gate `%s` must need every job but `required`, or a skipped job it does not "
                "judge passes; missing: %s" % (AREA_GATE, ", ".join(unjudged)))
    return None


def _required_problem(job, wf):
    problem = _job_hazards(job)
    if problem:
        return problem
    cond = None if job["if"] is None else _expr(job["if"])
    if cond in REQ_SKIPPED_IF:
        return ("%s GitHub skips the job %s, and a skipped job reports success, so the check would pass; use "
                "`if: always()` and a step that fails unless every need succeeded; accepted forms: %s"
                % ("without an `if:`" if cond is None else "with `if: %s`" % cond, REQ_SKIPPED_IF[cond], REQ_FORMS))
    if cond not in REQ_RUNS_IF:
        return "the job has an `if:` that can skip it; accepted forms: %s" % REQ_FORMS
    if any(_canonical_required_step(s, job) for s in job["steps"]):
        return _environment_problem(job, wf) or _step_env_problem(job)
    if any(_area_gate_step(s) for s in job["steps"]):
        return _area_problem(job, wf) or _environment_problem(job, wf)
    return ("with `if: %s` the job runs even when a needed job failed, so it needs a step that fails then; "
            "accepted forms: %s" % (cond, REQ_FORMS))


def _needs_problems(jobs):
    out = []
    for job_id, job in jobs.items():
        for n in job["needs"]:
            if n == job_id:
                out.append("job %s needs itself" % job_id)
            elif n not in jobs:
                out.append("job %s needs unknown job %s" % (job_id, n))
    color = {}

    def visit(j, trail):
        color[j] = 1
        for n in jobs[j]["needs"]:
            if n in jobs and n != j:
                if color.get(n) == 1:
                    out.append("needs cycle: %s" % " -> ".join(trail + [j, n]))
                elif n not in color:
                    visit(n, trail + [j])
        color[j] = 2

    for j in jobs:
        if j not in color:
            visit(j, [])
    return out


def _caller_problem(wf):
    """None when standards.yml is a conforming caller of the central workflow, else why not."""
    callers = [(i, j) for i, j in wf["jobs"].items() if j["job_uses"]]
    good = [(i, j) for i, j in callers if CENTRAL_WORKFLOW.match(strip_comment(j["job_uses"]).strip())
            and not _pin_problem(j["job_uses"]) and not j["unparsed"] and j["if"] is None
            and not _is_set(j["continue_on_error"]) and not j["dups"]]
    if not good:
        return ("no job calls pipepath/.github/.github/workflows/repo-standards.yml pinned by a 40-hex SHA with a "
                "version comment (without `if:` or continue-on-error)")
    if any("secrets" in j["keys"] for _, j in callers):
        return "the caller job must not pass `secrets:` (including `secrets: inherit`) to the central workflow"
    return _trigger_problem(wf)


def _public_runs_on_problem(job):
    """Public mode: only the canonical expression is acceptable; it falls back to hosted runners when
    PIPEPATH_RUNNER is unset, which infra guarantees for public repositories. Nothing else may be
    credited, not even an allowlisted job or one that cannot be modeled."""
    if not job["unparsed"] and job["runs_on"] == CANONICAL_RUNS_ON:
        return None
    return "public repositories must never reach the self-hosted runners: runs-on must be exactly the canonical expression"


def _public_call_ok(job_uses):
    ref = unquote(strip_comment(job_uses).strip())
    return bool(CENTRAL_WORKFLOW.match(ref)) or ref.startswith("./.github/workflows/")


REPO_NAME = re.compile(r"[A-Za-z0-9_.-]+")


def check_gitleaks_local(root, report, central_dir=None, repo_name=None):
    """Local gitleaks files are not honored by the central scan: their exceptions must live in pipepath/.github.

    Only the existence of the files is tested; their contents are never read or parsed.
    """
    local = [n for n in (".gitleaksignore", ".gitleaks.toml") if present(root, n)]
    if not local:
        return
    valid = (repo_name is not None and REPO_NAME.fullmatch(repo_name) is not None
             and repo_name not in (".", ".."))
    if central_dir is None or not valid:
        report.add("gitleaks-local", "WARN", local[0],
                   "cannot confirm the central exception file (needs --central-gitleaks and a valid --repo-name)")
        return
    allow = Path(central_dir) / "allow" / (repo_name + ".toml")
    if allow.is_symlink() or not allow.is_file():
        report.add("gitleaks-local", "FAIL", local[0],
                   "the central gitleaks scan does not honor local %s; move the exceptions to pipepath/.github "
                   "`gitleaks/allow/<repo>.toml` (here gitleaks/allow/%s.toml) and delete the local file(s)"
                   % (" or ".join(local), repo_name))


# The keys GitHub supports on a job that calls a reusable workflow (its documented list); a job with a job-level
# `uses:` and any other key (`steps:`, `runs-on:`, ...) is not what this check read.
CALL_KEYS = {"name", "uses", "with", "secrets", "strategy", "needs", "if", "concurrency", "permissions", "cache-mode"}


def _check_call(job_id, job, key, rel, report, public, allow):
    """The checks of a job with a job-level `uses:` (a reusable workflow call), which has no runs-on of its own."""
    problem = _pin_problem(job["job_uses"])
    if problem:
        report.add("pinned-actions", "FAIL", rel, "%s calls a reusable workflow: %s" % (job_id, problem))
    if public and not _public_call_ok(job["job_uses"]):
        report.add("runs-on", "FAIL", rel, "%s: public repositories must never reach the self-hosted "
                   "runners: a called reusable workflow chooses its own runners, so only the central "
                   "workflow or a local ./.github/workflows file may be called" % job_id)
    extra = sorted(job["props"] - CALL_KEYS) + (["steps"] if job["steps"] and "steps" not in job["props"] else [])
    if extra or job["uses"]:
        report.add("workflow-parse", "FAIL", rel, "%s calls a reusable workflow (a job-level `uses:`) but also has %s; "
                   "GitHub supports only %s on a job that calls a reusable workflow, so this check cannot tell what "
                   "the job runs (it cannot be allowlisted); keep either the call with only those keys, or runs-on "
                   "and steps" % (job_id, ", ".join("`%s:`" % k for k in extra) or "a step `uses:`",
                                  ", ".join(sorted(CALL_KEYS))))
    if job["structure"]:  # a folded block scalar alone leaves the call modeled, as a literal one would
        reason = "cannot model this job (%s)" % job["structure"]
        if public:
            report.add("runs-on", "FAIL", rel, "%s: public repositories must never reach the self-hosted runners: %s, "
                       "so the workflow it calls cannot be confirmed; rewrite it in block style" % (job_id, reason))
        elif key not in allow:
            report.add("runs-on", "FAIL", rel, "%s: %s; rewrite it in block style or list '%s' in "
                       ".github/standards-allow.yml with a reason" % (job_id, reason, key))


def check_workflows(root, report, public=True):
    root = Path(root)
    wf_dir = root / ".github/workflows"
    if not wf_dir.is_dir():
        return
    try:
        allow = load_allow(root)
    except (OSError, UnicodeDecodeError) as e:
        report.add("workflow-parse", "WARN", ".github/standards-allow.yml",
                   "cannot read allowlist (%s); no exceptions applied" % type(e).__name__)
        allow = {}
    has_required, has_gitleaks, standards_covers = False, False, False
    gitleaks_problems = []
    # GitHub runs only top-level *.yml / *.yaml files; anything else must not be credited.
    files = sorted(p for p in wf_dir.iterdir() if p.suffix in (".yml", ".yaml") and not p.is_dir())
    for path in files:
        rel = str(path.relative_to(root))
        text = _read(path, rel, "workflow-parse", report, level="FAIL")
        if text is None:
            continue
        wf = parse_workflow(text)
        jobs, notes = wf["jobs"], wf["notes"]
        for note in notes:
            report.add("workflow-parse", "FAIL", rel, "%s; rewrite it in block style (it cannot be allowlisted)" % note)
        if not jobs:
            report.add("workflow-parse", "FAIL", rel, "found no job this check can read (a workflow needs `jobs:` "
                       "as a block mapping with at least one job); rewrite the file in block style")
        for msg in _needs_problems(jobs):
            report.add("workflow-parse", "FAIL", rel, "%s (GitHub rejects the workflow, so none of it runs)" % msg)
        if path.name == "standards.yml":
            problem = _caller_problem(wf)
            if problem:
                report.add("standards-workflow", "FAIL", rel, problem)
            else:
                standards_covers = True
        trig = _trigger_problem(wf)
        wf_problem = trig or _workflow_problem(wf)
        for job_id, job in jobs.items():
            key = "%s/%s" % (path.name, job_id)
            for d in job["dups"] + [d for s in job["steps"] for d in s["dups"]]:
                report.add("workflow-parse", "FAIL", rel, "%s: duplicate key '%s' (parsers may pick different "
                           "values); keep one" % (job_id, d))
            for line, kind in job["bad_uses"]:  # never allowlisted: the pin of an unread `uses:` cannot be checked
                if kind == "raw":
                    report.add("pinned-actions", "FAIL", rel, "%s cannot be modeled (%s), so every `uses:` token in "
                               "its lines (run scripts included) is pin-checked, and this line is not a pinned `uses:` "
                               "this check can read (%r); rewrite the job in block style"
                               % (job_id, job["reason"], line))
                    continue
                what = {"value": "a `uses:` that is not a one-line value this check can read",
                        "key": "a line this check cannot read as a plain `uses:` key, so a pin there cannot be checked",
                        "input": "a `uses:` under `with:` or `env:` in a job this check cannot model, so it may be a "
                                 "step whose pin cannot be checked"}[kind]
                report.add("pinned-actions", "FAIL", rel, "%s has %s (%r); write `uses: owner/repo@<40-hex sha> # "
                           "vX.Y.Z` as a plain key on one line" % (job_id, what, line))
            for ref in job["uses"]:  # every job, one that calls a reusable workflow included
                problem = _pin_problem(ref)
                if problem:
                    report.add("pinned-actions", "FAIL", rel, "%s uses %s (%s)" % (job_id, ref, problem))
            if job["job_uses"]:
                _check_call(job_id, job, key, rel, report, public, allow)
                continue
            if public:
                public_problem = _public_runs_on_problem(job)
                if public_problem:
                    report.add("runs-on", "FAIL", rel, "%s: %s" % (job_id, public_problem))
            if job["unparsed"]:
                reason = "cannot model this job (%s)" % job["reason"]
            elif job["runs_on"] != CANONICAL_RUNS_ON:
                reason = ("runs-on uses a matrix expression, which cannot be modeled" if "matrix." in (job["runs_on"] or "")
                          else None)
            else:
                reason = None
            if public and _public_runs_on_problem(job):
                pass  # already reported above; the allowlist never applies to runs-on in public mode
            elif reason and key not in allow:
                report.add("runs-on", "FAIL", rel, "%s: %s; rewrite it in block style or list '%s' in "
                           ".github/standards-allow.yml with a reason" % (job_id, reason, key))
            elif job["runs_on"] != CANONICAL_RUNS_ON and not reason and not job["unparsed"] and key not in allow:
                report.add("runs-on", "FAIL", rel, "%s does not use the canonical runs-on" % job_id)
            valid, problem = _gitleaks_job(job, wf_problem)
            if valid:
                has_gitleaks = True
            elif problem:
                gitleaks_problems.append((rel, job_id, problem))
            if job_id == "required" and path.name == CI_WORKFLOW:
                if job["unparsed"]:
                    pass  # already a runs-on FAIL unless allowlisted; an unmodeled aggregate is never credited
                else:
                    problem = _required_problem(job, wf)
                    if problem:
                        report.add("required-job", "FAIL", rel, "'required' is not a reliable aggregate: %s" % problem)
                    else:
                        has_required = True
        for job_id, job in jobs.items():
            named = job_id.lower() == "required" or may_name(job["name"] or "", "required")
            if named and path.name != CI_WORKFLOW:
                report.add("required-job", "FAIL", rel, "job %s: a job named `required` (id or display name) is "
                           "allowed only in .github/workflows/%s, where the aggregate is checked"
                           % (job_id, CI_WORKFLOW))
            elif named and job_id != "required":
                report.add("required-job", "FAIL", rel, "job %s would report a second check named `required` (id %r, "
                           "display name %r)" % (job_id, job_id, job["name"]))
        req = jobs.get("required") if path.name == CI_WORKFLOW else None
        if req and not req["unparsed"]:
            missing = [j for j in jobs if j != "required" and j not in req["needs"]]
            if missing:
                report.add("required-job", "FAIL", rel, "'required' must need every other job; missing: %s"
                           % ", ".join(missing))
    if not has_required:
        report.add("required-job", "FAIL", ".github/workflows",
                   "no usable job named 'required' in .github/workflows/%s (it must exist, be modelable, and take "
                   "one of the accepted forms: %s)" % (CI_WORKFLOW, REQ_FORMS))
    if not (has_gitleaks or standards_covers):
        report.add("gitleaks", "FAIL", ".github/workflows",
                   "gitleaks is not covered: either keep a valid `.github/workflows/standards.yml` (the central "
                   "workflow runs gitleaks over the full history) or add a local job whose scan step is exactly "
                   "`docker run --rm -v \"$PWD:/repo\" ghcr.io/gitleaks/gitleaks:vX.Y.Z@sha256:<digest> git /repo`")
        for rel, job_id, problem in gitleaks_problems:
            report.add("gitleaks", "FAIL", rel, "%s: %s" % (job_id, problem))


def check_pr_template(root, report):
    rel = ".github/pull_request_template.md"
    path = Path(root) / rel
    if not path.is_file():
        return
    text = _read(path, rel, "pr-template", report)
    if text is None:
        return
    lines = [l.strip() for l in text.splitlines()]
    for h in PR_HEADINGS:
        if h not in lines:
            report.add("pr-template", "FAIL", rel, "missing heading '%s'" % h)


def check_skill_version(root, report, version):
    if not version:
        return
    path = Path(root) / VERSION_FILE
    have = None
    if path.is_file():
        text = _read(path, VERSION_FILE, "skill-version", report)
        if text is None:
            return
        have = text.strip()
    if have != version:
        report.add("skill-version", "FAIL", VERSION_FILE,
                   "copy is %s, central check is %s; run /sync-repos" % (have or "missing", version))
