// Lifecycle, memory-leak prevention, magZone regression & autohide policy tests.

import GLib from 'gi://GLib';

import { ModalSession, SignalGroup, TimeoutGroup, applyAlpha, hasActiveAquaModal, isSafeUri, resetRuntimeState } from '../core/utils.js';
import {
    computeDockGeometry,
    hasFullscreenWindowOnMonitor,
    rectsOverlap,
} from '../math/layout.js';
import { AnimationEngine } from '../dock/animationEngine.js';

function assert(cond, msg) {
    if (!cond) throw new Error(`FAIL: ${msg}`);
}

// 1. Removing workspace subscriptions preserves unrelated handlers.
{
    let nextId = 1;
    const active = new Set();
    const objA = {
        connect: () => { const id = nextId++; active.add(id); return id; },
        disconnect: id => active.delete(id),
    };
    const objB = {
        connect: () => { const id = nextId++; active.add(id); return id; },
        disconnect: id => active.delete(id),
    };

    const sg = new SignalGroup();
    sg.connect(objA, 'a', () => {});
    sg.connect(objA, 'b', () => {});
    sg.connect(objB, 'c', () => {});
    assert(active.size === 3, '3 signals connected');

    sg.disconnectFor(objA);
    assert(active.size === 1, 'disconnectFor removes remaining objA signals');

    sg.disconnectAll();
    assert(active.size === 0, 'disconnectAll leaves zero leaked handlers');
}

// 2. TimeoutGroup named replacement & zero-leak removeAll
{
    const tg = new TimeoutGroup();
    let count = 0;
    tg.addOnce(5000, () => { count++; }, 'k');
    tg.addOnce(5000, () => { count++; }, 'k'); // replaces previous
    tg.cancel('k');
    tg.addIdle(() => { count++; }, GLib.PRIORITY_LOW, 'idle');
    tg.removeAll();
    tg.addBeforeRedraw(() => count++, 'refresh');
    tg.addOnce(0, () => count += 2, 'refresh');
    await new Promise(resolve => tg.addIdle(resolve, GLib.PRIORITY_LOW));
    assert(count === 2 && !tg.has('refresh'), 'timeout replaces the idle fallback for a redraw');
    tg.addBeforeRedraw(() => count++, 'refresh');
    tg.cancel('refresh');
    await new Promise(resolve => tg.addIdle(resolve));
    assert(count === 2, 'cancelling the redraw also cancels its idle fallback');
}

// 3. applyAlpha & isSafeUri
assert(applyAlpha('rgb(100, 150, 200)', 0.5) === 'rgba(100,150,200,0.500)', 'applyAlpha rgb');
assert(applyAlpha('#ff0080', 0.25) === 'rgba(255,0,128,0.250)', 'applyAlpha hex');
assert(isSafeUri('https://gnome.org') && isSafeUri('trash:///') && !isSafeUri('javascript:x'), 'isSafeUri');

// 4. Regression test for old magZone stuck-at-0x0 bug on second hover!
{
    const magZone = {
        x: 0, y: 0, w: 0, h: 0, visible: false,
        set_position(x, y) { this.x = x; this.y = y; },
        set_size(w, h) { this.w = w; this.h = h; },
        show() { this.visible = true; },
        hide() { this.visible = false; },
    };
    const pill = {
        x: 0, y: 0, w: 0, h: 0,
        set_position(x, y) { this.x = x; this.y = y; },
        set_size(w, h) { this.w = w; this.h = h; },
    };
    const cfg = {
        position: 'bottom', alignment: 'center', edgeMargin: 5,
        iconSize: 60, iconSpacing: 8, padCross: 12, dockH: 84,
        pillThicknessAuto: true, dockRadius: 26, zoomMax: 2.0,
        zoomRange: 150, magnificationCurve: 2.0, hoverLift: 12,
        bounceHeight: 48, bounceDecay: 0.5, autoShrinkToFit: true,
        tau: 45, springTension: 0.85, springDamping: 0.82,
    };
    const entries = [
        { key: 'app:a', kind: 'app' },
        { key: 'app:b', kind: 'app' },
        { key: 'app:c', kind: 'app' },
    ];
    const items = entries.map(() => ({
        applyTransform() {},
    }));
    const mon = { x: 0, y: 0, width: 1920, height: 1080, topInset: 32 };
    const geom = computeDockGeometry(entries, cfg, mon);

    let settledCount = 0;
    const engine = new AnimationEngine({
        container: { mapped: false },
        pill,
        magZone,
        getConfig: () => cfg,
        onSettled: () => { settledCount++; },
    });
    engine.setModel(geom, items);

    // Simulate hover -> settle -> re-hover (the exact sequence that broke old AquaDockPro)
    engine._applyFrame(1_000_000, 0.016);
    engine._pointerAlong = geom.chips[1].center;
    engine._fish.snap(1);
    engine._applyFrame(1_016_000, 0.05);
    assert(magZone.visible && magZone.w > 0 && magZone.h > 0, 'magZone active on first hover');

    engine.snapToRest();
    assert(!magZone.visible && magZone.w === 0 && magZone.h === 0, 'magZone collapsed at rest');
    assert(settledCount >= 1, 'onSettled invoked cleanly');

    // Second hover WITHOUT calling setModel() again: magZone MUST re-expand!
    engine._pointerAlong = geom.chips[1].center;
    engine._fish.snap(1);
    engine._applyFrame(2_016_000, 0.05);
    assert(magZone.visible && magZone.w > 0 && magZone.h > 0, 'magZone re-expands on second hover (regression fixed!)');
    const waveTop = engine.getLiveWaveOuterEdge();
    assert(Number.isFinite(waveTop) && waveTop < geom.containerRect.y,
        `getLiveWaveOuterEdge reflects live magnified peak (${waveTop} < ${geom.containerRect.y})`);

    // Insert an app under a stationary pointer. The new container has a different origin.
    const visibleLayout = (layout, first) => {
        const centers = items.map((_, i) => {
            const rect = engine.getChipVisualRect(first + i);
            return rect.x + rect.w / 2;
        });
        return [layout.containerRect.x + pill.translation_x, pill.w, ...centers];
    };
    const before = visibleLayout(geom, 0);
    const previous = engine.snapshotLayout();
    const next = computeDockGeometry([{ key: 'new', kind: 'app' }, ...entries], cfg, mon);
    engine.retargetPointer(geom.containerRect.x + geom.chips[1].center - next.containerRect.x);
    engine.setModel(next, [{ applyTransform() {} }, ...items]);
    const target = visibleLayout(next, 1);
    engine.glideFrom(previous);
    const matches = expected => visibleLayout(next, 1).every((x, i) => Math.abs(x - expected[i]) <= 1);
    assert(matches(before), 'magnified icon centers and glass stay in place on the first frame');
    for (let t = 0; t < 60; t++) engine._applyFrame(3_000_000 + t * 16_000, 0.016);
    assert(matches(target), 'magnified icons and glass settle at their new positions');
    engine.holdIndex(2);
    engine.setModel(geom, items);
    assert(engine._heldIndex === 1 && engine._lastActivePointer === geom.chips[1].center,
        'keyboard focus follows the same app through a reorder');

    engine.destroy();
}

// Bounce-only ticks touch individual icons and sleep between attention bursts.
{
    const cfg = { iconSize: 48, iconSpacing: 8, dockRadius: 20, pillThicknessAuto: true };
    const entries = ['a', 'b', 'c'].map(key => ({ key, kind: 'app' }));
    const geom = computeDockGeometry(entries, cfg, { x: 0, y: 0, width: 1920, height: 1080 });
    const engine = new AnimationEngine({
        container: { mapped: true, get_stage: () => ({}) },
        getConfig: () => cfg,
    });
    engine._timeline = { set_actor() {}, start() {}, stop() {} };
    const updates = new Map();
    engine.setModel(geom, entries.map(({ key }) => ({
        applyTransform(_scale, _offset, _lift, y) { updates.set(key, y); },
    })));

    // Drive time manually while checking real GLib source lifetimes without sleeps.
    const clock = GLib.get_monotonic_time;
    const context = GLib.MainContext.default();
    let now = 1_000_000, nextWake;
    const tick = ms => {
        updates.clear();
        now += ms * 1000;
        engine._onTick();
    };
    try {
        GLib.get_monotonic_time = () => now;
        engine.startBounce('b', 'attention', 40);
        tick(250);
        assert(updates.size === 1 && updates.get('b') === 40, 'only the bouncing icon receives a transform');
        const startUs = engine._bounces.get('b').startUs;
        engine.startBounce('b', 'attention', 40);
        assert(engine._bounces.get('b').startUs === startUs, 'attention repeats do not reset a hop in flight');
        tick(850);
        const wake = engine._wakeId;
        assert(!engine.isRunning && wake && context.find_source_by_id(wake), 'attention sleeps after landing');
        engine.startBounce('c', 'once', 40);
        assert(engine.isRunning && !context.find_source_by_id(wake), 'new bounce cancels pending wake');
        tick(350);
        assert(engine.isRunning && updates.get('c') === 40, 'active hop keeps the clock running');
        tick(350);
        nextWake = engine._wakeId;
        assert(!engine.isRunning && nextWake && context.find_source_by_id(nextWake) && updates.get('c') === 0,
            'clock sleeps again after the final landing transform');
    } finally {
        GLib.get_monotonic_time = clock;
        engine.destroy();
    }
    assert(!context.find_source_by_id(nextWake), 'destroy removes pending wake');
}

// 5. Autohide AABB overlap & fullscreen policy
assert(rectsOverlap({ x: 500, y: 1000, w: 600, h: 80 }, { x: 0, y: 0, w: 1920, h: 1040 }), 'overlapping window detected');
assert(!rectsOverlap({ x: 500, y: 1000, w: 600, h: 80 }, { x: 0, y: 0, w: 1920, h: 990 }), 'non-overlapping window ignored');

const fakeWs = { id: 1 };
const fsWin = {
    minimized: false,
    is_fullscreen: () => true,
    get_monitor: () => 0,
    is_on_all_workspaces: () => false,
    get_workspace: () => fakeWs,
};
assert(hasFullscreenWindowOnMonitor([fsWin], 0, fakeWs), 'fullscreen window detected on monitor 0');
assert(!hasFullscreenWindowOnMonitor([fsWin], 1, fakeWs), 'fullscreen window isolated from monitor 1');
assert(!hasFullscreenWindowOnMonitor([{ ...fsWin, minimized: true }], 0, fakeWs), 'minimized fullscreen ignored');

// 6. v434 regressions: unified external drag pill expansion + drag shifts + WYSIWYG rect + zoom=1 hitZone sync
{
    const hitZone = {
        x: 0, y: 0, w: 0, h: 0, visible: true,
        set_position(x, y) { this.x = x; this.y = y; },
        set_size(w, h) { this.w = w; this.h = h; },
    };
    const magZone = {
        x: 0, y: 0, w: 0, h: 0, visible: false,
        set_position(x, y) { this.x = x; this.y = y; },
        set_size(w, h) { this.w = w; this.h = h; },
        show() { this.visible = true; },
        hide() { this.visible = false; },
    };
    const pill = {
        x: 0, y: 0, w: 0, h: 0, translation_x: 0, translation_y: 0,
        set_position(x, y) { this.x = x; this.y = y; },
        set_size(w, h) { this.w = w; this.h = h; },
    };
    const cfg = {
        position: 'bottom', alignment: 'center', edgeMargin: 5,
        iconSize: 60, iconSpacing: 8, padCross: 12, dockH: 84,
        pillThicknessAuto: true, dockRadius: 26, zoomMax: 1.0,
        zoomRange: 150, magnificationCurve: 2.0, hoverLift: 0,
        bounceHeight: 48, bounceDecay: 0.5, autoShrinkToFit: true,
        tau: 45, springTension: 0.85, springDamping: 0.82,
    };
    const entries = [
        { key: 'app:a', kind: 'app' },
        { key: 'app:b', kind: 'app' },
        { key: 'app:c', kind: 'app' },
    ];
    const lastTransforms = entries.map(() => ({ scale: 1, offset: 0 }));
    const items = entries.map((_, i) => ({
        applyTransform(s, o) { lastTransforms[i] = { scale: s, offset: o }; },
    }));
    const mon = { x: 0, y: 0, width: 1920, height: 1080, topInset: 32 };
    const geom = computeDockGeometry(entries, cfg, mon);

    const engine = new AnimationEngine({
        container: { mapped: false },
        pill,
        hitZone,
        magZone,
        getConfig: () => cfg,
    });
    engine.setModel(geom, items);

    // zoomMax === 1 hover enter & leave MUST update _hoverBoundsReady cleanly even when pill size never changed
    engine._pointerAlong = geom.chips[1].center;
    engine._applyFrame(1_000_000, 0.016);
    assert(engine._hoverBoundsReady === true, 'zoom=1 hover enter marks _hoverBoundsReady');
    engine._pointerAlong = null;
    engine._applyFrame(1_016_000, 0.016);
    assert(engine._hoverBoundsReady === false, 'zoom=1 hover leave clears _hoverBoundsReady immediately');

    // External Launchpad drag expansion drives pill + dragShifts + getChipVisualRect seamlessly
    const baseRect0 = engine.getChipVisualRect(0);
    engine.setDragShiftTarget(0, -34);
    engine.setDragShiftTarget(1, 34);
    engine.setDragShiftTarget(2, 34);
    engine.setExternalPillExtra(68, true);
    for (let t = 0; t < 30; t++) engine._applyFrame(2_000_000 + t * 16_000, 0.016);
    assert(pill.w >= Math.round(geom.pillLen + 66), `external pill expanded (${pill.w} vs ${geom.pillLen + 68})`);
    assert(Math.abs(lastTransforms[0].offset - (-34)) < 0.5, `chip 0 parted left (${lastTransforms[0].offset})`);
    assert(Math.abs(lastTransforms[1].offset - 34) < 0.5, `chip 1 parted right (${lastTransforms[1].offset})`);
    const shiftedRect0 = engine.getChipVisualRect(0);
    assert(Math.abs((shiftedRect0.x - baseRect0.x) - (-34)) <= 1, 'getChipVisualRect reflects active dragShift');
    assert(hitZone.w >= Math.round(geom.pillLen + 66), 'hitZone tracks expanded external pill');

    engine.clearDragShiftsImmediate();
    assert(pill.w === Math.round(geom.pillLen), `pill restored cleanly after clearDragShiftsImmediate (${pill.w})`);
    assert(Math.abs(lastTransforms[0].offset) < 0.01, 'chip 0 offset restored to 0');
    assert(hitZone.w === Math.round(geom.pillLen), 'hitZone tightened cleanly after external drag clear');

    // v435 regression: fluid sibling + pill layout delta glide (app open/close) + sub-pixel pill translation
    engine.seedLayoutDeltas(new Float64Array([-30, 30, 30]), 24, -48);
    assert(Math.abs(lastTransforms[0].offset - (-30)) < 0.5, 'seedLayoutDeltas starts at exact prior offset (0px jump)');
    assert(Math.abs(pill.translation_x - (geom.pillOffset + 24)) < 1, 'pill starts at prior stage start');
    for (let t = 0; t < 50; t++) engine._applyFrame(3_000_000 + t * 16_000, 0.016);
    assert(Math.abs(lastTransforms[0].offset) < 0.2, 'sibling offset glides smoothly to 0');
    assert(Math.abs(pill.translation_x - geom.pillOffset) < 0.2 && pill.w === Math.round(geom.pillLen),
        'pill glides smoothly back to new resting geometry');

    engine.destroy();
}

// 7. v434 regression: ModalSession.push cancels stale swallowRelease before reusing grab
{
    resetRuntimeState();
    const timers = new TimeoutGroup();
    let stageConnected = 0;
    const prevGlobal = globalThis.global;
    globalThis.global = {
        stage: {
            connect() { stageConnected++; return stageConnected; },
            disconnect() { stageConnected--; },
        },
    };
    const fakeMain = {
        pushes: 0,
        pops: 0,
        pushModal() { this.pushes++; return { id: this.pushes }; },
        popModal() { this.pops++; },
    };
    try {
        const ms = new ModalSession(timers, 'test');
        assert(ms.push(fakeMain) && ms.active && hasActiveAquaModal(), 'ModalSession push succeeds');
        ms.swallowRelease(fakeMain, 1, () => false);
        assert(ms.isSwallowing && stageConnected === 1, 'swallowRelease attaches stage capture');
        // Fast re-open within <350ms MUST cancel old swallow listener & keep single modal grab
        assert(ms.push(fakeMain) && ms.active && !ms.isSwallowing && stageConnected === 0,
            'ModalSession.push cancels stale swallowRelease cleanly');
        assert(fakeMain.pushes === 1 && fakeMain.pops === 0, 'reuses single modal without double-push');
        ms.destroy(fakeMain);
        assert(!ms.active && !hasActiveAquaModal() && fakeMain.pops === 1, 'ModalSession destroy pops cleanly');
    } finally {
        timers.removeAll();
        globalThis.global = prevGlobal;
        resetRuntimeState();
    }
}

// 8. v438 regression: 0-icon, 1-icon, 52-icon & negative/stacked monitor AnimationEngine churn
{
    const pill = {
        x: 0, y: 0, w: 0, h: 0, translation_x: 0, translation_y: 0,
        set_position(x, y) { this.x = x; this.y = y; },
        set_size(w, h) { this.w = w; this.h = h; },
        get_stage() { return {}; },
        allocate() {},
    };
    const mkZone = () => ({
        x: 0, y: 0, w: 0, h: 0, visible: false,
        set_position(x, y) { this.x = x; this.y = y; },
        set_size(w, h) { this.w = w; this.h = h; },
        show() { this.visible = true; },
        hide() { this.visible = false; },
    });
    const cfg = {
        position: 'bottom', vertical: false, dockAlignment: 'center',
        iconSize: 48, iconSpacing: 8, dockScale: 1, edgeMargin: 6,
        dockRadius: 20, pillThicknessAuto: true, pillThickness: 64,
        zoomMax: 1.8, zoomRange: 155, magnificationCurve: 2, hoverLift: 8,
        autoShrinkToFit: true, animationSmoothness: 25,
        springTension: 180, springDamping: 20, bounceHeight: 0.45, bounceDecay: 0.65,
    };
    const engine = new AnimationEngine({
        container: { translation_x: 0, translation_y: 0, mapped: false, get_stage: () => ({}) },
        pill, hitZone: mkZone(), magZone: mkZone(),
        getConfig: () => cfg,
    });

    // 0-icon dock on negative-coordinate secondary monitor
    const monNeg = { x: -1920, y: 0, width: 1920, height: 1080, topInset: 0 };
    const g0 = computeDockGeometry([], cfg, monNeg);
    engine.setModel(g0, []);
    engine.setPointer(g0.pillOffset + g0.pillLen * 0.5);
    engine._applyFrame(1_000_000, 0.016);
    assert(Number.isFinite(pill.translation_x) && pill.w >= g0.dockH, '0-icon dock renders finite pill');
    assert(Number.isFinite(engine.getLiveWaveOuterEdge()), '0-icon wave outer edge is finite');

    // 52-icon ultra-crowded dock on stacked lower monitor + holdIndex shrink safety
    const monStack = { x: 0, y: 1200, width: 1920, height: 1080, topInset: 0 };
    const manyEntries = Array.from({ length: 52 }, (_, i) => ({ key: `a${i}`, kind: 'app' }));
    const g52 = computeDockGeometry(manyEntries, cfg, monStack);
    const items52 = manyEntries.map(() => ({ applyTransform() {} }));
    engine.setModel(g52, items52);
    engine.holdIndex(50);
    engine._applyFrame(1_016_000, 0.016);
    assert(pill.w <= g52.containerRect.w, '52-icon magnified pill stays within container');

    // Abruptly shrink to 1 icon while index 50 was held -> must clamp _heldIndex safely
    const g1 = computeDockGeometry([{ key: 'trash', kind: 'trash' }], cfg, monStack);
    engine.setModel(g1, [{ applyTransform() {} }]);
    assert(engine._heldIndex === -1, 'shrinking model clears out-of-range _heldIndex');
    engine.setPointer(g1.chips[0].center);
    for (let t = 0; t < 20; t++) engine._applyFrame(1_100_000 + t * 16_000, 0.016);
    assert(Number.isFinite(engine._scales[0]) && engine._scales[0] > 1.2, '1-icon dock blooms cleanly');

    engine.destroy();
}

// 9. v441 regression: synchronous pill ActorBox allocation prevents 1-frame BMS right-edge lag/kick
{
    const pill = {
        x: 0, y: 0, w: 0, h: 0, allocW: 0, allocH: 0, allocCalls: 0,
        translation_x: 0, translation_y: 0, mapped: true,
        set_position(x, y) { this.x = x; this.y = y; },
        set_size(w, h) { this.w = w; this.h = h; },
        allocate(box) {
            this.allocCalls++;
            this.allocW = box.get_width();
            this.allocH = box.get_height();
        },
    };
    const mkZone = () => ({
        x: 0, y: 0, w: 0, h: 0, visible: false,
        set_position(x, y) { this.x = x; this.y = y; },
        set_size(w, h) { this.w = w; this.h = h; },
        show() { this.visible = true; },
        hide() { this.visible = false; },
    });
    const cfg = {
        position: 'bottom', alignment: 'center', edgeMargin: 2,
        iconSize: 67, iconSpacing: 5, dockH: 82, pillThicknessAuto: true,
        dockRadius: 24, zoomMax: 1.85, zoomRange: 155, magnificationCurve: 2.0,
        hoverLift: 0, bounceHeight: 26, bounceDecay: 0.5, autoShrinkToFit: true,
        tau: 45, springTension: 0.85, springDamping: 0.82,
    };
    const entries = [
        { key: 'apps', kind: 'apps' },
        ...Array.from({ length: 19 }, (_, i) => ({ key: `fav${i}`, kind: 'app' })),
        { key: 'sep1', kind: 'separator' },
        { key: 'run0', kind: 'app' },
        { key: 'sep2', kind: 'separator' },
        { key: 'downloads', kind: 'folder' },
        { key: 'trash', kind: 'trash' },
    ];
    const items = entries.map(() => ({ applyTransform() {} }));
    const mon = { x: 0, y: 0, width: 1920, height: 1200, topInset: 32 };
    const geom = computeDockGeometry(entries, cfg, mon);
    const engine = new AnimationEngine({
        container: { mapped: false },
        pill, hitZone: mkZone(), magZone: mkZone(),
        getConfig: () => cfg,
    });
    engine.setModel(geom, items);
    assert(pill.allocCalls >= 1 && pill.allocW === pill.w, 'initial setModel allocates mapped pill synchronously');

    // Expand onto Trash (rightmost chip): allocated width MUST match target width on every frame!
    const trashCenter = geom.chips[geom.chips.length - 1].center;
    engine.setPointer(trashCenter);
    for (let t = 0; t < 35; t++) {
        engine._applyFrame(1_000_000 + t * 11_000, 0.011);
        assert(pill.allocW === pill.w, `expand frame ${t}: allocW (${pill.allocW}) === w (${pill.w})`);
        const bmsRight = pill.translation_x + pill.allocW;
        const trueRight = engine._pillState[0] + engine._pillState[1];
        assert(Math.abs(bmsRight - trueRight) <= 0.55,
            `expand frame ${t}: right edge locked (${bmsRight.toFixed(2)} vs ${trueRight.toFixed(2)})`);
    }

    // Collapse from Trash: right edge MUST retract monotonically (no outward kick or empty bulge!)
    let prevRight = pill.translation_x + pill.allocW;
    engine.setPointer(null);
    for (let t = 0; t < 40; t++) {
        engine._applyFrame(2_000_000 + t * 11_000, 0.011);
        assert(pill.allocW === pill.w, `collapse frame ${t}: allocW (${pill.allocW}) === w (${pill.w})`);
        const bmsRight = pill.translation_x + pill.allocW;
        const trueRight = engine._pillState[0] + engine._pillState[1];
        assert(Math.abs(bmsRight - trueRight) <= 0.55,
            `collapse frame ${t}: right edge locked (${bmsRight.toFixed(2)} vs ${trueRight.toFixed(2)})`);
        assert(bmsRight <= prevRight + 1e-6,
            `collapse frame ${t}: zero outward kick (${bmsRight.toFixed(2)} > ${prevRight.toFixed(2)})`);
        prevRight = bmsRight;
    }

    // Unmapped pill MUST NOT call allocate()
    pill.mapped = false;
    const beforeCalls = pill.allocCalls;
    engine.setPointer(trashCenter);
    engine._applyFrame(3_000_000, 0.016);
    assert(pill.allocCalls === beforeCalls, 'unmapped pill skips synchronous allocate()');

    engine.destroy();
}

print('lifecycle.test.js PASSED');
