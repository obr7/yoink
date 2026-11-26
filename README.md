<p align="center"><img src="icons/icon128.png" width="96" alt="Yoink logo: a cartoon hand grabbing a picture"></p>

# Yoink

**See it. Yoink it.**

Yoink is a browser extension for Chrome and Edge that finds the images, videos and audio on a page and saves them to a references folder. I built it because I collect a lot of visual references and got tired of right-click, Save As, repeat.

## What it does

- **Finds the media on a page.** Images (including the largest version a site offers, CSS backgrounds and full-size originals linked from galleries), videos, audio, and social-preview images.
- **Catches media a page loads behind the scenes.** It watches the page's network traffic, so video and audio files fetched by a player show up too. Play the video first, then open the popup.
- **One popup for everything.** Filter by type, hide tiny images, tick what you want and download it all at once.
- **Keeps things organised.** Files go to `Downloads/References/<site name>/`. You can change the folder in the popup.
- **Downloads streamed video.** For HLS (`.m3u8`) and DASH (`.mpd`) streams it reads the playlist, lets you pick a quality, fetches every piece and joins them into one file, with a progress bar.

## Install

Yoink isn't on the Chrome Web Store. To use it:

1. Download this repository (green **Code** button, then **Download ZIP**) and unzip it, or clone it.
2. Open `chrome://extensions` (in Edge: `edge://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the folder.
5. Pin Yoink to the toolbar and click it on any page.

## Downloading streams

Stream cards in the popup have a **Download video** button. It opens a downloader tab where you pick a quality and a folder. Keep the tab open until it finishes.

- Most HLS streams save as `.ts`, which plays in VLC and most editors. Newer ones save as `.mp4`.
- DASH streams, and some HLS streams, send sound separately from the picture. Yoink saves both files and shows the [ffmpeg](https://ffmpeg.org) command that joins them.

## What it won't do

- **DRM-protected video** (Widevine, PlayReady, FairPlay). Yoink detects it, says so and stops. That covers the big streaming services.
- **Other encrypted streams.** The one exception is standard HLS AES-128, where the playlist itself hands out the key to any viewer.
- **Live DASH streams.**

## Permissions

Yoink asks for access to all sites because it has to read the page you are on and watch its media requests. It sends nothing anywhere. Everything runs in your browser and files go straight to your disk.

## Use it responsibly

Yoink is for saving personal references. Check a site's terms before downloading from it, and don't repost other people's work without permission.

## Status

This is a personal project. It works on the sites I use it on, but it hasn't been tested widely, so expect rough edges.

## How it was made

I designed and built Yoink with the help of AI: [Claude](https://claude.com/claude-code), Anthropic's AI assistant, wrote most of the code while I directed, tested and decided what it should do.

## Files

| File | What it does |
|---|---|
| `manifest.json` | Extension settings and permissions |
| `popup.html`, `popup.js` | The popup: grid of found media, filters, downloads |
| `collector.js` | Scans the page for media |
| `background.js` | Watches network traffic for media files |
| `downloader.html`, `downloader.js` | The stream downloader tab |
| `dash.js` | Reads DASH manifests |
| `ui.css` | Shared colours, buttons and motion |
| `icons/` | The logo and toolbar icons |
