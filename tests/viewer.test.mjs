import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { neventEncode, nsecEncode } from "nostr-tools/nip19";
import { CONFIG, UI_STRINGS } from "../config.js";
import { NostrClient, NostrCodec, StorageManager, EventValidator, ProfileStore, EventReference } from "../nostr-core.js";
import { SettingsUIHandler, UIManager } from "../ui.js";

const now = () => 1_800_000_000_000;
const time = now() / 1000;
const key = (value) => new Uint8Array(32).fill(value);
const owner = getPublicKey(key(1));
const alice = getPublicKey(key(2));
const bob = getPublicKey(key(3));
const hex = (n) => n.toString(16).padStart(64, "0");
const signed = (kind, tags = [], { by = 1, content = "", created_at = 100 } = {}) =>
    finalizeEvent({ kind, content, tags, created_at }, key(by));
const note = (by, content, tags = []) => signed(1, tags, { by, content, created_at: time });

function store() {
    const data = new Map();
    return new StorageManager({
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
    });
}

function setup(t, count = 1, storage = store()) {
    const validator = new EventValidator(storage, { now });
    const client = new NostrClient(storage, validator, { now });
    client.inbox.now = () => 0;
    const sockets = Array.from({ length: count }, (_, i) => ({
        readyState: WebSocket.OPEN,
        _read: true,
        _relayUrl: "wss://relay-" + i + ".invalid",
        sent: [],
        send(data) { this.sent.push(JSON.parse(data)); },
        close() { this.readyState = WebSocket.CLOSED; },
        requests(kind) {
            return this.sent.filter(([type, , filter]) => type === "REQ" && filter.kinds.includes(kind));
        },
        latest(kind) { return this.requests(kind).at(-1)[1]; },
        feed(...frame) {
            client._handleMessage({ data: JSON.stringify(frame) }, this);
            client.inbox.drain();
        },
        finish(id, event) {
            if (event) this.feed("EVENT", id, event);
            this.feed("EOSE", id);
        },
    }));
    storage.saveRelays(sockets.map((ws) => ({ url: ws._relayUrl, read: true, write: true })));
    client.sockets = sockets;
    for (const ws of sockets) client._attachSocketListeners(ws);
    t.after(() => {
        storage.saveRelays([]);
        client.connect();
    });
    const update = (changes) => client.updateViewerSettings(changes);
    return { storage, validator, client, sockets, ws: sockets[0], update };
}

function settings(t, client, storage) {
    const alerts = [];
    const original = { alert: globalThis.alert, window: globalThis.window };
    globalThis.alert = (msg) => alerts.push(msg);
    globalThis.window = {};
    t.after(() => Object.assign(globalThis, original));
    const dom = {
        inputs: { publicKey: new EventTarget(), follow: new EventTarget(), umbrella: new EventTarget() },
        buttons: { savePublicKey: new EventTarget(), removePublicKey: new EventTarget() },
        lists: { localFilters: {} },
        status: { follow: {}, mute: {} },
    };
    const handler = new SettingsUIHandler(dom, storage, client, {});
    client.onListStatus = () => handler.syncViewer();
    handler.syncViewer({ resetInput: true });
    return { handler, dom, alerts };
}

test("home loader settles initial history without closing live subscriptions", (t) => {
    const { client, sockets, ws } = setup(t, 2);
    const [first, second] = sockets;
    const changes = [];
    client.onHomeLoading = (loading) => changes.push(loading);
    client.startSubscription();
    const id = ws.latest(1);
    assert.equal(client.homeLoading, true);
    first.feed("EOSE");
    first.feed("EOSE", "not-home");
    assert.equal(client.homeLoading, true);
    first.feed("EOSE", id);
    assert.equal(client.homeLoading, true);
    second.feed("CLOSED", id);
    assert.equal(client.homeLoading, false);
    assert.deepEqual(changes, [true, false]);
    assert.equal(client.homeHistoryTimer, null);
    assert.equal(client.homeHistoryPending.size, 0);
    const delivered = [];
    client.onEventCallback = (event) => delivered.push(event.id);
    const liveNote = note(2, "ライブ");
    first.feed("EVENT", id, liveNote);
    assert.deepEqual(delivered, [liveNote.id]);
});

test("home loader handles connecting and disconnected relays, timeouts and no relays", async (t) => {
    const { client, sockets } = setup(t, 2);
    const [first, second] = sockets;
    second.readyState = WebSocket.CONNECTING;
    const previousTimeout = CONFIG.HOME_HISTORY_TIMEOUT_MS;
    CONFIG.HOME_HISTORY_TIMEOUT_MS = 10;
    t.after(() => { CONFIG.HOME_HISTORY_TIMEOUT_MS = previousTimeout; });
    client.startSubscription();
    first.feed("EOSE", first.latest(1));
    assert.equal(client.homeLoading, true);
    second.close();
    second.onclose();
    assert.equal(client.homeLoading, false);
    client.startSubscription();
    assert.equal(client.homeLoading, true);
    await delay(25);
    assert.equal(client.homeLoading, false);
    client.sockets = [];
    client.startSubscription();
    assert.equal(client.homeLoading, false);
});

test("home loader follows the current follow query and every author chunk", (t) => {
    const { client, ws, update } = setup(t);
    client.startSubscription();
    const previous = ws.latest(1);
    update({ pubkey: owner, timelineMode: "follow" });
    assert.equal(client.homeLoading, true);
    ws.feed("EOSE", previous);
    assert.equal(client.homeLoading, true);
    ws.finish(ws.latest(3), signed(3));
    assert.equal(client.homeLoading, false);

    client.startSubscription();
    const tags = Array.from({ length: CONFIG.FOLLOW_AUTHOR_CHUNK_SIZE + 1 }, (_, i) => ["p", hex(i + 1)]);
    ws.finish(ws.latest(3), signed(3, tags, { created_at: 101 }));
    assert.equal(client.homeLoading, true);
    const chunks = ws.requests(1).slice(-2);
    ws.feed("EOSE", chunks[0][1]);
    assert.equal(client.homeLoading, true);
    ws.feed("EOSE", chunks[1][1]);
    assert.equal(client.homeLoading, false);

    client.startSubscription();
    ws.finish(ws.latest(3));
    assert.equal(client.homeLoading, false);
});

test("loader is a separate status and is hidden when home notes or another view are shown", () => {
    const ui = new UIManager({}, {}, {});
    const loader = { hidden: true };
    ui.dom.timelineLoader = loader;
    ui.dom.timeline = { children: [] };
    ui.setHomeLoading(true);
    assert.equal(loader.hidden, false);
    ui.dom.timeline.children.push({});
    ui._syncHomeLoader();
    assert.equal(loader.hidden, true);
    ui.dom.timeline.children = [];
    ui.threadRootId = hex(1);
    ui._syncHomeLoader();
    assert.equal(loader.hidden, true);
    ui.threadRootId = null;
    ui.profilePubkey = owner;
    ui._syncHomeLoader();
    assert.equal(loader.hidden, true);
    ui.profilePubkey = null;
    ui._syncHomeLoader();
    assert.equal(loader.hidden, false);
    ui.setHomeLoading(false);
    assert.equal(loader.hidden, true);
});

test("optional npub/hex registration and removal preserve migrated local settings", (t) => {
    const { storage, client, update, ws } = setup(t);
    const { dom, handler, alerts } = settings(t, client, storage);
    storage.saveRelays([{ url: "wss://example.invalid", read: true, write: true }]);
    storage.saveUserNgWords(["禁句"]);
    storage.saveBlockedPubkeys([bob]);
    assert.equal(dom.inputs.follow.disabled, true);
    assert.equal(dom.inputs.umbrella.disabled, true);
    assert.equal(dom.lists.localFilters.hidden, false);
    const npub = NostrCodec.toNpub(owner);
    for (const value of [owner.toUpperCase(), " " + npub + " ", npub.toUpperCase()]) {
        handler._registerPublicKey(value);
        assert.equal(new StorageManager(storage.storage).getViewerSettings().pubkey, owner);
    }
    assert.equal(dom.inputs.follow.disabled, false);
    assert.equal(dom.inputs.umbrella.disabled, false);
    for (const value of [nsecEncode(key(1)), "N" + npub.slice(1), npub.slice(0, -1), "g".repeat(64), ""]) {
        handler._registerPublicKey(value);
        assert.equal(alerts.pop(), UI_STRINGS.INVALID_PUBKEY);
        assert.equal(storage.getViewerSettings().pubkey, owner);
    }
    assert.equal(ws.sent.length, 0);
    update({ timelineMode: "follow", umbrellaEnabled: true });
    assert.deepEqual(new StorageManager(storage.storage).getViewerSettings(),
        { pubkey: owner, timelineMode: "follow", umbrellaEnabled: true });
    update({ pubkey: null });
    const defaults = { pubkey: null, timelineMode: "global", umbrellaEnabled: false };
    assert.deepEqual(storage.getViewerSettings(), defaults);
    assert.equal(client.pendingOneShotKeys.size, 0);
    assert.equal(client.validator.publicMutes, null);
    assert.equal(ws.requests(1).at(-1)[2].authors, undefined);
    storage.storage.setItem("viewerSettings", JSON.stringify({ ...defaults, pubkey: "broken", umbrellaEnabled: true }));
    assert.deepEqual(storage.getViewerSettings(), defaults);
    assert.deepEqual(storage.getRelays(), [{ url: "wss://example.invalid", read: true, write: true }]);
    assert.deepEqual(storage.getUserNgWords(), ["禁句"]);
    assert.deepEqual(storage.getBlockedPubkeys(), [bob]);
});

test("public key save confirms only a successful manual write", (t) => {
    const { storage, client } = setup(t);
    const { handler, dom, alerts } = settings(t, client, storage);
    handler.setupListeners();
    const save = (key) => {
        dom.inputs.publicKey.value = key;
        dom.buttons.savePublicKey.dispatchEvent(new Event("click"));
    };

    save("invalid");
    assert.deepEqual(alerts.splice(0), [UI_STRINGS.INVALID_PUBKEY]);
    save(owner);
    assert.deepEqual(alerts.splice(0), ["公開鍵を保存しました"]);
    assert.equal(dom.inputs.publicKey.value, NostrCodec.toNpub(owner));

    t.mock.method(storage, "saveViewerSettings", () => { throw Error("storage full"); });
    save(alice);
    assert.deepEqual(alerts, [UI_STRINGS.SETTINGS_SAVE_FAILED]);
    assert.equal(dom.inputs.publicKey.value, NostrCodec.toNpub(owner));
    assert.equal(storage.getViewerSettings().pubkey, owner);
});

test("the follow switch defaults to global, persists both modes and resets on key removal", (t) => {
    const { storage, client, update, ws } = setup(t);
    const { handler, dom } = settings(t, client, storage);
    handler.setupListeners();
    const { follow } = dom.inputs;
    assert.equal(follow.checked, false);
    handler._registerPublicKey(owner);
    assert.equal(follow.checked, false);
    follow.checked = true;
    follow.dispatchEvent(new Event("change"));
    assert.equal(storage.getViewerSettings().timelineMode, "follow");
    assert.equal(ws.requests(3).length, 1);
    follow.checked = false;
    follow.dispatchEvent(new Event("change"));
    assert.equal(storage.getViewerSettings().timelineMode, "global");
    assert.equal(ws.requests(1).at(-1)[2].authors, undefined);
    update({ timelineMode: "follow" });
    assert.equal(follow.checked, true);
    update({ pubkey: null });
    assert.equal(follow.checked, false);
    assert.equal(follow.disabled, true);
});

test("NIP-07 lookup never signs, handles rejection, and cannot overwrite a later manual edit", async (t) => {
    const { storage, client } = setup(t);
    const { handler, alerts } = settings(t, client, storage);
    await handler._getPublicKey();
    assert.equal(alerts.pop(), UI_STRINGS.NIP07_REQUIRED);
    window.nostr = { getPublicKey: async () => { throw Error("rejected"); } };
    await handler._getPublicKey();
    assert.equal(alerts.pop(), UI_STRINGS.PUBLIC_KEY_FAILED);
    assert.equal(client.viewer.pubkey, null);
    window.nostr.getPublicKey = async () => owner;
    await handler._getPublicKey();
    assert.equal(client.viewer.pubkey, owner);
    const pending = handler._getPublicKey();
    handler._registerPublicKey(alice);
    await pending;
    assert.equal(client.viewer.pubkey, alice);
});

test("signer mismatches abort posts, replies, reactions and reposts, including changes during signing", async (t) => {
    const { storage, client, update, ws } = setup(t);
    settings(t, client, storage);
    update({ pubkey: alice });
    const target = note(3, "雨");
    let signs = 0;
    window.nostr = {
        getPublicKey: async () => owner,
        signEvent: async (event) => {
            signs++;
            update({ pubkey: alice });
            return finalizeEvent(event, key(1));
        },
    };
    for (const send of [
        () => client.publish("投稿"), () => client.publish("返信", [["e", target.id]]),
        () => client.sendReaction(target), () => client.sendRepost(target),
    ]) await assert.rejects(send(), { message: UI_STRINGS.SIGNER_MISMATCH });
    assert.equal(signs, 0);
    update({ pubkey: owner });
    await assert.rejects(client.publish("投稿"), { message: UI_STRINGS.SIGNER_MISMATCH });
    assert.equal(signs, 1);
    assert.deepEqual(ws.sent, []);
});

test("startup waits for connecting relays, then selects the newest valid kind 3 with the lowest ID on ties", (t) => {
    const storage = store();
    storage.saveViewerSettings({ pubkey: owner, timelineMode: "follow", umbrellaEnabled: true });
    const { client, sockets: [first, second] } = setup(t, 2, storage);
    first.readyState = second.readyState = WebSocket.CONNECTING;
    client.startSubscriptions();
    first.readyState = WebSocket.OPEN;
    first.onopen();
    assert.equal(first.requests(1).length, 0);
    assert.equal(first.requests(10000).length, 1);
    const id = first.latest(3);
    assert.deepEqual(first.requests(3)[0][2], { kinds: [3], authors: [owner], limit: 1 });
    const events = [alice, bob].map((pk) => signed(3, [["p", pk, "wss://hint.invalid"], ["p", pk], ["p", "bad"]]));
    const [winner, loser] = events.sort((a, b) => a.id.localeCompare(b.id));
    const newer = signed(3, [["p", owner]], { created_at: time });
    for (const invalid of [
        { ...newer, sig: "0".repeat(128) }, { ...newer, id: hex(1) },
        signed(3, [["p", owner]], { by: 3, created_at: time }), signed(10000, [], { created_at: time }),
    ]) first.feed("EVENT", id, invalid);
    first.finish(id, loser);
    assert.equal(client.listStatus.follow, "loading");
    assert.equal(first.requests(1).length, 0);
    second.readyState = WebSocket.OPEN;
    second.onopen();
    assert.equal(second.latest(3), id);
    second.feed("EVENT", id, winner);
    second.finish(id, signed(3, [["p", owner]], { created_at: 1 }));
    for (const ws of [first, second]) {
        assert.equal(ws.requests(1).length, 1);
        assert.deepEqual(ws.requests(1)[0][2].authors, [winner.tags[0][1]]);
        assert.deepEqual(ws.requests(1)[0][2].kinds, [1, 6]);
        assert.ok(ws.sent.some(([type, closed]) => type === "CLOSE" && closed === id));
        ws.finish(ws.latest(10000));
    }
    assert.equal(client.pendingOneShotKeys.size, 0);
    assert.equal(client.listStatus.follow, "ready");
    assert.equal(client.sockets.length, 2);
});

test("empty, missing, invalid, rejected and timed-out follow lists never start an unrestricted REQ", async (t) => {
    const { client, ws, update } = setup(t);
    const timeout = CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS;
    t.after(() => { CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = timeout; });
    CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = 10;
    update({ pubkey: owner, timelineMode: "follow" });
    ws.finish(ws.latest(3));
    assert.equal(client.listStatus.follow, "missing");
    client.startSubscription();
    ws.finish(ws.latest(3), signed(3, [["p", "invalid"]]));
    assert.equal(client.listStatus.follow, "empty");
    client.startSubscription();
    ws.finish(ws.latest(3), { ...signed(3), sig: "0".repeat(128) });
    assert.equal(client.listStatus.follow, "failed");
    client.startSubscription();
    ws.feed("CLOSED", ws.latest(3), "denied");
    assert.equal(client.listStatus.follow, "failed");
    client.startSubscription();
    await delay(25);
    assert.equal(client.listStatus.follow, "failed");
    assert.deepEqual(ws.sent.at(-1), ["CLOSE", ws.latest(3)]);
    ws.readyState = WebSocket.CONNECTING;
    client.startSubscription();
    await delay(25);
    assert.equal(client.listStatus.follow, "failed");
    assert.equal(ws.requests(1).length, 0);
    assert.equal(client.oneShotSubscriptionFilters.size + client.oneShotSubscriptionQueue.length, 0);
    assert.equal(client.pendingOneShotKeys.size, 0);
});

test("large lists split by author and bound total history, enforce each filter, and close every chunk", (t) => {
    const { client, ws, update, validator } = setup(t);
    const tags = Array.from({ length: CONFIG.MAX_LIST_PUBKEYS }, (_, i) => ["p", hex(i)]);
    tags[0][1] = alice;
    tags.at(-1)[1] = bob;
    const list = signed(3, tags);
    assert.ok(validator.isEventAuthentic(list));
    assert.equal(validator.isEventShapeValid({ ...list, kind: 1 }), false);
    update({ pubkey: owner, timelineMode: "follow" });
    ws.finish(ws.latest(3), list);
    const chunks = ws.requests(1);
    assert.equal(chunks.length, Math.ceil(tags.length / CONFIG.FOLLOW_AUTHOR_CHUNK_SIZE));
    assert.equal(chunks.reduce((sum, [, , f]) => sum + f.limit, 0), CONFIG.NOSTR_REQ_LIMIT);
    assert.deepEqual(chunks.flatMap(([, , f]) => f.authors), tags.map((tag) => tag[1]));
    const delivered = [];
    client.onEventCallback = (event) => delivered.push(event.id);
    const text = note(3, "後半");
    const repost = signed(6, [["e", text.id], ["p", bob]], { by: 2, created_at: time });
    ws.feed("EVENT", chunks[0][1], text);
    ws.feed("EVENT", chunks[0][1], note(1, "対象外"));
    ws.feed("EVENT", chunks.at(-1)[1], signed(1, [], { by: 3 }));
    assert.deepEqual(delivered, []);
    ws.feed("EVENT", chunks.at(-1)[1], text);
    ws.feed("EVENT", chunks[0][1], repost);
    assert.deepEqual(delivered, [text.id, repost.id]);
    update({ timelineMode: "global" });
    for (const [, id] of chunks) assert.ok(ws.sent.some(([type, sub]) => type === "CLOSE" && sub === id));
    assert.equal(ws.requests(1).at(-1)[2].authors, undefined);
});

test("rejects excess tags, list keys, words and wire bytes without applying a partial list", (t) => {
    const { client, ws, update, validator } = setup(t);
    update({ pubkey: owner, timelineMode: "follow" });
    const keys = Array.from({ length: CONFIG.MAX_LIST_PUBKEYS + 1 }, (_, i) => ["p", hex(i)]);
    ws.finish(ws.latest(3), signed(3, keys));
    assert.equal(client.listStatus.follow, "limit");
    assert.equal(ws.requests(1).length, 0);
    for (const event of [
        signed(10000, Array.from({ length: CONFIG.MAX_LIST_TAGS + 1 }, () => ["t", "a"])),
        signed(10000, Array.from({ length: CONFIG.MAX_PUBLIC_MUTE_WORDS + 1 }, (_, i) => ["word", String(i)])),
        signed(10000, [], { content: "あ".repeat(CONFIG.MAX_LIST_CONTENT_BYTES / 3 + 1) }),
        signed(10000, [], { content: "X".repeat(CONFIG.MAX_RELAY_MESSAGE_BYTES) }),
    ]) {
        update({ umbrellaEnabled: true });
        ws.finish(ws.latest(10000), event);
        assert.equal(client.listStatus.mute, "limit");
        assert.equal(validator.publicMutes, null);
        update({ umbrellaEnabled: false });
    }
});

test("switching discards the old home buffer, seen IDs and cache, and ignores late frames", (t) => {
    const { storage, client, ws, update } = setup(t);
    const ui = new UIManager(client, storage, {});
    t.after(() => clearTimeout(ui.bufferTimer));
    client.onEventCallback = (event) => ui.bufferEvent(event);
    client.onHomeReset = () => ui.resetHome();
    client.startSubscription();
    const previous = ws.latest(1);
    const old = note(2, "先");
    ws.feed("EVENT", previous, old);
    ui._flushBuffer();
    assert.ok(ui.timelineEventIds.has(old.id));
    ws.feed("EVENT", previous, note(2, "待機"));
    ui.bufferEvent(note(3, "プロフィール"), { profile: true });
    update({ pubkey: owner, timelineMode: "follow" });
    assert.equal(ui.events.length, 0);
    assert.equal(ui.timelineEventIds.size + client.seenEventIds.size, 0);
    assert.deepEqual(ui.eventBuffer.map((item) => item.profile), [true]);
    ws.finish(ws.latest(3), signed(3, [["p", alice]]));
    ws.feed("EVENT", previous, old);
    assert.equal(ui.eventBuffer.length, 1);
    ws.feed("EVENT", ws.latest(1), old);
    assert.equal(ui.eventBuffer.length, 2);
    for (let i = 0; i < 8; i++) {
        update({ timelineMode: "global" });
        update({ timelineMode: "follow" });
        update({ timelineMode: "follow" });
        assert.equal(client.oneShotSubscriptionFilters.size, 1);
        assert.equal(client.homeFilters.size, 0);
    }
    ws.finish(ws.latest(3), signed(3, [["p", bob]], { created_at: 99 }));
    assert.equal(client.listStatus.follow, "failed");
    assert.equal(client.homeFilters.size, 0);
    assert.equal(client.pendingOneShotKeys.size, 0);
});

test("one kind 10000 request uses only public p and word tags, leaving local and signing filters intact", async (t) => {
    const { storage, client, validator, ws, update } = setup(t);
    const { dom } = settings(t, client, storage);
    storage.saveUserNgWords(["ローカル"]);
    storage.saveBlockedPubkeys([bob]);
    update({ pubkey: owner, umbrellaEnabled: true });
    update({ umbrellaEnabled: true });
    assert.equal(ws.requests(10000).length, 1);
    const [, id, filter] = ws.requests(10000)[0];
    assert.deepEqual(filter, { kinds: [10000], authors: [owner], limit: 1 });
    assert.equal(dom.lists.localFilters.hidden, true);
    assert.match(dom.status.mute.textContent, /Loading the public mute list/);
    ws.finish(id, signed(10000, [
        ["word", " Rain "], ["word", "RAIN"], ["word", " "], ["p", alice], ["p", alice],
        ["p", "not-a-key"], ["t", "sky"], ["e", hex(42)],
    ], { content: JSON.stringify([["word", "private"]]) }));
    assert.match(dom.status.mute.textContent, /Applying the public mute list/);
    assert.deepEqual([...validator.publicMutes.words], ["rain"]);
    assert.deepEqual([...validator.publicMutes.pubkeys], [alice]);
    assert.equal(validator.isPubliclyMuted(note(1, "Rainy")), true);
    assert.equal(validator.isPubliclyMuted(note(1, "private #sky", [["e", hex(42)]])), false);
    assert.equal(validator.isContentInvalid("Rainy"), false);
    assert.equal(validator.isContentInvalid("ローカル"), true);
    window.nostr = { getPublicKey: async () => owner, signEvent: async (event) => finalizeEvent(event, key(1)) };
    const sent = [];
    client._broadcast = async (event) => sent.push(event);
    await client.publish("Rainy");
    await assert.rejects(client.publish("ローカル"), /禁句/);
    assert.equal(sent.length, 1);
    assert.equal(storage.storage.getItem("viewerSettings").includes("rain"), false);
    update({ umbrellaEnabled: false });
    assert.equal(dom.lists.localFilters.hidden, false);
    assert.equal(dom.status.mute.textContent, "");
    assert.equal(validator.publicMutes, null);
    assert.deepEqual(storage.getUserNgWords(), ["ローカル"]);
    assert.deepEqual(storage.getBlockedPubkeys(), [bob]);
});

test("mute changes re-evaluate cached home, profile, reposts, references and conversation in both directions", (t) => {
    const { storage, client, ws, update } = setup(t);
    const ui = new UIManager(client, storage, {});
    const rendered = [];
    const profile = [];
    ui._renderEventInto = (_, event) => rendered.push(event.id);
    ui._renderProfileTimeline = (events) => {
        profile.length = 0;
        profile.push(...events.filter((event) => event.pubkey === alice).map((event) => event.id));
    };
    const root = note(2, "小雨");
    const reply = note(1, "返答", [["e", root.id, "", "root"], ["q", root.id]]);
    const repost = signed(6, [["e", root.id], ["p", alice]], { content: JSON.stringify(root), created_at: time });
    const blocked = note(3, "非表示");
    const local = note(1, "ローカル");
    storage.saveUserNgWords(["ローカル"]);
    ui.events = [root, reply, repost, blocked, local];
    ui.timelineEventIds = new Set(ui.events.map((event) => event.id));
    client.onListStatus = () => {
        rendered.length = 0;
        ui.rerenderTimelines();
    };
    const list = signed(10000, [["word", "小雨"], ["p", bob]]);
    update({ pubkey: owner, umbrellaEnabled: true });
    ws.finish(ws.latest(10000), list);
    assert.deepEqual(rendered, [reply.id]);
    assert.deepEqual(profile, []);
    assert.equal(ui._getEmbeddedEvent(reply), null);
    assert.equal(ui._renderReplyContext(root, { id: root.id }), "");
    assert.equal(ui._shouldHideEvent({ ...repost, content: "" }), true);
    ui.threadRootId = root.id;
    rendered.length = 0;
    ui.rerenderTimelines();
    assert.deepEqual(rendered, [reply.id]);
    ui.threadRootId = null;
    update({ umbrellaEnabled: false });
    assert.deepEqual(rendered, [root.id, reply.id, repost.id, blocked.id]);
    assert.deepEqual(profile, [root.id]);
    assert.equal(ui._getEmbeddedEvent(reply), root);
    assert.equal(ws.requests(1).length, 0);
});

test("late responses after OFF, changing keys or removing a key cannot apply to the next view", (t) => {
    const { client, ws, update, validator } = setup(t);
    const oldMute = signed(10000, [["p", bob]]);
    const oldList = signed(3, [["p", bob]]);
    update({ pubkey: owner, timelineMode: "follow", umbrellaEnabled: true });
    const cancelled = ws.latest(10000);
    update({ umbrellaEnabled: false });
    ws.finish(cancelled, oldMute);
    assert.equal(validator.publicMutes, null);
    update({ umbrellaEnabled: true });
    const before = [ws.latest(3), ws.latest(10000)];
    update({ pubkey: alice });
    for (const id of before) assert.ok(ws.sent.some(([type, sub]) => type === "CLOSE" && sub === id));
    ws.finish(before[0], oldList);
    ws.finish(before[1], oldMute);
    ws.feed("EVENT", ws.latest(10000), oldMute);
    assert.equal(client.followPubkeys.size, 0);
    assert.equal(validator.publicMutes, null);
    ws.finish(ws.latest(10000), signed(10000, [["word", "雪"]], { by: 2, created_at: 1 }));
    assert.deepEqual([...validator.publicMutes.words], ["雪"]);
    const pending = ws.latest(3);
    update({ pubkey: null });
    ws.finish(pending, signed(3, [["p", owner]], { by: 2 }));
    assert.equal(validator.publicMutes, null);
    assert.equal(client.listVersions.size, 0);
    assert.deepEqual(client.listStatus, { follow: "off", mute: "off" });
    assert.equal(client.pendingOneShotKeys.size, 0);
});

test("valid empty public tags, missing events and disconnected relays have distinct outcomes", (t) => {
    const { client, storage, ws, validator, update } = setup(t);
    const { dom } = settings(t, client, storage);
    update({ pubkey: owner, umbrellaEnabled: true });
    ws.finish(ws.latest(10000), signed(10000, [["t", "sky"]], { content: "encrypted" }));
    assert.equal(client.listStatus.mute, "empty");
    assert.match(dom.status.mute.textContent, /対象の公開タグはありません/);
    update({ umbrellaEnabled: false });
    update({ umbrellaEnabled: true });
    ws.finish(ws.latest(10000));
    assert.equal(client.listStatus.mute, "missing");
    assert.equal(dom.status.mute.textContent, UI_STRINGS.MUTE_STATUS.failed);
    assert.equal(validator.publicMutes, null);
    update({ umbrellaEnabled: false });
    update({ umbrellaEnabled: true });
    ws.close();
    ws.onclose();
    assert.equal(client.listStatus.mute, "failed");
    assert.equal(dom.status.mute.textContent, UI_STRINGS.MUTE_STATUS.failed);
    assert.equal(dom.inputs.umbrella.checked, true);
    assert.equal(client.pendingOneShotKeys.size, 0);
});

test("a quote and empty repost resolve a later target in the same batch and respect its public mute", (t) => {
    const { storage, client, ws, update } = setup(t);
    const ui = new UIManager(client, storage, {});
    const target = note(2, "雨");
    const quote = signed(1, [["q", target.id]], { content: "引用" });
    const repost = signed(6, [["e", target.id], ["p", alice]]);
    const rendered = [];
    ui._renderEventInto = (_, event) => rendered.push([event.id, ui._getEmbeddedEvent(event)?.id]);
    update({ pubkey: owner, umbrellaEnabled: true });
    ws.finish(ws.latest(10000), signed(10000, [["word", "雨"]]));
    for (const event of [quote, repost, target]) ui.bufferEvent(event);
    ui._flushBuffer();
    assert.deepEqual(rendered, [[quote.id, undefined]]);
    update({ umbrellaEnabled: false });
    ui.rerenderTimelines();
    assert.ok(rendered.some(([id, embedded]) => id === quote.id && embedded === target.id));
    assert.equal(ui._shouldHideEvent(repost), false);
});

test("public mute revisions replace both sets together, including after a relay rebuild", (t) => {
    const { client, sockets: [first, second], validator, update, storage } = setup(t, 2);
    const newest = signed(10000, [["word", "朝"], ["p", alice]]);
    const older = signed(10000, [["word", "夜"], ["p", bob]], { created_at: 10 });
    update({ pubkey: owner, umbrellaEnabled: true });
    first.finish(first.latest(10000), newest);
    assert.equal(validator.publicMutes, null);
    second.finish(second.latest(10000), older);
    assert.deepEqual([...validator.publicMutes.words], ["朝"]);
    assert.deepEqual([...validator.publicMutes.pubkeys], [alice]);
    assert.equal(validator.verifiedEvents.has(newest.id), false);
    update({ umbrellaEnabled: false });
    update({ umbrellaEnabled: true });
    const interrupted = first.latest(10000);
    first.finish(interrupted, older);
    storage.saveRelays([]);
    client.connect();
    assert.equal(client.pendingOneShotKeys.size, 0);
    const replacement = { ...first, sent: [], _intentionalClose: false, readyState: WebSocket.OPEN };
    client.sockets = [replacement];
    client.startSubscriptions();
    assert.equal(replacement.requests(10000).length, 1);
    replacement.finish(interrupted, newest);
    replacement.finish(replacement.latest(10000), older);
    assert.equal(client.listStatus.mute, "failed");
    assert.equal(validator.publicMutes, null);
});

test("follow and profile deliveries muted on arrival return from the UI cache when the umbrella closes", (t) => {
    const { storage, client, ws, update } = setup(t);
    const ui = new UIManager(client, storage, {});
    const home = note(2, "雪");
    const profile = note(3, "雨");
    const delivered = [];
    ui._renderEventInto = (_, event) => delivered.push(event.id);
    ui._renderProfileTimeline = (events) => {
        for (const event of events) if (event.pubkey === bob) delivered.push(event.id);
    };
    client.onEventCallback = (event) => ui.bufferEvent(event);
    client.onProfileEventCallback = (event) => ui.bufferEvent(event, { profile: true });
    client.onListStatus = () => ui.rerenderTimelines();
    update({ pubkey: owner, timelineMode: "follow", umbrellaEnabled: true });
    ws.finish(ws.latest(3), signed(3, [["p", alice]]));
    ws.finish(ws.latest(10000), signed(10000, [["p", bob], ["word", "雪"]]));
    ui.profilePubkey = bob;
    client.requestProfileNotes(bob);
    ws.feed("EVENT", client.subId, home);
    ws.feed("EVENT", client.activeProfileNotesSubId, profile);
    ui._flushBuffer();
    assert.deepEqual(delivered, []);
    assert.equal(ui.events.length, 2);
    const frames = ws.sent.length;
    update({ umbrellaEnabled: false });
    assert.deepEqual(delivered, [profile.id, home.id]);
    assert.equal(ws.sent.length, frames);
});

test("settings focus stays inside the panel, skips hidden filters, and returns to the menu on Escape", (t) => {
    const listeners = {};
    const previous = { document: globalThis.document, window: globalThis.window };
    t.after(() => Object.assign(globalThis, previous));
    const background = {};
    globalThis.window = { addEventListener() {} };
    globalThis.document = {
        body: { style: {} },
        addEventListener(type, fn) { listeners[type] = fn; },
        querySelectorAll: () => [background],
    };
    const control = () => ({
        focus() { document.activeElement = this; },
        closest() { return this.hidden; },
        addEventListener() {}, setAttribute() {},
    });
    const [openMenu, closeMenu, umbrella, localFilter] = Array.from({ length: 4 }, control);
    const panel = {
        inert: true, setAttribute() {}, classList: { toggle() {} },
        querySelector: () => ({}),
        querySelectorAll: () => [closeMenu, umbrella, localFilter],
    };
    const ui = new UIManager({}, {}, {});
    ui.dom = {
        buttons: { openMenu, closeMenu }, inputs: {}, profile: {},
        panels: { settings: panel, backdrop: { ...control(), classList: { toggle() {} } } },
    };
    ui.settingsHandler = { setupListeners() {}, keyRequest: 0, cancelRelayImport: t.mock.fn() };
    ui._syncRoute = () => {};
    ui._setupListeners();
    ui.toggleSettingsPanel(true);
    assert.equal(background.inert, true);
    assert.equal(document.activeElement, closeMenu);
    const tab = (shiftKey) => listeners.keydown({ key: "Tab", shiftKey, preventDefault() {} });
    tab(true);
    assert.equal(document.activeElement, localFilter);
    tab(false);
    assert.equal(document.activeElement, closeMenu);
    localFilter.hidden = true;
    tab(true);
    assert.equal(document.activeElement, umbrella);
    listeners.keydown({ key: "Escape" });
    assert.equal(ui.settingsHandler.cancelRelayImport.mock.callCount(), 1);
    assert.equal(document.activeElement, openMenu);
    assert.equal(panel.inert, true);
    assert.equal(background.inert, false);
});

test("resizing a vertical timeline keeps the latest edge or the card being read as text reflows", (t) => {
    const ui = new UIManager({}, {}, {});
    let resize, scroll;
    const previousObserver = globalThis.ResizeObserver;
    const previousCSS = globalThis.CSS;
    t.after(() => {
        if (previousObserver) globalThis.ResizeObserver = previousObserver;
        else delete globalThis.ResizeObserver;
        if (previousCSS) globalThis.CSS = previousCSS;
        else delete globalThis.CSS;
    });
    globalThis.ResizeObserver = class {
        constructor(callback) { resize = callback; }
        observe(target) { assert.equal(target, view); }
    };
    globalThis.CSS = { escape: (value) => value };

    const widths = [150, 120, 180, 160, 200];
    const view = {
        clientWidth: 300, clientHeight: 600,
        get scrollWidth() { return widths.reduce((sum, width) => sum + width); },
        get scrollLeft() { return this.left; },
        set scrollLeft(value) { this.left = Math.min(value, this.scrollWidth - this.clientWidth); },
        getBoundingClientRect: () => ({ left: 80 }),
        addEventListener(type, fn) { if (type === "scroll") scroll = fn; },
        querySelector(selector) {
            return this.children.find((card) => selector === `[data-id="${card.dataset.id}"]`);
        },
        children: widths.map((_, i) => ({
            dataset: { id: String(i) },
            getBoundingClientRect() {
                const left = widths.slice(0, i).reduce((sum, w) => sum + w, 80 - view.scrollLeft);
                return { left, right: left + widths[i] };
            },
        })),
    };
    ui._observeTimelineResize(view);
    resize();
    assert.equal(view.scrollLeft, 510);
    view.clientHeight = 400;
    widths[0] += 100;
    resize();
    assert.equal(view.scrollLeft, 610);

    view.scrollLeft = 285;
    scroll();
    const before = view.children[1].getBoundingClientRect().left;
    view.clientHeight = 650;
    widths[0] -= 160;
    scroll(); // A browser may adjust the scroll offset before reporting the resize.
    resize();
    assert.equal(view.children[1].getBoundingClientRect().left, before);

    view.clientWidth = 0;
    resize();
    view.clientWidth = 350;
    resize();
    assert.equal(view.scrollLeft, view.scrollWidth - view.clientWidth);
});

const nevent = (event) => neventEncode({
    id: event.id, author: event.pubkey, kind: event.kind, relays: ["wss://unconfigured.invalid"],
});

test("quotes merge duplicate tags and text, show three unique previews and preserve extra references", (t) => {
    const { storage, client, ws } = setup(t);
    const ui = new UIManager(client, storage, new ProfileStore());
    const targets = ["一", "二", "三", "四"].map((text) => note(2, text));
    const [one, two, three, four] = targets.map(nevent);
    const text = `引用 nostr:${one} ${two} nostr:${three} ${four}`;
    const quote = note(1, text, [["q", targets[0].id], ["q", targets[0].id]]);
    const ids = targets.slice(0, 3).map((target) => target.id);
    assert.deepEqual(EventReference.getQuoteReferences(quote).map((ref) => ref.id), ids);
    ui._renderNoteBody(quote, quote);
    assert.deepEqual(ws.requests(1)[0][2], { kinds: [1, 6], ids, limit: 3 });
    for (const target of targets) ui.referencedEvents.set(target.id, target);
    const html = ui._renderNoteBody(quote, quote);
    assert.deepEqual([...html.matchAll(/data-embedded-id="(.*?)"/g)].map((match) => match[1]), ids);
    assert.ok(html.includes(four));
    for (const value of [one, two, three]) assert.ok(!html.includes(value));
    assert.equal(ws.requests(1).length, 1);
});

test("both repost formats expand direct quotes, resolve quoted reposts and stop at one level", (t) => {
    const { storage, client, ws } = setup(t);
    const ui = new UIManager(client, storage, new ProfileStore());
    const nested = note(2, "深い引用");
    const inner = note(3, "内側 nostr:" + nevent(nested));
    const source = note(1, "nostr:" + nevent(inner));
    const tags = [["e", source.id], ["p", source.pubkey]];
    const empty = signed(6, tags);
    const legacy = signed(6, tags, { content: JSON.stringify(source) });
    const quote = note(2, nevent(empty) + " " + nevent(legacy));
    for (const event of [empty, legacy, inner]) ui.referencedEvents.set(event.id, event);
    const waiting = ui._renderNoteBody(quote, quote);
    assert.match(waiting, /参照先を取得しています/);
    assert.deepEqual(ws.requests(1)[0][2].ids, [source.id]);
    ui.referencedEvents.set(source.id, source);
    for (const wrapper of [empty, legacy]) {
        const html = ui._renderNoteBody(wrapper, ui._getRepostTarget(wrapper));
        assert.match(html, /内側/);
        assert.ok(!html.includes(nevent(inner)));
        assert.ok(!html.includes(nested.id));
    }
    const resolved = ui._renderNoteBody(quote, quote);
    assert.ok(resolved.includes(source.id));
    assert.doesNotMatch(resolved, /再投稿|参照先を取得しています/);
    assert.equal(ws.requests(1).length, 1);
});

test("long quotes are verified and filtered in full, truncated only in previews and excluded from TLs", (t) => {
    const { storage, client, validator, ws } = setup(t);
    const ui = new UIManager(client, storage, new ProfileStore());
    const prefix = "雨".repeat(108);
    const target = note(2, prefix + "末尾");
    const quote = note(1, "引用 nostr:" + nevent(target));
    const delivered = [];
    client.onEventCallback = client.onProfileEventCallback = (event) => delivered.push(event);
    client.onReferencedEventCallback = (event) => ui.referencedEvents.set(event.id, event);
    client.startSubscription();
    ws.feed("EVENT", client.subId, target);
    client.requestProfileNotes(alice);
    ws.feed("EVENT", client.activeProfileNotesSubId, target);
    assert.deepEqual(delivered, []);
    assert.equal(validator.isContentInvalid(target.content), true);
    assert.equal(ui._shouldHideEvent(target), true);
    ui._renderNoteBody(quote, quote);
    const sub = ws.latest(1);
    ws.feed("EVENT", sub, { ...target, sig: "0".repeat(128) });
    assert.equal(ui.referencedEvents.size, 0);
    ws.finish(sub, target);
    assert.equal(ui.referencedEvents.get(target.id).content, target.content);
    const html = ui._renderNoteBody(quote, quote);
    assert.ok(html.includes(prefix + "…"));
    assert.ok(!html.includes("末尾"));
    assert.ok(!ui._renderEmbeddedEvent(note(2, prefix)).includes("…"));
    assert.equal(validator.isContentInvalid("雨".repeat(3000), { preview: true }), true);
    storage.saveUserNgWords(["末尾"]);
    assert.ok(!ui._renderNoteBody(quote, quote).includes(prefix));
    storage.saveUserNgWords([]);
    validator.publicMutes = { pubkeys: new Set(), words: new Set(["末尾"]) };
    assert.ok(!ui._renderNoteBody(quote, quote).includes(prefix));
    validator.publicMutes = null;
    assert.ok(ui._renderNoteBody(quote, quote).includes(prefix));
});

test("missing references settle after all relays and a later home batch refreshes the preview", (t) => {
    const { storage, client, sockets: [first, second] } = setup(t, 2);
    const ui = new UIManager(client, storage, new ProfileStore());
    const late = note(2, "遅れて到着");
    const other = note(3, "もう一件");
    const quote = note(1, nevent(late) + " " + nevent(other));
    ui.referencedEvents.set(other.id, other);
    const html = ui._renderNoteBody(quote, quote);
    assert.match(html, /もう一件/);
    const node = { dataset: { referenceId: late.id } };
    const view = { querySelectorAll: () => [node], scrollWidth: 100, clientWidth: 100, scrollLeft: 0 };
    ui.dom.timeline = view;
    client.onReferencesSettled = () => ui.bufferReferenceStatus();
    t.after(() => clearTimeout(ui.bufferTimer));
    first.finish(first.latest(1));
    ui._updateReferenceStatus(view);
    assert.equal(node.textContent, UI_STRINGS.REFERENCE_LOADING);
    second.finish(second.latest(1));
    ui._flushBuffer();
    assert.equal(node.textContent, UI_STRINGS.REFERENCE_FAILED);
    assert.equal(client.pendingOneShotKeys.size, 0);
    ui._renderEventInto = () => {};
    let redrawn;
    ui.rerenderTimelines = () => { redrawn = ui._renderNoteBody(quote, quote); };
    ui.bufferEvent(late);
    ui._flushBuffer();
    assert.match(redrawn, /遅れて到着/);
    assert.match(redrawn, /もう一件/);
    assert.equal(first.requests(1).length, 1);
});

test("a pending quote times out once without starting another subscription on status refresh", async (t) => {
    const previous = CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS;
    CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = 10;
    t.after(() => { CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = previous; });
    const { client, storage, ws } = setup(t);
    const ui = new UIManager(client, storage, new ProfileStore());
    const target = note(2, "応答なし");
    const quote = note(1, nevent(target));
    const node = { dataset: { referenceId: target.id } };
    const view = { querySelectorAll: () => [node] };
    let settled = 0;
    client.onReferencesSettled = () => {
        settled++;
        ui._updateReferenceStatus(view);
    };
    ui._renderNoteBody(quote, quote);
    ui._updateReferenceStatus(view);
    assert.equal(node.textContent, UI_STRINGS.REFERENCE_LOADING);
    await delay(40);
    assert.equal(settled, 1);
    assert.equal(node.textContent, UI_STRINGS.REFERENCE_FAILED);
    assert.equal(ws.requests(1).length, 1);
    assert.equal(client.pendingOneShotKeys.size, 0);
});

test("reaction controls wait for the original and reflect completion across home and profile cards", async (t) => {
    const { storage, client } = setup(t);
    const ui = new UIManager(client, storage, new ProfileStore());
    const original = note(2, "元の投稿");
    const wrapper = signed(6, [["e", original.id], ["p", alice]]);
    const old = { CSS: globalThis.CSS, document: globalThis.document };
    t.after(() => Object.assign(globalThis, old));
    globalThis.CSS = { escape: (value) => value };
    globalThis.document = {
        createElement() {
            const buttons = {};
            return {
                dataset: {}, classList: { add() {} }, addEventListener() {},
                querySelector(selector) {
                    return buttons[selector] ??= { dataset: {}, setAttribute() {} };
                },
            };
        },
    };
    const timeline = () => ({
        cards: [],
        appendChild(card) { this.cards.push(card); },
        querySelector() { return null; },
        querySelectorAll(selector) {
            if (selector === ".note") return this.cards;
            assert.equal(selector, '[data-target-id="' + original.id + '"] .btn-reaction');
            return this.cards.filter((card) => card.dataset.targetId === original.id)
                .map((card) => card.querySelector(".btn-reaction"));
        },
    });
    ui.dom = { timeline: timeline(), profileTimeline: timeline() };
    const render = (view, event) => {
        ui._renderEventInto(view, event);
        return view.cards.at(-1).querySelector(".btn-reaction");
    };
    const pending = render(ui.dom.timeline, wrapper);
    assert.equal(pending.disabled, true);
    ui.dom.timeline.cards.length = 0;
    ui.events.push(original);
    const buttons = [
        render(ui.dom.timeline, wrapper),
        render(ui.dom.timeline, original),
        render(ui.dom.profileTimeline, wrapper),
    ];
    const targets = [];
    client.updateViewerSettings({ pubkey: owner });
    client.sendReaction = async (event) => { targets.push(event); };
    for (const button of buttons) await button.onclick({ currentTarget: button });
    assert.deepEqual(targets, [original]);
    for (const button of buttons) {
        assert.equal(button.disabled, true);
        assert.equal(button.dataset.complete, "");
    }
});

test("vertical wheel and arrows scroll long notes before moving the timeline", () => {
    const ui = new UIManager({}, {}, {});
    const view = { clientWidth: 500, scrollWidth: 2000, scrollLeft: 1500 };
    const content = {
        clientWidth: 200, scrollWidth: 300, left: 0,
        get scrollLeft() { return this.left; },
        set scrollLeft(x) { this.left = Math.max(-100, Math.min(0, x)); },
        closest(selector) { return selector === ".content" ? this : null; },
    };
    const scroll = (options) => {
        const event = {
            type: "wheel", deltaY: 100, deltaMode: 0, target: content,
            preventDefault() { this.defaultPrevented = true; },
            ...options,
        };
        ui._scrollTimeline(view, event);
        return Boolean(event.defaultPrevented);
    };
    for (const ignored of [{ deltaX: 30 }, { ctrlKey: true }, { shiftKey: true }, { isComposing: true }]) {
        assert.equal(scroll(ignored), false);
    }
    assert.equal(content.scrollLeft, 0);
    assert.equal(scroll({}), true);
    assert.equal(content.scrollLeft, -100);
    assert.equal(view.scrollLeft, 1500);
    assert.equal(scroll({ deltaMode: 1, deltaY: 3 }), true);
    assert.equal(view.scrollLeft, 1428);
    assert.equal(scroll({ deltaMode: 2, deltaY: 1 }), true);
    assert.equal(view.scrollLeft, 928);
    content.scrollWidth = content.clientWidth;
    assert.equal(scroll({ deltaY: -100 }), true);
    assert.equal(view.scrollLeft, 1028);
    assert.equal(scroll({ type: "keydown", key: "ArrowLeft" }), true);
    assert.equal(view.scrollLeft, 728);
    assert.equal(scroll({ type: "keydown", key: "ArrowRight" }), true);
    assert.equal(view.scrollLeft, 1028);
    view.scrollWidth = view.clientWidth;
    assert.equal(scroll({}), false);
});
