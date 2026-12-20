// @vitest-environment jsdom
/**
 * Every drag surface keeps its commit rule after framer's `drag` prop was
 * replaced by the pointer hook (founder-bundle diet, Slice 1, 2026-12-20).
 *
 * The hook's own behaviour is in motionDragGesture.test.tsx. This file
 * drives each REAL component the way a finger does (press on its surface,
 * move on the window, release) and asserts what the product does: a
 * travel past the component's threshold fires its callback, a travel
 * below it does not. Under <LazyMotion features={domAnimation}> framer
 * would have kept rendering these surfaces with a `drag` prop and simply
 * not moved them, so "it renders" proves nothing; the callback is the
 * product.
 *
 * Surfaces (the whole population of drag callers; motionStaysLazy.test.ts
 * fails if a framer drag prop comes back anywhere):
 *   ui/sheet.tsx (bottom side)       close past 100px or 500px/s down
 *   ui/drawer.tsx (panel + handle)   close past 100px or 500px/s down
 *   mobile/SwipeableCard.tsx         action past 120px or 500px/s
 *   founder/SwipeDecisionCard.tsx    approve/reject past 120px (60 when fast)
 *   founder-bridge/BridgeAtlasSheet  snaps peek -> half/full on a drag up
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@/lib/queryClient", () => ({
  apiRequest: vi.fn(async () => new Response("{}")),
}));
vi.mock("@/hooks/use-founder-chat", () => ({
  useFounderChat: () => ({
    messages: [],
    sendMessage: vi.fn(),
    isStreaming: false,
    activeToolCalls: [],
    status: "idle",
    historyUnavailable: false,
    retryHistory: vi.fn(),
    historyRetrying: false,
  }),
}));
vi.mock("@/hooks/use-founder-chat-threads", () => ({
  useFounderChatThreads: () => ({ threads: [], isError: false, refetch: vi.fn() }),
}));
vi.mock("@/components/founder-chat/Composer", () => ({ Composer: () => null }));
vi.mock("@/components/founder-chat/ChatUnavailable", () => ({ ChatUnavailable: () => null }));
vi.mock("@/components/founder-chat/MessageList", () => ({ MessageList: () => null }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MotionRoot } from "@/lib/motion-features";
import { apiRequest } from "@/lib/queryClient";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import { SwipeableCard } from "@/components/mobile/SwipeableCard";
import { SwipeDecisionCard } from "@/components/founder/SwipeDecisionCard";
import { BridgeAtlasSheet } from "@/components/founder-bridge/BridgeAtlasSheet";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mounted: { root: Root; host: HTMLElement }[] = [];
let clock = 0;

beforeEach(() => {
  clock = 1000;
  // jsdom has no matchMedia; the haptic helper reads it on commit. A
  // no-preference answer is what a phone without reduced motion gives.
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  // Each read advances 40ms, so a gesture of a few moves has a slow,
  // deterministic velocity (well under every component's flick rule).
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 40));
});

afterEach(() => {
  for (const m of mounted) {
    act(() => m.root.unmount());
    m.host.remove();
  }
  mounted = [];
  vi.restoreAllMocks();
  vi.mocked(apiRequest).mockClear();
});

function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  mounted.push({ root, host });
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  act(() => root.render(
    <QueryClientProvider client={qc}>
      <MotionRoot>{node}</MotionRoot>
    </QueryClientProvider>,
  ));
}

function surface(testId: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`surface ${testId} did not render`);
  return el;
}

/** Press on the surface, move in 4 steps to (dx, dy), release. */
async function swipe(el: HTMLElement, dx: number, dy: number) {
  const x0 = 100;
  const y0 = 300;
  // jsdom has no PointerEvent; a bubbling MouseEvent of the pointer type
  // carries clientX/clientY, which is all the hook reads.
  const fire = (target: EventTarget, type: string, x: number, y: number) =>
    target.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true }));
  await act(async () => {
    fire(el, "pointerdown", x0, y0);
    for (let i = 1; i <= 4; i++) fire(window, "pointermove", x0 + (dx * i) / 4, y0 + (dy * i) / 4);
    fire(window, "pointerup", x0 + dx, y0 + dy);
  });
}

describe("ui/sheet.tsx bottom sheet", () => {
  const open = () => {
    const onOpenChange = vi.fn();
    mount(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="bottom">
          <SheetTitle>Quick add</SheetTitle>
          <p>body</p>
        </SheetContent>
      </Sheet>,
    );
    return onOpenChange;
  };

  it("closes on a drag down past 100px", async () => {
    const onOpenChange = open();
    await swipe(surface("sheet-drag-surface"), 0, 160);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("stays open below the threshold", async () => {
    const onOpenChange = open();
    await swipe(surface("sheet-drag-surface"), 0, 60);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("stays open on a press that never becomes a drag", async () => {
    const onOpenChange = open();
    await swipe(surface("sheet-drag-surface"), 0, 2);
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe("ui/drawer.tsx", () => {
  const open = (handleOnly: boolean) => {
    const onOpenChange = vi.fn();
    mount(
      <Drawer open onOpenChange={onOpenChange} handleOnly={handleOnly}>
        <DrawerContent>
          <DrawerTitle>More</DrawerTitle>
          <p>body</p>
        </DrawerContent>
      </Drawer>,
    );
    return onOpenChange;
  };

  it("whole-panel drag closes past 100px", async () => {
    const onOpenChange = open(false);
    await swipe(surface("drawer-drag-panel"), 0, 140);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("whole-panel drag stays open below it", async () => {
    const onOpenChange = open(false);
    await swipe(surface("drawer-drag-panel"), 0, 50);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("handleOnly: the handle closes past 100px and the panel does not drag", async () => {
    const onOpenChange = open(true);
    expect(document.querySelector('[data-testid="drawer-drag-panel"]')).toBeNull();
    await swipe(surface("drawer-drag-handle"), 0, 140);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("handleOnly: the handle stays open below it", async () => {
    const onOpenChange = open(true);
    await swipe(surface("drawer-drag-handle"), 0, 40);
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});

describe("mobile/SwipeableCard.tsx", () => {
  const card = () => {
    const left = vi.fn();
    const right = vi.fn();
    const Icon = () => null;
    mount(
      <SwipeableCard
        leftAction={{ label: "Done", icon: Icon as never, tone: "pos", onAction: left }}
        rightAction={{ label: "Archive", icon: Icon as never, tone: "neg", onAction: right }}
      >
        <p>row</p>
      </SwipeableCard>,
    );
    return { left, right };
  };

  it("a right swipe past 120px fires the left action", async () => {
    const { left, right } = card();
    await swipe(surface("swipeable-card-surface"), 180, 0);
    expect(left).toHaveBeenCalledTimes(1);
    expect(right).not.toHaveBeenCalled();
  });

  it("a left swipe past 120px fires the right action", async () => {
    const { left, right } = card();
    await swipe(surface("swipeable-card-surface"), -180, 0);
    expect(right).toHaveBeenCalledTimes(1);
    expect(left).not.toHaveBeenCalled();
  });

  it("a swipe below the threshold fires nothing", async () => {
    const { left, right } = card();
    await swipe(surface("swipeable-card-surface"), 80, 0);
    expect(left).not.toHaveBeenCalled();
    expect(right).not.toHaveBeenCalled();
  });
});

describe("founder/SwipeDecisionCard.tsx", () => {
  const item = {
    id: 7,
    itemType: "refund_request",
    riskLevel: "medium",
    urgencyScore: 50,
    estimatedImpactCents: null,
    sophieAnalysis: "analysis",
    sophieConfidenceScore: null,
    recommendedAction: "approve",
    recommendedActionLabel: "Approve",
    organizationId: null,
    contextBundle: null,
    status: "pending",
    createdAt: "2026-12-20T00:00:00Z",
  };
  const posted = () => vi.mocked(apiRequest).mock.calls.map((c) => c[1]);

  it("a right swipe past 120px approves", async () => {
    mount(<SwipeDecisionCard item={item} onAction={() => {}} />);
    await swipe(surface("swipe-decision-surface"), 170, 0);
    expect(posted()).toEqual(["/api/founder/intelligence/decisions-inbox/7/approve"]);
  });

  it("a left swipe past 120px rejects", async () => {
    mount(<SwipeDecisionCard item={item} onAction={() => {}} />);
    await swipe(surface("swipe-decision-surface"), -170, 0);
    expect(posted()).toEqual(["/api/founder/intelligence/decisions-inbox/7/reject"]);
  });

  it("a slow swipe below 120px decides nothing", async () => {
    mount(<SwipeDecisionCard item={item} onAction={() => {}} />);
    await swipe(surface("swipe-decision-surface"), 90, 0);
    expect(posted()).toEqual([]);
  });

  it("a fast flick past 60px approves (the velocity rule survived)", async () => {
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 5));
    mount(<SwipeDecisionCard item={item} onAction={() => {}} />);
    await swipe(surface("swipe-decision-surface"), 90, 0);
    expect(posted()).toEqual(["/api/founder/intelligence/decisions-inbox/7/approve"]);
  });
});

describe("founder-bridge/BridgeAtlasSheet.tsx", () => {
  it("a drag up from peek snaps open", async () => {
    mount(<BridgeAtlasSheet />);
    const el = surface("bridge-atlas-sheet");
    expect(el.getAttribute("data-snap")).toBe("peek");
    await swipe(el, 0, -320);
    expect(el.getAttribute("data-snap")).not.toBe("peek");
  });

  it("a short drag up stays at peek", async () => {
    mount(<BridgeAtlasSheet />);
    const el = surface("bridge-atlas-sheet");
    await swipe(el, 0, -30);
    expect(el.getAttribute("data-snap")).toBe("peek");
  });
});
