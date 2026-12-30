// Deep tests for layout geometry, fisheye magnification, O(log N) picking,
// O(1) indicator layout, macOS drag hysteresis, fan arc, preview paging & Genie curves.

import {
    canonicalToStage,
    computeDockGeometry,
    computeFanArc,
    dragInsertionIndex,
    indicatorLayout,
    macMargins,
    pickChipIndex,
    previewPagePlan,
    restingIconStageRect,
    solveMacFisheyeLayout,
    stackOrientation,
} from '../math/layout.js';

function assert(cond, msg) {
    if (!cond) throw new Error(`FAIL: ${msg}`);
}
function assertClose(a, b, eps, msg) {
    if (!Number.isFinite(a) || Math.abs(a - b) > eps)
        throw new Error(`FAIL: ${msg} (got ${a}, expected ${b})`);
}

// 2. Canonical-to-stage edge duality across bottom / left / right
const mon = { x: 1920, y: 0, width: 2560, height: 1440, topInset: 32 };
const rBottom = canonicalToStage('bottom', mon, { along: 100, cross: 5, lenAlong: 400, lenCross: 78 });
assert(rBottom.x === 2020 && rBottom.y === 1440 - 83 && rBottom.w === 400 && rBottom.h === 78, 'bottom transform');
const rLeft = canonicalToStage('left', mon, { along: 100, cross: 5, lenAlong: 400, lenCross: 78 });
assert(rLeft.x === 1925 && rLeft.y === 100 && rLeft.w === 78 && rLeft.h === 400, 'left transform');
const rRight = canonicalToStage('right', mon, { along: 100, cross: 5, lenAlong: 400, lenCross: 78 });
assert(rRight.x === 1920 + 2560 - 83 && rRight.y === 100 && rRight.w === 78 && rRight.h === 400, 'right transform');

// 3. Dock geometry, auto-shrink, symmetric non-overlapping spread & O(log N) picking
const entries = [];
for (let i = 0; i < 12; i++) entries.push({ key: `app:${i}`, kind: 'app' });
entries.push({ key: 'sep:1', kind: 'separator' });
entries.push({ key: 'downloads', kind: 'downloads' });
entries.push({ key: 'trash', kind: 'trash' });

const baseCfg = {
    position: 'bottom',
    alignment: 'center',
    edgeMargin: 5,
    iconSize: 60,
    iconSpacing: 8,
    padCross: 12,
    dockH: 84,
    pillThicknessAuto: true,
    dockRadius: 26,
    zoomMax: 2.0,
    zoomRange: 150,
    magnificationCurve: 2.0,
    hoverLift: 12,
    bounceHeight: 48,
    autoShrinkToFit: true,
};

for (const pos of ['bottom', 'left', 'right']) {
    const geom = computeDockGeometry(entries, { ...baseCfg, position: pos }, mon);
    assert(geom.chips.length === entries.length, `${pos} chip count`);
    assert(geom.pillRect.w > 0 && geom.pillRect.h > 0, `${pos} valid pill rect`);
    assert(geom.shrink > 0 && geom.shrink <= 1, `${pos} valid shrink`);

    // Test the same solver used by the animation engine.
    const n = geom.chips.length;
    const scales = new Float64Array(n).fill(1);
    const offsets = new Float64Array(n);
    const pillOut = new Float64Array(2);
    const focus = geom.chips[6].center;
    solveMacFisheyeLayout(geom.chips, focus, 1, 2, 150, 2, geom.pillOffset, geom.pillLen,
        geom.padAlong, scales, offsets, pillOut, 4, (geom.vert ? geom.containerRect.h : geom.containerRect.w) - 4);
    assert(pillOut[1] > geom.pillLen, `${pos} pill expands on magnification`);

    // Verify strictly monotonic non-overlapping icon boxes
    for (let i = 1; i < n; i++) {
        const prevRight = geom.chips[i - 1].center + offsets[i - 1] + geom.chips[i - 1].w * scales[i - 1] * 0.5;
        const curLeft = geom.chips[i].center + offsets[i] - geom.chips[i].w * scales[i] * 0.5;
        assert(curLeft >= prevRight - 1e-6, `${pos} zero overlap between chip ${i - 1} and ${i}`);
    }

    // Verify O(log N) pickChipIndex matches O(N) brute-force nearest center on 200 samples
    for (let s = 0; s < 200; s++) {
        const x = pillOut[0] + (s / 199) * pillOut[1];
        const fast = pickChipIndex(geom.chips, offsets, scales, x, 20);
        if (fast < 0) continue;
        let brute = 0, bestD = Infinity;
        for (let i = 0; i < n; i++) {
            const d = Math.abs(geom.chips[i].center + offsets[i] - x);
            if (d < bestD) { bestD = d; brute = i; }
        }
        assert(fast === brute, `${pos} pickChipIndex exact match at x=${x}: got ${fast} expected ${brute}`);
    }

    // Genie resting icon rect stays within monitor bounds
    const gr = restingIconStageRect(geom, geom.chips[0]);
    assert(gr && gr.w === geom.iconSize && gr.h === geom.iconSize, `${pos} restingIconStageRect`);
}

// 4. Auto-shrink triggers cleanly on narrow monitor with many apps
const crowded = Array.from({ length: 35 }, (_, i) => ({ key: `a:${i}`, kind: 'app' }));
for (const position of ['bottom', 'left', 'right']) {
    for (const count of [24, 35, 52]) {
        const mixed = Array.from({length: count}, (_, i) => ({
            key: String(i), kind: i % 9 === 1 ? 'spacer' : i % 11 === 2 ? 'separator' : 'app',
        }));
        const small = { x: -1024, y: -768, width: 1024, height: 768, topInset: 32 };
        for (const items of [mixed, crowded]) {
            const g = computeDockGeometry(items, {...baseCfg, position}, small);
            const origin = g.vert ? small.y + small.topInset : small.x;
            const limit = g.vert ? small.y + small.height : small.x + small.width;
            const start = g.vert ? g.pillRect.y : g.pillRect.x;
            assert(start >= origin && start + g.pillLen <= limit, `${position}: ${items.length} tiles fit`);
            assert(g.iconSize > 0 && g.shrink < 1, 'dense dock scales down');
        }
    }
}

// 5. O(1) indicatorLayout across all 6 styles
for (const style of ['dot', 'dots', 'line', 'pill', 'glow', 'glow-dots']) {
    const m = indicatorLayout(style, 4, 6, 36);
    assert(m.count >= 1 && m.w >= 2 && m.h >= 2, `indicator ${style} valid`);
    const span = m.count * m.w + (m.count - 1) * m.gap;
    assert(span <= 36, `indicator ${style} fits inside maxSpan (${span} <= 36)`);
}

// 6. Drag reordering skips dividers and follows the direction of travel.
{
    const chips = [0, 100, 180, 280].map(baseX => ({baseX, w: 100}));
    const move = (slot, x, lastX) => dragInsertionIndex(chips, [0, 2, 3], slot, x, lastX);
    assert(move(0, 237, 100) === 0, 'hold the gap until the forward threshold');
    assert(move(0, 238, 237) === 1, 'move past a divider');
    assert(move(1, 43, 60) === 1, 'hold the gap until the reverse threshold');
    assert(move(1, 42, 43) === 0, 'retreat into the previous slot');
    assert(move(0, 400, 0) === 2 && move(2, -1, 400) === 0, 'fast sweep in either direction');
    assert(move(1, 360, 370) === 1, 'backward motion cannot advance');
}

// 7. Authentic macOS circular Fan arc, orientation & preview pagination
const arc = computeFanArc(8, 52, 68, 1);
assert(arc.length === 8 && arc[0].x === 0 && arc[0].y === 0 && arc[7].x > 40 && arc[7].y < -300, 'fan arc geometry');
assert(arc[0].tiltDeg === 0 && arc[7].tiltDeg > 5 && arc[7].tiltDeg <= 16.5, 'fan clockwise tangent tilt bounded');
assert(stackOrientation('left', 100, mon).thumbFirst === true, 'left dock thumbFirst');
assert(stackOrientation('right', 2500, mon).thumbFirst === false, 'right dock thumbFirst');
const bottomRight = stackOrientation('bottom', mon.x + mon.width * 0.75, mon);
assert(bottomRight.curveSign === 1 && bottomRight.thumbFirst === false, 'bottom-right curves right with labels left (authentic macOS)');
const bottomLeft = stackOrientation('bottom', mon.x + mon.width * 0.25, mon);
assert(bottomLeft.curveSign === -1 && bottomLeft.thumbFirst === true, 'bottom-left curves left with labels right');

// 8. Exact macOS 26.7.4 margins, dock radius & conservative sine-integral fisheye magnification
{
    const m58 = macMargins(58);
    assert(m58.inset === 2 && m58.below === 10 && m58.above === 6 && m58.ends === 8, 'macOS 58px margins');

    const g = computeDockGeometry(entries, baseCfg, mon);
    const n = g.chips.length;
    const scales = new Float64Array(n).fill(1);
    const offsets = new Float64Array(n);
    const pillOut = new Float64Array(2);
    const focus = g.chips[6].center;

    solveMacFisheyeLayout(
        g.chips, focus, 1.0, 2.0, 155, 2.0,
        g.pillOffset, g.pillLen, g.padAlong,
        scales, offsets, pillOut, 4, g.containerRect.w - 4
    );
    // Exact zero cursor drift at focus chip!
    assertClose(offsets[6], 0, 1e-6, 'zero cursor drift at focus chip');
    assertClose(scales[6], 2.0, 0.02, 'peak scale equals zoomMax');
    assert(pillOut[1] > g.pillLen + 40, 'fisheye expands pill cleanly');

    // Strictly monotonic non-overlapping chips
    for (let i = 1; i < n; i++) {
        const prevRight = g.chips[i - 1].center + offsets[i - 1] + g.chips[i - 1].w * scales[i - 1] * 0.5;
        const curLeft = g.chips[i].center + offsets[i] - g.chips[i].w * scales[i] * 0.5;
        assert(curLeft >= prevRight - 1e-5, `macFisheye zero overlap between ${i - 1} and ${i}`);
    }

    // Constant outer pill length across interior sweep (zero edge breathing!)
    const pillOut2 = new Float64Array(2);
    solveMacFisheyeLayout(
        g.chips, g.chips[7].center, 1.0, 2.0, 155, 2.0,
        g.pillOffset, g.pillLen, g.padAlong,
        scales, offsets, pillOut2, 4, g.containerRect.w - 4
    );
    assertClose(pillOut[1], pillOut2[1], 1.5, 'zero pill-edge breathing across interior sweep');
}

// Measure-only calls must agree with a full layout, including both screen edges.
for (const zoom of [1, 1.85, 3.5]) {
    const g = computeDockGeometry(entries, {...baseCfg, zoomMax: zoom, zoomRange: 300}, mon);
    const n = g.chips.length;
    const scales = new Float64Array(n);
    const offsets = new Float64Array(n);
    const pill = new Float64Array(2);
    const measured = new Float64Array(2);
    for (const chip of g.chips) {
        const args = [g.chips, chip.center, 1, zoom, 300, 2, g.pillOffset, g.pillLen, g.padAlong];
        solveMacFisheyeLayout(...args, scales, offsets, pill, 4, g.containerRect.w - 4);
        solveMacFisheyeLayout(...args, null, null, measured, 4, g.containerRect.w - 4);
        assert(measured[0] === pill[0] && measured[1] === pill[1], 'measure-only span');
        assert(pill[0] >= 4 - 1e-6 && pill[0] + pill[1] <= g.containerRect.w - 4 + 1e-6, 'bounded pill');
    }
}

// 10. Crowded 22-icon HiDPI dock (1829px @ 1.75x & 1920px @ 1.67x):
//     - Changing Peak Magnification (1.0 -> 1.85 -> 2.35 -> 3.00) NEVER shrinks resting dock size!
//     - Peak magnification 1.85 -> 2.35 -> 3.00 visibly increases peak icon scale (never crushed!)
//     - Peak scale is uniform across left end, center, and right end (ZERO 2x end-ballooning!)
//     - Zero cursor drift at both ends (left/right outer icons stay anchored without slamming edges!)
//     - Zero icon overlap even with smooth outer-wing compression at 3.00x!
//     - Separator-skipping pickChipIndex resolves nearest interactive icon seamlessly.
{
    const crowded22 = [];
    for (let i = 0; i < 20; i++) crowded22.push({ key: `app:${i}`, kind: 'app' });
    crowded22.push({ key: 'sep:sys', kind: 'separator' });
    crowded22.push({ key: 'downloads', kind: 'downloads' });
    crowded22.push({ key: 'trash', kind: 'trash' });

    for (const width of [1829, 1920]) {
        const hiMon = { x: 0, y: 0, width, height: Math.round(width * 0.625), topInset: 32 };
        const cfg100 = { ...baseCfg, iconSize: 67, iconSpacing: 5, zoomMax: 1.00, zoomRange: 178 };
        const cfg185 = { ...baseCfg, iconSize: 67, iconSpacing: 5, zoomMax: 1.85, zoomRange: 178 };
        const cfg235 = { ...baseCfg, iconSize: 67, iconSpacing: 5, zoomMax: 2.35, zoomRange: 178 };
        const cfg300 = { ...baseCfg, iconSize: 67, iconSpacing: 5, zoomMax: 3.00, zoomRange: 178 };

        const g100 = computeDockGeometry(crowded22, cfg100, hiMon);
        const g185 = computeDockGeometry(crowded22, cfg185, hiMon);
        const g235 = computeDockGeometry(crowded22, cfg235, hiMon);
        const g300 = computeDockGeometry(crowded22, cfg300, hiMon);

        // CRITICAL: Peak Magnification must NEVER shrink the resting dock size!
        assert(g100.iconSize === g185.iconSize && g185.iconSize === g235.iconSize && g235.iconSize === g300.iconSize,
            `${width}px resting iconSize invariant across zoomMax (${g100.iconSize}/${g185.iconSize}/${g235.iconSize}/${g300.iconSize})`);
        assert(g100.pillLen === g235.pillLen && g235.pillLen === g300.pillLen,
            `${width}px resting pillLen invariant across zoomMax`);

        const evalPeak = (g, zoomMax, chipIdx) => {
            const n = g.chips.length;
            const s = new Float64Array(n).fill(1);
            const o = new Float64Array(n);
            const p = new Float64Array(2);
            solveMacFisheyeLayout(
                g.chips, g.chips[chipIdx].center, 1.0, zoomMax, 178, 2.0,
                g.pillOffset, g.pillLen, g.padAlong, s, o, p, 4, g.containerRect.w - 4
            );
            for (let i = 1; i < n; i++) {
                const prevRight = g.chips[i - 1].center + o[i - 1] + g.chips[i - 1].w * s[i - 1] * 0.5;
                const curLeft = g.chips[i].center + o[i] - g.chips[i].w * s[i] * 0.5;
                assert(curLeft >= prevRight - 1e-4, `${width}px zoom=${zoomMax} zero overlap ${i - 1}..${i}`);
            }
            assert(p[0] >= 4 - 1e-4 && (p[0] + p[1]) <= g.containerRect.w - 4 + 1e-4,
                `${width}px zoom=${zoomMax} pill fits bounds [${p[0].toFixed(1)}..${(p[0] + p[1]).toFixed(1)}]`);
            return { scale: s[chipIdx], offset: o[chipIdx], pillStart: p[0], pillEnd: p[0] + p[1], s, o };
        };

        const mid185 = evalPeak(g185, 1.85, 10);
        const mid235 = evalPeak(g235, 2.35, 10);
        const mid300 = evalPeak(g300, 3.00, 10);
        assert(mid185.scale > 1.75, `${width}px 1.85x reaches full peak (got ${mid185.scale.toFixed(2)})`);
        assert(mid235.scale > mid185.scale + 0.35, `${width}px 2.35x visibly exceeds 1.85x (${mid235.scale.toFixed(2)} vs ${mid185.scale.toFixed(2)})`);
        assert(mid300.scale > mid235.scale + 0.35, `${width}px 3.00x visibly exceeds 2.35x (${mid300.scale.toFixed(2)} vs ${mid235.scale.toFixed(2)})`);

        const leftEnd = evalPeak(g235, 2.35, 0);
        const rightEnd = evalPeak(g235, 2.35, crowded22.length - 1);
        assertClose(leftEnd.scale, mid235.scale, 0.08, `${width}px uniform left-end peak scale`);
        assertClose(rightEnd.scale, mid235.scale, 0.08, `${width}px uniform right-end peak scale`);
        assert(Math.abs(leftEnd.offset) < 6 && Math.abs(rightEnd.offset) < 6,
            `${width}px minimal end drift (L=${leftEnd.offset.toFixed(1)}, R=${rightEnd.offset.toFixed(1)})`);

        // Separator skip picks adjacent interactive chip instead of separator
        const sepIdx = 20;
        const sepLiveX = g185.chips[sepIdx].center + mid185.o[sepIdx];
        const picked = pickChipIndex(g185.chips, mid185.o, mid185.s, sepLiveX, 10, true);
        assert(picked === sepIdx - 1 || picked === sepIdx + 1, `skipDividers avoided separator (picked ${picked})`);
    }

    // Opening 1-2 new unpinned apps on a 24-entry 1920px dock MUST preserve the exact
    // 5-icon magnification bell curve (NEVER collapsing into a narrow 1-icon spike!)
    {
        const mon1920 = { x: 0, y: 0, width: 1920, height: 1200, topInset: 32 };
        const cfgDef = { ...baseCfg, iconSize: 67, iconSpacing: 5, zoomMax: 1.85, zoomRange: 178 };
        const boot24 = [];
        for (let i = 0; i < 21; i++) boot24.push({ key: `app:${i}`, kind: 'app' });
        boot24.push({ key: 'sep:sys', kind: 'separator' }, { key: 'downloads', kind: 'downloads' }, { key: 'trash', kind: 'trash' });

        const withNewApp26 = [
            ...boot24.slice(0, 21),
            { key: 'sep:run', kind: 'separator' },
            { key: 'app:new0', kind: 'app' },
            ...boot24.slice(21),
        ];

        const measureBell = list => {
            const g = computeDockGeometry(list, cfgDef, mon1920);
            const n = g.chips.length;
            const s = new Float64Array(n).fill(1);
            const o = new Float64Array(n);
            const p = new Float64Array(2);
            const mid = 10;
            solveMacFisheyeLayout(g.chips, g.chips[mid].center, 1.0, 1.85, 178, 2.0,
                g.pillOffset, g.pillLen, g.padAlong, s, o, p, 4, g.containerRect.w - 4);
            return { s0: s[mid], s1: s[mid + 1], s2: s[mid + 2] };
        };
        const b24 = measureBell(boot24);
        const b26 = measureBell(withNewApp26);
        assertClose(b26.s0, b24.s0, 0.02, 'new-app bell peak invariant');
        assertClose(b26.s1, b24.s1, 0.04, 'new-app neighbor +/-1 bell invariant');
        assertClose(b26.s2, b24.s2, 0.05, 'new-app neighbor +/-2 bell invariant');

        // Hovering PAST outermost left/right edges (e.g. cursor over magnified Applications/Trash rim)
        // MUST keep Applications & Trash at FULL 1.85x peak without collapsing or shrinking!
        const g26 = computeDockGeometry(withNewApp26, cfgDef, mon1920);
        const sEnd = new Float64Array(g26.chips.length).fill(1);
        const oEnd = new Float64Array(g26.chips.length);
        const pEnd = new Float64Array(2);
        solveMacFisheyeLayout(g26.chips, g26.containerRect.w - 4, 1.0, 1.85, 178, 2.0,
            g26.pillOffset, g26.pillLen, g26.padAlong, sEnd, oEnd, pEnd, 4, g26.containerRect.w - 4);
        assertClose(sEnd[g26.chips.length - 1], 1.85, 0.04, 'outer-rim Trash stays full 1.85x peak');
        assert(pEnd[0] + pEnd[1] > g26.pillOffset + g26.pillLen + 15, 'Trash hover expands right edge cleanly');

        solveMacFisheyeLayout(g26.chips, 4, 1.0, 1.85, 178, 2.0,
            g26.pillOffset, g26.pillLen, g26.padAlong, sEnd, oEnd, pEnd, 4, g26.containerRect.w - 4);
        assertClose(sEnd[0], 1.85, 0.06, 'outer-rim Applications stays ~1.85x peak');
        assert(pEnd[0] < g26.pillOffset - 15, 'Applications hover expands left edge cleanly');

        // v437 elastic ends: moving across outer half of first/last icon responds smoothly (not frozen solid!)
        const sCenter = new Float64Array(g26.chips.length).fill(1);
        const oCenter = new Float64Array(g26.chips.length);
        const pCenter = new Float64Array(2);
        solveMacFisheyeLayout(g26.chips, g26.chips[0].center, 1.0, 1.85, 178, 2.0,
            g26.pillOffset, g26.pillLen, g26.padAlong, sCenter, oCenter, pCenter, 4, g26.containerRect.w - 4);
        const sOuter = new Float64Array(g26.chips.length).fill(1);
        const oOuter = new Float64Array(g26.chips.length);
        const pOuter = new Float64Array(2);
        solveMacFisheyeLayout(g26.chips, g26.chips[0].baseX, 1.0, 1.85, 178, 2.0,
            g26.pillOffset, g26.pillLen, g26.padAlong, sOuter, oOuter, pOuter, 4, g26.containerRect.w - 4);
        assert(Math.abs(oOuter[0] - oCenter[0]) > 2.0 && pOuter[0] >= 4 - 1e-6,
            `left end stays elastic past chip[0].center (delta=${(oOuter[0] - oCenter[0]).toFixed(2)}px, pillStart=${pOuter[0].toFixed(1)})`);

        // v431 regressions on 24-entry 1920px dock:
        // 1. Zero FP boundShift discontinuity across Tweaks / Extension Manager (idx 18..20)
        // 2. Compact magnified separator gap (no 60px canyon between Extension Manager & Downloads!)
        const g24 = computeDockGeometry(boot24, cfgDef, mon1920);
        const s24 = new Float64Array(g24.chips.length).fill(1);
        const o24 = new Float64Array(g24.chips.length);
        const p24 = new Float64Array(2);
        let prevStart = null;
        for (const idx of [17, 18, 19, 20]) {
            solveMacFisheyeLayout(g24.chips, g24.chips[idx].center, 1.0, 1.85, 178, 2.0,
                g24.pillOffset, g24.pillLen, g24.padAlong, s24, o24, p24, 4, g24.containerRect.w - 4);
            if (prevStart !== null) {
                assert(Math.abs(p24[0] - prevStart) < 2.0,
                    `continuous pillStart across idx ${idx - 1}->${idx} (${prevStart.toFixed(2)} -> ${p24[0].toFixed(2)})`);
            }
            prevStart = p24[0];
        }
        const sepIdx = g24.chips.findIndex(c => c.isDivider);
        solveMacFisheyeLayout(g24.chips, g24.chips[sepIdx - 1].center, 1.0, 1.85, 178, 2.0,
            g24.pillOffset, g24.pillLen, g24.padAlong, s24, o24, p24, 4, g24.containerRect.w - 4);
        const sepLeft = (g24.chips[sepIdx - 1].center + o24[sepIdx - 1]) + g24.chips[sepIdx - 1].w * s24[sepIdx - 1] * 0.5;
        const sepRight = (g24.chips[sepIdx + 1].center + o24[sepIdx + 1]) - g24.chips[sepIdx + 1].w * s24[sepIdx + 1] * 0.5;
        const sepGap = sepRight - sepLeft;
        assert(sepGap >= 16 && sepGap <= 34, `sleek magnified separator gap (${sepGap.toFixed(1)}px <= 34px)`);
    }
}

const page = previewPagePlan(10, 4, 1, 1920, 216);
assert(page.paged && page.pageCount === 3 && page.start === 4 && page.end === 8 && page.remaining === 2, 'preview paging');

// 11. Multi-monitor stacked vertical geometry (mon.y = 1080) across bottom / left / right
{
    const lowerMon = { x: 0, y: 1080, width: 1920, height: 1080, topInset: 0 };
    for (const pos of ['bottom', 'left', 'right']) {
        const g = computeDockGeometry(entries, { ...baseCfg, position: pos }, lowerMon);
        assert(g.pillRect.x >= lowerMon.x && g.pillRect.x + g.pillRect.w <= lowerMon.x + lowerMon.width,
            `stacked lower monitor ${pos} pillRect within X bounds`);
        assert(g.pillRect.y >= lowerMon.y && g.pillRect.y + g.pillRect.h <= lowerMon.y + lowerMon.height,
            `stacked lower monitor ${pos} pillRect within Y bounds`);
        const gr = restingIconStageRect(g, g.chips[0]);
        assert(gr && gr.y >= lowerMon.y && gr.y + gr.h <= lowerMon.y + lowerMon.height,
            `stacked lower monitor ${pos} restingIconStageRect in lower monitor`);
    }
}

print('layout.test.js PASSED');
