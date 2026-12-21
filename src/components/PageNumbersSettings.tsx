import { Popover as PopoverPrimitive } from "@base-ui/react/popover"
import { Info, Sparkles } from "lucide-react"
import { useId, useState, type ReactNode, type Ref } from "react"
import { useTranslation } from "react-i18next"

import { PageNumbersPreview } from "@/components/PageNumbersPreview"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  clampPageNumbersStart,
  draftPlacement,
  draftWithPlacement,
  isPlacement,
  maxPageNumbersStart,
  type PageNumbersDraft,
  type PageNumbersValidationError,
} from "@/lib/pageNumbers"
import { cn } from "@/lib/utils"

/** Gradient id is hook-generated: two panels on screen at once must not share
    one definition. `userSpaceOnUse` spans the whole viewBox, not each stroke. */
function SmartIcon() {
  const gradientId = useId()

  return (
    <Sparkles style={{ stroke: `url(#${gradientId})` }}>
      <defs>
        <linearGradient
          gradientUnits="userSpaceOnUse"
          id={gradientId}
          x1="2"
          x2="22"
          y1="2"
          y2="22"
        >
          <stop offset="0%" stopColor="#6366f1" />
          <stop offset="50%" stopColor="#ec4899" />
          <stop offset="100%" stopColor="#f59e0b" />
        </linearGradient>
      </defs>
    </Sparkles>
  )
}

type SettingLabelProps = {
  about?: string
  children: ReactNode
  hint?: string
  hintPopover?: PopoverPrimitive.Handle<string>
  htmlFor?: string
  id?: string
  note?: string
  /** Whether this setting decides something for itself, which its marker says
      before its name does. */
  smart?: boolean
}

/** A control's name with its explanation on hover beside it, keeping the panel
    compact while leaving the button clickable for keyboard and touch. */
function SettingLabel({
  about,
  children,
  hint,
  hintPopover,
  htmlFor,
  id,
  note,
  smart = false,
}: SettingLabelProps) {
  return (
    <div className="flex min-h-6 min-w-0 items-center gap-0.5">
      <FieldLabel className="min-w-0" htmlFor={htmlFor} id={id}>
        {children}
      </FieldLabel>
      {hint && hintPopover ? (
        <PopoverTrigger
          delay={0}
          handle={hintPopover}
          openOnHover
          payload={hint}
          render={<Button aria-label={about} size="icon-xs" variant="ghost" />}
        >
          {smart ? <SmartIcon /> : <Info />}
        </PopoverTrigger>
      ) : null}
      {note ? (
        <span className="ml-1.5 shrink-0 text-xs text-muted-foreground">
          {note}
        </span>
      ) : null}
    </div>
  )
}

type PageNumbersSettingsProps = {
  className?: string
  draft: PageNumbersDraft
  firstPrinted: number
  /** Prefix for the field ids, so two of these can share a page. */
  idPrefix?: string
  onDraftChange: (draft: PageNumbersDraft) => void
  pageCount: number
  ref?: Ref<HTMLDivElement>
  validationError: PageNumbersValidationError | null
}

/** The page numbers' own controls, apart from the dialog that applies them. */
export function PageNumbersSettings({
  className,
  draft,
  firstPrinted,
  idPrefix = "page-numbers",
  onDraftChange,
  pageCount,
  ref,
  validationError,
}: PageNumbersSettingsProps) {
  const { t } = useTranslation()
  const [hintPopover] = useState(() => PopoverPrimitive.createHandle<string>())
  const about = t("pageNumbers.about")
  const rangeInvalid = validationError === "range" || validationError === "padding"
  const maxStart = maxPageNumbersStart()
  const positionId = `${idPrefix}-position-label`
  const rangeId = `${idPrefix}-range`
  const startId = `${idPrefix}-start`
  const blankPagesId = `${idPrefix}-blank-pages`
  const colorHandlingId = `${idPrefix}-color-handling`
  const smartColorId = `${idPrefix}-smart-color`
  const blankPages = !draft.blankCounted
    ? "skip"
    : draft.blankNumbered
      ? "show"
      : "hide"
  const blankPageOptions = [
    { value: "show", label: t("pageNumbers.blankCountAndShow") },
    { value: "hide", label: t("pageNumbers.blankCountAndHide") },
    { value: "skip", label: t("pageNumbers.blankSkip") },
  ] as const

  return (
    // From `sm` the sheet sticks, so it stays in view while the controls pass
    // it; natural heights keep short content from earning a scrollbar.
    <div className={cn("flex flex-col gap-5 sm:flex-row", className)} ref={ref}>
      <Field className="sm:sticky sm:top-0 sm:w-[12rem] sm:shrink-0 sm:self-start">
        <FieldLabel>{t("pageNumbers.preview")}</FieldLabel>
        <PageNumbersPreview
          captions={{
            even: t("pageNumbers.previewEven"),
            every: t("pageNumbers.previewEvery"),
            odd: t("pageNumbers.previewOdd"),
          }}
          placement={draftPlacement(draft)}
          printed={firstPrinted}
          smartColor={draft.smartColor}
        />
      </Field>

      <div className="min-w-0 flex-1">
        <FieldGroup>
          {/* One choice, not two: single-sided is the three fixed places and
              double-sided is `auto`, so a separate ask only took a choice back. */}
          <Field>
            <SettingLabel
              about={about}
              hint={t("pageNumbers.positionHint")}
              hintPopover={hintPopover}
              id={positionId}
            >
              {t("pageNumbers.position")}
            </SettingLabel>
            <ToggleGroup
              aria-labelledby={positionId}
              className="max-w-full items-stretch"
              onValueChange={([value]) => {
                if (value && isPlacement(value)) {
                  onDraftChange(draftWithPlacement(draft, value))
                }
              }}
              size="sm"
              spacing={0}
              value={[draftPlacement(draft)]}
              variant="outline"
            >
              <ToggleGroupItem
                className="h-auto min-h-7 shrink whitespace-normal py-1 text-center"
                value="bottomLeft"
              >
                {t("pageNumbers.positionBottomLeft")}
              </ToggleGroupItem>
              <ToggleGroupItem
                className="h-auto min-h-7 shrink whitespace-normal py-1 text-center"
                value="bottomCenter"
              >
                {t("pageNumbers.positionBottomCenter")}
              </ToggleGroupItem>
              <ToggleGroupItem
                className="h-auto min-h-7 shrink whitespace-normal py-1 text-center"
                value="bottomRight"
              >
                {t("pageNumbers.positionBottomRight")}
              </ToggleGroupItem>
              <ToggleGroupItem
                className="h-auto min-h-7 shrink whitespace-normal py-1 text-center"
                value="auto"
              >
                {t("pageNumbers.positionAuto")}
              </ToggleGroupItem>
            </ToggleGroup>
          </Field>

          <div className="grid grid-cols-2 gap-4">
            <Field className="min-w-0" data-invalid={rangeInvalid}>
              <SettingLabel
                about={about}
                hint={t("pageNumbers.rangeHint")}
                hintPopover={hintPopover}
                htmlFor={rangeId}
                note={t("pageNumbers.rangeTotal", { count: pageCount })}
              >
                {t("pageNumbers.range")}
              </SettingLabel>
              <Input
                aria-invalid={rangeInvalid}
                className="min-w-0"
                data-testid="page-numbers-range"
                id={rangeId}
                onChange={(event) =>
                  onDraftChange({ ...draft, range: event.target.value })
                }
                placeholder={`1-${pageCount}`}
                value={draft.range}
              />
              {rangeInvalid ? (
                <FieldError>
                  {validationError === "padding"
                    ? t("pageNumbers.errorPadding")
                    : t("pageNumbers.errorRange", { max: pageCount })}
                </FieldError>
              ) : null}
            </Field>

            <Field className="min-w-0" data-invalid={validationError === "start"}>
              <SettingLabel
                about={about}
                hint={t("pageNumbers.startHint")}
                hintPopover={hintPopover}
                htmlFor={startId}
              >
                {t("pageNumbers.start")}
              </SettingLabel>
              <Input
                aria-invalid={validationError === "start"}
                data-testid="page-numbers-start"
                id={startId}
                inputMode="numeric"
                max={maxStart}
                min={1}
                // Half-typed numbers must not be snapped mid-entry; leaving the
                // field is what settles it, so the clamp happens there.
                onBlur={(event) => {
                  const settled = clampPageNumbersStart(event.target.value)

                  if (settled !== draft.start) {
                    onDraftChange({ ...draft, start: settled })
                  }
                }}
                onChange={(event) =>
                  onDraftChange({ ...draft, start: event.target.value })
                }
                placeholder={t("pageNumbers.startPlaceholder")}
                type="number"
                value={draft.start}
              />
              {validationError === "start" ? (
                <FieldError>
                  {t("pageNumbers.errorStart", { max: maxStart })}
                </FieldError>
              ) : null}
            </Field>
          </div>

          {/* Halves, as the row above, unless the longest choice needs more:
              then the colour column gives way, and goes under once too narrow. */}
          <div className="flex flex-wrap items-start gap-4">
            <Field className="w-auto max-w-full min-w-[calc(50%-0.5rem)]">
              <SettingLabel
                about={about}
                hint={t("pageNumbers.blankPagesHint")}
                hintPopover={hintPopover}
                htmlFor={blankPagesId}
              >
                {t("pageNumbers.blankPages")}
              </SettingLabel>
              <Select
                items={blankPageOptions}
                onValueChange={(value) => {
                  if (value === "show" || value === "hide" || value === "skip") {
                    onDraftChange({
                      ...draft,
                      blankCounted: value !== "skip",
                      blankNumbered: value === "show",
                    })
                  }
                }}
                value={blankPages}
              >
                <SelectTrigger
                  className="w-full min-w-0"
                  data-testid="page-numbers-blank-pages"
                  id={blankPagesId}
                >
                  {/* Every choice lies under the one shown, so the trigger
                      is as wide as the longest and none is cut when chosen. */}
                  <span className="grid min-w-0 flex-1 text-left">
                    {blankPageOptions.map(({ value, label }) => (
                      <span
                        aria-hidden="true"
                        className="invisible col-start-1 row-start-1 h-0"
                        key={value}
                      >
                        {label}
                      </span>
                    ))}
                    <SelectValue className="col-start-1 row-start-1 block truncate" />
                  </span>
                </SelectTrigger>
                <SelectContent className="w-auto min-w-(--anchor-width)">
                  <SelectGroup>
                    {blankPageOptions.map(({ value, label }) => (
                      <SelectItem
                        data-testid={`page-numbers-blank-${value}`}
                        key={value}
                        value={value}
                      >
                        {label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>

            <Field aria-labelledby={colorHandlingId} className="w-auto min-w-40 flex-1">
              <SettingLabel
                about={about}
                hint={t("pageNumbers.smartColorHint")}
                hintPopover={hintPopover}
                id={colorHandlingId}
                smart
              >
                {t("pageNumbers.colorHandling")}
              </SettingLabel>
              <div className="flex min-h-8 items-center gap-2">
                <Checkbox
                  checked={draft.smartColor}
                  data-testid="page-numbers-smart-color"
                  id={smartColorId}
                  onCheckedChange={(smartColor) =>
                    onDraftChange({ ...draft, smartColor })
                  }
                />
                <SettingLabel htmlFor={smartColorId}>
                  {t("pageNumbers.smartColor")}
                </SettingLabel>
              </div>
            </Field>
          </div>
        </FieldGroup>

        {/* One shared hover popover keeps neighbouring hints from stacking; its
            inert positioner leaves the controls beneath it clickable. */}
        <Popover handle={hintPopover}>
          {({ payload }) =>
            payload ? (
              <PopoverContent
                align="start"
                className="w-64"
                positionerClassName="pointer-events-none"
                side="top"
              >
                <p
                  className="text-xs leading-relaxed text-muted-foreground"
                  data-slot="page-numbers-setting-hint"
                >
                  {payload}
                </p>
              </PopoverContent>
            ) : null
          }
        </Popover>
      </div>
    </div>
  )
}
