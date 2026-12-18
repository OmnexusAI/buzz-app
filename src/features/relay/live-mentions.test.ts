import { assert, afterEach, expect, it, vi } from "vitest";
import { liveRecoveryStatus } from "./live-recovery";
import {
  liveMentionKinds,
  LIVE_MENTIONS_MARKER,
  liveProvenance,
  MENTIONS_RETRY_MS,
  SETUP_TIMEOUT_MS,
  subscribeRelayTraffic,
  type LiveCallbacks,
} from "./live";
import { keypair, message, verifyTestSignatures, signed } from "./testing";

class Socket {
  readyState = 1;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => Promise<void>;
  onclose?: () => void;
  onerror?: () => void;
  sent: unknown[][] = [];
  send(text: string) {
    const frame = JSON.parse(text);
    this.sent.push(frame);
    if (
      frame[0] === "REQ" &&
      typeof frame[1] === "string" &&
      frame[1].startsWith("probe-")
    )
      queueMicrotask(() => void this.receive(["EOSE", frame[1]]));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  async receive(value: unknown) {
    await this.onmessage?.({ data: JSON.stringify(value) });
  }
  async auth() {
    await this.receive(["AUTH", "challenge"]);
    const event = this.sent.find((entry) => entry[0] === "AUTH")?.[1] as {
      id: string;
    };
    await this.receive(["OK", event.id, true]);
  }
}
afterEach(() => vi.useRealTimers());

function setup(
  mentionKinds?: readonly number[],
  random: () => number = () => 0,
) {
  const key = keypair();
  const sockets: Socket[] = [];
  const callbacks = {
    receive: vi.fn(),
    state: vi.fn<LiveCallbacks["state"]>(),
    established: vi.fn(),
    denied: vi.fn(),
  } satisfies LiveCallbacks;
  const owner = subscribeRelayTraffic(
    "wss://relay.test",
    async (event) => signed(key, event),
    key.pubkey,
    callbacks,
    vi.fn(verifyTestSignatures),
    () => {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    undefined,
    undefined,
    undefined,
    undefined,
    random,
    undefined,
    mentionKinds,
  );
  owner.update([]);
  const socket = sockets[0];
  assert.exists(socket);
  return { key, socket, callbacks, owner };
}
const mentionRequests = (socket: Socket) =>
  socket.sent.filter(
    (frame) =>
      frame[0] === "REQ" &&
      (frame.slice(2) as { "#t"?: string[] }[]).some((filter) =>
        filter["#t"]?.includes("buzz:mentions"),
      ),
  );

it.each([
  [{}, undefined],
  // The pinned shape, but without the extension.
  [
    {
      supported_extensions: [],
      live_mentions: {
        reader_groups: {
          marker: { tag: "t", value: "buzz:mentions-groups" },
          kinds: [9, 40002, 40003, 45001, 45003],
        },
      },
    },
    undefined,
  ],
  // An older flag shape, or the wrong marker.
  [
    {
      supported_extensions: ["buzz-live-mentions"],
      live_mentions: { kinds: [9, 40002], reader_groups: true },
    },
    undefined,
  ],
  [
    {
      supported_extensions: ["buzz-live-mentions"],
      live_mentions: {
        reader_groups: {
          marker: { tag: "t", value: "buzz:mentions" },
          kinds: [9, 40002],
        },
      },
    },
    undefined,
  ],
  [
    {
      supported_extensions: ["buzz-live-mentions"],
      live_mentions: {
        reader_groups: {
          marker: { tag: "t", value: "buzz:mentions-groups" },
          kinds: [9, 40002, 40003, 45001, 45003],
        },
      },
    },
    [9, 40002],
  ],
])(
  "subscribes to mentions of the reader's groups only where NIP-LM serves them: %o",
  (info, expected) => {
    expect(liveMentionKinds(info)).toEqual(expected);
  },
);

it("subscribes once, live only, to mentions of the viewer and their groups, and delivers each as its channel's live traffic", async () => {
  vi.useFakeTimers();
  const h = setup([9, 40002]);
  try {
    await h.socket.auth();
    await vi.waitFor(() => expect(mentionRequests(h.socket)).toHaveLength(1));
    const [request] = mentionRequests(h.socket);
    assert.exists(request);
    expect(request.slice(2)).toEqual([
      expect.objectContaining({
        kinds: [9, 40002],
        "#p": [h.key.pubkey],
        "#t": LIVE_MENTIONS_MARKER,
        limit: 0,
      }),
    ]);
    expect(request.slice(2)[0]).not.toHaveProperty("#h");
    const sender = keypair();
    const event = message(sender, "room", "@team look", 1_700_000_000, [
      ["g", "33333333-3333-4333-8333-333333333333"],
    ]);
    await h.socket.receive(["EOSE", request[1]]);
    await h.socket.receive(["EVENT", request[1], event]);
    await vi.waitFor(() =>
      expect(h.callbacks.receive).toHaveBeenCalledWith(
        [expect.objectContaining({ id: event.id })],
        { phase: "live", channelId: "room", mention: true },
      ),
    );
  } finally {
    h.owner.dispose();
  }
});

it("opens no mentions subscription where the relay doesn't serve group mentions", async () => {
  vi.useFakeTimers();
  const h = setup();
  try {
    await h.socket.auth();
    await vi.advanceTimersByTimeAsync(100);
    expect(mentionRequests(h.socket)).toHaveLength(0);
  } finally {
    h.owner.dispose();
  }
});

it("keeps the mentions mark across the browser host only when it is exactly true", () => {
  expect(
    liveProvenance({ phase: "live", channelId: "room", mention: true }),
  ).toEqual({ phase: "live", channelId: "room", mention: true });
  expect(
    liveProvenance({ phase: "live", channelId: "room", mention: "true" }),
  ).toEqual({ phase: "live", channelId: "room" });
});

it("asks again on its own jittered backoff after an error CLOSED with the socket up, outside session recovery", async () => {
  vi.useFakeTimers();
  // The top of the jitter: a full wait.
  const h = setup([9, 40002], () => 1);
  try {
    await h.socket.auth();
    await vi.waitFor(() => expect(mentionRequests(h.socket)).toHaveLength(1));
    const [first] = mentionRequests(h.socket);
    assert.exists(first);
    await h.socket.receive(["EOSE", first[1]]);
    await h.socket.receive([
      "CLOSED",
      first[1],
      "error: live delivery interrupted; resubscribe",
    ]);
    // Session recovery leaves it alone: the route retries itself.
    const snapshot = h.callbacks.state.mock.lastCall?.[0];
    assert.exists(snapshot);
    expect(snapshot.status).toBe("connected");
    expect(
      liveRecoveryStatus({
        ...snapshot,
        roster: { state: "verified" },
        heads: [],
      }),
    ).not.toBe("failed");
    await vi.advanceTimersByTimeAsync(MENTIONS_RETRY_MS - 1);
    expect(mentionRequests(h.socket)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(mentionRequests(h.socket)).toHaveLength(2));
    // A second loss waits twice as long.
    const second = mentionRequests(h.socket)[1];
    assert.exists(second);
    await h.socket.receive([
      "CLOSED",
      second[1],
      "error: live mention delivery unavailable",
    ]);
    await vi.advanceTimersByTimeAsync(2 * MENTIONS_RETRY_MS - 1);
    expect(mentionRequests(h.socket)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(mentionRequests(h.socket)).toHaveLength(3));
  } finally {
    h.owner.dispose();
  }
});

it("adds the mentions subscription when discovery learns its kinds after the stream opened, on the same socket", async () => {
  vi.useFakeTimers();
  const h = setup();
  try {
    await h.socket.auth();
    await vi.advanceTimersByTimeAsync(100);
    expect(mentionRequests(h.socket)).toHaveLength(0);
    h.owner.watchMentions?.([9, 40002]);
    await vi.waitFor(() => expect(mentionRequests(h.socket)).toHaveLength(1));
    expect(h.socket.readyState).toBe(1);
  } finally {
    h.owner.dispose();
  }
});

it("retries live mentions whose setup never got EOSE on its own backoff, which a generic retry doesn't bypass", async () => {
  vi.useFakeTimers();
  const h = setup([9, 40002], () => 1);
  try {
    await h.socket.auth();
    await vi.waitFor(() => expect(mentionRequests(h.socket)).toHaveLength(1));
    // No EOSE: the setup deadline passes with the socket still up.
    await vi.advanceTimersByTimeAsync(SETUP_TIMEOUT_MS);
    expect(h.socket.readyState).toBe(1);
    // Unrelated recovery retries the stream's failed routes, not this one.
    h.owner.retry();
    await vi.advanceTimersByTimeAsync(10);
    expect(mentionRequests(h.socket)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MENTIONS_RETRY_MS);
    await vi.waitFor(() => expect(mentionRequests(h.socket)).toHaveLength(2));
  } finally {
    h.owner.dispose();
  }
});

it("lets a manual retry ask again for live mentions that have no retry of their own pending", async () => {
  vi.useFakeTimers();
  const h = setup([9, 40002], () => 1);
  try {
    await h.socket.auth();
    await vi.waitFor(() => expect(mentionRequests(h.socket)).toHaveLength(1));
    const [first] = mentionRequests(h.socket);
    assert.exists(first);
    // Quota refusals go through the route's ordinary failure path until its
    // automatic retries are spent.
    for (let attempt = 0; attempt < 20; attempt++) {
      const latest = mentionRequests(h.socket).at(-1);
      assert.exists(latest);
      await h.socket.receive([
        "CLOSED",
        latest[1],
        "rate-limited: quota exceeded; retry in 1s",
      ]);
      await vi.advanceTimersByTimeAsync(5_000);
      if (mentionRequests(h.socket).at(-1) === latest) break;
    }
    const settled = mentionRequests(h.socket).length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mentionRequests(h.socket)).toHaveLength(settled);
    const before = mentionRequests(h.socket).length;
    h.owner.retry();
    await vi.waitFor(() =>
      expect(mentionRequests(h.socket).length).toBeGreaterThan(before),
    );
  } finally {
    h.owner.dispose();
  }
});
