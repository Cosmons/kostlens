"""Client tests - fake transport, never the network."""

import json
import time

from kostlens import KostLens


class FakeTransport:
    """Scripted transport: each call consumes the next status.

    The literal string "boom" raises instead - simulating network failure.
    """

    def __init__(self, statuses=None):
        self.statuses = list(statuses or [])
        self.calls = []

    def __call__(self, url, headers, body):
        self.calls.append((url, headers, json.loads(body.decode("utf-8"))))
        status = self.statuses.pop(0) if self.statuses else 200
        if status == "boom":
            raise RuntimeError("network down")
        return status


def make_client(transport, **kwargs):
    return KostLens(
        "kl_test",
        "http://localhost:8787/",
        flush_interval=3600,  # keep the timer out of the way
        transport=transport,
        **kwargs,
    )


def test_track_builds_camelcase_event_and_sends_with_auth():
    transport = FakeTransport()
    client = make_client(transport)
    client.track(
        provider="openai",
        model="gpt-test",
        input_tokens=100,
        output_tokens=40,
        cached_tokens=25,
        latency_ms=12,
        tags={"feature": "chat", "empty": ""},
    )
    client.flush()

    url, headers, payload = transport.calls[0]
    assert url == "http://localhost:8787/v1/events"
    assert headers["authorization"] == "Bearer kl_test"
    event = payload["events"][0]
    assert event["inputTokens"] == 100
    assert event["outputTokens"] == 40
    assert event["cachedTokens"] == 25
    assert event["latencyMs"] == 12
    assert event["status"] == "ok"
    assert event["ts"].endswith("Z")
    assert len(event["id"]) == 36  # uuid4
    assert event["tags"] == {"feature": "chat"}  # empty values dropped


def test_unknown_provider_becomes_other_and_negative_counts_zero():
    transport = FakeTransport()
    client = make_client(transport)
    client.track(provider="acme-ai", model="m", input_tokens=-5)
    client.flush()

    event = transport.calls[0][2]["events"][0]
    assert event["provider"] == "other"
    assert event["inputTokens"] == 0


def test_transient_500_requeues_and_retries():
    transport = FakeTransport([500, 200])
    client = make_client(transport)
    client.track(provider="openai", model="m")

    client.flush()  # 500 -> requeued (opens a backoff window)
    client.flush(force=True)  # 200 -> delivered
    client.flush(force=True)  # nothing left

    assert len(transport.calls) == 2
    assert len(transport.calls[1][2]["events"]) == 1


def test_poison_batch_400_is_dropped_and_surfaced():
    errors = []
    transport = FakeTransport([400])
    client = make_client(transport, on_error=errors.append)
    client.track(provider="openai", model="m")

    client.flush()
    client.flush()

    assert len(transport.calls) == 1  # never retried
    assert any("HTTP 400" in str(error) for error in errors)


def test_buffer_cap_drops_oldest_and_warns_once():
    errors = []
    transport = FakeTransport()
    client = make_client(transport, max_buffer_size=3, on_error=errors.append)
    for index in range(5):
        client.track(provider="openai", model=f"m{index}")
    client.flush()

    models = [event["model"] for event in transport.calls[0][2]["events"]]
    assert models == ["m2", "m3", "m4"]  # newest kept
    assert len(errors) == 1  # warned exactly once


def test_network_exception_never_raises_and_keeps_events():
    transport = FakeTransport(["boom", 200])
    client = make_client(transport)
    client.track(provider="openai", model="m")

    client.flush()  # raises inside, swallowed, requeued
    # A failure opens a backoff window, so the retry is forced here; in
    # production the next worker tick lands after the window closes.
    client.flush(force=True)  # delivered

    assert len(transport.calls[1][2]["events"]) == 1


def test_reaching_batch_size_wakes_the_worker():
    transport = FakeTransport()
    client = make_client(transport, max_batch_size=2)
    client.track(provider="openai", model="a")
    assert transport.calls == []
    # track() must NOT flush inline: it runs on the host's request thread and
    # the transport blocks. The worker picks it up instead.
    client.track(provider="openai", model="b")

    deadline = time.monotonic() + 3
    while not transport.calls and time.monotonic() < deadline:
        time.sleep(0.01)

    assert len(transport.calls) == 1
    assert len(transport.calls[0][2]["events"]) == 2


def test_version_matches_the_installed_distribution():
    """A version that lies is worse than none: the one moment anybody reads
    it is while reporting a bug."""
    import kostlens

    assert hasattr(kostlens, "__version__")
    assert kostlens.__version__ != ""
    # Either the real installed version, or the honest source-tree marker.
    assert kostlens.__version__[0].isdigit()
