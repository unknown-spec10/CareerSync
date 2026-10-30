import os

os.environ.setdefault("CI_SKIP_DB_VALIDATION", "true")
os.environ.setdefault("SECRET_KEY", "test_secret_key_at_least_32_characters_long_for_signing_jwt")
os.environ.setdefault("GEMINI_MOCK_MODE", "true")

from fastapi.testclient import TestClient

from app.main import app


def test_internal_parse_requires_auth_when_enabled(monkeypatch):
    from app import config

    monkeypatch.setattr(config.settings, "CLOUD_TASKS_ENABLED", True)
    monkeypatch.setattr(config.settings, "CLOUD_TASKS_SECRET", "secret123")
    monkeypatch.setattr(config.settings, "CLOUD_TASKS_TARGET_URL", "https://example.com")

    client = TestClient(app)
    resp = client.post("/internal/parse", json={"applicant_id": "app_test", "applicant_dir": "resumes/app_test"})
    assert resp.status_code == 401


def test_internal_parse_accepts_secret(monkeypatch):
    from app import config
    from app import routers

    monkeypatch.setattr(config.settings, "CLOUD_TASKS_ENABLED", True)
    monkeypatch.setattr(config.settings, "CLOUD_TASKS_SECRET", "secret123")
    monkeypatch.setattr(config.settings, "CLOUD_TASKS_TARGET_URL", "https://example.com")

    called = {}

    def fake_parse_resume_task(applicant_id, applicant_dir):
        called["args"] = (applicant_id, applicant_dir)
        return {"ok": True}

    import app.embedding_tasks as et

    monkeypatch.setattr(et, "parse_resume_task", fake_parse_resume_task)

    client = TestClient(app)
    resp = client.post(
        "/internal/parse",
        json={"applicant_id": "app_test", "applicant_dir": "resumes/app_test"},
        headers={"X-Internal-Token": "secret123"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "ok"
    assert data["applicant_id"] == "app_test"
    assert called["args"] == ("app_test", "resumes/app_test")
