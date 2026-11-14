"""Tests for POST /v1/stt and the OpenAI STT client (CONVERSATION-R0).

Offline only: the provider call is mocked (route tests) or served by an
httpx.MockTransport (client tests). No network, no real key, no audio stored.
"""
import tempfile
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from solar_core.config import get_ai_keys, get_settings
from solar_core.core import auth as auth_module
from solar_core.stt import STTError
from solar_core.stt import openai_stt

WEBM = b"\x1a\x45\xdf\xa3" + b"\x00" * 2000          # EBML header + filler
OGG = b"OggS" + b"\x00" * 500
WAV = b"RIFF" + b"\x00\x00\x00\x00" + b"WAVE" + b"\x00" * 100


@pytest.fixture(autouse=True)
def _fresh_rate_limit():
    """The module-level limiter is shared by the whole test session."""
    auth_module._limiter._hits.clear()
    yield
    auth_module._limiter._hits.clear()


@pytest.fixture
def mock_transcribe():
    with patch("solar_core.api.routes.stt.transcribe", new=AsyncMock(return_value="Guten Tag, wie geht es Ihnen?")) as m:
        yield m


def _files(data=WEBM, ctype="audio/webm;codecs=opus", name="utterance.webm"):
    return {"audio": (name, data, ctype)}


async def test_stt_happy_path_webm(client, auth_headers, mock_transcribe):
    r = await client.post("/v1/stt", headers=auth_headers, files=_files(), data={"language": "de"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["text"] == "Guten Tag, wie geht es Ihnen?"
    assert body["language"] == "de"
    assert body["provider"] == "openai"
    assert body["model"] == "gpt-4o-mini-transcribe"
    assert body["audio_bytes"] == len(WEBM)
    kwargs = mock_transcribe.await_args.kwargs
    assert kwargs["language"] == "de" and kwargs["content_type"] == "audio/webm"
    assert kwargs["filename"] == "utterance.webm"
    assert mock_transcribe.await_args.args[0] == WEBM


async def test_stt_auto_language_sends_no_hint(client, auth_headers, mock_transcribe):
    r = await client.post("/v1/stt", headers=auth_headers, files=_files(OGG, "audio/ogg"))
    assert r.status_code == 200
    assert r.json()["language"] is None
    assert mock_transcribe.await_args.kwargs["language"] is None


async def test_stt_requires_api_key(client, mock_transcribe):
    r = await client.post("/v1/stt", files=_files())
    assert r.status_code == 401
    mock_transcribe.assert_not_awaited()


@pytest.mark.parametrize(
    "files,status,code",
    [
        ({"other": ("x.webm", WEBM, "audio/webm")}, 400, "STT_EMPTY_AUDIO"),
        ({"audio": ("x.webm", b"", "audio/webm")}, 400, "STT_EMPTY_AUDIO"),
        ({"audio": ("x.txt", b"hello world", "text/plain")}, 400, "STT_UNSUPPORTED_FORMAT"),
        ({"audio": ("x.webm", b"not-really-webm", "audio/webm")}, 400, "STT_UNSUPPORTED_FORMAT"),
    ],
)
async def test_stt_rejects_bad_audio(client, auth_headers, mock_transcribe, files, status, code):
    r = await client.post("/v1/stt", headers=auth_headers, files=files)
    assert r.status_code == status
    assert r.json()["error"] == code
    mock_transcribe.assert_not_awaited()


async def test_stt_rejects_unsupported_language(client, auth_headers, mock_transcribe):
    r = await client.post("/v1/stt", headers=auth_headers, files=_files(), data={"language": "fr"})
    assert r.status_code == 400 and r.json()["error"] == "STT_UNSUPPORTED_LANGUAGE"
    mock_transcribe.assert_not_awaited()


async def test_stt_rejects_too_large(client, auth_headers, mock_transcribe):
    big = b"\x1a\x45\xdf\xa3" + b"\x00" * (get_settings().stt_max_bytes)
    r = await client.post("/v1/stt", headers=auth_headers, files=_files(big))
    assert r.status_code == 413 and r.json()["error"] == "STT_TOO_LARGE"
    mock_transcribe.assert_not_awaited()


@pytest.mark.parametrize(
    "error,status",
    [
        (STTError("STT_PROVIDER_ERROR", "Speech provider returned HTTP 500.", 502), 502),
        (STTError("STT_TIMEOUT", "Speech recognition timed out.", 504), 504),
        (STTError("STT_DISABLED", "Speech recognition is not configured on Solar Core.", 503), 503),
    ],
)
async def test_stt_maps_provider_errors(client, auth_headers, error, status):
    with patch("solar_core.api.routes.stt.transcribe", new=AsyncMock(side_effect=error)):
        r = await client.post("/v1/stt", headers=auth_headers, files=_files())
    assert r.status_code == status
    assert r.json()["error"] == error.code


async def test_stt_upload_stays_in_memory(client, auth_headers, mock_transcribe, monkeypatch):
    """A 1.5 MiB upload must not roll over to a temporary file."""
    def _no_disk(*a, **k):
        raise AssertionError("audio was spooled to disk")
    monkeypatch.setattr(tempfile, "TemporaryFile", _no_disk)
    monkeypatch.setattr(tempfile, "NamedTemporaryFile", _no_disk)
    audio = b"\x1a\x45\xdf\xa3" + b"\x00" * (1536 * 1024)
    r = await client.post("/v1/stt", headers=auth_headers, files=_files(audio))
    assert r.status_code == 200, r.text
    assert r.json()["audio_bytes"] == len(audio)


async def test_stt_logs_no_audio_and_no_transcript(client, auth_headers, mock_transcribe, capsys):
    marker = b"\x1a\x45\xdf\xa3SECRET-AUDIO-MARKER" + b"\x00" * 100
    r = await client.post("/v1/stt", headers=auth_headers, files=_files(marker))
    assert r.status_code == 200
    out = capsys.readouterr()
    logs = out.out + out.err
    assert "SECRET-AUDIO-MARKER" not in logs
    assert "Guten Tag" not in logs


# ───────── OpenAI client (httpx.MockTransport) ─────────

def _with_key(monkeypatch, key="sk-test-not-real"):
    monkeypatch.setenv("OPENAI_API_KEY", key)
    get_ai_keys.cache_clear()


async def test_client_sends_expected_request(monkeypatch):
    _with_key(monkeypatch)
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        seen["body"] = request.read()
        return httpx.Response(200, json={"text": "  Привет  "})

    text = await openai_stt.transcribe(WEBM, filename="utterance.webm", content_type="audio/webm",
                                      language="ru", transport=httpx.MockTransport(handler))
    assert text == "Привет"
    assert seen["url"] == openai_stt.OPENAI_TRANSCRIPTIONS_URL
    assert seen["auth"] == "Bearer sk-test-not-real"
    assert b'name="model"' in seen["body"] and b"gpt-4o-mini-transcribe" in seen["body"]
    assert b'name="language"' in seen["body"] and b"ru" in seen["body"]
    assert b'filename="utterance.webm"' in seen["body"]


async def test_client_without_language_sends_no_language_field(monkeypatch):
    _with_key(monkeypatch)
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["body"] = request.read()
        return httpx.Response(200, json={"text": "Hello"})

    await openai_stt.transcribe(WEBM, filename="u.webm", content_type="audio/webm", transport=httpx.MockTransport(handler))
    assert b'name="language"' not in seen["body"]


@pytest.mark.parametrize(
    "handler,code,status",
    [
        (lambda req: httpx.Response(500, json={"error": {"message": "boom"}}), "STT_PROVIDER_ERROR", 502),
        (lambda req: httpx.Response(200, content=b"not json"), "STT_PROVIDER_ERROR", 502),
        (lambda req: (_ for _ in ()).throw(httpx.ReadTimeout("slow", request=req)), "STT_TIMEOUT", 504),
        (lambda req: (_ for _ in ()).throw(httpx.ConnectError("down", request=req)), "STT_PROVIDER_ERROR", 502),
    ],
)
async def test_client_maps_failures(monkeypatch, handler, code, status):
    _with_key(monkeypatch)
    with pytest.raises(STTError) as exc:
        await openai_stt.transcribe(WEBM, filename="u.webm", content_type="audio/webm",
                                    transport=httpx.MockTransport(handler))
    assert exc.value.code == code and exc.value.status == status


async def test_client_without_key_is_disabled(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "")
    get_ai_keys.cache_clear()
    with pytest.raises(STTError) as exc:
        await openai_stt.transcribe(WEBM, filename="u.webm", content_type="audio/webm",
                                    transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"text": "x"})))
    assert exc.value.code == "STT_DISABLED" and exc.value.status == 503
