/**
 * The temperature the agent's spoken replies are generated at.
 *
 * The builder's Temperature slider (`settings.temperature`, 0–2) is the setting people edit, so it
 * wins. A conversation flow's own `model_temperature` is the fallback for agents saved before the
 * slider was carried through. Undefined leaves the engine's default. Models that only accept their
 * default temperature are handled where the request is built (`gpt.ts`).
 *
 * Relative imports only — reachable from the voice runtime.
 */
export function resolveSpeechTemperature(
  settings: Record<string, unknown> | null | undefined,
  flowTemperature?: unknown,
): number | undefined {
  for (const v of [settings?.temperature, flowTemperature]) {
    if (typeof v === "number" && Number.isFinite(v)) return Math.min(2, Math.max(0, v));
  }
  return undefined;
}
