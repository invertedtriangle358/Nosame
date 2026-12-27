import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);

test("favicon and manifest declare all eight icon sizes and remain same-origin", async () => {
    const html = await readFile(new URL("index.html", root), "utf8");
    assert.match(html, /manifest-src 'self';/);
    assert.match(html, /<link rel="icon" type="image\/x-icon" sizes="16x16 32x32 48x48" href="icons\/favicon\.ico"/);
    assert.match(html, /<link rel="icon" type="image\/png" sizes="32x32" href="icons\/favicon-32x32\.png"/);
    assert.match(html, /<link rel="icon" type="image\/png" sizes="96x96" href="icons\/favicon-96x96\.png"/);
    assert.match(html, /<link rel="icon" type="image\/svg\+xml" sizes="any" href="icons\/favicon\.svg"/);
    assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="icons\/apple-touch-icon\.png"/);
    assert.match(html, /<link rel="manifest" href="manifest\.json"/);
    const manifest = JSON.parse(await readFile(new URL("manifest.json", root), "utf8"));
    assert.equal(manifest.id, "./");
    assert.equal(manifest.start_url, "./");
    assert.equal(manifest.scope, "./");
    assert.equal(manifest.display, "standalone");
    assert.deepEqual(manifest.icons, [96, 192, 256, 512].map((size) => ({
        src: `icons/favicon-${size}x${size}.png`, sizes: `${size}x${size}`, type: "image/png",
        ...(size >= 192 ? { purpose: "any maskable" } : {}),
    })));
    const svg = await readFile(new URL("icons/favicon.svg", root), "utf8");
    assert.match(svg, /viewBox="0 0 512 512"/);
});

test("ICO contains 16, 32 and 48px; each PNG has the declared dimensions", async () => {
    const pngIcons = [
        ["icons/favicon-32x32.png", 32], ["icons/favicon-96x96.png", 96],
        ["icons/apple-touch-icon.png", 180], ["icons/favicon-192x192.png", 192],
        ["icons/favicon-256x256.png", 256], ["icons/favicon-512x512.png", 512],
    ];
    for (const [file, size] of pngIcons) {
        const png = await readFile(new URL(file, root));
        assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        assert.equal(png.readUInt32BE(16), size);
        assert.equal(png.readUInt32BE(20), size);
    }

    const ico = await readFile(new URL("icons/favicon.ico", root));
    assert.equal(ico.readUInt16LE(0), 0);
    assert.equal(ico.readUInt16LE(2), 1);
    assert.equal(ico.readUInt16LE(4), 3);
    const sizes = Array.from({ length: 3 }, (_, i) => [ico[6 + 16 * i], ico[7 + 16 * i]]);
    assert.deepEqual(sizes.sort((a, b) => a[0] - b[0]), [[16, 16], [32, 32], [48, 48]]);
});
