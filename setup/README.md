# Setup bundle

Every delivery is a folder, not a bare `.exe`:

```text
OpenFilm-<version>-custom.<n>-win-x64/
├─ OpenFilm-Setup-<version>-x64.exe   # the only thing that needs running
├─ SHA256SUMS.txt                     # sha256 of every file in this folder
├─ release.json                       # version, commit, builtAt, patches[], sha256
├─ setup/
│  ├─ README.md                       # this file
│  └─ preflight.ps1                   # read-only environment check
└─ docs/
   └─ release-notes.md
```

`release.json` is written by `apps/desktop/scripts/release-bundle.mjs` after the installer is built, and
`SHA256SUMS.txt` hashes the files as delivered (not the sources they came from).

## Installing

1. Run `OpenFilm-Setup-<version>-x64.exe`. It is per-user, installs under `%LOCALAPPDATA%\Programs\OpenFilm` by
   default, and needs no administrator.
2. Start OpenFilm. The first-run panel connects an agent; import, browsing and manual editing work without one.

The installer does **not** install, upgrade, or change DeepSeek Harness or any other agent.

## Checking before deployment (enterprise)

`setup/preflight.ps1` is read-only: it does not write the registry, PATH, files or environment, and does not install
anything. It finds `dsh` on PATH (or the DSH NEXT install), checks `dsh --version` and
`dsh --profile acp --dump-config`, and reports the provider count and default model. It never prints a key; it only
reports whether each provider's `apiKeyEnv` variable is set.

```powershell
.\setup\preflight.ps1                  # human readable
.\setup\preflight.ps1 -Json            # machine readable
.\setup\preflight.ps1 -RequireHarness   # exit non-zero unless the harness is ready
.\setup\preflight.ps1 -RequireOpenFilm  # exit non-zero unless OpenFilm is installed
```

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | The requested checks passed |
| 2 | Harness not found (with `-RequireHarness`) |
| 3 | Harness found, but its CLI cannot run |
| 4 | Profile, providers, or default model incomplete |
| 5 | OpenFilm not installed (with `-RequireOpenFilm`) |
| 6 | Unsupported OS or PowerShell version |

A deployment script can gate on it first:

```powershell
.\setup\preflight.ps1 -RequireHarness -RequireOpenFilm:$false
if ($LASTEXITCODE -ne 0) { throw "Harness is not ready; stopping deployment." }
.\OpenFilm-Setup-<version>-x64.exe /S
```

## Verifying the download

```powershell
Get-FileHash .\OpenFilm-Setup-<version>-x64.exe -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

## Troubleshooting

- **`preflight.ps1` exits 6**: run it in Windows PowerShell 5.1 or PowerShell 7 on Windows.
- **Exit 2**: install DeepSeek Harness, or pass a `dsh` on PATH; OpenFilm can also find DSH NEXT on its own.
- **Exit 3**: the `dsh` that was found does not run. Repair or reinstall it, then check again.
- **Exit 4**: open DSH once so its `acp` profile is created, then add a provider and a default model (in OpenFilm,
  the Model services chip in the chat, also in the readiness panel; the built-in provider can be applied in one
  step).
- **Exit 5**: OpenFilm itself is not installed; install it or omit `-RequireOpenFilm`.
