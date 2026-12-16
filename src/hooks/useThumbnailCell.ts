import { createContext, useContext } from "react"

import { THUMBNAIL_WIDTH } from "@/lib/viewMode"

/** The long side of every page's square (`cell`), and the one its render is
    sized by (`renderCell`), which trails a change of size until it rests: the
    old pixels scale meanwhile, rather than every page rendering at each step.
    The sidebar's is fixed; the page grid's is the reader's. */
export type ThumbnailCell = { cell: number; renderCell: number }

export const ThumbnailCellContext = createContext<ThumbnailCell>({
  cell: THUMBNAIL_WIDTH,
  renderCell: THUMBNAIL_WIDTH,
})

export function useThumbnailCell() {
  return useContext(ThumbnailCellContext)
}
