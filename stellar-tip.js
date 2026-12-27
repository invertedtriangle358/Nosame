// Adapted from XLM-tip-widget (MIT), see THIRD-PARTY-NOTICES.txt.
import qrcode from "qrcode-generator";

export function setupStellarTip(box) {
    const STROOP = 10000000n;
    const MAX = 100000n * STROOP;
    const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const AMOUNT_ERROR = "0.0000001〜100000 XLM の範囲で、カンマを使わずに入力してください。";

    const amountInput = box.querySelector(".xlm-amount");
    const wallet = box.querySelector(".xlm-wallet");
    const qrButton = box.querySelector(".xlm-btn");
    const summary = box.querySelector(".xlm-summary");
    const canvas = box.querySelector(".xlm-qr");
    const message = box.querySelector(".xlm-msg");

    amountInput.addEventListener("input", clearPayment);
    amountInput.form?.addEventListener("reset", clearPayment);
    wallet.addEventListener("click", () => preparePayment(true));
    qrButton.addEventListener("click", () => preparePayment(false));

    function clearPayment() {
        canvas.hidden = true;
        summary.hidden = true;
        summary.textContent = "";
        message.textContent = "";
    }

    function preparePayment(openWallet) {
        clearPayment();

        try {
            const amount = normalizeAmount(amountInput.value);
            const destination = (box.dataset.destination || "").trim();
            if (!isValidDestination(destination)) {
                throw new Error("Stellarの受取アドレスが無効です。");
            }
            const memo = box.dataset.memo || "";
            if (new TextEncoder().encode(memo).length > 28) {
                throw new Error("メモはUTF-8で28バイト以内にしてください。");
            }

            const params = new URLSearchParams({ destination, amount });
            if (memo) {
                params.set("memo", memo);
                params.set("memo_type", "MEMO_TEXT");
            }
            const uri = "web+stellar:pay?" + params.toString().replace(/\+/g, "%20");

            if (!openWallet) drawQrCode(uri);
            summary.textContent = `${amount} XLM to ${destination}${memo ? ` · Memo: ${memo}` : ""}`;
            summary.hidden = false;
            if (openWallet) {
                window.location.href = uri;
            } else {
                canvas.hidden = false;
            }
        } catch (error) {
            message.textContent = error.message;
        }
    }

    function normalizeAmount(input) {
        const value = input.trim();
        if (!/^\d+(\.\d{1,7})?$/.test(value)) throw new Error(AMOUNT_ERROR);
        const [whole, fraction = ""] = value.split(".");
        const digits = whole.replace(/^0+(?=\d)/, "");
        if (digits.length > 6) throw new Error(AMOUNT_ERROR);

        const stroops = BigInt(digits) * STROOP + BigInt(fraction.padEnd(7, "0"));
        if (stroops < 1n || stroops > MAX) throw new Error(AMOUNT_ERROR);
        const decimal = fraction.replace(/0+$/, "");
        return decimal ? `${digits}.${decimal}` : digits;
    }

    function isValidDestination(address) {
        if (!/^G[A-Z2-7]{55}$/.test(address)) return false;

        const bytes = new Uint8Array(35);
        let buffer = 0;
        let bits = 0;
        let index = 0;
        for (const character of address) {
            buffer = (buffer << 5) | BASE32.indexOf(character);
            bits += 5;
            if (bits >= 8) {
                bits -= 8;
                bytes[index++] = (buffer >>> bits) & 0xff;
            }
        }

        // StrKey stores CRC16-XMODEM in little-endian order, after the version and public key.
        if (bytes[0] !== 6 << 3) return false;
        let checksum = 0;
        for (const byte of bytes.subarray(0, 33)) {
            checksum ^= byte << 8;
            for (let bit = 0; bit < 8; bit++) {
                const polynomial = checksum & 0x8000 ? 0x1021 : 0;
                checksum = ((checksum << 1) ^ polynomial) & 0xffff;
            }
        }
        return checksum === (bytes[33] | (bytes[34] << 8));
    }

    function drawQrCode(uri) {
        const context = canvas.getContext("2d");
        if (!context)
            throw new Error("QRコードを表示できません。「Stellarウォレットを開く」をお試しください。");

        const qr = qrcode(0, "M");
        qr.addData(uri);
        qr.make();
        const modules = qr.getModuleCount() + 8; // Four white modules on each side.
        const scale = Math.floor(264 / modules);
        canvas.width = canvas.height = modules * scale;
        context.fillStyle = "#fff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.translate(4 * scale, 4 * scale);
        qr.renderTo2dContext(context, scale);
    }
}
