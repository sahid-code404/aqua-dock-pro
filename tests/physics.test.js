// Deep mathematical verification of analytical springs and parabolic bounces.
// Validates closed-form solutions against tiny-step (1e-6 s) Euler integration across
// underdamped, critically damped, and overdamped regimes with mid-flight reversals.

import {
    LAUNCH_HOP_MS,
    ScalarSpring,
    evaluateBounce,
    liquidnixBounceHeight,
    travelDurationMs,
    magnificationSpringParams,
    stepSpringArray,
} from '../math/physics.js';

function assert(cond, msg) {
    if (!cond) throw new Error(`FAIL: ${msg}`);
}
function assertClose(a, b, eps, msg) {
    if (!Number.isFinite(a) || Math.abs(a - b) > eps)
        throw new Error(`FAIL: ${msg} (got ${a}, expected ${b}, diff ${Math.abs(a - b)})`);
}

// 1. Exact analytical spring vs 1e-6 s numerical integration in all 3 damping regimes
for (const [label, mass, stiffness, damping] of [
    ['overdamped', 1, 100, 30],
    ['critically damped', 1, 100, 20],
    ['underdamped', 1, 300, 12],
]) {
    const omega = Math.sqrt(stiffness / mass);
    const zeta = (damping / mass) / (2 * omega);
    const pos = new Float64Array([0]);
    const vel = new Float64Array([0]);
    let x = 0, v = 0;
    const h = 1e-6;

    for (const [target, duration] of [[1.0, 0.09], [0.25, 0.17], [1.8, 0.11]]) {
        stepSpringArray(pos, vel, 0, target, omega, zeta, duration * 0.4);
        stepSpringArray(pos, vel, 0, target, omega, zeta, duration * 0.6);

        const steps = Math.round(duration / h);
        for (let i = 0; i < steps; i++) {
            const acc = (-stiffness * (x - target) - damping * v) / mass;
            v += h * acc;
            x += h * v;
        }
        assertClose(pos[0], x, 2e-4, `${label} position at target=${target}`);
        assertClose(vel[0], v, 2e-3, `${label} velocity at target=${target}`);
    }
}

// 2. Refresh-rate invariance: 60Hz vs 120Hz vs 240Hz must converge identically
{
    const runAtFps = fps => {
        const pos = new Float64Array([1.0]);
        const vel = new Float64Array([0.0]);
        const dt = 1 / fps;
        const frames = Math.round(0.25 * fps);
        for (let i = 0; i < frames; i++)
            stepSpringArray(pos, vel, 0, 2.0, 22, 0.85, dt);
        return { x: pos[0], v: vel[0] };
    };
    const r60 = runAtFps(60);
    const r120 = runAtFps(120);
    const r240 = runAtFps(240);
    assertClose(r60.x, r120.x, 1e-6, '60Hz vs 120Hz exact invariance');
    assertClose(r120.x, r240.x, 1e-6, '120Hz vs 240Hz exact invariance');
    assertClose(r60.v, r240.v, 1e-5, '60Hz vs 240Hz velocity invariance');
}

// 3. Spring settles cleanly to exact target & zero velocity
{
    const pos = new Float64Array([1.0]);
    const vel = new Float64Array([0.0]);
    let steps = 0;
    while (stepSpringArray(pos, vel, 0, 2.0, 40, 0.85, 1 / 120) && steps < 500) steps++;
    assertClose(pos[0], 2.0, 1e-9, 'settled value snaps exactly to target');
    assertClose(vel[0], 0, 1e-9, 'settled velocity snaps to 0');
}

// A long gap must settle even an overdamped spring without Infinity * 0.
{
    const pos = new Float64Array([40]);
    const vel = new Float64Array([-800]);
    assert(!stepSpringArray(pos, vel, 0, 10, 90, 2, 10), 'long gap settles');
    assert(pos[0] === 10 && vel[0] === 0, 'finite overdamped endpoint');
}

// 5. Analytic parabolic bounce & area preservation (sx * sy === 1)
{
    const out = { y: 0, sx: 1, sy: 1, done: false };
    evaluateBounce('launch', 0, 48, 0.5, null, out);
    assertClose(out.y, 0, 1e-9, 'launch t=0 grounded');
    assertClose(out.sx * out.sy, 1, 1e-9, 'area preservation at takeoff');

    // Exact LiquidNix launch_hop amplitude: (cell - 8) * 0.2 + 6 == 18.0 at cell=68, pure vertical (sx=sy=1)
    assertClose(liquidnixBounceHeight(68), 18, 1e-9, 'liquidnixBounceHeight(68) === 18');
    evaluateBounce('launch', LAUNCH_HOP_MS * 0.5, 48, 0.5, null, out);
    assertClose(out.y, 48, 1e-9, 'launch peak height exact');
    assertClose(out.sx, 1, 1e-9, 'LiquidNix pure vertical sx=1');
    assertClose(out.sy, 1, 1e-9, 'LiquidNix pure vertical sy=1');

    evaluateBounce('launch', LAUNCH_HOP_MS, 48, 0.5, LAUNCH_HOP_MS, out);
    assert(out.done && out.y === 0, 'launch finishes cleanly at stopAtMs');

    evaluateBounce('attention', 250, 40, 0.5, null, out);
    assertClose(out.y, 40, 1e-6, 'attention hop 1 peak (500ms)');
    evaluateBounce('attention', 500 + 326 * 0.5, 40, 0.5, null, out);
    assertClose(out.y, 20, 1e-6, 'attention hop 2 peak (326ms @ 0.5x)');
    evaluateBounce('attention', 500 + 326 + 212 * 0.5, 40, 0.5, null, out);
    assertClose(out.y, 10, 1e-6, 'attention hop 3 peak (212ms @ 0.25x)');
    evaluateBounce('attention', 1500, 40, 0.5, null, out);
    assertClose(out.y, 0, 1e-9, 'attention rests between bursts');
    assert(!out.done && out.restMs === 500, 'wake at the next attention burst');
    evaluateBounce('attention', 2000, 40, 0.5, null, out);
    assert(!out.done && out.restMs === 0, 'reused output clears the rest interval at takeoff');
    evaluateBounce('attention', 4000 + 500 + 326 + 212, 40, 0.5, null, out);
    assert(out.done && out.y === 0, 'final attention landing needs no further wake');

    // Unified single hop ('once') matches exact 'launch' peak height & duration (apps & Trash)
    const outOnce = { y: 0, sx: 1, sy: 1, done: false };
    evaluateBounce('once', LAUNCH_HOP_MS * 0.5, 48, 0.5, null, outOnce);
    assertClose(outOnce.y, 48, 1e-9, 'once hop peak matches launch peak');
    evaluateBounce('once', LAUNCH_HOP_MS + 1, 48, 0.5, null, outOnce);
    assert(outOnce.done && outOnce.y === 0, 'once hop terminates after 1 hop');

    // Distinct gentle 'stack' settle pulse for Downloads / folder stacks
    evaluateBounce('stack', 170, 48, 0.5, null, out);
    assert(out.y > 10 && out.y < 28 && !out.done, 'stack settle bounce is gentler than app hop');
    evaluateBounce('stack', 5000, 48, 0.5, null, out);
    assert(out.done && out.y === 0, 'stack bounce terminates');
}

// 6. Parameter mappers
const p = magnificationSpringParams({ tau: 45, springTension: 0.85, springDamping: 0.82 });
assert(p.omega > 10 && p.omega < 120 && p.zeta > 0.5, 'spring params within sane physical bounds');
assert(travelDurationMs(-48) === travelDurationMs(48), 'travel is symmetric across edges');
assert(travelDurationMs(8) < travelDurationMs(48), 'short reverse finishes sooner');
assert(travelDurationMs(0) >= 60 && travelDurationMs(4000) <= 270, 'travel bounded');
assert(travelDurationMs(80) >= 140 && travelDurationMs(80) <= 340, 'travelDurationMs bounded');

// 7. ScalarSpring ProMotion envelope: instant frame-0 launch velocity, momentum reversal, monotonic collapse
{
    const s = new ScalarSpring(0);
    s.go(1);
    assert(s.active(), 'ScalarSpring active after go(1)');
    s.step(32, 0.98, 0.016);
    assert(s.value() > 0.08, `ScalarSpring launches briskly on frame 1 (got ${s.value().toFixed(3)})`);
    for (let i = 0; i < 60; i++) s.step(32, 0.98, 0.016);
    assertClose(s.value(), 1.0, 1e-4, 'ScalarSpring settles cleanly to 1.0');
    assert(!s.active(), 'ScalarSpring deactivates cleanly once settled');

    // Strictly monotonic collapse with zeta >= 1.0 (never undershoots < 0)
    s.go(0);
    for (let i = 0; i < 60; i++) {
        s.step(32, 1.02, 0.016);
        assert(s.value() >= -1e-6, `ScalarSpring collapse never undershoots (${s.value()})`);
    }
    assertClose(s.value(), 0, 1e-4, 'ScalarSpring settles cleanly to 0');
}

print('physics.test.js PASSED');
