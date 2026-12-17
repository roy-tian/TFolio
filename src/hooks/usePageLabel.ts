import { useMemo } from "react"
import { useTranslation } from "react-i18next"

/** Inserting at the front renumbers every page, but only the last label is new. */
export function usePageLabel(key: "viewer.pageLabel" | "sidebar.thumbnailLabel") {
  const { t } = useTranslation()

  return useMemo(() => {
    const labels: string[] = []

    return (pageNumber: number) => (labels[pageNumber] ??= t(key, { pageNumber }))
  }, [key, t])
}
