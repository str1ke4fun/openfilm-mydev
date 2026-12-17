# E3 CC0 material record

E3 is the public case: every file placed under the material root for it must be CC0 and must be
recorded here before an M6 baseline run. Nothing in this table is a real asset yet; the entries are
the manifest contract from `case.json`. No source URLs are invented here: fill them from the page
where the file was actually downloaded.

## Music

| file | kind | license | source URL | author | retrieved | sha256 | duration | BPM |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `music/beat-120bpm.wav` | music | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | 40 s (placeholder) | 120 (placeholder) |

## Video shots

| file | kind | license | source URL | author | retrieved | sha256 | duration |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `shots/shot-01.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-02.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-03.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-04.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-05.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-06.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-07.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-08.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-09.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-10.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-11.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-12.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-13.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-14.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-15.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-16.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-17.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-18.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-19.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |
| `shots/shot-20.mp4` | video | CC0-1.0 (intended) | TBD - fill before material is added | TBD | TBD | TBD - fill in `case.json` from the real file | TBD |

## Before the first baseline run

1. Replace the placeholder paths in `case.json` with the actual filenames under the material root.
2. Fill license, source URL, author and retrieval date for every file in this table; verify each
   source page actually states CC0 (not just "free to use").
3. Compute sha256 for each file and put the digest in `case.json` (a null digest is a manifest
   error in `prepare`).
4. Update duration, BPM and shot count in `case.json`, `brief.zh-CN.md` and `expect.json` if the
   chosen set differs from the 20-shot, 120 BPM placeholder.
