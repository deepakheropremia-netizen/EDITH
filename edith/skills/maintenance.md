# Maintenance and code health

When asked to review, audit, or maintain a project, check these and report by priority (must fix / should fix / nice to have):

- Security: secrets in code, missing input validation, unauthenticated routes, outdated dependencies with known issues.
- Reliability: unhandled promise rejections, missing error handling on network and database calls, no timeouts.
- Data: where state is stored, migration risks, backups, anything that lives only in the browser (localStorage) but should be in a database.
- Dependencies: unused packages, duplicated libraries, very old major versions.
- Structure: files over a few hundred lines, duplicated logic, unclear naming.
- Operations: README accuracy, env var documentation, how to run, test, and deploy.

For upgrades, propose a safe order: tests first, then one dependency at a time, then verify. For changelogs, group changes as Added / Changed / Fixed.
