## 2026-12-20 — framer-motion goes lazy: founder bundle −45 KB, no domMax anywhere (cloud lane)

**What landed in this PR (founder-bundle diet, Slice 1; desk spec 7885126015, revised 7885155848, approved 7885464071).**
Every motion component is now framer's lazy `m` component, which `client/src/lib/motion-features.ts`
re-exports as `motion`, so no JSX changed. It animates with `domAnimation`, which `<MotionRoot>`
(LazyMotion, strict) loads synchronously around both React roots. `domMax` is loaded nowhere.
Measured on main 59acb3548, same machine, full production build:

| Output | main | this PR |
|---|---|---|
| founder | 2,365,276 B (2,310 KB) | 2,319,760 B (2,265 KB) |
| customer | 7,501,317 B | 7,457,045 B |

- The founder ceiling drops from 2310 to 2266 KB. The customer ceiling stays at 7514 KB: it sits 3.2% above the measured total, inside the 5% slack.
- `vendor-motion` drops from 127 KB to 80 KB in each output.

**Why no domMax.** Measured with esbuild, `m` plus `domMax` is 128,655 B, more than the full `motion` component (128,156 B). The bundle gate also sums lazy chunks. So one drag prop anywhere gives the whole saving back.

**Drag surfaces moved to a pointer hook.** `client/src/lib/motion-drag.ts` provides `useDragGesture` and `useSnapBackDrag`. Each surface keeps its own commit rule:
- `ui/sheet.tsx` and `ui/drawer.tsx` (handle-only and whole-panel): close past 100px, or a flick faster than 500px/s;
- `mobile/SwipeableCard.tsx`: commits past 120px or 500px/s;
- `founder/SwipeDecisionCard.tsx`: decides past 120px, or 60px on a fast swipe;
- `founder-bridge/BridgeAtlasSheet.tsx`: velocity-aware snap points.

**Named behaviour changes (the desk's staging walk is the discharge leg):**
1. The three active-nav markers (desktop sidebar pip and both mobile bottom navs) now fade and scale in on the active item. They no longer slide between items. A CSS sliding indicator is a possible follow-up if the walk wants the slide back.
2. A swipeable row now springs home after every release. Before, framer's inertia could leave it resting anywhere within ±240px.
3. Three bare `layout` reflow animations are gone: `InboxTab`, `land-snapshot` and `parcel-check`.
4. `SwipeDecisionCard` no longer has a `layout` prop. It never had a rotate, despite the desk note's mention of one.

**Gates added.**
- `tests/unit/motionStaysLazy.test.ts` parses every client file. It bans `motion`, `domMax`, `domMin`, namespace, subpath and dynamic imports of framer-motion, and framer drag, pan and layout props (including as spread object keys). It also checks that both roots render `<MotionRoot>` outermost.
  - It has population and vacuity floors, and 19 equivalent-representation cases.
  - Six mutations of real product files all turned it red.
- `motionDragGesture.test.tsx` covers the hook: 13 tests, and 7 mutations of the hook all turned it red.
- `motionDragSurfaces.test.tsx` drives each real surface past and below its threshold: 16 tests, and 10 product mutations all turned it red.

**Next for whoever picks this up.**
- The desk's staging walk: autopilot-control, the SwipeDecisionCard flow, and the shared sheet and drawer in both outputs.
- Then Slice 2 of the founder-bundle diet, per the desk record.
- Queued behind this PR in the cloud lane:
  - the `docs/LAUNCH-DAY-CHECKLIST.md` rewrite (no owner found by the desk, so it is mine);
  - the DEFECT-0171 test-only half;
  - the `cmoPerformanceIngest.ts` header correction.
