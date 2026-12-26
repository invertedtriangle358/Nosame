import { EventReference } from "../event-reference.js";
import { NostrCodec } from "../nostr-codec.js";
import { relayKey } from "../nostr-stores.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { CONFIG, UI_STRINGS } from "../config.js";
import { NostrClient } from "../nostr-client.js";
import { StorageManager, STORAGE_VERSION_KEY } from "../nostr-stores.js";
import { EventValidator } from "../nostr-validator.js";
import { SettingsUIHandler, UIManager } from "../ui.js";

const both = { url: "wss://both.invalid", read: true, write: true };
const reader = { url: "wss://read.invalid", read: true, write: false };
const writer = { url: "wss://write.invalid", read: false, write: true };
const disabled = { url: "wss://off.invalid", read: false, write: false };
const key = new Uint8Array(32).fill(1);
const pubkey = getPublicKey(key);
const sign = (event) => finalizeEvent(event, key);
const note = sign({ kind: 1, content: "雨", tags: [], created_at: 100 });

function adapter(values = {}) {
    const data = new Map(Object.entries(values).map(([key, value]) => [key, JSON.stringify(value)]));
    return {
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => data.set(key, value),
    };
}

test("unversioned and v1 URL lists migrate once without changing other settings", () => {
    for (const version of [undefined, 1]) {
        const db = adapter({
            [STORAGE_VERSION_KEY]: version,
            relays: ["  " + both.url, both.url.toUpperCase() + "/", "http://bad.invalid", reader.url],
            viewerSettings: { pubkey, timelineMode: "follow", umbrellaEnabled: true },
            userNgWords: ["雨"],
        });
        const viewer = db.getItem("viewerSettings");
        const storage = new StorageManager(db);
        const migrated = [both, { ...reader, write: true }];
        assert.deepEqual(storage.getRelays(), migrated);
        assert.deepEqual(JSON.parse(db.getItem("relays")), migrated);
        assert.equal(db.getItem(STORAGE_VERSION_KEY), "2");
        storage.saveRelays([reader, writer, disabled, both]);
        assert.deepEqual(new StorageManager(db).getRelays(), [reader, writer, disabled, both]);
        assert.equal(db.getItem("viewerSettings"), viewer);
        assert.deepEqual(storage.getUserNgWords(), ["雨"]);
    }
});

test("defaults allow both uses, invalid stored values never enable writing or restore defaults", () => {
    const db = adapter();
    const storage = new StorageManager(db);
    assert.equal(storage.getRelays().length, 4);
    assert.ok(storage.getRelays().every(({ read, write }) => read && write));
    for (const bad of [null, {}, { url: both.url }, [both.url], []]) {
        db.setItem("relays", JSON.stringify(bad));
        assert.deepEqual(storage.getRelays(), []);
    }
    storage.saveRelays([
        { url: reader.url, read: true, write: "true" },
        { ...reader, url: reader.url + "/", write: true },
        { url: disabled.url, read: "false", write: 1 },
        { url: both.url, read: true },
        { ...both, url: "wss://user@bad.invalid" },
    ]);
    assert.deepEqual(storage.getRelays(), [reader, disabled, { ...both, write: false }]);
    storage.saveRelays(Array.from({ length: 17 }, (_, i) => ({ ...disabled, url: "wss://r" + i + ".invalid" })));
    assert.equal(storage.getRelays().length, 16);
});

function setup(t, relays = [both, reader, writer, disabled]) {
    const storage = new StorageManager(adapter());
    storage.saveRelays(relays);
    const client = new NostrClient(storage, new EventValidator(storage));
    const originals = { WebSocket: globalThis.WebSocket, window: globalThis.window, alert: globalThis.alert };
    const created = [];
    globalThis.WebSocket = class {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSED = 3;
        readyState = WebSocket.CONNECTING;
        sent = [];
        constructor(url) { created.push(url); }
        open() { this.readyState = WebSocket.OPEN; this.onopen(); }
        close() { this.readyState = WebSocket.CLOSED; this.onclose(); }
        send(data) { this.sent.push(JSON.parse(data)); }
        feed(...frame) { this.onmessage({ data: JSON.stringify(frame) }); client.inbox.drain(); }
        requests() { return this.sent.filter(([type]) => type === "REQ"); }
        events() { return this.sent.filter(([type]) => type === "EVENT"); }
    };
    globalThis.window = { nostr: { getPublicKey: () => pubkey, signEvent: sign } };
    globalThis.alert = () => {};
    t.after(() => {
        storage.saveRelays([]);
        client.connect();
        Object.assign(globalThis, originals);
    });
    client.connect();
    return { storage, client, created, sockets: client.sockets };
}

test("one socket per active URL, only readers receive REQ/CLOSE or delay home history", (t) => {
    const { client, created, sockets: [shared, read, write] } = setup(t);
    assert.deepEqual(created, [both.url, reader.url, writer.url]);
    client.startSubscriptions();
    write.open();
    assert.equal(client.homeHistoryPending.size, 2);
    shared.open();
    read.open();
    shared.feed("EOSE", client.subId);
    assert.equal(client.homeLoading, true);
    read.feed("EOSE", client.subId);
    assert.equal(client.homeLoading, false);

    client.requestProfiles([pubkey]);
    client.requestEvents([note.id]);
    client.requestThread(note.id);
    client.requestProfileNotes(pubkey);
    const received = [];
    client.onProfileEventCallback = (event) => received.push(event.id);
    write.feed("EVENT", client.activeProfileNotesSubId, note);
    assert.deepEqual(received, []);
    read.feed("EVENT", client.activeProfileNotesSubId, note);
    assert.deepEqual(received, [note.id]);
    client.stopProfileNotes();
    for (const ws of [shared, read]) {
        assert.deepEqual(ws.requests().map(([, id]) => id.replace(/-\d+$/, "")),
            ["sub", "profile", "refs", "thread", "profile-notes"]);
        for (const [id] of client.oneShotSubscriptionFilters) ws.feed("EOSE", id);
    }
    assert.equal(client.pendingOneShotKeys.size, 0);
    assert.deepEqual(write.sent, []);
});

test("follow and mute lists wait only for readers, including those still connecting", (t) => {
    const { client, sockets: [shared, read, write] } = setup(t);
    client.updateViewerSettings({ pubkey, timelineMode: "follow", umbrellaEnabled: true });
    shared.open();
    const lists = shared.requests();
    assert.equal(lists.length, 2);
    for (const [, id, filter] of lists) {
        shared.feed("EVENT", id, sign({ kind: filter.kinds[0], tags: [["p", pubkey]], content: "", created_at: 100 }));
        shared.feed("EOSE", id);
    }
    assert.equal(client.listStatus.follow, "loading");
    read.open();
    assert.deepEqual(read.requests(), lists);
    for (const [, id] of lists) read.feed("EOSE", id);
    assert.deepEqual(client.listStatus, { follow: "ready", mute: "ready" });
    assert.deepEqual(read.requests().at(-1)[2].authors, [pubkey]);
    write.open();
    assert.deepEqual(write.sent, []);
});

test("posts, replies, quotes, reposts and reactions wait for OK from actual writers", async (t) => {
    const { client, sockets } = setup(t);
    sockets.forEach((ws) => ws.open());
    const [shared, read, write] = sockets;
    for (const send of [
        () => client.publish("投稿"),
        () => client.publish("返信", [["e", note.id]]),
        () => client.publish("引用", [["q", note.id]]),
        () => client.sendRepost(note),
        () => client.sendReaction(note),
    ]) {
        const operation = send();
        await setImmediate();
        const [, event] = write.events().at(-1);
        assert.deepEqual(shared.events().at(-1)[1], event);
        assert.deepEqual(read.sent, []);
        read.feed("OK", event.id, true, "");
        shared.feed("OK", event.id, false, "blocked");
        assert.ok(client.pendingEventAcks.has(event.id));
        write.feed("OK", event.id, true, "");
        assert.equal((await operation)._relayUrl, writer.url);
    }
    shared.send = () => { throw new Error("send failed"); };
    const rejected = client._broadcast(note);
    shared.feed("OK", note.id, true, "");
    write.feed("OK", note.id, false, "blocked");
    await assert.rejects(rejected, /blocked/);
});

test("no connected writer stops signing, including permission changes while the signer is open", async (t) => {
    const { client, storage, sockets: [read, write] } = setup(t, [reader, writer]);
    read.open();
    let calls = 0;
    window.nostr = { getPublicKey() { calls++; return pubkey; }, signEvent(event) { calls++; return sign(event); } };
    await assert.rejects(client.publish("投稿"), { message: UI_STRINGS.NO_CONNECTED_WRITE_RELAY });
    storage.saveRelays([reader]);
    for (const send of [() => client.publish("投稿"), () => client.sendReaction(note), () => client.sendRepost(note)]) {
        await assert.rejects(send(), { message: UI_STRINGS.NO_WRITE_RELAY });
    }
    assert.equal(calls, 0);
    write.open();
    storage.saveRelays([reader, writer]);
    window.nostr.getPublicKey = () => { storage.saveRelays([reader]); return pubkey; };
    await assert.rejects(client.publish("投稿"), { message: UI_STRINGS.NO_WRITE_RELAY });
    assert.equal(calls, 0);
    storage.saveRelays([reader, writer]);
    window.nostr.getPublicKey = () => pubkey;
    window.nostr.signEvent = (event) => {
        storage.saveRelays([reader, { ...writer, write: false }]);
        return sign(event);
    };
    await assert.rejects(client.publish("投稿"), { message: UI_STRINGS.NO_WRITE_RELAY });
    assert.deepEqual(read.sent, []);
    assert.deepEqual(write.sent, []);
    assert.equal(client.pendingEventAcks.size, 0);
});

test("saving a draft rebuilds subscriptions and clears the timeline when the last reader is disabled", (t) => {
    const { client, storage, sockets: [old] } = setup(t, [both]);
    const ui = new UIManager(client, storage, {});
    const timeline = { classList: { toggle() {} }, textContent: "old" };
    ui.dom = { timeline, timelineLoader: { hidden: true } };
    client.onHomeReset = (hasReader) => ui.resetHome(hasReader);
    client.onHomeLoading = (loading) => ui.setHomeLoading(loading);
    ui.toggleSettingsPanel = () => {};
    old.open();
    client.startSubscriptions();
    client.requestEvents([note.id]);
    client.requestProfileNotes(pubkey);
    const delivered = [];
    client.onProfileEventCallback = (event) => delivered.push(event.id);
    old.feed("EVENT", client.activeProfileNotesSubId, note);
    ui.events = [note];
    ui.timelineEventIds.add(note.id);
    const fields = {
        ".relay-url-input": { value: both.url },
        ".relay-read": { checked: false },
        ".relay-write": { checked: true },
    };
    const row = { querySelector: (selector) => fields[selector] };
    const handler = new SettingsUIHandler({ lists: { relays: { querySelectorAll: () => [row] } } }, storage, client, ui);
    handler.updateRelayList = () => {};
    assert.equal(handler._getDraftRelays()[0].read, false);
    assert.deepEqual(storage.getRelays(), [both]);
    assert.equal(client.homeLoading, true);
    handler._saveRelays();
    assert.equal(old.readyState, WebSocket.CLOSED);
    const [write] = client.sockets;
    write.open();
    client.updateViewerSettings({ pubkey, timelineMode: "follow", umbrellaEnabled: true });
    assert.deepEqual(write.sent, []);
    assert.equal(client.isReferencePending(note.id), false);
    assert.equal(client.homeLoading, false);
    assert.equal(ui.dom.timelineLoader.hidden, true);
    ui.renderEvent(note);
    ui.rerenderTimelines();
    assert.equal(timeline.textContent, UI_STRINGS.NO_READ_RELAY);
    assert.deepEqual(ui.events, []);
    assert.equal(ui.timelineEventIds.size, 0);
    client.updateViewerSettings({ timelineMode: "global", umbrellaEnabled: false });
    fields[".relay-read"].checked = true;
    fields[".relay-write"].checked = false;
    handler._saveRelays();
    const [read] = client.sockets;
    read.open();
    assert.equal(timeline.textContent, "");
    assert.equal(client.homeLoading, true);
    assert.deepEqual(read.requests().map(([, id]) => id.replace(/-\d+$/, "")), ["refs", "sub", "profile-notes"]);
    read.feed("EVENT", client.activeProfileNotesSubId, note);
    assert.deepEqual(delivered, [note.id, note.id]);
    assert.deepEqual(storage.getRelays(), [{ ...both, write: false }]);
});

test("reconnect timers recheck permissions, never fall back, and cannot revive disabled URLs", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { client, storage, created, sockets: [read, write] } = setup(t, [reader, writer, disabled]);
    client.startSubscriptions();
    read.open();
    write.open();
    read.close();
    write.close();
    assert.equal(client.reconnectTimers.size, 2);
    storage.saveRelays([{ ...reader, read: false }, writer, disabled]);
    t.mock.timers.tick(CONFIG.RECONNECT_BASE_DELAY_MS);
    assert.deepEqual(created, [reader.url, writer.url, writer.url]);
    const replacement = client.sockets.at(-1);
    replacement.open();
    client.requestEvents([note.id]);
    assert.deepEqual(replacement.sent, []);
    assert.equal(client.isReferencePending(note.id), false);
    client._scheduleReconnect(disabled.url);
    assert.equal(client.reconnectTimers.size, 0);
    replacement.close();
    storage.saveRelays([disabled]);
    client.connect();
    client.startSubscriptions();
    t.mock.timers.tick(CONFIG.RECONNECT_MAX_DELAY_MS);
    assert.equal(client.homeLoading, false);
    assert.equal(client.sockets.length, 0);
    assert.equal(created.length, 3);
});

function importDraft(t, draft, relays = [both]) {
    const { storage, client, created } = setup(t, relays);
    window.nostr = { getPublicKey: async () => pubkey };
    const button = { disabled: false };
    const status = { textContent: "", scrollIntoView: t.mock.fn() };
    const dom = { buttons: { getRelays: button }, status: { relayImport: status }, lists: { relays: {} } };
    const handler = new SettingsUIHandler(dom, storage, client, {});
    handler._getDraftRelays = () => draft;
    handler._appendRelayRow = (relay) => draft.push(relay);
    return { handler, button, status, storage, created, client };
}

test("NIP-07 imports only new valid relays with explicit permissions into the current draft", async (t) => {
    const draft = [reader];
    const { handler, storage, created, status, button, client } = importDraft(t, draft);
    const [ws] = client.sockets;
    ws.open();
    let requests = 0;
    window.nostr = {
        getPublicKey: async () => pubkey,
        async getRelays() {
            requests++;
            return {
                "wss://READ.invalid/": both,
                [both.url]: both,
                "https://bad.invalid": both,
                "wss://missing.invalid": { read: true },
                "wss://bad.invalid": { read: true, write: "true" },
                [writer.url]: writer,
                [writer.url + "/"]: both,
                [disabled.url]: disabled,
                "wss://new.invalid": reader,
            };
        },
    };
    const pending = handler._importRelays();
    assert.equal(button.disabled, true);
    const duplicate = handler._importRelays();
    draft.push({ ...both, write: false });
    await setImmediate();
    ws.feed("EOSE", ws.requests()[0][1]);
    await Promise.all([pending, duplicate]);
    assert.equal(requests, 1);
    assert.equal(button.disabled, false);
    assert.deepEqual(draft, [reader, { ...both, write: false }, writer, disabled, { ...reader, url: "wss://new.invalid" }]);
    assert.match(status.textContent, /3件/);
    assert.deepEqual(status.scrollIntoView.mock.calls[0].arguments, [{ block: "nearest" }]);
    const repeated = handler._importRelays();
    await setImmediate();
    ws.feed("EOSE", ws.requests().at(-1)[1]);
    await repeated;
    assert.equal(status.textContent, UI_STRINGS.RELAY_IMPORT_EMPTY);
    assert.deepEqual(storage.getRelays(), [both]);
    assert.deepEqual(created, [both.url]);
});

test("a viewing key cannot substitute for missing, denied, invalid or timed-out NIP-07 access", async (t) => {
    const timeout = CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS;
    t.after(() => { CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = timeout; });
    CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = 20;
    const draft = [reader];
    const { handler, client, status, button } = importDraft(t, draft);
    client.updateViewerSettings({ pubkey });
    const [ws] = client.sockets;
    ws.open();
    const getRelays = t.mock.fn(() => ({ [writer.url]: writer }));
    for (const provider of [
        undefined,
        { getRelays },
        { getRelays, getPublicKey: async () => { throw new Error("denied"); } },
        { getRelays, getPublicKey: async () => "invalid" },
        { getRelays, getPublicKey: () => new Promise(() => {}) },
    ]) {
        window.nostr = provider;
        await handler._importRelays();
        assert.equal(button.disabled, false);
        assert.equal(status.textContent, provider?.getPublicKey ? UI_STRINGS.PUBLIC_KEY_FAILED : UI_STRINGS.NIP07_REQUIRED);
    }
    assert.equal(await client.requestRelayList(undefined), null);
    assert.deepEqual(ws.requests(), []);
    assert.equal(getRelays.mock.callCount(), 0);
    assert.deepEqual(draft, [reader]);
});

test("NIP-07 handles rejected and stale requests and respects the relay limit", async (t) => {
    const draft = Array.from({ length: 15 }, (_, i) => ({ ...reader, url: "wss://r" + i + ".invalid" }));
    const { handler, button, status, client } = importDraft(t, draft);
    const [ws] = client.sockets;
    ws.open();
    window.nostr.getRelays = async () => { throw new Error("denied"); };
    const rejected = handler._importRelays();
    await setImmediate();
    ws.feed("EOSE", ws.requests()[0][1]);
    await rejected;
    assert.equal(status.textContent, UI_STRINGS.EXTENSION_RELAYS_FAILED);
    assert.equal(button.disabled, false);
    window.nostr.getRelays = async () => ({ [writer.url]: writer, [both.url]: both });
    const pending = handler._importRelays();
    await setImmediate();
    handler.cancelRelayImport();
    await pending;
    assert.equal(draft.length, 15);
    const retried = handler._importRelays();
    await setImmediate();
    ws.feed("EOSE", ws.requests().at(-1)[1]);
    await retried;
    assert.equal(draft.length, 16);
    assert.deepEqual(draft.at(-1), writer);
    assert.ok(status.textContent.includes(UI_STRINGS.TOO_MANY_RELAYS));
});

const relayList = (tags, created_at = 100) => sign({ kind: 10002, content: "", tags, created_at });

test("empty extension list imports the newest verified kind 10002 from readers into the draft", async (t) => {
    const draft = [];
    const { handler, client, storage, created, status } = importDraft(t, draft, [both, reader, writer, disabled]);
    const [first, second, write] = client.sockets;
    first.open();
    write.open();
    const extension = t.mock.fn(async () => ({}));
    window.nostr = { getRelays: extension, getPublicKey: async () => pubkey };
    assert.deepEqual(first.requests(), []);
    const pending = handler._importRelays();
    await setImmediate();
    assert.equal(extension.mock.callCount(), 1);
    const [, id, filter] = first.requests()[0];
    assert.deepEqual(filter, { kinds: [10002], authors: [pubkey], limit: 1 });
    first.feed("EVENT", id, relayList([["r", "wss://old.invalid"]], 80));
    first.feed("EOSE", id);
    assert.deepEqual(draft, []);
    second.open();
    assert.deepEqual(second.requests(), first.requests());
    const invalid = relayList([["r", "wss://forged.invalid"]], 120);
    second.feed("EVENT", id, { ...invalid, sig: "0".repeat(128) });
    second.feed("EVENT", id, finalizeEvent({ kind: 10002, created_at: 150, content: "",
        tags: [["r", "wss://other.invalid"]] }, new Uint8Array(32).fill(2)));
    second.feed("EVENT", id, sign({ kind: 3, created_at: 200, content: "", tags: [["r", "wss://wrong.invalid"]] }));
    second.feed("EVENT", id, relayList([
        ["r", "wss://a.invalid"], ["r", "wss://b.invalid", "read"], ["r", "wss://c.invalid", "write"],
        ["r", "wss://unknown.invalid", "x"], ["r", "wss://extra.invalid", "read", "write"],
        ["r", "https://bad.invalid"], ["p", "wss://hint.invalid"], ["r", "wss://B.invalid/"],
    ]));
    second.feed("EOSE", id);
    await pending;
    assert.deepEqual(draft, [
        { ...both, url: "wss://a.invalid" },
        { ...reader, url: "wss://b.invalid" },
        { ...writer, url: "wss://c.invalid" },
    ]);
    assert.match(status.textContent, /3件/);
    assert.equal(storage.getViewerSettings().pubkey, null);
    assert.deepEqual(storage.getRelays(), [both, reader, writer, disabled]);
    assert.deepEqual(created, [both.url, reader.url, writer.url]);
    assert.deepEqual(write.sent, []);
    assert.equal(client.pendingOneShotKeys.size, 0);
    assert.equal(client.validator.publicMutes, null);
    for (const ws of [first, second]) assert.deepEqual(ws.sent.at(-1), ["CLOSE", id]);
});

test("only the extension key selects kind 10002, while draft and extension permissions take priority", async (t) => {
    const draft = [disabled];
    const { handler, client, storage } = importDraft(t, draft);
    const viewerKey = getPublicKey(new Uint8Array(32).fill(2));
    client.updateViewerSettings({ pubkey: viewerKey });
    const [ws] = client.sockets;
    ws.open();
    let finish;
    window.nostr.getPublicKey = t.mock.fn(async () => pubkey);
    window.nostr.getRelays = () => new Promise((resolve) => { finish = resolve; });
    const pending = handler._importRelays();
    await setImmediate();
    const [, id, filter] = ws.requests()[0];
    assert.deepEqual(filter, { kinds: [10002], authors: [pubkey], limit: 1 });
    ws.feed("EVENT", id, finalizeEvent({ kind: 10002, content: "", created_at: 200,
        tags: [["r", "wss://viewer.invalid"]] }, new Uint8Array(32).fill(2)));
    ws.feed("EVENT", id, relayList([["r", reader.url + "/"], ["r", disabled.url], ["r", both.url]]));
    ws.feed("EOSE", id);
    finish({ [reader.url]: reader, [disabled.url]: both, [writer.url]: writer });
    await pending;
    assert.equal(window.nostr.getPublicKey.mock.callCount(), 1);
    assert.equal(storage.getViewerSettings().pubkey, viewerKey);
    assert.deepEqual(draft, [disabled, reader, writer, both]);
});

test("one relay source can fail or be unavailable without losing the other", async (t) => {
    const draft = [];
    const { handler, client, status } = importDraft(t, draft);
    client.updateViewerSettings({ pubkey });
    const [ws] = client.sockets;
    ws.open();
    window.nostr.getRelays = () => { throw new Error("denied"); };
    let pending = handler._importRelays();
    await setImmediate();
    let id = ws.requests().at(-1)[1];
    ws.feed("EVENT", id, relayList([["r", reader.url, "read"]]));
    ws.feed("EOSE", id);
    await pending;
    assert.deepEqual(draft, [reader]);
    window.nostr.getRelays = () => ({ [writer.url]: writer });
    pending = handler._importRelays();
    await setImmediate();
    ws.feed("CLOSED", ws.requests().at(-1)[1], "denied");
    await pending;
    assert.deepEqual(draft, [reader, writer]);
    delete window.nostr.getRelays;
    pending = handler._importRelays();
    await setImmediate();
    id = ws.requests().at(-1)[1];
    ws.feed("EOSE", id);
    await pending;
    assert.equal(status.textContent, UI_STRINGS.RELAY_IMPORT_MISSING);
});

test("closing settings cancels queued and active relay lists and ignores a late extension key", async (t) => {
    const draft = [];
    const { handler, client, button } = importDraft(t, draft);
    client.updateViewerSettings({ pubkey });
    const [ws] = client.sockets;
    for (const open of [false, true]) {
        if (open) ws.open();
        const pending = handler._importRelays();
        await setImmediate();
        if (open) ws.feed("EVENT", ws.requests()[0][1], relayList([["r", reader.url]]));
        handler.cancelRelayImport();
        await pending;
        assert.equal(button.disabled, false);
        assert.equal(client.pendingOneShotKeys.size, 0);
        assert.equal(client.oneShotSubscriptionFilters.size, 0);
        assert.equal(client.oneShotSubscriptionQueue.length, 0);
    }
    assert.equal(ws.sent.at(-1)[0], "CLOSE");
    client.updateViewerSettings({ pubkey: null });
    window.nostr.getPublicKey = async () => pubkey;
    const pending = handler._importRelays();
    handler.cancelRelayImport();
    await pending;
    assert.equal(ws.requests().length, 1);
    assert.deepEqual(draft, []);
});

test("an unanswered extension prompt does not block the public list or keep the button disabled", async (t) => {
    const timeout = CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS;
    t.after(() => { CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = timeout; });
    CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS = 20;
    const draft = [];
    const { handler, client, button, status } = importDraft(t, draft);
    client.updateViewerSettings({ pubkey });
    const [ws] = client.sockets;
    ws.open();
    window.nostr.getRelays = () => new Promise(() => {});
    const pending = handler._importRelays();
    await setImmediate();
    const [, id] = ws.requests()[0];
    ws.feed("EVENT", id, relayList([["r", reader.url, "read"]]));
    ws.feed("EOSE", id);
    await pending;
    assert.deepEqual(draft, [reader]);
    assert.equal(button.disabled, false);
    assert.ok(status.textContent.includes(UI_STRINGS.EXTENSION_RELAYS_FAILED));
});

test("without readers the extension still supplies candidates and no relay is contacted", async (t) => {
    const draft = [writer];
    const { handler, client, created, status } = importDraft(t, draft, [writer, disabled]);
    client.updateViewerSettings({ pubkey });
    const [ws] = client.sockets;
    ws.open();
    window.nostr.getRelays = () => ({ [reader.url]: reader });
    await handler._importRelays();
    assert.deepEqual(draft, [writer, reader]);
    assert.deepEqual(created, [writer.url]);
    assert.deepEqual(ws.sent, []);
    assert.ok(status.textContent.includes(UI_STRINGS.PUBLIC_RELAYS_FAILED));
});

test("connection secrets stay out of generated references and signed reposts", async (t) => {
    const secret = "wss://relay.invalid/private?token=SECRET/";
    const { client, sockets: [read, write] } = setup(t, [reader, { ...writer, url: secret }]);
    read.open();
    write.open();
    const target = { ...note, _relayUrl: secret };
    assert.deepEqual(NostrCodec.fromNevent(EventReference.toNevent(target)).relays, []);
    assert.ok(!JSON.stringify(EventReference.buildReplyTags(target)).includes("SECRET"));
    assert.deepEqual(EventReference.fromEvent({ ...note, _relayUrl: reader.url }).relays, [reader.url]);
    assert.equal(relayKey(reader.url.toUpperCase() + "/"), relayKey(reader.url));
    assert.notEqual(relayKey(secret), relayKey(secret.slice(0, -1)));
    assert.notEqual(relayKey(reader.url + "/a/"), relayKey(reader.url + "/a"));
    for (const original of [target, sign({ ...note, content: "別" })]) {
        const operation = client.sendRepost(original);
        await setImmediate();
        const [, event] = write.events().at(-1);
        assert.equal(event.tags[0][2], "");
        write.feed("OK", event.id, true, "");
        assert.deepEqual(EventReference.fromEvent(await operation).relays, []);
    }
});

test("external saves replace readers and viewer without saving the input draft", (t) => {
    const { client, storage, sockets: [old] } = setup(t, [both]);
    old.open();
    const input = { value: "編集中" };
    const settings = new SettingsUIHandler({ inputs: { publicKey: input } }, storage, client, {});
    settings.updateRelayList = () => {};
    settings.syncViewer = ({ resetInput }) => assert.equal(resetInput, false);
    const remote = new StorageManager(storage.storage);
    remote.saveViewerSettings({ pubkey });
    storage.saveViewerSettings = () => assert.fail("unexpected write");
    settings.applyStorageChange("viewerSettings");
    assert.equal(client.viewer.pubkey, pubkey);
    remote.saveRelays([{ ...both, read: false }]);
    settings.applyStorageChange("relays");
    assert.equal(old.readyState, WebSocket.CLOSED);
    const [write] = client.sockets;
    write.open();
    client.requestProfileNotes(pubkey);
    assert.deepEqual(write.requests(), []);
    remote.saveRelays([]);
    settings.applyStorageChange("relays");
    assert.equal(write.readyState, WebSocket.CLOSED);
    assert.deepEqual(client.sockets, []);
});

test("signing checks persisted registration before the storage event arrives", async (t) => {
    const { client, storage, sockets: [ws] } = setup(t, [both]);
    ws.open();
    window.nostr.signEvent = (event) => {
        storage.saveViewerSettings({ pubkey: getPublicKey(new Uint8Array(32).fill(2)) });
        return sign(event);
    };
    await assert.rejects(client.publish("雨"), { message: UI_STRINGS.SIGNER_MISMATCH });
    assert.deepEqual(ws.events(), []);
});

test("draft, reply and character count survive edits while publishing", async (t) => {
    const { client, storage } = setup(t);
    const ui = new UIManager(client, storage, {});
    const compose = { value: "雨" };
    const char = { style: {} };
    ui.dom = { inputs: { compose }, buttons: {}, counters: { char } };
    ui.renderEvent = () => {};
    for (const outcome of ["success", "reject", "timeout"]) {
        const pending = Promise.withResolvers();
        client.publish = () => pending.promise;
        ui.replyTarget = null;
        compose.value = "雨";
        const operation = ui._handlePublish();
        compose.value = "小雨";
        ui.replyTarget = note;
        char.textContent = "2";
        if (outcome === "success") pending.resolve(note);
        else pending.reject(new Error(outcome));
        await operation;
        assert.equal(compose.value, "小雨");
        assert.equal(ui.replyTarget, note);
        assert.equal(char.textContent, "2");
        assert.equal(ui.publishInFlight, false);
    }
});

test("profile history has a separate bounded allowance when home is full", (t) => {
    const { client, storage } = setup(t);
    const ui = new UIManager(client, storage, {});
    ui._removeRenderedEvent = () => {};
    ui._renderProfileEvent = () => {};
    ui._shouldHideEvent = () => false;
    client.requestProfiles = () => {};
    ui.profilePubkey = pubkey;
    ui.events = Array.from({ length: CONFIG.MAX_STORED_EVENTS }, (_, i) => ({ id: "h" + i, created_at: 100 + i }));
    for (let i = 0; i < 21; i++) ui.storeProfileEvent({ id: "p" + i, pubkey, created_at: i });
    ui.renderEvent(ui.events[0]);
    assert.equal(ui.profileOnlyIds.size, 20);
    assert.equal(new Set(ui.events.map((event) => event.id)).size, 520);
    ui.profilePubkey = null;
    ui._trimStoredEvents();
    assert.equal(ui.events.length, 500);
    assert.ok(ui.events.every(({ id }) => id.startsWith("h")));
});

test("unregistered signers act independently even when the first OK arrives last", async (t) => {
    const { client, sockets: [ws] } = setup(t, [both]);
    ws.open();
    for (const method of ["sendReaction", "sendRepost"]) {
        const operations = [];
        for (const n of [1, 2]) {
            const secret = new Uint8Array(32).fill(n);
            window.nostr = { getPublicKey: () => getPublicKey(secret), signEvent: (e) => finalizeEvent(e, secret) };
            const pending = client[method](note);
            await setImmediate();
            const [, event] = ws.events().at(-1);
            assert.equal(event.pubkey, getPublicKey(secret));
            operations.push({ pending, event });
        }
        for (const { pending, event } of operations.reverse()) {
            ws.feed("OK", event.id, true, "");
            await pending;
        }
        assert.equal(client.actionSigner, getPublicKey(new Uint8Array(32).fill(2)));
        assert.equal(await client[method](note), undefined);
    }
});
