![Pi Wake: one light at the far end of a dark horizon](assets/wake.svg)

<div align="center">

# Pi Wake

> **Pi follows up on its own.**

[![Pi extension](https://shieldcn.dev/badge/pi-extension.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![npm version](https://shieldcn.dev/npm/%40giladbarnea%2Fpi-wake.svg?variant=secondary)](https://www.npmjs.com/package/@giladbarnea/pi-wake)
[![CI tests](https://shieldcn.dev/github/ci/giladbarnea/pi-wake.svg?workflow=test.yml&branch=main&variant=secondary)](https://github.com/giladbarnea/pi-wake/actions/workflows/test.yml)
[![Pi 1.10 and 1.11](https://shieldcn.dev/badge/Pi-1.10_%7C_1.11.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![TypeScript](https://shieldcn.dev/badge/typescript.svg?logo=typescript&variant=secondary)](https://www.typescriptlang.org/)
[![MIT license](https://shieldcn.dev/github/license/giladbarnea/pi-wake.svg?variant=secondary)](https://github.com/giladbarnea/pi-wake/blob/main/LICENSE)

Your agent no longer waits for you to write again. It wakes itself, at a time it picks or when something happens, and sees the job through while you're away.

</div>

---

## Install

```sh
pi install npm:@giladbarnea/pi-wake
```

Pi 1.10 & 1.11 · zero config.

Using [Simple Team](https://github.com/giladbarnea/pi-simple-team)? It already includes Pi Wake.

---

## Back on time

`schedule_wake` starts a new turn in this session after `delayMinutes`, or `at` a date-time (`2026-12-08 12:00` local, or ISO with an offset), with the note the agent left itself. No one has to write.

- **One-shot by design:** for a periodic check, the agent sets the next wake after each check.
- **Up to 24.8 days ahead:** 35,791 minutes, the longest timer Node holds. A clock time that doesn't exist or happens twice (a DST change) is refused with the reason.
- **Easy names:** each wake gets a two-word slug such as `quiet-heron`, never reused in the session.

---

<a name="waking-when-a-command-ends"></a>

## Back when something happens

`wake_when` runs a shell check outside Pi, in its own process group: CI going green, a client's email arriving, a stock dropping below your price. The session wakes when the check exits, stops sending heartbeats, or reaches its timeout.

- **The wake carries the facts:** the exit status or the reason it stopped, the last 16 KiB of output, and the path of the full log.
- **Outlives Pi:** the check keeps running if Pi closes or reloads. If it ends meanwhile, the wake comes when you reopen the session; if it's still running, the next turn gets a note with its deadline.
- **Heartbeats keep it honest:** the check writes a line to file descriptor 3 at least every 30 seconds (`echo checking >&3`). A check silent for 32 seconds is stopped as stalled.
- **Bounded steps:** inside the check, `timeout --foreground` where it exists, or `"$WAKE_WHEN_TIMEOUT" <seconds> <command>`, which the tool provides on every host.

**Requires** a saved session and the system Perl (`/usr/bin/perl` with Time::HiRes, JSON::PP and Encode), on macOS 15 (Sequoia) or newer, or Linux with `flock` (util-linux). On an older Mac, `wake_when` refuses up front; the other tools work everywhere.

---

## Plans change

- **`list_wakes`:** pending wakes with IDs, slugs, and absolute and relative times, plus each `wake_when` check and its progress.
- **`cancel_wakes`:** by ID or slug, or everything pending with `all: true`. A cancelled wake returns its note and time, to set again; a stopped check reports its outcome on the spot.

---

## Quit Pi, keep your wakes

- **Survives `/reload` and quitting:** reopen the same session and its wakes are still there.
- **Late, not lost:** a wake that fell due while Pi was closed fires when you reopen the session, and says how late it is.
- **Stays with its session:** a fork doesn't copy its wakes.
- **Live in fullscreen:** the newest 256 wake rows show their due time and a live countdown, then the time since, for 30 days. Outside fullscreen they show a fixed, dated time.

---

## Good to know

- **Check folders:** records and full logs live under `~/.pi/agent/pi-wake/checks/`. A folder is removed when its session opens at least 7 days after Pi got the outcome, or when another session opens at least 14 days after the check ended. An outcome lost that way gets one wake saying it expired.
- **Coming from Simple Team's built-in reminders:** no migration. Wakes saved by the old tools still fire. A Simple Team version from before Pi Wake keeps its own tools until you update or remove it.
- **Two copies:** if you install Pi Wake next to Simple Team, only one copy serves each session. Keep both on the same version, or remove the standalone one.
- **One Pi per session:** stop the old Pi process before resuming the same session elsewhere.

### Works well with

- [`@giladbarnea/pi-keep-cache-warm`](https://github.com/giladbarnea/pi-keep-cache-warm): `keep_cache_warm` keeps the prompt cache warm until the wake you just set.
- [`@giladbarnea/pi-simple-team`](https://github.com/giladbarnea/pi-simple-team): includes Pi Wake, so every teammate has the wake tools too.
- [`@giladbarnea/side`](https://github.com/giladbarnea/pi-side-chat): a live side chat draws its `schedule_wake`, `list_wakes` and `cancel_wakes` rows with these renderers.
- [`@giladbarnea/pi-time-sense`](https://github.com/giladbarnea/pi-time-sense): Pi doesn't tell the agent the time; Time Sense does, so it can name an `at` time like tomorrow 09:00.
- [`@giladbarnea/pi-context-auto-heads-up`](https://github.com/giladbarnea/pi-context-auto-heads-up): a wake turn carries whatever heads-up is due; Heads-Up never starts a turn itself.

---

## Development

```sh
npm ci
npm run check
```

`check` runs the Bun tests and the type check. The `wake_when` tests run the extension in real Pi sessions on a scripted model, through restarts, reloads and folder sweeps.
