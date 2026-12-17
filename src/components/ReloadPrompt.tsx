import { useTranslation } from "react-i18next"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"

export type ReloadReason = "changed" | "manual"

type ReloadPromptProps = {
  name: string
  onAnswer: (reload: boolean) => void
  open: boolean
  reason?: ReloadReason
}

/** Asked before reloading a tab that holds unsaved work — whether triggered by
    opening a file changed elsewhere, or by refreshing the tab directly. */
export function ReloadPrompt({
  name,
  onAnswer,
  open,
  reason = "changed",
}: ReloadPromptProps) {
  const { t } = useTranslation()

  return (
    <AlertDialog
      onOpenChange={(next) => {
        if (!next) {
          onAnswer(false)
        }
      }}
      open={open}
    >
      <AlertDialogContent data-slot="reload-prompt">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t(reason === "manual" ? "tabs.reloadManualTitle" : "tabs.reloadTitle", {
              name,
            })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t(
              reason === "manual"
                ? "tabs.reloadManualDescription"
                : "tabs.reloadDescription",
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-action="reload-keep">
            {t("tabs.reloadKeep")}
          </AlertDialogCancel>
          <AlertDialogAction
            data-action="reload-confirm"
            onClick={() => onAnswer(true)}
            variant="destructive"
          >
            {t("tabs.reloadConfirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
