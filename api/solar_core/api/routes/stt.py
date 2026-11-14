"""POST /v1/stt — speech-to-text for one utterance (CONVERSATION-R0).

Contract (Design Freeze v3):
  multipart/form-data: audio (required file), language (optional: ru|de|en)
  header X-API-Key (same auth + rate limit as every protected route)
  ≤ stt_max_bytes audio; container checked by magic bytes; 200 → SttResponse

Privacy: the request body is read into memory with a hard cap and parsed by a
multipart parser whose spool threshold is above the cap, so an upload never
rolls over to a temporary file. Audio bytes and transcripts are never logged
and never stored; only sizes, timings and outcome codes are logged.
"""
from __future__ import annotations

import time
from typing import AsyncIterator

from fastapi import APIRouter, Depends, Request
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from solar_core.api.schemas import SttResponse
from solar_core.config import get_settings
from solar_core.core.auth import verify_api_key
from solar_core.core.exceptions import SolarCoreError
from solar_core.core.logging import get_logger
from solar_core.stt import STTError, transcribe

logger = get_logger(__name__)

router = APIRouter(prefix="/v1", tags=["stt"])

MULTIPART_OVERHEAD = 64 * 1024
STT_LANGUAGES = {"ru", "de", "en"}
# base content type → (file extension for the provider, magic-bytes check)
FORMATS = {
    "audio/webm": ("webm", lambda b: b[:4] == b"\x1a\x45\xdf\xa3"),
    "audio/ogg": ("ogg", lambda b: b[:4] == b"OggS"),
    "audio/wav": ("wav", lambda b: b[:4] == b"RIFF" and b[8:12] == b"WAVE"),
    "audio/x-wav": ("wav", lambda b: b[:4] == b"RIFF" and b[8:12] == b"WAVE"),
    "audio/mp4": ("m4a", lambda b: b[4:8] == b"ftyp"),
}


class STTRequestError(SolarCoreError):
    """Client-facing STT error rendered by the central SolarCoreError handler."""

    def __init__(self, code: str, message: str, status: int) -> None:
        super().__init__(message)
        self.error_code = code
        self.status_code = status


def _memory_parser(max_bytes: int) -> type[MultiPartParser]:
    class _MemoryMultiPartParser(MultiPartParser):
        spool_max_size = max_bytes + MULTIPART_OVERHEAD + 1  # never roll over to disk
        max_part_size = 64 * 1024  # non-file fields (language) stay tiny
    return _MemoryMultiPartParser


async def _read_body(request: Request, limit: int) -> bytes:
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise STTRequestError("STT_TOO_LARGE", "Audio is larger than the allowed size.", 413)
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > limit:
            raise STTRequestError("STT_TOO_LARGE", "Audio is larger than the allowed size.", 413)
    return bytes(body)


@router.post("/stt", response_model=SttResponse)
async def speech_to_text(request: Request, _key: str = Depends(verify_api_key)) -> SttResponse:
    settings = get_settings()
    started = time.perf_counter()
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise STTRequestError("STT_EMPTY_AUDIO", "Send the audio as multipart/form-data field 'audio'.", 400)
    body = await _read_body(request, settings.stt_max_bytes + MULTIPART_OVERHEAD)

    async def _stream() -> AsyncIterator[bytes]:
        yield body

    parser_cls = _memory_parser(settings.stt_max_bytes)
    try:
        form = await parser_cls(request.headers, _stream(), max_files=1, max_fields=4).parse()
    except MultiPartException as exc:
        raise STTRequestError("STT_EMPTY_AUDIO", "Malformed multipart body.", 400) from exc
    try:
        upload = form.get("audio")
        language = form.get("language")
        if not isinstance(upload, UploadFile):
            raise STTRequestError("STT_EMPTY_AUDIO", "Field 'audio' is missing.", 400)
        audio = await upload.read()
    finally:
        await form.close()

    if not audio:
        raise STTRequestError("STT_EMPTY_AUDIO", "Audio is empty.", 400)
    if len(audio) > settings.stt_max_bytes:
        raise STTRequestError("STT_TOO_LARGE", "Audio is larger than the allowed size.", 413)
    base_type = (upload.content_type or "").split(";")[0].strip().lower()
    fmt = FORMATS.get(base_type)
    if fmt is None or not fmt[1](audio):
        raise STTRequestError("STT_UNSUPPORTED_FORMAT", "Unsupported or unrecognised audio format.", 400)
    lang = language.strip().lower() if isinstance(language, str) and language.strip() else None
    if lang is not None and lang not in STT_LANGUAGES:
        raise STTRequestError("STT_UNSUPPORTED_LANGUAGE", "Language must be ru, de or en.", 400)

    try:
        text = await transcribe(audio, filename=f"utterance.{fmt[0]}", content_type=base_type, language=lang)
    except STTError as exc:
        logger.info("stt_failed", code=exc.code, audio_bytes=len(audio), content_type=base_type)
        raise STTRequestError(exc.code, exc.message, exc.status) from exc

    duration_ms = int((time.perf_counter() - started) * 1000)
    logger.info("stt_done", audio_bytes=len(audio), content_type=base_type, language=lang or "auto",
                duration_ms=duration_ms, empty=not text)
    return SttResponse(
        text=text,
        language=lang,
        provider="openai",
        model=settings.stt_model,
        duration_ms=duration_ms,
        audio_bytes=len(audio),
    )
