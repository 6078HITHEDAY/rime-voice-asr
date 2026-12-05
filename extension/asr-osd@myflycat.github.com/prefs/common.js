import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

export const SECRET_ATTRS = {service: 'deepseek-asr', account: 'api-key'};
export const SECRET_LABEL = 'DeepSeek ASR API Key';
export const RUNDIR = '/dev/shm/asr-voice';

export function getConfigDir() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'deepseek-asr']);
}

export function getHelperPath() {
    return GLib.build_filenamev([GLib.get_home_dir(), '.local/bin/asr-voice']);
}

export function readConfig(name, fallback) {
    const path = GLib.build_filenamev([getConfigDir(), name]);
    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
        return fallback;
    try {
        return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    } catch (_e) {
        return fallback;
    }
}

export function writeConfig(name, contents) {
    const dir = getConfigDir();
    GLib.mkdir_with_parents(dir, 0o700);
    GLib.file_set_contents(GLib.build_filenamev([dir, name]), String(contents));
}

export function writeRuntime(name, contents) {
    try {
        GLib.mkdir_with_parents(RUNDIR, 0o700);
        GLib.file_set_contents(GLib.build_filenamev([RUNDIR, name]), String(contents));
    } catch (_e) {
        // 运行时目录不可写时忽略，配置目录仍会生效
    }
}

export function hasFallbackFileKey() {
    const path = GLib.build_filenamev([getConfigDir(), 'config']);
    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
        return false;
    try {
        const text = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
        for (const raw of text.split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith('#') || !line.includes('='))
                continue;
            const idx = line.indexOf('=');
            const k = line.slice(0, idx).trim();
            const v = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
            if ((k === 'DEEPSEEK_API_KEY' || k === 'api_key') && v && v !== '***')
                return true;
        }
    } catch (_e) {
        return false;
    }
    return false;
}

export function copyText(window, text, message = '已复制到剪贴板') {
    const cb = window.get_display()?.get_clipboard();
    if (cb) {
        cb.set(String(text || ''));
        window.add_toast(new Adw.Toast({title: message}));
    }
}

export function createTracker(window) {
    const sources = new Set();
    const procs = new Set();
    const cancellables = new Set();
    const closeHandlers = [];
    let closed = false;

    window.connect('close-request', () => {
        closed = true;
        for (const fn of closeHandlers)
            fn();
        for (const c of cancellables)
            c.cancel();
        cancellables.clear();
        for (const p of procs)
            p.force_exit();
        procs.clear();
        for (const id of sources)
            GLib.Source.remove(id);
        sources.clear();
        window._settings = null;
        return false;
    });

    return {
        isClosed: () => closed,
        onClose(fn) { closeHandlers.push(fn); },
        trackCancellable(c) { cancellables.add(c); return c; },
        addTimeout(ms, cb) {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                const keep = cb();
                if (!keep)
                    sources.delete(id);
                return keep;
            });
            sources.add(id);
            return id;
        },
        removeSource(id) {
            if (id) {
                sources.delete(id);
                GLib.Source.remove(id);
            }
        },
        trackProc(p) { procs.add(p); return p; },
        untrackProc(p) { procs.delete(p); },
    };
}

export function runHelper(args, stdinText, tracker, cancellable, onDone) {
    const helper = getHelperPath();
    if (!GLib.file_test(helper, GLib.FileTest.IS_EXECUTABLE)) {
        onDone(new Error('找不到可执行文件 ' + helper), null);
        return null;
    }
    const flags = (stdinText !== null ? Gio.SubprocessFlags.STDIN_PIPE : 0) |
        Gio.SubprocessFlags.STDOUT_PIPE |
        Gio.SubprocessFlags.STDERR_PIPE;
    const proc = Gio.Subprocess.new([helper, ...args], flags);
    tracker.trackProc(proc);
    proc.communicate_utf8_async(stdinText, cancellable, (p, res) => {
        tracker.untrackProc(p);
        if (cancellable.is_cancelled() || tracker.isClosed())
            return;
        try {
            const [, stdout, stderr] = p.communicate_utf8_finish(res);
            onDone(null, {ok: p.get_successful(), stdout: stdout || '', stderr: stderr || ''});
        } catch (e) {
            if (!cancellable.is_cancelled())
                onDone(e, null);
        }
    });
    return proc;
}

export function isCancelledError(cancellable, e) {
    return cancellable.is_cancelled() ||
        (typeof e?.matches === 'function' && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
}

export function makeSpinRow(title, subtitle, lower, upper, step) {
    const props = {
        title,
        digits: step < 1 ? 2 : 0,
        adjustment: new Gtk.Adjustment({
            lower,
            upper,
            step_increment: step,
            page_increment: step * 5,
        }),
    };
    if (subtitle)
        props.subtitle = subtitle;
    return new Adw.SpinRow(props);
}
