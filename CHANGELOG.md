# Changelog

## 443
- Render settled dock icons at their displayed size using GNOME’s icon theme and display scale. Press and menu feedback change opacity without rasterizing the magnified icon a second time.
- Keep drag images sharp, share pickup and return motion across the dock and launcher, and place drag hints on the monitor under the pointer.
- Preserve position and opacity when reversing hover, autohide, tooltip, folder, menu, preview and launcher transitions. Keep keyboard focus on the same app across layout changes.
- Respect system and extension motion preferences during transitions. Reuse indicators and finish interrupted badge and item animations.
- Add isolated native pixel comparisons at four display scales and interaction tests for reversals, menu focus, preview pages and drag cancellation.

### Local verification

GNOME Shell 51.2 passed all 36 Settings icon comparisons against a native `St.Icon` at rest, on hover and while pressed on each dock edge at 100%, 125%, 150% and 200% scaling. The standalone and Blur My Shell 81 Liquid Glass runs each released all 240 tracked controllers and services after 40 disable cycles. These checks used two virtual monitors and software rendering. Shexli found no errors or warnings and requested manual review of the folder clipboard action (EGO-A-005).

## 442
- Share folder scans and window tracking across monitors. Stop inactive watchers and cancel pending work when the dock closes.
- Fit crowded docks using rounded tile sizes. Keep icons in place when the layout changes during magnification, and stop the frame clock during pauses between attention bounces.
- Reuse launcher tiles and preserve keyboard selection across resizes. Fix interrupted folder transitions, stale previews and tooltip re-entry.
- Keep icons attached when switching blur modes. Improve high-contrast focus and the standalone translucent theme.
- Add isolated two-monitor GNOME Shell tests for normal and Liquid Glass rendering, window overlap, reduced motion and repeated teardown.

### Local verification

GNOME Shell 51.2 with two virtual monitors and software rendering passed the standalone and Blur My Shell 81 Liquid Glass runs. After 40 disable cycles per run, none of the 240 tracked controllers per run remained reachable. Shexli at GNOME extensions-web revision `714b7315` reported one manual clipboard review (EGO-A-005), with no errors or warnings.

| Median local time | 441 | 442 |
| --- | ---: | ---: |
| 25-slot sweep, JS only, mock actors | 2.33 µs | 1.69 µs |
| Ten launcher grid renders with 22 apps | 46.5 ms | 26.5 ms |
| Concurrent icon and list, 5,000 files, newest first | 40.1 ms | 21.2 ms |

Sweep figures use seven batches of 30,000 steps after warmup. Launcher timings use eight alternating runs with matching results. Folder timings use seven alternating runs after warmup, clearing the extension cache each time. These measurements exclude display presentation and do not predict FPS.

## 441
- **Fixed right-side Liquid Glass pill lag, Trash clipping on expand & outward bulge/kick on collapse**:
  - **Restored synchronous Frame-0 `Clutter.ActorBox` allocation on `_pill` inside its isolated 1-child `_pillHost`** (`dock/animationEngine.js`): removing `this._pill.allocate(this._pillBox)` in v440 caused Blur My Shell's `Meta.LaterType.BEFORE_REDRAW` callback (which runs *before* Clutter's stage relayout) to read Frame `N`'s immediate `translation_x` combined with Frame `N-1`'s stale `allocation.width`. On the left edge (`translation_x`) this was invisible, while on the right edge (`translation_x + allocation.width`) it caused the glass rim to slice through `Trash` during expand and kick `+5..+15 px` outward with a `40–46 px` empty glass overhang during collapse.
  - **Removed the `1.8 px` motion length deadband & unified integer edge rounding**: computing `pStart = Math.round(rawStart)` and `pEnd = Math.round(rawStart + rawLen)` with `pLen = Math.max(g.dockH, pEnd - pStart)` and synchronous `allocate(this._pillBox)` (guarded by `this._pill.mapped`) locks Blur My Shell's Liquid Glass `blur_actor` to `0.00 px` error on BOTH left and right edges with `0.00 px` outward kick across all 90–144 Hz expand, sweep, and collapse frames while preserving v440's `_pillHost` CPU speedup (`34` CPU ticks right vs `36` left).
  - **Added regression test #9** in `tests/lifecycle.test.js` verifying synchronous mapped-only `allocate()` and monotonic right-edge collapse on a 25-chip wide dock.

## 440
- **Eliminated right-side / end-of-dock magnification CPU spikes & micro-stutters under Blur My Shell Liquid Glass**:
  - **Isolated `_pill` into its own 1-child `_pillHost` chrome layer** (`dock/dockController.js`, `dock/autohide.js`, `downloads/downloadsStack.js`): decoupled the Blur My Shell Liquid Glass pill from the 110+ dock icon, separator, indicator, and folder-stack child actors inside `_container`. Whenever `pillLen` adjusts at the right or left end of the dock, Blur My Shell's `PopupBlurSurface` now inspects only 2 actors (`_pillHost` + `_pill`) instead of traversing 110+ icon descendants (~55× fewer Clutter FFI calls per frame) and never rescans the dock on icon/indicator/stack updates.
  - **Eliminated synchronous double-allocation & 1 px BMS FBO clear/redraw loops** (`dock/animationEngine.js`): removed redundant synchronous `this._pill.allocate()` inside `_onTick()` (cutting per-frame JS time by ~24–29% during end-of-dock sweeps) and tuned the active-motion pill-length deadband to `1.8 px` with exact `1 px` settle snap so Blur My Shell's `BackdropCaptureEffect` is not forced into back-to-back full-width `clear4f()` + `queueBackdropRedraw()` double-render frames on every 90 Hz step.
  - **Streamlined `Downloads` / Folder 4-layer stack icon** (`dock/dockItem.js`): hid the underlying fallback `this._icon` while `_stackBox` is active and unified `_stackBox` onto a single `renderSize × renderSize` canvas with one container `baseScale` and `1:1` cards.

## 439
- **Fixed right-clicking bottom files/folders in Downloads stack**: `DockController.onStackVisibilityChanged(true)` now immediately hides the invisible overhead `_magZone` while any Downloads/Folder stack is open (previously `_magZone` sat above the Fan in z-order and stole clicks meant for the lowest Fan row, opening the dock context menu underneath instead of the file menu), added `FAN_CLEARANCE = 16`, and added direct row-dispatch fallback + `_handleButtonPress` open-stack guard.
- **Fluid Downloads stack → other-app click transitions (matching right-click menu 1:1)**: split `isStackOpen` from `isStackHolding` and released dock freeze immediately on Frame 0 (`phase = 'dismissing'`) when dismissing a Downloads stack so left-clicking another dock app glides the magnification wave and tooltip immediately while the Fan collapses simultaneously (still holding back Downloads' own tooltip until collapse finishes), and wired right-clicking another dock app while a stack is open to smoothly dismiss the stack and glide directly into that app's context menu (`onSwitchDockMenu` / `switchMenuFromStack`).
- **Full-color folder & file icons in Downloads List view**: `buildFileThumb()` now rasterizes `< 48 px` themed icons at `48 px` and GPU-scales down into the exact list slot so icon themes like MacTahoe, WhiteSur, and Papirus always render their full-color scalable folder/file icons identically across Fan, Grid, and List views (never tiny 24 px monochrome outlines).
- **Silky 90–144 Hz context submenu animations & Frame-0 Liquid Glass sync**: added `bms-redraw-blur-instant` to dock context menus (`menu.actor` & `menu.box` in `core/blur.js`) so Blur My Shell updates Liquid Glass synchronously on `Meta.LaterType.BEFORE_REDRAW` instead of lagging on `IDLE`, and upgraded `PopupSubMenu` open/close transitions in `MenuController._configureSubmenus()` to smooth `EASE_OUT_CUBIC` height + opacity + chevron glides with live-height mid-flight reversals.

## 438
- **Deep stress-test & Clutter timeline/detach hardening** (verified across 4,032 math/layout fuzz combinations + 11 live dual-monitor, real-window & disable-while-busy chaos scenarios with zero JS/Clutter warnings):
  - **Eliminated `Clutter.Timeline` unmapped-start & detached-actor warnings**: guarded `DockItem._syncDarken()` against unmapped/off-stage `_visual` (snapping cleanly instead of calling `start()` on a clockless timeline when fullscreen hides the dock mid-menu), connected `notify::mapped` on `_visual` to settle `_darkenTimeline` immediately on unmap/detach, added `DockItem.stopAllAnimations()`, and stopped all subtree timelines/transitions cleanly before `removeChrome()` / `remove_child()` in `DockController._reinsertChromeForBlur()`, `DockController.destroy()`, `TooltipController.applyStyle()`, and `AppLauncher._applyTheme()`.
  - **Hardened `AppLauncher` timelines & `DockController` disposal guards**: prevented `_springTimeline` / `_scrollTimeline` from starting without a stage-attached actor, guarded all `DockController` subsystem callbacks (`onReleaseHold`, `onHoldItem`, `onDragStateChange`, `onFrame`, `onSettled`, `onMotionSettled`, `onCommitSync`, `onSwitchMenuItem`) against firing after `this._disposed = true`, and cleared `_focusedIndex` if relayout replaces a focused slot with a separator/spacer.
  - **Fixed cross-monitor Downloads stack close-interruption freeze**: `DownloadsStackController._flushClosingEntries()` now unfreezes any previous monitor's dock host if a new stack opens on another monitor while the old stack is still animating shut, and guards close animations against detached actors.
  - **Hardened live window-preview context menus & Preferences import**: wired `ModalSession` into `PreviewController._openWindowMenu()` so clicking anywhere outside (including over Wayland app windows) dismisses `_winMenu` cleanly while swallowing the paired button release, and added GSettings `range_check()` validation to `importSettingsJson()` in `prefs/widgets.js`.

## 437
- **Elastic, AquaDockPro-fluid dock ends**: replaced the rigid brick-wall clamp at `[chips[0].center, chips[n-1].center]` and hard screen-edge stop with a C² smooth `tanh` rubber-band outer extension (slope `1.000` across outermost icon centers, holding `~98%` peak magnification while staying live & responsive across the outer half of `Files` and `Trash`) plus a C¹ exponential screen-edge cushion (`12 px`) so neither end ever feels solid or slams rigidly into the bezel.
- **Zero micro-stutter frame pacing & GC cleanup**: switched `AnimationEngine` to Mutter's hardware frame-clock delta (`timeline.get_delta()`) with VRR-adaptive EMA smoothing (eliminating ±2 ms OLED wall-clock judder), added a `0.55 px` pill-length hysteresis deadband to avoid mid-sweep BMS texture reallocations, stopped `_armHoverWatchdog()` from destroying/recreating a GLib timer on every 1000 Hz pointer motion event, short-circuited redundant `AutohideController.setHovered()` calls, and cached Pango tooltip measurements (`_textSizeCache`) with zero-allocation scalar anchor checks in `TooltipController`.
- **Fluid context menu switching & outside-app clicking**: right-clicking another app while a menu is open now smoothly cross-fades the outgoing menu (`105 ms`), glides the magnification wave seamlessly from the previous app onto the newly clicked app (`_menuGliding` + live `repositionAnchor()`), and settles into a clean freeze; left-clicking another app while a menu is open immediately updates `_hoveredIndex` and glides the wave smoothly with zero stale previous-app tooltip flash.
- **Smooth new-file, new-folder & sort updates in Downloads and folder stacks**: added cross-fade + layered card cascade animation in `DockItem._renderStackPreview()` (with identical-content deduplication), enabled smooth entrance + sibling parting for all newly added folders/files/devices in `DockController._rebuildItems()`, upgraded `DownloadsStackController.playArrival()` to GPU-translated thumbnail/icon tuck animation, and wired `DownloadsWatcher` to live-refresh open Downloads stacks when files or folders change.

## 436
- **Fixed left-side choppiness & mid-sweep hover dropouts** (verified frame-by-frame on 3200×2000 @ 90 Hz):
  - Fixed `_isPointInLiveDock()` false-detaching mid-sweep when moving horizontally at magnified icon height across still-blooming neighbor icons (`Files / Applications / Settings / Ptyxis / Brave`): added `AnimationEngine.getLiveWaveOuterEdge()` so hover stays 100% connected across the entire live magnified wave height while still detaching immediately past either end of the glass pill or above the live wave peak.
  - Tuned `AnimationEngine` focus spring (`focusOmega = clamp(omega * 0.88, 26, 110)`) for silky C² AquaDockPro liquid wave propagation across all icons & edge transitions instead of choppy 2-frame snapping, and moved `TooltipController`'s first-appear slide onto `_inner` so it never fights `_pill.translation_x/y` during upward bloom.
- **Click-driven context submenus only**: removed 200 ms hover auto-open on `Options`, `Open As`, `View Content As`, and `Sort By` submenus in `MenuController` so submenus only open when explicitly clicked (or keyboard-activated).
- **Instant Downloads right-click Sort icon refresh**: wired `downloads-sort`, `downloads-max-files`, and `use-folder-metadata-icons` in `DockController.applySettings()` to pass the fresh config into `refreshFolderStacks(cfg)` / `DockItem.refreshStackPreview(cfg)`, immediately updating the Downloads dock stack icon on Frame 0 whenever sort order changes.
- **Optically matched image thumbnails**: normalized image thumbnail card size in `downloadsStack.js` (`0.78 × size` centered inside `size × size`) and `DockItem` layered stack cards (`0.84 × sz`) so photo thumbnails match folder & document icon optical size cleanly with zero overlapping Fan cards and balanced Downloads dock icon scale.

## 435
- **Zero-delay (`0 ms`) live settings & config application across every surface**:
  - Eliminated the trailing `24 ms` debounce starvation bug in `SettingsStore` (which froze updates while dragging 60–144 Hz sliders): replaced with immediate synchronous leading-edge flush (`0 ms` latency on toggles, combos, colors, and sliders) plus non-starving `BEFORE_REDRAW` batching only for same-frame bulk writes (Import / Reset All).
  - Split `STYLE_KEYS` (`background-opacity`, `pill-color`, `border-color`, `border-width`, `dock-radius`, `blur-effect`, `high-contrast`) and `INDICATOR_KEYS` out of `GEOMETRY_KEYS` so scrubbing pill opacity, radius, color, border, indicators, or badges runs in `O(1)` (`< 0.1 ms`, zero relayout, zero hover loss, 144 FPS live preview).
  - Eliminated redundant full `relayout()` storms on `Peak magnification` / `Hover lift` slider ticks (updates `magZoneRect` in-place + `AnimationEngine.notifyConfigChanged()`) and eliminated BMS chrome re-insertion flashes when adjusting `hide-delay` / `reveal-pressure`.
  - Wired instant live `applySettings()` on every open overlay (`TooltipController`, `MenuController`, `PreviewController`, `DownloadsStackController`, and `AppLauncher`) and upgraded all remaining numeric Preferences rows to smooth live `sliderRow`s (removing dead `spinRow`).
- **ProMotion C² Apple-grade motion smoothness & premium polish**:
  - Upgraded dock magnification bloom/collapse from dead-start `CosineRamp` to a zero-allocation `ScalarSpring` (instant frame-0 launch velocity, momentum-preserving mid-flight reversal, strictly monotonic `ζ >= 1.0` collapse) and wired `animation-smoothness`, `spring-tension`, and `spring-damping` directly into both bloom and cursor-glide springs.
  - Enabled sub-pixel GPU `translation_x/y` on `_pill` (eliminating 2-physical-pixel HiDPI stair-stepping on Blur My Shell Liquid Glass edges while keeping integer Frame-0 `ActorBox` allocation).
  - Added fluid critically-damped sibling + glass pill layout glide (`seedLayoutDeltas`) whenever apps open or close in the dock (zero 1-frame icon teleporting), upgraded `DockItem` supersampling to 3 quantized buckets (`128 / 192 / 256 px` for razor-sharp icons up to `3.5×` with zero slider re-rasterization), and added a crisp 5 px glide-in entrance to `TooltipController`.

## 434
- Deep geometry, animation-ownership, and concurrency/race audit across the entire runtime:
  - **Unified external Launchpad drag into `AnimationEngine`**: replaced `DragController._shiftActor()` direct `translation_x/y` mutations (which desynced `DockItem._tTx` dirty caches) and lagging `this._pill.ease()` transitions with `AnimationEngine.setExternalPillExtra()` + `setDragShiftTarget()` using critically-damped springs (`ω = 26 rad/s, ζ = 1.0`) and frame-0 synchronous `Clutter.ActorBox` allocation (zero BMS Liquid Glass lag, zero cache desync, zero snap-collapse), upgraded Launchpad tile drag flyers to crisp hi-res GPU-translated icons, and fixed live `_hitZone` offset & `appsSlot` conversion in GNOME Overview DnD drops.
  - **Fixed `_hitZone` hover-leave tightening & WYSIWYG rects**: `_applyVisuals()` now always runs `_syncInputZones()` on hover-enter/leave transitions even when `zoomMax === 1` or rounded pill bounds didn't change on that tick, and `getChipVisualRect()` includes active `_dragShifts` so visual rects stay 100% WYSIWYG.
  - **Eliminated autohide transition fights & reveal tooltip drift**: `AutohideController.updateGeometry()` now clears active transitions before snapping `hiddenTx/Ty`, and live reveal progress tracks `notify::translation-x/y` (`onRevealProgress`) so hovered tooltips glide up 1:1 with the revealing dock at 90–144 Hz.
  - **Hardened `ModalSession`, `MenuController`, `PreviewController`, `DownloadsStackController`, `AppLauncher`, `DockController`, and `fileService`**:
    - `ModalSession.push()` now cancels any in-flight `swallowRelease` listener/timer before reusing a modal (fixing fast close→re-open event swallowing).
    - `MenuController` now guards `_onReleaseHold` with `_holdActive` (fires strictly once per menu hold), respects `isSwallowing` on native GNOME `AppMenu`, and clears `_confirmDialog` on dialog `closed` signals.
    - `PreviewController` keeps BMS Liquid Glass attached throughout its 120 ms fade-out (fixing 1-frame flash on close), suppresses redundant entrance pop-in on page turns, re-arms `scheduleHide()` when dismissing `_winMenu` outside, and keys anchor lookups by `entry.key` (immune to app launch/quit index shifts).
    - `DownloadsStackController` fixes stacked multi-monitor Grid/List `maxPanelH` (`originY - (mon.y + mon.topInset)`), flushes `_closingEntries` cleanly on immediate close (preventing rapid close→re-open Fan overlap or spurious close callbacks), anchors file context menus toward screen interior on bottom-left folder stacks, and guards `playArrival()` with a destroy-cancelled `Gio.Cancellable` plus inward horizontal flight on `left`/`right` docks.
    - `AppLauncher` binds its opening spring timeline to the panel actor immediately (plus one-shot `notify::mapped` re-bind) for vsync-locked opening springs and skips redundant `reconcilePointer()` on mid-close re-open.
    - `DockController` blocks clicks/scrolls during drop-home flight (`isDragging`), cancels active drags on fullscreen, closes menus when opening folder stacks, scopes multi-monitor fullscreen popup dismissal to the fullscreen monitor, reuses a single `Clutter.ActorBox` in `TooltipController`, and cancels shared in-flight GIO folder enumerations on extension disable.

## 433
- Eliminated legacy drag-to-rearrange neighbor tooltip flashes & clunky drop animations:
  - `DragController.isDragging` now remains `true` through the entire drop-home flight (`_active || _dropFlyer`), `DockController` clears stale pre-drag `_hoveredIndex`/`_lastPointerAlong` on drag start and suppresses tooltip switches while dragging or holding mouse down — eliminating stray neighbor tooltips (`Settings` / `Brave` / `Ptyxis`) flashing mid-drag or mid-drop.
  - Upgraded pickup, parting, and drop-home physics to native macOS / LiquidNix quality: pickup lifts a hi-res center-pivoted flyer straight from the icon's live magnified rect (`grabX/grabY` preserved, smoothly easing from magnified size to `1.12×`) while magnification smoothly collapses via `CosineRamp` (`setSuppressed(true)`) instead of a 1-frame snap; removed the legacy `↕ Move` clutter badge while reordering inside the dock; fixed `dragInsertionIndex` to operate on live shifted other-tile slots (eliminating 1-icon lag/overlap); moved neighbor gap parting onto `AnimationEngine`'s unified 90–144 Hz critically-damped springs (`ω = 26 rad/s, ζ = 1.0`); and replaced the double-teleport drop with a distance-proportional `EASE_OUT_QUINT` (`115–240 ms`) magnetic landing that atomically commits reorder + `SettingsStore.flushNow()` + `syncEntries(true)` + reveals the landed icon on the exact completion frame (`0.0 px` jump), then smoothly re-blooms magnification under the live cursor.

## 432
- Fixed excessive end-of-pill detach distance on both left (`Applications`) and right (`Trash`) ends of the dock: added exact WYSIWYG live-dock bounds checking (`AnimationEngine.getLivePillSpan()` + `DockController._isPointInLiveDock()`) matching macOS / LiquidNix `bar` + live tile geometry — the moment the pointer crosses past either live end of the glass pill or above the live top of the hovered icon (while no window preview is open), the dock immediately detaches, tightens `_hitZone` back to resting pill bounds (keeping empty desktop corners immediately click-through), and smoothly demagnifies & shrinks back to its resting position with zero-frame-lag BMS Liquid Glass and locked fading tooltips.
- Also detaches automatically inside `_syncHoverAnchors()` if a fast sweep leaves the cursor stationary in empty space after the pill end glides inward, and tightened active-hover `pickChip()` outer slop from `80 px` to exact end-cap padding (`~16 px`).

## 431
- Eliminated 1-frame Blur My Shell Liquid Glass lag on the dock pill during hover enter, collapse, and icon sweeps: `DockController`, `AnimationEngine`, and `DragController` now position `_pill` at a fixed container origin and move it purely via GPU `translation_x/y` (BMS `ANIMATION_SIGNALS` fast path) while synchronously pushing `Clutter.ActorBox` via `_pill.allocate()` on length changes BEFORE `Meta.LaterType.BEFORE_REDRAW` runs — keeping the Liquid Glass backdrop 100% Frame-0 locked to the icons (zero icon poke-out on enter and zero lagging glass tail on collapse).
- Eliminated the discontinuous `±8 px` full-dock jump on `Tweaks` / `Extension Manager` and the `59 px` stretched separator canyon: fixed the floating-point `>= pillLen` clamping cliff in `solveMacFisheyeLayout()` with `0.5 px` safety headroom and unconditionally continuous `boundShift`, and introduced sleek fixed-core divider mapping (`SEP_FIXED_FRAC = 0.78`) so separators stay balanced (`~22–26 px`) instead of exploding to `~60 px` under magnification (`lambda = 1.000` on 24-icon `1920 px` docks -> zero pill wobble and zero far-end icon shake across interior sweeps).
- Upgraded pointer sweep motion to ProMotion 90–144 Hz silky smoothness with zero Mutter input-region thrashing: added an ultra-responsive critically-damped analytical micro-filter on `_focusPos` (`zeta = 1.0`, `omega = 160 rad/s` at default `tau = 45 ms`, `< 12.5 ms` phase lag, honoring user's `animation-smoothness` slider and snapping instantaneously on hover entry), pre-sized `_hitZone`/`_magZone` once on hover enter to analytical peak hover bounds (0 `LayoutManager._queueUpdateRegions()` rebuilds per frame while sweeping, tightening cleanly back to resting pill on settle), and locked fading tooltips to their collapsing icons during dock leave (`TooltipController.isFading`) so no detached mid-air ghost tooltip ever appears.

## 430
- Fixed the left/right dock-end collapse loop & outer-icon shrink (`Applications` & `Trash`): clamped `solveMacFisheyeLayout()` focus to outermost chip centers `[chips[0].center, chips[n-1].center]` so hovering the outer rim of `Applications` or `Trash` stays at full `1.85×–3.00×` peak without yanking the pill inward, made `_syncInputZones()` monotonically non-retreating during an active hover session (`_hoverMinHz/_hoverMaxHz`, snapping tightly back to resting pill on leave so empty corners stay 100% click-through), and widened active-hover `pickChip` outer slop so outer-edge hovers & clicks never drop.
- Matched LiquidNix 1:1 pointer tracking and silky micro-animations: removed sluggish mouse-sweep spring lag behind the cursor in `AnimationEngine` (keeping analytical spring glide for keyboard jumps and hover lift, plus exact macOS logarithmic `CosineRamp` enter/leave), eliminated per-frame closures/allocations in `solveMacFisheyeLayout()` (0 GC at 90+ Hz), added fast-path monitor & geometry caching in `TooltipController`, upgraded autohide ease to `EASE_OUT_QUINT`, raised trackpad drag threshold to `9 px` with outer-rim click fallback, and kept dock hover alive inside GNOME Overview.
- Polished Launchpad animations & scrolling to match macOS/LiquidNix: added the authentic `1 px` hairline divider below the category filter strip so scrolled apps vanish cleanly beneath it, tuned open/close springs (`0.95 -> 1.00`, crisp `140 ms` dismiss with zero lingering BMS blur ghost), and tuned wheel spring & touchpad kinetic friction (`3.8`).

## 429
- Fixed magnification behavior changing after opening new unpinned or fullscreen apps: `solveMacFisheyeLayout()` now preserves the exact user magnification bell-curve width (`reach = userReach`) across all app counts (e.g. 24-entry boot dock vs 26–28-entry dock with new running apps) via subtle uniform outer-wing compression (`λ ∈ [0.80, 1.00]`) computed smoothly from `zoomMax`, eliminating the abrupt collapse into a skinny 1-icon spike; also matched `magnificationCurve` in `computeDockGeometry` container margins.
- Hardened fullscreen / autohide unmap-remap and reveal state machines: `AnimationEngine` now tracks `container` `notify::mapped` (never stalling a clockless `Clutter.Timeline` across fullscreen/hide transitions), includes live `container.translation_x/y` in `getChipVisualRect()` (keeping tooltips/anchors locked to icons mid-reveal), resets slot buffers & prunes stale bounce keys on structural entry changes; `DockItem.playEntrance()` animates outer opacity only when mapped (never corrupting `_visual.scale_x` behind `AnimationEngine`); `DockController.relayout()` & `onFullscreenChanged(false)` resynchronize hover, focus, and pointer reconciliation cleanly.
- Final production cleanup & hardening: added `hideOverviewSafe()` in `compat/shell.js` to prevent `Invalid overview shown transition from HIDDEN to HIDING` errors, reconciled dock pointer after outside-click Launchpad dismissal, removed dead fields/wrappers (`AppTracker._windowTracker`, `DockController._previewSnapAlong`, `MenuController._applyStyle`, `AppLauncher._styleLauncherMenu`), and expanded unit & live headless GNOME Shell regression coverage.

## 428
- Decoupled resting dock size completely from `Peak magnification`: removed magnification headroom shrinking from `computeAutoShrink()` so changing `magnification` (`1.00 -> 1.85 -> 2.35 -> 3.00+`) NEVER shrinks your resting dock by even 1 px, while upgrading `solveMacFisheyeLayout()` to exact arcsine adaptive-reach + gentle outer-wing compression (`T(x) = c + λ(x - c) + A·sin(...)`) delivering full requested magnification, 100% uniform peak across ends & middle, `boundShift === 0` (zero cursor drift), and guaranteed non-overlap on crowded 22-icon HiDPI docks.
- Fixed bottom-edge display hovering misses (root cause: GNOME Shell `LayoutManager._updateActorVisibility()` unconditionally resurrected `trackFullscreen: true` helper actors like `_edgeZone` on startup, Overview, and fullscreen exit, silently stacking `aquaEdgeTrigger` on top of `aquaHitZone` across the bottom 4 px of the display and swallowing hover/clicks!): disabled `trackFullscreen` on conditionally-visible input/handle actors (`_edgeZone`, `_hitZone`, `_magZone`, `_handle`) with explicit `_syncEdgeChrome()` fullscreen & autohide gating, extended `_hitZone` & `_edgeZone` `+2 px` into the screen bezel for fractional HiDPI scales, added `motion-event` + bezel guards on `_edgeZone`, synchronized `autohide.setHovered(true)` in `_handlePointerMove`, engaged immediate hover in `onEnter`, and added `reconcilePointer()` on autohide reveal / Overview hide / Launchpad close.

## 427
- Accounted for grid host scrollbar gutter padding (`74 px` total horizontal inset) when computing Launchpad panel width so the rightmost column labels and `Show More` button stay 100% unclipped and cleanly separated from the overlay scrollbar.

## 426
- Fixed detached / double-ghost Blur My Shell Liquid Glass tooltips (`TooltipController`): mounted `_pill` directly on `Main.uiGroup` at `(0, 0)`, positioned via BMS's `ANIMATION_SIGNALS` fast-path (`translation_x/y`) with synchronous `Clutter.ActorBox` sizing and warm 1.5 s surface keep-alive (zero stale previous-icon blur ghosts, zero 1-frame naked pop-in flash, crisp 95 ms fade-out).
- Fixed `Peak magnification` appearing stuck on crowded 22-icon HiDPI docks (`1829 px @ 1.75×` / `1920 px @ 1.67×`), eliminated 2× end-ballooning, and eliminated left/right dock-end cursor drift & edge-slamming collapse loops: `computeAutoShrink()` now analytically reserves horizontal magnification headroom, `solveMacFisheyeLayout()` caps expansion uniformly via the worst-case centered wave span (`boundShift === 0` across centered docks), and `_syncInputZones()` snaps flush to screen edges while dirty-checking bounds to stop 90 Hz Mutter region thrashing.
- Fixed severe CPU / thermal spikes (52% CPU / 3.8 GHz) when dragging magnification sliders and toggling Downloads Fan: quantized `DockItem` hi-res icon mipmap buckets (zero SVG re-rasterizations across slider drags), split `MAGNIFICATION_KEYS` in `SettingsStore` for `O(1)` live updates when resting geometry is unchanged, reused scratch visual rects in `AnimationEngine`, and deduplicated in-flight folder listings even with cancellables in `fileService.js`.
- Fixed Downloads Fan / Grid / List dock & tooltip collisions, vertical bobbing, and Fan open/close text soup: opening any stack cleanly freezes dock hover & tooltips until closed, Fan opens thumbnails first before fading in filename pills and closes by fading filename pills out in 55 ms before telescoping thumbnails back cleanly, and enhanced layered stack deck depth.
- Fixed context menu giant 28 px separator voids (`84 px` wasted space), icon overlap (`8 px` anchor clearance + concentric `5 px / 7 px` corners), mid-air frozen bouncing icons on right-click (`settleBouncesImmediate()`), missing launch bounce on right-click `Open`, abrupt post-menu dock collapse (160 ms grace), separator tooltip dropouts (`pickChipIndex(..., skipDividers)`), and stuck hover/tooltips during Desktop Cube / workspace / external modal grabs via a hover-only watchdog + shared `ModalSession` primitive.
- Improved light-wallpaper contrast across tooltips, context menus, and Launchpad (`⋮` glass button, dark-glass search capsule with caret breathing room, legible dark-glass category pills, `Show More` scrollbar clearance, and `Page_Up`/`Page_Down` spring scrolling).
- Full codebase audit & cleanup: removed dead code (`capAlpha`, `focusWindowAt`, `_isAppsButtonTarget`, `_isAnyDockTarget`, `setMagnificationSuppressed`, dead velocity buffers), fixed mid-animation teardown leaks in `DragController` (`_dropFlyer`), `PreviewController` (`_closingBoxes`), and `DownloadsStackController` (`_closingEntries`), and unified stage-modal + release-swallow logic into `ModalSession`.

## 425
- Added interactive live `sliderRow` controls (`Gtk.Scale` + `Gtk.SpinButton`) across Preferences for magnification, spread, curve, hover lift, spring physics, icon size/scale, corner radii, and all `0.00–1.00` opacity controls, plus instant live typing commit (no Enter required) and focus-leave/close-request commits so no setting edit is ever lost.
- Lowered `SettingsStore` debounce from 80 ms to 24 ms for real-time live visual feedback while dragging Preferences sliders.
- Upgraded `AnimationEngine` to single-scalar analytical spring-filtered fisheye (`_smoothFocus`), symmetric pill endpoint rounding, and union hover `_hitZone` so `animation-smoothness`, `spring-tension`, and `spring-damping` drive silky C² spring glide across the dock with zero end-of-dock pull-away or jitter.
- Visual polish across Launchpad (glass search capsule, comfortable bottom padding, unclipped 9-pill category strip, plush `0.94 -> 1.00` spring), Live Window Previews (scale + float-up open animation, hairline card rim), Tooltips (subtle glide-in entrance), and Dock running indicators (`5 px` rim clearance + crisp glow).

## 424
- Fixed ghost tooltip fade-out lingering over fullscreen windows: `TooltipController.hide(true)` now unconditionally cancels any in-progress fade transition and hides immediately, and centered tooltip labels cleanly on text width changes.
- Prevented `AutohideController._setHidden(false)` from overriding GNOME Shell's `trackFullscreen` hiding during fullscreen videos/apps even when `auto-hide-mode` is set to `'never'`.

## 423
- Fixed fullscreen video / browser fullscreen dock leaks and glitches: enabled `trackFullscreen` across all dock chrome actors (`_container`, `_hitZone`, `_magZone`, `_edgeZone`, `_handle`, `_strut`) by default (matching GNOME's top bar via new `reveal-in-fullscreen` toggle, default `false`), immediately dismissed hover/tooltips/menus/previews/stacks/Launchpad on `in-fullscreen-changed`, cached steady `topInset` across fullscreen transitions, and skipped `workareas-changed` relayout storms while fullscreen is active.
- Fixed Launchpad opening oversized and shrinking back to normal: replaced `1.12x` underdamped pop-in with a critically damped `0.95 -> 1.00` smooth scale-in (zero overshoot > `1.0`), pre-initialized scale & opacity before adding to `Main.uiGroup` (zero frame-0 flash), and removed per-tile `motion-event` handlers across all app tiles.
- Deep high-FPS & latency optimizations: added a 100 ms vsync coast window in `AnimationEngine` (eliminating `Clutter.Timeline` start/stop thrashing during live mouse sweeps while keeping 0% idle CPU), deferred live pointer `pickChip` + tooltip sync to once per vsync frame in `DockController`, and memoized `DockItem.configureGeometry()` to eliminate redundant icon/indicator rebuilds on app launch/close.

## 422
- Promoted user-tuned configuration (`dock-scale=1.15`, `edge-margin=2`, `background-opacity=0.10`, `indicator-style='glow-dots'`, `launcher-icon-size=90`, `isolate-workspaces=false`, `downloads-blur-effect=true`, `menu-use-gnome-default=false`) to built-in schema defaults.
- Made every panel and pill fully configurable with background color, exact `0.00–1.00` opacity (minimum `0.00`), border color/width, corner radius, text color, and independent Liquid Glass blur toggle: Dock Pill, Application Launchpad (+ category pills), Tooltips (+ drag badges), Context Menus, Live Window Previews, Downloads Stack panels, and Fan item pills, unified through `buildSurfaceStyle()` / `styleMenuSurface()` in `core/blur.js` and exposed across GTK4 Preferences.
- High-FPS and low-resource optimizations: per-channel Clutter transform dirty-checking in `DockItem.applyTransform()`, zero-allocation bitmask frames and sub-quarter-pixel pointer jitter filtering in `AnimationEngine`, coordinate/caret dirty-checking in `TooltipController`, single-pass window scanning and non-thrashing drag timers in `AutohideController`, `O(1)` Launchpad hover tracking, lazy D-Bus `NameOwnerChanged` subscription in `NotificationService`, finite darken timelines, removed redundant focus-switch entry rebuilds in `AppTracker`, and replaced `PopupMenuManager` in `PreviewController` with direct stage-captured menu handling.

## 421
- Permitted `overlay-key` in `Shell.ActionMode.POPUP` via `Main.wm.allowKeybinding` while `apps-button-action` is `'launcher'` (re-applied on `sessionMode` updates and cleanly restored on disable/switch) so pressing solo Super / Windows key natively opens AND closes Launchpad without ever triggering GNOME Overview.
- Fixed Launchpad's `Show Suggestions` 3-dots toggle to apply immediately without waiting on the settings debounce window, and cleared stale tile context-menu highlight on menu dismissal.

## 420
- Prevented solo Super / Windows key release from double-bouncing `overlay-key` immediately after closing Launchpad so pressing Super cleanly toggles Launchpad open and closed.
- Hit-tested Launchpad, dock, and Downloads stack context menus against their exact visible `menu.box` bounds (excluding outer `BoxPointer` margins) and blocked `ENTER` events outside open Launchpad/Downloads menus so pills, buttons, and tiles cannot change hover while a menu is open.

## 419
- Reserved generous dynamic bottom clearance in hidden stock Overview dash (staying `visible = true` with `opacity = 0`) so the entire GNOME Shell Overview workspace always stays cleanly above the dock, including magnified icon overhang.
- Routed solo Super / Windows key taps exclusively to toggle Launchpad (without opening GNOME Overview) whenever `apps-button-action` is set to `'launcher'`, cleanly blocking/restoring `global.display` `'overlay-key'` while preserving all `Super+...` keybindings.
- Anchored Launchpad right-click menus cleanly to the right side of app tiles (`St.Side.LEFT`, flipping left only near the right monitor edge), added a top-right three-dots (`⋮`) menu (`Show Suggestions` toggle backed by `launcher-show-suggestions` + `Dock Settings…`), and froze Launchpad scrolling and tile hover while any menu is open.
- Absorbed the first click outside (both `BUTTON_PRESS` and paired `BUTTON_RELEASE`) across Launchpad, Launchpad menus, Downloads stacks, and dock right-click menus so dismissing a popup/menu never accidentally triggers underlying windows or dock items.
- Removed lagging secondary magnification springs during live pointer tracking (`AnimationEngine`) and subpixel-smoothed `solveMacFisheyeLayout()` so both left and right dock ends track smoothly with zero pull-away or jitter.
- Separated magnification settlement from icon launch/attention bounces in `AnimationEngine` and bypassed fullscreen hide deferral in `AutohideController` so the dock hides promptly even while an icon is opening or bouncing (including in fullscreen).

## 418
- Replaced `PopupMenuManager`'s grab conflict in `MenuController` with dedicated stage-modal capture (`Main.pushModal(global.stage, POPUP)`) so LiquidNix spring-loaded right-click hold-drag-release, instant one-click right-click switching across dock icons, and outside click focus passthrough execute with 100% deterministic priority.
- Hid `TooltipController._root` before detaching Blur My Shell and destroying on dock teardown to eliminate spurious off-stage Clutter allocation warnings.

## 417
- Registered LiquidNix menu stage capture before `openPopupMenu` so spring-loaded right-click hold-drag-release and instant one-click switching between dock context menus execute ahead of GNOME Shell's `GrabHelper`.
- Disabled internal scroll clipping on short LiquidNix submenus (`Options`, `Open As`, `View Content As`, `Sort By`) and added breathing padding to `.aqua-menu .popup-menu-content` so expanded submenus never clip rows.
- Guarded `TooltipController.reposition()` and `show()` against unparented actors during dock position rebuilds, eliminating Clutter allocation warnings.

## 416
- Enabled reliable Drag-to-Open directly over opened Wayland/XWayland app windows (via stage-modal capture during drag and unpinned running-app drag support) AND directly from Launchpad tiles dragged outside the Launchpad panel (`↗ Open` glass badge).
- Matched LiquidNix dock right-click behavior: exact `app_menu()` layout (open windows list, desktop actions, `Options` submenu with `Keep in Dock`, async `Open at Login`, `Show in Files`, `Lock Dock Layout`, plus bottom `Open` / `Show All Windows` / `Hide` / `Quit`), spring-loaded right-click hold-drag-release, instant one-click right-click switching across dock icons, and `200 ms` submenu hover-open.
- Reserved dynamic bottom clearance in hidden stock Overview dash (`_syncOverviewDashClearance`) so GNOME Shell Overview workspace previews always sit cleanly above the dock.
- Refined Launchpad visuals: hover highlight now wraps ONLY the app icon (leaving app names clean), Launchpad right-click menus render with native Blur My Shell Liquid Glass blur (no opaque dark cover), and `Show More` has comfortable right clearance away from the scrollbar.
- Removed all panel drop shadows (`box-shadow: none;`) across dock pill, tooltips, menus, Launchpad, previews, drag badges, and Downloads stacks.
- Fixed Left and Right dock geometry, magnification overflow clamping (`solveMacFisheyeLayout`), side-dock tooltip gap (`9 px`), side-dock Downloads Fan anchor clearance & alignment, side-dock minimized preview flip & diagonal glide tolerance, vertical strut top-bar inset, monitor-clamped drag badges, and rounded pill-end dead-zone picking.

## 415
- Declared explicit CSS `spacing` on `.aqua-launcher-filter-bar`, `.aqua-launcher-field`, `.aqua-launcher-grid-host`, and `.aqua-launcher-row` so `St.BoxLayout` preserves real `10 px` visual separation between Launchpad category pills (`All`, `Development`, `Graphics`, ...).
- Added a crisp frosted glass scrim behind Launchpad's right-click tile context menu so `Open` / `New Window` / `Pin to Dock` labels remain effortlessly readable above bright app icons while retaining Blur My Shell Liquid Glass refraction.
- Expanded the dock pill and shifted all trailing items (including separator, Downloads, and Trash) smoothly outward during Launchpad drag-to-dock insertion preview, plus revealed autohidden docks during external drag.
- Made icon-motion preview hide timers non-resetting (`isHiding` guard + `reset = false`) so nudging a hovered icon preserves the gentle `180 ms` hide grace delay and then smoothly fades the minimized preview away leaving only the anchored tooltip.

## 414
- Re-displayed the hovered app tooltip immediately after closing a right-click dock context menu while the pointer remains over the icon.
- Kept the Applications icon tooltip visible while hovered (even when opening Launchpad), and upgraded the Applications right-click menu with a selectable `Open As` submenu (`Launchpad` / `GNOME Overview` radio checkmarks matching Downloads' `View Content As`).
- Matched LiquidNix opaque click-darkening (`Clutter.BrightnessContrastEffect` smoothly ramped from `0` to `-0.34` on press and back to `0` on release, keeping icons 100% opaque with zero transparency or abrupt FBO flicker).
- Upgraded Launchpad with GTK4-like analytical spring wheel scrolling + 1:1 touchpad kinetic coasting, right-click app tile menu (`Open`, `New Window`, `Pin to Dock` / `Unpin from Dock`), live drag-to-dock pinning with animated macOS insertion gap, removed the top-right preview icon, and added airy `10 px` spacing between category pills.
- Restored Downloads/folder tooltip right after the stack collapse animation finishes minimizing while still hovered.
- Fixed autohide side-edge stuck-open bug: restricted edge trigger and hardware pressure barrier strictly to the dock pill's own span (never empty left/right bottom screen edges), added an auto-rehide safeguard so the dock never stays stuck visible (including in fullscreen), and disabled the hidden edge handle bar by default.
- Added gentle hide grace delays (`340 ms` leave grace, `180 ms` icon-motion grace) before smoothly fading out minimized window previews.

## 413
- Matched LiquidNix Launchpad opening & closing SwiftUI analytical springs (`scale 1.12 <-> 1.0`, `alpha 0 <-> 1` with `response = 0.28s / 0.45s`), added stage-modal click-anywhere dismissal even over running Wayland app windows, native always-blinking `|` search cursor, zero pre-hovered or stale-hovered tiles, `Tab` / `Shift+Tab` category cycling, smooth GTK-like kinetic inertia scrolling, pre-warmed instant catalog open, and a dedicated independent `launcher-icon-size` setting (`76 px` default, `48–112 px`).
- Kept hovered app tooltips visible while opening/launching apps and bounced tooltips in exact lockstep with bouncing app icons, while suppressing Downloads/folder tooltips only while their stack is open and restoring them as soon as the stack minimizes.
- Eliminated click-to-open shadow/darkening flicker by replacing abrupt `Clutter.BrightnessContrastEffect` Cogl FBO toggling with smooth GPU opacity transitions on press/release.
- Removed bounce on clicking already-open or minimized apps (focus, minimize, restore, or new-window on running apps).
- Matched LiquidNix's exact `700 ms` parabolic launch bounce (`4u(1-u) * ((cell - 8) * 0.2 + 6)`, pure vertical motion without rubbery squash/stretch).
- Enabled stage-modal outside-click capture on Downloads Stack so clicking anywhere outside (including inside a running Wayland note/editor window to write) immediately minimizes the stack and focuses the clicked window, while keeping dock hover tracking and right-click `Copy` intact.

## 412
- Guarded dock pointer-leave and animation timeline ticks against container disposal during GNOME Shell shutdown/logout, eliminating disposed-actor critical warnings on session teardown.

## 411
- Preserved open minimized Window Previews during the pointer grace window when gliding upward from a dock icon across the tooltip gap into the preview card to click/restore/close a window, while keeping immediate hide-on-motion whenever an icon moves under the dock pointer.

## 410
- Fixed complete real-mouse click failure on GNOME Shell 51: switched `DockItem` to `reactive: false` and stacked tight pill-only `_hitZone` & `_magZone` directly above `_container` (preserving Blur My Shell Liquid Glass below `_container` and raising input zones together in Overview), while keeping empty areas beside both ends of the pill 100% click-through and touch-free.
- Added GNOME Shell 50/51 `eventTargetActor(ev)` compatibility helper (`global.stage.get_event_actor(ev)` with fallback) and replaced deprecated `ev.get_source()` in stage `captured-event` handlers across App Launcher, Downloads Stack, and Dock keyboard focus mode — fixing clicks inside App Launcher (categories, search, `Show More`, app tiles) and Downloads Fan/Grid/List (opening files, right-click Copy/Trash menu, view switching).
- Hardened dock `leave-event` transitions between `_hitZone` and `_magZone` with live reactive-pick confirmation and registered DND drop delegates on `_hitZone`.
- Refined minimized Window Preview motion guard so vertical pointer travel straight up toward an open preview card lets you click/restore it, while any horizontal/icon shift immediately hides the preview leaving only the anchored tooltip.

## 409
- Anchored Downloads Fan file context menus to the Fan's outer pill silhouette (`_resolveFileMenuSource`) so wider lower Fan rows along the circular arc are never overlapped when right-clicking upper rows.

## 408
- Closed active dock context menu cleanly before unregistering from `PopupMenuManager` and destroying it, eliminating disposed `BoxPointer` critical warnings when switching rapidly between right-click menus.
- Added side-aware spacing classes (`aqua-menu-left` / `aqua-menu-right`) to Downloads stack file context menus for crisp 10 px clearance beside Fan/Grid/List label pills.

## 407
- Restricted dock input sensitivity strictly to the live visible pill (`_hitZone`) and active pill-width `_magZone`, leaving empty areas beside both ends of the dock pill 100% click-through and touch-free.
- Made Downloads Fan/Grid/List stacks track live dock movement seamlessly (`syncWithHost`), refined macOS Fan expand/minimize curves, and kept the stack open when right-clicking a file item to open/use its Copy/Trash context menu.
- Fixed GNOME Shell crash when switching App Launcher categories (`All` → `Development`, etc.) or toggling `Show More` (eliminated synchronous button self-destruction inside `'clicked'` handlers), added smooth water-slide horizontal swipe transitions between categories, and matched macOS Tahoe bloom/tuck open & close animations (preserving BMS Liquid Glass through close).
- Fixed intermittent misplaced right-click context menus by using a persistent mapped anchor widget with synchronous Clutter allocation and freezing magnification before sampling icon geometry.
- Enforced strict tooltip-anchored minimized window previews: previews never appear without a visible anchored tooltip and immediately hide (leaving only the anchored tooltip) if the icon moves or scales even slightly.

## 406
- Prevented App Launcher category pills from ellipsizing (`Deve...`, `Grap...`) inside the compact macOS Tahoe 5-column layout, tuned vertical launcher height (`572px`) for clean bottom row framing, and styled the `Show More` pill with translucent system accent contrast.
- Refined live Window Preview card symmetry, translucent dark glass scrim, and system accent hover highlight.

## 405
- Switched all UI typography to native system fonts (removed custom `font-feature-settings` and hardcoded `pt` sizes; inherits GNOME Shell system font with pure relative `em` scaling).
- Replaced all hardcoded blue highlights with native GNOME Shell system accent colors (`-st-accent-color` / `-st-accent-fg-color`) across context menus, Downloads Fan/Grid/List, App Launcher, and keyboard focus indicators.
- Rebuilt Downloads Fan Stack with authentic macOS circular arc orientation (curves gracefully rightward with clockwise radial tilt and left-side labels on bottom-right dock) and preserved live Blur My Shell Liquid Glass throughout the close collapse animation.
- Replaced click-swallowing Downloads backdrop with a non-blocking stage capture so clicking anywhere else closes the stack and immediately registers the click.
- Redesigned App Launcher to authentic macOS Tahoe compact 5-column proportions with matching `64px` icons, non-modal free dock interaction, clean toggle-close on Applications re-click, click-anywhere-else close with registered click, automatic suppression inside GNOME Overview, and configurable `apps-button-action` (`launcher` or `overview`) in Preferences.
- Strict stillness & settled-magnification gating for minimized Window Previews: previews never pop up while icons or pointer are moving, keep the NameTag tooltip visible, and anchor centered directly above the live tooltip in both magnified and reduced-motion modes.
- Right-clicking (or 500 ms hold) now freezes the dock's magnified geometry in place instead of demagnifying, anchoring the context menu cleanly above the frozen magnified icon.
- Unified macOS parabolic bounce animation across all apps and Trash, reserving a distinct subtle stack-settle bounce exclusively for Downloads / folder stacks.

## 404
- Added master `blur-effect`, `high-contrast`, and `interface-text-scale` keys to `POPUP_KEYS` so toggling them live in Preferences immediately re-styles tooltips (including activating/hiding the Cairo downward macOS caret and detaching/re-attaching Blur My Shell cleanly).

## 403
- Re-sync `TooltipController` and dock pill chrome cleanly with Blur My Shell on both blur enable and disable so disabling blur immediately detaches BMS blur and activates the anti-aliased Cairo downward macOS NameTag caret.
- Removed invalid `background-position: center;` from St photo-card inline styles, eliminating all `St-WARNING` log noise when rendering Downloads stack icons and Fan/Grid/List photo thumbnails.

## 402
- Live hover re-picking inside `AnimationEngine` frame ticks so NameTag tooltips and window previews stay locked onto the exact icon gliding under a stationary cursor during magnification waves.
- Isolated `.aqua-menu-item` styling across Dock, Folder Stack, and Window Preview context menus so vibrant macOS Accent Blue (`#0a84ff`) row highlights work reliably alongside Blur My Shell Liquid Glass without `!important`.
- Added inner glass fill layer on NameTag tooltips, Downloads Fan pills, and Liquid Glass drag badges: Fan hover/selection now highlights cleanly in macOS Accent Blue while translucent dark glass scrim + subtle text shadow keep white labels sharp over bright wallpapers.
- Converted notification badges to centered `St.Bin` containers so single-digit badges render as mathematically perfect centered circles and multi-digit counts render as centered capsules.

## 401
- Exact macOS 26.7.4 / LiquidNix conservative sine-integral fisheye magnification (`shift(focus) == focus` zero cursor drift, zero pill-edge wobble, C¹ non-overlapping wave, flush baseline alignment).
- Exact macOS Dock proportions: asymmetric top/bottom padding (`bar.bottom - 8` pinned fixed-scale running dots with 500 ms quit fade-out), `1px` translucent hairline separators (`0.45 * cell`), `macDockRadius` corner scaling, and exact `50/128` borderless Apple System Red notification badges.
- Native 3-tier Blur My Shell Liquid Glass cooperation (`bms-popup-liquid-glass` renders pure borderless 3D refracted glass rims without flat 2D CSS borders fighting the shader).
- Tactile macOS micro-interactions: press-down and active-menu icon darkening, 500 ms press-and-hold context menu trigger, smooth 350 ms unpinned app entrance, smooth 270 ms drag gap & 260 ms drop-home glide, and peak-resolution icon rasterization.
- Authentic macOS NameTag tooltips (26 px capsule + Cairo anti-aliased bottom caret fallback, 0 ms instant show, 280 ms fade-out, full-width auto-resize), accent-blue hover highlights on Context Menus and Downloads List rows, and overhauled Downloads Fan/Grid/List stacks with rounded framed photo thumbnails and crisp 2-line captions.
- Fixed GNOME Shell 51 `Shell.AppSystem.get_installed()` handling in App Launcher, in-place `DockItem` sync so background updates never dismiss open menus, and `NaN` pill expansion lock.

## 400
- Complete ground-up rewrite for GNOME Shell 50 & 51 with ~70% smaller, cleaner, EGO/Shexli-compliant architecture.
- Analytical closed-form damped harmonic oscillator springs, zero-LUT sub-pixel Gaussian magnification, O(log N) binary-search hit picking, O(1) indicator layout, and closed-form parabolic launch/attention/arrival bounce physics inside a single monitor-paced Clutter timeline.
- Native Blur My Shell Liquid Glass opt-in (`bms-popup-blur-target` + `bms-redraw-blur-instant`) with zero monkey-patching.
- Authentic macOS Downloads & Folder Stacks: 4-item layered stack dock icon, curved tangent-tilted Fan view with dynamic-width Liquid Glass pills, 4-column macOS Grid & compact List with subfolder drill-in and inline view switcher, Auto mode, and RFC 2483 `text/uri-list` Copy action.
- Zero-polling hardware `Meta.Barrier` edge pressure reveal, zero-polling stage-captured drag-and-drop with Escape cancel & macOS outer-quarter insertion hysteresis, event-driven MessageTray + Unity `LauncherEntry` D-Bus badges, smooth touchpad scrolling, and shared multi-monitor services.
- Fixed stock overview dash height restoration, `magZone` 0×0 stuck-state bug, preferences deprecation warnings, and sync file I/O.
