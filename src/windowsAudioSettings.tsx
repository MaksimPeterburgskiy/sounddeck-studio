import { useEffect, useState, type ReactNode } from "react";
import { AlertCircle, ArrowRightLeft, ChevronDown, Copy, Download, FileText, Mic, Radio, RefreshCcw, RotateCcw, Send, Speaker, Trash2 } from "lucide-react";
import { SettingsCard, SettingsNotice, SettingsRow, Switch } from "./settingsControls";
import { endpointDisplayName, type WindowsCableStatus } from "./lib/windowsAudio";
import type { AudioSettings, DirectMicStatus, DirectReport, WindowsAudioAction, WindowsAudioResult, WindowsAudioState } from "./types";

const placements = { EFX: "Endpoint (EFX)", GFX: "Legacy (GFX)", MFX: "Per mode (MFX)" };

export interface WindowsRoute {
  state: WindowsAudioState;
  manual: boolean;
  status: DirectMicStatus | null;
  cableStatus: WindowsCableStatus | null;
  busy: WindowsAudioAction | null;
  effectsChoice: string;
  notice: Pick<WindowsAudioResult, "message" | "offerCable" | "reportId"> | null;
  change: (action: WindowsAudioAction, endpointId?: string) => Promise<void>;
  goToDevices: () => void;
  goToSettings: () => void;
}

function Action({ route, name, disabled, children }: {
  route: WindowsRoute;
  name: WindowsAudioAction;
  disabled?: boolean;
  children: ReactNode;
}) {
  const pending = route.busy === name;
  return (
    <button type="button" className="settingsButton" disabled={disabled || Boolean(route.busy) || !route.state.setupAvailable}
      aria-busy={pending} onClick={() => void route.change(name)}>
      {pending ? <><RefreshCcw className="spinCcw" size={14} /> Applying…</> : children}
    </button>
  );
}

export async function openMicSettings(id: string) {
  try {
    return (await window.sounddeck.openExternal(`ms-settings:sound-properties?endpointId=${id}`)).ok;
  } catch {
    return false;
  }
}

function EffectsChoice({ route }: { route: WindowsRoute }) {
  const [cancelling, setCancelling] = useState(false);
  const [manual, setManual] = useState(false);
  const id = route.effectsChoice;
  const mic = route.state.microphones.find(item => item.id === id);
  const cancel = async () => {
    setCancelling(true);
    if (!await window.sounddeck.cancelEffectsChoice(id).catch(() => false)) setCancelling(false);
  };
  return (
    <SettingsNotice tone="warning" icon={<AlertCircle size={16} />}
      title={cancelling ? "Cancelling setup…" : "Switch from Voice Clarity"}
      action={<>
        <button type="button" className="settingsButton" disabled={cancelling}
          onClick={async () => setManual(!await openMicSettings(id))}>Open mic settings</button>
        <button type="button" className="settingsButton" disabled={cancelling} onClick={cancel}>Cancel</button>
      </>}>
      <span role="status">
        {manual && <>Open Windows Settings → System → Sound. </>}
        For <b>{mic?.label || "this microphone"}</b>, set <b>Audio enhancements</b> to <b>Device Default Effects</b>.
        {" "}Setup resumes automatically if you switch within 90 seconds.
      </span>
    </SettingsNotice>
  );
}

function SetupReport({ id }: { id: number }) {
  const [report, setReport] = useState<DirectReport | null>(null);
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState("");
  useEffect(() => {
    let active = true;
    window.sounddeck.directReport(id).then(value => { if (active) setReport(value); }).catch(() => {});
    return () => { active = false; };
  }, [id]);
  if (!report) return null;
  const send = async () => {
    setSending(true);
    const next = await window.sounddeck.directReport(id, true).catch(() => null);
    setReport(next ?? { ...report, status: "failed" });
    setSending(false);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(report.text);
      setCopied("Copied");
    } catch {
      setCopied("Select and copy the text above.");
    }
  };
  const { status } = report;
  return (
    <details className="directReport">
      <summary>
        <FileText size={15} /> Setup report
        <span role="status" data-status={status}>{sending ? "Sending…" : status === "sent" ? "Sent" :
          status === "failed" ? "Couldn’t send" : "Only on this PC"}</span>
        <ChevronDown size={15} />
      </summary>
      <div className="directReportContent">
        <p>{status !== "local" && "Sent reports go to SoundDeck’s private GitHub tracker through Cloudflare, which sees your IP address. "}
          Reports can include effect and processing mode IDs. They exclude audio, names and serial numbers.</p>
        <pre>{report.text}</pre>
        <div className="settingsRowControl">
          {(status === "ready" || status === "failed") &&
            <button type="button" className="settingsButton" onClick={send} disabled={sending}>
              <Send size={14} /> {status === "failed" ? "Try again" : "Send report"}
            </button>}
          <button type="button" className="settingsButton" onClick={copy}><Copy size={14} /> Copy report</button>
          <span role="status">{copied}</span>
        </div>
      </div>
    </details>
  );
}

function ReportPreference() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    window.sounddeck.directReporting().then(setEnabled).catch(() => {});
  }, []);
  if (enabled === null) return null;
  const change = async (value: boolean) => {
    setSaving(true);
    const saved = await window.sounddeck.directReporting(value).catch(() => null);
    if (saved !== null) setEnabled(saved);
    setFailed(saved !== value);
    setSaving(false);
  };
  return (
    <SettingsRow title="Automatically report Direct setup failures"
      description="Sends setup results, app, Windows and driver versions, USB model codes, audio format, enhancement settings, and effect and mode IDs to SoundDeck’s private GitHub tracker. Cloudflare sees your IP address. Reports exclude audio, names and serial numbers."
      issue={failed && "Couldn’t save this setting. Try again."}>
      <Switch label="Automatically report Direct setup failures" checked={enabled} disabled={saving} onChange={change} />
    </SettingsRow>
  );
}

function Result({ route, inDevices = false }: { route: WindowsRoute; inDevices?: boolean }) {
  const { state, notice, busy } = route;
  const message = [...new Set([
    notice?.message,
    state.message,
    state.restart && !(route.cableStatus && state.cableRestart) && (state.restartMessage || "Restart Windows to finish changing audio devices.")
  ].filter(Boolean))].join(" ");
  if (!message || busy) return null;
  const offer = inDevices && notice?.offerCable && state.setupAvailable && !state.restart;
  const backup = state.cableInstalled && !state.cableReady
    ? <button type="button" className="settingsButton" onClick={route.goToSettings}>VB-CABLE settings</button>
    : <Action route={route} name="InstallCable">{state.cableInstalled ? "Switch to VB-CABLE" : "Install and use VB-CABLE"}</Action>;
  return (
    <>
      <div role="status">
        <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} action={offer && backup}>
          {message}
        </SettingsNotice>
      </div>
      {notice?.reportId && <SetupReport key={notice.reportId} id={notice.reportId} />}
    </>
  );
}

export function DirectMicPicker({ route, refresh, settings }: {
  route: WindowsRoute;
  refresh: ReactNode;
  settings: AudioSettings;
}) {
  const { state, status } = route;
  const { microphones, endpointId, otherUser } = state;
  // Show the requested input only during setup. On cancellation or failure
  // the picker follows the actual Windows selection again.
  const [requestedId, setRequestedId] = useState("");
  const applying = route.busy === "Attach" || route.busy === "Repair";
  const selected = microphones.find((mic) => mic.id === endpointId);
  const shown = route.busy === "Attach" && requestedId ? microphones.find((mic) => mic.id === requestedId) : selected;
  const live = status?.endpointId === endpointId ? status : null;
  const active = selected && live?.state === "active";
  const pending = selected && live?.state === "waiting";
  const canRetest = selected && live?.effectUnverified && state.setupAvailable && !otherUser;
  const setupIssue = (state.audioUnavailable || !endpointId) && state.message;
  const issue = setupIssue || live?.message || (otherUser
    ? "In Settings → Microphone mode, choose Restore original mic before switching accounts."
    : endpointId && !selected ? "Reconnect your microphone or choose another one."
    : endpointId && !active && !pending ? "Waiting for Direct. Apps may hear your original mic." : "");
  const title = otherUser ? "Another Windows account uses Direct"
    : issue ? "Check microphone"
    : !selected ? undefined
    : active ? "Direct is active" : "Waiting for an app to use the mic";
  const placeholder = state.scanFailed ? "Device list unavailable" : microphones.length ? "Choose a microphone" : "No microphones found";
  const hint = endpointId
    ? "Quitting or switching mics restores your mic audio, even if you muted it in SoundDeck."
    : "Setup needs administrator approval and may interrupt Windows audio.";
  const sendsOff = (!settings.micPassthrough || settings.micVirtualMuted || settings.micVirtualVolume === 0) &&
    (!settings.soundboardToVirtualMic || settings.soundboardVirtualMuted || settings.soundboardVirtualVolume === 0);
  return (
    <>
      <SettingsRow icon={<Mic size={16} />} title="Microphone input" description={state.setupAvailable && !otherUser && microphones.length > 0 && hint}>
        <select className="settingsSelect windowsDevice directMicSelect" aria-label="Microphone input" aria-busy={applying}
          disabled={Boolean(route.busy) || otherUser || !state.setupAvailable || !microphones.length}
          value={shown?.id ?? ""} title={shown && endpointDisplayName(microphones, shown)}
          onChange={(event) => {
            const id = event.currentTarget.value;
            if (!id || id === endpointId) return;
            setRequestedId(id);
            void route.change("Attach", id);
          }}>
          <option value="" disabled>{placeholder}</option>
          {microphones.map((mic) => <option key={mic.id} value={mic.id}>{endpointDisplayName(microphones, mic)}</option>)}
        </select>
      </SettingsRow>
      {route.effectsChoice ? <EffectsChoice route={route} /> :
      route.busy === "InstallCable" ? <SettingsNotice icon={<RefreshCcw className="spinCcw" size={16} />}>
        <span role="status">Switching to VB-CABLE…</span>
      </SettingsNotice> : applying ? <SettingsNotice icon={<RefreshCcw className="spinCcw" size={16} />} title="Checking microphone compatibility…">
        <span role="status">Windows audio may restart several times.</span>
      </SettingsNotice> : <SettingsNotice tone={issue ? "warning" : active ? "ready" : "neutral"}
        icon={issue ? <AlertCircle size={16} /> : <Radio size={16} />} title={title}
        action={canRetest ? <Action route={route} name="Repair"><RefreshCcw size={14} /> Check compatibility</Action> : refresh}>
        {issue || (selected ? <>Choose <b>{endpointDisplayName(microphones, selected)}</b> as the microphone in your other apps.
          {sendsOff && " Both the mic and soundboard are silent."}</>
          : !microphones.length ? "Connect a microphone, then refresh devices."
          : "Use the same microphone here and in your call app.")}
      </SettingsNotice>}
      {!setupIssue && <Result route={route} inDevices />}
      {!route.busy && selected && state.otherEffects === "legacy" &&
        <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="Direct may bypass your device’s mic effects">
          To bring the effects back, choose <b>Restore original mic</b> in Settings → Microphone mode.
        </SettingsNotice>}
      {!route.busy && selected && state.otherEffects === "shared" &&
        <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="Other microphone effects detected">
          If clips cut out or sound distorted, turn off noise suppression in your headset software and call app.
          Keep Windows audio enhancements on.
        </SettingsNotice>}
      <div className="directRouteHint">
        {!route.busy && selected && state.placement && <strong>{placements[state.placement]}</strong>}
        {state.placement === "MFX" ? "Raw mode, exclusive mode or disabled audio enhancements can bypass SoundDeck."
          : "Exclusive mode or disabled audio enhancements can bypass SoundDeck."} Use your mic’s hardware mute for privacy.
      </div>
    </>
  );
}

export function EchoReference({ route, settings, onChange }: {
  route: WindowsRoute;
  settings: AudioSettings;
  onChange: (patch: Partial<AudioSettings>) => void;
}) {
  const { references } = route.state;
  const id = settings.directMicReferenceId || "";
  const automatic = references.find((output) => output.communications);
  return (
    <SettingsRow icon={<Speaker size={16} />} title="Speakers for echo cancellation"
      description="Choose the output you hear calls through. SoundDeck processes all audio on it locally, including other apps, to remove echo.">
      <select className="settingsSelect windowsDevice" aria-label="Speakers for echo cancellation" value={id}
        onChange={(event) => onChange({ directMicReferenceId: event.currentTarget.value })}>
        <option value="">{automatic ? `Automatic · ${automatic.label}` : "Default communications output"}</option>
        {id && !references.some((output) => output.id === id) && <option value={id}>Output disconnected or unsupported</option>}
        {references.map((output) => <option key={output.id} value={output.id}>{endpointDisplayName(references, output)}</option>)}
      </select>
    </SettingsRow>
  );
}

function ModeTitle({ name, selected, active = true }: { name: string; selected: boolean; active?: boolean }) {
  return (
    <span className="micModeTitle">
      {name}
      {selected && <span className="settingsBadge" data-state={active ? "active" : undefined}>Selected</span>}
    </span>
  );
}

function directDescription(state: WindowsAudioState, selected: boolean) {
  if (!selected) {
    return state.cableInstalled
      ? "Use your regular mic in calls. VB-CABLE stays installed."
      : "Send your mix through your regular microphone.";
  }
  if (state.otherUser) return "Another Windows account uses Direct.";
  const microphone = state.microphones.find(mic => mic.id === state.endpointId);
  if (microphone) return <>Select <b>{endpointDisplayName(state.microphones, microphone)}</b> in your call app.</>;
  if (state.endpointId) return "Reconnect your microphone or choose another in Devices.";
  return "Choose the same microphone in Devices and your call app.";
}

export function WindowsAudioSettings({ route }: { route: WindowsRoute }) {
  const { state, manual, cableStatus } = route;
  const cable = state.backend === "windows-vbcable";
  const directSelected = !manual && !cable;
  const cableSelected = !manual && cable;
  const cableReady = cableStatus?.state === "ready";
  const cableIssue = cableStatus && !cableReady && cableStatus.state !== "connecting" && cableStatus.message;
  const openDevices = <button type="button" className="settingsButton" onClick={route.goToDevices}>Open Devices</button>;
  if (!state.setupAvailable) {
    const mode = manual ? "Manual output" : state.scanFailed ? "Checking audio devices…" : cable ? "VB-CABLE" : "Direct";
    return (
      <SettingsCard title="Microphone mode" id="microphone-mode">
        <SettingsRow icon={<Mic size={16} />} title={<ModeTitle name={mode} selected={!state.scanFailed} active={!cableSelected || cableReady} />}
          description={state.message || "Use the Windows installer to manage audio components."}
          issue={!state.scanFailed && cableIssue}>
          {openDevices}
        </SettingsRow>
        <ReportPreference />
      </SettingsCard>
    );
  }

  // A busy output can be retried directly once the other app lets go.
  const incompleteCable = state.cableInstalled && !state.cableReady && !state.cableOpenFailed;
  const missingCable = cableSelected && !state.cableInstalled && !state.restart;
  const cableDescription = !cableSelected && state.cableRestart ? "Restart Windows to finish setup. You can keep using Direct until then."
    : cableSelected ? cableStatus?.message
    : "Try this if your app can’t hear Direct. Switching restores your original mic.";

  return (
    <SettingsCard title="Microphone mode" id="microphone-mode">
      {manual && <SettingsRow icon={<Speaker size={16} />} title={<ModeTitle name="Manual output" selected />}
        description="Switching modes replaces your saved output.">
        {openDevices}
      </SettingsRow>}
      <div className="micModeGroup" role="group" aria-label="Direct">
        <SettingsRow icon={<Mic size={16} />} title={<ModeTitle name="Direct" selected={directSelected} />} description={directDescription(state, directSelected)}>
          {directSelected ? openDevices : <Action route={route} name="UseDirect">Switch to Direct</Action>}
        </SettingsRow>
        {!cable && (state.endpointId || state.otherUser || state.armed) &&
          <SettingsRow title="Direct recovery"
            description={route.busy === "Repair" ? "Checking compatibility. Windows audio may restart several times."
              : state.endpointId ? "Repair tests compatibility again. Restore removes Direct for all apps."
              : "Restore removes Direct for all apps."}>
            {state.endpointId && <Action route={route} name="Repair">Repair</Action>}
            <Action route={route} name="Recover"><RotateCcw size={14} /> Restore original mic</Action>
          </SettingsRow>}
        {route.effectsChoice && <EffectsChoice route={route} />}
        <ReportPreference />
      </div>
      <div className="micModeGroup" role="group" aria-label="VB-CABLE">
        <SettingsRow icon={<ArrowRightLeft size={16} />} title={<ModeTitle name="VB-CABLE" selected={cableSelected} active={cableReady} />}
          description={!cableIssue && cableDescription} issue={cableIssue}>
          {cableSelected && !missingCable ? openDevices :
            <Action route={route} name="InstallCable" disabled={incompleteCable}>
              {state.cableInstalled ? "Switch to VB-CABLE" :
                <><Download size={14} /> {cableSelected ? "Reinstall VB-CABLE" : "Install and switch"}</>}
            </Action>}
        </SettingsRow>
        {state.cableInstalled &&
          <SettingsRow title="VB-CABLE driver"
            description={directSelected
              ? "Removes the driver for all Windows users."
              : "Removes the driver for all Windows users and switches SoundDeck to Direct."}>
            <Action route={route} name="RemoveCable"><Trash2 size={14} /> Uninstall VB-CABLE</Action>
          </SettingsRow>}
        {incompleteCable && !cableSelected && !state.restart && !state.cableRestart &&
          <SettingsNotice tone="warning" icon={<AlertCircle size={16} />}>
            {state.cableAmbiguous
              ? "Give the VB-CABLE playback devices different names in Windows Sound settings, then refresh devices."
              : "Enable CABLE Input and CABLE Output in Windows Sound settings, then refresh devices."}
          </SettingsNotice>}
      </div>
      {!route.effectsChoice && <Result route={route} />}
    </SettingsCard>
  );
}
