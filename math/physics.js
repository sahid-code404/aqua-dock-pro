// Damped springs and ballistic icon motion. Times are in seconds for springs
// and milliseconds for the user-facing animation durations.

const TWO_PI = 2 * Math.PI;
const SETTLE_POS_EPS = 0.0015;
const SETTLE_VEL_EPS = 0.015;

/**
 * Exact closed-form step of a damped harmonic oscillator:
 *   x'' + 2 * zeta * omega * x' + omega^2 * (x - target) = 0
 *
 * Writes updated (x, v) directly into pre-allocated Float64Arrays at index `idx`
 * to eliminate GC allocations inside the compositor frame loop.
 *
 * @returns {boolean} true if still moving, false once analytically settled.
 */
export function stepSpringArray(posArr, velArr, idx, target, omega, zeta, dtSec,
    posEps = SETTLE_POS_EPS, velEps = SETTLE_VEL_EPS) {
    const y0 = posArr[idx] - target;
    const v0 = velArr[idx];

    if (Math.abs(y0) < posEps && Math.abs(v0) < velEps) {
        posArr[idx] = target;
        velArr[idx] = 0;
        return false;
    }

    if (!(dtSec > 0)) return true;
    const dt = dtSec;
    const a = zeta * omega;
    const k = omega * omega;
    const disc = a * a - k;
    // Transition matrix of the homogeneous system in target-relative coordinates.
    let c, i;
    if (Math.abs(disc) < 1e-6 * k) {
        c = Math.exp(-a * dt);
        i = c * dt;
    } else if (disc > 0) {
        // Combine decay with each root before exponentiating. This stays finite
        // after long pauses where exp(-a*t) * cosh(s*t) would be 0 * Infinity.
        const s = Math.sqrt(disc);
        const slow = Math.exp(-k / (a + s) * dt);
        const fast = Math.exp(-(a + s) * dt);
        c = (slow + fast) * 0.5;
        i = (slow - fast) / (2 * s);
    } else {
        const s = Math.sqrt(-disc);
        const decay = Math.exp(-a * dt);
        c = decay * Math.cos(s * dt);
        i = decay * Math.sin(s * dt) / s;
    }
    const y1 = y0 * c + (v0 + a * y0) * i;
    const v1 = v0 * c - (a * v0 + k * y0) * i;

    if (Math.abs(y1) < posEps && Math.abs(v1) < velEps) {
        posArr[idx] = target;
        velArr[idx] = 0;
        return false;
    }

    posArr[idx] = target + y1;
    velArr[idx] = v1;
    return true;
}

/**
 * Map user config (animation-smoothness ms, spring-tension, spring-damping)
 * to crisp analytical spring frequency (rad/s) and damping ratio.
 */
export function magnificationSpringParams(cfg) {
    const tauMs = Math.max(5, Math.min(300, cfg?.tau ?? 45));
    const tension = Math.max(0.1, Math.min(1.0, cfg?.springTension ?? 0.85));
    const damping = Math.max(0.2, Math.min(1.0, cfg?.springDamping ?? 0.82));
    // A shorter response time or higher tension increases the natural frequency.
    const responseSec = (tauMs / 1000) * (3.2 - 1.5 * tension);
    const omega = TWO_PI / Math.max(0.055, Math.min(0.60, responseSec));
    const zeta = 0.65 + 0.45 * damping;
    return { omega, zeta };
}

export class ScalarSpring {
    constructor(initial = 0) {
        this._pos = new Float64Array([initial]);
        this._vel = new Float64Array([0]);
        this.target = initial;
    }

    go(target) {
        this.target = target;
    }

    snap(value) {
        this._pos[0] = value;
        this._vel[0] = 0;
        this.target = value;
    }

    value() {
        return this._pos[0];
    }

    active() {
        return Math.abs(this._pos[0] - this.target) >= SETTLE_POS_EPS || Math.abs(this._vel[0]) >= SETTLE_VEL_EPS;
    }

    step(omega, zeta, dtSec) {
        return stepSpringArray(this._pos, this._vel, 0, this.target, omega, zeta, dtSec);
    }
}

export const LAUNCH_HOP_MS = 700;
const ATTENTION_BURST_PERIOD_MS = 2000;
const ATTENTION_HOPS = [
    { dur: 500, scale: 1.0 },
    { dur: 326, scale: 0.5 },
    { dur: 212, scale: 0.25 },
];
const STACK_HOP_MS = 340;

// Amplitude scales with the dock cell. A 68 px cell gives an 18 px hop.
export function liquidnixBounceHeight(cell = 68) {
    return (Math.max(24, Number(cell) || 68) - 8) * 0.2 + 6;
}

function evalParabolicHop(phase, height, out) {
    out.y = height * 4 * phase * (1 - phase);
    out.done = false;
    return out;
}

// Reuse the caller's output. A positive restMs allows the frame clock to sleep.
export function evaluateBounce(mode, elapsedMs, height, decay, stopAtMs, out) {
    out.y = out.restMs = 0;
    out.sx = out.sy = 1;
    out.done = true;
    if (height <= 0.5 || elapsedMs < 0) return out;

    if (mode === 'launch' || mode === 'once') {
        const limit = mode === 'once' ? LAUNCH_HOP_MS : stopAtMs ?? LAUNCH_HOP_MS * 20;
        if (elapsedMs >= limit) return out;
        return evalParabolicHop((elapsedMs % LAUNCH_HOP_MS) / LAUNCH_HOP_MS, height, out);
    }

    if (mode === 'attention') {
        const maxMs = ATTENTION_BURST_PERIOD_MS * 3;
        if (elapsedMs >= maxMs) return out;
        let local = elapsedMs % ATTENTION_BURST_PERIOD_MS;
        for (let k = 0; k < ATTENTION_HOPS.length; k++) {
            const hop = ATTENTION_HOPS[k];
            if (local < hop.dur)
                return evalParabolicHop(local / hop.dur, height * hop.scale, out);
            local -= hop.dur;
        }
        out.restMs = ATTENTION_BURST_PERIOD_MS - elapsedMs % ATTENTION_BURST_PERIOD_MS;
        out.done = elapsedMs + out.restMs >= maxMs;
        return out;
    }

    // Folder arrivals lose energy after each landing. Flight time scales with sqrt(height).
    const d = Math.max(0.30, Math.min(0.95, decay));
    const sqrtD = Math.sqrt(d);
    let rem = elapsedMs;
    let hopDur = STACK_HOP_MS;
    let hopH = height * 0.48;
    for (let k = 0; k < 3; k++) {
        if (hopH < 0.8) break;
        if (rem < hopDur) {
            const u = rem / hopDur;
            const arc = 4 * u * (1 - u);
            out.y = hopH * arc;
            out.sy = 1 + arc * 0.015;
            out.sx = 1 / out.sy;
            out.done = false;
            return out;
        }
        rem -= hopDur;
        hopDur *= sqrtD;
        hopH *= d;
    }
    return out;
}

// Travel time scales with the square root of remaining distance, keeping
// peak acceleration comparable when a gesture reverses partway through.
export function travelDurationMs(distancePx) {
    return Math.round(Math.max(72, Math.min(265, 44 + 18 * Math.sqrt(Math.abs(distancePx)))));
}
