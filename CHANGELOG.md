# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Releases carry a full tag (`v1.0.0`, `v1.1.0`) plus a moving major tag (`v1`) that
points at the latest release in that series. A moving tag is intentionally mutable:
consumers who want a fixed version should pin the full tag or the commit SHA, as
`SECURITY.md` asks.

## [1.1.0] - 2026-12-09

### Added

- `mode: python-index` verifies that every library and version named in a
  requirements file exists on a PEP 503 simple index, without installing anything.
  It reads `requirements-file`, `index-url`, `extra-index-urls`, `allow-prerelease`,
  `timeout-seconds`, `python-version`, `platform` and `platform-machine`, and reports
  `checked-count`, `failed-count` and `skipped-count`. Names with extras, PEP 440
  specifiers, environment markers, `-r`/`-c` includes and `--pre` are understood.
  The action inputs are the only source of index URLs: `--index-url` and
  `--extra-index-url` lines in the file are ignored, URL requirements fail without
  being fetched, and no authentication is sent.
- `exclude-paths` input: comma- or newline-separated pathspecs whose content always
  comes from `target-branch`. A sync never changes them, files the source adds under
  an excluded path are not introduced, and a conflict that falls entirely inside them
  is resolved in the target's favour instead of failing the run. A conflict anywhere
  else behaves as before. The option requires `merge-strategy: merge`; with `tip` it
  is rejected, because `tip` publishes the source tip unchanged.
- `excluded-files` output: the incoming files inside `exclude-paths` whose content a
  run withheld. The same list appears in the job summary and in the pull request body
  (bounded, with a count), because an excluded path stops receiving source changes and
  a confined conflict is resolved without review.
- Excluded entries are validated before any Git command runs: relative pathspecs only,
  with leading `-`, pathspec magic, absolute paths, `..`, entries that name nothing and
  whole-tree patterns (`*`, `**`, `*/*`) all rejected.
- The Trivy scan can be started manually (`workflow_dispatch`) as well as on its
  scheduled runs.

### Changed

- Development dependencies: `rollup` ^4.57.1 → ^4.70.0, `@types/node` ^24.0.0 →
  ^26.6.11, `tslib` ^2.8.1 → ^2.9.1, `@rollup/plugin-typescript` ^12.3.0 → ^12.3.1.
- CI: `actions/setup-node` 4.4.0 → 7.2.0.

## [1.0.0] - 2026-10-17

### Added

- Initial release.
- `mode: fork` pulls an upstream (parent) repository into this one; `mode: branch`
  syncs one branch into another within the same repository; `auto` picks branch mode
  when `source-branch` is set. Branch refs are validated and `head-branch` must be in
  the reserved `sync/` namespace.
- Merge computation with `merge-strategy: merge` (merge result) or `tip` (publish the
  source tip), `fail-on-conflict` to refuse publishing a conflict, and an
  `up-to-date` short circuit that pushes nothing.
- Pull request creation and update, identified by an embedded marker, with
  `pr-title`, `pr-body`, `labels` and `assignees`; `dry-run` and `skip-pr` for
  read-only or push-only runs; `allow-head-update` for adopting an existing head.
- Outputs `status`, `pull-request-number`, `pull-request-url`, `head-sha`,
  `target-sha`, `upstream-sha`, `commit-count` and `pushed`, plus a job summary.
- Git runs in a throwaway workspace with hooks, inherited `GIT_*`/`INPUT_*` variables,
  credential helpers and protocol extensions disabled; credentials reach Git through a
  subprocess-scoped header rather than argv, remotes or disk.
- Offline scenario tests over temporary local repositories and mocked-API security
  tests, with a CI gate that the committed bundle matches its source.

[1.1.0]: https://github.com/ruivieira/basic-ops-tasks/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/ruivieira/basic-ops-tasks/releases/tag/v1.0.0
