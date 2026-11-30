# OpenCode Termux Notify

Android notifications for OpenCode2 running in Termux, with focus suppression
and tap-to-session navigation.

- form / question waiting for input
- permission request
- execution finished
- execution failed or interrupted
- rate limit / retry notice
- tapping a notification foregrounds Termux and opens the triggering session
- swiping dismisses the notification without navigating

No overlay permission or `SYSTEM_ALERT_WINDOW` is used. This is a local TUI
plugin plus two small Android helper jars; it does not require Termux:API.

## Why not the built-in notifications plugin?

OpenCode's built-in `opencode.notifications` calls OpenTUI's attention API,
which emits a terminal-level notification. Termux's terminal does not turn that
into an Android notification, and it has no way to navigate to an OpenCode
session. This plugin is the Android/Termux bridge.

The current Termux:API implementation cannot replace the helpers yet because
its notification actions use service `PendingIntent`s, which cannot foreground
`TermuxActivity` without overlay permission. See
[termux/termux-api#935](https://github.com/termux/termux-api/issues/935).

## Requirements

- Termux (`com.termux`) with the OpenCode2 TUI
- Android 8 or newer
- Notification permission enabled for Termux
- `javac`, `d8`, and `python3` to build the helpers
- No Termux:API, companion app, or overlay permission required

## Install

Clone directly into the OpenCode plugin directory:

```sh
CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
mkdir -p "$CONFIG/plugins"
git clone https://github.com/AmjadHD/opencode-termux-notify.git \
  "$CONFIG/plugins/termux-notify"
cd "$CONFIG/plugins/termux-notify"
./install.sh
```

`install.sh` builds the helper jars into
`~/.local/share/opencode/bin` and makes sure the plugin is visible to OpenCode.
If you cloned somewhere else, it creates a symlink under the plugin directory
instead of overwriting an existing installation.

Make sure the plugin is enabled in `~/.config/opencode/cli.json`:

```json
{
  "plugins": [
    "-opencode.notifications",
    "./plugins/termux-notify"
  ]
}
```

The `-opencode.notifications` entry is only needed if the built-in plugin was
enabled. Restart the OpenCode TUI after changing the configuration.

## How it works

- `tui.ts` listens for OpenCode TUI events and calls the `TermuxNotify` helper
  through `app_process`.
- The helper posts an Android notification as `com.termux`, using a
  `PendingIntent.getActivity(...)` content intent for `TermuxActivity`.
- A delete intent to `TermuxService` writes a swipe marker. The plugin treats a
  notification that disappears without that marker as a tap.
- Each notification has a queue entry containing the OpenCode session. The
  plugin navigates to that session after a tap.
- Focus is checked through the TUI renderer and the Android activity task state.
  Notifications are suppressed while Termux is focused.
- Finished/failed notifications use run-specific IDs, and helper/plugin locks
  prevent duplicate posts and navigation when the TUI hot-reloads.

Runtime state:

- queue: `~/.local/share/opencode/notify-queue/`
- dismiss markers: `~/.local/share/opencode/notify-dismissed/`
- run IDs: `~/.local/share/opencode/notify-runs/`
- log: `~/.local/share/opencode/termux-tui-plugin.log`

## Configuration

The plugin honors OpenCode's attention settings:

```json
{
  "attention": {
    "enabled": true,
    "notifications": true,
    "sound": true
  }
}
```

`OPENCODE_NOTIFY_SOUND=0` disables notification sound. Paths and the
`app_process` binary can be overridden for unusual layouts:

| Variable | Default |
| --- | --- |
| `OPENCODE_TERMUX_NOTIFY_DATA` | `$HOME/.local/share/opencode` |
| `OPENCODE_TERMUX_NOTIFY_JAR` | `$DATA/bin/termux-notify.jar` |
| `OPENCODE_TERMUX_NOTIFY_FOCUS_JAR` | `$DATA/bin/focus-state.jar` |
| `OPENCODE_TERMUX_NOTIFY_QUEUE_DIR` | `$DATA/notify-queue` |
| `OPENCODE_TERMUX_NOTIFY_DISMISSED_DIR` | `$DATA/notify-dismissed` |
| `OPENCODE_TERMUX_NOTIFY_RUN_DIR` | `$DATA/notify-runs` |
| `OPENCODE_TERMUX_NOTIFY_LOG` | `$DATA/termux-tui-plugin.log` |
| `OPENCODE_TERMUX_NOTIFY_APP_PROCESS` | `/system/bin/app_process` |

## Build

```sh
./helpers/build.sh
```

Set `OUT_DIR` to build the jars somewhere other than
`~/.local/share/opencode/bin`:

```sh
OUT_DIR=/tmp/termux-notify-build ./helpers/build.sh
```

The jars are made read-only because Android 14+ refuses to load writable dex
files.

## Troubleshooting

- If notifications are missing, check
  `~/.local/share/opencode/termux-tui-plugin.log` and confirm Termux has
  notification permission.
- Confirm the plugin is listed by `opencode2 plugin list`.
- If the TUI was hot-reloaded repeatedly and events are logged twice, fully
  restart the TUI to clear old plugin instances.
- Test the helper directly:

```sh
CLASSPATH="$HOME/.local/share/opencode/bin/termux-notify.jar" \
  /system/bin/app_process /system/bin TermuxNotify active-ids
```

- Check Android focus state:

```sh
CLASSPATH="$HOME/.local/share/opencode/bin/focus-state.jar" \
  /system/bin/app_process /system/bin FocusState
```

The output is `focused visible topTermux`, for example `1 1 1`.

## Limitations

The helper uses Android private APIs through `app_process` and reflection. It is
tested on Android 15 with Termux and may need adjustment on other Android
versions or OEM builds. It is intentionally Termux-specific.

If Termux:API gains an activity content intent and a tap command/trampoline,
this plugin can drop both helper jars and the active-notification polling. See
the upstream feature request linked above.

## License

MIT. See [LICENSE](LICENSE).
