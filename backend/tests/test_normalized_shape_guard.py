"""Guard: only ``profile_view`` may name a parsed record's section keys.

Finding C1. ``profile_view`` owns the shape of ``normalized``, but callers kept unwrapping
it by hand — ``normalized.get("experience")``, ``parsed_data["projects"]`` — sometimes one
line below a ``profile_view`` call. Those reads do not fail loudly: after a parser rename
they simply return nothing, and every consumer that guessed a key silently degrades again
(the way ``target_role`` and ``experience_years`` did). The accessors' own tests cannot see
them, so this file scans ``backend/app`` instead.

The check is a small AST pass; the scan itself imports nothing from the app and uses the
standard library only.

* a literal-key ``dict.get("education")`` call or a literal-key ``record["education"]`` read
  (loads only — assignments to such a key are just dict construction) is an unwrap;
* reads off the derived bundle from ``profile_view.summary_fields(...)`` are not, because
  that bundle's ``skills``/``education``/``projects`` keys are its own contract;
* a few modules may name the keys on something that is not a parsed record — the allowlist
  below says why for each.

The positive and negative controls keep the scanner honest; the last two tests pin the
fallbacks the accessors made call sites responsible for.
"""
from __future__ import annotations

import ast
from pathlib import Path
from typing import List, Set, Tuple

APP_ROOT = Path(__file__).resolve().parents[1] / "app"

# The four sections `profile_view` exposes accessors for.
SECTION_KEYS = {"experience", "education", "projects", "skills"}

# Modules allowed to read these literal keys, and why. Keep this list short.
ALLOWED = {
    "resume/profile_view.py": "owns the normalized shape; the accessors live here",
    "resume/rule_parser.py": (
        "writes `normalized`; its section names come from the segmenter and its own "
        "extractors, not from a parsed record"
    ),
    "interview/generator.py": (
        "reads the session-context bundle it builds in the same function, not a parsed record"
    ),
}


def _call_name(node: ast.AST) -> str | None:
    """The final name of a call target: ``summary_fields`` or ``profile_view.summary_fields``."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return None


def _is_summary_bundle(node: ast.AST) -> bool:
    """True for ``summary_fields(...)`` — the derived bundle owns its own keys."""
    return isinstance(node, ast.Call) and _call_name(node.func) == "summary_fields"


def _bundle_names(tree: ast.AST) -> Set[str]:
    """Module names bound to the ``summary_fields`` bundle."""
    names: Set[str] = set()
    for node in ast.walk(tree):
        if not isinstance(node, (ast.Assign, ast.AnnAssign)) or node.value is None:
            continue
        if not _is_summary_bundle(node.value):
            continue
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        names.update(target.id for target in targets if isinstance(target, ast.Name))
    return names


def _unwrap_key(node: ast.AST) -> str | None:
    """The section key this node reads by hand, or None."""
    if isinstance(node, ast.Call):
        func = node.func
        if isinstance(func, ast.Attribute) and func.attr == "get" and node.args:
            key = node.args[0]
            if isinstance(key, ast.Constant) and key.value in SECTION_KEYS:
                return key.value
    if isinstance(node, ast.Subscript) and isinstance(node.ctx, ast.Load):
        key = node.slice
        if isinstance(key, ast.Constant) and key.value in SECTION_KEYS:
            return key.value
    return None


def hand_unwraps(source: str) -> List[Tuple[int, str]]:
    """Every hand read of a section key in ``source``: ``(line, expression)`` pairs."""
    tree = ast.parse(source)
    bundles = _bundle_names(tree)
    findings: List[Tuple[int, str]] = []
    for node in ast.walk(tree):
        if _unwrap_key(node) is None:
            continue
        base = node.func.value if isinstance(node, ast.Call) else node.value
        if _is_summary_bundle(base):
            continue
        if isinstance(base, ast.Name) and base.id in bundles:
            continue
        findings.append((getattr(node, "lineno", 0), ast.unparse(node)))
    return sorted(findings)


def test_no_module_unwraps_a_parsed_record_by_section_key():
    """Every section read goes through ``profile_view`` — nothing else names the keys."""
    offenders: List[str] = []
    for path in sorted(APP_ROOT.rglob("*.py")):
        relative = path.relative_to(APP_ROOT).as_posix()
        if relative in ALLOWED:
            continue
        for line, expression in hand_unwraps(path.read_text(encoding="utf-8")):
            offenders.append(f"{relative}:{line}: {expression}")

    assert not offenders, (
        "Hand-unwrapped a parsed-record section. Use profile_view's accessors "
        "(experience(), education(), projects(), skill_entries()). Only the modules in "
        "ALLOWED may name these keys:\n  " + "\n  ".join(offenders)
    )


def test_every_allowlist_entry_still_exists():
    """A stale allowlist entry is a hole nobody is watching."""
    missing = [path for path in ALLOWED if not (APP_ROOT / path).is_file()]
    assert not missing, f"ALLOWED names modules that no longer exist: {missing}"


def test_the_guard_flags_the_shapes_that_caused_the_leak():
    """Positive control: the exact shapes the finding listed are detected."""
    source = (
        "def build(parsed_data, normalized):\n"
        "    edu = parsed_data.get('education', [])\n"
        "    exp = normalized.get('experience')\n"
        "    proj = parsed_data['projects']\n"
        "    names = normalized.get('skills', [])\n"
    )
    assert [line for line, _ in hand_unwraps(source)] == [2, 3, 4, 5]


def test_the_guard_spares_the_derived_bundle_and_dict_construction():
    """Negative control: legitimate uses of the same words are not flagged."""
    source = (
        "def build(record, status):\n"
        "    profile = summary_fields(record)\n"
        "    skills = profile['skills']\n"
        "    fields = profile_view.summary_fields(record)['education']\n"
        "    status['skills'] = 'updated'\n"
        "    return {'skills': skills, 'education': fields, 'projects': []}\n"
    )
    assert hand_unwraps(source) == []


# ------------------------------------------------------------------ fallbacks


def test_confidence_scorer_keeps_the_unreadable_section_fallback():
    """The accessor collapses "omitted" and "unreadable"; the scorer still tells them apart.

    An empty section is a normal omission (0.40 education, 0.80 short-resume experience);
    a section body that is a dict instead of a list of entries is an extraction failure and
    must keep scoring 0.30, as the old ``.get("education")`` read did.
    """
    from app.resume.confidence_scorer import ConfidenceScorer

    scorer = ConfidenceScorer()
    assert scorer.score_education({"education": []}) == 0.40
    assert scorer.score_education({"education": {"institution": "IIT"}}) == 0.30
    assert scorer.score_experience({"experience": []}, resume_word_count=100) == 0.80
    assert scorer.score_experience(
        {"experience": {"company": "Acme"}}, resume_word_count=100
    ) == 0.30


def test_a_legacy_dict_shaped_section_reads_as_absent_instead_of_raising():
    """The Kaggle seed writes ``experience`` as a dict; consumers must degrade, not crash."""
    from types import SimpleNamespace

    from app.embedding_tasks import _build_applicant_payload
    from app.recommendation.scorers.document_scorer import DocumentScorer

    normalized = {
        "personal": {"name": "Kaggle Row"},
        "skills": [{"name": "Python"}],
        "education": [],
        "experience": {"years": "3", "current_title": "Dev"},
    }
    applicant = SimpleNamespace(
        parsed_record=SimpleNamespace(normalized=normalized),
        display_name="Kaggle Row",
        location_city="Pune",
        location_state="MH",
    )

    resume_text = DocumentScorer(embedder=None).build_resume_text(applicant)
    assert "0 years of experience" in resume_text
    assert "experience: not_provided" in _build_applicant_payload(applicant, normalized)
