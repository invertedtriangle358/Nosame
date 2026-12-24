import { CONFIG, NOSTR_KINDS, UI_STRINGS } from "./config.js";
import { EventReference } from "./event-reference.js";
import { RelayInbox } from "./relay-inbox.js";
import { extractPublicList, isList } from "./nostr-validator.js";

function isNewer(candidate, current) {
    return !current || candidate.created_at > current.created_at ||
        (candidate.created_at === current.created_at && candidate.id < current.id);
}

export class NostrClient {
    constructor(storage, validator, { now = Date.now } = {}) {
        this.storage = storage;
        this.validator = validator;
        this.now = now;
        this.inbox = new RelayInbox((data, ws) => this._processMessage(data, ws));
        this.homeSubscriptions = new WeakMap();
        this.homeFilters = new Map();
        this.homeLoading = false;
        this.homeHistoryPending = new Map();
        this.homeHistoryTimer = null;
        this.followPubkeys = new Set();
        this.listStatus = { follow: "off", mute: "off" };
        this.listVersions = new Map();
        this.viewer = storage.getViewerSettings?.() ?? {
            pubkey: null, timelineMode: "global", umbrellaEnabled: false,
        };

        this.sockets = [];
        this.subId = null;
        this.profileNotesSubId = null;
        this.activeProfileNotesSubId = null;
        this.profileNotesPubkey = null;
        this.profileReqSerial = 0;
        this.oneShotSubscriptionFilters = new Map();
        this.oneShotSubscriptionQueue = [];
        this.pendingOneShotKeys = new Set();
        this.seenEventIds = new Set();
        this.seenProfileEventIds = new Set();
        this.reactedEventIds = new Set();
        this.repostedEventIds = new Set();
        this.reconnectAttempts = new Map();
        this.reconnectTimers = new Map();
        this.requestedProfilePubkeys = new Map();
        this.requestedReferencedEventIds = new Map();

        this.pendingEventAcks = new Map();
        this.pendingReactionSends = new Map();
        this.pendingRepostSends = new Map();

        this.onEventCallback = null;
        this.onProfileEventCallback = null;
        this.onReferencedEventCallback = null;
        this.onReferencesSettled = null;
        this.onMetadataCallback = null;
        this.onStatusCallback = null;
        this.onHomeReset = null;
        this.onHomeLoading = null;
        this.onListStatus = null;
    }

    _activeRelays() {
        return this.storage.getRelays().slice(0, CONFIG.MAX_RELAYS)
            .filter(({ read, write }) => read === true || write === true);
    }

    _createSocket({ url, read }) {
        const ws = new WebSocket(url);
        ws._relayUrl = url;
        ws._read = read === true;
        ws._intentionalClose = false;
        this._attachSocketListeners(ws);
        return ws;
    }

    _attachSocketListeners(ws) {
        ws.onopen = () => {
            if (ws._intentionalClose) return;
            console.log("Relay connected:", ws._relayUrl);
            this.reconnectAttempts.delete(ws._relayUrl);
            this._clearReconnectTimer(ws._relayUrl);
            this._notifyStatus();

            if (!ws._read) return;
            // Lists wait for connecting readers as well as the first open reader.
            for (const [id, sub] of this.oneShotSubscriptionFilters) {
                if (sub.request.listKind && sub.sockets.has(ws)) {
                    this._sendOneShot(id, sub.data, ws);
                }
            }
            this._drainOneShotSubscriptionQueue();
            if (this.subId) {
                this._sendTextSubscription(ws);
            }

            if (this.profileNotesPubkey) {
                this._sendProfileNotesSubscription(ws);
            }
        };

        ws.onclose = () => {
            this.inbox.drop(ws);
            this.homeSubscriptions.delete(ws);
            this._settleHomeHistory(ws);
            if (ws._intentionalClose) return;
            console.log("Relay disconnected:", ws._relayUrl);

            // ACKを返す前に切断されたリレーを失敗として記録
            this._recordRelayDisconnect(ws._relayUrl);
            for (const subId of this.oneShotSubscriptionFilters.keys()) {
                this._finishOneShotOnSocket(subId, ws);
            }
            this._drainOneShotSubscriptionQueue();

            this._notifyStatus();

            this._scheduleReconnect(ws._relayUrl);
        };

        ws.onerror = (err) => {
            console.error("Relay error:", ws._relayUrl, err);
            ws.close();
        };

        // リレーからEVENT・OK・EOSEを受信するために必須
        ws.onmessage = (ev) => {
            this._handleMessage(ev, ws);
        };
    }

    _notifyStatus() {
        this.onStatusCallback?.();
    }

    connect() {
        this._finishHomeLoading();
        this._rejectAllPendingEventAcks(
            new Error(UI_STRINGS.EVENT_ACK_ABORTED)
        );

        this._cancelList("follow");
        this._cancelList("mute");
        this._cancelList("relays");
        this._requeueOneShotSubscriptions();
        this.inbox.clear();
        this._clearReconnectTimers();
        this.reconnectAttempts.clear();
        this.seenProfileEventIds.clear();
        this._clearRequestCaches();

        const oldSockets = this.sockets;
        this.sockets = [];
        oldSockets.forEach((ws) => {
            ws._intentionalClose = true;
            ws.close();
        });

        this._activeRelays().forEach((relay) => {
            try {
                this.sockets.push(this._createSocket(relay));
            } catch (err) {
                console.error("Failed to create relay socket:", relay.url, err);
            }
        });
    }

    _requeueOneShotSubscriptions() {
        const interrupted = [];
        for (const { request, timer } of this.oneShotSubscriptionFilters.values()) {
            clearTimeout(timer);
            interrupted.push(request);
        }
        this.oneShotSubscriptionFilters.clear();
        this.oneShotSubscriptionQueue = [...interrupted, ...this.oneShotSubscriptionQueue];
        while (this.oneShotSubscriptionQueue.length > CONFIG.MAX_ONE_SHOT_QUEUE_SIZE) {
            const index = this.oneShotSubscriptionQueue.findLastIndex((request) => !request.priority);
            const [dropped] = this.oneShotSubscriptionQueue.splice(index, 1);
            this._releaseOneShotKeys(dropped, true);
        }
    }

    _clearRequestCaches() {
        this.requestedProfilePubkeys.clear();
        this.requestedReferencedEventIds.clear();
    }

    _clearReconnectTimer(url) {
        const timer = this.reconnectTimers.get(url);
        if (!timer) return;

        clearTimeout(timer);
        this.reconnectTimers.delete(url);
    }

    _clearReconnectTimers() {
        this.reconnectTimers.forEach((timer) => clearTimeout(timer));
        this.reconnectTimers.clear();
    }

    _scheduleReconnect(url) {
        if (!this._activeRelays().some((relay) => relay.url === url)) return;
        if (this.reconnectTimers.has(url)) return;

        const attempts = this.reconnectAttempts.get(url) ?? 0;
        const delay = Math.min(
            CONFIG.RECONNECT_BASE_DELAY_MS * (2 ** attempts),
            CONFIG.RECONNECT_MAX_DELAY_MS
        );

        this.reconnectAttempts.set(url, attempts + 1);
        const timer = setTimeout(() => {
            this.reconnectTimers.delete(url);
            this._reconnect(url);
        }, delay);
        this.reconnectTimers.set(url, timer);
    }

    _reconnect(url) {
        const relay = this._activeRelays().find((item) => item.url === url);
        if (!relay) return;

        const alreadyOpen = this.sockets.some(
            (socket) =>
                socket._relayUrl === url &&
                (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
        );
        if (alreadyOpen) return;

        this.sockets = this.sockets.filter((socket) => socket._relayUrl !== url);
        console.log("Reconnecting relay:", url);
        this._clearRequestCaches();

        try {
            this.sockets.push(this._createSocket(relay));
        } catch (err) {
            console.error("Failed to reconnect relay:", url, err);
        }
    }

    getRelayStatus(url) {
        const normalize = (value) => value.replace(/\/+$/, "");
        const ws = this.sockets.find((socket) => normalize(socket._relayUrl) === normalize(url));
        return ws?.readyState === WebSocket.OPEN;
    }

    updateViewerSettings(changes) {
        const previous = this.viewer;
        const next = this.storage.saveViewerSettings({ ...previous, ...changes });
        this.viewer = next;
        const keyChanged = next.pubkey !== previous.pubkey;
        if (keyChanged) {
            // Cancel lists before freeing any queue slots for the new key.
            this._cancelList("follow");
            this._cancelList("mute");
            this._cancelList("relays");
            this.listVersions.clear();
        }

        if (next.timelineMode !== previous.timelineMode || (keyChanged && next.timelineMode === "follow")) {
            this.startSubscription();
        }
        if (next.umbrellaEnabled !== previous.umbrellaEnabled || (keyChanged && next.umbrellaEnabled)) {
            this._refreshMutes();
        }
        this._drainOneShotSubscriptionQueue();
    }

    startSubscriptions() {
        this.startSubscription();
        this._refreshMutes();
    }

    _refreshMutes() {
        this._cancelList("mute");
        this.validator.publicMutes = null;
        if (this.viewer.umbrellaEnabled) this._requestList("mute", NOSTR_KINDS.MUTE_LIST);
        else this._setListStatus("mute", "off");
    }

    startSubscription() {
        this._finishHomeLoading();
        this._cancelList("follow");
        for (const ws of this.sockets) {
            const previous = this.homeSubscriptions.get(ws);
            if (!previous || ws.readyState !== WebSocket.OPEN) continue;
            for (const id of previous.keys()) ws.send(JSON.stringify(["CLOSE", id]));
        }
        this.homeSubscriptions = new WeakMap();
        this.homeFilters.clear();
        this.subId = null;
        this.seenEventIds.clear();
        this.followPubkeys.clear();
        const hasReader = this.sockets.some((ws) => ws._read);
        this.onHomeReset?.(hasReader);
        if (!hasReader) {
            this._setListStatus("follow", this.viewer.timelineMode === "follow" ? "failed" : "off");
            return;
        }
        this.homeLoading = true;
        this.onHomeLoading?.(true);

        if (this.viewer.timelineMode === "follow") {
            this._requestList("follow", NOSTR_KINDS.FOLLOWS);
        } else {
            this._setListStatus("follow", "off");
            this._startHome();
        }
    }

    matchesHomeAuthor(pubkey) {
        return this.viewer.timelineMode === "global" || this.followPubkeys.has(pubkey);
    }

    _startHome() {
        const authors = [...this.followPubkeys];
        const size = CONFIG.FOLLOW_AUTHOR_CHUNK_SIZE;
        const count = this.viewer.timelineMode === "follow" ? Math.ceil(authors.length / size) : 1;
        // An empty follow list produces no REQ. Split the original history budget across chunks.
        for (let i = 0; i < count; i++) {
            const id = `sub-${++this.profileReqSerial}`;
            this.subId ??= id;
            const limit = Math.floor(CONFIG.NOSTR_REQ_LIMIT / count) + (i < CONFIG.NOSTR_REQ_LIMIT % count ? 1 : 0);
            const filter = { kinds: [NOSTR_KINDS.TEXT, NOSTR_KINDS.REPOST], limit };
            if (authors.length) filter.authors = authors.slice(i * size, (i + 1) * size);
            this.homeFilters.set(id, filter);
        }
        if (this.homeLoading) {
            // Await initial history on open and connecting relays, including each author chunk.
            for (const ws of this.sockets) {
                if (ws._read && this.homeFilters.size && [WebSocket.OPEN, WebSocket.CONNECTING].includes(ws.readyState)) {
                    this.homeHistoryPending.set(ws, new Set(this.homeFilters.keys()));
                }
            }
            if (this.homeHistoryPending.size) {
                this.homeHistoryTimer = setTimeout(() => this._finishHomeLoading(), CONFIG.HOME_HISTORY_TIMEOUT_MS);
            } else {
                this._finishHomeLoading();
            }
        }
        this.sockets.forEach((ws) => this._sendTextSubscription(ws));
    }

    _settleHomeHistory(ws, subId) {
        const pending = this.homeHistoryPending.get(ws);
        if (!pending) return;
        if (subId !== undefined) {
            if (!pending.delete(subId) || pending.size) return;
        }
        this.homeHistoryPending.delete(ws);
        if (!this.homeHistoryPending.size) this._finishHomeLoading();
    }

    _finishHomeLoading() {
        clearTimeout(this.homeHistoryTimer);
        this.homeHistoryTimer = null;
        this.homeHistoryPending.clear();
        if (!this.homeLoading) return;
        this.homeLoading = false;
        this.onHomeLoading?.(false);
    }

    _sendTextSubscription(ws) {
        if (!ws._read || ws.readyState !== WebSocket.OPEN) return;
        const since = Math.max(0, Math.floor(this.now() / 1000) - CONFIG.NOSTR_REQ_SINCE_SECONDS_AGO);
        const active = new Map();
        this.homeSubscriptions.set(ws, active);
        for (const [id, filter] of this.homeFilters) {
            ws.send(JSON.stringify(["REQ", id, { ...filter, since }]));
            active.set(id, since);
        }
    }

    _setListStatus(type, status) {
        this.listStatus[type] = status;
        if (type === "follow" && ["failed", "missing", "limit", "empty"].includes(status)) {
            this._finishHomeLoading();
        }
        this.onListStatus?.(type, status);
    }

    requestRelayList(pubkey) {
        return new Promise((resolve) => {
            this._requestList("relays", NOSTR_KINDS.RELAY_LIST, pubkey, resolve);
        });
    }

    cancelRelayList() {
        this._cancelList("relays");
        this._drainOneShotSubscriptionQueue();
    }

    _requestList(type, listKind, key = this.viewer.pubkey, resolve) {
        const pendingKey = `${type}:${key}`;
        if (this.pendingOneShotKeys.has(pendingKey)) return resolve?.(null);
        if (!this._isHexPubkey(key) || this.pendingOneShotKeys.size >= CONFIG.MAX_PENDING_ONE_SHOT_KEYS ||
            this.oneShotSubscriptionQueue.length >= CONFIG.MAX_ONE_SHOT_QUEUE_SIZE ||
            !this._hasAvailableReader()) {
            if (resolve) return resolve(null);
            return this._setListStatus(type, "failed");
        }

        if (!resolve) this._setListStatus(type, "loading");
        const request = { type, keys: [key], priority: true, listKind, resolve };
        // Bound the wait even if no socket ever opens, or all one-shot slots stay busy.
        request.queueTimer = setTimeout(() => {
            this._cancelList(type);
            if (!resolve) this._setListStatus(type, "failed");
        }, CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS);
        this.pendingOneShotKeys.add(pendingKey);
        this.oneShotSubscriptionQueue.unshift(request);
        this._drainOneShotSubscriptionQueue();
    }

    _cancelList(type) {
        const index = this.oneShotSubscriptionQueue.findIndex((request) => request.type === type);
        if (index >= 0) {
            const [request] = this.oneShotSubscriptionQueue.splice(index, 1);
            clearTimeout(request.queueTimer);
            this._releaseOneShotKeys(request, false);
            request.resolve?.(null);
        }
        for (const [id, sub] of this.oneShotSubscriptionFilters) {
            if (sub.request.type !== type) continue;
            sub.request.cancelled = true;
            for (const ws of sub.sockets) this._finishOneShotOnSocket(id, ws, true);
        }
    }

    _finishList(request) {
        const { type, best, keys, cancelled } = request;
        if (type === "relays") {
            // A manual import returns tags to the draft only. An empty result differs from failure.
            if (cancelled || request.overLimit || (!best && (request.failed || request.invalid))) {
                return request.resolve(null);
            }
            return request.resolve(best?.tags ?? []);
        }
        if (cancelled || keys[0] !== this.viewer.pubkey) return;
        if (request.overLimit) return this._setListStatus(type, "limit");
        if (!best) {
            const missing = !request.failed && !request.invalid;
            return this._setListStatus(type, missing ? "missing" : "failed");
        }

        // Keep only the revision across toggles so an older relay cannot roll back a list.
        const previous = this.listVersions.get(type);
        if (previous && isNewer(previous, best)) return this._setListStatus(type, "failed");
        const { id, created_at } = best;
        this.listVersions.set(type, { id, created_at });
        const list = extractPublicList(best);
        if (!list) return this._setListStatus(type, "limit");

        if (type === "follow") {
            this.followPubkeys = list.pubkeys;
            this._startHome();
        } else {
            this.validator.publicMutes = list;
        }
        this._setListStatus(type, list.pubkeys.size || list.words.size ? "ready" : "empty");
    }

    _isHexPubkey(value) {
        return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
    }

    requestProfiles(pubkeys, { priority = false } = {}) {
        this._queueOneShotRequests("profile", pubkeys, {
            chunkSize: CONFIG.PROFILE_REQUEST_CHUNK_SIZE,
            cache: this.requestedProfilePubkeys,
            cacheLimit: CONFIG.PROFILE_REQUEST_CACHE_LIMIT,
            priority,
        });
    }

    _isRecentlyRequested(cache, key) {
        const requestedAt = cache.get(key);
        if (requestedAt === undefined) return false;

        if (this.now() - requestedAt > CONFIG.REQUEST_CACHE_TTL_MS) {
            cache.delete(key);
            return false;
        }

        return true;
    }

    _rememberRequest(cache, key) {
        cache.set(key, this.now());
    }

    _trimCacheMap(map, limit) {
        while (map.size > limit) {
            map.delete(map.keys().next().value);
        }
    }

    _queueOneShotRequests(type, values, {
        chunkSize = 1,
        maxRequests = Infinity,
        cache = null,
        cacheLimit = 0,
        priority = false,
    } = {}) {
        if (!Array.isArray(values)) return;
        const queueLimit = CONFIG.MAX_ONE_SHOT_QUEUE_SIZE -
            (priority ? 0 : CONFIG.INTERACTIVE_ONE_SHOT_QUEUE_RESERVE);
        const keyLimit = CONFIG.MAX_PENDING_ONE_SHOT_KEYS -
            (priority ? 0 : CONFIG.INTERACTIVE_ONE_SHOT_KEY_RESERVE);
        let admitted = 0;

        // Callers supply batches derived from bounded events, or a single user selection.
        for (const value of values.slice(0, CONFIG.MAX_PENDING_ONE_SHOT_KEYS)) {
            if (admitted >= maxRequests) break;
            if (!EventReference.isHexId(value)) continue;
            const key = value.toLowerCase();
            const pendingKey = `${type}:${key}`;
            if (this.pendingOneShotKeys.has(pendingKey)) {
                if (priority) {
                    const request = this.oneShotSubscriptionQueue.find((item) =>
                        item.type === type && item.keys.includes(key));
                    if (request) request.priority = true;
                }
                continue;
            }
            if (this.pendingOneShotKeys.size >= keyLimit) break;
            if (cache && !priority && this._isRecentlyRequested(cache, key)) continue;
            const last = this.oneShotSubscriptionQueue.at(-1);
            if (last?.type === type && last.priority === priority && last.keys.length < chunkSize) {
                last.keys.push(key);
            } else {
                if (this.oneShotSubscriptionQueue.length >= queueLimit) break;
                this.oneShotSubscriptionQueue.push({ type, keys: [key], cache, cacheLimit, priority });
            }
            this.pendingOneShotKeys.add(pendingKey);
            admitted += 1;
        }
        this._drainOneShotSubscriptionQueue();
    }

    _drainOneShotSubscriptionQueue() {
        if (this.oneShotSubscriptionQueue.length === 0) return;
        const sockets = this.sockets.filter((ws) => ws._read && ws.readyState === WebSocket.OPEN);
        if (sockets.length === 0) return;

        while (
            this.oneShotSubscriptionQueue.length > 0 &&
            this.oneShotSubscriptionFilters.size < CONFIG.MAX_ONE_SHOT_SUBSCRIPTIONS
        ) {
            const priorityIndex = this.oneShotSubscriptionQueue.findIndex((request) => request.priority);
            const [request] = this.oneShotSubscriptionQueue.splice(Math.max(0, priorityIndex), 1);
            this._startOneShotSubscription(request, sockets);
        }
    }

    _startOneShotSubscription(request, sockets) {
        const { type, keys, cache, cacheLimit } = request;
        if (request.listKind) {
            clearTimeout(request.queueTimer);
            sockets = [...sockets, ...this.sockets.filter((ws) => ws._read && ws.readyState === WebSocket.CONNECTING)];
        }
        const subId = `${type}-${this.profileReqSerial += 1}`;
        const timer = setTimeout(() => {
            const subscription = this.oneShotSubscriptionFilters.get(subId);
            if (!subscription) return;
            for (const socket of subscription.sockets) {
                this._finishOneShotOnSocket(subId, socket, true);
            }
            this._drainOneShotSubscriptionQueue();
        }, CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS);
        const data = JSON.stringify(["REQ", subId, this._getOneShotRelayFilter(request)]);
        this.oneShotSubscriptionFilters.set(subId, { request, sockets: new Set(sockets), timer, data });

        let sent = false;
        for (const socket of sockets) {
            if (socket.readyState === WebSocket.OPEN && this._sendOneShot(subId, data, socket)) sent = true;
        }

        if (sent && cache) {
            keys.forEach((key) => this._rememberRequest(cache, key));
            this._trimCacheMap(cache, cacheLimit);
        }
    }

    _sendOneShot(subId, data, socket) {
        try {
            socket.send(data);
            return true;
        } catch (err) {
            this._finishOneShotOnSocket(subId, socket);
            console.warn("Failed to send relay subscription:", socket._relayUrl, err);
            return false;
        }
    }

    _getOneShotRelayFilter({ type, keys, listKind }) {
        if (listKind) return { kinds: [listKind], authors: keys, limit: 1 };
        if (type === "profile") {
            return { kinds: [NOSTR_KINDS.METADATA], authors: keys, limit: keys.length };
        }
        if (type === "refs") {
            return { kinds: [NOSTR_KINDS.TEXT, NOSTR_KINDS.REPOST], ids: keys, limit: keys.length };
        }
        return { kinds: [NOSTR_KINDS.TEXT], "#e": keys, limit: CONFIG.THREAD_REQUEST_LIMIT };
    }

    _finishOneShotOnSocket(subId, socket, sendClose = false, completed = false) {
        const subscription = this.oneShotSubscriptionFilters.get(subId);
        if (!subscription?.sockets.delete(socket)) return false;
        if (completed) subscription.completed = true;
        else if (subscription.request.listKind) subscription.request.failed = true;

        if (sendClose && socket.readyState === WebSocket.OPEN) {
            try {
                socket.send(JSON.stringify(["CLOSE", subId]));
            } catch (err) {
                console.warn("Failed to close relay subscription:", socket._relayUrl, err);
            }
        }

        if (subscription.sockets.size > 0) return false;

        clearTimeout(subscription.timer);
        this.oneShotSubscriptionFilters.delete(subId);
        this._releaseOneShotKeys(subscription.request, !subscription.completed);
        if (subscription.request.listKind) this._finishList(subscription.request);
        return true;
    }

    _releaseOneShotKeys(request, clearCache) {
        for (const key of request.keys) {
            this.pendingOneShotKeys.delete(`${request.type}:${key}`);
            if (clearCache) request.cache?.delete(key);
        }
        if (request.type === "refs") this.onReferencesSettled?.();
    }

    requestProfileNotes(pubkey) {
        if (typeof pubkey !== "string") return;

        const normalized = pubkey.toLowerCase();
        if (!/^[0-9a-f]{64}$/i.test(normalized)) return;
        if (this.profileNotesPubkey === normalized && this.activeProfileNotesSubId) return;

        this.profileNotesPubkey = normalized;
        this.seenProfileEventIds.clear();
        const previousSubId = this.activeProfileNotesSubId;
        this.profileNotesSubId = `profile-notes-${this.profileReqSerial += 1}`;
        this.sockets.forEach((ws) => this._sendProfileNotesSubscription(ws, previousSubId));
        this.activeProfileNotesSubId = this.profileNotesSubId;
    }

    stopProfileNotes() {
        const subId = this.activeProfileNotesSubId ?? this.profileNotesSubId;
        if (subId) {
            this.sockets.forEach((ws) => {
                if (ws._read && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify(["CLOSE", subId]));
                }
            });
        }

        this.profileNotesPubkey = null;
        this.profileNotesSubId = null;
        this.activeProfileNotesSubId = null;
        this.seenProfileEventIds.clear();
    }

    _hasAvailableReader() {
        return this.sockets.some((ws) => ws._read &&
            (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING));
    }

    isReferencePending(id) {
        return this.pendingOneShotKeys.has(`refs:${id}`) && this._hasAvailableReader();
    }

    requestEvents(ids, { priority = false } = {}) {
        this._queueOneShotRequests("refs", ids, {
            chunkSize: CONFIG.REFERENCED_EVENT_REQUEST_CHUNK_SIZE,
            maxRequests: CONFIG.MAX_EVENT_REFERENCE_REQUEST_IDS,
            cache: this.requestedReferencedEventIds,
            cacheLimit: CONFIG.REFERENCED_EVENT_REQUEST_CACHE_LIMIT,
            priority,
        });
    }

    _sendProfileNotesSubscription(ws, previousSubId = null) {
        if (!ws._read || ws.readyState !== WebSocket.OPEN) return;
        if (!this.profileNotesPubkey) return;
        if (!this.profileNotesSubId) {
            this.profileNotesSubId = `profile-notes-${this.profileReqSerial += 1}`;
        }

        if (previousSubId) {
            ws.send(JSON.stringify(["CLOSE", previousSubId]));
        }
        ws.send(JSON.stringify([
            "REQ",
            this.profileNotesSubId,
            {
                kinds: [NOSTR_KINDS.TEXT, NOSTR_KINDS.REPOST],
                authors: [this.profileNotesPubkey],
                limit: CONFIG.PROFILE_TIMELINE_LIMIT,
            },
        ]));
    }

    requestThread(rootId) {
        this._queueOneShotRequests("thread", [rootId], { priority: true });
    }

    getRepostTarget(event, knownTarget = null) {
        if (event?.kind !== NOSTR_KINDS.REPOST) return null;
        const targetId = EventReference.getRepostTargetId(event);
        if (!targetId) return null;

        let target = knownTarget;
        if (event.content.trim()) {
            try {
                target = JSON.parse(event.content);
            } catch {
                return null;
            }
        }
        if (target?.kind !== NOSTR_KINDS.TEXT || target.id !== targetId) return null;
        const authorTag = event.tags.find((tag) => tag[0] === "p");
        if (authorTag && authorTag[1] !== target.pubkey) return null;
        if (!this.validator.isEventAuthentic(target)) return null;
        if (target !== knownTarget) {
            // Only trust local transport metadata, never an extra field in embedded JSON.
            const hint = event.tags.find((tag) => tag[0] === "e" && tag[1] === targetId)?.[2];
            target._relayUrl = (knownTarget?.id === targetId && knownTarget._relayUrl) ||
                this.sockets.find((ws) => ws._relayUrl === hint)?._relayUrl || event._relayUrl || "";
        }
        return target;
    }

    _isTextEventAllowed(event, preview) {
        return event.kind === NOSTR_KINDS.TEXT && !this.validator.isContentInvalid(event.content, { preview });
    }

    _isRepostEventAllowed(event, preview) {
        if (event.kind !== NOSTR_KINDS.REPOST || !EventReference.getRepostTargetId(event)) return false;
        if (!event.content.trim()) return true;

        const target = this.getRepostTarget(event);
        return Boolean(target && !this.validator.isPubkeyBlocked(target.pubkey) &&
            this._isTextEventAllowed(target, preview));
    }

    _isKnownEventSubscription(subId, ws) {
        if (typeof subId !== "string") return false;
        if (this.homeSubscriptions.get(ws)?.has(subId)) return true;
        if (subId === this.activeProfileNotesSubId) return true;
        return this.oneShotSubscriptionFilters.get(subId)?.sockets.has(ws) ?? false;
    }

    _isExpectedEventForSubscription(subId, event, ws) {
        const isNote = event.kind === NOSTR_KINDS.TEXT || event.kind === NOSTR_KINDS.REPOST;
        const filter = this.homeFilters.get(subId);
        if (filter) {
            const since = this.homeSubscriptions.get(ws)?.get(subId);
            return isNote && since !== undefined && event.created_at >= since &&
                (!filter.authors || filter.authors.includes(event.pubkey));
        }

        if (
            subId ===
            this.activeProfileNotesSubId
        ) {
            return (
                isNote && event.pubkey ===
                this.profileNotesPubkey
            );
        }

        const request = this.oneShotSubscriptionFilters.get(subId)?.request;
        if (!request) return false;
        if (request.listKind) {
            return event.kind === request.listKind && event.pubkey === request.keys[0];
        }

        if (request.type === "profile") {
            return (
                event.kind ===
                    NOSTR_KINDS.METADATA &&
                request.keys.includes(event.pubkey)
            );
        }

        if (request.type === "refs") {
            return isNote && request.keys.includes(event.id);
        }

        if (request.type === "thread") {
            const [rootId] = request.keys;

            return event.kind === NOSTR_KINDS.TEXT && (
                event.id?.toLowerCase() ===
                    rootId ||
                EventReference.hasEventReference(
                    event,
                    rootId
                )
            );
        }
        return false;
    }

    _handleOkMessage(eventId, accepted, message, ws = null) {
        if (
            typeof eventId !== "string" ||
            !/^[0-9a-f]{64}$/i.test(eventId) ||
            typeof accepted !== "boolean" ||
            (message !== undefined && typeof message !== "string")
        ) {
            return;
        }

        const id = eventId.toLowerCase();
        if (!this.pendingEventAcks.get(id)?.expectedSockets.has(ws)) return;
        this._recordEventAck(
            id,
            ws?._relayUrl ?? "",
            accepted === true,
            String(message ?? "")
        );
    }

    _resolveEventAck(eventId, result) {
        const pending = this.pendingEventAcks.get(eventId);
        if (!pending) return;

        clearTimeout(pending.timer);
        this.pendingEventAcks.delete(eventId);
        pending.resolve(result);
    }

    _rejectEventAck(eventId, error) {
        const pending = this.pendingEventAcks.get(eventId);
        if (!pending) return;

        clearTimeout(pending.timer);
        this.pendingEventAcks.delete(eventId);
        pending.reject(error);
    }

    _rejectAllPendingEventAcks(error) {
        [...this.pendingEventAcks.keys()]
            .forEach((eventId) => {
                this._rejectEventAck(eventId, error);
            });
    }

    _recordRelayDisconnect(relayUrl) {
        const url = relayUrl || "unknown";

        [...this.pendingEventAcks.entries()]
            .forEach(([eventId, pending]) => {
                if (!pending.expectedRelays.has(url)) return;
                if (pending.responses.has(url)) return;

                this._recordEventAck(
                    eventId,
                    url,
                    false,
                    UI_STRINGS.RELAY_DISCONNECTED_DURING_PUBLISH
                );
            });
    }

    _recordEventAck(eventId, relayUrl, accepted, message = "") {
        const pending = this.pendingEventAcks.get(eventId);
        if (!pending) return;

        const url = relayUrl || "unknown";

        // 実際にイベントを送信したリレー以外からのACKは無視
        if (!pending.expectedRelays.has(url)) return;
    
        pending.responses.set(url, {
            accepted,
            message,
        });

        // 1つでも承認されたら送信成功
        if (accepted) {
            this._resolveEventAck(eventId, {
                eventId,
                relayUrl: url,
                message,
                responses: [...pending.responses.entries()],
            });
            return;
        }

        // すべての送信先リレーから応答が返るまで待つ
        const allRelaysAnswered = [...pending.expectedRelays]
            .every((expectedUrl) => {
                return pending.responses.has(expectedUrl);
            });

        if (!allRelaysAnswered) return;

        const reason = [...pending.responses.values()]
            .map((response) => response.message)
            .find(Boolean) || UI_STRINGS.EVENT_REJECTED;

        this._rejectEventAck(eventId, new Error(reason));
    }
    
    _handleMessage(ev, ws) {
        if (!ws || ws._intentionalClose || !this.sockets.includes(ws)) return;
        if (this.inbox.receive(ev.data, ws) === false) {
            const id = /^\s*\[\s*"EVENT"\s*,\s*"((?:follow|mute|relays)-\d+)"/.exec(ev.data.slice(0, 128))?.[1];
            const sub = this.oneShotSubscriptionFilters.get(id);
            if (sub?.request.listKind && sub.sockets.has(ws)) sub.request.overLimit = true;
        }
    }

    _processMessage(data, ws) {
        try {
            const message = JSON.parse(data);
            if (!Array.isArray(message)) return;

            const [type, subId, event] = message;

            if (type === "OK") {
                const [, eventId, accepted, relayMessage] = message;
                this._handleOkMessage(
                    eventId,
                    accepted,
                    relayMessage,
                    ws
                );
                return;
            }

            if (!ws._read) return;
            if (type === "EOSE" || type === "CLOSED") {
                if (typeof subId === "string") this._settleHomeHistory(ws, subId);
                if (type === "CLOSED") this.homeSubscriptions.get(ws)?.delete(subId);
                if (this._finishOneShotOnSocket(subId, ws, type === "EOSE", type === "EOSE")) {
                    this._drainOneShotSubscriptionQueue();
                }
                return;
            }

            if (type !== "EVENT") return;
            if (!this._isKnownEventSubscription(subId, ws)) return;
            const request = this.oneShotSubscriptionFilters.get(subId)?.request;
            if (request?.listKind) {
                if (!event || !this._isExpectedEventForSubscription(subId, event, ws)) return;
                const onLimit = () => { request.overLimit = true; };
                if (!this.validator.isEventShapeValid(event, onLimit) ||
                    !this.validator.isEventAuthentic(event, { shapeChecked: true })) {
                    request.invalid = true;
                    return;
                }
                if (isNewer(event, request.best)) request.best = event;
                return;
            }

            if (isList(event?.kind)) return;
            const isHome = this.homeFilters.has(subId);
            const seen = isHome ? this.seenEventIds :
                subId === this.activeProfileNotesSubId ? this.seenProfileEventIds : null;
            // An ID already authenticated for this view cannot displace a displayed event.
            // Other subscriptions still require their own filter and exact-payload authentication.
            if (seen?.has(event?.id) || !this.validator.isEventShapeValid(event)) return;
            if (!this._isExpectedEventForSubscription(subId, event, ws)) return;
            if (!this.validator.isEventAuthentic(event, { shapeChecked: true })) return;
            if (this.validator.isPubkeyBlocked(event.pubkey)) return;
            event._relayUrl = ws._relayUrl ?? "";

            const requestType = request?.type;
            if (requestType === "profile") {
                this.onMetadataCallback?.(event);
                return;
            }

            const preview = requestType === "refs";
            if (!this._isTextEventAllowed(event, preview) && !this._isRepostEventAllowed(event, preview)) return;
            if (requestType === "refs" || requestType === "thread") {
                this.onReferencedEventCallback?.(event);
                return;
            }

            if (seen) {
                seen.add(event.id);
                this._trimCacheMap(seen, isHome ? CONFIG.MAX_SEEN_TIMELINE_EVENT_IDS : CONFIG.MAX_SEEN_PROFILE_EVENT_IDS);
                (isHome ? this.onEventCallback : this.onProfileEventCallback)?.(event);
            }
        } catch {
            // Invalid frames or failing callbacks cannot stop the relay inbox.
        }
    }

    buildPostTags(content) {
        const tags = [];
        tags.push([
            "client",
            "Nosame"
        ]);
        const hashtags = content.match(/#[^\s#]+/g) || [];
        hashtags.forEach(tag => {
            tags.push([
                "t",
                tag.substring(1)
            ]);
        });
    const urls = content.match(/https?:\/\/[^\s)\]}>,]+/g) || [];
        urls.forEach(url => {
            tags.push([
                "r",
                url
            ]);
        });
        return tags;
    }
    
    async publish(content, extraTags = []) {
        if (this.validator.isContentInvalid(content)) {
            throw new Error(UI_STRINGS.INVALID_CONTENT);
        }

        const { signer, pubkey } = await this._getSigner();
        const event = {
            kind: NOSTR_KINDS.TEXT,
            content,
            created_at: Math.floor(this.now() / 1000),
            tags: [...this.buildPostTags(content), ...extraTags],
            pubkey,
        };

        return this._signAndBroadcast(signer, event);
    }

    sendReaction(target) {
        // Never sign a reaction to a wrapper or to an unverified e/p hint.
        if (target?.kind === NOSTR_KINDS.REPOST) {
            target = this.validator.isEventAuthentic(target) ? this.getRepostTarget(target) : null;
        }
        if (target?.kind !== NOSTR_KINDS.TEXT || !this.validator.isEventAuthentic(target)) {
            return Promise.reject(new Error(UI_STRINGS.INVALID_REACTION_TARGET));
        }
        const targetId = target.id;
        if (this.reactedEventIds.has(targetId)) return;

        return this._runSingleFlight(
            this.pendingReactionSends,
            targetId,
            () => this._sendReaction(target, targetId)
        );
    }

    async _sendReaction(target, targetId) {
        const { signer, pubkey } = await this._getSigner();
        const event = {
            kind: NOSTR_KINDS.REACTION,
            content: "+",
            created_at: Math.floor(this.now() / 1000),
            tags: [
                ["e", targetId],
                ["p", target.pubkey],
            ],
            pubkey,
        };

        const signed = await this._signAndBroadcast(signer, event);

        this.reactedEventIds.add(targetId);
        return signed;
    }

    sendRepost(target) {
        const targetId = String(target?.id ?? "").toLowerCase();

        if (!/^[0-9a-f]{64}$/.test(targetId)) return;
        if (this.repostedEventIds.has(targetId)) return;

        return this._runSingleFlight(
            this.pendingRepostSends,
            targetId,
            () => this._sendRepost(target, targetId)
        );
    }

    async _sendRepost(target, targetId) {
        if (target.kind !== NOSTR_KINDS.TEXT || !this.validator.isEventAuthentic(target)) {
            throw new Error(UI_STRINGS.INVALID_REPOST_TARGET);
        }

        const { signer, pubkey } = await this._getSigner();
        const relayUrl = target._relayUrl ||
            this.sockets.find((ws) => ws._read && ws.readyState === WebSocket.OPEN)?._relayUrl || "";
        const event = {
            kind: NOSTR_KINDS.REPOST,
            content: "",
            created_at: Math.floor(this.now() / 1000),
            tags: [
                ["e", targetId, relayUrl],
                ["p", target.pubkey ?? ""],
            ],
            pubkey,
        };

        const signed = await this._signAndBroadcast(signer, event);

        this.repostedEventIds.add(targetId);
        return signed;
    }

    _checkSigner(pubkey) {
        const registered = this.viewer.pubkey;
        if (registered && registered !== pubkey) throw new Error(UI_STRINGS.SIGNER_MISMATCH);
    }

    _requireWriteSockets() {
        // Signing is asynchronous. Check the saved permissions and live sockets each time.
        const writers = new Set(this.storage.getRelays()
            .filter((relay) => relay.write === true)
            .map((relay) => relay.url));
        if (!writers.size) throw new Error(UI_STRINGS.NO_WRITE_RELAY);
        const sockets = this.sockets.filter((ws) =>
            ws.readyState === WebSocket.OPEN && writers.has(ws._relayUrl));
        if (!sockets.length) throw new Error(UI_STRINGS.NO_CONNECTED_WRITE_RELAY);
        return sockets;
    }

    async _getSigner() {
        this._requireWriteSockets();
        const signer = window.nostr;
        if (typeof signer?.getPublicKey !== "function" || typeof signer.signEvent !== "function") {
            throw new Error(UI_STRINGS.NIP07_REQUIRED);
        }
        const pubkey = await signer.getPublicKey();
        if (!this._isHexPubkey(pubkey) || pubkey !== pubkey.toLowerCase()) {
            throw new Error(UI_STRINGS.INVALID_SIGNED_EVENT);
        }
        this._checkSigner(pubkey);
        if (this.validator.isPubkeyBlocked(pubkey)) throw new Error(UI_STRINGS.BLOCKED_PUBKEY);
        return { signer, pubkey };
    }

    async _signAndBroadcast(signer, event) {
        if (!this.validator.isUnsignedEventValid(event)) throw new Error(UI_STRINGS.INVALID_CONTENT);
        const expected = { ...event, tags: event.tags.map((tag) => [...tag]) };
        this._requireWriteSockets();
        const returned = await signer.signEvent(event);
        if (!returned || typeof returned !== "object" || Array.isArray(returned)) {
            throw new Error(UI_STRINGS.INVALID_SIGNED_EVENT);
        }
        const { id, sig, pubkey, kind, created_at, content, tags } = returned;
        const matchingTags = Array.isArray(tags) && tags.length === expected.tags.length &&
            expected.tags.every((tag, index) =>
                Array.isArray(tags[index]) && tag.length === tags[index].length &&
                tag.every((value, position) => value === tags[index][position]));
        if (pubkey !== expected.pubkey || kind !== expected.kind ||
            created_at !== expected.created_at || content !== expected.content || !matchingTags) {
            throw new Error(UI_STRINGS.INVALID_SIGNED_EVENT);
        }

        const signed = { ...expected, id, sig };
        if (!this.validator.isEventAuthentic(signed)) throw new Error(UI_STRINGS.INVALID_SIGNED_EVENT);
        // The registration may have changed while the extension was open.
        this._checkSigner(pubkey);
        const ack = await this._broadcast(signed);
        if (ack?.relayUrl) signed._relayUrl = ack.relayUrl;
        return signed;
    }

    _runSingleFlight(operationMap, key, operationFactory) {
        const pending = operationMap.get(key);

        // 同じ対象への処理が実行中なら、そのPromiseを再利用
        if (pending) return pending;

        const operation = Promise.resolve()
            .then(operationFactory);

        const tracked = operation.then(
            (result) => {
                if (operationMap.get(key) === tracked) {
                    operationMap.delete(key);
                }

                return result;
            },
            (error) => {
                if (operationMap.get(key) === tracked) {
                    operationMap.delete(key);
                }

                throw error;
            }
        );

        operationMap.set(key, tracked);
        return tracked;
    }
    
    _broadcast(event) {
        const eventId = String(event?.id ?? "").toLowerCase();

        if (!/^[0-9a-f]{64}$/.test(eventId)) {
            throw new Error("Invalid event id.");
        }

        // 同じイベントIDのACK待機がある場合は既存Promiseを返す
        const existing = this.pendingEventAcks.get(eventId);
        if (existing) return existing.promise;

        const data = JSON.stringify(["EVENT", event]);

        // WebSocket responses arrive asynchronously. Only successful sends can earn an OK.
        const expectedSockets = new Set();
        const expectedRelays = new Set();
        let sendError;
        for (const ws of this._requireWriteSockets()) {
            try {
                ws.send(data);
                expectedSockets.add(ws);
                expectedRelays.add(ws._relayUrl);
            } catch (err) {
                sendError = err instanceof Error ? err : new Error(String(err));
            }
        }
        if (!expectedSockets.size) throw sendError;

        let resolveAck;
        let rejectAck;

        const promise = new Promise((resolve, reject) => {
            resolveAck = resolve;
            rejectAck = reject;
        });

        const timer = setTimeout(() => {
            const pending = this.pendingEventAcks.get(eventId);

            const responseMessage = pending
                ? [...pending.responses.values()]
                    .map((response) => response.message)
                    .find(Boolean)
                : "";

            this._rejectEventAck(
                eventId,
                new Error(
                    responseMessage ||
                    UI_STRINGS.EVENT_ACK_TIMEOUT
                )
            );
        }, CONFIG.EVENT_ACK_TIMEOUT_MS);

        this.pendingEventAcks.set(eventId, {
            expectedRelays,
            expectedSockets,
            responses: new Map(),
            timer,
            promise,
            resolve: resolveAck,
            reject: rejectAck,
        });

        return promise;
    }
}
