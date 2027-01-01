// Each registration owns a private connection. Closing it also cancels an
// outstanding permission dialog and drops the old session on the portal.
const destination = "org.freedesktop.portal.Desktop";
const path = "/org/freedesktop/portal/desktop";
const shortcuts = "org.freedesktop.portal.GlobalShortcuts";

function openPortal({ onChange, onKey, onLoss, onClosed },
  bus = require("dbus-native").sessionBus({ plainValues: true, timeout: 5000 })) {
  // The frontend survives a backend crash, sometimes without closing
  // sessions. A sandbox may only see the frontend.
  const desktop = process.env.XDG_CURRENT_DESKTOP?.toLowerCase().split(":").find((name) => ["kde", "gnome", "hyprland"].includes(name));
  const backend = desktop && !process.env.FLATPAK_ID && `org.freedesktop.impl.portal.desktop.${desktop}`;
  let session;
  let owner;
  let pending;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    pending?.reject(new Error("Shortcut session closed"));
    void bus.close();
  }

  function lost() {
    if (closed) return;
    close();
    onLoss();
  }

  bus.connection.on("error", lost);
  bus.connection.on("close", lost);
  bus.connection.on("message", (message) => {
    if (closed || message.type !== 4) return;
    const [first, second] = message.body || [];
    if (message.sender === "org.freedesktop.DBus" && message.member === "NameOwnerChanged") {
      if ((first === destination && owner && second === owner) || (first === backend && second)) lost();
      return;
    }
    if (!owner || message.sender !== owner) return;
    if (message.interface === "org.freedesktop.portal.Request" && message.member === "Response" && message.path === pending?.path) {
      if (first === 0) pending.resolve(second);
      else pending.reject(new Error("Shortcut request declined", { cause: "portal-denied" }));
    } else if (session && message.interface === "org.freedesktop.portal.Session" && message.path === session && message.member === "Closed") {
      onClosed();
    } else if (session && message.interface === shortcuts && first === session) {
      if (message.member === "ShortcutsChanged") onChange(second);
      if (message.member === "Activated" || message.member === "Deactivated") onKey(second, message.member === "Activated");
    }
  });

  // Subscribe before sending. A portal may emit Response before the method
  // reply arrives. The handle_token makes its path predictable.
  function request(member, signature, args, options = {}) {
    const token = member.toLowerCase();
    const requestPath = `${path}/request/${bus.name.slice(1).replaceAll(".", "_")}/${token}`;
    let timeout;
    return new Promise((resolve, reject) => {
      // The D-Bus method reply only acknowledges submission. Consent is asynchronous.
      if (member === "CreateSession") timeout = setTimeout(() => reject(new Error("Shortcut request timed out")), 10000);
      pending = { path: requestPath, resolve, reject };
      const body = [...args, { ...options, handle_token: token }];
      bus.invoke({ destination, path, interface: shortcuts, member, signature, body }).catch(reject);
    }).finally(() => {
      clearTimeout(timeout);
      pending = null;
    });
  }

  return {
    close,
    async bind(bindings) {
      for (const name of [destination, backend].filter(Boolean)) {
        await bus.addMatch(`type='signal',sender='org.freedesktop.DBus',member='NameOwnerChanged',arg0='${name}'`);
      }
      // Flatpak already gives the connection its app ID. Unsandboxed
      // installations need a matching com.sounddeck.studio.desktop.
      if (!process.env.FLATPAK_ID) {
        try {
          await bus.invoke({ destination, path, interface: "org.freedesktop.host.portal.Registry",
            member: "Register", signature: "sa{sv}", body: ["com.sounddeck.studio", {}] });
        } catch (error) {
          // Older portals lack Registry. Never fall through to a different
          // host app's permissions if registration was explicitly rejected.
          if (!["org.freedesktop.DBus.Error.UnknownInterface", "org.freedesktop.DBus.Error.UnknownMethod"].includes(error.dbusName)) throw error;
        }
      }
      await bus.addMatch(`type='signal',sender='${destination}',interface='${shortcuts}'`);
      // Activate the portal even when no Registry call was needed.
      await bus.invoke({ destination, path, interface: "org.freedesktop.DBus.Properties",
        member: "Get", signature: "ss", body: [shortcuts, "version"] });
      owner = await bus.getNameOwner(destination);
      const created = await request("CreateSession", "a{sv}", [], { session_handle_token: "sounddeck" });
      session = created.session_handle;
      const entries = bindings.map(({ id, trigger, description }) => [id, {
        description, preferred_trigger: trigger
      }]);
      const result = await request("BindShortcuts", "oa(sa{sv})sa{sv}", [session, entries, ""]);
      return result.shortcuts;
    }
  };
}

module.exports = { openPortal };
