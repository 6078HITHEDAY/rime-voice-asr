import Cairo from 'cairo';

export const WAVE_BARS = 8;
const BAR_WIDTH = 3.5;
const BAR_GAP = 4.2;

export function waveWidth(barCount = WAVE_BARS) {
    const count = Math.max(4, Math.min(16, barCount | 0));
    return Math.ceil(count * BAR_WIDTH + (count - 1) * BAR_GAP + 4);
}

export function advance(levels, bars, cfg, dtSec = 0.12) {
    const scale = Math.max(0.05, dtSec / 0.12);
    for (let i = 0; i < bars.length; i++) {
        const db = levels[levels.length - bars.length + i] ?? -120;
        const target = db < cfg.gate ? 0 : Math.min(1, Math.max(0, (db + cfg.offset) / cfg.divisor));
        const rawCoef = target > bars[i] ? cfg.attack : cfg.release;
        const clamped = Math.min(0.99, Math.max(0.01, rawCoef));
        const coef = 1 - Math.pow(1 - clamped, scale);
        bars[i] += (target - bars[i]) * coef;
    }
}

export function draw(cr, w, h, bars, colorRgb = [214 / 255, 166 / 255, 98 / 255]) {
    const count = Math.max(1, bars.length);
    const half = Math.max(2, (h - 6) / 2);
    const totalW = count * BAR_WIDTH + (count - 1) * BAR_GAP;
    const x0 = (w - totalW) / 2 + BAR_WIDTH / 2;
    const [r, g, b] = colorRgb;

    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    cr.setLineWidth(BAR_WIDTH);

    for (let i = 0; i < count; i++) {
        const ratio = Math.min(1, Math.max(0, bars[i] || 0));
        const hh = Math.max(BAR_WIDTH / 2, ratio * half);
        const x = x0 + i * (BAR_WIDTH + BAR_GAP);
        cr.setSourceRGBA(r, g, b, 0.42 + 0.56 * ratio);
        cr.moveTo(x, h / 2 - hh);
        cr.lineTo(x, h / 2 + hh);
        cr.stroke();
    }
}

export function drawStatusBadge(cr, w, h, kind, phase, palette) {
    const cx = w / 2;
    const cy = h / 2;
    const p = palette || {};

    if (kind === 'transcribing') {
        const [r, g, b] = p.accentRgb || [214 / 255, 166 / 255, 98 / 255];
        for (let i = 0; i < 3; i++) {
            const wave = 0.5 + 0.5 * Math.sin(phase - i * 0.9);
            cr.setSourceRGBA(r, g, b, 0.32 + 0.65 * wave);
            cr.arc(cx + (i - 1) * 5.2, cy - wave * 1.6, 1.9 + 0.5 * wave, 0, Math.PI * 2);
            cr.fill();
        }
        return;
    }

    if (kind === 'polishing') {
        const [r, g, b] = p.polishRgb || [245 / 255, 208 / 255, 138 / 255];
        const pulse = 0.65 + 0.35 * Math.sin(phase);
        const outer = 6.5 * (0.9 + 0.14 * pulse);
        const inner = outer * 0.34;
        cr.setSourceRGBA(r, g, b, 0.45 + 0.55 * pulse);
        cr.moveTo(cx, cy - outer);
        cr.lineTo(cx + inner, cy - inner);
        cr.lineTo(cx + outer, cy);
        cr.lineTo(cx + inner, cy + inner);
        cr.lineTo(cx, cy + outer);
        cr.lineTo(cx - inner, cy + inner);
        cr.lineTo(cx - outer, cy);
        cr.lineTo(cx - inner, cy - inner);
        cr.closePath();
        cr.fill();
        return;
    }

    if (kind === 'done') {
        const [r, g, b] = p.successRgb || [74 / 255, 222 / 255, 128 / 255];
        cr.setSourceRGBA(r, g, b, 0.96);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        cr.setLineWidth(2.2);
        cr.moveTo(cx - 5.2, cy + 0.2);
        cr.lineTo(cx - 1.4, cy + 4.0);
        cr.lineTo(cx + 5.6, cy - 3.6);
        cr.stroke();
        return;
    }

    if (kind === 'error') {
        const [r, g, b] = p.errorRgb || [248 / 255, 113 / 255, 113 / 255];
        cr.setSourceRGBA(r, g, b, 0.96);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineWidth(1.8);
        cr.arc(cx, cy, 7.2, 0, Math.PI * 2);
        cr.stroke();
        cr.moveTo(cx, cy - 3.4);
        cr.lineTo(cx, cy + 0.8);
        cr.stroke();
        cr.arc(cx, cy + 3.6, 1.0, 0, Math.PI * 2);
        cr.fill();
    }
}
