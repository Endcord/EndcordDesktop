/*
 * Endcord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Wallpaper Engine's wallpapers, found in Steam's folders and served to Discord's page under endcord-wallpaper://. Each
// wallpaper is a host of its own (a hash of its folder), so a web wallpaper's relative links work and it gets an origin
// of its own: it can never reach Discord's page or Endcord's IPC, which only answer Discord's own origin. Only files
// inside a wallpaper folder found by the scan are ever served, and only folders the user picked in a dialog are added
// to the scan

import { CspPolicies } from "@main/csp";
import { SETTINGS_DIR } from "@main/utils/constants";
import { ensureSafePath } from "@main/utils/ensureSafePath";
import { execFile } from "child_process";
import { createHash } from "crypto";
import { app, BrowserWindow, dialog, type IpcMainInvokeEvent, protocol } from "electron";
import { createReadStream } from "fs";
import { mkdir, readdir, readFile, stat, writeFile } from "fs/promises";
import { homedir } from "os";
import { extname, join, resolve } from "path";
import { Readable } from "stream";

const SCHEME = "endcord-wallpaper";
const WALLPAPER_ENGINE_APP_ID = "431960";
const FOLDERS_FILE = join(SETTINGS_DIR, "wallpaperEngine-folders.json");

const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".m4v", ".mov"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);

const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".ogv": "video/ogg",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".wasm": "application/wasm",
    ".glsl": "text/plain; charset=utf-8",
    ".frag": "text/plain; charset=utf-8",
    ".vert": "text/plain; charset=utf-8",
};

// #region Scheme

// Standard and secure, so relative links, fetch, localStorage and video seeking work as on a website. Only possible
// before the app is ready, which is when plugin natives load. Endcord Desktop registers no other privileged scheme;
// Electron keeps one list, so a second registration elsewhere would have to include this one
if (!app.isReady()) {
    try {
        protocol.registerSchemesAsPrivileged([{
            scheme: SCHEME,
            privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true }
        }]);
    } catch (e) {
        console.error("[WallpaperEngine] Couldn't register the wallpaper scheme", e);
    }
}

// Discord's page may show these as a frame, an image or a video, and nothing else
CspPolicies[`${SCHEME}:`] = ["frame-src", "img-src", "media-src"];

// #endregion

// #region Finding wallpapers

export interface WallpaperInfo {
    id: string;
    title: string;
    /** As project.json says it: video, web, scene, application */
    type: string;
    supported: boolean;
    /** Why it can't be shown, when it can't */
    reason?: string;
    /** endcord-wallpaper:// address of the preview image, if it has one */
    preview?: string;
    /** endcord-wallpaper:// address of the file to show */
    url?: string;
    source: string;
    workshopId?: string;
}

export interface FolderInfo {
    path: string;
    source: string;
    custom: boolean;
    count: number;
}

interface Project {
    title?: unknown;
    type?: unknown;
    file?: unknown;
    preview?: unknown;
    workshopid?: unknown;
    general?: { properties?: unknown; };
}

interface Entry {
    dir: string;
    project: Project;
    info: WallpaperInfo;
}

interface Root {
    path: string;
    source: string;
    custom: boolean;
}

let entries = new Map<string, Entry>();
let folders: FolderInfo[] = [];
let scanning: Promise<void> | null = null;
let lastScan = 0;
let allowNetwork = false;

const run = (file: string, args: string[]) => new Promise<string>(done => {
    execFile(file, args, { windowsHide: true, encoding: "utf8", timeout: 5000 }, (error, stdout) => done(error ? "" : stdout));
});

const isDir = (path: string) => stat(path).then(s => s.isDirectory(), () => false);

/** Steam's own folder, where libraryfolders.vdf lists the rest */
async function steamFolders() {
    const found = new Set<string>();
    if (process.platform === "win32") {
        const reg = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
        const out = await run(reg, ["query", "HKCU\\Software\\Valve\\Steam", "/v", "SteamPath"]);
        const path = /SteamPath\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(out)?.[1];
        if (path) found.add(resolve(path));
        found.add(join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Steam"));
        found.add(join(process.env.ProgramFiles ?? "C:\\Program Files", "Steam"));
    } else if (process.platform === "darwin") {
        found.add(join(homedir(), "Library", "Application Support", "Steam"));
    } else {
        found.add(join(homedir(), ".steam", "steam"));
        found.add(join(homedir(), ".local", "share", "Steam"));
        found.add(join(homedir(), ".var", "app", "com.valvesoftware.Steam", ".local", "share", "Steam"));
    }
    return [...found];
}

/** Every Steam library: Steam's own folder and those libraryfolders.vdf lists */
async function steamLibraries() {
    const libraries = new Map<string, string>();
    const add = (path: string) => libraries.set(process.platform === "win32" ? path.toLowerCase() : path, path);
    for (const steam of await steamFolders()) {
        if (!await isDir(steam)) continue;
        add(resolve(steam));
        const vdf = await readFile(join(steam, "steamapps", "libraryfolders.vdf"), "utf8").catch(() => "");
        for (const [, raw] of vdf.matchAll(/"path"\s+"((?:[^"\\]|\\.)*)"/g)) {
            add(resolve(raw.replace(/\\(.)/g, "$1")));
        }
    }
    return [...libraries.values()];
}

async function roots(): Promise<Root[]> {
    const list: Root[] = [];
    for (const library of await steamLibraries()) {
        list.push(
            { path: join(library, "steamapps", "workshop", "content", WALLPAPER_ENGINE_APP_ID), source: "Steam Workshop", custom: false },
            { path: join(library, "steamapps", "common", "wallpaper_engine", "projects", "myprojects"), source: "My projects", custom: false },
            { path: join(library, "steamapps", "common", "wallpaper_engine", "projects", "defaultprojects"), source: "Wallpaper Engine", custom: false }
        );
    }
    for (const path of await customFolders()) list.push({ path, source: "Added folder", custom: true });
    return list;
}

const str = (value: unknown) => typeof value === "string" ? value : "";

/** An address under the scheme for a file of a wallpaper, each part of its path escaped */
const fileUrl = (id: string, file: string) => `${SCHEME}://${id}/${file.split(/[\\/]/).filter(Boolean).map(encodeURIComponent).join("/")}`;

function describe(id: string, dir: string, project: Project, source: string): WallpaperInfo {
    const type = str(project.type).toLowerCase() || "unknown";
    const file = str(project.file);
    const extension = extname(file).toLowerCase();
    const preview = str(project.preview);
    let reason: string | undefined;
    if (type === "video") {
        if (!VIDEO_EXTENSIONS.has(extension)) reason = `Its video is a ${extension || "file"} this app can't play.`;
    } else if (type === "web") {
        if (!HTML_EXTENSIONS.has(extension)) reason = "Its page isn't an HTML file.";
    } else if (type === "scene") {
        reason = "Scene wallpapers use Wallpaper Engine's own renderer, which only Wallpaper Engine has.";
    } else if (type === "application") {
        reason = "Application wallpapers are programs of their own, which Endcord won't run.";
    } else {
        reason = "Endcord doesn't know this kind of wallpaper.";
    }
    if (!reason && !ensureSafePath(dir, file)) reason = "Its project.json points outside its folder.";
    const workshopId = str(project.workshopid) || (source === "Steam Workshop" ? dir.split(/[\\/]/).pop() : undefined);
    return {
        id,
        title: str(project.title).trim() || dir.split(/[\\/]/).pop() || "Untitled",
        type,
        supported: !reason,
        reason,
        preview: preview && ensureSafePath(dir, preview) ? fileUrl(id, preview) : undefined,
        url: reason ? undefined : fileUrl(id, file),
        source,
        workshopId: workshopId && /^\d+$/.test(workshopId) ? workshopId : undefined
    };
}

/** Each wallpaper's host: stable across starts, unique per folder, and a valid host name */
const idOf = (dir: string) => createHash("sha256").update(process.platform === "win32" ? dir.toLowerCase() : dir).digest("hex").slice(0, 24);

async function readProject(dir: string): Promise<Project | null> {
    try {
        const project = JSON.parse((await readFile(join(dir, "project.json"), "utf8")).replace(/^\uFEFF/, ""));
        return project && typeof project === "object" ? project : null;
    } catch {
        return null;
    }
}

async function scan() {
    const found = new Map<string, Entry>();
    const counted: FolderInfo[] = [];
    const add = async (dir: string, source: string) => {
        const project = await readProject(dir);
        if (!project) return false;
        const id = idOf(dir);
        if (!found.has(id)) found.set(id, { dir, project, info: describe(id, dir, project, source) });
        return true;
    };
    for (const root of await roots()) {
        if (!await isDir(root.path)) {
            if (root.custom) counted.push({ path: root.path, source: root.source, custom: true, count: 0 });
            continue;
        }
        let count = 0;
        // A folder that is a wallpaper itself, or one that holds wallpapers
        if (await add(root.path, root.source)) {
            count = 1;
        } else {
            const children = await readdir(root.path, { withFileTypes: true }).catch(() => []);
            for (const child of children) {
                if (child.isDirectory() && await add(join(root.path, child.name), root.source)) count++;
            }
        }
        counted.push({ path: root.path, source: root.source, custom: root.custom, count });
    }
    entries = found;
    folders = counted;
    lastScan = Date.now();
}

function rescan() {
    return scanning ??= scan().finally(() => scanning = null);
}

async function entry(id: string) {
    let found = entries.get(id);
    // A wallpaper picked before this start, or one subscribed to since the last look. At most one scan every 10 s
    if (!found && Date.now() - lastScan > 10_000) {
        await rescan();
        found = entries.get(id);
    }
    return found;
}

// #endregion

// #region Folders the user added

async function customFolders(): Promise<string[]> {
    try {
        const list = JSON.parse(await readFile(FOLDERS_FILE, "utf8"));
        return Array.isArray(list) ? list.filter((path): path is string => typeof path === "string") : [];
    } catch {
        return [];
    }
}

async function saveCustomFolders(list: string[]) {
    await mkdir(SETTINGS_DIR, { recursive: true });
    await writeFile(FOLDERS_FILE, JSON.stringify(list, null, 4));
}

// #endregion

// #region Serving files

/** What a web wallpaper finds where Wallpaper Engine would be: its settings, and quiet stand-ins for the rest */
function shim(project: Project) {
    const properties = project.general?.properties && typeof project.general.properties === "object" ? project.general.properties : {};
    const json = JSON.stringify(properties).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    return `<script>(() => {
    const properties = ${json};
    const noop = () => {};
    for (const name of ["wallpaperRegisterAudioListener", "wallpaperRegisterMediaStatusListener", "wallpaperRegisterMediaPropertiesListener",
        "wallpaperRegisterMediaThumbnailListener", "wallpaperRegisterMediaPlaybackListener", "wallpaperRegisterMediaTimelineListener",
        "wallpaperRequestRandomFileForProperty"]) window[name] = noop;
    const call = (method, ...args) => {
        try { window.wallpaperPropertyListener?.[method]?.(...args); } catch (e) { console.error("[WallpaperEngine]", method, e); }
    };
    addEventListener("load", () => setTimeout(() => {
        call("applyGeneralProperties", { fps: 30 });
        call("applyUserProperties", properties);
    }, 0));
    let muted = true;
    const mute = media => { media.muted = muted; };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { mute(this); return play.apply(this, arguments); };
    addEventListener("message", event => {
        if (event.source !== parent || !event.data || typeof event.data !== "object") return;
        const { endcordWallpaper, paused } = event.data;
        if (endcordWallpaper === "paused") call("setPaused", !!paused);
        else if (endcordWallpaper === "muted") {
            muted = !!event.data.muted;
            document.querySelectorAll("audio, video").forEach(mute);
        }
    });
})();</script>`;
}

function inject(html: string, script: string) {
    for (const tag of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /<!doctype[^>]*>/i]) {
        const match = tag.exec(html);
        if (match) return html.slice(0, match.index + match[0].length) + script + html.slice(match.index + match[0].length);
    }
    return script + html;
}

// Offline unless the user allows otherwise: a wallpaper may load its own files and nothing from the internet
const OFFLINE_CSP = `default-src ${SCHEME}: data: blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; form-action 'none'`;

const notFound = () => new Response(null, { status: 404 });

async function serve(request: Request): Promise<Response> {
    let url: URL;
    let path: string;
    try {
        url = new URL(request.url);
        path = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    } catch {
        return new Response(null, { status: 400 });
    }
    const found = await entry(url.hostname);
    if (!found) return notFound();
    if (!path) path = str(found.project.file);
    const file = ensureSafePath(found.dir, path);
    if (!file) return notFound();
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return notFound();

    const extension = extname(file).toLowerCase();
    const headers: Record<string, string> = {
        "Content-Type": MIME[extension] ?? "application/octet-stream",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff"
    };

    // The wallpaper's own page gets Wallpaper Engine's stand-ins before anything of its own runs
    const entryFile = ensureSafePath(found.dir, str(found.project.file));
    if (found.info.type === "web" && HTML_EXTENSIONS.has(extension)) {
        if (!allowNetwork) headers["Content-Security-Policy"] = OFFLINE_CSP;
        if (file === entryFile) {
            const html = inject(await readFile(file, "utf8"), shim(found.project));
            return new Response(request.method === "HEAD" ? null : html, { headers });
        }
    }

    // Byte ranges, which video seeking and looping use
    const { size } = info;
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range && (range[1] || range[2])) {
        if (range[1]) {
            start = Number(range[1]);
            if (range[2]) end = Math.min(Number(range[2]), size - 1);
        } else {
            start = Math.max(0, size - Number(range[2]));
        }
        if (start > end || start >= size) {
            return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
        }
        status = 206;
        headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["Accept-Ranges"] = "bytes";
    headers["Content-Length"] = String(size ? end - start + 1 : 0);
    if (request.method === "HEAD" || !size) return new Response(null, { status, headers });
    const body = Readable.toWeb(createReadStream(file, { start, end })) as unknown as ReadableStream;
    return new Response(body, { status, headers });
}

app.whenReady().then(() => {
    try {
        protocol.handle(SCHEME, request => serve(request).catch(e => {
            console.error("[WallpaperEngine] Couldn't serve", request.url, e);
            return new Response(null, { status: 500 });
        }));
    } catch (e) {
        console.error("[WallpaperEngine] Couldn't serve wallpapers", e);
    }
});

// #endregion

// #region What the plugin asks for

export async function listWallpapers(_: IpcMainInvokeEvent, refresh?: boolean) {
    if (refresh || !lastScan) await rescan();
    else await scanning;
    const wallpapers = [...entries.values()].map(e => e.info)
        .sort((a, b) => Number(b.supported) - Number(a.supported) || a.title.localeCompare(b.title));
    return { wallpapers, folders };
}

export async function getWallpaper(_: IpcMainInvokeEvent, id: unknown) {
    if (typeof id !== "string" || !/^[0-9a-f]{24}$/.test(id)) return null;
    return (await entry(id))?.info ?? null;
}

export async function addFolder(event: IpcMainInvokeEvent) {
    const window = BrowserWindow.fromWebContents(event.sender);
    const options: Electron.OpenDialogOptions = {
        title: "Choose a folder of Wallpaper Engine wallpapers, or one wallpaper's folder",
        properties: ["openDirectory"]
    };
    const { canceled, filePaths } = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (canceled || !filePaths.length) return false;
    const list = await customFolders();
    const path = resolve(filePaths[0]);
    if (!list.includes(path)) await saveCustomFolders([...list, path]);
    await rescan();
    return true;
}

export async function removeFolder(_: IpcMainInvokeEvent, path: unknown) {
    const list = await customFolders();
    if (typeof path !== "string" || !list.includes(path)) return false;
    await saveCustomFolders(list.filter(p => p !== path));
    await rescan();
    return true;
}

export function setAllowNetwork(_: IpcMainInvokeEvent, on: unknown) {
    allowNetwork = on === true;
}

// #endregion
