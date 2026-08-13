"""KostLens tracking client.

THE SACRED RULE: this SDK must NEVER break the host application. Every
public method degrades to "events are lost", never to "the user's app
crashed". Losing a receipt is acceptable; breaking production is not.

Mirror of the TypeScript client: same event shape (camelCase, matching the
server's strict schema), same batching, same retry semantics (429/5xx and
network errors requeue; other 4xx are poison batches - dropped and
surfaced via on_error so a bad key can never wedge the queue).
"""

from __future__ import annotations

import atexit
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional

from .tags import resolve_tags

_KNOWN_PROVIDERS = {
    "openai",
    "anthropic",
    "google",
    "groq",
    "openrouter",
    "azure",
    "bedrock",
    "deepseek",
    "xai",
    "moonshot",
    "zhipu",
    "mistral",
    "cohere",
    "other",
}
_KNOWN_STATUSES = {"ok", "error", "timeout", "rate_limited"}
_KNOWN_OPERATIONS = {"chat", "completion", "embedding", "image", "audio", "other"}
# Tiers the server prices. Providers keep adding names (OpenAI has `scale` and
# `auto` that we do not model), and one the server rejects poisons the batch.
_KNOWN_TIERS = {"standard", "batch", "flex", "priority", "fast"}

# Limits the ingest API enforces. Exceeding them makes it reject the WHOLE
# batch, so we clamp: a truncated tag is cosmetic, a rejected batch is up to
# 500 lost events.
_MAX_MODEL = 200
_MAX_ERROR_CODE = 120
_RESERVED_TAG_LIMITS = {"endUserId": 200, "feature": 120, "sessionId": 200}
_MAX_TAG = 500

_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I
)

# (url, headers, body) -> HTTP status. Injectable so tests never hit the network.
Transport = Callable[[str, Dict[str, str], bytes], int]


def _http_post(url: str, headers: Dict[str, str], body: bytes) -> int:
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return int(response.status)
    except urllib.error.HTTPError as error:
        return int(error.code)  # non-2xx still resolves to a status


def _count(value: Any) -> Optional[int]:
    if value is None:
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        return 0
    return number if number >= 0 else 0


def _clean_tags(tags: Optional[Dict[str, Any]]) -> Optional[Dict[str, str]]:
    if not tags:
        return None
    # Reserved tags have tighter server limits than the catchall.
    clean = {
        key: str(value)[: _RESERVED_TAG_LIMITS.get(key, _MAX_TAG)]
        for key, value in tags.items()
        if isinstance(key, str) and value is not None and str(value) != ""
    }
    return clean or None


class KostLens:
    """Buffers events and flushes them in batches from a daemon thread."""

    def __init__(
        self,
        api_key: str,
        base_url: str = "https://ingest.kostlens.com",
        *,
        flush_interval: float = 5.0,
        max_batch_size: int = 100,
        max_buffer_size: int = 5000,
        transport: Optional[Transport] = None,
        on_error: Optional[Callable[[BaseException], None]] = None,
    ) -> None:
        self._endpoint = base_url.rstrip("/") + "/v1/events"
        self._api_key = api_key
        self._flush_interval = flush_interval if flush_interval > 0 else 5.0
        # A zero/negative batch size would slice nothing and spin the loop.
        self._max_batch_size = max(1, min(max_batch_size, 500))  # server hard cap
        self._max_buffer_size = max(1, max_buffer_size)
        self._transport: Transport = transport or _http_post
        self._on_error = on_error
        self._buffer: List[Dict[str, Any]] = []
        self._lock = threading.Lock()
        self._flush_lock = threading.Lock()
        self._stop = threading.Event()
        # Set when the buffer reaches max_batch_size: wakes the worker instead
        # of flushing on the caller's thread (which would block it on I/O).
        self._wake = threading.Event()
        self._warned_drop = False
        self._consecutive_failures = 0
        self._next_attempt_at = 0.0
        try:
            worker = threading.Thread(target=self._loop, name="kostlens-flush", daemon=True)
            worker.start()
            atexit.register(self.shutdown)
            # A pre-fork server (gunicorn --preload) leaves children without
            # the worker thread; restart it in the child.
            register_at_fork = getattr(os, "register_at_fork", None)
            if register_at_fork is not None:
                register_at_fork(after_in_child=self._restart_worker)
        except Exception as error:  # pragma: no cover - environment-dependent
            self._report(error)

    def _restart_worker(self) -> None:  # pragma: no cover - fork-only path
        try:
            self._lock = threading.Lock()
            self._flush_lock = threading.Lock()
            self._stop = threading.Event()
            self._wake = threading.Event()
            threading.Thread(target=self._loop, name="kostlens-flush", daemon=True).start()
        except Exception as error:
            self._report(error)

    def track(
        self,
        *,
        provider: str,
        model: str,
        operation: str = "chat",
        input_tokens: int = 0,
        output_tokens: int = 0,
        cached_tokens: int = 0,
        # Tokens written INTO the cache: a subset of input_tokens, disjoint
        # from cached_tokens, billed ABOVE the plain input rate. Omitting it
        # prices those tokens as ordinary input and understates the bill of
        # anybody using prompt caching.
        cache_write_tokens: int = 0,
        # Cache writes at the LONG lifetime, kept apart because they cost more:
        # an hour is billed at 2x input against 1.25x for five minutes. Two
        # counts and not one flag, because one request can write both.
        cache_write_1h_tokens: int = 0,
        # How the provider billed the call. Not a preference: a multiplier on
        # the whole bill. Flex halves it, priority multiplies it by 2.5 on
        # OpenAI, fast mode doubles it on Anthropic. Anything the server does
        # not price is dropped rather than sent, since an unknown value would
        # be rejected and poison the whole batch.
        tier: Optional[str] = None,
        reasoning_tokens: int = 0,
        latency_ms: Optional[int] = None,
        status: str = "ok",
        error_code: Optional[str] = None,
        stream: Optional[bool] = None,
        tags: Optional[Dict[str, Any]] = None,
        ts: Optional[datetime] = None,
        event_id: Optional[str] = None,
    ) -> None:
        """Records one LLM call. Synchronous, non-blocking, never raises."""
        try:
            moment = ts or datetime.now(timezone.utc)
            # A caller-supplied id that isn't a UUID is rejected by the server
            # and poisons the whole batch - keep the event, drop the bad id.
            valid_id = bool(event_id) and bool(_UUID_RE.match(str(event_id)))
            clean_model = str(model)[:_MAX_MODEL] if model else ""
            event: Dict[str, Any] = {
                "id": str(event_id) if valid_id else str(uuid.uuid4()),
                "ts": moment.isoformat().replace("+00:00", "Z"),
                "provider": provider if provider in _KNOWN_PROVIDERS else "other",
                "model": clean_model or "unknown",
                "operation": operation if operation in _KNOWN_OPERATIONS else "other",
                "inputTokens": _count(input_tokens),
                "outputTokens": _count(output_tokens),
                "cachedTokens": _count(cached_tokens),
                "cacheWriteTokens": _count(cache_write_tokens),
                "cacheWrite1hTokens": _count(cache_write_1h_tokens),
                "reasoningTokens": _count(reasoning_tokens),
                "latencyMs": _count(latency_ms),
                "status": status if status in _KNOWN_STATUSES else None,
                "tier": tier if tier in _KNOWN_TIERS else None,
                "errorCode": str(error_code)[:_MAX_ERROR_CODE] if error_code else None,
                "stream": stream,
                # Ambient tags on top of whatever the caller passed. See
                # tags.py. Resolved HERE and not in each wrapper: this is the
                # funnel every tracked call already goes through, so it also
                # covers `track()` called by hand for a provider we do not
                # wrap yet, which a per-wrapper version would silently miss.
                "tags": _clean_tags(resolve_tags(tags)),
            }
            event = {key: value for key, value in event.items() if value is not None}

            warn = False
            with self._lock:
                self._buffer.append(event)
                overflow = len(self._buffer) - self._max_buffer_size
                if overflow > 0:
                    del self._buffer[:overflow]
                    if not self._warned_drop:
                        self._warned_drop = True
                        warn = True
                should_flush = len(self._buffer) >= self._max_batch_size
            # Reporting outside the lock: on_error is host code, and calling
            # back into the client from it would deadlock a non-reentrant Lock.
            if warn:
                self._report(
                    RuntimeError("KostLens buffer full - oldest events are being dropped")
                )
            # NEVER flush here: track() runs on the host's request thread and
            # the transport is blocking. Wake the worker instead.
            if should_flush:
                self._wake.set()
        except Exception as error:
            self._report(error)

    def flush(self, force: bool = False, blocking: bool = False) -> None:
        """Sends everything buffered. Safe to call at any time; never raises."""
        # While the ingest is failing, stop trying on every wake-up.
        if not force and time.monotonic() < self._next_attempt_at:
            return
        if not self._flush_lock.acquire(blocking=blocking):
            return
        try:
            while True:
                with self._lock:
                    batch = self._buffer[: self._max_batch_size]
                    del self._buffer[: len(batch)]
                if not batch:
                    return
                if not self._send(batch):
                    with self._lock:
                        self._buffer[:0] = batch  # transient failure: requeue at the front
                    self._consecutive_failures += 1
                    backoff = min(2 ** (self._consecutive_failures - 1), 60)
                    self._next_attempt_at = time.monotonic() + backoff
                    return
                self._consecutive_failures = 0
                self._next_attempt_at = 0.0
        except Exception as error:
            self._report(error)
        finally:
            self._flush_lock.release()

    def shutdown(self) -> None:
        """Flushes and stops the worker. Registered with atexit automatically."""
        try:
            self._stop.set()
            self._wake.set()
            # blocking=True: a flush in progress must finish (and the rest of
            # the buffer be drained) instead of this returning a no-op.
            self.flush(force=True, blocking=True)
        except Exception as error:
            self._report(error)
        finally:
            try:
                atexit.unregister(self.shutdown)
            except Exception:  # pragma: no cover - interpreter teardown
                pass

    def _loop(self) -> None:
        while not self._stop.is_set():
            # Wakes early when a batch is ready, otherwise on the interval.
            self._wake.wait(self._flush_interval)
            self._wake.clear()
            if self._stop.is_set():
                return
            self.flush()

    def _send(self, batch: List[Dict[str, Any]]) -> bool:
        """True when the batch is settled (delivered or permanently rejected)."""
        try:
            body = json.dumps({"events": batch}).encode("utf-8")
            status = self._transport(
                self._endpoint,
                {
                    "authorization": f"Bearer {self._api_key}",
                    "content-type": "application/json",
                },
                body,
            )
            if 200 <= status < 300:
                return True
            if status == 429 or status >= 500:
                return False  # retry later
            # Other 4xx: poison batch (bad key / bad payload). Drop + surface.
            self._report(RuntimeError(f"KostLens ingest rejected batch: HTTP {status}"))
            return True
        except Exception as error:
            self._report(error)  # network down etc. - retry later
            return False

    def _report(self, error: BaseException) -> None:
        try:
            if self._on_error is not None:
                self._on_error(error)
        except Exception:
            pass  # even the error handler must not be able to hurt the host
