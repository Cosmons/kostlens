"""Ambient per-request tags - read off the wire, never off a stand-in.

The events are inspected as the transport received them rather than by patching
`track`, because `track` is exactly where the ambient tags get resolved.
Patching it would make every test here pass against a build that does nothing.
"""

import json
import threading

import pytest

from kostlens import KostLens, with_tags, wrap_openai


class RecordingTransport:
    def __init__(self):
        self.events = []

    def __call__(self, url, headers, body):
        self.events.extend(json.loads(body.decode("utf-8"))["events"])
        return 200


def make_client(transport):
    return KostLens(
        "kl_test",
        "http://localhost:8787/",
        flush_interval=3600,  # keep the timer out of the way
        transport=transport,
    )


class FakeOpenAI:
    """Just enough of the openai client for the wrapper to bind onto."""

    def __init__(self):
        outer = self

        class Completions:
            def create(self, **kwargs):
                outer.seen = kwargs
                return type(
                    "R",
                    (),
                    {
                        "model": "gpt-test",
                        "usage": type(
                            "U", (), {"prompt_tokens": 10, "completion_tokens": 5}
                        )(),
                    },
                )()

        self.chat = type("C", (), {"completions": Completions()})()


def test_tags_a_call_through_a_client_wrapped_long_before_the_request():
    transport = RecordingTransport()
    client = make_client(transport)
    # Wrapped ONCE, outside any request, the way a module-level client is.
    openai = wrap_openai(FakeOpenAI(), client)

    with with_tags({"endUserId": "cus_42"}):
        openai.chat.completions.create(model="gpt-test")
    client.flush()

    assert transport.events[0]["tags"] == {"endUserId": "cus_42"}


def test_merges_over_the_wrap_site_tags_and_wins_on_a_collision():
    transport = RecordingTransport()
    client = make_client(transport)
    openai = wrap_openai(
        FakeOpenAI(), client, tags={"feature": "summarize", "endUserId": "placeholder"}
    )

    with with_tags({"endUserId": "cus_42"}):
        openai.chat.completions.create(model="gpt-test")
    client.flush()

    assert transport.events[0]["tags"] == {"feature": "summarize", "endUserId": "cus_42"}


def test_leaves_the_wrap_site_tags_alone_outside_any_with_tags():
    transport = RecordingTransport()
    client = make_client(transport)
    openai = wrap_openai(FakeOpenAI(), client, tags={"feature": "summarize"})

    openai.chat.completions.create(model="gpt-test")
    client.flush()

    assert transport.events[0]["tags"] == {"feature": "summarize"}


def test_nests_inner_over_outer_without_either_erasing_the_other():
    transport = RecordingTransport()
    client = make_client(transport)
    openai = wrap_openai(FakeOpenAI(), client)

    with with_tags({"endUserId": "cus_42", "feature": "outer"}):
        with with_tags({"feature": "inner"}):
            openai.chat.completions.create(model="gpt-test")
    client.flush()

    assert transport.events[0]["tags"] == {"endUserId": "cus_42", "feature": "inner"}


def test_does_not_outlive_its_own_block():
    transport = RecordingTransport()
    client = make_client(transport)
    openai = wrap_openai(FakeOpenAI(), client)

    with with_tags({"endUserId": "cus_42"}):
        openai.chat.completions.create(model="gpt-test")
    openai.chat.completions.create(model="gpt-test")
    client.flush()

    assert transport.events[0]["tags"] == {"endUserId": "cus_42"}
    assert "tags" not in transport.events[1]


def test_restores_the_previous_value_even_when_the_block_raises():
    """A failing request must not leak its customer id into the next one."""
    transport = RecordingTransport()
    client = make_client(transport)
    openai = wrap_openai(FakeOpenAI(), client)

    with pytest.raises(RuntimeError):
        with with_tags({"endUserId": "cus_42"}):
            raise RuntimeError("handler blew up")

    openai.chat.completions.create(model="gpt-test")
    client.flush()

    assert "tags" not in transport.events[0]


def test_keeps_threads_apart():
    """Two customers served at once is the normal state of a server.

    A store that leaked between them would bill one customer's spend to
    another, which is worse than no attribution at all because it looks right.
    """
    transport = RecordingTransport()
    client = make_client(transport)
    openai = wrap_openai(FakeOpenAI(), client)
    start = threading.Barrier(2)

    def call(user):
        start.wait()
        with with_tags({"endUserId": user}):
            openai.chat.completions.create(model="gpt-test")

    threads = [threading.Thread(target=call, args=(u,)) for u in ("cus_a", "cus_b")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    client.flush()

    assert sorted(e["tags"]["endUserId"] for e in transport.events) == ["cus_a", "cus_b"]


def test_tags_a_hand_written_track_call_not_just_the_wrapped_providers():
    """The case a per-wrapper implementation would have missed entirely."""
    transport = RecordingTransport()
    client = make_client(transport)

    with with_tags({"endUserId": "cus_42"}):
        client.track(provider="cohere", model="command-r", input_tokens=10, output_tokens=5)
    client.flush()

    assert transport.events[0]["tags"] == {"endUserId": "cus_42"}
