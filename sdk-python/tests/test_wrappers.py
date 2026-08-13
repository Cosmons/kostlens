"""Wrapper tests - fake provider clients via SimpleNamespace, no SDKs."""

from types import SimpleNamespace as NS

import pytest

from kostlens.wrappers import wrap_anthropic, wrap_google_genai, wrap_openai


class FakeKL:
    """Duck-typed KostLens capturing track() calls."""

    def __init__(self):
        self.events = []

    def track(self, **kwargs):
        self.events.append(kwargs)


# ---------- OpenAI ----------


def test_openai_chat_maps_cached_and_reasoning_subsets():
    kl = FakeKL()
    usage = NS(
        prompt_tokens=1000,
        completion_tokens=300,
        prompt_tokens_details=NS(cached_tokens=400),
        completion_tokens_details=NS(reasoning_tokens=120),
    )
    completions = NS(create=lambda **kw: NS(model="gpt-x-2026", usage=usage))
    client = NS(chat=NS(completions=completions), responses=None)

    wrap_openai(client, kl)
    client.chat.completions.create(model="gpt-x")

    event = kl.events[0]
    assert event["provider"] == "openai"
    assert event["model"] == "gpt-x-2026"  # prefers the resolved model
    assert event["input_tokens"] == 1000
    assert event["cached_tokens"] == 400
    assert event["output_tokens"] == 300
    assert event["reasoning_tokens"] == 120
    assert event["status"] == "ok"


def test_openai_chat_stream_injects_usage_and_tracks_final_chunk():
    kl = FakeKL()
    captured = {}

    def create(**kwargs):
        captured.update(kwargs)
        return [
            NS(model="gpt-x-2026", usage=None),
            NS(
                model=None,
                usage=NS(
                    prompt_tokens=100,
                    completion_tokens=40,
                    prompt_tokens_details=None,
                    completion_tokens_details=None,
                ),
            ),
        ]

    client = NS(chat=NS(completions=NS(create=create)), responses=None)
    wrap_openai(client, kl)

    stream = client.chat.completions.create(model="gpt-x", stream=True)
    chunks = list(stream)

    assert len(chunks) == 2  # every chunk reaches the host untouched
    assert captured["stream_options"] == {"include_usage": True}  # injected
    event = kl.events[0]
    assert event["stream"] is True
    assert event["model"] == "gpt-x-2026"
    assert event["input_tokens"] == 100
    assert event["output_tokens"] == 40


def test_openai_stream_retries_without_injection_when_rejected():
    kl = FakeKL()
    calls = []

    def create(**kwargs):
        calls.append(kwargs)
        if "stream_options" in kwargs:
            raise ValueError("unknown parameter: stream_options")
        return [NS(model=None, usage=None)]

    client = NS(chat=NS(completions=NS(create=create)), responses=None)
    wrap_openai(client, kl)

    stream = client.chat.completions.create(model="gpt-compat", stream=True)
    assert len(list(stream)) == 1  # the host still gets its stream
    assert len(calls) == 2  # injected -> rejected -> clean retry
    event = kl.events[0]
    assert event["status"] == "ok"
    assert event["input_tokens"] == 0  # no usage available, still recorded


def test_openai_stream_error_midway_is_tracked_and_reraised():
    kl = FakeKL()

    def chunks():
        yield NS(model=None, usage=None)
        raise RuntimeError("stream interrupted")

    client = NS(chat=NS(completions=NS(create=lambda **kw: chunks())), responses=None)
    wrap_openai(client, kl)

    stream = client.chat.completions.create(model="gpt-x", stream=True)
    with pytest.raises(RuntimeError):
        list(stream)

    event = kl.events[0]
    assert event["status"] == "error"
    assert event["stream"] is True


def test_openai_provider_override_for_compatible_apis():
    kl = FakeKL()
    completions = NS(create=lambda **kw: NS(model=None, usage=NS(
        prompt_tokens=10, completion_tokens=5,
        prompt_tokens_details=None, completion_tokens_details=None,
    )))
    client = NS(chat=NS(completions=completions), responses=None)

    wrap_openai(client, kl, provider="deepseek")
    client.chat.completions.create(model="deepseek-chat")

    event = kl.events[0]
    assert event["provider"] == "deepseek"
    assert event["model"] == "deepseek-chat"


def test_openai_error_is_tracked_and_reraised():
    kl = FakeKL()

    def create(**kwargs):
        raise RuntimeError("insufficient_quota")

    client = NS(chat=NS(completions=NS(create=create)), responses=None)
    wrap_openai(client, kl)

    with pytest.raises(RuntimeError):
        client.chat.completions.create(model="gpt-x")

    event = kl.events[0]
    assert event["status"] == "error"
    assert event["error_code"] == "RuntimeError"


def test_openai_responses_stream_reads_completed_event():
    kl = FakeKL()

    def create(**kwargs):
        return [
            NS(type="response.output_text.delta", response=None),
            NS(
                type="response.completed",
                response=NS(model="gpt-r-2026", usage=NS(
                    input_tokens=500,
                    output_tokens=80,
                    input_tokens_details=None,
                    output_tokens_details=None,
                )),
            ),
        ]

    client = NS(chat=None, responses=NS(create=create))
    wrap_openai(client, kl)

    list(client.responses.create(model="gpt-r", stream=True))

    event = kl.events[0]
    assert event["model"] == "gpt-r-2026"
    assert event["input_tokens"] == 500
    assert event["output_tokens"] == 80
    assert event["stream"] is True


# ---------- Anthropic ----------


def test_anthropic_sums_three_input_buckets():
    kl = FakeKL()
    usage = NS(
        input_tokens=600,
        cache_read_input_tokens=300,
        cache_creation_input_tokens=100,
        output_tokens=250,
    )
    client = NS(messages=NS(create=lambda **kw: NS(model="claude-4", usage=usage)))
    wrap_anthropic(client, kl)

    client.messages.create(model="claude-x")

    event = kl.events[0]
    assert event["input_tokens"] == 1000  # 600 + 300 + 100
    assert event["cached_tokens"] == 300  # only cache reads get the discount
    # The write, reported AS a write. Anthropic bills it above the input rate,
    # so sending it inside input_tokens without saying what it is prices it
    # cheap and understates every cache user's bill.
    assert event["cache_write_tokens"] == 100
    # No split in this response, so it all lands on the five-minute rate.
    assert event["cache_write_1h_tokens"] == 0
    assert event["output_tokens"] == 250


def test_openai_carries_the_service_tier_actually_used():
    # Priority costs 2.5x and flex costs half. Reporting either as standard is
    # not a rounding error, it is the whole bill off by a multiplier.
    kl = FakeKL()
    usage = NS(prompt_tokens=100, completion_tokens=10)
    result = NS(model="gpt-test", usage=usage, service_tier="priority")
    client = NS(chat=NS(completions=NS(create=lambda **kw: result)))
    wrap_openai(client, kl)

    client.chat.completions.create(model="gpt-test")

    assert kl.events[0]["tier"] == "priority"


def test_openai_drops_a_tier_it_cannot_price():
    # `scale` is reserved capacity with no multiplier here. Absent means face
    # value, which is honest; a guessed multiplier is a number nobody can
    # justify, and an unknown value would be rejected by the server anyway.
    kl = FakeKL()
    usage = NS(prompt_tokens=100, completion_tokens=10)
    result = NS(model="gpt-test", usage=usage, service_tier="scale")
    client = NS(chat=NS(completions=NS(create=lambda **kw: result)))
    wrap_openai(client, kl)

    client.chat.completions.create(model="gpt-test")

    assert kl.events[0]["tier"] is None


def test_anthropic_splits_cache_writes_by_lifetime():
    # An hour costs 2x input, five minutes 1.25x, and one request can write
    # both. A single "how long was this call" flag would have to pick one and
    # bill the other wrong.
    kl = FakeKL()
    usage = NS(
        input_tokens=600,
        cache_read_input_tokens=300,
        cache_creation_input_tokens=100,
        cache_creation=NS(ephemeral_5m_input_tokens=40, ephemeral_1h_input_tokens=60),
        output_tokens=250,
    )
    client = NS(messages=NS(create=lambda **kw: NS(model="claude-4", usage=usage)))
    wrap_anthropic(client, kl)

    client.messages.create(model="claude-x")

    event = kl.events[0]
    assert event["cache_write_tokens"] == 40
    assert event["cache_write_1h_tokens"] == 60
    # The total is unchanged: the split reapportions, it does not add tokens.
    assert event["input_tokens"] == 1000


def test_anthropic_stream_last_delta_wins():
    kl = FakeKL()
    chunks = [
        NS(
            type="message_start",
            message=NS(
                model="claude-4",
                usage=NS(
                    input_tokens=600,
                    cache_read_input_tokens=300,
                    cache_creation_input_tokens=100,
                    output_tokens=1,
                ),
            ),
            usage=None,
        ),
        NS(type="message_delta", message=None, usage=NS(output_tokens=120)),
        NS(type="message_delta", message=None, usage=NS(output_tokens=250)),
        NS(type="message_stop", message=None, usage=None),
    ]
    client = NS(messages=NS(create=lambda **kw: list(chunks)))
    wrap_anthropic(client, kl)

    seen = list(client.messages.create(model="claude-x", stream=True))

    assert len(seen) == 4
    event = kl.events[0]
    assert event["model"] == "claude-4"
    assert event["input_tokens"] == 1000
    assert event["output_tokens"] == 250  # cumulative - last wins
    assert event["stream"] is True


# ---------- Google ----------


def test_google_maps_thoughts_into_output():
    kl = FakeKL()
    usage = NS(
        prompt_token_count=1000,
        candidates_token_count=200,
        cached_content_token_count=300,
        thoughts_token_count=50,
    )
    models = NS(
        generate_content=lambda **kw: NS(usage_metadata=usage),
        generate_content_stream=None,
    )
    client = NS(models=models)
    wrap_google_genai(client, kl, tags={"feature": "whatsapp-ai"})

    client.models.generate_content(model="gemini-3.5-flash")

    event = kl.events[0]
    assert event["input_tokens"] == 1000
    assert event["cached_tokens"] == 300
    assert event["output_tokens"] == 250  # candidates + thoughts
    assert event["reasoning_tokens"] == 50
    assert event["tags"] == {"feature": "whatsapp-ai"}


def test_google_stream_last_usage_metadata_wins():
    kl = FakeKL()
    models = NS(
        generate_content=lambda **kw: NS(usage_metadata=None),
        generate_content_stream=lambda **kw: [
            NS(usage_metadata=NS(
                prompt_token_count=10,
                candidates_token_count=None,
                cached_content_token_count=None,
                thoughts_token_count=None,
            )),
            NS(usage_metadata=NS(
                prompt_token_count=1000,
                candidates_token_count=200,
                cached_content_token_count=300,
                thoughts_token_count=50,
            )),
        ],
    )
    client = NS(models=models)
    wrap_google_genai(client, kl)

    seen = list(client.models.generate_content_stream(model="gemini-3.5-flash"))

    assert len(seen) == 2
    event = kl.events[0]
    assert event["input_tokens"] == 1000
    assert event["output_tokens"] == 250
    assert event["stream"] is True


def test_stream_early_break_still_tracks_once():
    kl = FakeKL()
    models = NS(
        generate_content=lambda **kw: NS(usage_metadata=None),
        generate_content_stream=lambda **kw: [
            NS(usage_metadata=NS(
                prompt_token_count=10,
                candidates_token_count=5,
                cached_content_token_count=None,
                thoughts_token_count=None,
            )),
            NS(usage_metadata=None),
            NS(usage_metadata=None),
        ],
    )
    client = NS(models=models)
    wrap_google_genai(client, kl)

    for _chunk in client.models.generate_content_stream(model="gemini-3.5-flash"):
        break  # host abandons the stream

    assert len(kl.events) == 1  # settled exactly once, with what was seen
    assert kl.events[0]["input_tokens"] == 10


# ---------- Double wrapping ----------


def test_openai_second_wrap_keeps_one_layer_and_the_first_tags():
    """Wrapping replaces `create` in place, so a second wrap would layer over
    the first and report every call once per layer, inflating the spend."""
    kl = FakeKL()
    usage = NS(prompt_tokens=10, completion_tokens=5)
    completions = NS(create=lambda **kw: NS(model="gpt-x", usage=usage))
    client = NS(chat=NS(completions=completions), responses=None)

    wrap_openai(client, kl, tags={"endUserId": "cus_1"})
    wrap_openai(client, kl, tags={"endUserId": "cus_2"})
    client.chat.completions.create(model="gpt-x")

    assert len(kl.events) == 1
    assert kl.events[0]["tags"] == {"endUserId": "cus_1"}


def test_anthropic_second_wrap_is_a_no_op():
    kl = FakeKL()
    usage = NS(
        input_tokens=10,
        cache_read_input_tokens=0,
        cache_creation_input_tokens=0,
        output_tokens=5,
    )
    client = NS(messages=NS(create=lambda **kw: NS(model="claude-4", usage=usage)))

    wrap_anthropic(client, kl)
    wrap_anthropic(client, kl)
    client.messages.create(model="claude-4")

    assert len(kl.events) == 1


def test_google_second_wrap_is_a_no_op():
    kl = FakeKL()
    models = NS(
        generate_content=lambda **kw: NS(
            usage_metadata=NS(
                prompt_token_count=10,
                candidates_token_count=5,
                cached_content_token_count=None,
                thoughts_token_count=None,
            )
        ),
        generate_content_stream=None,
    )
    client = NS(models=models)

    wrap_google_genai(client, kl)
    wrap_google_genai(client, kl)
    client.models.generate_content(model="gemini-3.5-flash")

    assert len(kl.events) == 1
