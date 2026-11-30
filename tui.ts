// Termux/Android notifications for OpenCode2, using the built-in TUI plugin API.
// This build resolves @opencode-ai/plugin/tui; newer builds may use @opencode/plugin/tui.
import { Plugin } from "@opencode-ai/plugin/tui"
import { execFile, spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"

const HOME = process.env.HOME || "/data/data/com.termux/files/home"
const DATA_DIR = process.env.OPENCODE_TERMUX_NOTIFY_DATA || `${HOME}/.local/share/opencode`
const APP_PROCESS = process.env.OPENCODE_TERMUX_NOTIFY_APP_PROCESS || "/system/bin/app_process"
const NOTIFY_JAR = process.env.OPENCODE_TERMUX_NOTIFY_JAR || `${DATA_DIR}/bin/termux-notify.jar`
const FOCUS_JAR = process.env.OPENCODE_TERMUX_NOTIFY_FOCUS_JAR || `${DATA_DIR}/bin/focus-state.jar`
const QUEUE_DIR = process.env.OPENCODE_TERMUX_NOTIFY_QUEUE_DIR || `${DATA_DIR}/notify-queue`
const DISMISSED_DIR = process.env.OPENCODE_TERMUX_NOTIFY_DISMISSED_DIR || `${DATA_DIR}/notify-dismissed`
const RUN_DIR = process.env.OPENCODE_TERMUX_NOTIFY_RUN_DIR || `${DATA_DIR}/notify-runs`
const LOG = process.env.OPENCODE_TERMUX_NOTIFY_LOG || `${DATA_DIR}/termux-tui-plugin.log`
const MAX_LOG = 2_000_000
const QUEUE_INTERVAL = 2000
const TAP_GRACE_MS = 3000
const PROCESSOR_LOCK = `${QUEUE_DIR}/.processor.lock`

type FocusState = "unknown" | "focused" | "blurred"
let focusState: FocusState = "unknown"

function log(message: string) {
  try {
    try {
      if (statSync(LOG).size > MAX_LOG) renameSync(LOG, `${LOG}.old`)
    } catch {}
    appendFileSync(LOG, `${new Date().toISOString()} ${message}\n`)
  } catch {}
}

function short(value: unknown, limit = 200) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text.length > limit ? `${text.slice(0, limit)}...` : text
}

function isLimitError(error: any) {
  if (!error) return false
  const parts = [error.type, error.message, error.status]
  if (error.response && typeof error.response === "object") parts.push(error.response.body)
  return /limit|quota|usage|credit|balance|rate|429|402/i.test(
    parts.filter((value) => value !== undefined && value !== null).join(" "),
  )
}

function sessionInfo(context: any, sessionID: string | undefined) {
  if (!sessionID) return {}
  try {
    return context.data.session.get(sessionID) ?? {}
  } catch {
    return {}
  }
}

function sessionLabel(context: any, sessionID: string | undefined) {
  const info = sessionInfo(context, sessionID)
  let title = info.title || (sessionID ? String(sessionID).slice(-8) : "OpenCode")
  if (info.parentID) title += " (subagent)"
  return { info, title }
}

function logRoute(context: any, label: string) {
  setTimeout(() => {
    try {
      const route = context.ui?.router?.current?.()
      log(`${label} route=${JSON.stringify(route)}`)
    } catch (error) {
      log(`${label} route failed: ${String(error)}`)
    }
  }, 300)
}

async function openSession(context: any, sessionID: string) {
  let opened = false
  try {
    const tabs = context.ui?.tabs
    const enabled = typeof tabs?.enabled === "function" ? tabs.enabled() : tabs?.enabled
    if (enabled && typeof tabs?.focus === "function") {
      const result = await tabs.focus(sessionID)
      opened = result !== false
      log(`tabs.focus ${sessionID} -> ${String(result)}`)
    }
  } catch (error) {
    log(`tabs.focus failed: ${String(error)}`)
  }
  if (opened) {
    logRoute(context, "tabs")
    return
  }
  try {
    await context.ui.router.navigate({ type: "session", sessionID })
    log(`router.navigate ${sessionID}`)
    logRoute(context, "router")
  } catch (error) {
    log(`router.navigate failed: ${String(error)}`)
  }
}

function runPath(sessionID: string) {
  const safe = String(sessionID).replace(/[^A-Za-z0-9_.-]/g, "_")
  return `${RUN_DIR}/${safe}.run`
}

function readRunID(sessionID: string) {
  try {
    return readFileSync(runPath(sessionID), "utf8").trim()
  } catch {
    return ""
  }
}

function writeRunID(sessionID: string, runID: string) {
  try {
    mkdirSync(RUN_DIR, { recursive: true })
    writeFileSync(runPath(sessionID), `${runID}\n`)
  } catch (error) {
    log(`run state write failed ${sessionID}: ${String(error)}`)
  }
}

function beginRun(sessionID: string, event: any) {
  const key = String(sessionID)
  const previous = readRunID(key)
  let runID = event?.id !== undefined && event?.id !== null ? String(event.id) : ""
  if (!runID) {
    // Two plugin instances can handle the same event. If the other instance just
    // wrote a run id, reuse it instead of creating a second notification id.
    let age = Number.POSITIVE_INFINITY
    try {
      age = Date.now() - statSync(runPath(key)).mtimeMs
    } catch {}
    runID = previous && age < 5000 ? previous : String(Date.now())
  }
  if (previous && previous !== runID) cancelRun(key, previous)
  else if (!previous) cancelRun(key, "")
  writeRunID(key, runID)
  log(`run ${key} ${runID}`)
}

function runSuffix(sessionID: string, event: any) {
  const runID = readRunID(sessionID) || (event?.id !== undefined ? String(event.id) : "")
  return runID ? `-${runID}` : ""
}

let queueBusy = false

function checkActiveIds() {
  return new Promise<Set<number> | null>((resolve) => {
    try {
      execFile(
        APP_PROCESS,
        ["/system/bin", "TermuxNotify", "active-ids"],
        {
          env: { ...process.env, CLASSPATH: NOTIFY_JAR },
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 65536,
        },
        (error, stdout) => {
          if (error) {
            log(`active check failed: ${String(error)}`)
            resolve(null)
            return
          }
          const ids = new Set<number>()
          for (const line of String(stdout || "").split(/\r?\n/)) {
            const id = Number(line.trim())
            if (Number.isInteger(id) && id > 0) ids.add(id)
          }
          resolve(ids)
        },
      )
    } catch (error) {
      log(`active check failed: ${String(error)}`)
      resolve(null)
    }
  })
}

function acquireProcessorLock() {
  try {
    try {
      if (Date.now() - statSync(PROCESSOR_LOCK).mtimeMs < 60_000) return false
      rmSync(PROCESSOR_LOCK, { force: true })
    } catch {}
    writeFileSync(PROCESSOR_LOCK, String(process.pid), { flag: "wx" })
    return true
  } catch {
    return false
  }
}

async function processQueue(context: any) {
  if (queueBusy) return
  if (!acquireProcessorLock()) return
  queueBusy = true
  try {
    let files: string[] = []
    try {
      const entries = readdirSync(QUEUE_DIR)
      const now = Date.now()
      for (const entry of entries) {
        const path = `${QUEUE_DIR}/${entry}`
        try {
          if (entry.includes(".queue.processing-") || entry.includes(".navigated")) {
            if (now - statSync(path).mtimeMs > 300_000) rmSync(path, { force: true })
          } else if (entry.endsWith(".inactive")) {
            const id = entry.slice(0, -".inactive".length)
            const queued = entries.some(
              (name) => name === `${id}.queue` || name.startsWith(`${id}.queue.processing-`),
            )
            if (!queued && now - statSync(path).mtimeMs > 30_000) rmSync(path, { force: true })
          }
        } catch {}
      }
      files = entries.filter((file) => file.endsWith(".queue")).sort()
    } catch {
      return
    }
    // One helper call gives us the state of every queued notification. This avoids
    // starting a separate app_process for every notification on every poll.
    const activeIds = files.length ? await checkActiveIds() : new Set<number>()
    for (const file of files) {
      const id = file.slice(0, -".queue".length)
      if (!/^\d+$/.test(id)) {
        rmSync(`${QUEUE_DIR}/${file}`, { force: true })
        continue
      }
      const path = `${QUEUE_DIR}/${file}`
      const marker = `${DISMISSED_DIR}/${id}`
      const inactive = `${QUEUE_DIR}/${id}.inactive`
      // Claim the queue entry atomically. The plugin can be loaded more than once, and
      // without this two instances would navigate twice for the same tap.
      const claim = `${path}.processing-${process.pid}-${Date.now()}`
      try {
        renameSync(path, claim)
      } catch {
        continue
      }
      let keep = false
      try {
        let lines: string[] = []
        try {
          lines = readFileSync(claim, "utf8").split(/\r?\n/)
        } catch {
          continue
        }
        const sessionID = (lines[0] || "").trim()
        const eventID = (lines[1] || "").trim()
        if (!sessionID) {
          rmSync(marker, { force: true })
          rmSync(inactive, { force: true })
          continue
        }
        if (existsSync(marker)) {
          log(`dismissed ${id} ${sessionID}`)
          rmSync(marker, { force: true })
          rmSync(inactive, { force: true })
          continue
        }
        // A failed active check is treated as "still active" so we retry rather than
        // navigating on stale state.
        const active = activeIds === null || activeIds.has(Number(id))
        if (active) {
          rmSync(inactive, { force: true })
          keep = true
          continue
        }
        // Store the first-inactive timestamp on disk so a second plugin instance cannot
        // navigate independently during the grace period.
        let first = 0
        try {
          first = Number(readFileSync(inactive, "utf8").trim())
        } catch {}
        if (!Number.isFinite(first) || first <= 0) {
          try {
            writeFileSync(inactive, String(Date.now()))
          } catch {}
          keep = true
          continue
        }
        if (Date.now() - first < TAP_GRACE_MS) {
          keep = true
          continue
        }
        const navigated = `${QUEUE_DIR}/${id}.navigated`
        try {
          writeFileSync(navigated, String(Date.now()), { flag: "wx" })
        } catch {
          // Another plugin instance is already handling this tap.
          rmSync(inactive, { force: true })
          rmSync(marker, { force: true })
          continue
        }
        rmSync(inactive, { force: true })
        rmSync(marker, { force: true })
        log(`tap ${id} ${sessionID}${eventID ? ` (${eventID})` : ""}`)
        try {
          await openSession(context, sessionID)
        } catch (error) {
          log(`tap navigation failed: ${String(error)}`)
        }
        setTimeout(() => rmSync(navigated, { force: true }), 10_000)
      } finally {
        if (keep) {
          try {
            if (!existsSync(path)) renameSync(claim, path)
            else rmSync(claim, { force: true })
          } catch {}
        } else {
          rmSync(claim, { force: true })
        }
      }
    }
  } finally {
    queueBusy = false
    try {
      if (readFileSync(PROCESSOR_LOCK, "utf8").trim() === String(process.pid)) {
        rmSync(PROCESSOR_LOCK, { force: true })
      }
    } catch {}
  }
}

function onFocus() {
  focusState = "focused"
  log("focus")
}

function onBlur() {
  focusState = "blurred"
  log("blur")
}

function checkFocused(id: string, callback: (focused: boolean) => void) {
  let done = false
  const finish = (focused: boolean, detail: string) => {
    if (done) return
    done = true
    log(`focus check ${id}: ${detail}`)
    callback(focused)
  }
  try {
    execFile(
      APP_PROCESS,
      ["/system/bin", "FocusState"],
      {
        env: { ...process.env, CLASSPATH: FOCUS_JAR },
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 65536,
      },
      (error, stdout) => {
        if (error) {
          finish(false, `failed ${String(error)}`)
          return
        }
        const line = String(stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || ""
        const [focused, visible, top] = line.split(/\s+/).map((value) => Number(value))
        const active = focused === 1 && visible === 1 && top === 1
        finish(active, `${line || "no output"} active=${active}`)
      },
    )
  } catch (error) {
    finish(false, `failed ${String(error)}`)
  }
}

function runHelper(args: string[], label: string) {
  try {
    const child = spawn(APP_PROCESS, ["/system/bin", "TermuxNotify", ...args], {
      stdio: "ignore",
      detached: true,
      env: { ...process.env, CLASSPATH: NOTIFY_JAR },
    })
    child.on("error", (error) => log(`${label} failed: ${String(error)}`))
    child.unref()
  } catch (error) {
    log(`${label} failed: ${String(error)}`)
  }
}

function cancelEvent(eventId: string) {
  runHelper(["cancel-event", eventId], `cancel ${eventId}`)
}

function cancelRun(sessionID: string, runID: string) {
  const args = ["cancel-run", sessionID]
  if (runID) args.push(runID)
  runHelper(args, `cancel run ${sessionID} ${runID || "stable"}`)
}

function notify(
  context: any,
  title: string,
  content: string,
  id: string,
  priority = "default",
  vibrate?: string,
  sessionID?: string,
) {
  if (focusState === "focused") {
    log(`suppressed ${id}: focused`)
    return
  }
  const attention = context?.options?.attention
  if (attention?.enabled === false || attention?.notifications === false) {
    log(`suppressed ${id}: attention notifications disabled`)
    return
  }
  const sound = process.env.OPENCODE_NOTIFY_SOUND !== "0" && attention?.sound !== false
  checkFocused(id, (focused) => {
    if (focused) {
      log(`suppressed ${id}: termux focused`)
      return
    }
    const args = [
      "post",
      "--title", title,
      "--content", content,
      "--id", String(id),
      "--priority", priority,
      "--queue-dir", QUEUE_DIR,
      "--dismissed-dir", DISMISSED_DIR,
    ]
    if (sound) args.push("--sound")
    else args.push("--silent")
    if (sessionID) args.push("--session", String(sessionID))
    try {
      const child = spawn(APP_PROCESS, ["/system/bin", "TermuxNotify", ...args], {
        stdio: "ignore",
        detached: true,
        env: { ...process.env, CLASSPATH: NOTIFY_JAR },
      })
      child.on("error", (error) => log(`notification failed ${id}: ${String(error)}`))
      child.unref()
      log(`notified ${id}: ${title} focus=${focusState}`)
    } catch (error) {
      log(`notification failed ${id}: ${String(error)}`)
    }
  })
}

export default Plugin.define({
  id: "termux-notify",
  setup(context: any) {
    log("loaded")
    focusState = "unknown"

    const renderer = context.renderer
    try {
      renderer?.on?.("focus", onFocus)
      renderer?.on?.("blur", onBlur)
      log("focus listeners attached")
    } catch (error) {
      log(`focus listener failed: ${String(error)}`)
    }

    const queueTimer = setInterval(() => void processQueue(context), QUEUE_INTERVAL)
    void processQueue(context)

    const forms = new Set<string>()
    const permissions = new Set<string>()
    const finished = new Set<string>()
    const retries = new Map<string, number>()

    const offs = [
      context.data.on("form.created", (event: any) => {
        const form = event?.data?.form ?? {}
        const id = String(form.id ?? event?.id ?? "unknown")
        if (forms.has(id)) return
        forms.add(id)
        const { title } = sessionLabel(context, form.sessionID)
        const content = [title, short(form.title || "The agent is waiting for input")].join("\n")
        log(`event form.created ${id}`)
        notify(
          context,
          "OpenCode: input needed",
          content,
          `opencode-form-${id}`,
          "high",
          "500,200,500",
          form.sessionID ? String(form.sessionID) : undefined,
        )
      }),

      context.data.on("form.replied", (event: any) => {
        const id = event?.data?.id
        if (id === undefined) return
        log(`form.replied ${String(id)}`)
        forms.delete(String(id))
        cancelEvent(`opencode-form-${String(id)}`)
      }),

      context.data.on("form.cancelled", (event: any) => {
        const id = event?.data?.id
        if (id === undefined) return
        log(`form.cancelled ${String(id)}`)
        forms.delete(String(id))
        cancelEvent(`opencode-form-${String(id)}`)
      }),

      context.data.on("permission.asked", (event: any) => {
        const request = event?.data ?? {}
        const id = String(request.id ?? event?.id ?? "unknown")
        if (permissions.has(id)) return
        permissions.add(id)
        const { title } = sessionLabel(context, request.sessionID)
        const lines = [title]
        if (request.action) lines.push(short(request.action))
        if (Array.isArray(request.resources) && request.resources.length) {
          lines.push(short(request.resources.join(", ")))
        }
        if (request.message) lines.push(short(request.message))
        log(`event permission.asked ${id}`)
        notify(
          context,
          "OpenCode: permission needed",
          lines.join("\n"),
          `opencode-permission-${id}`,
          "high",
          "500,200,500",
          request.sessionID ? String(request.sessionID) : undefined,
        )
      }),

      context.data.on("permission.replied", (event: any) => {
        const id = event?.data?.requestID ?? event?.data?.id
        if (id === undefined) return
        log(`permission.replied ${String(id)}`)
        permissions.delete(String(id))
        cancelEvent(`opencode-permission-${String(id)}`)
      }),

      context.data.on("session.execution.started", (event: any) => {
        const sessionID = event?.data?.sessionID
        if (!sessionID) return
        const key = String(sessionID)
        finished.delete(key)
        for (const retryKey of retries.keys()) {
          if (retryKey.startsWith(`${key}|`)) retries.delete(retryKey)
        }
        beginRun(key, event)
      }),

      context.data.on("session.execution.succeeded", (event: any) => {
        const sessionID = event?.data?.sessionID
        if (!sessionID) return
        const key = String(sessionID)
        const { info, title } = sessionLabel(context, key)
        if (info.parentID) return
        if (finished.has(key)) return
        finished.add(key)
        let content = title
        if (typeof info.cost === "number" && Number.isFinite(info.cost) && info.cost > 0) {
          content += `\nCost: $${info.cost.toFixed(4)}`
        }
        log(`event session.execution.succeeded ${key}`)
        notify(context, "OpenCode: finished", content, `opencode-done-${key}${runSuffix(key, event)}`, "default", "300", key)
      }),

      context.data.on("session.execution.interrupted", (event: any) => {
        const sessionID = event?.data?.sessionID
        if (!sessionID) return
        const key = String(sessionID)
        const { info, title } = sessionLabel(context, key)
        if (info.parentID) return
        if (finished.has(key)) return
        finished.add(key)
        log(`event session.execution.interrupted ${key}`)
        notify(
          context,
          "OpenCode: agent stopped",
          `${title}\nThe run was interrupted.`,
          `opencode-error-${key}${runSuffix(key, event)}`,
          "high",
          "500,200,500",
          key,
        )
      }),

      context.data.on("session.execution.failed", (event: any) => {
        const sessionID = event?.data?.sessionID
        if (!sessionID) return
        const key = String(sessionID)
        const { info, title } = sessionLabel(context, key)
        if (info.parentID) return
        if (finished.has(key)) return
        finished.add(key)
        const error = event?.data?.error ?? {}
        const heading = isLimitError(error) ? "OpenCode: usage limit reached" : "OpenCode: agent stopped"
        const content = `${title}\n${short(error.message || error.type || "Execution failed")}`
        log(`event session.execution.failed ${key} limit=${isLimitError(error)}`)
        notify(context, heading, content, `opencode-error-${key}${runSuffix(key, event)}`, "high", "500,200,500", key)
      }),

      context.data.on("session.retry.scheduled", (event: any) => {
        const sessionID = event?.data?.sessionID
        const error = event?.data?.error ?? {}
        if (!sessionID || !isLimitError(error)) return
        const key = `${String(sessionID)}|${short(error.message || error.type, 100)}`
        const now = Date.now()
        if (now - (retries.get(key) ?? 0) < 300_000) return
        retries.set(key, now)
        const { title } = sessionLabel(context, String(sessionID))
        const lines = [title, short(error.message || "Rate limited")]
        const retryAt = event?.data?.at
        if (typeof retryAt === "number") {
          const seconds = Math.max(0, Math.round((retryAt - now) / 1000))
          lines.push(`Retrying in about ${seconds}s`)
        }
        log(`event session.retry.scheduled ${String(sessionID)}`)
        notify(
          context,
          "OpenCode: rate limited",
          lines.join("\n"),
          `opencode-limit-${String(sessionID)}${runSuffix(String(sessionID), event)}`,
          "high",
          "500,200,500",
          String(sessionID),
        )
      }),

      context.data.on("session.idle", (event: any) => {
        const sessionID = event?.data?.sessionID
        if (sessionID) log(`idle ${String(sessionID)}`)
      }),

      context.data.on("session.deleted", (event: any) => {
        const sessionID = event?.data?.sessionID
        if (!sessionID) return
        const key = String(sessionID)
        cancelRun(key, readRunID(key))
        rmSync(runPath(key), { force: true })
      }),
    ]

    return () => {
      log("unloaded")
      clearInterval(queueTimer)
      try {
        renderer?.off?.("focus", onFocus)
        renderer?.off?.("blur", onBlur)
      } catch {}
      try {
        renderer?.removeListener?.("focus", onFocus)
        renderer?.removeListener?.("blur", onBlur)
      } catch {}
      focusState = "unknown"
      for (const off of offs.reverse()) {
        try {
          off()
        } catch {}
      }
    }
  },
})
