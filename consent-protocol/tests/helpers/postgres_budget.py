"""One local disposable PostgreSQL owner per user, including separate worktrees."""

import os
import sys
from pathlib import Path

# These are server startup options, never PGOPTIONS for an external service.
TEST_SERVER_OPTIONS = (
    "-c fsync=off -c synchronous_commit=off -c full_page_writes=off "
    "-c wal_level=minimal -c max_wal_senders=0"
)


def cluster_lease():
    import fcntl
    import pwd

    if os.environ.get("ONE_COMMAND_TEST_PG_MANIFEST"):
        raise RuntimeError("Run private-cluster fixtures outside the command test cluster")
    root = Path(pwd.getpwuid(os.getuid()).pw_dir) / ".cache/hussh-tests"
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    handle = (root / "postgres.lock").open("a+")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX)
        return handle
    except BaseException:
        handle.close()
        raise


if __name__ == "__main__":
    lease = cluster_lease()
    os.set_inheritable(lease.fileno(), True)
    os.environ["HUSSH_DISPOSABLE_PG_OWNER"] = str(os.getpid())
    os.environ["HUSSH_DISPOSABLE_PG_OPTIONS"] = TEST_SERVER_OPTIONS
    owner = Path(__file__).resolve().parents[3] / "scripts/ci/run-with-isolated-postgres.sh"
    # Hand off the locked descriptor to the fixed script without evaluating caller input.
    os.execv("/bin/bash", ["bash", str(owner), *sys.argv[1:]])  # noqa: S606
