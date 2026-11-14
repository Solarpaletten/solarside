"""G-P+ — user content must never reach logs (SQL echo, aiosqlite, exceptions,
raw model output, translate-air previews, third-party HTTP loggers)."""
import logging

import pytest
import structlog
from sqlalchemy import text as sql_text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from solar_core.ai.providers.base import AICompletion
from solar_core.config import Settings
from solar_core.db.models import Base, SolarAction, SolarDocument
from solar_core.db.session import engine_kwargs

ORIG = "CONV-SECRET-ORIGINAL"
RES = "CONV-SECRET-RESULT"


def _settings(**kw) -> Settings:
    return Settings(_env_file=None, **kw)


def _flat(events) -> str:
    return repr(events)


# 1 · 2 — configuration semantics
def test_sql_echo_default_off():
    assert _settings().sql_echo is False
    assert engine_kwargs(_settings())["echo"] is False


def test_debug_true_does_not_enable_echo():
    s = _settings(debug=True, env="development")
    assert engine_kwargs(s)["echo"] is False
    assert engine_kwargs(s)["hide_parameters"] is True


async def _insert_both(eng, marker_text=ORIG, marker_result=RES):
    async with eng.begin() as c:
        await c.run_sync(Base.metadata.create_all)
    S = async_sessionmaker(eng, class_=AsyncSession, expire_on_commit=False)
    async with S() as s:
        d = SolarDocument(id="d1", title=marker_text[:10], selected_text=marker_text, ai_result={"translation": marker_result})
        s.add(d)
        await s.flush()
        s.add(SolarAction(id="a1", document_id="d1", type="translate", payload={"note": marker_text}, result={"translation": marker_result}))
        await s.commit()


# 3 · 9 — explicit echo ON logs SQL text but never parameters (solar_documents + solar_actions)
@pytest.mark.asyncio
async def test_explicit_echo_hides_parameters(caplog):
    caplog.set_level(logging.DEBUG)
    eng = create_async_engine("sqlite+aiosqlite:///:memory:", **engine_kwargs(_settings(sql_echo=True)))
    await _insert_both(eng)
    await eng.dispose()
    log = caplog.text
    assert "INSERT INTO solar_documents" in log and "INSERT INTO solar_actions" in log
    assert ORIG not in log and RES not in log
    assert "hide_parameters" in log


# 4 — root DEBUG: aiosqlite must not print statement parameters
@pytest.mark.asyncio
async def test_root_debug_does_not_leak_via_aiosqlite(caplog, monkeypatch):
    from solar_core.core import logging as solar_logging
    monkeypatch.setattr(solar_logging, "get_settings", lambda: _settings(log_level="DEBUG"))
    solar_logging.setup_logging()
    caplog.set_level(logging.DEBUG)
    assert logging.getLogger("aiosqlite").getEffectiveLevel() >= logging.WARNING
    eng = create_async_engine("sqlite+aiosqlite:///:memory:", **engine_kwargs(_settings()))
    await _insert_both(eng)
    await eng.dispose()
    assert ORIG not in caplog.text and RES not in caplog.text


# 5 — DB error text must not carry parameters (exception message itself)
@pytest.mark.asyncio
async def test_db_error_message_hides_parameters():
    eng = create_async_engine("sqlite+aiosqlite:///:memory:", **engine_kwargs(_settings()))
    await _insert_both(eng)
    S = async_sessionmaker(eng, class_=AsyncSession)
    with pytest.raises(IntegrityError) as ei:
        async with S() as s:
            s.add(SolarDocument(id="d1", title="x", selected_text=ORIG + "-DUP"))
            await s.commit()
    await eng.dispose()
    assert ORIG not in str(ei.value)


# 5b — process route: persistence failure is logged without exception text
@pytest.mark.asyncio
async def test_process_persist_skipped_has_no_exception_text(client, auth_headers, monkeypatch):
    from solar_core.actions.base import ActionResult
    from solar_core.api.routes import process as process_routes
    from solar_core.documents.service import DocumentService

    class FakeAction:
        async def execute(self, ctx):
            return ActionResult(success=True, data={"translation": RES}, provider="anthropic", model="m")

    class FakeRegistry:
        def get(self, name):
            return FakeAction()

    async def boom(self, **kw):
        raise RuntimeError(f"db down near {ORIG}")

    monkeypatch.setattr(process_routes, "get_registry", lambda: FakeRegistry())
    monkeypatch.setattr(DocumentService, "create", boom)
    with structlog.testing.capture_logs() as events:
        r = await client.post("/v1/process", json={"action": "translate", "text": ORIG, "language": "ru"}, headers=auth_headers)
    assert r.status_code == 200
    ev = [e for e in events if e.get("event") == "process_persist_skipped"]
    assert ev and "detail" not in ev[0] and ev[0].get("error_type") == "RuntimeError"
    assert ORIG not in _flat(events) and RES not in _flat(events)


# 6 — JSON parse failure must not log the raw model response
def test_json_parse_failure_logs_no_raw():
    from solar_core.actions.base import BaseAction
    with structlog.testing.capture_logs() as events:
        BaseAction._parse_json_response(f"not json {RES}")
    ev = [e for e in events if e.get("event") == "action_json_parse_failed"]
    assert ev and "raw" not in ev[0] and ev[0].get("raw_length") > 0
    assert RES not in _flat(events)


# 7 · 8 — translate-air: no Original preview, no Result preview
@pytest.mark.asyncio
async def test_translate_air_logs_no_text_previews(client, auth_headers, monkeypatch):
    from solar_core.api.routes import translate_air as ta

    async def fake_complete_text(self, **kw):
        return AICompletion(text=RES, provider="anthropic", model="claude-haiku")

    monkeypatch.setattr(ta.AIOrchestrator, "complete_text", fake_complete_text)
    with structlog.testing.capture_logs() as events:
        r = await client.post("/v1/translate-air", json={"text": ORIG, "target_language": "de"}, headers=auth_headers)
    assert r.status_code == 200
    names = {e.get("event") for e in events}
    assert {"translate_air_request", "translate_air_ok"} <= names
    for e in events:
        assert "text_preview" not in e and "result_preview" not in e
    assert ORIG not in _flat(events) and RES not in _flat(events)


# L6 — third-party HTTP loggers stay quiet (Telegram bot token lives in the URL path)
def test_http_client_loggers_silenced(monkeypatch):
    from solar_core.core import logging as solar_logging
    monkeypatch.setattr(solar_logging, "get_settings", lambda: _settings(log_level="DEBUG"))
    solar_logging.setup_logging()
    for name in ("httpx", "httpcore", "aiosqlite"):
        assert logging.getLogger(name).getEffectiveLevel() >= logging.WARNING
