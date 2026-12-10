---
"openfilm": patch
---

Derived assets now default to a visually lossless re-encode (CRF 14); `copy` is used only when the cut starts on a verified keyframe and is validated after writing. The encode mode is part of the derivation identity, generations start at 1 (only past 2 needs `--allow-generation`), and spans are aligned to the source frames. `derive --gc` keeps 30 days by default and protects parents and confirmed proposals; an A-class derivation needs a confirmed proposal (`--proposal`) or `--used`. `look --json` now reports the six range and derived-asset warnings from stored evidence.
