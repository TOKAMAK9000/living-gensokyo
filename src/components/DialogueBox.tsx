import { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { CustomAssetDef, DialogueChoice, PLAYER_CHARACTERS, PlayerCharacterId, UIPanelDef, WorldEntity } from "../../shared/world/types";

export interface DialogueTurn {
  role: "player" | "npc" | "narration" | "divider";
  speaker: string;
  title?: string;
  text: string;
}

/**
 * 校验异步自由对话响应归属的会话是否仍然有效（Issue #3）：
 * - 任一中止信号（AbortController）或会话关闭均返回 false；
 * - 严格比对 sessionId 与 entity.id，防止关闭后重开同一 NPC 时旧回复串入新会话。
 */
export function isDialogueSessionCurrent(
  cur: { sessionId: number; entity: { id: string } } | null | undefined,
  expectedSessionId: number,
  expectedEntityId: string,
  aborted: boolean,
): boolean {
  if (aborted || !cur) return false;
  return cur.sessionId === expectedSessionId && cur.entity.id === expectedEntityId;
}

export interface DialogueBoxProps {
  character: PlayerCharacterId;
  entity: WorldEntity;
  speaker: string;
  speakerTitle?: string;
  text: string;
  speakerRoleOverride?: "player" | "npc" | "narration";
  history: DialogueTurn[];
  showHistory: boolean;
  choices: DialogueChoice[];
  showChoices: boolean;
  canAdvance: boolean;
  advanceLabel?: string;
  canFreeTalk: boolean;
  freeInputText: string;
  freeInputBusy: boolean;
  customAssets: Record<string, CustomAssetDef>;
  onSelectChoice: (choice: DialogueChoice) => void;
  onAdvance: () => void;
  onClose: () => void;
  onToggleHistory: () => void;
  onFreeInputChange: (val: string) => void;
  onSendFreeInput: () => void;
  /** 可选：Agent 通过 overrideSlot: "dialogue" 提供的自定义对话 UI 覆写 */
  dialogueOverridePanel?: UIPanelDef | null;
  renderDialogueOverride?: () => ComponentChildren;
  onOpenOverrideSource?: (path: string) => void;
}

/** 识别当前台词说话者（用于切换头像与样式，不在 UI 上贴啰嗦标签） */
export function detectSpeakerRole(
  speaker: string | undefined,
  entity: WorldEntity,
  character: PlayerCharacterId,
): "player" | "npc" | "narration" {
  const sp = (speaker ?? "").trim();
  const hero = PLAYER_CHARACTERS[character];
  if (!sp || sp === "旁白" || sp === "观察" || sp === "系统") return "narration";
  if (sp === hero.name || sp === hero.shortName || sp === "我" || sp.includes(hero.name)) {
    return "player";
  }
  if (entity.kind !== "npc" && entity.kind !== "boss" && sp === entity.name) {
    return "narration";
  }
  return "npc";
}

function drawCustomAssetToCanvas(ctx: CanvasRenderingContext2D, asset: CustomAssetDef, w: number, h: number) {
  const scale = Math.max(1, Math.floor((Math.min(w, h) - 8) / Math.max(asset.width, asset.height)));
  const ox = Math.floor((w - asset.width * scale) / 2);
  const oy = Math.floor((h - asset.height * scale) / 2);
  for (let y = 0; y < asset.pixels.length; y++) {
    const row = asset.pixels[y];
    for (let x = 0; x < row.length; x++) {
      const ch = row[x];
      if (ch === "." || ch === " ") continue;
      const color = asset.palette[ch];
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(ox + x * scale, oy + y * scale, scale, scale);
    }
  }
}

function drawProceduralEntityPortrait(ctx: CanvasRenderingContext2D, ent: WorldEntity) {
  ctx.save();
  ctx.translate(2, 6);
  ctx.scale(3, 3);
  const isChar = ent.kind === "npc" || ent.kind === "boss";
  if (ent.kind === "treasure") {
    ctx.fillStyle = "#1c1624";
    ctx.fillRect(3, 7, 14, 11);
    ctx.fillStyle = ent.appearance.outfit;
    ctx.fillRect(4, 8, 12, 9);
    ctx.fillStyle = ent.appearance.hair;
    ctx.fillRect(4, 11, 12, 2);
    ctx.fillStyle = "#fff8d6";
    ctx.fillRect(9, 10, 2, 4);
  } else if (!isChar) {
    ctx.fillStyle = "#1c1624";
    ctx.fillRect(5, 4, 10, 14);
    ctx.fillStyle = ent.appearance.hair;
    ctx.fillRect(6, 5, 8, 12);
    ctx.fillStyle = ent.appearance.accent;
    ctx.fillRect(7, 7, 3, 5);
  } else {
    if (ent.appearance.hat === "wings") {
      ctx.fillStyle = "#2b192e";
      ctx.fillRect(1, 10, 3, 7);
      ctx.fillRect(16, 10, 3, 7);
    }
    ctx.fillStyle = "#1c1624";
    ctx.fillRect(4, 2, 12, 18);
    ctx.fillStyle = ent.appearance.outfit;
    ctx.fillRect(5, 11, 10, 9);
    ctx.fillStyle = ent.appearance.accent;
    ctx.fillRect(8, 12, 4, 7);
    ctx.fillStyle = "#f7dcc4";
    ctx.fillRect(6, 5, 8, 6);
    ctx.fillStyle = ent.appearance.hair;
    ctx.fillRect(5, 3, 10, 3);
    ctx.fillRect(5, 5, 2, 5);
    ctx.fillRect(13, 5, 2, 5);
    ctx.fillStyle = "#1c1624";
    ctx.fillRect(7, 7, 1, 2);
    ctx.fillRect(12, 7, 1, 2);
    if (ent.appearance.hat === "ribbon") {
      ctx.fillStyle = "#e34c50";
      ctx.fillRect(4, 1, 4, 2);
      ctx.fillRect(12, 1, 4, 2);
    } else if (ent.appearance.hat === "witch") {
      ctx.fillStyle = "#231926";
      ctx.fillRect(2, 2, 16, 2);
      ctx.fillRect(6, 0, 8, 3);
    } else if (ent.appearance.hat === "maid" || ent.appearance.hat === "crown") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(6, 1, 8, 2);
    }
  }
  ctx.restore();
}

const spriteImgCache = new Map<string, HTMLImageElement>();

function loadCharSpriteImg(spriteId: string, onLoad: () => void): HTMLImageElement | null {
  const cached = spriteImgCache.get(spriteId);
  if (cached) {
    if (cached.complete && cached.naturalWidth > 0) return cached;
    cached.addEventListener("load", onLoad, { once: true });
    return null;
  }
  const img = new Image();
  img.src = `/assets/chars/${spriteId}.png`;
  spriteImgCache.set(spriteId, img);
  img.addEventListener("load", onLoad, { once: true });
  return null;
}

function PortraitCanvas({
  spriteId,
  entity,
  customAssets,
}: {
  spriteId?: string;
  entity?: WorldEntity;
  customAssets: Record<string, CustomAssetDef>;
}) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cvs = ref.current;
    if (!cvs) return;
    const ctx = cvs.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;

    const render = () => {
      ctx.clearRect(0, 0, cvs.width, cvs.height);
      const customId = entity?.appearance?.customSprite;
      if (customId && customAssets[customId]) {
        drawCustomAssetToCanvas(ctx, customAssets[customId], cvs.width, cvs.height);
        return;
      }
      const sp = spriteId ?? (entity && (entity.kind === "npc" || entity.kind === "boss") ? entity.appearance?.sprite : undefined);
      if (sp === "reimu" || sp === "marisa") {
        const img = loadCharSpriteImg(sp, render);
        if (img) {
          ctx.drawImage(img, 0, 0, 16, 24, 8, 2, 48, 72);
          return;
        }
      }
      if (entity) {
        drawProceduralEntityPortrait(ctx, entity);
      } else if (spriteId) {
        ctx.save();
        ctx.translate(2, 6);
        ctx.scale(3, 3);
        ctx.fillStyle = spriteId === "reimu" ? "#c93038" : "#28242c";
        ctx.fillRect(5, 10, 10, 10);
        ctx.fillStyle = "#f5d6b8";
        ctx.fillRect(6, 4, 8, 6);
        ctx.restore();
      }
    };
    render();
  }, [spriteId, entity, customAssets]);

  return <canvas ref={ref} width={64} height={76} className="dlg-portrait-canvas" />;
}

export function DialogueBox(props: DialogueBoxProps) {
  const {
    character,
    entity,
    speaker,
    speakerTitle,
    text,
    speakerRoleOverride,
    history,
    showHistory,
    choices,
    showChoices,
    canAdvance,
    advanceLabel,
    canFreeTalk,
    freeInputText,
    freeInputBusy,
    customAssets,
    onSelectChoice,
    onAdvance,
    onClose,
    onToggleHistory,
    onFreeInputChange,
    onSendFreeInput,
    dialogueOverridePanel,
    renderDialogueOverride,
    onOpenOverrideSource,
  } = props;

  const [selectedChoiceIdx, setSelectedChoiceIdx] = useState(0);
  const [useDefaultDialogue, setUseDefaultDialogue] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);
  const hero = PLAYER_CHARACTERS[character];
  const speechRole = speakerRoleOverride ?? detectSpeakerRole(speaker, entity, character);
  const role: "player" | "npc" | "narration" = showChoices ? "player" : speechRole;
  const displaySpeaker =
    role === "player" ? hero.name : role === "narration" ? "" : (speaker || entity.name);
  const displayTitle =
    role === "player" ? hero.title : role === "narration" ? undefined : speakerTitle;

  const isReplaceDialogueOverride = Boolean(
    dialogueOverridePanel?.hasRender &&
      (dialogueOverridePanel.overrideMode ?? "replace") === "replace" &&
      renderDialogueOverride &&
      !useDefaultDialogue,
  );
  const isAugmentDialogueOverride = Boolean(
    dialogueOverridePanel?.hasRender &&
      dialogueOverridePanel.overrideMode === "augment" &&
      renderDialogueOverride,
  );

  useEffect(() => {
    setSelectedChoiceIdx(0);
  }, [showChoices, choices.length, entity.id]);

  useEffect(() => {
    if (showHistory && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [showHistory, history.length]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (
        ev.target instanceof HTMLInputElement ||
        ev.target instanceof HTMLTextAreaElement ||
        ev.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if (showChoices && choices.length > 0) {
        if (ev.key >= "1" && ev.key <= "9") {
          const idx = Number(ev.key) - 1;
          if (idx >= 0 && idx < choices.length) {
            ev.preventDefault();
            onSelectChoice(choices[idx]);
          }
          return;
        }
        const k = ev.key.toLowerCase();
        if (ev.key === "ArrowUp" || k === "w") {
          ev.preventDefault();
          setSelectedChoiceIdx((i) => (i - 1 + choices.length) % choices.length);
          return;
        }
        if (ev.key === "ArrowDown" || k === "s") {
          ev.preventDefault();
          setSelectedChoiceIdx((i) => (i + 1) % choices.length);
          return;
        }
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          const chosen = choices[selectedChoiceIdx] ?? choices[0];
          if (chosen) onSelectChoice(chosen);
          return;
        }
        return;
      }
      if (!showChoices && (ev.key === " " || ev.key === "Enter")) {
        ev.preventDefault();
        if (canAdvance) onAdvance();
        else onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showChoices, choices, selectedChoiceIdx, canAdvance, onSelectChoice, onAdvance, onClose]);

  const isCharacterEntity = entity.kind === "npc" || entity.kind === "boss";
  const showLeftBust = isCharacterEntity || role === "player";
  const showRightBust = isCharacterEntity;
  const spokenHistoryCount = history.filter((t) => t.role !== "divider").length;

  const handleBoxWheel = (e: WheelEvent) => {
    if (!showHistory && e.deltaY < -18 && spokenHistoryCount > 0) {
      onToggleHistory();
    }
  };

  const handleTextClick = () => {
    if (showChoices) return;
    if (typeof window !== "undefined" && window.getSelection()?.toString()) return;
    if (canAdvance) onAdvance();
    else onClose();
  };

  return (
    <div className="dialogue-modal dlg-wrap">
      {showHistory && (
        <div className="pixel-panel dlg-log-popover">
          <div className="dlg-log-header">
            <span>对话历史</span>
            <button
              type="button"
              className="dlg-icon-btn"
              onClick={onToggleHistory}
              title="收起对话历史 (H)"
            >
              ×
            </button>
          </div>
          <div ref={logRef} className="dlg-log-body">
            {spokenHistoryCount === 0 ? (
              <div className="dlg-log-empty">暂无更早的对话记录</div>
            ) : (
              history.map((t, idx) =>
                t.role === "divider" ? (
                  <div key={idx} className="dlg-log-divider">
                    <span>{t.text}</span>
                  </div>
                ) : (
                  <div key={idx} className={`dlg-log-line ${t.role}`}>
                    {t.role !== "narration" && <span className="dlg-log-speaker">{t.speaker}：</span>}
                    <span>{t.text}</span>
                  </div>
                ),
              )
            )}
          </div>
        </div>
      )}

      {(showLeftBust || showRightBust) && (
        <div className="dlg-portraits-row">
          <div className={`dlg-bust left ${role === "player" ? "active" : "dim"}`}>
            {showLeftBust && <PortraitCanvas spriteId={character} customAssets={customAssets} />}
          </div>
          <div className={`dlg-bust right ${role === "npc" ? "active" : "dim"}`}>
            {showRightBust && <PortraitCanvas entity={entity} customAssets={customAssets} />}
          </div>
        </div>
      )}

      <div className={`pixel-panel dlg-box role-${role}`} onWheel={handleBoxWheel}>
        <div className={`dlg-header ${role === "npc" ? "align-right" : ""}`}>
          <div className="dlg-speaker-row">
            {displaySpeaker && <span className={`dlg-speaker-name role-${role}`}>{displaySpeaker}</span>}
            {displayTitle && role !== "narration" && (
              <span className="dlg-speaker-title">{displayTitle}</span>
            )}
          </div>
          <div className="dlg-header-actions">
            {dialogueOverridePanel?.hasRender && (dialogueOverridePanel.overrideMode ?? "replace") === "replace" && (
              <button
                type="button"
                className="dlg-icon-btn"
                onClick={() => setUseDefaultDialogue((v) => !v)}
                title={useDefaultDialogue ? "切换回 Agent 自定义对话界面" : "切换为默认对话界面"}
              >
                {useDefaultDialogue ? "Agent" : "默认"}
              </button>
            )}
            {dialogueOverridePanel && onOpenOverrideSource && (
              <button
                type="button"
                className="dlg-icon-btn"
                onClick={() => onOpenOverrideSource(dialogueOverridePanel.sourcePath ?? `ui/${dialogueOverridePanel.id}.ui.ts`)}
                title="查看对话覆写源码"
              >
                源码
              </button>
            )}
            <button
              type="button"
              className={`dlg-icon-btn ${showHistory ? "active" : ""}`}
              onClick={onToggleHistory}
              title="查看对话历史 (H / 向上滚轮)"
            >
              历史{spokenHistoryCount > 0 ? ` (${spokenHistoryCount})` : ""}
            </button>
            <button type="button" className="dlg-icon-btn" onClick={onClose} title="关闭 (Esc)">
              ×
            </button>
          </div>
        </div>

        {isReplaceDialogueOverride ? (
          <div className="dlg-agent-override" data-testid="dialogue-agent-override" style={{ padding: "4px 0" }}>
            {renderDialogueOverride?.()}
          </div>
        ) : (
          <>
            {showChoices ? (
              <div className="dlg-choices">
                {choices.map((ch, idx) => (
                  <button
                    key={idx}
                    type="button"
                    className={`dlg-choice ${idx === selectedChoiceIdx ? "selected" : ""}`}
                    onMouseEnter={() => setSelectedChoiceIdx(idx)}
                    onClick={() => onSelectChoice(ch)}
                  >
                    <span className="dlg-choice-arrow">▸</span>
                    <span className="dlg-choice-num">{idx + 1}.</span>
                    <span className="dlg-choice-text">{ch.label}</span>
                  </button>
                ))}
              </div>
            ) : (
              <>
                <div
                  className={`dlg-text clickable ${role === "narration" ? "narration" : ""}`}
                  onClick={handleTextClick}
                >
                  {text}
                </div>
                <div className="dlg-footer-actions">
                  <button type="button" className="dlg-continue-btn" onClick={canAdvance ? onAdvance : onClose}>
                    {canAdvance ? (advanceLabel ?? "继续 ▸") : "结束 ▸"}
                  </button>
                </div>
              </>
            )}

            {isAugmentDialogueOverride && (
              <div
                className="dlg-agent-augment"
                data-testid="dialogue-agent-augment"
                style={{ marginTop: 6, paddingTop: 6, borderTop: "1px dashed rgba(255,255,255,0.14)" }}
              >
                {renderDialogueOverride?.()}
              </div>
            )}

            {canFreeTalk && (
              <form
                className="dlg-free-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  onSendFreeInput();
                }}
              >
                <input
                  className="dlg-free-input"
                  placeholder="说点什么…"
                  value={freeInputText}
                  disabled={freeInputBusy}
                  onInput={(e) => onFreeInputChange((e.target as HTMLInputElement).value)}
                />
                <button
                  type="submit"
                  className="dlg-free-send"
                  disabled={freeInputBusy || !freeInputText.trim()}
                >
                  {freeInputBusy ? "…" : "发送"}
                </button>
              </form>
            )}
          </>
        )}
      </div>
    </div>
  );
}
