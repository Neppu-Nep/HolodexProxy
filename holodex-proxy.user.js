// ==UserScript==
// @name         Custom Holodex Proxy
// @version      0.8.0
// @description  Proxy for Holodex to add user-specified channels from youtube and twitch
// @author       Nep
// @connect      twitch.tv
// @match        https://holodex.net/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=holodex.net
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @grant        GM_addStyle
// @updateURL    https://raw.githubusercontent.com/Neppu-Nep/HolodexProxy/refs/heads/main/holodex-proxy.user.js
// @downloadURL  https://raw.githubusercontent.com/Neppu-Nep/HolodexProxy/refs/heads/main/holodex-proxy.user.js
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    // Prevent duplicate instances from double-patching XMLHttpRequest or fighting over page caches.
    if (unsafeWindow.HolodexProxyLoaded) {
        console.warn("[Holodex Proxy] Another instance is already running on this page. Standing down.");
        return;
    }
    unsafeWindow.HolodexProxyLoaded = true;

    // =========================================================================
    // Constants & Default Configuration
    // =========================================================================

    const LOG_PREFIX = "[Holodex Proxy]";

    const STORAGE_KEYS = Object.freeze({
        SETTINGS: "holodexProxySettings",
        LEGACY_CACHE: "HolodexProxyDetails",
        SHARD_META: "hp_cache_meta",
        SHARD_STREAMS: "hp_cache_streams",
        SHARD_CHANNELS: "hp_cache_channels",
        SHARD_ARCHIVE_PREFIX: "hp_cache_archive_",
    });

    const IDB_CONFIG = Object.freeze({
        NAME: "HolodexProxyCacheV1",
        VERSION: 1,
        STORES: Object.freeze({
            META: "meta",
            STREAMS: "streams",
            CHANNELS: "channels",
            ARCHIVES: "archives",
        }),
    });

    const API = Object.freeze({
        HOLODEX_HOST: "holodex.net",
        DUMMY_CHANNEL_ID: "UCp6993wxpyDPHUpavwDFqgg", // Tokino Sora Channel ID
        DUMMY_VIDEO_ID: "ZXF1SzAtFj8",                // Tokino Sora First Video ID
        YT_BASE_URL: "https://www.googleapis.com/youtube/v3",
        YT_BATCH_SIZE: 50,
        CHANNEL_IMG_PREFIX: "/statics/channelImg/",
        TWITCH_ID_PREFIX: "hppx",
    });

    const TIMINGS = Object.freeze({
        CHANNEL_RECRAWL_MS: 7 * 24 * 60 * 60 * 1000,
        MISSING_PLAYLIST_TTL_MS: 6 * 60 * 60 * 1000,
        RECRAWL_FAILURE_BACKOFF_MS: 60 * 60 * 1000,
        MAX_PRESERVED_LIVE_AGE_MS: 24 * 60 * 60 * 1000,
        MAX_PRESERVED_UPCOMING_GRACE_MS: 6 * 60 * 60 * 1000,
        CURSOR_TTL_MS: 30 * 60 * 1000,
        FETCH_TIMEOUT_MS: 15000,
        PLAYLIST_PAGE_DELAY_MS: 50,
        RECRAWL_MODE_DELAY_MS: 200,
        RECRAWL_CHANNEL_DELAY_MS: 500,
    });

    const LIMITS = Object.freeze({
        LIVE_PLAYLIST_LIMIT: 7,
        YT_PLAYLIST_CONCURRENCY: 5,
        TWITCH_CONCURRENCY: 4,
        MAX_PERSISTED_DESCRIPTIONS_PER_CHANNEL: 30,
        MAX_PAGINATION_CURSORS: 32,
    });

    const PLAYLIST_PREFIXES = Object.freeze({
        videos: "UULF", // Regular uploads (VODs)
        stream: "UULV", // Live / upcoming / past streams
        membersonly: "UUMO", // Members-only uploads
        membersonlylive: "UUMV", // Members-only live / upcoming / past streams
        shorts: "UUSH", // Shorts
    });

    const OPTIONAL_PLAYLIST_PREFIXES = new Set(["UUMO", "UUMV", "UUSH"]);
    const ARCHIVE_STREAM_MODES = Object.freeze(["stream", "membersonlylive"]);
    const ARCHIVE_UPLOAD_MODES = Object.freeze(["videos", "membersonly", "shorts"]);

    const DEFAULT_SETTINGS = Object.freeze({
        youtubeApiKey: "",
        scrapeArchives: true,
        updateOneChannelAtATime: true,
        upcomingUpdateDelayMinutes: 10,
        channelDataUpdateDelayHours: 1,
        channelInfos: Object.freeze({
            "Tencho": Object.freeze({
                twitter: "dantencho",
                thumbnail: "https://yt3.googleusercontent.com/lPDIbTbhdL1N33FVUgLrBfvnaNyFCa7p1Sjuuwyp3Ctli601qCiwJi7OblYbnZu2-jq4m24psQ=s160-c-k-c0x00ffffff-no-rj",
                youtube: "UCL7NohDGFGRZiTfSDMR7c7A",
            }),
            "Mia": Object.freeze({
                twitter: "matoimiia",
                thumbnail: "https://static-cdn.jtvnw.net/jtv_user_pictures/520504ef-06ba-4bef-a84d-6326b2e330b0-profile_image-70x70.png",
                twitch: "miia",
            }),
            "Nanobites": Object.freeze({
                twitter: "NANOBITES_",
                thumbnail: "https://static-cdn.jtvnw.net/jtv_user_pictures/491954e0-2aab-40ed-b3d9-f9930609d327-profile_image-70x70.png",
                twitch: "nanobites",
                youtube: "UCdqDlrY_4p3z_Ho4hS2-4Zw",
            }),
        }),
    });

    const log = {
        info: (...args) => console.log(LOG_PREFIX, ...args),
        warn: (...args) => console.warn(LOG_PREFIX, ...args),
        error: (...args) => console.error(LOG_PREFIX, ...args),
    };

    // =========================================================================
    // Pure Helpers & Domain Utilities
    // =========================================================================

    function isPlainObject(value) {
        return value !== null && typeof value === "object" && !Array.isArray(value);
    }

    function deepClone(value) {
        return JSON.parse(JSON.stringify(value));
    }

    function sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function parseTimestamp(dateValue) {
        if (!dateValue) return 0;
        const ts = Date.parse(dateValue);
        return Number.isFinite(ts) ? ts : 0;
    }

    function parseIsoDuration(isoString) {
        if (typeof isoString !== "string" || !isoString) return 0;
        const match = isoString.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
        if (!match) {
            log.warn(`Could not parse duration string: ${isoString}`);
            return 0;
        }
        const days = Number.parseInt(match[1], 10) || 0;
        const hours = Number.parseInt(match[2], 10) || 0;
        const minutes = Number.parseInt(match[3], 10) || 0;
        const seconds = Number.parseInt(match[4], 10) || 0;
        return days * 86400 + hours * 3600 + minutes * 60 + seconds;
    }

    function parseIntMin(value, min, fallback) {
        const parsed = Number.parseInt(value, 10);
        return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
    }

    function safeDecodeURIComponent(value) {
        try {
            return decodeURIComponent(value);
        } catch {
            return value;
        }
    }

    function normalizeAbsoluteUrl(url) {
        if (typeof url !== "string" || !url) return "";
        try {
            const base = (typeof window !== "undefined" && window.location?.href) || "https://holodex.net/";
            return new URL(url, base).href;
        } catch {
            return url;
        }
    }

    // Binary search on descending `[{ ts }]` array: first index where entry.ts <= targetTs
    function lowerBoundDesc(entries, targetTs) {
        let lo = 0;
        let hi = entries.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (entries[mid].ts > targetTs) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    // Binary search on descending `[{ ts }]` array: first index where entry.ts < targetTs
    function upperBoundDesc(entries, targetTs) {
        let lo = 0;
        let hi = entries.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (entries[mid].ts >= targetTs) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    // Classify placeholders by explicit fields so valid 11-char YouTube IDs starting with `hppx` are never dropped.
    function isTwitchPlaceholder(video) {
        if (!video || typeof video !== "object") return false;
        return video.type === "placeholder" || video.placeholderType === "external-stream";
    }

    // 11-character deterministic ID (4-char prefix + 7-char base36 FNV-1a hash)
    // Matches YouTube's 11-char length so Holodex MultiView drag-and-drop accepts it.
    function createStableTwitchVideoId(twitchLogin, startDate) {
        const input = `${String(twitchLogin).toLowerCase()}|${String(startDate)}`;
        let hash = 2166136261;
        for (let i = 0; i < input.length; i++) {
            hash ^= input.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        const suffix = (hash >>> 0).toString(36).padStart(7, "0").slice(-7);
        return `${API.TWITCH_ID_PREFIX}${suffix}`;
    }

    function extractTwitchLoginFromStream(stream) {
        if (typeof stream?.link === "string") {
            const match = stream.link.match(/twitch\.tv\/([^/?#]+)/i);
            if (match) return match[1].toLowerCase();
        }
        if (typeof stream?.channel?.id === "string" && !stream.channel.id.startsWith("UC")) {
            return stream.channel.id.toLowerCase();
        }
        return null;
    }

    function normalizeUrlOrHandle(raw, pattern, stripAt = false) {
        if (typeof raw !== "string") return "";
        let val = raw.trim();
        if (!val) return "";
        const urlMatch = val.match(pattern);
        if (urlMatch) val = urlMatch[1];
        return stripAt ? val.replace(/^@+/, "").trim() : val;
    }

    function normalizeTwitterInput(raw) {
        return normalizeUrlOrHandle(raw, /(?:twitter\.com|x\.com)\/(@?[^/?#]+)/i, true);
    }

    function normalizeTwitchInput(raw) {
        return normalizeUrlOrHandle(raw, /twitch\.tv\/([^/?#]+)/i, true);
    }

    function normalizeYouTubeChannelIdInput(raw) {
        return normalizeUrlOrHandle(raw, /youtube\.com\/channel\/(UC[A-Za-z0-9_-]+)/i, false);
    }

    function sanitizeChannelEntry(raw) {
        if (!isPlainObject(raw)) return null;
        const entry = {};
        const twitter = normalizeTwitterInput(raw.twitter);
        const thumbnail = typeof raw.thumbnail === "string" ? raw.thumbnail.trim() : "";
        const youtube = normalizeYouTubeChannelIdInput(raw.youtube);
        const twitch = normalizeTwitchInput(raw.twitch);
        if (twitter) entry.twitter = twitter;
        if (thumbnail) entry.thumbnail = thumbnail;
        if (youtube) entry.youtube = youtube;
        if (twitch) entry.twitch = twitch;
        if (!entry.youtube && !entry.twitch) return null;
        return entry;
    }

    function sanitizeChannelInfos(rawInfos) {
        const result = {};
        if (!isPlainObject(rawInfos)) return result;
        for (const [rawName, rawEntry] of Object.entries(rawInfos)) {
            const name = rawName.trim();
            if (!name) continue;
            const entry = sanitizeChannelEntry(rawEntry);
            if (entry) result[name] = entry;
        }
        return result;
    }

    function normalizeSettings(raw) {
        const base = deepClone(DEFAULT_SETTINGS);
        if (!isPlainObject(raw)) return base;

        // Preserve unknown saved fields so future settings survive saves
        const merged = { ...raw };
        merged.youtubeApiKey = typeof raw.youtubeApiKey === "string" ? raw.youtubeApiKey.trim() : base.youtubeApiKey;
        merged.scrapeArchives = typeof raw.scrapeArchives === "boolean" ? raw.scrapeArchives : base.scrapeArchives;
        merged.updateOneChannelAtATime =
            typeof raw.updateOneChannelAtATime === "boolean"
                ? raw.updateOneChannelAtATime
                : base.updateOneChannelAtATime;
        merged.upcomingUpdateDelayMinutes = parseIntMin(
            raw.upcomingUpdateDelayMinutes,
            1,
            base.upcomingUpdateDelayMinutes
        );
        merged.channelDataUpdateDelayHours = parseIntMin(
            raw.channelDataUpdateDelayHours,
            1,
            base.channelDataUpdateDelayHours
        );
        merged.channelInfos = isPlainObject(raw.channelInfos)
            ? sanitizeChannelInfos(raw.channelInfos)
            : base.channelInfos;

        return merged;
    }

    function validateImportedSettings(parsed) {
        if (!isPlainObject(parsed)) {
            return { ok: false, error: "Imported JSON must be a settings object." };
        }

        const updates = {};

        if ("youtubeApiKey" in parsed) {
            if (typeof parsed.youtubeApiKey !== "string") {
                return { ok: false, error: "Invalid 'youtubeApiKey': expected a string." };
            }
            if (parsed.youtubeApiKey.trim() !== "") {
                updates.youtubeApiKey = parsed.youtubeApiKey.trim();
            }
        }

        for (const setting of ["scrapeArchives", "updateOneChannelAtATime"]) {
            if (setting in parsed) {
                if (typeof parsed[setting] !== "boolean") {
                    return { ok: false, error: `Invalid '${setting}': expected true or false.` };
                }
                updates[setting] = parsed[setting];
            }
        }

        for (const setting of ["upcomingUpdateDelayMinutes", "channelDataUpdateDelayHours"]) {
            if (setting in parsed) {
                const val = Number(parsed[setting]);
                if (!Number.isInteger(val) || val < 1) {
                    return { ok: false, error: `Invalid '${setting}': expected an integer >= 1.` };
                }
                updates[setting] = val;
            }
        }

        if ("channelInfos" in parsed) {
            if (!isPlainObject(parsed.channelInfos)) {
                return { ok: false, error: "Invalid 'channelInfos': expected an object." };
            }
            const cleaned = {};
            for (const [rawName, rawEntry] of Object.entries(parsed.channelInfos)) {
                const name = rawName.trim();
                if (!name) {
                    return { ok: false, error: "Invalid channel entry: display name cannot be empty." };
                }
                const entry = sanitizeChannelEntry(rawEntry);
                if (!entry) {
                    return {
                        ok: false,
                        error: `Invalid channel "${name}": must provide a YouTube ID or Twitch username.`,
                    };
                }
                cleaned[name] = entry;
            }
            updates.channelInfos = cleaned;
        }

        return { ok: true, updates };
    }

    function normalizeChannelData(raw) {
        if (!isPlainObject(raw) || !raw.id) {
            return {};
        }
        const normalized = { ...raw };

        // Migrate legacy plural `groups` -> singular `group`
        if (normalized.group === undefined) {
            normalized.group = typeof normalized.groups === "string" ? normalized.groups : "";
        }
        delete normalized.groups;

        // Avoid truthy `[null]` / `[undefined]` / `[]` yt_handle which makes ChannelInfo render a broken link
        if (Array.isArray(normalized.yt_handle)) {
            const validHandles = normalized.yt_handle.filter((h) => typeof h === "string" && h.trim());
            normalized.yt_handle = validHandles.length > 0 ? validHandles : null;
        } else if (typeof normalized.yt_handle !== "string" || !normalized.yt_handle.trim()) {
            normalized.yt_handle = null;
        }

        return normalized;
    }

    function buildChannelStub(channelId, channelData, configuredEntry) {
        const name = channelData?.name || configuredEntry?.name || "";
        return {
            id: channelId,
            name,
            org: channelData?.org || "Independents",
            suborg: channelData?.suborg || "",
            group: channelData?.group || "",
            type: channelData?.type || "vtuber",
            photo: channelData?.photo || configuredEntry?.info?.thumbnail || "",
            english_name: channelData?.english_name || name,
        };
    }

    function normalizeVideoRecord(raw, channelId, channelStub) {
        if (!isPlainObject(raw) || !raw.id) return null;

        const status = raw.status || "past";
        const publishedAt = raw.published_at || "";
        const availableAt = raw.available_at || raw.start_scheduled || raw.start_actual || publishedAt;
        const startScheduled = raw.start_scheduled || availableAt;
        const duration = Number.isFinite(Number(raw.duration)) && Number(raw.duration) >= 0 ? Number(raw.duration) : 0;
        const liveViewers =
            status === "live"
                ? (Number.parseInt(raw.live_viewers, 10) || 0)
                : 0;

        const resolvedChannelId = channelId || raw.channel_id || raw.channel?.id || "";
        const channel = channelStub || (isPlainObject(raw.channel) ? raw.channel : buildChannelStub(resolvedChannelId, null, null));

        const record = {
            id: String(raw.id),
            title: typeof raw.title === "string" ? raw.title : "",
            type: raw.type || "stream",
            published_at: publishedAt,
            available_at: availableAt,
            duration,
            status,
            start_scheduled: startScheduled,
            live_viewers: liveViewers,
            description: typeof raw.description === "string" ? raw.description : "",
            channel,
        };

        if (raw.start_actual) record.start_actual = raw.start_actual;
        if (raw.end_actual) record.end_actual = raw.end_actual;
        if (raw.topic_id) record.topic_id = raw.topic_id;
        if (status === "past") record.clips = Array.isArray(raw.clips) ? raw.clips : [];

        return record;
    }

    // Compact representation stored on disk (omits repeated video.channel, empty clips, and old descriptions)
    function compactVideoForStorage(video, keepDescription) {
        const out = {
            id: video.id,
            title: video.title || "",
            type: video.type || "stream",
            published_at: video.published_at || "",
            available_at: video.available_at || "",
            duration: Number.isFinite(video.duration) ? video.duration : 0,
            status: video.status || "past",
            start_scheduled: video.start_scheduled || video.available_at || "",
        };

        const chId = video.channel?.id || video.channel_id;
        if (chId) out.channel_id = chId;
        if (video.status === "live" && video.live_viewers) out.live_viewers = video.live_viewers;
        if (video.start_actual) out.start_actual = video.start_actual;
        if (video.end_actual) out.end_actual = video.end_actual;
        if (video.topic_id) out.topic_id = video.topic_id;
        if (Array.isArray(video.clips) && video.clips.length > 0) out.clips = video.clips;
        if (keepDescription && video.description) out.description = video.description;
        return out;
    }

    function compactArchiveForStorage(videos) {
        if (!Array.isArray(videos)) return [];
        const result = [];
        for (let i = 0; i < videos.length; i++) {
            const v = videos[i];
            if (!v || !v.id || isTwitchPlaceholder(v)) continue;
            const keepDescription =
                v.status === "live" ||
                v.status === "upcoming" ||
                i < LIMITS.MAX_PERSISTED_DESCRIPTIONS_PER_CHANNEL;
            result.push(compactVideoForStorage(v, keepDescription));
        }
        return result;
    }

    function hasVideoRecordChanged(prev, next) {
        if (!prev) return true;
        return (
            prev.title !== next.title ||
            prev.status !== next.status ||
            prev.available_at !== next.available_at ||
            prev.start_scheduled !== next.start_scheduled ||
            (prev.start_actual || "") !== (next.start_actual || "") ||
            (prev.end_actual || "") !== (next.end_actual || "") ||
            prev.duration !== next.duration ||
            (prev.live_viewers || 0) !== (next.live_viewers || 0) ||
            (prev.topic_id || "") !== (next.topic_id || "") ||
            (next.description && prev.description !== next.description) ||
            (prev.channel?.name || "") !== (next.channel?.name || "") ||
            (prev.channel?.photo || "") !== (next.channel?.photo || "")
        );
    }

    function mergeAndSortVideos(existingVideos, freshVideos, { excludePlaceholders = false } = {}) {
        const byId = new Map();

        const addList = (list) => {
            if (!Array.isArray(list)) return;
            for (const video of list) {
                if (!video || typeof video !== "object" || !video.id) continue;
                if (excludePlaceholders && isTwitchPlaceholder(video)) continue;
                const prev = byId.get(video.id);
                if (prev && prev.description && !video.description) {
                    byId.set(video.id, { ...video, description: prev.description });
                } else {
                    byId.set(video.id, video);
                }
            }
        };

        // Existing first, fresh second -> fresh entries always replace stale ones
        addList(existingVideos);
        addList(freshVideos);

        const decorated = [];
        for (const video of byId.values()) {
            decorated.push({ video, ts: parseTimestamp(video.available_at || video.published_at) });
        }
        decorated.sort((a, b) => b.ts - a.ts);
        return decorated.map((item) => item.video);
    }

    async function mapWithConcurrency(items, concurrency, worker) {
        const results = new Array(items.length);
        let nextIndex = 0;

        async function runWorker() {
            while (nextIndex < items.length) {
                const idx = nextIndex++;
                results[idx] = await worker(items[idx], idx);
            }
        }

        const workerCount = Math.min(Math.max(1, concurrency), items.length);
        const workers = [];
        for (let i = 0; i < workerCount; i++) {
            workers.push(runWorker());
        }
        await Promise.all(workers);
        return results;
    }

    // Keeps the timeout active across both response headers and optional response.text() body streaming
    async function fetchWithTimeout(url, options = {}, { timeoutMs = TIMINGS.FETCH_TIMEOUT_MS, asText = false } = {}) {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        let timerId = null;
        let timeoutError = null;
        const fetchOptions = controller ? { ...options, signal: controller.signal } : options;

        const timeoutPromise =
            timeoutMs > 0
                ? new Promise((_, reject) => {
                      timerId = setTimeout(() => {
                          timeoutError = new Error(`Request timed out after ${timeoutMs}ms`);
                          if (controller) controller.abort();
                          reject(timeoutError);
                      }, timeoutMs);
                  })
                : null;

        try {
            const run = async () => {
                const response = await fetch(url, fetchOptions);
                if (!asText) return response;
                const text = await response.text();
                return { ok: response.ok, status: response.status, text };
            };
            return timeoutPromise ? await Promise.race([run(), timeoutPromise]) : await run();
        } catch (error) {
            if (timeoutError) throw timeoutError;
            throw error;
        } finally {
            if (timerId !== null) clearTimeout(timerId);
        }
    }

    function gmFetch(url, timeoutMs = TIMINGS.FETCH_TIMEOUT_MS) {
        return new Promise((resolve) => {
            try {
                GM_xmlhttpRequest({
                    method: "GET",
                    url,
                    timeout: timeoutMs,
                    onload: (response) => {
                        const status = typeof response.status === "number" ? response.status : 0;
                        resolve({
                            ok: status >= 200 && status < 300,
                            status,
                            text: response.responseText || "",
                        });
                    },
                    onerror: (error) => {
                        log.error("GM_fetch error:", error);
                        resolve({ ok: false, status: 0, text: "", error });
                    },
                    ontimeout: () => {
                        log.warn(`GM_fetch timed out after ${timeoutMs}ms: ${url}`);
                        resolve({ ok: false, status: 0, text: "", timedOut: true });
                    },
                    onabort: () => {
                        log.warn(`GM_fetch aborted: ${url}`);
                        resolve({ ok: false, status: 0, text: "", aborted: true });
                    },
                });
            } catch (error) {
                log.error("GM_fetch threw synchronously:", error);
                resolve({ ok: false, status: 0, text: "", error });
            }
        });
    }

    async function safeGmDelete(key) {
        if (typeof GM_deleteValue === "function") {
            try {
                await GM_deleteValue(key);
                return;
            } catch (error) {
                log.warn(`GM_deleteValue failed for ${key}:`, error);
            }
        }
    }

    function extractChannelIdFromImageSrc(src) {
        if (typeof src !== "string") return null;
        const prefixIdx = src.indexOf(API.CHANNEL_IMG_PREFIX);
        if (prefixIdx === -1) return null;
        const remainder = src.slice(prefixIdx + API.CHANNEL_IMG_PREFIX.length);
        const firstSegment = remainder.split(/[/?#]/, 1)[0];
        if (!firstSegment) return null;
        return firstSegment.replace(/\.[a-z0-9]+$/i, "");
    }

    function isHolodexHost(hostname) {
        return hostname === API.HOLODEX_HOST || hostname.endsWith(`.${API.HOLODEX_HOST}`);
    }

    function matchHolodexApiRoute(method, parsedUrl) {
        if (!isHolodexHost(parsedUrl.hostname)) return null;
        const upperMethod = String(method || "GET").toUpperCase();
        const pathname = parsedUrl.pathname;

        if (upperMethod === "GET" && /^\/api\/v2\/users\/live\/?$/.test(pathname)) {
            return { kind: "users-live" };
        }

        if ((upperMethod === "GET" || upperMethod === "PATCH") && /^\/api\/v2\/users\/favorites\/?$/.test(pathname)) {
            return { kind: "users-favorites" };
        }

        if (upperMethod === "GET" && /^\/api\/v2\/users\/videos\/?$/.test(pathname)) {
            return {
                kind: "users-videos",
                offset: parseIntMin(parsedUrl.searchParams.get("offset"), 0, 0),
                limit: parseIntMin(parsedUrl.searchParams.get("limit"), 1, 24),
                typeParam: parsedUrl.searchParams.get("type") || "",
                toParam: parsedUrl.searchParams.get("to") || "",
            };
        }

        if (upperMethod === "GET") {
            const channelMatch = pathname.match(/^(\/api\/v2\/channels\/)([^/]+)(?:\/(videos|clips|collabs))?\/?$/);
            if (channelMatch) {
                return {
                    kind: "channel",
                    prefix: channelMatch[1],
                    channelId: safeDecodeURIComponent(channelMatch[2]),
                    subroute: channelMatch[3] || null,
                    offset: parseIntMin(parsedUrl.searchParams.get("offset"), 0, 0),
                    limit: parseIntMin(parsedUrl.searchParams.get("limit"), 1, 24),
                };
            }

            const videoMatch = pathname.match(/^(\/api\/v2\/videos\/)([^/]+)(?:\/(mentions|topic))?\/?$/);
            if (videoMatch) {
                return {
                    kind: "video",
                    prefix: videoMatch[1],
                    videoId: safeDecodeURIComponent(videoMatch[2]),
                    subroute: videoMatch[3] || null,
                };
            }
        }

        return null;
    }

    // =========================================================================
    // Tiered Local Storage Backend (IndexedDB primary + Sharded GM fallback)
    // =========================================================================

    function getIndexedDB() {
        try {
            if (typeof indexedDB !== "undefined" && indexedDB) return indexedDB;
        } catch {}
        try {
            if (typeof unsafeWindow !== "undefined" && unsafeWindow.indexedDB) return unsafeWindow.indexedDB;
        } catch {}
        return null;
    }

    function openCacheDatabase() {
        return new Promise((resolve) => {
            const idb = getIndexedDB();
            if (!idb) {
                resolve(null);
                return;
            }
            try {
                const req = idb.open(IDB_CONFIG.NAME, IDB_CONFIG.VERSION);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    for (const storeName of Object.values(IDB_CONFIG.STORES)) {
                        if (!db.objectStoreNames.contains(storeName)) {
                            db.createObjectStore(storeName);
                        }
                    }
                };
                req.onsuccess = () => {
                    const db = req.result;
                    db.onversionchange = () => {
                        try { db.close(); } catch {}
                        if (state.db === db) {
                            state.db = null;
                            state.gmNeedsFullSync = true;
                        }
                    };
                    resolve(db);
                };
                req.onerror = () => {
                    log.warn("IndexedDB unavailable; falling back to sharded GM storage.", req.error);
                    resolve(null);
                };
            } catch (error) {
                log.warn("IndexedDB open threw; falling back to sharded GM storage.", error);
                resolve(null);
            }
        });
    }

    function idbReadAll(db) {
        return new Promise((resolve, reject) => {
            const stores = Object.values(IDB_CONFIG.STORES);
            const tx = db.transaction(stores, "readonly");
            const out = { meta: null, streams: null, channels: {}, archives: {} };

            tx.onabort = () => reject(tx.error || new Error("IndexedDB read aborted"));
            tx.onerror = () => reject(tx.error || new Error("IndexedDB read error"));
            tx.oncomplete = () => resolve(out);

            const metaReq = tx.objectStore(IDB_CONFIG.STORES.META).get("state");
            metaReq.onsuccess = () => { out.meta = metaReq.result || null; };

            const streamsReq = tx.objectStore(IDB_CONFIG.STORES.STREAMS).get("live");
            streamsReq.onsuccess = () => { out.streams = Array.isArray(streamsReq.result) ? streamsReq.result : null; };

            const readStoreEntries = (storeName, target) => {
                const cursorReq = tx.objectStore(storeName).openCursor();
                cursorReq.onsuccess = () => {
                    const cursor = cursorReq.result;
                    if (cursor) {
                        target[String(cursor.key)] = cursor.value;
                        cursor.continue();
                    }
                };
            };
            readStoreEntries(IDB_CONFIG.STORES.CHANNELS, out.channels);
            readStoreEntries(IDB_CONFIG.STORES.ARCHIVES, out.archives);
        });
    }

    function idbCommitDelta(db, delta, { replaceAll = false } = {}) {
        return new Promise((resolve, reject) => {
            const storeNames = new Set();
            if (replaceAll) {
                for (const s of Object.values(IDB_CONFIG.STORES)) storeNames.add(s);
            } else {
                if (delta.meta) storeNames.add(IDB_CONFIG.STORES.META);
                if (delta.streams !== undefined) storeNames.add(IDB_CONFIG.STORES.STREAMS);
                if (delta.channels.size > 0 || delta.deletedChannels.size > 0) storeNames.add(IDB_CONFIG.STORES.CHANNELS);
                if (delta.archives.size > 0 || delta.deletedChannels.size > 0) storeNames.add(IDB_CONFIG.STORES.ARCHIVES);
            }

            if (storeNames.size === 0) {
                resolve();
                return;
            }

            const tx = db.transaction([...storeNames], "readwrite");
            tx.onabort = () => reject(tx.error || new Error("IndexedDB write aborted"));
            tx.onerror = () => reject(tx.error || new Error("IndexedDB write error"));
            tx.oncomplete = () => resolve();

            if (delta.meta) {
                tx.objectStore(IDB_CONFIG.STORES.META).put(delta.meta, "state");
            }
            if (delta.streams !== undefined) {
                tx.objectStore(IDB_CONFIG.STORES.STREAMS).put(delta.streams, "live");
            }
            if (storeNames.has(IDB_CONFIG.STORES.CHANNELS)) {
                const chStore = tx.objectStore(IDB_CONFIG.STORES.CHANNELS);
                if (replaceAll) chStore.clear();
                for (const [id, data] of delta.channels) chStore.put(data, id);
                if (!replaceAll) {
                    for (const id of delta.deletedChannels) chStore.delete(id);
                }
            }
            if (storeNames.has(IDB_CONFIG.STORES.ARCHIVES)) {
                const arStore = tx.objectStore(IDB_CONFIG.STORES.ARCHIVES);
                if (replaceAll) arStore.clear();
                for (const [id, videos] of delta.archives) arStore.put(videos, id);
                if (!replaceAll) {
                    for (const id of delta.deletedChannels) arStore.delete(id);
                }
            }
        });
    }

    function getGmArchiveKey(meta, channelId) {
        if (isPlainObject(meta?.archiveKeys) && typeof meta.archiveKeys[channelId] === "string") {
            return meta.archiveKeys[channelId];
        }
        return `${STORAGE_KEYS.SHARD_ARCHIVE_PREFIX}${channelId}`;
    }

    function withGmCacheLock(mode, operation) {
        const locks = typeof navigator !== "undefined" ? navigator.locks : null;
        return typeof locks?.request === "function"
            ? locks.request("holodex-proxy-gm-cache", { mode }, () => operation(true))
            : operation(false);
    }

    async function readGmCacheParts(meta) {
        // Require explicit commit marker written last so interrupted/partial snapshots are ignored
        if (!isPlainObject(meta) || meta.complete !== true) {
            return null;
        }
        if (meta.version === 3) {
            const { streams, channels, archives } = meta.snapshot || {};
            return Array.isArray(streams) && isPlainObject(channels) && isPlainObject(archives)
                ? { meta, streams, channels, archives }
                : null;
        }

        const streamsKey = typeof meta.streamsKey === "string" ? meta.streamsKey : STORAGE_KEYS.SHARD_STREAMS;
        const channelsKey = typeof meta.channelsKey === "string" ? meta.channelsKey : STORAGE_KEYS.SHARD_CHANNELS;

        const [streams, channels] = await Promise.all([
            GM_getValue(streamsKey, null),
            GM_getValue(channelsKey, null),
        ]);

        const channelIds = Array.isArray(meta.channelIds)
            ? meta.channelIds
            : isPlainObject(channels)
                ? Object.keys(channels)
                : [];

        const archives = {};
        await Promise.all(
            channelIds.map(async (id) => {
                const vids = await GM_getValue(getGmArchiveKey(meta, id), null);
                if (Array.isArray(vids)) archives[id] = vids;
            })
        );

        return {
            meta,
            streams: Array.isArray(streams) ? streams : [],
            channels: isPlainObject(channels) ? channels : {},
            archives,
        };
    }

    function gmShardedReadAll() {
        return withGmCacheLock("shared", async () =>
            readGmCacheParts(await GM_getValue(STORAGE_KEYS.SHARD_META, null))
        );
    }

    async function gmShardedCommitDelta(delta, prevMeta, { replaceAll, locked }) {
        const gen = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const meta = { ...delta.meta, savedAt: Date.now(), commitId: gen };
        if (!replaceAll && delta.streams === undefined && Number.isFinite(prevMeta?.lastStreamDataUpdate)) {
            meta.lastStreamDataUpdate = prevMeta.lastStreamDataUpdate;
        }
        if (!locked || prevMeta?.version === 3) {
            // Without a shared lock, one atomic value keeps the published snapshot self-contained.
            const previous = replaceAll ? null : await readGmCacheParts(prevMeta);
            const channels = { ...previous?.channels, ...Object.fromEntries(delta.channels) };
            const archives = { ...previous?.archives, ...Object.fromEntries(delta.archives) };
            for (const id of delta.deletedChannels) {
                delete channels[id];
                delete archives[id];
            }
            await GM_setValue(STORAGE_KEYS.SHARD_META, {
                ...meta,
                version: 3,
                snapshot: { streams: delta.streams ?? previous?.streams ?? [], channels, archives },
            });
            return;
        }

        const prevStreamsKey = typeof prevMeta?.streamsKey === "string" ? prevMeta.streamsKey : STORAGE_KEYS.SHARD_STREAMS;
        const prevChannelsKey = typeof prevMeta?.channelsKey === "string" ? prevMeta.channelsKey : STORAGE_KEYS.SHARD_CHANNELS;
        const prevChannelIds = Array.isArray(prevMeta?.channelIds)
            ? prevMeta.channelIds
            : replaceAll ? [] : Object.keys((await GM_getValue(prevChannelsKey, {})) || {});
        let nextStreamsKey = prevStreamsKey;
        let nextChannelsKey = prevChannelsKey;
        const nextArchiveKeys = replaceAll ? {} : (
            isPlainObject(prevMeta?.archiveKeys)
                ? { ...prevMeta.archiveKeys }
                : Object.fromEntries(prevChannelIds.map((id) => [id, getGmArchiveKey(prevMeta, id)]))
        );
        const dataOps = [];
        const keysToSweep = new Set();

        if (delta.streams !== undefined) {
            nextStreamsKey = `${STORAGE_KEYS.SHARD_STREAMS}_${gen}`;
            dataOps.push(GM_setValue(nextStreamsKey, delta.streams));
            if (prevStreamsKey !== nextStreamsKey) keysToSweep.add(prevStreamsKey);
        }

        const channelIds = new Set(replaceAll ? [] : prevChannelIds);
        if (replaceAll || delta.channels.size > 0 || delta.deletedChannels.size > 0) {
            const storedChannels = replaceAll ? {} : await GM_getValue(prevChannelsKey, {});
            const channels = { ...storedChannels, ...Object.fromEntries(delta.channels) };
            for (const id of delta.deletedChannels) delete channels[id];
            for (const id of Object.keys(channels)) channelIds.add(id);
            nextChannelsKey = `${STORAGE_KEYS.SHARD_CHANNELS}_${gen}`;
            dataOps.push(GM_setValue(nextChannelsKey, channels));
            if (prevChannelsKey !== nextChannelsKey) keysToSweep.add(prevChannelsKey);
        }

        for (const [id, videos] of delta.archives) {
            const newKey = `${STORAGE_KEYS.SHARD_ARCHIVE_PREFIX}${id}_${gen}`;
            nextArchiveKeys[id] = newKey;
            channelIds.add(id);
            dataOps.push(GM_setValue(newKey, videos));
            keysToSweep.add(getGmArchiveKey(prevMeta, id));
        }
        for (const id of delta.deletedChannels) {
            channelIds.delete(id);
            delete nextArchiveKeys[id];
        }
        for (const id of prevChannelIds) {
            if (!channelIds.has(id)) keysToSweep.add(getGmArchiveKey(prevMeta, id));
        }

        // Phase 1: Write all new/changed shards without mutating keys referenced by the previous snapshot
        if (dataOps.length > 0) {
            await Promise.all(dataOps);
        }

        // Phase 2: Atomically publish SHARD_META pointing at the new shard keys
        const metaPayload = {
            ...meta,
            version: 2,
            complete: true,
            channelIds: [...channelIds],
            streamsKey: nextStreamsKey,
            channelsKey: nextChannelsKey,
            archiveKeys: nextArchiveKeys,
        };
        await GM_setValue(STORAGE_KEYS.SHARD_META, metaPayload);

        // Phase 3: Best-effort cleanup of superseded keys after SHARD_META is safely committed
        keysToSweep.delete(nextStreamsKey);
        keysToSweep.delete(nextChannelsKey);
        for (const activeKey of Object.values(nextArchiveKeys)) {
            keysToSweep.delete(activeKey);
        }
        if (keysToSweep.size > 0) {
            await Promise.all([...keysToSweep].map((k) => safeGmDelete(k)));
        }
    }

    function clearShardedGmCache(meta, extraChannelIds) {
        return withGmCacheLock("exclusive", async (locked) => {
            if (!locked) return;
            const latest = await GM_getValue(STORAGE_KEYS.SHARD_META, null);
            if (!latest || latest.savedAt !== meta.savedAt || latest.commitId !== meta.commitId ||
                latest.streamsKey !== meta.streamsKey || latest.channelsKey !== meta.channelsKey) return;
            await deleteGmCacheKeys(meta, extraChannelIds);
        });
    }

    async function deleteGmCacheKeys(meta, extraChannelIds) {
        const keys = new Set([
            STORAGE_KEYS.SHARD_META,
            STORAGE_KEYS.SHARD_STREAMS,
            STORAGE_KEYS.SHARD_CHANNELS,
        ]);
        if (typeof meta?.streamsKey === "string") keys.add(meta.streamsKey);
        if (typeof meta?.channelsKey === "string") keys.add(meta.channelsKey);
        if (isPlainObject(meta?.archiveKeys)) {
            for (const key of Object.values(meta.archiveKeys)) {
                if (typeof key === "string") keys.add(key);
            }
        }
        const ids = [
            ...(Array.isArray(meta?.channelIds) ? meta.channelIds : []),
            ...extraChannelIds,
        ];
        for (const id of ids) {
            keys.add(getGmArchiveKey(meta, id));
            keys.add(`${STORAGE_KEYS.SHARD_ARCHIVE_PREFIX}${id}`);
        }
        await Promise.all([...keys].map((k) => safeGmDelete(k)));
    }

    // =========================================================================
    // Runtime State, Cache Hydration & Derived O(1) Indexes
    // =========================================================================

    function createEmptyCache() {
        return {
            streamsData: [],
            channelsData: {},
            lastStreamDataUpdate: 0,
            lastChannelDataUpdate: 0,
        };
    }

    function createEmptyDirtyTracker() {
        return {
            meta: false,
            streams: false,
            channels: new Set(),
            archives: new Set(),
            deletedChannels: new Set(),
        };
    }

    const state = {
        initialized: false,
        initPromise: null,
        settings: deepClone(DEFAULT_SETTINGS),
        cache: createEmptyCache(),
        db: null,                       // IndexedDB handle (null -> sharded GM fallback)
        gmNeedsFullSync: false,
        dirty: createEmptyDirtyTracker(),
        // Derived indexes (rebuilt, never persisted)
        youtubeById: new Map(),         // youtubeId -> { name, info }
        twitchByLower: new Map(),       // twitchLower -> { name, info }
        thumbnailByExactId: new Map(),  // youtubeId -> thumbnailUrl
        thumbnailByLowerId: new Map(),  // twitchLower -> thumbnailUrl
        trackedThumbCount: 0,
        videoById: new Map(),           // videoId -> hydrated videoObj
        pastVideosDesc: [],             // [{ video, ts }] sorted newest-first
        // TTL cache for confirmed 404 playlistNotFound responses
        missingPlaylists: new Map(),      // playlistId -> expiresAtMs
        // Backoff map so a repeatedly failing channel doesn't starve others under updateOneChannelAtATime
        recrawlBackoffUntil: new Map(),   // youtubeId -> expiresAtMs
        // Per-filter pagination cursors for /api/v2/users/videos so gap videos between pages are never skipped
        userVideosPageCursors: new Map(),
        persistQueue: Promise.resolve(),
        modalStylesInjected: false,
        activeModalCleanup: null,
        refreshModalStreams: null,
    };

    function getUpcomingDelayMs(cfg = state.settings) {
        return cfg.upcomingUpdateDelayMinutes * 60 * 1000;
    }

    function getChannelDelayMs(cfg = state.settings) {
        return cfg.channelDataUpdateDelayHours * 60 * 60 * 1000;
    }

    function markDirty({ meta = false, streams = false, channelId = null, archiveId = null, deletedChannelId = null } = {}) {
        if (meta) state.dirty.meta = true;
        if (streams) state.dirty.streams = true;
        if (channelId) {
            state.dirty.channels.add(channelId);
            state.dirty.deletedChannels.delete(channelId);
        }
        if (archiveId) {
            state.dirty.archives.add(archiveId);
            state.dirty.deletedChannels.delete(archiveId);
        }
        if (deletedChannelId) {
            state.dirty.deletedChannels.add(deletedChannelId);
            state.dirty.channels.delete(deletedChannelId);
            state.dirty.archives.delete(deletedChannelId);
        }
    }

    function markAllCacheDirty() {
        state.dirty.meta = true;
        state.dirty.streams = true;
        for (const chId of Object.keys(state.cache.channelsData)) {
            state.dirty.channels.add(chId);
            state.dirty.archives.add(chId);
        }
    }

    function hasPendingDirtyChanges() {
        return (
            state.dirty.meta ||
            state.dirty.streams ||
            state.dirty.channels.size > 0 ||
            state.dirty.archives.size > 0 ||
            state.dirty.deletedChannels.size > 0
        );
    }

    function rebuildChannelIndexes() {
        const youtubeById = new Map();
        const twitchByLower = new Map();
        const thumbnailByExactId = new Map();
        const thumbnailByLowerId = new Map();

        for (const [name, info] of Object.entries(state.settings.channelInfos || {})) {
            if (!info) continue;
            const thumb = typeof info.thumbnail === "string" && info.thumbnail.trim() ? info.thumbnail.trim() : "";

            if (info.youtube) {
                youtubeById.set(info.youtube, { name, info });
                if (thumb) thumbnailByExactId.set(info.youtube, thumb);
            }
            if (info.twitch) {
                const lower = info.twitch.toLowerCase();
                twitchByLower.set(lower, { name, info });
                if (thumb) thumbnailByLowerId.set(lower, thumb);
            }
        }

        state.youtubeById = youtubeById;
        state.twitchByLower = twitchByLower;
        state.thumbnailByExactId = thumbnailByExactId;
        state.thumbnailByLowerId = thumbnailByLowerId;
    }

    function hydrateCacheFromParts({ meta, streams, channels, archives }) {
        const cache = createEmptyCache();
        let needsRepair = false;

        cache.lastStreamDataUpdate = Number.isFinite(meta?.lastStreamDataUpdate) ? meta.lastStreamDataUpdate : 0;
        cache.lastChannelDataUpdate = Number.isFinite(meta?.lastChannelDataUpdate) ? meta.lastChannelDataUpdate : 0;

        if (Array.isArray(streams)) {
            const seenStreamIds = new Set();
            for (const rawStream of streams) {
                if (!rawStream || typeof rawStream !== "object" || !rawStream.id || seenStreamIds.has(rawStream.id)) {
                    needsRepair = true;
                    continue;
                }
                seenStreamIds.add(rawStream.id);
                if (isTwitchPlaceholder(rawStream)) {
                    // Ensure legacy Twitch placeholders carry credits & description
                    const patched = {
                        ...rawStream,
                        description: typeof rawStream.description === "string" ? rawStream.description : "",
                        credits: isPlainObject(rawStream.credits)
                            ? rawStream.credits
                            : { datasource: { name: "Twitch", link: rawStream.link || "https://twitch.tv" } },
                    };
                    cache.streamsData.push(patched);
                } else {
                    const chId = rawStream.channel?.id || rawStream.channel_id || "";
                    const chData = channels?.[chId] || null;
                    const stub = buildChannelStub(chId, chData, state.youtubeById.get(chId));
                    const norm = normalizeVideoRecord(rawStream, chId, isPlainObject(rawStream.channel) ? { ...stub, ...rawStream.channel } : stub);
                    if (norm) cache.streamsData.push(norm);
                }
            }
        }

        const allChannelIds = new Set([
            ...Object.keys(channels || {}),
            ...Object.keys(archives || {}),
        ]);

        for (const chId of allChannelIds) {
            const rawChData = channels?.[chId];
            const channelData = normalizeChannelData(rawChData);
            const stub = buildChannelStub(chId, channelData, state.youtubeById.get(chId));

            const rawVideos = Array.isArray(archives?.[chId]) ? archives[chId] : [];
            const hydratedVideos = [];
            for (const rawVid of rawVideos) {
                if (!rawVid || !rawVid.id || isTwitchPlaceholder(rawVid)) {
                    needsRepair = true;
                    continue;
                }
                const norm = normalizeVideoRecord(rawVid, chId, stub);
                if (norm) hydratedVideos.push(norm);
            }

            const cleanedVideos = mergeAndSortVideos([], hydratedVideos, { excludePlaceholders: true });
            if (cleanedVideos.length !== rawVideos.length) {
                needsRepair = true;
            }

            cache.channelsData[chId] = {
                channelData,
                videos: cleanedVideos,
            };
        }

        return { cache, needsRepair };
    }

    function splitLegacyMonolith(rawLegacy) {
        const channels = {};
        const archives = {};
        if (isPlainObject(rawLegacy?.channelsData)) {
            for (const [chId, entry] of Object.entries(rawLegacy.channelsData)) {
                if (!isPlainObject(entry)) continue;
                channels[chId] = isPlainObject(entry.channelData) ? entry.channelData : {};
                archives[chId] = Array.isArray(entry.videos) ? entry.videos : [];
            }
        }
        return {
            meta: {
                lastStreamDataUpdate: Number.isFinite(rawLegacy?.lastStreamDataUpdate) ? rawLegacy.lastStreamDataUpdate : 0,
                lastChannelDataUpdate: Number.isFinite(rawLegacy?.lastChannelDataUpdate) ? rawLegacy.lastChannelDataUpdate : 0,
            },
            streams: Array.isArray(rawLegacy?.streamsData) ? rawLegacy.streamsData : [],
            channels,
            archives,
        };
    }

    // Pure in-memory index rebuild (NO storage writes; publishes page-window globals)
    function rebuildVideoIndexes() {
        const videoById = new Map();
        const flatVideos = [];
        const pastEntries = [];
        const channelsData = state.cache?.channelsData || {};

        for (const entry of Object.values(channelsData)) {
            if (!entry || !Array.isArray(entry.videos)) continue;
            for (const video of entry.videos) {
                if (!video || !video.id || videoById.has(video.id)) continue;
                videoById.set(video.id, video);
                flatVideos.push(video);
                if (video.status === "past") {
                    const ts = parseTimestamp(video.available_at || video.published_at);
                    if (ts > 0) pastEntries.push({ video, ts });
                }
            }
        }

        pastEntries.sort((a, b) => b.ts - a.ts);

        state.videoById = videoById;
        state.pastVideosDesc = pastEntries;
        unsafeWindow.HolodexProxyDetails = state.cache;
        unsafeWindow.HolodexProxyVideoTemp = flatVideos;
    }

    function buildFullCacheSnapshotDelta() {
        const channels = new Map();
        const archives = new Map();

        for (const [chId, entry] of Object.entries(state.cache.channelsData)) {
            channels.set(chId, deepClone(entry?.channelData || {}));
            archives.set(chId, compactArchiveForStorage(entry?.videos || []));
        }

        return {
            meta: {
                version: 1,
                complete: true,
                savedAt: Date.now(),
                lastStreamDataUpdate: state.cache.lastStreamDataUpdate,
                lastChannelDataUpdate: state.cache.lastChannelDataUpdate,
            },
            streams: deepClone(state.cache.streamsData),
            channels,
            archives,
            deletedChannels: new Set(),
        };
    }

    function buildDirtyDelta(dirty) {
        // Always include meta on every commit so `savedAt` stays authoritative across backends
        const delta = {
            meta: {
                version: 1,
                complete: true,
                savedAt: Date.now(),
                lastStreamDataUpdate: state.cache.lastStreamDataUpdate,
                lastChannelDataUpdate: state.cache.lastChannelDataUpdate,
            },
            streams: dirty.streams ? deepClone(state.cache.streamsData) : undefined,
            channels: new Map(),
            archives: new Map(),
            deletedChannels: new Set(dirty.deletedChannels),
        };

        for (const chId of dirty.channels) {
            const entry = state.cache.channelsData[chId];
            if (entry) delta.channels.set(chId, deepClone(entry.channelData || {}));
        }

        for (const chId of dirty.archives) {
            const entry = state.cache.channelsData[chId];
            if (entry) delta.archives.set(chId, compactArchiveForStorage(entry.videos));
        }

        return delta;
    }

    function restoreDirtyBackup(dirtyBackup) {
        if (!dirtyBackup) return;
        if (dirtyBackup.meta) state.dirty.meta = true;
        if (dirtyBackup.streams) state.dirty.streams = true;
        for (const id of dirtyBackup.channels) {
            if (!state.dirty.deletedChannels.has(id)) state.dirty.channels.add(id);
        }
        for (const id of dirtyBackup.archives) {
            if (!state.dirty.deletedChannels.has(id)) state.dirty.archives.add(id);
        }
        for (const id of dirtyBackup.deletedChannels) {
            if (!state.dirty.channels.has(id) && !state.dirty.archives.has(id)) state.dirty.deletedChannels.add(id);
        }
    }

    function persistDirtyCache({ forceFullReplaceIdb = false } = {}) {
        // Choose the active backend and snapshot dirty state INSIDE the serialized queue so
        // an earlier IDB failure switching to GM never leaves a queued delta with a stale payload.
        const nextOp = state.persistQueue
            .catch(() => {})
            .then(async () => {
                const needGmFull = !state.db && state.gmNeedsFullSync;
                if (!forceFullReplaceIdb && !needGmFull && !hasPendingDirtyChanges()) {
                    return { ok: true };
                }

                if (state.db) {
                    const dirtyBackup = state.dirty;
                    state.dirty = createEmptyDirtyTracker();
                    try {
                        const delta = forceFullReplaceIdb ? buildFullCacheSnapshotDelta() : buildDirtyDelta(dirtyBackup);
                        await idbCommitDelta(state.db, delta, { replaceAll: forceFullReplaceIdb });
                        return { ok: true, backend: "idb" };
                    } catch (error) {
                        log.error("IndexedDB write failed; switching session to sharded GM storage with full snapshot:", error);
                        try { state.db.close?.(); } catch {}
                        state.db = null;
                        state.gmNeedsFullSync = true;
                        restoreDirtyBackup(dirtyBackup);
                    }
                }

                let dirtyBackup;
                try {
                    return await withGmCacheLock("exclusive", async (locked) => {
                        const latest = await GM_getValue(STORAGE_KEYS.SHARD_META, null);
                        if (forceFullReplaceIdb) state.gmNeedsFullSync = true;
                        const replaceAll = state.gmNeedsFullSync || latest?.complete !== true;
                        dirtyBackup = state.dirty;
                        state.dirty = createEmptyDirtyTracker();
                        const delta = replaceAll ? buildFullCacheSnapshotDelta() : buildDirtyDelta(dirtyBackup);
                        await gmShardedCommitDelta(delta, latest, { replaceAll, locked });
                        state.gmNeedsFullSync = false;
                        return { ok: true, backend: "gm-sharded" };
                    });
                } catch (error) {
                    log.error("Error persisting userscript cache:", error);
                    restoreDirtyBackup(dirtyBackup);
                    return { ok: false, error };
                }
            });

        state.persistQueue = nextOp.then(() => undefined, () => undefined);
        return nextOp;
    }

    function isStreamForActiveChannel(stream, activeYoutubeIds, activeTwitchLower) {
        if (!stream || !stream.id) return false;
        if (isTwitchPlaceholder(stream)) {
            const twitchLogin = extractTwitchLoginFromStream(stream);
            return twitchLogin ? activeTwitchLower.has(twitchLogin) : false;
        }
        const chId = stream.channel?.id || stream.channel_id;
        return Boolean(chId && activeYoutubeIds.has(chId));
    }

    function pruneInactiveChannelsFromCache(activeYoutubeIds, activeTwitchLower) {
        let changed = false;

        for (const cachedYtId of Object.keys(state.cache.channelsData)) {
            if (!activeYoutubeIds.has(cachedYtId)) {
                log.info(`Removing inactive channel ${cachedYtId} from cache.`);
                delete state.cache.channelsData[cachedYtId];
                markDirty({ deletedChannelId: cachedYtId });
                changed = true;
            }
        }

        const prevStreamsLen = state.cache.streamsData.length;
        state.cache.streamsData = state.cache.streamsData.filter((stream) =>
            isStreamForActiveChannel(stream, activeYoutubeIds, activeTwitchLower)
        );
        if (state.cache.streamsData.length !== prevStreamsLen) {
            markDirty({ streams: true });
            changed = true;
        }

        return changed;
    }

    async function loadSettings() {
        let raw = null;
        try {
            raw = await GM_getValue(STORAGE_KEYS.SETTINGS, null);
        } catch (error) {
            log.error("Error reading settings from GM storage, falling back to defaults:", error);
        }

        state.settings = normalizeSettings(raw);
        rebuildChannelIndexes();
        log.info("Settings loaded.");
    }

    async function loadCache() {
        state.db = await openCacheDatabase();

        let idbData = null;
        if (state.db) {
            try {
                const candidate = await idbReadAll(state.db);
                const hasData =
                    Boolean(candidate.meta) ||
                    Boolean(candidate.streams) ||
                    Object.keys(candidate.channels).length > 0 ||
                    Object.keys(candidate.archives).length > 0;
                if (hasData) {
                    idbData = candidate;
                }
            } catch (error) {
                log.error("Error reading IndexedDB cache:", error);
                try { state.db.close?.(); } catch {}
                state.db = null;
            }
        }

        let shardedData = null;
        try {
            shardedData = await gmShardedReadAll();
        } catch (error) {
            log.error("Error reading sharded GM cache:", error);
        }

        // If both IndexedDB and sharded GM have valid caches, prefer whichever has the newer savedAt
        let storedParts = null;
        let loadedFromSharded = false;
        if (idbData && shardedData) {
            const idbSavedAt = Number(idbData.meta?.savedAt) || 0;
            const gmSavedAt = Number(shardedData.meta?.savedAt) || 0;
            if (gmSavedAt > idbSavedAt) {
                storedParts = shardedData;
                loadedFromSharded = true;
                log.info("Loaded newer cache from sharded GM storage over stale IndexedDB.");
            } else {
                storedParts = idbData;
                log.info("Loaded cache from IndexedDB.");
            }
        } else if (idbData) {
            storedParts = idbData;
            log.info("Loaded cache from IndexedDB.");
        } else if (shardedData) {
            storedParts = shardedData;
            loadedFromSharded = true;
            log.info("Loaded cache from sharded GM storage.");
        }

        if (storedParts) {
            const { cache, needsRepair } = hydrateCacheFromParts(storedParts);
            state.cache = cache;
            rebuildVideoIndexes();
            if (loadedFromSharded && state.db) {
                log.info("Syncing newer sharded GM cache into IndexedDB.");
                // Replace per-channel IDB stores atomically so previously cleared channels cannot resurrect
                const res = await persistDirtyCache({ forceFullReplaceIdb: true });
                if (res.ok && res.backend === "idb") {
                    await clearShardedGmCache(shardedData.meta, Object.keys(shardedData.archives || {}));
                }
            } else if (needsRepair) {
                log.info("Normalized cache entries; persisting repaired state.");
                markAllCacheDirty();
                const res = await persistDirtyCache();
                if (res.ok && res.backend === "idb" && shardedData) {
                    await clearShardedGmCache(shardedData.meta, Object.keys(shardedData.archives || {}));
                }
            } else if (idbData && shardedData && state.db) {
                // Clean up obsolete sharded GM copy once IndexedDB is confirmed authoritative
                await clearShardedGmCache(shardedData.meta, Object.keys(shardedData.archives || {}));
            }
            return;
        }

        // One-time migration from legacy monolithic `HolodexProxyDetails` GM key
        let legacyRaw = null;
        try {
            legacyRaw = await GM_getValue(STORAGE_KEYS.LEGACY_CACHE, null);
        } catch (error) {
            log.error("Error reading legacy GM cache:", error);
        }

        if (isPlainObject(legacyRaw)) {
            const { cache } = hydrateCacheFromParts(splitLegacyMonolith(legacyRaw));
            state.cache = cache;
            rebuildVideoIndexes();
            markAllCacheDirty();
            const res = await persistDirtyCache();
            if (res.ok) {
                await safeGmDelete(STORAGE_KEYS.LEGACY_CACHE);
                log.info(
                    `Migrated legacy cache (${Object.keys(cache.channelsData).length} channels, ${state.videoById.size} videos) to ${state.db ? "IndexedDB" : "sharded GM storage"}.`
                );
            } else {
                log.warn("Legacy cache migration failed to persist; keeping HolodexProxyDetails intact for retry.");
            }
            return;
        }

        state.cache = createEmptyCache();
        rebuildVideoIndexes();
        markDirty({ meta: true, streams: true });
        await persistDirtyCache();
        log.info(`Initialized new cache in ${state.db ? "IndexedDB" : "sharded GM storage"}.`);
    }

    // =========================================================================
    // XHR Interception (Installed synchronously at document-start)
    // =========================================================================

    const XHR_META = Symbol("holodexProxyXhrMeta");
    const XHR_LISTENER = Symbol("holodexProxyXhrListener");

    function buildSyntheticTwitchChannelData(entry) {
        const name = entry.name;
        const info = entry.info;
        return {
            id: info.twitch,
            name,
            english_name: name,
            description: "",
            photo: info.thumbnail || "",
            thumbnail: info.thumbnail || null,
            banner: "",
            org: "Independents",
            suborg: "",
            group: "",
            lang: null,
            published_at: "",
            view_count: "0",
            video_count: "0",
            subscriber_count: "0",
            comments_crawled_at: "",
            updated_at: new Date().toISOString(),
            yt_uploads_id: "",
            crawled_at: "",
            type: "vtuber",
            clip_count: 0,
            twitter: info.twitter || "",
            inactive: false,
            created_at: "",
            top_topics: [],
            yt_handle: null,
            twitch: info.twitch,
            yt_name_history: [],
        };
    }

    function buildFavoriteEntries() {
        const favorites = [];
        for (const [name, info] of Object.entries(state.settings.channelInfos || {})) {
            if (!info) continue;
            const ytId = info.youtube;
            const twitchId = info.twitch;
            const channelData = ytId ? state.cache.channelsData[ytId]?.channelData : null;

            if (ytId && channelData && channelData.id) {
                favorites.push({
                    id: channelData.id,
                    name: channelData.name,
                    english_name: channelData.english_name,
                    photo: channelData.photo,
                    type: channelData.type,
                    subscriber_count: channelData.subscriber_count,
                    video_count: channelData.video_count,
                    clip_count: channelData.clip_count,
                    twitter: channelData.twitter || info.twitter || "",
                    twitch: channelData.twitch || twitchId || null,
                    org: channelData.org,
                    inactive: channelData.inactive,
                    group: channelData.group ?? "",
                });
            } else if (twitchId) {
                favorites.push({
                    id: twitchId,
                    name,
                    english_name: name,
                    photo: info.thumbnail || "",
                    type: "vtuber",
                    subscriber_count: 0,
                    video_count: 0,
                    clip_count: 0,
                    twitter: info.twitter || "",
                    twitch: twitchId,
                    org: "Independents",
                    inactive: false,
                    group: "",
                });
            }
        }
        return favorites;
    }

    function prunePaginationCursors(now) {
        for (const [key, cursor] of state.userVideosPageCursors) {
            if (now - cursor.updatedAt > TIMINGS.CURSOR_TTL_MS) {
                state.userVideosPageCursors.delete(key);
            }
        }
        while (state.userVideosPageCursors.size > LIMITS.MAX_PAGINATION_CURSORS) {
            const oldestKey = state.userVideosPageCursors.keys().next().value;
            state.userVideosPageCursors.delete(oldestKey);
        }
    }

    function transformMergeRouteResponse(route, oldResponse) {
        if (route.kind === "users-live") {
            if (!Array.isArray(oldResponse)) {
                log.warn("Invalid data for /users/live merge.", oldResponse);
                return undefined;
            }
            const seen = new Set(oldResponse.map((v) => v?.id).filter(Boolean));
            const extras = [];
            for (const stream of state.cache.streamsData || []) {
                if (!stream || !stream.id || seen.has(stream.id)) continue;
                if (!isStreamForActiveChannel(stream, state.youtubeById, state.twitchByLower)) continue;
                seen.add(stream.id);
                extras.push(stream);
            }
            return oldResponse.concat(extras);
        }

        if (route.kind === "users-favorites") {
            if (!Array.isArray(oldResponse)) return undefined;
            const seen = new Set(oldResponse.map((ch) => ch?.id).filter(Boolean));
            const extras = [];
            for (const ch of buildFavoriteEntries()) {
                if (!ch.id || seen.has(ch.id)) continue;
                seen.add(ch.id);
                extras.push(ch);
            }
            return oldResponse.concat(extras);
        }

        if (route.kind === "users-videos") {
            // Do not inject streams into the Clips tab (`type=clip`)
            if (route.typeParam) {
                const requestedTypes = route.typeParam.split(",").map((s) => s.trim().toLowerCase());
                if (!requestedTypes.includes("stream") && !requestedTypes.includes("placeholder")) {
                    return undefined;
                }
            }

            const isBareArray = Array.isArray(oldResponse);
            if (!isBareArray && (!isPlainObject(oldResponse) || !Array.isArray(oldResponse.items))) {
                return undefined;
            }

            const now = Date.now();
            prunePaginationCursors(now);

            const oldItems = isBareArray ? oldResponse : oldResponse.items;
            const toTs = route.toParam ? parseTimestamp(route.toParam) : 0;
            const filterKey = `${route.typeParam}|${route.toParam}`;

            let cursor = state.userVideosPageCursors.get(filterKey);
            if (!cursor || route.offset === 0) {
                cursor = {
                    boundaries: new Map(),
                    emittedByOffset: new Map(), // videoId -> offset where emitted
                    overlapIds: new Set(),
                    exhaustedOffset: null,
                    lastEarliestTs: null,
                    updatedAt: now,
                };
                state.userVideosPageCursors.set(filterKey, cursor);
            } else {
                cursor.updatedAt = now;
            }

            const past = state.pastVideosDesc;
            const eligibleStart = toTs > 0 ? lowerBoundDesc(past, toTs) : 0;
            const eligibleCount = past.length - eligibleStart;

            if (oldItems.length === 0) {
                // Anchor the custom tail at the first empty native page so short final native pages never skip custom rows
                if (cursor.exhaustedOffset === null) {
                    cursor.exhaustedOffset = route.offset;
                }
                const tailOffset = Math.max(0, route.offset - cursor.exhaustedOffset);
                const startIdx =
                    cursor.lastEarliestTs !== null
                        ? Math.max(eligibleStart, lowerBoundDesc(past, cursor.lastEarliestTs))
                        : eligibleStart;

                const slice = [];
                let skipped = 0;
                for (let i = startIdx; i < past.length && slice.length < route.limit; i++) {
                    const video = past[i].video;
                    if (cursor.emittedByOffset.has(video.id) || cursor.overlapIds.has(video.id)) continue;
                    if (skipped < tailOffset) {
                        skipped++;
                        continue;
                    }
                    slice.push(video);
                }

                if (isBareArray) return slice;
                const baseTotal = typeof oldResponse.total === "number" ? oldResponse.total : 0;
                const consistentTotal = Math.max(0, baseTotal + eligibleCount - cursor.overlapIds.size);
                return {
                    ...oldResponse,
                    items: slice,
                    total: Math.max(consistentTotal, slice.length),
                };
            }

            let earliestTs = Infinity;
            let latestTs = -Infinity;
            const oldIds = new Set();

            for (const video of oldItems) {
                if (video?.id) {
                    oldIds.add(video.id);
                    const cached = state.videoById.get(video.id);
                    if (cached && cached.status === "past") {
                        const cachedTs = parseTimestamp(cached.available_at || cached.published_at);
                        if (cachedTs > 0 && (toTs === 0 || cachedTs <= toTs)) {
                            cursor.overlapIds.add(video.id);
                        }
                    }
                }
                const ts = parseTimestamp(video?.available_at);
                if (ts > 0) {
                    if (ts < earliestTs) earliestTs = ts;
                    if (ts > latestTs) latestTs = ts;
                }
            }

            const matchingCustom = [];
            if (earliestTs !== Infinity && latestTs !== -Infinity) {
                // Upper bound uses previous page's earliestTs when available so custom videos
                // falling in the timestamp gap between native pages are included on the next page.
                const upperBoundTs =
                    route.offset === 0
                        ? Infinity
                        : cursor.boundaries.has(route.offset)
                            ? cursor.boundaries.get(route.offset)
                            : latestTs;

                const startIdx =
                    upperBoundTs === Infinity
                        ? eligibleStart
                        : Math.max(eligibleStart, lowerBoundDesc(past, upperBoundTs));
                const endIdx = upperBoundDesc(past, earliestTs);

                for (let i = startIdx; i < endIdx; i++) {
                    const video = past[i].video;
                    if (oldIds.has(video.id)) continue;
                    const prevOffset = cursor.emittedByOffset.get(video.id);
                    if (prevOffset !== undefined && prevOffset !== route.offset) continue;
                    cursor.emittedByOffset.set(video.id, route.offset);
                    matchingCustom.push(video);
                }

                cursor.boundaries.set(route.offset + oldItems.length, earliestTs);
                cursor.lastEarliestTs = earliestTs;
            }

            const baseTotal = typeof oldResponse.total === "number" ? oldResponse.total : oldItems.length;
            const consistentTotal = Math.max(0, baseTotal + eligibleCount - cursor.overlapIds.size);

            if (matchingCustom.length === 0) {
                if (isBareArray) return undefined;
                if (eligibleCount === 0) return undefined;
                return {
                    ...oldResponse,
                    total: Math.max(consistentTotal, oldItems.length),
                };
            }

            const mergedItems = mergeAndSortVideos(oldItems, matchingCustom);
            if (isBareArray) return mergedItems;

            return {
                ...oldResponse,
                items: mergedItems,
                total: Math.max(consistentTotal, mergedItems.length),
            };
        }

        return undefined;
    }

    function resolveCustomChannelTarget(route) {
        const channelId = route.channelId;
        if (!channelId) return null;
        if (state.youtubeById.has(channelId) && channelId in state.cache.channelsData) {
            const entry = state.cache.channelsData[channelId];
            // Channel detail route requires populated channelData.id (don't serve 200 null)
            if (!route.subroute && !entry?.channelData?.id) return null;
            return { type: "youtube", entry };
        }
        const twitchEntry = state.twitchByLower.get(channelId.toLowerCase());
        if (twitchEntry) {
            const ytId = twitchEntry.info.youtube;
            const ytCrawled = Boolean(ytId && state.cache.channelsData[ytId]?.channelData?.id);
            if (!ytId || !ytCrawled) {
                return { type: "twitch", entry: twitchEntry };
            }
        }
        return null;
    }

    function getCachedYouTubeVideo(videoId) {
        return state.cache.streamsData.find((stream) => stream.id === videoId && !isTwitchPlaceholder(stream))
            || state.videoById.get(videoId);
    }

    function isKnownCustomRoute(route) {
        if (route.kind === "channel") return resolveCustomChannelTarget(route) !== null;
        if (route.kind === "video") return Boolean(getCachedYouTubeVideo(route.videoId));
        return false;
    }

    function buildCustomRouteResponse(route) {
        if (route.kind === "channel") {
            const target = resolveCustomChannelTarget(route);
            if (!target) return { matched: false };

            if (target.type === "youtube") {
                const { entry } = target;
                if (!route.subroute) {
                    return { matched: true, status: 200, body: entry.channelData };
                }
                if (route.subroute === "videos") {
                    const allVideos = Array.isArray(entry?.videos) ? entry.videos : [];
                    const validVideos = allVideos.filter((v) => v && (v.available_at || v.published_at));
                    const sliced = validVideos.slice(route.offset, route.offset + route.limit);
                    return {
                        matched: true,
                        status: 200,
                        body: { items: sliced, total: validVideos.length },
                    };
                }
                return { matched: true, status: 200, body: { items: [], total: 0 } };
            }

            if (!route.subroute) {
                return {
                    matched: true,
                    status: 200,
                    body: buildSyntheticTwitchChannelData(target.entry),
                };
            }
            return { matched: true, status: 200, body: { items: [], total: 0 } };
        }

        if (route.kind === "video") {
            const videoId = route.videoId;
            const cachedVideo = getCachedYouTubeVideo(videoId);
            if (!cachedVideo) {
                return { matched: false };
            }

            if (route.subroute === "mentions") {
                return { matched: true, status: 200, body: [] };
            }
            if (route.subroute === "topic") {
                return {
                    matched: true,
                    status: 200,
                    body: { topic_id: null, topic_approver_id: null },
                };
            }

            // Shallow copy so enriching .channel never mutates the shared cache object
            const channelId = cachedVideo.channel?.id;
            const fullChannel = channelId ? state.cache.channelsData[channelId]?.channelData : null;
            return {
                matched: true,
                status: 200,
                body: {
                    ...cachedVideo,
                    description: typeof cachedVideo.description === "string" ? cachedVideo.description : "",
                    clips: Array.isArray(cachedVideo.clips) ? cachedVideo.clips : [],
                    channel: fullChannel && fullChannel.id ? fullChannel : cachedVideo.channel,
                },
            };
        }

        return { matched: false };
    }

    function isJsonCompatibleResponseType(responseType) {
        return !responseType || responseType === "text" || responseType === "json";
    }

    function buildRewrittenDummyHref(route, parsedUrl) {
        const dummyId = route.kind === "channel" ? API.DUMMY_CHANNEL_ID : API.DUMMY_VIDEO_ID;
        const rewrittenUrl = new URL(parsedUrl.href);
        rewrittenUrl.pathname = `${route.prefix}${dummyId}${route.subroute ? `/${route.subroute}` : ""}`;
        return rewrittenUrl.href;
    }

    function applyXhrOverride(xhr, body, statusOverride) {
        if (statusOverride !== undefined) {
            Object.defineProperty(xhr, "status", {
                value: statusOverride,
                writable: true,
                configurable: true,
            });
        }

        if (xhr.responseType === "json") {
            Object.defineProperty(xhr, "response", {
                value: body,
                writable: true,
                configurable: true,
            });
            return;
        }

        const serialized = JSON.stringify(body);
        Object.defineProperty(xhr, "response", {
            value: serialized,
            writable: true,
            configurable: true,
        });
        Object.defineProperty(xhr, "responseText", {
            value: serialized,
            writable: true,
            configurable: true,
        });
    }

    function resetXhrOverrides(xhr) {
        try { delete xhr.response; } catch {}
        try { delete xhr.responseText; } catch {}
        try { delete xhr.status; } catch {}
    }

    function handleXhrReadyStateChange() {
        const meta = this[XHR_META];
        if (!meta || meta.handled || this.readyState !== 4 || this.status === 0) {
            return;
        }
        meta.handled = true;

        if (!state.initialized || !isJsonCompatibleResponseType(this.responseType)) {
            return;
        }

        const { route } = meta;

        if (route.kind === "channel" || route.kind === "video") {
            const result = buildCustomRouteResponse(route);
            if (result.matched) {
                applyXhrOverride(this, result.body, result.status);
            } else if (meta.rewritten) {
                log.warn(`Custom ${route.kind} target no longer in cache; returning 404.`);
                applyXhrOverride(this, { message: "Not found" }, 404);
            }
            return;
        }

        // Merge routes: only transform successful responses
        if (this.status < 200 || this.status >= 300) {
            return;
        }

        let oldResponse;
        if (this.responseType === "json") {
            oldResponse = this.response;
        } else {
            try {
                oldResponse = JSON.parse(this.responseText);
            } catch (error) {
                log.error(`Failed to parse JSON response for ${meta.href} (status ${this.status}):`, error);
                return;
            }
        }

        const newResponse = transformMergeRouteResponse(route, oldResponse);
        if (newResponse !== undefined) {
            applyXhrOverride(this, newResponse);
        }
    }

    function installXhrInterceptor() {
        const XHR = (typeof unsafeWindow !== "undefined" && unsafeWindow.XMLHttpRequest) || window.XMLHttpRequest;
        if (!XHR || !XHR.prototype) {
            log.error("XMLHttpRequest unavailable; cannot install proxy interceptor.");
            return;
        }

        const origOpen = XHR.prototype.open;
        const origSend = XHR.prototype.send;
        const origAbort = XHR.prototype.abort;
        const origSetRequestHeader = XHR.prototype.setRequestHeader;
        const origAddEventListener = XHR.prototype.addEventListener;

        function ensureXhrListener(xhr) {
            if (!xhr[XHR_LISTENER]) {
                xhr[XHR_LISTENER] = true;
                origAddEventListener.call(xhr, "readystatechange", handleXhrReadyStateChange);
            }
        }

        function reopenWithPreservedConfig(xhr, openArgs, headers) {
            const savedResponseType = xhr.responseType;
            origOpen.apply(xhr, openArgs);
            if (savedResponseType && xhr.responseType !== savedResponseType) {
                try { xhr.responseType = savedResponseType; } catch {}
            }
            if (origSetRequestHeader && headers.length > 0) {
                for (const [name, value] of headers) {
                    try { origSetRequestHeader.call(xhr, name, value); } catch {}
                }
            }
        }

        if (typeof origAddEventListener === "function") {
            XHR.prototype.addEventListener = function (type) {
                if (type === "readystatechange" || type === "load" || type === "loadend") {
                    // Register proxy override listener ahead of caller listeners even if attached before open()
                    ensureXhrListener(this);
                }
                return origAddEventListener.apply(this, arguments);
            };
        }

        if (typeof origSetRequestHeader === "function") {
            XHR.prototype.setRequestHeader = function (name, value) {
                const meta = this[XHR_META];
                if (meta) meta.headers.push([name, value]);
                return origSetRequestHeader.apply(this, arguments);
            };
        }

        XHR.prototype.open = function (method, url, async) {
            if (this[XHR_META]) {
                // Invalidate any previously queued deferred send on this reused XHR instance
                this[XHR_META].aborted = true;
                resetXhrOverrides(this);
                this[XHR_META] = null;
            }

            const openArgs = Array.from(arguments);
            let parsedUrl = null;
            try {
                const base = (typeof window !== "undefined" && window.location?.href) || "https://holodex.net/";
                parsedUrl = url instanceof URL ? new URL(url.href) : new URL(String(url), base);
            } catch {
                return origOpen.apply(this, openArgs);
            }

            const route = matchHolodexApiRoute(method, parsedUrl);
            if (!route) {
                return origOpen.apply(this, openArgs);
            }

            let rewritten = false;
            const actualOpenArgs = openArgs.slice();

            if (state.initialized && (route.kind === "channel" || route.kind === "video")) {
                if (!isKnownCustomRoute(route)) {
                    return origOpen.apply(this, openArgs);
                }
                if (isJsonCompatibleResponseType(this.responseType)) {
                    log.info(
                        `Intercepted request to Custom ${route.kind === "channel" ? "Channel" : "Video"} ID: ${route.channelId || route.videoId}`
                    );
                    actualOpenArgs[1] = buildRewrittenDummyHref(route, parsedUrl);
                    rewritten = true;
                }
            }

            this[XHR_META] = {
                route,
                parsedUrl,
                href: parsedUrl.href,
                openArgs,
                headers: [],
                async: arguments.length < 3 ? true : async !== false,
                rewritten,
                handled: false,
                aborted: false,
            };

            ensureXhrListener(this);
            return origOpen.apply(this, actualOpenArgs);
        };

        XHR.prototype.send = function () {
            const meta = this[XHR_META];
            if (!meta) {
                return origSend.apply(this, arguments);
            }

            const finalizeTransportAndSend = (sendArgs) => {
                if (meta.route.kind === "channel" || meta.route.kind === "video") {
                    const shouldRewrite =
                        state.initialized &&
                        isJsonCompatibleResponseType(this.responseType) &&
                        isKnownCustomRoute(meta.route);

                    if (shouldRewrite && !meta.rewritten) {
                        const rewrittenArgs = meta.openArgs.slice();
                        rewrittenArgs[1] = buildRewrittenDummyHref(meta.route, meta.parsedUrl);
                        reopenWithPreservedConfig(this, rewrittenArgs, meta.headers);
                        meta.rewritten = true;
                    } else if (!shouldRewrite && meta.rewritten) {
                        // Caller switched to a non-text/non-JSON responseType (e.g. "blob") after open()
                        reopenWithPreservedConfig(this, meta.openArgs, meta.headers);
                        meta.rewritten = false;
                    }
                }
                return origSend.apply(this, sendArgs);
            };

            if (!state.initialized && meta.async && state.initPromise) {
                const sendArgs = Array.from(arguments);
                state.initPromise.finally(() => {
                    // Verify this request still owns this XHR instance (guards against reopen/abort)
                    if (meta.aborted || this[XHR_META] !== meta) return;
                    try {
                        finalizeTransportAndSend(sendArgs);
                    } catch (error) {
                        log.error("Deferred XHR send failed:", error);
                    }
                });
                return;
            }

            return finalizeTransportAndSend(arguments);
        };

        XHR.prototype.abort = function () {
            const meta = this[XHR_META];
            if (meta) meta.aborted = true;
            return origAbort.apply(this, arguments);
        };
    }

    // =========================================================================
    // YouTube Data API v3 Provider
    // =========================================================================

    function classifyYouTubeApiError(status, bodyText) {
        let reason = "";
        try {
            const parsed = JSON.parse(bodyText);
            reason = parsed?.error?.errors?.[0]?.reason || parsed?.error?.status || "";
        } catch {}

        const quotaOrKey =
            (status === 403 &&
                (reason === "quotaExceeded" ||
                    reason === "dailyLimitExceeded" ||
                    reason === "keyInvalid" ||
                    reason === "accessNotConfigured")) ||
            (status === 400 && (reason === "keyInvalid" || (reason === "badRequest" && bodyText.includes("API key"))));

        const playlistNotFound =
            status === 404 && (!reason || reason === "playlistNotFound" || reason === "channelNotFound");

        return { status, reason, quotaOrKey, playlistNotFound };
    }

    function isPlaylistCachedMissing(playlistId, now) {
        const expiresAt = state.missingPlaylists.get(playlistId);
        if (!expiresAt) return false;
        if (now >= expiresAt) {
            state.missingPlaylists.delete(playlistId);
            return false;
        }
        return true;
    }

    function clearMissingPlaylistsForChannel(youtubeId) {
        if (!youtubeId || !youtubeId.startsWith("UC")) return;
        const suffix = youtubeId.substring(2);
        for (const prefix of Object.values(PLAYLIST_PREFIXES)) {
            state.missingPlaylists.delete(`${prefix}${suffix}`);
        }
    }

    function parseYouTubeVideoItem(item, { streamMode }) {
        if (!item || !item.id || !item.snippet) return null;
        const snippet = item.snippet;
        const lsd = item.liveStreamingDetails || null;
        const isLive = snippet.liveBroadcastContent || "none";

        if (streamMode && isLive === "none" && !lsd?.scheduledStartTime && !lsd?.actualStartTime) {
            return null;
        }

        const channelId = snippet.channelId || "";
        const cachedChannelData = state.cache.channelsData[channelId]?.channelData || null;
        const channelEntry = state.youtubeById.get(channelId);
        const startScheduled = (streamMode || isLive !== "none")
            ? (lsd?.scheduledStartTime || lsd?.actualStartTime || snippet.publishedAt || "")
            : (snippet.publishedAt || "");

        const channelStub = buildChannelStub(channelId, cachedChannelData, channelEntry);
        if (snippet.channelTitle) {
            channelStub.name = snippet.channelTitle;
            channelStub.english_name = snippet.channelTitle;
        }
        const result = {
            id: item.id,
            title: snippet.title || "",
            type: "stream",
            published_at: snippet.publishedAt || "",
            available_at: startScheduled,
            duration: 0,
            status: isLive === "none" ? "past" : isLive,
            start_scheduled: startScheduled,
            live_viewers: isLive === "live" ? (Number.parseInt(lsd?.concurrentViewers, 10) || 0) : 0,
            description: typeof snippet.description === "string" ? snippet.description : "",
            channel: channelStub,
        };

        if (isLive === "live") {
            log.info(`Live stream detected: ${item.id} (${result.title})`);
            // Always populate start_actual on live streams so Holodex's 2-hour cutoff never hides them
            result.start_actual = lsd?.actualStartTime || startScheduled || new Date().toISOString();
        } else if (isLive === "none") {
            if (streamMode || lsd?.actualStartTime || lsd?.actualEndTime) {
                result.start_actual = lsd?.actualStartTime || snippet.publishedAt || "";
                if (lsd?.actualEndTime) {
                    result.end_actual = lsd.actualEndTime;
                }
                const startMs = parseTimestamp(lsd?.actualStartTime);
                const endMs = parseTimestamp(lsd?.actualEndTime);
                if (startMs > 0 && endMs >= startMs) {
                    result.duration = Math.round((endMs - startMs) / 1000);
                } else {
                    result.duration = parseIsoDuration(item.contentDetails?.duration);
                }
            } else {
                result.duration = parseIsoDuration(item.contentDetails?.duration);
            }
            result.clips = [];
        }

        return result;
    }

    async function fetchYtVideosDetails(videoIds, apiKey, { streamMode = true, shouldContinue } = {}) {
        const uniqueIds = [...new Set((videoIds || []).filter((id) => typeof id === "string" && id))];

        const outcome = {
            videos: [],
            missingIds: new Set(),
            failedIds: new Set(),
            quotaExceeded: false,
        };

        if (!apiKey) {
            log.error("YouTube API key is not set. Skipping video details fetch.");
            for (const id of uniqueIds) outcome.failedIds.add(id);
            return outcome;
        }
        if (uniqueIds.length === 0) return outcome;

        for (let i = 0; i < uniqueIds.length; i += API.YT_BATCH_SIZE) {
            if (shouldContinue && !shouldContinue()) break;
            const chunk = uniqueIds.slice(i, i + API.YT_BATCH_SIZE);
            if (outcome.quotaExceeded) {
                for (const id of chunk) outcome.failedIds.add(id);
                continue;
            }

            const params = new URLSearchParams({
                part: "snippet,liveStreamingDetails,contentDetails",
                id: chunk.join(","),
                key: apiKey,
            });
            const url = `${API.YT_BASE_URL}/videos?${params.toString()}`;

            try {
                const { ok, status, text: responseText } = await fetchWithTimeout(url, {}, { asText: true });

                if (!ok) {
                    const errInfo = classifyYouTubeApiError(status, responseText);
                    log.error(
                        `YouTube API error (${status}) fetching video chunk ${i / API.YT_BATCH_SIZE}. IDs: ${chunk.join(",")}. Response:`,
                        responseText
                    );
                    for (const id of chunk) outcome.failedIds.add(id);
                    if (errInfo.quotaOrKey) {
                        outcome.quotaExceeded = true;
                    }
                    continue;
                }

                const data = JSON.parse(responseText);
                if (!Array.isArray(data?.items)) {
                    log.error(`Unexpected YouTube videos.list payload for chunk ${i / API.YT_BATCH_SIZE}.`);
                    for (const id of chunk) outcome.failedIds.add(id);
                    continue;
                }

                const returnedIds = new Set();
                for (const item of data.items) {
                    if (item?.id) returnedIds.add(item.id);
                    try {
                        const parsed = parseYouTubeVideoItem(item, { streamMode });
                        if (parsed) outcome.videos.push(parsed);
                    } catch (itemError) {
                        log.error(`Error parsing YouTube video item ${item?.id || "unknown"}:`, itemError);
                        if (item?.id) outcome.failedIds.add(item.id);
                    }
                }

                // Only IDs absent from a 200 OK response are confirmed unavailable/deleted
                for (const id of chunk) {
                    if (!returnedIds.has(id)) {
                        outcome.missingIds.add(id);
                    }
                }
            } catch (error) {
                log.error(`Error fetching video chunk ${i / API.YT_BATCH_SIZE} (IDs: ${chunk.join(",")}):`, error);
                for (const id of chunk) outcome.failedIds.add(id);
            }
        }

        return outcome;
    }

    async function fetchYtPlaylistVideoIds(
        channelIds,
        apiKey,
        mode,
        { maxItems = null, bypassMissingCache = false, quotaState = { exceeded: false }, shouldContinue } = {}
    ) {
        const result = {
            videoIds: [],
            failedChannelIds: new Set(),
            quotaExceeded: false,
        };

        if (!apiKey) {
            log.error("YouTube API key is not set. Skipping playlist fetch.");
            for (const id of channelIds || []) result.failedChannelIds.add(id);
            return result;
        }

        const playlistPrefix = PLAYLIST_PREFIXES[mode];
        if (!playlistPrefix) {
            log.error(`Invalid YouTube playlist mode: ${mode}`);
            return result;
        }

        const uniqueChannelIds = [...new Set((channelIds || []).filter(Boolean))];
        if (uniqueChannelIds.length === 0) return result;

        const now = Date.now();
        const collected = new Set();

        await mapWithConcurrency(uniqueChannelIds, LIMITS.YT_PLAYLIST_CONCURRENCY, async (channelId) => {
            if (quotaState.exceeded || result.quotaExceeded) {
                result.quotaExceeded = true;
                result.failedChannelIds.add(channelId);
                return;
            }
            if (!channelId.startsWith("UC")) {
                log.warn(`Invalid YouTube channel ID: ${channelId}. Skipping.`);
                return;
            }

            const playlistId = `${playlistPrefix}${channelId.substring(2)}`;
            if (!bypassMissingCache && isPlaylistCachedMissing(playlistId, now)) {
                return;
            }

            const channelName = state.youtubeById.get(channelId)?.name || channelId;
            log.info(`Fetching YouTube playlist for ${channelName} (${channelId}, ${mode}, maxItems=${maxItems ?? "all"})`);

            let nextPageToken = null;
            let fetchedCount = 0;

            try {
                while (true) {
                    if (shouldContinue && !shouldContinue()) break;
                    if (quotaState.exceeded || result.quotaExceeded) {
                        result.quotaExceeded = true;
                        result.failedChannelIds.add(channelId);
                        return;
                    }
                    const maxResults =
                        maxItems !== null ? Math.min(API.YT_BATCH_SIZE, maxItems - fetchedCount) : API.YT_BATCH_SIZE;
                    if (maxItems !== null && maxResults <= 0) break;

                    const params = new URLSearchParams({
                        part: "snippet",
                        maxResults: String(maxResults),
                        playlistId,
                        key: apiKey,
                    });
                    if (nextPageToken) params.set("pageToken", nextPageToken);

                    const { ok, status, text: responseText } = await fetchWithTimeout(
                        `${API.YT_BASE_URL}/playlistItems?${params.toString()}`,
                        {},
                        { asText: true }
                    );

                    if (!ok) {
                        const errInfo = classifyYouTubeApiError(status, responseText);
                        if (errInfo.playlistNotFound) {
                            state.missingPlaylists.set(playlistId, Date.now() + TIMINGS.MISSING_PLAYLIST_TTL_MS);
                            if (OPTIONAL_PLAYLIST_PREFIXES.has(playlistPrefix)) {
                                const label = playlistPrefix === "UUSH" ? "Shorts" : "Members-only";
                                log.warn(
                                    `${label} playlist ${playlistId} not found (404). Expected if channel has no ${label.toLowerCase()} content.`
                                );
                            } else {
                                log.warn(`Playlist ${playlistId} not found (404).`);
                            }
                            return;
                        }
                        if (errInfo.quotaOrKey) {
                            quotaState.exceeded = true;
                            result.quotaExceeded = true;
                        }
                        log.error(`YouTube API error (${status}) fetching playlist ${playlistId}:`, responseText);
                        result.failedChannelIds.add(channelId);
                        return;
                    }

                    const data = JSON.parse(responseText);
                    if (!Array.isArray(data?.items)) {
                        log.error(`Unexpected playlistItems payload for ${playlistId}.`);
                        result.failedChannelIds.add(channelId);
                        return;
                    }

                    state.missingPlaylists.delete(playlistId);

                    for (const item of data.items) {
                        const vid = item?.snippet?.resourceId?.videoId;
                        if (vid) collected.add(vid);
                        fetchedCount++;
                        if (maxItems !== null && fetchedCount >= maxItems) break;
                    }

                    if ((maxItems !== null && fetchedCount >= maxItems) || !data.nextPageToken || (shouldContinue && !shouldContinue())) {
                        break;
                    }
                    nextPageToken = data.nextPageToken;
                    await sleep(TIMINGS.PLAYLIST_PAGE_DELAY_MS);
                }
            } catch (error) {
                log.error(`Error fetching playlist ${playlistId}:`, error);
                result.failedChannelIds.add(channelId);
            }
        });

        result.videoIds = [...collected];
        return result;
    }

    async function fetchYtChannelsDetails(channelIds, apiKey) {
        const uniqueIds = [...new Set((channelIds || []).filter((id) => typeof id === "string" && id.startsWith("UC")))];
        const outcome = {
            channels: new Map(),
            missingIds: new Set(),
            quotaExceeded: false,
        };

        if (!apiKey) {
            log.error("YouTube API key is not set. Skipping channel details fetch.");
            return outcome;
        }
        if (uniqueIds.length === 0) return outcome;

        for (let i = 0; i < uniqueIds.length; i += API.YT_BATCH_SIZE) {
            if (outcome.quotaExceeded) break;
            const chunk = uniqueIds.slice(i, i + API.YT_BATCH_SIZE);

            const params = new URLSearchParams({
                part: "contentDetails,id,snippet,statistics,brandingSettings",
                id: chunk.join(","),
                key: apiKey,
            });

            try {
                const { ok, status, text: responseText } = await fetchWithTimeout(
                    `${API.YT_BASE_URL}/channels?${params.toString()}`,
                    {},
                    { asText: true }
                );

                if (!ok) {
                    const errInfo = classifyYouTubeApiError(status, responseText);
                    log.error(`YouTube API error (${status}) fetching channel details:`, responseText);
                    if (errInfo.quotaOrKey) outcome.quotaExceeded = true;
                    continue;
                }

                const data = JSON.parse(responseText);
                if (!Array.isArray(data?.items)) {
                    log.error("Unexpected YouTube channels.list payload.");
                    continue;
                }

                const returnedIds = new Set();
                for (const item of data.items) {
                    if (item?.id) {
                        returnedIds.add(item.id);
                        outcome.channels.set(item.id, item);
                    }
                }
                for (const id of chunk) {
                    if (!returnedIds.has(id)) outcome.missingIds.add(id);
                }
            } catch (error) {
                log.error(`Error fetching channel details for chunk ${chunk.join(",")}:`, error);
            }
        }

        return outcome;
    }

    function buildHolodexChannelData(youtubeId, item, channelInfo, existingChannelData) {
        const snippet = item.snippet || {};
        const stats = item.statistics || {};
        const thumbs = snippet.thumbnails || {};
        const nowIso = new Date().toISOString();
        const customUrl = typeof snippet.customUrl === "string" && snippet.customUrl.trim() ? snippet.customUrl.trim() : null;

        return {
            id: youtubeId,
            name: snippet.title || "",
            english_name: snippet.title || "",
            description: snippet.description || "",
            photo: thumbs.high?.url || thumbs.medium?.url || thumbs.default?.url || existingChannelData?.photo || "",
            thumbnail: thumbs.default?.url || null,
            banner: item.brandingSettings?.image?.bannerExternalUrl || "",
            org: "Independents",
            suborg: "",
            group: "",
            lang: null,
            published_at: snippet.publishedAt || "",
            view_count: stats.viewCount || "0",
            video_count: stats.videoCount || "0",
            subscriber_count: stats.subscriberCount || "0",
            comments_crawled_at: "",
            updated_at: nowIso,
            recrawled_at: existingChannelData?.recrawled_at || "",
            yt_uploads_id: item.contentDetails?.relatedPlaylists?.uploads || "",
            crawled_at: "",
            type: "vtuber",
            clip_count: 0,
            twitter: channelInfo?.twitter || "",
            inactive: false,
            created_at: "",
            top_topics: [],
            yt_handle: customUrl ? [customUrl] : null,
            twitch: channelInfo?.twitch || null,
            yt_name_history: [],
        };
    }

    // =========================================================================
    // Twitch Provider
    // =========================================================================

    function extractLiveTwitchBroadcast(html) {
        const scriptRegex = /<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
        let match;
        let sawValidJsonLd = false;

        while ((match = scriptRegex.exec(html)) !== null) {
            let parsed;
            try {
                parsed = JSON.parse(match[1]);
                sawValidJsonLd = true;
            } catch {
                continue;
            }

            const candidates = [];
            const collect = (node) => {
                if (!node || typeof node !== "object") return;
                if (Array.isArray(node)) {
                    for (const item of node) collect(item);
                } else if (node["@graph"]) {
                    collect(node["@graph"]);
                } else {
                    candidates.push(node);
                }
            };
            collect(parsed);

            for (const node of candidates) {
                const pubs = Array.isArray(node.publication)
                    ? node.publication
                    : node.publication
                        ? [node.publication]
                        : [];

                const livePub = pubs.find((pub) => pub && pub.isLiveBroadcast === true);
                if (!livePub) continue;

                const startDate = livePub.startDate || node.uploadDate;
                if (!startDate) continue;

                return {
                    status: "live",
                    startDate,
                    title: node.description || node.name || "",
                };
            }
        }

        // Distinguish a real offline Twitch channel page from an interstitial/challenge/error page
        const looksLikeTwitchPage =
            sawValidJsonLd ||
            /twitch\.tv|og:site_name["']\s+content=["']Twitch|twilight/i.test(html);
        return { status: looksLikeTwitchPage ? "offline" : "unknown" };
    }

    async function checkTwitchThumbnailLive(thumbUrl) {
        try {
            let resp = await fetchWithTimeout(thumbUrl, { method: "HEAD" });
            if (resp.status === 405) {
                resp = await fetchWithTimeout(thumbUrl, { method: "GET" });
            }
            if (resp.redirected || resp.status === 404) {
                return { status: "offline" };
            }
            if (resp.ok) {
                return { status: "live" };
            }
            log.warn(`Twitch thumbnail probe returned HTTP ${resp.status} for ${thumbUrl}; treating as uncertain.`);
            return { status: "unknown" };
        } catch (error) {
            log.warn(`Twitch thumbnail probe failed for ${thumbUrl}; treating as uncertain:`, error);
            return { status: "unknown" };
        }
    }

    async function checkTwitch(channelEntries) {
        const outcome = {
            streams: [],
            failedLogins: new Set(),
        };

        if (!channelEntries || channelEntries.length === 0) return outcome;

        const seenLogins = new Set();
        const uniqueEntries = [];
        for (const entry of channelEntries) {
            const login = entry.info?.twitch?.toLowerCase();
            if (!login || seenLogins.has(login)) continue;
            seenLogins.add(login);
            uniqueEntries.push({ ...entry, login });
        }

        await mapWithConcurrency(uniqueEntries, LIMITS.TWITCH_CONCURRENCY, async ({ name, info, login }) => {
            const twitchChannelId = info.twitch;
            const youtubeChannelId = info.youtube;
            const twitchUrl = `https://twitch.tv/${encodeURIComponent(twitchChannelId)}`;
            log.info(`Fetching Twitch data for ${twitchChannelId}`);

            const response = await gmFetch(twitchUrl);
            if (!response.ok || !response.text) {
                log.warn(`Twitch fetch failed for ${twitchChannelId} (status ${response.status}).`);
                outcome.failedLogins.add(login);
                return;
            }

            const broadcast = extractLiveTwitchBroadcast(response.text);
            if (broadcast.status === "offline") {
                return;
            }
            if (broadcast.status === "unknown") {
                log.warn(`Twitch response for ${twitchChannelId} lacked recognizable page metadata; preserving last-known status.`);
                outcome.failedLogins.add(login);
                return;
            }

            const thumbUrl = `https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-1280x720.jpg`;
            const thumbCheck = await checkTwitchThumbnailLive(thumbUrl);
            if (thumbCheck.status === "offline") {
                log.info(`Twitch thumbnail redirected for ${twitchChannelId}; treating as offline.`);
                return;
            }
            if (thumbCheck.status === "unknown") {
                outcome.failedLogins.add(login);
                return;
            }

            const link = `https://twitch.tv/${twitchChannelId}`;
            outcome.streams.push({
                id: createStableTwitchVideoId(login, broadcast.startDate),
                title: broadcast.title || `${twitchChannelId} live`,
                type: "placeholder",
                available_at: broadcast.startDate,
                duration: 0,
                status: "live",
                start_scheduled: broadcast.startDate,
                start_actual: broadcast.startDate,
                description: "",
                channel: {
                    id: youtubeChannelId || twitchChannelId,
                    name,
                    org: "Independents",
                    suborg: "",
                    group: "",
                    type: "vtuber",
                    photo: info.thumbnail || "",
                    english_name: name,
                },
                link,
                certainty: "certain",
                thumbnail: thumbUrl,
                placeholderType: "external-stream",
                credits: {
                    datasource: {
                        name: "Twitch",
                        link,
                    },
                },
            });
        });

        return outcome;
    }

    // =========================================================================
    // Holodex Live UI Refresh Helper (Optional, Best-Effort)
    // =========================================================================

    function notifyHolodexUi({ refreshFavorites = false, refreshLive = false } = {}) {
        try {
            const pageDoc = (typeof unsafeWindow !== "undefined" && unsafeWindow.document) || document;
            const appEl = pageDoc?.getElementById?.("app");
            const store = appEl?.__vue__?.$store;
            if (!store || typeof store.dispatch !== "function") return;
            if (!store.getters?.isLoggedIn) return;

            if (refreshFavorites) {
                Promise.resolve(store.dispatch("favorites/fetchFavorites")).catch(() => {});
            }
            if (refreshLive) {
                Promise.resolve(store.dispatch("favorites/fetchLive", { force: true })).catch(() => {});
            }
        } catch {
            // Silently ignore cross-context / non-mounted Vue states
        }
    }

    // =========================================================================
    // Update Coordinator (Single-Flight Scheduler + Archive Recrawler)
    // =========================================================================

    const coordinator = {
        timerId: null,
        inFlight: null,
        pendingRequest: null,
    };

    function clearScheduledUpdate() {
        if (coordinator.timerId !== null) {
            clearTimeout(coordinator.timerId);
            coordinator.timerId = null;
        }
    }

    function scheduleNextUpdate() {
        clearScheduledUpdate();
        const delayMs = getUpcomingDelayMs();
        log.info(`Scheduling next background update check in ${Math.round(delayMs / 1000)} seconds.`);
        coordinator.timerId = setTimeout(() => {
            requestUpdate({ forceLive: false, liveOnly: false, reconcileChannels: false });
        }, delayMs);
    }

    function mergeUpdateRequest(existing, incoming) {
        if (!existing) return { ...incoming };
        return {
            forceLive: Boolean(existing.forceLive || incoming.forceLive),
            liveOnly: Boolean(existing.liveOnly && incoming.liveOnly),
            reconcileChannels: Boolean(existing.reconcileChannels || incoming.reconcileChannels),
        };
    }

    async function drainPendingUpdateRequests() {
        while (coordinator.pendingRequest) {
            const nextReq = coordinator.pendingRequest;
            coordinator.pendingRequest = null;
            try {
                await executeUpdateCycle(nextReq);
            } catch (error) {
                log.error("Unhandled error during queued update cycle:", error);
            }
        }
    }

    function runExclusiveUpdate(taskFn) {
        clearScheduledUpdate();
        const runPromise = (async () => {
            let result;
            try {
                result = await taskFn();
            } catch (error) {
                log.error("Unhandled error during update cycle:", error);
                result = { ok: false, partial: false, error };
            }
            try {
                await drainPendingUpdateRequests();
            } finally {
                coordinator.inFlight = null;
                scheduleNextUpdate();
            }
            return result;
        })();
        coordinator.inFlight = runPromise;
        return runPromise;
    }

    async function waitForInFlightUpdate() {
        while (coordinator.inFlight) {
            try { await coordinator.inFlight; } catch {}
        }
    }

    function requestUpdate(options = {}) {
        const req = {
            forceLive: Boolean(options.forceLive),
            liveOnly: Boolean(options.liveOnly),
            reconcileChannels: Boolean(options.reconcileChannels),
        };

        if (coordinator.inFlight) {
            coordinator.pendingRequest = mergeUpdateRequest(coordinator.pendingRequest, req);
            return coordinator.inFlight;
        }

        return runExclusiveUpdate(() => executeUpdateCycle(req));
    }

    function getCachedLiveOrUpcomingYouTubeIds(activeYoutube) {
        const ids = new Set();
        for (const stream of state.cache.streamsData) {
            if (!isTwitchPlaceholder(stream) && activeYoutube.has(stream.channel?.id || stream.channel_id)) {
                ids.add(stream.id);
            }
        }
        for (const ytId of activeYoutube.keys()) {
            const entry = state.cache.channelsData[ytId];
            if (!entry || !Array.isArray(entry.videos)) continue;
            for (const video of entry.videos) {
                if (!video || !video.id || isTwitchPlaceholder(video)) continue;
                if (video.status === "live" || video.status === "upcoming") {
                    ids.add(video.id);
                }
            }
        }
        return ids;
    }

    function isPreservedStreamFresh(stream, now) {
        if (stream.status === "live") {
            const startedMs = parseTimestamp(stream.start_actual || stream.available_at || stream.start_scheduled);
            return startedMs === 0 || now - startedMs <= TIMINGS.MAX_PRESERVED_LIVE_AGE_MS;
        }
        if (stream.status === "upcoming") {
            const scheduledMs = parseTimestamp(stream.start_scheduled || stream.available_at);
            return scheduledMs === 0 || now - scheduledMs <= TIMINGS.MAX_PRESERVED_UPCOMING_GRACE_MS;
        }
        return false;
    }

    async function refreshLiveAndStatus(snapshot, { forceLive }) {
        const now = Date.now();
        const timeSinceLastStream = now - (state.cache.lastStreamDataUpdate || 0);
        const upcomingDelayMs = getUpcomingDelayMs(snapshot.settings);

        if (!forceLive && timeSinceLastStream <= upcomingDelayMs) {
            const nextSec = Math.round((upcomingDelayMs - timeSinceLastStream) / 1000);
            log.info(`Upcoming/live stream data is up to date. Next check in ${nextSec} seconds.`);
            return {
                ok: true,
                partial: false,
                archiveChanged: false,
                streamsChanged: false,
                liveChanged: false,
                quotaExceeded: false,
            };
        }

        log.info("Updating upcoming/live stream data and cached live/upcoming statuses...");

        const ytChannelIds = [...snapshot.youtubeById.keys()];
        const twitchEntries = [...snapshot.twitchByLower.values()];
        const apiKey = snapshot.settings.youtubeApiKey;
        const sharedQuotaState = { exceeded: false };

        // 1. Discover YouTube live/upcoming IDs (capped at LIMITS.LIVE_PLAYLIST_LIMIT) and Twitch live streams in parallel
        const [publicLiveRes, membersLiveRes, twitchRes] = await Promise.all([
            apiKey && ytChannelIds.length > 0
                ? fetchYtPlaylistVideoIds(ytChannelIds, apiKey, "stream", {
                      maxItems: LIMITS.LIVE_PLAYLIST_LIMIT,
                      bypassMissingCache: false,
                      quotaState: sharedQuotaState,
                  })
                : Promise.resolve({ videoIds: [], failedChannelIds: new Set(), quotaExceeded: false }),
            apiKey && ytChannelIds.length > 0
                ? fetchYtPlaylistVideoIds(ytChannelIds, apiKey, "membersonlylive", {
                      maxItems: LIMITS.LIVE_PLAYLIST_LIMIT,
                      bypassMissingCache: false,
                      quotaState: sharedQuotaState,
                  })
                : Promise.resolve({ videoIds: [], failedChannelIds: new Set(), quotaExceeded: false }),
            checkTwitch(twitchEntries),
        ]);

        let quotaExceeded = Boolean(sharedQuotaState.exceeded || publicLiveRes.quotaExceeded || membersLiveRes.quotaExceeded);

        // 2. Gather cached live/upcoming YT IDs so discovery + status transitions share deduplicated videos.list batches
        const cachedStatusIds = apiKey && !quotaExceeded ? getCachedLiveOrUpcomingYouTubeIds(snapshot.youtubeById) : [];
        const allYtIdsToCheck = [
            ...new Set([...publicLiveRes.videoIds, ...membersLiveRes.videoIds, ...cachedStatusIds]),
        ];

        const ytDetails =
            apiKey && !quotaExceeded && allYtIdsToCheck.length > 0
                ? await fetchYtVideosDetails(allYtIdsToCheck, apiKey, { streamMode: true })
                : { videos: [], missingIds: new Set(), failedIds: new Set(allYtIdsToCheck), quotaExceeded };

        if (ytDetails.quotaExceeded) quotaExceeded = true;

        // Guard against channels removed while requests were in flight
        const currentActiveYt = state.youtubeById;
        const currentActiveTwitch = state.twitchByLower;

        // 3. Reconcile YouTube video transitions (live/upcoming -> past, updates, confirmed removals)
        const updatedVideosByChannel = new Map();
        const freshLiveStreamsById = new Map();
        const confirmedEndedIds = new Set();

        for (const video of ytDetails.videos) {
            const chId = video.channel?.id;
            if (!chId || !currentActiveYt.has(chId)) continue;

            if (!updatedVideosByChannel.has(chId)) {
                updatedVideosByChannel.set(chId, []);
            }
            updatedVideosByChannel.get(chId).push(video);

            if (video.status === "live" || video.status === "upcoming") {
                freshLiveStreamsById.set(video.id, video);
            } else {
                confirmedEndedIds.add(video.id);
            }
        }

        const scrapeArchives = snapshot.settings.scrapeArchives && state.settings.scrapeArchives;
        let archiveChanged = false;
        for (const chId of currentActiveYt.keys()) {
            const existingEntry = state.cache.channelsData[chId];
            const updates = updatedVideosByChannel.get(chId);

            if (!existingEntry && (!updates || !scrapeArchives)) continue;

            const entry = existingEntry || { channelData: {}, videos: [] };
            let videos = entry.videos;
            let archiveTouched = false;

            if (ytDetails.missingIds.size > 0) {
                const beforeLen = videos.length;
                videos = videos.filter((v) => v && !ytDetails.missingIds.has(v.id));
                if (videos.length < beforeLen) {
                    log.info(`Removed ${beforeLen - videos.length} unavailable cached video(s) for ${chId}.`);
                    archiveTouched = true;
                }
            }

            if (updates && updates.length > 0) {
                const existingById = new Map();
                for (const v of videos) {
                    if (v && v.id) existingById.set(v.id, v);
                }
                const eligibleUpdates = scrapeArchives ? updates : updates.filter((video) => existingById.has(video.id));
                const hasRealDelta = eligibleUpdates.some((u) => hasVideoRecordChanged(existingById.get(u.id), u));
                if (hasRealDelta) {
                    videos = mergeAndSortVideos(videos, eligibleUpdates, { excludePlaceholders: true });
                    archiveTouched = true;
                }
            }

            if (archiveTouched || !existingEntry) {
                entry.videos = videos;
                state.cache.channelsData[chId] = entry;
                markDirty({ archiveId: archiveTouched ? chId : null, channelId: !existingEntry ? chId : null });
                archiveChanged = true;
            }
        }

        // 4. Assemble streamsData, preserving fresh last-known entries for transiently failed channels/videos
        const previousStreams = Array.isArray(state.cache.streamsData) ? state.cache.streamsData : [];
        const prevSignature = previousStreams.map((s) => `${s?.id}:${s?.status}:${s?.title}`).sort().join("|");
        const nextStreamsById = new Map();
        const reconcileNow = Date.now();

        for (const prev of previousStreams) {
            if (!prev || !prev.id || isTwitchPlaceholder(prev)) continue;
            const chId = prev.channel?.id;
            if (!chId || !currentActiveYt.has(chId)) continue;
            // A confirmed per-video status lookup (ended or deleted) overrides a failed discovery playlist
            if (confirmedEndedIds.has(prev.id) || ytDetails.missingIds.has(prev.id)) continue;

            const playlistFailed =
                publicLiveRes.failedChannelIds.has(chId) || membersLiveRes.failedChannelIds.has(chId);
            const videoFailed = ytDetails.failedIds.has(prev.id);

            // Preserve previous YT live/upcoming streams if discovery/status failed OR quota aborted the pass
            if ((quotaExceeded || playlistFailed || videoFailed) && isPreservedStreamFresh(prev, reconcileNow)) {
                nextStreamsById.set(prev.id, prev);
            }
        }

        for (const [id, video] of freshLiveStreamsById) {
            nextStreamsById.set(id, video);
        }

        for (const prev of previousStreams) {
            if (!isTwitchPlaceholder(prev)) continue;
            const login = extractTwitchLoginFromStream(prev);
            if (
                login &&
                currentActiveTwitch.has(login) &&
                twitchRes.failedLogins.has(login) &&
                isPreservedStreamFresh(prev, reconcileNow)
            ) {
                nextStreamsById.set(prev.id, prev);
            }
        }

        for (const stream of twitchRes.streams) {
            const login = extractTwitchLoginFromStream(stream);
            if (login && currentActiveTwitch.has(login)) {
                nextStreamsById.set(stream.id, stream);
            }
        }

        state.cache.streamsData = [...nextStreamsById.values()];
        state.cache.lastStreamDataUpdate = Date.now();
        markDirty({ meta: true, streams: true });

        const nextSignature = state.cache.streamsData.map((s) => `${s?.id}:${s?.status}:${s?.title}`).sort().join("|");
        const hadErrors =
            quotaExceeded ||
            publicLiveRes.failedChannelIds.size > 0 ||
            membersLiveRes.failedChannelIds.size > 0 ||
            ytDetails.failedIds.size > 0 ||
            twitchRes.failedLogins.size > 0;

        log.info(`Live/Upcoming update complete. Active streams: ${state.cache.streamsData.length}.`);

        return {
            ok: !hadErrors,
            partial: hadErrors && (freshLiveStreamsById.size > 0 || twitchRes.streams.length > 0),
            archiveChanged,
            streamsChanged: true,
            liveChanged: nextSignature !== prevSignature,
            quotaExceeded,
        };
    }

    async function refreshYouTubeChannel(
        youtubeId,
        channelName,
        apiKey,
        { channelApiItem, channelApiStatus, bypassMissingCache, scrapeArchives }
    ) {
        const entry = { ...(state.cache.channelsData[youtubeId] || { channelData: {}, videos: [] }) };
        let detailsOk = false;
        let hadVideoErrors = false;
        let quotaExceeded = false;
        const shouldScrapeArchives = () => scrapeArchives && state.settings.scrapeArchives;

        // Check live settings (not stale snapshot) before mutating cache
        const liveEntryBefore = state.youtubeById.get(youtubeId);
        if (!liveEntryBefore) {
            log.info(`Channel ${channelName} (${youtubeId}) was removed before recrawl write; discarding.`);
            return { ok: false, partial: false, quotaExceeded: false, videoCount: 0, removed: true };
        }

        if (channelApiStatus === "found" && channelApiItem) {
            entry.channelData = buildHolodexChannelData(youtubeId, channelApiItem, liveEntryBefore.info, entry.channelData);
            detailsOk = true;
            log.info(`Channel details updated for ${channelName} (${youtubeId}).`);
        } else if (channelApiStatus === "missing") {
            log.warn(`YouTube API confirmed channel ${youtubeId} (${channelName}) does not exist; marking inactive.`);
            const nowIso = new Date().toISOString();
            entry.channelData = {
                ...(entry.channelData || {}),
                id: youtubeId,
                inactive: true,
                updated_at: nowIso,
            };
            const profileOnly = !shouldScrapeArchives();
            if (!profileOnly) entry.channelData.recrawled_at = nowIso;
            state.cache.channelsData[youtubeId] = entry;
            state.recrawlBackoffUntil.delete(youtubeId);
            markDirty({ channelId: youtubeId });
            return { ok: true, partial: false, quotaExceeded: false, videoCount: entry.videos.length, profileOnly };
        } else {
            log.warn(`Skipping channel metadata update for ${channelName} due to upstream error.`);
        }

        const finishProfileRefresh = () => {
            if (detailsOk) {
                state.cache.channelsData[youtubeId] = entry;
                state.recrawlBackoffUntil.delete(youtubeId);
                markDirty({ channelId: youtubeId });
            } else {
                state.recrawlBackoffUntil.set(youtubeId, Date.now() + TIMINGS.RECRAWL_FAILURE_BACKOFF_MS);
            }
            return { ok: detailsOk, partial: false, quotaExceeded, profileOnly: true };
        };

        if (!shouldScrapeArchives()) return finishProfileRefresh();

        // Collect playlist IDs grouped by stream-mode vs upload-mode to avoid duplicate video fetches
        const streamIds = new Set();
        const uploadIds = new Set();
        const quotaState = { exceeded: false };

        const crawlModes = [
            ...ARCHIVE_STREAM_MODES.map((mode) => ({ mode, target: streamIds })),
            ...ARCHIVE_UPLOAD_MODES.map((mode) => ({ mode, target: uploadIds })),
        ];

        for (let idx = 0; idx < crawlModes.length; idx++) {
            if (!shouldScrapeArchives()) break;
            const { mode, target } = crawlModes[idx];
            if (quotaExceeded || quotaState.exceeded) {
                quotaExceeded = true;
                hadVideoErrors = true;
                break;
            }

            const plRes = await fetchYtPlaylistVideoIds([youtubeId], apiKey, mode, {
                bypassMissingCache,
                quotaState,
                shouldContinue: shouldScrapeArchives,
            });
            if (plRes.quotaExceeded || quotaState.exceeded) quotaExceeded = true;
            if (plRes.failedChannelIds.has(youtubeId)) hadVideoErrors = true;
            for (const vid of plRes.videoIds) target.add(vid);

            if (shouldScrapeArchives() && plRes.videoIds.length > 0 && idx < crawlModes.length - 1) {
                await sleep(TIMINGS.RECRAWL_MODE_DELAY_MS);
            }
        }

        // Stream metadata takes precedence; avoid fetching overlapping IDs twice
        for (const vid of streamIds) {
            uploadIds.delete(vid);
        }

        const fetchedVideos = [];
        const confirmedMissingIds = new Set();

        if (shouldScrapeArchives() && !quotaExceeded && streamIds.size > 0) {
            const streamDetails = await fetchYtVideosDetails([...streamIds], apiKey, {
                shouldContinue: shouldScrapeArchives,
            });
            if (streamDetails.quotaExceeded) quotaExceeded = true;
            if (streamDetails.failedIds.size > 0) hadVideoErrors = true;
            fetchedVideos.push(...streamDetails.videos);
            for (const id of streamDetails.missingIds) confirmedMissingIds.add(id);
        }

        if (shouldScrapeArchives() && !quotaExceeded && uploadIds.size > 0) {
            const uploadDetails = await fetchYtVideosDetails([...uploadIds], apiKey, {
                streamMode: false,
                shouldContinue: shouldScrapeArchives,
            });
            if (uploadDetails.quotaExceeded) quotaExceeded = true;
            if (uploadDetails.failedIds.size > 0) hadVideoErrors = true;
            fetchedVideos.push(...uploadDetails.videos);
            for (const id of uploadDetails.missingIds) confirmedMissingIds.add(id);
        }

        // Re-check latest live settings after async crawl so edits or removals mid-crawl are respected
        const liveEntryAfter = state.youtubeById.get(youtubeId);
        if (!liveEntryAfter) {
            log.info(`Channel ${channelName} (${youtubeId}) was removed during recrawl; discarding results.`);
            return { ok: false, partial: false, quotaExceeded, videoCount: 0, removed: true };
        }

        if (detailsOk) {
            entry.channelData.twitter = liveEntryAfter.info.twitter || "";
            entry.channelData.twitch = liveEntryAfter.info.twitch || null;
        }

        if (!shouldScrapeArchives()) return finishProfileRefresh();

        const existingFiltered =
            confirmedMissingIds.size > 0
                ? entry.videos.filter((v) => v && !confirmedMissingIds.has(v.id))
                : entry.videos;

        entry.videos = mergeAndSortVideos(existingFiltered, fetchedVideos, { excludePlaceholders: true });

        // Only advance recrawled_at when both metadata and archive crawl completed cleanly
        const succeeded = detailsOk && !hadVideoErrors && !quotaExceeded;
        if (succeeded) {
            entry.channelData.recrawled_at = new Date().toISOString();
            state.recrawlBackoffUntil.delete(youtubeId);
        } else {
            // Apply temporary backoff so a persistently failing channel doesn't starve others
            state.recrawlBackoffUntil.set(youtubeId, Date.now() + TIMINGS.RECRAWL_FAILURE_BACKOFF_MS);
        }

        state.cache.channelsData[youtubeId] = entry;
        markDirty({ channelId: youtubeId, archiveId: youtubeId });
        log.info(`Archive recrawl finished for ${channelName}. Total cached videos: ${entry.videos.length} (errors=${hadVideoErrors}).`);

        return {
            ok: succeeded,
            partial: (detailsOk || fetchedVideos.length > 0) && !succeeded,
            quotaExceeded,
            videoCount: entry.videos.length,
        };
    }

    async function runChannelRefreshCycle(snapshot, { reconcileChannels, skipDueToQuota }) {
        const now = Date.now();
        const channelDelayMs = getChannelDelayMs(snapshot.settings);
        const timeSinceLastCheck = now - (state.cache.lastChannelDataUpdate || 0);
        const cycleDue = timeSinceLastCheck > channelDelayMs;

        let archiveChanged = pruneInactiveChannelsFromCache(state.youtubeById, state.twitchByLower);
        let favoritesChanged = archiveChanged;

        if (skipDueToQuota || !snapshot.settings.youtubeApiKey) {
            return { archiveChanged, favoritesChanged };
        }

        if (!cycleDue && !reconcileChannels) {
            const nextMin = Math.round((channelDelayMs - timeSinceLastCheck) / (60 * 1000));
            log.info(`Next channel update check in ${nextMin} minutes.`);
            return { archiveChanged, favoritesChanged };
        }

        const scrapeArchives = snapshot.settings.scrapeArchives && state.settings.scrapeArchives;
        const dueChannels = [];
        const backedOffDueChannels = [];
        for (const [youtubeId, { name }] of snapshot.youtubeById.entries()) {
            const existing = state.cache.channelsData[youtubeId];
            const lastRefreshMs = parseTimestamp(scrapeArchives
                ? existing?.channelData?.recrawled_at
                : existing?.channelData?.updated_at);
            const neverRefreshed = lastRefreshMs === 0;
            const stale = now - lastRefreshMs > TIMINGS.CHANNEL_RECRAWL_MS;

            if ((cycleDue && (neverRefreshed || stale)) || (reconcileChannels && neverRefreshed)) {
                const backoffUntil = state.recrawlBackoffUntil.get(youtubeId) || 0;
                if (backoffUntil > now) {
                    backedOffDueChannels.push({ youtubeId, name });
                } else {
                    if (backoffUntil > 0 && backoffUntil <= now) state.recrawlBackoffUntil.delete(youtubeId);
                    dueChannels.push({ youtubeId, name });
                }
            }
        }

        // Prioritize non-backed-off due channels; if all due channels are backed off, skip until backoff expires
        const channelsToRefresh = scrapeArchives && snapshot.settings.updateOneChannelAtATime
            ? dueChannels.slice(0, 1)
            : dueChannels;

        if (channelsToRefresh.length === 0) {
            if (cycleDue && backedOffDueChannels.length === 0) {
                state.cache.lastChannelDataUpdate = now;
                markDirty({ meta: true });
            }
            const recrawlDays = Math.round(TIMINGS.CHANNEL_RECRAWL_MS / (24 * 60 * 60 * 1000));
            log.info(
                backedOffDueChannels.length > 0
                    ? `Skipping ${backedOffDueChannels.length} due channel(s) currently in failure backoff.`
                    : `YouTube channel ${scrapeArchives ? "archives" : "profiles"} are up to date (${recrawlDays}-day refresh window).`
            );
            return { archiveChanged, favoritesChanged };
        }

        log.info(`Refreshing ${channelsToRefresh.length} of ${dueChannels.length} due YouTube channel ${scrapeArchives ? "archives" : "profiles"}.`);

        const detailsOutcome = await fetchYtChannelsDetails(
            channelsToRefresh.map((ch) => ch.youtubeId),
            snapshot.settings.youtubeApiKey
        );

        let quotaExceeded = detailsOutcome.quotaExceeded;

        for (let i = 0; i < channelsToRefresh.length; i++) {
            const { youtubeId, name } = channelsToRefresh[i];
            if (quotaExceeded) break;
            if (!state.youtubeById.has(youtubeId)) continue;

            const channelApiItem = detailsOutcome.channels.get(youtubeId) || null;
            const channelApiStatus = channelApiItem
                ? "found"
                : detailsOutcome.missingIds.has(youtubeId)
                    ? "missing"
                    : "failed";

            const res = await refreshYouTubeChannel(youtubeId, name, snapshot.settings.youtubeApiKey, {
                channelApiItem,
                channelApiStatus,
                bypassMissingCache: false,
                scrapeArchives,
            });
            if (!res.profileOnly) archiveChanged = true;
            if (res.ok || !res.profileOnly) favoritesChanged = true;
            if (res.quotaExceeded) quotaExceeded = true;

            if (scrapeArchives && state.settings.scrapeArchives && i < channelsToRefresh.length - 1 && !quotaExceeded) {
                await sleep(TIMINGS.RECRAWL_CHANNEL_DELAY_MS);
            }
        }

        if (cycleDue && !quotaExceeded && scrapeArchives === state.settings.scrapeArchives) {
            state.cache.lastChannelDataUpdate = Date.now();
            markDirty({ meta: true });
        }

        return { archiveChanged, favoritesChanged };
    }

    async function runCycleBody(req) {
        const snapshot = {
            settings: deepClone(state.settings),
            youtubeById: new Map(state.youtubeById),
            twitchByLower: new Map(state.twitchByLower),
        };

        const liveResult = await refreshLiveAndStatus(snapshot, {
            forceLive: req.forceLive,
        });
        if (liveResult.streamsChanged) state.refreshModalStreams?.();

        const archiveResult = req.liveOnly
            ? { archiveChanged: false, favoritesChanged: false }
            : await runChannelRefreshCycle(snapshot, {
                  reconcileChannels: req.reconcileChannels,
                  skipDueToQuota: liveResult.quotaExceeded,
              });

        if (liveResult.archiveChanged || archiveResult.archiveChanged) {
            rebuildVideoIndexes();
        }
        if (hasPendingDirtyChanges()) {
            await persistDirtyCache();
        }

        if (liveResult.liveChanged || archiveResult.favoritesChanged) {
            notifyHolodexUi({
                refreshFavorites: archiveResult.favoritesChanged,
                refreshLive: liveResult.liveChanged,
            });
        }

        return {
            ok: liveResult.ok,
            partial: liveResult.partial,
            quotaExceeded: liveResult.quotaExceeded,
        };
    }

    async function executeUpdateCycle(req) {
        const locks = typeof navigator !== "undefined" ? navigator.locks : null;
        if (!req.forceLive && !req.reconcileChannels && locks && typeof locks.request === "function") {
            return locks.request("holodex-proxy-update", { ifAvailable: true }, async (lock) => {
                if (!lock) {
                    log.info("Another Holodex tab is currently running an update cycle; skipping duplicate poll.");
                    return { ok: true, partial: false, skipped: true };
                }
                return runCycleBody(req);
            });
        }
        return runCycleBody(req);
    }

    async function forceRefreshChannelByName(channelName) {
        // Wait for any active background cycle BEFORE reading committed target settings
        await waitForInFlightUpdate();

        const info = state.settings.channelInfos?.[channelName];
        const youtubeId = info?.youtube;

        if (!youtubeId) {
            return { ok: false, message: "This channel does not have a saved YouTube ID." };
        }
        if (!state.settings.youtubeApiKey) {
            return { ok: false, message: "YouTube API Key is not set in saved settings." };
        }

        return runExclusiveUpdate(async () => {
            clearMissingPlaylistsForChannel(youtubeId);
            state.recrawlBackoffUntil.delete(youtubeId);
            const apiKey = state.settings.youtubeApiKey;
            const detailsOutcome = await fetchYtChannelsDetails([youtubeId], apiKey);

            // Abort immediately if channels.list already hit quota/key error (don't fire 5 playlist calls)
            if (detailsOutcome.quotaExceeded) {
                return {
                    ok: false,
                    partial: false,
                    message: "YouTube API quota or API key error occurred during refresh.",
                };
            }

            const channelApiItem = detailsOutcome.channels.get(youtubeId) || null;
            const channelApiStatus = channelApiItem
                ? "found"
                : detailsOutcome.missingIds.has(youtubeId)
                    ? "missing"
                    : "failed";

            const result = await refreshYouTubeChannel(youtubeId, channelName, apiKey, {
                channelApiItem,
                channelApiStatus,
                bypassMissingCache: true,
                scrapeArchives: state.settings.scrapeArchives,
            });

            rebuildVideoIndexes();
            await persistDirtyCache();
            notifyHolodexUi({ refreshFavorites: true, refreshLive: true });

            if (result.removed) {
                return {
                    ok: false,
                    partial: false,
                    message: `Channel "${channelName}" was removed before refresh finished.`,
                };
            }
            if (result.quotaExceeded) {
                return {
                    ok: false,
                    partial: result.partial,
                    message: "YouTube API quota or API key error occurred during refresh.",
                };
            }
            if (result.partial) {
                return {
                    ok: false,
                    partial: true,
                    message: `Partially refreshed "${channelName}" (${result.videoCount} videos in history), but some requests failed. Check the console for details.`,
                };
            }
            if (!result.ok) {
                return {
                    ok: false,
                    partial: false,
                    message: `Failed to refresh "${channelName}". Check the console for details.`,
                };
            }
            return {
                ok: true,
                partial: false,
                message: result.profileOnly
                    ? `Refreshed the YouTube profile for "${channelName}". Past video syncing is off.`
                    : `Refreshed "${channelName}" (${result.videoCount} videos in history).`,
            };
        });
    }

    // =========================================================================
    // Thumbnail Replacement & MutationObserver
    // =========================================================================

    function lookupCustomThumbnail(channelId) {
        if (!channelId) return null;
        if (channelId.startsWith("UC")) {
            return state.thumbnailByExactId.get(channelId) || null;
        }
        return state.thumbnailByLowerId.get(channelId.toLowerCase()) || null;
    }

    function captureOriginalImageState(img, channelId) {
        if (!img.dataset) return;
        const wasTracked = Boolean(img.dataset.hpChannelId);
        img.dataset.hpChannelId = channelId;
        img.dataset.hpOrigSrc = img.src;
        delete img.dataset.hpAppliedSrc;
        if (typeof img.getAttribute === "function") {
            const origCrossorigin = img.getAttribute("crossorigin");
            img.dataset.hpOrigCrossoriginPresent = origCrossorigin !== null ? "1" : "0";
            img.dataset.hpOrigCrossorigin = origCrossorigin ?? "";
        }
        if (!wasTracked) state.trackedThumbCount++;
    }

    function clearTrackedImageState(img) {
        if (!img.dataset) return;
        if (img.dataset.hpChannelId) {
            state.trackedThumbCount = Math.max(0, state.trackedThumbCount - 1);
        }
        delete img.dataset.hpChannelId;
        delete img.dataset.hpOrigSrc;
        delete img.dataset.hpOrigCrossoriginPresent;
        delete img.dataset.hpOrigCrossorigin;
        delete img.dataset.hpAppliedSrc;
    }

    function transformChannelImage(img) {
        if (!img) return;

        const currentSrc = img.src || "";
        const normalizedCurrentSrc = normalizeAbsoluteUrl(currentSrc);
        const appliedSrc = img.dataset?.hpAppliedSrc || "";
        const origSrc = img.dataset?.hpOrigSrc || "";
        const trackedChannelId = img.dataset?.hpChannelId || null;
        const isOurAppliedSrc = Boolean(appliedSrc && normalizedCurrentSrc === appliedSrc);

        const srcChannelId = isOurAppliedSrc ? null : extractChannelIdFromImageSrc(currentSrc);

        // If a tracked <img> was repurposed externally to an unrelated non-channel URL, release ownership
        if (
            trackedChannelId &&
            !isOurAppliedSrc &&
            !srcChannelId &&
            currentSrc &&
            normalizedCurrentSrc !== normalizeAbsoluteUrl(origSrc)
        ) {
            clearTrackedImageState(img);
            return;
        }

        const channelId = srcChannelId || trackedChannelId;
        if (!channelId) return;

        // If Vue recycled this <img> for a different channel or updated the native channel image src, refresh origin
        if (
            srcChannelId &&
            (srcChannelId !== trackedChannelId || (origSrc && normalizedCurrentSrc !== normalizeAbsoluteUrl(origSrc)))
        ) {
            captureOriginalImageState(img, srcChannelId);
        }

        const customThumbnail = lookupCustomThumbnail(channelId);
        if (!customThumbnail) {
            // If user removed a custom thumbnail in settings, restore the original Holodex src and crossorigin state
            if (trackedChannelId && img.dataset?.hpOrigSrc) {
                const targetOrig = img.dataset.hpOrigSrc;
                if (img.dataset.hpOrigCrossoriginPresent === "1" && typeof img.setAttribute === "function") {
                    img.setAttribute("crossorigin", img.dataset.hpOrigCrossorigin ?? "");
                } else if (img.dataset.hpOrigCrossoriginPresent === "0" && typeof img.removeAttribute === "function") {
                    img.removeAttribute("crossorigin");
                }
                delete img.dataset.hpAppliedSrc;
                if (normalizeAbsoluteUrl(img.src) !== normalizeAbsoluteUrl(targetOrig)) {
                    img.src = targetOrig;
                }
            }
            return;
        }

        if (img.dataset && !img.dataset.hpChannelId) {
            captureOriginalImageState(img, channelId);
        }

        const normalizedCustom = normalizeAbsoluteUrl(customThumbnail);
        if (isOurAppliedSrc && normalizedCustom === appliedSrc) {
            return;
        }

        // ChannelImg sets crossorigin="anonymous", which blocks non-CORS custom URLs
        if (typeof img.removeAttribute === "function" && img.getAttribute?.("crossorigin") !== null) {
            img.removeAttribute("crossorigin");
        }
        if (img.dataset) {
            img.dataset.hpAppliedSrc = normalizedCustom;
        }
        if (normalizeAbsoluteUrl(img.src) !== normalizedCustom) {
            img.src = customThumbnail;
        }
    }

    function scanExistingChannelImages(root = document) {
        if (!root || typeof root.querySelectorAll !== "function") return;
        const imgs = root.querySelectorAll(`img[src*="${API.CHANNEL_IMG_PREFIX}"], img[data-hp-channel-id]`);
        for (const img of imgs) {
            transformChannelImage(img);
        }
    }

    function installThumbnailObserver() {
        if (typeof MutationObserver === "undefined") return;

        const observer = new MutationObserver((mutations) => {
            if (
                state.thumbnailByExactId.size === 0 &&
                state.thumbnailByLowerId.size === 0 &&
                state.trackedThumbCount === 0
            ) {
                return;
            }

            const candidates = new Set();
            for (const mutation of mutations) {
                if (mutation.type === "attributes") {
                    const target = mutation.target;
                    if (target && target.tagName === "IMG") {
                        const applied = target.dataset?.hpAppliedSrc;
                        if (applied && normalizeAbsoluteUrl(target.src) === applied) continue;
                        candidates.add(target);
                    }
                    continue;
                }

                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    if (node.tagName === "IMG") {
                        candidates.add(node);
                    } else if (typeof node.querySelectorAll === "function") {
                        const imgs = node.querySelectorAll(`img[src*="${API.CHANNEL_IMG_PREFIX}"]`);
                        for (const img of imgs) {
                            candidates.add(img);
                        }
                    }
                }
            }

            for (const img of candidates) {
                transformChannelImage(img);
            }
        });

        const startObserving = () => {
            const target = document.documentElement;
            if (!target) return;
            observer.observe(target, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ["src"],
            });
            scanExistingChannelImages(target);
        };

        if (document.documentElement) {
            startObserving();
        } else {
            document.addEventListener("DOMContentLoaded", startObserving, { once: true });
        }
    }

    async function clearAllCachedData() {
        await waitForInFlightUpdate();

        state.cache = createEmptyCache();
        state.dirty = createEmptyDirtyTracker();
        state.missingPlaylists.clear();
        state.recrawlBackoffUntil.clear();
        state.userVideosPageCursors.clear();
        rebuildVideoIndexes();
        state.refreshModalStreams?.();

        markDirty({ meta: true, streams: true });
        const res = await persistDirtyCache({ forceFullReplaceIdb: true });
        await safeGmDelete(STORAGE_KEYS.LEGACY_CACHE);
        notifyHolodexUi({ refreshFavorites: true, refreshLive: true });
        return res;
    }

    // =========================================================================
    // Settings Modal UI
    // =========================================================================

    function injectModalStylesOnce() {
        if (state.modalStylesInjected) return;

        GM_addStyle(`
            #holodex-proxy-settings-modal {
                --hp-fs: clamp(17px, 0.55vw + 10.5px, 24px);
                position: fixed; z-index: 10000; inset: 0;
                background-color: rgba(9, 13, 22, 0.78);
                backdrop-filter: blur(5px);
                display: flex; align-items: center; justify-content: center;
                padding: calc(var(--hp-fs) * 1.0); box-sizing: border-box;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: var(--hp-fs); line-height: 1.5;
            }
            #holodex-proxy-settings-modal * { box-sizing: border-box; }
            #holodex-proxy-settings-modal .hp-modal-content {
                background-color: #1a202c; color: #edf2f7;
                border: 1px solid #2d3748; border-radius: calc(var(--hp-fs) * 0.75);
                width: min(95vw, calc(var(--hp-fs) * 76));
                height: min(90vh, calc(var(--hp-fs) * 52));
                max-height: 92vh;
                display: flex; flex-direction: column; overflow: hidden; outline: none;
                box-shadow: 0 28px 70px rgba(0, 0, 0, 0.6);
            }
            #holodex-proxy-settings-modal .hp-modal-header {
                flex-shrink: 0;
                display: flex; align-items: center; justify-content: space-between; gap: calc(var(--hp-fs) * 0.85);
                padding: calc(var(--hp-fs) * 0.9) calc(var(--hp-fs) * 1.4) calc(var(--hp-fs) * 0.65) calc(var(--hp-fs) * 1.4);
                background-color: #151a24;
            }
            #holodex-proxy-settings-modal .hp-modal-title-row {
                display: flex; align-items: center; flex-wrap: wrap; gap: calc(var(--hp-fs) * 0.65);
            }
            #holodex-proxy-settings-modal .hp-modal-header h2 {
                margin: 0; font-size: calc(var(--hp-fs) * 1.45); font-weight: 600; color: #f7fafc; letter-spacing: -0.01em; line-height: 1.25;
            }
            #holodex-proxy-settings-modal .hp-pill {
                display: inline-flex; align-items: center; gap: calc(var(--hp-fs) * 0.35);
                padding: calc(var(--hp-fs) * 0.22) calc(var(--hp-fs) * 0.68); border-radius: 999px;
                font-size: calc(var(--hp-fs) * 0.84); font-weight: 500;
                background-color: #252f42; color: #d8e1ec; border: 1px solid #35435e;
            }
            #holodex-proxy-settings-modal .hp-pill-warn {
                background-color: rgba(236, 201, 75, 0.18); color: #faf089; border-color: rgba(236, 201, 75, 0.5);
            }
            #holodex-proxy-settings-modal .hp-pill-ok {
                background-color: rgba(72, 187, 120, 0.22); color: #9ae6b4; border-color: rgba(72, 187, 120, 0.6); font-weight: 600;
            }
            #holodex-proxy-settings-modal .hp-close-btn {
                color: #b0bdd0; background: transparent; border: none; border-radius: calc(var(--hp-fs) * 0.45);
                font-size: calc(var(--hp-fs) * 1.65); line-height: 1; padding: calc(var(--hp-fs) * 0.2) calc(var(--hp-fs) * 0.6); cursor: pointer; margin: 0;
            }
            #holodex-proxy-settings-modal .hp-close-btn:hover,
            #holodex-proxy-settings-modal .hp-close-btn:focus { color: #fff; background-color: #2d3748; }
            #holodex-proxy-settings-modal .hp-tabs {
                flex-shrink: 0;
                display: flex; align-items: center; gap: calc(var(--hp-fs) * 0.4); padding: 0 calc(var(--hp-fs) * 1.4);
                background-color: #151a24; border-bottom: 1px solid #2d3748;
                overflow-x: auto; overflow-y: hidden;
            }
            #holodex-proxy-settings-modal .hp-tab-btn {
                flex-shrink: 0;
                display: inline-flex; align-items: center; gap: calc(var(--hp-fs) * 0.45);
                background: transparent; color: #b0bdd0; border: none;
                border-bottom: 3px solid transparent; border-radius: 0;
                padding: calc(var(--hp-fs) * 0.72) calc(var(--hp-fs) * 1.15); font-size: var(--hp-fs); font-weight: 600;
                cursor: pointer; white-space: nowrap; transition: color 0.15s, border-color 0.15s;
            }
            #holodex-proxy-settings-modal .hp-tab-btn:hover { color: #edf2f7; background: transparent; border-color: transparent; border-bottom-color: #4a5568; }
            #holodex-proxy-settings-modal .hp-tab-btn.hp-active {
                color: #63b3ed; border-bottom-color: #4299e1; background: transparent;
            }
            #holodex-proxy-settings-modal .hp-tab-dot {
                width: calc(var(--hp-fs) * 0.5); height: calc(var(--hp-fs) * 0.5); border-radius: 50%; background-color: #ecc94b;
                display: none; flex-shrink: 0;
            }
            #holodex-proxy-settings-modal .hp-tab-badge {
                display: none; align-items: center; justify-content: center;
                min-width: calc(var(--hp-fs) * 1.25); height: calc(var(--hp-fs) * 1.25); padding: 0 calc(var(--hp-fs) * 0.4); border-radius: 999px;
                font-size: calc(var(--hp-fs) * 0.8); font-weight: 700; line-height: 1;
                background-color: rgba(66, 153, 225, 0.22); color: #90cdf4;
                border: 1px solid rgba(66, 153, 225, 0.45);
            }
            #holodex-proxy-settings-modal .hp-tab-badge.hp-tab-badge-live {
                background-color: rgba(245, 101, 101, 0.24); color: #feb2b2;
                border-color: rgba(245, 101, 101, 0.55);
            }
            #holodex-proxy-settings-modal .hp-modal-body {
                padding: calc(var(--hp-fs) * 1.2) calc(var(--hp-fs) * 1.4);
                overflow-y: auto; flex: 1 1 auto; min-height: 0;
                display: flex; flex-direction: column; gap: calc(var(--hp-fs) * 0.95);
            }
            #holodex-proxy-settings-modal .hp-tab-panel {
                flex-direction: column; gap: calc(var(--hp-fs) * 0.95); flex-shrink: 0;
            }
            #holodex-proxy-settings-modal .hp-tab-panel > * { flex-shrink: 0; }
            #holodex-proxy-settings-modal #hp-last-stream-check { margin-top: 0; }
            #holodex-proxy-settings-modal #hp-stream-list {
                display: flex; flex-direction: column; gap: calc(var(--hp-fs) * 1.15);
            }
            #holodex-proxy-settings-modal .hp-stream-section h3 {
                margin: 0 0 calc(var(--hp-fs) * 0.55) 0; font-size: calc(var(--hp-fs) * 1.05); font-weight: 600; color: #f7fafc;
                display: flex; align-items: center; gap: calc(var(--hp-fs) * 0.45);
            }
            #holodex-proxy-settings-modal .hp-live-dot {
                width: calc(var(--hp-fs) * 0.5); height: calc(var(--hp-fs) * 0.5); border-radius: 50%; background-color: #f56565;
                display: inline-block; flex-shrink: 0;
            }
            #holodex-proxy-settings-modal .hp-stream-list {
                list-style: none; margin: 0; padding: 0;
                border: 1px solid #2e384d; border-radius: calc(var(--hp-fs) * 0.55);
                overflow: hidden; background-color: #171d29;
            }
            #holodex-proxy-settings-modal .hp-stream-list li {
                display: flex; align-items: center; justify-content: space-between; gap: calc(var(--hp-fs) * 0.75);
                padding: calc(var(--hp-fs) * 0.7) calc(var(--hp-fs) * 0.85); border-top: 1px solid #2a3347; overflow-wrap: anywhere;
            }
            #holodex-proxy-settings-modal .hp-stream-list li:first-child { border-top: none; }
            #holodex-proxy-settings-modal .hp-stream-list li:hover { background-color: rgba(255, 255, 255, 0.035); }
            #holodex-proxy-settings-modal .hp-stream-main {
                display: flex; align-items: center; gap: calc(var(--hp-fs) * 0.65); min-width: 0; flex: 1;
            }
            #holodex-proxy-settings-modal .hp-stream-info {
                display: flex; flex-direction: column; gap: calc(var(--hp-fs) * 0.22); min-width: 0; flex: 1;
            }
            #holodex-proxy-settings-modal .hp-stream-title {
                color: #edf2f7; font-weight: 600; font-size: var(--hp-fs); line-height: 1.35; text-decoration: none;
            }
            #holodex-proxy-settings-modal a.hp-stream-title { color: #90cdf4; }
            #holodex-proxy-settings-modal a.hp-stream-title:hover { color: #bee3f8; text-decoration: underline; }
            #holodex-proxy-settings-modal .hp-stream-meta {
                display: flex; align-items: center; flex-wrap: wrap; gap: calc(var(--hp-fs) * 0.45);
                font-size: calc(var(--hp-fs) * 0.88); color: #b0bdd0;
            }
            #holodex-proxy-settings-modal .hp-stream-badges {
                display: flex; align-items: center; gap: calc(var(--hp-fs) * 0.45); flex-shrink: 0;
            }
            #holodex-proxy-settings-modal .hp-badge {
                display: inline-flex; align-items: center; padding: calc(var(--hp-fs) * 0.14) calc(var(--hp-fs) * 0.52); border-radius: 999px;
                font-size: calc(var(--hp-fs) * 0.82); font-weight: 600; line-height: 1.35; border: 1px solid transparent;
            }
            #holodex-proxy-settings-modal .hp-badge-live {
                background: rgba(245, 101, 101, 0.2); color: #feb2b2; border-color: rgba(245, 101, 101, 0.48);
            }
            #holodex-proxy-settings-modal .hp-badge-upcoming {
                background: rgba(66, 153, 225, 0.18); color: #90cdf4; border-color: rgba(66, 153, 225, 0.44);
            }
            #holodex-proxy-settings-modal .hp-badge-yt {
                background: rgba(229, 62, 62, 0.16); color: #fc8181; border-color: rgba(229, 62, 62, 0.38);
            }
            #holodex-proxy-settings-modal .hp-badge-tw {
                background: rgba(159, 122, 234, 0.2); color: #d6bcfa; border-color: rgba(159, 122, 234, 0.45);
            }
            #holodex-proxy-settings-modal .hp-stream-empty {
                margin: 0; padding: calc(var(--hp-fs) * 0.75) calc(var(--hp-fs) * 0.9); border: 1px dashed #2e384d; border-radius: calc(var(--hp-fs) * 0.55);
                color: #b0bdd0; font-size: calc(var(--hp-fs) * 0.92);
            }
            #holodex-proxy-settings-modal .hp-field-disabled { opacity: 0.52; }
            #holodex-proxy-settings-modal .hp-field-disabled .hp-checkbox-label,
            #holodex-proxy-settings-modal .hp-checkbox-label input[type="checkbox"]:disabled { cursor: not-allowed; }
            #holodex-proxy-settings-modal .hp-status-banner {
                flex-shrink: 0;
                display: none; align-items: center; justify-content: space-between; gap: calc(var(--hp-fs) * 0.65);
                padding: calc(var(--hp-fs) * 0.68) calc(var(--hp-fs) * 0.95); border-radius: calc(var(--hp-fs) * 0.55);
                font-size: calc(var(--hp-fs) * 0.94); border: 1px solid transparent;
            }
            #holodex-proxy-settings-modal .hp-status-banner.hp-visible { display: flex; }
            #holodex-proxy-settings-modal .hp-status-info { background: rgba(66, 153, 225, 0.14); border-color: rgba(66, 153, 225, 0.4); color: #90cdf4; }
            #holodex-proxy-settings-modal .hp-status-success { background: rgba(72, 187, 120, 0.14); border-color: rgba(72, 187, 120, 0.4); color: #9ae6b4; }
            #holodex-proxy-settings-modal .hp-status-warn { background: rgba(236, 201, 75, 0.14); border-color: rgba(236, 201, 75, 0.4); color: #faf089; }
            #holodex-proxy-settings-modal .hp-status-error { background: rgba(245, 101, 101, 0.15); border-color: rgba(245, 101, 101, 0.45); color: #feb2b2; }
            #holodex-proxy-settings-modal .hp-inline-callout {
                flex-shrink: 0;
                display: none; align-items: center; justify-content: space-between; gap: calc(var(--hp-fs) * 0.75); flex-wrap: wrap;
                padding: calc(var(--hp-fs) * 0.72) calc(var(--hp-fs) * 0.95); border-radius: calc(var(--hp-fs) * 0.55);
                font-size: calc(var(--hp-fs) * 0.94);
                background: rgba(236, 201, 75, 0.12); border: 1px solid rgba(236, 201, 75, 0.38); color: #faf089;
            }
            #holodex-proxy-settings-modal .hp-card {
                flex-shrink: 0;
                background-color: #212838; border: 1px solid #2e384d; border-radius: calc(var(--hp-fs) * 0.65);
                padding: calc(var(--hp-fs) * 1.15) calc(var(--hp-fs) * 1.25);
            }
            #holodex-proxy-settings-modal .hp-card-header {
                display: flex; align-items: center; justify-content: space-between; gap: calc(var(--hp-fs) * 0.65);
                flex-wrap: wrap; margin-bottom: calc(var(--hp-fs) * 0.85);
            }
            #holodex-proxy-settings-modal .hp-card-header h3 {
                margin: 0; font-size: calc(var(--hp-fs) * 1.18); font-weight: 600; color: #f7fafc;
            }
            #holodex-proxy-settings-modal .hp-grid-2 {
                display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: calc(var(--hp-fs) * 0.95);
            }
            @media (max-width: 820px) {
                #holodex-proxy-settings-modal .hp-grid-2 { grid-template-columns: 1fr; }
            }
            #holodex-proxy-settings-modal .hp-form-group { margin-bottom: 0; display: flex; flex-direction: column; gap: calc(var(--hp-fs) * 0.42); }
            #holodex-proxy-settings-modal .hp-form-group label {
                font-size: calc(var(--hp-fs) * 0.95); font-weight: 600; color: #d8e1ec; display: flex; align-items: center; justify-content: space-between; gap: calc(var(--hp-fs) * 0.45);
            }
            #holodex-proxy-settings-modal .hp-help-link {
                color: #63b3ed; font-weight: 500; text-decoration: none; font-size: calc(var(--hp-fs) * 0.9);
            }
            #holodex-proxy-settings-modal .hp-help-link:hover { text-decoration: underline; }
            #holodex-proxy-settings-modal input[type="text"],
            #holodex-proxy-settings-modal input[type="password"],
            #holodex-proxy-settings-modal input[type="number"],
            #holodex-proxy-settings-modal input[type="url"],
            #holodex-proxy-settings-modal input[type="search"],
            #holodex-proxy-settings-modal select,
            #holodex-proxy-settings-modal textarea {
                width: 100%; padding: calc(var(--hp-fs) * 0.58) calc(var(--hp-fs) * 0.75); background-color: #141923;
                border: 1px solid #374357; color: #edf2f7; border-radius: calc(var(--hp-fs) * 0.45);
                font-size: var(--hp-fs); outline: none; transition: border-color 0.15s;
            }
            #holodex-proxy-settings-modal input::placeholder,
            #holodex-proxy-settings-modal textarea::placeholder { color: #8c9db5; }
            #holodex-proxy-settings-modal input.hp-input-configured {
                border-color: rgba(72, 187, 120, 0.42);
            }
            #holodex-proxy-settings-modal input.hp-input-configured::placeholder {
                color: #cbd5e0; letter-spacing: 0.14em;
            }
            #holodex-proxy-settings-modal input:focus,
            #holodex-proxy-settings-modal select:focus,
            #holodex-proxy-settings-modal textarea:focus { border-color: #63b3ed; }
            #holodex-proxy-settings-modal .hp-input-row { display: flex; gap: calc(var(--hp-fs) * 0.55); align-items: center; }
            #holodex-proxy-settings-modal .hp-input-row input { flex: 1; min-width: 0; }
            #holodex-proxy-settings-modal .hp-checkbox-label,
            #holodex-proxy-settings-modal .hp-form-group label.hp-checkbox-label {
                display: inline-flex; align-items: center; justify-content: flex-start; gap: calc(var(--hp-fs) * 0.55);
                cursor: pointer; font-size: var(--hp-fs); font-weight: 500; color: #e2e8f0; user-select: none;
            }
            #holodex-proxy-settings-modal select { cursor: pointer; padding-right: calc(var(--hp-fs) * 1.8); appearance: auto; }
            #holodex-proxy-settings-modal .hp-checkbox-label input[type="checkbox"] {
                width: calc(var(--hp-fs) * 1.15); height: calc(var(--hp-fs) * 1.15); accent-color: #4299e1; cursor: pointer; margin: 0; flex-shrink: 0;
            }
            #holodex-proxy-settings-modal .hp-hint {
                font-size: calc(var(--hp-fs) * 0.88); color: #b0bdd0; margin-top: calc(var(--hp-fs) * 0.3); display: block;
            }
            #holodex-proxy-settings-modal .hp-hint-warn { color: #f6e05e; }
            #holodex-proxy-settings-modal button {
                background-color: #2d3748; color: #edf2f7; padding: calc(var(--hp-fs) * 0.54) calc(var(--hp-fs) * 0.95);
                border: 1px solid #4a5568; border-radius: calc(var(--hp-fs) * 0.45); cursor: pointer;
                font-size: calc(var(--hp-fs) * 0.94); font-weight: 500; transition: background-color 0.15s, border-color 0.15s;
                white-space: nowrap;
            }
            #holodex-proxy-settings-modal button:hover:not(:disabled) { background-color: #3b475e; border-color: #64748b; }
            #holodex-proxy-settings-modal button:disabled {
                background-color: #1f2633; color: #64748b; border-color: #2d3748; cursor: not-allowed;
            }
            #holodex-proxy-settings-modal #hp-save-settings-btn,
            #holodex-proxy-settings-modal #hp-save-channel-btn { background-color: #2f855a; border-color: #38a169; color: #fff; }
            #holodex-proxy-settings-modal #hp-save-settings-btn:hover:not(:disabled),
            #holodex-proxy-settings-modal #hp-save-channel-btn:hover:not(:disabled) { background-color: #38a169; }
            #holodex-proxy-settings-modal #hp-add-channel-btn { background-color: #2b6cb0; border-color: #3182ce; color: #fff; }
            #holodex-proxy-settings-modal #hp-add-channel-btn:hover:not(:disabled) { background-color: #3182ce; }
            #holodex-proxy-settings-modal .hp-delete-channel-btn,
            #holodex-proxy-settings-modal #hp-clear-cache-btn { background-color: #c53030; border-color: #e53e3e; color: #fff; }
            #holodex-proxy-settings-modal .hp-delete-channel-btn:hover:not(:disabled),
            #holodex-proxy-settings-modal #hp-clear-cache-btn:hover:not(:disabled) { background-color: #e53e3e; }
            #holodex-proxy-settings-modal .hp-refresh-channel-btn { background-color: #2b6cb0; border-color: #3182ce; color: #fff; }
            #holodex-proxy-settings-modal .hp-refresh-channel-btn:hover:not(:disabled) { background-color: #3182ce; }
            #holodex-proxy-settings-modal .hp-toolbar {
                display: flex; flex-wrap: wrap; gap: calc(var(--hp-fs) * 0.65); align-items: center; margin-bottom: calc(var(--hp-fs) * 0.85);
            }
            #holodex-proxy-settings-modal .hp-toolbar input[type="search"] { flex: 1; min-width: calc(var(--hp-fs) * 14); }
            #holodex-proxy-settings-modal .hp-filter-group {
                display: inline-flex; background: #141923; border: 1px solid #374357; border-radius: calc(var(--hp-fs) * 0.45); padding: calc(var(--hp-fs) * 0.22); gap: calc(var(--hp-fs) * 0.22);
            }
            #holodex-proxy-settings-modal .hp-filter-btn {
                border: none; background: transparent; color: #b0bdd0; padding: calc(var(--hp-fs) * 0.38) calc(var(--hp-fs) * 0.75); font-size: calc(var(--hp-fs) * 0.94); border-radius: calc(var(--hp-fs) * 0.35);
            }
            #holodex-proxy-settings-modal .hp-filter-btn.hp-active { background: #2b6cb0; color: #fff; }
            #holodex-proxy-settings-modal #hp-add-edit-form {
                background-color: #171d29; border: 1px solid #3b4a63; border-radius: calc(var(--hp-fs) * 0.55);
                padding: calc(var(--hp-fs) * 1.05); margin-bottom: calc(var(--hp-fs) * 0.95);
            }
            #holodex-proxy-settings-modal #hp-add-edit-form h4 { margin: 0 0 calc(var(--hp-fs) * 0.75) 0; font-size: calc(var(--hp-fs) * 1.08); color: #f7fafc; }
            #holodex-proxy-settings-modal .hp-thumb-preview {
                width: calc(var(--hp-fs) * 2.4); height: calc(var(--hp-fs) * 2.4); border-radius: 50%; object-fit: cover; flex-shrink: 0;
                background-color: #2d3748; border: 1px solid #4a5568;
            }
            #holodex-proxy-settings-modal .hp-form-actions {
                display: flex; gap: calc(var(--hp-fs) * 0.55); align-items: center; flex-wrap: wrap; margin-top: calc(var(--hp-fs) * 0.85);
            }
            #holodex-proxy-settings-modal .hp-table-wrap { overflow-x: auto; border: 1px solid #2e384d; border-radius: calc(var(--hp-fs) * 0.55); }
            #holodex-proxy-settings-modal #hp-channel-list table { width: 100%; border-collapse: collapse; margin: 0; }
            #holodex-proxy-settings-modal #hp-channel-list th,
            #holodex-proxy-settings-modal #hp-channel-list td {
                padding: calc(var(--hp-fs) * 0.68) calc(var(--hp-fs) * 0.85); border-bottom: 1px solid #2a3347; text-align: left; vertical-align: middle; font-size: var(--hp-fs);
            }
            #holodex-proxy-settings-modal #hp-channel-list tr:last-child td { border-bottom: none; }
            #holodex-proxy-settings-modal #hp-channel-list th {
                background-color: #171d29; color: #b0bdd0; font-size: calc(var(--hp-fs) * 0.84); text-transform: uppercase; letter-spacing: 0.05em;
            }
            #holodex-proxy-settings-modal #hp-channel-list tbody tr:hover { background-color: rgba(255, 255, 255, 0.035); }
            #holodex-proxy-settings-modal .hp-name-cell { display: flex; align-items: center; gap: calc(var(--hp-fs) * 0.65); font-weight: 500; }
            #holodex-proxy-settings-modal .hp-name-text { display: flex; flex-direction: column; gap: calc(var(--hp-fs) * 0.1); min-width: 0; }
            #holodex-proxy-settings-modal .hp-channel-sub { font-size: calc(var(--hp-fs) * 0.82); font-weight: 400; color: #b0bdd0; line-height: 1.25; }
            #holodex-proxy-settings-modal .hp-avatar {
                width: calc(var(--hp-fs) * 2.1); height: calc(var(--hp-fs) * 2.1); border-radius: 50%; object-fit: cover; flex-shrink: 0;
                background-color: #2d3748; border: 1px solid #4a5568;
            }
            #holodex-proxy-settings-modal .hp-avatar-fallback {
                width: calc(var(--hp-fs) * 2.1); height: calc(var(--hp-fs) * 2.1); border-radius: 50%; flex-shrink: 0;
                background-color: #2b6cb0; color: #fff; font-size: calc(var(--hp-fs) * 0.92); font-weight: 700;
                display: inline-flex; align-items: center; justify-content: center;
            }
            #holodex-proxy-settings-modal .hp-mono {
                font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: calc(var(--hp-fs) * 0.92); color: #d8e1ec;
            }
            #holodex-proxy-settings-modal .hp-muted { color: #8c9db5; }
            #holodex-proxy-settings-modal #hp-channel-list td:last-child { white-space: nowrap; width: 1%; }
            #holodex-proxy-settings-modal #hp-channel-list td:last-child button {
                font-size: calc(var(--hp-fs) * 0.9); padding: calc(var(--hp-fs) * 0.38) calc(var(--hp-fs) * 0.72); margin-right: calc(var(--hp-fs) * 0.35);
            }
            #holodex-proxy-settings-modal #hp-channel-list td:last-child button:last-child { margin-right: 0; }
            #holodex-proxy-settings-modal .hp-pagination {
                display: flex; align-items: center; justify-content: space-between; gap: calc(var(--hp-fs) * 0.65);
                margin-top: calc(var(--hp-fs) * 0.75); font-size: calc(var(--hp-fs) * 0.9); color: #b0bdd0;
            }
            #holodex-proxy-settings-modal .hp-pagination-btns { display: flex; align-items: center; gap: calc(var(--hp-fs) * 0.55); }
            #holodex-proxy-settings-modal .hp-empty-state {
                padding: calc(var(--hp-fs) * 1.6); text-align: center; color: #b0bdd0; font-size: var(--hp-fs); margin: 0;
            }
            #holodex-proxy-settings-modal .hp-backup-row {
                display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: calc(var(--hp-fs) * 0.75);
                padding: calc(var(--hp-fs) * 0.85) 0; border-bottom: 1px solid #2a3347;
            }
            #holodex-proxy-settings-modal .hp-backup-row:first-of-type { padding-top: 0; }
            #holodex-proxy-settings-modal .hp-backup-row:last-of-type { border-bottom: none; padding-bottom: 0; }
            #holodex-proxy-settings-modal .hp-backup-controls { display: flex; flex-wrap: wrap; align-items: center; gap: calc(var(--hp-fs) * 0.55); }
            #holodex-proxy-settings-modal #hp-paste-import-box {
                display: none; margin-top: calc(var(--hp-fs) * 0.75); padding: calc(var(--hp-fs) * 0.85); background: #171d29;
                border: 1px solid #374357; border-radius: calc(var(--hp-fs) * 0.55);
            }
            #holodex-proxy-settings-modal .hp-modal-footer {
                flex-shrink: 0;
                display: flex; align-items: center; justify-content: space-between; gap: calc(var(--hp-fs) * 0.85); flex-wrap: wrap;
                padding: calc(var(--hp-fs) * 0.95) calc(var(--hp-fs) * 1.4); background-color: #151a24; border-top: 1px solid #2d3748;
            }
            #holodex-proxy-settings-modal .hp-footer-actions { display: flex; gap: calc(var(--hp-fs) * 0.65); align-items: center; }
            #holodex-proxy-settings-modal .hp-sort-btn {
                background: transparent; border: none; padding: 0; color: inherit;
                font: inherit; text-transform: inherit; letter-spacing: inherit; cursor: pointer;
            }
            #holodex-proxy-settings-modal .hp-sort-btn:hover { background: transparent; color: #edf2f7; }
        `);
        state.modalStylesInjected = true;
    }

    function canonicalizeSettingsForCompare({
        youtubeApiKey,
        scrapeArchives,
        updateOneChannelAtATime,
        upcomingUpdateDelayMinutes,
        channelDataUpdateDelayHours,
        channelInfos,
    }) {
        const sanitized = sanitizeChannelInfos(channelInfos);
        const sortedChannels = {};
        for (const name of Object.keys(sanitized).sort()) {
            const entry = sanitized[name];
            sortedChannels[name] = {
                twitter: entry.twitter || "",
                thumbnail: entry.thumbnail || "",
                youtube: entry.youtube || "",
                twitch: entry.twitch || "",
            };
        }
        return JSON.stringify({
            youtubeApiKey: youtubeApiKey || "",
            scrapeArchives: Boolean(scrapeArchives),
            updateOneChannelAtATime: Boolean(updateOneChannelAtATime),
            upcomingUpdateDelayMinutes,
            channelDataUpdateDelayHours,
            channelInfos: sortedChannels,
        });
    }

    function createSettingsModal() {
        // Clean up any previously open modal AND its keydown listener
        if (typeof state.activeModalCleanup === "function") {
            if (!state.activeModalCleanup()) return;
        } else {
            const existingModal = document.getElementById("holodex-proxy-settings-modal");
            if (existingModal) existingModal.remove();
        }

        const previouslyFocused = typeof document !== "undefined" ? document.activeElement : null;
        let modalChannelInfos = deepClone(state.settings.channelInfos);
        // Keep the saved API key in closure state rather than pre-populating it into the shared page DOM
        let draftApiKey = state.settings.youtubeApiKey || "";
        let savedBaseApiKey = draftApiKey;
        let isApiKeyRevealed = false;
        let isChannelFormOpen = false;
        let isSavingSettings = false;
        const committedSettingsKey = canonicalizeSettingsForCompare(state.settings);

        injectModalStylesOnce();

        const modal = document.createElement("div");
        modal.id = "holodex-proxy-settings-modal";
        // Static structural shell only — all dynamic values assigned via DOM properties
        modal.innerHTML = `
            <div class="hp-modal-content" role="dialog" aria-modal="true" aria-labelledby="hp-modal-title" tabindex="-1">
                <div class="hp-modal-header">
                    <div class="hp-modal-title-row">
                        <h2 id="hp-modal-title">Holodex Proxy Settings</h2>
                        <span class="hp-pill hp-pill-warn" id="hp-unsaved-badge" style="display: none;">Unsaved changes</span>
                    </div>
                    <button type="button" class="hp-close-btn" aria-label="Close settings">×</button>
                </div>

                <div class="hp-tabs" role="tablist">
                    <button type="button" id="hp-tab-channels" class="hp-tab-btn hp-active" role="tab" aria-selected="true" aria-controls="hp-panel-channels" data-tab="channels">Channels <span id="hp-tab-channels-badge" class="hp-tab-badge"></span></button>
                    <button type="button" id="hp-tab-live" class="hp-tab-btn" role="tab" aria-selected="false" aria-controls="hp-panel-live" data-tab="live">Live &amp; Upcoming <span id="hp-tab-live-badge" class="hp-tab-badge"></span></button>
                    <button type="button" id="hp-tab-api" class="hp-tab-btn" role="tab" aria-selected="false" aria-controls="hp-panel-api" data-tab="api">API &amp; Sync <span id="hp-tab-api-dot" class="hp-tab-dot" title="YouTube API key not set"></span></button>
                    <button type="button" id="hp-tab-backup" class="hp-tab-btn" role="tab" aria-selected="false" aria-controls="hp-panel-backup" data-tab="backup">Backup &amp; Storage</button>
                </div>

                <div class="hp-modal-body">
                    <div id="hp-status-banner" class="hp-status-banner" role="status" aria-live="polite"></div>

                    <div id="hp-panel-channels" class="hp-tab-panel" role="tabpanel" aria-labelledby="hp-tab-channels" style="display: flex;">
                        <div id="hp-missing-key-callout" class="hp-inline-callout">
                            <span>Add a YouTube API key to sync your YouTube channels.</span>
                            <button type="button" id="hp-goto-api-tab-btn">Configure API Key →</button>
                        </div>

                        <div class="hp-card">
                            <div class="hp-card-header">
                                <h3>Managed Channels</h3>
                                <button type="button" id="hp-add-channel-btn">+ Add Channel</button>
                            </div>

                            <div id="hp-add-edit-form" style="display: none;">
                                <h4 id="hp-form-title">Add New Channel</h4>
                                <input type="hidden" id="hp-edit-key">
                                <div class="hp-grid-2">
                                    <div class="hp-form-group">
                                        <label for="hp-channel-name">Display Name*</label>
                                        <input type="text" id="hp-channel-name" placeholder="Channel display name">
                                    </div>
                                    <div class="hp-form-group">
                                        <label for="hp-channel-twitter">Twitter / X Handle</label>
                                        <input type="text" id="hp-channel-twitter" placeholder="handle or https://x.com/handle">
                                    </div>
                                    <div class="hp-form-group">
                                        <label for="hp-channel-yt">YouTube Channel ID</label>
                                        <input type="text" id="hp-channel-yt" placeholder="UC... or channel URL">
                                    </div>
                                    <div class="hp-form-group">
                                        <label for="hp-channel-twitch">Twitch Username</label>
                                        <input type="text" id="hp-channel-twitch" placeholder="username or https://twitch.tv/...">
                                    </div>
                                </div>
                                <div class="hp-form-group" style="margin-top: 14px;">
                                    <label for="hp-channel-thumb">Thumbnail URL (optional)</label>
                                    <div class="hp-input-row">
                                        <img id="hp-thumb-preview" class="hp-thumb-preview" alt="" style="display: none;">
                                        <input type="url" id="hp-channel-thumb" placeholder="Leave empty to use default icon">
                                    </div>
                                </div>
                                <div class="hp-form-actions">
                                    <button type="button" id="hp-save-channel-btn">Save Channel</button>
                                    <button type="button" id="hp-cancel-channel-btn">Cancel</button>
                                    <span class="hp-hint" style="margin: 0;">* Display Name plus a YouTube ID or Twitch username required.</span>
                                </div>
                            </div>

                            <div class="hp-toolbar">
                                <input type="search" id="hp-channel-search" placeholder="Search name, YouTube ID, Twitch, or Twitter...">
                                <div class="hp-filter-group" id="hp-platform-filters">
                                    <button type="button" class="hp-filter-btn hp-active" data-filter="all">All</button>
                                    <button type="button" class="hp-filter-btn" data-filter="youtube">YouTube</button>
                                    <button type="button" class="hp-filter-btn" data-filter="twitch">Twitch</button>
                                    <button type="button" class="hp-filter-btn" data-filter="both">Both</button>
                                </div>
                            </div>

                            <div id="hp-channel-list"></div>
                        </div>
                    </div>

                    <div id="hp-panel-live" class="hp-tab-panel" role="tabpanel" aria-labelledby="hp-tab-live" style="display: none;">
                        <div class="hp-card">
                            <div class="hp-card-header">
                                <span class="hp-hint" id="hp-last-stream-check"></span>
                                <button type="button" id="hp-check-live-btn">Check now</button>
                            </div>
                            <div id="hp-stream-list"></div>
                        </div>
                    </div>

                    <div id="hp-panel-api" class="hp-tab-panel" role="tabpanel" aria-labelledby="hp-tab-api" style="display: none;">
                        <div class="hp-card">
                            <div class="hp-card-header">
                                <div style="display: flex; align-items: center; gap: 10px;">
                                    <h3>YouTube Data API v3</h3>
                                    <span class="hp-pill" id="hp-api-key-status"></span>
                                </div>
                                <a class="hp-help-link" href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noreferrer">Open Google Cloud Console ↗</a>
                            </div>
                            <div class="hp-form-group">
                                <label for="hp-api-key">YouTube API Key</label>
                                <div class="hp-input-row">
                                    <input type="password" id="hp-api-key" autocomplete="off" placeholder="AIza...">
                                    <button type="button" id="hp-toggle-api-key">Show</button>
                                    <button type="button" id="hp-clear-api-key" style="display: none;">Clear</button>
                                </div>
                                <span class="hp-hint" id="hp-api-key-hint">YouTube channels need a key. Twitch channels work without one.</span>
                            </div>
                        </div>

                        <div class="hp-card">
                            <div class="hp-card-header">
                                <h3>Sync schedule</h3>
                            </div>
                            <div class="hp-grid-2">
                                <div class="hp-form-group">
                                    <label for="hp-upcoming-delay">Check live and upcoming streams every (minutes)</label>
                                    <input type="number" id="hp-upcoming-delay" min="1">
                                </div>
                                <div class="hp-form-group">
                                    <label for="hp-channel-delay">Check for channel updates every (hours)</label>
                                    <input type="number" id="hp-channel-delay" min="1">
                                </div>
                            </div>
                            <div class="hp-form-group" style="margin-top: 16px;">
                                <label class="hp-checkbox-label" for="hp-scrape-archives">
                                    <input type="checkbox" id="hp-scrape-archives" aria-describedby="hp-archive-hint">
                                    <span>Sync past YouTube videos</span>
                                </label>
                                <span class="hp-hint" id="hp-archive-hint">Turn this off to stop adding to your video history. Live and upcoming checks continue, and your existing history stays available.</span>
                            </div>
                            <div class="hp-form-group" id="hp-archive-pace-group" style="margin-top: 12px;">
                                <label class="hp-checkbox-label" for="hp-update-one-channel">
                                    <input type="checkbox" id="hp-update-one-channel" aria-describedby="hp-archive-pace-hint">
                                    <span>Sync one video archive per check</span>
                                </label>
                                <span class="hp-hint" id="hp-archive-pace-hint">Spreads YouTube API usage across checks when past video syncing is on.</span>
                            </div>
                        </div>
                    </div>

                    <div id="hp-panel-backup" class="hp-tab-panel" role="tabpanel" aria-labelledby="hp-tab-backup" style="display: none;">
                        <div class="hp-card">
                            <div class="hp-card-header">
                                <h3>Export &amp; Import Settings</h3>
                            </div>

                            <div class="hp-backup-row">
                                <div>
                                    <label class="hp-checkbox-label" for="hp-export-include-key">
                                        <input type="checkbox" id="hp-export-include-key">
                                        <span>Include YouTube API key in export</span>
                                    </label>
                                    <span class="hp-hint" id="hp-export-key-hint">Leave unchecked to export settings without your API key.</span>
                                </div>
                                <div class="hp-backup-controls">
                                    <button type="button" id="hp-export-settings-btn" title="Download settings as JSON">Export JSON</button>
                                    <button type="button" id="hp-copy-settings-btn" title="Copy export JSON to clipboard">Copy JSON</button>
                                </div>
                            </div>

                            <div class="hp-backup-row">
                                <div class="hp-backup-controls">
                                    <select id="hp-import-mode" aria-label="Channel import mode" style="width: auto;">
                                        <option value="replace">Import: Replace channels</option>
                                        <option value="merge">Import: Merge channels</option>
                                    </select>
                                    <label class="hp-checkbox-label" for="hp-import-overwrite-key" title="When unchecked, an existing API key will not be overwritten by an imported key">
                                        <input type="checkbox" id="hp-import-overwrite-key">
                                        <span>Overwrite existing API key</span>
                                    </label>
                                </div>
                                <div class="hp-backup-controls">
                                    <button type="button" id="hp-import-settings-btn" title="Load settings from a .json file">Import File</button>
                                    <button type="button" id="hp-paste-import-btn" title="Paste JSON settings directly">Paste JSON</button>
                                    <input type="file" id="hp-import-file-input" style="display: none;" accept=".json">
                                </div>
                            </div>

                            <div id="hp-paste-import-box">
                                <textarea id="hp-paste-import-text" rows="5" placeholder="Paste exported Holodex Proxy JSON here..."></textarea>
                                <div class="hp-form-actions" style="margin-top: 10px;">
                                    <button type="button" id="hp-apply-paste-import-btn">Load Pasted JSON</button>
                                    <button type="button" id="hp-cancel-paste-import-btn">Cancel</button>
                                </div>
                            </div>
                        </div>

                        <div class="hp-card">
                            <div class="hp-card-header">
                                <div style="display: flex; align-items: center; gap: 10px;">
                                    <h3>Saved video history</h3>
                                    <span class="hp-pill" id="hp-cache-video-count"></span>
                                </div>
                            </div>
                            <div class="hp-backup-row">
                                <div>
                                    <span class="hp-hint">Deleting synced data removes video history, stream listings, and channel profiles from this browser. Rebuilding video history can take time and uses YouTube API quota. Your saved channels and settings are kept.</span>
                                </div>
                                <div class="hp-backup-controls">
                                    <button type="button" id="hp-clear-cache-btn">Delete synced data</button>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                <div class="hp-modal-footer">
                    <span class="hp-hint" id="hp-footer-note" style="margin: 0;">All changes saved</span>
                    <div class="hp-footer-actions">
                        <button type="button" id="hp-cancel-settings-btn">Close</button>
                        <button type="button" id="hp-save-settings-btn">Save &amp; Apply Settings</button>
                    </div>
                </div>
            </div>
        `;

        document.body.appendChild(modal);

        const dialogContent = modal.querySelector(".hp-modal-content");
        const statusBanner = modal.querySelector("#hp-status-banner");
        const cacheVideoCount = modal.querySelector("#hp-cache-video-count");
        const unsavedBadge = modal.querySelector("#hp-unsaved-badge");
        const footerNote = modal.querySelector("#hp-footer-note");

        const tabOrder = ["channels", "live", "api", "backup"];
        const tabButtons = Object.fromEntries(tabOrder.map((name) => [name, modal.querySelector(`#hp-tab-${name}`)]));
        const tabPanels = Object.fromEntries(tabOrder.map((name) => [name, modal.querySelector(`#hp-panel-${name}`)]));
        const tabChannelsBadge = modal.querySelector("#hp-tab-channels-badge");
        const tabLiveBadge = modal.querySelector("#hp-tab-live-badge");
        const tabApiDot = modal.querySelector("#hp-tab-api-dot");
        const missingKeyCallout = modal.querySelector("#hp-missing-key-callout");
        const gotoApiTabBtn = modal.querySelector("#hp-goto-api-tab-btn");

        const listDiv = modal.querySelector("#hp-channel-list");
        const searchInput = modal.querySelector("#hp-channel-search");
        const filterGroup = modal.querySelector("#hp-platform-filters");
        const addEditForm = modal.querySelector("#hp-add-edit-form");
        const addChannelBtn = modal.querySelector("#hp-add-channel-btn");
        const nameInput = modal.querySelector("#hp-channel-name");
        const twitterInput = modal.querySelector("#hp-channel-twitter");
        const thumbInput = modal.querySelector("#hp-channel-thumb");
        const thumbPreview = modal.querySelector("#hp-thumb-preview");
        const ytInput = modal.querySelector("#hp-channel-yt");
        const twitchInput = modal.querySelector("#hp-channel-twitch");
        const channelFormInputs = [nameInput, twitterInput, thumbInput, ytInput, twitchInput];
        let initialChannelFormValues = [];
        const formTitle = modal.querySelector("#hp-form-title");
        const editKeyInput = modal.querySelector("#hp-edit-key");
        const saveChannelBtn = modal.querySelector("#hp-save-channel-btn");
        const cancelChannelBtn = modal.querySelector("#hp-cancel-channel-btn");

        const saveSettingsBtn = modal.querySelector("#hp-save-settings-btn");
        const cancelSettingsBtn = modal.querySelector("#hp-cancel-settings-btn");
        const closeBtn = modal.querySelector(".hp-close-btn");
        const apiKeyInput = modal.querySelector("#hp-api-key");
        const apiKeyStatus = modal.querySelector("#hp-api-key-status");
        const apiKeyHint = modal.querySelector("#hp-api-key-hint");
        const clearApiKeyBtn = modal.querySelector("#hp-clear-api-key");
        const upcomingDelayInput = modal.querySelector("#hp-upcoming-delay");
        const channelDelayInput = modal.querySelector("#hp-channel-delay");
        const scrapeArchivesInput = modal.querySelector("#hp-scrape-archives");
        const archivePaceGroup = modal.querySelector("#hp-archive-pace-group");
        const updateOneInput = modal.querySelector("#hp-update-one-channel");
        const toggleApiKeyBtn = modal.querySelector("#hp-toggle-api-key");

        const exportIncludeKeyInput = modal.querySelector("#hp-export-include-key");
        const exportKeyHint = modal.querySelector("#hp-export-key-hint");
        const exportBtn = modal.querySelector("#hp-export-settings-btn");
        const copySettingsBtn = modal.querySelector("#hp-copy-settings-btn");
        const importModeSelect = modal.querySelector("#hp-import-mode");
        const importOverwriteKeyInput = modal.querySelector("#hp-import-overwrite-key");
        const importBtn = modal.querySelector("#hp-import-settings-btn");
        const importFileInput = modal.querySelector("#hp-import-file-input");
        const pasteImportBtn = modal.querySelector("#hp-paste-import-btn");
        const pasteImportBox = modal.querySelector("#hp-paste-import-box");
        const pasteImportText = modal.querySelector("#hp-paste-import-text");
        const applyPasteImportBtn = modal.querySelector("#hp-apply-paste-import-btn");
        const cancelPasteImportBtn = modal.querySelector("#hp-cancel-paste-import-btn");
        const checkLiveBtn = modal.querySelector("#hp-check-live-btn");
        const lastStreamCheck = modal.querySelector("#hp-last-stream-check");
        const streamList = modal.querySelector("#hp-stream-list");
        const clearCacheBtn = modal.querySelector("#hp-clear-cache-btn");

        upcomingDelayInput.value = String(state.settings.upcomingUpdateDelayMinutes);
        channelDelayInput.value = String(state.settings.channelDataUpdateDelayHours);
        scrapeArchivesInput.checked = state.settings.scrapeArchives;
        updateOneInput.checked = Boolean(state.settings.updateOneChannelAtATime);

        let currentPage = 1;
        const ITEMS_PER_PAGE = 10;
        let sortDirection = null; // null | 'asc' | 'desc'
        let searchQuery = "";
        let platformFilter = "all"; // 'all' | 'youtube' | 'twitch' | 'both'

        function setActiveTab(tabName) {
            for (const [name, btn] of Object.entries(tabButtons)) {
                const isActive = name === tabName;
                btn.className = isActive ? "hp-tab-btn hp-active" : "hp-tab-btn";
                btn.setAttribute("aria-selected", String(isActive));
                btn.tabIndex = isActive ? 0 : -1;
                tabPanels[name].style.display = isActive ? "flex" : "none";
            }
            if (tabName === "live") renderStreamList();
        }

        function createEl(tag, props, ...children) {
            const el = document.createElement(tag);
            if (props) {
                for (const [key, val] of Object.entries(props)) {
                    if (val === undefined || val === null || val === false) continue;
                    el[key] = val;
                }
            }
            for (const child of children) {
                if (child) el.appendChild(child);
            }
            return el;
        }

        function createChannelAvatar(displayName, avatarUrl) {
            const createMonogramBadge = () =>
                createEl("span", {
                    className: "hp-avatar-fallback",
                    textContent: (displayName || "").trim().slice(0, 1).toUpperCase() || "?",
                });

            if (!avatarUrl) return createMonogramBadge();

            const img = createEl("img", { className: "hp-avatar", src: avatarUrl, alt: "" });
            img.onerror = () => {
                if (img.parentNode) img.parentNode.replaceChild(createMonogramBadge(), img);
            };
            return img;
        }

        function renderStreamList() {
            const { streamsData, lastStreamDataUpdate } = state.cache;
            const savedChannelStreams = streamsData.filter((stream) =>
                isStreamForActiveChannel(stream, state.youtubeById, state.twitchByLower)
            );
            const liveCount = savedChannelStreams.filter((stream) => stream.status === "live").length;
            const upcomingCount = savedChannelStreams.filter((stream) => stream.status === "upcoming").length;
            const totalStreams = liveCount + upcomingCount;

            if (tabLiveBadge) {
                tabLiveBadge.textContent = totalStreams > 0 ? String(totalStreams) : "";
                tabLiveBadge.style.display = totalStreams > 0 ? "inline-flex" : "none";
                tabLiveBadge.className = liveCount > 0 ? "hp-tab-badge hp-tab-badge-live" : "hp-tab-badge";
            }

            if (tabPanels.live.style.display !== "flex") return;

            lastStreamCheck.textContent = lastStreamDataUpdate
                ? `Last checked ${new Date(lastStreamDataUpdate).toLocaleString()}`
                : "No stream checks yet";
            streamList.textContent = "";

            for (const [status, label] of [["live", "Live now"], ["upcoming", "Upcoming"]]) {
                const isLive = status === "live";
                const streams = savedChannelStreams
                    .filter((stream) => stream.status === status)
                    .map((stream) => ({
                        stream,
                        time: parseTimestamp((isLive ? stream.start_actual : stream.start_scheduled) || stream.available_at),
                    }))
                    .sort((a, b) => (a.time || Infinity) - (b.time || Infinity));

                const heading = createEl(
                    "h3",
                    null,
                    isLive && streams.length > 0 ? createEl("span", { className: "hp-live-dot" }) : null,
                    createEl("span", { textContent: streams.length > 0 ? `${label} (${streams.length})` : label })
                );
                const section = createEl("section", { className: "hp-stream-section" }, heading);

                if (streams.length === 0) {
                    section.appendChild(
                        createEl("p", {
                            className: "hp-stream-empty",
                            textContent: isLive ? "No live streams found." : "No upcoming streams found.",
                        })
                    );
                } else {
                    const list = createEl("ul", { className: "hp-stream-list" });
                    for (const { stream, time } of streams) {
                        const twitch = isTwitchPlaceholder(stream);
                        const login = twitch ? extractTwitchLoginFromStream(stream) : "";
                        const ytChannelId = !twitch ? (stream.channel?.id || stream.channel_id || "") : "";
                        const channelName =
                            (twitch ? state.twitchByLower.get(login)?.name : state.youtubeById.get(ytChannelId)?.name) ||
                            stream.channel?.name ||
                            "";
                        const avatarUrl =
                            (twitch ? state.thumbnailByLowerId.get(login) : state.thumbnailByExactId.get(ytChannelId)) ||
                            stream.channel?.photo ||
                            (ytChannelId ? state.cache.channelsData[ytChannelId]?.channelData?.photo : "") ||
                            "";
                        const url = twitch
                            ? (/^[a-z0-9_]+$/i.test(login || "") ? `https://www.twitch.tv/${login}` : "")
                            : (/^[\w-]{11}$/.test(stream.id) ? `/watch/${stream.id}` : "");
                        const viewers = isLive && Number.isFinite(Number(stream.live_viewers)) && Number(stream.live_viewers) > 0
                            ? `${Number(stream.live_viewers).toLocaleString()} watching`
                            : "";

                        const title = createEl(url ? "a" : "span", {
                            className: "hp-stream-title",
                            textContent: stream.title || "Untitled stream",
                            ...(url ? { href: url, target: "_blank", rel: "noopener" } : null),
                        });
                        const details = createEl("div", {
                            className: "hp-stream-meta",
                            textContent: [
                                channelName,
                                viewers,
                                time ? `${isLive ? "Started" : "Scheduled for"} ${new Date(time).toLocaleString()}` : "",
                            ].filter(Boolean).join(" · "),
                        });
                        const main = createEl(
                            "div",
                            { className: "hp-stream-main" },
                            createChannelAvatar(channelName || stream.title, avatarUrl),
                            createEl("div", { className: "hp-stream-info" }, title, details)
                        );
                        const badges = createEl(
                            "div",
                            { className: "hp-stream-badges" },
                            createEl("span", {
                                className: twitch ? "hp-badge hp-badge-tw" : "hp-badge hp-badge-yt",
                                textContent: twitch ? "Twitch" : "YouTube",
                            }),
                            createEl("span", {
                                className: isLive ? "hp-badge hp-badge-live" : "hp-badge hp-badge-upcoming",
                                textContent: isLive ? "LIVE" : "Upcoming",
                            })
                        );
                        list.appendChild(createEl("li", null, main, badges));
                    }
                    section.appendChild(list);
                }
                streamList.appendChild(section);
            }
        }

        function updateApiKeyUi() {
            const hasKey = Boolean(draftApiKey);
            const isSavedKey = Boolean(hasKey && draftApiKey === (state.settings.youtubeApiKey || ""));
            const hasYtChannel = Object.values(modalChannelInfos).some((info) => Boolean(info?.youtube));
            const needsKey = hasYtChannel && !hasKey;

            if (apiKeyStatus) {
                apiKeyStatus.textContent = isSavedKey
                    ? "✓ Saved"
                    : hasKey
                        ? "Unsaved"
                        : needsKey
                            ? "Missing"
                            : "Not set";
                apiKeyStatus.className = isSavedKey
                    ? "hp-pill hp-pill-ok"
                    : hasKey || needsKey
                        ? "hp-pill hp-pill-warn"
                        : "hp-pill";
            }
            if (clearApiKeyBtn) {
                clearApiKeyBtn.style.display = hasKey ? "inline-block" : "none";
            }
            apiKeyInput.className = isSavedKey && !isApiKeyRevealed ? "hp-input-configured" : "";
            apiKeyInput.placeholder = isSavedKey && !isApiKeyRevealed ? "••••••••••••••••••••••••" : "AIza...";
            if (apiKeyHint) {
                apiKeyHint.textContent = isSavedKey
                    ? "Saved and hidden. Paste a new key to replace it, or click Show."
                    : hasKey
                        ? "Click Save & Apply Settings to save this key."
                        : "YouTube channels need a key. Twitch channels work without one.";
            }
            if (missingKeyCallout) missingKeyCallout.style.display = needsKey ? "flex" : "none";
            if (tabApiDot) tabApiDot.style.display = needsKey ? "inline-block" : "none";
        }

        function showStatus(message, level = "info") {
            statusBanner.textContent = message;
            statusBanner.className = `hp-status-banner hp-visible hp-status-${level}`;
        }

        function updateStatsUi() {
            const channelCount = Object.keys(modalChannelInfos).length;
            if (tabChannelsBadge) {
                tabChannelsBadge.textContent = channelCount > 0 ? String(channelCount) : "";
                tabChannelsBadge.style.display = channelCount > 0 ? "inline-flex" : "none";
            }
            if (cacheVideoCount) {
                const cachedVideos = state.videoById.size;
                cacheVideoCount.textContent = `${cachedVideos.toLocaleString()} video${cachedVideos === 1 ? "" : "s"} in history`;
            }
        }

        function hasUnsavedChannelFormChanges() {
            return isChannelFormOpen && channelFormInputs.some(
                (input, index) => input.value !== initialChannelFormValues[index]
            );
        }

        function hasUnsavedChanges() {
            if (hasUnsavedChannelFormChanges()) return true;
            const currentKey = canonicalizeSettingsForCompare({
                youtubeApiKey: draftApiKey,
                scrapeArchives: scrapeArchivesInput.checked,
                updateOneChannelAtATime: Boolean(updateOneInput.checked),
                upcomingUpdateDelayMinutes: Number.parseInt(upcomingDelayInput.value, 10),
                channelDataUpdateDelayHours: Number.parseInt(channelDelayInput.value, 10),
                channelInfos: modalChannelInfos,
            });
            return currentKey !== committedSettingsKey;
        }

        function updateDirtyUi() {
            const dirty = hasUnsavedChanges();
            const archivesEnabled = Boolean(scrapeArchivesInput.checked);
            updateOneInput.disabled = !archivesEnabled;
            if (archivePaceGroup) {
                archivePaceGroup.className = archivesEnabled ? "hp-form-group" : "hp-form-group hp-field-disabled";
            }
            unsavedBadge.style.display = dirty ? "inline-flex" : "none";
            footerNote.textContent = dirty ? "You have unsaved changes." : "All changes saved";
            updateApiKeyUi();
        }

        function updateThumbPreview() {
            const url = thumbInput.value.trim();
            if (url) {
                thumbPreview.src = url;
                thumbPreview.style.display = "block";
            } else {
                thumbPreview.src = "";
                thumbPreview.style.display = "none";
            }
        }

        function closeModal() {
            document.removeEventListener("keydown", handleKeyDown);
            if (state.activeModalCleanup === requestCloseModal) {
                state.activeModalCleanup = null;
                state.refreshModalStreams = null;
            }
            modal.remove();
            if (previouslyFocused && typeof previouslyFocused.focus === "function") {
                try { previouslyFocused.focus(); } catch {}
            }
        }

        function requestCloseModal() {
            if (hasUnsavedChanges() && !confirm("You have unsaved changes. Discard them and close?")) {
                return false;
            }
            closeModal();
            return true;
        }

        function getFocusableElements() {
            if (typeof modal.querySelectorAll !== "function") return [];
            return Array.from(
                modal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
            ).filter((el) => {
                if (el.style?.display === "none") return false;
                if (typeof el.offsetParent !== "undefined" && el.offsetParent === null) return false;
                return true;
            });
        }

        function handleKeyDown(event) {
            if (event.key === "Escape") {
                requestCloseModal();
                return;
            }
            if (event.key === "Tab") {
                const focusables = getFocusableElements();
                if (focusables.length === 0) return;
                const first = focusables[0];
                const last = focusables[focusables.length - 1];
                const active = document.activeElement;
                if (event.shiftKey && (active === first || active === dialogContent)) {
                    event.preventDefault?.();
                    last.focus?.();
                } else if (!event.shiftKey && active === last) {
                    event.preventDefault?.();
                    first.focus?.();
                }
            }
        }
        state.activeModalCleanup = requestCloseModal;
        state.refreshModalStreams = renderStreamList;
        document.addEventListener("keydown", handleKeyDown);

        modal.addEventListener("click", (event) => {
            if (event.target === modal) {
                requestCloseModal();
            }
        });

        function readDraftSettings({ includeApiKey }) {
            const upcomingDelay = Number.parseInt(upcomingDelayInput.value, 10);
            if (!Number.isFinite(upcomingDelay) || upcomingDelay < 1) {
                return { ok: false, error: "Enter a live and upcoming check interval of at least 1 minute." };
            }

            const channelDelay = Number.parseInt(channelDelayInput.value, 10);
            if (!Number.isFinite(channelDelay) || channelDelay < 1) {
                return { ok: false, error: "Enter a channel update interval of at least 1 hour." };
            }

            return {
                ok: true,
                settings: {
                    youtubeApiKey: includeApiKey ? draftApiKey : "",
                    scrapeArchives: scrapeArchivesInput.checked,
                    updateOneChannelAtATime: Boolean(updateOneInput.checked),
                    upcomingUpdateDelayMinutes: upcomingDelay,
                    channelDataUpdateDelayHours: channelDelay,
                    channelInfos: sanitizeChannelInfos(modalChannelInfos),
                },
            };
        }

        function createActionButton(className, label, key, { disabled = false, title = "" } = {}) {
            const btn = createEl("button", { type: "button", className, textContent: label, disabled, title });
            btn.dataset.key = key;
            return btn;
        }

        function matchesFilters(name, info) {
            const hasYt = Boolean(info?.youtube);
            const hasTw = Boolean(info?.twitch);
            if (platformFilter === "youtube" && !hasYt) return false;
            if (platformFilter === "twitch" && !hasTw) return false;
            if (platformFilter === "both" && !(hasYt && hasTw)) return false;

            if (searchQuery) {
                const haystack = `${name} ${info?.youtube || ""} ${info?.twitch || ""} ${info?.twitter || ""}`.toLowerCase();
                if (!haystack.includes(searchQuery)) return false;
            }
            return true;
        }

        function renderModalChannelList() {
            listDiv.textContent = "";
            updateStatsUi();
            updateDirtyUi();

            const allKeys = Object.keys(modalChannelInfos);
            if (allKeys.length === 0) {
                listDiv.appendChild(
                    createEl("p", {
                        className: "hp-empty-state",
                        textContent: 'No channels configured yet. Click "+ Add Channel" to get started.',
                    })
                );
                return;
            }

            const keys = allKeys.filter((name) => matchesFilters(name, modalChannelInfos[name]));
            if (keys.length === 0) {
                listDiv.appendChild(
                    createEl("p", {
                        className: "hp-empty-state",
                        textContent: "No channels match your current search or filter.",
                    })
                );
                return;
            }

            if (sortDirection === "asc") {
                keys.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
            } else if (sortDirection === "desc") {
                keys.sort((a, b) => b.toLowerCase().localeCompare(a.toLowerCase()));
            }

            const totalItems = keys.length;
            const totalPages = Math.max(1, Math.ceil(totalItems / ITEMS_PER_PAGE));
            if (currentPage > totalPages) currentPage = totalPages;
            if (currentPage < 1) currentPage = 1;

            const startIndex = (currentPage - 1) * ITEMS_PER_PAGE;
            const pageKeys = keys.slice(startIndex, startIndex + ITEMS_PER_PAGE);

            const tableWrap = createEl("div", { className: "hp-table-wrap" });
            const table = createEl("table");
            const thead = createEl("thead");
            const headerRow = createEl("tr");

            const sortIndicator = sortDirection === "asc" ? " ▲" : sortDirection === "desc" ? " ▼" : "";
            const headers = [
                { text: `Name${sortIndicator}`, width: "28%", id: "hp-sort-name-header", sortable: true },
                { text: "Twitter", width: "16%" },
                { text: "YouTube", width: "26%" },
                { text: "Twitch", width: "16%" },
                { text: "Actions", width: "14%", nowrap: true },
            ];

            for (const col of headers) {
                const th = createEl("th");
                th.style.width = col.width;
                if (col.sortable) {
                    th.setAttribute(
                        "aria-sort",
                        sortDirection === "asc" ? "ascending" : sortDirection === "desc" ? "descending" : "none"
                    );
                    th.appendChild(createEl("button", { type: "button", id: col.id, className: "hp-sort-btn", textContent: col.text }));
                } else {
                    th.textContent = col.text;
                }
                if (col.nowrap) th.style.whiteSpace = "nowrap";
                headerRow.appendChild(th);
            }

            thead.appendChild(headerRow);
            table.appendChild(thead);

            const tbody = document.createElement("tbody");
            const savedChannelInfos = state.settings.channelInfos || {};

            for (const name of pageKeys) {
                const info = modalChannelInfos[name];
                const youtubeId = info?.youtube || "";
                const savedYoutubeId = savedChannelInfos[name]?.youtube || "";
                const isSavedYouTubeMatch = Boolean(youtubeId && savedYoutubeId === youtubeId);

                const cachedVideos = youtubeId ? state.cache.channelsData[youtubeId]?.videos : null;
                const videoCount = Array.isArray(cachedVideos) ? cachedVideos.length : 0;
                const nameText = createEl(
                    "div",
                    { className: "hp-name-text" },
                    createEl("span", { textContent: name }),
                    youtubeId
                        ? createEl("span", {
                              className: "hp-channel-sub",
                              textContent: `${videoCount.toLocaleString()} video${videoCount === 1 ? "" : "s"} in history`,
                          })
                        : null
                );
                const tr = createEl(
                    "tr",
                    null,
                    createEl("td", null, createEl("div", { className: "hp-name-cell" }, createChannelAvatar(name, info?.thumbnail), nameText)),
                    createEl("td", {
                        textContent: info?.twitter ? `@${info.twitter}` : "—",
                        className: info?.twitter ? "" : "hp-muted",
                    }),
                    createEl("td", {
                        textContent: youtubeId || "—",
                        className: youtubeId ? "hp-mono" : "hp-muted",
                    }),
                    createEl("td", {
                        textContent: info?.twitch || "—",
                        className: info?.twitch ? "" : "hp-muted",
                    })
                );

                const refreshTitle = !youtubeId
                    ? "Refresh requires a YouTube ID"
                    : !isSavedYouTubeMatch
                        ? "Save settings before refreshing this channel"
                        : state.settings.scrapeArchives
                            ? "Refresh the YouTube profile and video history"
                            : "Refresh the YouTube profile";

                tr.appendChild(
                    createEl(
                        "td",
                        null,
                        createActionButton("hp-refresh-channel-btn", "Refresh", name, {
                            disabled: !isSavedYouTubeMatch,
                            title: refreshTitle,
                        }),
                        createActionButton("hp-edit-channel-btn", "Edit", name, {
                            title: "Edit channel details",
                        }),
                        createActionButton("hp-delete-channel-btn", "Delete", name, {
                            title: "Remove channel from configuration",
                        })
                    )
                );
                tbody.appendChild(tr);
            }

            table.appendChild(tbody);
            tableWrap.appendChild(table);
            listDiv.appendChild(tableWrap);

            const endItem = Math.min(startIndex + pageKeys.length, totalItems);
            const paginationDiv = createEl(
                "div",
                { className: "hp-pagination" },
                createEl("span", { textContent: `Showing ${startIndex + 1}–${endItem} of ${totalItems}` }),
                totalPages > 1
                    ? createEl(
                          "div",
                          { className: "hp-pagination-btns" },
                          createEl("button", { type: "button", id: "hp-prev-page", textContent: "Previous", disabled: currentPage === 1 }),
                          createEl("span", { textContent: `Page ${currentPage} of ${totalPages}` }),
                          createEl("button", { type: "button", id: "hp-next-page", textContent: "Next", disabled: currentPage === totalPages })
                      )
                    : null
            );

            listDiv.appendChild(paginationDiv);
        }

        async function handleForceRefreshClick(button) {
            const key = button.dataset.key;
            if (!state.settings.youtubeApiKey) {
                showStatus("Save a YouTube API key in API & Sync before refreshing this channel.", "error");
                return;
            }

            const refreshTitle = button.title;
            button.disabled = true;
            button.textContent = "Refreshing...";
            button.title = "Refresh in progress...";
            showStatus(`Refreshing "${key}"...`, "info");

            try {
                const result = await forceRefreshChannelByName(key);
                showStatus(result.message, result.ok ? "success" : result.partial ? "warn" : "error");
                renderModalChannelList();
            } catch (error) {
                log.error(`Error during force refresh for channel ${key}:`, error);
                showStatus(`Error refreshing channel "${key}". Check the console for details.`, "error");
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.textContent = "Refresh";
                    button.title = refreshTitle;
                }
            }
        }

        function showModalAddEditForm(key = null) {
            if (hasUnsavedChannelFormChanges() && !confirm("Discard your unsaved channel edits?")) return;
            if (key && modalChannelInfos[key]) {
                const data = modalChannelInfos[key];
                formTitle.textContent = `Edit Channel: ${key}`;
                editKeyInput.value = key;
                nameInput.value = key;
                twitterInput.value = data.twitter || "";
                thumbInput.value = data.thumbnail || "";
                ytInput.value = data.youtube || "";
                twitchInput.value = data.twitch || "";
            } else {
                formTitle.textContent = "Add New Channel";
                editKeyInput.value = "";
                nameInput.value = "";
                twitterInput.value = "";
                thumbInput.value = "";
                ytInput.value = "";
                twitchInput.value = "";
            }
            initialChannelFormValues = channelFormInputs.map((input) => input.value);
            updateThumbPreview();
            isChannelFormOpen = true;
            addEditForm.style.display = "block";
            addChannelBtn.style.display = "none";
            updateDirtyUi();
            if (typeof nameInput.focus === "function") nameInput.focus();
        }

        function hideModalAddEditForm() {
            isChannelFormOpen = false;
            addEditForm.style.display = "none";
            addChannelBtn.style.display = "inline-block";
            updateDirtyUi();
        }

        function saveModalChannelChange() {
            const originalKey = editKeyInput.value;
            const name = nameInput.value.trim();

            if (!name) {
                showStatus("Display Name is required.", "error");
                return false;
            }

            const entry = sanitizeChannelEntry({
                twitter: twitterInput.value,
                thumbnail: thumbInput.value,
                youtube: ytInput.value,
                twitch: twitchInput.value,
            });

            if (!entry) {
                showStatus("Provide either a YouTube Channel ID or a Twitch Username to track.", "error");
                return false;
            }

            if (entry.youtube && !entry.youtube.startsWith("UC")) {
                showStatus(
                    `YouTube Channel ID "${entry.youtube}" should start with "UC" (not an @handle).`,
                    "error"
                );
                return false;
            }

            const isRename = Boolean(originalKey && originalKey !== name);
            if ((!originalKey || isRename) && Object.prototype.hasOwnProperty.call(modalChannelInfos, name)) {
                showStatus(`A channel named "${name}" already exists. Please use a unique name.`, "error");
                return false;
            }

            // Prevent duplicate YouTube IDs or Twitch logins across different channels
            for (const [existingName, existingInfo] of Object.entries(modalChannelInfos)) {
                if (existingName === originalKey) continue;
                if (entry.youtube && existingInfo?.youtube === entry.youtube) {
                    showStatus(`YouTube ID "${entry.youtube}" is already assigned to "${existingName}".`, "error");
                    return false;
                }
                if (
                    entry.twitch &&
                    existingInfo?.twitch &&
                    existingInfo.twitch.toLowerCase() === entry.twitch.toLowerCase()
                ) {
                    showStatus(`Twitch username "${entry.twitch}" is already assigned to "${existingName}".`, "error");
                    return false;
                }
            }

            if (isRename) {
                // Preserve insertion order while renaming key
                const rebuilt = {};
                for (const [k, v] of Object.entries(modalChannelInfos)) {
                    if (k === originalKey) rebuilt[name] = entry;
                    else rebuilt[k] = v;
                }
                modalChannelInfos = rebuilt;
            } else {
                modalChannelInfos[name] = entry;
            }

            renderModalChannelList();
            hideModalAddEditForm();
            showStatus(
                originalKey ? `Updated "${name}" in draft. Click Save & Apply to persist.` : `Added "${name}" to draft. Click Save & Apply to persist.`,
                "success"
            );
            log.info(`Channel "${name}" updated locally in modal.`);
            return true;
        }

        function deleteModalChannel(key) {
            if (
                confirm(
                    `Are you sure you want to delete the channel "${key}" from the configuration? This will take effect when you save settings.`
                )
            ) {
                delete modalChannelInfos[key];
                if (editKeyInput.value === key) hideModalAddEditForm();
                renderModalChannelList();
                showStatus(`"${key}" will be removed when you save your settings.`, "warn");
                log.info(`Channel "${key}" marked for deletion locally in modal.`);
            }
        }

        function applyImportedJsonText(rawText) {
            let parsed;
            try {
                parsed = JSON.parse(rawText);
            } catch (err) {
                log.error("Import Error:", err);
                showStatus("Failed to import settings: invalid JSON syntax.", "error");
                return false;
            }

            const validation = validateImportedSettings(parsed);
            if (!validation.ok) {
                showStatus(`Failed to import settings: ${validation.error}`, "error");
                return false;
            }

            const { updates } = validation;
            const notes = [];

            if (updates.youtubeApiKey !== undefined) {
                const allowOverwrite = Boolean(importOverwriteKeyInput.checked);
                if (!draftApiKey || allowOverwrite) {
                    draftApiKey = updates.youtubeApiKey;
                    savedBaseApiKey = draftApiKey;
                    if (isApiKeyRevealed) apiKeyInput.value = draftApiKey;
                    notes.push("API key loaded");
                } else {
                    notes.push("existing API key kept (tick 'Overwrite existing API key' to replace)");
                }
            }
            if (updates.scrapeArchives !== undefined) {
                scrapeArchivesInput.checked = updates.scrapeArchives;
            }
            if (updates.updateOneChannelAtATime !== undefined) {
                updateOneInput.checked = updates.updateOneChannelAtATime;
            }
            if (updates.upcomingUpdateDelayMinutes !== undefined) {
                upcomingDelayInput.value = String(updates.upcomingUpdateDelayMinutes);
            }
            if (updates.channelDataUpdateDelayHours !== undefined) {
                channelDelayInput.value = String(updates.channelDataUpdateDelayHours);
            }
            if (updates.channelInfos !== undefined) {
                const mode = importModeSelect.value === "merge" ? "merge" : "replace";
                if (mode === "merge") {
                    modalChannelInfos = { ...modalChannelInfos, ...updates.channelInfos };
                    notes.push(`merged ${Object.keys(updates.channelInfos).length} channel(s)`);
                } else {
                    modalChannelInfos = updates.channelInfos;
                    notes.push(`loaded ${Object.keys(updates.channelInfos).length} channel(s)`);
                }
                currentPage = 1;
                renderModalChannelList();
            } else {
                updateDirtyUi();
            }

            const summary = notes.length > 0 ? ` (${notes.join(", ")})` : "";
            showStatus(`Settings loaded${summary}. Review them, then click Save & Apply Settings.`, "success");
            return true;
        }

        // Single delegated listener for channel table actions, sorting, and pagination
        listDiv.addEventListener("click", (event) => {
            const target = event.target;
            if (!target || target.nodeType !== 1) return;

            if (target.id === "hp-sort-name-header") {
                sortDirection = sortDirection === null ? "asc" : sortDirection === "asc" ? "desc" : null;
                renderModalChannelList();
                return;
            }
            if (target.id === "hp-prev-page" && currentPage > 1) {
                currentPage--;
                renderModalChannelList();
                return;
            }
            if (target.id === "hp-next-page") {
                currentPage++;
                renderModalChannelList();
                return;
            }
            if (target.classList.contains("hp-refresh-channel-btn") && !target.disabled) {
                handleForceRefreshClick(target);
                return;
            }
            if (target.classList.contains("hp-edit-channel-btn")) {
                showModalAddEditForm(target.dataset.key);
                return;
            }
            if (target.classList.contains("hp-delete-channel-btn")) {
                deleteModalChannel(target.dataset.key);
            }
        });

        searchInput.addEventListener("input", () => {
            searchQuery = searchInput.value.trim().toLowerCase();
            currentPage = 1;
            renderModalChannelList();
        });

        filterGroup.addEventListener("click", (event) => {
            const btn = event.target;
            if (!btn || !btn.dataset?.filter) return;
            platformFilter = btn.dataset.filter;
            currentPage = 1;
            for (const sibling of filterGroup.querySelectorAll(".hp-filter-btn")) {
                if (sibling === btn) sibling.className = "hp-filter-btn hp-active";
                else sibling.className = "hp-filter-btn";
            }
            renderModalChannelList();
        });

        for (let idx = 0; idx < tabOrder.length; idx++) {
            const name = tabOrder[idx];
            const btn = tabButtons[name];
            if (!btn) continue;
            btn.addEventListener("click", () => setActiveTab(name));
            btn.addEventListener("keydown", (event) => {
                let nextIdx = null;
                if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabOrder.length;
                else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabOrder.length) % tabOrder.length;
                else if (event.key === "Home") nextIdx = 0;
                else if (event.key === "End") nextIdx = tabOrder.length - 1;
                if (nextIdx !== null) {
                    event.preventDefault?.();
                    const nextName = tabOrder[nextIdx];
                    setActiveTab(nextName);
                    tabButtons[nextName]?.focus?.();
                }
            });
        }

        if (gotoApiTabBtn) {
            gotoApiTabBtn.addEventListener("click", () => {
                setActiveTab("api");
                if (typeof apiKeyInput.focus === "function") apiKeyInput.focus();
            });
        }

        thumbInput.addEventListener("input", updateThumbPreview);
        for (const input of channelFormInputs) input.addEventListener("input", updateDirtyUi);
        apiKeyInput.addEventListener("input", () => {
            const typed = apiKeyInput.value.trim();
            if (isApiKeyRevealed) {
                draftApiKey = typed;
                savedBaseApiKey = typed;
            } else {
                // When masked, typing replaces the saved key; clearing the replacement box restores the saved key
                draftApiKey = typed || savedBaseApiKey;
            }
            updateDirtyUi();
        });
        upcomingDelayInput.addEventListener("input", updateDirtyUi);
        channelDelayInput.addEventListener("input", updateDirtyUi);
        scrapeArchivesInput.addEventListener("change", updateDirtyUi);
        updateOneInput.addEventListener("change", updateDirtyUi);

        exportIncludeKeyInput.addEventListener("change", () => {
            if (exportIncludeKeyInput.checked) {
                exportKeyHint.textContent = "Your API key will be included. Keep the exported settings private.";
                exportKeyHint.className = "hp-hint hp-hint-warn";
            } else {
                exportKeyHint.textContent = "Leave unchecked to export settings without your API key.";
                exportKeyHint.className = "hp-hint";
            }
        });

        closeBtn.addEventListener("click", requestCloseModal);
        cancelSettingsBtn.addEventListener("click", requestCloseModal);
        addChannelBtn.addEventListener("click", () => showModalAddEditForm());
        cancelChannelBtn.addEventListener("click", hideModalAddEditForm);
        saveChannelBtn.addEventListener("click", saveModalChannelChange);

        toggleApiKeyBtn.addEventListener("click", () => {
            isApiKeyRevealed = !isApiKeyRevealed;
            if (isApiKeyRevealed) {
                apiKeyInput.value = draftApiKey;
                apiKeyInput.type = "text";
                toggleApiKeyBtn.textContent = "Hide";
            } else {
                apiKeyInput.value = "";
                apiKeyInput.type = "password";
                toggleApiKeyBtn.textContent = "Show";
            }
            updateApiKeyUi();
        });

        if (clearApiKeyBtn) {
            clearApiKeyBtn.addEventListener("click", () => {
                draftApiKey = "";
                savedBaseApiKey = "";
                apiKeyInput.value = "";
                updateDirtyUi();
                showStatus("API key cleared in draft. Click Save & Apply to persist.", "warn");
            });
        }

        saveSettingsBtn.addEventListener("click", async () => {
            if (isSavingSettings) return;

            // Commit any open Add/Edit Channel form before saving so user edits are never silently discarded
            if (isChannelFormOpen) {
                if (!saveModalChannelChange()) {
                    setActiveTab("channels");
                    return;
                }
            }

            const draft = readDraftSettings({ includeApiKey: true });
            if (!draft.ok) {
                setActiveTab("api");
                showStatus(draft.error, "error");
                return;
            }

            // Preserve any unknown fields already stored in settings
            const newSettings = {
                ...state.settings,
                ...draft.settings,
            };

            isSavingSettings = true;
            saveSettingsBtn.disabled = true;
            try {
                await GM_setValue(STORAGE_KEYS.SETTINGS, newSettings);
                const archiveSyncResumed = newSettings.scrapeArchives && !state.settings.scrapeArchives;
                const youtubeKeyChanged = state.settings.youtubeApiKey !== newSettings.youtubeApiKey;
                const previousYouTube = state.youtubeById;
                const previousTwitch = state.twitchByLower;
                state.settings = newSettings;
                state.missingPlaylists.clear();
                state.recrawlBackoffUntil.clear();
                state.userVideosPageCursors.clear();
                rebuildChannelIndexes();
                const forceLive = [...state.twitchByLower.keys()].some((id) => !previousTwitch.has(id))
                    || Boolean(newSettings.youtubeApiKey && state.youtubeById.size && (
                        youtubeKeyChanged || [...state.youtubeById.keys()].some((id) => !previousYouTube.has(id))
                    ));

                let cacheMutated = pruneInactiveChannelsFromCache(state.youtubeById, state.twitchByLower);

                // Sync edited twitter/twitch metadata into cached channelData immediately
                for (const [ytId, { info }] of state.youtubeById.entries()) {
                    const chData = state.cache.channelsData[ytId]?.channelData;
                    if (!chData || !chData.id) continue;
                    const nextTwitter = info.twitter || "";
                    const nextTwitch = info.twitch || null;
                    if (chData.twitter !== nextTwitter || chData.twitch !== nextTwitch) {
                        chData.twitter = nextTwitter;
                        chData.twitch = nextTwitch;
                        markDirty({ channelId: ytId });
                        cacheMutated = true;
                    }
                }

                if (archiveSyncResumed) {
                    state.cache.lastChannelDataUpdate = 0;
                    markDirty({ meta: true });
                }
                if (cacheMutated) rebuildVideoIndexes();
                if (cacheMutated || archiveSyncResumed) {
                    await persistDirtyCache();
                }

                scanExistingChannelImages();
                notifyHolodexUi({ refreshFavorites: true, refreshLive: true });
                log.info("Settings saved and applied to runtime.");
                closeModal();
                requestUpdate({ forceLive, liveOnly: false, reconcileChannels: true });
            } catch (error) {
                log.error("Error saving settings:", error);
                showStatus("Error saving settings. Check the console for details.", "error");
            } finally {
                isSavingSettings = false;
                if (saveSettingsBtn.isConnected) saveSettingsBtn.disabled = false;
            }
        });

        function buildExportPayload() {
            const includeApiKey = Boolean(exportIncludeKeyInput.checked);
            const draft = readDraftSettings({ includeApiKey });
            if (!draft.ok) {
                setActiveTab("api");
                showStatus(draft.error, "error");
                return null;
            }
            return {
                includeApiKey,
                jsonText: JSON.stringify(draft.settings, null, 2),
                suffix: includeApiKey ? "(including API key)" : "(API key omitted)",
            };
        }

        exportBtn.addEventListener("click", () => {
            const payload = buildExportPayload();
            if (!payload) return;

            const blob = new Blob([payload.jsonText], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const a = createEl("a", { href: url, download: "holodex-proxy-settings.json" });
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            showStatus(`Exported settings JSON ${payload.suffix}.`, "success");
        });

        copySettingsBtn.addEventListener("click", async () => {
            const payload = buildExportPayload();
            if (!payload) return;

            try {
                if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(payload.jsonText);
                    showStatus(`Copied settings JSON ${payload.suffix} to clipboard.`, "success");
                } else {
                    showStatus("Clipboard API unavailable in this browser; use Export JSON instead.", "warn");
                }
            } catch (error) {
                log.error("Clipboard copy failed:", error);
                showStatus("Failed to copy to clipboard; use Export JSON instead.", "error");
            }
        });

        importBtn.addEventListener("click", () => importFileInput.click());

        importFileInput.addEventListener("change", (event) => {
            const file = event.target.files?.[0];
            if (!file) return;

            const reader = new FileReader();
            reader.onload = (loadEvent) => {
                try {
                    applyImportedJsonText(loadEvent.target.result);
                } finally {
                    importFileInput.value = "";
                }
            };
            reader.readAsText(file);
        });

        pasteImportBtn.addEventListener("click", () => {
            const isOpen = pasteImportBox.style.display === "block";
            pasteImportBox.style.display = isOpen ? "none" : "block";
            if (!isOpen) pasteImportText.value = "";
        });

        cancelPasteImportBtn.addEventListener("click", () => {
            pasteImportBox.style.display = "none";
            pasteImportText.value = "";
        });

        applyPasteImportBtn.addEventListener("click", () => {
            if (applyImportedJsonText(pasteImportText.value)) {
                pasteImportBox.style.display = "none";
                pasteImportText.value = "";
            }
        });

        checkLiveBtn.addEventListener("click", async () => {
            checkLiveBtn.disabled = true;
            checkLiveBtn.textContent = "Checking...";
            showStatus("Checking live & upcoming streams...", "info");
            try {
                await waitForInFlightUpdate();
                const res = await requestUpdate({ forceLive: true, liveOnly: true, reconcileChannels: false });
                renderModalChannelList();
                const count = state.cache.streamsData.length;
                const summary = `${count} live or upcoming ${count === 1 ? "stream" : "streams"} listed.`;
                if (res && res.ok === false) {
                    showStatus(
                        res.quotaExceeded
                            ? `YouTube rejected the check. Review your API key and quota. ${summary}`
                            : `Some streams could not be checked. ${summary}`,
                        res.partial || count > 0 ? "warn" : "error"
                    );
                } else {
                    showStatus(`Stream check complete. ${summary}`, "success");
                }
            } catch (error) {
                log.error("Manual live check error:", error);
                showStatus("Live check failed. See console for details.", "error");
            } finally {
                if (checkLiveBtn.isConnected) {
                    checkLiveBtn.disabled = false;
                    checkLiveBtn.textContent = "Check now";
                }
            }
        });

        clearCacheBtn.addEventListener("click", async () => {
            if (!confirm("Delete synced video history, stream listings, and channel profiles? Rebuilding video history can take time and uses YouTube API quota. Your saved channels and settings will be kept.")) {
                return;
            }
            clearCacheBtn.disabled = true;
            try {
                const res = await clearAllCachedData();
                renderModalChannelList();
                showStatus(
                    res.ok
                        ? "Synced data deleted. Future checks will restore stream listings and channel profiles. Video history will rebuild gradually if past video syncing is on."
                        : "Synced data was removed from this tab, but it could not be deleted from browser storage.",
                    res.ok ? "success" : "warn"
                );
            } catch (error) {
                log.error("Clear cache failed:", error);
                showStatus("Could not delete synced data. See the console for details.", "error");
            } finally {
                if (clearCacheBtn.isConnected) clearCacheBtn.disabled = false;
            }
        });

        setActiveTab("channels");
        renderModalChannelList();
        renderStreamList();
        if (dialogContent && typeof dialogContent.focus === "function") {
            dialogContent.focus();
        }
    }

    // =========================================================================
    // Bootstrap (Install synchronous hooks BEFORE awaiting storage)
    // =========================================================================

    installXhrInterceptor();
    installThumbnailObserver();
    GM_registerMenuCommand("Holodex Proxy Settings", createSettingsModal);

    state.initPromise = (async () => {
        try {
            await loadSettings();
            await loadCache();
        } catch (error) {
            log.error("Initialization error:", error);
        } finally {
            state.initialized = true;
            state.refreshModalStreams?.();
            scanExistingChannelImages();
        }
    })();

    state.initPromise.then(() => {
        log.info("Initializing background update...");
        requestUpdate({ forceLive: false, liveOnly: false, reconcileChannels: false });
    });
})();
