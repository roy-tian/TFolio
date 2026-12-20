import {
  AppWindow,
  FileImage,
  FilePlus2,
  FileStack,
  FolderOpen,
  History,
  Info,
  LogOut,
  Menu,
  Printer,
  RectangleVertical,
  Save,
  SaveAll,
  Scissors,
  Settings,
  Shrink,
  SquareX,
  Upload,
} from "lucide-react"
import { useTranslation } from "react-i18next"

import fileTinyIcon from "@/assets/brand/file-tiny.svg"
import { HintTooltip } from "@/components/HintTooltip"
import type { SettingsSection } from "@/components/SettingsDialog"
import { ToolbarTooltip } from "@/components/ToolbarTooltip"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { RecentFile } from "@/lib/recentFiles"
import { formatShortcut, shortcuts } from "@/lib/shortcuts"

/** The submenu's share of the recent list: a menu longer than the window
    scrolls offscreen, and the home tab already owns the whole list. */
const RECENT_MENU_LIMIT = 10

/** The entries that act on the workspace rather than on one document, so the
    home tab's menu and every document's carry the same ones. */
export type AppMenuActions = {
  canCloseAll: boolean
  canSaveAll: boolean
  onCloseAll: () => void
  /** Quits the app, every window with it, after one unsaved check for all. */
  onExit: () => void
  onNew: () => void
  onNewWindow: () => void
  onOpen: () => void
  onOpenRecent: (path: string) => void
  /** Read the recent list again as the menu opens: it is the backend's, and a
      document tab's menu would otherwise show whatever the home tab last saw. */
  onRefreshRecent: () => void
  /** One keystroke for a session spread over several tabs. Workspace-wide, so
      it is the menu's alone — no document's toolbar speaks for the tabs. */
  onSaveAll: () => void
  /** The window's settings dialog, which outlives whichever menu opened it. */
  onShowSettings: (section: SettingsSection) => void
  recentFiles: RecentFile[]
}

type AppMenuProps = AppMenuActions & {
  canSave?: boolean
  /** Other files' pages brought into the document on show. */
  onAddFiles?: () => void
  onSave?: () => void
  onSaveAs?: () => void
  onPrint?: () => void
  onFitA4?: () => void
  onExportImages?: () => void
  onSplit?: () => void
  onCompress?: () => void
  printing?: boolean
  saveHint?: string
  saving?: boolean
}

export function AppMenu({
  canCloseAll,
  canSave = false,
  canSaveAll,
  onCloseAll,
  onExit,
  onAddFiles,
  onNew,
  onNewWindow,
  onOpen,
  onOpenRecent,
  onRefreshRecent,
  onSave,
  onSaveAll,
  onSaveAs,
  onPrint,
  onFitA4,
  onShowSettings,
  onExportImages,
  onSplit,
  onCompress,
  printing = false,
  recentFiles,
  saveHint,
  saving = false,
}: AppMenuProps) {
  const { t } = useTranslation()

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) {
          onRefreshRecent()
        }
      }}
    >
      <ToolbarTooltip label={t("menu.title")}>
        <DropdownMenuTrigger
          render={
            <Button
              aria-label={t("menu.title")}
              className="text-brand not-disabled:hover:text-brand-strong aria-expanded:text-brand-strong"
              data-slot="app-menu"
              size="icon-sm"
              variant="outline"
            />
          }
        >
          <Menu />
        </DropdownMenuTrigger>
      </ToolbarTooltip>
      {/* As wide as its longest entry: no language's words wrap, or run into
          the keys beside them. */}
      <DropdownMenuContent
        align="end"
        className="w-auto min-w-56 [&_[data-slot=dropdown-menu-shortcut]]:pl-6"
      >
        <DropdownMenuGroup>
          <DropdownMenuItem data-action="new" onClick={onNew}>
            <FilePlus2 />
            {t("menu.new")}
            <DropdownMenuShortcut>
              {formatShortcut(shortcuts.new)}
            </DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem data-action="new-window" onClick={onNewWindow}>
            <AppWindow />
            {t("menu.newWindow")}
            <DropdownMenuShortcut>
              {formatShortcut(shortcuts.newWindow)}
            </DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem data-action="open" onClick={onOpen}>
            <FolderOpen />
            {t("menu.openFile")}
            <DropdownMenuShortcut>
              {formatShortcut(shortcuts.open)}
            </DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-action="open-recent">
              <History />
              {t("menu.openRecent")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-72">
              {recentFiles.length === 0 ? (
                <DropdownMenuItem disabled>
                  {t("menu.recentEmpty")}
                </DropdownMenuItem>
              ) : (
                recentFiles.slice(0, RECENT_MENU_LIMIT).map((file) => (
                  <HintTooltip key={file.path} label={file.path} side="right">
                    <DropdownMenuItem
                      data-action="recent"
                      onClick={() => onOpenRecent(file.path)}
                    >
                      <img alt="" className="size-4 shrink-0" draggable={false} src={fileTinyIcon} />
                      <span className="truncate">{file.name}</span>
                    </DropdownMenuItem>
                  </HintTooltip>
                ))
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem
            data-action="add-files"
            disabled={!onAddFiles}
            onClick={onAddFiles}
          >
            <FileStack />
            {t("menu.addFiles")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <HintTooltip label={saveHint} side="right">
            <DropdownMenuItem
              // A disabled item is `pointer-events: none`, which would leave
              // the tooltip with no hover to open on.
              className="data-disabled:pointer-events-auto"
              data-action="save"
              disabled={!canSave}
              onClick={onSave}
            >
              <Save />
              {t("annotate.save")}
              <DropdownMenuShortcut>
                {formatShortcut(shortcuts.save)}
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          </HintTooltip>
          <DropdownMenuItem
            data-action="save-all"
            disabled={!canSaveAll}
            onClick={onSaveAll}
          >
            <SaveAll />
            {t("menu.saveAll")}
            <DropdownMenuShortcut>
              {formatShortcut(shortcuts.saveAll)}
            </DropdownMenuShortcut>
          </DropdownMenuItem>
          <HintTooltip
            label={saving ? t("annotate.savingHint") : undefined}
            side="right"
          >
            <DropdownMenuItem
              className="data-disabled:pointer-events-auto"
              data-action="save-as"
              disabled={!onSaveAs || saving}
              onClick={onSaveAs}
            >
              <Upload />
              {t("menu.saveAs")}
              <DropdownMenuShortcut>
                {formatShortcut(shortcuts.saveAs)}
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          </HintTooltip>
          <HintTooltip
            label={printing ? t("print.printingHint") : undefined}
            side="right"
          >
            <DropdownMenuItem
              className="data-disabled:pointer-events-auto"
              data-action="print"
              disabled={!onPrint || printing}
              onClick={onPrint}
            >
              <Printer />
              {t("print.open")}
              <DropdownMenuShortcut>
                {formatShortcut(shortcuts.print)}
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          </HintTooltip>
          <DropdownMenuItem
            data-action="close-all"
            disabled={!canCloseAll}
            onClick={onCloseAll}
          >
            <SquareX />
            {t("menu.closeAll")}
          </DropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuGroup>
          <DropdownMenuItem
            data-action="fit-a4"
            disabled={!onFitA4}
            onClick={onFitA4}
          >
            <RectangleVertical />
            {t("a4Export.menuLabel")}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-action="export-images"
            disabled={!onExportImages}
            onClick={onExportImages}
          >
            <FileImage />
            {t("imageExport.menuLabel")}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-action="split"
            disabled={!onSplit}
            onClick={onSplit}
          >
            <Scissors />
            {t("splitExport.menuLabel")}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-action="compress"
            disabled={!onCompress}
            onClick={onCompress}
          >
            <Shrink />
            {t("compressExport.menuLabel")}
          </DropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuGroup>
          <DropdownMenuItem
            data-action="settings"
            onClick={() => onShowSettings("appearance")}
          >
            <Settings />
            {t("settings.open")}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-action="about"
            onClick={() => onShowSettings("about")}
          >
            <Info />
            {t("settings.about")}
          </DropdownMenuItem>
          <DropdownMenuItem data-action="exit" onClick={onExit}>
            <LogOut />
            {t("menu.exit")}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
