"""Regression tests for the pre-launch audit.

Every case here is a way the SDK could previously crash, block or mislead
the host application.
"""

import asyncio
import json
import threading
import time

import pytest

from kostlens import KostLens, wrap_openai


class FakeTransport:
    def __init__(self, statuses=None, delay=0.0):
        self.statuses = list(statuses or [])
        self.delay = delay
        self.calls = []

    def __call__(self, url, headers, body):
        self.calls.append(json.loads(body.decode("utf-8")))
        if self.delay:
            time.sleep(self.delay)
        status = self.statuses.pop(0) if self.statuses else 200
        if status == "boom":
            raise RuntimeError("network down")
        return status


def make_client(transport, **kwargs):
    kwargs.setdefault("flush_interval", 3600)  # timer out of the way
    return KostLens("kl_test", "http://localhost:8787", transport=transport, **kwargs)


# --------------------------------------------------------------------------
# track() must never block the host's thread


def test_track_never_blocks_the_caller_even_at_batch_size():
    transport = FakeTransport(delay=1.0)
    client = make_client(transport, max_batch_size=2)

    client.track(provider="openai", model="m")
    start = time.monotonic()
    client.track(provider="openai", model="m")  # reaches the batch size
    elapsed = time.monotonic() - start

    assert elapsed < 0.2, f"track() blocked the caller for {elapsed:.2f}s"


def test_batch_size_wakes_the_worker():
    transport = FakeTransport()
    client = make_client(transport, max_batch_size=2, flush_interval=30)

    client.track(provider="openai", model="a")
    client.track(provider="openai", model="b")

    deadline = time.monotonic() + 3
    while not transport.calls and time.monotonic() < deadline:
        time.sleep(0.01)
    assert len(transport.calls) == 1
    assert len(transport.calls[0]["events"]) == 2


def test_on_error_may_call_back_into_the_client_without_deadlocking():
    transport = FakeTransport()
    client = make_client(transport, max_buffer_size=1)
    seen = []

    def on_error(error):
        seen.append(error)
        client.flush()  # host code re-entering us must not deadlock

    client._on_error = on_error
    done = threading.Event()

    def run():
        client.track(provider="openai", model="a")
        client.track(provider="openai", model="b")  # overflows -> warning
        done.set()

    threading.Thread(target=run, daemon=True).start()
    assert done.wait(3), "track() deadlocked inside on_error"
    assert len(seen) == 1


# --------------------------------------------------------------------------
# payload repair


def test_oversized_fields_are_clamped_to_server_limits():
    transport = FakeTransport()
    client = make_client(transport)

    client.track(
        provider="openai",
        model="m" * 250,
        status="error",
        error_code="e" * 200,
        tags={
            "endUserId": "u" * 250,
            "feature": "f" * 200,
            "sessionId": "s" * 250,
            "custom": "c" * 600,
        },
    )
    client.flush(force=True)

    event = transport.calls[0]["events"][0]
    assert len(event["model"]) == 200
    assert len(event["errorCode"]) == 120
    assert len(event["tags"]["endUserId"]) == 200
    assert len(event["tags"]["feature"]) == 120
    assert len(event["tags"]["sessionId"]) == 200
    assert len(event["tags"]["custom"]) == 500


def test_bad_event_id_and_operation_are_replaced():
    transport = FakeTransport()
    client = make_client(transport)

    client.track(provider="openai", model="m", event_id="not-a-uuid", operation="transcription")
    client.flush(force=True)

    event = transport.calls[0]["events"][0]
    assert event["id"] != "not-a-uuid"
    assert len(event["id"]) == 36
    assert event["operation"] == "other"


def test_zero_batch_size_cannot_wedge_the_flush_loop():
    transport = FakeTransport()
    client = make_client(transport, max_batch_size=0)

    client.track(provider="openai", model="m")
    client.flush(force=True)

    assert len(transport.calls) == 1


# --------------------------------------------------------------------------
# failure handling


def test_failures_back_off_instead_of_retrying_on_every_flush():
    transport = FakeTransport(statuses=[503, 200, 200, 200])
    client = make_client(transport)

    client.track(provider="openai", model="m")
    client.flush(force=True)
    assert len(transport.calls) == 1

    for _ in range(5):
        client.flush()  # inside the backoff window: no network
    assert len(transport.calls) == 1


def test_shutdown_flushes_what_is_still_buffered():
    transport = FakeTransport()
    client = make_client(transport)

    client.track(provider="openai", model="m")
    client.shutdown()

    assert len(transport.calls) == 1
    assert transport.calls[0]["events"][0]["model"] == "m"


# --------------------------------------------------------------------------
# async clients (AsyncOpenAI & friends)


class _AsyncStream:
    def __init__(self, chunks):
        self._chunks = chunks

    def __aiter__(self):
        async def gen():
            for chunk in self._chunks:
                yield chunk

        return gen()


def test_async_client_streaming_works_and_hides_our_usage_chunk():
    transport = FakeTransport()
    client = make_client(transport)

    async def create(**kwargs):
        assert kwargs["stream_options"] == {"include_usage": True}
        return _AsyncStream(
            [
                {"model": "gpt-x", "choices": [{"delta": {"content": "he"}}]},
                {"choices": [{"delta": {"content": "llo"}}]},
                {"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 40}},
            ]
        )

    class Completions:
        pass

    completions = Completions()
    completions.create = create
    fake = type("C", (), {})()
    fake.chat = type("Chat", (), {})()
    fake.chat.completions = completions

    wrap_openai(fake, client)

    async def run():
        stream = await fake.chat.completions.create(model="gpt-x", stream=True)
        seen = []
        async for chunk in stream:
            # The canonical loop from OpenAI's docs - it must never see a
            # chunk with an empty choices list.
            assert chunk["choices"][0]["delta"]["content"]
            seen.append(chunk)
        return seen

    seen = asyncio.run(run())
    assert len(seen) == 2

    client.flush(force=True)
    event = transport.calls[0]["events"][0]
    assert event["inputTokens"] == 100
    assert event["outputTokens"] == 40
    assert event["model"] == "gpt-x"


def test_async_non_streaming_records_real_tokens():
    transport = FakeTransport()
    client = make_client(transport)

    async def create(**kwargs):
        return {"model": "gpt-x", "usage": {"prompt_tokens": 7, "completion_tokens": 3}}

    fake = type("C", (), {})()
    fake.chat = type("Chat", (), {})()
    fake.chat.completions = type("Comp", (), {})()
    fake.chat.completions.create = create

    wrap_openai(fake, client)
    response = asyncio.run(fake.chat.completions.create(model="gpt-x"))

    assert response["usage"]["prompt_tokens"] == 7
    client.flush(force=True)
    event = transport.calls[0]["events"][0]
    assert event["inputTokens"] == 7  # was 0 before: the coroutine was measured
    assert event["outputTokens"] == 3


def test_async_errors_still_reach_the_host():
    transport = FakeTransport()
    client = make_client(transport)

    async def create(**kwargs):
        raise RuntimeError("upstream is down")

    fake = type("C", (), {})()
    fake.chat = type("Chat", (), {})()
    fake.chat.completions = type("Comp", (), {})()
    fake.chat.completions.create = create

    wrap_openai(fake, client)

    with pytest.raises(RuntimeError, match="upstream is down"):
        asyncio.run(fake.chat.completions.create(model="gpt-x"))


# --------------------------------------------------------------------------
# sync streaming: same skip behaviour


def test_sync_stream_hides_the_injected_usage_chunk():
    transport = FakeTransport()
    client = make_client(transport)
    calls = {"n": 0}

    def create(**kwargs):
        calls["n"] += 1
        return iter(
            [
                {"model": "gpt-x", "choices": [{"delta": {"content": "hi"}}]},
                {"choices": [], "usage": {"prompt_tokens": 5, "completion_tokens": 2}},
            ]
        )

    fake = type("C", (), {})()
    fake.chat = type("Chat", (), {})()
    fake.chat.completions = type("Comp", (), {})()
    fake.chat.completions.create = create

    wrap_openai(fake, client)
    seen = [c for c in fake.chat.completions.create(model="gpt-x", stream=True)]

    assert len(seen) == 1
    client.flush(force=True)
    assert transport.calls[0]["events"][0]["inputTokens"] == 5


def test_no_blind_retry_on_a_rate_limit():
    transport = FakeTransport()
    client = make_client(transport)
    calls = {"n": 0}

    def create(**kwargs):
        calls["n"] += 1
        raise RuntimeError("429 Rate limit reached")

    fake = type("C", (), {})()
    fake.chat = type("Chat", (), {})()
    fake.chat.completions = type("Comp", (), {})()
    fake.chat.completions.create = create

    wrap_openai(fake, client)
    with pytest.raises(RuntimeError):
        fake.chat.completions.create(model="gpt-x", stream=True)

    assert calls["n"] == 1  # no second paid completion


def test_still_retries_clean_when_the_server_refuses_stream_options():
    transport = FakeTransport()
    client = make_client(transport)
    calls = {"n": 0}

    def create(**kwargs):
        calls["n"] += 1
        if "stream_options" in kwargs:
            raise RuntimeError("Unknown parameter: stream_options")
        return iter([{"model": "compat", "choices": [{"delta": {"content": "ok"}}]}])

    fake = type("C", (), {})()
    fake.chat = type("Chat", (), {})()
    fake.chat.completions = type("Comp", (), {})()
    fake.chat.completions.create = create

    wrap_openai(fake, client)
    seen = [c for c in fake.chat.completions.create(model="compat", stream=True)]

    assert calls["n"] == 2
    assert len(seen) == 1
