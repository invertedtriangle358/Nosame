import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);

test("V-01 V-06 build runs same-origin scripts and fonts with restrictive CSP", async () => {
    const html = await readFile(new URL("dist/index.html", root), "utf8");
    const js = await readFile(new URL("dist/main.js", root), "utf8");
    const css = await readFile(new URL("dist/style.css", root), "utf8");
    for (const [file, contents] of [["main.js", js], ["style.css", css]]) {
        const version = createHash("sha256").update(contents).digest("hex").slice(0, 16);
        assert.ok(html.includes(`"${file}?v=${version}"`));
    }
    assert.match(html, /<svg class="profile-check"/);
    assert.doesNotMatch(html, /id="copyLightning"/);
    assert.match(html, /http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self';/);
    assert.match(html, /manifest-src 'self';/);
    assert.match(html, /connect-src wss:; object-src 'none'; base-uri 'none'; form-action 'none'/);
    assert.match(html, /<meta name="referrer" content="no-referrer"/);
    assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|fonts\.(?:googleapis|gstatic)|<script[^>]*src="https?:/);
    assert.doesNotMatch(js, /esm\.sh|from\s*["']nostr-tools/);
    assert.match(css, /url\(["']?\.?\/?fonts\//);
    assert.doesNotMatch(css, /url\(["']?https?:/);
    for (const file of [
        "manifest.json", "icons/favicon.svg", "icons/favicon.ico", "icons/favicon-32x32.png",
        "icons/favicon-96x96.png", "icons/apple-touch-icon.png", "icons/favicon-192x192.png",
        "icons/favicon-256x256.png", "icons/favicon-512x512.png",
    ]) {
        assert.deepEqual(await readFile(new URL("dist/" + file, root)), await readFile(new URL(file, root)));
    }
    assert.match(html, /id="timelineLoader"[^>]*role="status" hidden/);
    assert.match(css, /prefers-reduced-motion/);
    const licenses = await readdir(new URL("dist/licenses/", root));
    assert.ok(licenses.some((file) => file.startsWith("nostr-tools@")));
    assert.ok(licenses.some((file) => file.startsWith("@fontsource-sawarabi-mincho@")));
});

test("the last settings link opens the self-contained About page under the Pages base path", async () => {
    const index = await readFile(new URL("dist/index.html", root), "utf8");
    assert.match(index, /<a [^>]*href="about\.html"[^>]*>\s*野雨について[\s\S]*?<\/a>\s*<\/div>\s*<\/aside>/);
    assert.doesNotMatch(index, /publicKeyStatus|about\.js|data-nzv-id/);
    const html = await readFile(new URL("dist/about.html", root), "utf8");
    const base = new URL("https://example.org/Nosame/about.html");
    assert.match(html, /script-src 'self';/);
    assert.doesNotMatch(html, /<script(?! type="module" src="about\.js\?v=)|unsafe-eval/);
    for (const file of ["about.js", "about.css"]) {
        const bytes = await readFile(new URL("dist/" + file, root));
        const version = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
        assert.ok(html.includes(`"${file}?v=${version}"`));
    }
    assert.equal(new URL(html.match(/class="brand" href="([^"]+)"/)[1], base).pathname, "/Nosame/");
    const author = html.match(/href="\.\/#profile\/(npub1[a-z0-9]+)"/)[1];
    assert.ok(html.includes(`data-npub="${author}"`));
    assert.ok(html.includes(`data-nzv-id="${author}"`));
    assert.match(html, /data-destination="GARNSNBFH3YJSYT2D3NKF2YIHW2UH4KYRUEUQYDOO4XBJOKYNFOF6LOI"/);
    const licenses = await readdir(new URL("dist/licenses/", root));
    for (const name of ["nostr-zap", "nostr-zap-view"]) {
        assert.ok(licenses.some((file) => file.startsWith(name + "@")));
    }
});

test("V-10 the Pages workflow pins actions and deploys only after verification", async () => {
    const workflow = await readFile(new URL(".github/workflows/static.yml", root), "utf8");
    for (const use of workflow.matchAll(/uses:\s+actions\/[\w-]+@(\S+)/g)) assert.match(use[1], /^[a-f0-9]{40}$/);
    assert.match(workflow, /npm ci[\s\S]*npm test[\s\S]*npm audit --audit-level=high[\s\S]*npm run build[\s\S]*npm run test:build[\s\S]*path: dist/);
    assert.match(workflow, /deploy:[\s\S]*needs: verify[\s\S]*pages: write[\s\S]*id-token: write/);
    const files = await readdir(new URL("dist/", root));
    assert.deepEqual(files.sort(), [
        "THIRD-PARTY-NOTICES.txt", "about.css", "about.html", "about.js", "fonts", "icons",
        "index.html", "licenses", "main.js", "manifest.json", "style.css",
    ]);
});
