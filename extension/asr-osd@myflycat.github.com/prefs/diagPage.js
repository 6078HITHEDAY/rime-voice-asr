import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {copyText, readConfig, runHelper, writeConfig} from './common.js';

export function buildHistoryDiagPage(_settings, window, tracker) {
    const page = new Adw.PreferencesPage({
        title: '记录与诊断',
        icon_name: 'utilities-system-monitor-symbolic',
    });
    const cancellable = tracker.trackCancellable(new Gio.Cancellable());

    // ---- 最近识别记录 ----
    const histGroup = new Adw.PreferencesGroup({
        title: '最近识别记录',
    });
    const refreshHistBtn = new Gtk.Button({label: '刷新', valign: Gtk.Align.CENTER});
    const clearHistBtn = new Gtk.Button({label: '清空', valign: Gtk.Align.CENTER, css_classes: ['destructive-action']});
    const histActions = new Gtk.Box({spacing: 8, valign: Gtk.Align.CENTER});
    histActions.append(refreshHistBtn);
    histActions.append(clearHistBtn);
    histGroup.set_header_suffix(histActions);

    const histSwitch = new Adw.SwitchRow({
        title: '记录本次会话识别结果',
        active: readConfig('history_enabled', '1').trim() !== '0',
    });
    histSwitch.connect('notify::active', () => {
        try {
            writeConfig('history_enabled', histSwitch.active ? '1' : '0');
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });
    histGroup.add(histSwitch);

    const histListBox = new Gtk.ListBox({
        selection_mode: Gtk.SelectionMode.NONE,
        css_classes: ['boxed-list'],
        margin_top: 12,
    });
    histGroup.add(histListBox);

    const histRows = [];
    function renderHistory(items) {
        for (const r of histRows)
            histListBox.remove(r);
        histRows.length = 0;

        if (!items.length) {
            const emptyRow = new Adw.ActionRow({
                title: '暂无识别记录',
            });
            histRows.push(emptyRow);
            histListBox.append(emptyRow);
            return;
        }
        for (const item of items) {
            const parts = [item.time || '', `${item.chars || 0} 字`];
            if (item.duration_ms)
                parts.push(`${(item.duration_ms / 1000).toFixed(1)}s 音频`);
            if (item.polished && item.raw_text)
                parts.push(`原文：${item.raw_text}`);
            const row = new Adw.ActionRow({
                title: item.text || '',
                subtitle: parts.filter(Boolean).join(' · '),
            });
            const copyBtn = new Gtk.Button({
                icon_name: 'edit-copy-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: '复制结果',
            });
            copyBtn.connect('clicked', () => copyText(window, item.text));
            row.add_suffix(copyBtn);
            histRows.push(row);
            histListBox.append(row);
        }
    }

    function loadHistory() {
        runHelper(['history'], null, tracker, cancellable, (_err, res) => {
            if (!res?.ok) {
                renderHistory([]);
                return;
            }
            try {
                renderHistory(JSON.parse(res.stdout));
            } catch (_e) {
                renderHistory([]);
            }
        });
    }

    refreshHistBtn.connect('clicked', loadHistory);
    clearHistBtn.connect('clicked', () => {
        runHelper(['history', '--clear'], null, tracker, cancellable, (_err, res) => {
            if (res?.ok) {
                renderHistory([]);
                window.add_toast(new Adw.Toast({title: '已清空本次会话识别记录'}));
            }
        });
    });
    page.add(histGroup);

    // ---- 用量统计与环境自检 ----
    const diagGroup = new Adw.PreferencesGroup({
        title: '用量统计与环境自检',
    });
    const runCheckBtn = new Gtk.Button({label: '运行环境检查', valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
    diagGroup.set_header_suffix(runCheckBtn);

    const statsRow = new Adw.ActionRow({
        title: '识别用量统计',
        subtitle: '正在读取…',
    });
    diagGroup.add(statsRow);

    const diagListBox = new Gtk.ListBox({
        selection_mode: Gtk.SelectionMode.NONE,
        css_classes: ['boxed-list'],
        margin_top: 12,
        visible: false,
    });
    diagGroup.add(diagListBox);

    const checkRows = [];
    function renderCheck(report) {
        for (const r of checkRows)
            diagListBox.remove(r);
        checkRows.length = 0;

        const keyLabels = {
            keyring: '系统密钥环（GNOME Keyring）',
            config: '本地配置文件',
            env: '环境变量 DEEPSEEK_API_KEY',
            none: '未配置',
        };
        const items = [
            ['录音组件（PipeWire pw-cat）', report.pw_cat ? '正常' : '未找到 pw-cat（请安装 pipewire-utils）'],
            ['API Key 来源', keyLabels[report.key_source] || '未知'],
            ['密钥环工具（secret-tool）', report.secret_tool ? '可用' : '未找到 secret-tool（请安装 libsecret）'],
            ['Rime Lua 处理器与补丁', report.rime_lua_installed
                ? `已安装（已打补丁方案：${(report.rime_patched_schemas || []).join(', ') || '无'}）`
                : '未安装，请运行 install.sh'],
            ['IBus Rime 进程', report.rime_running ? '运行中' : '未检测到活跃 ibus-engine-rime 进程'],
            ['个人词库与万象索引', `${report.vocabulary_count || 0} 条个人词 · 外部专词 ${(report.lexicon?.enabled_terms) || 0} 条`],
            ['场景自适应学习', report.adaptive?.adaptive_enabled
                ? `已开启（${report.adaptive.rime_learn_enabled ? '含 Rime 学习' : '仅场景加权'} · 个人词 ${report.adaptive.active_user_terms || 0} 条）`
                : '未开启（默认关闭）'],
        ];
        for (const [title, subtitle] of items) {
            const row = new Adw.ActionRow({title, subtitle});
            checkRows.push(row);
            diagListBox.append(row);
        }
        diagListBox.visible = checkRows.length > 0;
    }

    function loadStatsAndCheck() {
        runHelper(['stats'], null, tracker, cancellable, (_err, res) => {
            if (res?.ok) {
                try {
                    const s = JSON.parse(res.stdout);
                    const todayMin = (s.today_ms / 60000).toFixed(1);
                    const totalMin = (s.total_ms / 60000).toFixed(1);
                    statsRow.subtitle = `今日 ${s.today_count} 次（${todayMin} 分钟）· 累计 ${s.total_count} 次（${totalMin} 分钟，约 ¥${s.estimated_cost_rmb}）`;
                } catch (_e) {
                    statsRow.subtitle = '统计读取失败';
                }
            } else {
                statsRow.subtitle = '暂无统计数据';
            }
        });
        runHelper(['check', '--json'], null, tracker, cancellable, (_err, res) => {
            if (res?.ok) {
                try {
                    renderCheck(JSON.parse(res.stdout));
                } catch (_e) {}
            }
        });
    }

    runCheckBtn.connect('clicked', () => {
        runCheckBtn.sensitive = false;
        runCheckBtn.label = '检查中…';
        runHelper(['check', '--json'], null, tracker, cancellable, (_err, res) => {
            runCheckBtn.sensitive = true;
            runCheckBtn.label = '运行环境检查';
            if (res?.ok) {
                try {
                    renderCheck(JSON.parse(res.stdout));
                    window.add_toast(new Adw.Toast({title: '环境自检完成'}));
                } catch (_e) {}
            }
        });
    });

    page.add(diagGroup);
    loadHistory();
    loadStatsAndCheck();
    return page;
}
