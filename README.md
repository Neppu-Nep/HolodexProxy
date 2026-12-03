# Holodex Proxy

### This project isn't affiliated with Holodex. Please open an issue here or join the support discord below if you have any problems with the project.

This is a project that allows you to add any YouTube or Twitch channel that aren't on Holodex to Holodex favorite list for live and upcoming streams. 

This project **does not** add the channels to Holodex's database. It only adds the channel to your personal Holodex favorite list on your browser. This means that the channel will only show up on your browser and not on other devices or browsers.

Support Discord: [link](https://discord.gg/cm4kyTsrPS)

## Requirements
- A userscript manager such as [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/get-it/).
- A [YouTube Data API v3 key](https://console.developers.google.com/) if you add YouTube channels.

### YouTube Data API v3
1. Go to the [Google Cloud Console](https://console.developers.google.com/).
2. Create a new project.
3. Go to the "APIs & Services" > "Library" and enable the "YouTube Data API v3".
4. Go to the "APIs & Services" > "Credentials" and create a new API key.
5. Copy the API key and save it for later.

### Tampermonkey/Violentmonkey
1. Install the Tampermonkey/Violentmonkey extension for your browser.
2. Click on `holodex-proxy.user.js` in the root of this repository.
3. Then click on "Raw" to install the script.

## Usage
1. Go to the [Holodex](https://holodex.net/).
2. Click on your extension icon and click on the "Holodex Proxy Settings" button.
3. If you use YouTube, open **API & Sync** and paste your YouTube Data API v3 key.
4. You can add new channels by clicking on the "Add Channel" button.
    - Display name: The name of the channel that will be displayed on Holodex.
    - Twitter: The Twitter username of the channel. This is optional and is just for linking on the channel page.
    - Thumbnail: The thumbnail link of the channel. You can use the channel's profile picture link or leave it empty for the default icon.
    - YouTube Channel ID: The channel ID of the YouTube channel. You can get it by going to the channel, "About", Scroll down, "Share Channel", and "Copy Channel ID".
    - Twitch Username: Enter the username or paste the Twitch channel URL.
    - Click **Save Channel** to add the channel to your draft settings.
5. Click **Save & Apply Settings** to apply your changes. If you try to close settings with unsaved channel edits, Holodex Proxy asks before discarding them.

### Live streams and video history

- Open **Live & Upcoming** in Holodex Proxy Settings to see streams from your saved channels. Select a title to open the stream or click **Check now** for a fresh check.
- Saving a new Twitch channel, adding a YouTube channel with an API key configured, or adding or changing the key for saved YouTube channels triggers an immediate live check.
- **API & Sync → Sync past YouTube videos** is on by default. Turn it off and save to stop adding to your video history while continuing to check for live and upcoming streams. Your existing history stays available. To remove it, turn off past video syncing, save, then use **Backup & Storage → Delete synced data**. Future checks will restore stream listings and channel profiles.

### Saved video history

Holodex Proxy saves video listings, live and upcoming streams, and channel profiles in your browser. **Delete synced data** removes those records and keeps your saved channels, settings, and API key. Rebuilding video history can take several sync checks, especially if you sync one channel at a time, and uses YouTube API quota.
