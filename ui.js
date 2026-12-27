import { CONFIG, NOSTR_KINDS, UI_STRINGS } from "./config.js";
import { EventReference } from "./event-reference.js";
import { NostrCodec } from "./nostr-codec.js";
import { profileIconSvg } from "./profile-icon.js";
import { normalizeProfilePictureUrl, parseRelayUrl, relayKey, publicRelayHint } from "./nostr-stores.js";

const DEVELOPER_PUBKEY = NostrCodec.fromNpub("npub10hqkwugj7p027j250qr9gwcuqpkwxftj0rjjk8y6hlmryu8dwp8s2runf2");

const profileNameSegmenter = typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("ja", { granularity: "grapheme" })
    : null;

function shortProfileName(name) {
    const text = name.replace(/[\r\n\u2028\u2029]+/gu, " ");
    const characters = profileNameSegmenter
        ? Array.from(profileNameSegmenter.segment(text), ({ segment }) => segment)
        : Array.from(text);
    return characters.slice(0, 12).join("");
}

const NOTE_ACTION_LABELS = {
    reaction: { label: "リアクション", completed: "リアクション済み" },
    reply: { label: "返答" },
    quote: { label: "引用" },
    repost: { label: "拡散", completed: "拡散済み" },
};

export class SettingsUIHandler {
    constructor(dom, storage, client, ui) {
        this.dom = dom;
        this.storage = storage;
        this.client = client;
        this.ui = ui;
        this.keyRequest = 0;
        this.relayRequest = 0;
    }

    setupListeners() {
        const btn = this.dom.buttons;

        const inputs = this.dom.inputs;
        const savePublicKey = () => {
            if (this._registerPublicKey(inputs.publicKey.value)) alert(UI_STRINGS.SAVE_PUBLIC_KEY_SUCCESS);
        };
        btn.savePublicKey?.addEventListener("click", savePublicKey);
        btn.getPublicKey?.addEventListener("click", () => this._getPublicKey());
        btn.removePublicKey?.addEventListener("click", () => {
            this.keyRequest++;
            this._updateViewer({ pubkey: null });
            inputs.publicKey.focus();
        });
        inputs.publicKey?.addEventListener("input", () => { this.keyRequest++; });
        inputs.publicKey?.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && !event.isComposing) savePublicKey();
        });
        inputs.follow?.addEventListener("change", () => {
            this._updateViewer({ timelineMode: inputs.follow.checked ? "follow" : "global" });
        });
        inputs.umbrella?.addEventListener("change", () => this._updateViewer({ umbrellaEnabled: inputs.umbrella.checked }));

        btn.getRelays?.addEventListener("click", () => this._importRelays());
        btn.addRelay?.addEventListener("click", () => this._addRelay());
        btn.saveRelays?.addEventListener("click", () => this._saveRelays());
        btn.addNg?.addEventListener("click", () => this._addNgWord());
        btn.saveNg?.addEventListener("click", () => this.ui.toggleSettingsPanel(false));
        btn.addBlockedPubkey?.addEventListener("click", () => this._addBlockedPubkey());
        btn.saveBlockedPubkeys?.addEventListener("click", () => this.ui.toggleSettingsPanel(false));

        inputs.darkMode?.addEventListener("change", () => {
            try {
                this.storage.saveDarkMode(inputs.darkMode.checked);
            } catch {
                alert(UI_STRINGS.SETTINGS_SAVE_FAILED);
            }
            this.syncDarkMode();
        });

        this.dom.inputs.composerSide?.addEventListener("change", (event) => {
            this.storage.saveComposerSide(event.target.checked ? "left" : "right");
            this.syncComposerSide();
        });

        this.dom.inputs.hideContentWarnings?.addEventListener("change", (e) => {
            this.storage.saveHideContentWarnings(e.target.checked);
            this.ui.rerenderTimelines();
        });
        this.dom.inputs.loadExternalProfileImages?.addEventListener("change", (e) => {
            this.storage.saveLoadExternalProfileImages(e.target.checked);
            this.ui.refreshProfilePicture();
        });
    }

    async _getPublicKey() {
        if (typeof window.nostr?.getPublicKey !== "function") {
            alert(UI_STRINGS.NIP07_REQUIRED);
            return;
        }
        const request = ++this.keyRequest;
        try {
            const key = await window.nostr.getPublicKey();
            if (request === this.keyRequest) this._registerPublicKey(key);
        } catch {
            if (request === this.keyRequest) alert(UI_STRINGS.PUBLIC_KEY_FAILED);
        }
    }

    _registerPublicKey(value) {
        this.keyRequest++;
        let pubkey;
        try {
            pubkey = NostrCodec.normalizePubkey(value);
        } catch {
            this.syncViewer({ resetInput: true });
            alert(UI_STRINGS.INVALID_PUBKEY);
            return false;
        }
        return this._updateViewer({ pubkey });
    }

    applyStorageChange(key) {
        const { client, storage } = this;
        if (key === "darkMode" || key === null) this.syncDarkMode();
        if (key === "relays" || key === null) {
            client.connect();
            client.startSubscriptions();
            this.updateRelayList({ resetDraft: !this.relayDraftDirty });
        }
        if (key === "viewerSettings" || key === null) {
            const input = this.dom.inputs.publicKey;
            const previous = client.viewer.pubkey;
            const unchanged = input.value === (previous ? NostrCodec.toNpub(previous) : "");
            client.applyViewerSettings(storage.getViewerSettings());
            this.syncViewer({ resetInput: unchanged });
        }
    }

    _updateViewer(changes) {
        try {
            this.client.updateViewerSettings(changes);
            return true;
        } catch {
            alert(UI_STRINGS.SETTINGS_SAVE_FAILED);
            return false;
        } finally {
            this.syncViewer({ resetInput: Object.hasOwn(changes, "pubkey") });
        }
    }

    syncViewer({ resetInput = false } = {}) {
        const { pubkey, timelineMode, umbrellaEnabled } = this.client.viewer;
        const { follow, mute } = this.client.listStatus;
        const { inputs, buttons, lists, status } = this.dom;
        if (resetInput) inputs.publicKey.value = pubkey ? NostrCodec.toNpub(pubkey) : "";
        buttons.removePublicKey.disabled = !pubkey;
        inputs.follow.disabled = inputs.umbrella.disabled = !pubkey;
        inputs.follow.checked = timelineMode === "follow";
        inputs.umbrella.checked = umbrellaEnabled;
        lists.localFilters.hidden = umbrellaEnabled;
        status.follow.textContent = UI_STRINGS.FOLLOW_STATUS[follow] ?? "";
        status.mute.textContent = umbrellaEnabled
            ? UI_STRINGS.MUTE_STATUS[mute] ?? UI_STRINGS.MUTE_STATUS.failed : "";
    }

    syncContentWarningToggle() {
        if (!this.dom.inputs.hideContentWarnings) return;
        this.dom.inputs.hideContentWarnings.checked = this.storage.getHideContentWarnings();
    }

    syncProfileImageToggle() {
        if (!this.dom.inputs.loadExternalProfileImages) return;
        this.dom.inputs.loadExternalProfileImages.checked = this.storage.getLoadExternalProfileImages();
    }

    syncDarkMode() {
        const enabled = this.storage.getDarkMode();
        this.dom.inputs.darkMode.checked = enabled;
        this.dom.root.dataset.theme = enabled ? "dark" : "light";
        this.dom.themeColor.content = getComputedStyle(this.dom.root).getPropertyValue("--c-bg-main").trim();
    }

    syncComposerSide() {
        const side = this.storage.getComposerSide();
        if (this.dom.main) this.dom.main.dataset.composerSide = side;
        if (this.dom.inputs.composerSide) this.dom.inputs.composerSide.checked = side === "left";
    }
    
    updateRelayList({ resetDraft = false } = {}) {
        const container = this.dom.lists.relays;
        if (!container) return;

        if (!resetDraft) {
            [...container.querySelectorAll(".relay-row")]
                .forEach((row) => this._updateRelayRowStatus(row));
            return;
        }

        this.cancelRelayImport();
        this.dom.status.relayImport.textContent = "";
        container.innerHTML = "";
        this.storage.getRelays().forEach((relay) => this._appendRelayRow(relay));
        this.relayDraftDirty = false;
    }

    _updateRelayRowStatus(row) {
        const statusSpan = row.querySelector(".relay-status");
        const url = row.querySelector(".relay-url-input").value.trim();
        row.setAttribute("aria-label", url);
        const isConnected = this._isValidRelayUrl(url) && this.client.getRelayStatus(url);

        if (!statusSpan) return;
        statusSpan.textContent = isConnected ? "🔵" : "🔴";
        statusSpan.title = isConnected ? "接続中" : "未接続";
    }

    _appendRelayRow({ url, read, write }) {
        const container = this.dom.lists.relays;
        if (!container) return;

        const row = document.createElement("div");
        row.className = "relay-row";
        row.setAttribute("role", "group");
        row.innerHTML = `
            <span class="relay-status"></span>
            <input type="text" class="relay-url-input" aria-label="リレーURL">
            <label><input type="checkbox" class="relay-read" aria-label="読取"></label>
            <label><input type="checkbox" class="relay-write" aria-label="書込"></label>
            <button class="btn-delete-relay" type="button" aria-label="削除">×</button>
        `;

        const input = row.querySelector(".relay-url-input");
        input.value = url;
        this.relayDraftDirty = true;
        row.oninput = () => { this.relayDraftDirty = true; };
        input.oninput = () => this._updateRelayRowStatus(row);
        this._updateRelayRowStatus(row);
        row.querySelector(".relay-read").checked = read;
        row.querySelector(".relay-write").checked = write;
        row.querySelector(".btn-delete-relay").onclick = () => {
            this.relayDraftDirty = true;
            row.remove();
        };
        container.appendChild(row);
    }

    _isValidRelayUrl(url) {
        return parseRelayUrl(url) !== null;
    }

    _getDraftRelays() {
        const container = this.dom.lists.relays;
        if (!container) return [];

        const seen = new Set();
        const relays = [];
        for (const row of container.querySelectorAll(".relay-row")) {
            const url = row.querySelector(".relay-url-input").value.trim();
            if (!url) continue;
            if (relays.length >= CONFIG.MAX_RELAYS) {
                alert(UI_STRINGS.TOO_MANY_RELAYS);
                return null;
            }
            if (!this._isValidRelayUrl(url)) {
                alert(UI_STRINGS.INVALID_WSS);
                return null;
            }

            const key = relayKey(url);
            if (seen.has(key)) {
                alert(UI_STRINGS.DUPLICATE_RELAY);
                return null;
            }

            seen.add(key);
            relays.push({
                url,
                read: row.querySelector(".relay-read").checked,
                write: row.querySelector(".relay-write").checked,
            });
        }

        return relays;
    }

    updateNgList() {
            const container = this.dom.lists.ngWords;
            if (!container) return;
            container.innerHTML = "";

        const words = this.storage.getUserNgWords();
        words.forEach((word, idx) => {
            const row = document.createElement("div");
            row.className = "ng-word-item";
            row.innerHTML = `
                <input type="text" value="${this.ui._escape(word)}">
                <button class="btn-delete-ng" type="button">×</button>
            `;

            row.querySelector("input").oninput = (e) => {
                words[idx] = e.target.value.trim();
                this.storage.saveUserNgWords(words.filter(Boolean));
                this.ui.rerenderTimelines();
            };

            row.querySelector(".btn-delete-ng").onclick = () => {
                words.splice(idx, 1);
                this.storage.saveUserNgWords(words);
                this.updateNgList();
                this.ui.rerenderTimelines();
            };

            container.appendChild(row);
        });
    }

    updateBlockedPubkeyList() {
        const container = this.dom.lists.blockedPubkeys;
        if (!container) return;
        container.innerHTML = "";

        const pubkeys = this.storage.getBlockedPubkeys();
        pubkeys.forEach((pubkey, idx) => {
            const row = document.createElement("div");
            row.className = "ng-word-item";
            row.innerHTML = `
                <input type="text" value="${this.ui._escape(this.ui._formatNpub(pubkey).short)}" title="${this.ui._escape(pubkey)}" disabled>
                <button class="btn-delete-blocked" type="button">×</button>
            `;

            row.querySelector(".btn-delete-blocked").onclick = () => {
                pubkeys.splice(idx, 1);
                this.storage.saveBlockedPubkeys(pubkeys);
                this.updateBlockedPubkeyList();
                this.ui.rerenderTimelines();
            };

            container.appendChild(row);
        });
    }

    cancelRelayImport() {
        if (!this.dom.buttons.getRelays?.disabled) return;
        this.relayRequest++;
        this.client.cancelRelayList();
        this.dom.buttons.getRelays.disabled = false;
        this.dom.status.relayImport.textContent = "";
    }

    async _extensionRequest(provider, method) {
        // A pending extension prompt must not block results from the other source indefinitely.
        let timer;
        try {
            return await Promise.race([
                provider[method](),
                new Promise((_, reject) => {
                    timer = setTimeout(reject, CONFIG.ONE_SHOT_SUBSCRIPTION_TIMEOUT_MS);
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    async _extensionRelays(provider) {
        if (typeof provider.getRelays !== "function") return [];
        const list = await this._extensionRequest(provider, "getRelays");
        if (!list || typeof list !== "object" || Array.isArray(list)) throw new Error("Invalid relay list");
        return Object.entries(list);
    }

    async _publicRelays(pubkey) {
        const tags = await this.client.requestRelayList(pubkey);
        if (!tags) throw new Error("Relay list unavailable");
        const entries = [];
        for (const tag of tags) {
            const [name, url, marker] = tag;
            if (name !== "r" || !url || tag.length > 3) continue;
            if (marker !== undefined && marker !== "read" && marker !== "write") continue;
            entries.push([url, { read: marker !== "write", write: marker !== "read" }]);
        }
        return entries;
    }

    async _importRelays() {
        const button = this.dom.buttons.getRelays;
        const status = this.dom.status.relayImport;
        if (button.disabled) return;
        const provider = window.nostr;
        if (typeof provider?.getPublicKey !== "function") {
            status.textContent = UI_STRINGS.NIP07_REQUIRED;
            return;
        }

        const request = ++this.relayRequest;
        button.disabled = true;
        status.textContent = "リレーリストを取得しています……";
        let pubkey;
        try {
            // The viewing key can belong to another person. Only query the extension's account.
            pubkey = NostrCodec.normalizePubkey(await this._extensionRequest(provider, "getPublicKey"));
            if (request !== this.relayRequest) return;

            // Keep the extension's explicit settings ahead of public tags regardless of response order.
            const results = await Promise.allSettled([this._extensionRelays(provider), this._publicRelays(pubkey)]);
            if (request !== this.relayRequest) return;
            const entries = results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
            const failed = results.map((result) => result.status === "rejected");
            const warning = failed[0] && failed[1] ? UI_STRINGS.RELAY_IMPORT_FAILED
                : failed[0] ? UI_STRINGS.EXTENSION_RELAYS_FAILED
                : failed[1] ? UI_STRINGS.PUBLIC_RELAYS_FAILED : "";
            this._mergeRelayList(entries, warning);
        } catch {
            if (request === this.relayRequest) {
                status.textContent = pubkey ? UI_STRINGS.RELAY_IMPORT_FAILED : UI_STRINGS.PUBLIC_KEY_FAILED;
            }
        } finally {
            if (request === this.relayRequest) button.disabled = false;
        }
    }

    _mergeRelayList(entries, warning) {
        const status = this.dom.status.relayImport;
        // Merge into the current draft, including edits made while the extension was open.
        status.textContent = "";
        const draft = this._getDraftRelays();
        if (!draft) return;
        const seen = new Set(draft.map(({ url }) => relayKey(url)));
        const additions = [];
        let truncated = false;
        let hasValidRelay = false;
        for (const [raw, flags] of entries) {
            const url = raw.trim();
            if (!this._isValidRelayUrl(url) || typeof flags?.read !== "boolean" ||
                typeof flags.write !== "boolean") continue;
            hasValidRelay = true;
            const key = relayKey(url);
            if (seen.has(key)) continue;
            if (seen.size >= CONFIG.MAX_RELAYS) {
                truncated = true;
                break;
            }
            seen.add(key);
            additions.push({ url, read: flags.read, write: flags.write });
        }
        for (const relay of additions) this._appendRelayRow(relay);
        if (additions.length) {
            status.textContent = `${additions.length}件追加しました。「保存」で反映されます。`;
        } else if (!hasValidRelay) {
            if (!warning) status.textContent = UI_STRINGS.RELAY_IMPORT_MISSING;
        } else if (!truncated) {
            status.textContent = UI_STRINGS.RELAY_IMPORT_EMPTY;
        }
        if (truncated) status.textContent += UI_STRINGS.TOO_MANY_RELAYS;
        status.textContent += warning;
        status.scrollIntoView({ block: "nearest" });
    }

    _addRelay() {
        const input = this.dom.inputs.relay;
        const url = input?.value?.trim();
        if (!url) return;

        if (!this._isValidRelayUrl(url)) {
            alert(UI_STRINGS.INVALID_WSS);
            return;
        }

        const relays = this._getDraftRelays();
        if (!relays) return;
        if (relays.length >= CONFIG.MAX_RELAYS) {
            alert(UI_STRINGS.TOO_MANY_RELAYS);
            return;
        }

        const key = relayKey(url);
        if (relays.some((relay) => relayKey(relay.url) === key)) {
            alert(UI_STRINGS.DUPLICATE_RELAY);
            return;
        }

        this._appendRelayRow({ url, read: true, write: true });
        input.value = "";
        input.scrollIntoView({ block: "nearest" });
    }

    _saveRelays() {
        const relays = this._getDraftRelays();
        if (!relays) return;

        try {
            this.storage.saveRelays(relays);
        } catch {
            alert(UI_STRINGS.SETTINGS_SAVE_FAILED);
            return;
        }
        this.client.connect();
        this.client.startSubscriptions();
        this.updateRelayList({ resetDraft: true });
        this.ui.toggleSettingsPanel(false);
        alert(UI_STRINGS.SAVE_RELAY_SUCCESS);
    }

    _addNgWord() {
        const input = this.dom.inputs.ng;
        const word = input?.value?.trim();
        if (!word) return;

        const words = this.storage.getUserNgWords();
        if (words.includes(word)) {
            alert(UI_STRINGS.DUPLICATE_NG);
            return;
        }

        words.push(word);
        this.storage.saveUserNgWords(words);
        input.value = "";
        this.updateNgList();
        this.ui.rerenderTimelines();
    }

    _addBlockedPubkey() {
        const input = this.dom.inputs.blockedPubkey;
        const rawValue = input?.value?.trim();
        if (!rawValue) return;

        let normalized;
        try {
            normalized = NostrCodec.normalizePubkey(rawValue);
        } catch {
            alert(UI_STRINGS.INVALID_PUBKEY);
            return;
        }

        const pubkeys = this.storage.getBlockedPubkeys();
        if (pubkeys.includes(normalized)) {
            alert(UI_STRINGS.DUPLICATE_BLOCKED_PUBKEY);
            return;
        }

        pubkeys.push(normalized);
        this.storage.saveBlockedPubkeys(pubkeys);
        input.value = "";
        this.updateBlockedPubkeyList();
        this.ui.rerenderTimelines();
    }
}

export class UIManager {
    constructor(client, storage, profiles) {
        this.client = client;
        this.storage = storage;
        this.profiles = profiles;
        this.dom = {};

        this.eventBuffer = [];
        this.bufferTimer = null;
        this.referencedEventsDirty = false;
        this.profileRefreshQueue = new Set();
        this.settingsHandler = null;
        this.profileOnlyIds = new Set();
        this.events = [];
        this.timelineEventIds = new Set();
        this.homeLoading = false;
        this.hasReadRelay = true;
        this.referencedEvents = new Map();
        this.profilePubkey = null;
        this.iconPubkey = null;
        this.replyTarget = null;
        this.threadRootId = null;
        this.defaultComposePlaceholder = "";
        this.publishInFlight = false;
    }

    init() {
        this._cacheDom();
        this.defaultComposePlaceholder = this.dom.inputs.compose?.getAttribute("placeholder") ?? "";
        this.settingsHandler = new SettingsUIHandler(this.dom, this.storage, this.client, this);

        this.settingsHandler.syncDarkMode();
        this.settingsHandler.syncComposerSide();
        this.settingsHandler.syncViewer({ resetInput: true });
        this._setupListeners();
        this.settingsHandler.updateRelayList({ resetDraft: true });
        this.settingsHandler.updateNgList();
        this.settingsHandler.updateBlockedPubkeyList();
    }

    _cacheDom() {
        const $ = (id) => document.getElementById(id);

        this.dom = {
            root: document.documentElement,
            themeColor: document.querySelector('meta[name="theme-color"]'),
            main: $("appMain"),
            composerResizeHandle: $("composerResizeHandle"),
            timeline: $("timeline"),
            timelineLoader: $("timelineLoader"),
            profilePage: $("profilePage"),
            profileTimeline: $("profileTimeline"),
            panels: {
                settings: $("settingsPanel"),
                backdrop: $("menuBackdrop"),
            },
            buttons: {
                titleHome: $("appTitle"),
                publish: $("btnPublish"),
                clearCompose: $("btnClearCompose"),
                openMenu: $("btnMenu"),
                closeMenu: $("btnCloseMenu"),
                savePublicKey: $("btnSavePublicKey"),
                getPublicKey: $("btnGetPublicKey"),
                removePublicKey: $("btnRemovePublicKey"),
                getRelays: $("btnGetRelays"),
                addRelay: $("btnAddRelay"),
                saveRelays: $("btnSaveRelays"),
                addNg: $("btnAddNgWord"),
                saveNg: $("btnSaveNgWords"),
                addBlockedPubkey: $("btnAddBlockedPubkey"),
                saveBlockedPubkeys: $("btnSaveBlockedPubkeys"),
            },
            inputs: {
                compose: $("compose"),
                publicKey: $("publicKeyInput"),
                follow: $("followInput"),
                umbrella: $("umbrellaInput"),
                relay: $("relayInput"),
                ng: $("ngWordInput"),
                blockedPubkey: $("blockedPubkeyInput"),
                darkMode: $("darkModeInput"),
                composerSide: $("composerSideInput"),
                hideContentWarnings: $("hideContentWarningsInput"),
                loadExternalProfileImages: $("loadExternalProfileImagesInput"),
            },
            lists: {
                localFilters: $("localFilters"),
                relays: $("relayList"),
                ngWords: $("ngWordList"),
                blockedPubkeys: $("blockedPubkeyList"),
            },
            status: {
                relayImport: $("relayImportStatus"),
                follow: $("followStatus"),
                mute: $("muteStatus"),
            },
            counters: {
                char: $("charCount"),
            },
            profile: {
                name: $("profileName"),
                nip05: $("profileNip05"),
                identifier: $("profileIdentifier"),
                lightning: $("profileLightning"),
                wallet: $("profileWallet"),
                lud16: $("profileLud16"),
                bio: $("profileBio"),
                icon: $("profileIcon"),
                iconFallback: $("profileIconFallback"),
            },
        };
    }

    _setupListeners() {
        const btn = this.dom.buttons;

        btn.openMenu?.addEventListener("click", () => {
            this.toggleSettingsPanel(true);
            this.settingsHandler.updateRelayList({ resetDraft: true });
            this.settingsHandler.updateNgList();
            this.settingsHandler.updateBlockedPubkeyList();
            this.settingsHandler.syncDarkMode();
            this.settingsHandler.syncContentWarningToggle();
            this.settingsHandler.syncProfileImageToggle();
            this.settingsHandler.syncViewer({ resetInput: true });
            this.settingsHandler.syncComposerSide();
        });

        btn.closeMenu?.addEventListener("click", () => {
            this.toggleSettingsPanel(false);
        });

        btn.publish?.addEventListener("click", () => {
            this._handlePublish();
        });

        btn.clearCompose?.addEventListener("click", () => {
            const input = this.dom.inputs.compose;

            if (!input || this.publishInFlight) return;
            input.value = "";

    // 文字数表示とクリアボタンの状態を更新
            input.dispatchEvent(
                new Event("input", { bubbles: true })
            );

    // 返答状態も解除する
            this._clearReplyTarget();

            input.focus();
        });

        btn.titleHome?.addEventListener("click", () => {
            this.showTimeline();
        });
        
        btn.titleHome?.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                this.showTimeline();
            }
        });
        this.dom.profile.icon?.addEventListener("click", async () => {
            if (this.profilePubkey) await this._copyNpub(this.profilePubkey);
        });

        this.dom.profile.iconFallback?.addEventListener("click", async () => {
            if (this.profilePubkey) await this._copyNpub(this.profilePubkey);
        });

        this.settingsHandler.setupListeners();
        this._setupComposerResize();
        for (const view of [this.dom.timeline, this.dom.profileTimeline]) {
            this._observeTimelineResize(view);
            view?.addEventListener("wheel", (event) => this._scrollTimeline(view, event), { passive: false });
        }

        this.dom.inputs.compose?.addEventListener("input", (e) => {
        const len = this._getVisibleContentLength(e.target.value);
        const counter = this.dom.counters.char;

        if (counter) {
            counter.textContent =
                `${len} / ${CONFIG.MAX_POST_LENGTH}`;

            counter.style.color =
                len > CONFIG.MAX_POST_LENGTH
                    ? "red"
                    : "";
        }

        const clearButton =
            this.dom.buttons.clearCompose;

            if (clearButton) {
                clearButton.disabled =
                    this.publishInFlight ||
                    !e.target.value;
            }
        });

        this.dom.inputs.compose?.addEventListener("keydown", (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                this._handlePublish();
            }
        });

        this.dom.panels.backdrop?.addEventListener("click", () => {
            this.toggleSettingsPanel(false);
        });

        document.addEventListener("keydown", (e) => {
            const panel = this.dom.panels.settings;
            if (panel.inert) {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    const view = this._getActiveTimeline();
                    if (e.target === document.body || view.contains(e.target)) this._scrollTimeline(view, e);
                }
                return;
            }
            if (e.key === "Escape") this.toggleSettingsPanel(false);
            if (e.key === "Tab") {
                const controls = [...panel.querySelectorAll("button:enabled, input:enabled, select:enabled, a[href]")]
                    .filter((control) => !control.closest("[hidden]"));
                const first = controls[0];
                const last = controls.at(-1);
                if (e.shiftKey && document.activeElement === first) {
                    e.preventDefault();
                    last.focus();
                } else if (!e.shiftKey && document.activeElement === last) {
                    e.preventDefault();
                    first.focus();
                }
            }
        });

        window.addEventListener("hashchange", () => this._syncRoute());
        this._syncRoute();
    }

    _setupComposerResize() {
        const handle = this.dom.composerResizeHandle;
        const sidebar = handle?.closest(".sidebar");
        if (!handle || !sidebar) return;

        const minWidth = 60;
        const maxWidth = 320;

        handle.addEventListener("pointerdown", (e) => {
            e.preventDefault();

            const startX = e.clientX;
            const startWidth = sidebar.getBoundingClientRect().width;
            const resizeDirection = this.dom.main?.dataset.composerSide === "left" ? 1 : -1;
            document.body.classList.add("is-resizing-composer");

            const onMove = (moveEvent) => {
                moveEvent.preventDefault();
                const delta = (moveEvent.clientX - startX) * resizeDirection;
                const nextWidth = Math.min(
                    Math.max(startWidth + delta, minWidth),
                    maxWidth
                );
                sidebar.style.width = `${nextWidth}px`;
            };

            const onUp = () => {
                window.removeEventListener("pointermove", onMove);
                window.removeEventListener("pointerup", onUp);
                window.removeEventListener("pointercancel", onUp);
                document.body.classList.remove("is-resizing-composer");
            };

            window.addEventListener("pointermove", onMove);
            window.addEventListener("pointerup", onUp);
            window.addEventListener("pointercancel", onUp);
        });
    }

    _observeTimelineResize(view) {
        if (!view) return;

        // 高さが変わると縦書きの折り返しで各カードの幅も変わる。
        let position = { atRight: true };
        let width, height;
        view.addEventListener("scroll", () => {
            // リサイズ直後の自動スクロールで変更前の位置を上書きしない。
            if (view.clientWidth === width && view.clientHeight === height) {
                position = this._captureCardScroll(view);
            }
        }, { passive: true });

        new ResizeObserver(() => {
            width = view.clientWidth;
            height = view.clientHeight;
            if (width && height) this._restoreCardScroll(view, position);
            else position = { atRight: true };
        }).observe(view);
    }

    _scrollTimeline(view, event) {
        if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey ||
            event.altKey || event.shiftKey || event.target.isContentEditable) return;

        let distance;
        if (event.type === "wheel") {
            // 横ジェスチャーはブラウザに任せ、縦ホイールの下方向で左（過去）へ進む。
            if (event.deltaX || !event.deltaY) return;
            const unit = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? view.clientWidth : 1;
            distance = -event.deltaY * unit;
        } else {
            const step = Math.min(300, view.clientWidth * 0.8);
            distance = event.key === "ArrowLeft" ? -step : step;
        }

        // カード内の長文・引用を読み切ってからタイムラインを移動する。
        const reading = event.target.closest(".note-reading") ?? event.target.closest(".content");
        for (const area of [reading, view]) {
            if (!area || area.scrollWidth <= area.clientWidth) continue;
            const before = area.scrollLeft;
            area.scrollLeft += distance;
            if (area.scrollLeft !== before) {
                event.preventDefault();
                break;
            }
        }
    }

    _getActiveTimeline() {
        return this.profilePubkey ? this.dom.profileTimeline : this.dom.timeline;
    }

    _compareEvents(a, b) {
        if ((a?.created_at ?? 0) !== (b?.created_at ?? 0)) {
            return (a?.created_at ?? 0) - (b?.created_at ?? 0);
        }
        return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
    }

    _captureScrollState(view) {
        if (!view) return null;
        return {
            atRight: view.scrollLeft >= view.scrollWidth - view.clientWidth - 10,
            prevWidth: view.scrollWidth,
        };
    }

    _restoreScrollState(view, state) {
        if (!view || !state) return;
        const newWidth = view.scrollWidth;

        if (state.atRight) {
            view.scrollLeft = newWidth - view.clientWidth;
        } else {
            view.scrollLeft += newWidth - state.prevWidth;
        }
    }

    _scrollTimelineToLatest() {
        const timeline = this.dom.timeline;
        if (!timeline) return;

        requestAnimationFrame(() => {
            timeline.scrollLeft = timeline.scrollWidth - timeline.clientWidth;
        });
    }
    
    toggleSettingsPanel(open) {
        const panel = this.dom.panels.settings;
        const backdrop = this.dom.panels.backdrop;
        const button = this.dom.buttons.openMenu;
        if (!panel || !backdrop) return;

        for (const background of document.querySelectorAll("header, main > :not(#settingsPanel)")) {
            background.inert = open;
        }
        if (!open) {
            this.settingsHandler.keyRequest++;
            this.settingsHandler.cancelRelayImport();
            button?.focus();
        }
        panel.inert = !open;
        panel.classList.toggle("is-open", open);
        backdrop.classList.toggle("is-open", open);
        panel.setAttribute("aria-hidden", String(!open));
        backdrop.setAttribute("aria-hidden", String(!open));
        button?.setAttribute("aria-expanded", String(open));
        document.body.style.overflow = open ? "hidden" : "";
        if (open) {
            panel.querySelector(".settings-panel-inner").scrollTop = 0;
            this.dom.buttons.closeMenu.focus({ preventScroll: true });
        }
    }

    async _handlePublish() {
        if (this.publishInFlight) return;

        const input = this.dom.inputs.compose;
        const content = input?.value?.trim();

        if (!content) {
            alert(UI_STRINGS.EMPTY_POST);
            return;
        }

        if (
            this._getVisibleContentLength(content) >
            CONFIG.MAX_POST_LENGTH
        ) {
            alert(UI_STRINGS.INVALID_CONTENT);
            return;
        }

        const publishButton = this.dom.buttons.publish;
        const clearButton = this.dom.buttons.clearCompose;

        const draft = input.value;
        const reply = this.replyTarget;
        this.publishInFlight = true;

        if (publishButton) {
            publishButton.disabled = true;
        }

        if (clearButton) {
            clearButton.disabled = true;
        }

        try {
            const quoteRefs = EventReference.extractFromText(
                content,
                CONFIG.MAX_QUOTE_REFERENCES_PER_EVENT
            );

            const quoteTags = quoteRefs.map((ref) => [
                "q",
                ref.id,
                publicRelayHint(ref.relays?.[0]),
                ref.author ?? "",
            ]);

            const replyTags = this.replyTarget
                ? EventReference.buildReplyTags(this.replyTarget)
                : [];

            const event = await this.client.publish(
                content,
                [...replyTags, ...quoteTags]
            );

            this.renderEvent(event);
            if (input.value !== draft || this.replyTarget !== reply) return;
            this._clearReplyTarget();

            input.value = "";

            if (this.dom.counters.char) {
                this.dom.counters.char.textContent =
                    `0 / ${CONFIG.MAX_POST_LENGTH}`;
                this.dom.counters.char.style.color = "";
            }
        } catch (err) {
            alert(err.message);
        } finally {
            this.publishInFlight = false;

            if (publishButton) {
                publishButton.disabled = false;
            }

            if (clearButton) {
                clearButton.disabled = !input?.value;
            }
        }
    }

    setHomeLoading(loading) {
        this.homeLoading = loading;
        this._syncHomeLoader();
    }

    _syncHomeLoader() {
        if (!this.dom.timelineLoader) return;
        this.dom.timelineLoader.hidden = !this.homeLoading ||
            Boolean(this.profilePubkey || this.threadRootId || this.dom.timeline?.children?.length);
    }

    resetHome(hasReader = true) {
        if (this.hasReadRelay !== hasReader) {
            this.hasReadRelay = hasReader;
            this.eventBuffer = [];
            this.profileOnlyIds.clear();
            this.events = [];
            this.timelineEventIds.clear();
            this.referencedEvents.clear();
            for (const view of [this.dom.timeline, this.dom.profileTimeline]) {
                if (!view) continue;
                view.classList.toggle("no-read-relay", !hasReader);
                view.textContent = hasReader ? "" : UI_STRINGS.NO_READ_RELAY;
            }
            if (hasReader && this.threadRootId) {
                this.client.requestEvents([this.threadRootId], { priority: true });
                this.client.requestThread(this.threadRootId);
            }
        }
        if (!hasReader) return;
        // Make room for older follow notes even when the previous home cache was full.
        this.eventBuffer = this.eventBuffer.filter((item) => item.profile);
        this.events = this.events.filter((event) =>
            !this.timelineEventIds.has(event.id) || event.pubkey === this.profilePubkey ||
            (this.threadRootId && this._isEventInThread(event, this.threadRootId)));
        this.timelineEventIds.clear();
        if (!this.threadRootId && this.dom.timeline) this.dom.timeline.innerHTML = "";
    }

    bufferEvent(event, { profile = false } = {}) {
        if (this.eventBuffer.length >= CONFIG.MAX_EVENT_BUFFER_SIZE) this.eventBuffer.shift();
        this.eventBuffer.push({ event, profile });
        this._scheduleBufferFlush();
    }

    bufferProfileRefresh(pubkey) {
        this.profileRefreshQueue.add(pubkey);
        if (this.profileRefreshQueue.size > CONFIG.MAX_PROFILE_CACHE) {
            this.profileRefreshQueue.delete(this.profileRefreshQueue.values().next().value);
        }
        this._scheduleBufferFlush();
    }

    _scheduleBufferFlush() {
        if (this.bufferTimer) return;

        this.bufferTimer = setTimeout(() => this._flushBuffer(), CONFIG.EVENT_BUFFER_FLUSH_TIME_MS);
    }

    bufferReferenceStatus() {
        this._scheduleBufferFlush();
    }

    _updateReferenceStatus(view) {
        let resolved = false;
        for (const node of view?.querySelectorAll?.("[data-reference-id]") ?? []) {
            const id = node.dataset.referenceId;
            if (this.batchEvents?.has(id)) {
                resolved = true;
                continue;
            }
            const status = this.client.isReferencePending(id)
                ? UI_STRINGS.REFERENCE_LOADING : UI_STRINGS.REFERENCE_FAILED;
            if (node.textContent !== status) node.textContent = status;
        }
        return resolved;
    }

    _flushBuffer() {
        clearTimeout(this.bufferTimer);
        this.bufferTimer = null;
        const batch = this.eventBuffer;
        this.eventBuffer = [];
        let redraw = this.referencedEventsDirty;
        this.referencedEventsDirty = false;

        const timelineView = this.dom.timeline;
        const timelineState = this._captureScrollState(timelineView);

        batch.sort((a, b) => this._compareEvents(a.event, b.event));
        // A quote or an empty repost may sort before its target in the same verified batch.
        this.batchEvents = new Map(batch.map(({ event }) => [event.id, event]));
        try {
            // A later home/profile batch can satisfy a previously missing reference.
            redraw ||= this._updateReferenceStatus(this.dom.timeline) ||
                this._updateReferenceStatus(this.dom.profileTimeline);
            for (const { event, profile } of batch) {
                if (profile) this.storeProfileEvent(event);
                else this.renderEvent(event);
            }
        } finally {
            this.batchEvents = null;
        }
        this._restoreScrollState(timelineView, timelineState);
        if (redraw) this.rerenderTimelines({ preserveScroll: true });
        for (const pubkey of this.profileRefreshQueue) this.refreshProfileData(pubkey);
        this.profileRefreshQueue.clear();
    }

    _storeEvent(ev, profile = false) {
        if (!ev?.id) return false;

        if (!this.events.some((item) => item.id === ev.id)) {
            if (profile) this.profileOnlyIds.add(ev.id);
            this.events.push(ev);
            this.events.sort((a, b) => this._compareEvents(a, b));
            this._trimStoredEvents();
        } else if (!profile && this.profileOnlyIds.delete(ev.id)) {
            this._trimStoredEvents();
        }

        return this.events.some((item) => item.id === ev.id);
    }

    _trimStoredEvents() {
        // Both sets share the sorted array, but each has its own retention limit.
        const limit = this.profilePubkey ? CONFIG.PROFILE_TIMELINE_LIMIT : 0;
        let home = this.events.length - this.profileOnlyIds.size;
        if (home > CONFIG.MAX_STORED_EVENTS) {
            for (const event of this.events) {
                if (home <= CONFIG.MAX_STORED_EVENTS) break;
                if (this.profileOnlyIds.has(event.id)) continue;
                home--;
                if (this.timelineEventIds.delete(event.id) && !this.threadRootId) {
                    this.dom.timeline?.querySelector(`[data-id="${CSS.escape(event.id)}"]`)?.remove();
                }
                this.profileOnlyIds.add(event.id);
            }
        }
        // Retain only the newest overflow belonging to the open profile.
        let retained = 0;
        for (let i = this.events.length - 1; i >= 0 && this.profileOnlyIds.size > retained; i--) {
            const event = this.events[i];
            if (!this.profileOnlyIds.has(event.id)) continue;
            if (event.pubkey === this.profilePubkey && retained < limit) {
                retained++;
                continue;
            }
            this.profileOnlyIds.delete(event.id);
            this.events.splice(i, 1);
            this._removeRenderedEvent(event.id);
        }
    }

    _removeRenderedEvent(id) {
        if (!id) return;

        [this.dom.timeline, this.dom.profileTimeline].forEach((view) => {
            view?.querySelector(`[data-id="${CSS.escape(id)}"]`)?.remove();
        });
    }

    renderEvent(ev) {
        if (!this.hasReadRelay || !ev?.id) return;

        if (!this._storeEvent(ev)) return;
        if (this.profileOnlyIds.has(ev.id)) {
            if (!this._shouldHideEvent(ev)) this._renderProfileEvent(ev);
            return;
        }
        const home = this.client.matchesHomeAuthor(ev.pubkey);
        if (home) this.timelineEventIds.add(ev.id);

        if (this._shouldHideEvent(ev)) return;
        if (this.threadRootId ? this._isEventInThread(ev, this.threadRootId) : home) {
            this._renderEventInto(this.dom.timeline, ev);
        }

        if (this.profilePubkey && ev.pubkey === this.profilePubkey) {
            this._renderProfileEvent(ev);
        }
    }

    storeProfileEvent(ev) {
        if (!ev?.id || ev.pubkey !== this.profilePubkey) return;
        if (!this._storeEvent(ev, true)) return;
        this.client.requestProfiles([ev.pubkey]);

        if (this.profilePubkey && ev.pubkey === this.profilePubkey && !this._shouldHideEvent(ev)) {
            this._renderProfileEvent(ev);
        }
    }

    storeReferencedEvent(event) {
        if (!event?.id || this.referencedEvents.has(event.id)) return;

        this.referencedEvents.set(event.id, event);
        this._trimReferencedEvents();
        this.client.requestProfiles([event.pubkey]);
        this.referencedEventsDirty = true;
        this._scheduleBufferFlush();
    }

    _trimReferencedEvents() {
        while (this.referencedEvents.size > CONFIG.MAX_REFERENCED_EVENTS) {
            this.referencedEvents.delete(this.referencedEvents.keys().next().value);
        }
    }
    
    rerenderTimelines({ preserveScroll = false } = {}) {
        if (!this.hasReadRelay) return;
        const timeline = this.dom.timeline;
        const scrollLeft = timeline?.scrollLeft;
        const atLatest = this._captureScrollState(timeline)?.atRight;
        const restore = () => {
            if (timeline && preserveScroll && !atLatest) timeline.scrollLeft = scrollLeft;
            else this._scrollTimelineToLatest();
            this._syncHomeLoader();
        };
        if (this.dom.timeline) {
            this.dom.timeline.innerHTML = "";
        }

        const visibleEvents = this.events.filter((event) => !this._shouldHideEvent(event));
        this._renderProfileTimeline(visibleEvents);

        if (this.threadRootId) {
            this._getAllKnownEvents()
                .filter((event) => !this._shouldHideEvent(event))
                .filter((event) => this._isEventInThread(event, this.threadRootId))
                .sort((a, b) => this._compareEvents(a, b))
                .forEach((event) => this._renderEventInto(this.dom.timeline, event));
            restore();
            return;
        }

        visibleEvents
            .filter((event) => this.timelineEventIds.has(event.id))
            .forEach((event) => {
                this._renderEventInto(this.dom.timeline, event);
            });

        restore();
    }

    _captureCardScroll(view) {
        const { scrollLeft = 0, scrollWidth = 0, clientWidth = 0 } = view;
        if (scrollLeft >= scrollWidth - clientWidth - 10) return { atRight: true };

        const viewportLeft = view.getBoundingClientRect().left;
        // 左端に見えるカードを二分探索し、スクロール中の全件走査を避ける。
        const cards = view.children;
        let lo = 0, hi = cards.length;
        while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (cards[mid].getBoundingClientRect().right <= viewportLeft) lo = mid + 1;
            else hi = mid;
        }
        const card = cards[lo];
        if (!card) return { scrollLeft };
        const offset = card.getBoundingClientRect().left - viewportLeft;
        return { scrollLeft, cardId: card.dataset.id, offset };
    }

    _restoreCardScroll(view, state) {
        if (state.atRight) {
            view.scrollLeft = view.scrollWidth ?? 0;
            return;
        }

        const card = state.cardId ? view.querySelector(`[data-id="${CSS.escape(state.cardId)}"]`) : null;
        if (card) {
            const offset = card.getBoundingClientRect().left - view.getBoundingClientRect().left;
            view.scrollLeft += offset - state.offset;
        } else {
            view.scrollLeft = state.scrollLeft;
        }
    }

    _renderProfileEvent(event) {
        const view = this.dom.profileTimeline;
        if (!view) return;

        const scrollState = this._captureCardScroll(view);
        this._renderEventInto(view, event);
        this._restoreCardScroll(view, scrollState);
    }

    _renderProfileTimeline(events, { openAtLatest = false } = {}) {
        if (!this.hasReadRelay) return;
        const view = this.dom.profileTimeline;
        if (!view) return;

        const scrollState = openAtLatest ? { atRight: true } : this._captureCardScroll(view);
        view.innerHTML = "";
        if (this.profilePubkey) {
            events
                .filter((event) => event.pubkey === this.profilePubkey)
                .forEach((event) => this._renderEventInto(view, event));
        }
        this._restoreCardScroll(view, scrollState);
    }

    _isMutedEvent(event, preview = false) {
        const { validator } = this.client;
        return Boolean(
            validator?.isPubliclyMuted?.(event) ||
            validator?.isPubkeyBlocked(event.pubkey) ||
            (event.kind === NOSTR_KINDS.TEXT && validator?.isContentInvalid(event.content, { preview })) ||
            (this.storage.getHideContentWarnings() && validator?.isContentWarning(event))
        );
    }

    _shouldHideEvent(event, preview = false) {
        if (this._isMutedEvent(event, preview)) return true;
        if (event.kind !== NOSTR_KINDS.REPOST) return false;

        const known = this._findKnownEvent(EventReference.getRepostTargetId(event));
        const target = this.client.getRepostTarget(event, known);
        return target ? this._isMutedEvent(target, preview) : Boolean(known || event.content.trim());
    }

    _renderEventInto(view, ev) {
        if (!view || view.querySelector(`[data-id="${CSS.escape(ev.id)}"]`)) return;

        const el = document.createElement("div");
        el.className = "note";
        el.dataset.id = ev.id;
        el.dataset.pubkey = ev.pubkey ?? "";
        el.dataset.createdAt = String(ev.created_at);

        const repostTarget = ev.kind === NOSTR_KINDS.REPOST ? this._getRepostTarget(ev) : ev;
        if (repostTarget) el.dataset.targetId = repostTarget.id;
        const reacted = Boolean(repostTarget && this.client.reactedEventIds.has(this.client.actionKey(repostTarget.id)));
        const reposted = Boolean(repostTarget && this.client.repostedEventIds.has(this.client.actionKey(repostTarget.id)));
        const profile = this.profiles.getProfile(ev.pubkey ?? "");
        const shortPubkey = this._escape(this._formatNpub(ev.pubkey ?? "").short);
        el.innerHTML = `
            ${this._renderNoteBody(ev, repostTarget)}
            <div class="meta">
                <button class="author author-link" type="button">${this._escape(profile.displayName)}</button>
                <button class="pubkey" type="button" title="公開鍵をコピー" aria-label="公開鍵をコピー ${shortPubkey}">
                    <svg class="control-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><use href="#note-icon-key"></use></svg>
                    ${shortPubkey}
                </button>
                <span class="time">${this._escape(this._formatTimestamp(ev.created_at))}</span>
            </div>
            <div class="note-actions">
                ${this._renderNoteAction("reaction", reacted)}
                ${this._renderNoteAction("reply")}
                ${this._renderNoteAction("quote")}
                ${this._renderNoteAction("repost", reposted)}
            </div>
        `;

        this._updateReferenceStatus(el);
        el.querySelector(".author-link").onclick = () => {
            this.showProfile(ev.pubkey ?? "");
        };

        el.querySelector(".pubkey").onclick = async () => {
            await this._copyNpub(ev.pubkey ?? "");
        };

        const reactionButton = el.querySelector(".btn-reaction");
        reactionButton.disabled = !repostTarget || (reacted && Boolean(this.client.viewer.pubkey));
        reactionButton.onclick = async (e) => {
            const button = e.currentTarget;

            if (button.disabled) return;

            // awaitより前に無効化
            button.disabled = true;

            try {
                const reaction = await this.client.sendReaction(repostTarget);
                if (reaction && !this.client.reactedEventIds.has(this.client.actionKey(repostTarget.id))) return;
                this._completeNoteAction(repostTarget.id, "reaction");
            } catch (err) {
                // 失敗した場合だけ再操作可能にする
                button.disabled = false;
                alert(err.message);
            }
        };
        
        el.querySelector(".btn-quote").onclick = () => {
            this._insertQuoteReference(ev);
        };

        const replyButton = el.querySelector(".btn-reply");
        replyButton.disabled = !repostTarget;
        replyButton.onclick = () => this._setReplyTarget(repostTarget);
        this._enableNoteThreadTap(el, repostTarget);

        const repostButton = el.querySelector(".btn-repost");
        repostButton.disabled = !repostTarget || (reposted && Boolean(this.client.viewer.pubkey));
        repostButton.onclick = async (e) => {
            const button = e.currentTarget;

            if (button.disabled) return;

            button.disabled = true;

            try {
                const repostEvent = await this.client.sendRepost(repostTarget);
                if (repostEvent) {
                    // An older, inline repost may be the only local copy of the signed note.
                    if (!this._findKnownEvent(repostTarget.id)) this.storeReferencedEvent(repostTarget);
                    this.renderEvent(repostEvent);
                }

                if (!repostEvent || this.client.repostedEventIds.has(this.client.actionKey(repostTarget.id))) {
                    this._completeNoteAction(repostTarget.id, "repost");
                }
            } catch (err) {
                button.disabled = false;
                alert(err.message);
            }
        };
        
        const insertBefore = [...view.querySelectorAll(".note")].find((node) =>
            this._compareEvents({
                created_at: Number(node.dataset.createdAt || 0),
                id: node.dataset.id,
            }, ev) > 0
        );

        if (insertBefore) {
            view.insertBefore(el, insertBefore);
        } else {
            view.appendChild(el);
        }
        if (view === this.dom.timeline) this._syncHomeLoader();
    }

    _enableNoteThreadTap(card, threadTarget) {
        if (!threadTarget) return;

        const opener = card.querySelector(".note-thread-trigger");
        card.classList.add("note-opens-thread");
        card.addEventListener("click", (event) => {
            if (event.defaultPrevented) return;
            const control = event.target.closest?.("button, a, .pubkey");
            if (control && control !== opener) return;

            if (event.detail > 0) {
                const selection = card.ownerDocument.getSelection();
                if (selection && !selection.isCollapsed &&
                    (card.contains(selection.anchorNode) || card.contains(selection.focusNode))) return;
            }

            this.showThread(threadTarget);
        });
    }

    _renderNoteAction(action, isComplete = false) {
        const labels = NOTE_ACTION_LABELS[action];
        const label = isComplete ? labels.completed : labels.label;
        return `<button class="btn-${action}" type="button" aria-label="${label}" title="${label}" ${isComplete ? "data-complete disabled" : ""}>
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="#note-icon-${action}"></use></svg>
        </button>`;
    }

    _completeNoteAction(eventId, action) {
        const label = NOTE_ACTION_LABELS[action].completed;
        const selector = `[data-target-id="${CSS.escape(eventId)}"] .btn-${action}`;
        for (const view of [this.dom.timeline, this.dom.profileTimeline]) {
            for (const button of view?.querySelectorAll(selector) ?? []) {
                button.disabled = Boolean(this.client.viewer.pubkey);
                button.dataset.complete = "";
                button.setAttribute("aria-label", label);
                button.title = label;
            }
        }
    }

    _insertQuoteReference(event) {
        const input = this.dom.inputs.compose;
        if (!input || !event?.id) return;

        const nevent = EventReference.toNevent(event);
        if (!nevent) return;
        const reference = `nostr:${nevent}`;
        const separator = input.value.trim() ? "\n" : "";

        input.value = `${input.value}${separator}${reference}`;
        input.focus();
        input.dispatchEvent(new Event("input", { bubbles: true }));
    }

    _setReplyTarget(event) {
        if (event?.kind !== NOSTR_KINDS.TEXT || !event.id) return;

        this.replyTarget = event;
        const profile = this.profiles.getProfile(event.pubkey ?? "");
        if (this.dom.inputs.compose) {
            this.dom.inputs.compose.placeholder = `返答先: ${profile.displayName}`;
            this.dom.inputs.compose.focus();
        }
        if (this.dom.buttons.publish) {
            this.dom.buttons.publish.textContent = "返答";
        }
    }

    _clearReplyTarget() {
        this.replyTarget = null;
        if (this.dom.inputs.compose) {
            this.dom.inputs.compose.placeholder = this.defaultComposePlaceholder;
        }
        if (this.dom.buttons.publish) {
            this.dom.buttons.publish.textContent = "投稿";
        }
    }

    _findKnownEvent(id) {
        if (!id) return null;
        return this.events.find((event) => event.id === id) ?? this.referencedEvents.get(id) ??
            this.batchEvents?.get(id) ?? null;
    }

    _getAllKnownEvents() {
        const byId = new Map();
        this.events.forEach((event) => byId.set(event.id, event));
        this.referencedEvents.forEach((event, id) => byId.set(id, event));
        return [...byId.values()];
    }

    _isEventInThread(event, rootId) {
        if (!event?.id || !rootId) return false;
        if (event.id === rootId) return true;

        const rootRef = EventReference.getReplyRoot(event);
        if (rootRef?.id === rootId) {
            return true;
        }

        return EventReference.hasEventReference(
            event,
            rootId
        );
    }

    _getVisibleContentLength(text) {
        return EventReference.stripFromText(text).length;
    }

    _getRepostTarget(event) {
        const known = this._findKnownEvent(EventReference.getRepostTargetId(event));
        return this.client.getRepostTarget(event, known);
    }

    _getEmbeddedEvent(event, ref = EventReference.getQuoteReferences(event, 1)[0]) {
        const embedded = event.kind === NOSTR_KINDS.REPOST
            ? this._getRepostTarget(event)
            : this._findKnownEvent(ref?.id);
        return embedded && !this._shouldHideEvent(embedded, true) ? embedded : null;
    }

    _renderNoteBody(event, target) {
        const missing = new Set();
        const html = this._formatNoteBody(event, target, missing);
        if (missing.size) this.client.requestEvents([...missing]);
        return html;
    }

    _formatNoteBody(event, target, missing) {
        const isRepost = event.kind === NOSTR_KINDS.REPOST;
        const placeholder = (id) => {
            missing.add(id);
            return this._referencePlaceholder(id);
        };
        const reply = EventReference.getReplyParent(event);
        const root = EventReference.getReplyRoot(event);
        for (const ref of [reply, root]) {
            if (ref && !this._findKnownEvent(ref.id)) missing.add(ref.id);
        }

        // A repost is transparent here. Expand only the text note's direct quotes.
        const refs = target ? EventReference.getQuoteReferences(target) : [];
        const ids = new Set(refs.map((ref) => ref.id));
        const quotes = refs.map((ref) => {
            const quoted = this._getEmbeddedEvent(target, ref);
            if (!quoted) {
                return this._findKnownEvent(ref.id) ? "" : placeholder(ref.id);
            }
            if (quoted.kind !== NOSTR_KINDS.REPOST) return this._renderEmbeddedEvent(quoted);
            const original = this._getRepostTarget(quoted);
            return original ? this._renderEmbeddedEvent(original) :
                placeholder(EventReference.getRepostTargetId(quoted));
        }).join("");

        let original = "";
        if (isRepost) {
            original = target ? this._renderEmbeddedEvent(target, ids) :
                placeholder(EventReference.getRepostTargetId(event));
        }
        const replyHtml = reply ? this._renderReplyContext(this._findKnownEvent(reply.id), reply) : "";
        const text = isRepost ? "再投稿" :
            this._formatContent(ids.size ? EventReference.stripFromText(event.content, ids) : event.content);
        const body = target
            ? `<button class="content note-thread-trigger" type="button" title="会話を表示">${text}</button>`
            : `<div class="content">${text}</div>`;
        if (!replyHtml && !original && !quotes) return body;
        return `<div class="note-reading">${replyHtml}${body}${original}${quotes}</div>`;
    }

    _referencePlaceholder(id) {
        return `<div class="embedded-note reference-status" data-reference-id="${this._escape(id)}">${UI_STRINGS.REFERENCE_LOADING}</div>`;
    }

    _renderReplyContext(event, ref) {
        if (!ref?.id) return "";
        if (!event) return this._referencePlaceholder(ref.id);
        if (this._shouldHideEvent(event)) return "";

        return `
            <div class="reply-context">
                <span>返信先</span>
                ${this._renderEmbeddedEvent(event)}
            </div>
        `;
    }

    _renderEmbeddedEvent(event, expandedIds = null) {
        const profile = this.profiles.getProfile(event.pubkey ?? "");
        let text = event.kind === NOSTR_KINDS.REPOST ? "再投稿" : event.content;
        if (expandedIds) text = EventReference.stripFromText(text, expandedIds);
        if (!expandedIds && text.length > CONFIG.MAX_POST_LENGTH) {
            // Keep the signed text intact and never split a UTF-16 surrogate pair.
            text = text.slice(0, CONFIG.MAX_POST_LENGTH).replace(/[\uD800-\uDBFF]$/, "") + "…";
        }
        return `
            <div class="embedded-note" data-embedded-id="${this._escape(event.id ?? "")}">
                <div class="embedded-content">${this._formatContent(text)}</div>
                <div class="embedded-meta">
                    <span>${this._escape(profile.displayName)}</span>
                    <span>${this._escape(this._formatTimestamp(event.created_at))}</span>
                </div>
            </div>
        `;
    }

    showThread(event) {
        if (event?.kind !== NOSTR_KINDS.TEXT) return;

        const rootRef =
            EventReference.getReplyRoot(event) ??
            EventReference.fromEvent(event);

        if (!rootRef?.id || this.threadRootId === rootRef.id) return;

        if (this.profileOnlyIds.has(event.id) || !this._findKnownEvent(event.id)) this.storeReferencedEvent(event);

        this.threadRootId = rootRef.id;
        this.profilePubkey = null;
        this._trimStoredEvents();

        this.client.stopProfileNotes();
        this.client.requestEvents([rootRef.id], { priority: true });
        this.client.requestThread(rootRef.id);

        this.dom.profilePage.hidden = true;
        this.dom.profilePage.setAttribute(
            "aria-hidden",
            "true"
        );

        this.dom.timeline.style.display = "flex";
        this.refreshProfilePicture();
        this.rerenderTimelines();
    }

    showProfile(pubkey) {
        if (!pubkey) return;

        const nextHash = `#profile/${encodeURIComponent(pubkey)}`;
        if (window.location.hash !== nextHash) {
            window.location.hash = nextHash;
            return;
        }

        this.updateProfile(pubkey);
    }

    updateProfile(pubkey) {
        if (!pubkey) return;
        pubkey = NostrCodec.normalizePubkey(pubkey);

        this.threadRootId = null;
        if (pubkey !== this.profilePubkey) {
            this.profilePubkey = null;
            this._trimStoredEvents();
        }
        this.profilePubkey = pubkey;
        this._syncHomeLoader();
        this.client.requestProfiles([pubkey], { priority: true });
        this.client.requestProfileNotes(pubkey);

        this.dom.timeline.style.display = "none";
        this.dom.profilePage.hidden = false;
        this.dom.profilePage.setAttribute("aria-hidden", "false");

        this._renderProfileDetails(pubkey);
        const visibleEvents = this.events.filter((event) =>
            event.pubkey === pubkey && !this._shouldHideEvent(event)
        );
        this._renderProfileTimeline(visibleEvents, { openAtLatest: true });
    }

    _renderProfileDetails(pubkey) {
        const profile = this.profiles.getProfile(pubkey);
        const fields = this.dom.profile;
        fields.name.textContent = shortProfileName(profile.displayName || "");
        fields.name.title = profile.displayName || "";
        fields.identifier.textContent = profile.nip05 || "";
        fields.nip05.hidden = !profile.nip05;
        fields.lud16.textContent = profile.lud16 || "";
        fields.lightning.hidden = !profile.lud16;
        if (profile.lud16) fields.wallet.href = `lightning:${profile.lud16}`;
        else fields.wallet.removeAttribute("href");
        fields.bio.textContent = profile.about || "";
        this.refreshProfilePicture();
    }

    refreshProfilePicture() {
        const icon = this.dom.profile?.icon;
        const fallback = this.dom.profile?.iconFallback;
        if (!icon || !fallback) return;

        const profile = this.profilePubkey ? this.profiles.getProfile(this.profilePubkey) : null;
        const url = profile && this.storage.getLoadExternalProfileImages() ?
            normalizeProfilePictureUrl(profile.picture) : "";
        if (this.profilePubkey && this.iconPubkey !== this.profilePubkey) {
            const developer = this.profilePubkey === DEVELOPER_PUBKEY;
            fallback.innerHTML = developer
                ? '<img src="icons/favicon-256x256.png" alt="" draggable="false">'
                : profileIconSvg(this.profilePubkey);
            fallback.title = fallback.ariaLabel = developer ? "野雨の開発者の公開鍵をコピー" : "公開鍵をコピー";
            this.iconPubkey = this.profilePubkey;
        }
        const current = icon.getAttribute("src");
        if (url && current === url) return;

        icon.onload = null;
        icon.onerror = null;
        icon.removeAttribute("src");
        icon.hidden = true;
        fallback.hidden = false;
        if (!url) return;

        icon.referrerPolicy = "no-referrer";
        icon.onload = () => {
            if (icon.getAttribute("src") !== url) return;
            icon.hidden = false;
            fallback.hidden = true;
        };
        icon.onerror = () => {
            if (icon.getAttribute("src") !== url) return;
            icon.hidden = true;
            fallback.hidden = false;
        };
        icon.src = url;
    }

    showTimeline() {
        this.client.stopProfileNotes();
        this.profilePubkey = null;
        this._trimStoredEvents();
        this.threadRootId = null;
        this.dom.profilePage.hidden = true;
        this.dom.profilePage.setAttribute("aria-hidden", "true");
        this.dom.timeline.style.display = "flex";
        this.refreshProfilePicture();
        this.rerenderTimelines();
        this._scrollTimelineToLatest();

        if (window.location.hash) {
            history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
        }
    }

    refreshProfileData(pubkey) {
        if (!pubkey) return;

        const profile = this.profiles.getProfile(pubkey);
        document.querySelectorAll(`.note[data-pubkey="${CSS.escape(pubkey)}"]`).forEach((note) => {
            const author = note.querySelector(".author-link");
            if (author) author.textContent = profile.displayName || "";
        });

        if (this.profilePubkey === pubkey) {
            this._renderProfileDetails(pubkey);
        }
    }

    _syncRoute() {
        const match = window.location.hash.match(/^#profile\/(.+)$/);
        if (!match) {
            this.showTimeline();
            return;
        }

        try {
            this.updateProfile(decodeURIComponent(match[1]));
        } catch {
            this.showTimeline();
        }
    }

    _formatTimestamp(timestamp) {
        return new Date(timestamp * 1000).toLocaleString("ja-JP");
    }

    _formatNpub(pubkey) {
        try {
            return NostrCodec.formatShortNpub(pubkey);
        } catch {
            const value = String(pubkey ?? "");
            return {
                npub: value,
                short: value ? `${value.slice(0, 6)}...${value.slice(-6)}` : "",
            };
        }
    }

    async _copyNpub(pubkey) {
        try {
            const { npub } = this._formatNpub(pubkey);
            if (!npub) throw new Error("Missing npub.");
            await navigator.clipboard.writeText(npub);
            alert(UI_STRINGS.COPY_NPUB_SUCCESS);
        } catch {
            alert(UI_STRINGS.COPY_NPUB_FAILED);
        }
    }

    _escape(str) {
        if (typeof str !== "string") return "";
        return str.replace(/[&<>"']/g, (char) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            "\"": "&quot;",
            "'": "&#39;",
        }[char]));
    }

    _formatContent(text) {
        const safe = this._escape(text);

        return safe
            .replace(
                /▽[ \u3000]*地震情報|◤◢◤[ \u3000]+緊急地震速報/g,
                '<span class="alert-eew">$&</span>'
            )
            .replace(/\n/g, "<br>");
    }
}
