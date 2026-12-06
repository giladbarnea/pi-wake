#!/usr/bin/perl
# The system-call steps of a check supervisor: the exec trampoline, the gated job and its lifeline helper,
# ticks, result publication and the boot-tagged clock. supervisor.sh runs each step as its own async job.
use strict;
use warnings;

# Steps join the check's own process group first, before loading anything else, so the helper's group kill covers them.
# A step whose group is already gone was started after the stop; it exits, except publication, which is short and must run.
# Joined steps ignore HUP, TERM and INT, so a command that signals its own group cannot end them; the helper's stop is KILL.
# Every lock utility call goes through lock_command: hold a lock on an open descriptor, or probe a lockfile around a command.
# Busy is exit 75 on both hosts. The `lock` step execs it before any module loads, so Pi's probes stay cheap.
# PI_WAKE_CHECK_TEST_LOCKF stands in for macOS's lockf in tests.
sub lock_command {
    my ($target, @command) = @_;
    my $lockf = $ENV{PI_WAKE_CHECK_TEST_LOCKF};
    return $target =~ /^\d+$/ && !@command ? ($lockf // '/usr/bin/lockf', '-k', '-t', '0', $target) : ($lockf // '/usr/bin/lockf', '-k', '-s', '-n', '-t', '0', $target, @command)
        if $^O eq 'darwin' || $lockf;
    return $target =~ /^\d+$/ && !@command ? ('/usr/bin/flock', '-n', $target) : ('/usr/bin/flock', '-n', '-E', '75', $target, @command);
}

BEGIN {
    if (($ARGV[0] // '') eq 'lock') {
        shift @ARGV;
        exec { (lock_command(@ARGV))[0] } lock_command(@ARGV) or die "cannot run the lock utility: $!\n";
    }
}

BEGIN {
    my ($step, $group) = @ARGV;
    if (($step // '') =~ /^(?:presence|started|tick|publish)$/) {
        $SIG{HUP} = $SIG{TERM} = $SIG{INT} = 'IGNORE';
        require POSIX;
        POSIX::setpgid(0, $group) or $step eq 'publish' or die "group $group is gone: $!\n";
    }
}

use Encode ();
use Fcntl qw(F_DUPFD O_CREAT O_EXCL O_RDONLY O_RDWR O_WRONLY SEEK_SET);
use File::Basename qw(dirname);
use JSON::PP ();
use POSIX ();
use Time::HiRes ();

my $JSON = JSON::PP->new->canonical->utf8;
my $HEARTBEAT_READ_BUDGET = 4096;
my $HEARTBEAT_RECORD_LIMIT = 256;
my $OUTPUT_TAIL_BYTES = 16384;
my $OBSERVATION_GAP_NOTES = 8;
my $STORAGE_ERRORS = qr/^(?:ENOSPC|EDQUOT|EIO|EROFS)$/;

# Sleep-inclusive elapsed time: CLOCK_MONOTONIC_RAW is mach_continuous_time on macOS.
my $CLOCK = $^O eq 'darwin' ? Time::HiRes::CLOCK_MONOTONIC_RAW() : Time::HiRes::CLOCK_BOOTTIME();

sub elapsed_ms { int(Time::HiRes::clock_gettime($CLOCK) * 1000) }

sub boot_id {
    my $id = $^O eq 'darwin' ? `/usr/sbin/sysctl -n kern.bootsessionuuid` : read_file('/proc/sys/kernel/random/boot_id');
    chomp $id;
    die "no boot identity\n" unless $id =~ /\S/;
    return $id;
}

sub sample { return { bootId => boot_id(), elapsedMs => elapsed_ms(), wallMs => int(Time::HiRes::time() * 1000) } }

sub read_file {
    my ($path) = @_;
    open(my $handle, '<:raw', $path) or die "open $path: $!\n";
    local $/;
    my $content = <$handle>;
    return $content // '';
}

sub read_json { my ($path) = @_; return -e $path ? $JSON->decode(read_file($path)) : undef }

# Stages a record and renames it into place, so readers see the whole record or none.
sub publish_file {
    my ($name, $content) = @_;
    my $stage = ".$name.stage";
    open(my $handle, '>:raw', $stage) or die "open $stage: $!\n";
    print {$handle} $content or die "write $stage: $!\n";
    close $handle or die "close $stage: $!\n";
    rename $stage, $name or die "rename $stage: $!\n";
}

sub errno_name { my ($name) = grep { $!{$_} } keys %!; return $name // 'unknown' }

sub move_fd {
    my ($source, $target) = @_;
    defined POSIX::dup2($source, $target) or die "dup2 $source $target: $!\n";
    POSIX::close($source);
}

# Creates a pipe whose ends land on exactly these descriptor numbers, without close-on-exec.
sub pipe_to {
    my ($read_target, $write_target) = @_;
    pipe(my $reader, my $writer) or die "pipe: $!\n";
    my @high = map { (fcntl($_, F_DUPFD, 20) or die "dup: $!\n") + 0 } $reader, $writer;
    close $reader;
    close $writer;
    move_fd($high[0], $read_target);
    move_fd($high[1], $write_target);
}

sub absent {
    for my $fd (@_) {
        die "descriptor $fd leaked\n" if defined POSIX::fcntl($fd, Fcntl::F_GETFD(), 0);
    }
}

sub read_retry {
    my ($fd, $length) = @_;
    my ($buffer, $count) = ('');
    do { $count = POSIX::read($fd, $buffer, $length) } until defined $count || !$!{EINTR};
    return defined $count ? $buffer : undef;
}

# Reads 0 when nothing arrived, the byte when the helper wrote, and undef at EOF: the helper is gone.
sub poll_presence {
    my $bits = '';
    vec($bits, 10, 1) = 1;
    my $ready = select(my $readable = $bits, undef, undef, 0);
    die "select presence: $!\n" if $ready < 0;
    return 0 unless $ready;
    my $byte = read_retry(10, 1);
    die "read presence: $!\n" unless defined $byte;
    return length $byte ? $byte : undef;
}

my %STEPS;

# Exec trampoline: Node passes 4 (authorization) and 9 (the held supervisor lock). Adds the gate (5 read, 6 write),
# the lifeline (7 read, 8 write) and helper presence (10 read, 11 write), then becomes the Bash supervisor in place.
$STEPS{start} = sub {
    pipe_to(5, 6);
    pipe_to(7, 8);
    pipe_to(10, 11);
    exec '/bin/bash', '--noprofile', '--norc', dirname(__FILE__) . '/supervisor.sh', @_ or die "exec supervisor: $!\n";
};

# The supervisor's job, leader of its own process group: lock the program, start the helper, wait for the gate, become the command.
$STEPS{job} = sub {
    my ($directory, $cwd, $command) = @_;
    absent(6, 8, 9, 10);
    my $group = $$;
    die "job is not its group's leader\n" unless getpgrp() == $group;
    sysopen(my $lock, 'program.lock', O_RDWR) or die "open program.lock: $!\n";
    my $high = (fcntl($lock, F_DUPFD, 20) or die "dup: $!\n") + 0;
    close $lock;
    move_fd($high, 4);
    system(lock_command(4)) == 0 or die "program lock is not free\n";
    chdir $cwd or die "cannot enter $cwd: $!\n";
    my $helper = fork // die "fork helper: $!\n";
    helper($directory, $group) unless $helper;
    POSIX::close($_) for 7, 11;
    my $gate = read_retry(5, 1);
    POSIX::close(5);
    exit 90 unless defined $gate && $gate eq 'G';
    $ENV{WAKE_WHEN_TIMEOUT} = dirname(__FILE__) . '/timeout.pl';
    exec '/bin/bash', '--noprofile', '--norc', '-c', $command or die "exec command: $!\n";
};

# Lifeline helper: ignores HUP, TERM and INT, holds only the lifeline reader and presence writer, and kills its whole group at EOF.
sub helper {
    my ($directory, $group) = @_;
    $SIG{HUP} = $SIG{TERM} = $SIG{INT} = 'IGNORE';
    POSIX::close($_) for 3, 4, 5;
    open(STDIN, '<', '/dev/null') && open(STDOUT, '>', '/dev/null') && open(STDERR, '>&', \*STDOUT) or POSIX::_exit(111);
    POSIX::write(11, 'R', 1) == 1 or POSIX::_exit(111);
    my $data;
    do { $data = read_retry(7, 1) } while defined $data && length $data;
    POSIX::_exit(112) unless getpgrp() == $group;
    eval { chdir $directory and publish_file('lifeline-eof', elapsed_ms() . "\n") };
    kill 'KILL', -$group;
    POSIX::_exit(113);
}

# Before the gate: reports whether the helper confirmed it is ready.
$STEPS{presence} = sub {
    Time::HiRes::sleep(0.02);
    my $byte = poll_presence();
    print !defined $byte ? "lost\n" : $byte eq 'R' ? "ready\n" : "pending\n";
};

# Records the spawn sample and deadline, the first tick state and the space for a storage-error result.
$STEPS{started} = sub {
    my (undef, $timeout_ms) = @_;
    my $spawn = sample();
    my $started = { %$spawn, timeoutMs => $timeout_ms + 0, deadlineElapsedMs => $spawn->{elapsedMs} + $timeout_ms };
    publish_file('.result-reserve', ' ' x 1024);
    publish_file('.tick-state', $JSON->encode({ stamp => $spawn->{elapsedMs}, offset => 0, gap => 0, fragment => '', discard => JSON::PP::false, gaps => [] }));
    publish_file('started.json', $JSON->encode($started));
    print "ok\n";
};

# Credits at most one fresh heartbeat from the bytes appended since the last observed EOF.
# Over budget, it reads a prefix and the byte at EOF, skips the rest, and still advances to EOF.
sub observe_heartbeats {
    my ($state) = @_;
    open(my $handle, '<:raw', 'heartbeat.log') or die "open heartbeat.log: $!\n";
    my $end = -s $handle;
    my $appended = $end - $state->{offset};
    die "heartbeat.log shrank\n" if $appended < 0;
    my $overflow = $appended > $HEARTBEAT_READ_BUDGET;
    my $wanted = $overflow ? $HEARTBEAT_READ_BUDGET - 1 : $appended;
    my ($data, $last) = ('', '');
    sysseek($handle, $state->{offset}, SEEK_SET) and sysread($handle, $data, $wanted) == $wanted or die "read heartbeat.log: $!\n" if $wanted;
    sysseek($handle, $end - 1, SEEK_SET) and sysread($handle, $last, 1) == 1 or die "read heartbeat.log: $!\n" if $overflow;
    my $fragment = pack 'H*', $state->{fragment};
    my $discard = $state->{discard};
    my $latest;
    for my $byte (split //, $data) {
        if ($byte eq "\n") {
            $latest = $fragment if !$discard && length $fragment;
            ($fragment, $discard) = ('', 0);
        } elsif (!$discard && length $fragment < $HEARTBEAT_RECORD_LIMIT && $byte ne "\0") {
            $fragment .= $byte;
        } else {
            ($fragment, $discard) = ('', 1);
        }
    }
    ($fragment, $discard) = ('', $last ne "\n") if $overflow;
    @$state{qw(offset fragment discard)} = ($end, unpack('H*', $fragment), $discard ? JSON::PP::true : JSON::PP::false);
    return defined $latest ? Encode::decode('UTF-8', $latest) : undef;
}

# One tick: sleep to the next sample, charge at most two ticks of any gap, observe heartbeats and the helper.
# Prints "ok <fresh> <due> <stale> <helper>" for the supervisor.
$STEPS{tick} = sub {
    my (undef, $tick_ms, $stall_ms) = @_;
    my $state = read_json('.tick-state');
    my $started = read_json('started.json');
    my $wait = $state->{stamp} + $tick_ms - elapsed_ms();
    Time::HiRes::sleep($wait / 1000) if $wait > 0;
    my $now = elapsed_ms();
    my $gap = $now - $state->{stamp};
    if ($gap > 2 * $tick_ms) {
        push @{ $state->{gaps} }, { fromElapsedMs => $state->{stamp}, toElapsedMs => $now };
        splice @{ $state->{gaps} }, 0, -$OBSERVATION_GAP_NOTES;
    }
    $state->{gap} += $gap < 2 * $tick_ms ? $gap : 2 * $tick_ms;
    $state->{stamp} = $now;
    my $helper = defined poll_presence() ? 'alive' : 'lost';
    my $latest = observe_heartbeats($state);
    if (defined $latest) {
        $state->{gap} = 0;
        my $observation = { elapsedMs => $now, wallMs => int(Time::HiRes::time() * 1000), text => $latest };
        my $progress = read_json('progress.json') // {};
        publish_file('progress.json', $JSON->encode({ arm => $progress->{arm} // $observation, latest => $observation }));
    }
    publish_file('.tick-state', $JSON->encode($state));
    printf "ok %d %d %d %s\n", defined $latest, $now >= $started->{deadlineElapsedMs}, $state->{gap} >= $stall_ms, $helper;
};

sub output_tail {
    open(my $handle, '<:raw', 'output.log') or return ('', 0);
    my $size = -s $handle;
    my $start = $size > $OUTPUT_TAIL_BYTES ? $size - $OUTPUT_TAIL_BYTES : 0;
    my $bytes = '';
    sysseek($handle, $start, SEEK_SET) and defined sysread($handle, $bytes, $size - $start) or die "read output.log: $!\n";
    $bytes =~ s/^[\x80-\xBF]{1,3}// if $start;
    return (Encode::decode('UTF-8', $bytes), $start > 0);
}

# Publishes the one immutable result. Exit 0: published; 3: only the short storage-error result; 2: nothing published.
$STEPS{publish} = sub {
    my (undef, $directory, $cause, $detail, $wait_value) = @_;
    my $decided = sample();
    my $result = eval {
        my $progress = read_json('progress.json') // {};
        my $state = read_json('.tick-state') // { gaps => [] };
        my ($tail, $truncated) = output_tail();
        my %wait = $wait_value eq '-' ? () : (waitValue => $wait_value + 0, $wait_value >= 128 ? (waitNote => 'may mean signal ' . ($wait_value - 128)) : ());
        $JSON->encode({
            cause => $cause, ($detail eq '-' ? () : (detail => $detail)), %wait, decided => $decided,
            arm => $progress->{arm}, latestHeartbeat => $progress->{latest}, observationGaps => $state->{gaps},
            outputTail => $tail, outputTruncated => $truncated ? JSON::PP::true : JSON::PP::false, outputLog => "$directory/output.log",
        });
    } // die $@;
    my $error = publish_result('.result.stage', $result);
    exit 0 unless $error;
    warn "result publication failed: $error\n";
    exit 2 unless $error =~ $STORAGE_ERRORS;
    # The reserve was written at start, so overwriting it in place should need no new space.
    my $short = $JSON->encode({ cause => $cause, storageError => $error, decided => $decided });
    exit 2 if length $short > 1024;
    sysopen(my $reserve, '.result-reserve', O_WRONLY) or exit 2;
    syswrite($reserve, $short . ' ' x (1024 - length $short)) == 1024 && close $reserve or exit 2;
    link '.result-reserve', 'result.json' or exit 2;
    exit 3;
};

# Links a complete staged file into result.json, which never exists twice. Returns the errno name of a failure.
sub publish_result {
    my ($stage, $content) = @_;
    my $written = eval {
        sysopen(my $handle, $stage, O_WRONLY | O_CREAT | O_EXCL, 0644) or die errno_name() . "\n";
        defined syswrite($handle, $content) && close $handle or die errno_name() . "\n";
        link $stage, 'result.json' or die errno_name() . "\n";
        unlink $stage;
        1;
    };
    return undef if $written;
    chomp(my $error = $@);
    return $error;
}

# Pi's view of the published records, read while Pi holds the free supervisor lock.
$STEPS{records} = sub {
    print $JSON->encode({ result => read_json('result.json'), progress => read_json('progress.json') }), "\n";
};

$STEPS{clock} = sub { print $JSON->encode(sample()), "\n" };

# Whether the lock utility can lock an open descriptor (macOS 15's lockf can; earlier ones can't). Prints yes or no.
$STEPS{'lock-check'} = sub {
    open(my $file, '+>', undef) or die "temporary file: $!\n";
    my $high = (fcntl($file, F_DUPFD, 20) or die "dup: $!\n") + 0;
    close $file;
    move_fd($high, 9);
    open(my $quiet, '>', '/dev/null') or die "/dev/null: $!\n";
    my $child = fork // die "fork: $!\n";
    if (!$child) {
        open(STDOUT, '>&', $quiet) && open(STDERR, '>&', $quiet) or POSIX::_exit(127);
        exec { (lock_command(9))[0] } lock_command(9) or POSIX::_exit(127);
    }
    waitpid($child, 0);
    print $? == 0 ? "yes\n" : "no\n";
};

my $step = shift @ARGV // '';
my $run = $STEPS{$step} or die "unknown step '$step'\n";
$run->(@ARGV);
