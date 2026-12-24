import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { NostrCodec } from "../nostr-codec.js";
import { KASUMI_COLORS } from "../kasumi-colors.js";
import { profileIconSvg } from "../profile-icon.js";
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
    assert.match(iconFallback.innerHTML, /src="favicon-256x256\.png"/);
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
    assert.match(iconFallback.innerHTML, /src="favicon-256x256\.png"/);

    enabled = false;
    ui.profilePubkey = developer.slice(0, -1) + "0";
    ui.refreshProfilePicture();
    assert.equal(iconFallback.innerHTML, profileIconSvg(ui.profilePubkey));
    assert.equal(iconFallback.ariaLabel, "公開鍵をコピー");
});
