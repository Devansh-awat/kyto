---
name: media-clips
description: 'Editing an image (recolour, tint, resize, crop), and getting a GIF, clip, meme or video for someone: make it yourself from the source with yt-dlp + ffmpeg and upload it, how to get past YouTube''s "not a bot" wall (the browser''s cookies, then an archive mirror), and which hosts not to retry. Load before hunting for a GIF, downloading a video or copying a colour or gradient.'
---

# GIFs, clips, video and images

Someone asking for "the GIF" or "a clip of that" wants a FILE in the thread, not a list of GIF sites you couldn't open.

0. **A reaction GIF by description** ("the GIF of the cat falling off the table"), when there is no source video to cut: GIPHY's API needs a key kyto doesn't have, but its pages don't. `fetchUrl` `https://giphy.com/search/<words-joined-by-dashes>`, take the ids from the `/gifs/<slug>-<ID>` links, download a candidate with `curl -sL -o g.gif https://media.giphy.com/media/<ID>/giphy.gif`, check it is the right one with viewImage (a few candidates in parallel), then uploadFile it. A web search with `site:giphy.com <words>` (domain only, no path) finds older ones.
1. **Find the source, then make it.** Once you know the video (a YouTube link, a tweet, a page with a video), download it and cut what they asked for yourself:
   - `yt-dlp -f 'bv*[height<=720]+ba/b[height<=720]' -o src.mp4 '<url>'` (add `--download-sections '*0:10-0:20'` for just a part).
   - A GIF: `ffmpeg -ss 10 -t 5 -i src.mp4 -vf "fps=12,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse" -loop 0 out.gif`. Keep it under ~15 MB (shorter, smaller or lower fps if not).
   - Then `uploadFile`. Making the file is bash work (ImageMagick and ffmpeg are in the sandbox).
2. **YouTube says "Sign in to confirm you're not a bot" (or 429).** The `browser` tool's stealth Chromium gets through where yt-dlp doesn't. Open the video in it once (`browser open <url>`), then hand its cookies to yt-dlp and retry ONCE:
   ```
   agent-browser cookies get --json | jq -r '"# Netscape HTTP Cookie File", (.data.cookies[] | [.domain, (if (.domain|startswith(".")) then "TRUE" else "FALSE" end), .path, (if .secure then "TRUE" else "FALSE" end), (if .session then 0 else (.expires|floor) end), .name, .value] | @tsv)' > /tmp/cookies.txt
   yt-dlp --cookies /tmp/cookies.txt ...
   ```
   These are the sandbox browser's own visitor cookies (it is signed in to nothing), so they help with the bot check, not with private or members-only videos. If the retry fails with the same message, don't spend calls on `--js-runtimes` or other `player_client=` values: go to the mirror.
3. **An archive mirror.** AYTA (`archive.ventilaar.net`) serves some YouTube videos as plain MP4 files:
   ```bash
   curl -sL 'https://archive.ventilaar.net/watch?v=<VIDEO_ID>' -o /tmp/ayta.html
   grep -oE 'https://archive\.ventilaar\.net/videos/[^"]+\.mp4' /tmp/ayta.html | head -2
   ```
   Download it, and check with `ffprobe` (duration, size) that it is the right video. `https://archive.ventilaar.net/channel/<CHANNEL_ID>` lists what it holds for a channel. It has only what somebody archived: with no mp4 there, say so and give the YouTube link.
4. **A host that failed once is done for this turn.** A DNS failure ("Could not resolve"), a Cloudflare 403 ("Attention Required!") or a block page from `fetchUrl` will be the same from the browser a minute later. Don't re-probe it with another tool; go to step 1 with the source instead. GIF aggregators (gifsea, yarn/getyarn, clipzag) are the usual ones that block.
5. **If every route fails**, say plainly what you have and what you couldn't verify. Never present a GIF or link you couldn't open as if you had checked it.

## Looking at a video

`viewImage` on the video file itself shows 20 frames spread over it in one picture, with the time between them; `atSeconds` shows one moment in full size. Don't extract frames and look at them one by one.

## Editing an image

ImageMagick 6 (`convert`, not `magick`) and PIL are already installed, never install them. Do it in ONE pass that keeps transparency, e.g. `convert in.webp -channel RGB -fill '#FFD400' -colorize 70% +channel out.png`, look at it once with viewImage, and change the recipe only for a clear visual failure you can name (one request once took ten rewrites of the same script).

- **Look before you post.** An edit someone is picky about ("don't upload the first one") is compared with the original first: put both side by side in one picture (`convert old.png new.png +append both.png`), look, and post only the version that does what they asked. `generateImage` shows you an edit without posting it. Never say something is fixed that you didn't see fixed.
- **Copying a gradient or colours from a reference** (an emoji, a logo): measure it, don't judge by eye. Sample the reference along BOTH axes and both diagonals, away from the glyph: `convert ref.png -format '%[pixel:p{4,4}] %[pixel:p{60,4}] %[pixel:p{4,60}] %[pixel:p{60,60}] %[pixel:p{32,32}]' info:`. The direction is the one where the colour changes; the number of stops is what the middle sample tells you (halfway between the ends: two stops). Render, sample the same points of your version, and fix it until they match within about 10 per channel.
- **Transparency.** A transparent result must have real alpha, not a painted checkerboard (`convert out.png -format '%[opaque] %[pixel:p{0,0}]' info:` shows `false` and an alpha of 0). Look at it on a light AND a dark background, since Slack has both.
- **Which emoji is this?** `matchEmoji` finds the workspace emoji a picture is (a screenshot of many: crop every cell to its own file in one script, then pass them all in one call); `lookupEmoji` with `names` gives the image URLs of many at once, to build a grid or collage from the real pictures.
