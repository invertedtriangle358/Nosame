import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { NostrCodec } from "../nostr-codec.js";
import { KASUMI_COLORS } from "../kasumi-colors.js";
import { profileIconSvg } from "../profile-icon.js";
import { ProfileStore } from "../nostr-stores.js";
import { UIManager } from "../ui.js";

const keyFor = (n) => createHash("sha256").update(String(n)).digest("hex");

test("icons survive normalization, cache turnover and a fresh module", async () => {
    const key = keyFor(7);
    const icon = profileIconSvg(key);
    assert.equal(profileIconSvg(" " + key.toUpperCase() + " "), icon);
    assert.equal(profileIconSvg(NostrCodec.toNpub(key)), icon);
    assert.throws(() => profileIconSvg('"><script>'));
    assert.throws(() => profileIconSvg("nsec1invalid"));
    for (let i = 100; i < 300; i++) profileIconSvg(keyFor(i));
    assert.equal(profileIconSvg(key), icon);
    const fresh = await import("../profile-icon.js?fresh");
    assert.equal(fresh.profileIconSvg(key), icon);
});

test("the three silhouettes share their geometry with their reflections, independently of rain", () => {
    const paths = new Set();
    for (let i = 0; i < 3; i++) {
        const key = (flip, rain) => ("000" + i + "0" + flip + rain).padEnd(64, "0");
        const icon = profileIconSvg(key(0, "00"));
        const mirror = profileIconSvg(key(1, "00"));
        const extraRain = profileIconSvg(key(0, "ff"));
        const path = (svg) => svg.match(/<path fill="#[a-f0-9]{6}" d="([^"]+)"/)[1];
        paths.add(path(icon));
        assert.equal(mirror.replace(' transform="translate(300 0) scale(-1 1)"', ""), icon);
        assert.notEqual(mirror, icon);
        assert.equal(path(extraRain), path(icon));
        assert.notEqual(extraRain, icon);
        assert.equal(path(icon).split("M").length - 1, i === 2 ? 2 : 1);
        assert.match(icon, /clip-path="url\(#kasumi-disc\)"/);
        assert.doesNotMatch(icon, /<image|href=|opacity|gradient|filter=/i);
    }
    assert.equal(paths.size, 3);
});

function luminance(hex) {
    const channels = hex.slice(1).match(/../g).map((v) => Number("0x" + v) / 255);
    return channels.reduce((sum, value, i) => sum + [0.2126, 0.7152, 0.0722][i] *
        (value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)), 0);
}

test("the static palette preserves 273 named swatches and every background supports 3:1 contrast", () => {
    assert.equal(KASUMI_COLORS.length, 273);
    assert.equal(KASUMI_COLORS[0], "#8b968d");
    assert.equal(KASUMI_COLORS.at(-1), "#16160e");
    assert.equal(KASUMI_COLORS.filter((hex) => hex === "#2b2b2b").length, 1);
    assert.equal(new Set(KASUMI_COLORS).size, 271);
    const backgrounds = new Set();
    for (let i = 0; i < 3000; i++) {
        const svg = profileIconSvg(keyFor(i));
        const [background, foreground, rain, rim] = svg.match(/#[a-f0-9]{6}/g);
        assert.equal(foreground, rain);
        assert.equal(foreground, rim);
        assert.ok(KASUMI_COLORS.includes(foreground));
        assert.notEqual(background, foreground);
        backgrounds.add(background);
        const [dark, light] = [background, foreground].map(luminance).sort((a, b) => a - b);
        assert.ok((light + 0.05) / (dark + 0.05) >= 3);
    }
    assert.deepEqual(backgrounds, new Set(KASUMI_COLORS));
});

test("profile refreshes reuse the SVG and late image callbacks cannot replace another profile", () => {
    let enabled = false;
    let picture = "https://images.invalid/one.jpg";
    let renders = 0;
    const requests = [];
    const icon = {
        getAttribute() { return this.url; },
        removeAttribute() { this.url = null; },
        set src(value) { this.url = value; requests.push(value); },
    };
    const iconFallback = {
        set innerHTML(value) { this.svg = value; renders++; },
    };
    const ui = new UIManager({}, { getLoadExternalProfileImages: () => enabled },
        { getProfile: () => ({ picture }) });
    ui.dom.profile = { icon, iconFallback };
    ui.profilePubkey = keyFor(1);
    ui.refreshProfilePicture();
    ui.refreshProfilePicture();
    assert.equal(renders, 1);
    assert.deepEqual(requests, []);
    assert.equal(iconFallback.svg, profileIconSvg(keyFor(1)));
    enabled = true;
    ui.refreshProfilePicture();
    const oldLoad = icon.onload;
    ui.profilePubkey = keyFor(2);
    picture = "";
    ui.refreshProfilePicture();
    oldLoad();
    assert.equal(icon.hidden, true);
    assert.equal(iconFallback.hidden, false);
    assert.equal(iconFallback.svg, profileIconSvg(keyFor(2)));
    picture = "https://images.invalid/two.jpg";
    ui.refreshProfilePicture();
    icon.onerror();
    assert.equal(iconFallback.hidden, false);
    assert.equal(iconFallback.svg, profileIconSvg(keyFor(2)));
    assert.equal(renders, 2);
    assert.equal(requests.length, 2);
});

test("only the developer key uses the local 256px favicon as the profile fallback", () => {
    const developer = NostrCodec.fromNpub("npub10hqkwugj7p027j250qr9gwcuqpkwxftj0rjjk8y6hlmryu8dwp8s2runf2");
    const picture = "https://images.invalid/avatar.png";
    let enabled = false;
    const icon = {
        getAttribute() { return this.src; },
        removeAttribute() { delete this.src; },
    };
    const iconFallback = {};
    const ui = new UIManager({}, { getLoadExternalProfileImages: () => enabled },
        { getProfile: () => ({ picture, displayName: "野雨の開発者" }) });
    ui.dom.profile = { icon, iconFallback };
    ui.profilePubkey = developer;
    ui.refreshProfilePicture();
    assert.equal(icon.src, undefined);
    assert.match(iconFallback.innerHTML, /src="icons\/favicon-256x256\.png"/);
    assert.match(iconFallback.ariaLabel, /開発者/);
    assert.equal(iconFallback.hidden, false);

    enabled = true;
    ui.refreshProfilePicture();
    assert.equal(icon.src, picture);
    icon.onload();
    assert.equal(icon.hidden, false);
    assert.equal(iconFallback.hidden, true);
    icon.onerror();
    assert.equal(iconFallback.hidden, false);
    assert.match(iconFallback.innerHTML, /src="icons\/favicon-256x256\.png"/);

    enabled = false;
    ui.profilePubkey = developer.slice(0, -1) + "0";
    ui.refreshProfilePicture();
    assert.equal(iconFallback.innerHTML, profileIconSvg(ui.profilePubkey));
    assert.equal(iconFallback.ariaLabel, "公開鍵をコピー");
});

test("profile details clear missing or malformed addresses on refresh", () => {
    const profiles = new ProfileStore();
    const ui = new UIManager({}, {}, profiles);
    const fields = { name: {}, bio: {}, nip05: {}, identifier: {}, lightning: {}, wallet: { removeAttribute(key) { delete this[key]; } }, lud16: {} };
    ui.dom.profile = fields;
    const pubkey = keyFor(1);
    const name = "雨上がりの散歩道と猫";
    profiles.upsertMetadata({ pubkey, kind: 0, created_at: 1, content: JSON.stringify({
        name, nip05: " ame@example.com ", lud16: "rain@wallet.example",
    }) });
    ui._renderProfileDetails(pubkey);
    assert.equal(fields.name.textContent, name);
    assert.equal(fields.name.title, name);
    assert.equal(fields.identifier.textContent, "ame@example.com");
    assert.equal(fields.lud16.textContent, "rain@wallet.example");
    assert.equal(fields.nip05.hidden, false);
    assert.equal(fields.lightning.hidden, false);
    assert.equal(fields.wallet.href, "lightning:rain@wallet.example");

    const other = keyFor(2);
    const invalid = [undefined, ["ame@example.com"], "a@example.com\nother", "x".repeat(256) + "@example.com"];
    for (const [index, address] of invalid.entries()) {
        profiles.upsertMetadata({ pubkey: other, kind: 0, created_at: index + 1,
            content: JSON.stringify({ name: "雪", nip05: address, lud16: address }) });
        ui._renderProfileDetails(other);
        assert.equal(fields.name.textContent, "雪");
        assert.equal(fields.identifier.textContent, "");
        assert.equal(fields.lud16.textContent, "");
        assert.equal(fields.nip05.hidden, true);
        assert.equal(fields.lightning.hidden, true);
        assert.equal(fields.wallet.href, undefined);
    }
});

test("profile names show up to twelve graphemes without splitting emoji or combining marks", () => {
    const profile = {};
    const ui = new UIManager({}, {}, { getProfile: () => profile });
    ui.dom.profile = { name: {}, bio: {}, nip05: {}, identifier: {}, lightning: {}, wallet: { removeAttribute(key) { delete this[key]; } }, lud16: {} };
    for (const [name, expected] of [
        ["雪猫", "雪猫"],
        ["しおん・ドーシー", "しおん・ドーシー"],
        ["12345678901👩‍💻続き", "12345678901👩‍💻"],
        ["12345678901へ\u309a続き", "12345678901へ\u309a"],
        ["雨\r\n晴\u2028雪", "雨 晴 雪"],
        ["雨上がりの散歩道と黒い猫", "雨上がりの散歩道と黒い猫"],
        ["雨上がりの散歩道と黒い猫たち", "雨上がりの散歩道と黒い猫"],
        ["W".repeat(128), "W".repeat(12)],
    ]) {
        profile.displayName = name;
        ui._renderProfileDetails(keyFor(1));
        assert.equal(ui.dom.profile.name.textContent, expected);
        assert.equal(ui.dom.profile.name.title, name);
    }
});

test("NIP-05 root identifiers display as domains without relaxing Lightning address checks", () => {
    const store = new ProfileStore();
    const domain = "invertedtriangle358.github.io";
    for (const [index, [value, expected]] of [
        [domain, domain], [" _@" + domain + " ", domain], ["ame@example.org", "ame@example.org"],
        ["https://example.org", ""], ["@example.org", ""], ["a@@example.org", ""],
        ["example..org", ""], ["-bad.example", ""], ["localhost", ""],
    ].entries()) {
        const profile = store.upsertMetadata({ pubkey: keyFor(1), kind: 0, created_at: index,
            content: JSON.stringify({ nip05: value, lud16: domain }) });
        assert.equal(profile.nip05, expected);
        assert.equal(profile.lud16, "");
    }
});
