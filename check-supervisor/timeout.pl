#!/usr/bin/perl
# $WAKE_WHEN_TIMEOUT <seconds> <command> [arguments...]: becomes the command, in the same process and process group,
# and SIGALRM ends it after <seconds> (status 142). Exit codes pass through; usage errors exit 125, a missing command 127.
use strict;
use warnings;
use Time::HiRes ();

my $seconds = shift @ARGV // '';
unless ($seconds =~ /^(?:\d+(?:\.\d*)?|\.\d+)$/ && $seconds > 0 && @ARGV) {
    print STDERR "usage: \"\$WAKE_WHEN_TIMEOUT\" <seconds> <command> [arguments...]\n";
    exit 125;
}
Time::HiRes::alarm($seconds);
{ no warnings 'exec'; exec { $ARGV[0] } @ARGV }
print STDERR "cannot run $ARGV[0]: $!\n";
exit 127;
