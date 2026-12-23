// sounds.js - start/stop/error cues through Mutter's sound player (libcanberra thread pool).
// Gated by the extension's 'sounds' setting; Meta.SoundPlayer itself honours
// org.gnome.desktop.sound event-sounds. Fire-and-forget: never blocks the compositor.
import Gio from 'gi://Gio';

const CUES = Object.freeze({
    start: 'Murmur started listening',
    stop: 'Murmur stopped listening',
    error: 'Murmur error',
});

export class Sounds {
    /**
     * @param {string} extensionPath directory holding sounds/{start,stop,error}.wav
     * @param {import('gi://Gio').Settings} settings extension settings ('sounds' key)
     */
    constructor(extensionPath, settings) {
        this._dir = `${extensionPath}/sounds`;
        this._settings = settings;
        this._files = new Map();
        this._cancellable = new Gio.Cancellable();
    }

    /** @param {'start'|'stop'|'error'} name the cue */
    play(name) {
        if (!CUES[name] || !this._cancellable || !this._settings?.get_boolean('sounds'))
            return;
        try {
            let file = this._files.get(name);
            if (!file) {
                file = Gio.File.new_for_path(`${this._dir}/${name}.wav`);
                this._files.set(name, file);
            }
            global.display.get_sound_player().play_from_file(file, CUES[name], this._cancellable);
        } catch (e) {
            console.warn(`murmur: sound ${name}: ${e.message}`);
        }
    }

    destroy() {
        this._cancellable?.cancel(); // stops a cue that is still playing
        this._cancellable = null;
        this._settings = null;
        this._files.clear();
    }
}
