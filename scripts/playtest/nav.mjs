/**
 * DOM state scraper, human-like WASD tile navigator, and dialogue interaction helpers.
 */
import { sleep } from "./driver.mjs";

export async function readDomState(driver) {
  return driver.evalJS(`(() => {
    const text = (sel) => document.querySelector(sel)?.textContent?.trim() ?? null;
    const cpRaw = localStorage.getItem("gsk.checkpoint.v1");
    let cp = null;
    try { cp = cpRaw ? JSON.parse(cpRaw) : null; } catch {}

    const questItems = [...document.querySelectorAll(".quest-board-item")].map((el) => ({
      tracked: el.classList.contains("tracked"),
      badge: el.querySelector(".quest-board-badge")?.textContent?.trim() ?? "",
      title: el.querySelector(".quest-board-title")?.textContent?.trim() ?? "",
      dir: el.querySelector(".quest-board-dir")?.textContent?.trim() ?? "",
      sub: el.querySelector(".quest-board-sub")?.textContent?.trim() ?? "",
    }));

    const dlgEl = document.querySelector(".dialogue-modal");
    const dialogue = dlgEl ? {
      speaker: dlgEl.querySelector(".dlg-speaker-name")?.textContent?.trim() ?? "",
      title: dlgEl.querySelector(".dlg-speaker-title")?.textContent?.trim() ?? "",
      text: dlgEl.querySelector(".dlg-text")?.textContent?.trim() ?? null,
      choices: [...dlgEl.querySelectorAll(".dlg-choice")].map((b) => b.textContent.trim()),
      continueLabel: dlgEl.querySelector(".dlg-continue-btn")?.textContent?.trim() ?? null,
      hasFreeInput: Boolean(dlgEl.querySelector(".dlg-free-input")),
      historyOpen: Boolean(dlgEl.querySelector(".dlg-log-popover")),
    } : null;

    const journalEl = document.querySelector(".journal-drawer");
    const journal = journalEl ? {
      tabs: [...journalEl.querySelectorAll(".journal-tab-btn")].map((b) => ({
        label: b.textContent.trim(),
        active: b.classList.contains("primary"),
        rect: (() => { const r = b.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; })(),
      })),
      activeTab: journalEl.querySelector(".journal-tab-btn.primary")?.textContent?.trim() ?? "",
      bodyText: journalEl.querySelector(".journal-tab-body")?.innerText?.trim() ?? "",
      bodyRect: (() => {
        const r = journalEl.querySelector(".journal-tab-body")?.getBoundingClientRect();
        return r ? { top: Math.round(r.top), height: Math.round(r.height) } : null;
      })(),
    } : null;

    const mapModalEl = document.querySelector(".worldmap-modal");
    const worldMap = mapModalEl ? {
      header: mapModalEl.querySelector(".worldmap-header")?.innerText?.trim() ?? "",
      sidebarText: mapModalEl.querySelector(".worldmap-sidebar")?.innerText?.trim() ?? "",
    } : null;

    const debug = typeof window.__GENSOKYO_DEBUG__ !== "undefined" ? window.__GENSOKYO_DEBUG__ : null;

    return {
      inTitle: Boolean(document.querySelector(".title-backdrop")),
      locationName: text(".hud-location-name"),
      hudQuestLine: text(".hud-quest-line"),
      questBoardLabel: text(".quest-board-label"),
      questBoardItems: questItems,
      questToast: text(".quest-discovery-toast") ?? text(".quest-toast"),
      minimapTarget: text(".minimap-target-text") ?? text(".minimap-idle-text"),
      combatHudVisible: Boolean(document.querySelector('[data-testid="combat-hud"]')),
      stgOverlayVisible: Boolean(document.querySelector(".stg-backdrop")),
      stgVictoryVisible: Boolean(document.querySelector('[data-testid="stg-victory-modal"]')),
      stgDefeatVisible: Boolean(document.querySelector('[data-testid="stg-defeat-modal"]')),
      stgCutinText: text('[data-testid="stg-spell-cutin"]'),
      topButtons: [...document.querySelectorAll(".hud-chip-btn")].map((b) => b.textContent.trim()),
      dialogue,
      journal,
      worldMap,
      debug,
      banner: [...document.querySelectorAll(".pixel-panel")].find((el) => el.style.position === "fixed")?.textContent?.trim() ?? null,
      checkpoint: cp ? {
        wx: cp.wx,
        wy: cp.wy,
        tx: Math.floor(cp.wx / 16),
        ty: Math.floor(cp.wy / 16),
        cx: Math.floor(cp.wx / 256),
        cy: Math.floor(cp.wy / 256),
        dir: cp.dir,
        flags: cp.flags ?? {},
        discoveredQuestIds: cp.discoveredQuestIds ?? [],
        inventory: (cp.inventory ?? []).map((i) => i.name),
        clues: (cp.clues ?? []).map((c) => c.title),
        dialogueLogCount: (cp.dialogueLog ?? []).length,
      } : null,
    };
  })()`);
}

/**
 * Walk player toward global tile (targetTx, targetTy) using real WASD keyboard inputs.
 */
export async function walkToTile(driver, targetTx, targetTy, { toleranceTiles = 1.6, maxSteps = 45, useShift = false } = {}) {
  const targetWx = (targetTx + 0.5) * 16;
  const targetWy = (targetTy + 0.5) * 16;
  let stuckCount = 0;
  let lastWx = null;
  let lastWy = null;

  for (let step = 0; step < maxSteps; step++) {
    const dom = await readDomState(driver);
    if (dom.dialogue) return { arrived: false, reason: "dialogue_opened", pos: dom.checkpoint };
    const cp = dom.checkpoint;
    if (!cp) return { arrived: false, reason: "no_checkpoint", pos: null };

    const dx = targetWx - cp.wx;
    const dy = targetWy - cp.wy;
    const distTiles = Math.hypot(dx, dy) / 16;
    if (distTiles <= toleranceTiles) {
      return { arrived: true, distTiles: Number(distTiles.toFixed(2)), pos: cp };
    }

    const movedPx = lastWx !== null ? Math.hypot(cp.wx - lastWx, cp.wy - lastWy) : 999;
    lastWx = cp.wx;
    lastWy = cp.wy;
    if (movedPx < 2) stuckCount++;
    else stuckCount = 0;

    let keys = [];
    if (stuckCount >= 2) {
      // Sidestep obstacle like a human player
      const alt = stuckCount % 2 === 0
        ? (Math.abs(dx) > Math.abs(dy) ? (dy >= 0 ? "s" : "w") : (dx >= 0 ? "d" : "a"))
        : (Math.abs(dx) > Math.abs(dy) ? (dy >= 0 ? "w" : "s") : (dx >= 0 ? "a" : "d"));
      keys = [alt];
    } else {
      if (Math.abs(dx) > 10) keys.push(dx > 0 ? "d" : "a");
      if (Math.abs(dy) > 10) keys.push(dy > 0 ? "s" : "w");
    }
    if (useShift) keys.push("shift");

    const ms = Math.min(480, Math.max(140, Math.round((distTiles * 16 / (useShift ? 96 : 64)) * 750)));
    await driver.holdKeys(keys, ms);
    await sleep(80);
    if (stuckCount >= 7) {
      const fin = await readDomState(driver);
      return { arrived: false, reason: "blocked", distTiles: Number(distTiles.toFixed(2)), pos: fin.checkpoint };
    }
  }
  const fin = await readDomState(driver);
  return { arrived: false, reason: "timeout", pos: fin.checkpoint };
}

/**
 * Interact with nearby entity (press E) and read through the dialogue tree, logging every turn.
 */
export async function playDialogue(driver, { maxTurns = 16, freeTalkMessage = null, onTurn = null } = {}) {
  await driver.pressKey("e");
  await sleep(300);
  const transcript = [];
  let sentFreeTalk = false;

  for (let i = 0; i < maxTurns; i++) {
    const dom = await readDomState(driver);
    if (!dom.dialogue) break;
    const d = dom.dialogue;
    transcript.push({ turn: i, speaker: d.speaker, title: d.title, text: d.text, choices: d.choices });
    if (onTurn) await onTurn(i, d, dom);

    if (freeTalkMessage && !sentFreeTalk && d.hasFreeInput && d.choices.length > 0) {
      sentFreeTalk = true;
      await driver.typeInto(".dlg-free-input", freeTalkMessage);
      await sleep(100);
      await driver.clickSelector(".dlg-free-send");
      // Wait for LLM free-talk reply (up to 6s)
      for (let w = 0; w < 12; w++) {
        await sleep(500);
        const cur = await readDomState(driver);
        if (!cur.dialogue) break;
        const busy = await driver.evalJS(`document.querySelector(".dlg-free-send")?.disabled`);
        if (cur.dialogue.text && cur.dialogue.text !== d.text && !busy) break;
      }
      continue;
    }

    if (d.choices.length > 0) {
      await driver.pressKey("1");
      await sleep(350);
    } else {
      await driver.pressKey(" ");
      await sleep(320);
    }
  }
  // Ensure closed
  const endDom = await readDomState(driver);
  if (endDom.dialogue) {
    await driver.pressKey("escape");
    await sleep(250);
  }
  return transcript;
}
