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
    write.feed("EVENT", client.profileNotesSubId, note);
    assert.deepEqual(received, []);
    read.feed("EVENT", client.profileNotesSubId, note);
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
    old.feed("EVENT", client.profileNotesSubId, note);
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
    read.feed("EVENT", client.profileNotesSubId, note);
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

function importDraft(t, draft) {
    const { storage, client, created } = setup(t, [both]);
    const button = { disabled: false };
    const status = { textContent: "", scrollIntoView: t.mock.fn() };
    const dom = { buttons: { getRelays: button }, status: { relayImport: status }, lists: { relays: {} } };
    const handler = new SettingsUIHandler(dom, storage, client, {});
    handler._getDraftRelays = () => draft;
    handler._appendRelayRow = (relay) => draft.push(relay);
    return { handler, button, status, storage, created };
}

test("NIP-07 imports only new valid relays with explicit permissions into the current draft", async (t) => {
    const draft = [reader];
    const { handler, storage, created, status, button } = importDraft(t, draft);
    let requests = 0;
    window.nostr = {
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
    await Promise.all([pending, duplicate]);
    assert.equal(requests, 1);
    assert.equal(button.disabled, false);
    assert.deepEqual(draft, [reader, { ...both, write: false }, writer, disabled, { ...reader, url: "wss://new.invalid" }]);
    assert.match(status.textContent, /3件/);
    assert.deepEqual(status.scrollIntoView.mock.calls[0].arguments, [{ block: "nearest" }]);
    await handler._importRelays();
    assert.equal(status.textContent, UI_STRINGS.RELAY_IMPORT_EMPTY);
    assert.deepEqual(storage.getRelays(), [both]);
    assert.deepEqual(created, [both.url]);
});

test("NIP-07 handles unsupported, rejected and stale requests and respects the relay limit", async (t) => {
    const draft = Array.from({ length: 15 }, (_, i) => ({ ...reader, url: "wss://r" + i + ".invalid" }));
    const { handler, button, status } = importDraft(t, draft);
    await handler._importRelays();
    assert.equal(status.textContent, UI_STRINGS.RELAY_IMPORT_UNSUPPORTED);
    window.nostr.getRelays = async () => { throw new Error("denied"); };
    await handler._importRelays();
    assert.equal(status.textContent, UI_STRINGS.RELAY_IMPORT_FAILED);
    assert.equal(button.disabled, false);
    window.nostr.getRelays = async () => ({ [writer.url]: writer, [both.url]: both });
    const pending = handler._importRelays();
    handler.relayRequest++;
    button.disabled = false;
    await pending;
    assert.equal(draft.length, 15);
    await handler._importRelays();
    assert.equal(draft.length, 16);
    assert.deepEqual(draft.at(-1), writer);
    assert.ok(status.textContent.includes(UI_STRINGS.TOO_MANY_RELAYS));
});
