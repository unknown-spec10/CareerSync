"""Deterministic Interviewer Engine state machine (Plan §4).

Pure functions over the Notepad — the LLM never decides pacing, phases,
or probing depth. select_directive() emits exactly one directive per turn.
"""

from .state import DEFAULT_DURATION_SEC, Notepad, Phase

PHASE_ORDER = list(Phase)

# Cumulative fraction of the interview at which each phase ends, defined
# against the default 45-min duration (150s / 510s / 1950s / 2490s / 2700s)
# and scaled to whatever duration_sec the problem carries.
PHASE_END_FRACTION = {
    Phase.INTRO: 150 / 2700,
    Phase.CALIBRATION: 510 / 2700,  # +6 min
    Phase.CORE_TASK: 1950 / 2700,  # +24 min
    Phase.STRESS_TEST: 2490 / 2700,  # +9 min
    Phase.WRAP_UP: 1.0,  # +3.5 min
}

# Turn-based early exits (before the phase's time cap).
MIN_TURNS = {Phase.INTRO: 2, Phase.CALIBRATION: 4}

STUCK_TRIGGERS = {"IDLE_TRIGGER", "FAILURE_TRIGGER"}

# Low-time warning: steer to WRAP_UP with this fraction remaining (Plan §4.2;
# 300s of the default 2700s).
LOW_TIME_FRACTION = 300 / 2700


def phase_for(elapsed_sec: int, duration_sec: int = DEFAULT_DURATION_SEC) -> Phase:
    for phase, fraction in PHASE_END_FRACTION.items():
        if elapsed_sec < fraction * duration_sec:
            return phase
    return Phase.WRAP_UP


def current_phase(elapsed_sec: int, duration_sec: int, notepad: Notepad) -> Phase:
    """Clock-driven phase, never going backwards; accelerated by early-exit
    turn counts, and by the low-time warning."""
    phase = max((phase_for(elapsed_sec, duration_sec), notepad.phase), key=PHASE_ORDER.index)
    if (
        duration_sec - elapsed_sec <= LOW_TIME_FRACTION * duration_sec
        and phase is not Phase.WRAP_UP
    ):
        phase = Phase.WRAP_UP
    if phase == notepad.phase and notepad.turns_in_phase >= MIN_TURNS.get(phase, float("inf")):
        phase = PHASE_ORDER[PHASE_ORDER.index(phase) + 1]
    return phase


def select_directive(notepad: Notepad, trigger: str, time_over: bool) -> tuple[str, bool]:
    """Returns (directive, phase_ended) for this turn. Mutates notepad.

    Priority: queued audits > final signoff > stuck escalation >
    anti-loop pivot > phase defaults (Plan §4.2).
    """
    if notepad.pending_directives:
        return notepad.pending_directives.pop(0), False

    if time_over or (notepad.phase is Phase.WRAP_UP and notepad.turns_in_phase >= 1):
        return "FINAL_SIGNOFF", True

    if trigger in STUCK_TRIGGERS:
        notepad.hint_level = min(3, notepad.hint_level + 1)
        if notepad.hint_level == 3:
            notepad.rubric_signals["needed_heavy_hint"] = "FLAGGED"
        return f"HINT_L{notepad.hint_level}", False

    if notepad.probe_depth >= 3:  # anti-loop: mark unresolved and pivot
        notepad.probe_depth = 0
        return "FORCE_PIVOT", False

    if notepad.phase is Phase.INTRO:
        return "OPENING", False

    if notepad.phase is Phase.CALIBRATION:
        notepad.probe_depth += 1
        return "CALIBRATION_PROBE", False

    if notepad.phase is Phase.CORE_TASK:
        if notepad.turns_in_phase == 0:
            notepad.rubric_signals["clarified_requirements"] = "VERIFIED"
            return "CLARIFY_REQUIREMENTS", False
        if notepad.turns_in_phase == 1:
            return "ASK_APPROACH", False
        notepad.probe_depth += 1
        return "PROBE_IMPLEMENTATION", False

    if notepad.phase is Phase.STRESS_TEST:
        if any(e.snippet_copied and not e.audited for e in notepad.copilot_log):
            return "AUDIT_AI_CODE", False
        return "PROBE_COMPLEXITY" if notepad.turns_in_phase % 2 == 0 else "PROBE_EDGE_CASES", False

    # WRAP_UP, first turn
    return "INVITE_QUESTION", False


def after_turn(notepad: Notepad, directive: str) -> None:
    """Post-stream bookkeeping once the interviewer's reply has landed."""
    if directive == "AUDIT_AI_CODE":
        for entry in notepad.copilot_log:
            if entry.snippet_copied and not entry.audited:
                entry.audited = True
        notepad.rubric_signals["ai_code_understood"] = "PROBED"
