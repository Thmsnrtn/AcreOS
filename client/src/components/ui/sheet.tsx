"use client"

import * as React from "react"
import * as SheetPrimitive from "@radix-ui/react-dialog"
import { cva, type VariantProps } from "class-variance-authority"
import { motion } from "@/lib/motion-features";
import { X } from "lucide-react"

import { cn } from "@/lib/utils"
import { useReducedMotionPreference } from "@/lib/motion-tokens"
import { useSnapBackDrag, type DragEndInfo } from "@/lib/motion-drag"

const Sheet = SheetPrimitive.Root

const SheetTrigger = SheetPrimitive.Trigger

const SheetClose = SheetPrimitive.Close

const SheetPortal = SheetPrimitive.Portal

const SheetOverlay = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <SheetPrimitive.Overlay
    className={cn(
      // z-modal (60) sits above MobileBottomNav (z-floating/50) so the bottom
      // nav doesn't paint over sheet scrims on mobile.
      "fixed inset-0 z-modal command-backdrop data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      className
    )}
    {...props}
    ref={ref}
  />
))
SheetOverlay.displayName = SheetPrimitive.Overlay.displayName

const sheetVariants = cva(
  // modal-surface, not liquid-glass: the command-backdrop overlay under
  // the sheet already blurs the page, and a second backdrop-filter on the
  // panel is the WebKit combination that left panels unpainted on iOS.
  "fixed z-modal gap-4 modal-surface p-6 shadow-lg transition ease-in-out data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:duration-300 data-[state=open]:duration-500",
  {
    variants: {
      side: {
        top: "inset-x-0 top-0 border-b data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top",
        bottom:
          "inset-x-0 bottom-0 border-t data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
        left: "inset-y-0 left-0 h-full w-3/4 border-r data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left sm:max-w-sm",
        right:
          "inset-y-0 right-0 h-full w-3/4  border-l data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right sm:max-w-sm",
      },
    },
    defaultVariants: {
      side: "right",
    },
  }
)

interface SheetContentProps
  extends React.ComponentPropsWithoutRef<typeof SheetPrimitive.Content>,
    VariantProps<typeof sheetVariants> {}

const SheetContent = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Content>,
  SheetContentProps
>(({ side = "right", className, children, ...props }, ref) => {
  // Bottom-side sheets get iOS-style swipe-to-dismiss + a grabber pill.
  // Top/left/right keep the original behavior — bottom sheets are the
  // surface where the gesture matches user expectation (share sheet,
  // quick-add). The drag wrapper fires a Radix close on commit by
  // clicking the hidden SheetPrimitive.Close button — that keeps the
  // open-state owner unchanged regardless of whether the consumer uses
  // controlled or uncontrolled <Sheet>.
  const isBottom = side === "bottom";
  const reduced = useReducedMotionPreference();
  const reducedByAttr =
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-motion") === "reduced";
  const skipDrag = !isBottom || reduced || reducedByAttr;
  const closeButtonRef = React.useRef<HTMLButtonElement | null>(null);

  const handleDragEnd = (info: DragEndInfo) => {
    if (info.offset.y > 100 || info.velocity.y > 500) {
      // Defer to the Radix Close button — it owns the open-state mutation,
      // matching both controlled and uncontrolled <Sheet> consumers.
      closeButtonRef.current?.click();
    }
  };
  // Pointer-driven drag (lib/motion-drag), not framer's drag feature: that
  // feature needs domMax, which would undo the LazyMotion bundle saving.
  const drag = useSnapBackDrag({ axis: "y", elastic: 0.2, enabled: !skipDrag, onDragEnd: handleDragEnd });

  return (
    <SheetPortal>
      <SheetOverlay />
      <SheetPrimitive.Content
        ref={ref}
        className={cn(sheetVariants({ side }), className)}
        {...props}
      >
        {isBottom && !skipDrag ? (
          <motion.div
            {...drag.props}
            data-testid="sheet-drag-surface"
            className="h-full w-full"
          >
            <div
              aria-hidden
              className="mx-auto mt-2 h-1 w-9 rounded-full bg-acr-line"
            />
            {children}
          </motion.div>
        ) : (
          <>
            {isBottom && (
              <div
                aria-hidden
                className="mx-auto mt-2 h-1 w-9 rounded-full bg-acr-line"
              />
            )}
            {children}
          </>
        )}
        <SheetPrimitive.Close
          ref={closeButtonRef}
          className="absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-secondary"
        >
          <X className="h-4 w-4" />
          <span className="sr-only">Close</span>
        </SheetPrimitive.Close>
      </SheetPrimitive.Content>
    </SheetPortal>
  );
})
SheetContent.displayName = SheetPrimitive.Content.displayName

const SheetHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex flex-col space-y-2 text-center sm:text-left",
      className
    )}
    {...props}
  />
)
SheetHeader.displayName = "SheetHeader"

const SheetFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      "flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2",
      className
    )}
    {...props}
  />
)
SheetFooter.displayName = "SheetFooter"

const SheetTitle = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Title>
>(({ className, ...props }, ref) => (
  <SheetPrimitive.Title
    ref={ref}
    className={cn("text-lg font-semibold text-foreground [overflow-wrap:anywhere]", className)}
    {...props}
  />
))
SheetTitle.displayName = SheetPrimitive.Title.displayName

const SheetDescription = React.forwardRef<
  React.ElementRef<typeof SheetPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof SheetPrimitive.Description>
>(({ className, ...props }, ref) => (
  <SheetPrimitive.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground [overflow-wrap:anywhere]", className)}
    {...props}
  />
))
SheetDescription.displayName = SheetPrimitive.Description.displayName

export {
  Sheet,
  SheetPortal,
  SheetOverlay,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
}
