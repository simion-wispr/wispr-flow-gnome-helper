// SPDX-License-Identifier: GPL-2.0-or-later
// Lets Wispr Flow paste on GNOME Wayland, where apps can't send keys to other windows.
// gnome-42/ has the same code for GNOME 40 to 44.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const PATH = '/ai/wispr/Flow/Paste';
// The copy from extensions.gnome.org runs beside Flow's own, so it takes another name and path.
const STORE_UUID = 'wispr-flow-helper@wispr.ai';
const STORE_PATH = '/ai/wispr/Flow/StoreHelper';
const VERSION = 2;
const HELPER = 'wispr-flow-helper';
const XML = `<node>
  <interface name="ai.wispr.Flow.Paste">
    <method name="SetClipboard">
      <arg type="s" direction="in" name="text"/>
      <arg type="b" direction="out" name="set"/>
    </method>
    <method name="SendChord">
      <arg type="s" direction="in" name="chord"/>
      <arg type="b" direction="out" name="sent"/>
    </method>
    <method name="Copy">
      <arg type="s" direction="out" name="text"/>
    </method>
    <method name="FocusedWindow">
      <arg type="s" direction="out" name="wm_class"/>
      <arg type="s" direction="out" name="app_id"/>
      <arg type="i" direction="out" name="pid"/>
    </method>
    <property name="Version" type="u" access="read"/>
  </interface>
</node>`;
// Must match CHORDS in the helper's shell_paste.rs.
const CHORDS = {
    'ctrl+v': [Clutter.KEY_Control_L, Clutter.KEY_v],
    'ctrl+shift+v': [Clutter.KEY_Control_L, Clutter.KEY_Shift_L, Clutter.KEY_v],
    'shift+insert': [Clutter.KEY_Shift_L, Clutter.KEY_Insert],
    'return': [Clutter.KEY_Return],
    'shift+return': [Clutter.KEY_Shift_L, Clutter.KEY_Return],
    'ctrl+return': [Clutter.KEY_Control_L, Clutter.KEY_Return],
    'tab': [Clutter.KEY_Tab],
    'backspace': [Clutter.KEY_BackSpace],
    'up': [Clutter.KEY_Up],
    'left': [Clutter.KEY_Left],
    'ctrl+z': [Clutter.KEY_Control_L, Clutter.KEY_z],
    'ctrl+a': [Clutter.KEY_Control_L, Clutter.KEY_a],
    'ctrl+c': [Clutter.KEY_Control_L, Clutter.KEY_c],
    'caps_lock': [Clutter.KEY_Caps_Lock],
    'super+shift+up': [Clutter.KEY_Super_L, Clutter.KEY_Shift_L, Clutter.KEY_Up],
    'ctrl+shift+home': [Clutter.KEY_Control_L, Clutter.KEY_Shift_L, Clutter.KEY_Home],
};
const PASTE_CHORDS = new Set(['ctrl+v', 'ctrl+shift+v', 'shift+insert']);
const PASTE_WITHIN_US = 10 * GLib.USEC_PER_SEC;
// Modifiers still held from the user's shortcut would turn Ctrl+V into something else.
const RELEASE = [Clutter.KEY_Alt_L, Clutter.KEY_Alt_R, Clutter.KEY_Super_L, Clutter.KEY_Super_R, Clutter.KEY_Shift_L,
    Clutter.KEY_Shift_R];
const COPY_WAIT_MS = 250;
// Mutter drops key events sent too close together, which can leave a key stuck down.
const KEY_GAP_MS = 15;
const NOTHING_SELECTED = '⁣wispr-flow-nothing-selected⁣';

function executableName(pid) {
    try {
        return GLib.path_get_basename(GLib.file_read_link(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, '');
    } catch {
        return null;
    }
}

function clipboardText(done) {
    St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_clipboard, text) => done(text));
}

function virtualKeyboard() {
    // Clutter.get_default_backend() is gone in GNOME 51.
    const backend = global.stage.get_context?.().get_backend() ?? Clutter.get_default_backend();
    return backend.get_default_seat().create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
}

class Paste {
    constructor(path) {
        this._armed = null;
        this._keyboard = virtualKeyboard();
        this._down = new Set();
        this._steps = [];
        this._timer = 0;
        this._copies = new Map();
        this._object = Gio.DBusExportedObject.wrapJSObject(XML, this);
        this._object.export(Gio.DBus.session, path);
    }

    get Version() {
        return VERSION;
    }

    SetClipboardAsync([text], invocation) {
        this._authorized(invocation, reply => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
            this._armed = {sender: invocation.get_sender(), text, at: GLib.get_monotonic_time()};
            reply(new GLib.Variant('(b)', [true]));
        });
    }

    SendChordAsync([chord], invocation) {
        this._authorized(invocation, reply => this._send(chord, invocation.get_sender(), sent => reply(new GLib.Variant('(b)', [sent]))));
    }

    // Copies the selection. A marker on the clipboard tells "nothing selected" apart, and the old text comes back then.
    CopyAsync(_params, invocation) {
        this._authorized(invocation, reply => {
            const clipboard = St.Clipboard.get_default();
            clipboardText(kept => {
                if (kept !== null)
                    clipboard.set_text(St.ClipboardType.CLIPBOARD, NOTHING_SELECTED);
                const answer = copied => {
                    const nothing = copied === null || copied === NOTHING_SELECTED;
                    if (nothing && kept !== null)
                        clipboard.set_text(St.ClipboardType.CLIPBOARD, kept);
                    reply(new GLib.Variant('(s)', [nothing ? '' : copied]));
                };
                this._press(CHORDS['ctrl+c'], sent => {
                    if (!sent) {
                        answer(null);
                        return;
                    }
                    const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, COPY_WAIT_MS, () => {
                        this._copies.delete(id);
                        clipboardText(answer);
                        return GLib.SOURCE_REMOVE;
                    });
                    this._copies.set(id, () => answer(null));
                });
            });
        });
    }

    FocusedWindowAsync(_params, invocation) {
        this._authorized(invocation, reply => {
            const window = global.display.focus_window;
            const info = window
                ? [window.get_wm_class() || '', window.get_gtk_application_id() || window.get_sandboxed_app_id() || '', window.get_pid()]
                : ['', '', 0];
            reply(new GLib.Variant('(ssi)', info));
        });
    }

    _send(chord, sender, done) {
        const keys = CHORDS[chord];
        if (!keys) {
            done(false);
            return;
        }
        if (PASTE_CHORDS.has(chord)) {
            const armed = this._armed;
            this._armed = null;
            const fresh = armed && armed.sender === sender && GLib.get_monotonic_time() - armed.at <= PASTE_WITHIN_US;
            if (!fresh || !global.display.focus_window) {
                done(false);
                return;
            }
            // Terminals paste Shift+Insert from the primary selection.
            if (chord === 'shift+insert')
                St.Clipboard.get_default().set_text(St.ClipboardType.PRIMARY, armed.text);
        }
        this._press(keys, done);
    }

    _press(keys, done) {
        const held = RELEASE.filter(key => !keys.includes(key));
        this._steps.push(
            () => held.forEach(key => this._edge(key, Clutter.KeyState.RELEASED)),
            ...keys.map(key => () => this._edge(key, Clutter.KeyState.PRESSED)),
            ...[...keys].reverse().map(key => () => this._edge(key, Clutter.KeyState.RELEASED)),
            () => done(this._keyboard !== null));
        this._timer ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, KEY_GAP_MS, () => this._next());
    }

    _next() {
        const step = this._steps.shift();
        if (!step) {
            this._timer = 0;
            return GLib.SOURCE_REMOVE;
        }
        try {
            step();
        } catch (error) {
            console.error(`Wispr Flow: ${error.message}`);
        }
        return GLib.SOURCE_CONTINUE;
    }

    _edge(keyval, state) {
        if (!this._keyboard)
            return;
        if (state === Clutter.KeyState.PRESSED)
            this._down.add(keyval);
        else
            this._down.delete(keyval);
        this._keyboard.notify_keyval(GLib.get_monotonic_time(), keyval, state);
    }


    _authorized(invocation, action) {
        const deny = message => invocation.return_dbus_error('ai.wispr.Flow.Paste.Denied', message);
        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetConnectionUnixProcessID', new GLib.Variant('(s)', [invocation.get_sender()]), new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, 2000, null, (connection, result) => {
                let pid = null;
                try {
                    [pid] = connection.call_finish(result).deepUnpack();
                } catch {}
                if (executableName(pid) !== HELPER) {
                    deny('Only Wispr Flow may call this');
                    return;
                }
                // disable() ran while the caller was being checked.
                if (!this._object) {
                    deny('The extension is disabled');
                    return;
                }
                try {
                    action(value => invocation.return_value(value));
                } catch (error) {
                    console.error(`Wispr Flow: ${error.message}`);
                    invocation.return_dbus_error('ai.wispr.Flow.Paste.Failed', error.message);
                }
            });
    }

    destroy() {
        this._object.unexport();
        this._object = null;
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._copies.forEach((answer, id) => {
            GLib.source_remove(id);
            answer();
        });
        this._copies.clear();
        [...this._down].forEach(key => this._edge(key, Clutter.KeyState.RELEASED));
        // If one of the releases above is lost, disposing the device still makes mutter release the key.
        this._keyboard.run_dispose();
        this._keyboard = null;
        // The queued steps now only answer their callers with false.
        this._steps.splice(0).forEach(step => step());
        this._armed = null;
    }
}

export default class WisprFlowExtension extends Extension {
    enable() {
        this._paste = new Paste(this.metadata.uuid === STORE_UUID ? STORE_PATH : PATH);
    }

    disable() {
        this._paste.destroy();
        this._paste = null;
    }
}
