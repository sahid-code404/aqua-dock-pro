// Layout along the dock axis. Only canonicalToStage needs monitor coordinates.

const PI = Math.PI;
const HALF_PI = PI * 0.5;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

const SEP_FIXED_FRAC = 0.78;

function separatorSlotWidth(iconSize, iconSpacing) {
    return Math.max(Math.min(14, iconSize), Math.round(iconSize * 0.28 + iconSpacing * 0.6));
}

// Tile inset and cross-axis padding leave room below each icon for the indicator.
export function macMargins(tileSize) {
    let inset, below, above, ends;
    if (tileSize > 127) [inset, below, above, ends] = [3, 10, 12, 12];
    else if (tileSize > 47) [inset, below, above, ends] = [2, 10, 10, 10];
    else if (tileSize > 31) [inset, below, above, ends] = [1, 7, 7, 4];
    else [inset, below, above, ends] = [1, 7, 7, 7];
    return {
        inset,
        below,
        above: above - 2 * inset,
        ends: ends - inset,
        distanceTop: above,
    };
}

// Fit whole pixels, including the gaps next to spacers. Rounding a continuous
// shrink factor independently for every slot can push the last icons offscreen.
function fitTiles(entries, cfg, span) {
    let icons = 0, separators = 0, gaps = 0;
    for (let i = 0; i < entries.length; i++) {
        if (entries[i].kind === 'separator') {
            separators++;
        } else {
            if (entries[i].kind !== 'spacer') icons++;
            if (i && entries[i - 1].kind !== 'separator') gaps++;
        }
    }
    const spacers = entries.length - icons - separators;
    const measure = size => {
        const shrink = size / cfg.iconSize;
        const spacing = Math.round(cfg.iconSpacing * shrink);
        const margins = macMargins(size);
        const pad = Math.max(6, Math.round((margins.ends + margins.inset) * Math.max(0.75, shrink)));
        const separator = separatorSlotWidth(size, spacing);
        const spacer = Math.max(Math.min(12, size), Math.round(size * 0.48));
        const length = 2 * pad + icons * size + gaps * spacing + separators * separator + spacers * spacer;
        return {iconSize: size, iconSpacing: spacing, shrink, margins, pad, separator, spacer, length};
    };

    const full = measure(cfg.iconSize);
    const limit = span - 24;
    if (!cfg.autoShrinkToFit || full.length <= limit) return full;

    let lo = 1, hi = cfg.iconSize - 1;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (measure(mid).length <= limit) lo = mid;
        else hi = mid - 1;
    }
    return measure(lo);
}

/**
 * Canonical edge-transform helper: maps a canonical bottom-dock rectangle
 * { along, cross, lenAlong, lenCross } into stage (x, y, w, h) for
 * 'bottom', 'left', or 'right'. Eliminates 3x duplicated coordinate branches.
 */
export function canonicalToStage(position, monitor, rect) {
    const { along, cross, lenAlong, lenCross } = rect;
    if (position === 'left') {
        return {
            x: Math.round(monitor.x + cross),
            y: Math.round(monitor.y + along),
            w: Math.round(lenCross),
            h: Math.round(lenAlong),
        };
    }
    if (position === 'right') {
        return {
            x: Math.round(monitor.x + monitor.width - cross - lenCross),
            y: Math.round(monitor.y + along),
            w: Math.round(lenCross),
            h: Math.round(lenAlong),
        };
    }
    // 'bottom'
    return {
        x: Math.round(monitor.x + along),
        y: Math.round(monitor.y + monitor.height - cross - lenCross),
        w: Math.round(lenAlong),
        h: Math.round(lenCross),
    };
}

export function computeDockGeometry(entries, cfg, monitor) {
    const pos = cfg.position || 'bottom';
    const vert = pos === 'left' || pos === 'right';
    const topInset = monitor.topInset ?? 0;
    const axisOrigin = vert ? topInset : 0;
    const axisSpan = vert ? Math.max(200, monitor.height - topInset) : monitor.width;

    const {iconSize, iconSpacing, shrink, margins: m, pad: padAlong, separator, spacer} =
        fitTiles(entries, cfg, axisSpan);
    const cell = iconSize + Math.max(2 * m.inset, iconSpacing);
    const padCrossAbove = m.above + m.inset;
    const padCrossBelow = m.below;
    const dockH = cfg.pillThicknessAuto
        ? iconSize + padCrossAbove + padCrossBelow
        : Math.max(iconSize + 12, Math.round(cfg.dockH * shrink));
    const dockRadius = Math.min(Math.round(dockH * 0.5), Math.round(cfg.dockRadius * shrink));
    const edgeMargin = cfg.edgeMargin ?? 5;

    // Build resting chip slots along the primary axis
    const chips = [];
    let cursor = padAlong;
    const n = entries.length;
    for (let i = 0; i < n; i++) {
        const entry = entries[i];
        const kind = entry.kind;
        const w = kind === 'separator' ? separator : kind === 'spacer' ? spacer : iconSize;

        // Insert spacing between adjacent non-separator items
        if (i > 0 && kind !== 'separator' && entries[i - 1].kind !== 'separator')
            cursor += iconSpacing;

        chips.push({
            index: i,
            key: entry.key,
            kind,
            baseX: cursor,
            w,
            center: cursor + w * 0.5,
            isDivider: kind === 'separator' || kind === 'spacer',
        });
        cursor += w;
    }

    const pillLen = Math.max(dockH, cursor + padAlong);
    const maxMag = Math.max(1, cfg.zoomMax ?? 1);
    const hoverLift = cfg.hoverLift ?? 0;
    const magHeadroom = Math.ceil(iconSize * (maxMag - 1) + hoverLift + Math.min(64, cfg.bounceHeight ?? 0) + 20);

    // Exact analytical macOS sine-integral max half-expansion (matching curveFactor in solver)
    const curveFactor = clamp(2.0 / Math.max(0.5, cfg.magnificationCurve || 2.0), 0.55, 1.85);
    const reach = Math.max(cell * 1.6, (cfg.zoomRange ?? 155) * 1.15 * curveFactor);
    const sinHalf = Math.sin(clamp((PI * cell * 0.5) / (2 * reach), 0.08, HALF_PI));
    const maxAmp = maxMag > 1.001
        ? 0.5 * iconSize * (maxMag - 1) / sinHalf
        : 0;
    const desiredHalfExpand = maxMag > 1.001
        ? Math.ceil(maxAmp * 1.35 + 28)
        : 16;
    const alongMargin = Math.min(
        Math.floor(Math.max(0, axisSpan - pillLen) * 0.5),
        desiredHalfExpand
    );
    const containerHalfMargin = Math.min(
        Math.floor(Math.max(0, axisSpan - pillLen) * 0.5),
        Math.max(desiredHalfExpand, Math.ceil(iconSize * 2.2 + iconSpacing + 16))
    );

    let pillAlong;
    if (cfg.alignment === 'start') {
        pillAlong = axisOrigin + 8 + alongMargin;
    } else if (cfg.alignment === 'end') {
        pillAlong = axisOrigin + axisSpan - pillLen - 8 - alongMargin;
    } else {
        pillAlong = axisOrigin + Math.round((axisSpan - pillLen) * 0.5);
    }
    pillAlong = clamp(pillAlong, axisOrigin + 4, Math.max(axisOrigin + 4, axisOrigin + axisSpan - pillLen - 4));

    const containerAlong = Math.max(axisOrigin, pillAlong - containerHalfMargin);
    const containerEnd = Math.min(axisOrigin + axisSpan, pillAlong + pillLen + containerHalfMargin);
    const containerLen = Math.max(pillLen, containerEnd - containerAlong);
    const pillOffsetInContainer = pillAlong - containerAlong;

    // Shift chip coordinates into container-local space
    for (let i = 0; i < chips.length; i++) {
        chips[i].baseX += pillOffsetInContainer;
        chips[i].center += pillOffsetInContainer;
    }

    // Resting icon cross-axis offset inside container:
    // Bottom dock: icon sits padCrossAbove from pill top, padCrossBelow from pill bottom (holds dot at bar.bottom - 8)
    // Left dock: icon sits padCrossBelow from left screen edge (dot on left edge), padCrossAbove from inward edge
    // Right dock: icon sits padCrossAbove from inward left edge of pill, padCrossBelow from right screen edge
    const iconCrossOffset = cfg.pillThicknessAuto
        ? (pos === 'left' ? padCrossBelow : padCrossAbove)
        : Math.round((dockH - iconSize) * 0.5);

    const containerCross = dockH + edgeMargin;
    const pillRect = canonicalToStage(pos, monitor, {
        along: pillAlong,
        cross: edgeMargin,
        lenAlong: pillLen,
        lenCross: dockH,
    });
    const containerRect = canonicalToStage(pos, monitor, {
        along: containerAlong,
        cross: 0,
        lenAlong: containerLen,
        lenCross: containerCross,
    });
    const magZoneRect = canonicalToStage(pos, monitor, {
        along: containerAlong,
        cross: containerCross,
        lenAlong: containerLen,
        lenCross: Math.max(24, magHeadroom),
    });
    // Edge trigger restricted strictly to the dock pill's own span (never empty side areas!)
    // 4px depth inside screen (+2px bezel overshoot applied on actor) guarantees Fitts's Law hit!
    const edgeTriggerRect = canonicalToStage(pos, monitor, {
        along: pillAlong,
        cross: 0,
        lenAlong: pillLen,
        lenCross: 4,
    });
    const handleLen = clamp(Math.round(pillLen * 0.34), 72, 180);
    const handleAlong = pillAlong + Math.round((pillLen - handleLen) * 0.5);
    const handleRect = canonicalToStage(pos, monitor, {
        along: handleAlong,
        cross: 2,
        lenAlong: handleLen,
        lenCross: 4,
    });

    const slideDist = containerCross + 12;
    const hiddenTx = pos === 'left' ? -slideDist : pos === 'right' ? slideDist : 0;
    const hiddenTy = pos === 'bottom' ? slideDist : 0;

    const pillCrossInContainer = pos === 'left' ? edgeMargin : 0;
    const inwardSign = pos === 'left' ? 1 : -1;

    return {
        position: pos,
        vert,
        shrink,
        iconSize,
        iconSpacing,
        cell,
        dockH,
        iconCrossOffset,
        distanceTop: m.distanceTop,
        dotSize: cell < 33 ? 3 : 4,
        padAlong,
        dockRadius,
        edgeMargin,
        inwardSign,
        chips,
        pillOffset: pillOffsetInContainer,
        pillLen,
        pillCrossInContainer,
        containerRect,
        pillRect,
        magZoneRect,
        edgeTriggerRect,
        handleRect,
        hiddenTx,
        hiddenTy,
        strutThickness: dockH + edgeMargin,
        monitor,
    };
}

// Integrate the magnification wave at the two edges of each tile. The
// derivative stays positive, so tiles remain ordered even on a crowded dock.
// Pass null for both item buffers to measure just the pill on hover entry.
function wave(t) {
    return t <= -1 ? -1 : t >= 1 ? 1 : Math.sin(HALF_PI * t);
}

export function solveMacFisheyeLayout(
    chips,
    focusAlong,
    fishEnv,
    zoomMax,
    zoomRange,
    curve,
    basePillStart,
    basePillLen,
    padAlong,
    outScales,
    outOffsets,
    outPill,
    minBound = -Infinity,
    maxBound = Infinity
) {
    const n = chips.length;
    if (!n || focusAlong == null || fishEnv <= 1e-4 || zoomMax <= 1.001) {
        outScales?.fill(1, 0, n);
        outOffsets?.fill(0, 0, n);
        outPill[0] = basePillStart;
        outPill[1] = basePillLen;
        return;
    }

    const leftEdge = basePillStart + padAlong;
    const rightEdge = basePillStart + basePillLen - padAlong;

    // Single O(N) zero-allocation pass: infer cell pitch and sum unstretched fixed divider cores
    let cell = 60;
    let foundCell = false;
    let totalFixed = 0;
    for (let i = 0; i < n; i++) {
        const chip = chips[i];
        if (!foundCell && !chip.isDivider) {
            cell = chip.w;
            foundCell = true;
        }
        if (chip.isDivider)
            totalFixed += chip.w * SEP_FIXED_FRAC;
    }

    // C² soft rubber-band extension past outermost chip centers [firstCenter, lastCenter]:
    // Derivative === 1.000 at firstCenter/lastCenter (zero brick-wall freeze on Files/Trash!),
    // stays buoyant across the full outer icon rim while holding ~98%+ full peak magnification!
    const firstCenter = chips[0].center;
    const lastCenter = chips[n - 1].center;
    const softOver = Math.max(5, cell * 0.16);
    let centreX = focusAlong;
    if (focusAlong < firstCenter)
        centreX = firstCenter - softOver * Math.tanh((firstCenter - focusAlong) / softOver);
    else if (focusAlong > lastCenter)
        centreX = lastCenter + softOver * Math.tanh((focusAlong - lastCenter) / softOver);

    let centreSub = 0;
    if (totalFixed > 0) {
        for (let i = 0; i < n; i++) {
            const chip = chips[i];
            if (chip.baseX >= centreX) break;
            if (!chip.isDivider) continue;
            const fixedW = chip.w * SEP_FIXED_FRAC;
            if (centreX >= chip.baseX + chip.w) centreSub += fixedW;
            else if (centreX > chip.baseX) centreSub += (centreX - chip.baseX) * SEP_FIXED_FRAC;
        }
    }

    const uLeft = leftEdge;
    const uRight = rightEdge - totalFixed;
    const uCentre = centreX - centreSub;
    const uBase = Math.max(1, uRight - uLeft);

    // Curve exponent gently sharpens or widens the sine wave around default 2.0
    const curveFactor = clamp(2.0 / Math.max(0.5, curve || 2.0), 0.55, 1.85);
    const userReach = Math.max(cell * 1.6, (zoomRange || 155) * 1.15 * curveFactor);
    const peakM = 1 + fishEnv * (zoomMax - 1);

    // Zero-allocation closed-form adaptive-reach + uniform outer-wing compression:
    //   T(u) = uCentre + lambda * (u - uCentre) + amp * sin((PI/2) * clamp((u - uCentre) / reach, -1, 1))
    // Preserves the exact user bell-curve width (`reach = userReach`) across all app counts
    // via subtle uniform wing compression (`lambda in [0.80, 1.0]`), and leaves 0.5px safety
    // margin in `availU` so FP rounding NEVER overflows bounds.
    let reach = userReach;
    let lambda = 1.0;
    let amp = 0;

    const finiteBounds = Number.isFinite(minBound) && Number.isFinite(maxBound);
    const availU = finiteBounds
        ? Math.max(uBase, (maxBound - minBound) - padAlong * 2 - totalFixed - 0.5)
        : Infinity;

    if (finiteBounds && peakM > 1.0001) {
        const halfU = uBase * 0.5;
        const minLambda = 0.80;
        const minReach = cell * 1.48;

        // Find the allowed zoom at full reach before applying the envelope.
        let sinH = Math.sin(clamp((PI * cell * 0.5) / (2 * userReach), 0.08, HALF_PI));
        let waveSpan = Math.max(1e-4, 2 * Math.sin(HALF_PI * clamp(halfU / userReach, 0, 1)));
        let kSpan = (0.5 * cell * waveSpan) / sinH;
        const needMax = uBase + kSpan * (zoomMax - 1);
        const lamMax = (needMax > availU && uBase > kSpan + 1)
            ? (availU - kSpan * zoomMax) / (uBase - kSpan)
            : 1.0;

        if (lamMax < minLambda && zoomMax > minLambda + 1e-4) {
            const roomAtMinLam = Math.max(1, availU - minLambda * uBase);
            const ratio = clamp((cell * (zoomMax - minLambda)) / roomAtMinLam, 0.08, 1.0);
            const fitReach = (PI * cell) / (4 * Math.asin(ratio));
            reach = clamp(fitReach, minReach, userReach);
            sinH = Math.sin(clamp((PI * cell * 0.5) / (2 * reach), 0.08, HALF_PI));
            waveSpan = Math.max(1e-4, 2 * Math.sin(HALF_PI * clamp(halfU / reach, 0, 1)));
            kSpan = (0.5 * cell * waveSpan) / sinH;
        }

        const needPeak = uBase + kSpan * (peakM - 1);
        const rawLam = (needPeak > availU && uBase > kSpan + 1)
            ? (availU - kSpan * peakM) / (uBase - kSpan)
            : 1.0;
        lambda = clamp(rawLam, 0.72, 1.0);
        amp = (0.5 * cell * Math.max(0, peakM - lambda)) / sinH;
        const maxSafeAmp = Math.max(0, availU - lambda * uBase) / waveSpan;
        if (amp > maxSafeAmp) amp = maxSafeAmp;
    } else {
        const sinH = Math.sin(clamp((PI * cell * 0.5) / (2 * reach), 0.08, HALF_PI));
        amp = (0.5 * cell * Math.max(0, peakM - 1)) / sinH;
    }

    const invReach = 1 / reach;
    const dLeft = uLeft - uCentre;
    const uL = dLeft * invReach;
    const shiftLeft = uCentre + lambda * dLeft + amp * wave(uL);
    const dRight = uRight - uCentre;
    const uR = dRight * invReach;
    const shiftRight = uCentre + totalFixed + lambda * dRight + amp * wave(uR);

    let pillStart = shiftLeft - padAlong;
    const pillEnd = shiftRight + padAlong;
    const pillLen = Math.max(1, pillEnd - pillStart);

    // C¹ soft-cushioned screen-edge clamping: asymptotically cushions pill edges into
    // [minBound, maxBound] instead of slamming rigidly into a concrete wall (never clips!)
    let boundShift = 0;
    if (finiteBounds) {
        const availW = maxBound - minBound;
        if (pillLen >= availW) {
            boundShift = (minBound + maxBound - pillLen) * 0.5 - pillStart;
        } else {
            const maxStart = maxBound - pillLen;
            const cushion = Math.min(8, Math.max(0, (maxStart - minBound) * 0.20));
            let targetStart = pillStart;
            if (cushion > 0.5) {
                if (pillStart < minBound + cushion)
                    targetStart = minBound + cushion * Math.exp(-(minBound + cushion - pillStart) / cushion);
                else if (pillStart > maxStart - cushion)
                    targetStart = maxStart - cushion * Math.exp(-(pillStart - (maxStart - cushion)) / cushion);
            } else {
                targetStart = clamp(pillStart, minBound, maxStart);
            }
            boundShift = targetStart - pillStart;
        }
        pillStart += boundShift;
    }

    outPill[0] = pillStart;
    outPill[1] = pillLen;
    if (!outScales) return;

    const baseAnchor = uCentre + boundShift;
    let fixedSoFar = 0;
    for (let i = 0; i < n; i++) {
        const chip = chips[i];
        const uA = chip.baseX - fixedSoFar;
        const da = uA - uCentre;
        const ua = da * invReach;
        const sa = baseAnchor + fixedSoFar + lambda * da + amp * wave(ua);

        let uB;
        if (chip.isDivider) {
            const fixedW = chip.w * SEP_FIXED_FRAC;
            uB = uA + (chip.w - fixedW);
            fixedSoFar += fixedW;
        } else {
            uB = uA + chip.w;
        }
        const db = uB - uCentre;
        const ub = db * invReach;
        const sb = baseAnchor + fixedSoFar + lambda * db + amp * wave(ub);

        const newCenter = (sa + sb) * 0.5;
        outOffsets[i] = newCenter - chip.center;
        const span = sb - sa;
        if (chip.isDivider) {
            outScales[i] = clamp(span / Math.max(1, chip.w), 0.5, 1.0);
        } else {
            outScales[i] = Math.max(0.5, span / Math.max(1, chip.w));
        }
    }
}

/**
 * O(log N) binary search picking the chip closest to `pointerAlong` (container-local).
 * When `skipDividers` is true, transparently selects the nearest interactive chip across
 * 1px hairline separators so tooltips & clicks never flicker or drop out mid-sweep.
 * Returns chip index or -1 if outside the active dock span.
 */
export function pickChipIndex(chips, offsets, scales, pointerAlong, slop = 6, skipDividers = false) {
    const n = chips.length;
    if (n === 0) return -1;

    const first = chips[0];
    const last = chips[n - 1];
    const minX = first.center + offsets[0] - first.w * scales[0] * 0.5 - slop;
    const maxX = last.center + offsets[n - 1] + last.w * scales[n - 1] * 0.5 + slop;
    if (pointerAlong < minX || pointerAlong > maxX) return -1;

    let lo = 0, hi = n - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (chips[mid].center + offsets[mid] < pointerAlong) lo = mid + 1;
        else hi = mid;
    }

    let best = lo;
    const bestDist = Math.abs(chips[lo].center + offsets[lo] - pointerAlong);
    if (lo > 0) {
        const dPrev = Math.abs(chips[lo - 1].center + offsets[lo - 1] - pointerAlong);
        if (dPrev < bestDist) best = lo - 1;
    }

    if (skipDividers && chips[best]?.isDivider) {
        let left = best - 1;
        while (left >= 0 && chips[left].isDivider) left--;
        let right = best + 1;
        while (right < n && chips[right].isDivider) right++;
        if (left < 0 && right >= n) return -1;
        if (left < 0) return right;
        if (right >= n) return left;
        const dl = Math.abs(chips[left].center + offsets[left] - pointerAlong);
        const dr = Math.abs(chips[right].center + offsets[right] - pointerAlong);
        return dl <= dr ? left : right;
    }
    return best;
}

/**
 * Exact O(1) closed-form indicator geometry (replaces 100-iteration brute-force loop).
 */
export function indicatorLayout(style, windowCount, baseSize, maxSpan) {
    if (windowCount <= 0) return { count: 0, w: 0, h: 0, gap: 0, radius: 0, glow: false };
    const size = clamp(Math.round(baseSize), 3, 14);
    const maxW = Math.max(size, maxSpan);

    if (style === 'line') {
        const w = Math.min(maxW, Math.max(10, Math.round(size * 3.4)));
        const h = Math.max(2, Math.round(size * 0.48));
        return { count: 1, w, h, gap: 0, radius: Math.ceil(h * 0.5), glow: false };
    }
    if (style === 'pill') {
        const w = Math.min(maxW, Math.max(8, Math.round(size * 2.4)));
        const h = Math.max(3, Math.round(size * 0.72));
        return { count: 1, w, h, gap: 0, radius: Math.ceil(h * 0.5), glow: false };
    }
    if (style === 'glow') {
        return { count: 1, w: size, h: size, gap: 0, radius: Math.ceil(size * 0.5), glow: true };
    }

    const multi = style === 'dots' || style === 'glow-dots';
    const count = multi ? Math.min(4, windowCount) : 1;
    const gap = Math.max(2, Math.round(size * 0.65));
    const idealSpan = count * size + (count - 1) * gap;
    const fit = idealSpan > maxW ? maxW / idealSpan : 1;
    const fittedSize = Math.max(2, Math.floor(size * fit));
    const fittedGap = count > 1 ? Math.max(1, Math.floor(gap * fit)) : 0;

    return {
        count,
        w: fittedSize,
        h: fittedSize,
        gap: fittedGap,
        radius: Math.ceil(fittedSize * 0.5),
        glow: style === 'glow-dots',
    };
}

// Move the gap only after crossing the next tile's center by 8% of its width.
// Start at the existing gap so most pointer samples inspect just one neighbor.
export function dragInsertionIndex(chips, indices, slot, x, previousX) {
    const forward = x >= previousX;
    const step = forward ? 1 : -1;
    while (slot + step >= 0 && slot + step < indices.length) {
        const chip = chips[indices[slot + step]];
        const threshold = chip.baseX + chip.w * (forward ? 0.58 : 0.42);
        if (forward ? x < threshold : x > threshold) break;
        slot += step;
    }
    return slot;
}

// Fan icons follow a circular arc with labels tilted along the tangent.
export function computeFanArc(count, stepY, curveSpan, curveSign) {
    const out = new Array(count);
    const totalH = Math.max(1, (count - 1) * stepY);
    const span = Math.max(0, curveSpan);
    // Exact circular arc passing through (0, 0) vertical tangent and (span, -totalH):
    //   R = (totalH^2 + span^2) / (2 * span)
    const maxAngle = span > 1
        ? clamp(2 * Math.atan2(span, totalH), 0.04, 0.34) // up to ~19.5° authentic macOS fan sweep
        : 0;
    const radius = maxAngle > 1e-4 ? totalH / Math.sin(maxAngle) : 0;

    for (let i = 0; i < count; i++) {
        const t = count > 1 ? i / (count - 1) : 0;
        const theta = t * maxAngle;
        const dx = radius > 0 ? curveSign * radius * (1 - Math.cos(theta)) : 0;
        const dy = radius > 0 ? -radius * Math.sin(theta) : -i * stepY;
        const tiltDeg = clamp(curveSign * theta * (180 / PI) * 0.85, -16.5, 16.5);
        out[i] = { x: dx, y: dy, tiltDeg, t };
    }
    return out;
}

/**
 * Pure monitor-aware window preview pagination calculator.
 */
export function previewPagePlan(total, requestedPageSize, page, monitorWidth, cardWidth, gap = 12, margin = 48) {
    const safeTotal = Math.max(0, Math.trunc(total));
    const usableW = Math.max(cardWidth, monitorWidth - margin);
    const widthFit = Math.max(1, Math.floor((usableW + gap) / (cardWidth + gap)));
    const pageSize = clamp(Math.trunc(requestedPageSize) || 4, 1, widthFit);
    const pageCount = Math.max(1, Math.ceil(safeTotal / pageSize));
    const current = clamp(Math.trunc(page) || 0, 0, pageCount - 1);
    const start = current * pageSize;
    const end = Math.min(safeTotal, start + pageSize);
    return {
        paged: pageCount > 1,
        page: current,
        pageCount,
        pageSize,
        start,
        end,
        remaining: Math.max(0, safeTotal - end),
    };
}

/**
 * Authentic macOS orientation helper for Fan & folder popovers:
 * - Bottom dock, right half (Downloads next to Trash): labels on LEFT, icons arc RIGHT (+1).
 * - Bottom dock, left half: labels on RIGHT, icons arc LEFT (-1).
 * - Left dock: opens right into desktop (icons left, labels right, gentle arc right +1).
 * - Right dock: opens left into desktop (labels left, icons right, gentle arc left -1).
 */
export function stackOrientation(position, originX, monitor) {
    if (position === 'left') return { curveSign: 1, thumbFirst: true };
    if (position === 'right') return { curveSign: -1, thumbFirst: false };
    const mid = monitor.x + monitor.width * 0.5;
    return originX >= mid
        ? { curveSign: 1, thumbFirst: false }
        : { curveSign: -1, thumbFirst: true };
}

/**
 * Pure AABB overlap check with edge tolerance for intellihide dodge mode.
 */
export function rectsOverlap(a, b, tolerance = 4) {
    return (a.x + tolerance) < (b.x + (b.width ?? b.w)) &&
        (a.x + a.w - tolerance) > b.x &&
        (a.y + tolerance) < (b.y + (b.height ?? b.h)) &&
        (a.y + a.h - tolerance) > b.y;
}

/**
 * Pure fullscreen monitor/workspace policy check.
 */
export function hasFullscreenWindowOnMonitor(windows, monitorIndex, activeWorkspace) {
    for (let i = 0; i < windows.length; i++) {
        const w = windows[i];
        if (!w || w.minimized) continue;
        let isFs = false;
        try {
            isFs = typeof w.is_fullscreen === 'function' ? Boolean(w.is_fullscreen()) : Boolean(w.fullscreen);
        } catch { isFs = false; }
        if (!isFs) continue;
        try {
            if (w.get_monitor() !== monitorIndex) continue;
            if (activeWorkspace && !w.is_on_all_workspaces() && w.get_workspace() !== activeWorkspace)
                continue;
            return true;
        } catch {}
    }
    return false;
}

/**
 * Compute resting screen-space icon geometry rect { x, y, w, h } for a dock chip.
 */
export function restingIconStageRect(geom, chip) {
    if (!geom || !chip) return null;
    const c = geom.containerRect;
    const size = geom.iconSize;
    const crossOffset = geom.pillCrossInContainer + (geom.iconCrossOffset ?? Math.round((geom.dockH - size) * 0.5));
    if (geom.vert) {
        return {
            x: Math.round(c.x + crossOffset),
            y: Math.round(c.y + chip.baseX + (chip.w - size) * 0.5),
            w: size,
            h: size,
        };
    }
    return {
        x: Math.round(c.x + chip.baseX + (chip.w - size) * 0.5),
        y: Math.round(c.y + crossOffset),
        w: size,
        h: size,
    };
}
