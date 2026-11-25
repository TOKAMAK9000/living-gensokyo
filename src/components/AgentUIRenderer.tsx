/**
 * 安全、可组合的 Agent 自定义 UI 渲染器（Issue #6 / AC-6.5, AC-6.6, AC-6.7）。
 *
 * 安全约束：
 * - 纯 Preact + Canvas 2D 渲染，零 dangerouslySetInnerHTML、零 eval / new Function；
 * - 入口强制通过 validateAgentUINode（深度 <= 24，节点 <= 400，canvas <= 640x480）
 *   与 sanitizeAgentUIStyle（禁止 url()/expression()/position:fixed/高 zIndex）；
 * - 异步 /api/ui/render 与 /api/ui/event 请求绑定 AbortController + 防抖，旧响应绝不覆盖新状态。
 */

import { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  AgentCanvasOp,
  AgentUINode,
  AgentUIStyle,
  CombatRuleModifiers,
  MechanicPatchResult,
  RuntimeWorldOverlay,
  UIPanelDef,
  UIPanelSection,
} from "../../shared/world/types";
import { sanitizeAgentUIStyle, validateAgentUINode } from "../../shared/world/validator";

const TONE_COLORS: Record<string, string> = {
  default: "var(--parchment, #f4ebd9)",
  muted: "var(--parchment-dim, #bfae94)",
  accent: "var(--gold, #e4b65c)",
  warn: "#ffcb6b",
  danger: "#ff758f",
  ok: "var(--jade, #64d2a3)",
};

const SIZE_PX: Record<string, number> = {
  xs: 10.5,
  sm: 11.5,
  md: 13,
  lg: 15.5,
};

const ALIGN_MAP: Record<string, string> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  stretch: "stretch",
};

const JUSTIFY_MAP: Record<string, string> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  between: "space-between",
};

/** 纯函数：将校验后的 AgentCanvasOp[] 绘制到 2D Canvas 上下文（便于 0-API 单测复用） */
export function drawAgentCanvasOps(
  ctx: CanvasRenderingContext2D,
  ops: AgentCanvasOp[],
  width: number,
  height: number,
): void {
  const safeW = Math.max(1, Math.min(640, Math.round(width)));
  const safeH = Math.max(1, Math.min(480, Math.round(height)));
  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    ctx.save();
    switch (op.op) {
      case "clear":
        if (op.color) {
          ctx.fillStyle = op.color;
          ctx.fillRect(0, 0, safeW, safeH);
        } else {
          ctx.clearRect(0, 0, safeW, safeH);
        }
        break;
      case "rect":
        if (op.fill) {
          ctx.fillStyle = op.fill;
          ctx.fillRect(op.x, op.y, op.w, op.h);
        }
        if (op.stroke) {
          ctx.strokeStyle = op.stroke;
          ctx.lineWidth = op.lineWidth ?? 1;
          ctx.strokeRect(op.x, op.y, op.w, op.h);
        }
        break;
      case "circle":
        ctx.beginPath();
        ctx.arc(op.x, op.y, Math.max(0, op.r), 0, Math.PI * 2);
        if (op.fill) {
          ctx.fillStyle = op.fill;
          ctx.fill();
        }
        if (op.stroke) {
          ctx.strokeStyle = op.stroke;
          ctx.lineWidth = op.lineWidth ?? 1;
          ctx.stroke();
        }
        break;
      case "line":
        ctx.strokeStyle = op.stroke;
        ctx.lineWidth = op.lineWidth ?? 1;
        ctx.beginPath();
        ctx.moveTo(op.x1, op.y1);
        ctx.lineTo(op.x2, op.y2);
        ctx.stroke();
        break;
      case "polygon":
        if (op.points.length >= 2) {
          ctx.beginPath();
          ctx.moveTo(op.points[0][0], op.points[0][1]);
          for (let i = 1; i < op.points.length; i++) {
            ctx.lineTo(op.points[i][0], op.points[i][1]);
          }
          ctx.closePath();
          if (op.fill) {
            ctx.fillStyle = op.fill;
            ctx.fill();
          }
          if (op.stroke) {
            ctx.strokeStyle = op.stroke;
            ctx.lineWidth = op.lineWidth ?? 1;
            ctx.stroke();
          }
        }
        break;
      case "text":
        ctx.fillStyle = op.color ?? "#f4ebd9";
        ctx.font = op.font ?? "11px sans-serif";
        ctx.textAlign = op.align ?? "left";
        ctx.fillText(op.text, op.x, op.y);
        break;
      case "pixelGrid": {
        ctx.imageSmoothingEnabled = false;
        const ps = Math.max(1, Math.min(32, Math.round(op.pixelSize ?? 2)));
        for (let row = 0; row < op.pixels.length; row++) {
          const line = op.pixels[row];
          for (let col = 0; col < line.length; col++) {
            const ch = line[col];
            if (ch === "." || ch === " ") continue;
            const color = op.palette[ch];
            if (!color) continue;
            ctx.fillStyle = color;
            ctx.fillRect(op.x + col * ps, op.y + row * ps, ps, ps);
          }
        }
        break;
      }
    }
    ctx.restore();
  }
}

function AgentCanvasNode({
  width,
  height,
  ops,
  onClickAction,
  style,
  disabled,
  onAction,
}: {
  width: number;
  height: number;
  ops: AgentCanvasOp[];
  onClickAction?: string;
  style?: AgentUIStyle;
  disabled?: boolean;
  onAction: (action: string, payload?: Record<string, unknown>) => void;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const safeW = Math.max(1, Math.min(640, Math.round(width)));
  const safeH = Math.max(1, Math.min(480, Math.round(height)));

  useEffect(() => {
    const cvs = ref.current;
    if (!cvs) return;
    const ctx = cvs.getContext("2d");
    if (!ctx) return;
    drawAgentCanvasOps(ctx, ops, safeW, safeH);
  }, [ops, safeW, safeH]);

  const handleClick = (ev: MouseEvent) => {
    if (!onClickAction || disabled || !ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.round(((ev.clientX - rect.left) / rect.width) * safeW);
    const y = Math.round(((ev.clientY - rect.top) / rect.height) * safeH);
    onAction(onClickAction, { x, y });
  };

  return (
    <canvas
      ref={ref}
      width={safeW}
      height={safeH}
      onClick={onClickAction ? handleClick : undefined}
      style={{
        display: "block",
        maxWidth: "100%",
        height: "auto",
        cursor: onClickAction && !disabled ? "pointer" : undefined,
        ...(style ?? {}),
      }}
    />
  );
}

function AgentInputNode({
  id,
  placeholder,
  value,
  submitAction,
  submitLabel,
  style,
  disabled,
  onAction,
}: {
  id: string;
  placeholder?: string;
  value?: string;
  submitAction: string;
  submitLabel?: string;
  style?: AgentUIStyle;
  disabled?: boolean;
  onAction: (action: string, payload?: Record<string, unknown>) => void;
}) {
  const [text, setText] = useState(value ?? "");

  useEffect(() => {
    if (value !== undefined) setText(value);
  }, [value]);

  return (
    <form
      style={{ display: "flex", gap: 6, alignItems: "center", ...(style ?? {}) }}
      onSubmit={(e) => {
        e.preventDefault();
        if (disabled) return;
        onAction(submitAction, { id, value: text });
      }}
    >
      <input
        className="pixel-input"
        style={{ flex: 1, fontSize: 12, padding: "4px 7px" }}
        placeholder={placeholder ?? ""}
        value={text}
        disabled={disabled}
        onInput={(e) => setText((e.target as HTMLInputElement).value)}
      />
      <button type="submit" className="pixel-btn primary" style={{ fontSize: 11.5, padding: "4px 9px" }} disabled={disabled}>
        {submitLabel ?? "提交"}
      </button>
    </form>
  );
}

export interface AgentUITreeViewProps {
  node: AgentUINode;
  onAction: (action: string, payload?: Record<string, unknown>) => void;
  disabled?: boolean;
  renderLegacySection?: (section: UIPanelSection) => ComponentChildren;
}

/**
 * 纯无副作用的虚拟 UI 树渲染器（供 AgentUIRenderer 与 0-API 单测直接使用）。
 * 渲染前强制走 validateAgentUINode + sanitizeAgentUIStyle，杜绝任意非法样式、超深/超量节点与危险 HTML。
 */
export function renderSanitizedAgentNode(
  node: AgentUINode,
  onAction: (action: string, payload?: Record<string, unknown>) => void,
  disabled = false,
  renderLegacySection?: (section: UIPanelSection) => ComponentChildren,
  key?: string | number,
): ComponentChildren {
  const safeStyle = sanitizeAgentUIStyle(
    "style" in node ? (node as { style?: AgentUIStyle }).style : undefined,
  );

  switch (node.type) {
    case "box":
      return (
        <div key={key} data-agent-ui-node="box" style={safeStyle}>
          {(node.children ?? []).map((ch, idx) =>
            renderSanitizedAgentNode(ch, onAction, disabled, renderLegacySection, idx),
          )}
        </div>
      );
    case "row":
      return (
        <div
          key={key}
          data-agent-ui-node="row"
          style={{
            display: "flex",
            flexDirection: "row",
            gap: node.gap ?? 6,
            alignItems: node.align ? ALIGN_MAP[node.align] : "center",
            justifyContent: node.justify ? JUSTIFY_MAP[node.justify] : undefined,
            flexWrap: node.wrap ? "wrap" : undefined,
            ...(safeStyle ?? {}),
          }}
        >
          {(node.children ?? []).map((ch, idx) =>
            renderSanitizedAgentNode(ch, onAction, disabled, renderLegacySection, idx),
          )}
        </div>
      );
    case "col":
      return (
        <div
          key={key}
          data-agent-ui-node="col"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: node.gap ?? 6,
            alignItems: node.align ? ALIGN_MAP[node.align] : undefined,
            ...(safeStyle ?? {}),
          }}
        >
          {(node.children ?? []).map((ch, idx) =>
            renderSanitizedAgentNode(ch, onAction, disabled, renderLegacySection, idx),
          )}
        </div>
      );
    case "grid":
      return (
        <div
          key={key}
          data-agent-ui-node="grid"
          style={{
            display: "grid",
            gridTemplateColumns: `repeat(${Math.max(1, Math.min(12, node.columns ?? 2))}, minmax(0, 1fr))`,
            gap: node.gap ?? 6,
            ...(safeStyle ?? {}),
          }}
        >
          {(node.children ?? []).map((ch, idx) =>
            renderSanitizedAgentNode(ch, onAction, disabled, renderLegacySection, idx),
          )}
        </div>
      );
    case "text":
      return (
        <div
          key={key}
          data-agent-ui-node="text"
          style={{
            color: TONE_COLORS[node.tone ?? "default"] ?? TONE_COLORS.default,
            fontSize: SIZE_PX[node.size ?? "sm"] ?? 12,
            fontWeight: node.bold ? 700 : undefined,
            lineHeight: 1.45,
            ...(safeStyle ?? {}),
          }}
        >
          {node.text}
        </div>
      );
    case "badge":
      return (
        <span
          key={key}
          data-agent-ui-node="badge"
          className="tag-pill"
          style={{
            margin: 0,
            color: node.color,
            backgroundColor: node.bg,
            ...(safeStyle ?? {}),
          }}
        >
          {node.label}
        </span>
      );
    case "progress": {
      const max = node.max && node.max > 0 ? node.max : 100;
      const pct = Math.max(0, Math.min(100, (node.value / max) * 100));
      return (
        <div key={key} data-agent-ui-node="progress" style={safeStyle}>
          {(node.label || node.showValue) && (
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, marginBottom: 2 }}>
              <span>{node.label ?? ""}</span>
              {node.showValue && <span>{Math.round(node.value)}/{Math.round(max)}</span>}
            </div>
          )}
          <div className="gauge-track">
            <div className="gauge-fill" style={{ width: `${pct}%`, background: node.color ?? "var(--jade)" }} />
          </div>
        </div>
      );
    }
    case "divider":
      return (
        <div
          key={key}
          data-agent-ui-node="divider"
          style={{ height: 1, background: "rgba(255, 255, 255, 0.14)", margin: "4px 0", ...(safeStyle ?? {}) }}
        />
      );
    case "section":
      return (
        <div key={key} data-agent-ui-node="section">
          {renderLegacySection ? renderLegacySection(node.section) : null}
        </div>
      );
    case "button": {
      const cls =
        node.variant === "primary"
          ? "pixel-btn primary"
          : node.variant === "danger"
            ? "pixel-btn danger"
            : "pixel-btn";
      return (
        <button
          key={key}
          type="button"
          data-agent-ui-node="button"
          className={cls}
          disabled={disabled || Boolean(node.disabled)}
          style={{
            fontSize: 11.5,
            padding: "4px 9px",
            ...(node.variant === "ghost" ? { background: "transparent", borderColor: "rgba(255,255,255,0.22)" } : {}),
            ...(safeStyle ?? {}),
          }}
          onClick={() => onAction(node.action, node.payload)}
        >
          {node.label}
        </button>
      );
    }
    case "input":
      return (
        <AgentInputNode
          key={key ?? node.id}
          id={node.id}
          placeholder={node.placeholder}
          value={node.value}
          submitAction={node.submitAction}
          submitLabel={node.submitLabel}
          style={safeStyle}
          disabled={disabled}
          onAction={onAction}
        />
      );
    case "tabs":
      return (
        <div
          key={key}
          data-agent-ui-node="tabs"
          style={{ display: "flex", gap: 4, flexWrap: "wrap", ...(safeStyle ?? {}) }}
        >
          {node.tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`pixel-btn ${node.activeTab === t.id ? "primary" : ""}`}
              style={{ fontSize: 11, padding: "3px 8px" }}
              disabled={disabled}
              onClick={() => onAction(node.onChangeAction, { tab: t.id })}
            >
              {t.label}
            </button>
          ))}
        </div>
      );
    case "canvas":
      return (
        <AgentCanvasNode
          key={key}
          width={node.width}
          height={node.height}
          ops={node.ops}
          onClickAction={node.onClickAction}
          style={safeStyle}
          disabled={disabled}
          onAction={onAction}
        />
      );
    default:
      return null;
  }
}

export function AgentUITreeView(props: AgentUITreeViewProps) {
  const validated = validateAgentUINode(props.node, { maxDepth: 24, maxNodes: 400 });
  if (!validated.node) {
    return (
      <div data-testid="agent-ui-invalid" style={{ fontSize: 11.5, color: "#ff758f" }}>
        自定义界面节点校验未通过{validated.errors[0] ? `：${validated.errors[0]}` : ""}
      </div>
    );
  }
  return (
    <div data-testid="agent-ui-tree">
      {renderSanitizedAgentNode(validated.node, props.onAction, Boolean(props.disabled), props.renderLegacySection)}
    </div>
  );
}

export interface AgentUIPatchPayload {
  panelId: string;
  patch?: MechanicPatchResult;
  customState?: Record<string, Record<string, unknown>>;
  combatModifiers?: CombatRuleModifiers | null;
  runtimeOverlay?: RuntimeWorldOverlay;
}

export interface AgentUIRendererProps {
  panel: UIPanelDef;
  slot?: string;
  stateVersion: string | number;
  contextBuilder: () => Record<string, unknown>;
  onPatch?: (payload: AgentUIPatchPayload) => void;
  renderLegacySection?: (section: UIPanelSection) => ComponentChildren;
  compact?: boolean;
  className?: string;
}

export function AgentUIRenderer(props: AgentUIRendererProps) {
  const { panel, slot, stateVersion, contextBuilder, onPatch, renderLegacySection, compact = false, className } = props;
  const [tree, setTree] = useState<AgentUINode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const ctxBuilderRef = useRef(contextBuilder);
  ctxBuilderRef.current = contextBuilder;
  const onPatchRef = useRef(onPatch);
  onPatchRef.current = onPatch;

  const renderAbortRef = useRef<AbortController | null>(null);
  const eventAbortRef = useRef<AbortController | null>(null);
  const hasRenderedOnceRef = useRef(false);

  useEffect(() => {
    hasRenderedOnceRef.current = false;
    setTree(null);
    setError(null);
  }, [panel.id, slot]);

  useEffect(() => {
    let cancelled = false;
    const delayMs = hasRenderedOnceRef.current ? 120 : 0;
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      renderAbortRef.current?.abort();
      const controller = new AbortController();
      renderAbortRef.current = controller;

      void fetch("/api/ui/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          panelId: panel.id,
          slot: slot ?? panel.overrideSlot,
          context: ctxBuilderRef.current(),
        }),
      })
        .then((r) => r.json())
        .then((res) => {
          if (cancelled || controller.signal.aborted) return;
          hasRenderedOnceRef.current = true;
          if (res?.ok && res.tree) {
            setTree(res.tree as AgentUINode);
            setError(null);
          } else {
            setError(typeof res?.error === "string" ? res.error : "界面渲染未返回有效节点");
          }
        })
        .catch((err) => {
          if (cancelled || controller.signal.aborted || (err && err.name === "AbortError")) return;
          setError("无法连接自定义界面渲染接口");
        });
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      renderAbortRef.current?.abort();
    };
  }, [panel.id, panel.sourcePath, slot, stateVersion]);

  useEffect(() => {
    return () => {
      renderAbortRef.current?.abort();
      eventAbortRef.current?.abort();
    };
  }, []);

  const handleAction = useMemo(
    () => (action: string, payload?: Record<string, unknown>) => {
      eventAbortRef.current?.abort();
      const controller = new AbortController();
      eventAbortRef.current = controller;
      setBusy(true);

      void fetch("/api/ui/event", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          panelId: panel.id,
          slot: slot ?? panel.overrideSlot,
          event: { action, payload },
          context: ctxBuilderRef.current(),
        }),
      })
        .then((r) => r.json())
        .then((res) => {
          if (controller.signal.aborted) return;
          if (res?.tree) {
            setTree(res.tree as AgentUINode);
            setError(null);
          } else if (res && !res.ok && res.error) {
            setError(String(res.error));
          }
          if (res?.patch || res?.customState || res?.combatModifiers !== undefined || res?.runtimeOverlay) {
            onPatchRef.current?.({
              panelId: panel.id,
              patch: res.patch,
              customState: res.customState,
              combatModifiers: res.combatModifiers,
              runtimeOverlay: res.runtimeOverlay,
            });
          }
        })
        .catch((err) => {
          if (controller.signal.aborted || (err && err.name === "AbortError")) return;
          setError("自定义界面交互执行失败");
        })
        .finally(() => {
          if (eventAbortRef.current === controller) {
            eventAbortRef.current = null;
            setBusy(false);
          }
        });
    },
    [panel.id, slot],
  );

  return (
    <div
      className={className}
      data-testid={`agent-ui-renderer-${panel.id}`}
      data-agent-ui-slot={slot ?? panel.overrideSlot ?? "standalone"}
      style={compact ? { fontSize: 11.5 } : undefined}
    >
      {error && (
        <div style={{ fontSize: 11, color: "#ff758f", marginBottom: 4 }}>
          ⚠ {error}
        </div>
      )}
      {tree ? (
        <AgentUITreeView
          node={tree}
          disabled={busy}
          onAction={handleAction}
          renderLegacySection={renderLegacySection}
        />
      ) : !error ? (
        <div style={{ fontSize: 11, color: "var(--parchment-dim, #bfae94)", padding: compact ? "4px 2px" : "8px 4px" }}>
          {panel.title}
        </div>
      ) : null}
    </div>
  );
}
