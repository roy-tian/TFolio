import { Minus, Plus } from "lucide-react"
import { useState } from "react"

import { ToolbarTooltip } from "@/components/ToolbarTooltip"
import { Button } from "@/components/ui/button"
import { Slider } from "@/components/ui/slider"
import type { Shortcut } from "@/lib/shortcuts"

type SliderStepperProps = {
  canDecrease: boolean
  canIncrease: boolean
  /** `atLimit` says why the step is off, at the end of the range. */
  decrease: { atLimit?: string; label: string; shortcut?: Shortcut }
  disabled?: boolean
  /** Names the whole control; a level put here stays readable at any time. */
  groupLabel: string
  increase: { atLimit?: string; label: string; shortcut?: Shortcut }
  max: number
  min: number
  /** The drag let go, or a key moved the thumb. */
  onCommit: (value: number) => void
  onDecrease: () => void
  onIncrease: () => void
  /** Every step of a drag, before it is let go. */
  onPreview: (value: number) => void
  /** Beside the plus button, following the thumb while it is dragged; pressed,
      it does what its hint names. */
  readout?: {
    hint: string
    /** Where a press would change nothing: the hint stays shut. */
    idle: (value: number) => boolean
    /** Must contain `text(value)`, so a voice command naming what is on screen
        finds the button. */
    label: (value: number) => string
    onPress: () => void
    shortcut?: Shortcut
    text: (value: number) => string
  }
  sliderLabel: string
  slot: string
  /** How far an arrow key moves the thumb, and the grain a drag snaps to. */
  step?: number
  value: number
  valueText: (value: number) => string
}

// Base UI hands back an array for a slider given one, as this one always is.
function firstValue(next: number | readonly number[], fallback: number) {
  return Array.isArray(next) ? (next[0] ?? fallback) : (next as number)
}

/** A minus button, a slider and a plus button: the buttons step to the next
    rung, the slider travels anywhere between. */
export function SliderStepper({
  canDecrease,
  canIncrease,
  decrease,
  disabled = false,
  groupLabel,
  increase,
  max,
  min,
  onCommit,
  onDecrease,
  onIncrease,
  onPreview,
  readout,
  sliderLabel,
  slot,
  step,
  value,
  valueText,
}: SliderStepperProps) {
  // The owner may only take a drag in once it is let go, so the thumb and the
  // readout follow the pointer from here meanwhile.
  const [dragValue, setDragValue] = useState<number | null>(null)
  const shown = dragValue ?? value
  // A step greyed at its end says why, with no chord it would not answer.
  const decreaseAtLimit = disabled || canDecrease ? undefined : decrease.atLimit
  const increaseAtLimit = disabled || canIncrease ? undefined : increase.atLimit

  return (
    <div
      aria-label={groupLabel}
      className="flex items-center gap-1"
      data-slot={slot}
      role="group"
    >
      <ToolbarTooltip
        label={decreaseAtLimit ?? decrease.label}
        shortcut={decreaseAtLimit === undefined ? decrease.shortcut : undefined}
      >
        <Button
          aria-label={decrease.label}
          disabled={disabled || !canDecrease}
          onClick={() => onDecrease()}
          size="icon-sm"
          variant="ghost"
        >
          <Minus />
        </Button>
      </ToolbarTooltip>
      {/* An array of one: a scalar makes the wrapper draw a two-thumb range.
          The width needs the wrapper's own `data-horizontal:` to outrank it.
          Centre alignment places the thumb by percentage alone: edge alignment
          measures it first and hides it until then, which a slider mounted in
          a hidden tab or workspace never gets to do. The padding holds the
          half thumb that overhangs at either end. */}
      <Slider
        className="px-1.5 data-horizontal:w-28"
        thumbAlignment="center"
        disabled={disabled}
        max={max}
        min={min}
        step={step}
        onValueChange={(next) => {
          const step = firstValue(next, min)
          setDragValue(step)
          onPreview(step)
        }}
        onValueCommitted={(next) => {
          setDragValue(null)
          onCommit(firstValue(next, min))
        }}
        thumbProps={{
          getAriaLabel: () => sliderLabel,
          getAriaValueText: (_formatted, step) => valueText(step),
        }}
        value={[shown]}
      />
      <ToolbarTooltip
        label={increaseAtLimit ?? increase.label}
        shortcut={increaseAtLimit === undefined ? increase.shortcut : undefined}
      >
        <Button
          aria-label={increase.label}
          disabled={disabled || !canIncrease}
          onClick={() => onIncrease()}
          size="icon-sm"
          variant="ghost"
        >
          <Plus />
        </Button>
      </ToolbarTooltip>
      {readout ? (
        <ToolbarTooltip
          disabled={readout.idle(shown)}
          label={readout.hint}
          shortcut={readout.shortcut}
        >
          <Button
            aria-label={readout.label(shown)}
            className="w-12 px-0 font-mono text-xs font-normal tabular-nums text-muted-foreground"
            data-slot={`${slot}-readout`}
            disabled={disabled}
            onClick={() => readout.onPress()}
            size="sm"
            variant="ghost"
          >
            {readout.text(shown)}
          </Button>
        </ToolbarTooltip>
      ) : null}
    </div>
  )
}
