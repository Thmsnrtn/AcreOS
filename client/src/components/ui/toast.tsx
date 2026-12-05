import * as React from "react"
import * as ToastPrimitives from "@radix-ui/react-toast"
import { cva, type VariantProps } from "class-variance-authority"
import { X } from "lucide-react"

import { cn } from "@/lib/utils"

const ToastProvider = ToastPrimitives.Provider

const ToastViewport = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Viewport>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Viewport>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Viewport
    ref={ref}
    // Anchored BELOW the page top bar, never over it: the destructive toast
    // used to render at top-0 / top-4 and covered the bar's controls (search,
    // Inbox, Settings, bell) at every width. The offset is the shell's
    // safe-area inset plus the bar's height (--topbar-h, index.css); the
    // offline-banner case is handled in index.css. Side padding honours the
    // left/right safe-area insets (landscape notch).
    data-toast-viewport=""
    className={cn(
      "fixed right-0 top-[calc(env(safe-area-inset-top,0px)+var(--topbar-h,3.5rem))] z-toast flex max-h-[calc(100dvh-env(safe-area-inset-top,0px)-var(--topbar-h,3.5rem))] w-full flex-col-reverse gap-2 pb-4 pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))] pt-2 md:max-w-[420px]",
      className
    )}
    {...props}
  />
))
ToastViewport.displayName = ToastPrimitives.Viewport.displayName

// Toast variants — synthesized per Per-Surface Fidelity Principle
// (no direct prototype reference). Closest analogs: .cp-modal in
// acreos/command-palette.jsx (flat homestead surface, hairline border,
// shadow), and the semantic palette tokens --acr-pos/--acr-warn/--acr-neg
// from acreos/theme.jsx.
const toastVariants = cva(
  "group pointer-events-auto relative flex w-full items-center justify-between space-x-4 overflow-hidden rounded-xl p-4 pr-8 transition-all data-[swipe=cancel]:translate-x-0 data-[swipe=end]:translate-x-[var(--radix-toast-swipe-end-x)] data-[swipe=move]:translate-x-[var(--radix-toast-swipe-move-x)] data-[swipe=move]:transition-none data-[state=open]:toast-enter data-[state=closed]:animate-out data-[swipe=end]:animate-out data-[state=closed]:fade-out-80 data-[state=closed]:slide-out-to-right-full",
  {
    variants: {
      variant: {
        // Solid surface, like the semantic variants below: a toast is a
        // notification the user must be able to read over any content, so
        // the default variant is opaque — never the semi-transparent
        // liquid-glass treatment used on chrome surfaces.
        default:
          "border-l-4 bg-[var(--acr-surface)] border-[var(--acr-line)] text-[var(--acr-ink)] shadow-[var(--acr-shadow-2)]",
        success:
          "border-l-4 bg-[var(--acr-pos-soft)] border-[var(--acr-pos)] text-[var(--acr-ink)] shadow-[var(--acr-shadow-2)]",
        warning:
          "border-l-4 bg-[var(--acr-warn-soft)] border-[var(--acr-warn)] text-[var(--acr-ink)] shadow-[var(--acr-shadow-2)]",
        destructive:
          "destructive group border-l-4 bg-[var(--acr-neg-soft)] border-[var(--acr-neg)] text-[var(--acr-ink)] shadow-[var(--acr-shadow-2)]",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

const Toast = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Root> &
    VariantProps<typeof toastVariants>
>(({ className, variant, ...props }, ref) => {
  return (
    <ToastPrimitives.Root
      ref={ref}
      className={cn(toastVariants({ variant }), className)}
      {...props}
    />
  )
})
Toast.displayName = ToastPrimitives.Root.displayName

const ToastAction = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Action>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Action>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Action
    ref={ref}
    className={cn(
      "inline-flex h-8 max-sm:h-11 pointer-coarse:h-11 shrink-0 items-center justify-center rounded-md border bg-transparent px-3 text-sm font-medium ring-offset-background transition-colors hover:bg-secondary focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 group-[.destructive]:border-muted/40 group-[.destructive]:hover:border-destructive/30 group-[.destructive]:hover:bg-destructive group-[.destructive]:hover:text-destructive-foreground group-[.destructive]:focus:ring-destructive",
      className
    )}
    {...props}
  />
))
ToastAction.displayName = ToastPrimitives.Action.displayName

const ToastClose = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Close>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Close>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Close
    ref={ref}
    className={cn(
      // pointer-coarse: touch has no hover to reveal the button and no
      // precision for a 24px target — always visible, 44px tap area.
      "absolute right-2 top-2 rounded-md p-1 pointer-coarse:p-3.5 pointer-coarse:right-0.5 pointer-coarse:top-0.5 pointer-coarse:opacity-100 text-foreground/50 opacity-0 transition-opacity hover:text-foreground focus:opacity-100 focus:outline-none focus:ring-2 group-hover:opacity-100 group-[.destructive]:text-red-300 group-[.destructive]:hover:text-red-50 group-[.destructive]:focus:ring-red-400 group-[.destructive]:focus:ring-offset-red-600",
      className
    )}
    toast-close=""
    aria-label="Dismiss notification"
    {...props}
  >
    <X className="h-4 w-4" />
  </ToastPrimitives.Close>
))
ToastClose.displayName = ToastPrimitives.Close.displayName

const ToastTitle = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Title>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Title>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Title
    ref={ref}
    className={cn("text-sm font-semibold", className)}
    {...props}
  />
))
ToastTitle.displayName = ToastPrimitives.Title.displayName

const ToastDescription = React.forwardRef<
  React.ElementRef<typeof ToastPrimitives.Description>,
  React.ComponentPropsWithoutRef<typeof ToastPrimitives.Description>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Description
    ref={ref}
    className={cn("text-sm opacity-90", className)}
    {...props}
  />
))
ToastDescription.displayName = ToastPrimitives.Description.displayName

type ToastProps = React.ComponentPropsWithoutRef<typeof Toast>

type ToastActionElement = React.ReactElement<typeof ToastAction>

export {
  type ToastProps,
  type ToastActionElement,
  ToastProvider,
  ToastViewport,
  Toast,
  ToastTitle,
  ToastDescription,
  ToastClose,
  ToastAction,
}
