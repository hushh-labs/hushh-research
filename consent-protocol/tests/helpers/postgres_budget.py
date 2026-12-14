"""One local disposable PostgreSQL owner per user, including separate worktrees."""

import os
import sys
import weakref
from pathlib import Path

# These are server startup options, never PGOPTIONS for an external service.
TEST_SERVER_OPTIONS = (
    "-c fsync=off -c synchronous_commit=off -c full_page_writes=off "
    "-c wal_level=minimal -c max_wal_senders=0"
)


_owner = None


def cluster_lease():
    global _owner
    import fcntl
    import pwd

    if os.environ.get("ONE_COMMAND_TEST_PG_MANIFEST"):
        raise RuntimeError("Run private-cluster fixtures outside the command test cluster")
    # A module fixture can outlive a test that requests another server.
    # flock on a second handle would wait for this same process forever.
    active = _owner() if _owner is not None else None
    if active is not None and not active.closed:
        raise RuntimeError(
            "Nested disposable PostgreSQL server. Clone a database on the active server."
        )
    root = Path(pwd.getpwuid(os.getuid()).pw_dir) / ".cache/hussh-tests"
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    handle = (root / "postgres.lock").open("a+")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX)
        _owner = weakref.ref(handle)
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
