import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GeocoderServiceError,
  geocodeForward,
  parseRetryAfterMs,
  runGeocodeBatch,
  setGeocodingFetch,
  withGeocodeRetry,
  type GeocodeRetry,
  type GeocoderConfig,
} from "@geolibre/core";

const NOMINATIM: GeocoderConfig = {
  providerId: "nominatim",
  forwardEndpoint: "https://nominatim.openstreetmap.org/search",
  reverseEndpoint: "https://nominatim.openstreetmap.org/reverse",
};

/** The error geocodeForward throws for a refused request. */
function refusal(status = 429, retryAfterMs?: number): GeocoderServiceError {
  return new GeocoderServiceError(`Geocoder returned HTTP ${status}`, status, retryAfterMs);
}

/** A request that throws each of `errors` in turn, then returns "ok". */
function failingThenOk(errors: unknown[]): { request: () => Promise<string>; calls: () => number } {
  let calls = 0;
  return {
    request: () => {
      calls += 1;
      return calls <= errors.length ? Promise.reject(errors[calls - 1]) : Promise.resolve("ok");
    },
    calls: () => calls,
  };
}

/** A sleep that records each wait instead of making it. */
function recordedSleeps(): { waits: number[]; sleep: (ms: number) => Promise<void> } {
  const waits: number[] = [];
  return {
    waits,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  };
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

describe("parseRetryAfterMs", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");

  it("reads a whole number of seconds", () => {
    assert.equal(parseRetryAfterMs("120", now), 120_000);
    assert.equal(parseRetryAfterMs(" 0 ", now), 0);
  });

  it("reads an HTTP date as the time left until it", () => {
    assert.equal(parseRetryAfterMs("Wed, 09 Dec 2026 12:00:30 GMT", now), 30_000);
  });

  it("treats a date already past as no wait", () => {
    assert.equal(parseRetryAfterMs("Wed, 09 Dec 2026 11:59:00 GMT", now), 0);
  });

  it("returns undefined for a missing or unreadable value", () => {
    for (const value of [null, undefined, "", "  ", "soon", "soon 3", "1.5", "-3"]) {
      assert.equal(parseRetryAfterMs(value, now), undefined, String(value));
    }
  });
});

describe("GeocoderServiceError for a refused request", () => {
  it("keeps the HTTP status and the Retry-After the service sent", async () => {
    setGeocodingFetch(() =>
      Promise.resolve(new Response("slow down", { status: 429, headers: { "Retry-After": "7" } })),
    );
    try {
      await assert.rejects(geocodeForward("Paris", { config: NOMINATIM }), (error: unknown) => {
        assert.ok(error instanceof GeocoderServiceError);
        assert.equal(error.code, 429);
        assert.equal(error.retryAfterMs, 7_000);
        assert.equal(error.isRetryable, true);
        return true;
      });
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("measures a Retry-After date against the response's own Date", async () => {
    // The service's clock runs ten minutes ahead of this machine's. Measured
    // against this machine's clock, the wait would be over ten minutes, which
    // ends the retries at once.
    const sentAt = Date.now() + 10 * 60_000;
    setGeocodingFetch(() =>
      Promise.resolve(
        new Response("slow down", {
          status: 429,
          headers: {
            Date: new Date(sentAt).toUTCString(),
            "Retry-After": new Date(sentAt + 30_000).toUTCString(),
          },
        }),
      ),
    );
    try {
      await assert.rejects(geocodeForward("Paris", { config: NOMINATIM }), (error: unknown) => {
        assert.ok(error instanceof GeocoderServiceError);
        assert.equal(error.retryAfterMs, 30_000);
        return true;
      });
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("measures a Retry-After date against this machine's clock without a readable Date", async () => {
    for (const date of [undefined, "not a date"]) {
      const retryAt = new Date(Date.now() + 30_000).toUTCString();
      setGeocodingFetch(() =>
        Promise.resolve(
          new Response("slow down", {
            status: 429,
            headers: { "Retry-After": retryAt, ...(date ? { Date: date } : {}) },
          }),
        ),
      );
      try {
        await assert.rejects(geocodeForward("Paris", { config: NOMINATIM }), (error: unknown) => {
          assert.ok(error instanceof GeocoderServiceError);
          // The date drops the milliseconds, and the request takes a moment.
          const wait = error.retryAfterMs ?? -1;
          assert.ok(wait > 25_000 && wait <= 30_000, `${String(date)}: ${wait}`);
          return true;
        });
      } finally {
        setGeocodingFetch(null);
      }
    }
  });

  it("leaves retryAfterMs undefined when the service sent no Retry-After", async () => {
    setGeocodingFetch(() => Promise.resolve(new Response("busy", { status: 503 })));
    try {
      await assert.rejects(geocodeForward("Paris", { config: NOMINATIM }), (error: unknown) => {
        assert.ok(error instanceof GeocoderServiceError);
        assert.equal(error.retryAfterMs, undefined);
        assert.equal(error.isRetryable, true);
        return true;
      });
    } finally {
      setGeocodingFetch(null);
    }
  });

  it("counts only HTTP 429 and 503 as retryable", () => {
    for (const status of [400, 401, 403, 404, 500, 502]) {
      assert.equal(refusal(status).isRetryable, false, String(status));
    }
    assert.equal(new GeocoderServiceError("Invalid token").isRetryable, false);
  });
});

describe("withGeocodeRetry", () => {
  it("retries a refused request and returns the first success", async () => {
    const { request, calls } = failingThenOk([refusal(429), refusal(503)]);
    const { waits, sleep } = recordedSleeps();
    const retries: GeocodeRetry[] = [];
    const result = await withGeocodeRetry(request, {
      sleep,
      random: () => 0,
      onRetry: (retry) => retries.push(retry),
    });
    assert.equal(result, "ok");
    assert.equal(calls(), 3);
    assert.deepEqual(waits, [2_000, 4_000]);
    assert.deepEqual(
      retries.map(({ attempt, delayMs, error }) => [attempt, delayMs, error.code]),
      [
        [1, 2_000, 429],
        [2, 4_000, 503],
      ],
    );
  });

  it("waits as long as Retry-After asks", async () => {
    const { waits, sleep } = recordedSleeps();
    await withGeocodeRetry(failingThenOk([refusal(429, 30_000), refusal(429, 0)]).request, {
      sleep,
    });
    assert.deepEqual(waits, [30_000, 0]);
  });

  it("never waits less than minDelayMs, even when Retry-After asks for less", async () => {
    const { waits, sleep } = recordedSleeps();
    const errors = [refusal(429, 0), refusal(429, 500), refusal(429, 30_000), refusal()];
    await withGeocodeRetry(failingThenOk(errors).request, {
      sleep,
      minDelayMs: 1_100,
      random: () => 0.999_999,
    });
    // The floor lifts the two short Retry-After waits and leaves the longer ones.
    assert.deepEqual(waits, [1_100, 1_100, 30_000, 12_000]);
  });

  it("doubles the wait each retry, shortened at random by up to a quarter", async () => {
    const errors = [refusal(), refusal(), refusal(), refusal()];
    const longest = recordedSleeps();
    await withGeocodeRetry(failingThenOk(errors).request, {
      sleep: longest.sleep,
      random: () => 0,
    });
    assert.deepEqual(longest.waits, [2_000, 4_000, 8_000, 16_000]);
    const shortest = recordedSleeps();
    await withGeocodeRetry(failingThenOk(errors).request, {
      sleep: shortest.sleep,
      random: () => 0.999_999,
    });
    assert.deepEqual(shortest.waits, [1_500, 3_000, 6_000, 12_000]);
  });

  it("throws the last refusal after four retries", async () => {
    const last = refusal(503);
    const { request, calls } = failingThenOk([refusal(), refusal(), refusal(), refusal(), last]);
    const { waits, sleep } = recordedSleeps();
    await assert.rejects(withGeocodeRetry(request, { sleep }), (error) => error === last);
    assert.equal(calls(), 5);
    assert.equal(waits.length, 4);
  });

  it("honours a smaller retry count", async () => {
    const { request, calls } = failingThenOk([refusal(), refusal()]);
    const { sleep } = recordedSleeps();
    await assert.rejects(withGeocodeRetry(request, { sleep, retries: 1 }), GeocoderServiceError);
    assert.equal(calls(), 2);
  });

  it("throws at once when the service asks for a wait over a minute", async () => {
    const tooLong = refusal(429, 120_000);
    const { request, calls } = failingThenOk([tooLong]);
    const { waits, sleep } = recordedSleeps();
    await assert.rejects(withGeocodeRetry(request, { sleep }), (error) => error === tooLong);
    assert.equal(calls(), 1);
    assert.deepEqual(waits, []);
  });

  it("throws any other error at once", async () => {
    const errors = [
      refusal(400),
      refusal(403),
      new TypeError("Failed to fetch"),
      new DOMException("Aborted", "AbortError"),
    ];
    for (const thrown of errors) {
      const { request, calls } = failingThenOk([thrown]);
      const { waits, sleep } = recordedSleeps();
      await assert.rejects(withGeocodeRetry(request, { sleep }), (error) => error === thrown);
      assert.equal(calls(), 1);
      assert.deepEqual(waits, []);
    }
  });

  it("rejects with an AbortError, without retrying, when cancelled before a wait", async () => {
    const controller = new AbortController();
    const { request, calls } = failingThenOk([refusal(429, 60_000)]);
    await assert.rejects(
      withGeocodeRetry(request, { signal: controller.signal, onRetry: () => controller.abort() }),
      isAbort,
    );
    assert.equal(calls(), 1);
  });

  it("cuts a wait short when cancelled during it", async () => {
    const controller = new AbortController();
    const { request, calls } = failingThenOk([refusal(429, 60_000)]);
    const startedAt = Date.now();
    await assert.rejects(
      withGeocodeRetry(request, {
        signal: controller.signal,
        onRetry: () => setTimeout(() => controller.abort(), 10),
      }),
      isAbort,
    );
    assert.ok(Date.now() - startedAt < 5_000, "the 60 s wait was cut short");
    assert.equal(calls(), 1);
  });

  it("retries geocodeForward through the injected fetch", async () => {
    const statuses = [429, 200];
    const seen: string[] = [];
    setGeocodingFetch((input) => {
      seen.push(String(input));
      const status = statuses.shift() ?? 200;
      return Promise.resolve(
        status === 200
          ? new Response(JSON.stringify([{ lat: "48.85", lon: "2.35", display_name: "Paris" }]), {
              status,
            })
          : new Response("busy", { status, headers: { "Retry-After": "1" } }),
      );
    });
    try {
      const { waits, sleep } = recordedSleeps();
      const matches = await withGeocodeRetry(
        () => geocodeForward("Paris", { config: NOMINATIM, limit: 1 }),
        { sleep },
      );
      assert.equal(matches[0]?.displayName, "Paris");
      assert.deepEqual(waits, [1_000]);
      assert.equal(seen.length, 2);
    } finally {
      setGeocodingFetch(null);
    }
  });
});

/** A clock that only the recorded sleeps and `pass` move forward. */
function fakeClock(): {
  now: () => number;
  pass: (ms: number) => void;
  waits: number[];
  sleep: (ms: number) => Promise<void>;
} {
  let time = 0;
  const waits: number[] = [];
  return {
    now: () => time,
    pass: (ms) => {
      time += ms;
    },
    waits,
    sleep: (ms) => {
      waits.push(ms);
      time += ms;
      return Promise.resolve();
    },
  };
}

/**
 * A send that answers each request with the next of its scripted outcomes. An
 * error is thrown, anything else returned, and a request with no outcome left
 * returns its own name in capitals.
 */
function scriptedSend(script: Record<string, unknown[]> = {}): {
  send: (request: string) => Promise<string>;
  sent: string[];
} {
  const sent: string[] = [];
  return {
    sent,
    send: (request) => {
      sent.push(request);
      const outcome = script[request]?.shift();
      if (outcome instanceof Error || outcome instanceof DOMException) {
        return Promise.reject(outcome);
      }
      return Promise.resolve(outcome === undefined ? request.toUpperCase() : String(outcome));
    },
  };
}

describe("runGeocodeBatch", () => {
  it("sends each request in order and reports what it returned", async () => {
    const { send, sent } = scriptedSend();
    const events: string[] = [];
    const stop = await runGeocodeBatch(["a", "b", "c"], send, {
      intervalMs: 0,
      onRequest: (request, index) => events.push(`${index}: ${request}`),
      onResult: (request, result) => events.push(`${request} -> ${result}`),
      onError: (request) => events.push(`${request} failed`),
    });
    assert.equal(stop, null);
    assert.deepEqual(sent, ["a", "b", "c"]);
    assert.deepEqual(events, ["0: a", "a -> A", "1: b", "b -> B", "2: c", "c -> C"]);
  });

  it("starts each request at least intervalMs after the last one started", async () => {
    const clock = fakeClock();
    const { send } = scriptedSend();
    await runGeocodeBatch(
      ["a", "b", "c"],
      (request) => {
        clock.pass(300);
        return send(request);
      },
      { intervalMs: 1_000, now: clock.now, sleep: clock.sleep, onResult() {}, onError() {} },
    );
    // Each request took 300 ms, so the next one waits the other 700.
    assert.deepEqual(clock.waits, [700, 700]);
  });

  it("paces from a retry, so the next request waits a full interval after it", async () => {
    const clock = fakeClock();
    const { send, sent } = scriptedSend({ a: [refusal(429, 0)] });
    const retries: GeocodeRetry[] = [];
    await runGeocodeBatch(["a", "b"], send, {
      intervalMs: 1_000,
      now: clock.now,
      sleep: clock.sleep,
      onRetry: (retry) => retries.push(retry),
      onResult() {},
      onError() {},
    });
    assert.deepEqual(sent, ["a", "a", "b"]);
    // The retry waits the interval although Retry-After asked for no wait, and
    // "b" then waits a full interval after the retry, not after the first try.
    assert.deepEqual(
      retries.map(({ delayMs }) => delayMs),
      [1_000],
    );
    assert.deepEqual(clock.waits, [1_000, 1_000]);
  });

  it("stops when the service keeps refusing a request, and returns the rest unsent", async () => {
    const last = refusal(503);
    const { send, sent } = scriptedSend({ b: [refusal(), refusal(), refusal(), refusal(), last] });
    const { sleep } = recordedSleeps();
    const results: string[] = [];
    const errors: Array<[string, unknown]> = [];
    const stop = await runGeocodeBatch(["a", "b", "c", "d"], send, {
      intervalMs: 0,
      sleep,
      onResult: (request) => results.push(request),
      onError: (request, error) => errors.push([request, error]),
    });
    // "b" was tried five times, and "c" and "d" were never sent.
    assert.deepEqual(sent, ["a", "b", "b", "b", "b", "b"]);
    assert.deepEqual(results, ["a"]);
    assert.deepEqual(errors, [["b", last]]);
    assert.deepEqual(stop, { error: last, notSent: ["c", "d"] });
  });

  it("goes on after any other failure", async () => {
    const badRequest = refusal(400);
    const offline = new TypeError("Failed to fetch");
    const { send, sent } = scriptedSend({ b: [badRequest], c: [offline] });
    const errors: Array<[string, unknown]> = [];
    const stop = await runGeocodeBatch(["a", "b", "c", "d"], send, {
      intervalMs: 0,
      onResult() {},
      onError: (request, error) => errors.push([request, error]),
    });
    assert.equal(stop, null);
    assert.deepEqual(sent, ["a", "b", "c", "d"]);
    assert.deepEqual(errors, [
      ["b", badRequest],
      ["c", offline],
    ]);
  });

  it("does not stop at a refusal of the last request, with nothing left unsent", async () => {
    const refused = refusal(429, 120_000);
    const { send } = scriptedSend({ b: [refused] });
    const errors: unknown[] = [];
    const stop = await runGeocodeBatch(["a", "b"], send, {
      intervalMs: 0,
      onResult() {},
      onError: (_request, error) => errors.push(error),
    });
    assert.equal(stop, null);
    assert.deepEqual(errors, [refused]);
  });

  it("counts an error onResult throws as that request's failure", async () => {
    const { send } = scriptedSend();
    const thrown = new Error("Not a point");
    const errors: Array<[string, unknown]> = [];
    const stop = await runGeocodeBatch(["a", "b"], send, {
      intervalMs: 0,
      onResult: (request) => {
        if (request === "a") throw thrown;
      },
      onError: (request, error) => errors.push([request, error]),
    });
    assert.equal(stop, null);
    assert.deepEqual(errors, [["a", thrown]]);
  });

  it("rejects with an AbortError, not reported as a failure, when a request is cancelled", async () => {
    const { send, sent } = scriptedSend({ b: [new DOMException("Aborted", "AbortError")] });
    const errors: unknown[] = [];
    await assert.rejects(
      runGeocodeBatch(["a", "b", "c"], send, {
        intervalMs: 0,
        onResult() {},
        onError: (_request, error) => errors.push(error),
      }),
      isAbort,
    );
    assert.deepEqual(sent, ["a", "b"]);
    assert.deepEqual(errors, []);
  });

  it("cuts the wait before the next request short when cancelled", async () => {
    const controller = new AbortController();
    const { send, sent } = scriptedSend();
    const startedAt = Date.now();
    await assert.rejects(
      runGeocodeBatch(["a", "b"], send, {
        signal: controller.signal,
        intervalMs: 60_000,
        now: () => 0,
        onResult: () => controller.abort(),
        onError() {},
      }),
      isAbort,
    );
    assert.ok(Date.now() - startedAt < 5_000, "the 60 s wait was cut short");
    assert.deepEqual(sent, ["a"]);
  });

  it("stops before the next request when cancelled with zero delay", async () => {
    const controller = new AbortController();
    const { send, sent } = scriptedSend();
    const requested: string[] = [];
    const errors: unknown[] = [];
    await assert.rejects(
      runGeocodeBatch(["a", "b"], send, {
        signal: controller.signal,
        intervalMs: 0,
        onRequest: (request) => requested.push(request),
        onResult: () => controller.abort(),
        onError: (_request, error) => errors.push(error),
      }),
      isAbort,
    );
    assert.deepEqual(requested, ["a"]);
    assert.deepEqual(sent, ["a"]);
    assert.deepEqual(errors, []);
  });

  it("rejects with an AbortError when cancelled on the final request", async () => {
    const controller = new AbortController();
    const { send, sent } = scriptedSend();
    const errors: unknown[] = [];
    await assert.rejects(
      runGeocodeBatch(["a"], send, {
        signal: controller.signal,
        intervalMs: 0,
        onResult: () => controller.abort(),
        onError: (_request, error) => errors.push(error),
      }),
      isAbort,
    );
    assert.deepEqual(sent, ["a"]);
    assert.deepEqual(errors, []);
  });
});
