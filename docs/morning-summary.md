# Good morning. 8 bugs landed while nobody was watching, 8 are fixed.

**7h 2m unattended | 0 restarts | 4.3 min average from landing to verified fix | 1,562 tests passing at the end**

Written after the run from its [full report](../runs/proof/overnight-run-20261223-073410/report.md). The bugs are real past ky bugs, put back on purpose.

| # | Landed (IST) | Bug | Verified fix in |
| --- | --- | --- | --- |
| 1 | 07:34 | JSON error responses decoded with the wrong charset | 4.0 min |
| 2 | 08:29 | No progress callback for empty bodies | 4.2 min |
| 3 | 09:24 | Old array entries left behind when merging JSON | 4.1 min |
| 4 | 10:19 | `parseJson` ignored with `onDownloadProgress` | 5.3 min |
| 5 | 11:14 | Old timeout aborted the retried request | 4.1 min |
| 6 | 12:09 | `json` option kept the old content type | 5.1 min |
| 7 | 13:04 | Removed search parameter stayed in the URL | 5.2 min |
| 8 | 13:59 | `context` undefined in `init` hooks | 2.3 min |

**Needs a human:** ky's SonarQube gate failed on new-code coverage (0%), because nightshift does not send ky's coverage.
