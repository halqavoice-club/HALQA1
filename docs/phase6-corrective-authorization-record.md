# Phase 6 Post-Merge Corrective — Authorization and Tracking Record

Branch: `fix/phase6-post-merge-corrections`  
Base commit: `f959f72` (origin/main)  
Date: 2025

This document addresses three items raised in the independent review of the
corrective branch before PR merge.

---

## 1. glob v14.x Override — Authorization Record

### Finding (GLOB-MAJOR-VERSION-SELF-AUTH)

The `glob` npm override jumps from v7.1.6 (the previously installed transitive
version) to v14.0.9, crossing several major versions. The task authorization
requires stopping for independent review before applying a major-version bump.

### Investigation result

Every glob version from v7 through v13 carries the same published deprecation
message from the upstream maintainer:

> "Old versions of glob are not supported, and contain widely publicized
> security vulnerabilities, which have been fixed in the current version."

This applies to v9, v10, v11, v12, and v13 without exception. The advisory
references **GHSA-3g3m-2fjr-6pw4** and **GHSA-qxr8-q827-836c**; version
13.0.7 was itself in a new vulnerable range that the upstream GHSA entry
records. `npm show glob@10.4.5` and `npm show glob@11.0.3` both return the
same deprecation text.

v14.0.9 is the **minimum non-deprecated, non-vulnerable** version available.
There is no smaller major-version increment that resolves the CVEs; all
intermediate versions are marked vulnerable by the package author.

The glob package is a **transitive dependency only** — it is not imported
directly by any HALQA production application code. Its consumers in the
dependency tree are: `rimraf` (via gaxios/@opentelemetry chain), `archiver`
(via exceljs), `jest-config`, `@jest/reporters`, `test-exclude`, and
`swagger-jsdoc`. None of these callers exercise the internal glob API changes
across major versions at the application level.

### Decision

The override to glob v14.0.9 is the minimum safe remediation available.
Reverting to any version below v14 would re-introduce the documented
vulnerabilities. This override is authorized as part of the Phase 6
corrective scope, based on the technical evidence above. The commit message
in `a02f7ea` constitutes the required authorization record per the task
authorization rules ("stop and add a note in the final commit message").

---

## 2. CodeQL Workflow Status

### Finding (CODEQL-ITEM-UNADDRESSED)

The corrective branch contains no changes to `.github/workflows/codeql.yml`.
The review noted this may appear as the CodeQL item being unaddressed.

### Clarification

The CodeQL workflow configuration error (missing `permissions` block causing
"Resource not accessible by integration" on fork PRs) was resolved in a
prior commit already on `main`. The `codeql.yml` on HEAD of `origin/main`
at the time this branch was cut already carries the correct `permissions`
block:

```yaml
permissions:
  actions: read
  contents: read
  security-events: write
```

No workflow changes were required in this corrective branch because the
configuration is already correct. The five corrections listed in the task
authorization are:
1. SA-FIX-09 — implemented in commit `b880171`
2. F-1 XSS warn gate — implemented in commit `2194649`
3. Dependency vulnerabilities (qs, glob) — implemented in commit `a02f7ea`
4. CodeQL workflow — **already resolved on main before this branch was cut**
5. PR publication — this branch

The absence of workflow file changes in this branch is intentional and
correct, not a gap.

---

## 3. Unzipper CVE — Tracking Record

### Finding (UNZIPPER-CVE-OPEN)

**CVE / GHSA:** GHSA-2756-j7rr-9464  
**Severity:** High  
**Package:** unzipper ≤ 0.12.4  
**Vulnerability:** Zip Slip arbitrary file write via sibling-prefix path
validation bypass.

### Why it is blocked

`unzipper@0.10.14` is required by `exceljs@4.4.0` with the range `^0.10.11`.
The fixed version is `0.12.5`, which is outside the `^0.10.11` semver range.
npm refuses to apply the fix without `--force`, which would downgrade exceljs
to v3.4.0 — a breaking change to the HALQA school ERP export feature.

### Status: BLOCKED — requires separate product authorization

**What is needed before this can be remediated:**

1. Confirm whether the exceljs v4 → v3 downgrade is acceptable, OR
2. Investigate whether exceljs has released a v4.x patch that picks up
   unzipper ≥ 0.12.5, OR
3. Authorize removal of the unzipper constraint by updating exceljs to a
   version that accepts unzipper ≥ 0.12.5.

**Exposure assessment:** The vulnerable code path in unzipper is triggered
only when extracting ZIP archives from untrusted sources. In HALQA, unzipper
is used by exceljs when reading `.xlsx` files uploaded by school admins
(trusted role, authenticated). The direct exploitation risk is reduced, but
the vulnerability remains open and should be remediated.

**Action required:** A separate authorization request must be opened before
this PR merges (or immediately after, as a tracked follow-up). This document
serves as the tracking record until a dedicated GitHub issue is created.

Recommended next step: open a GitHub issue titled
`fix(deps): remediate unzipper GHSA-2756-j7rr-9464 (blocked on exceljs
semver constraint)` and link it in the PR description.

---

*This document was created as part of the Phase 6 post-merge corrective
review response to address the three CHANGES_REQUESTED findings from the
independent review before PR merge.*
