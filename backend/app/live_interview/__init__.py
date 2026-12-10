"""Live interview (Cadence engine port): deterministic interviewer machine,
Notepad session state, coach-mode copilot, poll-driven debrief.

Engine modules (machine/state/prompts/evaluation/schemas) are pure ports;
HTTP wiring lands in sessions/turns modules. Nothing here imports the old
``app.interview`` package — downstream adapters repoint at cutover.
"""
