import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { TooltipProvider } from "@/components/ui/tooltip"
import App from "./App"
import { initializeI18n } from "./i18n"
import { routeLeftoverCopies } from "./lib/clipboard"
import { suppressNativeContextMenu } from "./lib/contextMenu"
import { applyScrollbarEmulation } from "./lib/overlayScrollbars"
import { loadSettings, watchSettings } from "./lib/settings"
import { initializeTheme } from "./lib/theme"
import { loadWordConversionAvailability } from "./lib/wordConversion"
import "./index.css"

async function bootstrap() {
  // Before anything else: the theme and the language are settings, and both
  // have to be settled before the first paint is made in them.
  await loadSettings()
  watchSettings()
  // Whether Word documents are accepted is the machine's own answer; it too is
  // settled before the first window can act on it.
  await loadWordConversionAvailability()
  await initializeTheme()
  applyScrollbarEmulation()
  suppressNativeContextMenu()
  routeLeftoverCopies()

  if (import.meta.env.MODE === "e2e") {
    await import("@wdio/tauri-plugin")
  }

  await initializeI18n()

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </StrictMode>,
  )
}

void bootstrap()
