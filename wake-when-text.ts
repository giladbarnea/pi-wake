/** Every agent-facing string wake_when shows: the tool's description, parameters, rejections, replies, wakes and the reattach note. */

export const toolLabel = "Wake When";

export const toolDescription = [
	"Wake this session when a shell command exits, stops sending heartbeats, or times out. The command runs outside Pi in its own process group, keeps running if Pi closes, and starts exactly once.",
	"Write the check as a loop that does its real check at once and then on every round, and print what it checked, when and what changed: the last 16 KiB of output comes back to you on wake, with the path of the full log, so write it for your future self.",
	"Send a short heartbeat line to file descriptor 3 at least every 30 seconds, from the check's own loop: `echo checking >&3`. A check that sends no heartbeat within 32 seconds of starting, or goes 32 seconds without one afterwards, is stopped as stalled. Until the first heartbeat, this call waits; an exit, stall or timeout before it comes back here instead of as a wake.",
	"Bound every blocking step with `timeout --foreground` if you have it. Otherwise use `\"$WAKE_WHEN_TIMEOUT\" <seconds> <command>`, which this tool provides: it stops the step without leaving the command's process group. Turn watchers such as `gh run watch` or `tail -f | grep -m1` into bounded polls. Do not use bare `timeout`, `set -m`, `setsid`, `nohup`, or background work that outlives the command: work that leaves the command's process group is not stopped with it.",
	"For a plain delay, use schedule_wake instead.",
].join("\n\n");

export const commandParameter = "The shell command to run, unchanged, in this session's working directory. Best as a script: `bash path/to/check.sh`.";
export const timeoutParameter = "Required. Minutes until the check is stopped and you are woken with a timeout. Time asleep counts.";
export const messageParameter = "A note to yourself, returned with the wake.";

export const rejections = {
	blankCommand: "wake_when: command is blank. Nothing was started.",
	badTimeout: "wake_when: timeoutMinutes must be a positive finite number. Nothing was started.",
	nonpersistentSession: "wake_when: this session is not saved to disk. Nothing was started.",
	unsupportedHost: (platform: string) => `wake_when: unsupported host ${platform}. Nothing was started.`,
	unavailable: "wake_when: this session's checks are owned by another Pi extension instance. Nothing was started.",
	lockUnsupported: "wake_when needs macOS 15 or newer: this Mac's /usr/bin/lockf can't lock an open file.",
};

/** A reply or wake: a plain `wake_when <kind>` header over the facts as JSON. */
export function facts(kind: string, fields: Record<string, unknown>): string {
	return `wake_when ${kind}\n${JSON.stringify(fields, null, 2)}`;
}

/** The note for a check still running after Pi reattached; times are already worded. */
export function reattachNote(note: { slug: string; activity: string; heartbeat: string; now: string; deadline: string; remaining: string }): string {
	return `Reattached the check ${note.slug}. Your last recorded session activity: ${note.activity}. Last check heartbeat: ${note.heartbeat}. It is now ${note.now}; you will be woken when it exits, stops sending heartbeats, or times out at ${note.deadline} (${note.remaining} from now).`;
}
