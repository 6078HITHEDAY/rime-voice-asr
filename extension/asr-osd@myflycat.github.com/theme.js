// 共享主题、快捷键与文本示例常量（无 GI 依赖，供 extension.js / prefs.js / 离线测试共用）

export const HOTKEY_OPTIONS = ['F8', 'F9', 'F10', 'F11', 'F12', 'Pause', 'Scroll_Lock'];

export const WAVE_PRESETS = {
    soft: {height: 28, divisor: 42, offset: 52, gate: -48, attack: 0.45, release: 0.18},
    balanced: {height: 34, divisor: 34, offset: 48, gate: -50, attack: 0.6, release: 0.22},
    sensitive: {height: 44, divisor: 24, offset: 56, gate: -56, attack: 0.78, release: 0.28},
};

export function resolveTheme(themeId, isDarkSystem = true) {
    if (themeId === 'obsidian') {
        return {
            id: 'obsidian',
            stageBg: 'rgba(14, 16, 20, 0.92)',
            bg: 'rgba(20, 22, 26, 0.94)',
            border: 'rgba(255, 255, 255, 0.14)',
            shadow: '0 12px 32px rgba(0, 0, 0, 0.42)',
            text: '#f3f4f6',
            subText: 'rgba(243, 244, 246, 0.64)',
            waveRgb: [125 / 255, 211 / 255, 252 / 255],
            accentRgb: [125 / 255, 211 / 255, 252 / 255],
            polishRgb: [192 / 255, 132 / 255, 252 / 255],
            successRgb: [74 / 255, 222 / 255, 128 / 255],
            errorRgb: [248 / 255, 113 / 255, 113 / 255],
        };
    }
    if (themeId === 'system') {
        if (isDarkSystem) {
            return {
                id: 'system-dark',
                stageBg: 'rgba(24, 24, 26, 0.92)',
                bg: 'rgba(30, 30, 32, 0.95)',
                border: 'rgba(255, 255, 255, 0.15)',
                shadow: '0 12px 32px rgba(0, 0, 0, 0.42)',
                text: '#ffffff',
                subText: 'rgba(255, 255, 255, 0.66)',
                waveRgb: [53 / 255, 132 / 255, 228 / 255],
                accentRgb: [98 / 255, 160 / 255, 234 / 255],
                polishRgb: [192 / 255, 97 / 255, 203 / 255],
                successRgb: [87 / 255, 227 / 255, 137 / 255],
                errorRgb: [246 / 255, 97 / 255, 81 / 255],
            };
        }
        return {
            id: 'system-light',
            stageBg: 'rgba(235, 237, 240, 0.96)',
            bg: 'rgba(252, 252, 253, 0.96)',
            border: 'rgba(0, 0, 0, 0.12)',
            shadow: '0 10px 28px rgba(0, 0, 0, 0.16)',
            text: '#1e1e1e',
            subText: 'rgba(30, 30, 30, 0.64)',
            waveRgb: [28 / 255, 113 / 255, 216 / 255],
            accentRgb: [28 / 255, 113 / 255, 216 / 255],
            polishRgb: [124 / 255, 58 / 255, 237 / 255],
            successRgb: [22 / 255, 163 / 255, 74 / 255],
            errorRgb: [220 / 255, 38 / 255, 38 / 255],
        };
    }
    return {
        id: 'gold-dark',
        stageBg: 'rgba(16, 15, 13, 0.92)',
        bg: 'rgba(18, 17, 15, 0.94)',
        border: 'rgba(214, 166, 98, 0.42)',
        shadow: '0 12px 32px rgba(0, 0, 0, 0.44)',
        text: '#e8c084',
        subText: 'rgba(232, 192, 132, 0.68)',
        waveRgb: [214 / 255, 166 / 255, 98 / 255],
        accentRgb: [214 / 255, 166 / 255, 98 / 255],
        polishRgb: [245 / 255, 208 / 255, 138 / 255],
        successRgb: [74 / 255, 222 / 255, 128 / 255],
        errorRgb: [248 / 255, 113 / 255, 113 / 255],
    };
}

export function parseAliases(raw) {
    const out = [];
    const seen = new Set();
    for (const part of String(raw || '').split(/[|｜,，、\r\n]+/)) {
        const s = part.trim();
        if (s && !seen.has(s)) {
            seen.add(s);
            out.push(s);
        }
    }
    return out;
}
