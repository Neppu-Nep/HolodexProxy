# Changelog

Notable user-visible changes per release. The userscript auto-updates from raw `main`, so each `vX.Y.Z` commit shipped immediately to users at the date listed.

## v0.8.0 (2026-11-29)
- **Redesigned settings** with a larger four-tab modal (**Channels**, **Live & Upcoming**, **API & Sync**, and **Backup & Storage**), inline status messages, and keyboard tab navigation. Closing settings prompts before discarding unsaved changes, including edits typed into an open channel form.
- **Live & Upcoming tab**: View currently live and scheduled streams from your saved channels at a glance, with a live count badge on the tab, channel avatars, viewer counts, platform/status pills, direct links, and a **Check now** button.
- **Optional past video syncing.** Added **API & Sync → Sync past YouTube videos** (on by default). Turning it off stops an in-progress archive sync before its next request and keeps your existing history available.
- **Improved channel and backup controls.** Added channel search and platform filters, automatic URL extraction for YouTube, Twitch, and X inputs, channel renaming, duplicate ID checks, opt-in API key export, **Copy JSON** and **Paste JSON**, merge and replace import options, and API-key overwrite protection. **Delete synced data** explains what is removed and why rebuilding video history can take time.
- **Local storage and migration.** Existing `HolodexProxyDetails` data migrates automatically to IndexedDB. If IndexedDB is unavailable, the userscript saves synced data in its own storage. Tabs use Web Locks where available to preserve each other's changes. Without Web Locks, each write saves a complete snapshot, and simultaneous writes use the last saved snapshot.
- **Immediate live checks after setup.** Saving a new trackable channel or adding or replacing the API key for configured YouTube channels triggers a live check even if one ran recently.
- **XHR, quota & scraping reliability**: Installed the XHR hook synchronously at `document-start` with pre-init request queuing; added multi-tab update coordination, batched YouTube status checks, 404 negative caching for missing Shorts/Members playlists, per-channel failure backoff, stale-stream expiry and transient-error preservation, stable 11-character MultiView-compatible Twitch stream IDs, improved `/users/videos` pagination, and Vue-safe custom thumbnail replacement.
- **Single build channel**: Replaced the dev-branch coexistence scaffolding with a simple duplicate-instance guard.

## v0.7.4 (2026-09-04)
- Fixed Twitch live stream detection after changes to Twitch's page markup: the JSON-LD parser now handles both the old and new response formats and falls back gracefully for title/start time instead of failing.

## v0.7.3 (2026-02-04)
- Settings modal: the managed channels list is now paginated (10 per page) and can be sorted by name by clicking the "Name" column header.

## v0.7.2 (2026-02-04)
- Settings modal: added Export/Import buttons to save settings to (and restore from) a `holodex-proxy-settings.json` file.
- Settings modal: each channel now has a "Refresh" button that immediately force-refreshes that channel's details and video archive (YouTube channels only).
- Twitch-only channels now also appear on Holodex's favorites list, using data built from the config (previously a YouTube ID was required).

## v0.7.1 (2025-03-30)
- Minor layout fix for the settings modal (removed the fixed max width so it uses the full modal width); README rewritten to document the new settings UI and added Violentmonkey as a supported userscript manager.

## v0.7 (2025-03-30)
- New settings UI: a "Holodex Proxy Settings" modal (opened from the userscript manager menu) where you can set your YouTube API key and add/edit/delete channels (name, Twitter handle, thumbnail URL, YouTube ID, Twitch username) — no more editing the script source.
- Settings also expose the update intervals (live/upcoming checks in minutes, channel/archive refresh in hours) and an "update one channel at a time" toggle; saving applies immediately and triggers a refresh, and the first run forces an update.
- Configuration moved from hardcoded script variables into userscript-manager storage, so after upgrading you must re-enter your API key and channels in the new dialog (new default example channels included).
- Extensive error-handling rework in the API interception and YouTube/Twitch fetching: invalid/unparsable responses no longer break the page, API errors are logged and skipped, duplicate video IDs are filtered, and missing members-only/shorts playlists are treated as normal.

## v0.6.1 (2025-03-19)
- The XHR interceptor now only processes requests to holodex.net instead of hooking every request the page makes.

## v0.6 (2025-01-05)
- Script file renamed to `holodex-proxy.user.js` and `@updateURL`/`@downloadURL` metadata added, so userscript managers can now auto-update the script.
- Channel-data refresh now skips cleanly when no YouTube API key is configured instead of erroring.

## v0.5.2 (2024-09-13)
- Cached live/upcoming videos are now re-checked and cleaned (ended or vanished streams removed) on every channel-data refresh; full channel video re-crawls now happen at most once a week.
- Channels removed from your config are now deleted from the local cache.

## v0.5.1 (2024-08-13)
- Streams stored in the channel archive are updated with final data once they end, and stale live/upcoming entries that never started are removed from the cache.

## v0.5 (2024-06-06)
- Members-only YouTube streams (live/upcoming) are now fetched and shown alongside public ones.
- Channel archives are now crawled across all playlist types (videos, streams, members-only, shorts) and refreshed hourly one channel at a time, with channel details updated daily — instead of one weekly bulk fetch.
- Live/upcoming check interval raised from 5 to 10 minutes to conserve API quota; script now runs at `document-start` so interception works reliably from page load.
- Fixed parsing of Twitch's JSON-LD live data ("@graph" structure).

## v0.4.1 (2024-05-18)
- Reworked the update cycle so live/upcoming data and channel/archive data refresh on independent schedules instead of being tied together; channel details now also include banner/thumbnail fields for channel pages.

## v0.4 (2024-05-18)
- Custom channels now get working channel pages on Holodex: requests to Holodex's channel/video APIs for your channels are answered from a locally cached copy (channel info, stats, video lists), avoiding 404s.
- Past streams are now supported: your channels' recent uploads/VODs (with duration and end time) are merged into Holodex's video listings, while finished streams no longer show up in the live list.
- Channels with a YouTube ID now appear on Holodex's favorites page; channel data is cached in localStorage and refreshed weekly; optional per-channel Twitter handle added.

## v0.3 (2024-03-07)
- Initial release: a userscript that injects user-specified YouTube and Twitch channels into Holodex by intercepting its live/upcoming API responses and merging in your channels' streams.
- Channels are configured by editing the `ChannelInfos` list in the script; YouTube live/upcoming data requires your own YouTube Data API v3 key, while Twitch live status is scraped from the channel page (no key needed).
- Custom channel avatars replace Holodex's placeholder icons; channels appear under the "Independents" org.
- Data refreshes automatically every 5 minutes.
