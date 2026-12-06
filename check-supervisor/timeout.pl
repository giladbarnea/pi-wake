#!/usr/bin/perl
# $WAKE_WHEN_TIMEOUT <seconds> <command> [arguments...]: what `timeout --foreground` does. The command runs as a child in the
# same process group; after <seconds> it gets TERM, and KILL if it is still running after a short grace. A timed-out step
# exits 124; otherwise its own status passes through (128 + N after a signal). Usage errors exit 125, a missing command 127.
use strict;
use warnings;
use POSIX ();
use Time::HiRes ();

my $GRACE_SECONDS = 2;

my $seconds = shift @ARGV // '';
unless ($seconds =~ /^(?:\d+(?:\.\d*)?|\.\d+)$/ && $seconds > 0 && @ARGV) {
    print STDERR "usage: \"\$WAKE_WHEN_TIMEOUT\" <seconds> <command> [arguments...]\n";
    exit 125;
}

my $child = fork // die "fork: $!\n";
if (!$child) {
    { no warnings 'exec'; exec { $ARGV[0] } @ARGV }
    print STDERR "cannot run $ARGV[0]: $!\n";
    POSIX::_exit(127);
}

# The alarm is this process's own, so nothing the command does with SIGALRM can disarm it.
my $timed_out = 0;
$SIG{ALRM} = sub {
    return kill 'KILL', $child if $timed_out;
    $timed_out = 1;
    kill 'TERM', $child;
    Time::HiRes::alarm($GRACE_SECONDS);
};
Time::HiRes::alarm($seconds);
1 until waitpid($child, 0) == $child;
my $status = $?;
Time::HiRes::alarm(0);
exit 124 if $timed_out;
exit($status & 127 ? 128 + ($status & 127) : $status >> 8);
