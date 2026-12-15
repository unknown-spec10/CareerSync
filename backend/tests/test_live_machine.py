"""Live-interview deterministic machine — ported from Cadence test_machine.py.

The machine is pure: phase clocks, directive priority, hint ladder, anti-loop.
These pin the port so a transcription error fails here, not mid-interview.
"""

from app.live_interview.machine import current_phase, phase_for, select_directive
from app.live_interview.state import Notepad, Phase


def test_phase_is_purely_clock_driven():
    assert phase_for(0) is Phase.INTRO
    assert phase_for(160) is Phase.CALIBRATION
    assert phase_for(1000) is Phase.CORE_TASK
    assert phase_for(2100) is Phase.STRESS_TEST
    assert phase_for(2600) is Phase.WRAP_UP
    assert phase_for(99999) is Phase.WRAP_UP


def test_phase_never_goes_backwards():
    notepad = Notepad(phase=Phase.CORE_TASK)
    assert current_phase(10, 2700, notepad) is Phase.CORE_TASK


def test_intro_accelerates_after_two_turns():
    notepad = Notepad(phase=Phase.INTRO, turns_in_phase=2)
    assert current_phase(10, 2700, notepad) is Phase.CALIBRATION


def test_low_time_steers_to_wrap_up():
    notepad = Notepad(phase=Phase.CORE_TASK)
    assert current_phase(2450, 2700, notepad) is Phase.WRAP_UP


def test_queued_audit_directive_wins():
    notepad = Notepad(pending_directives=["AUDIT_AI_CODE"])
    directive, ended = select_directive(notepad, "USER_MESSAGE", time_over=False)
    assert directive == "AUDIT_AI_CODE"
    assert notepad.pending_directives == []
    assert not ended


def test_stuck_trigger_climbs_hint_ladder():
    notepad = Notepad()
    for expected in ("HINT_L1", "HINT_L2", "HINT_L3"):
        directive, _ = select_directive(notepad, "IDLE_TRIGGER", time_over=False)
        assert directive == expected
    assert notepad.hint_level == 3
    assert notepad.rubric_signals["needed_heavy_hint"] == "FLAGGED"
    # caps at L3
    directive, _ = select_directive(notepad, "FAILURE_TRIGGER", time_over=False)
    assert directive == "HINT_L3"


def test_probe_depth_pivots_at_three():
    notepad = Notepad(phase=Phase.CALIBRATION, probe_depth=3)
    directive, _ = select_directive(notepad, "USER_MESSAGE", time_over=False)
    assert directive == "FORCE_PIVOT"
    assert notepad.probe_depth == 0


def test_wrap_up_ends_interview_on_second_turn():
    notepad = Notepad(phase=Phase.WRAP_UP)
    directive, ended = select_directive(notepad, "USER_MESSAGE", time_over=False)
    assert (directive, ended) == ("INVITE_QUESTION", False)
    notepad.turns_in_phase += 1
    directive, ended = select_directive(notepad, "USER_MESSAGE", time_over=False)
    assert (directive, ended) == ("FINAL_SIGNOFF", True)


def test_time_over_always_signs_off():
    notepad = Notepad(phase=Phase.CORE_TASK)
    directive, ended = select_directive(notepad, "USER_MESSAGE", time_over=True)
    assert (directive, ended) == ("FINAL_SIGNOFF", True)
