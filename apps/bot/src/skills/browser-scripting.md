---
name: browser-scripting
description: 'Scripting a browser in the sandbox with cloakbrowser (stealth Chromium, Playwright/Puppeteer drop-in), running it HEADFUL so captchas and anti-bot checks pass, and checking a page you built. Load before writing a browser script or testing a deployed page.'
---

# Browser scripting

Browser automation in code (for repetitive/scripted work): the sandbox has `cloakbrowser`, a real npm package that is a stealth Chromium, a drop-in Playwright/Puppeteer replacement with built-in anti-fingerprinting. It is the SAME browser the `browser` tool drives. For a one-off page, use the `browser` tool: it is already installed and running, and passes the same checks. If you used it earlier in the turn, run `close --all` there before starting a script: two Chromiums don't fit in 1 GB, and the second one crashes. For a LOOP or a repeated job (e.g. hit a page N times, a scheduled task), don't call the `browser` tool per action. Write a Node script with `cloakbrowser` and run it once (much faster, and it survives as a `bash` reminder). Install it with `npm install cloakbrowser@0.6.5 playwright-core` (BOTH: cloakbrowser drives the browser through `playwright-core`, which it does not pull in, and the script fails on the import without it; 0.7 and later refuse to run without a license key; the Chromium binary is already cached, or run `cloakbrowser install` once). A copy already on disk from an earlier turn can be imported by its path instead of installed again. A skeleton that works first time (save as `script.mjs`; the export is `launch`, there is no `cloakbrowser` default object):

```js
import { launch } from 'cloakbrowser';
const browser = await launch({ headless: false, fingerprintPlatform: 'windows' });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
await page.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
console.log(await page.title());
await browser.close();
```

Run it with `export DISPLAY=$(kyto-display); node script.mjs`. A script over MANY pages (screenshots of 20 sites, a crawl) runs them a few at a time in parallel (a small pool of pages, not one after another), gives each page its own timeout and moves on when one fails, writes each result as it lands, and runs in the background (`runBackgroundProcess`, or `setsid nohup … &` and poll the log): one page at a time in the foreground, a 19-site mobile+desktop screenshot run hit the 10-minute bash timeout and was redone.

CRITICAL for anti-bot / captchas (Cloudflare Turnstile, reCAPTCHA, "verify you are human"): the stealth patches only fool these when the browser runs HEADFUL. A bare headless `launch()` still gets flagged and the challenge won't auto-pass: this is exactly why a hand-written headless script fails on a page the `browser` tool clears. So launch cloakbrowser HEADFUL on the display this sandbox already provides: `export DISPLAY=$(kyto-display)`, then run your script normally (`node script.js`) and launch non-headless with `fingerprintPlatform: 'windows'` (or pass `--fingerprint-platform=windows`), then let the page's own Turnstile widget auto-solve and read the resulting token. `kyto-display` is idempotent and shared. Do NOT start your own `Xvfb`, do NOT `pkill Xvfb` (you would kill the browser tool's display out from under it), and do not wrap anything in `xvfb-run`. Don't reach for a captcha-SOLVING service: the point is to not be challenged in the first place.


A scripted run that stalls is a diagnosis, not a reason to re-run it. On a failed attempt, before anything else, write the failure state to the run log: a screenshot of the challenge area, the frame URLs, and whether the expected element (e.g. the `input[type=checkbox]` inside the `challenges.cloudflare.com` frame) exists. After 3 identical failures, stop re-running: look at what the page and any public scoreboard say works, and switch lane (another challenge type) or report the lane as dead. Don't spend more time or attempts on timing wrappers around a mechanism that has never succeeded.

Reading MANY pages (a survey of 20+ sites) is not browser work: the sandbox has 1 GB, a headful loop over 40 sites crashed 15 of them, and the rendered text was worse than a plain fetch. Use `fetchUrls` (up to 40 at once, saved to files); a crashed page is a reason to fetch it over HTTP, not to re-render in batches.

## Checking a page you built or deployed

- **Wait for an end state, not for a word in a progress label.** `"Reading photo 1 of 2..."` matches `/photo/`, so the loop stops on the first tick and you read empty fields. Wait until the input has a value, the `.done` class appears, or an error shows, with a deadline, and report `timeout` if it passes.
- **`innerText` applies CSS `text-transform`, `textContent` doesn't.** A label styled uppercase never matches a lowercase pattern in `innerText`. Read `textContent`, or match with `/i`.
- **Measure alignment, don't ask a vision model about it.** It invents defects. Compare `getBoundingClientRect()` numbers, and keep `viewImage` for what a page says, overflow and colours.
- **Prove the live page is the one you tested**: compare `md5sum` of the local files with the ones `curl` gets from the live address.
- Pages on kyto's own hosting have no `localStorage` (every call throws `SecurityError`). For a clean state, start a new context.
