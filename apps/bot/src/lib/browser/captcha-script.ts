// Runs in the sandbox with node, against the browser tool's Chromium over CDP.
// It reads the challenge from the page itself (which tiles there are, what the
// prompt says, whether it passed) instead of measuring a screenshot: one
// reCAPTCHA loop spent 35 calls cropping, upscaling and working out tile
// centres by hand, and another ran 111 minutes (#414, #213).
//
// Usage: node captcha.mjs <port> <picture path> '{"tiles":[1,4],"submit":true}'
// Prints one JSON line (see `captchaStateSchema`), always within its own limit: a
// browser that stopped answering used to hold it for the whole minute the tool
// allows, and say nothing about why (#433).
export const CAPTCHA_SCRIPT = String.raw`
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [port, picture, rawInput] = process.argv.slice(2);
const input = JSON.parse(rawInput);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const RECAPTCHA = /recaptcha\/(?:api2|enterprise)\/bframe/;
const RECAPTCHA_BOX = /recaptcha\/(?:api2|enterprise)\/anchor/;
const HCAPTCHA_BOX = /hcaptcha\.com\/.*frame=checkbox/;
// A site that opens it with no checkbox of its own (Discord) loads it without
// the usual frame=challenge in the address.
const HCAPTCHA = { test: (url) => /hcaptcha\.com\/(?:captcha\/|.*frame=challenge)/.test(url) && !HCAPTCHA_BOX.test(url) };
const SETTLE_MS = 9000;
const ANSWER_MS = 5000;
const OPENING_MS = 6000;
const LIMIT_MS = input.tiles?.length || input.submit ? 40000 : 20000;
let stage = 'looking for the page';
let captchaFrames = [];

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('no answer from the browser'));
    setTimeout(() => reject(new Error('the browser page did not answer')), ANSWER_MS);
  });
  const waiting = new Map();
  const sessions = [{ id: undefined, parent: undefined, frameId: undefined }];
  let next = 1;
  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { reject, resolve });
      setTimeout(() => { if (waiting.delete(id)) reject(new Error('the browser did not answer ' + method)); }, ANSWER_MS);
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const attach = (sessionId) =>
    send('Target.setAutoAttach', { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, sessionId).catch(() => undefined);
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const call = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) call?.reject(new Error(message.error.message));
      else call?.resolve(message.result);
    } else if (message.method === 'Target.attachedToTarget' && message.params.targetInfo.type === 'iframe') {
      const { sessionId, targetInfo } = message.params;
      sessions.push({ frameId: targetInfo.targetId, id: sessionId, parent: message.sessionId });
      attach(sessionId);
    }
  };
  await attach();
  await sleep(300);
  return { close: () => socket.close(), send, sessions };
}

/** Every frame of the page, with the CDP session that can run code in it. */
async function frames(page) {
  const found = [];
  for (const session of page.sessions) {
    const tree = await page.send('Page.getFrameTree', {}, session.id).catch((error) => {
      if (!session.id) throw error;
    });
    const walk = (node) => {
      found.push({ frameId: node.frame.id, session, url: node.frame.url + (node.frame.urlFragment ?? '') });
      for (const child of node.childFrames ?? []) walk(child);
    };
    if (tree) walk(tree.frameTree);
  }
  return found;
}

/** Where a frame's top left corner is, in the page's own viewport. */
async function originOf(page, { frameId, session }) {
  const own = session.frameId === frameId;
  const holder = own ? page.sessions.find((entry) => entry.id === session.parent) : session;
  await page.send('DOM.getDocument', { depth: 0 }, holder.id);
  const { backendNodeId } = await page.send('DOM.getFrameOwner', { frameId }, holder.id);
  const { model } = await page.send('DOM.getBoxModel', { backendNodeId }, holder.id);
  const [x, y] = model.content;
  const above = holder.frameId ? await originOf(page, { frameId: holder.frameId, session: holder }) : { x: 0, y: 0 };
  return { backendNodeId, height: model.height, holder, width: model.width, x: x + above.x, y: y + above.y };
}

async function run(page, frame, expression) {
  const { executionContextId } = await page.send('Page.createIsolatedWorld', { frameId: frame.frameId }, frame.session.id);
  const answer = await page.send(
    'Runtime.evaluate',
    { awaitPromise: true, contextId: executionContextId, expression, returnByValue: true },
    frame.session.id
  );
  return answer.result.value;
}

const READ = ${'`'}(() => {
  const shown = (e) => Boolean(e) && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const rect = (e) => { const r = e.getBoundingClientRect(); return { h: r.height, w: r.width, x: r.x, y: r.y }; };
  const text = (e) => (e?.innerText ?? '').replace(/\\s+/g, ' ').trim();
  let tiles = [...document.querySelectorAll('td.rc-imageselect-tile, .task-grid .task, .task-image .image-wrapper')].filter(shown).map(rect);
  let cells = false;
  const canvas = [...document.querySelectorAll('canvas')].filter(shown).sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (tiles.length === 0 && canvas) {
    const area = rect(canvas);
    const columns = Math.max(4, Math.round(area.w / 50));
    const rows = Math.max(4, Math.round(area.h / 50));
    cells = true;
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        tiles.push({ h: area.h / rows, w: area.w / columns, x: area.x + (column * area.w) / columns, y: area.y + (row * area.h) / rows });
      }
    }
  }
  const button = document.querySelector('#recaptcha-verify-button, .button-submit');
  const problems = [...document.querySelectorAll('.rc-imageselect-incorrect-response, .rc-imageselect-error-select-more, .rc-imageselect-error-dynamic-more, .rc-imageselect-error-select-something, .rc-doscaptcha-body, .error-text')].filter(shown).map(text).filter(Boolean);
  return {
    busy: document.querySelectorAll('.rc-imageselect-dynamic-selected').length > 0,
    button: shown(button) ? { ...rect(button), text: text(button) || button.getAttribute('title') || 'Submit' } : null,
    cells,
    problems,
    prompt: text([...document.querySelectorAll('.rc-imageselect-desc, .rc-imageselect-desc-no-canonical, .prompt-text')].find(shown)),
    tiles,
  };
})()${'`'};

const CHECKED = "document.querySelector('#recaptcha-anchor, #checkbox')?.getAttribute('aria-checked') === 'true'";

/** The challenge that is open on the page now, if any, and whether the box is ticked. */
async function look(page) {
  stage = 'reading the frames of the page';
  const all = await frames(page);
  captchaFrames = all.filter(({ url }) => /captcha/i.test(url)).map(({ url }) => url.slice(0, 140)).slice(0, 8);
  let solved = false;
  let hidden = 0;
  stage = 'reading the challenge';
  for (const frame of all.filter(({ url }) => RECAPTCHA_BOX.test(url) || HCAPTCHA_BOX.test(url))) {
    solved ||= Boolean(await run(page, frame, CHECKED).catch(() => false));
  }
  const boxes = all.filter(({ url }) => RECAPTCHA_BOX.test(url) || HCAPTCHA_BOX.test(url)).length;
  for (const frame of all.filter(({ url }) => RECAPTCHA.test(url) || HCAPTCHA.test(url))) {
    let origin = await originOf(page, frame).catch(() => undefined);
    // A closed challenge is parked far off the page.
    if (!origin || origin.y < -500 || origin.width < 100) {
      hidden += 1;
      continue;
    }
    const state = await run(page, frame, READ).catch(() => undefined);
    if (!state || (state.tiles.length === 0 && state.problems.length === 0)) continue;
    await page.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: origin.backendNodeId }, origin.holder.id).catch(() => undefined);
    origin = await originOf(page, frame);
    const place = (r) => ({ ...r, x: r.x + origin.x, y: r.y + origin.y });
    return {
      boxes,
      hidden,
      challenge: { ...state, button: state.button && place(state.button), tiles: state.tiles.map(place) },
      solved: false,
    };
  }
  return { boxes, challenge: undefined, hidden, solved };
}

async function click(page, { h, w, x, y }) {
  const spot = { x: x + w * (0.35 + Math.random() * 0.3), y: y + h * (0.35 + Math.random() * 0.3) };
  const event = (type, extra = {}) => page.send('Input.dispatchMouseEvent', { type, ...spot, ...extra });
  await event('mouseMoved');
  await sleep(60 + Math.random() * 90);
  await event('mousePressed', { button: 'left', clickCount: 1 });
  await sleep(40 + Math.random() * 60);
  await event('mouseReleased', { button: 'left', clickCount: 1 });
  await sleep(150 + Math.random() * 200);
}

const DRAW = [
  'import json, sys',
  'from PIL import Image, ImageDraw, ImageFont',
  'path, marks, scale = sys.argv[1], json.loads(sys.argv[2]), float(sys.argv[3])',
  'image = Image.open(path).convert("RGB")',
  'draw = ImageDraw.Draw(image)',
  'try:',
  '    font = ImageFont.load_default(size=26 if len(marks) <= 16 else 18)',
  'except TypeError:',
  '    font = ImageFont.load_default()',
  'for number, mark in enumerate(marks, 1):',
  '    x, y, w, h = (mark[key] * scale for key in ("x", "y", "w", "h"))',
  '    draw.rectangle((x, y, x + w, y + h), outline=(255, 220, 0), width=2)',
  '    box = draw.textbbox((x + 5, y + 3), str(number), font=font)',
  '    draw.rectangle((box[0] - 4, box[1] - 3, box[2] + 4, box[3] + 3), fill=(0, 0, 0))',
  '    draw.text((x + 5, y + 3), str(number), font=font, fill=(255, 220, 0))',
  'image.save(path)',
].join('\n');

async function draw(page, tiles) {
  const left = Math.min(...tiles.map(({ x }) => x));
  const top = Math.min(...tiles.map(({ y }) => y));
  const width = Math.max(...tiles.map(({ w, x }) => x + w)) - left;
  const height = Math.max(...tiles.map(({ h, y }) => y + h)) - top;
  const { cssVisualViewport } = await page.send('Page.getLayoutMetrics');
  const scale = Math.max(1, Math.min(3, 1000 / Math.max(width, height)));
  const shot = await page.send('Page.captureScreenshot', {
    clip: { height, scale, width, x: left + cssVisualViewport.pageX, y: top + cssVisualViewport.pageY },
    format: 'png',
  });
  writeFileSync(picture, Buffer.from(shot.data, 'base64'));
  const marks = tiles.map((tile) => ({ ...tile, x: tile.x - left, y: tile.y - top }));
  execFileSync('python3', ['-c', DRAW, picture, JSON.stringify(marks), String(scale)]);
}

async function main() {
  const list = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  let shown;
  let dead = false;
  for (const target of list.filter(({ type }) => type === 'page')) {
    let page;
    let seen;
    try {
      page = await connect(target.webSocketDebuggerUrl);
      seen = await look(page);
    } catch {
      dead = true;
      page?.close();
      continue;
    }
    if (seen.challenge || !shown) {
      shown?.page.close();
      shown = { page, seen };
    } else {
      page.close();
    }
    if (seen.challenge) break;
  }
  if (!shown) return dead ? { frames: captchaFrames, stage, state: 'stuck' } : { state: 'none' };
  const { page } = shown;
  let { seen } = shown;
  let submitted = '';
  // Just clicked: the picture takes a few seconds to open.
  const opening = Date.now() + OPENING_MS;
  while (!seen.challenge && !seen.solved && seen.boxes + seen.hidden > 0 && Date.now() < opening) {
    await sleep(500);
    seen = await look(page);
  }
  // Too late: another challenge took its place, so these numbers mean nothing.
  const changed = Boolean(seen.challenge && input.prompt !== undefined && seen.challenge.prompt !== input.prompt);
  if (seen.challenge && !changed && (input.tiles?.length || input.submit)) {
    stage = 'clicking';
    const { tiles } = seen.challenge;
    const missing = (input.tiles ?? []).filter((number) => !tiles[number - 1]);
    if (missing.length > 0) return { missing, state: 'open', tiles: tiles.length };
    for (const number of input.tiles ?? []) await click(page, tiles[number - 1]);
    if (input.submit && seen.challenge.button) {
      submitted = seen.challenge.button.text;
      await click(page, seen.challenge.button);
    }
    const until = Date.now() + SETTLE_MS;
    await sleep(submitted ? 2500 : 700);
    seen = await look(page);
    // Clicked tiles fade out and new ones load in their place.
    while (Date.now() < until && seen.challenge?.busy) {
      await sleep(500);
      seen = await look(page);
    }
    // A pass closes the challenge a moment before the box shows its tick.
    while (Date.now() < until && !seen.challenge && !seen.solved && seen.boxes > 0) {
      await sleep(500);
      seen = await look(page);
    }
    if (seen.challenge) await sleep(600);
  }
  const { challenge } = seen;
  stage = 'taking the picture';
  if (challenge?.tiles.length) await draw(page, challenge.tiles);
  else if (!seen.solved) {
    // Not worth failing over: a window nobody shows takes no screenshot.
    const shot = await page.send('Page.captureScreenshot', { format: 'png' }).catch(() => undefined);
    if (shot) writeFileSync(picture, Buffer.from(shot.data, 'base64'));
  }
  page.close();
  return {
    button: challenge?.button?.text,
    cells: challenge?.cells,
    changed,
    frames: captchaFrames,
    hidden: seen.hidden > 0,
    problems: challenge?.problems ?? [],
    prompt: challenge?.prompt,
    state: seen.solved ? 'solved' : challenge ? 'open' : seen.boxes + seen.hidden > 0 ? 'closed' : 'none',
    submitted,
    tiles: challenge?.tiles.length ?? 0,
  };
}

setTimeout(() => {
  console.log(JSON.stringify({ frames: captchaFrames, stage, state: 'stuck' }));
  process.exit(0);
}, LIMIT_MS);
main().then(
  (result) => { console.log(JSON.stringify(result)); process.exit(0); },
  (error) => { console.error(String(error?.stack ?? error)); process.exit(1); }
);
`;
