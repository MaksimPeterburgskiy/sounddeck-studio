import { useEffect, useState, type ReactNode } from "react";
import { AlertCircle, ArrowRightLeft, ChevronDown, Copy, Download, FileText, Mic, Radio, RefreshCcw, RotateCcw, Send, Speaker, Trash2 } from "lucide-react";
import { SettingsCard, SettingsNotice, SettingsRow, Switch } from "./settingsControls";
import { endpointDisplayName } from "./lib/windowsAudio";
import type { AudioSettings, DirectMicStatus, DirectReport, WindowsAudioAction, WindowsAudioResult, WindowsAudioState } from "./types";

const placements = { EFX: "Endpoint (EFX)", GFX: "Legacy (GFX)", MFX: "Per mode (MFX)" };

export interface WindowsRoute {
  state: WindowsAudioState;
  manual: boolean;
  status: DirectMicStatus | null;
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
        {manual && <>Open Windows Settings → System → Sound and select this input. </>}
        Under <b>Audio enhancements</b> for <b>{mic?.label || "this microphone"}</b>, choose <b>Device Default Effects</b>.
        {" "}SoundDeck will retry automatically. Setup cancels after 90 seconds.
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
        <p>{status === "local" ? "Copy these details to share with support." :
          "Reports go to SoundDeck’s private GitHub tracker through Cloudflare, which sees your IP address."}
          {" "}No audio, names or serial numbers are included.</p>
        <pre>{report.text}</pre>
        <div className="settingsRowControl">
          {(status === "ready" || status === "failed") &&
            <button type="button" className="settingsButton" onClick={send} disabled={sending}>
              <Send size={14} /> {status === "failed" ? "Retry sending" : "Send report"}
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
      description="Share app and Windows versions, USB model codes, driver, audio format and setup results with SoundDeck’s private GitHub tracker. Cloudflare sees your IP address. No audio, names or serial numbers."
      issue={failed && "Couldn’t save this preference. Try again."}>
      <Switch label="Automatically report Direct setup failures" checked={enabled} disabled={saving} onChange={change} />
    </SettingsRow>
  );
}

function Result({ route, inDevices = false }: { route: WindowsRoute; inDevices?: boolean }) {
  const { state, notice, busy } = route;
  const message = [...new Set([
    notice?.message,
    state.message,
    state.restart && (state.restartMessage || "Restart Windows to finish changing audio devices.")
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
    ? "Another Windows account has set up Direct. Restore the original microphone in Settings before changing accounts."
    : endpointId && !selected ? "Your selected microphone is disconnected. SoundDeck will wait for the same device."
    : endpointId && !active && !pending ? "Waiting for the microphone effect. Apps may hear your original mic." : "");
  const title = otherUser ? "In use by another account"
    : issue ? "Check microphone"
    : !microphones.length ? "No microphone found"
    : !endpointId ? "Choose a microphone"
    : active ? "Direct microphone active" : "Waiting for a listener";
  const placeholder = state.scanFailed ? "Device list unavailable" : microphones.length ? "Select microphone" : "No inputs found";
  const hint = endpointId
    ? "Switching mics or quitting restores the original input, even if muted in SoundDeck."
    : "Windows will ask for administrator approval when you choose a mic.";
  const sendsOff = (!settings.micPassthrough || settings.micVirtualMuted || settings.micVirtualVolume === 0) &&
    (!settings.soundboardToVirtualMic || settings.soundboardVirtualMuted || settings.soundboardVirtualVolume === 0);
  return (
    <>
      <SettingsRow icon={<Mic size={16} />} title="Microphone" description={state.setupAvailable && !otherUser && microphones.length > 0 && hint}>
        <select className="settingsSelect windowsDevice directMicSelect" aria-label="Direct microphone" aria-busy={applying}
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
        <span role="status">Windows audio may restart several times. SoundDeck saves the first mode that works for this mic.</span>
      </SettingsNotice> : <SettingsNotice tone={issue ? "warning" : active ? "ready" : "neutral"}
        icon={issue ? <AlertCircle size={16} /> : <Radio size={16} />} title={title}
        action={canRetest ? <Action route={route} name="Repair"><RefreshCcw size={14} /> Check compatibility</Action> : refresh}>
        {issue || (selected ? <>Choose <b>{endpointDisplayName(microphones, selected)}</b> in your other apps.
          {sendsOff && " Both sends are off, so the mix is silent."}</>
          : !microphones.length ? "Connect a microphone, then refresh devices."
          : "Use the same input in your call app. Setup may briefly interrupt Windows audio.")}
      </SettingsNotice>}
      {!setupIssue && <Result route={route} inDevices />}
      <div className="directRouteHint">
        {!route.busy && selected && state.placement && <strong>Direct · {placements[state.placement]}</strong>}
        {state.placement === "MFX" ? "Raw or exclusive capture and disabled enhancements can bypass SoundDeck."
          : "Exclusive mode or disabled enhancements can bypass SoundDeck."} Use hardware mute for privacy.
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
    <SettingsRow icon={<Speaker size={16} />} title="Echo reference"
      description="Choose the speakers playing your call. SoundDeck listens to their output locally, including other apps, only to remove echo.">
      <select className="settingsSelect windowsDevice" aria-label="Echo reference" value={id}
        onChange={(event) => onChange({ directMicReferenceId: event.currentTarget.value })}>
        <option value="">{automatic ? `Automatic · ${automatic.label}` : "Default communications output"}</option>
        {id && !references.some((output) => output.id === id) && <option value={id}>Output disconnected or unsupported</option>}
        {references.map((output) => <option key={output.id} value={output.id}>{endpointDisplayName(references, output)}</option>)}
      </select>
    </SettingsRow>
  );
}

function ModeTitle({ name, selected }: { name: string; selected: boolean }) {
  return (
    <span className="micModeTitle">
      {name}
      {selected && <span className="settingsBadge" data-state="active">Selected</span>}
    </span>
  );
}

function directDescription(state: WindowsAudioState, selected: boolean) {
  if (!selected) {
    return state.cableInstalled
      ? "Use your regular microphone in calls. Switching keeps VB-CABLE installed."
      : "Send your mix through your regular microphone. No cable required.";
  }
  if (state.otherUser) return "Another Windows account has set up Direct on this computer.";
  const microphone = state.microphones.find(mic => mic.id === state.endpointId);
  if (microphone) return <>Select <b>{endpointDisplayName(state.microphones, microphone)}</b> in your call app.</>;
  if (state.endpointId) return "Your microphone is disconnected. Reconnect it or choose another in Devices.";
  return "Choose a microphone in Devices, then select that same mic in your call app.";
}

export function WindowsAudioSettings({ route }: { route: WindowsRoute }) {
  const { state, manual } = route;
  const cable = state.backend === "windows-vbcable";
  const directSelected = !manual && !cable;
  const cableSelected = !manual && cable;
  const openDevices = <button type="button" className="settingsButton" onClick={route.goToDevices}>Open Devices</button>;
  if (!state.setupAvailable) {
    const mode = manual ? "Manual output" : state.scanFailed ? "Checking audio devices…" : cable ? "VB-CABLE" : "Direct";
    return (
      <SettingsCard title="Microphone mode" id="microphone-mode">
        <SettingsRow icon={<Mic size={16} />} title={<ModeTitle name={mode} selected={!state.scanFailed} />}
          description={state.message || "Use the Windows installer to manage audio components."}>
          {openDevices}
        </SettingsRow>
        <ReportPreference />
      </SettingsCard>
    );
  }

  const incompleteCable = state.cableInstalled && !state.cableReady;
  const missingCable = cableSelected && !state.cableInstalled && !state.restart;
  const cableDescription = !cableSelected && state.cableRestart ? "Restart Windows to finish the VB-CABLE change. Direct can keep working."
    : missingCable ? "The driver is missing. Reinstall it or switch to Direct."
    : cableSelected ? "Select CABLE Output as the microphone in your call app."
    : "For apps that can’t hear Direct. Switching restores your original mic.";

  return (
    <SettingsCard title="Microphone mode" id="microphone-mode" description="Choose how apps receive your mix. SoundDeck remembers this choice across updates.">
      {manual && <SettingsRow icon={<Speaker size={16} />} title={<ModeTitle name="Manual output" selected />}
        description="Using your saved output. Choose a mode below to replace it.">
        {openDevices}
      </SettingsRow>}
      <div className="micModeGroup" role="group" aria-label="Direct">
        <SettingsRow icon={<Mic size={16} />} title={<ModeTitle name="Direct" selected={directSelected} />} description={directDescription(state, directSelected)}>
          {directSelected ? openDevices : <Action route={route} name="UseDirect">Switch to Direct</Action>}
        </SettingsRow>
        {!cable && (state.endpointId || state.otherUser || state.armed) &&
          <SettingsRow title="Direct recovery"
            description={route.busy === "Repair" ? "Checking compatibility. Windows audio may restart several times."
              : state.endpointId ? "Repair rechecks compatibility. Restore removes the effect for all apps."
              : "Restore your original microphone for all apps."}>
            {state.endpointId && <Action route={route} name="Repair">Repair</Action>}
            <Action route={route} name="Recover"><RotateCcw size={14} /> Restore original mic</Action>
          </SettingsRow>}
        {route.effectsChoice && <EffectsChoice route={route} />}
        <ReportPreference />
      </div>
      <div className="micModeGroup" role="group" aria-label="VB-CABLE">
        <SettingsRow icon={<ArrowRightLeft size={16} />} title={<ModeTitle name="VB-CABLE" selected={cableSelected} />} description={cableDescription}>
          {cableSelected && !missingCable ? openDevices :
            <Action route={route} name="InstallCable" disabled={incompleteCable}>
              {state.cableInstalled ? "Switch to VB-CABLE" :
                <><Download size={14} /> {cableSelected ? "Reinstall VB-CABLE" : "Install and switch"}</>}
            </Action>}
        </SettingsRow>
        {state.cableInstalled &&
          <SettingsRow title="VB-CABLE driver"
            description={directSelected
              ? "Uninstalling removes the driver for all Windows users. Direct stays selected."
              : "Uninstalling removes the driver for all Windows users and switches SoundDeck to Direct."}>
            <Action route={route} name="RemoveCable"><Trash2 size={14} /> Uninstall VB-CABLE</Action>
          </SettingsRow>}
        {incompleteCable && !state.restart && !state.cableRestart &&
          <SettingsNotice tone="warning" icon={<AlertCircle size={16} />}>
            Enable CABLE Input and CABLE Output in Windows Sound settings, then refresh Devices.
          </SettingsNotice>}
      </div>
      {!route.effectsChoice && <Result route={route} />}
    </SettingsCard>
  );
}
