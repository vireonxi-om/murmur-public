// answer.js - the command-mode answer bubble (product-spec 4.2, INTERFACES Result.meta
// kind=answer: "show it, do NOT replace the selection").
//
// A small non-modal card under the capsule: the answer text (wrapped, scrolls when long),
// Copy and Insert below. It never takes the keyboard from the app (no modal grab: the side
// buttons keep working), so Escape is routed here by the trigger's Escape grab
// (Trigger.setEscapeHandler). It closes on Copy, Insert below, the close button, Escape, a
// side-button press or after DISMISS_MS without the pointer on it. The clipboard is touched
// only when the user picks Copy.
import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const DISMISS_MS = 20000;
const WIDTH = 340;
const GAP = 6;
const MARGIN = 8;

export class AnswerBubble {
    /**
     * @param {object} params
     * @param {Clutter.Actor} params.anchor the capsule (the bubble opens under its left edge)
     * @param {string} params.text the answer
     * @param {boolean} params.canInsert offer "Insert below" (not in terminals)
     * @param {(action: string) => void} params.onAction 'copy' | 'insert' | 'close' |
     *   'escape' | 'timeout' (called once; the bubble is destroyed right after)
     * @param {number} [params.dismissMs] test seam
     */
    constructor({anchor, text, canInsert, onAction, dismissMs = DISMISS_MS}) {
        this.text = text;
        this._onAction = onAction;
        this._dismissMs = dismissMs;
        this._timer = 0;
        this._closed = false;

        this.actor = new St.BoxLayout({
            style_class: 'murmur-answer',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            track_hover: true,
            width: WIDTH,
            accessible_role: Atk.Role.ALERT,
            accessible_name: `Murmur answer: ${text}`,
        });

        const header = new St.BoxLayout({style_class: 'murmur-answer-header', x_expand: true});
        header.add_child(new St.Label({
            text: 'Answer', style_class: 'murmur-answer-title', x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        // can_focus false: a click must not move the keyboard focus from the app into the Shell
        this._closeButton = new St.Button({
            style_class: 'murmur-answer-close', label: '✕', can_focus: false,
            accessible_name: 'Close the answer', y_align: Clutter.ActorAlign.CENTER,
        });
        this._closeButton.connect('clicked', () => this._finish('close'));
        header.add_child(this._closeButton);
        this.actor.add_child(header);

        const body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this.label = new St.Label({text, style_class: 'murmur-answer-text', x_expand: true});
        const ct = this.label.clutter_text;
        ct.line_wrap = true;
        ct.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        ct.ellipsize = Pango.EllipsizeMode.NONE;
        body.add_child(this.label);
        this._scroll = new St.ScrollView({
            style_class: 'murmur-answer-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: body,
        });
        this.actor.add_child(this._scroll);

        const buttons = new St.BoxLayout({style_class: 'murmur-answer-buttons', x_align: Clutter.ActorAlign.END});
        this.copyButton = this._button('Copy', 'copy', 'Copy the answer to the clipboard');
        buttons.add_child(this.copyButton);
        this.insertButton = null;
        if (canInsert) {
            this.insertButton = this._button('Insert below', 'insert', 'Insert the answer below the selection');
            buttons.add_child(this.insertButton);
        }
        this.actor.add_child(buttons);

        this.actor.connect('notify::hover', () => this._armTimer());
        this.actor.opacity = 0;
        Main.layoutManager.addTopChrome(this.actor);
        this._place(anchor);
        this.actor.ease({opacity: 255, duration: 120, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._armTimer();
    }

    get closed() {
        return this._closed;
    }

    _button(text, action, a11y) {
        const b = new St.Button({
            style_class: 'murmur-answer-button', label: text, can_focus: false,
            accessible_name: a11y, x_align: Clutter.ActorAlign.END,
        });
        b.connect('clicked', () => this._finish(action));
        return b;
    }

    _place(anchor) {
        const monitor = Main.layoutManager.primaryMonitor;
        let x = monitor ? monitor.x + MARGIN : 0;
        let y = Main.panel.height + GAP;
        try {
            const [ax, ay] = anchor.get_transformed_position();
            const [, ah] = anchor.get_transformed_size();
            x = Math.round(ax);
            y = Math.round(ay + ah + GAP);
        } catch {
            // anchor not mapped: top-left of the primary monitor
        }
        if (monitor)
            x = Math.max(monitor.x + MARGIN, Math.min(x, monitor.x + monitor.width - WIDTH - MARGIN));
        this.actor.set_position(x, y);
    }

    _armTimer() {
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (this._closed || this.actor.hover)
            return; // the user is reading it: wait until the pointer leaves
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._dismissMs, () => {
            this._timer = 0;
            this._finish('timeout');
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Close because of something outside the bubble (Escape, a side-button press, disable). */
    close(action = 'close') {
        this._finish(action);
    }

    _finish(action) {
        if (this._closed)
            return;
        this.destroy();
        try {
            this._onAction?.(action);
        } catch (e) {
            logError(e, 'murmur: answer action');
        }
    }

    destroy() {
        if (this._closed)
            return;
        this._closed = true;
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        Main.layoutManager.removeChrome(this.actor);
        this.actor.destroy();
    }
}
