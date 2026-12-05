import { describe, expect, it } from "vitest";
import {
  LOCAL_BOOT_LINE,
  LOCAL_SLOW_NOTICE,
  localModelRuns,
  localModelStateLabel,
  localModelTooltip,
  type LocalModelPhase,
  type LocalModelState,
} from "@/lib/localModel";

const at = (
  state: LocalModelPhase,
  message: string | null = null,
): LocalModelState => ({ state, startedAt: 1_000, message });

describe("localModelStateLabel", () => {
  it("says each state in the « Comptes » card's words", () => {
    expect(localModelStateLabel(at("stopped"))).toBe(
      "en veille, démarre en 1 min environ",
    );
    expect(localModelStateLabel(at("starting"))).toBe("démarrage…");
    expect(localModelStateLabel(at("ready"))).toBe("prêt");
    expect(localModelStateLabel(at("slow", "Pas assez de RAM"))).toBe(
      "lent : il manquait de la RAM au démarrage",
    );
    expect(localModelStateLabel(null)).toBe("…");
  });

  it("says Rust's own message for a failure", () => {
    expect(
      localModelStateLabel(
        at("error", "Le serveur du modèle local s'est arrêté."),
      ),
    ).toBe("Le serveur du modèle local s'est arrêté.");
    expect(localModelStateLabel(at("error"))).toBe("erreur");
  });
});

describe("localModelRuns", () => {
  it("offers « Arrêter » only while the server loads or serves", () => {
    expect(localModelRuns(at("starting"))).toBe(true);
    expect(localModelRuns(at("ready"))).toBe(true);
    expect(localModelRuns(at("slow"))).toBe(true);
    expect(localModelRuns(at("stopped"))).toBe(false);
    expect(localModelRuns(at("error"))).toBe(false);
    expect(localModelRuns(null)).toBe(false);
  });
});

describe("the local model's words", () => {
  it("name Flash-Next, never with an em dash", () => {
    expect(LOCAL_BOOT_LINE).toBe("Démarrage de Flash-Next… (environ 1 min)");
    expect(LOCAL_SLOW_NOTICE).toMatch(/^Flash-Next tourne en mode lent/);
    const tooltip = localModelTooltip("Local (Flash-Next)", at("ready"));
    expect(tooltip).toBe(
      "Local (Flash-Next)\nQwen3.8 Flash-Next, sur ce PC, sans quota\nÉtat : prêt",
    );
    for (const text of [LOCAL_BOOT_LINE, LOCAL_SLOW_NOTICE, tooltip])
      expect(text).not.toContain("—");
  });
});
