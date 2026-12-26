import { CONFIG, NOSTR_KINDS } from "./config.js";
import { EventReference } from "./event-reference.js";
import { verifyEvent } from "nostr-tools/pure";

const encoder = new TextEncoder();
const hex64 = /^[0-9a-f]{64}$/;
const hex128 = /^[0-9a-f]{128}$/;

export function isList(kind) {
    return kind === NOSTR_KINDS.FOLLOWS || kind === NOSTR_KINDS.MUTE_LIST || kind === NOSTR_KINDS.RELAY_LIST;
}

// Called only for an authenticated, matching replaceable event. Never read relay hints or content.
export function extractPublicList({ kind, tags }) {
    const pubkeys = new Set();
    const words = new Set();
    for (const [name, value] of tags) {
        if (name === "p" && hex64.test(value)) pubkeys.add(value);
        if (kind === NOSTR_KINDS.MUTE_LIST && name === "word" && value?.trim()) {
            words.add(value.trim().toLowerCase());
        }
        if (pubkeys.size > CONFIG.MAX_LIST_PUBKEYS || words.size > CONFIG.MAX_PUBLIC_MUTE_WORDS) {
            return null;
        }
    }
    return { pubkeys, words };
}

export class EventValidator {
    constructor(storage, { now = Date.now } = {}) {
        this.storage = storage;
        this.now = now;
        this.verifiedEvents = new Map();
        this.publicMutes = null;
    }

    isKindValid(kind) {
        return Number.isInteger(kind) && kind >= 0 && kind <= 65535;
    }

    isContentSizeAllowed(content, limit = CONFIG.MAX_EVENT_CONTENT_BYTES) {
        return typeof content === "string" && content.length <= limit &&
            encoder.encode(content).byteLength <= limit;
    }

    isEventContentSizeAllowed(event) {
        if (isList(event?.kind)) return this.isContentSizeAllowed(event.content, CONFIG.MAX_LIST_CONTENT_BYTES);
        const limit = event?.kind === NOSTR_KINDS.METADATA
            ? CONFIG.MAX_METADATA_CONTENT_BYTES
            : CONFIG.MAX_EVENT_CONTENT_BYTES;
        return this.isContentSizeAllowed(event?.content, limit);
    }

    isUnsignedEventValid(event, onLimit) {
        if (!event || typeof event !== "object" || Array.isArray(event) ||
            typeof event.pubkey !== "string" || !hex64.test(event.pubkey) ||
            !this.isKindValid(event.kind) || !Number.isSafeInteger(event.created_at) ||
            event.created_at < 0 ||
            event.created_at > Math.floor(this.now() / 1000) + CONFIG.MAX_FUTURE_EVENT_SECONDS ||
            typeof event.content !== "string" || !Array.isArray(event.tags)) return false;

        const list = isList(event.kind);
        const tagLimit = list ? CONFIG.MAX_LIST_TAGS : CONFIG.MAX_EVENT_TAGS;
        const byteLimit = list ? CONFIG.MAX_LIST_TAG_BYTES : CONFIG.MAX_EVENT_TAG_BYTES;
        if (event.tags.length > tagLimit || !this.isEventContentSizeAllowed(event)) {
            onLimit?.();
            return false;
        }
        let tagBytes = 0;
        for (const tag of event.tags) {
            if (!Array.isArray(tag)) return false;
            if (tag.length > CONFIG.MAX_EVENT_TAG_VALUES) {
                onLimit?.();
                return false;
            }
            for (const value of tag) {
                if (typeof value !== "string") return false;
                const bytes = value.length > CONFIG.MAX_EVENT_TAG_VALUE_BYTES
                    ? value.length : encoder.encode(value).byteLength;
                tagBytes += bytes;
                if (bytes > CONFIG.MAX_EVENT_TAG_VALUE_BYTES || tagBytes > byteLimit) {
                    onLimit?.();
                    return false;
                }
            }
        }
        return true;
    }

    isEventShapeValid(event, onLimit) {
        return typeof event?.id === "string" && hex64.test(event.id) &&
            typeof event.sig === "string" && hex128.test(event.sig) &&
            this.isUnsignedEventValid(event, onLimit);
    }

    isEventAuthentic(event, { shapeChecked = false } = {}) {
        if (!shapeChecked && !this.isEventShapeValid(event)) return false;

        const { id, sig, pubkey, created_at, kind, tags, content } = event;
        // Do not retain list contents (which may include encrypted private tags) in the proof cache.
        const proof = isList(kind) ? null : JSON.stringify([sig, pubkey, created_at, kind, tags, content]);
        if (proof && this.verifiedEvents.get(id) === proof) return true;

        // verifyEvent checks both the ID and signature. Use a fresh wire object so no
        // library verification marker from the caller can bypass either check.
        if (!verifyEvent({ id, sig, pubkey, created_at, kind, tags, content })) return false;
        if (proof && proof.length <= CONFIG.MAX_VERIFIED_EVENT_CACHE_CHARS) {
            this.verifiedEvents.set(id, proof);
            if (this.verifiedEvents.size > CONFIG.MAX_VERIFIED_EVENTS) {
                this.verifiedEvents.delete(this.verifiedEvents.keys().next().value);
            }
        }
        return true;
    }

    isContentInvalid(text, { preview = false } = {}) {
        if (!text) return false;
        if (!this.isContentSizeAllowed(text)) return true;

        const visibleText = EventReference.stripFromText(text);
        if (!preview && visibleText.length > CONFIG.MAX_POST_LENGTH) return true;

        // Apply filters to the whole note, including text beyond the preview.
        const lower = visibleText.toLowerCase();
        return this.storage.getUserNgWords().some((ng) => lower.includes(ng.toLowerCase()));
    }

    isPubliclyMuted(event) {
        if (!this.publicMutes) return false;
        const { pubkeys, words } = this.publicMutes;
        if (pubkeys.has(event.pubkey)) return true;
        if (event.kind === NOSTR_KINDS.REPOST) {
            return event.tags.some(([name, key]) => name === "p" && pubkeys.has(key));
        }
        if (event.kind === NOSTR_KINDS.TEXT && words.size) {
            const text = EventReference.stripFromText(event.content).toLowerCase();
            for (const word of words) if (text.includes(word)) return true;
        }
        return false;
    }

    isPubkeyBlocked(pubkey) {
        if (!pubkey) return false;
        return this.storage.getBlockedPubkeys().includes(pubkey.toLowerCase());
    }

    isContentWarning(event) {
        const tags = Array.isArray(event?.tags) ? event.tags : [];
        const hasContentWarningTag = tags.some((tag) =>
            Array.isArray(tag) &&
            tag.some((value) => String(value ?? "").toLowerCase() === "content-warning")
        );
        const hasNsfwTag = tags.some((tag) =>
            Array.isArray(tag) &&
            tag.some((value) => String(value ?? "").toLowerCase() === "nsfw")
        );
        const hasNsfwText = /(^|\s)#nsfw(\s|$)/i.test(String(event?.content ?? ""));

        return hasContentWarningTag || hasNsfwTag || hasNsfwText;
    }
}
