import type { CSSProperties } from "react"

import {
  pageNumbersLabel,
  PAGE_NUMBERS_BOTTOM_MARGIN,
  PAGE_NUMBERS_FONT_STACK,
  PAGE_NUMBERS_SIDE_MARGIN,
  type PageNumbersPlacement,
} from "@/lib/pageNumbers"

/** A4's width in points: the sheet this preview stands in for, so the margins
    below can be read straight off the backend's own constants. */
const A4_WIDTH = 595.276
/** How much of the page's bottom is shown, in points — a third of A4. The torn
    top edge is what says the rest of the page carries on above. */
const SLICE_HEIGHT = 280
/** Teeth across the tear. Even, so it starts and ends on the paper's edge. */
const TEAR_TEETH = 56
/** Against the 11 pt the page sets: true to scale the label would be four
    pixels tall, so the preview magnifies it and keeps placement honest. */
const LABEL_SIZE = 10

/** Which edge of the sheet a number is measured from, mirroring
    `PageNumberAnchor` in `page_numbers.rs`. */
type Anchor = "center" | "left" | "right"
type SheetBackdrop = "dark" | "complex"
type LabelTone = "black" | "white" | "outlined"

/** White outline drawn behind the black glyph via an 8-point zero-blur ring,
    wrapped in a tight black drop-shadow so it mirrors the PDF output cleanly
    across every WebView engine without miter spikes or duplicated text. */
const OUTLINED_LABEL_STYLE: CSSProperties = {
  color: "#000000",
  textShadow: [
    "1.2px 0 0 #ffffff",
    "-1.2px 0 0 #ffffff",
    "0 1.2px 0 #ffffff",
    "0 -1.2px 0 #ffffff",
    "0.85px 0.85px 0 #ffffff",
    "-0.85px 0.85px 0 #ffffff",
    "0.85px -0.85px 0 #ffffff",
    "-0.85px -0.85px 0 #ffffff",
  ].join(", "),
  filter: "drop-shadow(0 0.4px 1.2px rgba(0, 0, 0, 0.6))",
}

function offset(points: number, extent: number) {
  return `${(points / extent) * 100}%`
}

function anchorStyle(anchor: Anchor) {
  const side = offset(PAGE_NUMBERS_SIDE_MARGIN, A4_WIDTH)

  switch (anchor) {
    case "left":
      return { left: side }
    case "right":
      return { right: side }
    default:
      return { left: "50%", transform: "translateX(-50%)" }
  }
}

function labelTone(backdrop: SheetBackdrop, smartColor: boolean): LabelTone {
  if (!smartColor) {
    return "black"
  }

  return backdrop === "dark" ? "white" : "outlined"
}

function labelToneStyle(tone: LabelTone): CSSProperties {
  switch (tone) {
    case "white":
      return { color: "#ffffff" }
    case "outlined":
      return OUTLINED_LABEL_STYLE
    default:
      return { color: "#000000" }
  }
}

/** The paper's ragged top: everything above the zigzag is the dialog's own
    surface, so the sheet reads as a page torn across rather than a short one. */
function TornEdge() {
  const points = Array.from(
    { length: TEAR_TEETH + 1 },
    (_, index) => `${index},${index % 2 === 0 ? 0 : 1}`,
  ).join(" ")

  return (
    <svg
      aria-hidden
      className="absolute inset-x-0 top-0 h-[3px] w-full"
      preserveAspectRatio="none"
      viewBox={`0 0 ${TEAR_TEETH} 1`}
    >
      <polygon fill="var(--popover)" points={points} />
      <polyline
        fill="none"
        points={points}
        stroke="var(--border)"
        strokeWidth={1}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}

/** Bottom-strip backdrop centered on the page-number baseline so fixed and
    mirrored placements always land squarely inside the sample surface. */
function Backdrop({ kind }: { kind: SheetBackdrop }) {
  if (kind === "dark") {
    return (
      <div
        aria-hidden="true"
        className="absolute inset-x-0 bottom-0 h-[47%] bg-[#262c36]"
      />
    )
  }

  return (
    <svg
      aria-hidden="true"
      className="absolute inset-x-0 bottom-0 h-[47%] w-full"
      preserveAspectRatio="none"
      viewBox="0 0 595 132"
    >
      <rect fill="#f5f1ea" height="132" width="595" x="0" y="0" />
      <polygon fill="#1f2937" points="0,0 132,0 94,132 0,132" />
      <polygon fill="#c95d46" points="108,0 166,0 138,132 80,132" />
      <polygon fill="#ffffff" points="154,0 206,0 178,132 126,132" />
      <polygon fill="#2b7a78" points="190,0 298,0 260,132 166,132" />
      <polygon fill="#d4a23a" points="282,0 386,0 354,132 248,132" />
      <polygon fill="#334155" points="372,0 490,0 460,132 342,132" />
      <polygon fill="#5b8fb9" points="476,0 595,0 595,132 446,132" />
      <circle cx="144" cy="84" fill="#0f172a" fillOpacity="0.24" r="32" />
      <circle cx="430" cy="48" fill="#c95d46" fillOpacity="0.4" r="38" />
      <line
        stroke="#0f172a"
        strokeOpacity="0.3"
        strokeWidth="5"
        x1="0"
        x2="595"
        y1="62"
        y2="78"
      />
    </svg>
  )
}

type SheetProps = {
  anchor: Anchor
  backdrop: SheetBackdrop
  caption: string
  printed: number
  smartColor: boolean
  testId?: string
}

function Sheet({
  anchor,
  backdrop,
  caption,
  printed,
  smartColor,
  testId,
}: SheetProps) {
  const tone = labelTone(backdrop, smartColor)

  return (
    <div className="flex flex-col gap-1">
      <div
        className="relative w-full overflow-hidden rounded-b-md border border-t-0 bg-white shadow-sm"
        data-backdrop={backdrop}
        style={{ aspectRatio: `${A4_WIDTH} / ${SLICE_HEIGHT}` }}
      >
        <Backdrop kind={backdrop} />
        <TornEdge />
        <span
          className="absolute whitespace-nowrap"
          data-smart-style={tone}
          data-testid={testId}
          style={{
            bottom: offset(PAGE_NUMBERS_BOTTOM_MARGIN, SLICE_HEIGHT),
            fontFamily: PAGE_NUMBERS_FONT_STACK,
            fontSize: `${LABEL_SIZE}px`,
            lineHeight: 1,
            ...labelToneStyle(tone),
            ...anchorStyle(anchor),
          }}
        >
          {pageNumbersLabel(printed)}
        </span>
      </div>
      <span className="text-center text-xs text-muted-foreground">{caption}</span>
    </div>
  )
}

type PageNumbersPreviewProps = {
  captions: { even: string; every: string; odd: string }
  placement: PageNumbersPlacement
  printed: number
  smartColor: boolean
}

function fixedAnchor(placement: Exclude<PageNumbersPlacement, "auto">): Anchor {
  switch (placement) {
    case "bottomLeft":
      return "left"
    case "bottomCenter":
      return "center"
    case "bottomRight":
      return "right"
  }
}

export function PageNumbersPreview({
  captions,
  placement,
  printed,
  smartColor,
}: PageNumbersPreviewProps) {
  return (
    // Share one grid cell with an invisible mirrored pair in fixed placements
    // so switching never resizes the dialog, while keeping hidden captions out
    // of the preview element whose `textContent` e2e inspects.
    <div className="grid grid-cols-1">
      {placement === "auto" ? null : (
        <div
          aria-hidden="true"
          className="invisible col-start-1 row-start-1 flex flex-col gap-3"
        >
          <Sheet
            anchor="right"
            backdrop="dark"
            caption={captions.odd}
            printed={printed}
            smartColor={smartColor}
          />
          <Sheet
            anchor="left"
            backdrop="complex"
            caption={captions.even}
            printed={printed + 1}
            smartColor={smartColor}
          />
        </div>
      )}

      <div
        className="col-start-1 row-start-1 flex flex-col gap-3"
        data-testid="page-numbers-preview"
      >
        {placement === "auto" ? (
          <>
            <Sheet
              anchor="right"
              backdrop="dark"
              caption={captions.odd}
              printed={printed}
              smartColor={smartColor}
              testId="page-numbers-sample"
            />
            <Sheet
              anchor="left"
              backdrop="complex"
              caption={captions.even}
              printed={printed + 1}
              smartColor={smartColor}
              testId="page-numbers-sample-even"
            />
          </>
        ) : (
          <Sheet
            anchor={fixedAnchor(placement)}
            backdrop="dark"
            caption={captions.every}
            printed={printed}
            smartColor={smartColor}
            testId="page-numbers-sample"
          />
        )}
      </div>
    </div>
  )
}
