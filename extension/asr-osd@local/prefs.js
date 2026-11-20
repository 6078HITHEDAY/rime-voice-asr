// asr-osd@local 的偏好设置（GNOME 扩展管理器 → 齿轮图标打开）
// 所有参数即时生效，不需要注销重登

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class AsrOsdPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage();

        // ---- 总开关 ----
        const mainGroup = new Adw.PreferencesGroup({
            title: '语音输入',
            description: '停用本扩展或在下面关闭，按 F9 都不会再录音，F9 会透传给当前应用。',
        });
        const voiceRow = new Adw.SwitchRow({
            title: 'F9 语音输入',
            subtitle: '按住 F9 说话，松开上屏',
        });
        settings.bind('voice-enabled', voiceRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        mainGroup.add(voiceRow);
        page.add(mainGroup);

        // ---- 波形 ----
        const waveGroup = new Adw.PreferencesGroup({
            title: '波形',
            description: '改完立刻见效。柱子高度以中心线上下对称。',
        });

        const spin = (key, title, subtitle, lower, upper, step) => {
            const row = new Adw.SpinRow({
                title,
                subtitle,
                digits: step < 1 ? 2 : 0,
                adjustment: new Gtk.Adjustment({
                    lower,
                    upper,
                    step_increment: step,
                    page_increment: step * 5,
                }),
            });
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            waveGroup.add(row);
            return row;
        };

        spin('height', '高度', '波形的总高度（像素），越大波动越夸张', 16, 60, 2);
        spin('divisor', '灵敏度', '映射跨度（dB），越小越敏感', 12, 80, 2);
        spin('offset', '映射下限', '该电平以下算静音起点（dBFS）', 20, 90, 2);
        spin('gate', '噪声门', '低于该电平直接当静音（dBFS）', -90, -10, 1);
        spin('attack', '起音平滑', '越大上升越快（0.05~1）', 0.05, 1.0, 0.05);
        spin('release', '落音平滑', '越小回落越慢（0.05~1）', 0.05, 1.0, 0.05);

        page.add(waveGroup);
        window.add(page);

        window._settings = settings;   // 防止被 GC
    }
}
