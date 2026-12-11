# Session Crew 0.5.0-rc.1 private cutover candidate

This package tests a code-only switch and rollback on one owned Windows
qualification profile. It is not a production release, and it does not
enrol or run a supervisor.

Its runtime requires a paused schema-2 mailbox on the redirected private
profile, the intact 0.4.0 activation permit, and a separate candidate marker
pinning the package and that exact mailbox. Leave the original mailbox and
permit in place when returning to 0.4.0. Never restore an earlier database
over work recorded after the switch.

Use the test drivers in the development repository. Do not add this package
to a live OpenCode configuration or replace the installed plugin with it.
