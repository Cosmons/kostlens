/**
 * Stream observation helper shared by the SDK wrappers.
 *
 * Wraps an async-iterable IN PLACE (own Symbol.asyncIterator property) so
 * the host receives the exact same object, so provider-SDK extras like
 * `.controller` or helper methods keep working, while we see every chunk
 * and fire exactly one `onEnd` when the stream finishes, errors, or is
 * abandoned early (break/return). The sacred rule applies throughout:
 * observer failures must never disturb the stream.
 */

/**
 * Marks a provider client as wrapped and reports whether it already was.
 * Wrapping twice (module re-evaluation, hot reload, two modules sharing one
 * client) would report every call twice and inflate the customer's spend.
 */
const WRAPPED = Symbol.for("kostlens.wrapped");

export function isWrapped(target: object): boolean {
  const holder = target as Record<symbol, unknown>;
  if (holder[WRAPPED]) return true;
  try {
    Object.defineProperty(target, WRAPPED, { value: true, enumerable: false });
  } catch {
    /* frozen client: wrapping still works, we just can't mark it */
  }
  return false;
}

export interface StreamObserver {
  onChunk: (chunk: unknown) => void;
  /**
   * When true, the chunk is observed but NOT handed to the host. Used for
   * chunks that only exist because WE asked for them (the usage-only chunk
   * OpenAI appends when we inject stream_options.include_usage): the host's
   * loop never saw those before, and `chunk.choices[0]` on them throws.
   */
  skipChunk?: (chunk: unknown) => boolean;
  /** Called exactly once. `error` is set when the stream failed. */
  onEnd: (outcome: { error?: unknown }) => void;
}

export function observeStream<S>(stream: S, observer: StreamObserver): S {
  const iterable = stream as {
    [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
  } | null;
  const factory = iterable?.[Symbol.asyncIterator];
  // Not iterable (unexpected SDK shape): hand it back untouched, untracked.
  if (!iterable || typeof factory !== "function") return stream;

  let settled = false;
  const settle = (outcome: { error?: unknown }) => {
    if (settled) return;
    settled = true;
    try {
      observer.onEnd(outcome);
    } catch {
      /* never hurt the host */
    }
  };

  const wrapped = () => {
    const source = factory.call(stream);
    return {
      async next() {
        try {
          // Loops so a skipped chunk pulls the next one instead of handing
          // the host a value its own code never expected to see.
          for (;;) {
            const result = await source.next();
            if (result.done) {
              settle({});
              return result;
            }
            try {
              observer.onChunk(result.value);
            } catch {
              /* observer bugs must not break the stream */
            }
            let skip = false;
            try {
              skip = observer.skipChunk?.(result.value) === true;
            } catch {
              skip = false;
            }
            if (!skip) return result;
          }
        } catch (error) {
          settle({ error });
          throw error;
        }
      },
      async return(value?: unknown) {
        // Host stopped early (break / abort): report what we saw so far.
        settle({});
        return source.return
          ? source.return(value)
          : { done: true as const, value: undefined };
      },
      async throw(error?: unknown) {
        settle({ error });
        if (source.throw) return source.throw(error);
        throw error;
      },
    };
  };

  try {
    iterable[Symbol.asyncIterator] = wrapped;
  } catch {
    // Frozen/sealed/proxied stream object: tracking is optional, the host's
    // stream is not. Hand it back exactly as it came.
    return stream;
  }

  return stream;
}
