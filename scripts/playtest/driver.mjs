/**
 * High-level interactive playtest driver for Living Gensokyo.
 * Drives real keyboard & mouse events and scrapes live DOM + localStorage + backend state.
 */
import { launchBrowser } from "./cdp.mjs";

const KEY_DEFS = {
  w: { key: "w", code: "KeyW", keyCode: 87 },
  a: { key: "a", code: "KeyA", keyCode: 65 },
  s: { key: "s", code: "KeyS", keyCode: 83 },
  d: { key: "d", code: "KeyD", keyCode: 68 },
  e: { key: "e", code: "KeyE", keyCode: 69 },
  j: { key: "j", code: "KeyJ", keyCode: 74 },
  m: { key: "m", code: "KeyM", keyCode: 77 },
  h: { key: "h", code: "KeyH", keyCode: 72 },
  t: { key: "t", code: "KeyT", keyCode: 84 },
  z: { key: "z", code: "KeyZ", keyCode: 90 },
  x: { key: "x", code: "KeyX", keyCode: 88 },
  shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
  " ": { key: " ", code: "Space", keyCode: 32 },
  space: { key: " ", code: "Space", keyCode: 32 },
  enter: { key: "Enter", code: "Enter", keyCode: 13 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
};

function keyDef(k) {
  const low = String(k).toLowerCase();
  if (KEY_DEFS[low]) return KEY_DEFS[low];
  if (low.length === 1 && low >= "1" && low <= "9") {
    return { key: low, code: `Digit${low}`, keyCode: low.charCodeAt(0) };
  }
  return { key: k, code: `Key${low.toUpperCase()}`, keyCode: low.toUpperCase().charCodeAt(0) };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function createPlaytestDriver(opts = {}) {
  const frontendUrl = opts.frontendUrl ?? "http://localhost:5173/";
  const backendUrl = opts.backendUrl ?? "http://127.0.0.1:8787";
  const browser = await launchBrowser({ width: 1280, height: 800, headless: opts.headless ?? true });

  async function evalJS(expression) {
    const res = await browser.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`evalJS error: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async function goto(url = frontendUrl) {
    await browser.send("Page.navigate", { url });
    await sleep(1200);
  }

  async function keyDown(k) {
    const d = keyDef(k);
    await evalJS(`(() => {
      const target = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : window;
      target.dispatchEvent(new KeyboardEvent("keydown", {
        key: ${JSON.stringify(d.key)},
        code: ${JSON.stringify(d.code)},
        keyCode: ${d.keyCode},
        which: ${d.keyCode},
        bubbles: true,
        cancelable: true
      }));
    })()`);
  }

  async function keyUp(k) {
    const d = keyDef(k);
    await evalJS(`(() => {
      const target = (document.activeElement && document.activeElement !== document.body) ? document.activeElement : window;
      target.dispatchEvent(new KeyboardEvent("keyup", {
        key: ${JSON.stringify(d.key)},
        code: ${JSON.stringify(d.code)},
        keyCode: ${d.keyCode},
        which: ${d.keyCode},
        bubbles: true,
        cancelable: true
      }));
    })()`);
  }

  async function pressKey(k, holdMs = 70) {
    await keyDown(k);
    await sleep(holdMs);
    await keyUp(k);
  }

  async function holdKeys(keys, durationMs) {
    for (const k of keys) await keyDown(k);
    await sleep(durationMs);
    for (const k of keys) await keyUp(k);
  }

  async function clickPoint(x, y, button = "left") {
    await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
    await sleep(40);
    await browser.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
  }

  async function clickSelector(selector, matchText = null) {
    const box = await evalJS(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const target = ${JSON.stringify(matchText)} ? els.find(e => e.textContent.includes(${JSON.stringify(matchText)})) : els[0];
      if (!target) return null;
      const r = target.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: target.textContent.trim() };
    })()`);
    if (!box) return null;
    await clickPoint(box.x, box.y);
    return box;
  }

  async function typeInto(selector, text) {
    const ok = await evalJS(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      return true;
    })()`);
    if (!ok) return false;
    await browser.send("Input.insertText", { text });
    return true;
  }

  async function fetchBackendState() {
    const [state, traces] = await Promise.all([
      fetch(`${backendUrl}/api/state`).then((r) => r.json()),
      fetch(`${backendUrl}/api/traces?limit=40`).then((r) => r.json()).catch(() => ({ traces: [] })),
    ]);
    return { state, traces: traces.traces ?? [] };
  }

  return {
    browser,
    evalJS,
    goto,
    keyDown,
    keyUp,
    pressKey,
    holdKeys,
    clickPoint,
    clickSelector,
    typeInto,
    fetchBackendState,
    screenshot: (p) => browser.screenshot(p),
    close: () => browser.close(),
  };
}
