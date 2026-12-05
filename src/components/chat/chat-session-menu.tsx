import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronUp,
  FilePen,
  Map as MapIcon,
  ShieldAlert,
  ShieldQuestion,
  Zap,
} from "lucide-react";
import {
  fastModeLabel,
  fastModeLine,
  MODELS,
  MODE_CYCLE,
  modeLabel,
  modelLabel,
} from "@/lib/chat/chatLabels";
import type { EffortLevel, PermissionMode } from "@/lib/chat/chatProtocol";
import {
  effortChoices,
  effortLabel,
  latestModels,
  sessionChoice,
  type ModelChoice,
  type SdkState,
} from "@/lib/chat/chatSdkSettings";
import { rememberedModels, rememberModels } from "@/lib/chat/chatModelsMemory";
import { fitAbove } from "@/lib/chat/fitAbove";
import { useChatLayer } from "@/lib/chat/useChatLayers";
import { ChatEffortSlider } from "@/components/chat/chat-effort-slider";

/** Until Claude Code ever listed its models: the usual ones (`MODELS`). */
const FALLBACK: ModelChoice[] = MODELS.map((m) => ({
  value: m.alias,
  model: m.id,
  label: m.label,
  efforts: [],
  fast: false,
}));

const MODE_ICONS: Record<string, typeof Zap> = {
  default: ShieldQuestion,
  acceptEdits: FilePen,
  plan: MapIcon,
  auto: Zap,
  bypassPermissions: ShieldAlert,
};

/**
 * One button, first in the input's bottom row (the user's pick of
 * 31/10/2026): the model's name, the effort small under it. It opens one
 * menu for the model (Claude Code's own list), the effort it takes (this
 * session only) and the mode (Maj+Tab in the input still cycles it). A
 * chat on the local model offers that model alone (`only`).
 */
export function ChatSessionMenu({
  mode,
  model,
  sdk,
  onMode,
  onModel,
  onEffort,
  only,
}: {
  mode: string | null;
  model: string | null;
  sdk: Pick<SdkState, "models" | "effort" | "fastMode">;
  onMode: (mode: PermissionMode) => void;
  onModel: (model: string) => void;
  /** The session's effort, this session only. */
  onEffort?: (effort: EffortLevel) => void;
  /** The one model its account runs (the local model): no other offered. */
  only?: ModelChoice;
}) {
  const [open, setOpen] = useState(false);
  // A local session's list is no subscription's: never kept for the others.
  useEffect(() => {
    if (!only) rememberModels(sdk.models);
  }, [sdk.models, only]);
  // A chat asleep since it opened has no list of its own: the last one
  // Claude Code gave.
  const known = useMemo(
    () => (sdk.models.length > 0 ? sdk.models : rememberedModels()),
    [sdk.models],
  );
  const all = known.length > 0 ? known : FALLBACK;
  // The menu lists the latest of each family; the button still names an
  // older model the session runs.
  const models = useMemo(
    () => (only ? [only] : latestModels(all)),
    [all, only],
  );
  const current = useMemo(
    () => only ?? sessionChoice(all, model),
    [all, model, only],
  );
  // Never the hand-written list's: its rows know no effort.
  const efforts = effortChoices({ models: known, model, effort: sdk.effort });
  // Esc closes the menu, never Claude's turn (`chatLayers`).
  useChatLayer(open, () => setOpen(false));
  return (
    <span className="chat-anchor">
      <button
        type="button"
        className={`chat-session-btn${open ? " open" : ""}`}
        title={`Modèle, effort et mode (${modeLabel(mode)})`}
        onClick={() => setOpen((o) => !o)}
      >
        <b>
          {current?.label ?? modelLabel(model)} <ChevronUp />
        </b>
        {(sdk.effort || sdk.fastMode) && (
          <small>
            {sdk.effort && effortLabel(sdk.effort)}
            {/* Fast mode stays in sight, as its chip was. */}
            {sdk.fastMode && (
              <span className={`fast ${sdk.fastMode}`}>
                {" "}
                {fastModeLabel(sdk.fastMode)}
              </span>
            )}
          </small>
        )}
      </button>
      {open && (
        <div
          ref={fitAbove}
          className="chat-menu chat-session-menu"
          style={{ left: 0 }}
          // On the menu, not the button: the pointer crosses a gap to it.
          onMouseLeave={() => setOpen(false)}
        >
          <h6>Modèle</h6>
          <div className="chat-session-models">
            {models.map((m) => (
              <button
                key={m.value}
                type="button"
                className={m === current ? "on" : undefined}
                // Already the session's: nothing to switch to.
                onClick={() => (only ? setOpen(false) : onModel(m.value))}
              >
                {m.label}
                {m === current && <Check className="ck" />}
              </button>
            ))}
          </div>
          {efforts.length > 0 && onEffort && (
            <ChatEffortSlider
              levels={efforts}
              value={sdk.effort}
              onChange={onEffort}
            />
          )}
          <h6>Mode</h6>
          <div className="chat-session-modes">
            {MODE_CYCLE.map((m) => {
              const Icon = MODE_ICONS[m] ?? Zap;
              return (
                <button
                  key={m}
                  type="button"
                  aria-pressed={m === mode}
                  className={m === mode ? "on" : undefined}
                  onClick={() => onMode(m)}
                >
                  <Icon /> {modeLabel(m)}
                </button>
              );
            })}
          </div>
          {sdk.fastMode && (
            <p className="chat-session-fast">{fastModeLine(sdk.fastMode)}</p>
          )}
        </div>
      )}
    </span>
  );
}
