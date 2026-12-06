import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {parseAliases} from '../theme.js';
import {
    getConfigDir,
    getHelperPath,
    readConfig,
    runHelper,
    writeConfig,
    writeRuntime,
} from './common.js';

export function buildTextPage(settings, window, tracker) {
    const page = new Adw.PreferencesPage({
        title: '文本与词库',
        icon_name: 'insert-text-symbolic',
    });
    const cancellable = tracker.trackCancellable(new Gio.Cancellable());

    // ---- AI 自动纠错组 ----
    const aiGroup = new Adw.PreferencesGroup({
        title: 'AI 自动纠错（DeepSeek Flash）',
    });
    const aiModes = ['off', 'light', 'polish'];
    const curAi = readConfig('ai_polish', 'light').trim();
    const aiRow = new Adw.ComboRow({
        title: '纠错模式',
        model: Gtk.StringList.new(['关闭', '轻度纠错（推荐）', '流畅润色']),
        selected: Math.max(0, aiModes.indexOf(aiModes.includes(curAi) ? curAi : 'light')),
    });
    aiRow.connect('notify::selected', () => {
        const chosen = aiModes[aiRow.selected] || 'light';
        try {
            writeConfig('ai_polish', chosen);
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });
    aiGroup.add(aiRow);

    const hintRow = new Adw.EntryRow({
        title: '风格补充提示（可选）',
        text: readConfig('ai_style_hint', '').trim(),
        show_apply_button: true,
    });
    const saveHint = () => {
        try {
            writeConfig('ai_style_hint', hintRow.text.replace(/[\r\n]+/g, ' ').trim());
            window.add_toast(new Adw.Toast({title: 'AI 风格提示已保存'}));
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    };
    hintRow.connect('apply', saveHint);
    hintRow.connect('entry-activated', saveHint);
    aiGroup.add(hintRow);
    page.add(aiGroup);

    // ---- 标点模式组 ----
    const puncGroup = new Adw.PreferencesGroup({title: '标点处理'});
    const modes = ['full', 'comma', 'none'];
    const modeRow = new Adw.ComboRow({
        title: '标点模式',
        model: Gtk.StringList.new(['完整标点', '仅保留逗号', '无标点']),
        selected: Math.max(0, modes.indexOf(readConfig('punctuation', 'full').trim())),
    });
    puncGroup.add(modeRow);
    page.add(puncGroup);

    // ---- 万象与外部专名词库组 ----
    const dictGroup = new Adw.PreferencesGroup({
        title: '万象与外部专名词库',
    });
    const syncBtn = new Gtk.Button({label: '同步万象词库', valign: Gtk.Align.CENTER});
    const importBtn = new Gtk.Button({label: '导入词典', valign: Gtk.Align.CENTER});
    const clearDictBtn = new Gtk.Button({label: '清空', valign: Gtk.Align.CENTER, css_classes: ['destructive-action']});
    const dictActions = new Gtk.Box({spacing: 8, valign: Gtk.Align.CENTER});
    dictActions.append(syncBtn);
    dictActions.append(importBtn);
    dictActions.append(clearDictBtn);
    dictGroup.set_header_suffix(dictActions);

    const mirrorRow = new Adw.EntryRow({
        title: '下载加速前缀（可选，如 https://ghproxy.net/）',
        text: readConfig('wanxiang_mirror', '').trim(),
        show_apply_button: true,
    });
    const saveMirror = () => {
        try {
            writeConfig('wanxiang_mirror', mirrorRow.text.trim());
            window.add_toast(new Adw.Toast({title: '下载镜像配置已保存'}));
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    };
    mirrorRow.connect('apply', saveMirror);
    mirrorRow.connect('entry-activated', saveMirror);
    dictGroup.add(mirrorRow);

    const dictSummaryRow = new Adw.ActionRow({
        title: '词库索引状态',
        subtitle: '正在读取…',
    });
    dictGroup.add(dictSummaryRow);
    const sourceRows = [];

    function renderDictStatus(info) {
        for (const r of sourceRows)
            dictGroup.remove(r);
        sourceRows.length = 0;

        if (!info || !info.installed) {
            dictSummaryRow.subtitle = '尚未安装外部专名词库（仅使用个人自定义词库 + AI 纠错）';
            clearDictBtn.sensitive = false;
            return;
        }
        clearDictBtn.sensitive = true;
        dictSummaryRow.subtitle = `单字拼音 ${info.char_count} 个 · 已启用专词 ${info.enabled_terms} / ${info.total_terms} 条`;
        for (const src of info.sources || []) {
            const row = new Adw.SwitchRow({
                title: src.label || src.name,
                subtitle: `${Number(src.count || 0).toLocaleString()} 条`,
                active: Boolean(src.enabled),
            });
            row.connect('notify::active', () => {
                runHelper(
                    ['dict', 'toggle', src.name, row.active ? '1' : '0'],
                    null, tracker, cancellable,
                    (err, res) => {
                        if (err || !res?.ok) {
                            window.add_toast(new Adw.Toast({title: '切换词典失败'}));
                            return;
                        }
                        try {
                            const updated = JSON.parse(res.stdout);
                            dictSummaryRow.subtitle = `单字拼音 ${updated.char_count} 个 · 已启用专词 ${updated.enabled_terms} / ${updated.total_terms} 条`;
                            refreshLearnStatus();
                        } catch (_e) {}
                    }
                );
            });
            sourceRows.push(row);
            dictGroup.add(row);
        }
    }

    function refreshDictStatus() {
        runHelper(['dict', 'status'], null, tracker, cancellable, (err, res) => {
            if (err || !res?.ok) {
                dictSummaryRow.subtitle = '尚未初始化（保存并安装 helper 后可用）';
                return;
            }
            try {
                renderDictStatus(JSON.parse(res.stdout));
            } catch (_e) {
                dictSummaryRow.subtitle = '词库状态解析失败';
            }
        });
    }

    syncBtn.connect('clicked', () => {
        syncBtn.sensitive = false;
        syncBtn.label = '同步中…';
        try { writeConfig('wanxiang_mirror', mirrorRow.text.trim()); } catch (_e) {}
        runHelper(['dict', 'sync', mirrorRow.text.trim()], null, tracker, cancellable, (err, res) => {
            syncBtn.sensitive = true;
            syncBtn.label = '同步万象词库';
            if (err || !res?.ok) {
                let msg = err?.message || res?.stdout || '同步失败';
                try { msg = JSON.parse(res.stdout).error || msg; } catch (_e) {}
                window.add_toast(new Adw.Toast({title: '同步失败：' + msg}));
                return;
            }
            try {
                renderDictStatus(JSON.parse(res.stdout));
                refreshLearnStatus();
                window.add_toast(new Adw.Toast({title: '万象词库同步并建立拼音索引完成'}));
            } catch (_e) {}
        });
    });

    importBtn.connect('clicked', () => {
        const dlg = new Gtk.FileDialog({title: '选择 Rime .dict.yaml 或 .txt 词典'});
        dlg.open(window, cancellable, (d, res) => {
            try {
                const file = d.open_finish(res);
                const path = file?.get_path();
                if (!path)
                    return;
                importBtn.sensitive = false;
                runHelper(['dict', 'import', path], null, tracker, cancellable, (err, out) => {
                    importBtn.sensitive = true;
                    if (err || !out?.ok) {
                        let msg = err?.message || out?.stdout || '导入失败';
                        try { msg = JSON.parse(out.stdout).error || msg; } catch (_e) {}
                        window.add_toast(new Adw.Toast({title: '导入失败：' + msg}));
                        return;
                    }
                    renderDictStatus(JSON.parse(out.stdout));
                    refreshLearnStatus();
                    window.add_toast(new Adw.Toast({title: '词典导入并重建索引成功'}));
                });
            } catch (_e) {}
        });
    });

    clearDictBtn.connect('clicked', () => {
        runHelper(['dict', 'clear'], null, tracker, cancellable, (_err, res) => {
            if (res?.ok) {
                renderDictStatus(JSON.parse(res.stdout));
                refreshLearnStatus();
                window.add_toast(new Adw.Toast({title: '已清空外部专名词库'}));
            }
        });
    });

    page.add(dictGroup);

    // ---- 智能场景与自适应学习组 ----
    const adaptiveGroup = new Adw.PreferencesGroup({
        title: '智能场景与自适应学习',
    });
    const refreshLearnBtn = new Gtk.Button({label: '刷新', valign: Gtk.Align.CENTER});
    const resetLearnBtn = new Gtk.Button({label: '清空学习数据', valign: Gtk.Align.CENTER, css_classes: ['destructive-action']});
    const learnActions = new Gtk.Box({spacing: 8, valign: Gtk.Align.CENTER});
    learnActions.append(refreshLearnBtn);
    learnActions.append(resetLearnBtn);
    adaptiveGroup.set_header_suffix(learnActions);

    const initAdaptive = Boolean(settings.get_boolean('adaptive-learning'));
    const initRimeLearn = Boolean(settings.get_boolean('adaptive-rime-learn'));

    const adaptiveRow = new Adw.SwitchRow({
        title: '启用场景感知与领域自适应权重',
        active: initAdaptive,
    });
    settings.bind('adaptive-learning', adaptiveRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    adaptiveGroup.add(adaptiveRow);

    const rimeLearnRow = new Adw.SwitchRow({
        title: '从 Rime 打字与改错中自动学习专词',
        active: initRimeLearn,
        sensitive: initAdaptive,
    });
    settings.bind('adaptive-rime-learn', rimeLearnRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    adaptiveGroup.add(rimeLearnRow);

    const domainExpander = new Adw.ExpanderRow({
        title: '领域权重概览',
        subtitle: '尚未读取',
    });
    adaptiveGroup.add(domainExpander);

    const termsExpander = new Adw.ExpanderRow({
        title: '自动学到的个人词',
        subtitle: '尚未读取',
    });
    adaptiveGroup.add(termsExpander);

    const domainRows = [];
    const termRows = [];

    function clearExpanderRows(expander, list) {
        for (const r of list)
            expander.remove(r);
        list.length = 0;
    }

    function renderLearnStatus(info) {
        clearExpanderRows(domainExpander, domainRows);
        clearExpanderRows(termsExpander, termRows);

        if (!info) {
            domainExpander.subtitle = '无法读取学习状态';
            termsExpander.subtitle = '无法读取学习状态';
            return;
        }

        const appTxt = info.current_app ? `当前应用：${info.current_app}` : '当前应用：未记录';
        const domTxt = info.dominant_label ? ` · 主导领域：${info.dominant_label}` : '';
        const enabledDomains = (info.domains || []).filter(d => d.enabled);
        domainExpander.subtitle = `${appTxt}${domTxt} · 已关联应用 ${info.app_count || 0} 个`;

        if (!enabledDomains.length) {
            const emptyDom = new Adw.ActionRow({
                title: '暂无已启用的领域词库',
            });
            domainRows.push(emptyDom);
            domainExpander.add_row(emptyDom);
        } else {
            for (const d of enabledDomains) {
                const subParts = [`动态倍率 ×${Number(d.weight || 1).toFixed(2)}`, `长期命中 ${Number(d.hits || 0).toFixed(1)}`];
                if (d.app_hits > 0 && info.current_app)
                    subParts.push(`当前应用 ${Number(d.app_hits).toFixed(1)}`);
                const r = new Adw.ActionRow({
                    title: d.label || d.name,
                    subtitle: subParts.join(' · '),
                });
                domainRows.push(r);
                domainExpander.add_row(r);
            }
        }

        const userTerms = info.user_terms || [];
        const activeCount = userTerms.filter(t => t.active).length;
        termsExpander.subtitle = `已激活 ${activeCount} 条 · 候选观察 ${userTerms.length - activeCount} 条`
            + (info.blocked_count ? ` · 已屏蔽 ${info.blocked_count} 条` : '');

        if (!userTerms.length) {
            const emptyTerm = new Adw.ActionRow({
                title: '暂无自动学到的个人词',
            });
            termRows.push(emptyTerm);
            termsExpander.add_row(emptyTerm);
        } else {
            for (const item of userTerms) {
                const tags = [];
                if (item.pinned)
                    tags.push('已固定');
                if (item.edit_hits > 0)
                    tags.push(`改错 ${item.edit_hits} 次`);
                tags.push(`出现 ${item.hits} 次`);
                if (item.last_app)
                    tags.push(`常见于 ${item.last_app}`);
                if (!item.active)
                    tags.push('待满 2 次激活');
                const r = new Adw.ActionRow({
                    title: item.term,
                    subtitle: tags.join(' · '),
                });

                const pinBtn = new Gtk.Button({
                    icon_name: item.pinned ? 'starred-symbolic' : 'non-starred-symbolic',
                    valign: Gtk.Align.CENTER,
                    tooltip_text: item.pinned ? '取消固定' : '固定优先提示',
                });
                pinBtn.connect('clicked', () => {
                    runHelper(['learn', 'pin', item.term, item.pinned ? '0' : '1'], null, tracker, cancellable, (err, res) => {
                        if (err || !res?.ok) {
                            window.add_toast(new Adw.Toast({title: '更新固定状态失败'}));
                            return;
                        }
                        try { renderLearnStatus(JSON.parse(res.stdout)); } catch (_e) {}
                    });
                });

                const moveBtn = new Gtk.Button({
                    icon_name: 'list-add-symbolic',
                    valign: Gtk.Align.CENTER,
                    tooltip_text: '移入自定义词库',
                });
                moveBtn.connect('clicked', () => {
                    const exists = rows.some(e => e.name.text.trim() === item.term);
                    if (!exists)
                        addEntry(item.term, [], true);
                    window.add_toast(new Adw.Toast({
                        title: exists ? `“${item.term}” 已在自定义词库中` : `已添加 “${item.term}” 到下方自定义词库，请点击保存`,
                    }));
                });

                const blockBtn = new Gtk.Button({
                    icon_name: 'edit-delete-symbolic',
                    valign: Gtk.Align.CENTER,
                    tooltip_text: '屏蔽并永不再学',
                });
                blockBtn.connect('clicked', () => {
                    runHelper(['learn', 'block', item.term], null, tracker, cancellable, (err, res) => {
                        if (err || !res?.ok) {
                            window.add_toast(new Adw.Toast({title: '屏蔽词条失败'}));
                            return;
                        }
                        try {
                            renderLearnStatus(JSON.parse(res.stdout));
                            window.add_toast(new Adw.Toast({title: `已屏蔽 “${item.term}”`}));
                        } catch (_e) {}
                    });
                });

                r.add_suffix(pinBtn);
                r.add_suffix(moveBtn);
                r.add_suffix(blockBtn);
                termRows.push(r);
                termsExpander.add_row(r);
            }
        }
    }

    function refreshLearnStatus() {
        runHelper(['learn', 'status'], null, tracker, cancellable, (err, res) => {
            if (err || !res?.ok) {
                renderLearnStatus(null);
                return;
            }
            try {
                renderLearnStatus(JSON.parse(res.stdout));
            } catch (_e) {
                renderLearnStatus(null);
            }
        });
    }

    adaptiveRow.connect('notify::active', () => {
        const on = Boolean(adaptiveRow.active);
        rimeLearnRow.sensitive = on;
        try {
            writeConfig('adaptive_learning', on ? '1' : '0');
            writeRuntime('adaptive', on ? '1' : '0');
            writeRuntime('learn_rime', (on && rimeLearnRow.active) ? '1' : '0');
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
        refreshLearnStatus();
    });

    rimeLearnRow.connect('notify::active', () => {
        const on = Boolean(rimeLearnRow.active);
        try {
            writeConfig('adaptive_rime_learn', on ? '1' : '0');
            writeRuntime('learn_rime', (adaptiveRow.active && on) ? '1' : '0');
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
        refreshLearnStatus();
    });

    refreshLearnBtn.connect('clicked', refreshLearnStatus);
    resetLearnBtn.connect('clicked', () => {
        runHelper(['learn', 'reset'], null, tracker, cancellable, (err, res) => {
            if (err || !res?.ok) {
                window.add_toast(new Adw.Toast({title: '清空学习数据失败'}));
                return;
            }
            try {
                renderLearnStatus(JSON.parse(res.stdout));
                window.add_toast(new Adw.Toast({title: '已清空自适应学习数据'}));
            } catch (_e) {}
        });
    });

    page.add(adaptiveGroup);

    // ---- 自定义词库组 ----
    const vocab = new Adw.PreferencesGroup({
        title: '自定义词库',
    });
    page.add(vocab);

    const rows = [];
    let vocabLoadFailed = false;
    const addBtn = new Gtk.Button({label: '新增', valign: Gtk.Align.CENTER});
    const saveBtn = new Gtk.Button({label: '保存', valign: Gtk.Align.CENTER});
    const vocabActions = new Gtk.Box({spacing: 8, valign: Gtk.Align.CENTER});
    vocabActions.append(addBtn);
    vocabActions.append(saveBtn);
    vocab.set_header_suffix(vocabActions);

    function setDirty(state) {
        saveBtn.css_classes = state ? ['suggested-action'] : [];
        saveBtn.sensitive = !vocabLoadFailed || state;
        if (state)
            vocab.description = '有未保存的修改';
        else if (!vocabLoadFailed)
            vocab.description = '';
    }

    const sample = new Adw.EntryRow({title: '词库试写'});
    const aiPreviewBtn = new Gtk.Button({label: 'AI 试写', valign: Gtk.Align.CENTER});
    sample.add_suffix(aiPreviewBtn);
    const previewResult = new Adw.ActionRow({
        title: '试写预览',
        subtitle: '',
        visible: false,
    });

    let previewProc = null;
    let pending = 0;
    let revision = 0;
    function stopPreviewProc() {
        const current = previewProc;
        previewProc = null;
        if (current) {
            tracker.untrackProc(current);
            current.force_exit();
        }
    }
    tracker.onClose(() => {
        if (pending) {
            tracker.removeSource(pending);
            pending = 0;
        }
        stopPreviewProc();
    });

    function collectAliasesMap() {
        const aliases = Object.create(null);
        for (const {name, variants} of rows) {
            const term = name.text.trim();
            if (!term)
                throw new Error('请填写标准写法');
            for (const key of [term, ...parseAliases(variants.text)]) {
                if (aliases[key] && aliases[key] !== term)
                    throw new Error('词条冲突：' + key);
                aliases[key] = term;
            }
        }
        return aliases;
    }

    function preview() {
        const version = ++revision;
        if (pending) {
            tracker.removeSource(pending);
            pending = 0;
        }
        stopPreviewProc();
        if (!sample.text) {
            previewResult.visible = false;
            previewResult.subtitle = '';
            return;
        }
        previewResult.visible = true;
        pending = tracker.addTimeout(180, () => {
            pending = 0;
            if (cancellable.is_cancelled())
                return GLib.SOURCE_REMOVE;
            try {
                const aliases = collectAliasesMap();
                const helper = getHelperPath();
                if (!GLib.file_test(helper, GLib.FileTest.IS_EXECUTABLE))
                    throw new Error('找不到可执行文件 ' + helper);
                const proc = Gio.Subprocess.new(
                    [helper, 'preview-text'],
                    Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE
                );
                tracker.trackProc(proc);
                previewProc = proc;
                proc.communicate_utf8_async(
                    JSON.stringify({text: sample.text, mode: modes[modeRow.selected], aliases}),
                    cancellable,
                    (p, res) => {
                        tracker.untrackProc(p);
                        if (previewProc === p)
                            previewProc = null;
                        if (cancellable.is_cancelled() || version !== revision)
                            return;
                        try {
                            const [, output] = p.communicate_utf8_finish(res);
                            previewResult.subtitle = p.get_successful()
                                ? ('本地规则：' + output.trimEnd())
                                : '试写失败';
                        } catch (e) {
                            if (!cancellable.is_cancelled())
                                previewResult.subtitle = e.message;
                        }
                    }
                );
            } catch (e) {
                previewResult.subtitle = e.message;
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    aiPreviewBtn.connect('clicked', () => {
        if (!sample.text.trim()) {
            window.add_toast(new Adw.Toast({title: '请先在“词库试写”中输入测试文本'}));
            return;
        }
        try {
            const aliases = collectAliasesMap();
            aiPreviewBtn.sensitive = false;
            aiPreviewBtn.label = '纠错中…';
            previewResult.visible = true;
            runHelper(
                ['preview-polish'],
                JSON.stringify({
                    text: sample.text,
                    mode: modes[modeRow.selected],
                    aliases,
                    ai_mode: aiModes[aiRow.selected],
                    style_hint: hintRow.text.trim(),
                }),
                tracker, cancellable,
                (err, res) => {
                    aiPreviewBtn.sensitive = true;
                    aiPreviewBtn.label = 'AI 试写';
                    if (err || !res?.ok) {
                        previewResult.subtitle = 'AI 试写失败：' + (err?.message || '未知错误');
                        return;
                    }
                    try {
                        const out = JSON.parse(res.stdout);
                        const recalled = (out.recalled_terms || []).length
                            ? ` · 召回专词：${out.recalled_terms.join('、')}`
                            : '';
                        const domainInfo = out.dominant_label ? ` · 场景领域：${out.dominant_label}` : '';
                        if (out.used_ai) {
                            previewResult.subtitle = `AI 纠错（${out.latency_ms} ms）：${out.polished}${recalled}${domainInfo}`;
                        } else {
                            previewResult.subtitle = `本地规则：${out.raw_cleaned}${out.error ? '（AI 跳过：' + out.error + '）' : ''}${recalled}${domainInfo}`;
                        }
                    } catch (_e) {
                        previewResult.subtitle = '试写解析失败';
                    }
                }
            );
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });

    sample.connect('notify::text', preview);
    modeRow.connect('notify::selected', () => {
        const chosen = modes[modeRow.selected];
        try {
            writeConfig('punctuation', chosen);
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
        preview();
    });

    vocab.add(sample);
    vocab.add(previewResult);

    // 词条搜索过滤
    let searchQuery = '';
    const searchEntry = new Gtk.SearchEntry({
        placeholder_text: '搜索自定义词条…',
        hexpand: true,
    });
    const searchRow = new Adw.PreferencesRow({activatable: false});
    searchRow.set_child(searchEntry);
    searchEntry.connect('search-changed', () => {
        searchQuery = searchEntry.text.trim().toLowerCase();
        for (const entry of rows) {
            const hay = (entry.name.text + ' ' + entry.variants.text).toLowerCase();
            entry.row.visible = !searchQuery || hay.includes(searchQuery);
        }
    });
    vocab.add(searchRow);

    function addEntry(term = '', aliases = [], markDirty = false) {
        const row = new Adw.ExpanderRow({title: term || '新词条', expanded: !term});
        const name = new Adw.EntryRow({title: '标准写法', text: term});
        const variants = new Adw.EntryRow({
            title: '误识别写法（可选，支持 | ｜ , ，分隔）',
            text: aliases.join('｜'),
        });
        row.add_row(name);
        row.add_row(variants);
        const remove = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: '删除词条',
        });
        row.add_suffix(remove);
        const entry = {row, name, variants};
        rows.push(entry);

        remove.connect('clicked', () => {
            rows.splice(rows.indexOf(entry), 1);
            vocab.remove(row);
            setDirty(true);
            preview();
        });
        name.connect('notify::text', () => {
            row.title = name.text || '新词条';
            setDirty(true);
            preview();
        });
        variants.connect('notify::text', () => {
            setDirty(true);
            preview();
        });
        vocab.add(row);
        if (markDirty)
            setDirty(true);
        preview();
    }

    try {
        const data = JSON.parse(readConfig('vocabulary.json', '[]'));
        if (!Array.isArray(data) || !data.every(e => typeof e?.term === 'string'
            && e.term.trim() && Array.isArray(e.aliases) && e.aliases.every(s => typeof s === 'string' && s.trim())))
            throw new Error('词库格式错误');
        for (const entry of data)
            addEntry(entry.term, entry.aliases, false);
        setDirty(false);
    } catch (e) {
        vocabLoadFailed = true;
        saveBtn.sensitive = false;
        vocab.description = `词库读取失败（修正 ${getConfigDir()}/vocabulary.json 或新增词条后保存可恢复）：${e.message}`;
    }

    addBtn.connect('clicked', () => addEntry('', [], true));
    saveBtn.connect('clicked', () => {
        try {
            const owners = new Map();
            const entries = rows.map(({name, variants}) => {
                const term = name.text.trim();
                if (!term)
                    throw new Error('请填写标准写法');
                const aliases = parseAliases(variants.text);
                for (const key of [term, ...aliases]) {
                    if (owners.has(key) && owners.get(key) !== term)
                        throw new Error('词条冲突：' + key);
                    owners.set(key, term);
                }
                variants.text = aliases.join('｜');
                return {term, aliases};
            });
            writeConfig('vocabulary.json', JSON.stringify(entries, null, 2));
            vocabLoadFailed = false;
            setDirty(false);
            window.add_toast(new Adw.Toast({title: '词库已保存'}));
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });

    refreshDictStatus();
    refreshLearnStatus();
    return page;
}
