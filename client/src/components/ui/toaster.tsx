import { useToast } from "@/hooks/use-toast"
import { popUpText } from "@/lib/error-utils"
import {
  Toast,
  ToastClose,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from "@/components/ui/toast"

const tidy = (words: React.ReactNode) => (typeof words === "string" ? popUpText(words) : words)

export function Toaster() {
  const { toasts } = useToast()

  return (
    <ToastProvider>
      {toasts.map(function ({ id, title, description, action, ...props }) {
        return (
          <Toast key={id} {...props}>
            <div className="grid gap-1">
              {title && <ToastTitle>{tidy(title)}</ToastTitle>}
              {description && (
                <ToastDescription>{tidy(description)}</ToastDescription>
              )}
            </div>
            {action}
            <ToastClose />
          </Toast>
        )
      })}
      <ToastViewport aria-live="polite" aria-label="Notifications" />
    </ToastProvider>
  )
}
