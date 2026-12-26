import { EventValidator, NostrClient, ProfileStore, StorageManager } from "./nostr-core.js";
import { UIManager } from "./ui.js";

window.addEventListener("DOMContentLoaded", async () => {
    // ステップ1：StorageManager を初期化
    const storage = new StorageManager(localStorage);  // テスト可能性向上

    // ステップ2：各コンポーネントを初期化
    const validator = new EventValidator(storage);
    const client = new NostrClient(storage, validator);
    const profiles = new ProfileStore();
    const ui = new UIManager(client, storage, profiles);

    // ステップ3：UI を初期化
    ui.init();

    // ステップ4：コールバック設定
    client.onEventCallback = (event) => {
        client.requestProfiles([event.pubkey]);
        ui.bufferEvent(event);
    };

    client.onProfileEventCallback = (event) => {
        ui.bufferEvent(event, { profile: true });
    };
    
    client.onReferencedEventCallback = (event) => {
        ui.storeReferencedEvent(event);
    }; 
    
    client.onReferencesSettled = () => ui.bufferReferenceStatus();

    client.onMetadataCallback = (event) => {
        const profile = profiles.upsertMetadata(event);
        if (profile) ui.bufferProfileRefresh(profile.pubkey);
    };
    
    client.onStatusCallback = () => {
        ui.settingsHandler.updateRelayList();
        ui.bufferReferenceStatus();
    };

    client.onHomeReset = (hasReader) => ui.resetHome(hasReader);
    client.onHomeLoading = (loading) => ui.setHomeLoading(loading);
    let appliedMutes = null;
    client.onListStatus = () => {
        ui.settingsHandler.syncViewer();
        if (appliedMutes !== validator.publicMutes) {
            appliedMutes = validator.publicMutes;
            ui.rerenderTimelines({ preserveScroll: true });
        }
    };

    client.onAccountChange = () => ui.rerenderTimelines({ preserveScroll: true });
    window.addEventListener("storage", ({ key, storageArea }) => {
        if (storageArea !== localStorage) return;
        ui.settingsHandler.applyStorageChange(key);
    });

    // ステップ5：Nostr 通信開始
    client.connect();
    client.startSubscriptions();

    // ステップ6：初期スクロール位置設定
    setTimeout(() => {
        if (ui.profilePubkey) return;
        const timeline = ui.dom.timeline;
        if (timeline) {
            timeline.scrollLeft = timeline.scrollWidth - timeline.clientWidth;
        }
    }, 500);
});

