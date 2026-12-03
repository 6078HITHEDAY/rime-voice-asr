import Cairo from 'cairo';

export const WAVE_BARS = 6;
const BAR_WIDTH = 3.5;
const BAR_GAP = 4.5;

export function advance(levels, bars, cfg) {
    for (let i = 0; i < bars.length; i++) {
        const db = levels[levels.length - bars.length + i] ?? -120;
        const target = db < cfg.gate ? 0 : Math.min(1, Math.max(0, (db + cfg.offset) / cfg.divisor));
        bars[i] += (target - bars[i]) * (target > bars[i] ? cfg.attack : cfg.release);
    }
}

export function draw(cr, w, h, bars) {
    const half = (h - 6) / 2;
    const totalW = WAVE_BARS * BAR_WIDTH + (WAVE_BARS - 1) * BAR_GAP;
    const x0 = (w - totalW) / 2 + BAR_WIDTH / 2;

    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);
    cr.setLineWidth(BAR_WIDTH);
    cr.setSourceRGBA(205 / 255, 155 / 255, 90 / 255, 0.95);

    for (let i = 0; i < WAVE_BARS; i++) {
        const ratio = bars[i] || 0;
        const hh = Math.max(BAR_WIDTH / 2, ratio * half);
        const x = x0 + i * (BAR_WIDTH + BAR_GAP);
        cr.moveTo(x, h / 2 - hh);
        cr.lineTo(x, h / 2 + hh);
        cr.stroke();
    }
}
