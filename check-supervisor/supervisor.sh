#!/bin/bash
# Supervises one check: starts it once behind a gate, ticks, publishes one result, then closes the lifeline.
# tool.pl start execs this with descriptors 4 (authorization), 5/6 (gate), 7/8 (lifeline), 9 (held supervisor lock)
# and 10/11 (helper presence). Only this shell keeps 6, 8 and 9. Stock macOS Bash 3.2 is the feature floor.
# Every external step runs as an async job and is awaited with the interruptible builtin wait, so stop signals act at once.
# The group stop covers a foreground command that keeps its work in its group. A literal `timeout --foreground` does;
# bare `timeout`, nested monitor mode (`set -m`), setsid and daemonizing leave the group. Those are unsupported, not sandboxed.
# Host needs: /usr/bin/perl with Time::HiRes, JSON::PP and Encode; /usr/bin/lockf (macOS) or /usr/bin/flock (Linux).
set -u
set -m
export LC_ALL=C
directory=$1 cwd=$2 timeout_ms=$3 tick_ms=$4 stall_ms=$5 command=$6
perl=/usr/bin/perl
tool=${0%/*}/tool.pl
cd "$directory" || exit 111

requested=
trap 'requested=sigterm' TERM
trap 'requested=sighup' HUP

IFS= read -r permission <&4
exec 4<&-
[ "$permission" = launch ] || exit 0

"$perl" "$tool" job "$directory" "$cwd" "$command" </dev/null >>output.log 2>&1 3>>heartbeat.log 4<&- 6>&- 8>&- 9>&- 10<&- &
child=$!
exec 5<&- 7<&- 11>&-

# Runs one tool.pl step against the check's group, with no lock or pipe-writer descriptor; its stdout lands in .step.
step() {
    "$perl" "$tool" "$1" "$child" "${@:2}" >.step 6>&- 8>&- 9>&- &
    step=$!
    wait "$step"
}

# A bounded sleep outside the group; it outlives a killed supervisor by at most 20 ms.
nap() {
    /bin/sleep 0.02 6>&- 8>&- 9>&- &
    wait $!
}

# Test seam: with PI_WAKE_CHECK_TEST_HOLD set, wait at a named point until that file exists or a stop signal arrives.
hold() {
    [ -n "${PI_WAKE_CHECK_TEST_HOLD-}" ] || return 0
    while [ ! -e "$PI_WAKE_CHECK_TEST_HOLD/$1" ] && [ -z "$requested" ]; do nap; done
}

record_pattern='^\[[0-9]+\][-+ ] +([0-9]+) +(.*)$'
state_pattern='^(Running|Stopped|Done|Exit [0-9]+|[A-Z][A-Za-z/ ]*[a-z](: [0-9]+)?( \(core dumped\))?)( \([^)]*\))? {2,}[^ ]'

# Sets job_state for job $1 from this shell's own jobs -l: running, stopped or ended. A job no longer listed has ended.
# Returns 1 when the snapshot cannot be written, read or fully parsed: that is an observation failure, not an exit.
job_state() {
    local row listed tail
    jobs -l >.jobs || return 1
    job_state=ended
    while IFS= read -r row; do
        [[ $row =~ $record_pattern ]] || return 1
        listed=${BASH_REMATCH[1]} tail=${BASH_REMATCH[2]}
        [[ $tail =~ $state_pattern ]] || return 1
        [ "$listed" = "$1" ] || continue
        case ${BASH_REMATCH[1]} in
            Running) job_state=running ;;
            Stopped) job_state=stopped ;;
            *) job_state=ended ;;
        esac
    done <.jobs || return 1
    [ -z "$row" ]
}

cause= detail=- wait_value=-

# Before the gate: the helper must confirm it is ready.
while [ -z "$cause" ]; do
    step presence
    presence=
    [ -n "$requested" ] || read -r presence <.step
    if [ -n "$requested" ]; then cause=$requested
    elif [ -e cancel ]; then cause=cancel
    elif [ "$presence" = ready ]; then break
    elif [ "$presence" != pending ]; then cause=failure detail=startup
    fi
done
[ -n "$cause" ] || hold release
if [ -z "$cause" ] && [ -n "$requested" ]; then cause=$requested; fi
if [ -z "$cause" ] && [ -e cancel ]; then cause=cancel; fi
if [ -z "$cause" ]; then
    step started "$timeout_ms"
    started=
    [ -n "$requested" ] || read -r started <.step
    if [ -n "$requested" ]; then cause=$requested
    elif [ "$started" != ok ]; then cause=failure detail=startup
    else printf G >&6
    fi
fi
exec 6>&-

# Each tick: heartbeats first, then the job's state just before deciding. An observed exit wins;
# then mechanism failures, stop signals, cancel, the deadline and the stall, in that order.
while [ -z "$cause" ]; do
    step tick "$tick_ms" "$stall_ms"
    ok= fresh= due= stale= helper=
    [ -n "$requested" ] || read -r ok fresh due stale helper <.step
    if ! job_state "$child"; then cause=failure detail=jobs-snapshot
    elif [ "$job_state" = ended ]; then
        wait "$child"
        wait_value=$?
        cause=exit
    elif [ -z "$requested" ] && [ "$ok" != ok ]; then cause=failure detail=tick
    elif [ "$helper" = lost ]; then cause=failure detail=helper-lost
    elif [ -n "$requested" ]; then cause=$requested
    elif [ -e cancel ]; then cause=cancel
    elif [ "$due" = 1 ]; then cause=timeout
    elif [ "$stale" = 1 ]; then cause=stall
    fi
done

# Publish the decision before stopping anything; a stop signal does not cut the publication short.
"$perl" "$tool" publish "$child" "$directory" "$cause" "$detail" "$wait_value" 6>&- 8>&- 9>&- &
publisher=$!
wait "$publisher"
while job_state "$publisher" && [ "$job_state" = running ]; do wait "$publisher"; done
hold cleanup

# Without its helper, stop the job while it is still this shell's own unreaped child.
if [ "$detail" = helper-lost ] && job_state "$child" && [ "$job_state" != ended ]; then kill -KILL -- -"$child"; fi
exec 8>&-

# Hold the supervisor lock through a bounded wait for the group to go.
limit=$((SECONDS + 5))
while kill -0 -- -"$child" 2>/dev/null && [ "$SECONDS" -lt "$limit" ]; do nap; done
exit 0
