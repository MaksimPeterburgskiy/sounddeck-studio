import type { AudioSettings } from "../types";
import type { RendererControlResult } from "./controlProtocol";
import { waitForControlOperation } from "./controlCancellation";
import { applyAudioControlCommand, type AudioControlCommand } from "./controlSettings";

export function createAudioControlQueue({ getSettings, writeSettings, waitForConfiguration }: {
  getSettings: () => AudioSettings | null;
  // Apply the settings, queue their save and start routing before returning.
  writeSettings: (settings: AudioSettings) => void;
  waitForConfiguration: () => Promise<void>;
}) {
  let tail = Promise.resolve();

  async function run(command: AudioControlCommand, cancellation?: AbortSignal, deadlineSignal?: AbortSignal): Promise<RendererControlResult> {
    if (cancellation?.aborted || deadlineSignal?.aborted) return { ok: false, code: "unavailable" };
    const previous = getSettings();
    if (!previous) return { ok: false, code: "unavailable" };
    const applied = applyAudioControlCommand(previous, command);
    const keys: Array<keyof AudioSettings> = "key" in command.args ? [command.args.key]
      : command.command === "volume.mute" ? [`${command.args.bus}Muted`]
      : [`${command.args.bus}Volume`, `${command.args.bus}Muted`];
    if (keys.some((key) => previous[key] !== applied.settings[key])) writeSettings(applied.settings);

    // Replies confirm application, not disk durability. Once applied, never
    // roll back a command behind subsequent mixer or client changes.
    await waitForControlOperation(waitForConfiguration(), deadlineSignal).catch(() => undefined);
    return { ok: true, data: applied.data };
  }

  return {
    enqueue(command: AudioControlCommand, cancellation?: AbortSignal, deadlineSignal = cancellation): Promise<RendererControlResult> {
      const result = tail.then(() => run(command, cancellation, deadlineSignal)).catch((): RendererControlResult => ({ ok: false, code: "internal-error" }));
      tail = result.then(() => undefined);
      return result;
    }
  };
}
