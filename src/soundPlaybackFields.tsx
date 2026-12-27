import type { ReactNode } from "react";
import { Headphones, MousePointerClick, Play, Repeat, Square, TrendingDown, TrendingUp, Volume2, VolumeX } from "lucide-react";
import { RETRIGGER_MODES } from "./lib/model";
import { SettingsRow, Switch } from "./settingsControls";
import type { OutputTarget, SoundDefaults } from "./types";

export function VolumeControl({ label, value, muted, disabled, onChange, onToggleMute, muteTarget = label }: {
  label: string;
  value: number;
  muted?: boolean;
  disabled?: boolean;
  onChange: (value: number) => void;
  onToggleMute?: () => void;
  muteTarget?: string;
}) {
  return (
    <div className={`volumeRow${onToggleMute ? " volumeRowWithMute" : ""}`}>
      {onToggleMute && (
        <button type="button" className="settingsButton" aria-label={`Mute ${muteTarget}`} title={`${muted ? "Unmute" : "Mute"} ${muteTarget}`} aria-pressed={muted} disabled={disabled} onClick={onToggleMute}>
          {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
        </button>
      )}
      <input type="range" aria-label={label} min="0" max="1" step="0.01" disabled={disabled} value={value} onChange={(event) => onChange(Number(event.target.value))} />
      <input
        type="number"
        aria-label={`${label} percent`}
        min="0"
        max="100"
        disabled={disabled}
        value={Math.round(value * 100)}
        onChange={(event) => {
          const percent = Number(event.target.value);
          if (Number.isFinite(percent)) onChange(Math.min(100, Math.max(0, percent)) / 100);
        }}
      />
      <span className="volumeUnit">%</span>
    </div>
  );
}

/** The sound inspector and the defaults card edit the same playback options. */
export function SoundPlaybackFields({ value, outputLabels, onChange, bulk }: {
  value: SoundDefaults;
  outputLabels: Record<OutputTarget, string>;
  onChange: (patch: Partial<SoundDefaults>) => void;
  bulk?: { soundCount: number; onApply: (key: keyof SoundDefaults) => void };
}) {
  function field(key: keyof SoundDefaults, title: string, icon: ReactNode, display: string, control: ReactNode) {
    if (!bulk) return <label>{title}{control}</label>;
    const { soundCount, onApply } = bulk;
    function apply() {
      const confirmed = window.confirm(
        `Set “${title}” to “${display}” for ${soundCount} sound${soundCount === 1 ? "" : "s"} across all boards?\n\n` +
        "All other settings will stay the same."
      );
      if (confirmed) onApply(key);
    }
    return (
      <SettingsRow icon={icon} title={title} description={key === "retriggerMode" && value.triggerMode === "hold" ? "Used with Tap to play." : undefined}>
        {control}
        <button
          type="button"
          className="settingsButton"
          aria-label={`Apply to current sounds: ${title}`}
          disabled={!soundCount}
          title={soundCount ? `Apply “${title}” to every sound on every board` : "No sounds to update"}
          onClick={apply}
        >
          Apply to current sounds
        </button>
      </SettingsRow>
    );
  }

  function fade(key: "fadeInMs" | "fadeOutMs", title: string, icon: ReactNode) {
    const input = (
      <input
        type="number"
        min="0"
        aria-label={`${title} (ms)`}
        value={value[key]}
        onChange={(event) => onChange({ [key]: Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Number(event.target.value))) })}
      />
    );
    if (!bulk) return <label>{title} (ms){input}</label>;
    return field(key, title, icon, `${value[key]} ms`, <div className="fadeDuration">{input}<span>ms</span></div>);
  }

  function toggle(key: "loop" | "soloPlay", title: string, icon: ReactNode) {
    const checked = value[key];
    const change = (next: boolean) => onChange({ [key]: next });
    if (!bulk) return <label className="check"><input type="checkbox" checked={checked} onChange={(event) => change(event.target.checked)} /> {title}</label>;
    return field(key, title, icon, checked ? "On" : "Off", <Switch label={title} checked={checked} onChange={change} />);
  }

  function select<K extends "outputTarget" | "triggerMode" | "retriggerMode">(
    key: K, title: string, icon: ReactNode, options: { value: SoundDefaults[K]; label: string }[]
  ) {
    const selected = options.find((option) => option.value === value[key]);
    return field(key, title, icon, selected?.label ?? value[key],
      <select
        className={bulk ? "settingsSelect" : undefined}
        aria-label={title}
        disabled={!bulk && key === "retriggerMode" && value.triggerMode === "hold"}
        value={value[key]}
        onChange={(event) => onChange({ [key]: event.target.value })}
      >
        {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    );
  }

  return (
    <>
      {field("volume", "Volume", <Volume2 size={16} />, `${Math.round(value.volume * 100)}%`,
        <VolumeControl label="Volume" value={value.volume} onChange={(volume) => onChange({ volume })} />
      )}
      {fade("fadeInMs", "Fade in", <TrendingUp size={16} />)}
      {fade("fadeOutMs", "Fade out", <TrendingDown size={16} />)}
      {select("outputTarget", "Play through", <Headphones size={16} />, [
        { value: "both", label: outputLabels.both },
        { value: "monitor", label: outputLabels.monitor },
        { value: "virtual", label: outputLabels.virtual }
      ])}
      {select("triggerMode", "Playback mode", <Play size={16} />, [
        { value: "tap", label: "Tap to play" },
        { value: "hold", label: "Hold to play" }
      ])}
      {select("retriggerMode", "On second press", <MousePointerClick size={16} />, RETRIGGER_MODES)}
      {toggle("loop", "Loop", <Repeat size={16} />)}
      {toggle("soloPlay", "Stop other sounds when this plays", <Square size={16} />)}
    </>
  );
}
