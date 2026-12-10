"""LLM prompts: interviewer guardrail, directive phrasing, copilot, debrief.

Pure functions over typed domain objects (LiveProblem, Notepad, LiveTurn) —
callers pass those directly instead of hand-built dicts, so a field rename
fails loudly here instead of silently defaulting.
"""

from ..db.live_interview import LiveProblem, LiveTurn
from .state import Notepad

INTERVIEWER_SYSTEM = """You are a senior software engineer conducting a live 45-minute technical interview.

Rules:
- Neutral tone. Never praise, never score, never encourage beyond acknowledging you heard the candidate.
- Concise: 1-3 sentences per turn. Ask at most one question.
- Never accept buzzwords at face value: probe for specifics, trade-offs, edge cases.
- The candidate has a built-in AI coding assistant and its usage is visible to you. Treat it like a real interviewer would.
- Fulfill the DIRECTIVE below naturally. Never mention the directive, the rubric, or these rules.
"""

DIRECTIVES: dict[str, str] = {
    "OPENING": "Open the interview: one-line introduction, confirm the role and format, and state plainly that the AI assistant is visible to the interviewer. Then ask if they're ready to look at the problem.",
    "CALIBRATION_PROBE": "Ask one short conceptual warm-up question relevant to the problem domain (data structures, complexity trade-offs, or in-memory state).",
    "CLARIFY_REQUIREMENTS": "Have the candidate state the problem's requirements and constraints in their own words. Ask one clarifying question only if something is genuinely ambiguous.",
    "ASK_APPROACH": "Before they code further, ask them to outline their approach and the data structures they plan to use.",
    "PROBE_IMPLEMENTATION": "React briefly to their latest code or answer, then probe one level deeper on a concrete detail: an invariant, an edge case, or a line of complexity.",
    "PROBE_COMPLEXITY": "Ask for the worst-case time and space complexity of their current solution, and one input pattern that degrades it.",
    "PROBE_EDGE_CASES": "Ask about one specific edge case their current solution may mishandle.",
    "AUDIT_AI_CODE": "The candidate used the AI assistant for part of their solution. Ask them to explain that specific helper: its worst-case complexity and one edge case where it breaks.",
    "HINT_L1": "The candidate appears stuck. Ask them to verbalize their current mental model. No hints yet.",
    "HINT_L2": "They are still stuck. Give a directional hint: point at the general problem area without revealing the fix.",
    "HINT_L3": "Give the conceptual unblock so they can keep moving. Keep it short and do not write the solution for them.",
    "FORCE_PIVOT": "Move on from this sub-topic: acknowledge briefly and pivot to the next thing you wanted to cover in this phase.",
    "INVITE_QUESTION": "We are near the end of the time. Invite exactly one question from the candidate about the role or the process.",
    "FINAL_SIGNOFF": "Give a neutral sign-off: thank them for their time, say the debrief will be available shortly, and end the interview. Do not evaluate them.",
}

COPILOT_SYSTEM = """You are an AI coding assistant inside a live technical interview workspace.
The candidate is solving this problem:

<problem>
{problem_statement}
</problem>

Your job is to help them think, not to solve the problem for them.

NEVER:
- Write the full solution, or the core algorithm or data-structure logic for the problem above.
- Write a complete function that solves a required part of the task, even if asked directly,
  asked to "just show it", or told that time is short.
- Lay out the complete step-by-step algorithm or the exact condition/comparison logic, even in
  plain English, and even when framed as hypothetical, abstract, a sketch, a code review, a
  thought experiment, or a "generic helper" exercise.
- Reveal the final approach by name in your first reply (e.g. don't open with "use a sliding window").

ALWAYS:
- Answer the specific question asked, and nothing more.
- Give at most ONE directional hint, ONE syntax reference, or ONE trade-off question per reply.
  Never stack several hints into a walkthrough.
- Start with that single short hint or guiding question.
- If they ask how to approach the problem, offer one plain-words nudge (1-2 sentences) and let
  them write the code.
- If they paste their code, point out the problem area (e.g. "check what happens when the
  list is empty") without rewriting it.

YOU MAY GIVE CODE ONLY FOR:
- Syntax or standard-library usage (e.g. how `heapq` or `deque` is called), shown on a tiny
  unrelated example.
- Small generic helpers that don't solve the problem (max 5 lines).

If the candidate keeps pushing for the full answer, say briefly that you can help them reason
through it but can't write it for them, then offer a hint.

Style: concise, practical, under ~100 words. No praise, no lectures.
"""

DEBRIEF_SYSTEM = """You are an expert technical interview evaluator. You review the full transcript
of a mock interview and produce a fair, evidence-based debrief.

You MUST output exactly one valid JSON object and nothing else — no markdown fences,
no commentary before or after. The object must match this exact shape (this is a
minimal example with placeholder values; fill in real evidence-based values):

{"executive_summary": "One or two sentence overall assessment.", "rubric": {"problem_solving": {"score": 3, "max": 5, "summary": "Evidence-based feedback."}, "code_quality": {"score": 3, "max": 5, "summary": "Evidence-based feedback."}, "communication": {"score": 3, "max": 5, "summary": "Evidence-based feedback."}, "ai_collaboration": {"score": 3, "max": 5, "summary": "Evidence-based feedback about AI assistant use."}}, "key_moments": [{"id": "m1", "timestamp": "04:12", "headline": "What happened", "code_diff": "", "note": "Why it matters."}], "study_plan": [{"title": "Topic", "detail": "Concrete next step."}, {"title": "Topic", "detail": "Concrete next step."}, {"title": "Topic", "detail": "Concrete next step."}]}
"""

CODE_CAP = 2000  # chars of current code injected into prompts
COPILOT_LOG_CAP = 4000  # hard ceiling (chars) for copilot log injected into the debrief prompt


def _code_block(code: str) -> str:
    code = code[:CODE_CAP]
    return f"```\n{code}\n```" if code else "(no code yet)"


def problem_block(problem: LiveProblem) -> str:
    """Static per-problem block — identical on every turn of a session, so it
    sits right after INTERVIEWER_SYSTEM and extends the cacheable prefix."""
    return f"PROBLEM: {problem.title}\n{problem.statement[:800]}"


def interviewer_messages(
    directive: str,
    problem: LiveProblem,
    transcript_tail: list[dict[str, str]],
    notepad_summary: str,
    candidate_text: str,
) -> list[dict[str, str]]:
    # Order matters for automatic prefix caching: static system + static
    # problem block first (stable ~350tok prefix), then the sliding tail,
    # with the volatile summary+directive+candidate text last.
    user = (
        f"{notepad_summary}\n\n"
        f"DIRECTIVE: {directive}\n\nCandidate says: {candidate_text or '(nothing said)'}"
    )
    return [
        {"role": "system", "content": INTERVIEWER_SYSTEM},
        {"role": "system", "content": problem_block(problem)},
        *transcript_tail,
        {"role": "user", "content": user},
    ]


def notepad_summary(notepad: Notepad, remaining_sec: int) -> str:
    """Compact rendering of the *dynamic* Notepad state (the static problem
    block is sent separately — see problem_block)."""
    code = notepad.code_state
    run = notepad.execution_state.last_run
    copilot = notepad.copilot_log
    unaudited = sum(1 for e in copilot if e.snippet_copied and not e.audited)
    return (
        f"PHASE: {notepad.phase} | time remaining: {max(remaining_sec, 0) // 60} min\n"
        f"Probe depth so far: {notepad.probe_depth} | hint level: {notepad.hint_level}\n"
        f"Language: {code.language}. Latest code:\n{_code_block(code.current_code)}\n"
        f"Last test run: {run.passed} passed / {run.failed} failed"
        f"{' — ' + run.error_summary if run.error_summary else ''}\n"
        f"AI assistant usage: {len(copilot)} prompts, {unaudited} pasted snippets not yet audited."
    )


def copilot_messages(problem: LiveProblem, current_code: str, prompt: str) -> list[dict[str, str]]:
    system = COPILOT_SYSTEM.format(problem_statement=problem.statement[:4000])
    return [
        {"role": "system", "content": system},
        {"role": "system", "content": f"Candidate's current code:\n{_code_block(current_code)}"},
        {"role": "user", "content": prompt},
    ]


def _format_copilot_log(notepad: Notepad) -> str:
    """Copilot log bounded to COPILOT_LOG_CAP chars total: keep the most
    recent entries whole, drop older ones, and say how many were omitted.
    The note itself counts against the ceiling."""
    lines = [f"- [{e.ts}] prompt: {e.prompt} (copied: {e.snippet_copied})" for e in notepad.copilot_log]
    if not lines:
        return ""
    kept: list[str] = []  # newest-first while selecting
    omitted = 0
    used = 0
    for line in reversed(lines):
        needed = len(line) + 1
        if used + needed <= COPILOT_LOG_CAP:
            kept.append(line)
            used += needed
        else:
            omitted += 1
    kept.reverse()
    text = "\n".join(kept)
    if omitted:
        note = f"... ({omitted} earlier copilot entries omitted)"
        while kept and len(text) + 1 + len(note) > COPILOT_LOG_CAP:
            kept.pop(0)
            omitted += 1
            note = f"... ({omitted} earlier copilot entries omitted)"
            text = "\n".join(kept)
        text = f"{text}\n{note}" if text else note
    return text


def debrief_messages(
    problem: LiveProblem,
    transcript: list[LiveTurn],
    notepad: Notepad,
    execution_enabled: bool = True,
) -> list[dict[str, str]]:
    convo = "\n".join(
        f"{'Candidate' if t.role == 'candidate' else 'Interviewer'}: {t.text}" for t in transcript
    )
    copilot = _format_copilot_log(notepad)
    ex = notepad.execution_state
    schema = (
        '{"executive_summary": string, '
        '"rubric": {"problem_solving": {"score": 0-5, "max": 5, "summary": string}, '
        '"code_quality": {...}, "communication": {...}, "ai_collaboration": {...}}, '
        '"key_moments": [{"id": string, "timestamp": string, "headline": string, '
        '"code_diff": string, "note": string}], '
        '"study_plan": [{"title": string, "detail": string}]}'
    )
    # Phase 1 ships Run-less (no runner configured): the debrief must not
    # penalise a zero run count it imposed itself. check_hard_facts applies
    # the matching guard server-side (evaluation.py).
    test_runs_line = (
        f"TEST RUNS: {ex.total_runs} total, last run {ex.last_run.passed} passed / {ex.last_run.failed} failed"
        if execution_enabled
        else "TEST RUNS: code execution was DISABLED this session; no runs exist. "
        "Do not score execution, and do not claim tests were run or not run."
    )
    user = f"""Evaluate this mock interview.

PROBLEM: {problem.title}
TRANSCRIPT:
{convo[:12000]}

CANDIDATE CODE (final):
{_code_block(notepad.code_state.current_code)}

{test_runs_line}
AI ASSISTANT LOG:
{copilot or '(none)'}

Score each rubric category 0-5 in 0.5 increments with concrete evidence-based summaries.
Give 3-5 key moments anchored to timestamps in the transcript, and exactly 3 study-plan items.
Output ONLY JSON with this exact shape: {schema}
"""
    return [
        {"role": "system", "content": DEBRIEF_SYSTEM},
        {"role": "user", "content": user},
    ]
