import { KASUMI_COLORS } from "./kasumi-colors.js";
import { NostrCodec } from "./nostr-codec.js";

// Each path is drawn once in a 300 × 300 disc. Rain strokes sit in the open
// areas of that silhouette, so mirroring the group preserves their spacing.
const patterns = [
    { // 01 二段霞
        path: "M300 71H168a25 25 0 0 0 0 50h6a12.5 12.5 0 0 1 0 25H0v50h222a25 25 0 0 0 0-50a12.5 12.5 0 0 1 0-25h78Z",
        rain: ["M83 67l-5 24", "M145 30l-4 18", "M109 99l-4 19", "M180 229l-6 29", "M118 217l-4 17", "M221 219l-4 18"],
    },
    { // 02 三段霞
        path: "M300 40H172a25 25 0 0 0 0 50h4a19 19 0 0 1 0 38H47a25 25 0 0 0 0 50a16 16 0 0 1 0 32H0v50h128a25 25 0 0 0 0-50h-7a16 16 0 0 1 0-32h133a25 25 0 0 0 0-50a19 19 0 0 1 0-38h46Z",
        rain: ["M89 54l-6 28", "M129 30l-4 19", "M119 86l-4 19", "M218 202l-6 28", "M180 241l-4 19", "M185 197l-3 14"],
    },
    { // 04 二つの霞
        path: "M300 50H162a25 25 0 0 0 0 50h23a12.5 12.5 0 0 1 0 25h-5a25 25 0 0 0 0 50h120v-50h-52a12.5 12.5 0 0 1 0-25h52Z " +
              "M0 125h112a25 25 0 0 1 0 50h-3a12.5 12.5 0 0 0 0 25h59a25 25 0 0 1 0 50H0v-50h44a12.5 12.5 0 0 0 0-25H0Z",
        rain: ["M89 49l-6 28", "M125 29l-3 14", "M113 85l-4 19", "M229 201l-6 28", "M197 248l-3 14", "M65 91l-3 14"],
    },
];

const cache = new Map();
const CACHE_LIMIT = 128;
const MIN_CONTRAST = 3;

function luminance(color) {
    const [r, g, b] = NostrCodec.hexToBytes(color.slice(1)).map((channel) => {
        const s = channel / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const brightness = KASUMI_COLORS.map(luminance);

// Fold a separate half of the remaining key into each palette index.
function colorIndex(bytes, count) {
    return bytes.reduce((index, byte) => (index * 257 + byte) % count, 0);
}

export function profileIconSvg(pubkey) {
    const key = NostrCodec.normalizePubkey(pubkey);
    if (cache.has(key)) return cache.get(key);

    // Separate key regions for shape, reflection, rain and the two colors.
    const bytes = NostrCodec.hexToBytes(key);
    const pattern = patterns[NostrCodec.bytesToNumber(bytes.slice(0, 2)) % patterns.length];
    const mirror = bytes[2] & 1;
    const rain = pattern.rain.filter((_, i) => i % 3 === 0 || (bytes[3] & (1 << i)));
    const background = colorIndex(bytes.slice(4, 18), KASUMI_COLORS.length);
    const base = brightness[background] + 0.05;
    const candidates = KASUMI_COLORS.filter((_, i) => {
        const other = brightness[i] + 0.05;
        return Math.max(base, other) / Math.min(base, other) >= MIN_CONTRAST;
    });
    const foreground = candidates[colorIndex(bytes.slice(18), candidates.length)];

    // Only the fixed paths and palette above enter the markup.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300" aria-hidden="true">
        <defs><clipPath id="kasumi-disc"><circle cx="150" cy="150" r="147"/></clipPath></defs>
        <circle cx="150" cy="150" r="147" fill="${KASUMI_COLORS[background]}"/>
        <g clip-path="url(#kasumi-disc)"${mirror ? ' transform="translate(300 0) scale(-1 1)"' : ""}>
            <path fill="${foreground}" d="${pattern.path}"/>
            <path fill="none" stroke="${foreground}" stroke-width="4" stroke-linecap="round" d="${rain.join(" ")}"/>
        </g>
        <circle cx="150" cy="150" r="147" fill="none" stroke="${foreground}" stroke-width="6"/>
    </svg>`;
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(key, svg);
    return svg;
}
