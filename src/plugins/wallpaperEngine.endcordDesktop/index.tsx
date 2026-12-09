/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { definePluginSettings } from "@api/Settings";
import { EndcordModal } from "@components/EndcordModal";
import { RenderModalProps } from "@endcord/discord-types";
import { classNameFactory } from "@utils/css";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { Button, Forms, openModal, React, showToast, TextInput, Toasts, useEffect, useState } from "@webpack/common";

import type { FolderInfo, WallpaperInfo } from "./native";

const Native = EndcordNative.pluginHelpers.WallpaperEngine as PluginNative<typeof import("./native")>;

const cl = classNameFactory("vc-wpe-");
const CONTAINER_ID = "vc-wpe-container";

// #region Settings

const settings = definePluginSettings({
    wallpaper: {
        type: OptionType.STRING,
        description: "The chosen wallpaper",
        default: "",
        hidden: true
    },
    picker: {
        type: OptionType.COMPONENT,
        component: CurrentWallpaper
    },
    opacity: {
        type: OptionType.SLIDER,
        description: "Wallpaper opacity. It's drawn over Discord, so keep it low (0.5 is the most)",
        markers: [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5],
        default: 0.15,
        stickToMarkers: false,
        onChange: updateStyle
    },
    blur: {
        type: OptionType.SLIDER,
        description: "Wallpaper blur (px)",
        markers: [0, 2, 5, 10, 15, 20, 30],
        default: 0,
        stickToMarkers: false,
        onChange: updateStyle
    },
    brightness: {
        type: OptionType.SLIDER,
        description: "Wallpaper brightness (1 is unchanged)",
        markers: [0.1, 0.3, 0.5, 0.7, 1, 1.5, 2],
        default: 1,
        stickToMarkers: false,
        onChange: updateStyle
    },
    muted: {
        type: OptionType.BOOLEAN,
        description: "Mute the wallpaper's sound",
        default: true,
        onChange: updateSound
    },
    volume: {
        type: OptionType.SLIDER,
        description: "Volume of video wallpapers",
        markers: [0, 0.2, 0.4, 0.6, 0.8, 1],
        default: 0.5,
        stickToMarkers: false,
        onChange: updateSound
    },
    pauseWhenUnfocused: {
        type: OptionType.BOOLEAN,
        description: "Pause the wallpaper while Discord isn't the focused window, to save GPU and battery",
        default: true,
        onChange: updatePause
    },
    allowNetwork: {
        type: OptionType.BOOLEAN,
        description: "Let web wallpapers load things from the internet (some need it for fonts or libraries). Off keeps them to their own files",
        default: false,
        onChange: showWallpaper
    }
});

// #endregion

// #region The wallpaper on screen

let active = false;
let generation = 0;
let current: { element: HTMLVideoElement | HTMLIFrameElement; info: WallpaperInfo; } | null = null;

function removeWallpaper() {
    document.getElementById(CONTAINER_ID)?.remove();
    current = null;
}

function updateStyle() {
    const container = document.getElementById(CONTAINER_ID);
    if (!container) return;
    const { opacity, blur, brightness } = settings.store;
    const filters = [blur > 0 && `blur(${blur}px)`, brightness !== 1 && `brightness(${brightness})`].filter(Boolean);
    container.style.opacity = String(Math.min(Math.max(opacity, 0), 0.5));
    container.style.filter = filters.length ? filters.join(" ") : "";
}

function updateSound() {
    if (!current) return;
    const { muted, volume } = settings.store;
    if (current.element instanceof HTMLVideoElement) {
        current.element.muted = muted;
        current.element.volume = Math.min(Math.max(volume, 0), 1);
    } else {
        current.element.contentWindow?.postMessage({ endcordWallpaper: "muted", muted }, "*");
    }
}

const shouldPause = () => settings.store.pauseWhenUnfocused && (document.hidden || !document.hasFocus());

function updatePause() {
    if (!current) return;
    const paused = shouldPause();
    const { element } = current;
    if (element instanceof HTMLVideoElement) {
        if (paused) element.pause();
        else element.play().catch(() => { });
    } else {
        // Moved off screen, Chromium stops drawing a frame from another site; it keeps its size, so nothing re-lays out
        element.classList.toggle(cl("paused"), paused);
        element.contentWindow?.postMessage({ endcordWallpaper: "paused", paused }, "*");
    }
}

async function showWallpaper() {
    const run = ++generation;
    removeWallpaper();
    const id = settings.store.wallpaper;
    if (!active || !id) return;

    const info = await Native.getWallpaper(id).catch(() => null);
    if (run !== generation || !active) return;
    if (!info?.supported || !info.url) {
        if (!info) showToast("Couldn't find the chosen Wallpaper Engine wallpaper. Was it unsubscribed?", Toasts.Type.FAILURE);
        return;
    }

    const container = document.createElement("div");
    container.id = CONTAINER_ID;

    let element: HTMLVideoElement | HTMLIFrameElement;
    if (info.type === "video") {
        const video = element = document.createElement("video");
        video.src = info.url;
        video.autoplay = !shouldPause();
        video.loop = true;
        video.playsInline = true;
        video.disablePictureInPicture = true;
    } else {
        await Native.setAllowNetwork(settings.store.allowNetwork);
        if (run !== generation || !active) return;
        const frame = element = document.createElement("iframe");
        // Its own origin already keeps it away from Discord's page; the sandbox also stops it from opening windows,
        // popping up dialogs, navigating Discord or submitting forms
        frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
        frame.setAttribute("allow", "autoplay");
        frame.setAttribute("referrerpolicy", "no-referrer");
        frame.tabIndex = -1;
        frame.setAttribute("aria-hidden", "true");
        frame.src = info.url;
        frame.addEventListener("load", () => {
            updateSound();
            updatePause();
        });
    }
    element.className = cl("media");
    container.appendChild(element);
    document.body.appendChild(container);
    current = { element, info };
    updateStyle();
    updateSound();
    updatePause();
}

const onFocusChange = () => updatePause();

// #endregion

// #region Picker

function typeLabel(type: string) {
    return type === "video" ? "Video" : type === "web" ? "Web" : type === "scene" ? "Scene" : type === "application" ? "App" : type;
}

function Preview({ info }: { info: WallpaperInfo; }) {
    const [failed, setFailed] = useState(false);
    if (!info.preview || failed) return <div className={cl("preview", "no-preview")}>{typeLabel(info.type)}</div>;
    return <img className={cl("preview")} src={info.preview} alt="" loading="lazy" draggable={false} onError={() => setFailed(true)} />;
}

function PickerModal({ modalProps }: { modalProps: RenderModalProps; }) {
    const [data, setData] = useState<{ wallpapers: WallpaperInfo[]; folders: FolderInfo[]; } | null>(null);
    const [query, setQuery] = useState("");
    const [showUnsupported, setShowUnsupported] = useState(false);
    const [selected, setSelected] = useState(settings.store.wallpaper);

    const load = (refresh: boolean) => {
        Native.listWallpapers(refresh).then(setData).catch(() => setData({ wallpapers: [], folders: [] }));
    };
    useEffect(() => load(false), []);

    const search = query.trim().toLowerCase();
    const wallpapers = (data?.wallpapers ?? []).filter(w =>
        (showUnsupported || w.supported) && (!search || w.title.toLowerCase().includes(search) || w.workshopId?.includes(search)));
    const unsupportedCount = (data?.wallpapers ?? []).filter(w => !w.supported).length;

    const choose = (info: WallpaperInfo) => {
        if (!info.supported) return;
        settings.store.wallpaper = info.id;
        setSelected(info.id);
        showWallpaper();
        modalProps.onClose();
    };

    return (
        <EndcordModal {...modalProps} size="lg" title="Wallpaper Engine wallpapers" actions={[
            { text: "Add a folder", variant: "secondary", onClick: () => Native.addFolder().then(added => added && load(false)) },
            { text: "Refresh", variant: "secondary", onClick: () => { setData(null); load(true); } },
            { text: "Close", variant: "primary", onClick: modalProps.onClose }
        ]}>
            <div className={cl("toolbar")}>
                <TextInput value={query} onChange={setQuery} placeholder="Search by title or Workshop id" autoFocus />
                {unsupportedCount > 0 && (
                    <label className={cl("toggle")}>
                        <input type="checkbox" checked={showUnsupported} onChange={e => setShowUnsupported(e.currentTarget.checked)} />
                        Show {unsupportedCount} that can't be shown (scene and app wallpapers)
                    </label>
                )}
            </div>

            {!data ? (
                <Forms.FormText className={cl("empty")}>Looking for wallpapers…</Forms.FormText>
            ) : !data.wallpapers.length ? (
                <Forms.FormText className={cl("empty")}>
                    No Wallpaper Engine wallpapers found. Subscribe to some in Steam and let them download, or use
                    "Add a folder" if your Steam library is somewhere unusual.
                </Forms.FormText>
            ) : !wallpapers.length ? (
                <Forms.FormText className={cl("empty")}>Nothing matches.</Forms.FormText>
            ) : (
                <div className={cl("grid")}>
                    {wallpapers.map(w => (
                        <button
                            key={w.id}
                            className={cl("card", { selected: w.id === selected, unsupported: !w.supported })}
                            title={w.supported ? w.title : `${w.title}\n${w.reason}`}
                            disabled={!w.supported}
                            onClick={() => choose(w)}
                        >
                            <Preview info={w} />
                            <span className={cl("type")}>{typeLabel(w.type)}</span>
                            <span className={cl("title")}>{w.title}</span>
                            {!w.supported && <span className={cl("reason")}>{w.reason}</span>}
                        </button>
                    ))}
                </div>
            )}

            {data && (
                <div className={cl("folders")}>
                    <Forms.FormTitle tag="h5">Folders searched</Forms.FormTitle>
                    {data.folders.length ? data.folders.map(f => (
                        <div key={f.path} className={cl("folder")}>
                            <span className={cl("folder-path")} title={f.path}>{f.path}</span>
                            <span className={cl("folder-count")}>{f.count} · {f.source}</span>
                            {f.custom && (
                                <Button size={Button.Sizes.SMALL} color={Button.Colors.RED} onClick={() => Native.removeFolder(f.path).then(() => load(false))}>
                                    Remove
                                </Button>
                            )}
                        </div>
                    )) : <Forms.FormText>No Steam library with Wallpaper Engine was found.</Forms.FormText>}
                </div>
            )}
        </EndcordModal>
    );
}

const openPicker = () => openModal(props => <PickerModal modalProps={props} />);

function CurrentWallpaper() {
    const { wallpaper } = settings.use(["wallpaper"]);
    const [info, setInfo] = useState<WallpaperInfo | null | undefined>(undefined);

    useEffect(() => {
        let live = true;
        setInfo(undefined);
        if (wallpaper) Native.getWallpaper(wallpaper).then(i => live && setInfo(i)).catch(() => live && setInfo(null));
        else setInfo(null);
        return () => { live = false; };
    }, [wallpaper]);

    return (
        <div className={cl("current")}>
            {info ? (
                <div className={cl("current-info")}>
                    <Preview info={info} />
                    <div>
                        <div className={cl("title")}>{info.title}</div>
                        <Forms.FormText>{typeLabel(info.type)} wallpaper · {info.source}</Forms.FormText>
                    </div>
                </div>
            ) : (
                <Forms.FormText>{info === undefined && wallpaper ? "Loading…" : wallpaper ? "The chosen wallpaper wasn't found." : "No wallpaper chosen."}</Forms.FormText>
            )}
            <div className={cl("current-buttons")}>
                <Button size={Button.Sizes.SMALL} onClick={openPicker}>Choose a wallpaper</Button>
                {wallpaper && (
                    <Button size={Button.Sizes.SMALL} color={Button.Colors.RED} onClick={() => {
                        settings.store.wallpaper = "";
                        showWallpaper();
                    }}>
                        Remove
                    </Button>
                )}
            </div>
        </div>
    );
}

// #endregion

export default definePlugin({
    name: "WallpaperEngine",
    description: "Show a Wallpaper Engine wallpaper (video or web) over Discord, picked from your Steam subscriptions.",
    tags: ["Appearance"],
    authors: [{ name: "Endcord user", id: 0n }],
    settings,

    start() {
        active = true;
        window.addEventListener("focus", onFocusChange);
        window.addEventListener("blur", onFocusChange);
        document.addEventListener("visibilitychange", onFocusChange);
        showWallpaper();
    },

    stop() {
        active = false;
        generation++;
        window.removeEventListener("focus", onFocusChange);
        window.removeEventListener("blur", onFocusChange);
        document.removeEventListener("visibilitychange", onFocusChange);
        removeWallpaper();
    }
});
