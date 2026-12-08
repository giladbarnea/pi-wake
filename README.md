---
last_updated: 2026-12-05T23-40
---

![Pi Wake: one light at the far end of a dark horizon](assets/wake.svg)

# Pi Wake

[![npm](https://img.shields.io/npm/v/%40giladbarnea%2Fpi-wake)](https://www.npmjs.com/package/@giladbarnea/pi-wake)
[![Tests](https://github.com/giladbarnea/pi-wake/actions/workflows/test.yml/badge.svg)](https://github.com/giladbarnea/pi-wake/actions/workflows/test.yml)
[![Pi](https://img.shields.io/badge/Pi-1.7%2B-281d42)](https://github.com/earendil-works/pi)
[![MIT](https://img.shields.io/badge/license-MIT-555)](LICENSE)

**Ask Pi to check back later.** It can leave a build running, wait for an answer, or come back to a task without polling. The wake starts a new turn in the session that set it, with the message the agent left itself. Or it can wake the session when a shell command it left running ends.

```sh
pi install npm:@giladbarnea/pi-wake
```

Already using [Simple Team](https://github.com/giladbarnea/pi-simple-team)? You have the same tools without a second install.

## A wake belongs to its session

You can `/reload` or quit Pi. Reopen the same session and its scheduled wakes are still there. If one fell due while Pi was closed, it fires when you reopen the session and says how late it is. Forking the conversation does not copy its alarms.

| Tool | What it does |
| --- | --- |
| `schedule_wake` | Wake this session once, after `delayMinutes` minutes or at an `at` date-time (like `2026-12-08 12:00`, local time), with a `message`. For periodic checks, schedule the next wake after each check. |
| `list_wakes` | See what's pending, with IDs, slugs and absolute and relative times. |
| `cancel_wakes` | Cancel by ID or slug, or cancel every pending wake with `all: true`. |
| `wake_when` | Wake this session when a shell command exits, stops sending heartbeats, or times out. |

A wake’s name is never reused in the same session. After all 576 two-word names have been used, new names get a numeric suffix.

In fullscreen, recent wake results show the due time and a live countdown or elapsed time. Outside fullscreen, they keep a fixed dated time. Cancelled wakes and wakes this session cannot reach keep their dated due time and show `cancelled` or `unavailable`.

Upgrading from Simple Team’s built-in reminders needs no migration. Restart Pi or run `/reload`. If you load both packages, update both copies together or remove the extra standalone copy. A pre-extraction Simple Team copy still owns its old tools until you update or remove it. Stop the old Pi process before resuming the same session elsewhere.

Use the new tool names in scripts and `--tools` or `--exclude-tools` selectors. The old names are not aliases.

## Waking when a command ends

`wake_when` runs a shell command outside Pi, in its own process group, and wakes the session when the command exits, stops sending heartbeats, or reaches its timeout. The wake carries the exit status or the reason it was stopped, the last 16 KiB of output and the path of the full log. The command keeps running if Pi closes or reloads. If it ends while Pi is closed, the wake comes when you reopen the session. If it is still running, the next turn gets a short note with its deadline.

The command sends a heartbeat line to file descriptor 3 at least every 30 seconds (`echo checking >&3`). A check that goes 32 seconds without one is stopped as stalled. To bound a blocking step inside the check, use `timeout --foreground` where it exists, or `"$WAKE_WHEN_TIMEOUT" <seconds> <command>`, which the tool provides everywhere.

`list_wakes` also shows checks, and `cancel_wakes` also stops them. Pi keeps each check's folder, with its records and full log, under `~/.pi/agent/pi-wake/checks/`, and removes it seven days after the check's outcome was delivered. Any session removes another session's check folder 14 days after the check ended; if that outcome was never delivered, the owner gets one wake saying it expired when it next opens.

**Requires** macOS 15 (Sequoia) or newer, or Linux with `flock` (util-linux), and the system Perl (`/usr/bin/perl` with Time::HiRes, JSON::PP and Encode). On an older Mac, `wake_when` refuses up front; the other tools work everywhere.
