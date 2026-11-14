"""Speech-to-text (CONVERSATION-R0). Audio is processed in memory only."""
from solar_core.stt.openai_stt import STTError, transcribe

__all__ = ["STTError", "transcribe"]
