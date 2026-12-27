// These widgets register their own buttons. Only the About page imports them.
import "nostr-zap";
import "nostr-zap-view";
import { setupStellarTip } from "./stellar-tip.js";

const root = document.documentElement;
const themeButton = document.getElementById("theme");
const themeColor = document.querySelector('meta[name="theme-color"]');

function applyTheme(dark) {
    root.classList.toggle("dark", dark);
    themeButton.setAttribute("aria-label", dark ? "明色に切り替え" : "暗色に切り替え");
    themeColor.content = getComputedStyle(root).getPropertyValue("--bg").trim();
}

function syncTheme() {
    try {
        applyTheme(localStorage.getItem("darkMode") === "true");
    } catch {
        // Keep the current theme when browser storage is unavailable.
    }
}

syncTheme();
window.addEventListener("storage", ({ key }) => {
    if (key === "darkMode" || key === null) syncTheme();
});
themeButton.addEventListener("click", () => {
    const dark = !root.classList.contains("dark");
    applyTheme(dark);
    try {
        localStorage.setItem("darkMode", String(dark));
    } catch {
        // The toggle still works for this page.
    }
});

const dialog = document.getElementById("xlm");
setupStellarTip(dialog.querySelector(".xlm-box"));
document.getElementById("stellar").addEventListener("click", () => dialog.showModal());
document.getElementById("dismiss").addEventListener("click", () => dialog.close());
