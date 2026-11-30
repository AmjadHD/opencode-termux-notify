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
const QUEUE_MEDIUM_INTERVAL = 1000
const QUEUE_MEDIUM_AGE_MS = 10 * 60_000
const QUEUE_IDLE_INTERVAL = 500
const QUEUE_FAST_INTERVAL = 500
const QUEUE_FAST_AGE_MS = 60_000
const TAP_GRACE_MS = 1000
const PROCESSOR_LOCK = `${QUEUE_DIR}/.processor.lock`
const PROCESSOR_LOCK_STALE_MS = 15_000
const ACTIVE_SNAPSHOT = `${QUEUE_DIR}/.active-ids`
const WATCHER_LOCK = `${QUEUE_DIR}/.watcher.lock`
const ACTIVE_SNAPSHOT_MAX_AGE_MS = 3000
const ACTIVE_SNAPSHOT_WAIT_MS = 2000
const WATCHER_START_RETRY_MS = 10_000
const INSTANCE_ID = String(process.pid)
const INSTANCE_DIR = `${DATA_DIR}/notify-instances`
const INSTANCE_SESSION = `${INSTANCE_DIR}/${INSTANCE_ID}.session`
const TERMUX_DATA_DIR = process.env.TERMUX_APP__DATA_DIR || "/data/data/com.termux"
const TERMUX_PREFS = `${TERMUX_DATA_DIR}/shared_prefs/com.termux_preferences.xml`
const STRICT_FOCUS = process.env.OPENCODE_TERMUX_NOTIFY_STRICT_FOCUS === "1"
const ALLOW_MULTI_SESSION = process.env.OPENCODE_TERMUX_NOTIFY_ALLOW_MULTI_SESSION === "1"

type FocusState = "unknown" | "focused" | "blurred"
let focusState: FocusState = "unknown"
let ownTermuxSession = ""
let wakeQueue: (() => void) | undefined
let watcherStartedAt = 0
let activeSnapshotWaitSince = 0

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

function readTermuxCurrentSession() {
  try {
    const xml = readFileSync(TERMUX_PREFS, "utf8")
    return /<string name="current_session">([^<]*)<\/string>/.exec(xml)?.[1]?.trim() || ""
  } catch {
    return ""
  }
}

// The OpenCode TUI knows which session is currently on screen even though
// Termux does not expose which terminal tab is selected.
function currentOpenCodeSession(context: any) {
  try {
    const route = context.ui?.router?.current?.()
    const sessionID = route?.sessionID ?? route?.params?.sessionID ?? route?.params?.id
    if (route?.type === "session" && sessionID) return String(sessionID)
  } catch {}
  try {
    const active = context.ui?.tabs?.list?.().find?.((tab: any) => tab?.active)
    if (active?.sessionID) return String(active.sessionID)
  } catch {}
  return ""
}

function readStoredOwnSession() {
  try {
    if (Date.now() - statSync(INSTANCE_SESSION).mtimeMs > 24 * 60 * 60 * 1000) return ""
    return readFileSync(INSTANCE_SESSION, "utf8").trim()
  } catch {
    return ""
  }
}

function persistOwnSession(session: string) {
  if (!session) return
  try {
    mkdirSync(INSTANCE_DIR, { recursive: true })
    writeFileSync(INSTANCE_SESSION, `${session}\n`)
  } catch (error) {
    log(`instance state write failed ${INSTANCE_ID}: ${String(error)}`)
  }
}

// Termux keeps one shell process directly under the app process for each
// terminal session. The app does not expose which session is selected, but
// this count lets us avoid claiming focus when several tabs are open.
function termuxSessionCount() {
  const appPid = Number(process.env.TERMUX_APP_PID)
  if (!Number.isInteger(appPid) || appPid <= 0) return 1
  const ttys = new Set<string>()
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8")
        const close = stat.lastIndexOf(")")
        if (close < 0) continue
        const fields = stat.slice(close + 2).trim().split(/\s+/)
        const ppid = Number(fields[1])
        const tty = fields[4] || "0"
        if (ppid === appPid && tty !== "0") ttys.add(tty)
      } catch {}
    }
  } catch {}
  return ttys.size || 1
}

function pidAlive(value: string) {
  const pid = Number(value)
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code === "EPERM"
  }
}

function queueOwner(path: string) {
  try {
    return (readFileSync(path, "utf8").split(/\r?\n/)[3] || "").trim()
  } catch {
    return ""
  }
}

function queuePollDelay() {
  let medium = false
  let queued = false
  try {
    const now = Date.now()
    for (const entry of readdirSync(QUEUE_DIR)) {
      if (!entry.endsWith(".queue")) continue
      queued = true
      try {
        const age = now - statSync(`${QUEUE_DIR}/${entry}`).mtimeMs
        if (age < QUEUE_FAST_AGE_MS) return QUEUE_FAST_INTERVAL
        if (age < QUEUE_MEDIUM_AGE_MS) medium = true
      } catch {}
    }
  } catch {}
  if (medium) return QUEUE_MEDIUM_INTERVAL
  return queued ? QUEUE_INTERVAL : QUEUE_IDLE_INTERVAL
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

function readActiveSnapshot() {
  try {
    const lines = readFileSync(ACTIVE_SNAPSHOT, "utf8").split(/\r?\n/)
    const sampledAt = Number((lines[0] || "").replace(/^#/, ""))
    if (!Number.isFinite(sampledAt) || sampledAt <= 0) return null
    if (Date.now() - sampledAt > ACTIVE_SNAPSHOT_MAX_AGE_MS) return null
    const ids = new Set<number>()
    for (let i = 1; i < lines.length; i++) {
      const id = Number(lines[i].trim())
      if (Number.isInteger(id) && id > 0) ids.add(id)
    }
    return { sampledAt, ids }
  } catch {
    return null
  }
}

// Keep one active-notification watcher per data directory. The helper lock
// prevents two Termux tabs from starting competing pollers.
function startWatcher() {
  const now = Date.now()
  if (now - watcherStartedAt < WATCHER_START_RETRY_MS) return
  watcherStartedAt = now
  try {
    const existing = readFileSync(WATCHER_LOCK, "utf8").trim().split("-", 1)[0] || ""
    if (pidAlive(existing)) return
  } catch {}
  try {
    mkdirSync(QUEUE_DIR, { recursive: true })
    const child = spawn(
      APP_PROCESS,
      ["/system/bin", "TermuxNotify", "watch", "--owner", INSTANCE_ID, "--queue-dir", QUEUE_DIR],
      {
        stdio: "ignore",
        detached: true,
        env: { ...process.env, CLASSPATH: NOTIFY_JAR },
      },
    )
    child.on("error", (error) => log(`watcher failed: ${String(error)}`))
    child.unref()
  } catch (error) {
    log(`watcher failed: ${String(error)}`)
  }
}

function checkActiveIds(minQueueMtime = 0): Promise<Set<number> | null> {
  const snapshot = readActiveSnapshot()
  if (snapshot && snapshot.sampledAt >= minQueueMtime) {
    activeSnapshotWaitSince = 0
    return Promise.resolve(snapshot.ids)
  }

  // The watcher refreshes its snapshot every 250 ms. If a notification was
  // just queued, wait briefly for a sample that is newer than the queue entry
  // instead of spawning the slow app_process helper on every normal post.
  if (!activeSnapshotWaitSince) activeSnapshotWaitSince = Date.now()
  if (Date.now() - activeSnapshotWaitSince < ACTIVE_SNAPSHOT_WAIT_MS) {
    return Promise.resolve(null)
  }
  activeSnapshotWaitSince = 0
  startWatcher()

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
      const owner = readFileSync(PROCESSOR_LOCK, "utf8").trim()
      const age = Date.now() - statSync(PROCESSOR_LOCK).mtimeMs
      if (age < PROCESSOR_LOCK_STALE_MS && pidAlive(owner)) return false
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
          if (
            entry.includes(".queue.processing-") ||
            entry.includes(".navigated") ||
            entry.startsWith(".active-ids.tmp-")
          ) {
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

    // Queue entries are owned by the TUI process that posted them. Do not let a
    // different OpenCode instance claim another tab's notification and navigate
    // its own session list. If the owner is gone, cancel the orphaned
    // notification instead of leaving an untappable queue entry behind.
    const owned: string[] = []
    for (const file of files) {
      const path = `${QUEUE_DIR}/${file}`
      const owner = queueOwner(path)
      if (!owner || owner === INSTANCE_ID) {
        owned.push(file)
        continue
      }
      if (pidAlive(owner)) continue
      const id = file.slice(0, -".queue".length)
      if (!/^\d+$/.test(id)) {
        rmSync(path, { force: true })
        continue
      }
      const claim = `${path}.processing-${INSTANCE_ID}-${Date.now()}`
      try {
        renameSync(path, claim)
      } catch {
        continue
      }
      let eventID = ""
      try {
        eventID = (readFileSync(claim, "utf8").split(/\r?\n/)[1] || "").trim()
      } catch {}
      if (eventID) runHelper(["cancel-event", eventID], `cancel orphan ${id}`)
      else runHelper(["cancel", id], `cancel orphan ${id}`)
      rmSync(`${QUEUE_DIR}/${id}.inactive`, { force: true })
      rmSync(`${QUEUE_DIR}/${id}.navigated`, { force: true })
      rmSync(`${DISMISSED_DIR}/${id}`, { force: true })
      rmSync(claim, { force: true })
      log(`orphaned ${id} owner=${owner}`)
    }
    files = owned

    // The watcher keeps a small active-notification snapshot current. It avoids
    // spawning app_process (which can take seconds) on every poll. Fall back to
    // the helper if the snapshot is missing or stale.
    let newestQueueMtime = 0
    for (const file of files) {
      try {
        newestQueueMtime = Math.max(newestQueueMtime, statSync(`${QUEUE_DIR}/${file}`).mtimeMs)
      } catch {}
    }
    const activeIds = files.length ? await checkActiveIds(newestQueueMtime) : new Set<number>()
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
        const owner = (lines[3] || "").trim()
        if (owner && owner !== INSTANCE_ID) {
          keep = true
          continue
        }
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
        const postedAt = Number((lines[2] || "").trim())
        const delay = Number.isFinite(postedAt) && postedAt > 0 ? ` after ${Date.now() - postedAt}ms` : ""
        const currentSession = readTermuxCurrentSession()
        const sessionNote =
          ownTermuxSession && currentSession && currentSession !== ownTermuxSession
            ? ` termux=${currentSession} own=${ownTermuxSession}`
            : ""
        log(`tap ${id} ${sessionID}${eventID ? ` (${eventID})` : ""}${delay}${sessionNote}`)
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
  const current = readTermuxCurrentSession()
  const sessions = termuxSessionCount()
  if (current && (!ownTermuxSession || sessions <= 1 || current === ownTermuxSession)) {
    ownTermuxSession = current
    persistOwnSession(current)
  }
  log(`focus termux=${current || "?"} own=${ownTermuxSession || "?"} sessions=${sessions}`)
}

function onBlur() {
  focusState = "blurred"
  log("blur")
}

function checkFocused(id: string, callback: (focused: boolean, detail: string) => void) {
  let done = false
  const finish = (focused: boolean, detail: string) => {
    if (done) return
    done = true
    log(`focus check ${id}: ${detail}`)
    callback(focused, detail)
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

function focusSuppresses(
  id: string,
  sessionID: string | undefined,
  context: any,
  callback: (suppressed: boolean) => void,
) {
  checkFocused(id, (focused, detail) => {
    if (!focused) {
      callback(false)
      return
    }
    if (STRICT_FOCUS) {
      log(`focus check ${id}: strict mode, suppressing`)
      callback(true)
      return
    }
    // Termux only exposes the whole activity, not the selected terminal session.
    // With more than one session open, suppress only events for the OpenCode
    // session currently on screen; background sessions should still notify.
    const sessions = termuxSessionCount()
    if (sessions > 1) {
      if (ALLOW_MULTI_SESSION) {
        log(`focus check ${id}: ${detail} sessions=${sessions} multi-session allow-all`)
        callback(false)
        return
      }
      const activeSession = currentOpenCodeSession(context)
      const eventSession = sessionID ? String(sessionID) : ""
      if (activeSession && eventSession && activeSession === eventSession) {
        log(
          `focus check ${id}: ${detail} sessions=${sessions} active=${activeSession} event=${eventSession} active-session suppress`,
        )
        callback(true)
        return
      }
      log(
        `focus check ${id}: ${detail} sessions=${sessions} active=${activeSession || "?"} event=${eventSession || "?"} background-session allow`,
      )
      callback(false)
      return
    }
    const current = readTermuxCurrentSession()
    if (sessions <= 1 && current && current !== ownTermuxSession) {
      ownTermuxSession = current
      persistOwnSession(current)
    }
    if (ownTermuxSession && current && current !== ownTermuxSession) {
      log(`focus check ${id}: ${detail} own=${ownTermuxSession} current=${current} session changed`)
      callback(false)
      return
    }
    callback(true)
  })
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
  const attention = context?.options?.attention
  if (attention?.enabled === false || attention?.notifications === false) {
    log(`suppressed ${id}: attention notifications disabled`)
    return
  }
  const sound = process.env.OPENCODE_NOTIFY_SOUND !== "0" && attention?.sound !== false
  focusSuppresses(id, sessionID, context, (suppressed) => {
    if (suppressed) {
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
      "--instance", INSTANCE_ID,
    ]
    if (sound) args.push("--sound")
    else args.push("--silent")
    if (sessionID) args.push("--session", String(sessionID))
    startWatcher()
    try {
      const child = spawn(APP_PROCESS, ["/system/bin", "TermuxNotify", ...args], {
        stdio: "ignore",
        detached: true,
        env: { ...process.env, CLASSPATH: NOTIFY_JAR },
      })
      child.on("error", (error) => log(`notification failed ${id}: ${String(error)}`))
      child.unref()
      wakeQueue?.()
      setTimeout(() => wakeQueue?.(), 300)
      setTimeout(() => wakeQueue?.(), 1200)
      log(`notified ${id}: ${title} focus=${focusState} own=${ownTermuxSession || "?"}`)
    } catch (error) {
      log(`notification failed ${id}: ${String(error)}`)
    }
  })
}

export default Plugin.define({
  id: "termux-notify",
  setup(context: any) {
    focusState = "unknown"
    const currentSession = readTermuxCurrentSession()
    ownTermuxSession =
      process.env.OPENCODE_TERMUX_NOTIFY_TERMUX_SESSION ||
      readStoredOwnSession() ||
      currentSession
    if (currentSession && termuxSessionCount() <= 1) ownTermuxSession = currentSession
    persistOwnSession(ownTermuxSession)
    log(
      `loaded instance=${INSTANCE_ID} own=${ownTermuxSession || "?"} current=${currentSession || "?"} sessions=${termuxSessionCount()}`,
    )

    startWatcher()

    let queueStopped = false
    let queueTimer: ReturnType<typeof setTimeout> | undefined
    const queueLoop = async () => {
      queueTimer = undefined
      try {
        await processQueue(context)
      } catch (error) {
        log(`queue failed: ${String(error)}`)
      }
      if (queueStopped) return
      if (queueTimer) clearTimeout(queueTimer)
      queueTimer = setTimeout(() => void queueLoop(), queuePollDelay())
    }
    const wake = () => {
      if (queueStopped) return
      if (queueTimer) clearTimeout(queueTimer)
      queueTimer = setTimeout(() => void queueLoop(), 200)
    }
    wakeQueue = wake

    const handleFocus = () => {
      onFocus()
      wake()
    }
    const renderer = context.renderer
    try {
      renderer?.on?.("focus", handleFocus)
      renderer?.on?.("blur", onBlur)
      log("focus listeners attached")
    } catch (error) {
      log(`focus listener failed: ${String(error)}`)
    }

    void queueLoop()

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
      queueStopped = true
      if (queueTimer) clearTimeout(queueTimer)
      if (wakeQueue === wake) wakeQueue = undefined
      try {
        renderer?.off?.("focus", handleFocus)
        renderer?.off?.("blur", onBlur)
      } catch {}
      try {
        renderer?.removeListener?.("focus", handleFocus)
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
