import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { PdfLayerOutcome, PdfProgress } from "@/lib/progress"
import type { PaddingSheet } from "@/lib/padding"
import {
  draftFirstPrinted,
  draftFromConfig,
  draftFromPreferences,
  pageNumbersRange,
  parsePageNumbersDraft,
  storedPageNumbersPreferences,
  storePageNumbersPreferences,
  type PageNumbersConfig,
  type PageNumbersDraft,
} from "@/lib/pageNumbers"

type UsePageNumbersOptions = {
  activeConfig: PageNumbersConfig | null
  documentId: number
  /** Stops the run in flight, which rolls the document back. Resolves to
      whether the backend had one listed to stop. */
  onCancel: () => Promise<boolean>
  onSet: (
    config: PageNumbersConfig | null,
    pageCount: number,
    onProgress: (progress: PdfProgress) => void,
  ) => Promise<PdfLayerOutcome>
  pageCount: number
  padding: readonly PaddingSheet[]
}

/**
 * The document's own numbers, else the style last applied. Both are in hand
 * before the dialog paints — settings are read once, at startup.
 */
function openingDraft(
  activeConfig: PageNumbersConfig | null,
  pageCount: number,
  padding: readonly PaddingSheet[],
): PageNumbersDraft {
  return activeConfig
    ? draftFromConfig(activeConfig, pageCount, padding)
    : draftFromPreferences(storedPageNumbersPreferences(), pageCount + padding.length)
}

/** Owns the dialog's disposable draft; only apply and remove touch the PDF. */
export function usePageNumbers({
  activeConfig,
  documentId,
  onCancel,
  onSet,
  pageCount,
  padding,
}: UsePageNumbersOptions) {
  const [settings, setSettings] = useState<PageNumbersDraft>(() =>
    openingDraft(activeConfig, pageCount, padding),
  )
  // A pending layout edit can land after the dialog opens. Follow it until
  // the reader types a range, even if they already changed the style.
  const [rangeEdited, setRangeEdited] = useState(false)
  const draft = useMemo(() => {
    if (rangeEdited) {
      return settings
    }

    return { ...settings, range: pageNumbersRange(activeConfig, pageCount, padding) }
  }, [activeConfig, padding, pageCount, rangeEdited, settings])
  const setDraft = (next: PageNumbersDraft) => {
    if (next.range !== draft.range) {
      setRangeEdited(true)
    }
    setSettings(next)
  }
  const [isApplying, setIsApplying] = useState(false)
  const [isStopping, setIsStopping] = useState(false)
  const [progress, setProgress] = useState<PdfProgress | null>(null)
  const [open, setOpen] = useState(false)
  // A stop the backend had nothing to answer with, still owed to the reader.
  const unanswered = useRef(false)
  // Synchronous guard against rapid double-clicks before React disables buttons.
  const applyingRef = useRef(false)
  // Invalidated on document switch so a settling run from the previous document
  // never clears this document's lock or closes its dialog.
  const runIdRef = useRef(0)

  const ask = useCallback(async () => {
    if (await onCancel()) {
      unanswered.current = false
    }
  }, [onCancel])

  /**
   * A stop pressed before the command lists itself reaches nothing, so the ask
   * is repeated here, where every event comes from a run that *is* listed.
   */
  const trackProgress = useCallback(
    (next: PdfProgress) => {
      setProgress(next)

      if (unanswered.current) {
        void ask()
      }
    },
    [ask],
  )

  const onOpenChange = useCallback(
    (nextOpen: boolean) => {
      // Keep the determinate feedback in view until the document transaction
      // settles. The successful path closes itself below.
      if (!nextOpen && (isApplying || applyingRef.current)) {
        return
      }

      setOpen(nextOpen)

      if (nextOpen) {
        setRangeEdited(false)
        setSettings(openingDraft(activeConfig, pageCount, padding))
      }
    },
    [activeConfig, isApplying, pageCount, padding],
  )

  const openDialog = useCallback(() => onOpenChange(true), [onOpenChange])

  // One parse feeds both the apply and the error the dialog shows, so the
  // config applied is always the one the reader saw validated.
  const parsed = useMemo(
    () => parsePageNumbersDraft(draft, pageCount, padding),
    [draft, pageCount, padding],
  )

  const apply = useCallback(async () => {
    if (applyingRef.current || !parsed.config || pageCount < 1) {
      return
    }

    const runId = ++runIdRef.current
    applyingRef.current = true
    unanswered.current = false
    setProgress({ completed: 0, total: pageCount * 2 })
    setIsApplying(true)
    setIsStopping(false)
    try {
      // Only an accepted change is worth remembering as a style. A stop also
      // leaves the dialog, but takes nothing: the document is back as it was.
      const outcome = await onSet(parsed.config, pageCount, (next) => {
        if (runIdRef.current === runId) {
          trackProgress(next)
        }
      })

      if (runIdRef.current !== runId) {
        return
      }
      if (outcome === "applied") {
        storePageNumbersPreferences(parsed.config)
      }
      if (outcome !== "failed") {
        setOpen(false)
      }
    } finally {
      if (runIdRef.current === runId) {
        applyingRef.current = false
        setProgress(null)
        setIsApplying(false)
        setIsStopping(false)
      }
    }
  }, [onSet, pageCount, parsed, trackProgress])

  const remove = useCallback(async () => {
    if (applyingRef.current || !activeConfig || pageCount < 1) {
      return
    }

    const runId = ++runIdRef.current
    applyingRef.current = true
    unanswered.current = false
    setProgress({ completed: 0, total: pageCount * 2 })
    setIsApplying(true)
    setIsStopping(false)
    try {
      const outcome = await onSet(null, pageCount, (next) => {
        if (runIdRef.current === runId) {
          trackProgress(next)
        }
      })

      if (runIdRef.current !== runId) {
        return
      }
      if (outcome !== "failed") {
        setOpen(false)
      }
    } finally {
      if (runIdRef.current === runId) {
        applyingRef.current = false
        setProgress(null)
        setIsApplying(false)
        setIsStopping(false)
      }
    }
  }, [activeConfig, onSet, pageCount, trackProgress])

  /**
   * The ask is the one message that does not queue behind the work it stops;
   * it is repeated from the run's progress until the backend answers.
   */
  const stop = useCallback(() => {
    if (!isApplying) {
      return
    }

    unanswered.current = true
    setIsStopping(true)
    void ask()
  }, [ask, isApplying])

  // A draft belongs to one open document, so a switch closes the dialog; the
  // next open re-derives the draft, leaving nothing to reset here.
  useEffect(() => {
    runIdRef.current += 1
    applyingRef.current = false
    unanswered.current = false
    setOpen(false)
    setIsApplying(false)
    setIsStopping(false)
    setProgress(null)
  }, [documentId])

  return {
    apply,
    draft,
    firstPrinted: draftFirstPrinted(draft, padding),
    hasPageNumbers: activeConfig !== null,
    isApplying,
    isStopping,
    onOpenChange,
    open,
    openDialog,
    progress,
    remove,
    setDraft,
    sheetCount: pageCount + padding.length,
    stop,
    validationError: parsed.error,
  }
}
