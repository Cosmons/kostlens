import { describe, expect, it, vi } from "vitest";
import { observeStream } from "./streaming.js";

async function* numbers() {
  yield 1;
  yield 2;
  yield 3;
}

describe("observeStream", () => {
  it("passes every chunk through and fires onEnd exactly once", async () => {
    const onChunk = vi.fn();
    const onEnd = vi.fn();
    const stream = observeStream(numbers(), { onChunk, onEnd });

    const seen: number[] = [];
    for await (const n of stream) seen.push(n);

    expect(seen).toEqual([1, 2, 3]);
    expect(onChunk).toHaveBeenCalledTimes(3);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith({});
  });

  it("keeps the SAME object identity (SDK extras stay reachable)", () => {
    const stream = Object.assign(numbers(), { controller: { abort: () => {} } });
    const observed = observeStream(stream, { onChunk: () => {}, onEnd: () => {} });
    expect(observed).toBe(stream);
    expect(observed.controller).toBe(stream.controller);
  });

  it("settles once with the error when the source throws mid-stream", async () => {
    const boom = new Error("mid-stream");
    async function* failing() {
      yield 1;
      throw boom;
    }
    const onEnd = vi.fn();
    const stream = observeStream(failing(), { onChunk: () => {}, onEnd });

    await expect(async () => {
      for await (const _n of stream) {
        /* consume */
      }
    }).rejects.toBe(boom);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith({ error: boom });
  });

  it("settles when the host breaks out early", async () => {
    const onEnd = vi.fn();
    const stream = observeStream(numbers(), { onChunk: () => {}, onEnd });

    for await (const n of stream) {
      if (n === 2) break; // host abandons the stream
    }
    expect(onEnd).toHaveBeenCalledExactlyOnceWith({});
  });

  it("a buggy observer never breaks the host's stream", async () => {
    const stream = observeStream(numbers(), {
      onChunk: () => {
        throw new Error("observer bug");
      },
      onEnd: () => {
        throw new Error("observer bug");
      },
    });

    const seen: number[] = [];
    for await (const n of stream) seen.push(n);
    expect(seen).toEqual([1, 2, 3]);
  });

  it("returns non-iterable values untouched", () => {
    const notAStream = { data: 42 };
    const result = observeStream(notAStream, { onChunk: () => {}, onEnd: () => {} });
    expect(result).toBe(notAStream);
  });
});
