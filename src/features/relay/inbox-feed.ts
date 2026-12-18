import { createInboxReactions } from "./inbox-reactions";
import { viewerMember } from "./membership";
import { listByteSize } from "./budget";
import type { ChannelQueries } from "./contracts";
import type { RelayEvent, ReadFilter } from "./events";
import type { RelayReader } from "./reader";
import { freezeArray } from "../../shared/freeze-array.ts";

const mentionKinds = [9, 40002];
/** The relay's mentions-of-me read with its group opt-in (NIP-11
 * `live_mentions.reader_groups`): it also returns events that `g`-tag a group
 * the reader is in, resolved by the relay when it reads. */
const MENTIONS_OF_ME = ["buzz:mentions", "buzz:mentions-groups"];
/** Group reads always carry a window: their cost grows with how many group
 * mentions it holds. */
const GROUP_MENTIONS_WINDOW_SECONDS = 30 * 24 * 60 * 60;
const cursorOf = (event: RelayEvent) => ({
  until: event.created_at,
  before_id: event.id,
});
const older = (event: RelayEvent, cursor: ReturnType<typeof cursorOf>) =>
  event.created_at < cursor.until ||
  (event.created_at === cursor.until && event.id > cursor.before_id);
export type InboxFeedSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "error";
  error?: string | undefined;
  /** Exact addressed targets whose stored edits/deletions are not settled. */
  incomplete: readonly string[];
}>;

/** The session owns finite, verified, viewer-addressed history. No new live route,
 * polling, or parallel channel store. Current membership gates completeness targets. */
export function createInboxFeed({
  viewer,
  reactionReader,
  relayAuthor,
  signingAuthority,
  channels,
  reader,
  addressedRead,
  retainedEvent,
  retainedEditIds,
  groupMentions,
  notify = (listener) => listener(),
}: {
  viewer: string;
  reactionReader?: RelayReader;
  relayAuthor?: string | undefined;
  signingAuthority?: string | undefined;
  channels: ChannelQueries;
  reader: RelayReader;
  /** Private lookups in the existing bounded unread evidence owner. */
  retainedEvent: (id: string) => RelayEvent | undefined;
  retainedEditIds: (ids: readonly string[]) => readonly string[];
  /** Verified session admission calls prepare before publishing unread evidence. */
  addressedRead: (
    filter: ReadFilter,
    signal: AbortSignal,
    prepare: (events: readonly RelayEvent[]) => void,
  ) => Promise<readonly RelayEvent[]>;
  /** Where the relay advertises `live_mentions.reader_groups`: `mark`
   * records events its mentions-of-me read returned, which mention the viewer
   * by construction, before unread classifies them; `has` asks. */
  groupMentions?: Readonly<{
    /** Records ids; `reclassify` false defers unread's update to
     * `reclassify`. */
    mark: (ids: readonly string[], reclassify?: boolean) => void;
    reclassify: (ids: readonly string[]) => void;
    has: (id: string) => boolean;
  }>;
  notify?: (listener: () => void) => void;
}) {
  const reactions = createInboxReactions({
    reader: reactionReader ?? reader,
    viewer,
    channels,
    relayAuthor,
    signingAuthority,
    notify,
  });
  let closed = false;
  let epoch = 0;
  let work: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let requested = false;
  let snapshot: InboxFeedSnapshot = Object.freeze({
    status: "idle",
    incomplete: [],
  });
  const listeners = new Set<() => void>();
  // Metadata can hide a row without revoking access. Settle its overlays before
  // later ordinary metadata can reveal the retained mention.
  const admitted = (event: RelayEvent) => {
    if (
      !event.tags.some(([name, value]) => name === "p" && value === viewer) &&
      !groupMentions?.has(event.id)
    )
      return false;
    const hs = event.tags.filter(([name]) => name === "h");
    return (
      hs.length === 0 ||
      (hs.length === 1 &&
        channels
          .list()
          .channels.some(
            (channel) =>
              channel.id === hs[0]?.[1] &&
              !channel.huddle &&
              !channel.cached &&
              viewerMember(channel, viewer),
          ))
    );
  };
  function project(events: readonly RelayEvent[]) {
    return freezeArray(
      events.filter(
        (event) => mentionKinds.includes(event.kind) && admitted(event),
      ),
    );
  }
  function publish(patch: Partial<InboxFeedSnapshot>) {
    if (closed) return;
    snapshot = Object.freeze({
      ...snapshot,
      ...patch,
    });
    for (const listener of listeners) notify(listener);
  }
  async function overlays(
    ids: readonly string[],
    kinds: readonly number[],
    signal: AbortSignal,
  ) {
    if (!ids.length) return [];
    const collected: RelayEvent[] = [];
    let cursor: ReturnType<typeof cursorOf> | undefined;
    for (;;) {
      const page = [
        ...(await reader.read(
          [
            {
              kinds,
              "#e": ids,
              limit: 500,
              ...(cursor ?? {}),
            },
          ],
          { signal },
        )),
      ].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
      const previous = cursor;
      if (previous && page.some((event) => !older(event, previous)))
        throw new Error("Inbox message updates did not advance. Retry inbox.");
      collected.push(...page);
      if (collected.length > 2000 || listByteSize(collected) > 4 * 1024 * 1024)
        throw new Error(
          "Inbox message updates exceed the read budget. Retry inbox.",
        );
      const last = page.at(-1);
      if (!last) return collected;
      cursor = cursorOf(last);
      // Authorized responses can have short pages. Only empty ends the walk.
    }
  }
  /** The relay's mentions-of-me read with its group opt-in, marking the
   * group mentions it returns before unread classifies them. */
  function mentionsOfMe(
    signal: AbortSignal,
    prepare: (events: readonly RelayEvent[]) => void = () => {},
  ) {
    return addressedRead(
      {
        kinds: mentionKinds,
        "#p": [viewer],
        "#t": MENTIONS_OF_ME,
        since: Math.floor(Date.now() / 1000) - GROUP_MENTIONS_WINDOW_SECONDS,
        limit: 50,
      },
      signal,
      (events) => {
        // The marks first, so these rows are admitted and marked incomplete;
        // then unread classifies them again, with their previews guarded.
        const marked = events.flatMap((event) =>
          event.tags.some(([name]) => name === "g") ? [event.id] : [],
        );
        groupMentions?.mark(marked, false);
        prepare(events);
        groupMentions?.reclassify(marked);
      },
    );
  }
  /** The feed's one read job, at the widest scope asked for so far:
   * `full` is Activity's history (direct mentions, group mentions and their
   * edits and deletions); `mentions` is the NIP-LM safety net's group
   * mentions read with the same checks; `check` only settles the rows already
   * waiting on them, as a preview that shows one asks. Every scope marks the
   * rows it reads incomplete and clears exactly the ones it checked, under
   * the one controller that disconnect, clear and dispose abort. */
  type Scope = "full" | "mentions" | "check";
  const SCOPE_RANK: Record<Scope, number> = { check: 0, mentions: 1, full: 2 };
  let workScope: Scope | undefined;
  /** Rows a pass has checked since the feed was last cleared. Outside
   * Activity's full read, the safety net checks only rows new to it, so a
   * steady tick is one mentions read plus overlays for what's new. A check
   * counts only while unread still holds the row and what it learned: a row
   * unread evicted comes back as its original, so it is checked again. */
  const checkedIds = new Set<string>();
  const noteChecked = (ids: Iterable<string>) => {
    for (const id of ids) {
      checkedIds.delete(id);
      checkedIds.add(id);
    }
    for (const id of checkedIds) {
      if (checkedIds.size <= 2000) break;
      checkedIds.delete(id);
    }
  };
  function refresh(scope: Scope = "full"): Promise<void> {
    if (closed) return Promise.resolve();
    if (work && workScope && SCOPE_RANK[workScope] >= SCOPE_RANK[scope])
      return work;
    // A wider scope waits for the job in flight, then runs, unless a
    // disconnect or clear retired the feed meanwhile; the demand stays
    // recorded so a reconnect honors it.
    if (work) {
      if (scope === "full") requested = true;
      const queuedAt = epoch;
      return work.then(() => (queuedAt === epoch ? refresh(scope) : undefined));
    }
    if (scope === "full") requested = true;
    const full = scope === "full";
    const generation = epoch;
    const owned = new AbortController();
    controller = owned;
    workScope = scope;
    // Do not clear incomplete targets on retry: the new first read can re-admit
    // the old body before its stored overlays are checked again.
    work = (async () => {
      try {
        // Decided before admission, while unread still shows what it holds.
        const reused = new Set<string>();
        const pending = (events: readonly RelayEvent[]) => {
          if (closed || generation !== epoch || owned.signal.aborted) return;
          if (!full)
            for (const event of events)
              if (checkedIds.has(event.id) && retainedEvent(event.id))
                reused.add(event.id);
          const ids = project(events)
            .map((event) => event.id)
            .filter((id) => !reused.has(id));
          if (ids.length)
            publish({
              incomplete: freezeArray([
                ...new Set([...snapshot.incomplete, ...ids]),
              ]),
            });
        };
        const mentions: RelayEvent[] = [];
        // Bounded addressed chat history; nonchat and approvals belong elsewhere.
        if (full)
          mentions.push(
            ...(await addressedRead(
              { kinds: mentionKinds, "#p": [viewer], limit: 50 },
              owned.signal,
              pending,
            )),
          );
        // Mentions of the groups the viewer is in, at parity with `#p`: the
        // relay resolves which groups are theirs when it reads, so every
        // event it returns mentions them. Like `#p`, only channels the
        // viewer has joined are admitted (see admitted).
        if (
          scope !== "check" &&
          groupMentions &&
          !(closed || generation !== epoch)
        )
          mentions.push(...(await mentionsOfMe(owned.signal, pending)));
        if (closed || generation !== epoch) return;
        // Retry older failed targets even when newer addressed rows pushed them
        // beyond the latest page; never clear an unchecked exact ID.
        const targets = [
          ...new Set([
            ...snapshot.incomplete,
            ...project(mentions)
              .map((event) => event.id)
              .filter((id) => !reused.has(id)),
          ]),
        ];
        const updates = await overlays(targets, [40003, 5, 9005], owned.signal);
        const edits = updates.filter((event) => event.kind === 40003);
        await overlays(
          [
            ...new Set([
              ...retainedEditIds(targets),
              ...edits.map((event) => event.id),
            ]),
          ],
          [5, 9005],
          owned.signal,
        );
        if (closed || generation !== epoch) return;
        const checked = new Set(targets);
        noteChecked(checked);
        publish({
          ...(full ? { status: "ready" as const, error: undefined } : {}),
          incomplete: freezeArray(
            snapshot.incomplete.filter((id) => !checked.has(id)),
          ),
        });
      } catch (error) {
        if (closed || generation !== epoch || owned.signal.aborted) return;
        // Outside Activity the rows stay waiting; the next pass checks them.
        if (full)
          publish({
            status: "error",
            error:
              error instanceof Error
                ? error.message
                : "Inbox history unavailable",
          });
      }
    })().finally(() => {
      if (controller === owned) {
        controller = undefined;
        work = undefined;
        workScope = undefined;
      }
    });
    if (full && generation === epoch && controller === owned)
      publish({ status: "loading", error: undefined });
    return work;
  }
  function clear(incomplete: readonly string[] = []) {
    checkedIds.clear();
    reactions.clear();
    epoch++;
    controller?.abort();
    controller = undefined;
    work = undefined;
    workScope = undefined;
    // Previously demanded data recovers explicitly or through reconnect.
    publish({ status: "idle", incomplete, error: undefined });
  }
  const retainedIncomplete = () =>
    freezeArray(snapshot.incomplete.filter((id) => retainedEvent(id)));
  return Object.freeze({
    reactions,
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ensure: () =>
      work && workScope === "full"
        ? work
        : snapshot.status === "idle"
          ? refresh()
          : Promise.resolve(),
    refresh: () => refresh(),
    /** NIP-LM's periodic safety net: the mentions-of-me read alone, which
     * feeds unread and alerts; `#p` history and overlays stay with Inbox. */
    /** NIP-LM's periodic safety net: the group mentions read with its
     * checks, or Activity's full read when Activity is in use. */
    readMentions() {
      if (closed || !groupMentions) return Promise.resolve();
      return refresh(
        requested && snapshot.status !== "idle" ? "full" : "mentions",
      ).catch(() => {});
    },
    /** Settles any of `ids` still waiting on their edits and deletions, as a
     * preview showing them asks. */
    settle(ids: readonly string[]) {
      if (closed || !ids.some((id) => snapshot.incomplete.includes(id)))
        return Promise.resolve();
      return refresh("check");
    },
    stale() {
      // Edits and deletions may land while disconnected: every row is
      // checked again by the next pass.
      checkedIds.clear();
      reactions.stale();
      epoch++;
      controller?.abort();
      controller = undefined;
      work = undefined;
      workScope = undefined;
      publish({
        status: "idle",
        incomplete: retainedIncomplete(),
        error: undefined,
      });
    },
    reconnect() {
      reactions.reconnect();
      if (requested) void refresh();
    },
    clear: () => clear(),
    purge: () => clear(retainedIncomplete()),
    dispose() {
      reactions.dispose();
      closed = true;
      epoch++;
      controller?.abort();
      controller = undefined;
      work = undefined;
      workScope = undefined;
      // Retained capabilities expose no retired content; do not notify dead consumers.
      snapshot = Object.freeze({
        status: "idle",
        incomplete: [],
      });
      listeners.clear();
    },
  });
}
