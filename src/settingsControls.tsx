import type React from "react";

export function SettingsCard({ id, title, description, children }: { id?: string; title: string; description?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="settingsCard" id={id}>
      <header className="settingsCardHeader">
        <h2>{title}</h2>
        {description && <p>{description}</p>}
      </header>
      {children}
    </section>
  );
}

export function SettingsRow({ icon, tone, title, description, issue, children, disabled }: {
  icon?: React.ReactNode;
  tone?: "danger";
  title: React.ReactNode;
  description?: React.ReactNode;
  issue?: React.ReactNode;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <div className={disabled ? "settingsRow disabled" : "settingsRow"}>
      {icon && <span className="settingsRowIcon" data-tone={tone}>{icon}</span>}
      <div className="settingsRowText">
        <strong>{title}</strong>
        {description && <small>{description}</small>}
        {issue && <span className="settingsRowIssue">{issue}</span>}
      </div>
      <div className="settingsRowControl">{children}</div>
    </div>
  );
}

export function SettingsNotice({ tone = "neutral", icon, title, children, action }: {
  tone?: "neutral" | "ready" | "warning";
  icon: React.ReactNode;
  title?: string;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="settingsNotice" data-tone={tone}>
      <span className="settingsNoticeIcon">{icon}</span>
      <div className="settingsNoticeText">
        {title && <strong>{title}</strong>}
        <span>{children}</span>
      </div>
      {action && <div className="settingsNoticeAction">{action}</div>}
    </div>
  );
}

export function Switch({ checked, disabled, label, title, onChange }: { checked: boolean; disabled?: boolean; label: string; title?: string; onChange: (checked: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={title}
      className="switch"
      data-state={checked ? "checked" : "unchecked"}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="switchThumb" />
    </button>
  );
}
