"""OpenAI speech-to-text client (CONVERSATION-R0).

One call per utterance to OpenAI /v1/audio/transcriptions, made directly with
httpx (no dependency on the openai SDK major version). The audio is passed as
bytes held in memory; nothing is written to disk and nothing about the audio or
the transcript is logged here. The API key never leaves the backend.
"""
from __future__ import annotations

import httpx

from solar_core.config import get_ai_keys, get_settings

OPENAI_TRANSCRIPTIONS_URL = "https://api.openai.com/v1/audio/transcriptions"


class STTError(Exception):
    """Speech-to-text failure with a stable client-facing code and HTTP status."""

    def __init__(self, code: str, message: str, status: int) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


async def transcribe(
    audio: bytes,
    *,
    filename: str,
    content_type: str,
    language: str | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> str:
    """Return the transcript of one utterance (may be an empty string)."""
    key = get_ai_keys().openai_api_key
    if not key:
        raise STTError("STT_DISABLED", "Speech recognition is not configured on Solar Core.", 503)
    settings = get_settings()
    data: dict[str, str] = {"model": settings.stt_model, "response_format": "json"}
    if language:
        data["language"] = language
    files = {"file": (filename, audio, content_type)}
    try:
        async with httpx.AsyncClient(timeout=settings.stt_timeout_seconds, transport=transport) as client:
            response = await client.post(
                OPENAI_TRANSCRIPTIONS_URL,
                headers={"Authorization": f"Bearer {key}"},
                data=data,
                files=files,
            )
    except httpx.TimeoutException as exc:
        raise STTError("STT_TIMEOUT", "Speech recognition timed out.", 504) from exc
    except httpx.HTTPError as exc:
        raise STTError("STT_PROVIDER_ERROR", "Speech provider is unreachable.", 502) from exc
    if response.status_code >= 400:
        raise STTError(
            "STT_PROVIDER_ERROR",
            f"Speech provider returned HTTP {response.status_code}.",
            502,
        )
    try:
        payload = response.json()
    except ValueError as exc:
        raise STTError("STT_PROVIDER_ERROR", "Speech provider returned an invalid response.", 502) from exc
    text = payload.get("text") if isinstance(payload, dict) else None
    return (text or "").strip()
