// asr-osd@myflycat.github.com 的偏好设置（Libadwaita 多页签界面）
// 严格遵守 GNOME 扩展规范：模块顶层不实例化 GI 对象，关闭窗口时释放全部定时器与子进程。

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {buildAppearancePage} from './prefs/appearancePage.js';
import {createTracker} from './prefs/common.js';
import {buildHistoryDiagPage} from './prefs/diagPage.js';
import {buildGeneralPage} from './prefs/generalPage.js';
import {buildTextPage} from './prefs/textPage.js';

export default class AsrOsdPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;   // 防止被 GC

        window.set_default_size(680, 740);
        window.search_enabled = true;

        const tracker = createTracker(window);

        window.add(buildGeneralPage(settings, window, tracker));
        window.add(buildAppearancePage(settings, window, tracker));
        window.add(buildTextPage(settings, window, tracker));
        window.add(buildHistoryDiagPage(settings, window, tracker));
    }
}
